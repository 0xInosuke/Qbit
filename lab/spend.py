"""Follow a restored receiver spending its only receipt on private native P2P."""
import argparse
from pathlib import Path
import queue
import subprocess
import sys
import threading

sys.dont_write_bytecode = True
from cluster import Cluster, ROOT, digest, require, same
from partition import Local, Processes

GUEST = 'lab/spend-guest.mjs'
MODULES = [
    'lab/startup-report.mjs',
    'lab/miner-process.mjs', 'lab/return-relay.mjs', 'core/reannounce.mjs',
    'lab/return-recovery.mjs', 'lab/return-gate.mjs', 'lab/interrupt-recovery.mjs',
    'lab/partition.py', 'lab/spend-ledger.mjs', 'lab/spend-index.mjs',
    'native/index.mjs', 'native/receipt.mjs', 'native/rpc.mjs',
    'wallet/receive.mjs', 'wallet/snapshot.mjs', 'wallet/rpc.mjs', 'wallet/requests.mjs',
    'wallet/reservations.mjs', 'shared/rpc-transport.mjs', 'core/wire-links.mjs',
    'core/p2p-node.mjs', 'core/qbit-p2p-32.1.patch',
]


class SpendProcess(Local):
    def __init__(self, lab, name):
        self.name, self.events = name, lab.events
        self.lines = queue.Queue()
        data = lab.work / name
        data.mkdir(mode=0o700)
        self.vm = subprocess.Popen(['node', ROOT / GUEST, name, lab.binary, data, str(lab.hub)],
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   text=True, errors='replace')
        threading.Thread(target=self._read, daemon=True).start()


class SpendProcesses(Processes):
    def source_hashes(self):
        files = ['lab/spend.py', 'lab/cluster.py', 'lab/accept.py', 'link.mjs', GUEST, *MODULES]
        return {path: digest(ROOT / path) for path in files}

    def boot(self, name):
        node = SpendProcess(self, name)
        self.stack.callback(node.close)
        return node


def compare(reference, rows):
    for row in rows:
        same(reference, row)
        require(row['verified'] is True, 'ledger verification failed')
        for field in ('credit', 'spend', 'utxoHash', 'onChain', 'available'):
            require(row[field] == rows[0][field], 'inconsistent ' + field)


def recover_once(nodes, before, *, again, mine):
    a, b, c = nodes
    suffix = '-again' if again else ''
    crash = c.act('crash' + suffix)
    require(crash['lastTip'] == before['tip'] and crash['utxoHash'] == before['utxoHash'] and
            crash['signedDigest'] == before['spend']['signedDigest'], 'wrong crash checkpoint')
    if again:
        require(not crash['networkactive'] and crash['connections'] == crash['forwarded'] == 0 and
                crash['sequence'] == before['sequence'], 'sender changed before second crash')
    down = b.act('still-down' if again else 'sender-down')
    same(before, down)
    require(down['connections'] == 1, 'sender did not disconnect')
    mined = None
    if mine:
        mined = b.act('remine')
        require(mined['connections'] == 1, 'sender present while mining')
        same(mined, a.act('mined-away'))

    cold = c.act('cold' + suffix)
    require(cold['tip'] == before['tip'] and cold['utxoHash'] == before['utxoHash'] and
            cold['walletCount'] == cold['pending'] == 0, 'unexpected cold state')
    recovered = c.act('recovered' + suffix)
    for row in (cold, recovered):
        require(not row['networkactive'] and row['connections'] == row['forwarded'] == 0,
                'sender could receive peer data during recovery')
    compare(before, [before, recovered])
    require(recovered['sequence'] == cold['sequence'] + 1 and recovered['wallet'] == before['wallet']
            and recovered['branch'] == before['branch'], 'wallet recovery mismatch')

    return recovered, mined


def restart_miner(a, b, before):
    isolated = a.act('isolate-payer')
    same(before, isolated)
    require(not isolated['networkactive'] and isolated['connections'] == 0, 'payer still online')
    crash = b.act('miner-crash')
    require(crash['signal'] == 'SIGKILL' and not crash['networkactive'] and crash['connections'] == 0
            and crash['lastTip'] == before['tip'] and crash['utxoHash'] == before['utxoHash']
            and crash['signedDigest'] == before['spend']['signedDigest'], 'wrong miner checkpoint')
    cold = b.act('miner-cold')
    same({**before, 'pending': 0}, cold)
    require(cold['walletCount'] == cold['connections'] == 0 and cold['noDump'] and cold['verified']
            and cold['utxoHash'] == before['utxoHash'] and cold['sequence'] == 1, 'miner not empty')


def check_payment(row, before):
    same(before, row)
    require(row['networkactive'] and row['connections'] == 1 and row['txid'] == before['spend']['txid']
            and row['signedDigest'] == before['spend']['signedDigest'], 'wrong return on sole link')


def miner_has_return(row, before):
    pending = row['pending']
    require(type(pending) is int and pending in (0, 1) and row['connections'] == 1
            and row['networkactive'] and row['sequence'] == 1 + pending
            and row['txSentBytes'] == 0 and row['txReceivedBytes'] == 5428 * pending,
            'unexpected miner state')
    if pending:
        check_payment(row, before)
    else:
        same({**before, 'pending': 0}, row)
        require(row['txid'] is None and row['signedDigest'] is None, 'unexpected delivery')
    return bool(pending)


def unresolved_sender(row, calls=1):
    require(row['walletLocked'] is True and type(row['sendCalls']) is int
            and row['sendCalls'] == calls and row['delivery'] == 'unknown',
            'unexpected wallet state during relay')


def retry_without_reply(b, c, before, *, deferred=False):
    attempt = c.act('defer-return' if deferred else 'retry-without-reply')
    check_payment(attempt, before)
    unresolved_sender(attempt, calls=0 if deferred else 1)
    require(attempt.get('dispatchDeferred', False) is deferred
            and attempt.get('replyWithheld', False) is (not deferred)
            and attempt['explicitRetry'] is True and attempt['previewOnly'] is True
            and attempt['outboundPaused'] is True, 'missing reply fault')
    # A local send, even one accepted by Core, cannot establish peer delivery.
    pending = b.act('receipt-pending')
    require(not miner_has_return(pending, before) and pending['samePeer'] is True
            and pending['delivery'] == 'unknown', 'missing unresolved interval')


def relay_decision(b, c, before, controlled, lost_reply, *, deferred=False):
    observed = b.act('observe-relay')
    require(observed['elapsedMs'] >= observed['windowMs'] == 15_000 and
            observed['automatic'] is miner_has_return(observed, before), 'invalid observation window')
    if observed['automatic']:
        require(not lost_reply, 'delivery preceded reply fault')
        return 'none'

    # Delivery can race an empty observation. In the controlled case let
    # one real announcement traverse the sole link before the second read.
    if controlled:
        release = c.act('release-return')
        check_payment(release, before)
        require(release['previewOnly'] and release['controlledRelease'], 'missing controlled release')
    check = b.act('recheck-late' if controlled else 'recheck-relay')
    present = miner_has_return(check, before)
    require(check['samePeer'] is True and check['retrySuppressed'] is present, 'invalid retry decision')
    if present:
        require(not lost_reply, 'delivery preceded reply fault')
        return 'release' if controlled else 'none'
    require(not controlled, 'controlled release failed to arrive')
    if lost_reply:
        retry_without_reply(b, c, before, deferred=deferred)
    else:
        attempt = c.act('retry-return')
        check_payment(attempt, before)
        require(attempt['previewOnly'] and attempt['explicitRetry'], 'missing explicit retry')
    return 'retry'


def interrupted_receipt(b, before):
    row = b.act('receipt-interrupted')
    same(before, row)
    require(row['networkactive'] is True and row['connections'] == 1 and row['samePeer'] is True
            and row['delivery'] == 'unknown' and row['txReceivedBytes'] == 5428
            and row['txSentBytes'] == 0, 'unexpected interrupted relay')
    return row


def retained_payment(row, before, peer='peerChanged'):
    check_payment(row, before)
    require(row[peer] is True and row['txReceivedBytes'] == row['txSentBytes'] == 0
            and row['sequence'] == 2, 'unexpected transfer or pool change on reconnect')


def reconnect_return(b, c, before, *, drop=False, calls=1):
    down = c.act('drop-return' if drop else 'return-disconnected')
    same(before, down)
    unresolved_sender(down, calls)
    require(down['connections'] == 0 and down['networkactive'] is False, 'sender still connected')
    if drop:
        require(down['outboundPaused'] is False and down['discarded'] is True
                and down['txReceivedBytes'] == down['txSentBytes'] == 0, 'invalid pre-delivery cut')

    alone = b.act('miner-unlinked')
    same({**before, 'pending': 0} if drop else before, alone)
    require(alone['connections'] == 0 and alone['networkactive'] is True
            and alone['delivery'] == 'unknown', 'old connection still active')
    sender = c.act('return-reconnected')
    retained_payment(sender, before)
    unresolved_sender(sender, calls)
    if not drop:
        receipt = b.act('receipt-recovered')
        retained_payment(receipt, before)
        require(receipt['delivery'] == 'received', 'unresolved miner receipt')


def replacement_attempt(c, before, command):
    attempt = c.act(command)
    check_payment(attempt, before)
    require(attempt['samePeer'] is True and attempt['explicitRetry'] is True
            and attempt['previewOnly'] is True, 'unexpected replacement dispatch')
    return attempt


def release_retry(c, before, command):
    attempt = replacement_attempt(c, before, command)
    unresolved_sender(attempt)
    require(attempt['replyWithheld'] is True and 'retrySuppressed' not in attempt,
            'missing deferred dispatch')


def guarded_fallback(c, before, racing):
    # A change in C's counters can cancel the send. It cannot prove receipt
    # at B. The caller must still reconcile both ends before bringing A back.
    attempt = replacement_attempt(c, before, 'guard-return' if racing else 'reannounce-return')
    require('replyWithheld' not in attempt, 'unexpected fallback reply')
    if attempt.get('retrySuppressed') is True:
        unresolved_sender(attempt)
        require(attempt['sequence'] == 2 and attempt['txSentBytes'] == 5428
                and type(attempt['txReceivedBytes']) is int and attempt['txReceivedBytes'] == 0,
                'unexpected sender traffic before fallback')
        return 1
    require(not racing and 'retrySuppressed' not in attempt, 'fallback was not suppressed')
    unresolved_sender(attempt, calls=2)
    return 2


def recover_dropped_return(b, c, before, *, reannounce, deferred=False, racing=False):
    """Return the expected number of sends, or None for an unresolved hold."""
    reconnect_return(b, c, before, drop=True, calls=0 if deferred or racing else 1)
    observed = b.act('observe-replacement')
    require(not miner_has_return(observed, before) and observed['peerChanged'] is True
            and observed['delivery'] == 'unknown' and observed['automatic'] is False
            and observed['elapsedMs'] >= observed['windowMs'] == 15_000, 'invalid replacement observation')
    # The two controlled cases release C's first request on opposite
    # sides of B's last empty-pool check.
    if deferred:
        release_retry(c, before, 'release-deferred')
    check = b.act('recheck-arrival' if deferred else 'recheck-replacement')
    present = miner_has_return(check, before)
    require(check['samePeer'] is True and check['retrySuppressed'] is present
            and check['delivery'] == ('received' if present else 'unknown'),
            'invalid replacement retry decision')
    if present:
        require(not racing, 'payment arrived before the scheduled dispatch')
        return 1
    require(not deferred, 'deferred payment failed to arrive')

    # Even two empty reads cannot authorize sending the signed bytes again.
    if not reannounce:
        held = c.act('hold-return')
        retained_payment(held, before, 'samePeer')
        unresolved_sender(held)
        return None
    if racing:
        release_retry(c, before, 'release-racing')
    return guarded_fallback(c, before, racing)


def restore_relay(nodes, before, controlled=False, *, lost_reply=False, reconnect=False,
                  drop=False, reannounce=False, deferred=False, racing=False):
    a, b, c = nodes
    require(not (controlled and lost_reply), 'incompatible relay scenarios')
    require(not reconnect or lost_reply, 'reconnection requires a withheld reply')
    require(not drop or (lost_reply and not reconnect), 'invalid pre-delivery cut')
    require(not reannounce or drop, 'reannouncement requires a pre-delivery cut')
    require(not (deferred and racing), 'incompatible dispatch timings')
    require(not (deferred or racing) or reannounce, 'deferred dispatch requires an enabled fallback')
    decision = relay_decision(b, c, before, controlled, lost_reply, deferred=deferred or racing)
    calls = int(decision != 'none')
    if drop:
        calls = recover_dropped_return(b, c, before, reannounce=reannounce, deferred=deferred, racing=racing)
        if calls is None:
            return False
    elif lost_reply:
        resumed = c.act('resume-return')
        check_payment(resumed, before)
        unresolved_sender(resumed)
        require(resumed['outboundPaused'] is False, 'outbound stream still paused')
    if reconnect:
        received = interrupted_receipt(b, before)
    else:
        received = b.act('relay-received')
        require(miner_has_return(received, before), 'miner did not receive return')
        if drop:
            require(received['samePeer'] is True and received['delivery'] == 'received',
                    'missing replacement miner receipt')
    sent = c.act('relay-sent')
    check_payment(sent, before)
    require(sent['sequence'] == 2 and sent['txSentBytes'] == received['txReceivedBytes']
            and sent['txReceivedBytes'] == 0, 'missing return relay')
    require(sent['announcement'] == decision and type(sent['sendCalls']) is int
            and sent['sendCalls'] == calls and sent.get('replyWithheld', False) is lost_reply,
            'unexpected wallet announcement')
    if drop:
        require(sent['samePeer'] is True and sent['walletLocked'] is True, 'unexpected reannouncement link')
    if reconnect:
        reconnect_return(b, c, before)
    same(before, a.act('restore-payer'))
    return True


def interrupt_sender(nodes, before, recovery, twice, relay=None):
    _, b, c = nodes
    # Keep B at 104 through the first restart. Only the final outage may
    # include a new block, so the second crash always interrupts a live return.
    if twice:
        before, _ = recover_once(nodes, before, again=False, mine=False)
    _, mined = recover_once(nodes, before, again=twice, mine=recovery == 'confirmed')
    if relay:
        restart_miner(nodes[0], b, before)
    rejoined = c.act('rejoin 105' if mined else 'rejoin 104')
    same(mined or before, rejoined)
    require((rejoined['blockBytes'] > 0) == bool(mined), 'unexpected block transfer')
    if relay:
        drop = relay in ('drop', 'reannounce', 'arrival', 'race')
        delivered = restore_relay(nodes, before, controlled=relay == 'late',
                                  lost_reply=drop or relay in ('lost', 'reconnect'),
                                  reconnect=relay == 'reconnect', drop=drop,
                                  reannounce=relay in ('reannounce', 'arrival', 'race'),
                                  deferred=relay == 'arrival', racing=relay == 'race')
        if not delivered:
            return None
    return mined or b.act('remine')


def switch_branch(nodes, fork, pending, recovery, twice, relay):
    a, b, c = nodes
    offline, online = (a, c) if fork == 'A' else (c, a)
    isolated = offline.act('disconnect')
    same(pending[0], isolated)
    require(not isolated['networkactive'] and isolated['connections'] == 0, 'peer still online')
    require(b.act('one-peer')['connections'] == 1, 'unexpected miner peers')
    mined = b.act('mine-spend')
    first = [peer.act('first-confirmed') for peer in (b, online)]
    compare(mined, first)
    require(first[0]['spend'] == pending[0]['spend'], 'unexpected initial confirmation')

    competing = offline.act('compete')
    require(not competing['networkactive'] and competing['connections'] == 0, 'isolation lost')
    require(competing['chainwork'] > mined['chainwork'] and
            competing['branch']['creditBlock'] == pending[0]['tip'] and
            competing['branch']['block103'] != mined['tip'], 'invalid competing branch')
    same(competing, offline.act('reconnect'))
    returned = [peer.act('rolled-back') for peer in nodes]
    compare(competing, returned)
    for peer, before, after in zip(nodes, pending, returned):
        require(after['branch'] == {**competing['branch'], 'orphan': None if peer is offline else mined['tip']},
                'wrong replacement branch')
        require(before['credit'] == after['credit'] and before['spend'] == after['spend'],
                'payment changed on rollback')
        if peer is not b:
            for field in ('spendableSats', 'pendingSats'):
                require(before['wallet'][field] == after['wallet'][field], 'wallet failed to roll back')
    block = interrupt_sender(nodes, returned[2], recovery, twice, relay) if recovery else b.act('remine')
    if block is None:
        require(relay == 'drop', 'unresolved delivery outside the hold control')
        for peer in (c, a, b):
            halted = peer.act('halt')
            same({**competing, 'pending': int(peer is not b)}, halted)
            require(halted['daemonStopped'] is True and halted['networkactive'] is (peer is not a)
                    and halted['connections'] == int(peer is c), 'unexpected shutdown after held return')
        return None
    final = [peer.act('reconfirmed') for peer in nodes]
    for prior, row in zip(returned, final):
        require(prior['branch'] == row['branch'], 'reconfirmation changed branch')
    return block, final


def exercise(lab, fork, recovery, twice, relay, *, after_settlement=None):
    b = lab.boot('B')
    genesis = lab.ready(b)
    a, c = lab.boot('A'), lab.boot('C')
    payer, receiver = lab.ready(a), lab.ready(c)
    same(genesis, payer)
    same(genesis, receiver)
    funded = a.act('fund')
    for node in (a, b, c):
        same(funded, node.act('connected'))

    # Only public destinations cross the command pipe. Poll the far end
    # before inspecting the miner's transaction relay counters.
    payment = a.act('pay ' + receiver['recipient'])
    first = [node.act('credit-pending') for node in (c, b, a)]
    compare(payment, first)
    require(first[0]['credit']['txid'] == payment['txid'], 'unexpected credit')
    require(first[2]['txSentBytes'] == first[1]['txReceivedBytes'] > 0 and
            first[1]['txSentBytes'] == first[0]['txReceivedBytes'] > 0, 'credit relay missing')
    block = b.act('mine-credit')
    confirmed = [node.act('credited') for node in (a, b, c)]
    restored = c.act('restore')
    compare(block, [*confirmed, restored])
    require(restored['wallet'] == confirmed[2]['wallet'] and restored['credit'] == first[0]['credit'],
            'receipt changed on restore')

    payment = c.act('spend ' + payer['returnAddress'])
    second = [node.act('spend-pending') for node in (a, b, c)]
    compare(payment, second)
    require(second[0]['spend']['txid'] == payment['txid'], 'unexpected return payment')
    require(second[2]['txSentBytes'] == second[1]['txReceivedBytes'] - first[1]['txReceivedBytes'] > 0 and
            second[0]['txReceivedBytes'] == second[1]['txSentBytes'] - first[1]['txSentBytes'] > 0,
            'return relay missing')
    if fork:
        result = switch_branch((a, b, c), fork, second, recovery, twice, relay)
        if result is None:
            return
        block, final = result
    else:
        block = b.act('mine-spend')
        final = [node.act('settled') for node in (a, b, c)]
    compare(block, final)
    if relay == 'reconnect':
        require(all(row['txReceivedBytes'] == row['txSentBytes'] == 0 for row in final),
                'duplicate transaction traffic after reconnect')
    require(final[0]['spend'] == second[0]['spend'] and final[0]['credit'] == restored['credit'],
            'settled payment changed')
    require(final[2]['wallet']['spendableSats'] == final[1]['index']['changeAccount']['spendableSats'],
            'restored wallet and explorer disagree')
    if after_settlement is not None:
        block = after_settlement(block)
    for node in (c, a, b):
        same(block, node.act('halt'))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('binary', type=Path)
    parser.add_argument('report', type=Path)
    parser.add_argument('--vm-tools', type=Path)
    parser.add_argument('--fork', choices=['A', 'C'],
                        help='Isolate this wallet and mine an alternative branch without the return.')
    parser.add_argument('--recovery', choices=['pending', 'confirmed'],
                        help='Interrupt C after rollback and mine after rejoin or during the outage.')
    parser.add_argument('--twice', action='store_true',
                        help='Interrupt C again after locked wallet recovery, before reconnecting.')
    parser.add_argument('--empty-miner', action='store_true',
                        help='Isolate A, restart B and allow one explicit C retry after 15 seconds.')
    fault = parser.add_mutually_exclusive_group()
    fault.add_argument('--late-relay', action='store_true',
                       help='Release the original return between the empty observation and retry check.')
    fault.add_argument('--lost-reply', action='store_true',
                       help='Withhold the retry reply and wait for independent proof of delivery.')
    cut = parser.add_mutually_exclusive_group()
    cut.add_argument('--reconnect-reply', action='store_true',
                     help='Replace the peer connection before checking the retained return.')
    cut.add_argument('--drop-before-delivery', action='store_true',
                     help='Drop the paused connection and leave the return unresolved by default.')
    parser.add_argument('--reannounce-on-empty', action='store_true',
                        help='Allow one more announcement after the replacement miner link stays empty.')
    timing = parser.add_mutually_exclusive_group()
    timing.add_argument('--defer-until-recheck', action='store_true',
                        help='Hold the first RPC until the replacement observation ends and require receipt.')
    timing.add_argument('--defer-past-recheck', action='store_true',
                        help='Release the first RPC after the final empty check and require fallback cancellation.')
    args = parser.parse_args()
    if args.reconnect_reply and not args.lost_reply:
        parser.error('--reconnect-reply requires --lost-reply.')
    if args.drop_before_delivery and not args.lost_reply:
        parser.error('--drop-before-delivery requires --lost-reply.')
    if args.reannounce_on_empty and not args.drop_before_delivery:
        parser.error('--reannounce-on-empty requires --drop-before-delivery.')
    if args.defer_until_recheck and not args.reannounce_on_empty:
        parser.error('--defer-until-recheck requires --reannounce-on-empty.')
    if args.defer_past_recheck and not args.reannounce_on_empty:
        parser.error('--defer-past-recheck requires --reannounce-on-empty.')
    if args.lost_reply and not args.empty_miner:
        parser.error('--lost-reply requires --empty-miner.')
    if args.late_relay and not args.empty_miner:
        parser.error('--late-relay requires --empty-miner.')
    if args.empty_miner and args.recovery != 'pending':
        parser.error('--empty-miner requires --recovery pending.')
    if args.twice and not args.recovery:
        parser.error('--twice requires --recovery pending or confirmed.')
    if args.recovery and args.fork != 'A':
        parser.error('Recovery requires --fork A so the returning wallet observes the rollback.')
    with (Cluster(args.vm_tools, args.binary, GUEST, MODULES, args.report)
          if args.vm_tools else SpendProcesses(args.binary, args.report)) as lab:
        relay = 'normal' if args.empty_miner else None
        if args.late_relay:
            relay = 'late'
        elif args.defer_until_recheck:
            relay = 'arrival'
        elif args.defer_past_recheck:
            relay = 'race'
        elif args.drop_before_delivery:
            relay = 'reannounce' if args.reannounce_on_empty else 'drop'
        elif args.lost_reply:
            relay = 'reconnect' if args.reconnect_reply else 'lost'
        exercise(lab, args.fork, args.recovery, args.twice, relay)
    print('PASS', args.report)
