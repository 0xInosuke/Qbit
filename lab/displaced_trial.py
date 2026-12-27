"""Reorganize the private chain while both payment recovery processes are down."""
import argparse
from contextlib import ExitStack
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

sys.dont_write_bytecode = True
from cluster import Cluster, ROOT, digest, require, same, save
from concurrent_trial import ConcurrentTrial, sources as concurrent_sources
from payment_controller import identity
from payment_supervisor import generation
from spend import GUEST, MODULES, SpendProcesses, exercise
from supervisor_trial import expect

DRIVER = 'lab/displaced_trial.py'
READER = 'lab/payment_displaced.py'


def sources():
    return {**concurrent_sources(), DRIVER: digest(ROOT / DRIVER), READER: digest(ROOT / READER)}


class DisplacedCluster(Cluster):
    def source_hashes(self):
        files = (set(self.files) - {DRIVER}) | {'lab/spend.py'}
        return {name: digest(ROOT / name) for name in sorted(files)}


class DisplacedTrial(ConcurrentTrial):
    cold_restart = True

    def confirm_after_restart(self, visible):
        # Defer opening the fourth process until every peer has changed tips.
        self.visible = visible

    def check_publication(self):
        self.unchanged()
        require(generation(self.path) == self.visible, 'displaced publication changed')

    def observe(self, name, command):
        self.check_publication()
        row = self.nodes[name].act(command)
        self.check_publication()
        return row

    def check_active(self, peers):
        command = [sys.executable, '-I', '-B', ROOT / READER, self.online, self.path]
        self.child = self.stack.enter_context(subprocess.Popen(
            command, cwd=self.path.parent, env={}, bufsize=0, stdin=subprocess.PIPE, stdout=subprocess.PIPE))
        self.stack.callback(self.child.kill)
        expect(self.child, mode='check-active', journalSha256=self.prior)
        self.starts.append(dict(mode='check-active', journalSha256=self.prior, reads=[]))
        miner = self.miner_read('displaced')
        wallet = self.read(self.online, 'displaced')
        require(miner == peers['B'] and wallet == peers[self.online], 'branch changed during restart')
        expect(self.child, result='displaced', height=106, pending=True, exit=77)
        require(self.close_supervisor() == 77, 'stale confirmation accepted')
        self.check_publication()
        self.fault.update(outcome='displaced', directorySynced=False, sameFile=True)

    def displace(self, block):
        require(self.child is None and [s['exit'] for s in self.starts] == [-9, -9, -9],
                'expected three interrupted processes')
        require(block['tip'] == self.current['blockHash'], 'wrong confirmation')
        fork = 'A' if self.online == 'C' else 'C'
        isolated = self.observe(fork, 'disconnect')
        miner = self.observe('B', 'one-peer')
        same(block, isolated)
        same(block, miner)
        require(not isolated['networkactive'] and isolated['connections'] == 0
                and miner['connections'] == 1, 'unexpected partition')

        winner = self.observe(fork, 'displace')
        require(not winner['networkactive'] and winner['connections'] == 0
                and winner['chainwork'] > block['chainwork'], 'unexpected replacement')
        same(winner, self.observe(fork, 'reconnect'))
        peers = {name: self.observe(name, 'displaced') for name in 'ABC'}
        for row in peers.values():
            same(winner, row)
            require(row['branch'] == winner['branch'] and row['branch']['orphan'] == block['tip']
                    and row['utxoHash'] == winner['utxoHash'] and row['verified'] is True
                    and identity(row) == identity(winner) == identity(self.current), 'different replacement')
        self.check_active(peers)
        return winner


def run(args):
    require(not args.report.exists() and not args.report.is_symlink(), 'use a fresh report')
    guard = json.loads((ROOT / 'evidence/v0.9/guard.json').read_bytes())
    require(digest(args.binary) == guard['daemonSHA256'], 'expected guarded private P2P build')
    scripts = sources()
    with TemporaryDirectory(prefix='qbit-displaced-') as directory:
        base = Path(directory) / 'native.json'
        lab = (DisplacedCluster(args.vm_tools, args.binary, GUEST, MODULES, base)
               if args.vm_tools else SpendProcesses(args.binary, base))
        with lab, ExitStack() as stack:
            trial = DisplacedTrial(lab, stack, Path(directory) / 'intent.json', args.fork)
            exercise(trial, args.fork, None, False, None, after_settlement=trial.displace)
            require(trial.child is None and len(trial.starts) == 4, 'incomplete restart')
            trial.check_publication()
        require(scripts == sources(), 'recovery sources changed')
        report = json.loads(base.read_bytes())
        report['controller'] = dict(source_sha256=scripts, before=trial.before, permissions='0600',
                                    steps=trial.steps, interruption=trial.interruption, race=trial.race,
                                    supervisor=dict(target='payment-supervisor', starts=trial.starts),
                                    displaced=trial.fault)
        save(args.report, report)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('binary', type=Path)
    parser.add_argument('report', type=Path)
    parser.add_argument('--fork', required=True, choices=['A', 'C'])
    parser.add_argument('--vm-tools', type=Path)
    run(parser.parse_args())
    print('PASS', parser.prog)
