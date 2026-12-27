// Recheck saved observations without a node, RPC access or private material.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { verifyInactive } from './check-payment-inactive.mjs';
import { verifyRestart } from './check-payment-restart.mjs';
import { verifyFreshMesh } from './verify-freshness.mjs';
import { verifyStatusRuns } from './verify-payment-status.mjs';
import { verifyTrials } from './verify-payment.mjs';

const load = path => JSON.parse(readFileSync(new URL('../evidence/' + path + '.json', import.meta.url)));
const read = name => load('v0.11-dev.8/' + name);

export function verifyRecoveryRuns(restart, inactive, status, boundaries) {
  assert.ok(Array.isArray(status.reconciliations));
  const ids = [
    ...verifyRestart(restart), ...verifyInactive(inactive), ...verifyStatusRuns(status, boundaries),
  ];
  assert.equal(new Set(ids).size, ids.length);
  return ids;
}

export function verifyArchive() {
  const ids = verifyRecoveryRuns(read('restart'), read('inactive'), read('status'), read('status-boundaries'));
  const daemon = load('v0.11-dev.6/build').binarySha256;
  ids.push(...verifyTrials(read('payment'), read('boundaries'), read('guard'), daemon));
  for (const mode of ['proc', 'vm']) ids.push(...verifyFreshMesh(read(mode), mode === 'vm'));
  assert.equal(new Set(ids).size, ids.length);
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified restart, inactive payment, input reconciliation, review and isolated network reports.');
}
