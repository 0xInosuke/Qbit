"""Displace the visible 109 before the replacement payment reader starts."""
import signal
import sys

sys.dont_write_bytecode = True
from cluster import require, same
from concurrent_trial import stop_under_lock
from payment_controller import identity
from payment_displaced import DISPLACED
from resume_trial import ResumeTrial
from settle_trial import main
from supervisor_trial import expect


class RevokedTrial(ResumeTrial):
    scripts = (*ResumeTrial.scripts, 'lab/revoked_trial.py')

    def replace_tip(self, peers):
        fork = 'A' if self.online == 'C' else 'C'
        down = self.observe(fork, 'disconnect')
        miner = self.observe('B', 'one-peer')
        same(peers[fork], down)
        same(peers['B'], miner)
        require(not down['networkactive'] and down['connections'] == 0 and miner['connections'] == 1,
                'expected a single isolated wallet')
        winner = self.observe(fork, 'revoke')
        require(not winner['networkactive'] and winner['connections'] == 0
                and winner['height'] == 110 and winner['pending'] == 1
                and winner['chainwork'] > down['chainwork'], 'expected a longer competing branch')
        same(winner, self.observe(fork, 'reconnect'))

        # B and the other wallet must discover the fork through native P2P.
        pending = {name: self.observe(name, 'revoked') for name in 'ABC'}
        for name, row in pending.items():
            prior = peers[name]
            same(winner, row)
            inclusion = dict(height=109, hash=self.current['blockHash'], previous=prior['previous'], active=False)
            require(row['inclusion'] == winner['inclusion'] == inclusion
                    and row['previous'] == winner['previous'] != prior['tip']
                    and row['block107'] == prior['replacement'] and row['orphan107'] == prior['inclusion']['hash']
                    and row['branch'] == prior['branch'] and row['verified'] is True
                    and row['utxoHash'] == winner['utxoHash'] != prior['utxoHash']
                    and row['replacementTransactions'] == row['tipTransactions'] == 1
                    and row['confirmations'] == 0 and row['feeSats'] == prior['feeSats']
                    and identity(row) == identity(winner) == identity(self.current),
                    'disagreement on the pending payment or its displaced block')
            if name != 'B':
                require(row['walletConfirmations'] == 0 and row['walletLocked'] is True
                        and row['pendingSats'] > 0 and row['spendableSats'] + row['pendingSats'] == prior['spendableSats'],
                        'unexpected balance after revocation')
        return pending

    def acknowledge(self, peers):
        updated = self.read_settlement(peers)
        _, visible, killed = stop_under_lock([self.child], self.path, updated)
        self.record_replacement(updated, -signal.SIGKILL)
        require(self.visible == visible, 'interrupted publication changed')
        pending = self.replace_tip(peers)

        self.start_settlement('resume', 'recover')
        miner = self.miner_read('revoked')
        wallet = self.read(self.online, 'revoked')
        require(miner == pending['B'] and wallet == pending[self.online], 'tip changed during recovery')
        expect(self.child, result='displaced', height=miner['height'], pending=True, exit=DISPLACED)
        require(self.close_supervisor() == DISPLACED, 'stale payment acknowledged')
        self.check_publication()
        self.resume = dict(checkpoint='after-replace-before-directory-sync', stop='SIGSTOP',
                           signal=killed, lockHeld=True, outcome='displaced', height=updated['height'],
                           tipHeight=miner['height'], confirmations=miner['confirmations'], pending=True,
                           journalSha256=self.prior, directorySynced=False, acknowledged=False, sameFile=True)
        self.final_tip = miner

    def settle(self, block):
        super().settle(block)
        return self.final_tip


if __name__ == '__main__':
    main(RevokedTrial, __doc__)
