"""Reboot the miner with a pending payment chain, then test a real P2P rollback."""
import argparse
from pathlib import Path
import queue
import subprocess
import sys
import threading

sys.dont_write_bytecode = True
from cluster import Cluster, ROOT, digest, require, same
from partition import Local, Processes

GUEST = 'lab/pair-guest.mjs'
MODULES = ['core/wire-links.mjs', 'core/p2p-node.mjs', 'core/qbit-p2p-32.1.patch',
           'core/keypath.mjs', 'core/bitcoin-rules.mjs', 'core/relay-pair.mjs']


class PairProcess(Local):
    def __init__(self, work, binary, name, events, hub):
        self.name, self.events = name, events
        self.lines = queue.Queue()
        data = work / name
        data.mkdir(mode=0o700, exist_ok=True)
        self.vm = subprocess.Popen(['node', ROOT / GUEST, name, binary, data, str(hub)],
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   text=True, errors='replace')
        threading.Thread(target=self._read, daemon=True).start()


class PairProcesses(Processes):
    def source_hashes(self):
        return {name: digest(ROOT / name) for name in
                ['lab/cluster.py', 'lab/partition.py', 'lab/pair.py', 'lab/accept.py',
                 'link.mjs', 'core/pair-cli.mjs', GUEST, *MODULES]}

    def boot(self, name):
        node = PairProcess(self.work, self.binary, name, self.events, self.hub)
        self.stack.callback(node.close)
        return node

    def ready(self, node, restored=False):
        row = super().ready(node)
        require(row['restored'] == restored, 'wrong process data directory')
        return row


def exercise(lab):
    def boot(name, old=None):
        node = lab.boot(name)
        row = lab.ready(node, restored=old is not None)
        if old:
            require(row['boot'] != old['boot'] and row['restored'] and row['connections'] == 0,
                    'invalid cold start')
            same(old, row)
        return node, row

    b, hub = boot('B')
    a, sender = boot('A')
    c, payee = boot('C')
    same(sender, hub)
    same(payee, hub)
    funded = a.act('fund')
    for node in (a, b, c):
        same(funded, node.act('connected'))
    same(funded, c.act('disconnect'))
    b.act('one-peer')
    sent = a.act('create ' + payee['recipient'])
    require(sent['height'] == 101 and sent['pending'] == 2, 'missing signed pair')

    def check_pair(row, target):
        same(target, row)
        require(sent['pair'] == row['pair'], 'transaction or witness changed')
        return row

    def audit(nodes, target):
        rows = [check_pair(node.act('audit ' + str(target['height'])), target) for node in nodes]
        require(all(row['verified'] for row in rows) and len({r['utxoHash'] for r in rows}) == 1,
                'independent ledger checks disagree')
        return rows[0]['utxoHash']

    recv = check_pair(b.act('pending'), sent)
    src = check_pair(a.act('pending'), sent)
    require(src['txSentBytes'] == recv['txReceivedBytes'] > 0, 'sender relay missing')
    same(funded, c.act('empty'))
    a.act('disconnect')
    b.act('alone')
    old = b.act('halt')
    b, recovered = boot('B', old)
    check_pair(recovered, sent)
    require(recovered['loadedFromDisk'] and recovered['txReceivedBytes'] == 0, 'no isolated reload')
    b.act('listen')
    early = c.act('reconnect')
    require(early['pending'] in (0, 1, 2), 'unexpected pair size')
    same(dict(funded, pending=early['pending']), early)
    b.act('one-peer')
    check_pair(b.act('relay'), sent)
    dest = check_pair(c.act('pending'), sent)
    hub = check_pair(b.act('pending'), sent)
    require(hub['txSentBytes'] == dest['txReceivedBytes'] > 0, 'recipient relay missing')

    first = b.act('mine')
    require(first['height'] == 102 and first['pending'] == 0, 'missing first block')
    audit((b, c), first)
    fork = a.act('fork')
    require(fork['pair'] == sent['pair'], 'sender lost its pending pair')
    require(fork['height'] == 103 and fork['pending'] == 2 and
            int(fork['chainwork'], 16) > int(first['chainwork'], 16), 'invalid competing chain')
    a.act('reconnect')
    b.act('connected')
    audit((a, b, c), fork)
    final = b.act('mine')
    require(final['height'] == 104 and final['pending'] == 0, 'pair not mined again')
    digest = audit((a, b, c), final)
    stopped = c.act('halt')
    c, restored = boot('C', stopped)
    check_pair(restored, final)
    require(restored['utxoHash'] == digest and restored['verified'],
            'receiver ledger changed after restart')
    for node in (c, b, a):
        same(final, node.act('halt'))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('binary', type=Path)
    parser.add_argument('report', type=Path)
    parser.add_argument('--vm-tools', type=Path)
    args = parser.parse_args()
    with (Cluster(args.vm_tools, args.binary, GUEST, MODULES, args.report)
          if args.vm_tools else PairProcesses(args.binary, args.report)) as lab:
        exercise(lab)
    print('PASS', args.report)
