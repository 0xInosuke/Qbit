"""Interrupt the private payment observer after dropping an orphaned confirmation."""
import argparse
from contextlib import contextmanager
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

sys.dont_write_bytecode = True
from cluster import Cluster, ROOT, digest, require, save
from controller_trial import DRIVER, WORKER, Peer, expect, inspect_journal, interrupt, send
from payment_controller import identity, persist
from spend import GUEST, MODULES, SpendProcesses, exercise

OBSERVER = 'lab/rollback_controller.py'
TRIAL = 'lab/rollback_trial.py'
STAGES = ('first-confirmed', 'rolled-back', 'reconfirmed')


def sources():
    return {name: digest(ROOT / name) for name in (WORKER, DRIVER, OBSERVER, TRIAL)}


class RollbackCluster(Cluster):
    def source_hashes(self):
        # Keep the native spend manifest independent of the host observer.
        files = (set(self.files) - {TRIAL}) | {'lab/spend.py'}
        return {name: digest(ROOT / name) for name in sorted(files)}


@contextmanager
def observer(online, path):
    # Nothing in the worker arguments names a height, a phase or an outcome.
    with subprocess.Popen([sys.executable, '-I', '-B', ROOT / OBSERVER, online, path],
                          cwd=path.parent, env={}, stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, text=True) as child:
        try:
            yield child
        finally:
            if child.poll() is None:
                child.kill()


class Supervisor:
    def __init__(self, lab, path, fork):
        self.lab = lab
        self.path = path
        self.online = 'C' if fork == 'A' else 'A'
        self.rows = {}
        self.steps = []
        self.before = self.current = None

    def boot(self, name):
        return Peer(self.lab.boot(name), self)

    def ready(self, peer):
        return self.lab.ready(peer.guest)

    def route(self, guest, command):
        row = guest.act(command)
        if command == 'spend-pending' and guest.name == 'C':
            payment = identity(row['spend'])
            persist(self.path, payment, 'unknown')
            self.before = self.current = dict(payment, version=1, state='unknown')
        if command in STAGES and guest.name in ('B', self.online):
            require(command == STAGES[len(self.steps)] and guest.name not in self.rows,
                    'unexpected fork observation')
            self.rows[guest.name] = row
            # The native exercise visits A before B after reconnection.
            # Feed exactly this stage's two observations in miner-first order
            # before allowing the exercise to advance the chain again.
            if len(self.rows) == 2:
                self.reconcile(command)
                self.rows.clear()
        return row

    def reconcile(self, event):
        before = inspect_journal(self.path, self.current)
        miner = self.rows['B']
        reads = []
        with observer(self.online, self.path) as child:
            for node in ('B', self.online):
                expect(child, dict(node=node, command='lookup-return'))
                require(inspect_journal(self.path, self.current) == before, 'premature write')
                row = self.rows[node]
                require(row['id'] == node and row['event'] == event, 'wrong observation')
                reads.append(node + '.' + event)
                send(child, row)

            if event == 'rolled-back':
                expect(child, dict(checkpoint='rollback-durable'))
                current = dict(self.before, state='pending')
                durable = inspect_journal(self.path, current)
                status = interrupt(child)
                require(inspect_journal(self.path, current) == durable, 'lost rollback')
            else:
                expect(child, dict(result='confirmed'))
                child.stdin.close()
                status = child.wait(timeout=10)
                require(status == 0, 'observer failed')
                current = dict(self.before, state='confirmed', blockHash=miner['tip'], height=miner['height'])
            require(not child.stdout.read(1), 'unexpected observer command')
        self.steps.append(dict(event=event, reads=reads, beforeSha256=before,
                               afterSha256=inspect_journal(self.path, current),
                               state=current['state'], exit=status))
        self.current = current


def run(args):
    require(not args.report.exists() and not args.report.is_symlink(), 'use a fresh report')
    guard = json.loads((ROOT / 'evidence/v0.9/guard.json').read_bytes())
    require(digest(args.binary) == guard['daemonSHA256'], 'expected the guarded private P2P build')
    scripts = sources()
    with TemporaryDirectory(prefix='qbit-rollback-') as directory:
        base = Path(directory) / 'native.json'
        lab = (RollbackCluster(args.vm_tools, args.binary, GUEST, MODULES, base)
               if args.vm_tools else SpendProcesses(args.binary, base))
        with lab:
            supervisor = Supervisor(lab, Path(directory) / 'intent.json', args.fork)
            exercise(supervisor, args.fork, None, False, None)
            require(len(supervisor.steps) == len(STAGES) and not supervisor.rows,
                    'incomplete fork observations')
        require(scripts == sources(), 'observer sources changed')
        report = json.loads(base.read_bytes())
        report['controller'] = dict(source_sha256=scripts, before=supervisor.before,
                                    permissions='0600', steps=supervisor.steps)
        save(args.report, report)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('binary', type=Path)
    parser.add_argument('report', type=Path)
    parser.add_argument('--fork', required=True, choices=['A', 'C'])
    parser.add_argument('--vm-tools', type=Path)
    run(parser.parse_args())
    print('PASS', parser.prog)
