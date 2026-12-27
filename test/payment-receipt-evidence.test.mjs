import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyReceiptTrial } from '../lab/check-payment-receipt.mjs';

const file = new URL('../evidence/v0.11-dev.15/receipt.json', import.meta.url);
const trial = JSON.parse(readFileSync(file));

function reject(...changes) {
  for (const change of changes) {
    const copy = structuredClone(trial);
    change(copy, copy.observations);
    assert.throws(() => verifyReceiptTrial(copy), String(change));
  }
}

test('the locked wallet trial records one payment across five distinct chain tips', () => {
  const { inputTxid, txid, signedDigest, address, replacement, observations } = trial;
  const ids = verifyReceiptTrial(trial);
  assert.equal(ids.length, 10);
  assert.deepEqual(new Set(ids), new Set([
    inputTxid, txid, signedDigest, address, replacement, ...observations.map(row => row.tip),
  ]));
  assert.deepEqual(observations.map(row => row.height), [101, 102, 103, 104, 105]);
  assert.deepEqual(observations.map(row => row.confirmations), [0, 1, 0, 1, 2]);
  reject(
    report => report.inputTxid = report.txid,
    report => report.signedDigest = report.inputTxid,
    report => report.replacement = report.original,
    (_, rows) => rows[4].tip = rows[2].tip,
    (_, rows) => rows.pop(),
    (_, rows) => rows.reverse(),
  );
});

test('each explorer link identifies the reviewed recipient output and exact amount', () => {
  const otherAddress = trial.address.slice(0, -1) + (trial.address.endsWith('q') ? 'p' : 'q');
  for (const { receipt } of trial.observations) {
    assert.equal(receipt.fragment, '#q=' + trial.txid + '&vout=0');
  }
  reject(
    (_, rows) => rows[0].receipt.address = otherAddress,
    (_, rows) => rows[1].receipt.sats++,
    (report, rows) => rows[2].receipt.fragment = '#q=' + report.inputTxid + '&vout=0',
    (_, rows) => rows[3].receipt.fragment += '&vout=1',
    (report, rows) => rows[4].receipt = {
      ...rows[4].receipt, vout: 1, sats: report.changeSats, fragment: '#q=' + report.txid + '&vout=1',
    },
  );
});

test('rollback clears the detached block and later depth refers to the new inclusion', () => {
  reject(
    (report, rows) => rows[1].blockHash = report.replacement,
    (_, rows) => rows[2].status = 'confirmed',
    (report, rows) => rows[2].blockHash = report.original,
    (_, rows) => rows[2].blockHeight = 102,
    (_, rows) => rows[2].confirmations++,
    (_, rows) => rows[2].pool = [],
    (report, rows) => rows[3].blockHash = report.original,
    (_, rows) => rows[4].blockHash = rows[4].tip,
    (_, rows) => rows[4].blockHeight = 105,
    (_, rows) => rows[4].confirmations--,
  );
});

test('the persistent HTTP index agrees with each fresh wallet query on the active branch', () => {
  reject(
    (_, rows) => rows[0].explorer.txCount++,
    (_, rows) => rows[1].explorer.balanceSats--,
    (report, rows) => rows[2].explorer.blockHash = report.original,
    (_, rows) => rows[2].explorer.pendingSats = 0,
    (_, rows) => rows[2].previous = 'unchanged',
    (_, rows) => rows[3].previous = 'disconnected',
    (_, rows) => rows[4].explorer.tip = rows[3].tip,
  );
});

test('the fee and payment contribute one debit in exactly one view at each height', () => {
  reject(
    report => report.amountSats--,
    report => report.feeSats++,
    report => report.changeSats++,
    (report, rows) => rows[0].pendingDebitSats = report.amountSats,
    (_, rows) => rows[1].pendingDebitSats = rows[1].confirmedDebitSats,
    (_, rows) => rows[2].confirmedDebitSats = rows[1].confirmedDebitSats,
    (report, rows) => rows[3].pool = [report.txid],
    (_, rows) => rows[4].confirmedDebitSats *= 2,
  );
});

test('each mismatched payment field requires a refusal with no output or state change', () => {
  assert.deepEqual(trial.rejected.map(row => row.field).sort(), ['address', 'sats', 'txid', 'vout']);
  reject(
    report => report.rejected.pop(),
    report => report.rejected[1].field = report.rejected[0].field,
  );
  for (const index of trial.rejected.keys()) {
    reject(
      report => report.rejected[index].refused = false,
      report => report.rejected[index].emptyOutput = false,
      report => report.rejected[index].unchangedOnRead = false,
    );
  }
});

test('the trial requires the pinned disconnected daemon and excludes private wallet data', () => {
  reject(
    report => report.binarySha256 = 'a'.repeat(64),
    report => report.locked = false,
    report => report.disconnected = false,
    report => report.unchangedOnRead = false,
    report => report.level4 = false,
    report => report.cleanShutdown = false,
    report => report.datadir = 'unexpected',
    (_, rows) => rows[1].receipt.review_id = 'unexpected',
    (_, rows) => rows[3].txinwitness = [],
  );
});
