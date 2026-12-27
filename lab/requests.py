"""Track two requests of equal value through a receiver restore and a competing branch."""
import argparse
from pathlib import Path
import queue
import subprocess
import sys
import threading

sys.dont_write_bytecode = True
from cluster import ROOT, digest, require
from partition import Local
from receive import ReceiveCluster, ReceiveProcesses, exercise, MODULES as RECEIVE_MODULES

GUEST = 'lab/requests-guest.mjs'
VIEWER_GUEST = 'lab/receiver-view-guest.mjs'
VIEWER = [GUEST, 'lab/receiver-view.mjs', 'wallet/server.mjs', 'wallet/rpc.mjs', 'native/rpc.mjs',
          'shared/rpc-transport.mjs', 'shared/viewer-http.mjs', 'shared/viewer-options.mjs',
          'wallet/public/app.js', 'wallet/public/index.html', 'wallet/public/style.css',
          'wallet/public/favicon.svg']
REQUESTS = ['wallet/requests.mjs', 'wallet/reservations.mjs']
MODULES = ['lab/receive.py', 'lab/receive-guest.mjs', *RECEIVE_MODULES, *REQUESTS]


class RequestProcess(Local):
    def __init__(self, work, binary, name, events, hub, guest):
        self.name, self.events = name, events
        self.lines = queue.Queue()
        data = work / name
        data.mkdir(mode=0o700)
        self.vm = subprocess.Popen(['node', ROOT / guest, name, binary, data, str(hub)],
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   text=True, errors='replace')
        threading.Thread(target=self._read, daemon=True).start()


class RequestProcesses(ReceiveProcesses):
    guest = GUEST

    def source_hashes(self):
        return {**super().source_hashes(),
                **{p: digest(ROOT / p) for p in ['lab/requests.py', GUEST, *REQUESTS]}}

    def boot(self, name):
        node = RequestProcess(self.work, self.binary, name, self.events, self.hub, self.guest)
        self.stack.callback(node.close)
        return node


class ViewerProcesses(RequestProcesses):
    guest = VIEWER_GUEST

    def source_hashes(self):
        return {**super().source_hashes(),
                **{p: digest(ROOT / p) for p in [self.guest, *VIEWER]}}


def compare_requests(events):
    # The P2P exercise already compares the paid output against B's independent
    # index. Only C ever sees the address book. Even the unpaid entry must survive.
    receiver = [row for row in events if row['id'] == 'C']
    ready = receiver[0]
    records = ready['requests']
    require(len(records) == len({r['id'] for r in records}) == len({r['address'] for r in records}) == 2,
            'expected two distinct requests')
    require(records[0]['address'] == ready['recipient'] and
            all(r['expectedSats'] == 700_000_000 for r in records), 'wrong destination or amount')
    observations = [row for row in receiver if 'wallet' in row]
    require([row['event'] for row in observations] ==
            ['backup', 'audit 101', 'audit 102', 'restore', 'audit 103', 'audit 104'],
            'missing request checkpoint')
    for row in observations:
        require(row['requests'] == records, 'request changed across restart or reorganization')
        require(row['untouched'] == dict(address=records[1]['address'], expectedSats=700_000_000,
                                        status='waiting', confirmedSats=0, pendingSats=0, payments=[]),
                'payment associated with the wrong request')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('binary', type=Path)
    parser.add_argument('report', type=Path)
    parser.add_argument('--vm-tools', type=Path)
    parser.add_argument('--viewer', action='store_true',
                        help='Check two local receiving sessions through restore and reorganization.')
    args = parser.parse_args()
    if args.viewer:
        guest, modules, processes = VIEWER_GUEST, [*MODULES, *VIEWER], ViewerProcesses
    else:
        guest, modules, processes = GUEST, MODULES, RequestProcesses
    with (ReceiveCluster(args.vm_tools, args.binary, guest, modules, args.report)
          if args.vm_tools else processes(args.binary, args.report)) as lab:
        exercise(lab)
        compare_requests(lab.events)
    print('PASS', args.report)
