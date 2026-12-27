import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

// Script the controller callback but let check_exit observe a real child status.
const driver = String.raw`
import json, queue, subprocess, sys
from types import SimpleNamespace

sys.path.insert(0, 'lab')
from payer_exit import check_exit

def probe(case):
    ready = dict(id='A', event='ready')
    if 'boot' in case:
        ready['boot'] = case['boot']
    events = [ready]
    def action(payer, command, *, on_barrier):
        assert command == 'resume-pending'
        for marker in case['markers']:
            on_barrier(marker)
        if case.get('extra'):
            payer.lines.put({'id': 'A', 'event': 'error'})
        if case.get('failure'):
            raise RuntimeError(case['failure'])

    cmd = [sys.executable, '-B', '-c', 'import sys; sys.exit(int(sys.argv[1]))', str(case['status'])]
    with subprocess.Popen(cmd) as child:
        payer = SimpleNamespace(events=events, lines=queue.Queue(), vm=child,
                                powered_down=case.get('power', True), init_error=case.get('initError', False))
        try:
            check_exit(payer, action)
        except RuntimeError as error:
            assert all(row['event'] != 'guest-exit' for row in events)
            return str(error)
        assert child.returncode == 0
        return events[1:]

print(json.dumps([probe(case) for case in json.loads(sys.argv[1])]))
`;

const command = 'resume-pending';
const diagnostic = 'A resume-pending guest-exit';
const barrier = { id: 'A', event: 'exit-barrier', command, noDump: true, cookieCleared: true };
const boot = '5f551b35-2354-4019-a221-b40dae384833';
const vmBarrier = { ...barrier, boot };

function probe(...overrides) {
  const cases = overrides.map(fields => ({ markers: [barrier], status: 0, failure: diagnostic, ...fields }));
  return JSON.parse(execFileSync('python3', ['-B', '-c', driver, JSON.stringify(cases)], {
    cwd: new URL('../', import.meta.url), encoding: 'utf8', timeout: 10_000,
  }));
}

test('a single verified exit preserves the process or VM identity through child termination', () => {
  const exit = { id: 'A', event: 'guest-exit', command, diagnostic, status: 0 };
  assert.deepEqual(probe({}, { boot, markers: [vmBarrier] }), [
    [barrier, exit], [vmBarrier, { ...exit, boot, poweredDown: true, initError: false }],
  ]);
});

test('the exit checkpoint must match the boot and both cleanup flags exactly', () => {
  const markers = [barrier, { ...vmBarrier, boot: 'another-boot' }, { ...vmBarrier, noDump: 1 },
    { ...vmBarrier, cookieCleared: false }, { ...vmBarrier, command: 'resume' }];
  const cases = [...markers.map(row => ({ boot, markers: [row] })), { markers: [vmBarrier] }];
  assert.deepEqual(probe(...cases), cases.map(() => 'wrong payer exit checkpoint'));
});

test('early EOF, duplicate markers, recovery success and timeouts cannot certify the exit', () => {
  const timeout = 'A resume-pending controller-timeout';
  assert.deepEqual(probe({ markers: [] }, { markers: [barrier, barrier] }, { failure: null }, { failure: timeout }), [
    'payer exited outside the expected checkpoint', 'payer exited outside the expected checkpoint',
    'unexpected payer recovery', timeout,
  ]);
});

test('a nonzero child status or unread response invalidates the exit even after the correct marker', () => {
  assert.deepEqual(probe({ status: 1 }, { extra: true }), [
    'payer did not exit cleanly', 'payer did not exit cleanly',
  ]);
});

test('zero QEMU status cannot hide an init error or a missing power-down marker', () => {
  const guest = { boot, markers: [vmBarrier] };
  assert.deepEqual(probe({ ...guest, power: false }, { ...guest, initError: true }), [
    'unverified guest shutdown', 'unverified guest shutdown',
  ]);
});

test('serial evidence must precede EOF and a reported guest failure stays visible', () => {
  const readConsole = String.raw`
import io, json, queue, sys
from types import SimpleNamespace
sys.path.insert(0, 'lab')
from payer_exit import ExitGuest

def observe(lines):
    vm = SimpleNamespace(stdout=io.StringIO(lines))
    guest = SimpleNamespace(vm=vm, lines=queue.Queue())
    ExitGuest._read(guest)
    return [guest.powered_down, guest.init_error, list(guest.lines.queue)]

print(json.dumps([observe(lines) for lines in json.loads(sys.argv[1])]))
`;
  const power = '[   34.800927] reboot: Power down\r\n';
  const row = 'QBIT ' + JSON.stringify(vmBarrier) + '\r\n';
  const lines = [
    row + power, row, row + 'QBIT_GUEST_ERROR\n' + power, power + row, 'QBIT {\n' + power,
  ];
  const output = execFileSync('python3', ['-B', '-c', readConsole, JSON.stringify(lines)], {
    cwd: new URL('../', import.meta.url), encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.deepEqual(JSON.parse(output), [
    [true, false, [vmBarrier, null]], [false, false, [vmBarrier, null]],
    [true, true, [vmBarrier, null]], [true, true, [vmBarrier, null]], [false, true, [null]],
  ]);
});
