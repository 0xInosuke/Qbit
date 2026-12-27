"""Restore the recipient's wallet and reservation book from one pinned backup set."""
import argparse
from pathlib import Path
import queue
import subprocess
import sys
import threading

sys.dont_write_bytecode = True
from cluster import ROOT, digest, require
from partition import Local
from receive import ReceiveCluster, exercise
from requests import RequestProcesses, compare_requests, MODULES as REQUEST_MODULES

GUEST = 'lab/backup-set-guest.mjs'
EXTRA = ['wallet/backup-set.mjs', 'wallet/request-backup.mjs']
MODULES = ['lab/requests.py', 'lab/requests-guest.mjs', *REQUEST_MODULES, *EXTRA]


class BackupProcess(Local):
    def __init__(self, work, binary, name, events, hub):
        self.name, self.events = name, events
        self.lines = queue.Queue()
        data = work / name
        data.mkdir(mode=0o700)
        self.vm = subprocess.Popen(['node', ROOT / GUEST, name, binary, data, str(hub)],
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   text=True, errors='replace')
        threading.Thread(target=self._read, daemon=True).start()


class BackupProcesses(RequestProcesses):
    def source_hashes(self):
        return {**super().source_hashes(),
                **{p: digest(ROOT / p) for p in ['lab/backup-set.py', GUEST, *EXTRA]}}

    def boot(self, name):
        node = BackupProcess(self.work, self.binary, name, self.events, self.hub)
        self.stack.callback(node.close)
        return node


def compare_sets(events):
    for row in events:
        if row['id'] != 'C' or 'wallet' not in row:
            require('backupSet' not in row, 'unexpected backup field')
            continue
        expected = dict(requestCount=2, reservationCount=2, sourceVerified=True,
                        book='recovered' if row['restored'] else 'original')
        if row['event'] == 'backup':
            expected.update(wrongFingerprintRejected=True)
        if row['event'] == 'restore':
            expected.update(originalBookDetached=True, wrongCopyRejected=True,
                            destinationStayedEmpty=True, independentCopy=True)
        require(row['backupSet'] == expected, 'incomplete backup or recovery checks')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('binary', type=Path)
    parser.add_argument('report', type=Path)
    parser.add_argument('--vm-tools', type=Path)
    args = parser.parse_args()
    with (ReceiveCluster(args.vm_tools, args.binary, GUEST, MODULES, args.report)
          if args.vm_tools else BackupProcesses(args.binary, args.report)) as lab:
        exercise(lab)
        compare_requests(lab.events)
        compare_sets(lab.events)
    print('PASS', args.report)
