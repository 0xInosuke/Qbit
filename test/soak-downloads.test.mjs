import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const lab = fileURLToPath(new URL('../lab/', import.meta.url));
const archive = number => fileURLToPath(new URL('../evidence/v0.12-dev.' + number + '/', import.meta.url));
const current = archive(34);

function invoke(args, code = 0) {
  const result = spawnSync('python3', ['-I', '-B', ...args], {
    encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL',
  });
  assert.ifError(result.error);
  assert.equal(result.status, code, result.stderr);
  if (code === 0) assert.equal(result.stderr, '');
  else assert.equal(result.stdout, '');
  return code === 0 ? result.stdout : result.stderr;
}

function downloads(dir, args = [], code) {
  return invoke([join(lab, 'soak-load.py'), dir, '--downloads', ...args], code);
}

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'qbit-downloads-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

for (const version of [24, 33, 34]) {
  test('download totals match the independent height and poll series in dev.' + version, () => {
    const dir = archive(version);
    const day = version === 24;
    const data = readFileSync(join(dir, day ? 'day-1.samples.jsonl' : 'attempt-3.samples.jsonl'));
    const rows = data.toString().trimEnd().split('\n').map(JSON.parse);
    const result = JSON.parse(downloads(dir, day ? ['--day'] : []));
    assert.equal(result.samples_sha256, createHash('sha256').update(data).digest('hex'));
    assert.equal(result.cycles, rows.at(-1).height - 102);
    assert.equal(result.received, rows.at(-1).follower.received);
    assert.equal(result.duplicates, 0);
    const delayed = [];
    for (let cycle = 1; cycle <= result.cycles; cycle++) {
      const start = rows.find(row => row.height === 102 + cycle);
      const end = rows.find(row => row.follower.received >= cycle);
      assert.ok(end && end.samples >= start.samples);
      if (start === end) continue;
      delayed.push({
        cycle, height: start.height, sample: start.samples, reported_sample: end.samples,
        observation_seconds: Number((end.elapsed_seconds - start.elapsed_seconds).toFixed(2)),
      });
    }
    assert.deepEqual(result.delayed, delayed);
    assert.equal(result.same_sample, result.cycles - delayed.length);
    assert.equal(result.outstanding, null);
  });
}

// Crop only to actual measurement boundaries. Recompute both windows and
// the associated timing metadata without running or restarting any guests.
const crop = `
from decimal import Decimal
from pathlib import Path
import runpy
import sys
api = runpy.run_path(sys.argv[1])
day = api['day']
original = api['read'](Path(sys.argv[2]))
rows = api['validate'](original)[:int(sys.argv[4])]
last = rows[-1]
fields = {key: last[key] for key in ('observed_utc', 'cycles', 'samples')}
record = dict(fields, recorded_seconds=last['elapsed_seconds'])
attempts = original.attempts
attempts['attempts'][-1].update(record)
attempts['recorded_seconds'] = record['recorded_seconds']
continuity = dict(original.continuity, **record, timing=day.continuity.gaps(rows))
status = dict(original.window, **fields, continuous_seconds=last['elapsed_seconds'],
              max_gap_seconds=last['longest_gap_seconds'], height=last['height'])
window = day.window.summarize_rows(status, rows, Decimal(10))
snapshot = api['Snapshot'](attempts, continuity, window, b''.join(map(day.encode, rows)))
api['save'](Path(sys.argv[3]), snapshot)
`;

test('a matched tip at sample 92 cannot certify a counter first reported at 93', t => {
  const dir = temporary(t);
  const cut = count => {
    const path = join(dir, String(count));
    invoke(['-c', crop, join(lab, 'soak-prefix.py'), current, path, String(count)]);
    return path;
  };
  const early = cut(92);
  const partial = JSON.parse(downloads(early));
  assert.equal(partial.received, 9);
  assert.deepEqual(partial.outstanding, { cycle: 10, height: 112, sample: 92 });
  assert.match(downloads(early, ['--require-accounted'], 3), /Waiting for the follower download counter/);
  const next = JSON.parse(downloads(cut(93), ['--require-accounted']));
  assert.equal(next.received, 10);
  assert.equal(next.outstanding, null);
  assert.deepEqual(next.delayed.at(-1), {
    ...partial.outstanding, reported_sample: 93, observation_seconds: 46.78,
  });
});

test('download replay rejects edited counter history and unrelated windows', t => {
  const path = join(current, 'downloads.json');
  assert.match(downloads(current, ['--verify', path, '--require-accounted']), /Verified follower counters/);
  const copy = join(temporary(t), 'downloads.json');
  for (const edit of [
    report => report.delayed.shift(),
    report => report.delayed[0].observation_seconds = 0,
    report => report.delayed[0].reported_sample--,
    report => report.same_sample++,
    report => report.duplicates = false,
    report => report.outstanding = {},
  ]) {
    const report = JSON.parse(readFileSync(path));
    edit(report);
    writeFileSync(copy, JSON.stringify(report));
    assert.match(downloads(current, ['--verify', copy], 1), /Unable to verify/);
  }
  assert.match(downloads(archive(33), ['--verify', path], 1), /Unable to verify/);
});
