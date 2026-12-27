// Drive the host controller through a fake command pipe and response queue.
// The queue checks the real deadline without sleeping or starting any guest.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

const controller = String.raw`
import json, queue, runpy, sys
from types import SimpleNamespace

sys.path.insert(0, 'lab')
act = runpy.run_path('lab/payer-reorg.py')['recovery_action']

def send(case):
    calls = []

    class Pipe:
        def write(self, data):
            calls.append(data)

        def flush(self):
            calls.append('flush')
            if case.get('broken'):
                raise BrokenPipeError('private transport detail')

    class Replies:
        def get(self, timeout):
            calls.append(timeout)
            if 'reply' not in case:
                raise queue.Empty()
            return case['reply']

    payer = SimpleNamespace(name='A', vm=SimpleNamespace(stdin=Pipe()), lines=Replies(), events=[])
    try:
        result = act(payer, case['command'])
        assert payer.events == [result]
        return [calls, result]
    except RuntimeError as error:
        assert not payer.events
        return [calls, str(error)]

print(json.dumps([send(case) for case in json.loads(sys.argv[1])]))
`;

function exchange(cases) {
  return JSON.parse(execFileSync('python3', ['-B', '-c', controller, JSON.stringify(cases)], {
    cwd: new URL('../', import.meta.url), encoding: 'utf8', timeout: 10_000,
  }));
}

const sent = command => [command + '\n', 'flush', 150];
const failure = { id: 'A', event: 'error', stage: 'cold-start', phase: 'isolation', kind: 'timeout' };
const resume = ['preflight', 'startup', 'download', 'connection', 'pool', 'branch',
  'wallet-load', 'accounting', 'status', 'index'];
const commands = {
  resume, 'resume-pending': resume, 'resume-twice': resume,
  'cold-start': ['preflight', 'startup', 'isolation', 'pool', 'inputs', 'ledger', 'status', 'index'],
  'restore-pool': ['isolation', 'pool', 'wallet-load', 'accounting', 'status', 'index'],
  'catch-up': ['isolation', 'connection', 'download', 'accounting', 'pool', 'status', 'index'],
  rejoin: ['connection', 'accounting', 'pool', 'ledger', 'status', 'index'],
};

test('each complete recovery trace is recorded once in the controller', () => {
  const cases = Object.entries(commands).map(([command, recovery]) => ({
    command, reply: { id: 'A', event: command, recovery },
  }));
  assert.deepEqual(exchange(cases), cases.map(({ command, reply }) => [sent(command), reply]));
});

test('a guest timeout is distinct from a controller deadline and neither triggers a retry', () => {
  const command = 'cold-start';
  assert.deepEqual(exchange([{ command, reply: failure }, { command }]), [
    [sent(command), 'A cold-start guest-error isolation timeout'],
    [sent(command), 'A cold-start controller-timeout'],
  ]);
});

test('a closed command pipe or EOF reports a guest exit without inventing a phase', () => {
  const command = 'restore-pool';
  assert.deepEqual(exchange([{ command, broken: true }, { command, reply: null }]), [
    [[command + '\n', 'flush'], 'A restore-pool guest-exit'],
    [sent(command), 'A restore-pool guest-exit'],
  ]);
});

test('untrusted diagnostic labels and raw error details cannot enter controller errors', () => {
  const command = 'cold-start';
  const changes = [
    { phase: 'branch' }, { phase: 'private detail' }, { phase: ['pool'] }, { kind: {} },
    { kind: 'private detail' }, { stage: 'resume' }, { stage: 'private detail' },
  ];
  const cases = changes.map(change => ({ command, reply: { ...failure, ...change } }));
  cases.push({ command, reply: { ...failure, kind: 'rpc-rejected', message: 'private detail' } });
  assert.deepEqual(exchange(cases), [
    ...changes.map(() => [sent(command), 'A cold-start invalid-diagnostic']),
    [sent(command), 'A cold-start guest-error isolation rpc-rejected'],
  ]);
});

test('unexpected commands, sender identities and out-of-order events stop recovery', () => {
  const command = 'cold-start';
  assert.deepEqual(exchange([
    { command: 'resume\nextra' },
    { command, reply: { ...failure, id: 'B' } },
    { command, reply: { id: 'A', event: 'restore-pool' } },
    { command, reply: 'private detail' },
  ]), [
    [[], 'invalid payer command'],
    [sent(command), 'A cold-start invalid-reply'],
    [sent(command), 'A cold-start unexpected-event'],
    [sent(command), 'A cold-start invalid-reply'],
  ]);
});

test('incomplete, duplicate and reordered phases cannot close a recovery command', () => {
  const cases = Object.entries(commands).flatMap(([command, phases]) =>
    [phases.slice(0, -1), [...phases, 'index'], phases.toReversed()].map(recovery => ({
      command, reply: { id: 'A', event: command, recovery },
    })));
  assert.deepEqual(exchange(cases), cases.map(({ command }) =>
    [sent(command), 'A ' + command + ' invalid recovery sequence']));
});

test('both forced exits must explicitly confirm credential cleanup before restart', () => {
  const cases = ['crash', 'crash-pending'].flatMap(command =>
    [true, false, undefined, 1].map(cookieCleared => ({
      command, reply: { id: 'A', event: command, cookieCleared },
    })));
  assert.deepEqual(exchange(cases), cases.map(({ command, reply }) =>
    [sent(command), reply.cookieCleared === true ? reply : 'A ' + command + ' unverified restart boundary']));
});

test('both crash diagnostics are restricted to the interruption phase', () => {
  const cases = ['crash', 'crash-pending'].flatMap(command =>
    ['interruption', 'startup'].map(phase => ({
      command, reply: { ...failure, stage: command, phase, kind: 'credential' },
    })));
  assert.deepEqual(exchange(cases), cases.map(({ command, reply }) =>
    [sent(command), 'A ' + command + (reply.phase === 'interruption'
      ? ' guest-error interruption credential' : ' invalid-diagnostic')]));
});
