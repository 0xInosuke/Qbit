import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { options } from '../core/payment-status.mjs';
import { encode } from '../test-support/payment-fixture.mjs';
import { funded, genesis, name, tip } from '../test-support/payment-scenario.mjs';
import { readPaymentStatus } from '../wallet/payment-status.mjs';

const refused = /^Cannot verify the payment\. Do not repeat it based on this check\.$/;
const failsClosed = error => refused.test(error.message) && !error.cause;

test('comparison requires a distinct second ID and implies input reconciliation', t => {
  const root = mkdtempSync(join(tmpdir(), 'qbit-compare-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const args = ['--datadir', root, name, tip];
  const both = { datadir: root, port: 18443, name, txid: tip, compare: genesis, reconcile: true };
  assert.deepEqual(options([...args, '--compare', genesis]), both);
  assert.deepEqual(options(['--compare=' + genesis, '--reconcile', ...args]), both);
  for (const suffix of [
    ['--compare'], ['--compare', tip], ['--compare', genesis.toUpperCase()],
    ['--compare', genesis.slice(1)], ['--compare='], ['--compare', genesis, '--compare', genesis],
  ]) assert.throws(() => options([...args, ...suffix]));
});

function competing(mined = false) {
  const lab = funded();
  const { row, active, pool, handlers, point, call } = lab;
  const tx = structuredClone(row.decoded);
  tx.vout[0].value = 3.5;
  tx.vout[1].value = 349997090 / 1e8;
  const rival = { ...structuredClone(row), ...encode(tx), amount: -3.5 };
  rival.details[0].amount = rival.amount;
  rival.walletconflicts = [row.txid];
  row.walletconflicts = [rival.txid];
  active.vin = row.decoded.vin;
  const lookup = handlers.gettransaction;
  handlers.gettransaction = id => id === rival.txid ? rival : lookup(id);
  if (mined) {
    pool.txids = [];
    Object.assign(row, { blockheight: 102, blockhash: tip, confirmations: 1 });
    Object.assign(active, { blockhash: tip, confirmations: 1, in_active_chain: true });
    rival.confirmations = -1;
    handlers.gettxspendingprevout = () => [point];
    handlers.gettxout = () => null;
  } else {
    rival.mempoolconflicts = [row.txid];
  }
  const compare = (txid = row.txid, other = rival.txid) =>
    readPaymentStatus(call, call, { name, txid, compare: other });
  return { ...lab, rival, compare };
}

for (const mined of [false, true]) {
  const status = mined ? 'confirmed' : 'pending';
  test('a ' + status + ' conflict has the same active debit in either argument order', async () => {
    const { compare, calls, row, rival } = competing(mined);
    const debit = {
      activeTxid: row.txid, sharedInputs: 1,
      confirmedDebitSats: mined ? 250002910 : 0, pendingDebitSats: mined ? 0 : 250002910,
    };
    const a = await compare();
    assert.equal(calls.filter(call => call === 'getrawmempool').length, 2);
    assert.equal(calls.filter(call => call === 'gettxout').length, 4);
    assert.equal(a.status, status);
    assert.deepEqual(a.comparison, { ...debit, otherTxid: rival.txid, otherStatus: 'conflicted' });
    const b = await compare(rival.txid, row.txid);
    assert.equal(b.status, 'conflicted');
    assert.equal(b.reconciliation.confirmedDebitSats + b.reconciliation.pendingDebitSats, 0);
    assert.deepEqual(b.comparison, { ...debit, otherTxid: row.txid, otherStatus: status });
    for (const observation of [a, b]) {
      assert.equal(observation.walletLocked, true);
      assert.equal(observation.retry, false);
      assert.doesNotMatch(JSON.stringify(observation), /wtxid|txinwitness|scriptPubKey|hex|walletconflicts/);
    }
    assert.ok(calls.every(method => method.startsWith('get') || method === 'help'));
  });
}

test('empty, malformed and duplicate comparison IDs fail before any wallet or node read', async () => {
  const { compare, calls, row } = competing();
  for (const id of [null, '', false, tip + '0', row.txid, [tip]]) {
    await assert.rejects(compare(row.txid, id), failsClosed);
  }
  assert.deepEqual(calls, []);
});

test('both wallet entries must independently identify the conflicting payment', async () => {
  for (const mined of [false, true]) {
    for (const side of ['row', 'rival']) {
      const lab = competing(mined);
      lab[side].walletconflicts = [];
      await assert.rejects(lab.compare(), failsClosed);
      await assert.rejects(lab.compare(lab.rival.txid, lab.row.txid), failsClosed);
    }
  }
});

test('comparison rejects an absent, unrelated or incorrectly identified second spend', async () => {
  for (const mutate of [
    lab => lab.rival.walletconflicts = [],
    lab => lab.rival.walletconflicts = [genesis],
    lab => lab.rival.confirmations = -2,
    lab => lab.rival.details[0].amount = -4,
    lab => lab.rival.hex = lab.row.hex,
    lab => lab.rival.decoded.vin[0].vout++,
    lab => lab.active.vin = [{ txid: genesis, vout: 0 }],
    lab => {
      const get = lab.handlers.gettransaction;
      lab.handlers.gettransaction = id => {
        if (id === lab.rival.txid) throw Object.assign(new Error('Private wallet data'), { code: -5 });
        return get(id);
      };
    },
  ]) {
    const lab = competing(true);
    mutate(lab);
    await assert.rejects(lab.compare(), failsClosed);
  }
});

test('a change to either wallet record or the pool during comparison invalidates the whole result', async () => {
  for (const mutate of [
    lab => lab.rival.details[0].abandoned = true, lab => lab.row.details[0].abandoned = true,
    lab => lab.pool.mempool_sequence++, lab => lab.info.unlocked_until++,
  ]) {
    const lab = competing();
    const get = lab.handlers.gettxout;
    let calls = 0;
    lab.handlers.gettxout = (...args) => {
      if (++calls === 4) mutate(lab);
      return get(...args);
    };
    await assert.rejects(lab.compare(), failsClosed);
    assert.equal(calls, 4);
  }
});

test('archived comparisons require a single winner in both argument orders for both conflict types', async () => {
  const { readFileSync } = await import('node:fs');
  const { verifyArchive, verifyBranchRuns } = await import('../lab/verify-payment-branch.mjs');
  const load = name => JSON.parse(readFileSync(new URL('../evidence/v0.11-dev.9/' + name + '.json', import.meta.url)));
  verifyArchive();
  for (const edit of [
    r => delete r.comparisons, r => r.comparisons.pop(),
    r => r.comparisons[0].activeTxid = r.txid, r => r.comparisons[1].otherTxid = r.rivalTxid,
    r => r.comparisons[2].confirmedDebitSats++, r => r.comparisons[3].pendingDebitSats++,
    r => r.comparisons[0].sharedInputs = 0, r => r.comparisons[1].otherStatus = 'inactive',
    r => r.inputTxid = load('branch').inputTxid,
  ]) {
    const report = load('status');
    edit(report);
    assert.throws(() => verifyBranchRuns(file => file === 'status' ? report : load(file)));
  }
});
