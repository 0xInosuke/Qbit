"""Replace the displaced receipt after B recovers its pool, then retry."""
import sys

sys.dont_write_bytecode = True
from cluster import require
from payment_concurrent import journal_hash
from payment_supervisor import generation
from pool_trial import PoolTrial
from settle_trial import main
from supervisor_trial import expect

RENEW = 'lab/payment_renew.py'


class RenewTrial(PoolTrial):
    scripts = (*PoolTrial.scripts, 'lab/renew_trial.py', RENEW)
    expected_starts = PoolTrial.expected_starts + 2

    def fresh_pair(self, command, peers):
        for node in ('B', self.online):
            expect(self.child, node=node, command='lookup-return')
            require(self.read(node, command) == peers[node], 'payment changed during renewal')

    def observe(self, name, command):
        if command == 'mine-pool':
            # The original reader has already refused the old confirmation.
            # Start a fresh interpreter while the return is still pending.
            require(name == 'B' and self.resume['outcome'] == 'displaced', 'missing refusal')
            pending = {row['id']: row for row in self.lab.events[-3:]}
            self.worker = RENEW
            self.start_settlement('renew')
            self.reads = []
            self.fresh_pair('revoked', pending)
            self.check_publication()
        return super().observe(name, command)

    def finish_renewal(self, peers, *, retry):
        self.fresh_pair('pool-confirmed', peers)
        updated = dict(self.current, height=111, blockHash=peers['B']['tip'])
        digest = journal_hash(updated)
        require((digest == self.prior) == retry, 'unexpected renewal digest')
        receipt = dict(outcome='reused' if retry else 'replaced', height=111,
                       journalSha256=digest, directorySynced=True)
        expect(self.child, result='confirmed', **receipt)
        self.current = updated
        require(self.close_supervisor() == 0, 'renewal worker failed')
        visible = generation(self.path)
        if retry:
            require(visible == self.visible, 'retry modified the published receipt')
        else:
            require(visible[:2] != self.visible[:2], 'receipt was not replaced')
            self.prior, self.original, self.visible = digest, self.path.stat(), visible
        self.check_publication()
        return dict(**receipt, sameFile=retry, acknowledged=True)

    def settle(self, block):
        mined = super().settle(block)
        peers = {row['id']: row for row in self.lab.events[-3:]}
        self.renewal = self.finish_renewal(peers, retry=False)
        # Only the role and the journal path cross the process boundary.
        self.start_settlement('renew')
        self.reads = []
        self.retry = self.finish_renewal(peers, retry=True)
        return mined

    def settlement_report(self):
        return dict(**super().settlement_report(), renewal=self.renewal, retry=self.retry)


if __name__ == '__main__':
    main(RenewTrial, __doc__)
