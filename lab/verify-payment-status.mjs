// Replay saved reports without contacting a running wallet or starting a node.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { verifyStatusTrial } from './check-payment-status.mjs';
import { verifyStatusBoundaries } from './check-status-boundaries.mjs';
import { verifyTrials } from './verify-payment.mjs';
import { verifyFreshMesh } from './verify-freshness.mjs';

const load = file => JSON.parse(readFileSync(new URL('../evidence/' + file + '.json', import.meta.url)));
const read = name => load('v0.11-dev.7/' + name);

export function verifyStatusRuns(status, boundaries) {
  verifyStatusTrial(status);
  verifyStatusBoundaries(boundaries);
  const ids = [status.inputTxid, status.txid, status.rivalTxid, ...status.tips];
  for (const item of [boundaries.noChange, boundaries.twoInput]) {
    ids.push(...item.inputs, item.txid, item.blockHash);
  }
  assert.equal(new Set(ids).size, ids.length);
  return ids;
}

export function verifyArchive() {
  const ids = verifyStatusRuns(read('status'), read('status-boundaries'));
  const daemon = load('v0.11-dev.6/build').binarySha256;
  ids.push(...verifyTrials(read('payment'), read('boundaries'), read('guard'), daemon));
  for (const mode of ['proc', 'vm']) ids.push(...verifyFreshMesh(read(mode), mode === 'vm'));
  assert.equal(new Set(ids).size, ids.length);
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified payment status, direct conflicts, review controls and separate private mesh trials.');
}
