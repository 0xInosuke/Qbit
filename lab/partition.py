"""Wallet rebroadcast and confirmation rollback on isolated native nodes."""
import argparse
import contextlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import threading

sys.dont_write_bytecode = True
from cluster import Cluster, LAB, ROOT, Guest, digest, require, same, save, utc
import queue

GUEST = 'lab/partition-guest.mjs'
MODULES = ['core/wire-links.mjs', 'core/p2p-node.mjs', 'core/qbit-p2p-32.1.patch', 'core/reannounce.mjs']


class Local(Guest):
    """Reuse the same line protocol with isolated processes on one trusted host."""
    def __init__(self, work, binary, name, events, hub):
        self.name, self.events = name, events
        self.lines = queue.Queue()
        data = work / name
        data.mkdir(mode=0o700)
        self.vm = subprocess.Popen(['node', ROOT / GUEST, name, binary, data, str(hub)],
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   text=True, errors='replace')
        threading.Thread(target=self._read, daemon=True).start()

    def close(self):
        if self.vm.poll() is None:
            self.vm.stdin.close()
            # The guest owns the native daemon and awaits shutdown in finally.
            self.vm.wait(timeout=150)
        self.vm.stdout.close()


class Processes:
    def __init__(self, binary, report):
        self.binary, self.report = binary.resolve(), report.resolve()
        self.events, self.stack = [], contextlib.ExitStack()
        self.daemon = digest(self.binary)
        self.started = utc()
        self.hub = 0
        self.hashes = self.source_hashes()

    def source_hashes(self):
        return {name: digest(ROOT / name) for name in
                ['lab/cluster.py', 'lab/partition.py', 'lab/accept.py', 'link.mjs', GUEST, *MODULES]}

    def __enter__(self):
        require(not self.report.exists(), 'use a fresh report')
        self.work = Path(self.stack.enter_context(tempfile.TemporaryDirectory(prefix='qbit-local-')))
        return self

    def boot(self, name):
        node = Local(self.work, self.binary, name, self.events, self.hub)
        self.stack.callback(node.close)
        return node

    def ready(self, node):
        row = node.act('ready')
        if node.name == 'B':
            self.hub = row['endpoint']
        require(row['node'].startswith('v24.') and row['core'] == 320100, 'wrong runtime')
        return row

    def __exit__(self, kind, value, trace):
        self.stack.close()
        if kind is None:
            require(self.source_hashes() == self.hashes and digest(self.binary) == self.daemon,
                    'test inputs changed during run')
            save(self.report, dict(result='pass', started_utc=self.started, completed_utc=utc(),
                 topology='Three local processes, native loopback P2P',
                 daemon_sha256=self.daemon, source_sha256=self.hashes, events=self.events,
                 clean_shutdown=True))


def exercise(lab):
    b = lab.boot('B')
    miner = lab.ready(b)
    a, c = lab.boot('A'), lab.boot('C')
    sender, recipient = lab.ready(a), lab.ready(c)
    same(sender, miner)
    same(miner, recipient)
    nodes = (a, b, c)
    funded = a.act('fund')
    require(funded['height'] == 101, 'funding failed')
    for node in nodes:
        same(funded, node.act('connected'))
    a.act('disconnect')
    b.act('one-peer')
    sent = a.act('pay ' + recipient['recipient'])
    require(sent['pending'] == 1 and not sent['networkactive'], 'wrong offline payment state')
    for node in (b, c):
        same(funded, node.act('observe'))
    a.act('reconnect')
    b.act('connected')
    # Record the actual pre-retry state. A brief empty observation cannot
    # predict whether a native periodic rebroadcast will succeed later.
    b.act('observe')
    c.act('observe')
    retry = a.act('announce')
    same(sent, retry)
    pending = [node.act('pending') for node in (c, b, a)]
    for row in [retry, *pending]:
        same(sent, row)
        require(row['txid'] == sent['txid'] and row['signedDigest'] == sent['signedDigest'],
                'transaction bytes changed')
    dest, middle, source = pending
    require(source['txSentBytes'] == middle['txReceivedBytes'] > 0 and
            middle['txSentBytes'] == dest['txReceivedBytes'] > 0, 'wire relay not observed')

    def audit(target, participants):
        digests = set()
        for node in participants:
            row = node.act('audit ' + str(target['height']))
            same(target, row)
            require(row['verified'] and row['txid'] == sent['txid'], 'transaction mismatch')
            digests.add(row['utxoHash'])
        require(len(digests) == 1, 'ledger mismatch')

    c.act('disconnect')
    b.act('one-peer')
    first = b.act('confirm')
    require(first['height'] == 102 and first['pending'] == 0, 'wrong initial confirmation')
    audit(first, (a, b))
    branch = c.act('compete')
    require(branch['height'] == 103 and branch['pending'] == 1 and
            int(branch['chainwork'], 16) > int(first['chainwork'], 16), 'unexpected competing chain')
    c.act('reconnect')
    audit(branch, nodes)
    final = b.act('confirm')
    require(final['height'] == 104 and final['pending'] == 0, 'reconfirmation failed')
    audit(final, nodes)
    for node in reversed(nodes):
        same(final, node.act('halt'))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('binary', type=Path)
    parser.add_argument('report', type=Path)
    parser.add_argument('--vm-tools', type=Path)
    args = parser.parse_args()
    with (Cluster(args.vm_tools, args.binary, GUEST, MODULES, args.report)
          if args.vm_tools else Processes(args.binary, args.report)) as cluster:
        exercise(cluster)
    print('PASS', args.report)
