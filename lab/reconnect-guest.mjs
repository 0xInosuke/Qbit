// Only B runs the failure injector. A and C keep the previous wallet behavior.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { hostname, release } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { watchPair } from '../core/watch-pair.mjs';
import { loadLink } from '../link.mjs';
import { startWireLink } from '../core/wire-links.mjs';
import { freePort, waitFor } from '../core/p2p-node.mjs';
import { pairStatus } from '../core/pair-status.mjs';
import { startMiner } from './miner-process.mjs';

const vm = process.argv.length===2;
const id = vm ? hostname().slice(-1) : process.argv[2];
const binary = vm ? '/bin/qbitd' : process.argv[3];
const dir = vm ? '/data' : process.argv[4];
const offline = ()=>vm ? !(Number(readFileSync('/sys/class/net/eth0/flags','utf8'))&1) : undefined;
const boot = vm ? readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim() : randomUUID();
const emit = (event,result)=>console.log('QBIT '+JSON.stringify({id,event,boot,...result}));
const present = ()=>existsSync(join(dir,'regtest','mempool.dat'));
const host = {A:'10.17.17.1',B:'10.17.17.2',C:'10.17.17.3'};
let stage='startup', daemon, rpc, wire, ids, digests, ledger, port, peerId, generation=0;

async function links(ids) {
  const addresses = [...ids].map(k=>host[k]).sort();
  await waitFor('miner peer negotiation',async()=>{
    const peers = await rpc('getpeerinfo');
    const channels = wire?.snapshot().active??[];
    return peers.length===ids.length && peers.every(p=>p.inbound && p.version>0 && p.relaytxes &&
      /^127\.0\.0\.1:[0-9]+$/.test(p.addr) && /^127\.0\.0\.1:[0-9]+$/.test(p.addrbind)) &&
      (!vm || (channels.length===addresses.length && addresses.every((ip,i)=>channels[i]===ip)));
  });
}

async function snapshot() {
  const {blocks:height,bestblockhash:tip,chainwork} = await rpc('getblockchaininfo');
  const peers = await rpc('getpeerinfo');
  const bytes = field=>peers.reduce((n,p)=>n+(p[field].tx??0),0);
  assert.deepEqual(await rpc('listwallets'),[]);
  return {generation,height,tip,chainwork,pending:(await rpc('getrawmempool')).length,
    connections:peers.length,networkactive:(await rpc('getnetworkinfo')).networkactive,
    channels:wire?.snapshot().active??(vm?[]:undefined),walletCount:0,
    txSentBytes:bytes('bytessent_per_msg'),txReceivedBytes:bytes('bytesrecv_per_msg'),
    dumpPresent:present()};
}

async function checkpoint() {
  // This intentionally flushes the ledger. It never saves the mempool.
  assert.equal(await rpc('verifychain',4,0),true);
  const ledger = await rpc('gettxoutsetinfo','hash_serialized_3');
  assert.equal(ledger.bestblock,await rpc('getbestblockhash'));
  assert.match(ledger.hash_serialized_3,/^[a-f0-9]{64}$/);
  return {utxoHash:ledger.hash_serialized_3,verified:true};
}

// Keep the same guest. Only its miner process restarts.
async function start() {
  assert.ok(!daemon && !present() && generation<3);
  daemon=await startMiner(binary,dir,port);
  rpc=daemon.rpc;
  if (generation) assert.equal(await rpc('setnetworkactive',false),false);
  await waitFor('pool loaded',async()=>(await rpc('getmempoolinfo')).loaded);
  await links('');
  assert.deepEqual(await rpc('getrawmempool'),[]);
  peerId=undefined;
  generation++;
}

async function audit(observation) {
  const confirmed=observation==='confirmed';
  const tip=await rpc('getbestblockhash');
  const status=await pairStatus(rpc,...ids,confirmed?{blockHash:tip}:{});
  assert.equal(status.state,observation);
  if (observation==='unobserved') assert.deepEqual(status.seen,[false,false]);
  else {
    digests??=status.digests;
    assert.deepEqual(status.digests,digests);
  }
  if (confirmed) {
    assert.equal(status.height,102);
    assert.deepEqual((await rpc('getblock',tip)).tx.slice(1),ids);
  }
  const verified=await checkpoint();
  if (!confirmed) {
    ledger??=verified.utxoHash;
    assert.equal(verified.utxoHash,ledger);
  }
  return {observation,digests:status.digests??null,...verified};
}

async function execute(command,args) {
  switch (command) {
    case 'connected':
      await links('AC');
      await waitFor('funding',async()=>{
        const chain=await rpc('getblockchaininfo');
        return chain.blocks===101 && !chain.initialblockdownload;
      });
      break;
    case 'pending':
      assert.ok(!ids && args.length===2 && generation===1);
      ids=args;
      await waitFor('initial pair',async()=>(await rpc('getrawmempool')).length===2);
      return audit('pending');
    case 'crash': {
      assert.ok(generation<3);
      await links(generation===1?'AC':'C');
      const before={...await audit('pending'),...await snapshot()};
      assert.equal(before.pending,2);
      assert.equal(before.dumpPresent,false);
      assert.equal(await daemon.killForTest(),'SIGKILL');
      daemon=rpc=undefined;
      await wire?.close();
      wire=undefined;
      if (vm) execFileSync('/bin/ip',['link','set','eth0','down']);
      assert.equal(present(),false);
      return {...before,daemonStopped:true,exit:'SIGKILL'};
    }
    case 'restart':
      if (vm) assert.equal(offline(),true);
      await start();
      await waitFor('ledger',async()=>!(await rpc('getblockchaininfo')).initialblockdownload);
      return {...await audit('unobserved'),offline:offline()};
    case 'listen':
      assert.equal((await rpc('getnetworkinfo')).networkactive,false);
      if (vm) {
        execFileSync('/bin/ip',['link','set','eth0','up']);
        wire=await startWireLink('/link',host.B);
      }
      assert.equal(await rpc('setnetworkactive',true),true);
      break;
    case 'watch': {
      const [source,budget]=args;
      assert.equal(source,generation===2?'C':'A');
      assert.ok(['0','15000','45000'].includes(budget));
      assert.equal(budget==='45000',peerId!==undefined);
      await links(source);
      const watch=await watchPair(rpc,ids,{budgetMs:Number(budget)});
      peerId??=watch.peerId;
      assert.equal(watch.peerId,peerId);
      if (watch.state==='pending') assert.deepEqual(watch.digests,digests);
      await links(source);
      return {watch};
    }
    case 'mine': {
      await links('AC');
      await audit('pending');
      const {address}=await rpc('decodescript','0014'+randomBytes(20).toString('hex'));
      await rpc('generatetoaddress',1,address);
      break;
    }
    case 'audit': return audit('confirmed');
    case 'halt': {
      await links('');
      const before={...await audit('confirmed'),...await snapshot()};
      assert.equal(await daemon.shutdown(),0);
      daemon=rpc=undefined;
      await wire?.close();
      wire=undefined;
      assert.ok(present());
      return {...before,daemonStopped:true,exit:'clean',dumpPresent:true};
    }
    default: throw new Error('Unexpected command');
  }
  return {};
}

async function run() {
  assert.equal(id,'B');
  const link=vm?loadLink('/link'):undefined;
  port=vm?4711:await freePort();
  if (vm) wire=await startWireLink('/link',host.B);
  await start();
  emit('ready',{kernel:release(),node:process.version,core:daemon.version,restored:false,
    ip:link?.host,peers:link?.remotes,offline:offline(),endpoint:vm?undefined:port,...await checkpoint(),...await snapshot()});
  for await (const event of createInterface({input:process.stdin,terminal:false})) {
    const [command,...args]=event.split(' ');
    stage=command;
    const data=await execute(command,args);
    emit(event,daemon?{...data,...await snapshot()}:data);
    if (command==='halt') return;
  }
  throw new Error('Unexpected end of commands');
}

if (id==='A'||id==='C') await import('./pair-guest.mjs');
else {
  try { await run(); }
  catch (error) {
    const frame=error.stack?.match(/(native-guest|reconnect-guest|watch-pair|miner-process|pair-status|p2p-node)\.mjs:(\d+):/);
    emit('error',{stage,file:frame?.[1],line:frame?.[2],code:error.code});
    process.exitCode=1;
  } finally {
    if (daemon) await daemon.shutdown();
    if (wire) await wire.close();
    process.stdin.destroy();
  }
}
