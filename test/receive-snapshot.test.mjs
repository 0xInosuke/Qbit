// Exercise the address projection with deterministic, public regtest fields.
// The real daemon owns decoding and checksum validation for operator addresses.
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseRequest, readReceive } from '../wallet/receive.mjs';

const genesis='0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
const address='qbcrt1z'+'q'.repeat(58), other='qbcrt1z'+'p'.repeat(58);
const txid='ab'.repeat(32), otherTx='cd'.repeat(32), program='ef'.repeat(32);
const script='5220'+program, original='a1'.repeat(32), replacement='b2'.repeat(32);
const time=1735900000, expected=700_000_000;
const invalid={message:'Cannot verify this receiving request'};

function fixture({height=102,tip=original,confirmed=true,amounts=[7]}={}) {
  const sum=amounts.reduce((a,b)=>a+Math.round(b*1e8),0)/1e8;
  const anchor={height,hash:tip};
  const last={confirmations:+confirmed,...(confirmed?{blockhash:tip,blockheight:height}:{})};
  const details=amounts.map((amount,vout)=>({category:'receive',address,amount,vout,abandoned:false}));
  const outputs=amounts.map((value,n)=>({value,n,scriptPubKey:{address,hex:script}}));
  const f={
    chain:{chain:'regtest',blocks:height,bestblockhash:tip},
    pool:{mempool_sequence:7,txids:confirmed?[]:[txid]},
    info:{private_keys_enabled:true,descriptors:true,scanning:false,unlocked_until:0,lastprocessedblock:anchor},
    funds:{wallet_locked:true,spendable:confirmed?sum:0,unconfirmed:confirmed?0:sum,locked:0,immature:0},
    owner:{address,ismine:true,ischange:false,iswatchonly:false,iswitness:true,witness_version:2,
      witness_program:program,scriptPubKey:script,labels:['']},
    summary:{amount:sum,confirmations:+confirmed,txids:amounts.map(()=>txid),address},
    tx:{...last,txid,time,details,decoded:{txid,vout:outputs},lastprocessedblock:{...anchor},walletconflicts:[]},
    recent:details.map(row=>({...row,...last,txid,time})),
    calls:{},
  };
  function count(method) {
    f.calls[method]=(f.calls[method]??0)+1;
    f.before?.(method,f.calls[method]);
  }
  async function rpc(method,...params) {
    count(method);
    switch(method) {
      case 'getblockchaininfo': return structuredClone(f.chain);
      case 'getrawmempool': return structuredClone(f.pool);
      case 'getnetworkinfo': return {version:320100,connections:0};
      case 'getpeerinfo': return [];
      case 'getmempoolinfo': return {loaded:true};
      case 'getblockhash': return params[0]===0?genesis:tip;
      default: throw new Error('Unexpected node call');
    }
  }
  async function wallet(method,...params) {
    count(method);
    switch(method) {
      case 'getwalletinfo': return structuredClone(f.info);
      case 'getqbitbalance': return structuredClone(f.funds);
      case 'getaddressinfo':
        assert.deepEqual(params,[address]);
        return structuredClone(f.owner);
      case 'listtransactions': return structuredClone(f.recent);
      case 'listreceivedbyaddress':
        assert.deepEqual(params,[0,true,true,address]);
        return structuredClone([f.summary]);
      case 'gettransaction':
        assert.deepEqual(params,[txid,true,true]);
        return structuredClone(f.tx);
      default: throw new Error('Unexpected wallet call');
    }
  }
  f.read=(sats=expected)=>readReceive(rpc,wallet,address,sats);
  return f;
}

async function rejectEach(changes,settings) {
  for (const change of changes) {
    const f=fixture(settings);
    change(f);
    await assert.rejects(f.read(),invalid,String(change));
  }
}

test('payment requests preserve exact satoshis and reject ambiguous amounts or malformed address shapes',()=>{
  for (const [amount,expectedSats] of [['0.00000001',1],['7',expected],['7.00000001',expected+1],
    ['0.5',50000000],['20999999.99999999',2099999999999999],['21000000.00000000',2100000000000000]]) {
    assert.deepEqual(parseRequest(address,amount),{address,expectedSats});
  }
  for (const amount of [0,1n,null,{},'', '0','0.00000000','-1','+1','01','.1','1.','1e-8',' 1','1\n',
    '1,000','0.000000001','0.100000000','21000000.00000001','21000001','100000000']) {
    assert.throws(()=>parseRequest(address,amount),invalid);
  }
  for (const bad of [null,[address],other.toUpperCase(),address.slice(1),address+'0',address.slice(0,-1)+'i']) {
    assert.throws(()=>parseRequest(bad,'1'),invalid);
  }
});

test('empty request waits without looking up unrelated transactions or using the wallet balance as a receipt',async()=>{
  const f=fixture({amounts:[],confirmed:false});
  f.pool.txids=[];
  f.funds.spendable=15;
  assert.deepEqual((await f.read()).receive,
    {address,expectedSats:expected,status:'waiting',confirmedSats:0,pendingSats:0,payments:[]});
  assert.equal(f.calls.gettransaction,undefined);
  for (const amount of [0,-1,0.5,NaN,Infinity,'7',2100000000000001]) await assert.rejects(f.read(amount),invalid);
});

test('one request transitions from pool to block, back to pool on reorg and into the new active block once',async()=>{
  for (const [height,tip,confirmed] of [[101,otherTx,false],[102,original,true],[103,replacement,false],[104,program,true]]) {
    const f=fixture({height,tip,confirmed});
    const result=await f.read();
    const status=confirmed?'confirmed':'pending';
    assert.equal(result.tip,tip);
    assert.equal(result.stale,false);
    assert.deepEqual(result.receive,{address,expectedSats:expected,status,
      confirmedSats:confirmed?expected:0,pendingSats:confirmed?0:expected,
      payments:[{txid,vout:0,amountSats:expected,confirmations:+confirmed,blockHeight:confirmed?height:null,time,status}]});
    assert.equal(f.calls.gettransaction,1);
  }
});

test('the address history still finds a spent payment outside the recent activity page',async()=>{
  const f=fixture();
  f.funds.spendable=0;
  f.recent=Array.from({length:101},(_,i)=>({...f.recent[0],txid:otherTx,address:other,vout:i}));
  const snapshot=await f.read();
  assert.equal(snapshot.receipts.length,50);
  assert.ok(snapshot.receipts.every(row=>row.address===other));
  assert.equal(snapshot.spendableSats,0);
  assert.equal(snapshot.receive.status,'confirmed');
  assert.equal(snapshot.receive.confirmedSats,expected);
});

test('two distinct outputs under one transaction require review even when their sum matches',async()=>{
  for (const confirmed of [true,false]) {
    const f=fixture({confirmed,amounts:[2.5,4.5]});
    const {receive}=await f.read();
    assert.equal(f.calls.gettransaction,1);
    assert.equal(receive.status,'review');
    assert.deepEqual(receive.payments.map(p=>[p.vout,p.amountSats]),[[0,250000000],[1,450000000]]);
    assert.deepEqual([receive.confirmedSats,receive.pendingSats],confirmed?[expected,0]:[0,expected]);
  }
  const f=fixture({amounts:[2.5,4.5]});
  f.tx.details[1].vout=0;
  await assert.rejects(f.read(),invalid);
});

test('eviction, self-payment and overpayment cannot turn a request into an exact settlement',async()=>{
  const f=fixture({confirmed:false});
  f.pool.txids=[];
  f.funds.unconfirmed=0;
  const {receive}=await f.read();
  assert.deepEqual([receive.status,receive.confirmedSats,receive.pendingSats,receive.payments],['review',0,0,[]]);
  const self=fixture();
  self.tx.details.push({category:'send',address,vout:0,amount:-7});
  assert.equal((await self.read()).receive.status,'review');
  for (const amount of [expected-1,expected+1]) assert.equal((await fixture().read(amount)).receive.status,'review');
});

test('receive verification rejects non-owned, change, reserve, watch-only or wrong-script destinations',async()=>{
  await rejectEach([{address:other},{ismine:false},{ischange:true},{iswatchonly:true},{iswitness:false},
    {witness_version:1},{witness_program:'a'},{scriptPubKey:'5120'+program},{labels:[]},{labels:[{}]}]
    .map(change=>f=>Object.assign(f.owner,change)));
});

test('address aggregates, active-chain heights and recent receipts must match decoded outputs',async()=>{
  await rejectEach([
    f=>f.summary.amount++, f=>f.summary.confirmations++, f=>f.summary.address=other,
    f=>f.summary.txids=Array(33).fill(txid), f=>f.summary.txids=[txid.toUpperCase()],
    f=>f.tx.txid=otherTx, f=>f.tx.decoded.txid=otherTx, f=>f.tx.confirmations=-1,
    f=>f.tx.blockhash=replacement, f=>f.tx.blockheight--, f=>f.tx.lastprocessedblock.hash=replacement,
    f=>f.tx.details[0].vout=1, f=>f.tx.details[0].abandoned=true, f=>f.tx.details[0].amount=6,
    f=>f.tx.decoded.vout[0].n++, f=>f.tx.decoded.vout[0].scriptPubKey.hex='5220'+replacement,
    f=>f.tx.decoded.vout[0].scriptPubKey.address=other,
    f=>f.tx.decoded.vout.push(structuredClone(f.tx.decoded.vout[0])),
    f=>f.recent[0].vout=1, f=>f.recent[0].amount=8, f=>f.pool.txids=[txid],
  ]);
  await rejectEach([f=>f.tx.blockheight=102,f=>f.tx.blockhash=original],{confirmed:false});
});

test('receive totals reject sub-satoshi, unsafe or non-numeric amounts and accept one satoshi exactly',async()=>{
  const f=fixture({amounts:[0.00000001]});
  assert.equal((await f.read(1)).receive.confirmedSats,1);
  for (const value of [7.000000001,'7',Infinity,NaN,-1,21000001]) {
    const bad=fixture();
    bad.recent=[];
    bad.tx.details[0].amount=bad.tx.decoded.vout[0].value=value;
    await assert.rejects(bad.read(),invalid);
  }
});

test('a wallet freeze or unlock during address scanning invalidates the earlier inventory',async()=>{
  for (const change of [{spendable:0,locked:7},{wallet_locked:false},{immature:1},{unconfirmed:1}]) {
    const f=fixture();
    f.before=method=>{if (method==='gettransaction') Object.assign(f.funds,change);};
    await assert.rejects(f.read(),invalid);
    assert.equal(f.calls.getqbitbalance,3);
  }
});

test('mid-read ownership, address, lock, chain, inventory or pool changes fail without leaking details',async()=>{
  const changes=[
    ['getaddressinfo',2,f=>f.owner.ismine=false],
    ['getaddressinfo',2,f=>Object.assign(f.owner,{scriptPubKey:'5220'+replacement,witness_program:replacement})],
    ['listreceivedbyaddress',2,f=>f.summary.amount++],
    ['getwalletinfo',3,f=>f.info.unlocked_until=123],
    ['getwalletinfo',3,f=>f.info.scanning=true],
    ['getqbitbalance',2,f=>f.funds.spendable=5],
    ['getrawmempool',4,f=>f.pool.mempool_sequence++],
    ['getrawmempool',4,f=>f.pool.txids=[otherTx]],
    ['getblockchaininfo',3,f=>f.chain.bestblockhash=replacement],
    ['gettransaction',1,()=>{throw new Error('private wallet error');}],
  ];
  for (const [target,n,change] of changes) {
    const f=fixture();
    f.before=(method,count)=>{if (method===target && count===n) change(f);};
    await assert.rejects(f.read(),invalid,target);
  }
});
