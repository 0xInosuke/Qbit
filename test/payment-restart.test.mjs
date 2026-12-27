import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyRestart } from '../lab/check-payment-restart.mjs';

const manifest = new URL('../evidence/v0.11-dev.6/build.json', import.meta.url);
const { binarySha256 } = JSON.parse(readFileSync(manifest));
const id = n => String(n).padStart(64, '0');

// Synthetic witnesses model the report format. The live harness must separately
// prove reacceptance before explicitly loading the receiving wallet.
const pending = {
  status: 'pending', confirmations: 0, height: 102, poolSize: 1,
  payerSats: 2_999_994_374, receiverSats: 7_000_000_000, reserve: 14,
  reconciliation: {
    inputCount: 2, unspentOnChain: 2, unspentWithPool: 0,
    confirmedDebitSats: 0, pendingDebitSats: 7_000_005_626,
  },
};
const confirmed = {
  status: 'confirmed', confirmations: 1, height: 103, poolSize: 0,
  payerSats: 2_999_994_374, receiverSats: 7_000_000_000, reserve: 14,
  reconciliation: {
    inputCount: 2, unspentOnChain: 0, unspentWithPool: 0,
    confirmedDebitSats: 7_000_005_626, pendingDebitSats: 0,
  },
};
const sample = {
  result: 'pass', node: 'v24.22.3', completedUTC: '2026-12-22T18:00:00.000Z', binarySha256,
  txid: id(1), wtxid: id(2), inputs: [id(3), id(4)],
  amountSats: 7_000_000_000, feeSats: 5626, changeSats: 2_999_994_374, vsize: 2813, submissions: 1,
  checkpoints: [
    { height: 102, tip: id(5), utxoHash: id(6) },
    { height: 103, tip: id(7), utxoHash: id(8) },
  ],
  beforeCrash: pending, reaccepted: structuredClone(pending),
  mined: confirmed, restarted: structuredClone(confirmed),
  signal: 'SIGKILL', interruptions: 2, dumpAbsent: true, emptyStartups: 2,
  unloadedRefusals: 2, identicalBytes: true, readOnlyChecks: 4, locked: true,
  disconnected: true, level4: true, cleanShutdown: true,
};

test('default restart evidence requires exactly one pending debit and one matching confirmation', () => {
  verifyRestart(sample);
  for (const key of ['beforeCrash', 'reaccepted', 'mined', 'restarted']) {
    for (const mutate of [
      row => { row.confirmations++; },
      row => { row.status = 'inactive'; },
      row => { row.poolSize++; },
      row => { row.reserve--; },
      row => { row.payerSats--; row.receiverSats++; },
      row => { row.reconciliation.inputCount--; },
      row => { row.reconciliation.unspentOnChain++; },
      row => { row.reconciliation.unspentWithPool++; },
      row => { row.reconciliation.confirmedDebitSats += 7_000_005_626; },
      row => { row.reconciliation.pendingDebitSats += 7_000_005_626; },
    ]) {
      const modified = structuredClone(sample);
      mutate(modified[key]);
      assert.throws(() => verifyRestart(modified));
    }
  }
});

test('restart evidence binds both ledger checkpoints, daemon build, wallet refusal and crash conditions', () => {
  for (const [key, value] of Object.entries(sample)) {
    const missing = { ...sample };
    delete missing[key];
    assert.throws(() => verifyRestart(missing));
    if (value === true) assert.throws(() => verifyRestart({ ...sample, [key]: false }));
  }
  for (const change of [
    { binarySha256: id(9) }, { node: 'v22.0.0' }, { completedUTC: 'unknown' },
    { inputs: [id(3)] }, { inputs: [id(3), id(3)] }, { txid: id(2) },
    { checkpoints: [sample.checkpoints[0], sample.checkpoints[0]] },
    { checkpoints: sample.checkpoints.toReversed() },
    { signal: 'SIGTERM' }, { interruptions: 1 }, { submissions: 2 },
    { emptyStartups: 1 }, { unloadedRefusals: 0 }, { readOnlyChecks: 3 },
    { feeSats: 5625 }, { changeSats: 2_999_994_375 }, { hex: 'unexpected' },
  ]) assert.throws(() => verifyRestart({ ...sample, ...change }));
});

test('archived recovery checks require distinct payments and all ten paired status reads', async () => {
  const { verifyRecoveryRuns, verifyArchive } = await import('../lab/verify-payment-restart.mjs');
  const load = name => JSON.parse(readFileSync(new URL('../evidence/v0.11-dev.8/' + name + '.json', import.meta.url)));
  verifyArchive();
  const restart = load('restart');
  const inactive = load('inactive');
  const boundaries = load('status-boundaries');
  for (const mutate of [
    row => delete row.reconciliations, row => row.reconciliations.pop(),
    row => row.reconciliations[0] = {}, row => row.reconciliations[1].pendingDebitSats++,
    row => row.reconciliations[3].confirmedDebitSats++, row => row.reconciliations[5].unspentWithPool--,
    row => row.reconciliations[7].pendingDebitSats++, row => row.reconciliations[8].confirmedDebitSats++,
    row => row.txid = restart.txid, row => row.inputTxid = inactive.inputTxid,
  ]) {
    const row = load('status');
    mutate(row);
    assert.throws(() => verifyRecoveryRuns(restart, inactive, row, boundaries));
  }
});
