"""Crash the confirmed payer and let its peers replace the branch before it returns."""
import argparse
from pathlib import Path
import queue
import subprocess
import sys
import threading
import time

sys.dont_write_bytecode = True
from cluster import ROOT, digest, require, same
from partition import Local, Processes, GUEST as PEER, MODULES as DEPS
from receive import ReceiveCluster

GUEST = 'lab/payer-reorg-guest.mjs'
VIEWER = ['lab/payer-view.mjs', 'wallet/server.mjs', 'wallet/rpc.mjs', 'wallet/snapshot.mjs',
          'wallet/requests.mjs', 'wallet/reservations.mjs', 'wallet/receive.mjs', 'native/rpc.mjs',
          'shared/rpc-transport.mjs', 'shared/viewer-http.mjs', 'shared/viewer-options.mjs',
          'wallet/public/app.js', 'wallet/public/index.html', 'wallet/public/style.css',
          'wallet/public/favicon.svg']
HELPERS = [*VIEWER, 'lab/payer-index.mjs', 'native/index.mjs', 'native/receipt.mjs',
           'lab/interrupt-recovery.mjs', 'lab/reorg-recovery.mjs', 'lab/payer-resume.mjs']
MODULES = [PEER, *DEPS, 'lab/receive.py', *HELPERS]

RESUME = ['preflight', 'startup', 'download', 'connection', 'pool', 'branch',
          'wallet-load', 'accounting', 'status', 'index']
PHASES = {
    'resume': RESUME,
    'resume-pending': RESUME,
    'resume-twice': RESUME,
    'cold-start': ['preflight', 'startup', 'isolation', 'pool', 'inputs', 'ledger', 'status', 'index'],
    'restore-pool': ['isolation', 'pool', 'wallet-load', 'accounting', 'status', 'index'],
    'catch-up': ['isolation', 'connection', 'download', 'accounting', 'pool', 'status', 'index'],
    'rejoin': ['connection', 'accounting', 'pool', 'ledger', 'status', 'index'],
}
GUEST_FAILURES = ('assertion', 'rpc-rejected', 'transport', 'timeout', 'rpc-unavailable',
                  'rpc-reply', 'credential', 'daemon-exit', 'unknown')


def recovery_action(payer, command, *, on_barrier=None):
    """Send one recovery command. Only fixed labels may cross into diagnostics."""
    crash = command in ('crash', 'crash-pending')
    require(payer.name == 'A' and (crash or command in PHASES), 'invalid payer command')
    require(on_barrier is None or command == 'resume-pending', 'invalid barrier command')
    label = 'A ' + command
    try:
        payer.vm.stdin.write(command + '\n')
        payer.vm.stdin.flush()
    except (BrokenPipeError, ConnectionResetError):
        raise RuntimeError(label + ' guest-exit') from None

    def receive(timeout):
        try:
            return payer.lines.get(timeout=timeout)
        except queue.Empty:
            raise RuntimeError(label + ' controller-timeout') from None
        except (BrokenPipeError, ConnectionResetError):
            raise RuntimeError(label + ' guest-exit') from None

    # A diagnostic marker is never a recovery reply. Keep one deadline even
    # if the exit experiment observes the command before the pipe closes.
    deadline = time.monotonic() + 150
    row = receive(150)
    if on_barrier is not None and isinstance(row, dict) and row.get('event') == 'exit-barrier':
        require(row.get('id') == 'A', label + ' invalid-reply')
        try:
            on_barrier(row)
        except Exception:
            raise RuntimeError(label + ' invalid-barrier') from None
        remaining = deadline - time.monotonic()
        require(remaining > 0, label + ' controller-timeout')
        row = receive(remaining)

    require(row is not None, label + ' guest-exit')
    require(isinstance(row, dict) and row.get('id') == 'A', label + ' invalid-reply')
    if row.get('event') == 'error':
        phase, kind = row.get('phase'), row.get('kind')
        allowed = ('interruption',) if crash else PHASES[command]
        require(row.get('stage') == command and phase in allowed and kind in GUEST_FAILURES,
                label + ' invalid-diagnostic')
        raise RuntimeError(f'{label} guest-error {phase} {kind}')
    require(on_barrier is None and row.get('event') == command, label + ' unexpected-event')
    if crash:
        require(row.get('cookieCleared') is True, label + ' unverified restart boundary')
    else:
        require(row.get('recovery') == PHASES[command], label + ' invalid recovery sequence')
    payer.events.append(row)
    return row


class Payer(Local):
    def __init__(self, work, binary, events, hub, guest, *, restored=False):
        self.name, self.events = 'A', events
        self.lines = queue.Queue()
        data = work / self.name
        if restored:
            require(data.is_dir() and not data.is_symlink(), 'missing original payer directory')
        else:
            data.mkdir(mode=0o700)
        self.vm = subprocess.Popen(['node', ROOT / guest, self.name, binary, data, str(hub)],
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   text=True, errors='replace')
        threading.Thread(target=self._read, daemon=True).start()


class PayerProcesses(Processes):
    guest = GUEST

    def source_hashes(self):
        files = ['lab/payer-reorg.py', GUEST, 'lab/receive.py', *HELPERS]
        return {**super().source_hashes(), **{p: digest(ROOT / p) for p in files}}

    def boot(self, name, *, restored=False):
        if name != 'A':
            return super().boot(name)
        node = Payer(self.work, self.binary, self.events, self.hub, self.guest, restored=restored)
        self.stack.callback(node.close)
        return node


def exercise(lab, timing):
    return_pending = timing != 'late'
    repeat_crash = timing in ('repeat', 'delayed')
    mine_offline = timing == 'delayed'
    b = lab.boot('B')
    genesis = lab.ready(b)
    a, c = lab.boot('A'), lab.boot('C')
    same(genesis, lab.ready(a))
    receiver = lab.ready(c)
    same(genesis, receiver)
    funded = a.act('fund')
    require(funded['height'] == 101 and funded['pending'] == 0, 'funding failed')
    for node in (a, b, c):
        same(funded, node.act('connected'))

    sent = a.act('pay ' + receiver['recipient'])
    credit, relay, debit = [node.act('pending') for node in (c, b, a)]
    for row in (credit, relay, debit):
        same(sent, row)
        require(row['pending'] == 1 and row['txid'] == sent['txid'] and
                row['signedDigest'] == sent['signedDigest'], 'payment changed')
    require(debit['txSentBytes'] == relay['txReceivedBytes'] > 0 and
            relay['txSentBytes'] == credit['txReceivedBytes'] > 0, 'missing native relay')

    def audit(target, node):
        event = 'audit ' + str(target['height'])
        row = node.act(event)
        same(target, row)
        require(row['verified'] and row['txid'] == sent['txid'], 'wrong transaction')
        return row['utxoHash']

    # A must hold the obsolete confirmation on disk. C deliberately excludes
    # the transaction from two competing blocks while the payer is stopped.
    same(sent, c.act('disconnect'))
    same(sent, b.act('one-peer'))
    original = b.act('confirm')
    require(original['height'] == 102 and original['pending'] == 0, 'first confirmation failed')
    initial = audit(original, b)
    require(audit(original, a) == initial, 'different initial ledger')
    crash = recovery_action(a, 'crash')
    require(crash['signal'] == 'SIGKILL' and crash['noDump'] and
            crash['lastTip'] == original['tip'] and crash['utxoHash'] == initial, 'wrong crash state')

    branch = c.act('compete')
    require(branch['height'] == 103 and branch['pending'] == 1 and
            int(branch['chainwork'], 16) > int(original['chainwork'], 16), 'invalid competing branch')
    same(branch, c.act('reconnect'))
    rollback = audit(branch, b)
    require(rollback == audit(branch, c), 'rollback mismatch')

    if timing in ('exit', 'reboot', 'cold'):
        from payer_exit import check_exit
        returning = timing != 'exit'
        if returning:
            lab.remember_storage()
        check_exit(a, recovery_action)

        early = timing == 'cold'
        if early:
            from payer_reboot import check_pending, check_settled
            # The replacement worker receives only fixed commands. It derives
            # payment identity from disk while B waits for the pending audit.
            a, before = lab.open_disk(a, original, initial, sent)
            pending = a.act('resync-pending')
            check_pending(before, pending, branch, rollback, sent)
            require(pending['commonAncestor'] == funded['tip'], 'wrong fork point')
            require(audit(branch, b) == audit(branch, c) == rollback, 'reboot changed the pending ledger')

        final = b.act('confirm')
        require(final['height'] == 104 and final['pending'] == 0 and final['connections'] == (2 if early else 1),
                'unexpected peer set during settlement')
        winning = audit(final, b)
        require(winning == audit(final, c), 'surviving ledgers differ')
        if early:
            check_settled(before, pending, a.act('audit 104'), final, winning, sent)
        elif returning:
            a = lab.restore(a, original, initial, final, winning, sent)
            require(audit(final, b) == audit(final, c) == winning, 'reboot changed peer ledgers')

        for node in ((c, a, b) if returning else (c, b)):
            same(final, node.act('halt'))
        return

    def recover(target, ledger, event):
        # Only the scenario command goes to A. Its local disk and the private
        # connection to B supply the transaction and both branch histories.
        back = recovery_action(a, event)
        same(target, back)
        require(back['verified'] and back['loadedAfterSync'] and back['txSentBytes'] == 0 and
                back['txReceivedBytes'] == 0 and back['blockBytes'] > 0 and back['utxoHash'] == ledger and
                back['signedDigest'] == sent['signedDigest'] and back['txid'] == sent['txid'] and
                back['previousTip'] == original['tip'] and back['oldDepth'] == -1 and
                back['replacedBy'] != original['tip'], 'payer did not follow the winning branch')
        require(audit(target, b) == audit(target, c) == ledger, 'rejoin changed the ledger')
        return back

    if return_pending:
        back = recover(branch, rollback, 'resume-twice' if repeat_crash else 'resume-pending')
        require(back['poolBeforeLoad'] and back['walletConfirmations'] == 0 and
                back['sequenceBeforeLoad'] == back['sequenceAfterLoad'] > 0 and
                back['balance'] == debit['balance'], 'payer did not recover its pending change')

    if repeat_crash:
        stopped = recovery_action(a, 'crash-pending')
        require(stopped['signal'] == 'SIGKILL' and stopped['noDump'] and
                stopped['lastTip'] == branch['tip'] and stopped['sequence'] == back['sequenceAfterLoad'],
                'second crash missed the pending state')
        same(branch, b.act('one-peer'))
        empty = recovery_action(a, 'cold-start')
        same({**branch, 'pending': 0}, empty)
        require(empty['noDump'] and empty['wallets'] == 0 and empty['inputUnspent'] and
                not empty['networkactive'] and empty['connections'] == 0 and
                empty['utxoHash'] == rollback, 'second restart was not empty and isolated')
        restored = recovery_action(a, 'restore-pool')
        same(branch, restored)
        require(not restored['networkactive'] and restored['connections'] == 0 and
                restored['sequence'] == empty['sequence'] + 1, 'expected exactly one offline insertion')
        require(audit(branch, b) == audit(branch, c) == rollback, 'peer ledger changed during recovery')
        for snapshot in (stopped, restored):
            require(snapshot['verified'] and snapshot['utxoHash'] == rollback and
                    snapshot['balance'] == debit['balance'] and snapshot['input'] == debit['input'] and
                    snapshot['signedDigest'] == sent['signedDigest'] and snapshot['txid'] == sent['txid'],
                    'pending payment changed across second crash')
        if not mine_offline:
            joined = recovery_action(a, 'rejoin')
            same(branch, joined)
            require(joined['networkactive'] and joined['connections'] == 1 and
                    all(joined[key] == restored[key] for key in
                        ('sequence', 'verified', 'utxoHash', 'balance', 'input', 'signedDigest', 'txid')),
                    'rejoin changed recovered payment')
            require(audit(branch, b) == audit(branch, c) == rollback, 'second rejoin changed the ledger')

    final = b.act('confirm')
    require(final['height'] == 104 and final['pending'] == 0, 'missing reconfirmation')
    winning = audit(final, b)
    require(audit(final, c) == winning, 'receiver ledger mismatch')

    if mine_offline:
        # The miner and recipient already agree on 104. A must still see
        # exactly the same pending payment on 103 without any peer.
        require(final['connections'] == 1, 'payer connected during mining')
        isolated = a.act('still-pending')
        snapshot = {key: value for key, value in restored.items() if key != 'recovery'}
        require(isolated == {**snapshot, 'event': 'still-pending'}, 'offline payment changed')
        caught = recovery_action(a, 'catch-up')
        same(final, caught)
        require(caught['verified'] and caught['utxoHash'] == winning and
                caught['walletBlock'] == final['tip'] and caught['sequence'] == restored['sequence'] + 1 and
                caught['signedDigest'] == sent['signedDigest'] and caught['txid'] == sent['txid'] and
                caught['input'] == debit['input'] and caught['blockBytes'] > 0 and
                caught['txSentBytes'] == caught['txReceivedBytes'] == 0,
                'expected one settlement from the downloaded block')

    if return_pending:
        require(audit(final, a) == winning, 'payer ledger mismatch')
        if mine_offline:
            require(audit(final, b) == audit(final, c) == winning, 'peer ledger changed on catch-up')
    else:
        recover(final, winning, 'resume')
    for node in (c, a, b):
        same(final, node.act('halt'))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('binary', type=Path)
    parser.add_argument('report', type=Path)
    parser.add_argument('--vm-tools', type=Path)
    timing = parser.add_mutually_exclusive_group()
    parser.set_defaults(timing='late')
    timing.add_argument('--return-pending', dest='timing', action='store_const', const='pending',
                        help='Restart A at 103 before B confirms the payment again.')
    timing.add_argument('--repeat-crash', dest='timing', action='store_const', const='repeat',
                        help='Return at 103, stop A again and reload its wallet with networking disabled.')
    timing.add_argument('--mine-offline', dest='timing', action='store_const', const='delayed',
                        help='After two stops, keep A disconnected until B and C confirm the payment.')
    timing.add_argument('--exit-on-resume', dest='timing', action='store_const', const='exit',
                        help='Observe A exit after accepting a recovery command, then settle on B and C.')
    timing.add_argument('--reboot-after-exit', dest='timing', action='store_const', const='reboot',
                        help='Restart the departed payer from the same disk after B and C settle.')
    timing.add_argument('--reboot-while-pending', dest='timing', action='store_const', const='cold',
                        help='Restore the departed payer from disk while the payment is pending at 103.')
    args = parser.parse_args()
    if args.timing in ('reboot', 'cold'):
        from payer_reboot import reboot_lab
        runner = reboot_lab(args, PayerProcesses, GUEST, MODULES)
    elif args.timing == 'exit':
        from payer_exit import exit_lab
        runner = exit_lab(args, PayerProcesses, GUEST, MODULES)
    elif args.vm_tools:
        runner = ReceiveCluster(args.vm_tools, args.binary, GUEST, MODULES, args.report)
    else:
        runner = PayerProcesses(args.binary, args.report)
    with runner as lab:
        exercise(lab, args.timing)
    print('PASS', args.report)
