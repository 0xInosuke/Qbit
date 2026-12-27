// Only the disconnected controller can sign, mine and disconnect blocks.
// The separate status process reads the original payment through all six stages.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDemoWallet, fundDemoWallet, startDemoLab } from '../shared/demo-lab.mjs';
import { quiet } from '../wallet/server.mjs';

const cli = fileURLToPath(new URL('../core/payment-status.mjs', import.meta.url));
const build = new URL('../evidence/v0.11-dev.6/build.json', import.meta.url);
const { binarySha256 } = JSON.parse(readFileSync(build));
const sats = value => Math.round(value * 100_000_000);
const fee = 2_910;
const paid = 700_000_000;
const later = 250_000_000;
const change = 5_000_000_000 - paid - fee;
const remainder = change - later - fee;
let stage = 'setup';

function balance(spendableSats, pendingSats, reserve) {
  return { spendableSats, pendingSats, reserve };
}

export function verifyChangeTrial(report) {
  const { node, completedUTC, inputTxid, txid, childTxid, funded, original, replacement, final } = report;
  const ids = [inputTxid, txid, childTxid, funded, original, replacement, final];
  assert.match(node, /^v24\.\d+\.\d+$/);
  assert.equal(new Date(completedUTC).toISOString(), completedUTC);
  for (const id of ids) assert.match(id, /^[a-f0-9]{64}$/);
  assert.equal(new Set(ids).size, ids.length);

  function expected(tip, status, pool, payer, receiver, outcome) {
    const pending = tip === funded;
    const unspentOnChainSats = pending || status === 'spent-on-chain' ? 0 : change;
    const unspentWithPoolSats = pool.includes(childTxid) ? 0 : pending ? change : unspentOnChainSats;
    return {
      height: pending ? 101 : tip === final ? 103 : 102, tip,
      blockHash: pending ? null : tip === original ? original : replacement,
      confirmations: pending ? 0 : tip === final ? 2 : 1, pool,
      previousBlock: outcome ? { hash: original, height: 102, active: tip === original, outcome } : null,
      changeOutput: { status, unspentOnChainSats, unspentWithPoolSats }, payer, receiver,
      confirmedDebitSats: pending ? 0 : paid + fee, pendingDebitSats: pending ? paid + fee : 0,
    };
  }
  const waiting = [balance(0, change, 14), balance(0, paid, 15)];
  const settled = [balance(change, 0, 14), balance(paid, 0, 15)];
  function spendAt(tip) {
    const confirmed = tip === final;
    return {
      tip,
      changeSpend: {
        txid: childTxid, status: confirmed ? 'confirmed' : 'pending',
        confirmations: Number(confirmed), blockHash: confirmed ? final : null,
        amountSats: later, feeSats: fee, changeSats: remainder, inputCount: 1,
      },
      rejected: { txid: inputTxid, refused: true, emptyOutput: true, unchangedOnRead: true },
    };
  }
  assert.deepEqual(report, {
    result: 'pass', node, completedUTC, binarySha256, inputTxid, txid, childTxid,
    funded, original, replacement, final, amountSats: paid, feeSats: fee, changeSats: change,
    childAmountSats: later, childFeeSats: fee, childChangeSats: remainder,
    observations: [
      expected(funded, 'pending', [txid], ...waiting),
      expected(original, 'confirmed', [], ...settled, 'unchanged'),
      expected(funded, 'pending', [txid], ...waiting, 'disconnected'),
      expected(replacement, 'confirmed', [], ...settled, 'reconfirmed'),
      expected(replacement, 'spent-in-pool', [childTxid],
        balance(0, remainder, 13), balance(paid, later, 14), 'reconfirmed'),
      expected(final, 'spent-on-chain', [],
        balance(remainder, 0, 13), balance(paid + later, 0, 14), 'reconfirmed'),
    ],
    // v0.11-dev.11 recorded the change views without identifying the spender.
    ...(Object.hasOwn(report, 'changeSpends') && { changeSpends: [spendAt(replacement), spendAt(final)] }),
    locked: true, unchangedOnRead: true, disconnected: true, level4: true, cleanShutdown: true,
  });
  return ids;
}

export function verifySpendTrial(report) {
  assert.ok(Object.hasOwn(report, 'changeSpends'), 'Missing change spend observations');
  return verifyChangeTrial(report);
}

function invoke({ datadir, port }, txid, prior, spentBy) {
  const args = [cli, '--datadir', datadir, '--rpcport', String(port), '--change'];
  if (prior) args.push('--previous-block', prior);
  if (spentBy) args.push('--spent-by', spentBy);
  const child = spawnSync(process.execPath, [...args, 'payer', txid], {
    input: '', encoding: 'utf8', timeout: 45_000,
  });
  const output = child.stdout + child.stderr;
  assert.ok(!output.includes(datadir));
  assert.doesNotMatch(output, /__cookie__|passphrase|review_id|txinwitness|scriptPubKey|"hex"/i);
  return child;
}

function lookup(lab, txid, prior, spentBy) {
  const child = invoke(lab, txid, prior, spentBy);
  assert.equal(child.status, 0);
  assert.equal(child.stderr, '');
  return JSON.parse(child.stdout);
}

async function checkpoint({ rpc, payer, receiver }) {
  await rpc('syncwithvalidationinterfacequeue');
  const { blocks: height, bestblockhash: tip } = await rpc('getblockchaininfo');
  const pool = await rpc('getrawmempool', false, true);
  const funds = async wallet => {
    const row = await wallet.client('getqbitbalance');
    assert.equal(row.wallet_locked, true);
    return balance(sats(row.spendable), sats(row.unconfirmed), row.reserve);
  };
  return { height, tip, pool, payer: await funds(payer), receiver: await funds(receiver) };
}

async function observe(lab, txid, prior) {
  const before = await checkpoint(lab);
  const view = lookup(lab, txid, prior);
  const { height, tip, pool, payer, receiver } = before;
  assert.equal(view.txid, txid);
  assert.equal(view.height, height);
  assert.equal(view.tip, tip);
  assert.equal(view.status, pool.txids.includes(txid) ? 'pending' : 'confirmed');
  assert.equal(view.walletLocked, true);
  assert.equal(view.retry, false);
  assert.deepEqual([view.amountSats, view.feeSats, view.changeSats], [paid, fee, change]);
  const unspent = async includePool => {
    const output = await lab.rpc('gettxout', txid, 1, includePool);
    return output === null ? 0 : sats(output.value);
  };
  assert.equal(view.changeOutput.unspentOnChainSats, await unspent(false));
  assert.equal(view.changeOutput.unspentWithPoolSats, await unspent(true));
  assert.deepEqual(await checkpoint(lab), before);
  const { blockHash, confirmations, previousBlock = null, changeOutput } = view;
  const { confirmedDebitSats, pendingDebitSats } = view.reconciliation;
  return { height, tip, blockHash, confirmations, pool: pool.txids, previousBlock, changeOutput,
    payer, receiver, confirmedDebitSats, pendingDebitSats };
}

async function observeSpend(lab, txid, prior, childTxid, inputTxid) {
  const before = await checkpoint(lab);
  const parent = lookup(lab, txid, prior);
  const { changeSpend, ...same } = lookup(lab, txid, prior, childTxid);
  assert.deepEqual(same, parent);
  assert.equal(parent.tip, before.tip);
  assert.equal(changeSpend.txid, childTxid);
  assert.deepEqual(await checkpoint(lab), before);

  // The funding transaction is known to this wallet and cannot spend its descendant.
  const wrong = invoke(lab, txid, prior, inputTxid);
  assert.equal(wrong.status, 1);
  assert.equal(wrong.stdout, '');
  assert.match(wrong.stderr, /Cannot verify payment/);
  for (const id of [txid, prior, childTxid, inputTxid]) assert.ok(!wrong.stderr.includes(id));
  assert.deepEqual(await checkpoint(lab), before);
  return {
    tip: before.tip, changeSpend,
    rejected: { txid: inputTxid, refused: true, emptyOutput: true, unchangedOnRead: true },
  };
}

async function send({ payer, receiver }, amount) {
  const args = ['reviewqbit', await receiver.newAddress(), amount, 2];
  const plan = await payer.client(...args);
  const result = await payer.unlocked(wallet => wallet(...args, plan.review_id));
  assert.deepEqual(result, { ...plan, sent: true });
  return plan;
}

async function exercise(lab) {
  const { rpc, payer } = lab;
  const miner = await fundDemoWallet(rpc, await payer.newAddress(), 1);
  const funded = await rpc('getbestblockhash');
  stage = 'first payment';
  const payment = await send(lab, '7');
  const { txid, coins: [{ txid: inputTxid }] } = payment;
  assert.deepEqual(payment.coins, [{ txid: inputTxid, vout: 0, amount: 50 }]);
  const signed = await rpc('getrawtransaction', txid);
  const observations = [await observe(lab, txid)];
  stage = 'original confirmation';
  const [original] = await rpc('generatetoaddress', 1, miner);
  assert.ok(await rpc('getrawtransaction', txid, false, original) === signed);
  observations.push(await observe(lab, txid, original));

  stage = 'rollback';
  await rpc('invalidateblock', original);
  assert.ok(await rpc('getrawtransaction', txid) === signed);
  observations.push(await observe(lab, txid, original));
  stage = 'replacement confirmation';
  const other = await rpc('decodescript', '0014' + randomBytes(20).toString('hex'));
  const [replacement] = await rpc('generatetoaddress', 1, other.address);
  assert.ok(await rpc('getrawtransaction', txid, false, replacement) === signed);
  observations.push(await observe(lab, txid, original));

  stage = 'pending child';
  const child = await send(lab, '2.5');
  assert.deepEqual(child.coins, [{ txid, vout: 1, amount: payment.change }]);
  observations.push(await observe(lab, txid, original));
  const changeSpends = [await observeSpend(lab, txid, original, child.txid, inputTxid)];
  stage = 'confirmed child';
  const [final] = await rpc('generatetoaddress', 1, miner);
  const mined = await rpc('getrawtransaction', child.txid, true, final);
  assert.deepEqual(mined.vin.map(v => [v.txid, v.vout]), [[txid, 1]]);
  assert.deepEqual(mined.vout.map(v => sats(v.value)), [later, remainder]);
  observations.push(await observe(lab, txid, original));
  changeSpends.push(await observeSpend(lab, txid, original, child.txid, inputTxid));
  return {
    inputTxid, txid, childTxid: child.txid, funded, original, replacement, final, observations, changeSpends,
    amountSats: sats(payment.amount), feeSats: sats(payment.fee), changeSats: sats(payment.change),
    childAmountSats: sats(child.amount), childFeeSats: sats(child.fee), childChangeSats: sats(child.change),
  };
}

async function trial(binary) {
  quiet();
  assert.ok(process.env.NODE_USE_ENV_PROXY !== '1' &&
    ![process.env.NODE_OPTIONS, ...process.execArgv].some(flag => /--use[-_]env[-_]proxy/.test(flag)));
  assert.equal(createHash('sha256').update(readFileSync(binary)).digest('hex'), binarySha256);
  const lab = await startDemoLab(binary, 'qbit-change-', async settings => ({
    ...settings,
    payer: await createDemoWallet(settings.rpc, 'payer', 60),
    receiver: await createDemoWallet(settings.rpc, 'receiver', 60),
  }));
  let result;
  try {
    const { rpc } = lab;
    assert.equal((await rpc('getnetworkinfo')).networkactive, false);
    result = await exercise(lab);
    assert.equal((await rpc('getnetworkinfo')).networkactive, false);
    assert.deepEqual(await rpc('getpeerinfo'), []);
    assert.equal(await rpc('verifychain', 4, 0), true);
  } finally {
    await lab.close();
  }
  stage = 'replay';
  const report = {
    result: 'pass', node: process.version, completedUTC: new Date().toISOString(), binarySha256,
    ...result, locked: true, unchangedOnRead: true, disconnected: true, level4: true, cleanShutdown: true,
  };
  verifySpendTrial(report);
  return report;
}

if (import.meta.main) {
  try {
    assert.equal(process.argv.length, 3);
    console.log(JSON.stringify(await trial(resolve(process.argv[2])), null, 2));
  } catch (error) {
    const line = error.stack?.match(/check-payment-change\.mjs:(\d+):/)?.[1] ?? '?';
    console.error('Payment change trial failed during ' + stage + ' at line ' + line);
    process.exitCode = 1;
  }
}
