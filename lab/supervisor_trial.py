"""Interrupt the payment supervisor while the private P2P nodes stay online."""
import argparse
from contextlib import contextmanager, ExitStack
import hashlib
import json
from pathlib import Path
import select
import subprocess
import sys
from tempfile import TemporaryDirectory

sys.dont_write_bytecode = True
from bounded_trial import sources as bounded_sources
from cluster import Cluster, ROOT, digest, require, save
from controller_trial import inspect_journal, interrupt
from mixed_trial import Supervisor
from payment_controller import canonical, identity, unique
from spend import GUEST, MODULES, SpendProcesses, exercise

DRIVER = 'lab/supervisor_trial.py'
SUPERVISOR = 'lab/payment_supervisor.py'


def sources():
    return {**bounded_sources(), DRIVER: digest(ROOT / DRIVER), SUPERVISOR: digest(ROOT / SUPERVISOR)}


class SupervisorCluster(Cluster):
    def source_hashes(self):
        files = (set(self.files) - {DRIVER}) | {'lab/spend.py'}
        return {name: digest(ROOT / name) for name in sorted(files)}


@contextmanager
def launch(mode, online, path):
    # Unbuffered pipes let select see adjacent status and lookup messages.
    command = [sys.executable, '-I', '-B', ROOT / SUPERVISOR, mode, online, path]
    with subprocess.Popen(command, cwd=path.parent, env={}, bufsize=0,
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE) as child:
        try:
            yield child
        finally:
            if child.poll() is None:
                child.kill()


def expect(child, **message):
    require(select.select([child.stdout], [], [], 10)[0], 'supervisor timeout')
    line = child.stdout.readline(512)
    require(line.endswith(b'\n') and canonical(json.loads(line, object_pairs_hook=unique)) == canonical(message),
            'unexpected supervisor response')


def deliver(child, row):
    data = canonical(row)
    require(len(data) <= 4096 and child.stdin.write(data) == len(data), 'incomplete observation')


class Trial(Supervisor):
    """Route fixed guest commands and record what each process actually reads."""

    def open_supervisor(self, mode):
        self.child = self.stack.enter_context(launch(mode, self.online, self.path))
        if mode == 'start':
            deliver(self.child, identity(self.before))
        # On recovery the process must open the original record and ask
        # for B before receiving any input from the harness.
        expect(self.child, mode=mode, journalSha256=self.prior)
        if mode == 'start':
            self.original = self.path.stat()
        self.unchanged()
        self.starts.append(dict(mode=mode, journalSha256=self.prior, reads=[]))

    def read(self, node, command):
        self.unchanged()
        position = len(self.lab.events)
        row = self.nodes[node].act(command)
        self.unchanged()
        deliver(self.child, row)
        self.reads.append(position)
        self.starts[-1]['reads'].append(position)
        return row

    def miner_read(self, command):
        self.reads = []
        expect(self.child, node='B', command='lookup-return')
        miner = self.read('B', command)
        expect(self.child, node=self.online, command='lookup-return')
        return miner

    def record(self, code):
        if self.current['state'] == 'unknown':
            self.unchanged()
        self.steps.append(dict(reads=self.reads, exit=code, state=self.current['state'],
                               beforeSha256=self.prior, afterSha256=inspect_journal(self.path, self.current)))

    def finish_delegate(self, command, result, code):
        self.read(self.online, command)
        expect(self.child, result=result, exit=code)
        self.record(code)

    def close_supervisor(self):
        self.child.stdin.close()
        status = self.child.wait(timeout=10)
        require(not self.child.stdout.read(1), 'unexpected supervisor output')
        self.child.stdout.close()
        self.starts[-1]['exit'] = status
        self.child = None
        self.record(status)
        return status

    def restart(self):
        require([step['exit'] for step in self.steps] == [75, 76], 'unexpected restart boundary')
        miner = self.miner_read('reconfirmed')
        self.unchanged()
        position = len(self.lab.events)
        wallet = self.nodes[self.online].act('reconfirmed')
        require(wallet['tip'] == miner['tip'] and wallet['walletLocked'] is True
                and wallet['spend'] == miner['spend'], 'incorrect withheld reply')
        self.unchanged()
        stopped = interrupt(self.child)
        self.interruption = dict(signal=stopped, checkpoint='after-miner-before-wallet-reply',
                                 wallet=self.online, discarded=position)
        self.close_supervisor()
        self.open_supervisor('recover')
        self.miner = self.miner_read('reconfirmed')
        require(self.reads == [position + 1] and self.miner['tip'] == miner['tip'],
                'expected a fresh read at the same tip')
        return self.miner

    def route(self, guest, command):
        if guest.name == 'B':
            if command in ('first-confirmed', 'rolled-back'):
                return self.miner_read(command)
            if command == 'reconfirmed':
                return self.restart()

        row = guest.act(command)
        if guest.name == 'C' and command == 'spend-pending':
            self.starts = []
            self.before = self.current = dict(identity(row['spend']), version=1, state='unknown')
            self.prior = hashlib.sha256(canonical(self.before)).hexdigest()
            self.open_supervisor('start')
        elif command == 'reconnect':
            self.finish_delegate('rolled-back', 'retry', 75)
        elif guest.name == 'B' and command == 'remine':
            self.finish_delegate('reconfirmed', 'deferred', 76)
        elif guest.name == 'C' and command == 'reconfirmed':
            self.read(self.online, command)
            expect(self.child, result='confirmed')
            self.current = dict(self.before, state='confirmed', height=105, blockHash=self.miner['tip'])
            require(self.close_supervisor() == 0, 'recovery failed')
        return row


def run(args):
    require(not args.report.exists() and not args.report.is_symlink(), 'use a fresh report')
    guard = json.loads((ROOT / 'evidence/v0.9/guard.json').read_bytes())
    require(digest(args.binary) == guard['daemonSHA256'], 'expected guarded private P2P build')
    scripts = sources()
    with TemporaryDirectory(prefix='qbit-supervisor-') as directory:
        base = Path(directory) / 'native.json'
        lab = (SupervisorCluster(args.vm_tools, args.binary, GUEST, MODULES, base)
               if args.vm_tools else SpendProcesses(args.binary, base))
        with lab, ExitStack() as stack:
            trial = Trial(lab, stack, Path(directory) / 'intent.json', args.fork)
            exercise(trial, args.fork, None, False, None)
            require(trial.child is None and len(trial.starts) == 2, 'incomplete supervisor recovery')
        require(scripts == sources(), 'supervisor sources changed')
        report = json.loads(base.read_bytes())
        report['controller'] = dict(source_sha256=scripts, before=trial.before, permissions='0600',
                                    steps=trial.steps, interruption=trial.interruption,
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
