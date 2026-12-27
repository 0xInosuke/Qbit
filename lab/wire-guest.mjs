// Isolated native wire lab. The console carries commands, public addresses
// and measurements. No raw transactions, block data or peer messages.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { hostname, release } from 'node:os';
import { createInterface } from 'node:readline';
import { loadLink } from '../link.mjs';
import { startWireLink } from '../core/wire-links.mjs';
import { startP2P,waitFor } from '../core/p2p-node.mjs';

const id=hostname().slice(-1), hub='10.17.17.2', link=loadLink('/link');
const boot=readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();
const emit=(event,data)=>console.log('QBIT '+JSON.stringify({id,event,boot,...data}));
let node,wire,wallet,secret,address,stage='boot';

async function state() {
  const {blocks:height,bestblockhash:tip,chainwork}=await node.rpc('getblockchaininfo');
  const pending=(await node.rpc('getrawmempool')).length;
  return {height,tip,chainwork,pending,channels:wire?.snapshot()};
}

async function walletOperation(method,...args) {
  await wallet('walletpassphrase',secret,60);
  try { return await wallet(method,...args); }
  finally { await wallet('walletlock'); }
}

async function balance() {
  await node.rpc('syncwithvalidationinterfacequeue');
  const row=await wallet('getqbitbalance');
  assert.equal(row.wallet_locked,true);
  return {spendable:row.spendable,pendingCredit:row.unconfirmed,immature:row.immature};
}

async function connected() {
  const count=id==='B'?2:1;
  const peers=await waitFor('authenticated peers',async()=>{
    const rows=await node.rpc('getpeerinfo');
    return rows.length===count && rows.every(p=>p.version>0 && p.relaytxes && p.minfeefilter<=0.00002) && rows;
  });
  assert.deepEqual(wire.snapshot().active,id==='B' ? [...link.remotes].sort() : [hub]);
  for (const p of peers) {
    assert.match(p.addr,/^127\.0\.0\.1:[0-9]+$/);
    assert.match(p.addrbind,/^127\.0\.0\.1:[0-9]+$/);
    assert.equal(p.inbound,id==='B');
    assert.ok(['v1','v2'].includes(p.transport_protocol_type));
  }
  return {transports:peers.map(p=>p.transport_protocol_type)};
}

async function chainAt(h) {
  await waitFor('propagation',async()=>{
    const s=await node.rpc('getblockchaininfo');
    return s.blocks===h && !s.initialblockdownload;
  });
}

async function audit(height) {
  await chainAt(height);
  const {rpc}=node;
  assert.equal(await rpc('verifychain',4,0),true);
  const state=await rpc('gettxoutsetinfo','hash_serialized_3');
  const block=await rpc('getblock',await rpc('getblockhash',102),2);
  assert.equal(block.tx.length,2);
  const tx=block.tx[1], input=tx.vin[0];
  const sizes=input.txinwitness.map(hex=>hex.length/2);
  assert.deepEqual(sizes,[3309,1952]);
  assert.equal(await rpc('gettxout',input.txid,input.vout),null);
  const output=tx.vout.find(out=>out.value===7);
  const utxo=await rpc('gettxout',tx.txid,output.n);
  assert.equal(utxo.value,7);
  assert.equal(utxo.confirmations,height-101);
  assert.equal(utxo.bestblock,state.bestblock);
  let credit;
  if (id==='C') {
    assert.equal(utxo.scriptPubKey.address,address);
    credit=await balance();
    assert.equal(credit.spendable,7);
    assert.equal(credit.immature,0);
    assert.equal(credit.pendingCredit,0);
  }
  return {txid:tx.txid,utxoHash:state.hash_serialized_3,witnessBytes:sizes,credit,verified:true};
}

// Before the sender daemon starts, open an empty connection through each
// misconfigured link. The hub must observe two TLS failures and no session.
async function pinControls() {
  for (const profile of ['/bad-server','/bad-client']) {
    const bad=await startWireLink(profile,hub);
    try {
      await new Promise((resolve,reject)=>{
        const client=connect({host:'127.0.0.1',port:4712,family:4});
        let opened=false;
        client.once('connect',()=>{ opened=true; });
        client.on('error',reject);
        client.setTimeout(12_000,()=>client.destroy(new Error('missing TLS refusal')));
        client.once('close',()=>opened?resolve():reject(new Error('no listener')));
        client.resume();
      });
      assert.equal(bad.snapshot().active.length,0);
    } finally { await bad.close(); }
  }
}

async function run() {
  assert.equal(id==='B',link.host===hub);
  if (id==='A') { stage='pin controls'; await pinControls(); }
  wire=await startWireLink('/link',hub);
  stage='node';
  node=await startP2P('/bin/qbitd','/data',{port:4711,peers:id==='B'?[]:[4712]});
  const {rpc}=node;
  stage='wallet';
  if (id!=='B') {
    secret=randomBytes(32).toString('hex');
    await rpc('createwallet','wire',false,true,secret);
    wallet=rpc.wallet('wire');
    address=await walletOperation('getnewqbitaddress');
    assert.match(address,/^qbcrt1z/);
    if (id==='C') secret=undefined;
  } else {
    ({address}=await rpc('decodescript','0014'+randomBytes(20).toString('hex')));
  }
  emit('ready',{pinControls:id==='A',kernel:release(),node:process.version,core:node.version,ip:link.host,peers:link.remotes,
    recipient:id==='C'?address:undefined,offline:!(Number(readFileSync('/sys/class/net/eth0/flags','utf8'))&1),...await state()});
  for await (const event of createInterface({input:process.stdin,terminal:false})) {
    const [cmd,arg]=event.split(' ');
    stage=cmd;
    let details={};
    switch (cmd) {
      case 'pins':
        assert.equal(id,'B');
        assert.ok(wire.snapshot().rejected>=2);
        details={clientRejected:true,serverRejected:true};
        break;
      case 'fund':
        assert.equal(id,'A');
        await rpc('generatetoaddress',101,address);
        break;
      case 'connected':
        await chainAt(101);
        details=await connected();
        break;
      case 'send': {
        assert.equal(id,'A');
        assert.equal((await balance()).spendable,50);
        assert.match(arg,/^qbcrt1z[a-z0-9]+$/);
        const paid=await walletOperation('sendqbit',arg,7,2);
        secret=undefined;
        assert.equal(paid.sent,true);
        assert.equal(Math.round(paid.fee*1e8),2*paid.vsize);
        details={txid:paid.txid,vsize:paid.vsize,feeSats:2*paid.vsize};
        break;
      }
      case 'pending': {
        const pool=await waitFor('payment',async()=>{
          const set=await rpc('getrawmempool');
          return set.length===1 && set;
        });
        const peers=await rpc('getpeerinfo');
        const bytes=key=>peers.reduce((n,p)=>n+(p[key].tx??0),0);
        details={txid:pool[0],sent:bytes('bytessent_per_msg'),received:bytes('bytesrecv_per_msg')};
        if (id==='C') assert.equal((await balance()).pendingCredit,7);
        break;
      }
      case 'mine':
        assert.equal(id,'B');
        assert.ok(['1','3'].includes(arg));
        await rpc('generatetoaddress',Number(arg),address);
        break;
      case 'split':
        assert.equal(id,'C');
        await wire.close();
        wire=undefined;
        await waitFor('disconnect',async()=>!(await rpc('getpeerinfo')).length);
        await rpc('generatetoaddress',1,address);
        assert.equal((await balance()).immature,50);
        break;
      case 'return':
        assert.equal(id,'C');
        wire=await startWireLink('/link',hub);
        await chainAt(105);
        details=await connected();
        break;
      case 'audit':
        details=await audit(Number(arg));
        break;
      case 'halt': {
        const last=await state();
        assert.equal(await node.shutdown(),0);
        await wire.close();
        emit(event,{...last,daemonStopped:true});
        return;
      }
      default: throw new Error('unknown command');
    }
    emit(event,{...await state(),...details});
  }
}

try { await run(); process.exit(0); }
catch (error) {
  const frame=error.stack?.match(/(native-guest|p2p-node|wire-links)\.mjs:(\d+):/);
  emit('error',{stage,file:frame?.[1],line:frame?.[2],code:error.code});
  process.exit(1);
}
