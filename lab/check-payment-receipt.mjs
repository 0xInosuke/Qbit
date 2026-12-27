// The disconnected controller submits one approved payment and changes the
// active branch. A fresh terminal process checks each public output link.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createReader } from '../native/rpc.mjs';
import { startExplorer } from '../native/server.mjs';
import { createDemoWallet, fundDemoWallet, startDemoLab } from '../shared/demo-lab.mjs';
import { quiet } from '../wallet/server.mjs';

const cli = fileURLToPath(new URL('../core/payment-status.mjs', import.meta.url));
const build = new URL('../evidence/v0.11-dev.6/build.json', import.meta.url);
const { binarySha256 } = JSON.parse(readFileSync(build));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const coin = 100_000_000;
const amountSats = 250_000_000;
const feeSats = 2_910;
const cost = amountSats + feeSats;
const changeSats = 50 * coin - cost;
let stage = 'setup';

export function verifyReceiptTrial(report) {
  const { node, completedUTC, inputTxid, txid, address, signedDigest, original, replacement, observations } = report;
  assert.match(node, /^v24\.(?:[89]|[1-9]\d+)\.\d+$/);
  assert.equal(new Date(completedUTC).toISOString(), completedUTC);
  assert.match(address, /^qbcrt1z[ac-hj-np-z02-9]{58}$/);
  assert.ok(Array.isArray(observations) && observations.length === 5);
  const tips = observations.map(row => row.tip);
  assert.equal(original, tips[1]);
  const ids = [inputTxid, txid, signedDigest, replacement, ...tips];
  for (const id of ids) assert.match(id, /^[0-9a-f]{64}$/);
  const genesis = '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
  assert.equal(new Set([...ids, binarySha256, genesis, '0'.repeat(64)]).size, ids.length + 3);

  function expected(height, blockHeight = null) {
    const confirmed = blockHeight !== null;
    return {
      height, tip: tips[height - 101], status: confirmed ? 'confirmed' : 'pending',
      confirmations: confirmed ? height - blockHeight + 1 : 0,
      blockHeight, blockHash: confirmed ? tips[blockHeight - 101] : null,
      receipt: { vout: 0, address, sats: amountSats, fragment: '#q=' + txid + '&vout=0' },
      explorer: {
        tip: tips[height - 101], blockHash: confirmed ? tips[blockHeight - 101] : null,
        balanceSats: confirmed ? amountSats : 0, pendingSats: confirmed ? 0 : amountSats, txCount: 1,
      },
      previous: height < 103 ? null : confirmed ? 'reconfirmed' : 'disconnected',
      pool: confirmed ? [] : [txid],
      confirmedDebitSats: confirmed ? cost : 0, pendingDebitSats: confirmed ? 0 : cost,
    };
  }
  assert.deepEqual(report, {
    result: 'pass', node, completedUTC, binarySha256, inputTxid, txid, signedDigest, address,
    amountSats, feeSats, changeSats, original, replacement,
    observations: [expected(101), expected(102, 102), expected(103), expected(104, 104), expected(105, 104)],
    rejected: ['txid', 'vout', 'address', 'sats'].map(field => ({
      field, refused: true, emptyOutput: true, unchangedOnRead: true,
    })),
    locked: true, unchangedOnRead: true, disconnected: true, level4: true, cleanShutdown: true,
  });
  return [...ids, address];
}

function invoke({ datadir, port }, { txid, vout, address, sats }, previous) {
  const child = spawnSync(process.execPath, [
    cli, '--datadir', datadir, '--rpcport', String(port),
    ...(previous ? ['--previous-block', previous] : []),
    '--receipt', String(vout), '--recipient', address, '--amount-sats', String(sats), 'payer', txid,
  ], { input: '', encoding: 'utf8', timeout: 90_000 });
  assert.ifError(child.error);
  const output = child.stdout + child.stderr;
  assert.ok(!output.includes(datadir));
  assert.doesNotMatch(output, /__cookie__|passphrase|review_id|txinwitness|scriptPubKey|"hex"/i);
  return child;
}

async function checkpoint({ rpc, payer, receiver }) {
  await rpc('syncwithvalidationinterfacequeue');
  assert.equal((await rpc('getnetworkinfo')).networkactive, false);
  assert.deepEqual(await rpc('getpeerinfo'), []);
  const { blocks: height, bestblockhash: tip } = await rpc('getblockchaininfo');
  const pool = await rpc('getrawmempool', false, true);
  async function funds(wallet) {
    assert.equal((await wallet.client('getwalletinfo')).unlocked_until, 0);
    const balance = await wallet.client('getqbitbalance');
    assert.equal(balance.wallet_locked, true);
    return balance;
  }
  return { height, tip, pool, payer: await funds(payer), receiver: await funds(receiver) };
}

// Use the public server's long-lived index independently of the short-lived
// CLI process. Only the fragment's transaction ID and output number cross HTTP.
async function readExplorer(url, view) {
  const { txid, height, tip, confirmations, blockHeight, blockHash, receipt } = view;
  const { fragment, address, sats, vout } = receipt;
  assert.equal(fragment, '#q=' + txid + '&vout=0');
  const response = await fetch(url + '/api?' + fragment.slice(1), {
    redirect: 'error', signal: AbortSignal.timeout(30_000),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const text = await response.text();
  assert.doesNotMatch(text, /__cookie__|walletname|txinwitness|scriptPubKey|review_id|datadir|authorization/i);
  const { type, info, item, account } = JSON.parse(text);
  assert.equal(type, 'receipt');
  assert.deepEqual([info.tip, info.height, info.peers, info.stale], [tip, height, 0, false]);
  assert.deepEqual(item, { txid, address, sats, vout, height: blockHeight, blockHash, confirmations });
  assert.equal(account.address, address);
  const { balanceSats, pendingSats, txCount } = account;
  return { tip: info.tip, blockHash: item.blockHash, balanceSats, pendingSats, txCount };
}

async function observe(lab, request, signed, url, prior) {
  const { rpc } = lab;
  const before = await checkpoint(lab);
  const child = invoke(lab, request, prior);
  assert.equal(child.status, 0);
  assert.equal(child.stderr, '');
  const view = JSON.parse(child.stdout);
  const { txid, address } = request;
  const { height, tip, pool, payer, receiver } = before;
  const { status, confirmations, blockHeight, blockHash, receipt, reconciliation } = view;
  const { confirmedDebitSats, pendingDebitSats } = reconciliation;
  const explorer = await readExplorer(url, view);
  const previous = view.previousBlock?.outcome ?? null;
  if (prior) assert.deepEqual(view.previousBlock, { hash: prior, height: 102, active: false, outcome: previous });
  assert.deepEqual([view.txid, view.height, view.tip], [txid, height, tip]);
  assert.deepEqual([view.walletLocked, view.retry, view.abandoned], [true, false, false]);
  assert.deepEqual([view.amountSats, view.feeSats, view.changeSats], [amountSats, feeSats, changeSats]);
  assert.equal(reconciliation.inputCount, 1);
  const output = await rpc('gettxout', txid, 0, true);
  assert.deepEqual([output.bestblock, output.confirmations, output.value], [tip, confirmations, amountSats / coin]);
  assert.equal(output.scriptPubKey.address, address);
  if (blockHash) {
    assert.equal(await rpc('getblockhash', blockHeight), blockHash);
    assert.deepEqual((await rpc('getblock', blockHash)).tx.slice(1), [txid]);
  }
  assert.ok(await rpc('getrawtransaction', txid, false, ...(blockHash ? [blockHash] : [])) === signed);
  const [credited, empty] = blockHash ? ['spendable', 'unconfirmed'] : ['unconfirmed', 'spendable'];
  assert.deepEqual([payer[credited], receiver[credited]], [changeSats / coin, amountSats / coin]);
  assert.deepEqual([payer[empty], receiver[empty]], [0, 0]);
  assert.deepEqual(await checkpoint(lab), before);
  return { height, tip, status, confirmations, blockHeight, blockHash, receipt, explorer, previous,
    pool: pool.txids, confirmedDebitSats, pendingDebitSats };
}

async function rejectMismatches(lab, request, wrong) {
  const before = await checkpoint(lab);
  const rejected = [];
  for (const [field, value] of Object.entries(wrong)) {
    stage = 'mismatched ' + field;
    assert.notEqual(value, request[field]);
    const child = invoke(lab, { ...request, [field]: value });
    assert.equal(child.status, 1);
    assert.equal(child.stdout, '');
    assert.match(child.stderr, /Do not repeat/);
    for (const privateValue of [request.txid, request.address, wrong.address, wrong.txid]) {
      assert.ok(!child.stderr.includes(privateValue));
    }
    assert.deepEqual(await checkpoint(lab), before);
    rejected.push({ field, refused: true, emptyOutput: true, unchangedOnRead: true });
  }
  return rejected;
}

async function exercise(lab, url) {
  const { rpc, payer, receiver } = lab;
  const miner = await fundDemoWallet(rpc, await payer.newAddress(), 1);
  const address = await receiver.newAddress();
  const args = ['reviewqbit', address, '2.5', 2];
  const plan = await payer.client(...args);
  const { txid, coins: [{ txid: inputTxid }] } = plan;
  assert.deepEqual(plan.coins, [{ txid: inputTxid, vout: 0, amount: 50 }]);
  assert.deepEqual([plan.sent, plan.recipient, plan.amount, plan.fee, plan.change],
    [false, address, amountSats / coin, feeSats / coin, changeSats / coin]);
  const submitted = await payer.unlocked(call => call(...args, plan.review_id));
  assert.deepEqual(submitted, { ...plan, sent: true });
  const signed = await rpc('getrawtransaction', txid);
  const request = { txid, vout: 0, address, sats: amountSats };
  const capture = prior => observe(lab, request, signed, url, prior);

  stage = 'pending';
  const observations = [await capture()];
  stage = 'first confirmation';
  const [original] = await rpc('generatetoaddress', 1, miner);
  observations.push(await capture());

  stage = 'rollback';
  await rpc('invalidateblock', original);
  for (let i = 0; i < 2; i++) await rpc('generateblock', miner, []);
  const replacement = await rpc('getblockhash', 102);
  assert.notEqual(replacement, original);
  observations.push(await capture(original));
  const rejected = await rejectMismatches(lab, request, {
    txid: inputTxid, vout: 1, address: plan.change_address, sats: amountSats + 1,
  });

  stage = 'reconfirmation';
  await rpc('generatetoaddress', 1, miner);
  observations.push(await capture(original));
  stage = 'second confirmation';
  await rpc('generatetoaddress', 1, miner);
  observations.push(await capture(original));
  return {
    inputTxid, txid, signedDigest: digest(Buffer.from(signed, 'hex')), address,
    amountSats, feeSats, changeSats, original, replacement, observations, rejected,
  };
}

async function trial(binary) {
  quiet();
  assert.ok(process.env.NODE_USE_ENV_PROXY !== '1' &&
    ![process.env.NODE_OPTIONS, ...process.execArgv].some(flag => /--use[-_]env[-_]proxy/.test(flag)));
  assert.equal(digest(readFileSync(binary)), binarySha256);
  const lab = await startDemoLab(binary, 'qbit-receipt-', async settings => ({
    ...settings,
    payer: await createDemoWallet(settings.rpc, 'payer', 60),
    receiver: await createDemoWallet(settings.rpc, 'receiver', 60),
  }));
  let result;
  try {
    const rpc = createReader({ datadir: lab.datadir, port: lab.port });
    const app = await startExplorer({ rpc, port: 0 });
    try {
      result = await exercise(lab, app.url);
    } finally {
      await app.close();
    }
    assert.equal(await lab.rpc('verifychain', 4, 0), true);
  } finally {
    await lab.close();
  }
  stage = 'replay';
  const report = {
    result: 'pass', node: process.version, completedUTC: new Date().toISOString(), binarySha256,
    ...result, locked: true, unchangedOnRead: true, disconnected: true, level4: true, cleanShutdown: true,
  };
  verifyReceiptTrial(report);
  return report;
}

if (import.meta.main) {
  try {
    assert.equal(process.argv.length, 3);
    console.log(JSON.stringify(await trial(resolve(process.argv[2])), null, 2));
  } catch (error) {
    const line = error.stack?.match(/check-payment-receipt\.mjs:(\d+):/)?.[1] ?? '?';
    console.error('Payment receipt trial failed during ' + stage + ' at line ' + line);
    process.exitCode = 1;
  }
}
