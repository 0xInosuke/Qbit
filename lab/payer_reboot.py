"""Restart an exited payer from its original storage before or after its peers settle."""
import stat

from cluster import ROOT, digest, require, same, save, utc
from payer_exit import EXPECTED, HOST, ExitCluster

ENTRY = 'lab/payer-reboot-guest.mjs'
CONTROLLER = 'lab/payer_reboot.py'


def storage_id(work, vm):
    """Compare the original image or data directory without exposing host paths."""
    path = work / ('A.img' if vm else 'A')
    info = path.lstat()
    require((stat.S_ISREG if vm else stat.S_ISDIR)(info.st_mode), 'unexpected payer storage')
    return info.st_dev, info.st_ino


def check_payment(row, ledger, sent, *, confirmed=True):
    require(row['verified'] is True and row['utxoHash'] == ledger and row['balance']['locked'] is True,
            'unverified payer state')
    if confirmed:
        require(row['walletBlock'] == row['tip'], 'wallet confirmation is not on the active tip')
    else:
        require('walletBlock' not in row and row['walletConfirmations'] == 0, 'stale wallet confirmation')
    require(all(row[k] == sent[k] for k in ('txid', 'input', 'signedDigest')), 'payment changed on disk')


def check_connection(row):
    require(row['networkactive'] is True and row['connections'] == 1
            and row['txReceivedBytes'] == row['txSentBytes'] == 0, 'unexpected recovery traffic')


def check_switch(before, after):
    check_connection(after)
    require(after['blockBytes'] > 0 and after['oldDepth'] == -1 and
            after['previousTip'] == before['tip'] != after['replacedBy'], 'wrong replacement branch')


def check_disk(before, original, initial, sent):
    same(original, before)
    require(before['networkactive'] is False and before['connections'] == 0 and
            before['walletsBeforeLoad'] == 0 and before['noDump'] is True, 'missing cold disk observation')
    check_payment(before, initial, sent)


def check_restoration(before, after, original, initial, final, winning, sent):
    check_disk(before, original, initial, sent)
    same(final, after)
    check_payment(after, winning, sent)
    check_switch(before, after)
    require(before['balance'] == after['balance'], 'payment did not move to the winning branch')


def check_pending(before, after, branch, rollback, sent):
    """The wallet must undo the original confirmation before B is allowed to mine."""
    same(branch, after)
    check_switch(before, after)
    check_payment(after, rollback, sent, confirmed=False)
    require(after['height'] == 103 and after['pending'] == 1 and after['balance'] == sent['balance'],
            'incorrect pending debit or change')
    start, current = after['sequenceBefore'], after['sequence']
    require(type(start) is int and type(current) is int and start > 0 and current == start + 1,
            'expected exactly one mempool insertion')


def check_settled(before, pending, after, final, winning, sent):
    same(final, after)
    check_connection(after)
    check_payment(after, winning, sent)
    require(after['height'] == 104 and after['pending'] == 0 and after['parent'] == pending['tip'],
            'payment confirmed on the wrong branch')
    require(type(after['sequence']) is int and after['sequence'] == pending['sequence'] + 1,
            'expected exactly one mempool removal')
    require(after['balance'] == before['balance'], 'payer balance changed after reconfirmation')


class RebootReport:
    def source_hashes(self):
        files = (ENTRY, HOST, CONTROLLER)
        return {**super().source_hashes(), **{path: digest(ROOT / path) for path in files}}

    def remember_storage(self):
        self.storage = storage_id(self.work, self.vm_mode)

    def open_disk(self, departed, original, initial, sent):
        require(departed.vm.poll() == 0, 'first payer is still active')
        require(self.storage == storage_id(self.work, self.vm_mode), 'payer storage replaced before boot')
        if self.vm_mode:
            node = self.boot('A')
            before = self.ready(node, restored=True)
        else:
            endpoints = {row['endpoint'] for row in self.events if row['event'] == 'ready'}
            node = self.boot('A', restored=True)
            before = self.ready(node)
            require(before['endpoint'] not in endpoints, 'reused local payer endpoint')
        require(node.vm.pid != departed.vm.pid, 'expected a fresh payer process')
        check_disk(before, original, initial, sent)
        self.restored = node
        return node, before

    def restore(self, departed, original, initial, final, winning, sent):
        node, before = self.open_disk(departed, original, initial, sent)
        after = node.act('resync')
        check_restoration(before, after, original, initial, final, winning, sent)
        return node

    def __exit__(self, kind, value, trace):
        try:
            if kind is not None:
                return
            require(self.storage == storage_id(self.work, self.vm_mode), 'payer storage replaced during boot')
            require(self.restored.vm.poll() == 0, 'returning payer did not shut down')
            if self.vm_mode:
                require(self.restored.lines.get(timeout=10) is None and self.restored.powered_down
                        and not self.restored.init_error, 'unverified returning guest shutdown')
        finally:
            self.stack.close()
        require(self.hashes == self.source_hashes() and digest(self.binary) == self.daemon,
                'test inputs changed during run')
        stops = [row for row in self.events if row['event'] in ('guest-exit', 'halt')]
        require([row['id'] for row in stops] == list('ACAB') and stops[0]['diagnostic'] == EXPECTED
                and all(row.get('daemonStopped') is True for row in stops[1:]), 'incomplete shutdown')
        if self.vm_mode:
            require(len(self.boots) == 4 and self.boots == {row['boot'] for row in stops},
                    'expected four distinct guest lifetimes')
            topology = 'Three QEMU TCG Linux guests on one host, private socketpair Ethernet'
            shutdown = {'all_guests_powered_off': True}
        else:
            topology = 'Three local processes, native loopback P2P'
            shutdown = {'clean_shutdown': True}
        save(self.report, dict(result='pass', expected_failure=EXPECTED, started_utc=self.started,
                               completed_utc=utc(), topology=topology, daemon_sha256=self.daemon,
                               sameStorage=True, freshProcess=True, source_sha256=self.hashes,
                               events=self.events, **shutdown))


class RebootCluster(RebootReport, ExitCluster):
    vm_mode = True


def reboot_lab(args, processes, guest, modules):
    if args.vm_tools:
        return RebootCluster(args.vm_tools, args.binary, ENTRY, [guest, *modules], args.report)

    class RebootProcesses(RebootReport, processes):
        vm_mode = False
        guest = ENTRY

    return RebootProcesses(args.binary, args.report)
