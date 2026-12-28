import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyBodyRefresh, verifyPartial } from '../lab/verify-body-refresh.mjs';

const load = path => JSON.parse(readFileSync(new URL('../evidence/' + path, import.meta.url)));
const report = load('v0.12-dev.39/body.json');
const partial = load('v0.12-dev.39/partial.json');
const suffix = load('v0.12-dev.38/suffix.json');
const reboot = load('v0.12-dev.38/reboot.json');

test('a delayed body can be cancelled after headers without losing the remaining eight blocks', () => {
  const original = structuredClone(report);
  verifyBodyRefresh(report);
  assert.deepEqual(report, original);
  const [control, refresh] = report.events.filter(row => row.sync);
  assert.deepEqual(control.requests.map(row => row.bytes), [8266, 4273]);
  assert.deepEqual(refresh.requests.map(row => row.bytes), [0, 4275, 4275]);
  assert.deepEqual([control, refresh].map(({ sync }) =>
    [sync.accepted, sync.duplicate, sync.bytes]), [[16, 8, 12539], [16, 0, 8550]]);
});

test('the old delayed-header report cannot serve as evidence of a delayed body', () => {
  assert.throws(() => verifyBodyRefresh(suffix), assert.AssertionError);
});

const changes = [
  ['the control omits the initial response headers', rows => { delete rows[9].requests[0].headersReceived; }],
  ['the receiver cancels before receiving headers', rows => { rows[18].requests[0].headersReceived = false; }],
  ['the alternate never returns headers', rows => { rows[18].requests[1].headersReceived = false; }],
  ['the suffix request omits header confirmation', rows => { delete rows[18].requests[2].headersReceived; }],
  ['the source never flushes the control headers', rows => { rows[10].headersSent = false; }],
  ['the source omits the refreshed header observation', rows => { delete rows[19].headersSent; }],
  ['the source also claims a pre-header cancellation', rows => { rows[19].closedBeforeHeaders = true; }],
  ['the control closes before sending the full page', rows => { rows[10].closedBeforeBody = true; }],
  ['the refreshed connection stays open', rows => { rows[19].closedBeforeBody = false; }],
  ['the cancelled request receives one body byte', rows => { rows[18].requests[0].bytes = 1; }],
  ['the primary releases the body before the required hold', rows => {
    rows[19].delayMs = rows[18].graceMs + 99;
  }],
  ['the reported delays exceed the observation window', (rows, trial) => {
    rows[10].delayMs = Date.parse(trial.completed_utc) - Date.parse(trial.started_utc);
  }],
  ['a retry still advertises the original locator', rows => {
    rows[19].anchors[1] = rows[18].requests[2].anchor = rows[9].tip;
  }],
  ['all byte counters agree on a truncated suffix', rows => {
    rows[18].requests[2].bytes--;
    rows[18].sync.sources[0].bytes--;
    rows[18].sync.bytes--;
    rows[20].bytes--;
  }],
  ['the refresh actually repeats the prefix', rows => {
    Object.assign(rows[18].sync, { received: 24, duplicate: 8 });
    Object.assign(rows[18].sync.sources[0], { received: 16, duplicate: 8 });
  }],
  ['a suffix download precedes the refreshed reply', rows => { [rows[18], rows[20]] = [rows[20], rows[18]]; }],
  ['the final ledger differs on the follower', rows => { rows[22].utxoHash = rows[13].utxoHash; }],
  ['a prior reboot guest is reused throughout', rows => {
    for (const row of rows) if (row.id === 'C') row.boot = reboot.events[2].boot;
  }],
  ['all nodes report a prior UTXO digest', rows => {
    for (const i of [19, 21, 22]) rows[i].utxoHash = suffix.events[19].utxoHash;
  }],
  ['the new trial overlaps the previous reboot', (_, trial) => { trial.started_utc = reboot.started_utc; }],
  ['the end time is missing its UTC offset', (_, trial) => {
    trial.completed_utc = trial.completed_utc.replace(/(Z|\+00:00)$/, '');
  }],
  ['the final guest does not stop cleanly', rows => { rows.at(-1).daemonStopped = false; }],
  ['the historic guest replaces the body-aware guest', (_, trial) => {
    delete trial.source_sha256['lab/body-guest.mjs'];
    trial.source_sha256['lab/refresh-guest.mjs'] = suffix.source_sha256['lab/refresh-guest.mjs'];
  }],
];

for (const path of ['lab/body-guest.mjs', 'lab/body_trial.py', 'core/body-refresh.mjs', 'lab/refresh_suffix.py']) {
  changes.push([path + ' differs from the pinned source', (_, trial) => {
    trial.source_sha256[path] = '0'.repeat(64);
  }]);
}

for (const [reason, change] of changes) {
  test('delayed body evidence is rejected when ' + reason, () => {
    const copy = structuredClone(report);
    change(copy.events, copy);
    assert.throws(() => verifyBodyRefresh(copy), assert.AssertionError);
  });
}

test('after one byte the opt-in client accounts for the entire page, including the overlap', () => {
  const original = structuredClone(partial);
  verifyPartial(partial);
  assert.deepEqual(partial, original);
  const [started, empty] = partial.events.filter(row => row.sync);
  assert.deepEqual(started.requests.map(row => row.bytes), [8266, 4273]);
  assert.deepEqual(started.sync, report.events[9].sync);
  assert.deepEqual(empty.sync, report.events[18].sync);
});

test('the two runs cannot substitute for each other', () => {
  assert.throws(() => verifyPartial(report), assert.AssertionError);
  assert.throws(() => verifyBodyRefresh(partial), assert.AssertionError);
});

const partialChanges = [
  ['the source uses the original control', rows => { rows[6].event = 'hold-control'; }],
  ['the follower uses the original control', rows => { rows[7].event = 'control'; }],
  ['the source reports no byte before holding', rows => { rows[10].bytesBeforeHold = 0; }],
  ['the source reports more than one byte', rows => { rows[10].bytesBeforeHold = 2; }],
  ['the follower has not read the first byte', rows => { rows[9].requests[0].bodyStarted = false; }],
  ['the alternate supplied the first byte marker', rows => {
    delete rows[9].requests[0].bodyStarted;
    rows[9].requests[1].bodyStarted = true;
  }],
  ['the receiver cancels an in-progress transfer', rows => {
    rows[9].requests[0].cancelled = true;
    rows[10].closedBeforeBody = true;
  }],
  ['the first byte is counted twice', rows => {
    rows[9].requests[0].bytes++;
    rows[9].sync.sources[0].bytes++;
    rows[9].sync.bytes++;
    rows[10].fullBytes++;
  }],
  ['the receiver omits the eight repeated blocks', rows => {
    Object.assign(rows[9].sync, { received: 16, duplicate: 0 });
    Object.assign(rows[9].sync.sources[0], { received: 8, duplicate: 0 });
  }],
  ['the retry stage also reports a byte before cancellation', rows => { rows[18].requests[0].bodyStarted = true; }],
  ['both runs share a guest boot', rows => {
    for (const row of rows) if (row.id === 'B') row.boot = report.events[1].boot;
  }],
  ['the first run supplies the ledger digest', rows => {
    for (const index of [10, 12, 13]) rows[index].utxoHash = report.events[10].utxoHash;
  }],
  ['the runs have overlapping timestamps', (_, trial) => { trial.started_utc = report.started_utc; }],
  ['the guests run another kernel', rows => {
    for (const row of rows.slice(0, 3)) row.kernel += '-other';
  }],
  ['the client source differs', (_, trial) => { trial.source_sha256['core/body-refresh.mjs'] = '0'.repeat(64); }],
];

for (const [reason, change] of partialChanges) {
  test('partial body evidence is rejected when ' + reason, () => {
    const copy = structuredClone(partial);
    change(copy.events, copy);
    assert.throws(() => verifyPartial(copy), assert.AssertionError);
  });
}
