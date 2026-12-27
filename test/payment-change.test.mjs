import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { options } from '../core/payment-status.mjs';
import { encode, fixture } from '../test-support/payment-fixture.mjs';
import { funded, name, tip } from '../test-support/payment-scenario.mjs';
import { readPaymentStatus } from '../wallet/payment-status.mjs';

const child = 'ca'.repeat(32);
const detached = 'bd'.repeat(32);
const sats = 449_997_090;
const refused = error => error.message === 'Cannot verify the payment. Do not repeat it based on this check.' &&
  !error.cause;

function payment(status = 'pending', spent = false) {
  const lab = funded();
  const { handlers, call, row, pool, active, unspent, point } = lab;
  const { txid } = row;
  const confirmed = status === 'confirmed';
  if (status !== 'pending') {
    pool.txids = [];
    handlers.gettxspendingprevout = () => [point];
    handlers.gettxout = () => confirmed ? null : unspent;
  }
  if (confirmed) {
    Object.assign(row, { confirmations: 1, blockheight: 102, blockhash: tip });
    Object.assign(active, { confirmations: 1, blockhash: tip, in_active_chain: true });
  }

  const outpoint = { txid, vout: 1 };
  const output = {
    bestblock: tip, confirmations: Number(confirmed), coinbase: false, value: sats / 1e8,
    scriptPubKey: { hex: row.decoded.vout[1].scriptPubKey.hex },
  };
  const views = {
    chain: confirmed ? structuredClone(output) : null,
    withPool: status === 'inactive' || spent ? null : output,
    spends: [outpoint],
  };
  if (spent) {
    pool.txids.push(child);
    views.spends = [{ ...outpoint, spendingtxid: child }];
  }
  const funding = { ...handlers };
  handlers.gettxout = (id, n, includePool) => {
    if (id !== txid) return funding.gettxout(id, n, includePool);
    assert.equal(n, 1);
    assert.equal(typeof includePool, 'boolean');
    return includePool ? views.withPool : views.chain;
  };
  handlers.gettxspendingprevout = outputs => {
    if (outputs[0].txid !== txid) return funding.gettxspendingprevout(outputs);
    assert.deepEqual(outputs, [outpoint]);
    return views.spends;
  };
  const check = overrides => readPaymentStatus(call, call, { name, txid, change: true, ...overrides });
  return { ...lab, views, check };
}

test('change lookup implies reconciliation and can include one saved block', t => {
  const root = mkdtempSync(join(tmpdir(), 'qbit-change-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const args = ['--datadir', root, name, tip];
  const expected = { datadir: root, name, port: 18443, txid: tip, change: true, reconcile: true };
  assert.deepEqual(options([...args, '--change']), expected);
  assert.deepEqual(options(['--change', '--reconcile', ...args]), expected);
  assert.deepEqual(options([...args, '--previous-block', detached, '--change']), {
    ...expected, previousBlock: detached,
  });
  for (const flags of [['--change', '--change'], ['--change=false'], ['--change', '--compare', child]]) {
    assert.throws(() => options([...args, ...flags]));
  }
});

test('change options reject conflicting requests before RPC and leave ordinary reads unchanged', async () => {
  const { calls, check, read } = payment();
  for (const change of [null, 0, 1, 'true', [], {}]) await assert.rejects(check({ change }), refused);
  await assert.rejects(check({ compare: child }), refused);
  await assert.rejects(check({ reconcile: false }), refused);
  assert.deepEqual(calls, []);
  assert.deepEqual(await check({ change: false }), await read());
  assert.deepEqual(await check({ change: false, reconcile: true }), await read(true));
});

for (const [state, childInPool, status, unspentOnChainSats, unspentWithPoolSats] of [
  ['pending', false, 'pending', 0, sats],
  ['confirmed', false, 'confirmed', sats, sats],
  ['confirmed', true, 'spent-in-pool', sats, 0],
  ['pending', true, 'spent-in-pool', 0, 0],
  ['inactive', false, 'inactive', 0, 0],
]) {
  test(state + ' payment reports ' + status + ' change without altering its debit', async () => {
    const { calls, check, read } = payment(state, childInPool);
    const base = await read(true);
    assert.deepEqual(await check(), { ...base, changeOutput: { status, unspentOnChainSats, unspentWithPoolSats } });
    assert.ok(calls.every(method => method.startsWith('get') || method === 'help'));
  });
}

test('confirmed change absent from both UTXO views without a pool spender is spent on chain', async () => {
  const { views, check } = payment('confirmed');
  views.chain = views.withPool = null;
  assert.deepEqual((await check()).changeOutput, {
    status: 'spent-on-chain', unspentOnChainSats: 0, unspentWithPoolSats: 0,
  });
});

test('a rolled back payment can report its earlier confirmation and pending change together', async () => {
  const { check, row, handlers, active } = payment();
  handlers.getblock = () => ({ hash: detached, height: 102, nTx: 2, tx: [child, row.txid], confirmations: -1 });
  const raw = handlers.getrawtransaction;
  handlers.getrawtransaction = (id, verbose, hash) => hash === detached
    ? { ...active, blockhash: detached, in_active_chain: false, confirmations: 0 }
    : raw(id, verbose, hash);
  const result = await check({ previousBlock: detached });
  assert.equal(result.previousBlock.outcome, 'disconnected');
  assert.equal(result.changeOutput.unspentWithPoolSats, sats);
});

test('a single-output payment has no change outpoint to inspect', async () => {
  const { row, send, handlers, call, pool, active, parent } = funded();
  const tx = fixture(1, [699_997_090]);
  tx.vout[0].scriptPubKey.address = send.address;
  Object.assign(row, encode(tx));
  send.amount = row.amount = -tx.vout[0].value;
  const { txid, wtxid, hex } = row;
  Object.assign(active, { txid, hash: wtxid, hex });
  handlers.gettransaction = id => id === txid ? row : parent;
  pool.txids = [txid];
  const result = await readPaymentStatus(call, call, { name, txid, change: true });
  assert.equal(result.changeSats, 0);
  assert.deepEqual(result.changeOutput, { status: 'none', unspentOnChainSats: 0, unspentWithPoolSats: 0 });
});

test('unknown wallet history cannot establish the absence of change', async () => {
  const { handlers, check } = payment('inactive');
  handlers.gettransaction = () => { throw Object.assign(new Error('Private details'), { code: -5 }); };
  await assert.rejects(check(), refused);
});

test('change from the losing side of a conflict stays inactive before and after mining', async () => {
  const { row, handlers, point, pool, check } = payment('inactive');
  const tx = fixture(1, [350_000_000, 349_997_090]);
  const rival = { ...encode(tx), confirmations: 0, lastprocessedblock: row.lastprocessedblock };
  const active = { txid: rival.txid, hash: rival.wtxid, hex: rival.hex, vin: tx.vin };
  const original = { ...handlers };
  handlers.gettransaction = id => id === rival.txid ? rival : original.gettransaction(id);
  handlers.getrawtransaction = (id, ...args) => id === rival.txid ? active : original.getrawtransaction(id, ...args);
  handlers.gettxout = (id, n, withPool) => {
    if (id === point.txid && (withPool || rival.confirmations)) return null;
    return original.gettxout(id, n, withPool);
  };
  handlers.gettxspendingprevout = outputs => outputs[0].txid === point.txid && !rival.confirmations
    ? [{ ...point, spendingtxid: rival.txid }] : original.gettxspendingprevout(outputs);
  pool.txids = [rival.txid];
  row.walletconflicts = [rival.txid];
  row.mempoolconflicts = [rival.txid];
  const inactive = { status: 'inactive', unspentOnChainSats: 0, unspentWithPoolSats: 0 };
  const pending = await check();
  assert.equal(pending.conflictSource, 'mempool');
  assert.deepEqual(pending.changeOutput, inactive);

  pool.txids = [];
  row.mempoolconflicts = [];
  row.confirmations = -1;
  Object.assign(rival, { confirmations: 1, blockheight: 102, blockhash: tip });
  Object.assign(active, { confirmations: 1, blockhash: tip, in_active_chain: true });
  const confirmed = await check();
  assert.equal(confirmed.conflictSource, 'chain');
  assert.deepEqual(confirmed.changeOutput, inactive);
});

test('a changed mempool sequence or unlocked wallet during change lookup invalidates the read', async () => {
  for (const mutate of [l => l.pool.mempool_sequence++, l => l.info.unlocked_until++]) {
    const lab = payment();
    const read = lab.handlers.gettxout;
    lab.handlers.gettxout = (id, n, withPool) => {
      if (id === lab.row.txid && withPool) mutate(lab);
      return read(id, n, withPool);
    };
    await assert.rejects(lab.check(), refused);
  }
});

test('the chain and pool views must match the exact change amount, depth, script and tip', async () => {
  for (const side of ['chain', 'withPool']) {
    for (const mutate of [
      coin => coin.bestblock = detached, coin => coin.confirmations++,
      coin => coin.value += 1e-8, coin => coin.scriptPubKey.hex = '5220' + tip,
      coin => coin.coinbase = true, coin => delete coin.coinbase,
    ]) {
      const { views, check } = payment('confirmed');
      mutate(views[side]);
      await assert.rejects(check(), refused);
    }
  }
});

test('inconsistent change availability and pool spenders fail closed', async () => {
  for (const [state, spent, mutate] of [
    ['pending', false, l => l.views.chain = l.views.withPool],
    ['pending', false, l => l.views.withPool = null],
    ['confirmed', false, l => l.views.withPool = null],
    ['confirmed', false, l => l.views.chain = null],
    ['confirmed', true, l => l.views.withPool = l.views.chain],
    ['confirmed', true, l => l.views.chain = null],
    ['pending', true, l => l.pool.txids.pop()],
    ['pending', true, l => l.views.spends[0].spendingtxid = l.row.txid],
    ['confirmed', true, l => l.views.spends[0].vout = 0],
    ['confirmed', true, l => l.views.spends[0].txid = child],
    ['pending', true, l => l.views.spends.push(l.views.spends[0])],
  ]) {
    const lab = payment(state, spent);
    mutate(lab);
    await assert.rejects(lab.check(), refused, String(mutate));
  }
  await assert.rejects(payment('inactive', true).check(), refused);
});
