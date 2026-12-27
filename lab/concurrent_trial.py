"""Race two independent recoveries of one payment on the private native chain."""
import argparse
from contextlib import ExitStack
import fcntl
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
from payment_concurrent import journal_hash
from payment_controller import canonical, unique
from payment_supervisor import generation
from spend import GUEST, MODULES, SpendProcesses, exercise
from supervisor_trial import Trial, deliver, expect, sources as supervisor_sources

DRIVER = 'lab/concurrent_trial.py'
RECOVERY = 'lab/payment_concurrent.py'


def sources():
    files = (DRIVER, RECOVERY, 'lab/payment_ack.py')
    return {**supervisor_sources(), **{name: digest(ROOT / name) for name in files}}


class ConcurrentCluster(Cluster):
    def source_hashes(self):
        files = (set(self.files) - {DRIVER}) | {'lab/spend.py'}
        return {name: digest(ROOT / name) for name in sorted(files)}


def stopped_contender(children, timeout=7):
    """Observe the kernel stop event without consuming the child's exit status."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        require(all(child.poll() is None for child in children), 'early contender exit')
        for index, child in enumerate(children):
            event = os.waitid(os.P_PID, child.pid, os.WSTOPPED | os.WNOHANG | os.WNOWAIT)
            if event is not None:
                require(event.si_code == os.CLD_STOPPED and event.si_status == signal.SIGSTOP,
                        'unexpected contender stop')
                return index
        time.sleep(0.005)
    raise TimeoutError('No recovery process stopped before directory sync.')


def check_exclusive_lock(parent):
    # A fresh shared lock must also fail if a writer holds an exclusive lock.
    directory = os.open(parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        try:
            fcntl.flock(directory, fcntl.LOCK_SH | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        raise RuntimeError('Recovery process released the journal lock early.')
    finally:
        os.close(directory)


def stop_under_lock(children, path, expected):
    """Kill exactly one stopped contender with no receipt and an exclusive lock."""
    index = stopped_contender(children)
    check_exclusive_lock(path.parent)
    visible = generation(path)
    require(inspect_journal(path, expected) == journal_hash(expected) and generation(path) == visible,
            'unexpected publication')
    require(not select.select([child.stdout for child in children], [], [], 0)[0],
            'receipt before directory sync')
    stopped = interrupt(children[index])
    require(not children[index].stdout.read(1), 'interrupted contender acknowledged')
    return index, visible, stopped


def read_receipt(child, committed, visible, *, require_sync):
    line = child.stdout.readline(512)
    require(line.endswith(b'\n') and not child.stdout.read(1), 'expected one receipt')
    receipt = json.loads(line, object_pairs_hook=unique)
    expected = dict(result='confirmed', outcome=receipt['outcome'], journalSha256=committed,
                    generation=visible)
    if require_sync:
        expected.update(outcome='reused', directorySynced=True)
    require(canonical(receipt) == canonical(expected), 'unexpected confirmation receipt')
    return receipt


class ConcurrentTrial(Trial):
    takeover = False
    cold_restart = False

    def open_supervisor(self, mode):
        if mode == 'start':
            return super().open_supervisor(mode)

        command = [sys.executable, '-I', '-B', ROOT / RECOVERY, self.online, self.path]
        if mode == 'confirm-only':
            command.append('--confirm-only')
        elif self.cold_restart:
            command.append('--pause-both-before-sync')
        elif self.takeover:
            command.append('--pause-before-directory-sync')
        self.child = self.stack.enter_context(subprocess.Popen(
            command, cwd=self.path.parent, env={}, bufsize=0, stdin=subprocess.PIPE, stdout=subprocess.PIPE))
        self.stack.callback(self.child.kill)
        expect(self.child, mode=mode, journalSha256=self.prior)
        self.unchanged()
        self.starts.append(dict(mode=mode, journalSha256=self.prior, reads=[]))

    def hold_reply(self, command):
        # The miner read is already delivered. Hold each independently requested
        # wallet answer until both processes are ready to contend for the lock.
        position = len(self.lab.events)
        wallet = self.nodes[self.online].act(command)
        self.unchanged()
        return self.child, self.starts[-1], position, wallet

    def interrupt_contenders(self, children):
        writer, visible, stopped = stop_under_lock(children, self.path, self.current)
        require(visible[:2] != (self.original.st_dev, self.original.st_ino), 'missing replacement')
        checkpoint = 'after-replace-before-directory-sync'
        digest = journal_hash(self.current)
        peer = 1 - writer
        if self.cold_restart:
            _, reused, second = stop_under_lock([children[peer]], self.path, self.current)
            require(reused == visible, 'second contender changed the publication')
            self.fault = dict(writer=writer, peer=peer,
                              checkpoints=[checkpoint, 'after-reuse-before-directory-sync'],
                              stops=['SIGSTOP', 'SIGSTOP'], signals=[stopped, second],
                              locksHeld=[True, True], acknowledged=[False, False], journalSha256=digest)
        else:
            self.fault = dict(checkpoint=checkpoint, writer=writer, survivor=peer, stop='SIGSTOP',
                              signal=stopped, lockHeld=True, acknowledged=False, journalSha256=digest)
        return visible

    def collect(self, child, status, index, committed, visible):
        if self.cold_restart:
            require(status == -signal.SIGKILL, 'contender survived interruption')
            return 'writer-interrupted' if index == self.fault['writer'] else 'peer-interrupted'
        if self.takeover and index == self.fault['writer']:
            require(status == -signal.SIGKILL, 'writer survived interruption')
            return 'interrupted'
        require(status == 0, 'recovery did not complete')
        receipt = read_receipt(child, committed, visible, require_sync=self.takeover)
        if self.takeover:
            self.fault['directorySynced'] = receipt['directorySynced']
        return receipt['outcome']

    def release_together(self, workers):
        require(workers[0][0].pid != workers[1][0].pid, 'expected independent processes')
        directory = os.open(self.path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        blocked = []
        try:
            fcntl.flock(directory, fcntl.LOCK_EX | fcntl.LOCK_NB)
            for child, start, position, wallet in workers:
                deliver(child, wallet)
                start['reads'].append(position)
            for index, (child, *_) in enumerate(workers):
                expect(child, waiting=True)
                blocked.append(index)
            self.unchanged()
            require(all(child.poll() is None for child, *_ in workers), 'early recovery exit')
        finally:
            os.close(directory)
        return blocked

    def contend(self, workers):
        blocked = self.release_together(workers)
        self.current = dict(self.before, state='confirmed', height=105, blockHash=self.miner['tip'])
        visible = None
        if self.takeover or self.cold_restart:
            visible = self.interrupt_contenders([worker[0] for worker in workers])
        committed = journal_hash(self.current)
        outcomes = []
        for index, (child, start, *_) in enumerate(workers):
            child.stdin.close()
            status = child.wait(timeout=15)
            if visible is None:
                visible = generation(self.path)
            outcomes.append(self.collect(child, status, index, committed, visible))
            child.stdout.close()
            require(inspect_journal(self.path, self.current) == committed and generation(self.path) == visible,
                    'confirmation changed during recovery')
            start['exit'] = status
            self.reads = start['reads']
            self.record(status)

        expected = ['interrupted' if self.takeover else 'published', 'reused']
        if self.cold_restart:
            expected = ['peer-interrupted', 'writer-interrupted']
        require(sorted(outcomes) == expected, 'expected exactly one writer')
        require(self.path.stat().st_ino != self.original.st_ino, 'missing journal replacement')
        self.race = dict(blocked=blocked, outcomes=outcomes, sameFile=True, journalSha256=committed)
        self.original = self.path.stat()
        self.prior = committed
        self.child = None
        self.unchanged()
        if self.cold_restart:
            self.confirm_after_restart(visible)

    def confirm_after_restart(self, visible):
        # Both previous processes have exited. The new interpreter receives
        # only the journal path and wallet role, with fresh, empty pipes.
        self.open_supervisor('confirm-only')
        miner = self.miner_read('reconfirmed')
        wallet = self.read(self.online, 'reconfirmed')
        require(canonical(miner) == canonical(self.miner) and wallet['tip'] == miner['tip'],
                'ledger changed before cold restart')
        self.child.stdin.close()
        status = self.child.wait(timeout=10)
        require(status == 0, 'cold reader did not acknowledge')
        receipt = read_receipt(self.child, self.prior, visible, require_sync=True)
        self.child.stdout.close()
        self.child = None
        self.unchanged()
        require(generation(self.path) == visible, 'cold reader changed the file')
        self.starts[-1]['exit'] = status
        self.record(status)
        self.fault.update(outcome=receipt['outcome'], directorySynced=receipt['directorySynced'],
                          sameFile=True)

    def route(self, guest, command):
        if guest.name != 'C' or command != 'reconfirmed':
            return super().route(guest, command)

        audit = guest.act(command)
        first = self.hold_reply(command)
        self.open_supervisor('recover')
        miner = self.miner_read(command)
        second = self.hold_reply(command)
        require(canonical(miner) == canonical(self.miner) and canonical(first[3]) == canonical(second[3]),
                'ledger changed between recovery reads')
        self.contend([first, second])
        return audit


def run(args):
    require(not args.report.exists() and not args.report.is_symlink(), 'use a fresh report')
    guard = json.loads((ROOT / 'evidence/v0.9/guard.json').read_bytes())
    require(digest(args.binary) == guard['daemonSHA256'], 'expected guarded private P2P build')
    scripts = sources()
    with TemporaryDirectory(prefix='qbit-concurrent-') as directory:
        base = Path(directory) / 'native.json'
        lab = (ConcurrentCluster(args.vm_tools, args.binary, GUEST, MODULES, base)
               if args.vm_tools else SpendProcesses(args.binary, base))
        with lab, ExitStack() as stack:
            trial = ConcurrentTrial(lab, stack, Path(directory) / 'intent.json', args.fork)
            trial.takeover = args.takeover
            trial.cold_restart = args.cold_restart
            exercise(trial, args.fork, None, False, None)
            expected = 4 if trial.cold_restart else 3
            require(trial.child is None and len(trial.starts) == expected, 'incomplete recovery')
            trial.unchanged()
        require(scripts == sources(), 'recovery sources changed')
        report = json.loads(base.read_bytes())
        report['controller'] = dict(source_sha256=scripts, before=trial.before, permissions='0600',
                                    steps=trial.steps, interruption=trial.interruption, race=trial.race,
                                    supervisor=dict(target='payment-supervisor', starts=trial.starts))
        if trial.takeover:
            report['controller']['takeover'] = trial.fault
        if trial.cold_restart:
            report['controller']['coldRestart'] = trial.fault
        save(args.report, report)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('binary', type=Path)
    parser.add_argument('report', type=Path)
    parser.add_argument('--fork', required=True, choices=['A', 'C'])
    parser.add_argument('--vm-tools', type=Path)
    scenario = parser.add_mutually_exclusive_group()
    scenario.add_argument('--takeover', action='store_true',
                          help='Kill the lock holder after replacement and require its peer to finish.')
    scenario.add_argument('--cold-restart', action='store_true',
                          help='Kill both contenders before directory sync and start a fresh reader.')
    run(parser.parse_args())
    print('PASS', parser.prog)
