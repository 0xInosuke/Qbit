import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { keyPathScript, signPayment } from '../core/keypath.mjs';
import { relayPair } from '../core/relay-pair.mjs';

const genesis = '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
const tip = 'ab'.repeat(32), fund = 'bc'.repeat(32);
const sha = bytes=>createHash('sha256').update(bytes).digest();
const hash = bytes=>sha(sha(bytes)).reverse().toString('hex');
const mine = ()=>generateKeyPairSync('ml-dsa-65').privateKey;
const source = mine(), next = mine(), dest = mine();

function payment(txid,index,privateKey,amount,outputs,fee) {
  const built = Buffer.from(signPayment({inputs:[{txid,vout:index,amountSats:BigInt(amount),
    scriptPubKey:keyPathScript(privateKey),privateKey}],
    outputs:outputs.map(([key,value])=>({scriptPubKey:keyPathScript(key),amountSats:BigInt(value)})),
    feeSats:BigInt(fee)}),'hex');
  const witness = built.subarray(-5272,-4);
  const stripped = Buffer.concat([built.subarray(0,4),built.subarray(6,-5272),built.subarray(-4)]);
  const weight = stripped.length*3+built.length;
  return {txid:hash(stripped),hash:hash(built),hex:built.toString('hex'),
    version:2,size:built.length,weight,vsize:Math.ceil(weight/4),
    vin:[{txid,vout:index,scriptSig:{hex:''},txinwitness:[
      witness.subarray(4,3313).toString('hex'),witness.subarray(-1952).toString('hex')]}],
    vout:outputs.map(([key,value],n)=>({n,value:value/1e8,scriptPubKey:{hex:keyPathScript(key).toString('hex')}}))};
}

function scenario(index=1) {
  const outputs = [[dest,50_000_000],[next,49_997_090]];
  if (index === 0) outputs.reverse();
  const parent = payment(fund,3,source,100_000_000,outputs,2910);
  const child = payment(parent.txid,index,next,49_997_090,[[dest,49_994_266]],2824);
  const entry = (tx,depends,spentby,fee)=>({
    depends,spentby,ancestorcount:1+depends.length,descendantcount:1+spentby.length,
    wtxid:tx.hash,weight:tx.weight,vsize_bip141:tx.vsize,fees:{base:fee/1e8},
  });
  return {
    parent,child,first:entry(parent,[],[child.txid],2910),second:entry(child,[parent.txid],[],2824),
    coin:{bestblock:tip,value:1,confirmations:100,coinbase:true,scriptPubKey:{hex:keyPathScript(source).toString('hex')}},
    chain:{chain:'regtest',bestblockhash:tip,pruned:false,initialblockdownload:false},
    net:{version:320100,connections:1,networkactive:true},
    peer:{addr:'127.0.0.1:31000',addrbind:'127.0.0.1:32000',version:70016,relaytxes:true},
  };
}
const sample = scenario();

function fixture(base=sample) {
  const state = structuredClone(base);
  const ids = [base.parent.txid,base.child.txid];
  const sent = [], calls = [];
  const rpc = async (method,...params)=>{
    calls.push(method);
    const [id,verbose] = params;
    const tx = id === ids[0] ? state.parent : state.child;
    switch (method) {
      case 'getnetworkinfo': return state.net;
      case 'getblockchaininfo': return state.chain;
      case 'getblockhash': assert.deepEqual(params,[0]); return genesis;
      case 'getpeerinfo': return [state.peer];
      case 'help': return 'getnewqbitaddress ( "label" )';
      case 'getrawtransaction': return verbose ? tx : state.raw ?? tx.hex;
      case 'gettxout': assert.deepEqual(params,[fund,3,false]); return state.coin;
      case 'getmempoolentry': return id === ids[0] ? state.first : state.second;
      case 'sendrawtransaction':
        assert.equal(params.length,1);
        sent.push(id);
        state.after?.();
        return state.ack ?? ids[sent.length-1];
      default: assert.fail('Unexpected method '+method);
    }
  };
  return {state,sent,ids,rpc,calls};
}

test('relayPair previews without writes then requests unchanged parent and child in order for either vout',async ()=>{
  for (const [index,base] of [scenario(0),sample].entries()) {
    const {rpc,sent,ids} = fixture(base);
    const preview = await relayPair(rpc,...ids);
    assert.deepEqual(preview,{announced:false,parentId:ids[0],childId:ids[1],parentVout:index,
      parentFeeSats:2910,childFeeSats:2824,peers:1});
    assert.deepEqual(sent,[]);
    assert.deepEqual(await relayPair(rpc,...ids,{confirm:true}),{...preview,announced:true});
    assert.deepEqual(sent,[base.parent.hex,base.child.hex]);
  }
});

test('relayPair rejects invalid or repeated IDs and ambiguous confirmation before contacting the node',async ()=>{
  const {rpc,ids,calls} = fixture();
  for (const args of [[ids[0],ids[0]],['tx',ids[1]],[fund.toUpperCase(),ids[1]],[...ids,null],
    [...ids,{confirm:1}],[...ids,{confirm:true,fee:10}],[...ids,Object.create({confirm:true})]]) {
    await assert.rejects(relayPair(rpc,...args));
  }
  assert.deepEqual(calls,[]);
});

async function rejectChanges(mutations) {
  for (const change of mutations) {
    const {state,sent,ids,rpc} = fixture();
    change(state);
    await assert.rejects(relayPair(rpc,...ids,{confirm:true}),String(change));
    assert.deepEqual(sent,[]);
  }
}

test('relayPair requires an active synchronized private lab and a loopback relay peer',async ()=>{
  await rejectChanges([s=>s.net.version--,s=>s.chain.chain='main',s=>s.chain.pruned=true,
    s=>s.chain.initialblockdownload=true,s=>s.net.networkactive=false,s=>s.net.connections=0,
    s=>s.peer.addr='127.0.0.2:31000',s=>s.peer.addrbind='127.0.0.1:65536',
    s=>s.peer.relaytxes=false,s=>s.peer.version=0]);
});

test('relayPair refuses absent, confirmed, immature, wider and mismatched dependency graphs',async ()=>{
  await rejectChanges([s=>s.coin=null,s=>s.coin.confirmations=99,s=>s.coin.bestblock=fund,
    s=>s.parent.confirmations=1,s=>s.child.blockhash=tip,s=>s.first=null,s=>s.second=null,
    s=>s.first.depends.push(fund),s=>s.first.spentby.push(tip),s=>s.second.spentby.push(tip),
    s=>s.second.depends[0]=fund,s=>s.parent.vin.push(s.parent.vin[0]),s=>s.second.ancestorcount++,
    s=>s.child.vin[0].txid=tip,s=>s.child.vin[0].vout=0,s=>s.child.vout.push(s.child.vout[0])]);
});

test('relayPair checks witness commitments, exact bytes, IDs, sizes and both base fees',async ()=>{
  await rejectChanges([s=>s.coin.scriptPubKey.hex='5220'+tip,s=>s.first.wtxid=fund,
    s=>s.second.vsize_bip141++,s=>s.second.fees.base=0,s=>s.first.fees.base=1,
    s=>s.child.vin[0].txinwitness.pop(),s=>s.parent.vin[0].txinwitness[0]='00'.repeat(3309),
    s=>s.parent.size++,s=>s.parent.txid=tip,s=>s.child.vout[0].value=1,s=>s.child.hex+='00',
    s=>s.raw='00']);
});

test('relayPair stops before the child if the parent acknowledgment or second snapshot changes',async ()=>{
  for (const change of [s=>s.first=null,s=>s.peer.relaytxes=false,s=>s.second.spentby.push(fund),
    s=>s.chain.bestblockhash=s.coin.bestblock=fund,s=>s.ack=tip,s=>s.raw='00']) {
    const {state,sent,rpc,ids} = fixture();
    state.after = ()=>change(state);
    await assert.rejects(relayPair(rpc,...ids,{confirm:true}));
    assert.deepEqual(sent,[sample.parent.hex]);
  }
});
