import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const directory = new URL('../evidence/v0.11-dev.22/', import.meta.url);
const bytes = name => readFileSync(new URL(name + '.json', directory));
const browser = JSON.parse(bytes('browser'));

test('the browser replay uses both receiver trials and follows the recorded request states', () => {
  assert.equal(browser.result, 'pass');
  assert.match(browser.scope, /^Offline browser replay/);
  assert.match(browser.chromium, /^\d+\.\d+\.\d+\.\d+$/);
  for (const mode of ['proc', 'vm']) {
    const input = bytes('receiver-' + mode);
    assert.equal(browser.sourceSHA256[mode], createHash('sha256').update(input).digest('hex'));
    const { events, completed_utc } = JSON.parse(input);
    assert.ok(Date.parse(completed_utc) <= Date.parse(browser.completedUTC));
    const sessions = events.filter(row => row.id === 'C' && row.viewer).map(row => row.viewer);
    assert.equal(sessions.length, 6);
    assert.deepEqual(browser.paidSequence, sessions.map(row => row.paid.status));
    assert.ok(sessions.every(row => row.unpaid.status === 'waiting'));
  }
});

test('both widths hide stale details and restore the request after rollback', () => {
  assert.deepEqual(browser.viewportWidths, [1340, 390]);
  const pages = browser.viewportWidths.length * 2 * 2; // Two requests in each of two trials.
  assert.equal(browser.liveViews, pages * 6);
  assert.equal(browser.staleViews, pages * 5);
  for (const check of ['otherRequestAlwaysWaiting', 'staleRequestHidden', 'staleCopyDisabled',
    'staleLockUnknown', 'rollbackWarningShownAndCleared']) {
    assert.equal(browser[check], true, check);
  }
  assert.equal(browser.horizontalOverflow, false);
  assert.equal(browser.scriptErrors, 0);
});
