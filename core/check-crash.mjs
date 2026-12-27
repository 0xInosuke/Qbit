// Explicit checkpoints followed by process death, not a host power-loss test.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { start } from './test-core.mjs';

const COIN = 100_000_000;
const PAYMENT = 1_234_567_891;
const RATE = 2;
let stage = 'startup';

function sats(coins) {
  const n = Math.round(coins * COIN);
  assert.ok(Number.isSafeInteger(n) && n >= 0 && n / COIN === coins);
  return n;
}

async function create(rpc, name, passphrase) {
  await rpc('createwallet',name,false,true,passphrase);
  const wallet = rpc.wallet(name);
  await wallet('walletpassphrase',passphrase,120);
  const address = await wallet('getnewqbitaddress',name);
  assert.match(address,/^qbcrt1z/);
  await wallet('walletlock');
  return address;
}

async function wallets(rpc, txid, change, confirmed) {
  await rpc('syncwithvalidationinterfacequeue');
  for (const [name,amount] of [['alice',change],['bob',PAYMENT]]) {
    const wallet = rpc.wallet(name);
    const q = await wallet('getqbitbalance');
    assert.equal(q.wallet_locked,true);
    assert.equal(sats(q.spendable),confirmed ? amount : 0);
    assert.equal(sats(q.unconfirmed),confirmed ? 0 : amount);
    assert.equal(sats(q.immature),0);
    assert.equal(sats(q.locked),0);
    const tx = await wallet('gettransaction',txid);
    assert.equal(tx.confirmations,confirmed ? 1 : 0);
    const coins = await wallet('listunspent');
    assert.deepEqual(coins.map(c => [c.txid,sats(c.amount)]),confirmed ? [[txid,amount]] : []);
  }
}

async function checkpoint(rpc, height) {
  // In Core 32.1 this RPC flushes chainstate before computing the UTXO hash.
  const state = await rpc('gettxoutsetinfo','hash_serialized_3');
  assert.equal(state.height,height);
  assert.equal(state.bestblock,await rpc('getbestblockhash'));
  assert.match(state.hash_serialized_3,/^[0-9a-f]{64}$/);
  return {height,tip:state.bestblock,utxos:state.hash_serialized_3};
}

async function recovered(rpc, expected, pool) {
  // Wait for background replay. Inspect the pool before any wallet can rebroadcast.
  const deadline = Date.now() + 30_000;
  while (!(await rpc('getmempoolinfo')).loaded) {
    assert.ok(Date.now() < deadline,'Mempool load timed out');
    await delay(100);
  }
  assert.deepEqual(await rpc('listwallets'),[]);
  assert.deepEqual(await rpc('getrawmempool'),pool);
  assert.deepEqual(await checkpoint(rpc,expected.height),expected);
  assert.equal(await rpc('verifychain',4,0),true);
  await rpc('loadwallet','alice');
  await rpc('loadwallet','bob');
  await rpc('syncwithvalidationinterfacequeue');
  assert.deepEqual(await rpc('getrawmempool'),pool);
}

async function run(binary) {
  const dir = mkdtempSync(join(tmpdir(),'qbit-crash-'));
  const aliceKey = randomBytes(32).toString('hex');
  const bobKey = randomBytes(32).toString('hex');
  let node;
  try {
    node = await start(binary,dir);
    const {rpc} = node;
    assert.equal(await rpc('getblockcount'),0);
    stage = 'encrypted wallets and a single mature reward';
    const source = await create(rpc,'alice',aliceKey);
    const target = await create(rpc,'bob',bobKey);
    const {address:miner} = await rpc('decodescript','0014'+randomBytes(20).toString('hex'));
    await rpc('generatetoaddress',1,source);
    await rpc('generatetoaddress',100,miner);
    await rpc('syncwithvalidationinterfacequeue');
    const alice = rpc.wallet('alice');
    const rewards = await alice('listunspent');
    assert.equal(rewards.length,1);
    const reward = rewards[0];
    assert.equal(reward.amount,50);

    stage = 'pending transaction and explicit mempool save';
    await alice('walletpassphrase',aliceKey,120);
    const payment = await alice('sendqbit',target,PAYMENT / COIN,RATE);
    await alice('walletlock');
    assert.equal(payment.sent,true);
    assert.equal(payment.inputs,1);
    const {txid} = payment;
    const change = sats(payment.change);
    const fee = sats(payment.fee);
    assert.equal(fee,RATE * payment.vsize);
    assert.equal(change + PAYMENT + fee,50 * COIN);
    await wallets(rpc,txid,change,false);
    const signed = await rpc('getrawtransaction',txid);
    const pending = await checkpoint(rpc,101);
    const {filename} = await rpc('savemempool');
    assert.equal(filename,join(dir,'regtest','mempool.dat'));
    const saved = readFileSync(filename);
    assert.ok(saved.length > 0);
    await node.killForTest();
    node = null;

    stage = 'pending transaction recovery';
    node = await start(binary,dir);
    const second = node.rpc;
    await recovered(second,pending,[txid]);
    assert.equal(await second('getrawtransaction',txid),signed);
    await wallets(second,txid,change,false);
    // The reward still exists on chain, but the recovered transaction spends it.
    assert.equal((await second('gettxout',reward.txid,reward.vout,false)).value,50);
    assert.equal(await second('gettxout',reward.txid,reward.vout,true),null);
    const sender = second.wallet('alice');
    await sender('walletpassphrase',aliceKey,120);
    await assert.rejects(sender('sendqbit',target,1,RATE),{code:-6});
    await sender('walletlock');
    assert.deepEqual(await second('getrawmempool'),[txid]);

    stage = 'confirmation without a second mempool save';
    const [hash] = await second('generatetoaddress',1,miner);
    const block = await second('getblock',hash);
    assert.deepEqual(block.tx.slice(1),[txid]);
    assert.deepEqual(await second('getrawmempool'),[]);
    await wallets(second,txid,change,true);
    const confirmed = await checkpoint(second,102);
    assert.equal(confirmed.tip,hash);
    await node.killForTest();
    node = null;
    // The only dump on disk still contains the formerly pending transaction.
    assert.ok(readFileSync(filename).equals(saved));

    stage = 'stale dump recovery';
    node = await start(binary,dir);
    const last = node.rpc;
    await recovered(last,confirmed,[]);
    assert.equal(await last('gettxout',reward.txid,reward.vout,false),null);
    assert.equal(await last('getrawtransaction',txid,false,hash),signed);
    await wallets(last,txid,change,true);
    const receiver = last.wallet('bob');
    await receiver('walletpassphrase',bobKey,120);
    const preview = await receiver('sendqbit',source,1,RATE,true);
    assert.equal(preview.sent,false);
    assert.equal(preview.inputs,1);
    await receiver('walletlock');
    assert.deepEqual(await last('getrawmempool'),[]);
    assert.equal(await node.shutdown(),0);
    node = null;
    return {
      network:'private regtest',signal:'SIGKILL',restarts:2,encryptedWallets:2,
      checkpointHeights:[pending.height,confirmed.height],tipsAndUtxoHashesMatched:true,
      explicitMempoolSaves:1,poolSizesBeforeWalletLoad:[1,0],sameSignedTransaction:true,
      secondSpendRejected:true,staleDumpUnchanged:true,confirmations:1,
      paymentSats:PAYMENT,changeSats:change,feeSats:fee,recipientPreview:true,
      verifyChainLevel4BothRestarts:true,
    };
  } finally {
    try { if (node) await node.shutdown(); }
    finally { rmSync(dir,{recursive:true,force:true}); }
  }
}

if (import.meta.main) {
  if (process.argv.length !== 3) {
    console.error('Usage: node core/check-crash.mjs /path/to/qbitd-lab');
    process.exitCode = 2;
  } else {
    try {
      console.log(JSON.stringify(await run(resolve(process.argv[2]))));
    } catch (error) {
      // Omit raw exceptions, RPC payloads, wallet data and credentials.
      const code = Number.isInteger(error.code) ? ' RPC code ' + error.code : '';
      const line = error.stack?.match(/check-crash\.mjs:(\d+):\d+/)?.[1];
      console.error('Crash check failed during ' + stage + code + (line ? ' at line ' + line : ''));
      process.exitCode = 1;
    }
  }
}
