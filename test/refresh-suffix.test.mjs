import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyReboot, verifySuffix } from '../lab/verify-refresh-suffix.mjs';
import { verifyStability } from '../lab/verify-stability.mjs';

const report = JSON.parse(readFileSync(new URL('../evidence/v0.12-dev.38/suffix.json', import.meta.url)));

test('a refreshed primary supplies the eight blocks missing from the alternate', () => {
  verifySuffix(report);
  const [control, refresh] = report.events.filter(row => row.sync);
  assert.deepEqual([control, refresh].map(({ sync }) =>
    [sync.received, sync.accepted, sync.duplicate, sync.bytes]), [[24, 16, 8, 12539], [16, 16, 0, 8550]]);
});

const changes = [
  ['the control pretends to have avoided the repeated blocks', rows => {
    const { sync } = rows[9];
    sync.received = 16;
    sync.duplicate = 0;
    Object.assign(sync.sources[0], { received: 8, duplicate: 0 });
  }],
  ['a refreshed request starts at the old tip', rows => {
    rows[18].requests[2].anchor = rows[19].anchors[1] = rows[9].tip;
  }],
  ['the refresh skips a block by starting at the final tip', rows => {
    rows[18].requests[2].anchor = rows[19].anchors[1] = rows[18].tip;
  }],
  ['the primary sends no suffix', rows => {
    const { sync, requests } = rows[18];
    requests[2].bytes = 284;
    Object.assign(sync.sources[0], { accepted: 0, received: 0, bytes: 284 });
    Object.assign(sync, { accepted: 8, received: 8, bytes: 4559 });
  }],
  ['both observations drop the same byte', rows => {
    rows[18].requests[2].bytes--;
    rows[18].sync.bytes--;
    rows[18].sync.sources[0].bytes--;
    rows[20].bytes--;
  }],
  ['the stalled request received headers before cancellation', rows => { rows[19].closedBeforeHeaders = false; }],
  ['the primary was released before the grace period expired', rows => { rows[19].delayMs = 1499; }],
  ['the first request carries unaccounted bytes', rows => { rows[18].requests[0].bytes = 1; }],
  ['the receiver counts four requests', rows => { rows[18].requests.push(rows[18].requests[2]); }],
  ['the primary did not offer the full page', rows => { rows[19].fullBytes = rows[20].bytes; }],
  ['the alternate downloads the suffix before the receiver', rows => {
    [rows[18], rows[20]] = [rows[20], rows[18]];
  }],
  ['the alternate starts its suffix at the wrong locator', rows => { rows[20].anchor = rows[9].tip; }],
  ['a delayed peer uses a different identity', rows => { rows[19].boot = rows[1].boot; }],
  ['a guest reports an extra peer', rows => { rows[2].peers.push(rows[2].ip); }],
  ['the receiver has a stale UTXO set', rows => { rows[22].utxoHash = rows[13].utxoHash; }],
  ['the whole second stage reuses the first ledger', rows => {
    for (const index of [19, 21, 22]) rows[index].utxoHash = rows[10].utxoHash;
  }],
  ['the receiver shuts down on a different tip', rows => { rows[23].tip = rows[14].tip; }],
  ['the last clean shutdown is missing', rows => { rows.pop(); }],
  ['the controller source does not match', (_, trial) => {
    trial.source_sha256['lab/refresh_suffix.py'] = '0'.repeat(64);
  }],
  ['a previous guest boot is reused', (rows) => {
    const old = JSON.parse(readFileSync(new URL('../evidence/v0.12-dev.37/refresh.json', import.meta.url)));
    for (const row of rows) if (row.id === 'B') row.boot = old.events[1].boot;
  }],
];

for (const [reason, change] of changes) {
  test('suffix replay rejects a report when ' + reason, () => {
    const copy = structuredClone(report);
    change(copy.events, copy);
    assert.throws(() => verifySuffix(copy), assert.AssertionError);
  });
}

const reboot = JSON.parse(readFileSync(new URL('../evidence/v0.12-dev.38/reboot.json', import.meta.url)));

test('the reboot trial follows a fresh guest through three real outages', () => {
  verifyReboot(reboot);
  const samples = reboot.events.filter(row => row.event === 'measurement');
  assert.deepEqual(samples.map(row => row.follower.received), [1, 2, 3]);
  assert.equal(samples.at(-1).follower.duplicate, 0);
  assert.ok(samples.every(row => row.hours === 0 && !Object.hasOwn(row, 'pid')));
});

test('moving timestamps forward cannot turn the previous reboot into a new run', () => {
  const old = JSON.parse(readFileSync(new URL('../evidence/v0.12-dev.37/stability.json', import.meta.url)));
  const shift = value => new Date(Date.parse(value) + 86400000).toISOString();
  for (const event of [old, ...old.events]) {
    for (const key of ['started_utc', 'observed_utc', 'completed_utc']) {
      if (event[key]) event[key] = shift(event[key]);
    }
  }
  verifyStability(undefined, undefined, old);
  assert.throws(() => verifyReboot(old), assert.AssertionError);
});

test('the reboot and delayed response trials cannot share a guest', () => {
  const reused = structuredClone(reboot);
  for (const row of reused.events) if (row.id === 'A') row.boot = report.events[0].boot;
  verifyStability(undefined, undefined, reused);
  assert.throws(() => verifyReboot(reused), assert.AssertionError);
});
