import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyArchive, verifyStatusRuns } from '../lab/verify-payment-status.mjs';

const read = name => JSON.parse(readFileSync(new URL('../evidence/v0.11-dev.7/' + name + '.json', import.meta.url)));

test('archived wallet status exercises are distinct from review and P2P runs', () => {
  verifyArchive();
});

test('status evidence rejects ambiguous retries, failed read isolation and skipped rollback or conflict', () => {
  const boundaries = read('status-boundaries');
  for (const mutate of [
    r => r.originalSubmissions++, r => r.rejectedBeforeSend = false, r => r.responseBodyDiscarded = false,
    r => r.locked = false, r => r.disconnected = false, r => r.readOnlyCheckpoints--,
    r => r.tips[2] = r.tips[1], r => r.observations.splice(3, 1), r => r.observations[5].status = 'pending',
    r => r.observations[7].conflictSource = 'chain', r => r.observations[8].confirmations = 0,
    r => r.txid = boundaries.noChange.txid, r => r.feeSats++, r => r.privateData = 'unexpected',
  ]) {
    const row = read('status');
    mutate(row);
    assert.throws(() => verifyStatusRuns(row, boundaries));
  }
});
