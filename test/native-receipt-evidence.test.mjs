import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyArchive, verifyReceipts } from '../lab/verify-native-receipt.mjs';

const read = name => JSON.parse(readFileSync(new URL('../evidence/v0.11-dev.14/' + name + '.json', import.meta.url)));
const reports = [read('browser'), read('http')];

function reject(...changes) {
  for (const change of changes) {
    const pair = structuredClone(reports);
    change(...pair);
    assert.throws(() => verifyReceipts(...pair), String(change));
  }
}

test('the explorer trials use independent payments, signed bytes and branch tips', () => {
  const ids = verifyArchive();
  assert.equal(ids.length, 12);
  assert.equal(new Set(ids).size, 12);
  assert.deepEqual(ids, verifyReceipts(...reports));
  reject(
    (page, http) => http.txid = page.txid,
    (page, http) => http.signedDigest = page.signedDigest,
    (page, http) => http.events[2].tip = page.events[0].tip,
    page => page.events[0].tip = page.binarySha256,
    page => page.events[2].tip = page.events[0].tip,
    page => page.txid = '0'.repeat(64),
    (_, http) => http.signedDigest = 'malformed',
  );
});

test('both trials require a pinned offline daemon, valid metadata and clean shutdown', () => {
  for (const index of [0, 1]) {
    reject(
      (...pair) => pair[index].binarySha256 = 'a'.repeat(64),
      (...pair) => pair[index].network = 'unverified',
      (...pair) => pair[index].result = 'failed',
      (...pair) => pair[index].node = 'v23.0.0',
      (...pair) => pair[index].completedUTC = '2026-02-30T00:00:00.000Z',
      (...pair) => pair[index].level4 = false,
      (...pair) => pair[index].cleanShutdown = false,
      (...pair) => pair[index].unexpected = true,
    );
  }
});

test('the same browser document follows the selected output across both layouts and a stale read', () => {
  reject(
    page => page.documents++,
    page => page.scriptErrors++,
    page => page.blocked++,
    page => page.viewports.pop(),
    page => page.chromium = '',
    page => page.vout++,
    page => page.amountSats--,
    page => page.pauseHeldMs = 3000,
    page => page.staleMarked = false,
    page => page.duplicateIndexRejected = false,
    page => page.addressCredits++,
  );
});

test('each ordered checkpoint ties the confirmation to its active block and clears it on rollback', () => {
  reject(
    page => page.events.reverse(),
    page => page.events[2].confirmations++,
    page => page.events[3].blockHash = page.events[1].tip,
    (_, http) => http.events.pop(),
    (_, http) => http.events[1].height++,
    (_, http) => http.events[2].txBlock = http.events[1].tip,
    (_, http) => http.events[3].orphanAbsent = false,
  );
});

test('the HTTP reader records one address credit and only permitted observations', () => {
  reject(
    (_, http) => http.events[2].balanceSats = 700_000_000,
    (_, http) => http.events[3].pendingSats++,
    (_, http) => http.events[3].txCount++,
    (_, http) => http.methods.push('unexpected'),
    (_, http) => http.automatic.minedAt++,
    (_, http) => http.unchangedPoolAndTip = false,
    (_, http) => http.staleMarked = false,
  );
});
