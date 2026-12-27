// Check independent wallet, browser and private peer exercises. The peer
// daemons use a different build and never handle the wallet review command.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { verifyReceiptTrial } from './check-payment-receipt.mjs';
import { verifyArchive as verifyBrowserArchive, verifyReceipts } from './verify-native-receipt.mjs';
import { verifyIndexedArchive, verifyIndexedRuns } from './verify-payment-pending.mjs';

const directory = new URL('../evidence/v0.11-dev.15/', import.meta.url);
const archived = name => JSON.parse(readFileSync(new URL(name + '.json', directory)));

export function verifyReceiptRuns(read, suffix = '') {
  const ids = [
    ...verifyReceiptTrial(read('receipt')),
    ...verifyReceipts(read('browser'), read('http')),
    ...verifyIndexedRuns(read, suffix),
  ];
  assert.equal(new Set(ids).size, ids.length, 'Expected independent payment exercises');
  return ids;
}

export function verifyArchive() {
  const previous = [...verifyBrowserArchive(), ...verifyIndexedArchive()];
  const current = verifyReceiptRuns(archived);
  assert.equal(new Set([...previous, ...current]).size, previous.length + current.length,
    'Expected fresh payments and blocks since the previous release');
  return current;
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified locked wallet receipts, browser observations and separate private peer exercises.');
}
