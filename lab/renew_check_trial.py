"""Check a synced return receipt after its writer dies and the tip may change."""
import argparse
from pathlib import Path
import sys

sys.dont_write_bytecode = True
from cluster import require, same
from payment_controller import identity
from payment_displaced import DISPLACED
from pool_trial import PoolTrial
from renew_reply_trial import RenewReplyTrial
from settle_trial import run
from supervisor_trial import expect

READER = 'lab/payment_renew_check.py'


class RenewCheckTrial(RenewReplyTrial):
    scripts = (*RenewReplyTrial.scripts, 'lab/renew_check_trial.py', READER)
    control = False

    def replace_renewal(self, peers):
        require(self.child is None, 'writer still running')
        fork = 'A' if self.online == 'C' else 'C'
        down = self.observe(fork, 'disconnect')
        miner = self.observe('B', 'one-peer')
        same(peers[fork], down)
        same(peers['B'], miner)
        require(not down['networkactive'] and down['connections'] == 0 and miner['connections'] == 1,
                'wallet still connected')
        winner = self.observe(fork, 'displace-renewal')
        require(not winner['networkactive'] and winner['connections'] == 0
                and winner['height'] == 112 and winner['pending'] == 1
                and winner['chainwork'] > down['chainwork'], 'missing competing branch')
        same(winner, self.observe(fork, 'reconnect'))

        # Only the isolated guest rewound a block. The other peers must
        # independently discover the new branch through their native links.
        pending = {node: self.observe(node, 'renewal-displaced') for node in 'ABC'}
        for node, row in pending.items():
            prior = peers[node]
            same(winner, row)
            inactive = dict(height=111, hash=self.current['blockHash'], previous=prior['previous'], active=False)
            require(row['inclusion'] == winner['inclusion'] == inactive
                    and row['previous'] == winner['previous'] != prior['tip']
                    and row['utxoHash'] == winner['utxoHash'] != prior['utxoHash']
                    and row['verified'] and row['confirmations'] == 0
                    and row['orphan109'] == prior['inclusion']['hash']
                    and row['block109'] == self.lab.events[77]['previous']
                    and identity(row) == identity(winner) == identity(self.current)
                    and all(row[k] == prior[k] for k in ('branch', 'block107', 'orphan107', 'feeSats')),
                    'unexpected pending payment or branch')
            if node != 'B':
                require(row['walletLocked'] and row['walletConfirmations'] == 0 and row['pendingSats'] > 0
                        and row['spendableSats'] + row['pendingSats'] == prior['spendableSats'],
                        'unexpected wallet balance after fork')
        require(pending['C']['debit'] == dict(peers['C']['debit'], confirmations=0, blockHash=None),
                'return debit changed')
        return pending

    def withhold(self, pending):
        self.fresh_pair('renewal-displaced', pending)
        expect(self.child, result='displaced', height=112, pending=True, exit=DISPLACED)
        require(self.close_supervisor() == DISPLACED, 'stale receipt acknowledged')
        self.check_publication()
        audit = []
        for node in 'ABC':
            audit.append(len(self.lab.events))
            require(self.observe(node, 'renewal-displaced') == pending[node], 'ledger changed after refusal')
        self.renewal_loss['audit'] = audit
        return dict(outcome='displaced', height=111, tipHeight=112, confirmations=0, pending=True,
                    journalSha256=self.prior, directorySynced=False, acknowledged=False, sameFile=True)

    def settle(self, block):
        # Run the common crash, relay and mining sequence. Only the host
        # knows whether a competing branch will arrive before the retry.
        mined = PoolTrial.settle(self, block)
        peers = {row['id']: row for row in self.lab.events[-3:]}
        self.renewal = self.interrupt_renewal(peers)
        if not self.control:
            pending = self.replace_renewal(peers)
        self.worker = READER
        self.start_settlement('check-renewal')
        self.reads = []
        if self.control:
            self.retry = self.finish_renewal(peers, retry=True)
            return mined
        self.retry = self.withhold(pending)
        return pending['B']


class UnchangedTip(RenewCheckTrial):
    control = True


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('binary', type=Path)
    parser.add_argument('report', type=Path)
    parser.add_argument('--fork', required=True, choices=['A', 'C'])
    parser.add_argument('--vm-tools', type=Path)
    parser.add_argument('--control', action='store_true', help='leave the confirmation at 111 active')
    args = parser.parse_args()
    run(args, UnchangedTip if args.control else RenewCheckTrial)
    print('PASS', parser.prog)
