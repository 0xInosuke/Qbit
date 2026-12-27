"""Kill the payment controller after dispatch and reconcile from a private journal."""
import argparse
import json
from contextlib import contextmanager, ExitStack
from pathlib import Path
import select
import signal
import stat
import subprocess
import sys
from tempfile import TemporaryDirectory

sys.dont_write_bytecode = True
from cluster import Cluster, ROOT, digest, require, save
from spend import GUEST, MODULES, SpendProcesses, exercise, miner_has_return

WORKER = 'lab/payment_controller.py'
DRIVER = 'lab/controller_trial.py'


@contextmanager
def worker(mode, path):
    # A new interpreter has only the journal and two pipes. It inherits no
    # guest sockets, pending messages, wallet configuration or RPC credentials.
    with subprocess.Popen([sys.executable, '-I', '-B', ROOT / WORKER, mode, path],
                          cwd=path.parent, env={}, stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, text=True) as child:
        try:
            yield child
        finally:
            if child.poll() is None:
                child.kill()


def send(child, data):
    print(json.dumps(data, separators=(',', ':')), file=child.stdin, flush=True)


def interrupt(child):
    child.kill()
    status = child.wait(timeout=10)
    require(status == -signal.SIGKILL, 'controller did not exit on SIGKILL')
    return signal.Signals(-status).name


def expect(child, message):
    require(select.select([child.stdout], [], [], 10)[0], 'controller did not respond')
    line = child.stdout.readline(512)
    require(line.endswith('\n') and json.loads(line) == message, 'unexpected controller message')


def inspect_journal(path, expected):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o600
            and info.st_nlink == 1 and info.st_size < 512, 'unsafe payment journal')
    require(json.loads(path.read_bytes()) == expected, 'unexpected payment journal')
    return digest(path)


class Peer:
    def __init__(self, guest, supervisor):
        self.guest = guest
        self.supervisor = supervisor

    def act(self, command):
        return self.supervisor.route(self.guest, command)


class Supervisor:
    """Keep the guest transports alive while replacing the payment controller."""

    def __init__(self, lab, stack, path, hold, interrupt_receipt=False):
        self.lab, self.stack, self.path = lab, stack, path
        self.hold = hold
        self.interrupt_receipt = interrupt_receipt
        self.payment = self.recovery = None
        self.commands = []
        self.evidence = {}

    def boot(self, name):
        return Peer(self.lab.boot(name), self)

    def ready(self, peer):
        return self.lab.ready(peer.guest)

    def dispatch(self, guest):
        require(self.payment and not self.evidence, 'dispatch requires one recovered payment')
        before = dict(self.payment, version=1, state='unknown')
        with worker('begin', self.path) as child:
            send(child, self.payment)
            expect(child, dict(node='C', command='retry-without-reply'))
            initial = inspect_journal(self.path, before)
            row = guest.act('retry-without-reply')
            require(row['replyWithheld'] is True and row['sendCalls'] == 1
                    and row['delivery'] == 'unknown' and row['outboundPaused'] is True
                    and all(row[k] == v for k, v in self.payment.items()), 'wrong dispatch boundary')
            # Do not forward the reply. Wait for the original controller to
            # die before opening a fresh pair of pipes for its successor.
            stopped = interrupt(child)
        self.reference = dict(row, spend=self.payment)
        require(inspect_journal(self.path, before) == initial, 'journal changed across interruption')
        self.evidence.update(before=before, beforeSha256=initial, permissions='0600',
                             signal=stopped, checkpoint='after-send-before-reply')
        mode = 'watch' if self.interrupt_receipt else 'recover'
        if self.hold:
            mode = 'hold'
        self.recovery = self.stack.enter_context(worker(mode, self.path))
        return row

    def pending_digest(self):
        current = inspect_journal(self.path, self.evidence['before'])
        require(current == self.evidence['beforeSha256'], 'premature journal transition')
        return current

    def observe(self, guest, command, *, request=None):
        # A controller request must match the next action of the trusted
        # exercise. Never forward a command supplied solely by a worker.
        expect(self.recovery, dict(node=guest.name, command=request or command))
        self.pending_digest()
        self.commands.append(guest.name + '.' + command)
        return guest.act(command)

    def lose_observation(self, miner, observation):
        require('restart' not in self.evidence, 'unexpected extra interruption')
        present = miner_has_return(observation, self.reference)
        require(present != self.hold, 'unexpected pool at interruption')
        if present:
            require(observation['samePeer'] is True and observation['retrySuppressed'] is True,
                    'miner did not identify the original payment')

        # B has finished reading its pool. Kill the waiting worker without
        # sending this observation through its pipe. Both scenarios start
        # the same inspector, which must issue a new request to B.
        stopped = interrupt(self.recovery)
        self.evidence['restart'] = dict(signal=stopped, checkpoint='before-miner-reply',
                                        journalSha256=self.pending_digest(), resumeIndex=len(self.commands))
        self.recovery = None
        self.resume_after_loss(miner, observation, present)

    def resume_after_loss(self, miner, observation, present):
        self.recovery = self.stack.enter_context(worker('inspect', self.path))
        fresh = self.observe(miner, 'recheck-relay')
        require(miner_has_return(fresh, self.reference) == present and fresh['samePeer'] is True
                and fresh['retrySuppressed'] is present and fresh.get('boot') == observation.get('boot'),
                'miner changed across controller restart')
        send(self.recovery, fresh)

    def finish(self, result, **details):
        child = self.recovery
        expect(child, dict(result=result))
        child.stdin.close()
        require(child.wait(timeout=10) == 0 and not child.stdout.read(1), 'unclean recovery')
        final = dict(self.evidence['before'], state=result, **details)
        self.evidence.update(result=result, afterSha256=inspect_journal(self.path, final),
                             recoveryExit=child.returncode, recoveryCommands=self.commands)
        self.recovery = None

    def reconcile(self, guest, command):
        if self.interrupt_receipt and command == 'relay-received':
            self.lose_observation(guest, self.observe(guest, 'recheck-late'))
            if self.recovery is None:
                return self.route(guest, command)
        row = self.observe(guest, command)
        if self.interrupt_receipt and command == 'observe-replacement':
            self.lose_observation(guest, row)
            return row
        send(self.recovery, row)
        if command == ('hold-return' if self.hold else 'relay-sent'):
            self.finish('unknown' if self.hold else 'received')
        return row

    def route(self, guest, command):
        if guest.name == 'C' and command == 'retry-without-reply':
            return self.dispatch(guest)
        if self.recovery is not None:
            return self.reconcile(guest, command)
        row = guest.act(command)
        if guest.name == 'C' and command in ('recovered', 'recovered-again'):
            self.payment = {key: row['spend'][key] for key in ('txid', 'signedDigest')}
        return row


class SettlementSupervisor(Supervisor):
    """Let the trusted exercise advance without a payment controller."""

    def resume_after_loss(self, miner, observation, present):
        self.miner_boot = observation.get('boot')
        self.during_outage = iter([] if not present else [
            'B.relay-received', 'C.relay-sent', 'A.restore-payer', 'B.remine', 'A.reconfirmed',
        ])
        self.lookups = iter(['B.recheck-replacement', 'C.hold-return'] if self.hold else
                            ['B.reconfirmed', 'C.reconfirmed'])

    def route(self, guest, command):
        if 'restart' not in self.evidence or 'result' in self.evidence:
            return super().route(guest, command)

        action = guest.name + '.' + command
        during = next(self.during_outage, None)
        if during:
            require(action == during and self.recovery is None, 'unexpected activity during outage')
            self.pending_digest()
            row = guest.act(command)
            if command == 'remine':
                require(row['height'] == 105 and row['pending'] == 0, 'missing settlement block')
                self.block = dict(blockHash=row['tip'], height=row['height'])
            return row

        # The inspector always requests a lookup. Only the supervisor knows
        # which native read is valid at this step of the private exercise.
        require(action == next(self.lookups, None), 'unexpected settlement read')
        if guest.name == 'B':
            self.evidence['resume'] = dict(eventIndex=len(self.lab.events), journalSha256=self.pending_digest())
            self.recovery = self.stack.enter_context(worker('settle', self.path))
        row = self.observe(guest, command, request='lookup-return')
        if guest.name == 'B':
            require(row.get('boot') == self.miner_boot, 'miner changed while offline')
        if self.hold:
            require(row['tip'] == self.reference['tip'], 'control chain advanced')
        else:
            require(row['tip'] == self.block['blockHash'] and row['branch']['block104'] == self.reference['tip'],
                    'settlement is not on the expected branch')
        send(self.recovery, row)
        if guest.name == 'C':
            if self.hold:
                self.finish('unknown')
            else:
                self.finish('confirmed', **self.block)
        return row


class SpendCluster(Cluster):
    def source_hashes(self):
        # Keep the native exercise manifest common to the other spend
        # trials. The two host controller scripts are bound separately.
        files = (set(self.files) - {DRIVER}) | {'lab/spend.py'}
        return {name: digest(ROOT / name) for name in sorted(files)}


def controller_hashes():
    return {name: digest(ROOT / name) for name in (WORKER, DRIVER)}


def run(args):
    require(not args.report.exists() and not args.report.is_symlink(), 'use a fresh report')
    guard = json.loads((ROOT / 'evidence/v0.9/guard.json').read_bytes())
    require(digest(args.binary) == guard['daemonSHA256'], 'expected the guarded private P2P build')
    scripts = controller_hashes()
    hold = args.mode == 'control'
    with TemporaryDirectory(prefix='qbit-controller-') as directory:
        base = Path(directory) / 'native.json'
        lab = (SpendCluster(args.vm_tools, args.binary, GUEST, MODULES, base)
               if args.vm_tools else SpendProcesses(args.binary, base))
        with lab, ExitStack() as stack:
            supervisor_type = SettlementSupervisor if args.settle else Supervisor
            interrupted = args.interrupt_receipt or args.settle
            supervisor = supervisor_type(lab, stack, Path(directory) / 'intent.json', hold, interrupted)
            exercise(supervisor, 'A', 'pending', args.mode != 'single', 'drop' if hold else 'lost')
            require('result' in supervisor.evidence, 'missing controller decision')
            require(('restart' in supervisor.evidence) == interrupted, 'wrong interruption count')
            require(('resume' in supervisor.evidence) == args.settle, 'wrong settlement checkpoint')
        require(scripts == controller_hashes(), 'controller inputs changed')
        report = json.loads(base.read_bytes())
        report['controller'] = dict(supervisor.evidence, source_sha256=scripts)
        save(args.report, report)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('binary', type=Path)
    parser.add_argument('report', type=Path)
    parser.add_argument('--mode', required=True, choices=['single', 'double', 'control'])
    fault = parser.add_mutually_exclusive_group()
    fault.add_argument('--interrupt-receipt', action='store_true',
                       help='Kill the recovery process before it learns the result of the miner read.')
    fault.add_argument('--settle', action='store_true',
                       help='Interrupt recovery and restart after mining, or withhold delivery in the control.')
    parser.add_argument('--vm-tools', type=Path)
    run(parser.parse_args())
    print('PASS', parser.prog)
