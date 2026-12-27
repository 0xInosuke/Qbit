"""Let a real private reorganization separate the miner and wallet reads."""
import argparse
from contextlib import contextmanager, ExitStack
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

sys.dont_write_bytecode = True
from cluster import Cluster, ROOT, digest, require, save
from controller_trial import Peer, expect, inspect_journal, send
from payment_controller import identity, persist
from rollback_trial import observer, sources as rollback_sources
from spend import GUEST, MODULES, SpendProcesses, exercise

WORKER = 'lab/mixed_controller.py'
DRIVER = 'lab/mixed_trial.py'


def sources():
    return {**rollback_sources(), WORKER: digest(ROOT / WORKER), DRIVER: digest(ROOT / DRIVER)}


class MixedCluster(Cluster):
    def source_hashes(self):
        # Bind the host driver separately from the unchanged guest exercise.
        files = (set(self.files) - {DRIVER}) | {'lab/spend.py'}
        return {name: digest(ROOT / name) for name in sorted(files)}


@contextmanager
def inspector(online, path, anchor):
    with subprocess.Popen([sys.executable, '-I', '-B', ROOT / WORKER, online, path],
                          cwd=path.parent, env={}, stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, text=True) as child:
        try:
            send(child, anchor)
            yield child
        finally:
            if child.poll() is None:
                child.kill()


class Supervisor:
    def __init__(self, lab, stack, path, fork):
        self.lab, self.stack, self.path = lab, stack, path
        self.online = 'C' if fork == 'A' else 'A'
        self.nodes = {}
        self.steps = []
        self.child = None
        self.anchor = {}

    def boot(self, name):
        self.nodes[name] = self.lab.boot(name)
        return Peer(self.nodes[name], self)

    def ready(self, peer):
        return self.lab.ready(peer.guest)

    def start(self, command):
        expected = ('first-confirmed', 'rolled-back', 'reconfirmed')[len(self.steps)]
        require(self.child is None and command == expected, 'unexpected observer phase')
        self.prior = inspect_journal(self.path, self.current)
        self.original = self.path.stat()
        worker = (observer(self.online, self.path) if command == 'reconfirmed'
                  else inspector(self.online, self.path, self.anchor))
        self.child = self.stack.enter_context(worker)
        expect(self.child, dict(node='B', command='lookup-return'))
        self.reads = []
        miner = self.lookup('B', command)
        # The wallet request is outstanding before the competing node mines.
        # No expected tip or wallet snapshot is handed to the worker here.
        expect(self.child, dict(node=self.online, command='lookup-return'))
        if command == 'first-confirmed':
            self.anchor = dict(orphan=miner['tip'], creditBlock=miner['branch']['creditBlock'])
        self.miner = miner
        return miner

    def unchanged(self):
        info = self.path.stat()
        require(info.st_ino == self.original.st_ino and info.st_ctime_ns == self.original.st_ctime_ns
                and inspect_journal(self.path, self.current) == self.prior, 'premature journal change')

    def lookup(self, name, command):
        self.unchanged()
        self.reads.append(len(self.lab.events))
        row = self.nodes[name].act(command)
        self.unchanged()
        send(self.child, row)
        return row

    def finish(self, command, result):
        wallet = self.lookup(self.online, command)
        expect(self.child, dict(result=result))
        self.child.stdin.close()
        status = self.child.wait(timeout=10)
        require(not self.child.stdout.read(1), 'unexpected observer command')
        if result == 'retry':
            require(status == 75 and wallet['branch']['orphan'] == self.miner['tip']
                    and wallet['chainwork'] > self.miner['chainwork'], 'wrong fork during lookup')
            self.unchanged()
        else:
            require(status == 0 and wallet['tip'] == self.miner['tip'], 'inconsistent retry')
            self.current = dict(self.before, state=result)
            if result == 'confirmed':
                self.current.update(height=self.miner['height'], blockHash=self.miner['tip'])
        self.steps.append(dict(reads=self.reads, beforeSha256=self.prior,
                               afterSha256=inspect_journal(self.path, self.current),
                               state=self.current['state'], exit=status))
        self.child = None

    def route(self, guest, command):
        if guest.name == 'B' and command in ('first-confirmed', 'rolled-back', 'reconfirmed'):
            return self.start(command)
        row = guest.act(command)
        if guest.name == 'C' and command == 'spend-pending':
            payment = identity(row['spend'])
            persist(self.path, payment, 'unknown')
            self.before = self.current = dict(payment, version=1, state='unknown')
        elif command == 'reconnect':
            # This fresh wallet read precedes all three routine rollback audits.
            self.finish('rolled-back', 'retry')
        elif guest.name == 'C' and command in ('rolled-back', 'reconfirmed'):
            # Keep routine A/B/C audits independent of both wallet lookups.
            self.finish(command, 'pending' if command == 'rolled-back' else 'confirmed')
        return row


def run(args):
    require(not args.report.exists() and not args.report.is_symlink(), 'use a fresh report')
    guard = json.loads((ROOT / 'evidence/v0.9/guard.json').read_bytes())
    require(digest(args.binary) == guard['daemonSHA256'], 'expected guarded private P2P build')
    scripts = sources()
    with TemporaryDirectory(prefix='qbit-mixed-') as directory:
        base = Path(directory) / 'native.json'
        lab = (MixedCluster(args.vm_tools, args.binary, GUEST, MODULES, base)
               if args.vm_tools else SpendProcesses(args.binary, base))
        with lab, ExitStack() as stack:
            supervisor = Supervisor(lab, stack, Path(directory) / 'intent.json', args.fork)
            exercise(supervisor, args.fork, None, False, None)
            require(len(supervisor.steps) == 3 and supervisor.child is None, 'missing read pair')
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
