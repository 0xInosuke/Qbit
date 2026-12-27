import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyCurrentRequests } from '../lab/verify-requests.mjs';
import { verifyArchive, verifyReceiverView } from '../lab/verify-receiver-view.mjs';

test('the original request command still produces an independent trial without viewer sessions', () => {
  const file = new URL('../evidence/v0.11-dev.22/request-plain.json', import.meta.url);
  const report = JSON.parse(readFileSync(file));
  const ids = verifyCurrentRequests(report, false);
  assert.equal(report.events.length, 31);
  assert.ok(report.events.every(row => !Object.hasOwn(row, 'viewer')));
  assert.throws(() => verifyReceiverView(report, false));
  const combined = [...ids, ...verifyArchive()];
  assert.equal(new Set(combined).size, combined.length);
});
