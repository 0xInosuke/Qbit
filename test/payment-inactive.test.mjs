import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyInactive } from '../lab/check-payment-inactive.mjs';

const manifest = new URL('../evidence/v0.11-dev.6/build.json', import.meta.url);
const { binarySha256 } = JSON.parse(readFileSync(manifest));
const id = n => String(n).padStart(64, '0');
const pending = {
  status: 'pending', height: 101, confirmations: 0, poolSize: 1,
  payerSpendableSats: 0, payerPendingSats: 4_749_997_090,
  receiverSpendableSats: 0, receiverPendingSats: 250_000_000,
  reconciliation: {
    inputCount: 1, unspentOnChain: 1, unspentWithPool: 0,
    confirmedDebitSats: 0, pendingDebitSats: 250_002_910,
  },
};
const inactive = {
  status: 'inactive', height: 101, confirmations: 0, poolSize: 0,
  payerSpendableSats: 0, payerPendingSats: 0, receiverSpendableSats: 0, receiverPendingSats: 0,
  reconciliation: {
    inputCount: 1, unspentOnChain: 1, unspentWithPool: 1,
    confirmedDebitSats: 0, pendingDebitSats: 0,
  },
};
const confirmed = {
  status: 'confirmed', height: 102, confirmations: 1, poolSize: 0,
  payerSpendableSats: 4_749_997_090, payerPendingSats: 0,
  receiverSpendableSats: 250_000_000, receiverPendingSats: 0,
  reconciliation: {
    inputCount: 1, unspentOnChain: 0, unspentWithPool: 0,
    confirmedDebitSats: 250_002_910, pendingDebitSats: 0,
  },
};

// No live transaction or wallet is needed to check evidence mutations.
const sample = {
  result: 'pass', node: 'v24.22.3', completedUTC: '2026-12-22T18:00:00.000Z', binarySha256,
  inputTxid: id(1), txid: id(2), wtxid: id(3),
  inputSats: 5_000_000_000, amountSats: 250_000_000, feeSats: 2910, changeSats: 4_749_997_090,
  funded: { height: 101, tip: id(4), utxoHash: id(5) },
  mined: { height: 102, tip: id(6), utxoHash: id(7) },
  observations: {
    beforeCrash: pending, walletOnly: inactive, reentered: structuredClone(pending),
    imported: confirmed, restarted: structuredClone(confirmed),
  },
  signal: 'SIGKILL', restarts: 2, dumpAbsentAtBothInterruptions: true,
  walletBroadcastOnRestart: false, approvals: 1, identicalBytes: true,
  walletFreeMiner: true, matchedLedgers: true, disconnected: true, level4: true,
  payerReserve: [15, 14], receiverReserve: 15, lockedOnRead: true,
  unchangedOnRead: true, cleanShutdown: true,
};

test('inactive evidence preserves a wallet-only spend, exact re-entry and durable confirmation', () => {
  assert.deepEqual(verifyInactive(sample), [1, 2, 3, 4, 5, 6, 7].map(id));
  for (const key of Object.keys(sample.observations)) {
    const report = structuredClone(sample);
    const observation = report.observations[key];
    for (const field of ['status', 'height', 'confirmations', 'poolSize', 'payerSpendableSats',
      'payerPendingSats', 'receiverSpendableSats', 'receiverPendingSats']) {
      const original = observation[field];
      observation[field] = field === 'status' ? 'unknown' : original + 1;
      assert.throws(() => verifyInactive(report));
      observation[field] = original;
    }
    for (const field of Object.keys(observation.reconciliation)) {
      observation.reconciliation[field]++;
      assert.throws(() => verifyInactive(report));
      observation.reconciliation[field]--;
    }
    delete report.observations[key];
    assert.throws(() => verifyInactive(report));
  }
});

test('inactive evidence rejects reused identifiers, repeat approval and incomplete crash controls', () => {
  for (const mutate of [
    r => { r.binarySha256 = id(8); },
    r => { r.wtxid = r.txid; },
    r => { r.inputTxid = r.mined.tip; },
    r => { r.mined.utxoHash = r.funded.utxoHash; },
    r => { r.mined.height--; },
    r => { r.signal = 'SIGTERM'; },
    r => { r.restarts--; },
    r => { r.approvals++; },
    r => { r.feeSats--; r.changeSats++; },
    r => { r.payerReserve[1]--; },
    r => { r.receiverReserve--; },
    r => { r.observations.walletOnly.retry = true; },
    r => { r.unexpected = 'data'; },
  ]) {
    const changed = structuredClone(sample);
    mutate(changed);
    assert.throws(() => verifyInactive(changed));
  }
  for (const [key, value] of Object.entries(sample)) {
    const incomplete = { ...sample };
    delete incomplete[key];
    assert.throws(() => verifyInactive(incomplete));
    if (typeof value === 'boolean') assert.throws(() => verifyInactive({ ...sample, [key]: !value }));
  }
});
