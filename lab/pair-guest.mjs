// A and C are distinct wallet owners. Only a public receiving address passes
// via the operator. Blocks, dependencies and witnesses travel via native P2P.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { hostname, release } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { loadLink } from '../link.mjs';
import { keyPathScript, signPayment } from '../core/keypath.mjs';
import { freePort, startP2P, waitFor } from '../core/p2p-node.mjs';
import { relayPair } from '../core/relay-pair.mjs';
import { startWireLink } from '../core/wire-links.mjs';

const vm = process.argv.length===2;
const id = vm ? hostname().slice(-1) : process.argv[2];
const binary = vm ? '/bin/qbitd' : process.argv[3];
const dir = vm ? '/data' : process.argv[4];
const helpPort = vm ? 4712 : Number(process.argv[5]);
const boot = vm ? readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim() : randomUUID();
const restored = existsSync(join(dir,'regtest','blocks'));
const offline = ()=>vm ? !(Number(readFileSync('/sys/class/net/eth0/flags','utf8'))&1) : undefined;
const link = vm ? loadLink('/link') : undefined;
const coin = 100_000_000, credit = 7*coin;
const parentFee = 2910, childFee = 2824, intermediate = credit+childFee;
const sats = x=>Math.round(x*coin);
const sha = hex=>createHash('sha256').update(Buffer.from(hex,'hex')).digest('hex');
const walletName = 'lab';
let stage = 'startup', node, rpc, wire, address, miner, wallet, password, original;
const emit = (event,fields)=>console.log('QBIT '+JSON.stringify({id,event,boot,...fields}));

async function connectWire() {
  if (vm) wire = await startWireLink('/link','10.17.17.2');
}

async function state() {
  const {blocks:height,bestblockhash:tip,chainwork} = await rpc('getblockchaininfo');
  const peers = await rpc('getpeerinfo');
  const sum = field=>peers.reduce((n,p)=>n+(p[field].tx??0),0);
  return {height,tip,chainwork,pending:(await rpc('getrawmempool')).length,
    networkactive:(await rpc('getnetworkinfo')).networkactive,connections:peers.length,
    txSentBytes:sum('bytessent_per_msg'),txReceivedBytes:sum('bytesrecv_per_msg'),
    channels:wire?.snapshot().active??(vm?[]:undefined)};
}

async function links(count) {
  await waitFor('active relay peers',async()=>{
    const peers = await rpc('getpeerinfo');
    return peers.length===count && peers.every(p=>p.version>0 && p.relaytxes &&
      p.inbound===(id==='B') && p.minfeefilter<=0.00002 &&
      /^127\.0\.0\.1:[0-9]+$/.test(p.addr) && /^127\.0\.0\.1:[0-9]+$/.test(p.addrbind)) &&
      (!vm || (wire?.snapshot().active.length??0)===count);
  });
}

async function at(height) {
  await waitFor('chain height '+height,async()=>{
    const info = await rpc('getblockchaininfo');
    return info.blocks===height && !info.initialblockdownload;
  });
}

async function unlock(method,...args) {
  await wallet('walletpassphrase',password,60);
  try { return await wallet(method,...args); }
  finally { await wallet('walletlock'); }
}

async function createPair(dest) {
  assert.equal(id,'A');
  const to = await rpc('validateaddress',dest);
  assert.match(to.scriptPubKey,/^5220[0-9a-f]{64}$/);
  const {privateKey} = generateKeyPairSync('ml-dsa-65');
  const scriptPubKey = keyPathScript(privateKey);
  const bridge = await rpc('decodescript',scriptPubKey.toString('hex'));
  const send = await unlock('sendqbit',bridge.address,intermediate/coin,2);
  password = undefined;
  assert.equal(send.sent,true);
  assert.equal(send.inputs,1);
  assert.equal(sats(send.fee),parentFee);
  const parent = await rpc('getrawtransaction',send.txid,true);
  assert.equal(parent.vout[0].scriptPubKey.hex,scriptPubKey.toString('hex'));
  assert.equal(sats(parent.vout[0].value),intermediate);
  // sendqbit deliberately selects confirmed coins. The dependent spend
  // comes from a disposable external signer, confined to this process.
  const child = signPayment({
    inputs:[{txid:send.txid,vout:0,amountSats:BigInt(intermediate),scriptPubKey,privateKey}],
    outputs:[{amountSats:BigInt(credit),scriptPubKey:Buffer.from(to.scriptPubKey,'hex')}],
    feeSats:BigInt(childFee),
  });
  const childId = await rpc('sendrawtransaction',child);
  const result = await inspect();
  assert.deepEqual(result.pair.ids,[send.txid,childId]);
  assert.deepEqual(result.pair.digests,[sha(parent.hex),sha(child)]);
  return result;
}

async function receipt(child,confirmed) {
  await rpc('syncwithvalidationinterfacequeue');
  const tx = await wallet('gettransaction',child.txid);
  assert.ok(tx.hex===child.hex);
  assert.equal(tx.confirmations,Number(confirmed));
  assert.equal(sats(tx.amount),credit);
  assert.deepEqual(tx.walletconflicts,[]);
  const payments = (await wallet('listtransactions','*',10)).filter(t=>t.category==='receive');
  assert.deepEqual(payments.map(t=>t.txid),[child.txid]);
  const q = await wallet('getqbitbalance');
  assert.equal(q.wallet_locked,true);
  assert.equal(sats(q.unconfirmed),confirmed?0:credit);
  assert.equal(sats(q.spendable),confirmed?credit:0);
  const {mine} = await wallet('getbalances');
  assert.equal(mine.trusted,q.spendable);
  assert.equal(mine.untrusted_pending,q.unconfirmed);
  return {confirmations:tx.confirmations,locked:true,receipts:payments.length,
    pendingSats:sats(q.unconfirmed),spendableSats:sats(q.spendable)};
}

async function inspect(confirmed=false) {
  let parent, child;
  if (confirmed) {
    assert.deepEqual(await rpc('getrawmempool'),[]);
    const tip = await rpc('getbestblockhash');
    const block = await rpc('getblock',tip);
    assert.equal(block.tx.length,3);
    parent = await rpc('getrawtransaction',block.tx[1],true,tip);
    child = await rpc('getrawtransaction',block.tx[2],true,tip);
  } else {
    const pool = await waitFor('both pool entries',async()=>{
      const entries = await rpc('getrawmempool',true);
      return Object.keys(entries).length===2 && entries;
    });
    const ids = Object.keys(pool).sort((x,y)=>pool[x].depends.length-pool[y].depends.length);
    const [p,c] = ids;
    assert.deepEqual([pool[p].depends,pool[p].spentby,pool[c].depends,pool[c].spentby],[[],[c],[p],[]]);
    assert.deepEqual([sats(pool[p].fees.base),sats(pool[c].fees.base)],[parentFee,childFee]);
    parent = await rpc('getrawtransaction',p,true);
    child = await rpc('getrawtransaction',c,true);
  }
  assert.deepEqual([parent.vin.length,parent.vout.length,child.vin.length,child.vout.length],[1,2,1,1]);
  assert.equal(child.vin[0].txid,parent.txid);
  assert.equal(child.vin[0].vout,0);
  const input = parent.vin[0];
  for (const tx of [parent,child]) assert.deepEqual(tx.vin[0].txinwitness.map(v=>v.length/2),[3309,1952]);
  assert.equal(sats(parent.vout[0].value),intermediate);
  assert.equal(sats(child.vout[0].value),credit);
  assert.equal(sats(parent.vout[1].value),50*coin-parentFee-intermediate);
  assert.deepEqual([parent.vsize,child.vsize],[1455,1412]);
  const pair = {ids:[parent.txid,child.txid],digests:[sha(parent.hex),sha(child.hex)],
    vsize:[parent.vsize,child.vsize],fees:[parentFee,childFee],paymentSats:credit};
  original ??= pair;
  assert.deepEqual(pair,original);
  const prior = await rpc('gettxout',input.txid,input.vout,false);
  if (confirmed) assert.equal(prior,null);
  else assert.equal(prior.value,50);
  assert.equal(await rpc('gettxout',input.txid,input.vout,true),null);
  for (const includePool of [false,true]) {
    assert.equal(await rpc('gettxout',parent.txid,0,includePool),null);
    const paid = await rpc('gettxout',child.txid,0,includePool);
    if (includePool || confirmed) {
      assert.equal(sats(paid.value),credit);
      assert.equal(paid.confirmations,Number(confirmed));
    } else assert.equal(paid,null);
  }
  if (id==='A') {
    await rpc('syncwithvalidationinterfacequeue');
    assert.equal((await wallet('gettransaction',parent.txid)).confirmations,Number(confirmed));
    assert.equal((await wallet('getwalletinfo')).unlocked_until,0);
  }
  return {pair,confirmed,receipt:id==='C'?await receipt(child,confirmed):undefined};
}

async function audit(h) {
  await at(h);
  if (h===103) for (const height of [102,103]) {
    assert.equal((await rpc('getblock',await rpc('getblockhash',height))).tx.length,1);
  }
  const details = await inspect(h!==103);
  assert.equal(await rpc('verifychain',4,0),true);
  const info = await rpc('gettxoutsetinfo','hash_serialized_3');
  assert.equal(info.height,h);
  assert.equal(info.bestblock,await rpc('getbestblockhash'));
  return {...details,verified:true,utxoHash:info.hash_serialized_3};
}

async function execute(command,arg) {
  switch (command) {
    case 'fund':
      await rpc('generatetoaddress',101,address);
      break;
    case 'connected':
      // Peer negotiation can finish before the last funding block arrives.
      // On the second B boot, the following audit waits for the winning branch.
      if (!restored) await at(101);
      await links(id==='B'?2:1);
      break;
    case 'one-peer': await links(1); break;
    case 'alone': await links(0); break;
    case 'disconnect':
      assert.equal(await rpc('setnetworkactive',false),false);
      await links(0);
      break;
    case 'reconnect':
      assert.equal(await rpc('setnetworkactive',true),true);
      await links(1);
      break;
    case 'empty':
      assert.deepEqual(await rpc('getrawmempool'),[]);
      assert.equal((await wallet('getqbitbalance')).unconfirmed,0);
      break;
    case 'create': return createPair(arg);
    case 'pending': return inspect();
    case 'listen':
      assert.ok(restored && id==='B');
      if (vm) execFileSync('/bin/ip',['link','set','eth0','up']);
      await connectWire();
      assert.equal(await rpc('setnetworkactive',true),true);
      break;
    case 'relay': {
      const [p,c] = original.ids;
      const request = async confirm=>{
        if (vm) return relayPair(rpc,p,c,{confirm});
        const cli = fileURLToPath(new URL('../core/pair-cli.mjs',import.meta.url));
        const flags = confirm ? ['--confirm'] : [];
        return JSON.parse(execFileSync(process.execPath,[cli,'--datadir',dir,'--rpcport',
          String(node.port),...flags,'relay',p,c],{encoding:'utf8',timeout:45_000}));
      };
      const preview = await request(false);
      assert.equal(preview.announced,false);
      assert.deepEqual([preview.parentId,preview.childId,preview.parentFeeSats,preview.childFeeSats],
        [p,c,parentFee,childFee]);
      const result = await request(true);
      assert.deepEqual(result,{...preview,announced:true});
      assert.equal(result.announced,true);
      return {...await inspect(),previewOnly:true,explicitRelay:true,interface:vm?'API':'CLI'};
    }
    case 'mine': {
      await inspect();
      await rpc('generatetoaddress',1,miner);
      break;
    }
    case 'fork':
      assert.equal((await state()).networkactive,false);
      for (let i=0;i<2;i++) await rpc('generateblock',miner,[]);
      return inspect();
    case 'audit': return audit(Number(arg));
    default: throw new Error('Unexpected step');
  }
  return {};
}

async function run() {
  assert.ok(['A','B','C'].includes(id));
  if (vm) assert.equal(offline(),restored);
  const dump = join(dir,'regtest','mempool.dat');
  const dumpBytes = restored ? statSync(dump).size : 0;
  const peers = id==='B'||restored ? [] : [helpPort];
  const port = vm ? 4711 : id==='B' && restored ? helpPort : await freePort(peers);
  if (!restored) await connectWire();
  node = await startP2P(binary,dir,{peers,port});
  rpc = node.rpc;
  await waitFor('mempool loader',async()=>(await rpc('getmempoolinfo')).loaded);
  assert.deepEqual(await rpc('listwallets'),[]);
  const details = {};
  if (restored) {
    assert.equal(await rpc('setnetworkactive',false),false);
    await links(0);
    if (id==='B') {
      Object.assign(details,await inspect(),{loadedFromDisk:true});
      await assert.rejects(relayPair(rpc,...original.ids,{confirm:true}));
      details.offlineRelayRefused = true;
    } else {
      assert.equal(id,'C');
      await rpc('loadwallet',walletName);
      wallet = rpc.wallet(walletName);
      Object.assign(details,await audit(104),{walletReloaded:true});
    }
  } else if (id!=='B') {
    password = randomBytes(32).toString('hex');
    await rpc('createwallet',walletName,false,true,password);
    wallet = rpc.wallet(walletName);
    address = await unlock('getnewqbitaddress');
    if (id==='C') password=undefined;
  }
  ({address:miner}=await rpc('decodescript','0014'+randomBytes(20).toString('hex')));
  emit('ready',{kernel:release(),node:process.version,core:node.version,restored,dumpBytes,
    ip:link?.host,peers:link?.remotes,offline:offline(),endpoint:vm?undefined:port,
    recipient:id==='C'?address:undefined,...details,...await state()});
  for await (const event of createInterface({input:process.stdin,terminal:false})) {
    const [command,arg] = event.split(' ');
    stage=command;
    if (command==='halt') {
      const final = await state();
      assert.equal(await node.shutdown(),0);
      node=undefined;
      await wire?.close();
      wire=undefined;
      emit(event,{...final,daemonStopped:true});
      return;
    }
    emit(event,{...await execute(command,arg),...await state()});
  }
  throw new Error('Unexpected end of commands');
}
try { await run(); }
catch (error) {
  const frame=error.stack?.match(/(native-guest|pair-guest|relay-pair|p2p-node)\.mjs:(\d+):/);
  emit('error',{stage,file:frame?.[1],line:frame?.[2],code:error.code});
  process.exitCode=1;
} finally {
  if (node) await node.shutdown();
  if (wire) await wire.close();
  process.stdin.destroy();
}
