// Check each new report and reject reuse of payment or branch identities.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { verifyInclusionTrial } from './check-payment-status.mjs';
import { verifyBranchRuns } from './verify-payment-branch.mjs';
import {
  verifyDelayedReorg, verifyIndexedReorg, verifyPayerReorg, verifyReconfirmedReorg, verifyRepeatReorg,
} from './verify-payer-reorg.mjs';

const verifiers = new Map([
  [10, verifyPayerReorg],
  [11, verifyReconfirmedReorg],
  [12, verifyRepeatReorg],
  [13, verifyDelayedReorg],
  [14, verifyIndexedReorg],
]);

export function verifyInclusionRuns(read, suffix = '', revision = 10) {
  const verify = verifiers.get(revision);
  assert.ok(verify, 'Unknown inclusion report revision');
  const report = read('status');
  verifyInclusionTrial(report);
  const { empty, mined, extended } = report.previousBlocks.moved;
  const ids = [...verifyBranchRuns(read, suffix), empty, mined, extended];
  for (const mode of ['proc', 'vm']) {
    const run = read('reorg-' + mode + suffix);
    const vm = mode === 'vm';
    ids.push(...verify(run, vm, 'late'));
  }
  assert.equal(new Set(ids).size, ids.length, 'Expected independent payments and block histories');
  return ids;
}

export function verifyArchive() {
  const directory = new URL('../evidence/v0.11-dev.10/', import.meta.url);
  return verifyInclusionRuns(name => JSON.parse(readFileSync(new URL(name + '.json', directory))));
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified prior confirmations, payer reorganization and independent recovery exercises.');
}
