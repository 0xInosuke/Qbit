import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import test from 'node:test';
import { keyPathScript, signPayment } from '../core/keypath.mjs';
import { watchPair } from '../core/watch-pair.mjs';

const genesis = '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
const tip = 'ab'.repeat(32), funding = 'bc'.repeat(32);
const sha = bytes=>createHash('sha256').update(bytes).digest();
const hash = bytes=>sha(sha(bytes)).reverse().toString('hex');
const key = ()=>generateKeyPairSync('ml-dsa-65').privateKey;
const sender = key(), bridge = key(), recipient = key();

// Feed actual signed fixture bytes to the read-only pairStatus verifier.
function payment(txid,privateKey,amount,outputs) {
  const hex = signPayment({
    inputs:[{txid,vout:0,privateKey,scriptPubKey:keyPathScript(privateKey),amountSats:BigInt(amount)}],
    outputs:outputs.map(([k,n])=>({scriptPubKey:keyPathScript(k),amountSats:BigInt(n)})),
    feeSats:BigInt(amount-outputs.reduce((sum,[,n])=>sum+n,0)),
  });
  const raw = Buffer.from(hex,'hex'), witness = raw.subarray(-5272,-4);
  const stripped = Buffer.concat([raw.subarray(0,4),raw.subarray(6,-5272),raw.subarray(-4)]);
  const weight = stripped.length*3+raw.length;
  return {txid:hash(stripped),hash:hash(raw),hex,version:2,size:raw.length,weight,vsize:Math.ceil(weight/4),
    vin:[{txid,vout:0,scriptSig:{hex:''},txinwitness:[witness.subarray(4,3313).toString('hex'),
      witness.subarray(-1952).toString('hex')]}],
    vout:outputs.map(([k,n],index)=>({n:index,value:n/1e8,scriptPubKey:{hex:keyPathScript(k).toString('hex')}}))};
}
const parent = payment(funding,sender,5_000_000_000,[[bridge,700002824],[sender,4299994266]]);
const child = payment(parent.txid,bridge,700002824,[[recipient,700000000]]);
const ids = [parent.txid,child.txid];
const digests = [parent,child].map(tx=>sha(Buffer.from(tx.hex,'hex')).toString('hex'));

// Mock only the monotonic reading inside a test. A scripted RPC advances
// the clock by the supplied number of milliseconds, keeping wall waits tiny.
function clock(t) {
  let ms = 0n;
  t.mock.method(process.hrtime,'bigint',()=>ms*1_000_000n);
  return delta=>{ms+=BigInt(delta);};
}

function fixture(advance,steps) {
  const data = {net:{version:320100,networkactive:true,connections:1},genesis,loaded:true,
    chain:{chain:'regtest',bestblockhash:tip,blocks:101,pruned:false,initialblockdownload:false},
    peer:{id:0,addr:'127.0.0.1:30500',addrbind:'127.0.0.1:30501',version:70016,inbound:true,relaytxes:true},
    txs:structuredClone([parent,child]),samples:0};
  const rpc = async (name,...args)=>{
    switch (name) {
      case 'getblockhash': assert.deepEqual(args,[0]); return data.genesis;
      case 'help': assert.deepEqual(args,['getnewqbitaddress']); return 'getnewqbitaddress ( "label" )';
      case 'getnetworkinfo': return data.net;
      case 'getblockchaininfo': return data.chain;
      case 'getpeerinfo': return [data.peer];
      case 'getmempoolinfo': return {loaded:data.loaded};
      case 'getrawmempool': {
        const [duration,pool] = steps[data.samples++];
        advance(duration);
        data.onSample?.();
        return pool;
      }
      case 'getmempoolentry': {
        const i = ids.indexOf(args[0]);
        return {wtxid:data.txs[i].hash,depends:i?[ids[0]]:[],spentby:i?[]:[ids[1]]};
      }
      case 'getrawtransaction':
        advance(2);
        data.onTx?.();
        return data.txs[ids.indexOf(args[0])];
      default: assert.fail('Unexpected RPC '+name);
    }
  };
  return {rpc,data};
}

test('watchPair zero budget does one full read even if an ID is already visible',async t=>{
  const advance = clock(t);
  for (const [count,state] of ['unobserved','partial','pending'].entries()) {
    const {rpc} = fixture(advance,[[7,ids.slice(0,count)]]);
    assert.deepEqual(await watchPair(rpc,ids,{budgetMs:0}),{
      budgetMs:0,intervalMs:250,elapsedMs:count===2?11:7,samples:1,largestGapMs:0,
      firstMs:[count?7:null,count===2?7:null],state,digests:count===2?digests:null,peerId:0,tip,
    });
  }
});

test('watchPair records first sightings across samples, stops on completion and verifies both digests',async t=>{
  const {rpc} = fixture(clock(t),[[8,[]],[10,[ids[0]]],[3,[ids[0]]],[19,[ids[1],ids[0]]]]);
  assert.deepEqual(await watchPair(rpc,ids,{budgetMs:45000,intervalMs:1}),{
    budgetMs:45000,intervalMs:1,elapsedMs:44,samples:4,largestGapMs:19,firstMs:[18,40],
    state:'pending',digests,peerId:0,tip,
  });
});

test('watchPair polls again at the deadline even if an earlier reply was slow',async t=>{
  const advance = clock(t);
  for (const pool of [[],[ids[0]],ids]) {
    const {rpc} = fixture(advance,[[15005,[]],[6,pool]]);
    const result = await watchPair(rpc,ids,{budgetMs:15000});
    assert.equal(result.samples,2);
    assert.equal(result.largestGapMs,6);
    assert.equal(result.state,['unobserved','partial','pending'][pool.length]);
    assert.deepEqual(result.firstMs,[pool.length?15011:null,pool.length===2?15011:null]);
    assert.ok(result.elapsedMs >= 15011);
  }
});

test('watchPair rejects unrelated, duplicated, child-only or regressing pool observations',async t=>{
  const advance = clock(t);
  for (const pool of [[funding],[ids[1]],[ids[0],ids[0]],[...ids,funding],[ids[0],funding]]) {
    const {rpc} = fixture(advance,[[1,pool]]);
    await assert.rejects(watchPair(rpc,ids,{budgetMs:0}),/interrupted/);
  }
  const {rpc} = fixture(advance,[[10,[ids[0]]],[1,[]]]);
  await assert.rejects(watchPair(rpc,ids,{budgetMs:10}),/interrupted/);
});

test('watchPair fails on wrong lab, changed tip, peer replacement or interrupted evidence checks',async t=>{
  const advance = clock(t);
  for (const change of [
    d=>d.net.connections++, d=>d.net.networkactive=false, d=>d.net.version--, d=>d.loaded=false,
    d=>d.genesis=tip, d=>d.chain.chain='main', d=>d.chain.initialblockdownload=true, d=>d.chain.blocks++,
    d=>d.peer.inbound=false, d=>d.peer.relaytxes=false, d=>d.peer.addrbind='127.0.0.2:30500',
    d=>d.onSample=()=>{d.peer.id++;},d=>d.onSample=()=>{d.chain.bestblockhash=funding;},
    d=>d.onTx=()=>{d.peer.addr='127.0.0.1:12345';}, d=>d.txs[1].hex+='00',
  ]) {
    const {rpc,data} = fixture(advance,[[4,ids]]);
    change(data);
    await assert.rejects(watchPair(rpc,ids,{budgetMs:0}),/interrupted|inconclusive/);
  }
});

test('watchPair rejects malformed IDs, invalid timing or unexpected options before RPC',async ()=>{
  let called = false;
  const rpc = ()=>{called=true;};
  for (const list of [[ids[0]],['x',ids[0]],[ids[0],ids[0]],[...ids,funding]]) {
    await assert.rejects(watchPair(rpc,list,{budgetMs:0}));
  }
  for (const options of [{},null,{budgetMs:-1},{budgetMs:0.5},{budgetMs:0,intervalMs:0},
    {budgetMs:100,intervalMs:Infinity},{budgetMs:0,confirm:true}]) {
    await assert.rejects(watchPair(rpc,ids,options));
  }
  assert.equal(called,false);
});
