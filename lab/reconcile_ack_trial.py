"""Interrupt a private payment writer after directory sync, before its receipt."""
import argparse
from contextlib import ExitStack
import json
from pathlib import Path
import signal
import subprocess
import sys
from tempfile import TemporaryDirectory

sys.dont_write_bytecode = True
from cluster import Cluster, ROOT, digest, require, save
from concurrent_trial import stop_under_lock
from payment_concurrent import journal_hash
from payment_supervisor import generation
from reconcile_trial import ReconcileTrial, sources as reconciliation_sources
from spend import GUEST, MODULES, SpendProcesses, exercise
from supervisor_trial import expect

DRIVER = 'lab/reconcile_ack_trial.py'
WORKER = 'lab/payment_reconcile_ack.py'


def sources():
    return {**reconciliation_sources(), DRIVER: digest(ROOT / DRIVER), WORKER: digest(ROOT / WORKER)}


class ReceiptCluster(Cluster):
    def source_hashes(self):
        files = (set(self.files) - {DRIVER}) | {'lab/spend.py'}
        return {name: digest(ROOT / name) for name in sorted(files)}


class ReceiptTrial(ReconcileTrial):
    def launch_worker(self, action, mode):
        require(self.child is None, 'previous worker still active')
        self.check_publication()
        command = [sys.executable, '-I', '-B', ROOT / WORKER, self.online, self.path, action]
        self.child = self.stack.enter_context(subprocess.Popen(
            command, cwd=self.path.parent, env={}, bufsize=0, stdin=subprocess.PIPE, stdout=subprocess.PIPE))
        self.stack.callback(self.child.kill)
        expect(self.child, mode=mode, journalSha256=self.prior)
        self.starts.append(dict(mode=mode, journalSha256=self.prior, reads=[]))
        self.check_publication()

    def open_reconciliation(self):
        require(self.starts[-1]['exit'] == 77, 'expected displacement')
        self.launch_worker('publish', 'reconcile')
        miner = self.miner_read('displaced')
        wallet = self.read(self.online, 'displaced')
        require([miner, wallet] == self.lab.events[-4:-2], 'replacement branch changed')
        expect(self.child, node='B', command='lookup-return')
        self.check_publication()
        return miner

    def interrupt_publication(self, updated):
        # The worker stops with the lock held after fsync and the final file
        # checks. Inspect the actual pipe and file before killing the writer.
        _, visible, stopped = stop_under_lock([self.child], self.path, updated)
        require(visible[:2] != self.visible[:2], 'missing journal replacement')
        self.current = updated
        require(self.close_supervisor() == -signal.SIGKILL, 'unexpected writer exit')
        committed = journal_hash(updated)
        require(self.steps[-1]['afterSha256'] == committed, 'wrong replacement digest')
        self.prior, self.original, self.visible = committed, self.path.stat(), visible
        self.check_publication()
        self.reconciliation = dict(outcome='replaced', height=107, journalSha256=committed,
                                   directorySynced=True, acknowledged=False, sameFile=False)
        self.lost_reply = dict(checkpoint='after-directory-sync-before-reply', stop='SIGSTOP',
                               signal=stopped, lockHeld=True, acknowledged=False, journalSha256=committed)

    def confirm(self, peers):
        miner = self.read('B', 'reconciled')
        expect(self.child, node=self.online, command='lookup-return')
        wallet = self.read(self.online, 'reconciled')
        require(miner == peers['B'] and wallet == peers[self.online], 'settlement changed')
        self.interrupt_publication(dict(self.current, height=107, blockHash=miner['tip']))

        # Only the wallet role and path cross the process boundary. Both
        # observations must come from new requests on the replacement pipes.
        self.launch_worker('recover', 'recover-confirmed')
        fresh = self.miner_read('reconciled')
        locked = self.read(self.online, 'reconciled')
        require((fresh, locked) == (miner, wallet), 'ledger changed before receipt')
        expect(self.child, result='confirmed', outcome='reused', height=107, journalSha256=self.prior)
        require(self.close_supervisor() == 0, 'missing recovery receipt')
        require(generation(self.path) == self.visible, 'reader replaced the confirmation')
        self.check_publication()
        self.lost_reply['recovery'] = dict(outcome='reused', height=107, sameFile=True, acknowledged=True)


def run(args):
    require(not args.report.exists() and not args.report.is_symlink(), 'use a fresh report')
    guard = json.loads((ROOT / 'evidence/v0.9/guard.json').read_bytes())
    require(digest(args.binary) == guard['daemonSHA256'], 'expected guarded private P2P build')
    scripts = sources()
    with TemporaryDirectory(prefix='qbit-receipt-') as directory:
        base = Path(directory) / 'native.json'
        lab = (ReceiptCluster(args.vm_tools, args.binary, GUEST, MODULES, base)
               if args.vm_tools else SpendProcesses(args.binary, base))
        with lab, ExitStack() as stack:
            trial = ReceiptTrial(lab, stack, Path(directory) / 'intent.json', args.fork)
            exercise(trial, args.fork, None, False, None, after_settlement=trial.settle)
            require(trial.child is None and len(trial.starts) == 6, 'incomplete recovery')
            trial.check_publication()
        require(scripts == sources(), 'recovery sources changed')
        report = json.loads(base.read_bytes())
        report['controller'] = dict(source_sha256=scripts, before=trial.before, permissions='0600',
                                    steps=trial.steps, interruption=trial.interruption, race=trial.race,
                                    supervisor=dict(target='payment-supervisor', starts=trial.starts),
                                    displaced=trial.fault, reconciliation=trial.reconciliation,
                                    lostReply=trial.lost_reply)
        save(args.report, report)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('binary', type=Path)
    parser.add_argument('report', type=Path)
    parser.add_argument('--fork', required=True, choices=['A', 'C'])
    parser.add_argument('--vm-tools', type=Path)
    run(parser.parse_args())
    print('PASS', parser.prog)
