"""Mine an empty block between peer reads and recover in a fresh process."""
import argparse
from pathlib import Path
import sys

sys.dont_write_bytecode = True
from cluster import require, same
from depth_trial import DepthTrial
from payment_moving import ADVANCED
from renew_check_trial import RenewCheckTrial
from settle_trial import run
from supervisor_trial import expect

WORKER = 'lab/payment_moving.py'


class MovingTrial(DepthTrial):
    scripts = (*DepthTrial.scripts, 'lab/moving_trial.py', WORKER)
    expected_starts = DepthTrial.expected_starts + 1

    def start_reader(self):
        self.worker = WORKER
        self.started_after.append(len(self.lab.events) - 1)
        self.start_settlement('recover-moving')
        self.reads = []

    def advance_while_waiting(self, prior):
        # Wait for the reader to request B again before allowing B to mine.
        # No timer or cached response determines the order of the two views.
        expect(self.child, node='B', command='lookup-return')
        mined = self.observe('B', 'extend-return')
        require(mined['height'] == 115 and mined['pending'] == 0
                and mined['chainwork'] > prior['B']['chainwork'], 'expected a new block at 115')
        current = {node: self.observe(node, 'return-depth-115') for node in 'ABC'}
        digest = current['B']['utxoHash']
        require(digest != prior['B']['utxoHash'], 'extension did not update the UTXO set')
        for node, row in current.items():
            same(mined, row)
            before = prior[node]
            expected = dict(before, event='return-depth-115', height=115, tip=mined['tip'],
                            previous=before['tip'], chainwork=mined['chainwork'], utxoHash=digest,
                            descendants=[*before['descendants'], mined['tip']], confirmations=3)
            if node != 'B':
                expected['walletConfirmations'] = 3
            if node == 'C':
                expected['debit'] = dict(before['debit'], confirmations=3)
            require(row == expected, 'payment changed while the reader waited')
        return current

    def extend(self, peers):
        if peers['B']['height'] != 114:
            return super().extend(peers)
        self.start_reader()
        self.fresh_pair('return-depth-114', peers)
        current = self.advance_while_waiting(peers)
        require(self.read('B', 'return-depth-115') == current['B'], 'miner changed again')
        expect(self.child, node=self.online, command='lookup-return')
        require(self.read(self.online, 'return-depth-115') == current[self.online], 'wallet changed again')

        expect(self.child, result='advanced', fromHeight=114, toHeight=115, exit=ADVANCED)
        require(self.close_supervisor() == ADVANCED, 'reader did not defer publication')
        self.check_publication()
        self.moving = dict(outcome='advanced', fromHeight=114, toHeight=115, exit=ADVANCED,
                           sameFile=True, acknowledged=False, journalSha256=self.prior)
        return current

    def settlement_report(self):
        report = super().settlement_report()
        if self.mine:
            report['reconfirmation']['moving'] = self.moving
        return report


class PendingControl(MovingTrial):
    mine = False
    expected_starts = RenewCheckTrial.expected_starts + 1


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('binary', type=Path)
    parser.add_argument('report', type=Path)
    parser.add_argument('--fork', required=True, choices=['A', 'C'])
    parser.add_argument('--vm-tools', type=Path)
    parser.add_argument('--control', action='store_true', help='leave the payment pending at 112')
    args = parser.parse_args()
    run(args, PendingControl if args.control else MovingTrial)
    print('PASS', parser.prog)
