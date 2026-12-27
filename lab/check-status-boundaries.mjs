// Verify a locked payer's view against independent block and wallet observations.
// Signing and mining happen only in the disposable test controller.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDemoWallet, fundDemoWallet, startDemoLab } from '../shared/demo-lab.mjs';
import { quiet } from '../wallet/server.mjs';

const statusCLI = fileURLToPath(new URL('../core/payment-status.mjs', import.meta.url));
const evidence = path => JSON.parse(readFileSync(new URL('../evidence/' + path, import.meta.url)));
const binarySha256 = evidence('v0.11-dev.6/build.json').binarySha256;
const legacySha256 = evidence('v0.8/stability.json').daemon_sha256;
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const payerName = 'payer'.padEnd(64, 'x');
const receiverName = 'receiver';
const sats = value => Math.round(value * 100_000_000);
let phase = 'setup';

export function verifyStatusBoundaries(report) {
  const { node, completedUTC, noChange, twoInput } = report;
  assert.match(node, /^v24\.\d+\.\d+$/);
  assert.equal(new Date(completedUTC).toISOString(), completedUTC);
  assert.equal(noChange.inputs.length, 1);
  assert.equal(twoInput.inputs.length, 2);
  const ids = [binarySha256, legacySha256, noChange.txid, noChange.blockHash, ...noChange.inputs,
    twoInput.txid, twoInput.blockHash, ...twoInput.inputs];
  for (const id of ids) assert.match(id, /^[a-f0-9]{64}$/);
  assert.equal(new Set(ids).size, ids.length);

  assert.deepEqual(report, {
    result: 'pass', node, completedUTC, binarySha256, legacySha256, payerNameLength: 64,
    noChange: {
      inputs: noChange.inputs, txid: noChange.txid, blockHash: noChange.blockHash,
      amountSats: 4_999_956_228, feeSats: 43_772, changeSats: 0, vsize: 1412, rate: 30,
      observations: [['pending', 103, 0], ['confirmed', 104, 1], ['confirmed', 105, 2]],
    },
    twoInput: {
      inputs: twoInput.inputs, txid: twoInput.txid, blockHash: twoInput.blockHash,
      amountSats: 7_000_000_000, feeSats: 5626, changeSats: 2_999_994_374, vsize: 2813, rate: 2,
      observations: [['pending', 104, 0], ['confirmed', 105, 1]],
    },
    payerSats: 2_999_994_374, receiverSats: 11_999_956_228, reserves: [15, 15, 14],
    unlockedRefused: true, receiverRefused: true, legacyRefused: true, unchangedOnRead: true,
    locked: true, disconnected: true, level4: true, cleanShutdown: true,
  });
}

function lookup({ datadir, port }, name, txid, refused = false) {
  const args = [statusCLI, '--datadir', datadir, '--rpcport', String(port), name, txid];
  const result = spawnSync(process.execPath, args, { input: '', encoding: 'utf8', timeout: 60_000 });
  assert.equal(result.status, refused ? 1 : 0);
  const output = result.stdout + result.stderr;
  assert.ok(!output.includes(datadir) && !/__cookie__|passphrase|txinwitness|review_id|authorization/i.test(output));
  if (refused) {
    assert.equal(result.stdout, '');
    assert.ok(result.stderr.trim());
    return;
  }
  return JSON.parse(result.stdout);
}

async function isolated(rpc) {
  const network = await rpc('getnetworkinfo');
  assert.equal(network.networkactive, false);
  assert.equal(network.connections, 0);
  assert.deepEqual(await rpc('getpeerinfo'), []);
  assert.equal((await rpc('getblockchaininfo')).chain, 'regtest');
}

async function runLab(binary, action) {
  const lab = await startDemoLab(binary, 'qbit-status-edges-', async settings => settings);
  try {
    await isolated(lab.rpc);
    const payer = await createDemoWallet(lab.rpc, payerName, 60);
    const miner = await fundDemoWallet(lab.rpc, await payer.newAddress(), 3);
    const result = await action(lab, payer, miner);
    await isolated(lab.rpc);
    assert.equal(await lab.rpc('verifychain', 4, 0), true);
    return result;
  } finally {
    await lab.close();
  }
}

async function observe(lab, payment, blockHeight = null) {
  const { rpc } = lab;
  const snapshot = async () => ({
    tip: await rpc('getbestblockhash'),
    pool: await rpc('getrawmempool', false, true),
    payer: await rpc.wallet(payerName)('getqbitbalance'),
    receiver: await rpc.wallet(receiverName)('getqbitbalance'),
  });
  const before = await snapshot();
  const height = await rpc('getblockcount');
  const confirmations = blockHeight === null ? 0 : height - blockHeight + 1;
  const row = lookup(lab, payerName, payment.txid);
  assert.equal(row.txid, payment.txid);
  assert.equal(row.tip, before.tip);
  assert.equal(row.height, height);
  assert.equal(row.status, confirmations ? 'confirmed' : 'pending');
  assert.equal(row.confirmations, confirmations);
  assert.equal(row.blockHeight, blockHeight);
  assert.equal(row.blockHash, payment.blockHash ?? null);
  assert.equal(row.walletLocked, true);
  assert.equal(row.retry, false);
  for (const key of ['amountSats', 'feeSats', 'changeSats']) assert.equal(row[key], payment[key]);
  assert.deepEqual(before.pool.txids, confirmations ? [] : [payment.txid]);
  assert.ok(before.payer.wallet_locked && before.receiver.wallet_locked);
  // The recipient knows this transfer, but cannot report it as its own debit.
  const credit = await rpc.wallet(receiverName)('gettransaction', payment.txid);
  assert.equal(sats(credit.amount), payment.amountSats);
  lookup(lab, receiverName, payment.txid, true);
  assert.deepEqual(await snapshot(), before);
  payment.observations.push([row.status, row.height, row.confirmations]);
}

async function exercise(lab, payer, miner) {
  const { rpc } = lab;
  const receiver = await createDemoWallet(rpc, receiverName, 60);
  const reserve = async () => (await payer.client('getqbitbalance')).reserve;
  const reserves = [await reserve()];

  async function transfer(amount, rate) {
    phase = 'payment review';
    const address = await receiver.newAddress();
    const args = ['reviewqbit', address, amount, rate];
    const plan = await payer.client(...args);
    const paid = await payer.unlocked(wallet => wallet(...args, plan.review_id));
    assert.deepEqual(paid, { ...plan, sent: true });
    await rpc('syncwithvalidationinterfacequeue');
    const payment = {
      txid: plan.txid, inputs: plan.coins.map(coin => coin.txid),
      amountSats: sats(plan.amount), feeSats: sats(plan.fee), changeSats: sats(plan.change),
      vsize: plan.vsize, rate, observations: [],
    };
    phase = 'pending payment';
    await observe(lab, payment);
    phase = 'unlocked refusal';
    await payer.unlocked(async wallet => {
      lookup(lab, payerName, payment.txid, true);
      assert.ok((await wallet('getwalletinfo')).unlocked_until > 0);
    });

    phase = 'mined payment';
    [payment.blockHash] = await rpc('generatetoaddress', 1, miner);
    await rpc('syncwithvalidationinterfacequeue');
    const tx = await rpc('getrawtransaction', payment.txid, true, payment.blockHash);
    assert.equal(tx.vsize, plan.vsize);
    assert.deepEqual(tx.vin.map(i => [i.txid, i.vout]), plan.coins.map(c => [c.txid, c.vout]));
    const outputs = [[address, payment.amountSats]];
    if (plan.change) outputs.push([plan.change_address, payment.changeSats]);
    assert.deepEqual(tx.vout.map(o => [o.scriptPubKey.address, sats(o.value)]), outputs);
    const total = plan.coins.reduce((sum, coin) => sum + sats(coin.amount), 0);
    assert.equal(total - payment.amountSats - payment.changeSats, payment.feeSats);
    await observe(lab, payment, await rpc('getblockcount'));
    reserves.push(await reserve());
    return payment;
  }

  // Omitting a dust-sized change output raises the absolute fee above rate × vsize.
  const noChange = await transfer('49.99956228', 30);
  assert.ok(noChange.feeSats > noChange.rate * noChange.vsize);
  const twoInput = await transfer('70', 2);
  phase = 'second confirmation';
  await observe(lab, noChange, 104);
  const payerSats = sats((await payer.client('getqbitbalance')).spendable);
  const receiverSats = sats((await receiver.client('getqbitbalance')).spendable);
  assert.equal(payerSats + receiverSats + noChange.feeSats + twoInput.feeSats, 15_000_000_000);
  return { noChange, twoInput, payerSats, receiverSats, reserves };
}

async function trial(binary, legacy) {
  quiet();
  assert.ok(process.env.NODE_USE_ENV_PROXY !== '1' &&
    ![process.env.NODE_OPTIONS, ...process.execArgv].some(s => /--use[-_]env[-_]proxy/.test(s)));
  assert.equal(digest(binary), binarySha256);
  assert.equal(digest(legacy), legacySha256);
  const results = await runLab(binary, exercise);

  phase = 'legacy refusal';
  await runLab(legacy, async (lab, payer) => {
    const id = results.noChange.txid;
    await assert.rejects(payer.client('gettransaction', id), err => err.code === -5);
    await assert.rejects(payer.client('reviewqbit'), err => err.code === -32601);
    lookup(lab, payerName, id, true);
    assert.equal((await payer.client('getwalletinfo')).unlocked_until, 0);
  });

  const report = {
    result: 'pass', node: process.version, completedUTC: new Date().toISOString(),
    binarySha256, legacySha256, payerNameLength: payerName.length, ...results,
    unlockedRefused: true, receiverRefused: true, legacyRefused: true, unchangedOnRead: true,
    locked: true, disconnected: true, level4: true, cleanShutdown: true,
  };
  verifyStatusBoundaries(report);
  return report;
}

if (import.meta.main) {
  try {
    assert.equal(process.argv.length, 4);
    const report = await trial(resolve(process.argv[2]), resolve(process.argv[3]));
    console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    const line = error.stack?.match(/check-status-boundaries\.mjs:(\d+):/)?.[1] ?? 'unknown';
    console.error('Payment status boundary check failed during ' + phase + ' at line ' + line);
    process.exitCode = 1;
  }
}
