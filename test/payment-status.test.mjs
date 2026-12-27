import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { options } from '../core/payment-status.mjs';
import { openPaymentNode, openPaymentWallet, openReadTransport } from '../shared/rpc-transport.mjs';
import { encode, fixture } from '../test-support/payment-fixture.mjs';
import { rpcFixture } from '../test-support/rpc-fixture.mjs';
import { change, funded, genesis, name, scenario, tip } from '../test-support/payment-scenario.mjs';

const failed = /Cannot verify the payment/;

test('payment status parser binds one private directory, simple wallet and full lowercase txid', t => {
  const root = mkdtempSync(join(tmpdir(), 'qbit-status-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const args = ['--datadir', root, name, tip];
  assert.deepEqual(options(args), { datadir: root, port: 18443, name, txid: tip });
  assert.equal(options([...args, '--rpcport=18445']).port, 18445);
  assert.equal(options([...args, '--reconcile']).reconcile, true);
  assert.throws(() => options([...args, '--reconcile', '--reconcile']));
  assert.throws(() => options([...args, '--reconcile=false']));
  for (const suffix of [
    ['--confirm'], ['--datadir', root], ['--rpcport=1', '--rpcport=1'], ['--host=localhost'],
    ['--rpcport=0'], ['--rpcport=01'], ['--rpcport=65536'], ['--'], [tip],
  ]) assert.throws(() => options([...args, ...suffix]));
  for (const bad of [tip.toUpperCase(), tip.slice(1), tip + '0', ' ', 'not-a-txid']) {
    assert.throws(() => options([...args.slice(0, 3), bad]));
  }
  for (const bad of ['../x', '/a', '_a', name.repeat(13)]) {
    assert.throws(() => options(['--datadir', root, bad, tip]));
  }
  chmodSync(root, 0o755);
  assert.throws(() => options(args));
});

test('terminal-only wallet channel denies unlocks, resubmission and arbitrary wallet inspection', async t => {
  const { datadir, port, state } = await rpcFixture(t);
  const long = 'a'.repeat(64);
  const read = openPaymentWallet(datadir, port, long);
  assert.throws(() => openReadTransport(datadir, port, long));
  assert.throws(() => openPaymentWallet(datadir, port, long + '0'));
  for (const args of [
    ['walletlock'], ['walletpassphrase'], ['reviewqbit'], ['sendrawtransaction'], ['abandontransaction'],
    ['listdescriptors', false], ['listtransactions'], ['gettransaction', tip], ['getaddressinfo', '../x'],
    ['gettransaction', tip, true, false], ['gettransaction', tip, true, true, false], ['getwalletinfo', 1],
  ]) await assert.rejects(read(...args));
  assert.equal(state.requests.length, 0);
  await read('gettransaction', tip, true, true);
  assert.equal(state.requests[0].path, '/wallet/' + long);
  assert.deepEqual(state.requests[0].body.params, [tip, true, true]);
});

test('pending reports contain integer amounts and exclude private records and transaction bodies', async () => {
  const { read, calls, row } = scenario();
  const result = await read();
  assert.deepEqual(result, {
    txid: row.txid, status: 'pending', conflictSource: null, height: 102, tip, confirmations: 0,
    blockHeight: null, blockHash: null, amountSats: 250000000, changeSats: 449997090, feeSats: 2910,
    vsize: 1455, abandoned: false, walletLocked: true, retry: false,
    warning: 'Local observation only. Do not repeat a payment based on this check.',
  });
  assert.ok(calls.every(method => method.startsWith('get') || method === 'help'));
});

test('missing wallet history cannot imply a safe retry or mask a live pool entry', async () => {
  const lab = scenario();
  lab.handlers.gettransaction = () => { throw Object.assign(new Error('Private details'), { code: -5 }); };
  await assert.rejects(lab.read(), failed);
  lab.pool.txids = [];
  const result = await lab.read();
  assert.equal(result.status, 'unknown');
  assert.equal(result.retry, false);
  assert.equal(result.amountSats, null);
  lab.handlers.gettransaction = () => { throw Object.assign(new Error('Private details'), { code: -18 }); };
  await assert.rejects(lab.read(), error => failed.test(error.message) && !error.cause);
});

test('payment lookup rejects wrong profiles, untrusted wallet state and contradictory history', async () => {
  for (const mutate of [
    l => l.handlers.getnetworkinfo = () => ({ version: 320100, networkactive: true, connections: 0 }),
    l => l.handlers.getpeerinfo = () => [{}], l => l.handlers.getblockhash = () => tip,
    l => l.handlers.help = () => 'unknown command', l => l.info.walletname = 'other',
    l => l.info.unlocked_until = 1, l => l.info.scanning = true, l => l.info.blank = false,
    l => l.send.category = 'receive', l => l.send.vout = 1, l => l.send.abandoned = true,
    l => l.send.address = change, l => l.send.fee = l.row.fee = -0.00002911,
    l => l.coin.value += 1e-8, l => l.coin.scriptPubKey.hex = '5220' + tip,
    l => l.row.decoded.vout[1].ischange = false, l => l.active.hash = tip, l => l.active.hex = '00',
    l => l.pool.txids.push(l.row.txid), l => l.row.confirmations = 1, l => l.row.blockheight = 102,
    l => l.row.mempoolconflicts.push(tip), l => l.row.walletconflicts.push(l.row.txid),
  ]) {
    const lab = scenario();
    mutate(lab);
    await assert.rejects(lab.read(), failed);
  }
});

test('confirmed means that the wallet bytes match the transaction on the current branch', async () => {
  const { handlers, active, row, read, pool } = scenario();
  pool.txids = [];
  assert.equal((await read()).status, 'inactive');
  Object.assign(row, { blockheight: 102, blockhash: tip, confirmations: 1 });
  Object.assign(active, { blockhash: tip, confirmations: 1, in_active_chain: true });
  assert.equal((await read()).status, 'confirmed');
  active.in_active_chain = false;
  await assert.rejects(read(), failed);
  active.in_active_chain = true;
  handlers.getblockhash = () => genesis;
  await assert.rejects(read(), failed);
});

test('payment status fails closed when the chain, mempool, lock or wallet changes during the read', async () => {
  for (const mutate of [
    l => l.pool.mempool_sequence++, l => l.pool.txids.push(tip), l => l.info.unlocked_until++,
    l => l.info.lastprocessedblock.hash = genesis, l => l.row.details[0].abandoned = true,
    l => l.handlers.getqbitbalance = () => ({ wallet_locked: true, reserve: 13 }),
    l => l.handlers.getblockchaininfo = () => ({ ...l.handlers.initial(), bestblockhash: genesis }),
  ]) {
    const lab = scenario();
    lab.handlers.initial = lab.handlers.getblockchaininfo;
    lab.handlers.getrawtransaction = () => { mutate(lab); return lab.active; };
    await assert.rejects(lab.read(), failed);
  }
});

test('a rival must spend a matching input in the live pool or on the active chain', async () => {
  const lab = scenario();
  const { row, handlers, pool } = lab;
  const tx = fixture(1, [350_000_000, 349_997_090]);
  const rival = { ...encode(tx), confirmations: 0, lastprocessedblock: row.lastprocessedblock };
  const active = { txid: rival.txid, hash: rival.wtxid, hex: rival.hex, vin: tx.vin };
  const find = handlers.gettransaction;
  handlers.gettransaction = id => id === rival.txid ? rival : find(id);
  handlers.getrawtransaction = () => active;
  pool.txids = [rival.txid];
  row.walletconflicts = [rival.txid];
  row.mempoolconflicts = [rival.txid];
  assert.equal((await lab.read()).conflictSource, 'mempool');
  active.vin = [{ txid: genesis, vout: 4 }];
  await assert.rejects(lab.read(), failed);
  active.vin = tx.vin;
  pool.txids = [];
  row.mempoolconflicts = [];
  row.confirmations = -1;
  await assert.rejects(lab.read(), failed);
  Object.assign(rival, { confirmations: 1, blockheight: 102, blockhash: tip });
  Object.assign(active, { confirmations: 1, blockhash: tip, in_active_chain: true });
  assert.equal((await lab.read()).conflictSource, 'chain');
  active.in_active_chain = false;
  await assert.rejects(lab.read(), failed);
});

test('only the payment terminal can request bounded UTXO views and mempool-only spenders', async t => {
  const { datadir, port, state } = await rpcFixture(t);
  const read = openPaymentNode(datadir, port);
  const viewer = openReadTransport(datadir, port);
  const point = { txid: tip, vout: 2 };
  for (const args of [
    ['sendrawtransaction', '00'], ['gettransaction', tip], ['gettxout', tip, 2],
    ['gettxout', tip, -1, true], ['gettxout', tip, 1, 'true'], ['gettxout', tip.toUpperCase(), 0, true],
    ['gettxspendingprevout', []], ['gettxspendingprevout', Array(74).fill(point)],
    ['gettxspendingprevout', [point], { return_spending_tx: true }],
    ['gettxspendingprevout', [{ ...point, vout: 0x80000000 }]],
  ]) await assert.rejects(read(...args));
  await assert.rejects(viewer('gettxout', tip, 2, false));
  await assert.rejects(viewer('gettxspendingprevout', [point]));
  assert.equal(state.requests.length, 0);
  await read('gettxout', tip, 2, false);
  await read('gettxspendingprevout', [{ ...point, extra: 'ignored' }]);
  assert.deepEqual(state.requests.map(r => [r.path, r.body.params]), [
    ['/', [tip, 2, false]], ['/', [[point], { mempool_only: true }]],
  ]);
});

test('reconciliation adds only counts and per-payment debits to an unchanged status view', async () => {
  const { read, calls, handlers, pool, unspent, point } = funded();
  const original = await read();
  assert.equal(calls.includes('gettxout'), false);
  assert.deepEqual(await read(true), {
    ...original,
    reconciliation: {
      inputCount: 1, unspentOnChain: 1, unspentWithPool: 0,
      pendingDebitSats: 250002910, confirmedDebitSats: 0,
    },
  });
  pool.txids = [];
  handlers.gettxspendingprevout = () => [point];
  handlers.gettxout = () => unspent;
  assert.deepEqual((await read(true)).reconciliation, {
    inputCount: 1, unspentOnChain: 1, unspentWithPool: 1, pendingDebitSats: 0, confirmedDebitSats: 0,
  });
  calls.length = 0;
  handlers.gettransaction = () => { throw Object.assign(new Error('missing'), { code: -5 }); };
  assert.equal((await read(true)).reconciliation, null);
  assert.equal(calls.includes('gettxspendingprevout'), false);
});

test('reconciliation rejects missing, mismatched and changing mempool and UTXO observations', async () => {
  for (const mutate of [
    l => l.handlers.gettxspendingprevout = () => [],
    l => l.handlers.gettxspendingprevout = () => [{ ...l.point, spendingtxid: tip }],
    l => l.handlers.gettxspendingprevout = () => [{ ...l.point, vout: 3, spendingtxid: l.row.txid }],
    l => l.handlers.gettxout = () => l.unspent, l => l.handlers.gettxout = () => null,
    l => l.unspent.value += 1e-8, l => l.unspent.confirmations--,
    l => l.unspent.scriptPubKey.hex = '5220' + tip, l => l.unspent.bestblock = genesis,
    l => l.handlers.gettxout = (_, __, pool) => {
      if (!pool) return l.unspent;
      l.pool.mempool_sequence++;
      return null;
    },
  ]) {
    const lab = funded();
    mutate(lab);
    await assert.rejects(lab.read(true), failed);
  }
});

test('a mined spend still requires an earlier matching funding output on the active branch', async () => {
  for (const mutate of [
    null, l => l.funding.in_active_chain = false, l => l.funding.blockhash = tip,
    l => l.funding.confirmations--, l => l.funding.vout[2].value += 1e-8,
    l => l.funding.vout[2].scriptPubKey.hex = '5220' + tip,
    l => l.parent.blockheight++, l => l.pool.txids.push(l.parent.txid),
    l => l.handlers.gettxout = () => l.unspent,
    l => {
      Object.assign(l.parent, { confirmations: 1, blockheight: 102, blockhash: tip });
      Object.assign(l.funding, { confirmations: 1, blockhash: tip });
      l.handlers.getrawtransaction = id => id === l.parent.txid ? l.funding : l.active;
    },
  ]) {
    const lab = funded();
    const { row, pool, handlers, active, point } = lab;
    Object.assign(row, { blockheight: 100, blockhash: tip, confirmations: 3 });
    Object.assign(active, { blockhash: tip, confirmations: 3, in_active_chain: true });
    pool.txids = [];
    handlers.gettxout = () => null;
    handlers.gettxspendingprevout = () => [point];
    if (mutate) {
      mutate(lab);
      await assert.rejects(lab.read(true), failed);
    } else {
      assert.deepEqual((await lab.read(true)).reconciliation, {
        inputCount: 1, unspentOnChain: 0, unspentWithPool: 0, pendingDebitSats: 0, confirmedDebitSats: 250002910,
      });
    }
  }
});
