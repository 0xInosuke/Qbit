"""Recover a pending return from C after B loses its pool at height 110."""
import sys

sys.dont_write_bytecode = True
from cluster import require, same
from payment_controller import identity
from revoked_trial import RevokedTrial
from settle_trial import main


class PoolTrial(RevokedTrial):
    scripts = (*RevokedTrial.scripts, 'lab/pool_trial.py')

    def restart_miner(self, pending):
        for name in 'AC':
            down = self.observe(name, 'disconnect')
            same(pending, down)
            require(not down['networkactive'] and down['connections'] == 0 and down['walletLocked'],
                    'wallet still connected or unlocked')
        crash = self.observe('B', 'pool-crash')
        require(crash['signal'] == 'SIGKILL' and not crash['networkactive'] and crash['connections'] == 0
                and crash['lastTip'] == pending['tip'] and crash['utxoHash'] == pending['utxoHash']
                and crash['noDump'] and crash['cookieCleared'] and identity(crash) == identity(pending),
                'unexpected miner interruption')
        cold = self.observe('B', 'pool-cold')
        same({**pending, 'pending': 0}, cold)
        require(cold['connections'] == cold['walletCount'] == 0 and cold['sequence'] == 1
                and cold['verified'] and cold['noDump'] and cold['inputUnspent'] and cold['outputsAbsent']
                and cold['utxoHash'] == pending['utxoHash'], 'expected an intact ledger and empty pool')
        return cold

    def relay(self, pending, cold):
        # Only C can supply the return. Require an empty pool on the new
        # link before explicitly requesting one relay of the existing bytes.
        same(pending, self.observe('C', 'reconnect'))
        empty = self.observe('B', 'pool-empty')
        same(cold, empty)
        require(empty['sequence'] == empty['connections'] == 1 and empty['txid'] is None
                and empty['signedDigest'] is None and empty['txReceivedBytes'] == empty['txSentBytes'] == 0,
                'payment already present before relay')
        request = self.observe('C', 'pool-announce')
        require(request['walletLocked'] and request['previewOnly'] and request['announced']
                and request['peers'] == request['sendCalls'] == 1 and request['feeSats'] == pending['feeSats']
                and request['amountSats'] == 250_000_000, 'unexpected relay request')
        received = self.observe('B', 'pool-received')
        sent = self.observe('C', 'pool-sent')
        for row in (request, received, sent):
            same(pending, row)
            require(row['connections'] == 1 and identity(row) == identity(pending), 'different payment or peer')
        require(sent['samePeer'] and received['samePeer'] and received['sequence'] == empty['sequence'] + 1
                and sent['txSentBytes'] == received['txReceivedBytes'] == 5428
                and sent['txReceivedBytes'] == received['txSentBytes'] == 0, 'unexpected transaction traffic')

    def settle(self, block):
        # The reader has already refused the displaced 109. Keep checking
        # that file on both sides of each event, including the final block.
        pending = super().settle(block)
        cold = self.restart_miner(pending)
        self.relay(pending, cold)
        same(pending, self.observe('A', 'reconnect'))
        before = {name: self.observe(name, 'revoked') for name in 'ABC'}
        for row in before.values():
            same(pending, row)
            require(identity(row) == identity(pending) and row['utxoHash'] == pending['utxoHash']
                    and row['confirmations'] == 0, 'expected the original unconfirmed return')

        mined = self.observe('B', 'mine-pool')
        require(mined['height'] == 111 and mined['pending'] == 0, 'payment still pending')
        after = {name: self.observe(name, 'pool-confirmed') for name in 'ABC'}
        for name, row in after.items():
            same(mined, row)
            require(identity(row) == identity(pending) and row['previous'] == pending['tip']
                    and row['utxoHash'] == after['B']['utxoHash'] != pending['utxoHash']
                    and row['verified'] and row['confirmations'] == 1 and row['tipTransactions'] == 2
                    and row['inclusion'] == pending['inclusion'] and row['feeSats'] == pending['feeSats'],
                    'inconsistent return after pool recovery')
            if name != 'B':
                require(row['walletLocked'] and row['walletConfirmations'] == 1 and row['pendingSats'] == 0
                        and row['spendableSats'] == before[name]['spendableSats'] + before[name]['pendingSats'],
                        'incorrect balance after pool recovery')
        require(after['C']['debit'] == dict(txid=pending['txid'], sends=1, debitSats=250_000_000,
                                           feeSats=2910, changeSats=449_997_090, confirmations=1,
                                           blockHash=mined['tip']), 'unexpected wallet debit')
        return mined


if __name__ == '__main__':
    main(PoolTrial, __doc__)
