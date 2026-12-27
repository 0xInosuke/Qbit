"""Mine the return before starting recovery, then retry from the new receipt."""
import argparse
from pathlib import Path
import sys

sys.dont_write_bytecode = True
from cluster import require
from payment_displaced import DISPLACED
from reconfirm_trial import ReconfirmTrial
from renew_check_trial import RenewCheckTrial
from settle_trial import run
from supervisor_trial import expect

WORKER = 'lab/payment_late.py'


class LateTrial(ReconfirmTrial):
    scripts = (*ReconfirmTrial.scripts, 'lab/late_trial.py', WORKER)

    def start_reader(self):
        self.worker = WORKER
        self.started_after.append(len(self.lab.events) - 1)
        self.start_settlement('recover-late')
        self.reads = []

    def settle(self, block):
        # Stop at the refusal from the earlier reader. Unlike the live
        # reconfirmation trial, no reader may span the new block.
        RenewCheckTrial.settle(self, block)
        require(self.retry['outcome'] == 'displaced' and self.child is None, 'missing refusal at 112')
        peers = {row['id']: row for row in self.lab.events[-3:]}
        if self.mine:
            peers = self.mine_reconfirmation(peers)
        self.check_publication()

        self.started_after = []
        self.start_reader()
        command = peers['B']['event']
        self.fresh_pair(command, peers)
        self.check_publication()
        if self.mine:
            first = self.finish_reader(peers, retry=False)
            self.start_reader()
            retry = self.finish_reader(peers, retry=True)
        else:
            self.fresh_pair(command, peers)
            expect(self.child, result='displaced', height=112, pending=True, exit=DISPLACED)
            require(self.close_supervisor() == DISPLACED, 'pending payment acknowledged')
            self.check_publication()
            first, retry = self.retry.copy(), None

        audit = []
        for node in 'ABC':
            audit.append(len(self.lab.events))
            require(self.observe(node, command) == peers[node], 'payment changed after late recovery')
        self.reconfirmation = dict(startedAfter=self.started_after, first=first, retry=retry, audit=audit)
        return peers['B']


class PendingControl(LateTrial):
    mine = False
    expected_starts = RenewCheckTrial.expected_starts + 1


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('binary', type=Path)
    parser.add_argument('report', type=Path)
    parser.add_argument('--fork', required=True, choices=['A', 'C'])
    parser.add_argument('--vm-tools', type=Path)
    parser.add_argument('--control', action='store_true', help='leave the return pending at 112')
    args = parser.parse_args()
    run(args, PendingControl if args.control else LateTrial)
    print('PASS', parser.prog)
