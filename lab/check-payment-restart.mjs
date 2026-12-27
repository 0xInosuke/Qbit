// Exercise Core's default wallet reacceptance in a disposable, disconnected node.
// Keep the signed bytes only for comparison. Never feed them back to the daemon.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { start } from '../core/test-core.mjs';
import { createDemoWallet, fundDemoWallet } from '../shared/demo-lab.mjs';
import { quiet } from '../wallet/server.mjs';
import { interruptForRecovery } from './start-recovery.mjs';

const cli = fileURLToPath(new URL('../core/payment-status.mjs', import.meta.url));
const manifest = new URL('../evidence/v0.11-dev.6/build.json', import.meta.url);
const { binarySha256 } = JSON.parse(readFileSync(manifest));
const sats = value => Math.round(value * 100_000_000);
const amountSats = sats(70);
const feeSats = 5_626;
const debit = amountSats + feeSats;
const changeSats = sats(100) - debit;
let phase = 'setup';

function expected(confirmed) {
  return {
    status: confirmed ? 'confirmed' : 'pending', confirmations: confirmed ? 1 : 0,
    height: confirmed ? 103 : 102, poolSize: confirmed ? 0 : 1,
    payerSats: changeSats, receiverSats: amountSats, reserve: 14,
    reconciliation: {
      inputCount: 2, unspentOnChain: confirmed ? 0 : 2, unspentWithPool: 0,
      confirmedDebitSats: confirmed ? debit : 0, pendingDebitSats: confirmed ? 0 : debit,
    },
  };
}

export function verifyRestart(report) {
  const { node, completedUTC, txid, wtxid, inputs, checkpoints } = report;
  assert.match(node, /^v24\.\d+\.\d+$/);
  assert.equal(new Date(completedUTC).toISOString(), completedUTC);
  assert.ok(Array.isArray(inputs) && inputs.length === 2);
  const [{ tip: first, utxoHash: initial }, { tip: last, utxoHash: final }] = checkpoints;
  const ids = [txid, wtxid, ...inputs, first, initial, last, final];
  for (const id of ids) assert.match(id, /^[0-9a-f]{64}$/);
  assert.equal(new Set([binarySha256, ...ids]).size, ids.length + 1);
  assert.deepEqual(report, {
    result: 'pass', node, completedUTC, binarySha256, txid, wtxid, inputs,
    amountSats, feeSats, changeSats, vsize: 2813, submissions: 1,
    checkpoints: [
      { height: 102, tip: first, utxoHash: initial },
      { height: 103, tip: last, utxoHash: final },
    ],
    beforeCrash: expected(false), reaccepted: expected(false),
    mined: expected(true), restarted: expected(true),
    signal: 'SIGKILL', interruptions: 2, dumpAbsent: true, emptyStartups: 2,
    unloadedRefusals: 2, identicalBytes: true, readOnlyChecks: 4, locked: true,
    disconnected: true, level4: true, cleanShutdown: true,
  });
  return ids;
}

function lookup({ datadir, port }, txid, refused = false) {
  const args = [cli, '--datadir', datadir, '--rpcport', String(port), '--reconcile', 'payer', txid];
  const child = spawnSync(process.execPath, args, { input: '', encoding: 'utf8', timeout: 60_000 });
  assert.equal(child.status, refused ? 1 : 0);
  const output = child.stdout + child.stderr;
  assert.ok(!output.includes(datadir) && !/__cookie__|passphrase|txinwitness|review_id|authorization|"hex"/i.test(output));
  if (refused) {
    assert.equal(child.stdout, '');
    assert.match(child.stderr, /Cannot verify payment/);
    return;
  }
  assert.equal(child.stderr, '');
  return JSON.parse(child.stdout);
}

async function checkpoint(rpc) {
  // Explicitly flush chainstate. This trial concerns process loss, not power loss.
  const state = await rpc('gettxoutsetinfo', 'hash_serialized_3');
  return { height: state.height, tip: state.bestblock, utxoHash: state.hash_serialized_3 };
}

async function reload(node, ledger, { txid, hex, inputs }) {
  const { rpc } = node;
  const deadline = Date.now() + 30_000;
  while (!(await rpc('getmempoolinfo')).loaded) {
    assert.ok(Date.now() < deadline, 'Mempool load timed out');
    await sleep(100);
  }
  assert.deepEqual(await checkpoint(rpc), ledger);
  assert.equal(await rpc('verifychain', 4, 0), true);
  assert.deepEqual(await rpc('listwallets'), []);
  const pool = await rpc('getrawmempool', false, true);
  assert.deepEqual(pool.txids, []);
  lookup(node, txid, true);
  assert.deepEqual(await rpc('listwallets'), []);
  assert.deepEqual(await rpc('getrawmempool', false, true), pool);
  for (const input of inputs) {
    const coin = await rpc('gettxout', input, 0, true);
    if (ledger.height === 102) assert.equal(coin.value, 50);
    else assert.equal(coin, null);
  }

  // Observe the effect of loading only the locked payer, before any lookup
  // can use a loaded wallet and before the recipient can influence the pool.
  await rpc('loadwallet', 'payer');
  await rpc('syncwithvalidationinterfacequeue');
  assert.equal((await rpc.wallet('payer')('getwalletinfo')).unlocked_until, 0);
  if (ledger.height === 102) {
    assert.deepEqual(await rpc('getrawmempool'), [txid]);
    assert.ok(await rpc('getrawtransaction', txid) === hex);
  } else {
    assert.deepEqual(await rpc('getrawmempool'), []);
  }
  await rpc('loadwallet', 'receiver');
}

async function snapshot(rpc) {
  await rpc('syncwithvalidationinterfacequeue');
  const funds = async name => {
    const wallet = rpc.wallet(name);
    assert.equal((await wallet('getwalletinfo')).unlocked_until, 0);
    const balance = await wallet('getqbitbalance');
    assert.equal(balance.wallet_locked, true);
    assert.equal(balance.locked, 0);
    assert.equal(balance.immature, 0);
    return balance;
  };
  return {
    tip: await rpc('getbestblockhash'), pool: await rpc('getrawmempool', false, true),
    payer: await funds('payer'), receiver: await funds('receiver'),
  };
}

async function observe(node, { txid, hex, wtxid, inputs }, ledger, confirmed) {
  const { rpc } = node;
  const before = await snapshot(rpc);
  const view = lookup(node, txid);
  assert.deepEqual(await snapshot(rpc), before);
  assert.equal(view.txid, txid);
  assert.equal(view.tip, before.tip);
  assert.equal(view.tip, ledger.tip);
  assert.equal(view.height, ledger.height);
  assert.equal(view.blockHash, confirmed ? ledger.tip : null);
  assert.equal(view.blockHeight, confirmed ? ledger.height : null);
  assert.equal(view.retry, false);
  assert.equal(view.walletLocked, true);
  assert.equal(view.amountSats, amountSats);
  assert.equal(view.feeSats, feeSats);
  assert.equal(view.changeSats, changeSats);
  assert.equal(view.vsize, 2813);
  assert.deepEqual(before.pool.txids, confirmed ? [] : [txid]);
  for (const input of inputs) {
    assert.equal(await rpc('gettxout', input, 0, true), null);
    const coin = await rpc('gettxout', input, 0, false);
    if (confirmed) assert.equal(coin, null);
    else assert.equal(coin.value, 50);
  }
  if (confirmed) {
    assert.deepEqual((await rpc('getblock', ledger.tip)).tx.slice(1), [txid]);
    assert.ok(await rpc('getrawtransaction', txid, false, ledger.tip) === hex);
  } else {
    assert.ok(await rpc('getrawtransaction', txid) === hex);
  }
  const bucket = confirmed ? 'spendable' : 'unconfirmed';
  for (const name of ['payer', 'receiver']) {
    const record = await rpc.wallet(name)('gettransaction', txid);
    assert.equal(record.wtxid, wtxid);
    assert.ok(record.hex === hex);
    assert.equal(record.confirmations, view.confirmations);
    assert.equal(before[name][confirmed ? 'unconfirmed' : 'spendable'], 0);
  }
  const observation = {
    status: view.status, confirmations: view.confirmations, height: view.height,
    poolSize: before.pool.txids.length, payerSats: sats(before.payer[bucket]),
    receiverSats: sats(before.receiver[bucket]), reserve: before.payer.reserve,
    reconciliation: view.reconciliation,
  };
  assert.deepEqual(observation, expected(confirmed));
  return observation;
}

async function submit(rpc) {
  const payer = await createDemoWallet(rpc, 'payer', 60);
  const receiver = await createDemoWallet(rpc, 'receiver', 60);
  const miner = await fundDemoWallet(rpc, await payer.newAddress(), 2);
  const ledger = await checkpoint(rpc);
  const funded = await payer.client('getqbitbalance');
  assert.equal(funded.wallet_locked, true);
  assert.equal(funded.spendable, 100);
  assert.equal(funded.reserve, 15);
  const address = await receiver.newAddress();
  const args = ['reviewqbit', address, '70', 2];
  const plan = await payer.client(...args);
  assert.equal(plan.sent, false);
  assert.equal(plan.tip, ledger.tip);
  assert.deepEqual(await rpc('getrawmempool'), []);
  const { txid, coins } = plan;
  assert.equal(coins.length, 2);
  for (const coin of coins) assert.deepEqual(coin, { txid: coin.txid, vout: 0, amount: 50 });
  const sent = await payer.unlocked(wallet => wallet(...args, plan.review_id));
  assert.deepEqual(sent, { ...plan, sent: true });
  const { hash: wtxid, hex, vin, vout } = await rpc('getrawtransaction', txid, true);
  assert.deepEqual(vin.map(i => [i.txid, i.vout]), coins.map(c => [c.txid, c.vout]));
  assert.deepEqual(vout.map(o => [o.scriptPubKey.address, sats(o.value)]), [
    [address, amountSats], [plan.change_address, changeSats],
  ]);
  return { ledger, miner, payment: { txid, wtxid, hex, inputs: coins.map(c => c.txid) } };
}

async function trial(binary) {
  quiet();
  assert.ok(process.env.NODE_USE_ENV_PROXY !== '1' &&
    ![process.env.NODE_OPTIONS, ...process.execArgv].some(s => /--use[-_]env[-_]proxy/.test(s)));
  assert.equal(createHash('sha256').update(readFileSync(binary)).digest('hex'), binarySha256);
  const datadir = mkdtempSync(join(tmpdir(), 'qbit-payment-restart-'));
  const boot = async () => ({ ...await start(binary, datadir), datadir });
  let node;
  try {
    phase = 'reviewed payment';
    node = await boot();
    const { ledger, miner, payment } = await submit(node.rpc);
    const beforeCrash = await observe(node, payment, ledger, false);
    await interruptForRecovery(node, datadir);

    phase = 'default reacceptance';
    node = await boot();
    await reload(node, ledger, payment);
    const reaccepted = await observe(node, payment, ledger, false);

    phase = 'confirmation';
    await node.rpc('generatetoaddress', 1, miner);
    const confirmed = await checkpoint(node.rpc);
    const mined = await observe(node, payment, confirmed, true);
    await interruptForRecovery(node, datadir);

    phase = 'confirmed restart';
    node = await boot();
    await reload(node, confirmed, payment);
    const restarted = await observe(node, payment, confirmed, true);
    assert.equal(await node.shutdown(), 0);
    node = null;

    const report = {
      result: 'pass', node: process.version, completedUTC: new Date().toISOString(), binarySha256,
      txid: payment.txid, wtxid: payment.wtxid, inputs: payment.inputs,
      amountSats, feeSats, changeSats, vsize: 2813, submissions: 1,
      checkpoints: [ledger, confirmed], beforeCrash, reaccepted, mined, restarted,
      signal: 'SIGKILL', interruptions: 2, dumpAbsent: true, emptyStartups: 2,
      unloadedRefusals: 2, identicalBytes: true, readOnlyChecks: 4, locked: true,
      disconnected: true, level4: true, cleanShutdown: true,
    };
    verifyRestart(report);
    return report;
  } finally {
    try { if (node) await node.shutdown(); }
    finally { rmSync(datadir, { recursive: true, force: true }); }
  }
}

if (import.meta.main) {
  try {
    assert.equal(process.argv.length, 3);
    console.log(JSON.stringify(await trial(resolve(process.argv[2])), null, 2));
  } catch (error) {
    const line = error.stack?.match(/check-payment-restart\.mjs:(\d+):/)?.[1] ?? 'unknown';
    console.error('Payment restart check failed during ' + phase + ' at line ' + line);
    process.exitCode = 1;
  }
}
