import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { keyPathScript, signPayment } from '../core/keypath.mjs';
import { pairStatus, parseStatusArgs } from '../core/pair-status.mjs';

const genesis = '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
const blockHash = 'ab'.repeat(32), tip = 'bc'.repeat(32), fund = 'cd'.repeat(32);
const sha = bytes=>createHash('sha256').update(bytes).digest();
const hash = bytes=>sha(sha(bytes)).reverse().toString('hex');
const key = ()=>generateKeyPairSync('ml-dsa-65').privateKey;
const a = key(), b = key(), c = key();

function tx(txid,privateKey,amount,outputs) {
  const value = BigInt(amount), scriptPubKey = keyPathScript(privateKey);
  const hex = signPayment({inputs:[{txid,vout:0,amountSats:value,scriptPubKey,privateKey}],
    outputs:outputs.map(([k,sats])=>({scriptPubKey:keyPathScript(k),amountSats:BigInt(sats)})),
    feeSats:value-BigInt(outputs.reduce((sum,[,sats])=>sum+sats,0))});
  const raw = Buffer.from(hex,'hex');
  const stripped = Buffer.concat([raw.subarray(0,4),raw.subarray(6,-5272),raw.subarray(-4)]);
  const witness = raw.subarray(-5272,-4), weight = stripped.length*3+raw.length;
  return {txid:hash(stripped),hash:hash(raw),hex,version:2,size:raw.length,weight,vsize:Math.ceil(weight/4),
    vin:[{txid,vout:0,scriptSig:{hex:''},txinwitness:[
      witness.subarray(4,3313).toString('hex'),witness.subarray(-1952).toString('hex')]}],
    vout:outputs.map(([k,sats],n)=>({n,value:sats/1e8,scriptPubKey:{hex:keyPathScript(k).toString('hex')}}))};
}
const parent = tx(fund,a,5_000_000_000,[[b,700002824],[a,4299994266]]);
const child = tx(parent.txid,b,700002824,[[c,700000000]]);
const ids = [parent.txid,child.txid];
const digests = [parent,child].map(row=>sha(Buffer.from(row.hex,'hex')).toString('hex'));

function fixture(p=true,c=true) {
  const data = {
    chain:{chain:'regtest',pruned:false,initialblockdownload:false,blocks:103,bestblockhash:tip},
    net:{version:320100,networkactive:true,connections:1},
    peers:[{addr:'127.0.0.1:12001',addrbind:'127.0.0.1:12002'}],genesis,loaded:true,
    entries:[p && {wtxid:parent.hash,depends:[],spentby:c ? [child.txid] : []},
      c && {wtxid:child.hash,depends:p ? [parent.txid] : [],spentby:[]}],
    txs:structuredClone([parent,child]),active:blockHash,
    block:{hash:blockHash,height:102,confirmations:2,tx:[fund,...ids]},
    mined:{in_active_chain:true,blockhash:blockHash,confirmations:2},
  };
  const calls = [];
  const rpc = async (method,...args)=>{
    calls.push(method);
    switch (method) {
      case 'getnetworkinfo': return data.net;
      case 'getblockchaininfo': return {...data.chain};
      case 'getblockhash': return args[0] === 0 ? data.genesis : data.active;
      case 'getpeerinfo': return data.peers;
      case 'help': assert.deepEqual(args,['getnewqbitaddress']); return 'getnewqbitaddress ( "label" )';
      case 'getmempoolinfo': return {loaded:data.loaded};
      case 'getmempoolentry': {
        const entry = data.entries[ids.indexOf(args[0])];
        if (!entry) throw Object.assign(new Error('unavailable'),{code:data.code ?? -5});
        return entry;
      }
      case 'getrawtransaction': {
        assert.equal(args[1],true);
        const record = data.txs[ids.indexOf(args[0])];
        data.onRead?.();
        if (args.length === 2) return record;
        assert.equal(args[2],blockHash);
        return {...record,...data.mined};
      }
      case 'getblock': assert.deepEqual(args,[blockHash,1]); return data.block;
      default: assert.fail('Disallowed RPC '+method);
    }
  };
  return {data,rpc,calls};
}

test('pairStatus reads both signed bytes from the local pool and never queries a block or wallet',async ()=>{
  const {rpc,calls} = fixture();
  assert.deepEqual(await pairStatus(rpc,...ids),{state:'pending',ids,seen:[true,true],digests});
  assert.ok(!calls.includes('getblock'));
  assert.equal(calls.filter(m=>m==='getmempoolentry').length,4);
});

test('pairStatus distinguishes both partial cases and local absence from RPC and startup failures',async ()=>{
  for (const seen of [[true,false],[false,true],[false,false]]) {
    const {rpc,calls} = fixture(...seen);
    assert.deepEqual(await pairStatus(rpc,...ids),{ids,seen,state:seen.some(Boolean)?'partial':'unobserved'});
    assert.equal(calls.filter(m=>m==='getrawtransaction').length,seen.filter(Boolean).length);
  }
  for (const code of [-1,-28,'ECONNREFUSED','-5']) {
    const {data,rpc} = fixture(false,false);
    data.code = code;
    await assert.rejects(pairStatus(rpc,...ids));
  }
});

test('pairStatus verifies both IDs in a supplied active block with current confirmations and matching digests',async ()=>{
  const {rpc,calls,data} = fixture(false,false);
  data.peers = [];
  data.net.connections = 0;
  data.net.networkactive = false;
  assert.deepEqual(await pairStatus(rpc,...ids,{blockHash}),
    {state:'confirmed',ids,seen:[true,true],digests,blockHash,height:102,confirmations:2});
  assert.ok(!calls.includes('getmempoolentry'));
});

test('pairStatus rejects inactive, changed, reversed, incomplete or inconsistent block evidence',async ()=>{
  for (const change of [
    s=>s.active=tip,s=>s.block.hash=tip,s=>s.block.confirmations=0,s=>s.block.tx.reverse(),
    s=>s.block.tx.pop(),s=>s.block.tx.push(ids[0]),s=>s.mined.confirmations=1,
    s=>s.mined.in_active_chain=false,s=>s.mined.blockhash=tip,s=>s.onRead=()=>{s.active=tip;},
  ]) {
    const {rpc,data} = fixture();
    change(data);
    await assert.rejects(pairStatus(rpc,...ids,{blockHash}),String(change));
  }
});

test('pairStatus fails closed on the wrong lab, stale pool, bad link or altered signed bytes',async ()=>{
  for (const change of [
    s=>s.chain.chain='main',s=>s.genesis=tip,s=>s.net.version--,s=>s.chain.initialblockdownload=true,
    s=>s.loaded=false,s=>s.peers[0].addr='127.0.0.2:12001',s=>s.entries[1].depends=[],
    s=>s.entries[0].spentby=[],s=>s.entries[0].wtxid=tip,s=>s.txs[1].vin[0].txid=fund,
    s=>s.txs[0].hex+='00',s=>s.txs[1].vin[0].txinwitness.pop(),s=>s.txs[0].vout[0].value++,
    s=>s.onRead=()=>{s.chain.blocks++;},s=>s.onRead=()=>{s.entries[0].spentby=[];},
  ]) {
    const {rpc,data} = fixture();
    change(data);
    await assert.rejects(pairStatus(rpc,...ids),String(change));
  }
});

test('pairStatus accepts only two distinct canonical IDs and a single optional block selector',async ()=>{
  const {rpc,calls} = fixture();
  await assert.rejects(pairStatus(rpc,ids[0],ids[0]));
  await assert.rejects(pairStatus(rpc,...ids,{blockHash:'x'}));
  await assert.rejects(pairStatus(rpc,...ids,{confirm:true}));
  assert.deepEqual(calls,[]);
  const base = ['--datadir','/tmp/local','--rpcport','18443'];
  assert.deepEqual(parseStatusArgs([...base,...ids,'--block',blockHash]),
    {datadir:'/tmp/local',port:18443,blockHash,ids});
  for (const args of [[...base,'--block',tip,'--block',tip],[...base,'--confirm'],
    [...base,'--rpcport','18443'],[...base,'--host','localhost'],['--datadir','relative','--rpcport','12'],
    ['--datadir','/tmp/local','--rpcport','65536']]) {
    assert.throws(()=>parseStatusArgs([...args,...ids]));
  }
});
