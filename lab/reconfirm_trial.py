"""Reconfirm the original pending payment once, then read it in a new process."""
import argparse
from pathlib import Path
import sys

sys.dont_write_bytecode = True
from cluster import require, same
from payment_concurrent import journal_hash
from payment_displaced import DISPLACED
from payment_supervisor import generation
from renew_check_trial import RenewCheckTrial
from settle_trial import run
from supervisor_trial import expect

WORKER = 'lab/payment_reconfirm.py'


class ReconfirmTrial(RenewCheckTrial):
    scripts = (*RenewCheckTrial.scripts, 'lab/reconfirm_trial.py', WORKER)
    expected_starts = RenewCheckTrial.expected_starts + 2
    mine = True

    def mine_reconfirmation(self, pending):
        mined = self.observe('B', 'mine-reconfirmation')
        require(mined['height'] == 113 and mined['pending'] == 0, 'return not mined')
        peers = {node: self.observe(node, 'return-confirmed') for node in 'ABC'}
        for node, row in peers.items():
            prior = pending[node]
            same(mined, row)
            # Preserve the orphan proof, payment bytes and fee on every node.
            expected = dict(prior, event='return-confirmed', height=113, tip=mined['tip'],
                            previous=prior['tip'], chainwork=mined['chainwork'], pending=0,
                            tipTransactions=2, confirmations=1, utxoHash=peers['B']['utxoHash'])
            if node != 'B':
                expected.update(walletConfirmations=1, pendingSats=0,
                                spendableSats=prior['spendableSats'] + prior['pendingSats'])
            if node == 'C':
                expected['debit'] = dict(prior['debit'], confirmations=1, blockHash=mined['tip'])
            require(row == expected and row['utxoHash'] != prior['utxoHash'],
                    'unexpected payment, parent, balance or history after mining')
        return peers

    def start_reader(self):
        self.worker = WORKER
        self.start_settlement('reconfirm')
        self.reads = []

    def finish_reader(self, peers, *, retry):
        self.fresh_pair('return-confirmed', peers)
        updated = dict(self.current, blockHash=peers['B']['tip'], height=113)
        digest = journal_hash(updated)
        require((digest == self.prior) == retry, 'unexpected reconfirmation digest')
        receipt = dict(outcome='reused' if retry else 'replaced', height=113,
                       journalSha256=digest, directorySynced=True)
        expect(self.child, result='confirmed', **receipt)
        self.current = updated
        require(self.close_supervisor() == 0, 'reconfirmation failed')
        visible = generation(self.path)
        if retry:
            require(visible == self.visible, 'second reader rewrote the receipt')
        else:
            require(visible[:2] != self.visible[:2], 'missing receipt replacement')
            self.prior, self.original, self.visible = digest, self.path.stat(), visible
        self.check_publication()
        return dict(**receipt, sameFile=retry, acknowledged=True)

    def settle(self, block):
        super().settle(block)
        require(self.retry['outcome'] == 'displaced', 'missing refusal at 112')
        peers = {row['id']: row for row in self.lab.events[-3:]}
        self.start_reader()
        self.fresh_pair('renewal-displaced', peers)
        self.check_publication()
        if self.mine:
            peers = self.mine_reconfirmation(peers)
            first = self.finish_reader(peers, retry=False)
            self.start_reader()
            retry = self.finish_reader(peers, retry=True)
        else:
            # The same worker receives two pending observations per peer.
            self.fresh_pair('renewal-displaced', peers)
            expect(self.child, result='displaced', height=112, pending=True, exit=DISPLACED)
            require(self.close_supervisor() == DISPLACED, 'premature confirmation')
            self.check_publication()
            first, retry = self.retry.copy(), None

        audit = []
        for node, row in peers.items():
            audit.append(len(self.lab.events))
            require(self.observe(node, row['event']) == row, 'final payment audit changed')
        self.reconfirmation = dict(first=first, retry=retry, audit=audit)
        return peers['B']

    def settlement_report(self):
        return dict(**super().settlement_report(), reconfirmation=self.reconfirmation)


class KeepPending(ReconfirmTrial):
    mine = False
    expected_starts = RenewCheckTrial.expected_starts + 1


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('binary', type=Path)
    parser.add_argument('report', type=Path)
    parser.add_argument('--fork', required=True, choices=['A', 'C'])
    parser.add_argument('--vm-tools', type=Path)
    parser.add_argument('--control', action='store_true', help='leave the payment pending at height 112')
    args = parser.parse_args()
    run(args, KeepPending if args.control else ReconfirmTrial)
    print('PASS', parser.prog)
