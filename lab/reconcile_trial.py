"""Settle the same signed return after a second private chain reorganization."""
import argparse
from contextlib import ExitStack
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

sys.dont_write_bytecode = True
from cluster import Cluster, ROOT, digest, require, same, save
from displaced_trial import DisplacedTrial, sources as displaced_sources
from payment_concurrent import journal_hash
from payment_controller import identity
from payment_supervisor import generation
from spend import GUEST, MODULES, SpendProcesses, exercise
from supervisor_trial import expect

DRIVER = 'lab/reconcile_trial.py'
WORKER = 'lab/payment_reconcile.py'


def sources():
    return {**displaced_sources(), DRIVER: digest(ROOT / DRIVER), WORKER: digest(ROOT / WORKER)}


class ReconcileCluster(Cluster):
    def source_hashes(self):
        files = (set(self.files) - {DRIVER}) | {'lab/spend.py'}
        return {name: digest(ROOT / name) for name in sorted(files)}


class ReconcileTrial(DisplacedTrial):
    def open_reconciliation(self):
        require(self.child is None and self.starts[-1]['exit'] == 77, 'expected displacement')
        self.check_publication()
        command = [sys.executable, '-I', '-B', ROOT / WORKER, self.online, self.path]
        self.child = self.stack.enter_context(subprocess.Popen(
            command, cwd=self.path.parent, env={}, bufsize=0, stdin=subprocess.PIPE, stdout=subprocess.PIPE))
        self.stack.callback(self.child.kill)
        expect(self.child, mode='reconcile', journalSha256=self.prior)
        self.starts.append(dict(mode='reconcile', journalSha256=self.prior, reads=[]))
        miner = self.miner_read('displaced')
        wallet = self.read(self.online, 'displaced')
        require([miner, wallet] == self.lab.events[-4:-2], 'replacement branch changed')
        # Hold the second miner request until all three peers see the new block.
        expect(self.child, node='B', command='lookup-return')
        self.check_publication()
        return miner

    def confirm(self, peers):
        miner = self.read('B', 'reconciled')
        expect(self.child, node=self.online, command='lookup-return')
        wallet = self.read(self.online, 'reconciled')
        require(miner == peers['B'] and wallet == peers[self.online], 'settlement changed')
        updated = dict(self.current, height=107, blockHash=miner['tip'])
        committed = journal_hash(updated)
        expect(self.child, result='confirmed', height=107, journalSha256=committed, directorySynced=True)
        self.current = updated
        require(self.close_supervisor() == 0, 'missing settlement')
        require(self.steps[-1]['afterSha256'] == committed, 'journal digest differs from receipt')
        visible = generation(self.path)
        require(visible[:2] != self.visible[:2], 'journal was not replaced')
        self.prior, self.original, self.visible = committed, self.path.stat(), visible
        self.check_publication()
        self.reconciliation = dict(outcome='replaced', height=107, journalSha256=committed,
                                   directorySynced=True, acknowledged=True, sameFile=False)

    def settle(self, block):
        winner = self.displace(block)
        pending = self.open_reconciliation()
        same(winner, pending)
        mined = self.observe('B', 'mine-again')
        require(mined['height'] == 107 and mined['pending'] == 0, 'return still pending')
        peers = {name: self.observe(name, 'reconciled') for name in 'ABC'}
        for row in peers.values():
            same(mined, row)
            require(row['previous'] == pending['tip'] and row['branch'] == pending['branch']
                    and row['utxoHash'] == peers['B']['utxoHash'] and row['verified'] is True
                    and identity(row) == identity(self.current), 'inconsistent return settlement')
        self.confirm(peers)
        return mined


def run(args):
    require(not args.report.exists() and not args.report.is_symlink(), 'use a fresh report')
    guard = json.loads((ROOT / 'evidence/v0.9/guard.json').read_bytes())
    require(digest(args.binary) == guard['daemonSHA256'], 'expected guarded private P2P build')
    scripts = sources()
    with TemporaryDirectory(prefix='qbit-reconcile-') as directory:
        base = Path(directory) / 'native.json'
        lab = (ReconcileCluster(args.vm_tools, args.binary, GUEST, MODULES, base)
               if args.vm_tools else SpendProcesses(args.binary, base))
        with lab, ExitStack() as stack:
            trial = ReconcileTrial(lab, stack, Path(directory) / 'intent.json', args.fork)
            exercise(trial, args.fork, None, False, None, after_settlement=trial.settle)
            require(trial.child is None and len(trial.starts) == 5, 'incomplete settlement')
            trial.check_publication()
        require(scripts == sources(), 'recovery sources changed')
        report = json.loads(base.read_bytes())
        report['controller'] = dict(source_sha256=scripts, before=trial.before, permissions='0600',
                                    steps=trial.steps, interruption=trial.interruption, race=trial.race,
                                    supervisor=dict(target='payment-supervisor', starts=trial.starts),
                                    displaced=trial.fault, reconciliation=trial.reconciliation)
        save(args.report, report)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('binary', type=Path)
    parser.add_argument('report', type=Path)
    parser.add_argument('--fork', required=True, choices=['A', 'C'])
    parser.add_argument('--vm-tools', type=Path)
    run(parser.parse_args())
    print('PASS', parser.prog)
