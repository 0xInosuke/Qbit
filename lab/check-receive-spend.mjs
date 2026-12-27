// Prove control of one recovered receipt in a fresh, disconnected daemon.
// Only the test controller can write. Wallet views use the pinned reader.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { debuglog } from 'node:util';
import { start } from '../core/test-core.mjs';
import { readReceive } from '../wallet/receive.mjs';
import { createReceiveReader } from '../wallet/rpc.mjs';

const inputSats=700_000_000, returnedSats=250_000_000;
const hash=path=>createHash('sha256').update(readFileSync(path)).digest('hex');
const secret=()=>randomBytes(32).toString('hex');
const sats=x=>{
  const n=Math.round(x*1e8);
  assert.ok(Number.isSafeInteger(n) && n>=0 && n/1e8===x);
  return n;
};
let stage='isolated startup';

async function unlock(wallet,password,method,...args) {
  await wallet('walletpassphrase',password,60);
  try { return await wallet(method,...args); }
  finally { await wallet('walletlock'); }
}

async function check(binary) {
  // Test setup calls Core over global fetch, which must stay on loopback.
  if (process.env.NODE_USE_ENV_PROXY==='1' || [process.env.NODE_OPTIONS,...process.execArgv]
      .some(v=>/--use[-_]env[-_]proxy/.test(v)) ||
      ['http','https','net','http2'].some(v=>debuglog(v).enabled)) throw new Error();
  const binarySha256=hash(binary);
  const datadir=mkdtempSync(join(tmpdir(),'qbit-receipt-spend-'));
  let node;
  try {
    const backup=join(datadir,'issued.dat'), watch=join(datadir,'public.dat');
    const senderSecret=secret(), receiverSecret=secret();
    node=await start(binary,datadir);
    const {rpc,port}=node;
    const assertOffline=async()=>{
      const net=await rpc('getnetworkinfo');
      assert.deepEqual([net.networkactive,net.connections,net.version],[false,0,320100]);
    };
    await assertOffline();
    stage='backup before payment';
    await rpc('createwallet','payer',false,true,senderSecret);
    await rpc('createwallet','receiver',false,true,receiverSecret);
    const sender=rpc.wallet('payer'), receiver=rpc.wallet('receiver');
    const funding=await unlock(sender,senderSecret,'getnewqbitaddress');
    const destination=await unlock(sender,senderSecret,'getnewqbitaddress');
    const address=await unlock(receiver,receiverSecret,'getnewqbitaddress');
    assert.equal(new Set([funding,destination,address]).size,3);
    const {address:miner}=await rpc('decodescript','0014'+randomBytes(20).toString('hex'));
    await rpc('generatetoaddress',1,funding);
    await rpc('generatetoaddress',100,miner);
    await rpc('syncwithvalidationinterfacequeue');
    const observe=(name,target=address)=>{
      const reader=createReceiveReader({datadir,port,name,address:target});
      return readReceive(reader.rpc,reader.wallet,target,inputSats);
    };
    const empty=await observe('receiver');
    assert.deepEqual([empty.height,empty.walletLocked,empty.receive.status,empty.receive.payments.length],
      [101,true,'waiting',0]);
    await receiver('backupwallet',backup);
    const before=hash(backup);

    stage='first payment';
    const incoming=await unlock(sender,senderSecret,'sendqbit',address,inputSats/1e8,2);
    const inputTxid=incoming.txid;
    assert.deepEqual(await rpc('getrawmempool'),[inputTxid]);
    const [firstBlock]=await rpc('generatetoaddress',1,miner);
    await rpc('syncwithvalidationinterfacequeue');
    const first=await rpc('getrawtransaction',inputTxid,true,firstBlock);
    const credit=first.vout.find(o=>o.scriptPubKey.address===address);
    assert.equal(sats(credit.value),inputSats);
    const inputVout=credit.n;
    const confirm=async(name,height,spendable)=>{
      const view=await observe(name);
      assert.deepEqual([view.height,view.walletLocked,view.stale,view.spendableSats,view.pendingSats,
        view.immatureSats,view.lockedSats],[height,true,false,spendable,0,0,0]);
      assert.deepEqual([view.receive.status,view.receive.confirmedSats,view.receive.pendingSats,
        view.receive.payments.length],['confirmed',inputSats,0,1]);
      const payment=view.receive.payments[0];
      assert.deepEqual([payment.txid,payment.vout,payment.amountSats,payment.confirmations,
        payment.blockHeight,payment.status],[inputTxid,inputVout,inputSats,height-101,102,'confirmed']);
      assert.deepEqual(view.receipts,[{...payment,address}]);
    };
    await confirm('receiver',102,inputSats);

    stage='watch-only refusal';
    await receiver('exportwatchonlywallet',watch);
    await rpc('restorewallet','observer',watch);
    const observer=rpc.wallet('observer');
    assert.equal((await observer('getwalletinfo')).private_keys_enabled,false);
    assert.equal((await observer('gettransaction',inputTxid)).confirmations,1);
    await assert.rejects(observe('observer'),/Cannot verify this receiving request/);
    await rpc('unloadwallet','observer');

    stage='locked restore';
    await rpc('unloadwallet','receiver');
    assert.deepEqual(await rpc('listwallets'),['payer']);
    const restored=await rpc('restorewallet','restored',backup);
    assert.equal(restored.name,'restored');
    assert.ok(hash(backup)===before);
    const recovered=rpc.wallet('restored');
    await confirm('restored',102,inputSats);
    const coins=await recovered('listunspent');
    assert.equal(coins.length,1);
    assert.deepEqual([coins[0].txid,coins[0].vout,sats(coins[0].amount)],[inputTxid,inputVout,inputSats]);
    assert.equal((await recovered('getaddressinfo',destination)).ismine,false);
    await assert.rejects(observe('restored',destination),/Cannot verify this receiving request/);

    stage='spend with restored key';
    const spend=await unlock(recovered,receiverSecret,'sendqbit',destination,returnedSats/1e8,2);
    const spendTxid=spend.txid;
    assert.deepEqual([spend.sent,spend.inputs],[true,1]);
    assert.notEqual(spendTxid,inputTxid);
    assert.deepEqual(await rpc('getrawmempool'),[spendTxid]);
    const feeSats=sats(spend.fee), changeSats=sats(spend.change);
    assert.equal(feeSats,2*spend.vsize);
    assert.equal(inputSats,returnedSats+feeSats+changeSats);
    const [spendBlock]=await rpc('generatetoaddress',1,miner);
    await rpc('syncwithvalidationinterfacequeue');
    const tx=await rpc('getrawtransaction',spendTxid,true,spendBlock);
    assert.equal(tx.txid,spendTxid);
    assert.deepEqual([tx.vin.length,tx.vout.length,tx.vsize],[1,2,spend.vsize]);
    const [input]=tx.vin;
    assert.deepEqual([input.txid,input.vout],[inputTxid,inputVout]);
    const witnessBytes=input.txinwitness.map(s=>s.length/2);
    assert.deepEqual(witnessBytes,[3309,1952]);
    assert.equal(await rpc('gettxout',inputTxid,inputVout,false),null);
    const paid=tx.vout.find(o=>o.scriptPubKey.address===destination);
    assert.equal(sats(paid.value),returnedSats);
    const change=tx.vout.find(o=>o.n!==paid.n);
    assert.equal(sats(change.value),changeSats);
    for (const output of [paid,change]) {
      const unspent=await rpc('gettxout',spendTxid,output.n,false);
      assert.deepEqual([unspent.confirmations,unspent.scriptPubKey.address,unspent.value],
        [1,output.scriptPubKey.address,output.value]);
    }
    stage='change exclusion and final receipt';
    const changeAddress=change.scriptPubKey.address;
    const owner=await recovered('getaddressinfo',changeAddress);
    assert.deepEqual([owner.ismine,owner.ischange],[true,true]);
    await assert.rejects(observe('restored',changeAddress),/Cannot verify this receiving request/);
    const remaining=await recovered('listunspent');
    assert.equal(remaining.length,1);
    assert.deepEqual([remaining[0].txid,remaining[0].vout,sats(remaining[0].amount)],
      [spendTxid,change.n,changeSats]);
    await confirm('restored',103,changeSats);
    assert.deepEqual(await rpc('getrawmempool'),[]);
    assert.equal(await rpc('verifychain',4,0),true);
    await assertOffline();
    assert.equal(hash(binary),binarySha256);
    return {binarySha256,network:'one disconnected regtest daemon',heights:{backup:101,receipt:102,spend:103},
      inputTxid,inputVout,inputSats,spendTxid,returnedSats,changeSats,changeVout:change.n,feeSats,
      vsize:tx.vsize,inputs:tx.vin.length,witnessBytes,originalUnloaded:true,backupUnchanged:true,
      restoredLocked:true,watchOnlyRejected:true,otherWalletRejected:true,changeRejected:true,
      originalSpent:true,changeUnspent:true,finalSpendableSats:changeSats,receiptCount:1,
      receiptConfirmations:2,level4:true};
  } finally {
    try { if (node) assert.equal(await node.shutdown(),0); }
    finally { rmSync(datadir,{recursive:true,force:true}); }
  }
}

try {
  assert.equal(process.argv.length,3);
  const result=await check(resolve(process.argv[2]));
  console.log(JSON.stringify({result:'pass',completedUTC:new Date().toISOString(),
    node:process.version,...result,cleanShutdown:true},null,2));
} catch (error) {
  const line=error.stack?.match(/check-receive-spend\.mjs:(\d+):/)?.[1];
  console.error('Offline receipt check failed at '+stage+' (line '+(line??'unknown')+').');
  process.exitCode=1;
}
