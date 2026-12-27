"""Observe a live native payment through a longer competing branch on the same index."""
import argparse
from pathlib import Path
import queue
import subprocess
import sys
import threading

sys.dont_write_bytecode = True
from cluster import Cluster, ROOT, digest, require, same
from partition import Local, Processes, MODULES as PARTITION_MODULES

GUEST = 'lab/explorer-guest.mjs'
MODULES = ['native/index.mjs', 'lab/partition-guest.mjs', *PARTITION_MODULES]


class ExplorerCluster(Cluster):
    def source_hashes(self):
        return {**super().source_hashes(), 'lab/partition.py': digest(ROOT / 'lab/partition.py')}


class ExplorerProcess(Local):
    def __init__(self, work, binary, name, events, hub):
        self.name, self.events = name, events
        self.lines = queue.Queue()
        data = work / name
        data.mkdir(mode=0o700)
        self.vm = subprocess.Popen(['node', ROOT / GUEST, name, binary, data, str(hub)],
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   text=True, errors='replace')
        threading.Thread(target=self._read, daemon=True).start()


class ExplorerProcesses(Processes):
    def source_hashes(self):
        return {**super().source_hashes(), 'lab/explorer.py': digest(ROOT / 'lab/explorer.py'),
                GUEST: digest(ROOT / GUEST), 'native/index.mjs': digest(ROOT / 'native/index.mjs')}

    def boot(self, name):
        node = ExplorerProcess(self.work, self.binary, name, self.events, self.hub)
        self.stack.callback(node.close)
        return node


def exercise(lab):
    b = lab.boot('B')
    initial = lab.ready(b)
    a, c = lab.boot('A'), lab.boot('C')
    same(initial, lab.ready(a))
    recipient = lab.ready(c)
    same(initial, recipient)
    address = recipient['recipient']
    nodes = (a, b, c)
    funded = a.act('fund')
    for node in nodes:
        same(funded, node.act('connected'))
    a.act('disconnect')
    b.act('one-peer')
    sent = a.act('pay ' + address)
    require(sent['pending'] == 1 and sent['height'] == 101, 'missing offline payment')
    a.act('reconnect')
    b.act('connected')
    a.act('announce')

    def compare(target, participants, event):
        ledger = set()
        for node in participants:
            step = 'scan ' + address if event == 'pending' and node == b else event
            row = node.act(step)
            same(target, row)
            require(row['txid'] == sent['txid'], 'different payment')
            if row['pending']:
                require(row['signedDigest'] == sent['signedDigest'], 'signed bytes changed')
            if event != 'pending':
                require(row['verified'], 'ledger verification failed')
                ledger.add(row['utxoHash'])
            if node == b:
                require(row['index']['address'] == address and row['index']['txid'] == sent['txid'],
                        'wrong explorer query')
        require(len(ledger) <= 1, 'ledger disagreement')

    compare(sent, (c, b, a), 'pending')
    c.act('disconnect')
    b.act('one-peer')
    first = b.act('confirm')
    compare(first, (a, b), 'audit 102')
    branch = c.act('compete')
    require(int(branch['chainwork'], 16) > int(first['chainwork'], 16), 'insufficient work')
    c.act('reconnect')
    compare(branch, nodes, 'audit 103')
    final = b.act('confirm')
    compare(final, nodes, 'audit 104')
    # Shut down both outbound wallets before waiting for an idle inbound hub.
    for node in (c, a, b):
        same(final, node.act('halt'))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('binary', type=Path)
    parser.add_argument('report', type=Path)
    parser.add_argument('--vm-tools', type=Path)
    args = parser.parse_args()
    with (ExplorerCluster(args.vm_tools, args.binary, GUEST, MODULES, args.report)
          if args.vm_tools else ExplorerProcesses(args.binary, args.report)) as lab:
        exercise(lab)
    print('PASS', args.report)
