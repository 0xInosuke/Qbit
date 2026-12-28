"""Advance the tip between the first miner read and the first locked wallet read."""
import argparse
from pathlib import Path
import sys

sys.dont_write_bytecode = True
from cluster import require
from payment_split import SPLIT
from renew_check_trial import RenewCheckTrial
from settle_trial import run
from split_trial import SplitTrial
from supervisor_trial import expect


class FirstTrial(SplitTrial):
    scripts = (*SplitTrial.scripts, 'lab/first_trial.py')

    def extend(self, peers):
        if peers['B']['height'] != 114:
            return super().extend(peers)

        self.start_reader()
        expect(self.child, node='B', command='lookup-return')
        require(self.read('B', 'return-depth-114') == peers['B'], 'initial miner view changed')
        current = self.mine_before_wallet_reply(peers)
        require(self.read(self.online, 'return-depth-115') == current[self.online],
                'initial wallet view did not match the child')

        # A split in this pair must stop the reader before any second lookup.
        expect(self.child, result='split', minerHeight=114, walletHeight=115, exit=SPLIT)
        require(self.close_supervisor() == SPLIT, 'reader did not defer publication')
        self.check_publication()
        self.split = dict(outcome='split', minerHeight=114, walletHeight=115, exit=SPLIT,
                          sameFile=True, acknowledged=False, journalSha256=self.prior)
        return current


class PendingControl(FirstTrial):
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
    run(args, PendingControl if args.control else FirstTrial)
    print('PASS', parser.prog)
