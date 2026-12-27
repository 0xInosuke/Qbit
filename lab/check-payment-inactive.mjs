// Two disconnected regtest processes. Only this controller copies blocks or
// re-enters a signed transaction. The status CLI never handles an approval.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { start } from '../core/test-core.mjs';
import { createDemoWallet, fundDemoWallet } from '../shared/demo-lab.mjs';
import { quiet } from '../wallet/server.mjs';
import { interruptForRecovery, startPaused } from './start-recovery.mjs';

const cli = fileURLToPath(new URL('../core/payment-status.mjs', import.meta.url));
const manifest = new URL('../evidence/v0.11-dev.6/build.json', import.meta.url);
const { binarySha256 } = JSON.parse(readFileSync(manifest));
const coin = 100_000_000;
const inputSats = 50 * coin;
const amountSats = 250_000_000;
const feeSats = 2_910;
const debit = amountSats + feeSats;
const changeSats = inputSats - debit;
let stage = 'setup';

function expected(status) {
  const confirmed = status === 'confirmed';
  const pending = status === 'pending';
  return {
    status, height: confirmed ? 102 : 101, confirmations: Number(confirmed),
    poolSize: Number(pending),
    payerSpendableSats: confirmed ? changeSats : 0, payerPendingSats: pending ? changeSats : 0,
    receiverSpendableSats: confirmed ? amountSats : 0, receiverPendingSats: pending ? amountSats : 0,
    reconciliation: {
      inputCount: 1, unspentOnChain: Number(!confirmed), unspentWithPool: Number(status === 'inactive'),
      confirmedDebitSats: confirmed ? debit : 0, pendingDebitSats: pending ? debit : 0,
    },
  };
}

export function verifyInactive(report) {
  const { node, completedUTC, inputTxid, txid, wtxid, funded, mined } = report;
  assert.match(node, /^v24\.\d+\.\d+$/);
  assert.equal(new Date(completedUTC).toISOString(), completedUTC);
  const ids = [binarySha256, inputTxid, txid, wtxid, funded.tip, funded.utxoHash, mined.tip, mined.utxoHash];
  for (const id of ids) assert.match(id, /^[0-9a-f]{64}$/);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(report, {
    result: 'pass', node, completedUTC, binarySha256, inputTxid, txid, wtxid,
    inputSats, amountSats, feeSats, changeSats,
    funded: { height: 101, tip: funded.tip, utxoHash: funded.utxoHash },
    mined: { height: 102, tip: mined.tip, utxoHash: mined.utxoHash },
    observations: {
      beforeCrash: expected('pending'), walletOnly: expected('inactive'),
      reentered: expected('pending'), imported: expected('confirmed'), restarted: expected('confirmed'),
    },
    signal: 'SIGKILL', restarts: 2, dumpAbsentAtBothInterruptions: true,
    walletBroadcastOnRestart: false, approvals: 1, identicalBytes: true,
    walletFreeMiner: true, matchedLedgers: true, disconnected: true, level4: true,
    payerReserve: [15, 14], receiverReserve: 15, lockedOnRead: true,
    unchangedOnRead: true, cleanShutdown: true,
  });
  return ids.slice(1);
}

async function ledger(rpc) {
  assert.equal((await rpc('getnetworkinfo')).networkactive, false);
  assert.deepEqual(await rpc('getpeerinfo'), []);
  assert.equal(await rpc('verifychain', 4, 0), true);
  const { height, bestblock: tip, hash_serialized_3: utxoHash } = await rpc('gettxoutsetinfo', 'hash_serialized_3');
  return { height, tip, utxoHash };
}

async function importBlock(source, target, hash) {
  assert.equal(await target('submitblock', await source('getblock', hash, 0)), null);
  assert.equal(await target('getbestblockhash'), hash);
}

async function balance(wallet, reserve, spendable = 0, pending = 0) {
  assert.equal((await wallet('getwalletinfo')).unlocked_until, 0);
  const funds = await wallet('getqbitbalance');
  assert.deepEqual(funds, {
    spendable: spendable / coin, unconfirmed: pending / coin, locked: 0, immature: 0,
    wallet_locked: true, reserve,
  });
  return funds;
}

async function prepare(rpc, miner) {
  const payer = await createDemoWallet(rpc, 'payer', 60);
  const receiver = await createDemoWallet(rpc, 'receiver', 60);
  const address = await fundDemoWallet(rpc, await payer.newAddress(), 1);
  const args = [await receiver.newAddress(), '2.5', 2];
  // Flush the funded chainstate before approval. Neither node imports a wallet
  // or chainstate from the other, and neither can establish a peer connection.
  const funded = await ledger(rpc);
  assert.equal(funded.height, 101);
  assert.deepEqual(await miner('listwallets'), []);
  for (let height = 1; height <= funded.height; height++) {
    await importBlock(rpc, miner, await rpc('getblockhash', height));
  }
  assert.deepEqual(await ledger(miner), funded);
  const plan = await payer.client('reviewqbit', ...args);
  const { txid, coins: [{ txid: inputTxid }] } = plan;
  assert.deepEqual(plan.coins, [{ txid: inputTxid, vout: 0, amount: 50 }]);
  assert.equal(plan.tip, funded.tip);
  assert.equal(plan.sent, false);
  await balance(payer.client, 15, inputSats);
  await balance(receiver.client, 15);
  assert.deepEqual(await rpc('getrawmempool'), []);
  const sent = await payer.unlocked(call => call('reviewqbit', ...args, plan.review_id));
  assert.equal(sent.sent, true);
  assert.equal(sent.txid, txid);
  const { hex, hash: wtxid, vin, vout } = await rpc('getrawtransaction', txid, true);
  assert.deepEqual(vin.map(input => [input.txid, input.vout]), [[inputTxid, 0]]);
  assert.deepEqual(vout.map(output => output.value), [amountSats / coin, changeSats / coin]);
  assert.equal(vout[0].scriptPubKey.address, args[0]);
  return { funded, address, inputTxid, txid, wtxid, hex };
}

async function restart(node, binary, dir, state) {
  await interruptForRecovery(node, dir);
  const next = await startPaused(binary, dir);
  try {
    const { rpc } = next;
    const deadline = Date.now() + 30_000;
    while (!(await rpc('getmempoolinfo')).loaded) {
      assert.ok(Date.now() < deadline);
      await delay(100);
    }
    assert.deepEqual(await ledger(rpc), state);
    assert.deepEqual(await rpc('listwallets'), []);
    assert.deepEqual(await rpc('getrawmempool'), []);
    for (const name of ['payer', 'receiver']) {
      await rpc('loadwallet', name);
      await rpc('syncwithvalidationinterfacequeue');
      assert.deepEqual(await rpc('getrawmempool'), []);
    }
    return next;
  } catch (error) {
    await next.shutdown();
    throw error;
  }
}

async function checkCoins(rpc, { inputTxid, txid }, status) {
  for (const includePool of [false, true]) {
    const spent = status === 'confirmed' || (includePool && status === 'pending');
    const value = async (id, index) => (await rpc('gettxout', id, index, includePool))?.value ?? null;
    assert.equal(await value(inputTxid, 0), spent ? null : 50);
    assert.equal(await value(txid, 0), spent ? amountSats / coin : null);
    assert.equal(await value(txid, 1), spent ? changeSats / coin : null);
  }
}

// Verify both wallets and the underlying coins before and after every CLI call.
// An inactive wallet spend can exclude a coin that the ledger still holds.
async function checkpoint(rpc, payment, status, state) {
  const { txid, wtxid, hex } = payment;
  const confirmed = status === 'confirmed';
  const pending = status === 'pending';
  await rpc('syncwithvalidationinterfacequeue');
  assert.equal(await rpc('getbestblockhash'), state.tip);
  const pool = await rpc('getrawmempool', false, true);
  assert.deepEqual(pool.txids, pending ? [txid] : []);
  const payer = rpc.wallet('payer');
  const debits = await balance(payer, 14, confirmed ? changeSats : 0, pending ? changeSats : 0);
  const credits = await balance(rpc.wallet('receiver'), 15, confirmed ? amountSats : 0, pending ? amountSats : 0);
  const record = await payer('gettransaction', txid);
  assert.equal(record.txid, txid);
  assert.equal(record.wtxid, wtxid);
  assert.equal(record.hex, hex);
  assert.equal(record.confirmations, Number(confirmed));
  if (pending) assert.equal(await rpc('getrawtransaction', txid), hex);
  if (confirmed) assert.equal(await rpc('getrawtransaction', txid, false, state.tip), hex);
  await checkCoins(rpc, payment, status);
  return { pool, debits, credits };
}

async function observe(node, dir, payment, status, state) {
  const { txid } = payment;
  const before = await checkpoint(node.rpc, payment, status, state);
  const child = spawnSync(process.execPath, [
    cli, '--datadir', dir, '--rpcport', String(node.port), '--reconcile', 'payer', txid,
  ], { encoding: 'utf8', input: '', timeout: 45_000 });
  assert.equal(child.status, 0);
  assert.equal(child.stderr, '');
  const view = JSON.parse(child.stdout);
  assert.deepEqual(await checkpoint(node.rpc, payment, status, state), before);
  const confirmed = status === 'confirmed';
  assert.deepEqual(view, {
    txid, status, conflictSource: null, height: state.height, tip: state.tip, confirmations: Number(confirmed),
    blockHeight: confirmed ? state.height : null, blockHash: confirmed ? state.tip : null,
    amountSats, feeSats, changeSats, vsize: 1455, abandoned: false, walletLocked: true, retry: false,
    warning: 'Local observation only. Do not repeat a payment based on this check.',
    reconciliation: view.reconciliation,
  });
  const { pool, debits, credits } = before;
  const sats = value => Math.round(value * coin);
  const observation = {
    status: view.status, height: view.height, confirmations: view.confirmations,
    poolSize: pool.txids.length,
    payerSpendableSats: sats(debits.spendable), payerPendingSats: sats(debits.unconfirmed),
    receiverSpendableSats: sats(credits.spendable), receiverPendingSats: sats(credits.unconfirmed),
    reconciliation: view.reconciliation,
  };
  assert.deepEqual(observation, expected(status));
  return observation;
}

async function reenter(rpc, { txid, wtxid, hex }) {
  const [check] = await rpc('testmempoolaccept', [hex]);
  assert.equal(check.allowed, true);
  assert.equal(check.txid, txid);
  assert.equal(check.wtxid, wtxid);
  assert.deepEqual(await rpc('getrawmempool'), []);
  assert.equal(await rpc('sendrawtransaction', hex), txid);
  assert.equal(await rpc('getrawtransaction', txid), hex);
}

async function run(binary) {
  quiet();
  assert.ok(process.env.NODE_USE_ENV_PROXY !== '1' &&
    ![process.env.NODE_OPTIONS, ...process.execArgv].some(flag => /--use[-_]env[-_]proxy/.test(flag)));
  assert.equal(createHash('sha256').update(readFileSync(binary)).digest('hex'), binarySha256);
  const root = mkdtempSync(join(tmpdir(), 'qbit-inactive-'));
  const dir = join(root, 'sender');
  const other = join(root, 'miner');
  let node, miner, report;
  try {
    mkdirSync(dir, { mode: 0o700 });
    mkdirSync(other, { mode: 0o700 });
    node = await start(binary, dir);
    miner = await start(binary, other);
    stage = 'funding and approval';
    const payment = await prepare(node.rpc, miner.rpc);
    const { funded, inputTxid, txid, wtxid } = payment;
    const inspect = (status, state = funded) => observe(node, dir, payment, status, state);
    const observations = {};
    stage = 'initial mempool';
    observations.beforeCrash = await inspect('pending');
    stage = 'wallet-only restart';
    node = await restart(node, binary, dir, funded);
    observations.walletOnly = await inspect('inactive');
    stage = 'original transaction re-entry';
    await reenter(node.rpc, payment);
    observations.reentered = await inspect('pending');

    stage = 'independent confirmation';
    await reenter(miner.rpc, payment);
    const [hash] = await miner.rpc('generatetoaddress', 1, payment.address);
    assert.deepEqual((await miner.rpc('getblock', hash)).tx.slice(1), [txid]);
    assert.equal(await miner.rpc('getrawtransaction', txid, false, hash), payment.hex);
    assert.deepEqual(await miner.rpc('listwallets'), []);
    await checkCoins(miner.rpc, payment, 'confirmed');
    const mined = await ledger(miner.rpc);
    await importBlock(miner.rpc, node.rpc, hash);
    assert.deepEqual(await ledger(node.rpc), mined);
    observations.imported = await inspect('confirmed', mined);
    stage = 'confirmed restart';
    node = await restart(node, binary, dir, mined);
    observations.restarted = await inspect('confirmed', mined);
    report = {
      result: 'pass', node: process.version, binarySha256, inputTxid, txid, wtxid,
      inputSats, amountSats, feeSats, changeSats, funded, mined, observations,
      signal: 'SIGKILL', restarts: 2, dumpAbsentAtBothInterruptions: true,
      walletBroadcastOnRestart: false, approvals: 1, identicalBytes: true,
      walletFreeMiner: true, matchedLedgers: true, disconnected: true, level4: true,
      payerReserve: [15, 14], receiverReserve: 15, lockedOnRead: true, unchangedOnRead: true,
    };
  } finally {
    try {
      const codes = await Promise.all([node?.shutdown(), miner?.shutdown()]);
      if (report) assert.deepEqual(codes, [0, 0]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  stage = 'evidence';
  report.completedUTC = new Date().toISOString();
  report.cleanShutdown = true;
  verifyInactive(report);
  return report;
}

if (import.meta.main) {
  try {
    assert.equal(process.argv.length, 3);
    console.log(JSON.stringify(await run(resolve(process.argv[2])), null, 2));
  } catch (error) {
    const line = error.stack?.match(/check-payment-inactive\.mjs:(\d+):/)?.[1] ?? '?';
    const code = Number.isInteger(error.code) ? ' RPC ' + error.code : '';
    console.error('Inactive payment trial failed during ' + stage + ' at line ' + line + code);
    process.exitCode = 1;
  }
}
