"""Mine one empty child after the reader hears from B but before the wallet replies."""
import argparse
from pathlib import Path
import sys

sys.dont_write_bytecode = True
from cluster import require, same
from depth_trial import DepthTrial
from payment_split import SPLIT
from renew_check_trial import RenewCheckTrial
from settle_trial import run
from supervisor_trial import expect

WORKER = 'lab/payment_split.py'


class SplitTrial(DepthTrial):
    scripts = (*DepthTrial.scripts, 'lab/payment_moving.py', 'lab/split_trial.py', WORKER)
    expected_starts = DepthTrial.expected_starts + 1

    def start_reader(self):
        self.worker = WORKER
        self.started_after.append(len(self.lab.events) - 1)
        self.start_settlement('recover-split')
        self.reads = []

    def mine_before_wallet_reply(self, prior):
        # Wait for the wallet request itself. This proves B's reply was consumed.
        expect(self.child, node=self.online, command='lookup-return')
        self.check_publication()
        mined = self.observe('B', 'extend-return')
        require(mined['height'] == 115 and mined['pending'] == 0
                and mined['chainwork'] > prior['B']['chainwork'], 'missing child at 115')
        current = {node: self.observe(node, 'return-depth-115') for node in 'ABC'}
        digest = current['B']['utxoHash']
        require(digest != prior['B']['utxoHash'], 'unchanged UTXO digest')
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
            require(row == expected, 'unexpected change while the wallet reply was pending')
        self.check_publication()
        return current

    def extend(self, peers):
        if peers['B']['height'] != 114:
            return super().extend(peers)

        self.start_reader()
        self.fresh_pair('return-depth-114', peers)
        expect(self.child, node='B', command='lookup-return')
        require(self.read('B', 'return-depth-114') == peers['B'], 'second miner read changed')
        current = self.mine_before_wallet_reply(peers)
        require(self.read(self.online, 'return-depth-115') == current[self.online], 'wallet changed again')
        expect(self.child, result='split', minerHeight=114, walletHeight=115, exit=SPLIT)
        require(self.close_supervisor() == SPLIT, 'reader did not defer publication')
        self.check_publication()
        self.split = dict(outcome='split', minerHeight=114, walletHeight=115, exit=SPLIT,
                          sameFile=True, acknowledged=False, journalSha256=self.prior)
        return current

    def settlement_report(self):
        report = super().settlement_report()
        if self.mine:
            report['reconfirmation']['split'] = self.split
        return report


class PendingControl(SplitTrial):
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
    run(args, PendingControl if args.control else SplitTrial)
    print('PASS', parser.prog)
