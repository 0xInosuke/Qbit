"""Replace the recorded block before the private payment reader restarts."""
import sys

sys.dont_write_bytecode = True
from advanced_trial import AdvancedTrial, main
from cluster import require, same
from payment_controller import identity
from payment_displaced import DISPLACED
from supervisor_trial import expect


class StaleTrial(AdvancedTrial):
    driver = 'lab/stale_trial.py'
    observation = 'superseded'

    def advance(self, saved):
        # Only the isolated wallet rewinds its chain. The miner and the
        # other wallet must independently follow the higher-work fork.
        fork = 'A' if self.online == 'C' else 'C'
        down = self.observe(fork, 'disconnect')
        miner = self.observe('B', 'one-peer')
        same(saved, down)
        same(saved, miner)
        require(not down['networkactive'] and down['connections'] == 0
                and miner['connections'] == 1, 'partition failed')
        winner = self.observe(fork, 'supersede')
        require(not winner['networkactive'] and winner['connections'] == 0
                and winner['height'] == saved['height'] + 1 and winner['chainwork'] > saved['chainwork']
                and winner['pending'] == 1, 'expected a longer fork with the original return pending')
        same(winner, self.observe(fork, 'reconnect'))

        peers = {name: self.observe(name, self.observation) for name in 'ABC'}
        for name, row in peers.items():
            same(winner, row)
            prior = self.settlement[name]
            inclusion = dict(height=saved['height'], hash=saved['tip'], previous=prior['previous'], active=False)
            require(row['inclusion'] == winner['inclusion'] == inclusion
                    and row['previous'] == winner['previous'] != saved['tip']
                    and row['confirmations'] == 0 and row['replacementTransactions'] == row['tipTransactions'] == 1
                    and row['branch'] == prior['branch'] and row['verified'] is True
                    and identity(row) == identity(winner) == identity(self.current)
                    and row['utxoHash'] == winner['utxoHash'] != prior['utxoHash'],
                    'peers do not agree on the displaced return')
            if name != 'B':
                require(row['walletConfirmations'] == 0 and row['walletLocked'] is True
                        and row['pendingSats'] > 0 and row['spendableSats'] + row['pendingSats'] == prior['spendableSats'],
                        'expected the wallet to move the return back to pending')
        return peers

    def check_reply(self, miner):
        expect(self.child, result='displaced', height=miner['height'], pending=True, exit=DISPLACED)
        require(self.close_supervisor() == DISPLACED, 'stale confirmation acknowledged')
        self.lost_reply['recovery'] = dict(outcome='displaced', height=self.current['height'],
                                           tipHeight=miner['height'], confirmations=miner['confirmations'],
                                           pending=True, acknowledged=False, sameFile=True)


if __name__ == '__main__':
    main(StaleTrial, __doc__)
