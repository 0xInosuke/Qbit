// Verify normal recovery and the deliberately missing reply independently.
// No successful restart or final balance is inferred for the departed payer.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { verifyPayerOffline } from './verify-payer-offline.mjs';
import { verifyExitReorg } from './verify-payer-reorg.mjs';
import { verifyDisconnectedRuns } from './verify-payer-resume.mjs';
import { verifyArchive as previous } from './verify-reorg-recovery.mjs';

const directory = new URL('../evidence/v0.11-dev.18/', import.meta.url);

export function verifyExitTrials(read, suffix = '') {
  const ids = verifyDisconnectedRuns(read);
  for (const mode of ['proc', 'vm']) {
    const vm = mode === 'vm';
    const run = name => read(name + '-' + mode + suffix);
    ids.push(...verifyPayerOffline(run('payer'), vm));
    for (const timing of ['pending', 'late', 'exit', 'repeat', 'delayed']) {
      ids.push(...verifyExitReorg(run(timing), vm, timing));
    }
  }
  assert.equal(new Set(ids).size, ids.length, 'Expected independent exit and recovery trials');
  return ids;
}

export function verifyArchive() {
  const current = verifyExitTrials(name => JSON.parse(readFileSync(new URL(name + '.json', directory))));
  const ids = [...previous(), ...current];
  assert.equal(new Set(ids).size, ids.length, 'Expected fresh trials after dev.17');
  return current;
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified payer exit, four restart timings, first inclusion and disconnected wallet controls.');
}
