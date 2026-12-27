// One participant per isolated guest or local test process. Commands carry
// only public observations, the destination address and scenario controls.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { hostname, release } from 'node:os';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { loadLink } from '../link.mjs';
import { freePort, startP2P, waitFor } from '../core/p2p-node.mjs';
import { startWireLink } from '../core/wire-links.mjs';
import { reannounce } from '../core/reannounce.mjs';

const vm = process.argv.length === 2;
const id = vm ? hostname().slice(-1) : process.argv[2];
const hub = '10.17.17.2';
const link = vm ? loadLink('/link') : null;
const boot = vm ? readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim() : undefined;
const amount = 7;
const coin = 100_000_000;
const sats = v => Math.round(v*coin);
const walletName = 'lab';
let node, wire, wallet, key, address, miner, txid, original;
let stage = 'startup';

function emit(event,data) {
  console.log('QBIT '+JSON.stringify({id,event,boot,...data}));
}

async function status() {
  const {blocks:height,bestblockhash:tip,chainwork} = await node.rpc('getblockchaininfo');
  const pool = await node.rpc('getrawmempool');
  const {connections,networkactive} = await node.rpc('getnetworkinfo');
  return {height,tip,chainwork,pending:pool.length,connections,networkactive,
    channels:wire?.snapshot().active};
}

async function unlock(method,...args) {
  await wallet('walletpassphrase',key,60);
  try { return await wallet(method,...args); }
  finally { await wallet('walletlock'); }
}

async function createWallet() {
  key=randomBytes(32).toString('hex');
  await node.rpc('createwallet',walletName,false,true,key);
  wallet=node.rpc.wallet(walletName);
  address=await unlock('getnewqbitaddress');
  assert.match(address,/^qbcrt1z/);
  if (id==='C') key=undefined;
}

async function linkReady(count) {
  const links = await waitFor('peer negotiation',async()=>{
    const current=await node.rpc('getpeerinfo');
    return current.length===count && current.every(p=>p.version>0 && p.relaytxes &&
      p.minfeefilter <= 0.00002 && p.inbound===(id==='B')) && current;
  });
  for (const row of links) {
    assert.match(row.addr,/^127\.0\.0\.1:[0-9]+$/);
    assert.match(row.addrbind,/^127\.0\.0\.1:[0-9]+$/);
  }
  if (wire) await waitFor('authenticated channels',async()=>wire.snapshot().active.length===count);
}

async function atHeight(height) {
  await waitFor('chain convergence',async()=>{
    const state=await node.rpc('getblockchaininfo');
    return state.blocks===height && !state.initialblockdownload;
  });
}

async function credit(confirmed) {
  await node.rpc('syncwithvalidationinterfacequeue');
  const row=await wallet('getqbitbalance');
  assert.equal(row.wallet_locked,true);
  const paid=await wallet('gettransaction',txid);
  assert.equal(paid.confirmations,confirmed?1:0);
  assert.deepEqual(paid.walletconflicts,[]);
  if (id==='C') {
    assert.equal(sats(row.spendable),confirmed?amount*coin:0);
    assert.equal(sats(row.unconfirmed),confirmed?0:amount*coin);
  }
  return {locked:row.wallet_locked,confirmations:paid.confirmations,
    spendableSats:sats(row.spendable),pendingSats:sats(row.unconfirmed)};
}

async function pending() {
  const pool=await waitFor('payment in pool',async()=>{
    const ids=await node.rpc('getrawmempool');
    return ids.length===1 && ids;
  });
  txid ??= pool[0];
  assert.deepEqual(pool,[txid]);
  const raw=await node.rpc('getrawtransaction',txid);
  original ??= raw;
  assert.ok(original===raw);
  const signedDigest=createHash('sha256').update(Buffer.from(raw,'hex')).digest('hex');
  const peers=await node.rpc('getpeerinfo');
  const size=field=>peers.reduce((sum,p)=>sum+(p[field].tx??0),0);
  return {txid,signedDigest,txReceivedBytes:size('bytesrecv_per_msg'),txSentBytes:size('bytessent_per_msg'),
    wallet:wallet?await credit(false):undefined};
}

async function audit(h) {
  const {rpc}=node;
  await atHeight(h);
  const confirmed=h!==103;
  const detail=confirmed?{}:await pending();
  const payment=await rpc('decoderawtransaction',original);
  assert.equal(payment.txid,txid);
  assert.equal(payment.vin.length,1);
  const input=payment.vin[0];
  assert.deepEqual(input.txinwitness.map(hex=>hex.length/2),[3309,1952]);
  const output=payment.vout.find(o=>o.value===amount);
  assert.ok(output);
  if (id==='C') assert.equal(output.scriptPubKey.address,address);
  const old=await rpc('gettxout',input.txid,input.vout,false);
  const paid=await rpc('gettxout',txid,output.n,false);
  assert.equal(await rpc('gettxout',input.txid,input.vout,true),null);
  const projected=await rpc('gettxout',txid,output.n,true);
  assert.equal(projected.value,amount);
  assert.equal(projected.confirmations,confirmed?1:0);
  if (confirmed) {
    assert.equal(old,null);
    assert.equal(paid.value,amount);
    assert.equal(paid.confirmations,1);
    assert.deepEqual(await rpc('getrawmempool'),[]);
    const tip=await rpc('getbestblockhash');
    const block=await rpc('getblock',tip);
    assert.deepEqual(block.tx.slice(1),[txid]);
    assert.ok(await rpc('getrawtransaction',txid,false,tip)===original);
    if (id==='A') await assert.rejects(reannounce(rpc,walletName,txid,{confirm:true}));
  } else {
    assert.equal(old.value,50);
    assert.equal(paid,null);
    for (const n of [102,103]) assert.equal((await rpc('getblock',await rpc('getblockhash',n))).tx.length,1);
  }
  assert.equal(await rpc('verifychain',4,0),true);
  const state=await rpc('gettxoutsetinfo','hash_serialized_3');
  assert.equal(state.height,h);
  assert.equal(state.bestblock,await rpc('getbestblockhash'));
  return {...detail,txid,utxoHash:state.hash_serialized_3,verified:true,
    oldInputOnChain:old!==null,creditedOnChain:paid!==null,
    wallet:wallet?await credit(confirmed):undefined};
}

async function retry(confirm) {
  if (vm) return reannounce(node.rpc,walletName,txid,{confirm});
  const cli=fileURLToPath(new URL('../core/reannounce.mjs',import.meta.url));
  const flags=confirm?['--confirm']:[];
  return JSON.parse(execFileSync(process.execPath,[cli,'--datadir',process.argv[4],
    '--rpcport',String(node.port),...flags,walletName,txid],{encoding:'utf8',timeout:45_000}));
}

async function execute(command,arg) {
  const {rpc}=node;
  switch (command) {
    case 'fund':
      assert.equal(id,'A');
      await rpc('generatetoaddress',101,address);
      break;
    case 'connected':
      await atHeight(101);
      await linkReady(id==='B'?2:1);
      break;
    case 'disconnect':
      assert.notEqual(id,'B');
      assert.equal(await rpc('setnetworkactive',false),false);
      await linkReady(0);
      break;
    case 'one-peer':
      assert.equal(id,'B');
      await linkReady(1);
      break;
    case 'pay': {
      assert.equal(id,'A');
      assert.equal((await status()).connections,0);
      assert.match(arg,/^qbcrt1z[a-z0-9]+$/);
      const sent=await unlock('sendqbit',arg,amount,2);
      key=undefined;
      txid=sent.txid;
      assert.equal(sent.sent,true);
      assert.equal(sent.inputs,1);
      assert.equal(sats(sent.fee),sent.vsize*2);
      await assert.rejects(reannounce(rpc,walletName,txid,{confirm:true}));
      return {...await pending(),vsize:sent.vsize,feeSats:sats(sent.fee),offlineRetryRefused:true};
    }
    case 'reconnect':
      assert.equal(await rpc('setnetworkactive',true),true);
      await linkReady(1);
      break;
    case 'observe':
      if (id==='B') await delay(3000);
      break;
    case 'announce': {
      assert.equal(id,'A');
      const preview=await retry(false);
      assert.equal(preview.announced,false);
      const sent=await retry(true);
      assert.equal(sent.txid,txid);
      assert.equal(sent.announced,true);
      return {...await pending(),previewOnly:true,explicitRetry:true,interface:vm?'API':'CLI'};
    }
    case 'pending':
      return pending();
    case 'confirm':
      assert.equal(id,'B');
      assert.deepEqual(await rpc('getrawmempool'),[txid]);
      await rpc('generatetoaddress',1,miner);
      break;
    case 'compete':
      assert.equal(id,'C');
      assert.equal((await status()).connections,0);
      assert.deepEqual(await rpc('getrawmempool'),[txid]);
      for (let i=0;i<2;i++) await rpc('generateblock',miner,[]);
      return pending();
    case 'audit':
      return audit(Number(arg));
    default: throw new Error('Unsupported step');
  }
  return {};
}

async function run() {
  assert.ok(['A','B','C'].includes(id));
  const peers=id==='B'?[]:[vm?4712:Number(process.argv[5])];
  if (vm) wire=await startWireLink('/link',hub);
  node=await startP2P(vm?'/bin/qbitd':process.argv[3],vm?'/data':process.argv[4],
    {peers,port:vm?4711:await freePort(peers)});
  if (id!=='B') await createWallet();
  ({address:miner}=await node.rpc('decodescript','0014'+randomBytes(20).toString('hex')));
  emit('ready',{kernel:release(),node:process.version,core:node.version,ip:link?.host,peers:link?.remotes,
    offline:vm?!(Number(readFileSync('/sys/class/net/eth0/flags','utf8'))&1):undefined,
    endpoint:vm?undefined:node.p2pPort,recipient:id==='C'?address:undefined,...await status()});
  for await (const event of createInterface({input:process.stdin,terminal:false})) {
    const [command,arg]=event.split(' ');
    stage=command;
    if (command==='halt') {
      const final=await status();
      assert.equal(await node.shutdown(),0);
      node=undefined;
      await wire?.close();
      wire=undefined;
      emit(event,{...final,daemonStopped:true});
      return;
    }
    emit(event,{...await execute(command,arg),...await status()});
  }
  throw new Error('Unexpected end of commands');
}

try { await run(); }
catch (error) {
  const frame=error.stack?.match(/(native-guest|partition-guest|reannounce|p2p-node)\.mjs:(\d+):/);
  emit('error',{stage,file:frame?.[1],line:frame?.[2],code:error.code});
  process.exitCode=1;
} finally {
  if (node) await node.shutdown();
  if (wire) await wire.close();
  // The host waits for exit with the input pipe still open.
  process.stdin.destroy();
}
