"""Recover at three confirmations, then reuse the same receipt at four."""
import argparse
from pathlib import Path
import sys

sys.dont_write_bytecode = True
from cluster import require, same
from late_trial import LateTrial
from payment_concurrent import journal_hash
from payment_supervisor import generation
from renew_check_trial import RenewCheckTrial
from settle_trial import run
from supervisor_trial import expect

WORKER = 'lab/payment_depth.py'


class DepthTrial(LateTrial):
    scripts = (*LateTrial.scripts, 'lab/depth_trial.py', WORKER)

    def start_reader(self):
        self.worker = WORKER
        self.started_after.append(len(self.lab.events) - 1)
        self.start_settlement('recover-depth')
        self.reads = []

    def extend(self, peers):
        require(self.child is None, 'reader still active during extension')
        self.check_publication()
        prior = peers['B']
        mined = self.observe('B', 'extend-return')
        height = prior['height'] + 1
        require(mined['height'] == height and mined['pending'] == 0
                and mined['chainwork'] > prior['chainwork'], 'missing empty child')
        command = f'return-depth-{height}'
        current = {node: self.observe(node, command) for node in 'ABC'}
        digest = current['B']['utxoHash']
        require(digest != prior['utxoHash'], 'unchanged UTXO digest after mining')
        descendants = [*prior.get('descendants', []), mined['tip']]
        depth = height - self.inclusion['height'] + 1
        for node, row in current.items():
            same(mined, row)
            expected = dict(peers[node], event=command, height=height, tip=mined['tip'],
                            previous=prior['tip'], tipTransactions=1, chainwork=mined['chainwork'],
                            activeInclusion=self.inclusion, descendants=descendants,
                            confirmations=depth, utxoHash=digest)
            if node != 'B':
                expected['walletConfirmations'] = depth
            if node == 'C':
                expected['debit'] = dict(peers[node]['debit'], confirmations=depth)
            require(row == expected, 'extension changed the payment, wallet or branch')
        return current

    def recover_at_depth(self, peers, *, retry):
        self.start_reader()
        command = peers['B']['event']
        if not retry:
            self.fresh_pair(command, peers)
            self.check_publication()
        self.fresh_pair(command, peers)
        updated = dict(self.current, blockHash=self.inclusion['hash'], height=self.inclusion['height'])
        digest = journal_hash(updated)
        require((digest == self.prior) == retry, 'unexpected receipt digest')
        result = dict(outcome='reused' if retry else 'replaced', height=updated['height'],
                      journalSha256=digest, directorySynced=True)
        expect(self.child, result='confirmed', **result)
        self.current = updated
        require(self.close_supervisor() == 0, 'depth recovery failed')
        visible = generation(self.path)
        if retry:
            require(visible == self.visible, 'retry rewrote receipt')
        else:
            require(visible[:2] != self.visible[:2], 'missing replacement')
            self.prior, self.original, self.visible = digest, self.path.stat(), visible
        self.check_publication()
        return dict(**result, acknowledged=True, sameFile=retry)

    def settle(self, block):
        if not self.mine:
            return super().settle(block)
        RenewCheckTrial.settle(self, block)
        require(self.retry['outcome'] == 'displaced' and self.child is None, 'missing refusal at 112')
        pending = {row['id']: row for row in self.lab.events[-3:]}
        peers = self.mine_reconfirmation(pending)
        self.inclusion = dict(height=113, hash=peers['B']['tip'], previous=pending['B']['tip'], active=True)
        self.started_after = []
        for _ in range(2):
            peers = self.extend(peers)
        first = self.recover_at_depth(peers, retry=False)
        peers = self.extend(peers)
        retry = self.recover_at_depth(peers, retry=True)
        audit = []
        for node, row in peers.items():
            audit.append(len(self.lab.events))
            require(self.observe(node, row['event']) == row, 'ledger changed after retry')
        self.reconfirmation = dict(startedAfter=self.started_after, first=first, retry=retry, audit=audit)
        return peers['B']


class PendingControl(DepthTrial):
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
    run(args, PendingControl if args.control else DepthTrial)
    print('PASS', parser.prog)
