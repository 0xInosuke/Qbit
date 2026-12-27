// Reorganize one disconnected disposable Core fixture behind the actual
// loopback HTTP service. The service itself only receives a restricted reader.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture, runDemo } from '../native/demo.mjs';
import { startExplorer } from '../native/server.mjs';

const sha=data=>createHash('sha256').update(data).digest('hex');
const amount=700_000_000;
let step='start';
async function json(url,path='/api') {
  const r=await fetch(url+path,{redirect:'error',signal:AbortSignal.timeout(20_000)});
  assert.equal(r.status,200);
  assert.equal(r.headers.get('cache-control'),'no-store');
  const text=await r.text();
  assert.ok(!/__cookie__|txinwitness|scriptSig|scriptPubKey|"hex"|authorization|password|datadir/i.test(text));
  return JSON.parse(text);
}

async function check(binary) {
  const lab=await fixture(binary);
  const {rpc,txid,target,miner}=lab;
  const methods=new Set(),events=[];
  let app,offline=false;
  try {
    const reader=(method,...args)=>{
      if (offline) throw new Error('Forced observation outage');
      methods.add(method);
      return lab.read(method,...args);
    };
    app=await startExplorer({rpc:reader,port:0});
    const find=term=>json(app.url,'/api?q='+term);
    const raw=await rpc('getrawtransaction',txid,false);
    const targetScript=(await rpc('validateaddress',target)).scriptPubKey;
    const output=(await rpc('getrawtransaction',txid,true)).vout.findIndex(o=>o.scriptPubKey.hex===targetScript);
    assert.ok(output>=0);
    async function capture(height,paid,orphan=null) {
      step='height '+height;
      const tip=await rpc('getbestblockhash');
      const before=await rpc('getrawmempool',false,true);
      const [home,byHeight,byHash,tx,a]=await Promise.all([
        json(app.url),find(height),find(tip),find(txid),find(target),
      ]);
      for (const row of [home,byHeight,byHash,tx,a]) {
        assert.deepEqual([row.info.height,row.info.tip,row.info.stale,row.info.peers],[height,tip,false,0]);
        assert.equal(row.info.pending,Number(!paid));
      }
      assert.equal(home.blocks[0].hash,tip);
      assert.equal(byHash.type,'block');
      assert.deepEqual(byHeight.item,byHash.item);
      assert.equal(byHash.transactions.some(t=>t.txid===txid),paid);
      assert.equal(tx.type,'transaction');
      const t=tx.item;
      assert.equal(t.inputs.length,1);
      assert.equal(t.outputs[output].address,target);
      assert.equal(t.outputs[output].sats,amount);
      assert.equal(t.feeSats,2910);
      assert.deepEqual([t.blockHash,t.height,t.confirmations],paid?[tip,height,1]:[null,null,0]);
      assert.equal(a.type,'address');
      const {balanceSats,spendableSats,pendingSats,receivedSats,txCount}=a.item;
      assert.deepEqual([balanceSats,spendableSats,pendingSats,receivedSats,txCount],
        paid?[amount,amount,0,amount,1]:[0,0,amount,0,1]);
      assert.deepEqual(a.transactions,[t]);
      const coin=await rpc('gettxout',txid,output,true);
      assert.equal(coin.confirmations,t.confirmations);
      assert.equal(coin.value,7);
      assert.ok(await rpc('getrawtransaction',txid,false,...(paid?[tip]:[]))===raw);
      if (orphan) {
        assert.equal((await find(orphan)).type,'missing');
        assert.notEqual((await find(102)).item.hash,orphan);
      }
      assert.equal(await rpc('getbestblockhash'),tip);
      assert.deepEqual(await rpc('getrawmempool',false,true),before);
      events.push({height,tip,confirmations:t.confirmations,txBlock:t.blockHash,balanceSats,
        pendingSats,txCount,orphanAbsent:orphan?true:null});
    }
    await capture(101,false);
    const [old]=await rpc('generatetoaddress',1,miner);
    await capture(102,true);
    step='forced read outage';
    offline=true;
    const stale=await find(target);
    assert.ok(stale.info.stale && stale.info.tip===old && stale.item.balanceSats===amount);
    offline=false;
    await rpc('invalidateblock',old);
    for (let i=0;i<2;i++) await rpc('generateblock',miner,[]);
    await capture(103,false,old);
    await rpc('generatetoaddress',1,miner);
    await capture(104,true,old);
    assert.equal(await rpc('verifychain',4,0),true);
    return {txid,signedDigest:sha(Buffer.from(raw,'hex')),events,staleMarked:true,
      methods:[...methods].sort(),unchangedPoolAndTip:true,level4:true};
  } finally { await app?.close(); await lab.close(); }
}

async function timer(binary) {
  step='timed mining';
  const app=await runDemo({binary,seconds:3,port:0});
  try {
    const path='/api?q='+app.txid;
    const initial=await json(app.url,path);
    assert.equal(initial.item.confirmations,0);
    const end=Date.now()+15_000;
    do {
      await delay(250);
      const observed=await json(app.url,path);
      if (observed.item.confirmations>0) {
        assert.equal(observed.item.height,102);
        return {initialHeight:initial.info.height,minedAt:observed.item.height,seconds:3};
      }
    } while (Date.now()<end);
    throw new Error('Timer did not mine the pending payment');
  } finally { await app.close(); }
}

try {
  assert.equal(process.argv.length,3);
  const binary=process.argv[2];
  const report=await check(binary);
  const automatic=await timer(binary);
  console.log(JSON.stringify({result:'pass',completedUTC:new Date().toISOString(),node:process.version,
    network:'one disconnected regtest daemon per fixture',binarySha256:sha(readFileSync(binary)),
    ...report,automatic,cleanShutdown:true},null,2));
} catch (error) {
  const line=error.stack?.match(/check-native-http\.mjs:(\d+)/)?.[1];
  console.error('Explorer HTTP check failed at '+step+' (line '+line+')');
  process.exitCode=1;
}
