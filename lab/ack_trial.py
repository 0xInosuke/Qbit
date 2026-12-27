"""Interrupt the private payment supervisor after sync and before its reply."""
import argparse
from contextlib import ExitStack
import hashlib
import json
import os
from pathlib import Path
import select
import signal
import subprocess
import sys
from tempfile import TemporaryDirectory
import time

sys.dont_write_bytecode = True
from cluster import Cluster, ROOT, digest, require, save
from controller_trial import inspect_journal, interrupt
from payment_controller import canonical
from spend import GUEST, MODULES, SpendProcesses, exercise
from supervisor_trial import Trial, expect, sources as supervisor_sources

DRIVER = 'lab/ack_trial.py'
RECOVERY = 'lab/payment_ack.py'


def sources():
    return {**supervisor_sources(), DRIVER: digest(ROOT / DRIVER), RECOVERY: digest(ROOT / RECOVERY)}


class AckCluster(Cluster):
    def source_hashes(self):
        files = (set(self.files) - {DRIVER}) | {'lab/spend.py'}
        return {name: digest(ROOT / name) for name in sorted(files)}


def wait_for_commit(child):
    """Observe the kernel stop without consuming an exit or relying on a delay."""
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        status = os.waitid(os.P_PID, child.pid, os.WSTOPPED | os.WNOHANG | os.WNOWAIT)
        if status is not None:
            require(status.si_code == os.CLD_STOPPED and status.si_status == signal.SIGSTOP,
                    'unexpected supervisor stop')
            require(not select.select([child.stdout], [], [], 0)[0], 'premature acknowledgement')
            return
        require(child.poll() is None, 'supervisor exited before checkpoint')
        time.sleep(0.01)
    raise RuntimeError('supervisor did not stop after sync')


class AckTrial(Trial):
    """Keep the original interrupted read and add a lost acknowledgement."""

    def open_supervisor(self, mode):
        if mode == 'start':
            return super().open_supervisor(mode)

        command = [sys.executable, '-I', '-B', ROOT / RECOVERY, self.online, self.path]
        if self.current['state'] == 'unknown':
            command.append('--pause-after-sync')
        self.child = self.stack.enter_context(subprocess.Popen(
            command, cwd=self.path.parent, env={}, bufsize=0,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE))
        # On a failed assertion the child might still be stopped.
        self.stack.callback(self.child.kill)
        expect(self.child, mode='recover', journalSha256=self.prior)
        self.unchanged()
        self.starts.append(dict(mode='recover', journalSha256=self.prior, reads=[]))

    def lose_acknowledgement(self):
        wait_for_commit(self.child)
        self.current = dict(self.before, state='confirmed', height=105, blockHash=self.miner['tip'])
        committed = inspect_journal(self.path, self.current)
        require(committed == hashlib.sha256(canonical(self.current)).hexdigest(),
                'noncanonical confirmation')
        published = self.path.stat()
        require(published.st_ino != self.original.st_ino, 'expected an atomic journal replacement')
        stopped = interrupt(self.child)
        self.close_supervisor()
        self.original = published
        self.prior = committed
        self.unchanged()
        self.commit = dict(checkpoint='after-sync-before-ack', stop='SIGSTOP', signal=stopped,
                           journalSha256=committed, acknowledged=False)

    def route(self, guest, command):
        if guest.name != 'C' or command != 'reconfirmed':
            return super().route(guest, command)

        audit = guest.act(command)
        wallet = self.read(self.online, command)
        self.lose_acknowledgement()
        self.open_supervisor('recover')
        miner = self.miner_read(command)
        fresh = self.read(self.online, command)
        expect(self.child, result='confirmed')
        require(self.close_supervisor() == 0, 'missing confirmation reply')
        self.unchanged()
        require(canonical(miner) == canonical(self.miner) and canonical(fresh) == canonical(wallet),
                'ledger changed across the lost acknowledgement')
        self.commit['unchangedOnReplay'] = True
        return audit


def run(args):
    require(not args.report.exists() and not args.report.is_symlink(), 'use a fresh report')
    guard = json.loads((ROOT / 'evidence/v0.9/guard.json').read_bytes())
    require(digest(args.binary) == guard['daemonSHA256'], 'expected guarded private P2P build')
    scripts = sources()
    with TemporaryDirectory(prefix='qbit-ack-') as directory:
        base = Path(directory) / 'native.json'
        lab = (AckCluster(args.vm_tools, args.binary, GUEST, MODULES, base)
               if args.vm_tools else SpendProcesses(args.binary, base))
        with lab, ExitStack() as stack:
            trial = AckTrial(lab, stack, Path(directory) / 'intent.json', args.fork)
            exercise(trial, args.fork, None, False, None)
            require(trial.child is None and len(trial.starts) == 3, 'incomplete supervisor recovery')
            trial.unchanged()
        require(scripts == sources(), 'supervisor sources changed')
        report = json.loads(base.read_bytes())
        report['controller'] = dict(source_sha256=scripts, before=trial.before, permissions='0600',
                                    steps=trial.steps, interruption=trial.interruption, commit=trial.commit,
                                    supervisor=dict(target='payment-supervisor', starts=trial.starts))
        save(args.report, report)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('binary', type=Path)
    parser.add_argument('report', type=Path)
    parser.add_argument('--fork', required=True, choices=['A', 'C'])
    parser.add_argument('--vm-tools', type=Path)
    run(parser.parse_args())
    print('PASS', parser.prog)
