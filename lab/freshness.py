"""Verify that receiving and reorganizing a payment preserve the backed-up QBIT pool."""
import argparse
from importlib import import_module
from pathlib import Path
import queue
import subprocess
import sys
import threading

sys.dont_write_bytecode = True
from cluster import ROOT, digest, require
from partition import Local
from receive import ReceiveCluster, exercise
from requests import compare_requests

backup = import_module('backup-set')
GUEST = 'lab/freshness-guest.mjs'
POOL = 'wallet/pool-state.mjs'
MODULES = ['lab/backup-set.py', backup.GUEST, *backup.MODULES, POOL]


class Receiver(Local):
    def __init__(self, work, binary, name, events, hub):
        self.name, self.events = name, events
        self.lines = queue.Queue()
        data = work / name
        data.mkdir(mode=0o700)
        self.vm = subprocess.Popen(['node', ROOT / GUEST, name, binary, data, str(hub)],
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   text=True, errors='replace')
        threading.Thread(target=self._read, daemon=True).start()


class FreshProcesses(backup.BackupProcesses):
    def source_hashes(self):
        return {**super().source_hashes(),
                **{p: digest(ROOT / p) for p in ['lab/freshness.py', GUEST, POOL]}}

    def boot(self, name):
        if name != 'C':
            return super().boot(name)
        node = Receiver(self.work, self.binary, name, self.events, self.hub)
        self.stack.callback(node.close)
        return node


def compare_pools(events):
    # The baseline and every subsequent inventory are compared in C.
    # The host checks only the bounded public projection.
    for row in events:
        if row['id'] == 'C' and 'wallet' in row:
            require(row['poolState'] == dict(size=16, reserve=14, sameInventory=True, sameReserve=True),
                    'receiver pool changed since backup')
        else:
            require('poolState' not in row, 'unexpected pool checkpoint')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('binary', type=Path)
    parser.add_argument('report', type=Path)
    parser.add_argument('--vm-tools', type=Path)
    args = parser.parse_args()
    with (ReceiveCluster(args.vm_tools, args.binary, GUEST, MODULES, args.report)
          if args.vm_tools else FreshProcesses(args.binary, args.report)) as lab:
        exercise(lab)
        compare_requests(lab.events)
        backup.compare_sets(lab.events)
        compare_pools(lab.events)
    print('PASS', args.report)
