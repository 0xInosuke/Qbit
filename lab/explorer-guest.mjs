// A and C use the existing sender and recipient wallets. The miner has no
// wallet. It learns the transaction from native P2P and queries one live index.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { hostname, release } from 'node:os';
import { createInterface } from 'node:readline';
import { loadLink } from '../link.mjs';
import { freePort, startP2P, waitFor } from '../core/p2p-node.mjs';
import { startWireLink } from '../core/wire-links.mjs';
import { NativeIndex } from '../native/index.mjs';

const vm = process.argv.length === 2;
const id = vm ? hostname().slice(-1) : process.argv[2];
const boot = vm ? readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim() : undefined;
const emit = (event,data)=>console.log('QBIT '+JSON.stringify({id,event,boot,...data}));
const amount = 700_000_000;
let node, rpc, wire, index, miner, address, txid, original, orphan, replacement;
let stage = 'startup';

async function links(n) {
  await waitFor('native inbound peers',async()=>{
    const peers = await rpc('getpeerinfo');
    return peers.length===n && peers.every(p=>p.version>0 && p.inbound && p.relaytxes &&
      /^127\.0\.0\.1:[0-9]+$/.test(p.addr) && /^127\.0\.0\.1:[0-9]+$/.test(p.addrbind)) &&
      (!vm || wire.snapshot().active.length===n);
  });
}

async function snapshot() {
  const {blocks:height,bestblockhash:tip,chainwork} = await rpc('getblockchaininfo');
  const peers = await rpc('getpeerinfo');
  const txBytes = field=>peers.reduce((n,p)=>n+(p[field].tx??0),0);
  assert.deepEqual(await rpc('listwallets'),[]);
  return {height,tip,chainwork,pending:(await rpc('getrawmempool')).length,walletCount:0,
    connections:peers.length,networkactive:(await rpc('getnetworkinfo')).networkactive,
    channels:wire?.snapshot().active,txSentBytes:txBytes('bytessent_per_msg'),
    txReceivedBytes:txBytes('bytesrecv_per_msg')};
}

async function scan(height) {
  const confirmed = height===102 || height===104;
  await waitFor('index checkpoint',async()=>{
    const info = await rpc('getblockchaininfo');
    return info.blocks===height && !info.initialblockdownload &&
      (await rpc('getrawmempool')).length===Number(!confirmed);
  });
  await links(height===102?1:2);
  const state = await snapshot();
  const {tip,pending,connections} = state;
  txid ??= (await rpc('getrawmempool'))[0];
  const tx = await rpc('getrawtransaction',txid,true,...(confirmed?[tip]:[]));
  original ??= tx.hex;
  assert.ok(tx.hex===original);
  const signedDigest = createHash('sha256').update(Buffer.from(original,'hex')).digest('hex');
  const output = tx.vout.find(o=>o.scriptPubKey.address===address);
  assert.equal(output.value,7);
  assert.equal((await rpc('gettxout',txid,output.n,true)).confirmations,+confirmed);
  const chainOutput = await rpc('gettxout',txid,output.n,false);
  if (confirmed) assert.equal(chainOutput.value,7);
  else assert.equal(chainOutput,null);
  const block = await rpc('getblock',tip,1);
  await index.refresh();
  function view(q,type) {
    const result = index.view({q});
    assert.equal(result.type,type);
    const info = result.info;
    assert.deepEqual([info.height,info.tip,info.pending,info.peers,info.stale,info.txCount],
      [height,tip,pending,connections,false,height+2]);
    assert.ok(info.updatedAt);
    return result;
  }
  const overview = view(undefined,'overview');
  assert.equal(overview.blocks[0].hash,tip);
  assert.equal(overview.transactions.filter(t=>t.txid===txid).length,1);
  const byHash = view(tip,'block');
  const byNumber = view(String(height),'block');
  assert.deepEqual(byHash.item,byNumber.item);
  assert.deepEqual(byHash.transactions.map(t=>t.txid),block.tx);
  assert.deepEqual(byNumber.transactions.map(t=>t.txid),block.tx);
  const top = byHash.item;
  assert.deepEqual([top.height,top.hash,top.previous,top.confirmations,top.txCount,top.time,top.size,top.weight],
    [height,tip,block.previousblockhash,1,block.tx.length,block.time,block.size,block.weight]);
  const payment = view(txid,'transaction').item;
  assert.deepEqual([payment.txid,payment.coinbase,payment.height,payment.blockHash,payment.confirmations,
    payment.time,payment.feeSats],[txid,false,confirmed?height:null,confirmed?tip:null,
    +confirmed,confirmed?block.time:null,2*tx.vsize]);
  assert.equal(payment.outputs.find(o=>o.address===address)?.sats,amount);
  assert.equal(payment.totalSats,5_000_000_000-payment.feeSats);
  const received = view(address,'address');
  const account = received.item;
  assert.deepEqual(received.transactions.map(t=>t.txid),[txid]);
  assert.deepEqual([account.address,account.balanceSats,account.spendableSats,account.pendingSats,
    account.immatureSats,account.receivedSats,account.sentSats,account.txCount],
    [address,confirmed?amount:0,confirmed?amount:0,confirmed?0:amount,0,confirmed?amount:0,0,1]);

  if (height===102) orphan = tip;
  if (height>=103) {
    const active = view('102','block');
    replacement ??= await rpc('getblockhash',102);
    assert.notEqual(replacement,orphan);
    assert.equal(active.item.hash,replacement);
    assert.equal(active.item.confirmations,height-101);
    assert.equal(active.item.txCount,1);
    assert.deepEqual(active.transactions.map(t=>t.txid),(await rpc('getblock',replacement,1)).tx);
    assert.ok(!overview.blocks.some(b=>b.hash===orphan));
    view(orphan,'missing');
  }
  assert.equal(await rpc('verifychain',4,0),true);
  const ledger = await rpc('gettxoutsetinfo','hash_serialized_3');
  assert.equal(ledger.bestblock,tip);
  const observation = {height:top.height,tip:top.hash,previous:top.previous,blockTransactions:top.txCount,
    peers:byHash.info.peers,txCount:byHash.info.txCount,pending:byHash.info.pending,stale:byHash.info.stale,
    txid:payment.txid,blockHash:payment.blockHash,confirmations:payment.confirmations,feeSats:payment.feeSats,
    address:account.address,balanceSats:account.balanceSats,spendableSats:account.spendableSats,
    pendingSats:account.pendingSats,receivedSats:account.receivedSats,receipts:account.txCount,
    removedHash:replacement?orphan:undefined,replacement};
  return {index:observation,txid,signedDigest,verified:true,utxoHash:ledger.hash_serialized_3};
}

async function execute(command,arg) {
  switch (command) {
    case 'connected':
      await waitFor('funded tip',async()=>await rpc('getblockcount')===101);
      await links(2);
      break;
    case 'one-peer': await links(1); break;
    case 'scan':
      assert.ok(!address);
      address=arg;
      return scan(101);
    case 'confirm':
      assert.deepEqual(await rpc('getrawmempool'),[txid]);
      await rpc('generatetoaddress',1,miner);
      break;
    case 'audit': return scan(Number(arg));
    default: throw new Error('Unexpected index command');
  }
  return {};
}

async function run() {
  assert.equal(id,'B');
  const link = vm ? loadLink('/link') : undefined;
  if (vm) wire=await startWireLink('/link',link.host);
  node=await startP2P(vm?'/bin/qbitd':process.argv[3],vm?'/data':process.argv[4],
    {port:vm?4711:await freePort()});
  rpc=node.rpc;
  index=new NativeIndex(rpc);
  ({address:miner}=await rpc('decodescript','0014'+randomBytes(20).toString('hex')));
  emit('ready',{kernel:release(),node:process.version,core:node.version,ip:link?.host,peers:link?.remotes,
    offline:vm?!(Number(readFileSync('/sys/class/net/eth0/flags','utf8'))&1):undefined,
    endpoint:vm?undefined:node.p2pPort,...await snapshot()});
  for await (const event of createInterface({input:process.stdin,terminal:false})) {
    const [command,arg]=event.split(' ');
    stage=event;
    if (command==='halt') {
      await links(0);
      const final=await snapshot();
      assert.equal(await node.shutdown(),0);
      node=undefined;
      await wire?.close();
      wire=undefined;
      emit(event,{...final,daemonStopped:true});
      return;
    }
    emit(event,{...await execute(command,arg),...await snapshot()});
  }
  throw new Error('Unexpected end of commands');
}

if (id==='A'||id==='C') await import('./partition-guest.mjs');
else {
  try { await run(); }
  catch (error) {
    const frame=error.stack?.match(/(native-guest|explorer-guest|index|p2p-node)\.mjs:(\d+):/);
    emit('error',{stage,file:frame?.[1],line:frame?.[2],code:error.code});
    process.exitCode=1;
  } finally {
    if (node) await node.shutdown();
    if (wire) await wire.close();
    process.stdin.destroy();
  }
}
