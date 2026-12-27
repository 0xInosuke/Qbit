import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyChangeTrial } from '../lab/check-payment-change.mjs';
import { verifyArchive, verifyPendingRuns } from '../lab/verify-payment-pending.mjs';

const directory = new URL('../evidence/v0.11-dev.11/', import.meta.url);
const load = name => JSON.parse(readFileSync(new URL(name + '.json', directory)));

test('the offline change history includes the rollback, replacement and both child states', () => {
  const original = load('payment-change');
  assert.equal(verifyChangeTrial(original).length, 7);
  for (const alter of [
    rows => rows.splice(2, 1),
    rows => rows[2].payer.spendableSats++,
    rows => rows[2].previousBlock.active = true,
    rows => rows[3].blockHash = original.original,
    rows => rows[4].pool = [],
    rows => rows[4].changeOutput.unspentOnChainSats = 0,
    rows => rows[4].changeOutput.unspentWithPoolSats = original.changeSats,
    rows => rows[5].confirmedDebitSats += original.childAmountSats,
    rows => rows[5].changeOutput.status = 'confirmed',
  ]) {
    const copy = structuredClone(original);
    alter(copy.observations);
    assert.throws(() => verifyChangeTrial(copy), String(alter));
  }
});

test('historical late recovery does not count as a current control run', () => {
  verifyArchive();
  const old = JSON.parse(readFileSync(new URL('../v0.11-dev.10/reorg-proc.json', directory)));
  assert.throws(() => verifyPendingRuns(name => name === 'reorg-proc' ? old : load(name)));
});

test('independent recovery exercises may not share a payment input', () => {
  const trial = load('payment-change');
  trial.inputTxid = load('pending-vm').events.find(row => row.event === 'resume-pending').input;
  verifyChangeTrial(trial);
  assert.throws(() => verifyPendingRuns(name => name === 'payment-change' ? trial : load(name)), /independent/);
});
