import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { options } from '../core/payment-status.mjs';
import { funded, name, tip } from '../test-support/payment-scenario.mjs';
import { readPaymentStatus } from '../wallet/payment-status.mjs';

const detached = 'bd'.repeat(32);
const coinbase = 'cd'.repeat(32);
const refused = error => error.message === 'Cannot verify the payment. Do not repeat it based on this check.' &&
  !error.cause;

function inclusion(status, hash = detached, height = 102) {
  const lab = funded();
  const { handlers, call, active, row, pool, point, unspent } = lab;
  const { txid, wtxid, hex } = row;
  if (status !== 'pending') {
    pool.txids = [];
    handlers.gettxspendingprevout = () => [point];
    handlers.gettxout = () => unspent;
  }
  if (status === 'confirmed') {
    Object.assign(row, { confirmations: 1, blockheight: 102, blockhash: tip });
    Object.assign(active, { confirmations: 1, blockhash: tip, in_active_chain: true });
    handlers.gettxout = () => null;
  }
  const block = { hash, height, nTx: 2, tx: [coinbase, txid], confirmations: hash === tip ? 1 : -1 };
  const prior = {
    txid, hash: wtxid, hex, blockhash: hash, in_active_chain: hash === tip,
    confirmations: hash === tip ? 1 : 0,
  };
  handlers.getblock = (id, verbosity) => {
    assert.equal(id, hash);
    assert.equal(verbosity, 1);
    return block;
  };
  const original = handlers.getrawtransaction;
  handlers.getrawtransaction = (id, verbose, source) => {
    if (id !== txid || source !== hash) return original(id, verbose, source);
    assert.equal(verbose, true);
    return prior;
  };
  const check = overrides => readPaymentStatus(call, call, { name, txid, previousBlock: hash, ...overrides });
  return { ...lab, block, prior, check };
}

test('a previous block requires one full hash and implies reconciliation for just one payment', t => {
  const root = mkdtempSync(join(tmpdir(), 'qbit-prior-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const args = ['--datadir', root, name, tip];
  const expected = { name, datadir: root, port: 18443, txid: tip, previousBlock: detached, reconcile: true };
  assert.deepEqual(options([...args, '--previous-block', detached]), expected);
  assert.deepEqual(options(['--reconcile', '--previous-block=' + detached, ...args]), expected);
  for (const suffix of [
    ['--previous-block'], ['--previous-block='], ['--previous-block', detached.toUpperCase()],
    ['--previous-block', detached.slice(1)], ['--previous-block', detached + '0'],
    ['--previous-block', detached, '--compare', coinbase],
    ['--previous-block', detached, '--previous-block', coinbase],
  ]) assert.throws(() => options([...args, ...suffix]));
});

test('invalid prior confirmation options fail before any RPC access', async () => {
  const { calls, check } = inclusion('pending');
  for (const previousBlock of ['', null, [detached], detached + '0', false]) {
    await assert.rejects(check({ previousBlock }), refused);
  }
  await assert.rejects(check({ compare: coinbase }), refused);
  await assert.rejects(check({ reconcile: false }), refused);
  assert.deepEqual(calls, []);
});

for (const [status, hash, outcome] of [
  ['confirmed', tip, 'unchanged'], ['confirmed', detached, 'reconfirmed'],
  ['pending', detached, 'disconnected'], ['inactive', detached, 'disconnected'],
]) {
  test('prior inclusion is ' + outcome + ' when payment status is ' + status, async () => {
    const { calls, read, check } = inclusion(status, hash);
    const normal = await read(true);
    assert.equal(calls.includes('getblock'), false);
    assert.equal(normal.status, status);
    assert.deepEqual(await check(), {
      ...normal, previousBlock: { hash, height: 102, active: hash === tip, outcome },
    });
    assert.equal(calls.filter(method => method === 'getblock').length, 2);
    assert.ok(calls.every(method => method.startsWith('get') || method === 'help'));
  });
}

test('an older active confirmation can gain depth without changing blocks', async () => {
  const lab = inclusion('confirmed', detached, 101);
  const original = lab.handlers.getblockhash;
  lab.handlers.getblockhash = height => height === 101 ? detached : original(height);
  Object.assign(lab.row, { confirmations: 2, blockheight: 101, blockhash: detached });
  Object.assign(lab.prior, { confirmations: 2, in_active_chain: true });
  lab.block.confirmations = 2;
  const view = await lab.check();
  assert.equal(view.confirmations, 2);
  assert.deepEqual(view.previousBlock, { hash: detached, height: 101, active: true, outcome: 'unchanged' });
});

test('a rollback below the previous confirmation needs no out-of-range height lookup', async () => {
  const { check, handlers } = inclusion('pending', detached, 103);
  const heights = [];
  const original = handlers.getblockhash;
  handlers.getblockhash = height => { heights.push(height); return original(height); };
  assert.deepEqual((await check()).previousBlock, {
    hash: detached, height: 103, active: false, outcome: 'disconnected',
  });
  assert.ok(heights.every(height => height <= 102));
});

test('prior confirmation requires available wallet history and a unique exact non-coinbase payment', async () => {
  for (const mutate of [
    l => l.handlers.gettransaction = () => { throw Object.assign(new Error('Private error'), { code: -5 }); },
    l => l.handlers.getblock = () => { throw new Error('Block missing'); },
    l => l.block.hash = tip, l => l.block.height = 0, l => l.block.height = 102.5,
    l => l.block.nTx++, l => l.block.tx.reverse(), l => l.block.tx[1] = tip,
    l => l.block.tx[0] = l.row.txid, l => l.block.tx[0] = 'malformed', l => l.block.confirmations = 0,
    l => l.prior.txid = coinbase, l => l.prior.hash = tip, l => l.prior.hex = '00',
    l => l.prior.in_active_chain = true, l => l.prior.confirmations = -1, l => l.prior.blockhash = tip,
    l => {
      const original = l.handlers.getblockhash;
      l.handlers.getblockhash = height => height === 102 ? detached : original(height);
    },
  ]) {
    const lab = inclusion('inactive');
    mutate(lab);
    await assert.rejects(lab.check(), refused);
  }
});

test('the prior block cannot remain active if the transaction is pending or the depths disagree', async () => {
  await assert.rejects(inclusion('pending', tip).check(), refused);
  const lab = inclusion('confirmed', tip);
  lab.block.confirmations = 2;
  await assert.rejects(lab.check(), refused);
});

test('changing block contents, canonical hashes or wallet state invalidate the observation', async () => {
  for (const mutate of [
    l => l.block.tx[0] = tip, l => l.prior.confirmations++, l => l.row.details[0].abandoned = true,
    l => l.pool.mempool_sequence++, l => l.info.unlocked_until++,
    l => {
      const original = l.handlers.getblockhash;
      l.handlers.getblockhash = height => height === 101 ? coinbase : original(height);
    },
  ]) {
    const lab = inclusion('pending', detached, 101);
    const original = lab.handlers.getblockhash;
    lab.handlers.getblockhash = height => height === 101 ? 'ce'.repeat(32) : original(height);
    const view = lab.handlers.gettxout;
    lab.handlers.gettxout = (...args) => {
      if (args[2]) mutate(lab);
      return view(...args);
    };
    await assert.rejects(lab.check(), refused);
    assert.equal(lab.calls.filter(method => method === 'getblock').length, 2);
  }
});
