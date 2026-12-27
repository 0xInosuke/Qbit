"""Interrupt a synced renewal, recover from disk and recheck all three nodes."""
import signal
import sys

sys.dont_write_bytecode = True
from cluster import require
from concurrent_trial import stop_under_lock
from payment_concurrent import journal_hash
from payment_supervisor import generation
from renew_trial import RenewTrial
from settle_trial import main

WORKER = 'lab/payment_renew_reply.py'


class RenewReplyTrial(RenewTrial):
    scripts = (*RenewTrial.scripts, 'lab/renew_reply_trial.py', WORKER)

    def start_settlement(self, mode, *args):
        if mode != 'renew':
            return super().start_settlement(mode, *args)
        self.worker = WORKER
        if self.current['height'] == 109:
            return super().start_settlement('renew', 'publish')
        require(self.current['height'] == 111 and self.starts[-1]['exit'] == -signal.SIGKILL,
                'expected an interrupted renewal')
        super().start_settlement('recover-renewal', 'recover')

    def interrupt_renewal(self, peers):
        self.fresh_pair('pool-confirmed', peers)
        updated = dict(self.current, height=111, blockHash=peers['B']['tip'])
        digest = journal_hash(updated)
        # Observe the stop, an empty reply pipe and an exclusive lock before
        # killing the writer. Check the same generation again after exit.
        _, visible, killed = stop_under_lock([self.child], self.path, updated)
        require(visible[:2] != self.visible[:2] and digest != self.prior, 'missing replacement')
        self.current = updated
        require(self.close_supervisor() == -signal.SIGKILL and self.steps[-1]['afterSha256'] == digest,
                'unexpected renewal exit or journal')
        require(generation(self.path) == visible, 'interrupted journal changed')
        self.prior, self.original, self.visible = digest, self.path.stat(), visible
        self.check_publication()
        self.renewal_loss = dict(checkpoint='after-directory-sync-before-reply', stop='SIGSTOP',
                                 signal=killed, lockHeld=True, acknowledged=False, journalSha256=digest)
        return dict(outcome='replaced', height=111, journalSha256=digest, directorySynced=True,
                    acknowledged=False, sameFile=False)

    def finish_renewal(self, peers, *, retry):
        if not retry:
            return self.interrupt_renewal(peers)
        receipt = super().finish_renewal(peers, retry=True)
        # Recheck the sender even when the receipt reader used wallet A.
        audit = []
        for node in 'ABC':
            audit.append(len(self.lab.events))
            require(self.observe(node, 'pool-confirmed') == peers[node], 'ledger changed after recovery')
        self.renewal_loss['audit'] = audit
        return receipt

    def settlement_report(self):
        return dict(**super().settlement_report(), renewalLoss=self.renewal_loss)


if __name__ == '__main__':
    main(RenewReplyTrial, __doc__)
