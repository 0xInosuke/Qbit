import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyStatusBoundaries } from '../lab/check-status-boundaries.mjs';

const archived = path => JSON.parse(readFileSync(new URL('../evidence/' + path, import.meta.url)));
const id = n => String(n).padStart(64, '0');

// Synthetic identifiers keep these tests independent of live regtest transactions.
const sample = {
  result: 'pass', node: 'v24.22.3', completedUTC: '2026-12-22T18:00:00.000Z',
  binarySha256: archived('v0.11-dev.6/build.json').binarySha256,
  legacySha256: archived('v0.8/stability.json').daemon_sha256,
  payerNameLength: 64,
  noChange: {
    inputs: [id(1)], txid: id(2), blockHash: id(3),
    amountSats: 4_999_956_228, feeSats: 43_772, changeSats: 0, vsize: 1412, rate: 30,
    observations: [['pending', 103, 0], ['confirmed', 104, 1], ['confirmed', 105, 2]],
  },
  twoInput: {
    inputs: [id(4), id(5)], txid: id(6), blockHash: id(7),
    amountSats: 7_000_000_000, feeSats: 5626, changeSats: 2_999_994_374, vsize: 2813, rate: 2,
    observations: [['pending', 104, 0], ['confirmed', 105, 1]],
  },
  payerSats: 2_999_994_374, receiverSats: 11_999_956_228, reserves: [15, 15, 14],
  unlockedRefused: true, receiverRefused: true, legacyRefused: true, unchangedOnRead: true,
  locked: true, disconnected: true, level4: true, cleanShutdown: true,
};

test('status evidence preserves the actual no-change fee and two-input debit across confirmations', () => {
  verifyStatusBoundaries(sample);
  for (const change of [
    r => { r.noChange.feeSats = r.noChange.vsize * r.noChange.rate; },
    r => { r.noChange.changeSats++; },
    r => { r.noChange.observations.pop(); },
    r => { r.twoInput.observations[0][0] = 'unknown'; },
    r => { r.twoInput.observations[1][2]++; },
    r => { r.twoInput.inputs.pop(); },
    r => { r.twoInput.inputs[1] = r.noChange.inputs[0]; },
    r => { r.twoInput.txid = r.noChange.txid; },
    r => { r.twoInput.blockHash = r.noChange.blockHash; },
    r => { r.twoInput.changeSats--; },
    r => { r.payerSats++; r.receiverSats--; },
    r => { r.reserves[1]--; },
  ]) {
    const modified = structuredClone(sample);
    change(modified);
    assert.throws(() => verifyStatusBoundaries(modified));
  }
});

test('status evidence requires refused lookups, separate daemon profiles and read-only checks', () => {
  for (const [key, value] of Object.entries(sample)) {
    const incomplete = { ...sample };
    delete incomplete[key];
    assert.throws(() => verifyStatusBoundaries(incomplete));
    if (value === true) assert.throws(() => verifyStatusBoundaries({ ...sample, [key]: false }));
  }
  for (const extra of [
    { legacySha256: id(8) }, { binarySha256: id(9) }, { payerNameLength: 48 }, { unexpected: 'data' },
  ]) assert.throws(() => verifyStatusBoundaries({ ...sample, ...extra }));
});
