// The earlier backup trial is pinned by digest. Keep its payer and miner
// unchanged. This receiver also checks the locked key pool locally so no
// inventory digest or unissued address reaches the controller.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, lstatSync, mkdirSync, chmodSync, renameSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { hostname, release } from 'node:os';
import { createInterface } from 'node:readline';
import { loadLink } from '../link.mjs';
import { freePort, startP2P, waitFor } from '../core/p2p-node.mjs';
import { startWireLink } from '../core/wire-links.mjs';
import { newRequest, readRequests, pinRequest } from '../wallet/requests.mjs';
import { createSet, verifySet, copySet } from '../wallet/backup-set.mjs';
import { readPoolState } from '../wallet/pool-state.mjs';
import { readReceive } from '../wallet/receive.mjs';

const vm = process.argv.length===2;
const id = vm ? hostname().slice(-1) : process.argv[2];
const boot = vm ? readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim() : undefined;
const emit = (event,data)=>console.log('QBIT '+JSON.stringify({id,event,boot,...data}));
const peers = [vm?4712:Number(process.argv[5])];
const amount = 700_000_000;
const data=vm?'/data':process.argv[4];
const source=join(data,'backup-set');
const originalRoot=join(data,'request-book');
const freshRoot=join(data,'fresh-book');
let root=originalRoot, name='receiver', pin;
const sats = n=>Math.round(n*1e8);
let stage='startup', node, rpc, wire, wallet, txid, original;

// This value lives in the receiver process across both daemon lifetimes.
// Establish it before copying the wallet. Never reset it at restore or reorg.
let atCapture;
async function poolCheckpoint() {
  const current=await readPoolState(wallet,name);
  assert.deepEqual(current,atCapture);
  return {size:current.size,reserve:current.reserve,sameInventory:true,sameReserve:true};
}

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

function wrongPin() {
  // Change one valid hex digit so a shape-only check would still pass.
  return (pin[0]==='0'?'1':'0')+pin.slice(1);
}

function checkedSet(requests) {
  const set=verifySet(source,pin);
  assert.equal(set.fingerprint,pin);
  assert.deepEqual(ordered(set.requests),requests);
  assert.deepEqual(ordered(set.reservations),requests);
  const restored=name==='restored';
  assert.equal(root,restored?freshRoot:originalRoot);
  if (restored) assert.equal(lstatSync(originalRoot,{throwIfNoEntry:false}),undefined);
  return {requestCount:set.requests.length,reservationCount:set.reservations.length,
    sourceVerified:true,book:restored?'recovered':'original'};
}

function copyToFreshBook() {
  const verified=verifySet(source,pin);
  renameSync(originalRoot,join(data,'detached-book'));
  assert.equal(lstatSync(originalRoot,{throwIfNoEntry:false}),undefined);
  mkdirSync(freshRoot,{mode:0o700});
  assert.deepEqual(readdirSync(freshRoot),[]);
  assert.throws(()=>copySet(source,wrongPin(),freshRoot));
  assert.deepEqual(readdirSync(freshRoot),[]);
  assert.deepEqual(verifySet(source,pin),verified);
  assert.deepEqual(copySet(source,pin,freshRoot),verified);
  assert.deepEqual(verifySet(source,pin),verified);
  // Check actual files on disk, including both unpaid-at-backup reservations.
  const records=verified.reservations.map(r=>join('qbit-requests',r.address+'.json'));
  for (const item of ['wallet.dat',...records]) {
    const src=join(source,item), dst=join(freshRoot,item);
    const a=lstatSync(src), b=lstatSync(dst);
    for (const f of [a,b]) assert.ok(f.isFile() && f.nlink===1 && f.size>0 && !(f.mode&0o077));
    assert.ok(a.dev!==b.dev || a.ino!==b.ino);
    assert.ok(readFileSync(src).equals(readFileSync(dst)));
  }
  root=freshRoot;
}

function ordered(records) {
  assert.equal(records.length,2);
  const [first,second]=records.toSorted((a,b)=>Number(a.id>b.id)-Number(a.id<b.id));
  assert.notEqual(first.id,second.id);
  assert.notEqual(first.address,second.address);
  for (const r of records) {
    assert.deepEqual(Object.keys(r).sort(),['address','expectedSats','id']);
    assert.match(r.id,/^[0-9a-f]{32}$/);
    assert.match(r.address,/^qbcrt1z[ac-hj-np-z02-9]{58}$/);
    assert.equal(r.expectedSats,amount);
  }
  return [first,second];
}

async function observe() {
  const requests=ordered(await readRequests(wallet,root));
  const read=r=>{
    const pinned=pinRequest(wallet,root,{address:r.address});
    return readReceive(rpc,pinned.wallet,pinned.receive.address,pinned.receive.expectedSats);
  };
  const view=await read(requests[0]);
  const other=await read(requests[1]);
  assert.equal(view.walletLocked,true);
  assert.equal(view.stale,false);
  assert.deepEqual(other.receive,{address:requests[1].address,expectedSats:amount,
    status:'waiting',confirmedSats:0,pendingSats:0,payments:[]});
  // This is the same wallet and ledger. Only the two request views differ.
  assert.deepEqual(other,{...view,updatedAt:other.updatedAt,receive:other.receive});
  return {wallet:view,owned:true,requests,untouched:other.receive};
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
  await rpc('syncwithvalidationinterfacequeue');
  const observation=await observe();
  const {wallet:view,requests:[{address},unpaid]}=observation;
  assert.ok(!tx.vout.some(o=>o.scriptPubKey.address===unpaid.address));
  const out=tx.vout.find(o=>o.scriptPubKey.address===address);
  assert.equal(sats(out.value),amount);
  assert.equal((await rpc('gettxout',txid,out.n,true)).confirmations,+paid);
  const chain=await rpc('gettxout',txid,out.n,false);
  if (paid) assert.equal(sats(chain.value),amount);
  else assert.equal(chain,null);
  const record=await wallet('gettransaction',txid);
  assert.ok(record.hex===original);
  assert.equal(record.confirmations,+paid);
  assert.deepEqual(record.walletconflicts,[]);
  const funds=await wallet('getqbitbalance');
  const balance={spendableSats:sats(funds.spendable),pendingSats:sats(funds.unconfirmed),locked:funds.wallet_locked};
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
    creditedOnChain:chain!==null,vout:out.n,balance,...observation,
    backupSet:checkedSet(observation.requests),poolState:await poolCheckpoint()};
}

async function execute(command,arg) {
  switch (command) {
    case 'connected':
      await at(101,0);
      await links(1);
      break;
    case 'backup': {
      assert.ok(!pin);
      await rpc('syncwithvalidationinterfacequeue');
      const observation=await observe();
      const {wallet:view,requests:[{address}]}=observation;
      assert.deepEqual([view.spendableSats,view.pendingSats,view.immatureSats,view.lockedSats],[0,0,0,0]);
      assert.deepEqual(view.receipts,[]);
      assert.deepEqual(view.receive,{address,expectedSats:amount,status:'waiting',
        confirmedSats:0,pendingSats:0,payments:[]});
      assert.equal(atCapture,undefined);
      atCapture=await readPoolState(wallet,name);
      assert.deepEqual([atCapture.size,atCapture.reserve],[16,14]);
      assert.match(atCapture.digest,/^[0-9a-f]{64}$/);
      const made=await createSet(wallet,root,source);
      pin=made.fingerprint;
      assert.match(pin,/^[0-9a-f]{64}$/);
      assert.throws(()=>verifySet(source,wrongPin()));
      assert.deepEqual(verifySet(source,pin),made);
      return {...observation,backupCreated:true,poolState:await poolCheckpoint(),
        backupSet:{...checkedSet(observation.requests),wrongFingerprintRejected:true}};
    }
    case 'audit': return audit(Number(arg));
    case 'restore': {
      assert.equal(name,'receiver');
      assert.ok(pin);
      await rpc('unloadwallet',name);
      assert.deepEqual(await rpc('listwallets'),[]);
      assert.equal(await node.shutdown(),0);
      node=undefined;
      if (wire) await waitFor('closed prior link',()=>!wire.snapshot().active.length);
      copyToFreshBook();
      name='restored';
      await start();
      assert.deepEqual(await rpc('listwallets'),[]);
      const loaded=await rpc('restorewallet',name,join(freshRoot,'wallet.dat'));
      assert.equal(loaded.name,name);
      const results=await audit(102);
      return {...results,originalUnloaded:true,previousDaemonStopped:true,
        backupUnchanged:true,restoredIntoNewWallet:true,backupSet:{...results.backupSet,
          originalBookDetached:true,wrongCopyRejected:true,destinationStayedEmpty:true,independentCopy:true}};
    }
    default: throw new Error('Unexpected step');
  }
  return {};
}

async function run() {
  assert.equal(id,'C');
  const link=vm?loadLink('/link'):undefined;
  if (vm) wire=await startWireLink('/link','10.17.17.2');
  // /data is this isolated guest's own newly formatted ext4 mount.
  if (vm) {
    assert.ok(lstatSync(data).isDirectory() && lstatSync(data).uid===process.geteuid());
    chmodSync(data,0o700);
  }
  mkdirSync(root,{mode:0o700});
  await start();
  {
    const passphrase=randomBytes(32).toString('hex');
    await rpc('createwallet',name,false,true,passphrase);
    await wallet('walletpassphrase',passphrase,60);
    let issued;
    try {
      issued=ordered([await newRequest(wallet,root,amount),await newRequest(wallet,root,amount)]);
    } finally { await wallet('walletlock'); }
    assert.deepEqual(ordered(await readRequests(wallet,root)),issued);
    emit('ready',{kernel:release(),node:process.version,core:node.version,ip:link?.host,peers:link?.remotes,
      offline:vm?!(Number(readFileSync('/sys/class/net/eth0/flags','utf8'))&1):undefined,
      endpoint:vm?undefined:node.p2pPort,recipient:issued[0].address,requests:issued,...await status()});
  }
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

if (id==='A' || id==='B') await import('./backup-set-guest.mjs');
else {
  try { await run(); }
  catch (error) {
    const frame=error.stack?.match(/(native-guest|freshness-guest|pool-state|backup-set|request-backup|requests|reservations|receive|snapshot|p2p-node)\.mjs:(\d+):/);
    emit('error',{stage,file:frame?.[1],line:frame?.[2],code:error.code});
    process.exitCode=1;
  } finally {
    if (node) await node.shutdown();
    if (wire) await wire.close();
    process.stdin.destroy();
  }
}
