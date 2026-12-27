// Fresh, disconnected regtest wallets. Only this controller can change the
// chain or load a wallet. The browser API has no administrative endpoints.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture, runDemo } from '../wallet/demo.mjs';
import { startWallet } from '../wallet/server.mjs';

const hash=path=>createHash('sha256').update(readFileSync(path)).digest('hex');
const binary=process.argv[2];
const token=app=>new URL(app.link).hash.slice('#session='.length);
let stage='start';

async function read(app,session=token(app),expected=200) {
  const response=await fetch(app.url+'/api',{headers:session?{Authorization:'Bearer '+session}:{},
    redirect:'error',signal:AbortSignal.timeout(15000)});
  assert.equal(response.status,expected);
  assert.equal(response.headers.get('cache-control'),'no-store');
  assert.ok(!response.headers.has('set-cookie'));
  const text=await response.text();
  assert.ok(!text.includes(token(app)));
  assert.ok(!/cookie|authorization|passphrase|__cookie__|datadir|txinwitness|walletname|unlocked_until|scriptPubKey|"hex"/i.test(text));
  return JSON.parse(text);
}

async function exercise() {
  const lab=await fixture(binary);
  const {first,second,rpc,reader,miner}=lab;
  let app,other;
  const events=[];
  const methods=new Set();
  try {
    const wallet=(method,...args)=>{
      methods.add(method);
      return reader.wallet(method,...args);
    };
    app=await startWallet({rpc:reader.rpc,wallet});
    other=await startWallet(reader);
    stage='isolation';
    await read(app,'',401);
    await read(app,token(other),401);
    assert.equal(methods.size,0);
    await other.close();
    async function check(height,confirmed) {
      stage='height '+height;
      const tip=await rpc('getbestblockhash');
      const pool=await rpc('getrawmempool',false,true);
      const s=await read(app);
      assert.deepEqual([s.height,s.tip,s.peers,s.walletLocked,s.stale],[height,tip,0,true,false]);
      const records=s.receipts;
      assert.equal(records.length,2);
      assert.deepEqual(records.map(r=>r.txid).sort(),[first,second].sort());
      assert.deepEqual([s.spendableSats,s.pendingSats,s.immatureSats,s.lockedSats],
        [confirmed?950000000:700000000,confirmed?0:250000000,0,0]);
      for(const r of records) {
        const h=r.txid===first?103:confirmed?height:null;
        assert.equal(r.amountSats,r.txid===first?700000000:250000000);
        assert.equal(r.blockHeight,h);
        assert.equal(r.confirmations,h?height-h+1:0);
        const out=await rpc('gettxout',r.txid,r.vout,true);
        assert.equal(out.confirmations,r.confirmations);
        assert.equal(out.value*1e8,r.amountSats);
        assert.equal(out.scriptPubKey.address,r.address);
        assert.equal((await rpc.wallet('receiver')('gettransaction',r.txid)).confirmations,r.confirmations);
      }
      assert.equal(await rpc('getbestblockhash'),tip);
      assert.deepEqual(await rpc('getrawmempool',false,true),pool);
      assert.equal((await rpc.wallet('receiver')('getwalletinfo')).unlocked_until,0);
      events.push({height,tip,walletLocked:s.walletLocked,spendableSats:s.spendableSats,
        pendingSats:s.pendingSats,receipts:records.length,secondStatus:records.find(r=>r.txid===second).status});
      return s;
    }
    const initial=await check(103,false);
    stage='unload';
    await rpc('unloadwallet','receiver');
    const stale=await read(app);
    assert.deepEqual(stale,{...initial,stale:true,walletLocked:null});
    stage='reload';
    await rpc('loadwallet','receiver');
    const restored=await read(app);
    assert.deepEqual(restored,{...initial,updatedAt:restored.updatedAt});
    const [old]=await rpc('generatetoaddress',1,miner);
    await check(104,true);
    await rpc('invalidateblock',old);
    for(let i=0;i<2;i++) await rpc('generateblock',miner,[]);
    await check(105,false);
    await rpc('generatetoaddress',1,miner);
    await check(106,true);
    assert.ok(await rpc('verifychain',4,0));
    return {first,second,events,methods:[...methods].sort(),crossSessionRejected:true,
      unloadedLockUnknown:true,reloaded:true,readOnly:true,level4:true};
  } finally {
    await other?.close();
    await app?.close();
    await lab.close();
  }
}

async function timer() {
  stage='demo timer';
  const demo=await runDemo({binary,seconds:3});
  try {
    const before=await read(demo);
    assert.equal(before.height,103);
    const stop=Date.now()+15000;
    let after;
    do {
      await delay(250);
      after=await read(demo);
    } while (after.height===103 && Date.now()<stop);
    assert.deepEqual([after.height,after.spendableSats,after.pendingSats,after.walletLocked],[104,950000000,0,true]);
    return {before:before.height,after:after.height,seconds:3};
  } finally {await demo.close();}
}

try {
  assert.equal(process.argv.length,3);
  const run=await exercise(),automatic=await timer();
  console.log(JSON.stringify({result:'pass',completedUTC:new Date().toISOString(),node:process.version,
    binarySha256:hash(binary),network:'disconnected loopback regtest',...run,automatic,cleanShutdown:true},null,2));
} catch {
  console.error('Wallet view acceptance failed during '+stage);
  process.exitCode=1;
}
