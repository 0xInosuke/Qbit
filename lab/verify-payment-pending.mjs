// Replay the restart timings, then rule out reusing the same wallet or fork.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { verifyChangeTrial, verifySpendTrial } from './check-payment-change.mjs';
import { verifyDelayedReorg, verifyIndexedReorg, verifyPendingReorg, verifyRepeatReorg } from './verify-payer-reorg.mjs';
import { verifyInclusionRuns } from './verify-payment-inclusion.mjs';

export function verifyPendingRuns(read, suffix = '') {
  const ids = [
    ...verifyInclusionRuns(read, suffix, 11),
    ...verifyChangeTrial(read('payment-change')),
    ...verifyPendingReorg(read('pending-proc' + suffix), false),
    ...verifyPendingReorg(read('pending-vm' + suffix), true),
  ];
  assert.equal(new Set(ids).size, ids.length, 'Expected independent test payments and branches');
  return ids;
}

function verifyRecoveryTimings(read, suffix, revision, scenarios, verify) {
  const ids = [
    ...verifyInclusionRuns(read, suffix, revision),
    ...verifySpendTrial(read('payment-change')),
  ];
  for (const mode of ['proc', 'vm']) {
    for (const scenario of scenarios) {
      const run = read(scenario + '-' + mode + suffix);
      ids.push(...verify(run, mode === 'vm', scenario));
    }
  }
  assert.equal(new Set(ids).size, ids.length, 'Expected independent test payments and branches');
  return ids;
}

export function verifyRepeatRuns(read, suffix = '') {
  return verifyRecoveryTimings(read, suffix, 12, ['pending', 'repeat'], verifyRepeatReorg);
}

export function verifyDelayedRuns(read, suffix = '') {
  return verifyRecoveryTimings(read, suffix, 13, ['pending', 'repeat', 'delayed'], verifyDelayedReorg);
}

export function verifyIndexedRuns(read, suffix = '') {
  return verifyRecoveryTimings(read, suffix, 14, ['pending', 'repeat', 'delayed'], verifyIndexedReorg);
}

export function verifyIndexedArchive() {
  const directory = new URL('../evidence/v0.11-dev.14/', import.meta.url);
  return verifyIndexedRuns(name => JSON.parse(readFileSync(new URL(name + '.json', directory))));
}

export function verifyDelayedArchive() {
  const directory = new URL('../evidence/v0.11-dev.13/', import.meta.url);
  return verifyDelayedRuns(name => JSON.parse(readFileSync(new URL(name + '.json', directory))));
}

export function verifyRepeatArchive() {
  const directory = new URL('../evidence/v0.11-dev.12/', import.meta.url);
  return verifyRepeatRuns(name => JSON.parse(readFileSync(new URL(name + '.json', directory))));
}

export function verifyArchive() {
  const directory = new URL('../evidence/v0.11-dev.11/', import.meta.url);
  return verifyPendingRuns(name => JSON.parse(readFileSync(new URL(name + '.json', directory))));
}

if (import.meta.main) {
  const all = [...verifyArchive(), ...verifyRepeatArchive(), ...verifyDelayedArchive(), ...verifyIndexedArchive()];
  assert.equal(new Set(all).size, all.length, 'Expected fresh trials across revisions');
  console.log('Verified change spending and single settlement before and after payer reconnection.');
}
