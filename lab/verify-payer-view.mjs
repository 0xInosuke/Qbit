// Repeat the cold-return matrix with the wallet API bound to the new payer.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { verifyArchive as previous, verifyRestartMatrix } from './verify-payer-cold.mjs';
import { verifyCurrentReorg } from './verify-payer-reorg.mjs';

const directory = new URL('../evidence/v0.11-dev.21/', import.meta.url);

export function verifyViewTrials(read, suffix = '') {
  return verifyRestartMatrix(read, suffix, verifyCurrentReorg);
}

export function verifyArchive() {
  const current = verifyViewTrials(name => JSON.parse(readFileSync(new URL(name + '.json', directory))));
  const ids = [...previous(), ...current];
  assert.equal(new Set(ids).size, ids.length, 'Expected fresh trials after dev.20');
  return current;
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified payer wallet snapshots, explorer balances, recipient credits and disconnected controls.');
}
