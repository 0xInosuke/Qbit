// Control for the private reconnect trial. Use ordinary Taproot key spends
// in the same patched wire daemon, with no direct A-C connection.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startMiner } from '../lab/miner-process.mjs';
import { freePort, startP2P, waitFor } from './p2p-node.mjs';

const COIN = 100_000_000, CREDIT = 7 * COIN, FEES = [308,222];
const sha = data=>createHash('sha256').update(data).digest('hex');
const digest = hex=>sha(Buffer.from(hex,'hex'));
let stage = 'startup';

async function wallet(rpc) {
  const pass = randomBytes(32).toString('hex');
  await rpc('createwallet','taproot',false,false,pass);
  const w = rpc.wallet('taproot');
  async function address() {
    const address = await w('getnewaddress','','bech32m');
    const {scriptPubKey} = await rpc('validateaddress',address);
    assert.match(scriptPubKey,/^5120[0-9a-f]{64}$/);
    return {address,scriptPubKey};
  }
  async function spend(txid,key,amount,outputs,vsize) {
    const prev = {txid,vout:0,amount:amount/COIN,scriptPubKey:key.scriptPubKey};
    const unsigned = await rpc('createrawtransaction',[{txid,vout:0,sequence:0xfffffffd}],
      outputs.map(([to,sats])=>({[to.address]:sats/COIN})),0,true);
    await w('walletpassphrase',pass,30);
    let signed;
    try { signed = await w('signrawtransactionwithwallet',unsigned,[prev],'DEFAULT'); }
    finally { await w('walletlock'); }
    assert.equal(signed.complete,true);
    const tx = await rpc('decoderawtransaction',signed.hex);
    assert.equal(tx.vsize,vsize);
    assert.equal(tx.version,2);
    assert.equal(tx.vin.length,1);
    assert.equal(tx.vin[0].txid,txid);
    assert.equal(tx.vin[0].vout,0);
    assert.deepEqual(tx.vin[0].txinwitness.map(x=>x.length/2),[64]);
    assert.deepEqual(tx.vout.map(o=>[o.scriptPubKey.hex,Math.round(o.value*COIN)]),
      outputs.map(([to,sats])=>[to.scriptPubKey,sats]));
    return {id:tx.txid,raw:signed.hex};
  }
  return {address,spend,w};
}

async function peers(rpc,n,inbound) {
  return waitFor('peer readiness',async()=>{
    const rows = await rpc('getpeerinfo');
    return rows.length === n && rows.every(p=>p.version > 0 && p.inbound === inbound &&
      p.relaytxes && p.minfeefilter <= 2000/COIN && /^127\.0\.0\.1:\d+$/.test(p.addr) &&
      /^127\.0\.0\.1:\d+$/.test(p.addrbind)) && rows;
  });
}

async function atTip(rpc,tip) {
  await waitFor('tip',async()=>{
    const s = await rpc('getblockchaininfo');
    return s.bestblockhash === tip && !s.initialblockdownload;
  });
}

async function ledger(rpc,height,tip) {
  const s = await rpc('gettxoutsetinfo','hash_serialized_3');
  assert.equal(s.height,height);
  assert.equal(s.bestblock,tip);
  assert.match(s.hash_serialized_3,/^[0-9a-f]{64}$/);
  return s.hash_serialized_3;
}

async function exact(rpc,pair,block) {
  const pool = await rpc('getrawmempool');
  assert.deepEqual(pool.sort(),block ? [] : pair.map(x=>x.id).sort());
  const digests = [];
  for (const {id,raw} of pair) {
    const bytes = await rpc('getrawtransaction',id,false,...(block ? [block] : []));
    assert.ok(bytes === raw);
    digests.push(digest(bytes));
  }
  return digests;
}

async function observe(rpc,peer,tip,ids,budgetMs,stopOnPair) {
  const start = process.hrtime.bigint();
  const elapsed = ()=>Number((process.hrtime.bigint()-start)/1_000_000n);
  const firstMs = [null,null];
  let samples = 0, last = 0, largestGapMs = 0, count = 0;
  for (;;) {
    const rows = await rpc('getpeerinfo');
    assert.equal(rows.length,1);
    const [p] = rows;
    assert.ok(p.inbound && p.relaytxes && p.id === peer.id && p.addr === peer.addr &&
      p.addrbind === peer.addrbind && p.version > 0);
    const state = await rpc('getblockchaininfo');
    assert.ok(state.blocks === 101 && state.bestblockhash === tip && !state.initialblockdownload);
    const issued = elapsed();
    const pool = await rpc('getrawmempool');
    const at = elapsed();
    assert.ok(pool.length >= count && pool.length <= 2);
    count = pool.length;
    assert.deepEqual(pool.sort(),ids.slice(0,count).sort());
    for (let i = 0; i < count; ++i) firstMs[i] ??= at;
    if (samples++) largestGapMs = Math.max(largestGapMs,at-last);
    last = at;
    if ((stopOnPair && count === 2) || issued >= budgetMs) break;
    await delay(Math.max(0,Math.min(250,budgetMs-at)));
  }
  return {budgetMs,elapsedMs:elapsed(),samples,largestGapMs,firstMs,state:['unobserved','partial','pending'][count]};
}

async function run(binary) {
  const binarySha256 = sha(readFileSync(binary));
  const root = mkdtempSync(join(tmpdir(),'qbit-taproot-'));
  const dir = name=>mkdtempSync(join(root,name+'-'));
  let a,b,c;
  try {
    const minerDir = dir('B'), port = await freePort();
    const dump = join(minerDir,'regtest','mempool.dat');
    b = await startMiner(binary,minerDir,port);
    const leaf = async name=>startP2P(binary,dir(name),{port:await freePort([port]),peers:[port]});
    a = await leaf('A');
    c = await leaf('C');
    const all = ()=>[a.rpc,b.rpc,c.rpc];
    const topology = ()=>Promise.all([peers(a.rpc,1,false),peers(c.rpc,1,false),peers(b.rpc,2,true)]);
    stage = 'Taproot funding';
    const sender = await wallet(a.rpc), receiver = await wallet(c.rpc);
    const source = await sender.address(), bridge = await sender.address();
    const change = await sender.address(), recipient = await receiver.address();
    const {address:miner} = await b.rpc('decodescript','0014'+randomBytes(20).toString('hex'));
    const [first] = await b.rpc('generatetoaddress',1,source.address);
    const [reward] = (await b.rpc('getblock',first,2)).tx;
    assert.equal(reward.vout[0].value,50);
    assert.equal(reward.vout[0].scriptPubKey.hex,source.scriptPubKey);
    const tip = (await b.rpc('generatetoaddress',100,miner)).at(-1);
    await Promise.all(all().map(rpc=>atTip(rpc,tip)));
    await topology();
    stage = 'Taproot signatures';
    await a.rpc('syncwithvalidationinterfacequeue');
    const amount = CREDIT+FEES[1];
    const parent = await sender.spend(reward.txid,source,50*COIN,
      [[bridge,amount],[change,50*COIN-amount-FEES[0]]],154);
    const child = await sender.spend(parent.id,bridge,amount,[[recipient,CREDIT]],111);
    const pair = [parent,child], ids = pair.map(x=>x.id), digests = pair.map(x=>digest(x.raw));
    stage = 'initial native relay';
    for (const {id,raw} of pair) assert.equal(await a.rpc('sendrawtransaction',raw),id);
    await waitFor('C receives both',async()=>(await c.rpc('getrawmempool')).length === 2);
    for (const rpc of all()) await exact(rpc,pair);
    const checkpoint = await ledger(b.rpc,101,tip);
    const trials = [];
    for (const [sourceName,sourceNode,isolated] of [['C',c,a],['A',a,c]]) {
      stage = 'miner crash before '+sourceName;
      for (const n of [a,c]) assert.equal(await n.rpc('setnetworkactive',false),false);
      for (const rpc of all()) await peers(rpc,0);
      assert.deepEqual(await b.rpc('listwallets'),[]);
      await exact(b.rpc,pair);
      assert.equal(await ledger(b.rpc,101,tip),checkpoint);
      assert.equal(existsSync(dump),false);
      assert.equal(await b.killForTest(),'SIGKILL');
      assert.equal(existsSync(dump),false);
      b = await startMiner(binary,minerDir,port);
      await waitFor('miner pool',async()=>(await b.rpc('getmempoolinfo')).loaded);
      await atTip(b.rpc,tip);
      assert.equal(await ledger(b.rpc,101,tip),checkpoint);
      assert.deepEqual(await b.rpc('getrawmempool'),[]);
      assert.deepEqual(await b.rpc('getpeerinfo'),[]);
      for (const n of [a,c]) await exact(n.rpc,pair);
      stage = 'single peer '+sourceName;
      const src = sourceNode.rpc;
      assert.equal(await src('setnetworkactive',true),true);
      const [remote] = await peers(src,1,false);
      const [peer] = await peers(b.rpc,1,true);
      assert.equal(peer.addr,remote.addrbind);
      assert.equal(peer.addrbind,remote.addr);
      const passive = await observe(b.rpc,peer,tip,ids,15_000,false);
      let afterRelay = null;
      if (passive.state !== 'pending') {
        stage = 'explicit relay from '+sourceName;
        await exact(src,pair);
        for (const {id,raw} of pair) {
          const retained = await src('getrawtransaction',id,false);
          assert.ok(retained === raw);
          assert.equal(await src('sendrawtransaction',retained),id);
        }
        afterRelay = await observe(b.rpc,peer,tip,ids,45_000,true);
        assert.equal(afterRelay.state,'pending');
      }
      assert.deepEqual(await isolated.rpc('getpeerinfo'),[]);
      const restored = await exact(b.rpc,pair);
      assert.deepEqual(restored,digests);
      trials.push({source:sourceName,signal:'SIGKILL',dump:false,restartedEmpty:true,passive,
        explicitRelay:!!afterRelay,afterRelay,restored});
    }
    stage = 'block 102';
    assert.equal(await c.rpc('setnetworkactive',true),true);
    await topology();
    const [block] = await b.rpc('generatetoaddress',1,miner);
    await Promise.all(all().map(rpc=>atTip(rpc,block)));
    const utxos = [];
    for (const rpc of all()) {
      assert.deepEqual((await rpc('getblock',block)).tx.slice(1),ids);
      await exact(rpc,pair,block);
      assert.equal(await rpc('verifychain',4,0),true);
      utxos.push(await ledger(rpc,102,block));
    }
    assert.equal(new Set(utxos).size,1);
    assert.deepEqual(await b.rpc('listwallets'),[]);
    stage = 'single receipt';
    await c.rpc('syncwithvalidationinterfacequeue');
    const receipt = await receiver.w('gettransaction',child.id);
    assert.equal(receipt.confirmations,1);
    assert.equal(receipt.amount,7);
    assert.equal(receipt.details.length,1);
    assert.equal(receipt.details[0].category,'receive');
    assert.equal(receipt.details[0].address,recipient.address);
    const balance = (await receiver.w('getbalances')).mine;
    assert.equal(balance.trusted,7);
    assert.equal(balance.untrusted_pending,0);
    for (const who of [sender,receiver]) assert.equal((await who.w('getwalletinfo')).unlocked_until,0);
    return {result:'pass',control:'P2TR',samePatchedBinary:true,binarySha256,processes:3,
      network:'loopback regtest',ids,digests,feesSats:FEES,rateSatVb:2,tip101:tip,utxo101:checkpoint,trials,
      final:{height:102,block,utxos,verified:3,receipts:1,amountSats:CREDIT,confirmations:1}};
  } finally {
    const codes = await Promise.all([a,b,c].filter(Boolean).map(node=>node.shutdown()));
    rmSync(root,{recursive:true,force:true});
    if (stage === 'single receipt') assert.deepEqual(codes,[0,0,0]);
  }
}

try {
  assert.equal(process.argv.length,3);
  console.log(JSON.stringify(await run(process.argv[2]),null,2));
} catch (error) {
  const line = error.stack?.match(/check-taproot-reconnect\.mjs:(\d+)/)?.[1];
  console.error(JSON.stringify({result:'fail',stage,line,code:error.code}));
  process.exitCode = 1;
}
