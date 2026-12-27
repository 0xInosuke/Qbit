"""Recover an unsaved miner mempool twice from independent native peers."""
import argparse
from pathlib import Path
import queue
import subprocess
import sys
import threading

sys.dont_write_bytecode = True
from cluster import Cluster, ROOT, digest, require, same
from pair import MODULES as PAIR_MODULES, PairProcesses
from partition import Local

GUEST = 'lab/loss-guest.mjs'
MODULES = ['lab/pair-guest.mjs', 'lab/miner-process.mjs', 'core/pair-status.mjs', *PAIR_MODULES]


class LossCluster(Cluster):
    def source_hashes(self):
        hashes = super().source_hashes()
        for path in ('lab/pair.py', 'lab/partition.py'):
            hashes[path] = digest(ROOT / path)
        return hashes


class LossProcess(Local):
    def __init__(self, work, binary, name, events, hub):
        self.name, self.events = name, events
        self.lines = queue.Queue()
        data = work / name
        data.mkdir(mode=0o700, exist_ok=True)
        self.vm = subprocess.Popen(['node', ROOT / GUEST, name, binary, data, str(hub)],
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   text=True, errors='replace')
        threading.Thread(target=self._read, daemon=True).start()


class LossProcesses(PairProcesses):
    def source_hashes(self):
        return {name: digest(ROOT / name) for name in
                ['lab/cluster.py', 'lab/partition.py', 'lab/pair.py', 'lab/loss.py', 'lab/accept.py',
                 'link.mjs', 'core/pair-cli.mjs', GUEST, *MODULES]}

    def boot(self, name):
        node = LossProcess(self.work, self.binary, name, self.events, self.hub)
        self.stack.callback(node.close)
        return node


def exercise(lab):
    starts = set()

    def boot(name, prior=None):
        participant = lab.boot(name)
        row = lab.ready(participant, restored=prior is not None)
        require(row['boot'] not in starts, 'reused runtime')
        starts.add(row['boot'])
        if name == 'B':
            require(row['walletCount'] == 0 and row['pending'] == row['connections'] == 0,
                    'expected a wallet-free miner with an empty pool')
        if prior:
            same(dict(prior, pending=0), row)
            require(not row['networkactive'] and row['utxoHash'] == prior['utxoHash'],
                    'miner did not recover its ledger offline')
            require(row['dumpPresent'] == (prior['exit'] == 'clean'), 'unexpected pool file')
        return participant, row

    b, initial = boot('B')
    a, sender = boot('A')
    c, payee = boot('C')
    same(initial, sender)
    same(initial, payee)
    funded = a.act('fund')
    for node in (a, b, c):
        same(funded, node.act('connected'))
    signed = a.act('create ' + payee['recipient'])
    require(signed['pending'] == 2 and signed['height'] == 101, 'missing signed pair')
    pair = signed['pair']

    def check(row, target=signed):
        same(target, row)
        require(row['pair'] == pair, 'different transaction or signature')
        return row

    # Neither the host nor a wallet on B supplies signed transaction bytes.
    receive = check(c.act('pending'))
    middle = check(b.act('pending'))
    send = check(a.act('pending'))
    require(send['txSentBytes'] == middle['txReceivedBytes'] > 0 and
            middle['txSentBytes'] == receive['txReceivedBytes'] > 0, 'incomplete initial relay')

    for source, live in [(c, (a, c)), (a, (c,))]:
        armed = check(b.act('arm'))
        require(armed['connections'] == len(live), 'missing live peers before interruption')
        crashed = check(b.act('halt'))
        require(crashed['exit'] == 'SIGKILL' and not crashed['dumpPresent'], 'wrong interruption')
        for node in live:
            same(signed, node.act('disconnect'))
        b, restored = boot('B', crashed)
        # These public IDs support a negative read while B is still isolated.
        # No transaction, signature, key or block enters B via the host.
        absent = b.act('probe ' + ' '.join(pair['ids']))
        same(restored, absent)
        require(absent['observation'] == 'unobserved' and not absent['networkactive'],
                'miner recovered transactions before a peer reconnected')
        same(restored, b.act('listen'))
        same(signed, source.act('reconnect'))
        b.act('peer ' + source.name)
        check(source.act('relay'))
        recovered = check(b.act('pending'))
        sent = check(source.act('pending'))
        require(recovered['connections'] == 1 and recovered['txSentBytes'] == 0 and
                recovered['txReceivedBytes'] == sent['txSentBytes'] > 0,
                'missing one-source transaction traffic')
        require(recovered['utxoHash'] == restored['utxoHash'], 'mempool changed confirmed ledger')

    same(signed, c.act('reconnect'))
    same(signed, b.act('connected'))
    mined = b.act('mine')
    require(mined['height'] == 102 and mined['pending'] == 0, 'unexpected block')
    audits = [check(node.act('audit 102'), mined) for node in (a, b, c)]
    require(all(row['verified'] for row in audits) and len({row['utxoHash'] for row in audits}) == 1,
            'ledger mismatch')
    for node in (c, a):
        same(mined, node.act('halt'))
    stopped = check(b.act('halt'), mined)
    require(stopped['exit'] == 'clean', 'unclean final miner checkpoint')
    b, final = boot('B', stopped)
    check(final, mined)
    require(final['verified'] and final['utxoHash'] == audits[0]['utxoHash'], 'restart mismatch')
    check(b.act('halt'), mined)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('binary', type=Path)
    parser.add_argument('report', type=Path)
    parser.add_argument('--vm-tools', type=Path)
    args = parser.parse_args()
    with (LossCluster(args.vm_tools, args.binary, GUEST, MODULES, args.report)
          if args.vm_tools else LossProcesses(args.binary, args.report)) as lab:
        exercise(lab)
    print('PASS', args.report)
