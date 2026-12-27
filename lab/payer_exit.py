"""Require a real guest exit before accepting settlement on the two remaining peers."""
import json
import sys

from cluster import Guest, ROOT, digest, require, save, utc
from receive import ReceiveCluster

ENTRY = 'lab/payer-exit-guest.mjs'
HOST = 'lab/payer_exit.py'
COMMAND = 'resume-pending'
EXPECTED = 'A resume-pending guest-exit'


def check_exit(payer, action):
    """A closed stream counts only after the correct payer acknowledged the command."""
    ready = next(row for row in payer.events if row['id'] == 'A' and row['event'] == 'ready')
    identity = {'id': 'A'}
    if 'boot' in ready:
        identity['boot'] = ready['boot']
    marker = {**identity, 'event': 'exit-barrier', 'command': COMMAND,
              'noDump': True, 'cookieCleared': True}
    start = len(payer.events)

    def observed(row):
        require(row == marker and row['noDump'] is True and row['cookieCleared'] is True,
                'wrong payer exit checkpoint')
        payer.events.append(row)

    try:
        action(payer, COMMAND, on_barrier=observed)
    except RuntimeError as failure:
        if str(failure) != EXPECTED:
            raise
    else:
        raise RuntimeError('unexpected payer recovery')
    require(payer.events[start:] == [marker], 'payer exited outside the expected checkpoint')
    status = payer.vm.wait(timeout=30)
    require(status == 0 and payer.lines.empty(), 'payer did not exit cleanly')
    result = {**identity, 'event': 'guest-exit', 'command': COMMAND,
              'diagnostic': EXPECTED, 'status': status}
    if 'boot' in identity:
        # QEMU may return zero even if init reported a failed Node program.
        require(payer.powered_down and not payer.init_error, 'unverified guest shutdown')
        result.update(poweredDown=payer.powered_down, initError=payer.init_error)
    payer.events.append(result)


class ExitReport:
    """Only the negative control may substitute an observed exit for a normal halt."""
    def __exit__(self, kind, value, trace):
        self.stack.close()
        if kind is not None:
            return
        require(self.source_hashes() == self.hashes and digest(self.binary) == self.daemon,
                'test inputs changed during run')
        exits = [row for row in self.events if row['event'] == 'guest-exit']
        halts = [row for row in self.events if row['event'] == 'halt' and row.get('daemonStopped')]
        require(len(exits) == 1 and exits[0]['diagnostic'] == EXPECTED and exits[0]['status'] == 0,
                'missing controlled exit')
        require([row['id'] for row in exits + halts] == ['A', 'C', 'B'], 'missing peer shutdown')
        if isinstance(self, ReceiveCluster):
            require(len(self.boots) == 3 and self.boots == {row['boot'] for row in exits + halts},
                    'missing guest shutdown')
            topology = 'Three QEMU TCG Linux guests on one host, private socketpair Ethernet'
            shutdown = {'all_guests_powered_off': True}
        else:
            topology = 'Three local processes, native loopback P2P'
            shutdown = {'clean_shutdown': True}
        save(self.report, dict(result='pass', expected_failure=EXPECTED, started_utc=self.started,
                               completed_utc=utc(), topology=topology, daemon_sha256=self.daemon,
                               source_sha256=self.hashes, events=self.events, **shutdown))


class ExitGuest(Guest):
    """Inspect A's serial console before delivering EOF to the waiting controller."""
    def _read(self):
        self.powered_down = False
        self.init_error = False
        try:
            for line in self.vm.stdout:
                text = line.strip()
                if 'QBIT_GUEST_ERROR' in text:
                    self.init_error = True
                elif text.endswith('reboot: Power down'):
                    self.powered_down = True
                    print('A guest power down', file=sys.stderr, flush=True)
                elif text.startswith('QBIT '):
                    if self.powered_down:
                        self.init_error = True
                    self.lines.put(json.loads(text[5:]))
        except (OSError, ValueError):
            self.init_error = True
        finally:
            self.lines.put(None)


class ExitCluster(ExitReport, ReceiveCluster):
    def boot(self, name):
        if name != 'A':
            return super().boot(name)
        with self.hub.connect() as wire:
            payer = ExitGuest(self.work, self.tools, name, wire, self.events)
        self.stack.callback(payer.close)
        return payer

    def source_hashes(self):
        return {**super().source_hashes(), HOST: digest(ROOT / HOST)}


def exit_lab(args, processes, guest, modules):
    if args.vm_tools:
        return ExitCluster(args.vm_tools, args.binary, ENTRY, [guest, *modules], args.report)

    class ExitProcesses(ExitReport, processes):
        guest = ENTRY

        def source_hashes(self):
            return {**super().source_hashes(), ENTRY: digest(ROOT / ENTRY), HOST: digest(ROOT / HOST)}

    return ExitProcesses(args.binary, args.report)
