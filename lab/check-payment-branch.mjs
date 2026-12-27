// Three offline review daemons. Only wallet-free miners receive the original
// signed bytes. After the payer exits, it learns the result solely from blocks.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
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
const { binarySha256 } = JSON.parse(readFileSync(new URL('../evidence/v0.11-dev.6/build.json', import.meta.url)));
const coin = 100_000_000;
const inputSats = 50 * coin;
const feeSats = 2_910;
const originalSats = 250_000_000;
const rivalSats = 350_000_000;
const change = amount => inputSats - amount - feeSats;
let phase = 'setup';

function expectedView(state, activeTxid, amount, originalWins) {
  const depth = state.height - 101;
  return {
    tip: state.tip, height: state.height, activeTxid, poolSize: 0,
    originalDepth: originalWins ? depth : -depth, rivalDepth: originalWins ? -depth : depth,
    payerSats: change(amount), receiverSats: amount,
    confirmedDebitSats: amount + feeSats, pendingDebitSats: 0,
  };
}

export function verifyBranch(report) {
  const { node, completedUTC, inputTxid, original, rival, funded, first, second, extended } = report;
  assert.match(node, /^v24\.\d+\.\d+$/);
  assert.equal(new Date(completedUTC).toISOString(), completedUTC);
  const ids = [inputTxid, original.txid, original.wtxid, rival.txid, rival.wtxid];
  const ledgerAt = (ledger, height) => {
    const { tip, utxoHash } = ledger;
    ids.push(tip, utxoHash);
    return { height, tip, utxoHash, work: 2 * (height + 1) };
  };
  const payment = ({ txid, wtxid }, amountSats) => ({ txid, wtxid, amountSats, changeSats: change(amountSats) });
  const initial = expectedView(first, original.txid, originalSats, true);
  const final = expectedView(extended, rival.txid, rivalSats, false);
  assert.deepEqual(report, {
    result: 'pass', node, completedUTC, binarySha256, inputTxid, inputSats, feeSats,
    original: payment(original, originalSats), rival: payment(rival, rivalSats),
    funded: ledgerAt(funded, 101), first: ledgerAt(first, 102),
    second: ledgerAt(second, 102), extended: ledgerAt(extended, 103),
    observations: { original: initial, equalWork: initial, higherWork: final, restarted: final },
    signal: 'SIGKILL', interruptions: 2, dumpAbsent: true, walletBroadcastOnRestart: false,
    approvals: 2, payerResubmissions: 0, minedWhilePayerDown: true, walletFreeMiners: 2,
    comparisons: 8, lockedOnRead: true, unchangedOnRead: true, allLedgersMatched: true,
    disconnected: true, level4: true, cleanShutdown: true,
  });
  for (const id of ids) assert.match(id, /^[0-9a-f]{64}$/);
  assert.equal(new Set([binarySha256, ...ids]).size, ids.length + 1);
  return ids;
}

async function ledger(rpc) {
  assert.equal((await rpc('getnetworkinfo')).networkactive, false);
  assert.deepEqual(await rpc('getpeerinfo'), []);
  assert.equal(await rpc('verifychain', 4, 0), true);
  const { height, bestblock: tip, hash_serialized_3: utxoHash } = await rpc('gettxoutsetinfo', 'hash_serialized_3');
  const work = Number(BigInt('0x' + (await rpc('getblockheader', tip)).chainwork));
  return { height, tip, utxoHash, work };
}

async function signReview(rpc, payer, receiver, amountSats) {
  const args = [await receiver.newAddress(), String(amountSats / coin), 2];
  const plan = await payer.client('reviewqbit', ...args);
  const { txid, coins: [{ txid: inputTxid }] } = plan;
  assert.deepEqual(plan.coins, [{ txid: inputTxid, vout: 0, amount: 50 }]);
  assert.equal(plan.sent, false);
  assert.equal(plan.fee, feeSats / coin);
  const sent = await payer.unlocked(call => call('reviewqbit', ...args, plan.review_id));
  assert.equal(sent.sent, true);
  assert.equal(sent.txid, txid);
  assert.deepEqual(await rpc('getrawmempool'), [txid]);
  const { hash: wtxid, hex, vin, vout } = await rpc('getrawtransaction', txid, true);
  const changeSats = change(amountSats);
  assert.deepEqual(vin.map(v => [v.txid, v.vout]), [[inputTxid, 0]]);
  assert.deepEqual(vout.map(v => [v.scriptPubKey.address, v.value]), [
    [args[0], amountSats / coin], [plan.change_address, changeSats / coin],
  ]);
  return { inputTxid, hex, summary: { txid, wtxid, amountSats, changeSats } };
}

async function prepare(rpc, miners) {
  const payer = await createDemoWallet(rpc, 'payer', 60);
  const receiver = await createDemoWallet(rpc, 'receiver', 60);
  await fundDemoWallet(rpc, await payer.newAddress(), 1);
  const original = await signReview(rpc, payer, receiver, originalSats);

  // Evict by making the reward immature. Only the controller abandons this
  // test payment. The status command has no wallet write operations.
  await rpc('invalidateblock', await rpc('getblockhash', 100));
  await rpc('syncwithvalidationinterfacequeue');
  assert.deepEqual(await rpc('getrawmempool'), []);
  await payer.client('abandontransaction', original.summary.txid);
  const address = (await rpc('decodescript', '0014' + randomBytes(20).toString('hex'))).address;
  await rpc('generatetoaddress', 2, address);
  await rpc('syncwithvalidationinterfacequeue');
  const rival = await signReview(rpc, payer, receiver, rivalSats);
  assert.equal(original.inputTxid, rival.inputTxid);
  const funded = await ledger(rpc);
  assert.equal(funded.height, 101);
  for (let h = 1; h <= funded.height; h++) {
    const raw = await rpc('getblock', await rpc('getblockhash', h), 0);
    for (const miner of miners) assert.equal(await miner('submitblock', raw), null);
  }
  for (const [i, miner] of miners.entries()) {
    assert.deepEqual(await ledger(miner), funded);
    assert.deepEqual(await miner('listwallets'), []);
    const { hex, summary } = [original, rival][i];
    assert.equal(await miner('sendrawtransaction', hex), summary.txid);
    assert.deepEqual(await miner('getrawmempool'), [summary.txid]);
  }
  return { address, funded, original, rival };
}

async function mine(miner, address, payment) {
  const [hash] = await miner('generatetoaddress', 1, address);
  const ids = (await miner('getblock', hash)).tx.slice(1);
  assert.deepEqual(ids, payment ? [payment.summary.txid] : []);
  if (payment) assert.equal(await miner('getrawtransaction', payment.summary.txid, false, hash), payment.hex);
  assert.deepEqual(await miner('listwallets'), []);
  assert.deepEqual(await miner('getrawmempool'), []);
  return ledger(miner);
}

async function load(rpc, expected) {
  const deadline = Date.now() + 30_000;
  while (!(await rpc('getmempoolinfo')).loaded) {
    assert.ok(Date.now() < deadline);
    await delay(100);
  }
  assert.deepEqual(await ledger(rpc), expected);
  assert.deepEqual(await rpc('listwallets'), []);
  assert.deepEqual(await rpc('getrawmempool'), []);
  for (const name of ['payer', 'receiver']) {
    await rpc('loadwallet', name);
    await rpc('syncwithvalidationinterfacequeue');
    assert.deepEqual(await rpc('getrawmempool'), []);
  }
}

async function importBlock(target, source, block, tied = false) {
  const raw = await source('getblock', block.tip, 0);
  const result = await target('submitblock', raw);
  // Core has not yet validated scripts on the equal-work side chain.
  assert.equal(result, tied ? 'inconclusive' : null);
  assert.equal(await target('getblock', block.tip, 0), raw);
  assert.equal((await target('getblockheader', block.tip)).confirmations, tied ? -1 : 1);
  await target('syncwithvalidationinterfacequeue');
}

async function walletFunds(rpc, name, expected, reserve) {
  const wallet = rpc.wallet(name);
  assert.equal((await wallet('getwalletinfo')).unlocked_until, 0);
  const funds = await wallet('getqbitbalance');
  assert.deepEqual(funds, {
    wallet_locked: true, reserve, spendable: expected / coin, locked: 0, unconfirmed: 0, immature: 0,
  });
  return Math.round(funds.spendable * coin);
}

async function checkpoint(rpc, state, winner, loser) {
  assert.deepEqual(await ledger(rpc), state);
  const pool = await rpc('getrawmempool', false, true);
  assert.deepEqual(pool.txids, []);
  const { txid, amountSats, changeSats } = winner.summary;
  const block = await rpc('getblockhash', 102);
  assert.equal(await rpc('getrawtransaction', txid, false, block), winner.hex);
  for (const includePool of [false, true]) {
    assert.equal(await rpc('gettxout', winner.inputTxid, 0, includePool), null);
    for (const [index, value] of [amountSats, changeSats].entries()) {
      assert.equal((await rpc('gettxout', txid, index, includePool)).value, value / coin);
      assert.equal(await rpc('gettxout', loser.summary.txid, index, includePool), null);
    }
  }
  const payerSats = await walletFunds(rpc, 'payer', changeSats, 13);
  const receiverSats = await walletFunds(rpc, 'receiver', amountSats, 14);
  return { pool, block, payerSats, receiverSats };
}

function compare(node, dir, payment, other, active, state, block) {
  const { txid, amountSats, changeSats } = payment.summary;
  const otherTxid = other.summary.txid;
  const confirmed = payment === active;
  const child = spawnSync(process.execPath, [
    cli, '--datadir', dir, '--rpcport', String(node.port), '--compare', otherTxid, 'payer', txid,
  ], { input: '', timeout: 45_000, encoding: 'utf8' });
  assert.equal(child.status, 0);
  assert.equal(child.stderr, '');
  const view = JSON.parse(child.stdout);
  const confirmedDebitSats = active.summary.amountSats + feeSats;
  assert.deepEqual(view, {
    txid, amountSats, changeSats, feeSats, vsize: 1455, height: state.height, tip: state.tip,
    status: confirmed ? 'confirmed' : 'conflicted', conflictSource: confirmed ? null : 'chain',
    confirmations: (confirmed ? 1 : -1) * (state.height - 101), abandoned: false,
    blockHeight: confirmed ? 102 : null, blockHash: confirmed ? block : null,
    walletLocked: true, retry: false, warning: 'Local observation only. Do not repeat a payment based on this check.',
    reconciliation: {
      inputCount: 1, unspentOnChain: 0, unspentWithPool: 0,
      confirmedDebitSats: confirmed ? confirmedDebitSats : 0, pendingDebitSats: 0,
    },
    comparison: {
      otherTxid, otherStatus: confirmed ? 'conflicted' : 'confirmed', activeTxid: active.summary.txid,
      sharedInputs: 1, confirmedDebitSats, pendingDebitSats: 0,
    },
  });
  return view;
}

async function observe(node, dir, payment, state, winner, loser) {
  const before = await checkpoint(node.rpc, state, winner, loser);
  const read = (a, b) => compare(node, dir, a, b, winner, state, before.block);
  const original = read(payment.original, payment.rival);
  assert.deepEqual(await checkpoint(node.rpc, state, winner, loser), before);
  const rival = read(payment.rival, payment.original);
  assert.deepEqual(await checkpoint(node.rpc, state, winner, loser), before);
  const { activeTxid, confirmedDebitSats, pendingDebitSats } = original.comparison;
  const { payerSats, receiverSats, pool } = before;
  return {
    tip: original.tip, height: original.height, activeTxid, poolSize: pool.txids.length,
    originalDepth: original.confirmations, rivalDepth: rival.confirmations,
    payerSats, receiverSats, confirmedDebitSats, pendingDebitSats,
  };
}

async function run(binary) {
  quiet();
  assert.ok(process.env.NODE_USE_ENV_PROXY !== '1' &&
    ![process.env.NODE_OPTIONS, ...process.execArgv].some(flag => /--use[-_]env[-_]proxy/.test(flag)));
  assert.equal(createHash('sha256').update(readFileSync(binary)).digest('hex'), binarySha256);
  const root = mkdtempSync(join(tmpdir(), 'qbit-branch-'));
  const dir = join(root, 'payer');
  let payer, a, b, report;
  try {
    for (const name of ['payer', 'a', 'b']) mkdirSync(join(root, name), { mode: 0o700 });
    payer = await start(binary, dir);
    a = await start(binary, join(root, 'a'));
    b = await start(binary, join(root, 'b'));
    phase = 'approval';
    const payment = await prepare(payer.rpc, [a.rpc, b.rpc]);
    const { funded, original, rival, address } = payment;
    await interruptForRecovery(payer, dir);

    phase = 'offline mining';
    const first = await mine(a.rpc, address, original);
    const second = await mine(b.rpc, address, rival);
    const extended = await mine(b.rpc, address);
    assert.equal(first.work, second.work);
    assert.notEqual(first.tip, second.tip);
    assert.ok(extended.work > first.work);

    phase = 'first confirmation';
    payer = await startPaused(binary, dir);
    await load(payer.rpc, funded);
    const inspect = (state, winner, loser) => observe(payer, dir, payment, state, winner, loser);
    const observations = {};
    await importBlock(payer.rpc, a.rpc, first);
    observations.original = await inspect(first, original, rival);

    phase = 'equal work';
    await importBlock(payer.rpc, b.rpc, second, true);
    observations.equalWork = await inspect(first, original, rival);

    phase = 'branch change';
    await importBlock(payer.rpc, b.rpc, extended);
    observations.higherWork = await inspect(extended, rival, original);
    await importBlock(a.rpc, b.rpc, second, true);
    await importBlock(a.rpc, b.rpc, extended);
    await interruptForRecovery(payer, dir);

    phase = 'final restart';
    payer = await startPaused(binary, dir);
    await load(payer.rpc, extended);
    observations.restarted = await inspect(extended, rival, original);
    for (const miner of [a.rpc, b.rpc]) {
      assert.deepEqual(await ledger(miner), extended);
      assert.deepEqual(await miner('getrawmempool'), []);
      assert.deepEqual(await miner('listwallets'), []);
    }
    report = {
      result: 'pass', node: process.version, binarySha256, inputTxid: original.inputTxid, inputSats, feeSats,
      original: original.summary, rival: rival.summary, funded, first, second, extended, observations,
      signal: 'SIGKILL', interruptions: 2, dumpAbsent: true, walletBroadcastOnRestart: false,
      approvals: 2, payerResubmissions: 0, minedWhilePayerDown: true, walletFreeMiners: 2,
      comparisons: 8, lockedOnRead: true, unchangedOnRead: true, allLedgersMatched: true,
      disconnected: true, level4: true,
    };
  } finally {
    try {
      const codes = await Promise.all([payer?.shutdown(), a?.shutdown(), b?.shutdown()]);
      if (report) assert.deepEqual(codes, [0, 0, 0]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  phase = 'evidence';
  report.completedUTC = new Date().toISOString();
  report.cleanShutdown = true;
  verifyBranch(report);
  return report;
}

if (import.meta.main) {
  try {
    assert.equal(process.argv.length, 3);
    console.log(JSON.stringify(await run(resolve(process.argv[2])), null, 2));
  } catch (error) {
    const line = error.stack?.match(/check-payment-branch\.mjs:(\d+):/)?.[1] ?? '?';
    const code = Number.isInteger(error.code) ? ' RPC ' + error.code : '';
    console.error('Payment branch trial failed during ' + phase + ' at line ' + line + code);
    process.exitCode = 1;
  }
}
