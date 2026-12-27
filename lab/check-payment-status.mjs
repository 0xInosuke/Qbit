// Exercise status recovery on a single disconnected, disposable review daemon.
// Only this controller can approve a payment, mine or abandon a transaction.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Agent, request } from 'node:http';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDemoWallet, fundDemoWallet, startDemoLab } from '../shared/demo-lab.mjs';
import { quiet } from '../wallet/server.mjs';

const cli = fileURLToPath(new URL('../core/payment-status.mjs', import.meta.url));
const manifest = new URL('../evidence/v0.11-dev.6/build.json', import.meta.url);
const released = JSON.parse(readFileSync(manifest)).binarySha256;
const digest = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const sats = value => Math.round(value * 100_000_000);
const reward = 5_000_000_000;
const amount = 250_000_000;
const rivalAmount = 350_000_000;
const fee = 2_910;
let stage = 'setup';

// Drop the HTTP body as soon as the response headers arrive. The controller
// cannot use a returned txid or a success flag to recover the payment.
async function submitWithoutReceipt({ port, datadir }, args, approval) {
  const auth = readFileSync(join(datadir, 'regtest', '.cookie'), 'utf8').trim();
  const agent = new Agent({ keepAlive: false, proxyEnv: {} });
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'reviewqbit', params: [...args, approval] });
  try {
    await new Promise((done, reject) => {
      const req = request({
        hostname: '127.0.0.1', port, agent, auth, path: '/wallet/payer', method: 'POST',
        signal: AbortSignal.timeout(30_000),
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      }, res => {
        res.destroy();
        if (res.statusCode === 200) done();
        else reject(new Error('Unexpected RPC status'));
      });
      req.on('error', reject);
      req.end(body);
    });
  } finally {
    agent.destroy();
  }
}

function invoke({ datadir, port }, txid, options) {
  const child = spawnSync(process.execPath, [
    cli, '--datadir', datadir, '--rpcport', String(port), ...options, 'payer', txid,
  ], { input: '', encoding: 'utf8', timeout: 45_000 });
  const output = child.stdout + child.stderr;
  assert.ok(!output.includes(datadir));
  assert.doesNotMatch(output, /__cookie__|passphrase|review_id|txinwitness|scriptPubKey|"hex"/i);
  return child;
}

function query(lab, txid, ...options) {
  const child = invoke(lab, txid, options);
  assert.equal(child.status, 0);
  assert.equal(child.stderr, '');
  assert.doesNotMatch(child.stdout, /datadir/i);
  return JSON.parse(child.stdout);
}

async function rejectUnrelated(lab, txid, hash) {
  const before = await checkpoint(lab);
  const child = invoke(lab, txid, ['--previous-block', hash]);
  assert.equal(child.status, 1);
  assert.equal(child.stdout, '');
  assert.match(child.stderr, /Cannot verify payment/);
  assert.match(child.stderr, /Do not repeat/);
  assert.ok(!child.stderr.includes(txid) && !child.stderr.includes(hash));
  assert.deepEqual(await checkpoint(lab), before);
  return { txid, hash, refused: true, emptyOutput: true };
}

async function checkpoint({ rpc, payer, receiver }) {
  await rpc('syncwithvalidationinterfacequeue');
  const { blocks: height, bestblockhash: tip } = await rpc('getblockchaininfo');
  const pool = await rpc('getrawmempool', false, true);
  const debits = await payer.client('getqbitbalance');
  const credits = await receiver.client('getqbitbalance');
  assert.equal(debits.wallet_locked, true);
  assert.equal(credits.wallet_locked, true);
  assert.equal((await payer.client('getwalletinfo')).unlocked_until, 0);
  return { height, tip, pool, debits, credits };
}

function expected(height, status, confirmations, abandoned = false, conflictSource = null) {
  return { height, status, confirmations, abandoned, conflictSource };
}

function expectedInputs(paid, status, conflictSource) {
  if (status === 'unknown') return null;
  return {
    inputCount: 1,
    unspentOnChain: Number(status !== 'confirmed' && conflictSource !== 'chain'),
    unspentWithPool: Number(status === 'inactive'),
    confirmedDebitSats: status === 'confirmed' ? paid + fee : 0,
    pendingDebitSats: status === 'pending' ? paid + fee : 0,
  };
}

export function verifyStatusTrial(report, binarySha256 = released) {
  const { node, completedUTC, inputTxid, txid, rivalTxid, tips } = report;
  assert.equal(new Date(completedUTC).toISOString(), completedUTC);
  assert.match(node, /^v24\.\d+\.\d+$/);
  assert.ok(Array.isArray(tips) && tips.length === 6);
  const ids = [binarySha256, inputTxid, txid, rivalTxid, ...tips];
  for (const id of ids) assert.match(id, /^[0-9a-f]{64}$/);
  assert.equal(new Set(ids).size, ids.length);
  // The original dev.7 report predates the optional input checks.
  const { reconciliations, comparisons, previousBlocks, ...status } = report;
  assert.deepEqual(status, {
    result: 'pass', completedUTC, node, binarySha256, inputTxid, txid, rivalTxid, tips,
    inputSats: reward, amountSats: amount, feeSats: fee, changeSats: reward - amount - fee,
    rivalAmountSats: rivalAmount, rivalChangeSats: reward - rivalAmount - fee,
    observations: [
      expected(101, 'unknown', 0, null),
      expected(101, 'pending', 0),
      expected(102, 'confirmed', 1),
      expected(101, 'pending', 0),
      expected(102, 'confirmed', 1),
      expected(99, 'inactive', 0),
      expected(99, 'inactive', 0, true),
      expected(101, 'conflicted', 0, true, 'mempool'),
      expected(102, 'conflicted', -1, false, 'chain'),
      expected(102, 'confirmed', 1),
    ],
    rejectedBeforeSend: true, responseBodyDiscarded: true, originalSubmissions: 1,
    readOnlyCheckpoints: 10, locked: true, disconnected: true, level4: true, cleanShutdown: true,
  });
  if (Object.hasOwn(report, 'reconciliations')) {
    const winner = status.observations.length - 1;
    assert.deepEqual(reconciliations, status.observations.map((row, i) =>
      expectedInputs(i === winner ? rivalAmount : amount, row.status, row.conflictSource)));
  }
  if (Object.hasOwn(report, 'comparisons')) {
    const expectedPair = ['pending', 'confirmed'].flatMap(activeStatus => {
      const debit = {
        activeTxid: rivalTxid, sharedInputs: 1,
        confirmedDebitSats: activeStatus === 'confirmed' ? rivalAmount + fee : 0,
        pendingDebitSats: activeStatus === 'pending' ? rivalAmount + fee : 0,
      };
      return [
        { ...debit, otherTxid: rivalTxid, otherStatus: activeStatus },
        { ...debit, otherTxid: txid, otherStatus: 'conflicted' },
      ];
    });
    assert.deepEqual(comparisons, expectedPair);
  }
  if (Object.hasOwn(report, 'previousBlocks')) {
    const [funded, original, replacement, immature, restored, winning] = tips;
    const observation = (tip, outcome, blockHash = null, hash = original) => ({
      tip, blockHash, previousBlock: { hash, height: 102, active: outcome === 'unchanged', outcome },
    });
    const { empty, mined, extended } = previousBlocks.moved;
    const branches = [empty, mined, extended];
    for (const hash of branches) assert.match(hash, /^[0-9a-f]{64}$/);
    assert.equal(new Set([...ids, ...branches]).size, ids.length + 3);
    const debit = { confirmedDebitSats: rivalAmount + fee, pendingDebitSats: 0 };
    assert.deepEqual(previousBlocks, {
      moved: {
        empty, mined, extended, txid: rivalTxid,
        afterMove: { ...observation(mined, 'reconfirmed', mined, winning), ...debit, depth: 1 },
        afterExtension: {
          tip: extended, blockHash: mined, depth: 2, ...debit,
          previousBlock: { hash: mined, height: 103, active: true, outcome: 'unchanged' },
        },
      },
      observations: [
        observation(original, 'unchanged', original),
        observation(funded, 'disconnected'),
        observation(replacement, 'reconfirmed', replacement),
        observation(immature, 'disconnected'),
        observation(immature, 'disconnected'),
        observation(restored, 'disconnected'),
        observation(winning, 'disconnected'),
        observation(winning, 'unchanged', winning, winning),
      ],
      unrelated: [
        { txid, hash: winning, refused: true, emptyOutput: true },
        { txid: rivalTxid, hash: original, refused: true, emptyOutput: true },
      ],
    });
  }
}

export function verifyInclusionTrial(report) {
  assert.ok(report.previousBlocks && Array.isArray(report.reconciliations) && Array.isArray(report.comparisons));
  verifyStatusTrial(report);
}

async function compareBothWays(lab, original, rival) {
  const before = await checkpoint(lab);
  const results = [];
  for (const [first, second] of [[original, rival], [rival, original]]) {
    const { comparison, ...status } = query(lab, first, '--compare', second);
    assert.deepEqual(status, query(lab, first, '--reconcile'));
    assert.deepEqual(await checkpoint(lab), before);
    results.push(comparison);
  }
  return results;
}

// Exercise a different confirmation height as well as a same-height switch.
// The original ten observations keep their historical meaning.
async function moveConfirmation(lab, txid, winning, miner) {
  const { rpc } = lab;
  const bytes = await rpc('getrawtransaction', txid, false, winning);
  await rpc('invalidateblock', winning);
  assert.deepEqual(await rpc('getrawmempool'), [txid]);
  const { hash: empty } = await rpc('generateblock', miner, []);
  assert.equal((await rpc('getblock', empty)).tx.length, 1);
  const [mined] = await rpc('generatetoaddress', 1, miner);
  assert.ok(await rpc('getrawtransaction', txid, false, mined) === bytes);
  assert.deepEqual((await rpc('getblock', mined)).tx.slice(1), [txid]);

  async function check(prior) {
    const before = await checkpoint(lab);
    const { previousBlock, ...view } = query(lab, txid, '--previous-block', prior);
    assert.deepEqual(view, query(lab, txid, '--reconcile'));
    assert.deepEqual(await checkpoint(lab), before);
    assert.deepEqual(before.pool.txids, []);
    assert.equal(sats(before.debits.spendable), reward - rivalAmount - fee);
    assert.equal(sats(before.credits.spendable), rivalAmount);
    assert.equal(view.blockHeight, 103);
    assert.equal(view.retry, false);
    const { confirmedDebitSats, pendingDebitSats } = view.reconciliation;
    return { previousBlock, blockHash: view.blockHash, tip: view.tip, depth: view.confirmations,
      confirmedDebitSats, pendingDebitSats };
  }
  const afterMove = await check(winning);
  const [extended] = await rpc('generatetoaddress', 1, miner);
  const afterExtension = await check(mined);
  return { txid, empty, mined, extended, afterMove, afterExtension };
}

async function trial(binary) {
  quiet();
  assert.ok(process.env.NODE_USE_ENV_PROXY !== '1' &&
    ![process.env.NODE_OPTIONS, ...process.execArgv].some(flag => /--use[-_]env[-_]proxy/.test(flag)));
  const binarySha256 = digest(binary);
  assert.equal(binarySha256, released);
  const lab = await startDemoLab(binary, 'qbit-status-', async config => ({
    ...config,
    payer: await createDemoWallet(config.rpc, 'payer', 60),
    receiver: await createDemoWallet(config.rpc, 'receiver', 60),
  }));

  const { rpc, payer, receiver } = lab;
  const tips = new Set();
  const observations = [];
  const reconciliations = [];
  const previousBlocks = { observations: [], unrelated: [] };
  let report;
  try {
    const source = await payer.newAddress();
    const args = [await receiver.newAddress(), '2.5', 2];
    const rivalArgs = [await receiver.newAddress(), '3.5', 2];
    const miner = await fundDemoWallet(rpc, source, 1);
    const freshMiner = async () => (await rpc('decodescript', '0014' + randomBytes(20).toString('hex'))).address;
    const plan = await payer.client('reviewqbit', ...args);
    const { txid, coins: [coin] } = plan;
    assert.deepEqual(plan.coins, [{ txid: coin.txid, vout: 0, amount: 50 }]);

    async function inspect(payment, poolIds, reserve, prior) {
      const before = await checkpoint(lab);
      const view = query(lab, payment.txid);
      const { reconciliation, ...same } = query(lab, payment.txid, '--reconcile');
      assert.deepEqual(same, view);
      reconciliations.push(reconciliation);
      if (prior) {
        const { previousBlock, ...current } = query(lab, payment.txid, '--previous-block', prior);
        assert.deepEqual(current, { ...view, reconciliation });
        previousBlocks.observations.push({ tip: current.tip, blockHash: current.blockHash, previousBlock });
      }
      assert.deepEqual(await checkpoint(lab), before);
      const { height, tip, debits, credits, pool } = before;
      assert.deepEqual(pool.txids, poolIds);
      assert.equal(debits.reserve, reserve);
      assert.equal(view.txid, payment.txid);
      assert.equal(view.height, height);
      assert.equal(view.tip, tip);
      assert.equal(view.retry, false);
      assert.equal(view.walletLocked, true);
      assert.match(view.warning, /Do not repeat/);
      assert.equal(view.vsize, view.status === 'unknown' ? null : 1455);
      const confirmed = view.status === 'confirmed';
      assert.equal(view.blockHeight, confirmed ? height : null);
      assert.equal(view.blockHash, confirmed ? tip : null);
      const values = [view.amountSats, view.feeSats, view.changeSats];
      if (view.status === 'unknown') {
        assert.deepEqual(values, [null, null, null]);
        assert.equal(sats(debits.spendable), reward);
      } else {
        const paid = payment === plan ? amount : rivalAmount;
        assert.deepEqual(values, [paid, fee, reward - paid - fee]);
        if (confirmed || view.status === 'pending') {
          const [balance, empty] = confirmed ? ['spendable', 'unconfirmed'] : ['unconfirmed', 'spendable'];
          assert.deepEqual([sats(debits[balance]), sats(credits[balance])], [reward - paid - fee, paid]);
          assert.deepEqual([debits[empty], credits[empty]], [0, 0]);
        }
      }
      tips.add(tip);
      const { status, confirmations, abandoned, conflictSource } = view;
      observations.push({ height, status, confirmations, abandoned, conflictSource });
    }

    stage = 'refused approval';
    const wrong = (plan.review_id[0] === '0' ? '1' : '0') + plan.review_id.slice(1);
    await payer.unlocked(call => assert.rejects(call('reviewqbit', ...args, wrong), e => e.code === -8));
    await inspect(plan, [], 15);

    stage = 'lost payment reply';
    await payer.unlocked(() => submitWithoutReceipt(lab, args, plan.review_id));
    await inspect(plan, [txid], 14);
    const [block] = await rpc('generatetoaddress', 1, miner);
    await inspect(plan, [], 14, block);

    stage = 'rollback and reconfirmation';
    await rpc('invalidateblock', block);
    assert.equal(await rpc('getbestblockhash'), plan.tip);
    await inspect(plan, [txid], 14, block);
    const [replacement] = await rpc('generatetoaddress', 1, await freshMiner());
    assert.notEqual(replacement, block);
    await inspect(plan, [], 14, block);

    // Temporarily make the sole input immature. Only the test controller
    // abandons the now inactive payment to create a real competing spend.
    stage = 'eviction and abandonment';
    await rpc('invalidateblock', await rpc('getblockhash', 100));
    await inspect(plan, [], 14, block);
    await payer.client('abandontransaction', txid);
    await inspect(plan, [], 14, block);

    stage = 'competing spend';
    await rpc('generatetoaddress', 2, await freshMiner());
    await rpc('syncwithvalidationinterfacequeue');
    const rival = await payer.client('reviewqbit', ...rivalArgs);
    assert.deepEqual(rival.coins, plan.coins);
    await payer.unlocked(call => call('reviewqbit', ...rivalArgs, rival.review_id));
    await inspect(plan, [rival.txid], 13, block);
    const comparisons = await compareBothWays(lab, txid, rival.txid);
    const [winning] = await rpc('generatetoaddress', 1, miner);
    await inspect(plan, [], 13, block);
    await inspect(rival, [], 13, winning);
    comparisons.push(...await compareBothWays(lab, txid, rival.txid));
    // Both blocks genuinely exist at height 102, but contain different spends.
    previousBlocks.unrelated.push(await rejectUnrelated(lab, txid, winning));
    previousBlocks.unrelated.push(await rejectUnrelated(lab, rival.txid, block));
    assert.equal(await rpc('gettxout', txid, 0), null);
    assert.equal(await rpc('gettxout', txid, 1), null);
    assert.equal((await rpc('gettxout', rival.txid, 0)).value, 3.5);
    assert.equal(sats((await rpc('gettxout', rival.txid, 1)).value), reward - rivalAmount - fee);

    stage = 'payment confirmed at a different height';
    previousBlocks.moved = await moveConfirmation(lab, rival.txid, winning, await freshMiner());

    stage = 'final ledger';
    assert.equal(await rpc('verifychain', 4, 0), true);
    assert.equal((await rpc('getnetworkinfo')).networkactive, false);
    assert.deepEqual(await rpc('getpeerinfo'), []);
    report = {
      result: 'pass', completedUTC: new Date().toISOString(), node: process.version, binarySha256,
      inputTxid: coin.txid, txid, rivalTxid: rival.txid, tips: [...tips],
      inputSats: sats(coin.amount), amountSats: sats(plan.amount), feeSats: sats(plan.fee),
      changeSats: sats(plan.change), rivalAmountSats: sats(rival.amount), rivalChangeSats: sats(rival.change),
      observations, reconciliations, comparisons, previousBlocks,
      rejectedBeforeSend: true, responseBodyDiscarded: true, originalSubmissions: 1,
      readOnlyCheckpoints: observations.length, locked: true, disconnected: true, level4: true,
    };
  } finally {
    await lab.close();
  }
  stage = 'report verification';
  report.cleanShutdown = true;
  verifyInclusionTrial(report);
  return report;
}

if (import.meta.main) {
  try {
    assert.equal(process.argv.length, 3);
    console.log(JSON.stringify(await trial(resolve(process.argv[2])), null, 2));
  } catch (error) {
    const line = error.stack?.match(/check-payment-status\.mjs:(\d+):/)?.[1] ?? '?';
    const code = Number.isInteger(error.code) ? ' RPC ' + error.code : '';
    console.error('Payment status trial failed during ' + stage + ' at line ' + line + code);
    process.exitCode = 1;
  }
}
