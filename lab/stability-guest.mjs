// Disposable Linux guest. Serial carries test commands and public observations.
// Every block crosses the private link, never the console or a shared disk.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, statfsSync } from 'node:fs';
import { hostname, release } from 'node:os';
import { createInterface } from 'node:readline';
import { relayRpc } from '../core/relay-cli.mjs';
import { startRecoveryRelay, follow } from '../core/recovery-relay.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { start } from '../core/test-core.mjs';
import { loadLink } from '../link.mjs';

const id = hostname().slice(-1);
const boot = readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();
const offline = () => !(Number(readFileSync('/sys/class/net/eth0/flags','utf8')) & 1);
const emit = (event,data) => console.log('QBIT ' + JSON.stringify({id,boot,event,...data}));
const link = loadLink('/link');
const coin = 100_000_000;
const amount = 7;
let node, relay, wallet, address, secret;
let stage = 'startup';

async function status() {
  const {blocks:height,bestblockhash:tip,chainwork} = await node.rpc('getblockchaininfo');
  const {size:pending} = await node.rpc('getmempoolinfo');
  const {networkactive,connections} = await node.rpc('getnetworkinfo');
  assert.equal(networkactive,false);
  assert.equal(connections,0);
  return {height,tip,chainwork,pending};
}

async function createWallet() {
  const {rpc} = node;
  secret = randomBytes(32).toString('hex');
  await rpc('createwallet','lab',false,true,secret);
  wallet = rpc.wallet('lab');
  await wallet('walletpassphrase',secret,120);
  try {
    address = await wallet('getnewqbitaddress');
    assert.match(address,/^qbcrt1z/);
  } finally {
    await wallet('walletlock');
  }
  assert.equal((await wallet('getwalletinfo')).unlocked_until,0);
  if (id === 'B') secret = undefined;
}

async function pay(destination) {
  assert.equal(id,'A');
  assert.match(destination,/^qbcrt1z[a-z0-9]+$/);
  assert.notEqual(destination,address);
  const {rpc} = node;
  assert.equal(await rpc('getblockcount'),1);
  stage = 'mature reward';
  await rpc('generatetoaddress',100,address);
  await rpc('syncwithvalidationinterfacequeue');
  assert.equal((await wallet('getqbitbalance')).spendable,50);
  stage = 'wallet payment';
  await wallet('walletpassphrase',secret,120);
  let paid;
  try {
    paid = await wallet('sendqbit',destination,amount,2);
  } finally {
    await wallet('walletlock');
    secret = undefined;
  }
  assert.equal(paid.sent,true);
  assert.equal(paid.inputs,1);
  assert.deepEqual(await rpc('getrawmempool'),[paid.txid]);
  assert.equal(Math.round(paid.fee * coin),2 * paid.vsize);
  stage = 'confirm payment';
  await rpc('generatetoaddress',1,address);
  return {txid:paid.txid,vsize:paid.vsize,feeSats:2 * paid.vsize,mempoolBeforeMining:1};
}

async function verify() {
  const {rpc} = node;
  const verified = await rpc('verifychain',4,0);
  assert.equal(verified,true);
  assert.deepEqual(await rpc('getrawmempool'),[]);
  const block = await rpc('getblock',await rpc('getbestblockhash'),2);
  assert.equal(block.tx.length,2);
  const tx = block.tx[1];
  assert.equal(tx.vin.length,1);
  const [input] = tx.vin;
  const witnessBytes = input.txinwitness.map(hex => hex.length / 2);
  assert.deepEqual(witnessBytes,[3309,1952]);
  assert.equal(await rpc('gettxout',input.txid,input.vout),null);
  assert.equal(tx.vout.length,2);
  const output = tx.vout.find(v => v.value === amount);
  const utxo = await rpc('gettxout',tx.txid,output.n);
  assert.equal(utxo.bestblock,block.hash);
  assert.equal(utxo.value,amount);
  assert.equal(utxo.confirmations,1);
  assert.equal(utxo.coinbase,false);
  assert.match(utxo.scriptPubKey.hex,/^5220[0-9a-f]{64}$/);
  assert.equal(utxo.scriptPubKey.hex,output.scriptPubKey.hex);
  const state = await rpc('gettxoutsetinfo','hash_serialized_3');
  assert.equal(state.bestblock,block.hash);
  assert.match(state.hash_serialized_3,/^[0-9a-f]{64}$/);
  const result = {verified,utxoHash:state.hash_serialized_3,txid:tx.txid,witnessBytes,vout:output.n,
    script:utxo.scriptPubKey.hex,valueSats:amount * coin};
  if (wallet) assert.equal((await wallet('getwalletinfo')).unlocked_until,0);
  if (id === 'B') {
    await rpc('syncwithvalidationinterfacequeue');
    assert.equal(utxo.scriptPubKey.address,address);
    const balance = await wallet('getqbitbalance');
    assert.equal(balance.spendable,amount);
    assert.equal(balance.unconfirmed,0);
    result.walletSpendableSats = amount * coin;
  }
  return result;
}

let watching, cancel;
const totals = {rounds:0,outages:0,received:0,duplicate:0,bytes:0,failed:false};

function resources() {
  const pid=readFileSync('/data/regtest/bitcoind.pid','utf8').trim();
  assert.match(pid,/^[1-9][0-9]*$/);
  function sample(who) {
    const base='/proc/'+who+'/';
    const stat=readFileSync(base+'stat','utf8').split(' ');
    const io=readFileSync(base+'io','utf8');
    return {cpuTicks:+stat[13]+ +stat[14],rssKiB:+stat[23]*4,
      readBytes:+io.match(/^read_bytes: (\d+)/m)[1],writeBytes:+io.match(/^write_bytes: (\d+)/m)[1]};
  }
  const disk=statfsSync('/data');
  const nic=field=>Number(readFileSync('/sys/class/net/eth0/statistics/'+field,'utf8'));
  return {daemon:sample(pid),relay:sample('self'),usedDiskBytes:(disk.blocks-disk.bfree)*disk.bsize,
    rxBytes:nic('rx_bytes'),txBytes:nic('tx_bytes')};
}

async function run() {
  node = await start('/bin/qbitd','/data');
  if (id !== 'C') await createWallet();
  const local = relayRpc('/data',node.port);
  const open = () => startRecoveryRelay({rpc:local,link});
  if (!offline()) relay = await open();
  emit('ready',{kernel:release(),node:process.version,core:node.version,ip:link.host,
    peers:link.remotes,offline:offline(),recipient:id === 'B' ? address : undefined,...await status()});
  for await (const event of createInterface({input:process.stdin,terminal:false})) {
    const [command,arg] = event.split(' ');
    stage = command;
    let details = {};
    switch (command) {
      case 'mine':
        assert.equal(id,'A');
        await node.rpc('generatetoaddress',1,address);
        break;
      case 'pay':
        details = await pay(arg);
        break;
      case 'rejoin':
        assert.ok(id === 'C' && offline() && !relay);
        execFileSync('/bin/ip',['link','set','eth0','up']);
        relay = await open();
        details.sync = await relay.pull();
        break;
      case 'pull':
        details.sync = await relay.pull();
        break;
      case 'verify':
        details = await verify();
        break;
      case 'pause':
        assert.ok(relay && id !== 'C');
        await relay.close();
        relay = undefined;
        break;
      case 'resume':
        assert.ok(!relay && id !== 'C');
        relay=await open();
        break;
      case 'watch': {
        assert.ok(id === 'C' && !watching);
        await relay.close();
        relay=undefined;
        cancel = new AbortController();
        watching = follow({signal:cancel.signal,interval:Number(arg),
          open:async()=>({rpc:local,relay:await open()}),
          report:stats=>{
            if (!stats.sources) { totals.failed=true; return; }
            ++totals.rounds;
            if (stats.sources.every(s=>!s.ok)) ++totals.outages;
            for (const k of ['received','duplicate','bytes']) totals[k]+=stats[k];
          }}).catch(()=>{ totals.failed=true; });
        break;
      }
      case 'outage':
      case 'caught': {
        const limit=performance.now()+90_000;
        do {
          assert.ok(!totals.failed && performance.now()<limit);
          const observed=command==='outage' ? totals.outages : await node.rpc('getblockcount');
          if (observed >= Number(arg)) break;
          await delay(200);
        } while (true);
        break;
      }
      case 'sample':
        details.resources=resources();
        break;
      case 'audit': {
        const state=await node.rpc('gettxoutsetinfo','hash_serialized_3');
        assert.equal(await node.rpc('verifychain',4,0),true);
        details.utxoHash=state.hash_serialized_3;
        if (id==='B') assert.equal((await wallet('getqbitbalance')).spendable,amount);
        break;
      }
      case 'halt': {
        if (cancel) { cancel.abort(); await watching; }
        if (relay) await relay.close();
        const final = await status();
        assert.equal(await node.shutdown(),0);
        emit(event,{...final,daemonStopped:true,totals});
        return;
      }
      default: throw new Error('unknown command');
    }
    emit(event,{...await status(),...details,totals});
  }
  throw new Error('console closed');
}

try {
  await run();
  process.exit(0);
} catch (error) {
  const line=error.stack?.match(/native-guest\.mjs:(\d+):/)?.[1];
  emit('error',{stage,line,code:error.code});
  process.exit(1);
}
