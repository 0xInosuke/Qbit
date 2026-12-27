"""Recover a private payment observation after losing the wallet reply."""
import argparse
from contextlib import ExitStack
import json
from pathlib import Path
import signal
import sys
from tempfile import TemporaryDirectory

sys.dont_write_bytecode = True
from bounded_trial import BoundedSupervisor, sources as bounded_sources
from cluster import Cluster, ROOT, digest, require, save
from controller_trial import interrupt
from payment_controller import canonical
from spend import GUEST, MODULES, SpendProcesses, exercise

DRIVER = 'lab/interrupted_trial.py'


def sources():
    return {**bounded_sources(), DRIVER: digest(ROOT / DRIVER)}


class InterruptedCluster(Cluster):
    def source_hashes(self):
        # The guest runs the existing spend exercise. Pin this host driver
        # with the other controller files instead of the guest inputs.
        files = (set(self.files) - {DRIVER}) | {'lab/spend.py'}
        return {name: digest(ROOT / name) for name in sorted(files)}


class InterruptedSupervisor(BoundedSupervisor):
    """Replace exactly one observer after its miner read, keeping guests live."""

    interruption = None

    def discard_reply(self):
        # start() has already consumed the worker's wallet request. Hold the
        # corresponding guest reply here so the worker never receives it.
        child = self.child
        self.unchanged()
        discarded = len(self.lab.events)
        wallet = self.nodes[self.online].act('reconfirmed')
        require(wallet['id'] == self.online and wallet['walletLocked'] is True
                and wallet['tip'] == self.miner['tip'] and wallet['spend'] == self.miner['spend'],
                'unexpected withheld wallet observation')
        self.unchanged()
        stopped = interrupt(child)
        require(stopped == 'SIGKILL' and child.returncode == -signal.SIGKILL,
                'missing observer termination')
        child.stdin.close()
        require(not child.stdout.read(1), 'unexpected output before wallet reply')
        child.stdout.close()
        self.child = None
        self.unchanged()
        self.interruption = dict(signal=stopped, checkpoint='after-miner-before-wallet-reply',
                                 wallet=self.online, discarded=discarded)
        return dict(reads=self.reads, beforeSha256=self.prior, afterSha256=digest(self.path),
                    state=self.current['state'], exit=child.returncode)

    def start(self, command):
        if command != 'reconfirmed':
            return super().start(command)

        require(self.interruption is None, 'unexpected second interruption')
        prior = super().start(command)
        lost = self.discard_reply()
        # The completed retry history is still [75, 76]. Reopen the intent
        # through the same recovery entry point, with a new pair of pipes.
        # Never pass the previous observation into the new worker.
        fresh = super().start(command)
        # The first refresh indexes the new block. The next refresh checks
        # the same chain and pool without downloading that block again.
        expected = dict(prior, index=dict(prior['index'], readBlocks=0))
        require(canonical(prior['index']['readBlocks']) == canonical(1)
                and canonical(fresh) == canonical(expected)
                and self.reads == [self.interruption['discarded'] + 1],
                'miner changed during observer restart')
        self.steps.append(lost)
        return fresh


def run(args):
    require(not args.report.exists() and not args.report.is_symlink(), 'use a fresh report')
    guard = json.loads((ROOT / 'evidence/v0.9/guard.json').read_bytes())
    require(digest(args.binary) == guard['daemonSHA256'], 'expected guarded private P2P build')
    scripts = sources()
    with TemporaryDirectory(prefix='qbit-interrupted-') as directory:
        base = Path(directory) / 'native.json'
        lab = (InterruptedCluster(args.vm_tools, args.binary, GUEST, MODULES, base)
               if args.vm_tools else SpendProcesses(args.binary, base))
        with lab, ExitStack() as stack:
            supervisor = InterruptedSupervisor(lab, stack, Path(directory) / 'intent.json', args.fork)
            exercise(supervisor, args.fork, None, False, None)
            require([step['exit'] for step in supervisor.steps] == [75, 76, -signal.SIGKILL, 0]
                    and supervisor.child is None, 'incomplete observer recovery')
        require(scripts == sources(), 'observer sources changed')
        report = json.loads(base.read_bytes())
        report['controller'] = dict(source_sha256=scripts, before=supervisor.before,
                                    permissions='0600', interruption=supervisor.interruption,
                                    steps=supervisor.steps)
        save(args.report, report)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('binary', type=Path)
    parser.add_argument('report', type=Path)
    parser.add_argument('--fork', required=True, choices=['A', 'C'])
    parser.add_argument('--vm-tools', type=Path)
    run(parser.parse_args())
    print('PASS', parser.prog)
