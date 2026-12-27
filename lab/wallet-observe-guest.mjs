// A pays C through B. Only the recipient calls the wallet view. B uses the
// existing wallet-free explorer and learns the payment over native P2P.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { hostname, release } from 'node:os';
import { createInterface } from 'node:readline';
import { loadLink } from '../link.mjs';
import { freePort, startP2P, waitFor } from '../core/p2p-node.mjs';
import { startWireLink } from '../core/wire-links.mjs';
import { readWallet } from '../wallet/snapshot.mjs';

const vm = process.argv.length===2;
const id = vm ? hostname().slice(-1) : process.argv[2];
const boot = vm ? readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim() : undefined;
const emit = (event,data)=>console.log('QBIT '+JSON.stringify({id,event,boot,...data}));
const peers = [vm?4712:Number(process.argv[5])];
const amount = 700_000_000;
const name = id==='A'?'sender':'receiver';
const sats = n=>Math.round(n*1e8);
let stage='startup', node, rpc, wire, wallet, passphrase, address, recipient, txid, original;

async function start() {
  node=await startP2P(vm?'/bin/qbitd':process.argv[3],vm?'/data':process.argv[4],
    {peers,port:vm?4711:await freePort(peers)});
  rpc=node.rpc;
  wallet=rpc.wallet(name);
}

async function unlocked(method,...args) {
  await wallet('walletpassphrase',passphrase,60);
  try { return await wallet(method,...args); }
  finally { await wallet('walletlock'); }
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
  assert.equal((await wallet('getwalletinfo')).unlocked_until,0);
  return {height,tip,chainwork,pending:(await rpc('getrawmempool')).length,
    networkactive:(await rpc('getnetworkinfo')).networkactive,connections:peers.length,
    channels:wire?.snapshot().active,txReceivedBytes:bytes('bytesrecv_per_msg'),
    txSentBytes:bytes('bytessent_per_msg'),walletLocked:true};
}

async function at(height,pending) {
  await waitFor('ledger and pool',async()=>{
    const state=await rpc('getblockchaininfo');
    return state.blocks===height && !state.initialblockdownload && (await rpc('getmempoolinfo')).loaded &&
      (await rpc('getrawmempool')).length===pending;
  });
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
  const out=tx.vout.find(o=>o.scriptPubKey.address===recipient);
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
  let view, balance;
  if (id==='C') {
    const funds=await wallet('getqbitbalance');
    balance={spendableSats:sats(funds.spendable),pendingSats:sats(funds.unconfirmed),locked:funds.wallet_locked};
    view=await readWallet(node.rpc,wallet);
    assert.deepEqual(balance,{spendableSats:view.spendableSats,pendingSats:view.pendingSats,locked:true});
    assert.deepEqual([view.height,view.tip,view.peers,view.stale,view.walletLocked],[height,tip,1,false,true]);
    assert.deepEqual([view.spendableSats,view.pendingSats,view.immatureSats,view.lockedSats],
      [paid?amount:0,paid?0:amount,0,0]);
    assert.equal(view.receipts.length,1);
    const receipt=view.receipts[0];
    assert.deepEqual([receipt.txid,receipt.address,receipt.vout,receipt.amountSats,
      receipt.blockHeight,receipt.confirmations,receipt.status],
      [txid,address,out.n,amount,paid?height:null,+paid,paid?'confirmed':'pending']);
  }
  assert.equal(await rpc('verifychain',4,0),true);
  const state=await rpc('gettxoutsetinfo','hash_serialized_3');
  assert.equal(state.bestblock,tip);
  return {txid,signedDigest,utxoHash:state.hash_serialized_3,verified:true,
    creditedOnChain:chain!==null,vout:out.n,wallet:view,balance};
}

async function execute(command,arg) {
  switch (command) {
    case 'fund':
      assert.equal(id,'A');
      await rpc('generatetoaddress',101,address);
      break;
    case 'connected':
      await at(101,0);
      await links(1);
      break;
    case 'pay': {
      assert.equal(id,'A');
      recipient=arg;
      assert.match(recipient,/^qbcrt1z[a-z0-9]+$/);
      const sent=await unlocked('sendqbit',recipient,7,2);
      passphrase=undefined;
      assert.deepEqual([sent.sent,sent.inputs,sent.vsize,sats(sent.fee)],[true,1,1455,2910]);
      txid=sent.txid;
      original=await rpc('getrawtransaction',txid);
      return {txid,signedDigest:createHash('sha256').update(Buffer.from(original,'hex')).digest('hex'),
        vsize:sent.vsize,feeSats:sats(sent.fee)};
    }
    case 'audit': return audit(Number(arg));
    case 'restart': {
      assert.equal(id,'C');
      assert.equal(await node.shutdown(),0);
      node=undefined;
      if (wire) await waitFor('closed prior link',()=>!wire.snapshot().active.length);
      await start();
      assert.deepEqual(await rpc('listwallets'),[]);
      const loaded=await rpc('loadwallet',name);
      assert.equal(loaded.name,name);
      return {...await audit(102),previousDaemonStopped:true,walletReloaded:true};
    }
    case 'disconnect':
    case 'reconnect': {
      assert.equal(id,'A');
      const active=command==='reconnect';
      assert.equal(await rpc('setnetworkactive',active),active);
      await links(+active);
      break;
    }
    case 'compete': {
      assert.equal(id,'A');
      await links(0);
      assert.deepEqual(await rpc('getrawmempool'),[txid]);
      const {address:miner}=await rpc('decodescript','0014'+randomBytes(20).toString('hex'));
      for (let i=0;i<2;i++) await rpc('generateblock',miner,[]);
      return {replacement:await rpc('getblockhash',102)};
    }
    default: throw new Error('Unexpected step');
  }
  return {};
}

async function run() {
  assert.ok(['A','C'].includes(id));
  const link=vm?loadLink('/link'):undefined;
  if (vm) wire=await startWireLink('/link','10.17.17.2');
  await start();
  passphrase=randomBytes(32).toString('hex');
  await rpc('createwallet',name,false,true,passphrase);
  address=await unlocked('getnewqbitaddress');
  if (id==='C') { recipient=address; passphrase=undefined; }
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

if (id==='B') await import('./explorer-guest.mjs');
else {
  try { await run(); }
  catch (error) {
    const frame=error.stack?.match(/(native-guest|wallet-observe-guest|snapshot|p2p-node)\.mjs:(\d+):/);
    emit('error',{stage,file:frame?.[1],line:frame?.[2],code:error.code});
    process.exitCode=1;
  } finally {
    if (node) await node.shutdown();
    if (wire) await wire.close();
    process.stdin.destroy();
  }
}
