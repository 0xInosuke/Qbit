import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const tool = fileURLToPath(new URL('../lab/soak-load.py', import.meta.url));
const archive = version => fileURLToPath(new URL(`../evidence/v0.12-dev.${version}/`, import.meta.url));

function run(args, ok = true) {
  const result = spawnSync('python3', ['-B', tool, ...args], {
    encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL',
  });
  assert.ifError(result.error);
  assert.equal(result.status, ok ? 0 : 1, result.stderr);
  assert.equal(result.stderr, ok ? '' : 'Unable to verify the stability load profile.\n');
  if (!ok) assert.equal(result.stdout, '');
  return result.stdout;
}

function read(version) {
  const directory = archive(version);
  const day = version === 24;
  const name = day ? 'day-1.samples.jsonl' : 'attempt-3.samples.jsonl';
  const data = readFileSync(join(directory, name), 'utf8');
  const rows = data.trimEnd().split('\n').map(JSON.parse);
  const report = JSON.parse(run(day ? [directory, '--day'] : [directory]));
  assert.equal(report.samples_sha256, createHash('sha256').update(data).digest('hex'));
  assert.equal(report.samples, rows.length);
  assert.equal(report.observed_utc, rows.at(-1).observed_utc);
  assert.equal(report.started_utc, rows[0].started_utc);
  assert.equal(report.elapsed_seconds, rows.at(-1).elapsed_seconds);
  return { report, rows };
}

test('a download in the poll after the height change counts toward recovery load', () => {
  const { report, rows } = read(32);
  assert.equal(rows[11].cycles, 2);
  assert.equal(rows[11].follower.received, 1);
  assert.equal(rows[12].follower.received, 2);
  assert.deepEqual(report.recovery_end_samples, [12, 13, 22, 32, 33, 42]);
  assert.equal(report.recovery.cycles, 4);
  assert.equal(report.recovery.follower.received, 4);
  assert.equal(report.recovery.seconds, 395.51);
  assert.equal(report.baseline.seconds, 2113.62);
});

for (const version of [24, 32, 33]) {
  test(`load groups account for each observed interval once in dev.${version}`, () => {
    const { report, rows } = read(version);
    const { recovery, baseline } = report;
    assert.equal(baseline.intervals + recovery.intervals, rows.length - 1);
    assert.equal(baseline.cycles, 0);
    assert.equal(baseline.follower.received, 0);
    assert.equal(baseline.follower.outages, 0);
    const active = new Set(report.recovery_end_samples);
    assert.equal(active.size, recovery.intervals);
    for (const group of [recovery, baseline]) {
      const ends = rows.slice(1).filter(row => active.has(row.samples) === (group === recovery));
      const delta = get => ends.reduce((sum, row) => sum + get(row) - get(rows[row.samples - 2]), 0);
      assert.equal(ends.length, group.intervals);
      assert.equal(delta(row => Math.round(row.elapsed_seconds * 100)) / 100, group.seconds);
      assert.equal(group.cycles, delta(row => row.cycles));
      for (const key of ['bytes', 'rounds', 'outages', 'received', 'duplicate']) {
        assert.equal(group.follower[key], delta(row => row.follower[key]));
      }
      for (const [i, id] of ['A', 'B', 'C'].entries()) {
        const totals = group.nodes[id];
        const resource = row => row.resources[i];
        const combined = (row, key) => resource(row).daemon[key] + resource(row).relay[key];
        assert.equal(totals.cpu_ticks, delta(row => combined(row, 'cpuTicks')));
        assert.equal(totals.disk_growth_bytes, delta(row => resource(row).usedDiskBytes));
        assert.equal(totals.rx_bytes, delta(row => resource(row).rxBytes));
        assert.equal(totals.tx_bytes, delta(row => resource(row).txBytes));
        const endpoints = ends.flatMap(row => [rows[row.samples - 2], row]);
        assert.equal(totals.peak_rss_kib, Math.max(...endpoints.map(row => combined(row, 'rssKiB'))));
        for (const key of ['cpu_ticks', 'rx_bytes', 'tx_bytes']) {
          assert.ok(Math.abs(totals[key + '_per_second'] - totals[key] / group.seconds) < 0.000501);
        }
      }
    }
  });
}

test('replay binds the profile to its run, exact counter types and measured rates', t => {
  const dir = mkdtempSync(join(tmpdir(), 'qbit-load-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const archiveDir = archive(33);
  const profile = join(archiveDir, 'load.json');
  assert.match(run([archiveDir, '--verify', profile]), /^Verified resource use/);
  run([archive(32), '--verify', profile], false);
  const copy = join(dir, 'load.json');
  for (const change of [
    row => row.recovery_end_samples.pop(),
    row => row.baseline.follower.duplicate = false,
    row => row.recovery.nodes.C.cpu_ticks_per_second++,
    row => row.baseline.nodes.B.peak_rss_kib++,
    row => row.recovery.nodes.A.disk_growth_bytes--,
    row => row.samples_sha256 = '0'.repeat(64),
  ]) {
    const row = JSON.parse(readFileSync(profile, 'utf8'));
    change(row);
    writeFileSync(copy, JSON.stringify(row));
    run([archiveDir, '--verify', copy], false);
  }
});

test('a changed measurement cannot produce a load profile against the saved window', t => {
  const dir = mkdtempSync(join(tmpdir(), 'qbit-load-samples-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = archive(33);
  for (const file of ['attempts.json', 'continuity.json', 'window.json']) {
    writeFileSync(join(dir, file), readFileSync(join(source, file)));
  }
  const journal = 'attempt-3.samples.jsonl';
  const lines = readFileSync(join(source, journal), 'utf8').trimEnd().split('\n');
  const last = JSON.parse(lines.at(-1));
  last.resources[2].rxBytes++;
  lines[lines.length - 1] = JSON.stringify(last);
  writeFileSync(join(dir, journal), lines.join('\n') + '\n');
  run([dir], false);
});
