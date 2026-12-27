import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../lab/soak-load.py', import.meta.url));
const evidence = version => fileURLToPath(new URL('../evidence/v0.12-dev.' + version, import.meta.url));
const current = evidence(35);

function invoke(args, expected = 0) {
  const result = spawnSync('python3', ['-I', '-B', ...args], {
    encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL',
  });
  assert.ifError(result.error);
  assert.equal(result.status, expected, result.stderr);
  if (expected) assert.equal(result.stdout, '');
  else assert.equal(result.stderr, '');
  return expected ? result.stderr : result.stdout;
}

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'qbit-polls-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

for (const version of [24, 35]) {
  test('poll accounting excludes the starting counters in dev.' + version, () => {
    const day = version === 24;
    const dir = evidence(version);
    const data = readFileSync(join(dir, day ? 'day-1.samples.jsonl' : 'attempt-3.samples.jsonl'));
    const rows = data.toString().trimEnd().split('\n').map(JSON.parse);
    const report = JSON.parse(invoke([script, dir, '--polls', '--require-progress', ...(day ? ['--day'] : [])]));
    assert.equal(report.samples_sha256, createHash('sha256').update(data).digest('hex'));
    assert.equal(report.samples, rows.length);
    assert.equal(report.intervals, rows.length - 1);
    assert.equal(report.observed_utc, rows.at(-1).observed_utc);
    const delta = key => rows.at(-1).follower[key] - rows[0].follower[key];
    assert.equal(report.rounds, delta('rounds'));
    assert.equal(report.successful_rounds, report.rounds - delta('outages'));
    const healthy = row => row.follower.rounds - row.follower.outages;
    const counts = rows.slice(1).map((row, i) => healthy(row) - healthy(rows[i]));
    assert.equal(report.minimum_successes, Math.min(...counts));
    assert.equal(report.maximum_successes, Math.max(...counts));
    assert.ok(report.minimum_successes > 0);
    assert.deepEqual(report.gaps, []);
    const { baseline } = JSON.parse(invoke([script, dir, ...(day ? ['--day'] : [])]));
    assert.equal(report.baseline_rounds, baseline.follower.rounds);
    assert.equal(report.baseline_bytes, baseline.follower.bytes);
    assert.equal(report.baseline_bytes_per_round, 572);
  });
}

// Change counters in a private fixture. All clocks, heights and resource
// samples come from the archive. Only the two derived windows need rebuilding.
const fixture = `
from decimal import Decimal
from pathlib import Path
import runpy
import sys
prefix = runpy.run_path(sys.argv[1])['prefix']
snapshot = prefix.read(Path(sys.argv[2]))
rows = prefix.validate(snapshot)
for i in (1, 2):
    rows[i]['follower'] = rows[0]['follower'].copy()
if sys.argv[4] == 'impossible':
    rows[2]['follower']['bytes'] += 1
else:
    # At least one poll completed but no source succeeded at the next two
    # endpoints. Continue the original counter deltas after this fixture.
    for i in (3, 4):
        rows[i]['follower'] = dict(rows[0]['follower'],
            rounds=rows[0]['follower']['rounds'] + i - 2,
            outages=rows[0]['follower']['outages'] + i - 2)
    for row in rows[5:]:
        row['follower']['outages'] += 2
window = prefix.day.window.summarize_rows(snapshot.window, rows, Decimal('10'))
prefix.save(Path(sys.argv[3]), snapshot._replace(window=window, data=b''.join(map(prefix.day.encode, rows))))
`;

test('poll gaps distinguish silence from all-source outages and merge only adjacent like intervals', t => {
  const dir = join(temporary(t), 'gaps');
  invoke(['-c', fixture, script, current, dir, 'gaps']);
  const report = JSON.parse(invoke([script, dir, '--polls']));
  const rows = readFileSync(join(dir, 'attempt-3.samples.jsonl'), 'utf8').trimEnd().split('\n').map(JSON.parse);
  const seconds = (start, end) => Number((rows[end - 1].elapsed_seconds - rows[start - 1].elapsed_seconds).toFixed(2));
  assert.equal(report.minimum_successes, 0);
  assert.deepEqual(report.gaps, [
    { reason: 'no_completion', first_sample: 1, last_sample: 3, interval_seconds: seconds(1, 3), rounds: 0 },
    { reason: 'no_success', first_sample: 3, last_sample: 5, interval_seconds: seconds(3, 5), rounds: 2 },
  ]);
  assert.match(invoke([script, dir, '--polls', '--require-progress'], 4), /without a successful poll/);
});

test('bytes cannot appear while the completed poll count is frozen', t => {
  const dir = join(temporary(t), 'impossible');
  invoke(['-c', fixture, script, current, dir, 'impossible']);
  assert.match(invoke([script, dir, '--polls'], 1), /Unable to verify/);
});

test('poll replay rejects changed summaries, incompatible modes and an unrelated sample prefix', t => {
  const path = join(current, 'polls.json');
  const verify = [script, current, '--polls', '--verify'];
  assert.match(invoke([...verify, path]), /^Verified follower activity/);
  const copy = join(temporary(t), 'polls.json');
  for (const edit of [
    r => r.gaps.push({}),
    r => r.minimum_successes--,
    r => r.successful_rounds = true,
    r => r.baseline_bytes_per_round++,
  ]) {
    const changed = JSON.parse(readFileSync(path));
    edit(changed);
    writeFileSync(copy, JSON.stringify(changed));
    assert.match(invoke([...verify, copy], 1), /Unable to verify/);
  }
  assert.match(invoke([script, evidence(34), '--polls', '--verify', path], 1), /Unable to verify/);
  assert.match(invoke([script, current, '--require-progress'], 2), /needs --polls/);
  assert.match(invoke([script, current, '--polls', '--downloads'], 2), /not allowed/);
});
