// Replay only the archived samples. No VM, daemon or supervisor is started.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const verifier = fileURLToPath(new URL('../lab/soak-interruption.py', import.meta.url));
const day = fileURLToPath(new URL('../evidence/v0.12-dev.24/', import.meta.url));
const archive = fileURLToPath(new URL('../evidence/v0.12-dev.31/', import.meta.url));
const samples = 'interrupted-tail.samples.jsonl';
const sha256 = data => createHash('sha256').update(data).digest('hex');

function verify(dir, status) {
  const result = spawnSync('python3', ['-B', verifier, 'verify', day, dir], {
    stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 15_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stderr);
  if (status === 0) {
    assert.match(result.stdout, /Verified interrupted/);
    assert.equal(result.stderr, '');
  } else {
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, 'Unable to verify the interrupted stability record.\n');
  }
}

function replay(t, change) {
  const dir = mkdtempSync(join(tmpdir(), 'qbit-interruption-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const json = name => JSON.parse(readFileSync(join(archive, name)));
  const stopped = json('stopped.json');
  const continuity = json('stop-continuity.json');
  const summary = json('interrupted.json');
  const data = readFileSync(join(archive, samples), 'utf8');
  const lines = data.trimEnd().split('\n');
  if (change) change({ stopped, continuity, summary, lines });
  if (lines.length) {
    const tail = lines.join('\n') + '\n';
    // Keep the digest valid so that an altered sample reaches semantic checks.
    if (tail !== data) summary.tail_sha256 = sha256(tail);
    writeFileSync(join(dir, samples), tail);
  }
  for (const [name, record] of Object.entries({ stopped, 'stop-continuity': continuity, interrupted: summary })) {
    writeFileSync(join(dir, name + '.json'), JSON.stringify(record) + '\n');
  }
  verify(dir, change ? 1 : 0);
}

test('the 245 samples after day one extend only the interrupted second attempt', t => {
  verify(archive, 0);
  replay(t);
  const tail = readFileSync(join(archive, samples), 'utf8');
  const rows = tail.trimEnd().split('\n').map(line => JSON.parse(line));
  const { attempts, active_attempt, completed_attempt, recorded_seconds } =
    JSON.parse(readFileSync(join(archive, 'stopped.json')));
  assert.deepEqual([rows.length, rows[0].samples, rows.at(-1).samples], [245, 1_442, 1_686]);
  assert.equal(rows.at(-1).elapsed_seconds, attempts[1].recorded_seconds);
  assert.deepEqual([active_attempt, completed_attempt, recorded_seconds], [null, null, 0]);
});

test('the interrupted attempt requires every sample after the 24-hour checkpoint', t => {
  replay(t, ({ lines }) => { lines.length = 0; });
  replay(t, ({ lines }) => lines.pop());
  replay(t, ({ stopped }) => stopped.attempts[1].samples++);
});

test('a stopped run cannot be live, completed or credited to another attempt', t => {
  replay(t, ({ stopped }) => stopped.attempts[1].state = 'pass');
  replay(t, ({ stopped }) => stopped.recorded_seconds = stopped.attempts[1].recorded_seconds);
  replay(t, ({ continuity }) => continuity.live = true);
});

test('the day-one archive fixes the number and history of the interrupted attempt', t => {
  replay(t, ({ stopped }) => stopped.attempts[0].samples++);
  replay(t, ({ stopped }) => stopped.attempts[0].pid = 1);
  replay(t, ({ stopped }) => {
    stopped.attempts.shift();
    stopped.attempts[0].attempt = 1;
  });
});

test('the last observation must agree with the continuity and attempt records', t => {
  replay(t, ({ continuity }) => continuity.recorded_seconds++);
  replay(t, ({ stopped }) => stopped.attempts[1].observed_utc = stopped.attempts[0].observed_utc);
});

test('the summary must bind both sample sets and reproduce resource totals', t => {
  replay(t, ({ summary }) => summary.day_sha256 = summary.tail_sha256);
  replay(t, ({ summary }) => summary.tail_sha256 = summary.day_sha256);
  replay(t, ({ summary }) => summary.window.nodes.C.cpu_ticks++);
});

for (const [reason, change] of [
  ['a hidden process identifier', row => row.replace('"resources":', '"pid":1,"resources":')],
  ['a different run identity', row => row.replace(/"started_utc":"[^"]+"/, '"started_utc":"2026-12-23T00:00:00+00:00"')],
  ['a CPU counter reset', row => row.replace(/"cpuTicks":\d+/, '"cpuTicks":0')],
  ['a duplicate download', row => row.replace('"duplicate":0', '"duplicate":1')],
  ['a gap at the day boundary', row => row.replace(/"elapsed_seconds":[\d.]+/, '"elapsed_seconds":86600.01')],
]) {
  test(`the first sample after day one cannot hide ${reason}`, t => {
    replay(t, ({ lines }) => {
      const changed = change(lines[0]);
      assert.notEqual(changed, lines[0]);
      lines[0] = changed;
    });
  });
}
