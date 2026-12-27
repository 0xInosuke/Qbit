import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { request } from 'node:http';
import { readWallet } from '../wallet/snapshot.mjs';
import { options, startWallet } from '../wallet/server.mjs';

const genesis='0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
const tip='b'.repeat(64), anchor='f'.repeat(64), paid='c'.repeat(64), pending='d'.repeat(64);
const sample={category:'receive',amount:7,txid:paid,vout:0,time:1770000000,
  address:'qbcrt1z'+'q'.repeat(58),blockheight:102,blockhash:anchor,confirmations:3,label:'PRIVATE_LABEL'};
const next={category:'receive',amount:2.5,txid:pending,vout:1,time:1770000020,
  address:sample.address,confirmations:0,trusted:false};

function node() {
  const state={chain:{chain:'regtest',blocks:104,bestblockhash:tip},network:{version:320100,connections:0},
    peers:[],pool:{txids:[pending],mempool_sequence:10},loaded:true,
    info:{walletname:'PRIVATE_NAME',private_keys_enabled:true,descriptors:true,scanning:false,
      lastprocessedblock:{hash:tip,height:104},unlocked_until:0},
    funds:{spendable:1.23456789,immature:50,locked:0.00000001,unconfirmed:2.5,wallet_locked:true},
    rows:structuredClone([sample,next]),calls:[]};
  async function rpc(method,...args) {
    state.calls.push(method);
    if (state.down) throw new Error('PRIVATE_RPC');
    if (method==='getblockchaininfo') return {...state.chain};
    if (method==='getnetworkinfo') return state.network;
    if (method==='getpeerinfo') return state.peers;
    if (method==='getblockhash') return args[0]===0?genesis:anchor;
    if (method==='getmempoolinfo') return {loaded:state.loaded};
    if (method==='getrawmempool') return state.pool;
    throw new Error('Unexpected node method');
  }
  async function wallet(method,...args) {
    if (method==='getwalletinfo') return state.info;
    if (method==='getqbitbalance') return state.funds;
    if (method==='listtransactions') {
      assert.deepEqual(args,['*',101,0,true]);
      state.onHistory?.();
      return state.rows;
    }
    throw new Error('Unexpected wallet method');
  }
  return {state,rpc,wallet,read:()=>readWallet(rpc,wallet)};
}

test('locked wallet inventory uses satoshis independently of the receipt list',async()=>{
  const {read,state}=node();
  const s=await read();
  assert.deepEqual([s.spendableSats,s.immatureSats,s.lockedSats,s.pendingSats,s.walletLocked],
    [123456789,5000000000,1,250000000,true]);
  assert.deepEqual(s.receipts.map(r=>[r.status,r.blockHeight,r.amountSats,r.confirmations]),
    [['pending',null,250000000,0],['confirmed',102,700000000,3]]);
  assert.doesNotMatch(JSON.stringify(s),/PRIVATE_|label|trusted|walletname|unlocked_until/);
  state.info.unlocked_until=4000000000;
  state.funds.wallet_locked=false;
  assert.equal((await read()).walletLocked,false);
});

test('receipt rows ignore inactive, conflicted, mining, send and unrelated address activity',async()=>{
  const {read,state}=node();
  state.rows=[{...next,txid:'0'.repeat(64)},{...sample,confirmations:-1},{...next,abandoned:true},
    {...sample,category:'generate'},{...sample,category:'send'},{...sample,address:'different'}];
  assert.deepEqual((await read()).receipts,[]);
});

test('receipt identity includes output index and history is bounded',async()=>{
  const {read,state}=node();
  state.rows=Array.from({length:101},(_,i)=>({...sample,vout:i}));
  const {receipts}=await read();
  assert.equal(receipts.length,50);
  assert.equal(receipts[0].vout,100);
  assert.equal(receipts.at(-1).vout,51);
  state.rows.push(next);
  await assert.rejects(read);
  state.rows=[next,next];
  await assert.rejects(read);
});

test('partial balances and reorganizing wallets never produce a mixed snapshot',async()=>{
  for (const change of [
    s=>s.chain.blocks++,s=>s.chain.bestblockhash=paid,s=>s.info.scanning=true,
    s=>s.info.unlocked_until=7,s=>s.funds.spendable++,s=>s.pool.mempool_sequence++,s=>s.pool.txids.pop(),
  ]) {
    const {read,state}=node();
    state.onHistory=()=>change(state);
    await assert.rejects(read,/consistent private wallet/);
  }
});

test('wallet reader rejects wrong network, remote peers, malformed amounts and detached blocks',async()=>{
  for (const change of [
    s=>s.chain.chain='main',s=>s.network.version=310000,s=>s.loaded=false,
    s=>{s.network.connections=1;s.peers=[{addr:'192.0.2.1:4567',addrbind:'127.0.0.1:321'}];},
    s=>s.info.private_keys_enabled=false,s=>delete s.info.unlocked_until,s=>s.info.descriptors=false,
    s=>s.pool.txids.push(pending),s=>s.funds.immature=-1,s=>s.funds.spendable=0.000000001,
    s=>s.funds.locked=21000000,s=>s.funds.unconfirmed='1',s=>s.rows[0].blockhash=tip,
    s=>s.rows[0].confirmations++,s=>s.rows[0].address='qbcrt1zbad',s=>s.rows[1].blockheight=101,
    s=>s.rows[1].vout=-1,s=>s.rows[1].amount=NaN,s=>s.rows[1].time=2**32,s=>s.rows[0].txid=pending,
  ]) {
    const {read,state}=node();
    change(state);
    await assert.rejects(read,/consistent private wallet/);
  }
});

const auth=app=>'Bearer '+new URL(app.link).hash.slice('#session='.length);
function get(app,path='/api',headers={},method='GET') {
  return new Promise((resolve,reject)=>{
    const req=request(app.url+path,{headers,method,agent:false},async res=>{
      let body='';
      for await (const chunk of res) body+=chunk;
      resolve({code:res.statusCode,headers:res.headers,body});
    });
    req.on('error',reject);
    req.end();
  });
}

test('only the current private link can trigger a wallet read, with no browser parameters',async t=>{
  const lab=node();
  const a=await startWallet(lab), b=await startWallet(lab);
  t.after(()=>Promise.all([a.close(),b.close()]));
  const authorization=auth(a);
  const home=await get(a,'/');
  assert.equal(home.code,200);
  assert.ok(!home.body.includes(authorization.slice(7)));
  assert.match(home.headers['content-security-policy'],/frame-ancestors 'none'/);
  assert.equal(home.headers['cache-control'],'no-store');
  assert.equal(home.headers['access-control-allow-origin'],undefined);
  for (const [headers,code] of [
    [{},401],[{authorization:auth(b)},401],[{authorization:[authorization,authorization]},401],
    [{authorization,origin:'http://localhost'},403],[{authorization,host:'localhost'},403],
    [{authorization,'sec-fetch-site':'cross-site'},403],
  ]) assert.equal((await get(a,'/api',headers)).code,code);
  for (const path of ['/api?wallet=second','/api/','/wallet/receiver','/rpc','/api?method=stop'])
    assert.equal((await get(a,path,{authorization})).code,404);
  for (const method of ['POST','PUT','DELETE','OPTIONS']) assert.equal((await get(a,'/api',{authorization},method)).code,405);
  assert.equal(lab.state.calls.length,0);
  const live=await get(a,'/api',{authorization,origin:a.url});
  assert.equal(live.code,200);
  assert.equal(JSON.parse(live.body).walletLocked,true);
  assert.ok(!live.body.includes(authorization.slice(7)));
  assert.equal(live.headers['set-cookie'],undefined);
});

test('loss of RPC hides stale signing status and cannot leak RPC errors',async t=>{
  const lab=node();
  const a=await startWallet(lab);
  t.after(()=>a.close());
  const fetchView=()=>get(a,'/api',{authorization:auth(a)});
  lab.state.down=true;
  const initial=await fetchView();
  assert.equal(initial.code,503);
  assert.doesNotMatch(initial.body,/PRIVATE_/);
  lab.state.down=false;
  const live=JSON.parse((await fetchView()).body);
  lab.state.down=true;
  const stale=JSON.parse((await fetchView()).body);
  assert.deepEqual(stale,{...live,stale:true,walletLocked:null});
  lab.state.down=false;
  assert.equal(JSON.parse((await fetchView()).body).stale,false);
  assert.equal(a.close(),a.close());
});

test('dedicated wallet and demo launchers have disjoint validated options',()=>{
  const args=['--datadir','/data','--rpcport','3925','--wallet','test'];
  assert.deepEqual(options(args),{port:0,reader:{datadir:'/data',port:3925,name:'test'}});
  for (const extra of [['--port','3925'],['--port','65536'],['--seconds','7'],['--wallet','second'],['--binary','demo']])
    assert.throws(()=>options([...args,...extra]));
  assert.throws(()=>options([...args.slice(0,-1),'a/b']));
  assert.throws(()=>options(args,true));
  const demo=['--binary','daemon'];
  assert.equal(options(demo,true).seconds,30);
  assert.throws(()=>options([...demo,'--seconds','2'],true));
  assert.throws(()=>options([...demo,'--seconds','3601'],true));
});

test('wallet demo refuses environment proxy routing before any daemon launch',()=>{
  const code="import {fixture} from '"+new URL('../wallet/demo.mjs',import.meta.url).href+
    "'; await fixture('unreachable').catch(e=>{ if(!e.message.includes('proxy mode'))process.exitCode=1;else console.log('blocked') })";
  for (const env of [{NODE_USE_ENV_PROXY:'1'},{NODE_OPTIONS:'--use-env-proxy'}]) {
    const run=spawnSync(process.execPath,['--input-type=module','-e',code],{encoding:'utf8',env:{...process.env,...env}});
    assert.equal(run.status,0);
    assert.equal(run.stdout.trim(),'blocked');
  }
});
