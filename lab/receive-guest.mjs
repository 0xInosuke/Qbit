// C takes a backup on its own disk. It discards the unlock secret after
// address issuance. Only public payment observations leave this guest.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { hostname, release } from 'node:os';
import { createInterface } from 'node:readline';
import { loadLink } from '../link.mjs';
import { freePort, startP2P, waitFor } from '../core/p2p-node.mjs';
import { startWireLink } from '../core/wire-links.mjs';
import { readReceive } from '../wallet/receive.mjs';

const vm = process.argv.length===2;
const id = vm ? hostname().slice(-1) : process.argv[2];
const boot = vm ? readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim() : undefined;
const emit = (event,data)=>console.log('QBIT '+JSON.stringify({id,event,boot,...data}));
const peers = [vm?4712:Number(process.argv[5])];
const amount = 700_000_000;
const data=vm?'/data':process.argv[4];
const backup=join(data,'before-receipt.dat');
let name='receiver', saved;
const sats = n=>Math.round(n*1e8);
let stage='startup', node, rpc, wire, wallet, address, txid, original;

async function start() {
  node=await startP2P(vm?'/bin/qbitd':process.argv[3],data,
    {peers,port:vm?4711:await freePort(peers)});
  rpc=node.rpc;
  wallet=rpc.wallet(name);
}

async function links(n) {
  await waitFor('negotiated outbound link',async()=>{
    const current=await rpc('getpeerinfo');
    return current.length===n && current.every(p=>p.version>0 && !p.inbound && p.relaytxes &&
      p.minfeefilter<=0.00002 && /^127\.0\.0\.1:[0-9]+$/.test(p.addr) &&
      /^127\.0\.0\.1:[0-9]+$/.test(p.addrbind)) && (!wire || wire.snapshot().active.length===n);
  });
}

async function status() {
  const {blocks:height,bestblockhash:tip,chainwork}=await rpc('getblockchaininfo');
  const peers=await rpc('getpeerinfo');
  const bytes=field=>peers.reduce((n,p)=>n+(p[field].tx??0),0);
  assert.deepEqual(await rpc('listwallets'),[name]);
  const info=await wallet('getwalletinfo');
  assert.equal(info.unlocked_until,0);
  assert.equal(info.walletname,name);
  return {height,tip,chainwork,pending:(await rpc('getrawmempool')).length,
    networkactive:(await rpc('getnetworkinfo')).networkactive,connections:peers.length,
    channels:wire?.snapshot().active,txReceivedBytes:bytes('bytesrecv_per_msg'),
    txSentBytes:bytes('bytessent_per_msg'),walletLocked:true,restored:name==='restored'};
}

async function at(height,pending) {
  await waitFor('ledger and pool',async()=>{
    const state=await rpc('getblockchaininfo');
    return state.blocks===height && !state.initialblockdownload && (await rpc('getmempoolinfo')).loaded &&
      (await rpc('getrawmempool')).length===pending;
  });
}

function backupDigest() {
  const stat=lstatSync(backup);
  assert.ok(stat.isFile() && stat.nlink===1 && stat.size>0 && !(stat.mode & 0o077));
  return createHash('sha256').update(readFileSync(backup)).digest('hex');
}

async function ownedView() {
  const target=await wallet('getaddressinfo',address);
  assert.equal(target.ismine,true);
  assert.equal(target.address,address);
  assert.match(target.scriptPubKey,/^5220[0-9a-f]{64}$/);
  const view=await readReceive(node.rpc,wallet,address,amount);
  assert.equal(view.walletLocked,true);
  assert.equal(view.stale,false);
  assert.equal(view.receive.address,address);
  assert.equal(view.receive.expectedSats,amount);
  return view;
}

async function audit(height) {
  const paid=height===102 || height===104;
  await at(height,Number(!paid));
  await links(1);
  const tip=await rpc('getbestblockhash');
  const pool=await rpc('getrawmempool');
  txid??=pool[0];
  assert.deepEqual(pool,paid?[]:[txid]);
  const tx=await rpc('getrawtransaction',txid,true,...(paid?[tip]:[]));
  original??=tx.hex;
  assert.ok(tx.hex===original);
  const signedDigest=createHash('sha256').update(Buffer.from(tx.hex,'hex')).digest('hex');
  assert.deepEqual(tx.vin[0].txinwitness.map(s=>s.length/2),[3309,1952]);
  const out=tx.vout.find(o=>o.scriptPubKey.address===address);
  assert.equal(sats(out.value),amount);
  assert.equal((await rpc('gettxout',txid,out.n,true)).confirmations,+paid);
  const chain=await rpc('gettxout',txid,out.n,false);
  if (paid) assert.equal(sats(chain.value),amount);
  else assert.equal(chain,null);
  await rpc('syncwithvalidationinterfacequeue');
  const record=await wallet('gettransaction',txid);
  assert.ok(record.hex===original);
  assert.equal(record.confirmations,+paid);
  assert.deepEqual(record.walletconflicts,[]);
  const funds=await wallet('getqbitbalance');
  const balance={spendableSats:sats(funds.spendable),pendingSats:sats(funds.unconfirmed),locked:funds.wallet_locked};
  const view=await ownedView();
  assert.deepEqual(balance,{spendableSats:view.spendableSats,pendingSats:view.pendingSats,locked:true});
  assert.deepEqual([view.height,view.tip,view.peers],[height,tip,1]);
  assert.deepEqual([view.spendableSats,view.pendingSats,view.immatureSats,view.lockedSats],
    [paid?amount:0,paid?0:amount,0,0]);
  assert.equal(view.receipts.length,1);
  const {address:destination,...payment}=view.receipts[0];
  assert.equal(destination,address);
  assert.deepEqual([payment.txid,payment.vout,payment.amountSats,payment.blockHeight,
    payment.confirmations,payment.status],[txid,out.n,amount,paid?height:null,+paid,paid?'confirmed':'pending']);
  assert.deepEqual(view.receive,{address,expectedSats:amount,status:payment.status,
    confirmedSats:paid?amount:0,pendingSats:paid?0:amount,payments:[payment]});
  assert.equal(await rpc('verifychain',4,0),true);
  const state=await rpc('gettxoutsetinfo','hash_serialized_3');
  assert.equal(state.bestblock,tip);
  return {txid,signedDigest,utxoHash:state.hash_serialized_3,verified:true,
    creditedOnChain:chain!==null,vout:out.n,wallet:view,balance,owned:true};
}

async function execute(command,arg) {
  switch (command) {
    case 'connected':
      await at(101,0);
      await links(1);
      break;
    case 'backup': {
      assert.ok(!saved);
      await rpc('syncwithvalidationinterfacequeue');
      const view=await ownedView();
      assert.deepEqual([view.spendableSats,view.pendingSats,view.immatureSats,view.lockedSats],[0,0,0,0]);
      assert.deepEqual(view.receipts,[]);
      assert.deepEqual(view.receive,{address,expectedSats:amount,status:'waiting',
        confirmedSats:0,pendingSats:0,payments:[]});
      await wallet('backupwallet',backup);
      saved=backupDigest();
      return {wallet:view,owned:true,backupCreated:true};
    }
    case 'audit': return audit(Number(arg));
    case 'restore': {
      assert.equal(name,'receiver');
      assert.ok(saved && saved===backupDigest());
      await rpc('unloadwallet',name);
      assert.deepEqual(await rpc('listwallets'),[]);
      assert.equal(await node.shutdown(),0);
      node=undefined;
      if (wire) await waitFor('closed prior link',()=>!wire.snapshot().active.length);
      name='restored';
      await start();
      assert.deepEqual(await rpc('listwallets'),[]);
      const loaded=await rpc('restorewallet',name,backup);
      assert.equal(loaded.name,name);
      assert.ok(saved===backupDigest());
      return {...await audit(102),originalUnloaded:true,previousDaemonStopped:true,
        backupUnchanged:true,restoredIntoNewWallet:true};
    }
    default: throw new Error('Unexpected step');
  }
  return {};
}

async function run() {
  assert.equal(id,'C');
  const link=vm?loadLink('/link'):undefined;
  if (vm) wire=await startWireLink('/link','10.17.17.2');
  await start();
  {
    const passphrase=randomBytes(32).toString('hex');
    await rpc('createwallet',name,false,true,passphrase);
    await wallet('walletpassphrase',passphrase,60);
    try { address=await wallet('getnewqbitaddress'); }
    finally { await wallet('walletlock'); }
  }
  emit('ready',{kernel:release(),node:process.version,core:node.version,ip:link?.host,peers:link?.remotes,
    offline:vm?!(Number(readFileSync('/sys/class/net/eth0/flags','utf8'))&1):undefined,
    endpoint:vm?undefined:node.p2pPort,recipient:address,...await status()});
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

if (id==='A' || id==='B') await import('./wallet-observe-guest.mjs');
else {
  try { await run(); }
  catch (error) {
    const frame=error.stack?.match(/(native-guest|receive-guest|receive|snapshot|p2p-node)\.mjs:(\d+):/);
    emit('error',{stage,file:frame?.[1],line:frame?.[2],code:error.code});
    process.exitCode=1;
  } finally {
    if (node) await node.shutdown();
    if (wire) await wire.close();
    process.stdin.destroy();
  }
}
