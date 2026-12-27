"""Kill the writer after rename at 109 and recover the visible journal."""
import signal
import sys

sys.dont_write_bytecode = True
from cluster import require
from concurrent_trial import stop_under_lock
from payment_supervisor import generation
from settle_trial import SettleTrial, main
from supervisor_trial import expect


class ResumeTrial(SettleTrial):
    worker = 'lab/payment_resume.py'
    scripts = (*SettleTrial.scripts, 'lab/resume_trial.py', worker)
    publish_args = ('publish',)
    expected_starts = 8

    def acknowledge(self, peers):
        updated = self.read_settlement(peers)
        # Inspect the visible file and the writer's pipe while the kernel
        # has it stopped inside the exclusive section, before directory sync.
        _, visible, killed = stop_under_lock([self.child], self.path, updated)
        self.record_replacement(updated, -signal.SIGKILL)
        require(self.visible == visible, 'interrupted publication changed')

        # Pass only the journal path and wallet role. The new process must
        # request both observations again and keep the same published file.
        self.start_settlement('resume', 'recover')
        miner = self.miner_read('resettled')
        wallet = self.read(self.online, 'resettled')
        require(miner == peers['B'] and wallet == peers[self.online], 'peer view changed during recovery')
        receipt = dict(outcome='reused', height=updated['height'], journalSha256=self.prior,
                       directorySynced=True)
        expect(self.child, result='confirmed', **receipt)
        require(self.close_supervisor() == 0, 'missing recovery receipt')
        require(generation(self.path) == visible, 'recovery rewrote the journal')
        self.check_publication()
        self.resume = dict(checkpoint='after-replace-before-directory-sync', stop='SIGSTOP',
                           signal=killed, lockHeld=True, acknowledged=True, sameFile=True, **receipt)

    def settlement_report(self):
        return dict(**super().settlement_report(), resume=self.resume)


if __name__ == '__main__':
    main(ResumeTrial, __doc__)
