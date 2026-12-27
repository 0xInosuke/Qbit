// Only B runs the failure injector. A and C keep the previous wallet behavior.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { hostname, release } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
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
const sats = coins=>Math.round(coins*100_000_000);
let stage='startup', daemon, rpc, wire, expected, armed=false;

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
  return {height,tip,chainwork,pending:(await rpc('getrawmempool')).length,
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

async function observe(ids,blockHash) {
  if (vm) return pairStatus(rpc,...ids,blockHash?{blockHash}:{});
  const cli = fileURLToPath(new URL('../core/pair-status.mjs',import.meta.url));
  const flags = blockHash?['--block',blockHash]:[];
  return JSON.parse(execFileSync(process.execPath,[cli,'--datadir',dir,'--rpcport',
    String(daemon.port),...flags,...ids],{encoding:'utf8',timeout:45_000}));
}

async function inspect(mined=false) {
  let ids, tip;
  if (mined) {
    tip = await rpc('getbestblockhash');
    const block = await rpc('getblock',tip);
    assert.equal(block.height,102);
    assert.equal(block.tx.length,3);
    ids = block.tx.slice(1);
    assert.deepEqual(await rpc('getrawmempool'),[]);
  } else {
    // Discover each pair independently from Core's dependency graph.
    // The diagnostic IDs given to probe do not populate this graph.
    const pool = await waitFor('native relay',async()=>{
      const entries = await rpc('getrawmempool',true);
      return Object.keys(entries).length===2 && entries;
    });
    ids = Object.keys(pool).sort((a,b)=>pool[a].depends.length-pool[b].depends.length);
    const [p,c] = ids;
    assert.deepEqual([pool[p].depends,pool[p].spentby,pool[c].depends,pool[c].spentby],[[],[c],[p],[]]);
  }
  const result = await observe(ids,tip);
  assert.equal(result.state,mined?'confirmed':'pending');
  assert.deepEqual(result.ids,ids);
  assert.deepEqual(result.seen,[true,true]);
  if (mined) assert.deepEqual([result.blockHash,result.confirmations,result.height],[tip,1,102]);
  const args = tip ? [tip] : [];
  const [p,c] = await Promise.all(ids.map(txid=>rpc('getrawtransaction',txid,true,...args)));
  assert.equal(c.vin[0].txid,p.txid);
  assert.equal(c.vin[0].vout,0);
  const parentFee = 50*100_000_000-sats(p.vout[0].value)-sats(p.vout[1].value);
  const childFee = sats(p.vout[0].value)-sats(c.vout[0].value);
  assert.deepEqual([parentFee,childFee],[2*p.vsize,2*c.vsize]);
  const pair = {ids,digests:result.digests,vsize:[p.vsize,c.vsize],fees:[parentFee,childFee],
    paymentSats:sats(c.vout[0].value)};
  expected ??= pair;
  assert.deepEqual(pair,expected);
  const input = p.vin[0];
  const prev = await rpc('gettxout',input.txid,input.vout,false);
  if (mined) assert.equal(prev,null);
  else assert.equal(prev.value,50);
  assert.equal(await rpc('gettxout',input.txid,input.vout,true),null);
  assert.equal(await rpc('gettxout',p.txid,0,true),null);
  const output = await rpc('gettxout',c.txid,0,true);
  assert.equal(output.confirmations,Number(mined));
  assert.equal(sats(output.value),700_000_000);
  return {...await checkpoint(),pair,observation:result.state,interface:vm?'API':'CLI'};
}

async function run() {
  assert.equal(id,'B');
  const restored = existsSync(join(dir,'regtest','blocks'));
  const dumpPresent = present();
  if (vm) assert.equal(offline(),restored);
  const link = vm ? loadLink('/link') : undefined;
  const port = vm ? 4711 : restored ? Number(process.argv[5]) : await freePort();
  if (vm && !restored) wire=await startWireLink('/link',host.B);
  daemon = await startMiner(binary,dir,port);
  rpc = daemon.rpc;
  if (restored) assert.equal(await rpc('setnetworkactive',false),false);
  await waitFor('mempool loader',async()=>(await rpc('getmempoolinfo')).loaded);
  await links('');
  const first = await snapshot();
  assert.equal(first.pending,0);
  if (restored) {
    await waitFor('validated local ledger',async()=>!(await rpc('getblockchaininfo')).initialblockdownload);
    assert.equal(dumpPresent,first.height===102);
  }
  const details = first.height===102 ? await inspect(true) : await checkpoint();
  emit('ready',{kernel:release(),node:process.version,core:daemon.version,restored,
    ip:link?.host,peers:link?.remotes,offline:offline(),endpoint:vm?undefined:port,
    ...first,dumpPresent,...details});

  for await (const event of createInterface({input:process.stdin,terminal:false})) {
    const [command,...args] = event.split(' ');
    stage=command;
    let data = {};
    if (armed) assert.equal(command,'halt');
    switch (command) {
      case 'connected':
        await waitFor('miner sync',async()=>{
          const info=await rpc('getblockchaininfo');
          return info.blocks===101 && !info.initialblockdownload;
        });
        await links('AC');
        break;
      case 'pending': data=await inspect(); break;
      case 'arm':
        data=await inspect();
        assert.equal(present(),false);
        assert.ok((await rpc('getpeerinfo')).length>0);
        armed=true;
        break;
      case 'probe': {
        assert.ok(restored && !wire && !expected);
        assert.equal((await snapshot()).networkactive,false);
        const result = await observe(args);
        assert.equal(result.state,'unobserved');
        assert.deepEqual(result.seen,[false,false]);
        data={observation:result.state,interface:vm?'API':'CLI',...await checkpoint()};
        break;
      }
      case 'listen':
        assert.ok(restored && !wire && !expected);
        if (vm) {
          execFileSync('/bin/ip',['link','set','eth0','up']);
          wire=await startWireLink('/link',host.B);
        }
        assert.equal(await rpc('setnetworkactive',true),true);
        break;
      case 'peer':
        assert.ok(['A','C'].includes(args[0]));
        await links(args[0]);
        break;
      case 'mine': {
        await inspect();
        const {address} = await rpc('decodescript','0014'+randomBytes(20).toString('hex'));
        await rpc('generatetoaddress',1,address);
        break;
      }
      case 'audit': data=await inspect(true); break;
      case 'halt': {
        if (!armed) await links('');
        const last = await inspect(!armed);
        const state = await snapshot();
        if (armed) {
          assert.equal(state.dumpPresent,false);
          assert.equal(state.pending,2);
          assert.equal(await daemon.killForTest(),'SIGKILL');
        } else assert.equal(await daemon.shutdown(),0);
        daemon=undefined;
        await wire?.close();
        wire=undefined;
        assert.equal(present(),!armed);
        emit(event,{...last,...state,exit:armed?'SIGKILL':'clean',dumpPresent:present(),daemonStopped:true});
        return;
      }
      default: throw new Error('Unknown command');
    }
    emit(event,{...data,...await snapshot()});
  }
  throw new Error('Unexpected end of commands');
}

if (id==='A'||id==='C') await import('./pair-guest.mjs');
else {
  try { await run(); }
  catch (error) {
    const frame=error.stack?.match(/(native-guest|loss-guest|miner-process|pair-status|p2p-node)\.mjs:(\d+):/);
    emit('error',{stage,file:frame?.[1],line:frame?.[2],code:error.code});
    process.exitCode=1;
  } finally {
    if (daemon) await daemon.shutdown();
    if (wire) await wire.close();
    process.stdin.destroy();
  }
}
