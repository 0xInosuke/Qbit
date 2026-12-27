import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyChangeTrial, verifySpendTrial } from '../lab/check-payment-change.mjs';

function load(revision = 12) {
  const path = '../evidence/v0.11-dev.' + revision + '/payment-change.json';
  return JSON.parse(readFileSync(new URL(path, import.meta.url)));
}

function rejects(mutations) {
  for (const mutate of mutations) {
    const report = load();
    mutate(report.changeSpends, report);
    assert.throws(() => verifySpendTrial(report), String(mutate));
    assert.throws(() => verifyChangeTrial(report), String(mutate));
  }
}

test('the original change trial remains readable without receiving credit for spender checks', () => {
  const previous = load(11);
  assert.equal(verifyChangeTrial(previous).length, 7);
  assert.throws(() => verifySpendTrial(previous), /Missing change spend observations/);
  const report = load();
  const ids = verifySpendTrial(report);
  assert.equal(ids.length, 7);
  assert.deepEqual(ids, verifyChangeTrial(report));
  delete report.changeSpends;
  assert.throws(() => verifySpendTrial(report), /Missing change spend observations/);
});

test('the same child must spend the verified change before and after confirmation', () => {
  rejects([
    rows => rows.pop(),
    rows => rows.reverse(),
    (rows, report) => rows[0].tip = report.original,
    (rows, report) => rows[0].changeSpend.txid = report.txid,
    (rows, report) => rows[0].changeSpend.blockHash = report.final,
    rows => rows[0].changeSpend.status = 'confirmed',
    rows => rows[0].changeSpend.confirmations++,
    rows => rows[1].changeSpend.blockHash = rows[0].tip,
    rows => rows[1].changeSpend.confirmations++,
    rows => rows[1].changeSpend.inputCount++,
    rows => rows[1].changeSpend.amountSats++,
    rows => rows[1].changeSpend.feeSats++,
    rows => rows[1].changeSpend.changeSats--,
    (rows, report) => report.observations[4].pool = [],
  ]);
});

test('each incorrect child must be refused with no output or observable state change', () => {
  for (const index of [0, 1]) {
    rejects([
      rows => delete rows[index].rejected,
      (rows, report) => rows[index].rejected.txid = report.childTxid,
      rows => rows[index].rejected.refused = false,
      rows => rows[index].rejected.emptyOutput = false,
      rows => rows[index].rejected.unchangedOnRead = false,
      rows => rows[index].rejected.extra = true,
    ]);
  }
});
