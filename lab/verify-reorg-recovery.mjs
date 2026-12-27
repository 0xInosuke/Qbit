// Compare the two reconnection timings with the single-stop controls.
// The disconnected wallet trials use separate data and daemon profiles.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { verifyPayerOffline } from './verify-payer-offline.mjs';
import { verifyTracedReorg } from './verify-payer-reorg.mjs';
import { verifyArchive as previous, verifyDisconnectedRuns } from './verify-payer-resume.mjs';

const directory = new URL('../evidence/v0.11-dev.17/', import.meta.url);

export function verifyRecoveryTrials(read, suffix = '') {
  const ids = verifyDisconnectedRuns(read);
  for (const mode of ['proc', 'vm']) {
    const vm = mode === 'vm';
    const run = name => read(name + '-' + mode + suffix);
    ids.push(...verifyPayerOffline(run('payer'), vm));
    const timings = vm ? ['repeat', 'delayed'] : ['repeat', 'delayed', 'late', 'pending'];
    for (const timing of timings) ids.push(...verifyTracedReorg(run(timing), vm, timing));
  }
  assert.equal(new Set(ids).size, ids.length, 'Expected independent payer and fork histories');
  return ids;
}

export function verifyArchive() {
  const current = verifyRecoveryTrials(name => JSON.parse(readFileSync(new URL(name + '.json', directory))));
  const ids = [...previous(), ...current];
  assert.equal(new Set(ids).size, ids.length, 'Expected new identities after dev.16');
  return current;
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified both reorganization restarts, single-stop controls and disconnected wallet trials.');
}
