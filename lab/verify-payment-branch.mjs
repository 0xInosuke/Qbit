// Verify distinct private runs from the repository or an extracted check set.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { verifyBranch } from './check-payment-branch.mjs';
import { verifyFreshMesh } from './verify-freshness.mjs';
import { verifyHistoricalPayerOffline } from './verify-payer-offline.mjs';
import { verifyRecoveryRuns } from './verify-payment-restart.mjs';
import { verifyTrials } from './verify-payment.mjs';

const load = path => JSON.parse(readFileSync(new URL('../evidence/' + path + '.json', import.meta.url)));
const daemon = load('v0.11-dev.6/build').binarySha256;

export function verifyBranchRuns(read, suffix = '') {
  const status = read('status');
  assert.ok(Array.isArray(status.comparisons));
  const ids = [
    ...verifyBranch(read('branch')),
    ...verifyRecoveryRuns(read('restart'), read('inactive'), status, read('status-boundaries')),
    ...verifyTrials(read('payment'), read('boundaries'), read('guard'), daemon),
  ];
  for (const mode of ['proc', 'vm']) {
    ids.push(...verifyHistoricalPayerOffline(read('payer-' + mode + suffix), mode === 'vm'));
    ids.push(...verifyFreshMesh(read(mode + suffix), mode === 'vm'));
  }
  assert.equal(new Set(ids).size, ids.length, 'Expected independent test data');
  return ids;
}

export function verifyArchive() {
  return verifyBranchRuns(name => load('v0.11-dev.9/' + name));
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified competing payments, offline payer recovery and separate native P2P runs.');
}
