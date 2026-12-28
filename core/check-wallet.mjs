// Run explicitly with a disposable private QBIT Core lab daemon.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { start } from './test-core.mjs';

const COIN = 100_000_000;
const RATE = 2; // sat/vB
const TO_BOB = 6_012_345_678;
const TO_ALICE = 1_000_000_001;
const LAB_GENESIS = '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
const passphrase = () => randomBytes(32).toString('hex');
let stage = 'startup';

// RPC amounts are JSON numbers in coins. Use integers for all comparisons.
function sats(coins) {
  const n = Math.round(coins * COIN);
  assert.ok(Number.isSafeInteger(n) && n >= 0 && n / COIN === coins);
  return n;
}

async function refused(request, code) {
  // Transport failures and missing methods cannot satisfy a negative check.
  await assert.rejects(request, e => Number.isInteger(e.code) && e.code < 0 &&
    e.code > -32_000 && (code === undefined || e.code === code));
}

async function create(rpc, name, secret) {
  assert.equal((await rpc('createwallet',name,false,true,secret)).name,name);
  const wallet = rpc.wallet(name);
  const info = await wallet('getwalletinfo');
  assert.equal(info.blank,true);
  assert.equal(info.private_keys_enabled,true);
  assert.equal(info.unlocked_until,0);
  await refused(wallet('getnewqbitaddress',name));
  await refused(wallet('walletpassphrase',passphrase(),120),-14);
  await wallet('walletpassphrase',secret,120);
  const address = await wallet('getnewqbitaddress',name);
  assert.match(address,/^qbcrt1z/);
  const decoded = await rpc('validateaddress',address);
  assert.equal(decoded.isvalid,true);
  assert.match(decoded.scriptPubKey,/^5220[0-9a-f]{64}$/);
  await wallet('walletlock');
  assert.equal((await wallet('getwalletinfo')).unlocked_until,0);
  return {wallet,address};
}

async function balances(wallet, available, immature = 0, locked = 0) {
  const q = await wallet('getqbitbalance');
  const {mine} = await wallet('getbalances');
  assert.equal(sats(q.spendable),available);
  assert.equal(sats(q.immature),immature);
  assert.equal(sats(q.unconfirmed),0);
  assert.equal(sats(q.locked),locked);
  // Core's trusted balance includes frozen outputs. Its listunspent excludes them.
  assert.equal(sats(mine.trusted),available + locked);
  assert.equal(sats(mine.immature),immature);
  assert.equal(sats(mine.untrusted_pending),0);
  const coins = await wallet('listunspent');
  assert.equal(coins.reduce((sum,c) => sum + sats(c.amount),0),available);
  for (const coin of coins) {
    assert.match(coin.scriptPubKey,/^5220[0-9a-f]{64}$/);
    assert.ok(coin.confirmations > 0);
  }
  return coins;
}

async function transfer(rpc, sender, receiver, destination, amount, miner) {
  const coins = await sender('listunspent');
  const total = coins.reduce((sum,c) => sum + sats(c.amount),0);
  const params = [destination,amount / COIN,RATE];
  const preview = await sender('sendqbit',...params,true);
  assert.equal(preview.sent,false);
  assert.deepEqual(await rpc('getrawmempool'),[]);
  await balances(sender,total);
  const paid = await sender('sendqbit',...params);
  assert.equal(paid.sent,true);
  assert.match(paid.txid,/^[0-9a-f]{64}$/);
  assert.equal(paid.inputs,coins.length);
  for (const field of ['fee','inputs','change','vsize']) assert.equal(preview[field],paid[field]);
  const fee = sats(paid.fee);
  const change = sats(paid.change);
  assert.equal(amount + change + fee,total);
  assert.equal(fee,RATE * paid.vsize);
  assert.deepEqual(await rpc('getrawmempool'),[paid.txid]);
  const entry = await rpc('getmempoolentry',paid.txid);
  assert.equal(sats(entry.fees.base),fee);
  assert.equal(entry.vsize,paid.vsize);
  await rpc('syncwithvalidationinterfacequeue');
  assert.equal(sats((await receiver('getqbitbalance')).unconfirmed),amount);
  assert.equal(sats((await receiver('getbalances')).mine.untrusted_pending),amount);

  const [hash] = await rpc('generatetoaddress',1,miner);
  const block = await rpc('getblock',hash,2);
  assert.equal(block.tx.length,2);
  const [reward,tx] = block.tx;
  assert.equal(sats(reward.vout[0].value),50 * COIN + fee);
  assert.equal(tx.txid,paid.txid);
  assert.equal(tx.vsize,paid.vsize);
  assert.equal(tx.vin.length,coins.length);
  for (const input of tx.vin) {
    assert.ok(coins.some(c => c.txid === input.txid && c.vout === input.vout));
    assert.equal(await rpc('gettxout',input.txid,input.vout),null);
    assert.deepEqual(input.txinwitness.map(hex => hex.length / 2),[3309,1952]);
  }
  assert.equal(tx.vout.length,2);
  for (const output of tx.vout) {
    assert.match(output.scriptPubKey.hex,/^5220[0-9a-f]{64}$/);
    assert.equal(sats(output.value),output.scriptPubKey.address === destination ? amount : change);
  }
  assert.deepEqual(await rpc('getrawmempool'),[]);
  await rpc('syncwithvalidationinterfacequeue');
  await balances(sender,change);
  return {inputs:paid.inputs,feeSats:fee,vsize:paid.vsize,changeSats:change,height:block.height};
}

async function run(binary) {
  const dir = mkdtempSync(join(tmpdir(),'qbit-wallet-'));
  const backup = join(dir,'encrypted-backup.dat');
  const aliceKey = passphrase();
  const bobKey = passphrase();
  let node;
  try {
    node = await start(binary,dir);
    const {rpc} = node;
    assert.equal(await rpc('getbestblockhash'),LAB_GENESIS);
    stage = 'encrypted wallets and locked key generation';
    const {wallet:alice,address:source} = await create(rpc,'alice',aliceKey);
    const {wallet:bob,address:target} = await create(rpc,'bob',bobKey);
    assert.notEqual(source,target);
    // Back up before receiving funds. Restore must recover the key and find the later payment.
    await bob('backupwallet',backup);
    const {address:miner} = await rpc('decodescript','0014'+randomBytes(20).toString('hex'));
    assert.match(miner,/^qbcrt1q/);

    stage = 'immature mining rewards';
    await rpc('generatetoaddress',2,source);
    await rpc('generatetoaddress',97,miner);
    await rpc('syncwithvalidationinterfacequeue');
    await balances(alice,0,100 * COIN);
    await alice('walletpassphrase',aliceKey,120);
    await refused(alice('sendqbit',target,1,RATE));
    await alice('walletlock');
    stage = 'mature rewards and rejected payments';
    // Core's wallet waits for 101 confirmations of the second coinbase.
    await rpc('generatetoaddress',3,miner);
    await rpc('syncwithvalidationinterfacequeue');
    const coins = await balances(alice,100 * COIN);
    assert.equal(coins.length,2);
    assert.ok(coins.every(c => c.address === source && c.amount === 50));
    await refused(alice('sendqbit',target,1,RATE));
    await alice('walletpassphrase',aliceKey,120);
    await refused(alice('sendqbit',miner,1,RATE));
    await refused(alice('sendqbit',target,101,RATE));
    stage = 'frozen output excluded from coin selection';
    const frozen = [{txid:coins[0].txid,vout:coins[0].vout}];
    assert.equal(await alice('lockunspent',false,frozen),true);
    await balances(alice,50 * COIN,0,50 * COIN);
    await refused(alice('sendqbit',target,TO_BOB / COIN,RATE));
    assert.equal(await alice('lockunspent',true,frozen),true);
    await balances(alice,100 * COIN);
    assert.deepEqual(await rpc('getrawmempool'),[]);

    stage = 'two-input preview, payment and confirmation';
    const first = await transfer(rpc,alice,bob,target,TO_BOB,miner);
    await alice('walletlock');
    const received = await balances(bob,TO_BOB);
    assert.equal(received.length,1);
    assert.equal(received[0].address,target);
    stage = 'unload and reload';
    await rpc('unloadwallet','bob');
    await rpc('loadwallet','bob');
    assert.equal((await bob('getwalletinfo')).unlocked_until,0);
    assert.deepEqual(await balances(bob,TO_BOB),received);
    await rpc('unloadwallet','bob');
    await rpc('unloadwallet','alice');
    const tip = await rpc('getbestblockhash');
    assert.equal(await node.shutdown(),0);
    node = null;

    stage = 'restart and restore from the pre-payment backup';
    node = await start(binary,dir);
    const next = node.rpc;
    assert.equal(await next('getbestblockhash'),tip);
    await next('loadwallet','alice');
    const reloaded = next.wallet('alice');
    await balances(reloaded,first.changeSats);
    await next('restorewallet','recovered',backup);
    const recovered = next.wallet('recovered');
    assert.equal((await recovered('getwalletinfo')).unlocked_until,0);
    assert.deepEqual(await balances(recovered,TO_BOB),received);
    await refused(recovered('sendqbit',source,1,RATE));
    await recovered('walletpassphrase',bobKey,120);
    stage = 'spend with the restored key';
    const second = await transfer(next,recovered,reloaded,source,TO_ALICE,miner);
    await recovered('walletlock');
    await balances(reloaded,first.changeSats + TO_ALICE);
    assert.equal(first.changeSats + TO_ALICE + second.changeSats + first.feeSats + second.feeSats,100 * COIN);
    assert.equal(await next('verifychain',4,0),true);
    assert.equal(await node.shutdown(),0);
    node = null;
    return {
      network:'private regtest',encryptedWallets:2,lockedSpendRejected:true,
      immatureRejected:true,nonQbitRejected:true,insufficientFundsRejected:true,frozenOutputExcluded:true,
      previewsKeptMempoolEmpty:true,coreBalancesAndUnspentChecked:true,
      restarted:true,restoredPrePaymentBackup:true,first,restoredSpend:second,verifyChainLevel4:true,
    };
  } finally {
    try { if (node) await node.shutdown(); }
    finally { rmSync(dir,{recursive:true,force:true}); }
  }
}

if (import.meta.main) {
  if (process.argv.length !== 3) {
    console.error('Usage: node core/check-wallet.mjs /path/to/qbitd-lab');
    process.exitCode = 2;
  } else {
    try {
      console.log(JSON.stringify(await run(resolve(process.argv[2])),null,2));
    } catch (error) {
      // Never print an RPC payload, exception message or unfiltered stack.
      const code = Number.isInteger(error.code) ? ' RPC code ' + error.code : '';
      const line = error.stack?.match(/check-wallet\.mjs:(\d+):\d+\)?\n?/)?.[1];
      console.error('Wallet check failed during ' + stage + code + (line ? ' at line ' + line : ''));
      process.exitCode = 1;
    }
  }
}
