"""Mine the displaced return from B's pool and update the receipt once."""
import argparse
from contextlib import ExitStack
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

sys.dont_write_bytecode = True
from advanced_trial import AdvancedCluster, sources as advanced_sources
from cluster import ROOT, digest, require, same, save
from payment_concurrent import journal_hash
from payment_controller import identity
from payment_supervisor import generation
from spend import GUEST, MODULES, SpendProcesses, exercise
from stale_trial import StaleTrial
from supervisor_trial import expect

DRIVER = 'lab/settle_trial.py'
WORKER = 'lab/payment_settle.py'


class SettleTrial(StaleTrial):
    scripts = (DRIVER, WORKER)
    worker = WORKER
    publish_args = ()
    expected_starts = 7

    @classmethod
    def sources(cls):
        files = {name: digest(ROOT / name) for name in cls.scripts}
        return {**advanced_sources(StaleTrial.driver), **files}

    def start_settlement(self, mode, *args):
        require(self.child is None, 'previous settlement process still active')
        self.check_publication()
        command = [sys.executable, '-I', '-B', ROOT / self.worker, self.online, self.path, *args]
        self.child = self.stack.enter_context(subprocess.Popen(
            command, cwd=self.path.parent, env={}, bufsize=0, stdin=subprocess.PIPE, stdout=subprocess.PIPE))
        self.stack.callback(self.child.kill)
        expect(self.child, mode=mode, journalSha256=self.prior)
        self.starts.append(dict(mode=mode, journalSha256=self.prior, reads=[]))
        self.check_publication()

    def open_settlement(self):
        require(self.starts[-1]['exit'] == 77, 'expected a withheld receipt')
        self.start_settlement('settle', *self.publish_args)
        miner = self.miner_read('superseded')
        wallet = self.read(self.online, 'superseded')
        require([miner, wallet] == self.lab.events[-4:-2], 'pending branch changed')
        # Wait for the second pair of reads before allowing B to mine.
        expect(self.child, node='B', command='lookup-return')
        self.check_publication()

    def read_settlement(self, peers):
        miner = self.read('B', 'resettled')
        expect(self.child, node=self.online, command='lookup-return')
        wallet = self.read(self.online, 'resettled')
        require(miner == peers['B'] and wallet == peers[self.online], 'peer view changed before receipt')
        return dict(self.current, height=miner['height'], blockHash=miner['tip'])

    def record_replacement(self, updated, status):
        self.current = updated
        committed = journal_hash(updated)
        require(self.close_supervisor() == status and self.steps[-1]['afterSha256'] == committed,
                'unexpected writer exit or inconsistent payment journal')
        visible = generation(self.path)
        require(visible[:2] != self.visible[:2], 'journal was not replaced')
        self.prior, self.original, self.visible = committed, self.path.stat(), visible
        self.check_publication()
        self.settlement = dict(outcome='replaced', height=updated['height'], journalSha256=committed,
                               directorySynced=status == 0, acknowledged=status == 0, sameFile=False)

    def acknowledge(self, peers):
        updated = self.read_settlement(peers)
        expect(self.child, result='confirmed', height=updated['height'], journalSha256=journal_hash(updated),
               directorySynced=True)
        self.record_replacement(updated, 0)

    def settlement_report(self):
        return dict(settlement=self.settlement)

    def settle(self, block):
        pending = super().settle(block)
        self.open_settlement()
        mined = self.observe('B', 'mine-return')
        require(mined['height'] == 109 and mined['pending'] == 0, 'return still pending')
        peers = {name: self.observe(name, 'resettled') for name in 'ABC'}
        for name, row in peers.items():
            same(mined, row)
            require(row['previous'] == pending['tip'] and row['replacement'] == pending['previous']
                    and row['inclusion'] == pending['inclusion'] and row['branch'] == pending['branch']
                    and row['utxoHash'] == peers['B']['utxoHash'] != pending['utxoHash']
                    and row['verified'] is True and row['confirmations'] == 1
                    and row['feeSats'] == 2910 and identity(row) == identity(self.current),
                    'inconsistent settlement on the winning branch')
            if name != 'B':
                require(row['walletLocked'] is True and row['walletConfirmations'] == 1
                        and row['spendableSats'] == self.settlement[name]['spendableSats']
                        and row['pendingSats'] == 0, 'unexpected wallet balance after settlement')
        self.acknowledge(peers)
        return mined


def run(args, trial_class=SettleTrial):
    require(not args.report.exists() and not args.report.is_symlink(), 'use a fresh report')
    guard = json.loads((ROOT / 'evidence/v0.9/guard.json').read_bytes())
    require(digest(args.binary) == guard['daemonSHA256'], 'expected guarded private P2P build')
    scripts = trial_class.sources()
    with TemporaryDirectory(prefix='qbit-settle-') as directory:
        base = Path(directory) / 'native.json'
        lab = (AdvancedCluster(args.vm_tools, args.binary, GUEST, MODULES, base)
               if args.vm_tools else SpendProcesses(args.binary, base))
        with lab, ExitStack() as stack:
            trial = trial_class(lab, stack, Path(directory) / 'intent.json', args.fork)
            exercise(trial, args.fork, None, False, None, after_settlement=trial.settle)
            require(trial.child is None and len(trial.starts) == trial.expected_starts, 'incomplete settlement')
            trial.check_publication()
        require(scripts == trial_class.sources(), 'settlement sources changed')
        report = json.loads(base.read_bytes())
        report['controller'] = dict(source_sha256=scripts, before=trial.before, permissions='0600',
                                    steps=trial.steps, interruption=trial.interruption, race=trial.race,
                                    supervisor=dict(target='payment-supervisor', starts=trial.starts),
                                    displaced=trial.fault, reconciliation=trial.reconciliation,
                                    lostReply=trial.lost_reply, **trial.settlement_report())
        save(args.report, report)


def main(trial_class, description):
    parser = argparse.ArgumentParser(description=description, allow_abbrev=False)
    parser.add_argument('binary', type=Path)
    parser.add_argument('report', type=Path)
    parser.add_argument('--fork', required=True, choices=['A', 'C'])
    parser.add_argument('--vm-tools', type=Path)
    run(parser.parse_args(), trial_class)
    print('PASS', parser.prog)


if __name__ == '__main__':
    main(SettleTrial, __doc__)
