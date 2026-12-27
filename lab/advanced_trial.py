"""Recover the original receipt after a private miner advances the active tip."""
import argparse
from contextlib import ExitStack
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

sys.dont_write_bytecode = True
from cluster import Cluster, ROOT, digest, require, same, save
from payment_controller import identity
from reconcile_ack_trial import ReceiptTrial, sources as receipt_sources
from spend import GUEST, MODULES, SpendProcesses, exercise
from supervisor_trial import expect

DRIVER = 'lab/advanced_trial.py'
READER = 'lab/payment_advanced.py'


def sources(driver=DRIVER):
    scripts = {name: digest(ROOT / name) for name in sorted({DRIVER, READER, driver})}
    return {**receipt_sources(), **scripts}


class AdvancedCluster(Cluster):
    def source_hashes(self):
        # The controller records its entry point separately from guest sources.
        driver = str(Path(sys.argv[0]).resolve().relative_to(ROOT))
        files = (set(self.files) - {driver}) | {'lab/spend.py'}
        return {name: digest(ROOT / name) for name in sorted(files)}


class AdvancedTrial(ReceiptTrial):
    driver = DRIVER
    observation = 'advanced'

    def confirm(self, peers):
        miner = self.read('B', 'reconciled')
        expect(self.child, node=self.online, command='lookup-return')
        wallet = self.read(self.online, 'reconciled')
        require(miner == peers['B'] and wallet == peers[self.online], 'settlement changed')
        self.interrupt_publication(dict(self.current, height=107, blockHash=miner['tip']))
        self.settlement = peers

    def recover(self, peers):
        # Only the wallet role and file path reach the new interpreter.
        require(self.child is None, 'writer still active')
        self.check_publication()
        command = [sys.executable, '-I', '-B', ROOT / READER, self.online, self.path]
        self.child = self.stack.enter_context(subprocess.Popen(
            command, cwd=self.path.parent, env={}, bufsize=0, stdin=subprocess.PIPE, stdout=subprocess.PIPE))
        self.stack.callback(self.child.kill)
        mode = 'recover-advanced'
        expect(self.child, mode=mode, journalSha256=self.prior)
        self.starts.append(dict(mode=mode, journalSha256=self.prior, reads=[]))
        miner = self.miner_read(self.observation)
        wallet = self.read(self.online, self.observation)
        require(miner == peers['B'] and wallet == peers[self.online], 'ledger changed before receipt')
        self.check_reply(miner)
        self.check_publication()

    def check_reply(self, miner):
        receipt = dict(outcome='reused', height=self.current['height'], tipHeight=miner['height'],
                       confirmations=miner['confirmations'])
        expect(self.child, result='confirmed', journalSha256=self.prior, **receipt)
        require(self.close_supervisor() == 0, 'missing recovery receipt')
        self.lost_reply['recovery'] = dict(sameFile=True, acknowledged=True, **receipt)

    def settle(self, block):
        saved = super().settle(block)
        require(self.child is None and self.starts[-1]['exit'] == -9, 'writer must have exited')
        require(saved['tip'] == self.current['blockHash'], 'wrong saved confirmation')
        peers = self.advance(saved)
        self.recover(peers)
        return peers['B']

    def advance(self, saved):
        mined = self.observe('B', 'advance-tip')
        require(mined['height'] == saved['height'] + 1 and mined['pending'] == 0
                and mined['chainwork'] > saved['chainwork'], 'active tip did not advance')
        peers = {name: self.observe(name, 'advanced') for name in 'ABC'}
        for name, row in peers.items():
            same(mined, row)
            prior = self.settlement[name]
            expected = dict(height=saved['height'], hash=saved['tip'], previous=prior['previous'], active=True)
            require(row['inclusion'] == expected and row['previous'] == saved['tip']
                    and row['confirmations'] == 2 and row['tipTransactions'] == 1
                    and row['branch'] == prior['branch'] and row['verified'] is True
                    and identity(row) == identity(self.current)
                    and row['utxoHash'] == peers['B']['utxoHash'] != prior['utxoHash'],
                    'inconsistent active ancestry')
            if name != 'B':
                require(row['walletConfirmations'] == 2 and row['walletLocked'] is True
                        and row['spendableSats'] == prior['spendableSats'] and row['pendingSats'] == 0,
                        'wallet changed during extension')
        return peers


def run(args, trial_class=AdvancedTrial):
    require(not args.report.exists() and not args.report.is_symlink(), 'use a fresh report')
    guard = json.loads((ROOT / 'evidence/v0.9/guard.json').read_bytes())
    require(digest(args.binary) == guard['daemonSHA256'], 'expected guarded private P2P build')
    scripts = sources(trial_class.driver)
    with TemporaryDirectory(prefix='qbit-advanced-') as directory:
        base = Path(directory) / 'native.json'
        lab = (AdvancedCluster(args.vm_tools, args.binary, GUEST, MODULES, base)
               if args.vm_tools else SpendProcesses(args.binary, base))
        with lab, ExitStack() as stack:
            trial = trial_class(lab, stack, Path(directory) / 'intent.json', args.fork)
            exercise(trial, args.fork, None, False, None, after_settlement=trial.settle)
            require(trial.child is None and len(trial.starts) == 6, 'incomplete recovery')
            trial.check_publication()
        require(scripts == sources(trial_class.driver), 'recovery sources changed')
        report = json.loads(base.read_bytes())
        report['controller'] = dict(source_sha256=scripts, before=trial.before, permissions='0600',
                                    steps=trial.steps, interruption=trial.interruption, race=trial.race,
                                    supervisor=dict(target='payment-supervisor', starts=trial.starts),
                                    displaced=trial.fault, reconciliation=trial.reconciliation,
                                    lostReply=trial.lost_reply)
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
    main(AdvancedTrial, __doc__)
