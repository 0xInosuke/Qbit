"""Advance the private chain during the single retry of a split payment read."""
import argparse
from contextlib import contextmanager, ExitStack
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

sys.dont_write_bytecode = True
from cluster import Cluster, ROOT, digest, require, save
from controller_trial import expect, send
from mixed_trial import Supervisor, sources as mixed_sources
from spend import GUEST, MODULES, SpendProcesses, exercise

WORKER = 'lab/bounded_controller.py'
DRIVER = 'lab/bounded_trial.py'


def sources():
    return {**mixed_sources(), WORKER: digest(ROOT / WORKER), DRIVER: digest(ROOT / DRIVER)}


class BoundedCluster(Cluster):
    def source_hashes(self):
        files = (set(self.files) - {DRIVER}) | {'lab/spend.py'}
        return {name: digest(ROOT / name) for name in sorted(files)}


@contextmanager
def inspector(online, path, branch):
    with subprocess.Popen([sys.executable, '-I', '-B', ROOT / WORKER, online, path],
                          cwd=path.parent, env={}, stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, text=True) as child:
        try:
            send(child, branch)
            yield child
        finally:
            if child.poll() is None:
                child.kill()


class BoundedSupervisor(Supervisor):
    def start(self, command):
        if command == 'first-confirmed':
            return super().start(command)

        # Reuse the original inode, change time and digest checks across
        # both process exits. Neither split read may replace the intent.
        expected = {'rolled-back': [75], 'reconfirmed': [75, 76]}
        require(self.child is None and [step['exit'] for step in self.steps] == expected[command],
                'unexpected read after retry limit')
        self.unchanged()
        first_wallet = self.lab.events[self.steps[0]['reads'][1]]
        worker = inspector(self.online, self.path, first_wallet['branch'])
        self.child = self.stack.enter_context(worker)
        self.reads = []
        expect(self.child, dict(node='B', command='lookup-return'))
        self.miner = self.lookup('B', command)
        expect(self.child, dict(node=self.online, command='lookup-return'))
        return self.miner

    def mine_during_retry(self, miner):
        require(len(self.steps) == 1 and self.child is not None and self.miner['height'] == 104,
                'expected a pending wallet request before mining')
        self.unchanged()
        block = miner.act('remine')
        # Let the connected wallet see the new block over native P2P. The
        # outstanding request receives this observation, never the block.
        wallet = self.lookup(self.online, 'reconfirmed')
        require(wallet['tip'] == block['tip'] and wallet['branch'] == self.miner['branch']
                and wallet['chainwork'] > self.miner['chainwork'], 'unexpected extension')
        expect(self.child, dict(result='deferred'))
        self.child.stdin.close()
        status = self.child.wait(timeout=10)
        require(status == 76 and not self.child.stdout.read(1), 'observer exceeded the retry limit')
        self.unchanged()
        self.steps.append(dict(reads=self.reads, beforeSha256=self.prior, afterSha256=digest(self.path),
                               state=self.current['state'], exit=status))
        self.child = None
        return block

    def route(self, guest, command):
        if guest.name == 'C' and command == 'rolled-back':
            # Keep the normal ledger audit, leaving the worker waiting
            # until B mines. Only the dedicated wallet lookup may reply.
            return guest.act(command)
        if guest.name == 'B' and command == 'remine':
            return self.mine_during_retry(guest)
        return super().route(guest, command)


def run(args):
    require(not args.report.exists() and not args.report.is_symlink(), 'use a fresh report')
    guard = json.loads((ROOT / 'evidence/v0.9/guard.json').read_bytes())
    require(digest(args.binary) == guard['daemonSHA256'], 'expected guarded private P2P build')
    scripts = sources()
    with TemporaryDirectory(prefix='qbit-bounded-') as directory:
        base = Path(directory) / 'native.json'
        lab = (BoundedCluster(args.vm_tools, args.binary, GUEST, MODULES, base)
               if args.vm_tools else SpendProcesses(args.binary, base))
        with lab, ExitStack() as stack:
            supervisor = BoundedSupervisor(lab, stack, Path(directory) / 'intent.json', args.fork)
            exercise(supervisor, args.fork, None, False, None)
            require([step['exit'] for step in supervisor.steps] == [75, 76, 0]
                    and supervisor.child is None, 'missing final reconciliation')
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
