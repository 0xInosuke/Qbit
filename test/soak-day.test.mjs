// Exercise the offline day checkpoint verifier only. No supervisor or node is started.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const verifier = fileURLToPath(new URL('../lab/soak-day.py', import.meta.url));
const archive = fileURLToPath(new URL('../evidence/v0.12-dev.24/', import.meta.url));
const day = 'day-1.json';
const samples = 'day-1.samples.jsonl';
const sha256 = data => createHash('sha256').update(data).digest('hex');

function verify(dir, expected) {
  const run = spawnSync('python3', ['-B', verifier, 'verify', dir], {
    stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 15_000,
  });
  assert.ifError(run.error);
  assert.doesNotMatch(run.stdout + run.stderr, /Traceback|private-test-marker/);
  assert.equal(run.status, expected, run.stderr);
}

function copy(t) {
  const dir = mkdtempSync(join(tmpdir(), 'qbit-day-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const summary = JSON.parse(readFileSync(join(archive, day)));
  const lines = readFileSync(join(archive, samples), 'utf8').split('\n');
  assert.equal(lines.pop(), '');
  function save() {
    const journal = lines.join('\n') + '\n';
    // A corrupt row with a matching digest still has to pass the continuity checks.
    summary.samples_sha256 = sha256(journal);
    writeFileSync(join(dir, samples), journal);
    writeFileSync(join(dir, day), JSON.stringify(summary) + '\n');
  }
  return { dir, lines, summary, save };
}

test('the first 24 hours include the initial recovery outside the measured resource interval', t => {
  verify(archive, 0);
  const { dir, lines, summary, save } = copy(t);
  assert.equal(lines.length, 1_441);
  assert.equal(summary.samples_sha256, sha256(readFileSync(join(archive, samples))));
  const last = JSON.parse(lines.at(-1));
  for (const row of [last, summary]) {
    assert.deepEqual([row.samples, row.elapsed_seconds, row.cycles, row.height], [1_441, 86_400.31, 144, 246]);
    assert.deepEqual([row.follower.outages, row.follower.received, row.follower.duplicate], [144, 144, 0]);
  }
  const { follower } = summary.window;
  assert.deepEqual([follower.outages, follower.received, follower.duplicate], [143, 143, 0]);
  assert.ok(JSON.parse(lines.at(-2)).elapsed_seconds < 86_400);
  assert.ok(lines.every(line => !Object.hasOwn(JSON.parse(line), 'pid')));
  save();
  verify(dir, 0);
});

for (const [reason, change] of [
  ['a missing time interval', row => { row.elapsed_seconds += 160; }],
  ['a wall clock jump', row => { row.observed_utc = row.started_utc; }],
  ['a different start time', row => {
    row.started_utc = new Date(Date.parse(row.started_utc) + 1000).toISOString();
  }],
  ['a reset CPU counter', row => { row.resources[1].relay.cpuTicks = 0; }],
  ['a reset network counter', row => { row.resources[2].rxBytes = 0; }],
  ['a reset follower counter', row => { row.follower.bytes = 0; }],
  ['a duplicate block', row => { row.follower.duplicate = 1; }],
  ['a failed follower', row => { row.follower.failed = true; }],
  ['an unexpected field', row => { row.extra = 'private-test-marker'; }],
  ['a reintroduced process identifier', row => { row.pid = 1; }],
  ['a repeated sample number', row => { row.samples--; }],
]) {
  test(`the day verifier rejects ${reason} even with an updated checksum`, t => {
    const { dir, lines, save } = copy(t);
    const middle = Math.floor(lines.length / 2);
    const row = JSON.parse(lines[middle]);
    change(row);
    lines[middle] = JSON.stringify(row);
    save();
    verify(dir, 1);
  });
}

for (const [reason, change] of [
  ['a short run', ({ lines }) => { lines.pop(); }],
  ['an appended sample', ({ lines }) => { lines.push(lines.at(-1)); }],
  ['a substituted height', ({ summary }) => { summary.height++; }],
  ['a substituted resource total', ({ summary }) => { summary.window.nodes.A.cpu_ticks++; }],
  ['cumulative counts substituted for deltas', ({ summary }) => { summary.window.follower.outages++; }],
]) {
  test(`the day verifier rejects ${reason}`, t => {
    const trial = copy(t);
    change(trial);
    trial.save();
    verify(trial.dir, 1);
  });
}

test('the day verifier checks the digest of a valid sample set', t => {
  const { dir, save, summary } = copy(t);
  save();
  summary.samples_sha256 = sha256('wrong sample set');
  writeFileSync(join(dir, day), JSON.stringify(summary));
  verify(dir, 1);
});

test('duplicate summary fields cannot hide contradictory sample counts', t => {
  const { dir, save, summary } = copy(t);
  save();
  writeFileSync(join(dir, day), JSON.stringify(summary).replace('{', '{"samples":1,'));
  verify(dir, 1);
});
