// In both stages the slow peer sends headers. Only the second stage
// closes its first request before the body arrives.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { GENESIS } from '../core/private-relay.mjs';
import { verifyReboot, verifySuffix } from './verify-refresh-suffix.mjs';

const read = path => readFileSync(new URL('../' + path, import.meta.url));
const archive = name => JSON.parse(read('evidence/v0.12-dev.38/' + name + '.json'));

function utcMillis(value) {
  assert.match(value, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|\+00:00)$/);
  const ms = Date.parse(value);
  assert.ok(Number.isFinite(ms));
  assert.equal(new Date(ms).toISOString().slice(0, 19), value.slice(0, 19));
  return ms;
}

function checkSources(report, previous) {
  const expected = { ...previous.source_sha256 };
  delete expected['lab/refresh-guest.mjs'];
  for (const path of ['lab/body-guest.mjs', 'lab/body_trial.py', 'core/body-refresh.mjs']) {
    expected[path] = createHash('sha256').update(read(path)).digest('hex');
  }
  assert.deepEqual(report.source_sha256, expected);
}

function checkIndependence(report, ...earlier) {
  const start = utcMillis(report.started_utc);
  for (const prior of earlier) assert.ok(start > utcMillis(prior.completed_utc));
  const identities = row => [row.boot, row.tip, row.utxoHash];
  const old = new Set(earlier.flatMap(prior => prior.events.flatMap(identities)));
  for (const row of report.events) {
    for (const value of identities(row)) {
      if (value !== undefined && value !== GENESIS) assert.ok(!old.has(value), 'Reused guest or ledger');
    }
  }
}

// The suffix verifier checks the complete transfer sequence, including both
// ledgers, each locator, and the exact JSON sizes. Adapt its cancellation
// flag on a copy only after checking both sides of the new timing boundary.
function transferEvents(report) {
  const events = structuredClone(report.events);
  let heldMs = 0;
  for (const index of [9, 18]) {
    const { requests } = events[index];
    assert.ok(Array.isArray(requests));
    for (const request of requests) {
      assert.equal(request?.headersReceived, true);
      delete request.headersReceived;
    }
    const audit = events[index + 1];
    assert.equal(audit.headersSent, true);
    assert.equal(audit.closedBeforeBody, index === 18);
    assert.ok(!Object.hasOwn(audit, 'closedBeforeHeaders'));
    // The guest holds the body for an extra 100 ms beyond the grace period.
    assert.ok(Number.isSafeInteger(audit.delayMs) && audit.delayMs >= events[index].graceMs + 100);
    heldMs += audit.delayMs;
    audit.closedBeforeHeaders = audit.closedBeforeBody;
    delete audit.headersSent;
    delete audit.closedBeforeBody;
  }
  assert.ok(utcMillis(report.completed_utc) - utcMillis(report.started_utc) >= heldMs);
  return events;
}

export function verifyBodyRefresh(report = JSON.parse(read('evidence/v0.12-dev.39/body.json'))) {
  const previous = archive('suffix');
  const reboot = archive('reboot');
  verifySuffix(previous);
  verifyReboot(reboot);
  assert.deepEqual(Object.keys(report).sort(), Object.keys(previous).sort());
  assert.ok(Array.isArray(report.events) && report.events.length === previous.events.length);
  assert.ok(report.events.every(row => row && typeof row === 'object'));
  checkSources(report, previous);
  checkIndependence(report, previous, reboot);
  verifySuffix({ ...report, source_sha256: previous.source_sha256, events: transferEvents(report) });
}

// With a byte already consumed, the opt-in client must finish and count the
// original page. The release, collection and ledger checks match the control.
export function verifyPartial(report = JSON.parse(read('evidence/v0.12-dev.39/partial.json'))) {
  const control = JSON.parse(read('evidence/v0.12-dev.39/body.json'));
  verifyBodyRefresh(control);
  assert.ok(Array.isArray(report.events) && report.events.length === control.events.length);
  const events = structuredClone(report.events);
  assert.equal(events[6]?.event, 'hold-byte');
  assert.equal(events[7]?.event, 'byte');
  assert.equal(events[9]?.requests?.[0]?.bodyStarted, true);
  assert.equal(events[10]?.bytesBeforeHold, 1);
  events[6].event = 'hold-control';
  events[7].event = 'control';
  delete events[9].requests[0].bodyStarted;
  delete events[10].bytesBeforeHold;
  verifyBodyRefresh({ ...report, events });
  for (const key of ['node', 'kernel']) assert.equal(events[0][key], control.events[0][key]);
  checkIndependence(report, control);
}

if (import.meta.main) {
  verifyBodyRefresh();
  verifyPartial();
  console.log('Verified cancellation after headers, completion after one byte and retrieval of the missing eight blocks.');
}
