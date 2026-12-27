// Only archived observations are replayed. No node or supervisor is started.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const verifier = fileURLToPath(new URL('../lab/soak-prefix.py', import.meta.url));
const previous = fileURLToPath(new URL('../evidence/v0.12-dev.31/', import.meta.url));
const current = fileURLToPath(new URL('../evidence/v0.12-dev.32/', import.meta.url));
const journal = 'attempt-3.samples.jsonl';
const files = [journal, 'attempts.json', 'continuity.json', 'window.json'];

function verify(first, last, expected) {
  const result = spawnSync('python3', ['-B', verifier, 'verify', first, last], {
    stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL',
  });
  assert.ifError(result.error);
  assert.equal(result.status, expected, result.stderr);
  if (expected === 0) {
    assert.match(result.stdout, /Verified/);
    assert.equal(result.stderr, '');
    return result.stdout;
  } else {
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, 'Unable to verify stability progress.\n');
  }
}

function copy(t, source, file, change) {
  if (change) assert.ok(files.includes(file));
  const dir = mkdtempSync(join(tmpdir(), 'qbit-soak-prefix-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of files) {
    const original = readFileSync(join(source, name), 'utf8');
    const text = name === file ? change(original) : original;
    if (name === file) assert.notEqual(text, original, name);
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

// Restore the original journal shape in a temporary directory. Substitute
// only the live observation, using the two archived sample clocks as-is.
const exerciseCapture = String.raw`
from pathlib import Path
import json
import runpy
import sys

tool, older, newer, root, scenario = sys.argv[1:]
api = runpy.run_path(tool)
prior = api['read'](Path(older))
snapshot = api['read'](Path(newer))
rows = [dict(json.loads(line), pid=71) for line in snapshot.data.splitlines()]
base = Path(root) / 'soak.json'
status = base.with_name('soak-r3.status.json')
journal = base.with_name('soak-r3.samples.jsonl')
target = Path(root) / 'output'
status.write_text(json.dumps(dict(status='running', **rows[-1])))
if scenario == 'mixed':
    rows[15]['pid'] += 1
original = ''.join(json.dumps(row) + '\n' for row in rows)
journal.write_text(original + '{"uncommitted":true}\n')

def observe(report, *, snapshot):
    assert report == base and snapshot is True
    if scenario == 'status':
        status.write_text(status.read_text() + '\n')
    if scenario == 'journal':
        journal.write_text(original.replace('"pid": 71', '"pid": 73', 1))
    data = api['read'](Path(newer))
    return dict(data.attempts, continuity=data.continuity, window=data.window)

api['family'].check = observe
try:
    captured = api['capture'](base, prior)
except ValueError:
    assert scenario in ('mixed', 'status', 'journal')
else:
    assert scenario == 'stable' and captured == snapshot
    api['compare'](prior, captured)
    api['save'](target, captured)
    try:
        api['save'](target, captured)
    except FileExistsError:
        pass
    else:
        raise AssertionError('export overwrote an existing snapshot')
    assert api['read'](target) == snapshot
    assert journal.read_text() == original + '{"uncommitted":true}\n'
`;

for (const [scenario, outcome] of [
  ['stable', 'redacts local process IDs and ignores an uncommitted tail without overwriting a snapshot'],
  ['mixed', 'rejects a different process in the middle of the run'],
  ['status', 'rejects a status change during observation'],
  ['journal', 'rejects a journal change during observation'],
]) {
  test(`prefix capture ${outcome}`, t => {
    const dir = mkdtempSync(join(tmpdir(), 'qbit-prefix-capture-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const result = spawnSync('python3', ['-I', '-B', '-c', exerciseCapture, verifier, previous, current, dir, scenario], {
      encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL',
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
  });
}

test('the longer snapshot retains the original 13 samples including the delayed follower count', t => {
  const first = readFileSync(join(previous, journal), 'utf8');
  const last = readFileSync(join(current, journal), 'utf8');
  const rows = first.trimEnd().split('\n').map(line => JSON.parse(line));
  assert.equal(rows.length, 13);
  assert.deepEqual(rows.slice(-3).map(row => [row.height, row.follower.received]), [[103, 1], [104, 1], [104, 2]]);
  const all = last.trimEnd().split('\n').map(line => JSON.parse(line));
  assert.ok(last.startsWith(first) && all.length > 40);
  const output = verify(copy(t, previous), copy(t, current), 0);
  const counts = output.match(/^Verified (\d+) new samples over ([\d.]+) seconds with (\d+) recoveries and (\d+) duplicates\.\n$/);
  assert.ok(counts, output);
  // The original endpoint supplies the baseline for deltas, never a new sample.
  assert.deepEqual(counts.slice(1).map(Number), [
    all.length - rows.length,
    Number((all.at(-1).elapsed_seconds - rows.at(-1).elapsed_seconds).toFixed(2)),
    all.at(-1).cycles - rows.at(-1).cycles,
    0,
  ]);
});

test('a repeated or shorter journal cannot count as new progress', () => {
  verify(previous, previous, 1);
  verify(current, previous, 1);
});

test('an interior polling count must match even when both windows and sample endpoints stay valid', t => {
  // Sample 6 sits between rounds 22 and 33. Changing 27 to 28 preserves
  // monotonicity and every aggregate but invalidates byte-for-byte continuity.
  const change = text => text.replace('"rounds":27}', '"rounds":28}');
  verify(previous, copy(t, current, journal, change), 1);
  verify(copy(t, previous, journal, change), current, 1);
});

test('the earlier snapshot must also agree with its own resource measurements', t => {
  const bad = copy(t, previous, 'window.json', text => text.replace(/"rx_bytes":\s*\d+/, '"rx_bytes": 0'));
  verify(bad, current, 1);
});

test('the follower may lag a block but cannot receive one ahead of its height', t => {
  const bad = copy(t, current, journal, text => {
    const lines = text.trimEnd().split('\n');
    const rows = lines.map(line => JSON.parse(line));
    const i = rows.findIndex(({ follower, cycles }, index) =>
      index >= 13 && follower.received === cycles && rows[index + 1]?.follower.received > cycles);
    assert.ok(i >= 13);
    // Move one download earlier without violating monotonicity or changing the final total.
    lines[i] = lines[i].replace(/"received":\d+/, `"received":${rows[i].cycles + 1}`);
    return lines.join('\n') + '\n';
  });
  verify(previous, bad, 1);
});

// Preserve every byte outside the first new observation, including Python
// floating-point spellings and the final newline in the saved journal.
for (const [reason, change] of [
  ['a leaked local process identifier', line => line.replace('"resources":', '"pid":1,"resources":')],
  ['a different run start', line => line.replace(/"started_utc":"[^"]+"/, '"started_utc":"2026-12-24T00:00:00+00:00"')],
  ['a skipped sample number', line => line.replace('"samples":14', '"samples":15')],
  ['a duplicate field', line => line.replace('"samples":14', '"samples":14,"samples":14')],
  ['a follower counter reset', line => line.replace(/"received":\d+/, '"received":0')],
  ['a duplicate download', line => line.replace('"duplicate":0', '"duplicate":1')],
  ['a guest CPU counter reset', line => line.replace(/"cpuTicks":\d+/, '"cpuTicks":0')],
  ['a jump in the elapsed clock', line => line.replace(/"elapsed_seconds":[\d.]+/, '"elapsed_seconds":990.01')],
  ['a wall clock reversal', line => line.replace(/"observed_utc":"[^"]+"/, '"observed_utc":"2026-12-23T20:00:00+00:00"')],
]) {
  test(`the first sample after the archived prefix rejects ${reason}`, t => {
    const bad = copy(t, current, journal, text => {
      const lines = text.split('\n');
      lines[13] = change(lines[13]);
      return lines.join('\n');
    });
    verify(previous, bad, 1);
  });
}

for (const [reason, file, change] of [
  ['a different active attempt', 'attempts.json', text => text.replace(/"active_attempt":\s*3/, '"active_attempt": 2')],
  ['a revised earlier run', 'attempts.json', text => text.replace(/"samples":\s*115,/, '"samples": 116,')],
  ['a false completion', 'attempts.json', text => text.replace(/"completed_hours":\s*0/, '"completed_hours": 72')],
  ['an unmatched supervisor', 'continuity.json', text => text.replace('"matched"', '"not_running"')],
  ['a stale observation', 'continuity.json', text => text.replace(/"sample_age_seconds":\s*[\d.]+/, '"sample_age_seconds": 151.0')],
  ['a numeric live flag', 'continuity.json', text => text.replace(/"live":\s*true/, '"live": 1')],
  ['a wrong elapsed duration', 'continuity.json', text => text.replace(/"recorded_seconds":\s*[\d.]+/, '"recorded_seconds": 86400.0')],
  ['an inconsistent gap', 'continuity.json', text => text.replace(/"max_wall_gap_seconds":\s*[\d.]+/, '"max_wall_gap_seconds": 0.01')],
  ['an unearned first day', 'window.json', text => text.replace(/"checkpoint_24h_verified":\s*false/, '"checkpoint_24h_verified": true')],
  ['a wrong full traffic total', 'window.json', text => text.replace(/"tx_bytes":\s*\d+/, '"tx_bytes": 0')],
  ['a wrong recent memory peak', 'window.json', text => text.replace(/("recent":[\s\S]*?"peak_rss_kib":\s*)\d+/, (_, key) => key + '0')],
]) {
  test(`snapshot comparison rejects ${reason}`, t => {
    verify(previous, copy(t, current, file, change), 1);
  });
}
