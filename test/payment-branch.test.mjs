import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyBranch } from '../lab/check-payment-branch.mjs';

const { binarySha256 } = JSON.parse(readFileSync(new URL('../evidence/v0.11-dev.6/build.json', import.meta.url)));
const id = n => n.toString(16).padStart(64, '0');
const initial = {
  tip: id(8), height: 102, activeTxid: id(2), poolSize: 0, originalDepth: 1, rivalDepth: -1,
  payerSats: 4_749_997_090, receiverSats: 250_000_000, confirmedDebitSats: 250_002_910, pendingDebitSats: 0,
};
const final = {
  tip: id(12), height: 103, activeTxid: id(4), poolSize: 0, originalDepth: -2, rivalDepth: 2,
  payerSats: 4_649_997_090, receiverSats: 350_000_000, confirmedDebitSats: 350_002_910, pendingDebitSats: 0,
};

// A synthetic report keeps mutation tests independent of the live harness.
const sample = {
  result: 'pass', node: 'v24.22.3', completedUTC: '2026-12-22T19:00:00.000Z', binarySha256,
  inputTxid: id(1), inputSats: 5_000_000_000, feeSats: 2910,
  original: { txid: id(2), wtxid: id(3), amountSats: 250_000_000, changeSats: 4_749_997_090 },
  rival: { txid: id(4), wtxid: id(5), amountSats: 350_000_000, changeSats: 4_649_997_090 },
  funded: { tip: id(6), utxoHash: id(7), height: 101, work: 204 },
  first: { tip: id(8), utxoHash: id(9), height: 102, work: 206 },
  second: { tip: id(10), utxoHash: id(11), height: 102, work: 206 },
  extended: { tip: id(12), utxoHash: id(13), height: 103, work: 208 },
  observations: { original: initial, equalWork: { ...initial }, higherWork: final, restarted: { ...final } },
  signal: 'SIGKILL', interruptions: 2, dumpAbsent: true, walletBroadcastOnRestart: false,
  approvals: 2, payerResubmissions: 0, minedWhilePayerDown: true, walletFreeMiners: 2,
  comparisons: 8, lockedOnRead: true, unchangedOnRead: true, allLedgersMatched: true,
  disconnected: true, level4: true, cleanShutdown: true,
};

function rejectMutation(mutate) {
  const report = structuredClone(sample);
  mutate(report);
  assert.throws(() => verifyBranch(report));
}

test('offline payer evidence keeps the first winner on a tie and only the new debit after a reorg', () => {
  assert.deepEqual(verifyBranch(sample), Array.from({ length: 13 }, (_, i) => id(i + 1)));
  for (const [name, view] of Object.entries(sample.observations)) {
    rejectMutation(r => delete r.observations[name]);
    for (const [field, value] of Object.entries(view)) {
      rejectMutation(r => r.observations[name][field] = typeof value === 'string' ? id(15) : value + 1);
    }
  }
  rejectMutation(r => r.observations.equalWork = final);
  rejectMutation(r => r.observations.restarted = initial);
  rejectMutation(r => r.observations.higherWork.confirmedDebitSats += initial.confirmedDebitSats);
});

test('offline payer evidence requires two distinct equal-work branches and a strictly heavier extension', () => {
  for (const mutate of [
    r => r.inputTxid = r.original.txid, r => r.rival.wtxid = r.original.wtxid,
    r => r.rival.amountSats++, r => r.original.changeSats++, r => r.feeSats++,
    r => r.first.work--, r => r.second.work++, r => r.extended.work = r.second.work,
    r => r.second.tip = r.first.tip, r => r.second.utxoHash = r.first.utxoHash,
    r => r.extended.utxoHash = r.second.utxoHash, r => r.second.height--,
    r => r.funded.tip = 'invalid', r => r.binarySha256 = id(14),
  ]) rejectMutation(mutate);
});

test('offline payer evidence rejects resubmission, skipped observations or missing isolation controls', () => {
  for (const [key, value] of Object.entries(sample)) {
    rejectMutation(r => delete r[key]);
    if (typeof value === 'boolean') rejectMutation(r => r[key] = !value);
  }
  for (const mutate of [
    r => r.approvals++, r => r.payerResubmissions++, r => r.walletFreeMiners--,
    r => r.signal = 'SIGTERM', r => r.interruptions--, r => r.comparisons--,
    r => r.unexpected = 'unrecognized data',
  ]) rejectMutation(mutate);
});
