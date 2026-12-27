import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

// Exercise the actual controller with a disposable pipe and a monotonic clock.
// The first reply and the callback spend time from the same command budget.
const driver = String.raw`
import json, queue, runpy, sys
from types import SimpleNamespace

sys.path.insert(0, 'lab')
act = runpy.run_path('lab/payer-reorg.py')['recovery_action']

def exchange(case):
    calls = []
    replies = iter(case['replies'])
    clock = 1000
    act.__globals__['time'] = SimpleNamespace(monotonic=lambda: clock)

    def get(timeout):
        nonlocal clock
        calls.append(timeout)
        clock += case.get('latency', 35)
        try:
            return next(replies)
        except StopIteration:
            raise queue.Empty() from None

    def observe(row):
        nonlocal clock
        calls.append(row)
        clock += 5
        if case.get('reject'):
            raise BrokenPipeError('private callback detail')

    pipe = SimpleNamespace(write=calls.append, flush=lambda: calls.append('flush'))
    payer = SimpleNamespace(name='A', vm=SimpleNamespace(stdin=pipe),
                            lines=SimpleNamespace(get=get), events=[])
    options = {} if case.get('normal') else dict(on_barrier=observe)
    try:
        act(payer, case.get('command', 'resume-pending'), **options)
    except RuntimeError as error:
        assert not payer.events
        return [calls, str(error)]
    raise AssertionError('unexpected recovery success')

print(json.dumps([exchange(case) for case in json.loads(sys.argv[1])]))
`;

function run(cases) {
  return JSON.parse(execFileSync('python3', ['-B', '-c', driver, JSON.stringify(cases)], {
    cwd: new URL('../', import.meta.url), encoding: 'utf8', timeout: 10_000,
  }));
}

const sent = ['resume-pending\n', 'flush', 150];
const barrier = {
  id: 'A', event: 'exit-barrier', command: 'resume-pending', cookieCleared: true, noDump: true,
};
const observed = [...sent, barrier, 110];

test('the exit barrier is followed by a separate read for EOF within the original deadline', () => {
  assert.deepEqual(run([{ replies: [barrier, null] }, { replies: [barrier] }]), [
    [observed, 'A resume-pending guest-exit'],
    [observed, 'A resume-pending controller-timeout'],
  ]);
});

test('a barrier cannot consume the deadline and then restart the clock', () => {
  assert.deepEqual(run([{ replies: [barrier, null], latency: 146 }]), [
    [[...sent, barrier], 'A resume-pending controller-timeout'],
  ]);
});

test('a callback failure cannot stand in for a guest closing the command pipe', () => {
  assert.deepEqual(run([{ replies: [barrier, null], reject: true }]), [
    [[...sent, barrier], 'A resume-pending invalid-barrier'],
  ]);
});

test('the exit barrier is disabled in normal operation and limited to resume-pending', () => {
  const [[normal, rejection], ...invalid] = run([
    { normal: true, replies: [barrier, null] },
    ...['crash', 'resume', 'resume-twice', 'cold-start'].map(command => ({ command, replies: [barrier] })),
  ]);
  assert.deepEqual(normal, sent);
  assert.equal(rejection, 'A resume-pending unexpected-event');
  for (const result of invalid) assert.deepEqual(result, [[], 'invalid barrier command']);
});

test('wrong senders and duplicate barriers cannot invoke the callback or extend the wait', () => {
  const wrong = { ...barrier, id: 'B', message: 'private reply detail' };
  assert.deepEqual(run([
    { replies: [wrong, null] },
    { replies: [barrier, wrong] },
    { replies: [barrier, barrier, null] },
  ]), [
    [sent, 'A resume-pending invalid-reply'],
    [observed, 'A resume-pending invalid-reply'],
    [observed, 'A resume-pending unexpected-event'],
  ]);
});

test('a complete recovery response cannot certify an exit with or without a barrier', () => {
  const success = {
    id: 'A', event: 'resume-pending',
    recovery: ['preflight', 'startup', 'download', 'connection', 'pool',
      'branch', 'wallet-load', 'accounting', 'status', 'index'],
  };
  assert.deepEqual(run([{ replies: [success] }, { replies: [barrier, success] }]), [
    [sent, 'A resume-pending unexpected-event'],
    [observed, 'A resume-pending unexpected-event'],
  ]);
});

test('a guest diagnostic after the barrier keeps its phase and discards the raw message', () => {
  const failure = {
    id: 'A', event: 'error', stage: 'resume-pending', phase: 'startup', kind: 'daemon-exit',
    message: 'private reply detail',
  };
  assert.deepEqual(run([{ replies: [barrier, failure] }]), [
    [observed, 'A resume-pending guest-error startup daemon-exit'],
  ]);
});
