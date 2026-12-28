// Three native processes on a single host. Each node validates and forwards
// blocks and transactions over Core's own wire protocol. RPC drives the lab
// locally and observes the results. It never transfers state between nodes.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { freePort, startP2P, waitFor } from './p2p-node.mjs';

const COIN = 100_000_000;
const AMOUNT = 7;
const RATE = 2;
const sats = n => Math.round(n * COIN);
const hash = /^[0-9a-f]{64}$/;
let stage = 'launch guards';

async function guards(binary,dir) {
  const p2p = await freePort();
  const rpc = await freePort([p2p]);
  const other = await freePort([p2p,rpc]);
  const cases = {
    wrongChain:['-regtest=0'],
    missingData:['-datadir='],
    invalidBind:['-qbitport=0'],
    overrideBind:['-bind=127.0.0.1'],
    overrideConnect:['-connect=127.0.0.1:'+other],
    peerWithHost:['-qbitpeer=127.0.0.1:'+other],
    peerOutOfRange:['-qbitpeer=65536'],
    peerSelf:['-qbitpeer='+p2p],
    peerRPC:['-qbitpeer='+rpc],
    duplicatePeer:['-qbitpeer='+other,'-qbitpeer='+other],
    rpcCollision:['-rpcport='+p2p],
    otherRPCBind:['-rpcbind=127.0.0.2'],
    enableDiscovery:['-discover=1'],
    changePolicy:['-acceptnonstdtxn=1'],
    activationOverride:['-testactivationheight=segwit@165'],
  };
  for (const [label,flags] of Object.entries(cases)) {
    const args = ['-regtest','-noconf','-nosettings','-datadir='+dir,'-rpcport='+rpc,'-qbitport='+p2p]
      .filter(old=>!flags.some(flag=>old.split('=')[0] === flag.split('=')[0]));
    const result = spawnSync(binary,[...args,...flags],{
      env:{...process.env,HOME:dir,XDG_CONFIG_HOME:dir,XDG_DATA_HOME:dir},cwd:dir,
      encoding:'utf8',timeout:10_000,killSignal:'SIGKILL',
    });
    if (result.error) throw result.error;
    assert.equal(result.status,1,label);
    assert.ok(result.stderr.includes('Qbit P2P requires'),label);
    assert.deepEqual(readdirSync(dir),[],label);
  }
  return Object.keys(cases);
}

async function wallet(node) {
  const secret = randomBytes(32).toString('hex');
  await node.rpc('createwallet','wire',false,true,secret);
  const rpc = node.rpc.wallet('wire');
  async function unlock(method,...params) {
    await rpc('walletpassphrase',secret,120);
    try { return await rpc(method,...params); }
    finally { await rpc('walletlock'); }
  }
  const address = await unlock('getnewqbitaddress');
  assert.match(address,/^qbcrt1z/);
  return {address,unlock};
}

async function balance(node,spendable,pending) {
  await node.rpc('syncwithvalidationinterfacequeue');
  const state = await node.rpc.wallet('wire')('getqbitbalance');
  assert.equal(state.wallet_locked,true);
  assert.equal(sats(state.spendable),spendable);
  assert.equal(sats(state.unconfirmed),pending);
}

async function peers(node,count,inbound) {
  return waitFor('wire connections',async ()=>{
    const rows = await node.rpc('getpeerinfo');
    if (rows.length !== count || !rows.every(r=>r.version > 0 && r.relaytxes &&
        r.minfeefilter <= RATE * 1000 / COIN)) return false;
    for (const row of rows) {
      assert.match(row.addr,/^127\.0\.0\.1:[0-9]+$/);
      assert.match(row.addrbind,/^127\.0\.0\.1:[0-9]+$/);
      assert.equal(row.inbound,inbound);
      assert.ok(['v1','v2'].includes(row.transport_protocol_type));
    }
    return rows;
  });
}

async function atTip(nodes,tip) {
  assert.match(tip,hash);
  await waitFor('block propagation',async ()=>{
    const states = await Promise.all(nodes.map(node=>node.rpc('getblockchaininfo')));
    return states.every(s=>s.bestblockhash === tip && !s.initialblockdownload);
  });
}

async function verify(nodes,tip,height) {
  await atTip(nodes,tip);
  const snapshots = await Promise.all(nodes.map(async ({rpc})=>{
    const info = await rpc('getblockchaininfo');
    const state = await rpc('gettxoutsetinfo','hash_serialized_3');
    assert.equal(state.bestblock,tip);
    assert.equal(state.height,height);
    assert.match(state.hash_serialized_3,hash);
    assert.deepEqual(await rpc('getrawmempool'),[]);
    assert.equal(await rpc('verifychain',4,0),true);
    return {height,tip,chainwork:info.chainwork,utxoHash:state.hash_serialized_3};
  }));
  for (const item of snapshots) assert.deepEqual(item,snapshots[0]);
  return snapshots[0];
}

async function run(binary) {
  const root = mkdtempSync(join(tmpdir(),'qbit-wire-'));
  let a,b,c;
  try {
    const refused = await guards(binary,root);
    const dir = name => mkdtempSync(join(root,name+'-'));
    stage = 'start B, A and C';
    b = await startP2P(binary,dir('B'),{port:await freePort()});
    const leaf = async data => startP2P(binary,data,{port:await freePort(),peers:[b.p2pPort]});
    a = await leaf(dir('A'));
    const cDir = dir('C');
    c = await leaf(cDir);
    const all = () => [a,b,c];
    stage = 'fixed peer configuration';
    const disabled = ['addnode','addconnection','addpeeraddress','sendmsgtopeer'];
    for (const method of disabled) await assert.rejects(b.rpc(method),{code:-32601});
    const sender = await wallet(a);
    const recipient = await wallet(c);
    const {address:miner} = await b.rpc('decodescript','0014'+randomBytes(20).toString('hex'));

    stage = 'A funds a mature QBIT output';
    const chain = await a.rpc('generatetoaddress',101,sender.address);
    assert.equal(chain.length,101);
    await atTip(all(),chain.at(-1));
    await balance(a,50 * COIN,0);
    await balance(c,0,0);
    stage = 'wire negotiation and fee filters';
    const [outA,inB,outC] = await Promise.all([peers(a,1,false),peers(b,2,true),peers(c,1,false)]);
    for (const row of [...outA,...outC]) assert.equal(row.addr,'127.0.0.1:'+b.p2pPort);
    const transports = [outA,inB,outC].map(rows=>rows.map(row=>row.transport_protocol_type));

    stage = 'A signs, B and C receive before mining';
    const paid = await sender.unlock('sendqbit',recipient.address,AMOUNT,RATE);
    assert.equal(paid.sent,true);
    assert.equal(paid.inputs,1);
    assert.equal(sats(paid.fee),RATE * paid.vsize);
    assert.match(paid.txid,hash);
    const raw = await a.rpc('getrawtransaction',paid.txid);
    for (const {rpc} of all()) {
      await waitFor('transaction relay',async ()=> (await rpc('getrawmempool')).includes(paid.txid));
      assert.deepEqual(await rpc('getrawmempool'),[paid.txid]);
      assert.ok(await rpc('getrawtransaction',paid.txid) === raw);
      assert.equal(await rpc('getblockcount'),101);
    }
    await balance(c,0,AMOUNT * COIN);
    const wires = await Promise.all(all().map(node=>node.rpc('getpeerinfo')));
    const bytes = key => wires.map(rows=>rows.reduce((sum,r)=>sum+(r[key].tx ?? 0),0));
    const received = bytes('bytesrecv_per_msg'), sent = bytes('bytessent_per_msg');
    assert.ok(sent[0] > 0 && received[1] > 0 && sent[1] > 0 && received[2] > 0);
    assert.equal(sent[2],0);
    assert.equal(received[0],0);

    stage = 'B confirms, all nodes validate';
    const [confirmed] = await b.rpc('generatetoaddress',1,miner);
    const common = await verify(all(),confirmed,102);
    const {tx} = await b.rpc('getblock',confirmed,2);
    assert.equal(tx.length,2);
    assert.equal(tx[1].txid,paid.txid);
    assert.equal(tx[1].vin.length,1);
    const [input] = tx[1].vin;
    const witnessBytes = input.txinwitness.map(hex=>hex.length/2);
    assert.deepEqual(witnessBytes,[3309,1952]);
    const output = tx[1].vout.find(out=>out.scriptPubKey.address === recipient.address);
    assert.equal(output.value,AMOUNT);
    for (const {rpc} of all()) {
      assert.equal(await rpc('gettxout',input.txid,input.vout),null);
      const credit = await rpc('gettxout',paid.txid,output.n);
      assert.equal(credit.value,AMOUNT);
      assert.equal(credit.confirmations,1);
    }
    await balance(c,AMOUNT * COIN,0);

    stage = 'C splits from A and B and mines a competing block';
    assert.equal(await c.rpc('setnetworkactive',false),false);
    await Promise.all([peers(b,1,true),peers(c,0,false)]);
    const [losing] = await c.rpc('generatetoaddress',1,recipient.address);
    const winning = await b.rpc('generatetoaddress',3,miner);
    assert.notEqual(winning[0],losing);
    await atTip([a,b],winning.at(-1));
    assert.equal(await c.rpc('getbestblockhash'),losing);
    const isolated = await c.rpc('getblockchaininfo');
    assert.equal(isolated.blocks,103);
    stage = 'C reconnects and adopts the greater-work branch';
    assert.equal(await c.rpc('setnetworkactive',true),true);
    await peers(b,2,true);
    const joined = await verify(all(),winning.at(-1),105);
    assert.ok(BigInt('0x'+joined.chainwork) > BigInt('0x'+isolated.chainwork));
    assert.equal((await c.rpc('getblockheader',losing)).confirmations,-1);
    assert.equal((await c.rpc.wallet('wire')('getqbitbalance')).immature,0);
    await balance(c,AMOUNT * COIN,0);

    stage = 'C restarts and catches up on disk';
    assert.equal(await c.shutdown(),0);
    c = null;
    await peers(b,1,true);
    const [last] = await b.rpc('generatetoaddress',1,miner);
    await atTip([a,b],last);
    c = await leaf(cDir);
    if (!(await c.rpc('listwallets')).includes('wire')) await c.rpc('loadwallet','wire');
    const restored = await verify(all(),last,106);
    await balance(c,AMOUNT * COIN,0);
    assert.equal((await c.rpc('gettxout',paid.txid,output.n)).confirmations,5);
    stage = 'clean shutdown';
    for (const code of await Promise.all(all().map(n=>n.shutdown()))) assert.equal(code,0);
    a = b = c = null;
    return {
      result:'pass',completedUTC:new Date().toISOString(),node:process.version,
      daemonSHA256:createHash('sha256').update(readFileSync(binary)).digest('hex'),
      network:'native loopback regtest',topology:'A -> B <- C',processes:3,
      refusedStartupOptions:refused,unavailableRPC:disabled,
      transports,txBytesSentABC:sent,txBytesReceivedABC:received,
      txid:paid.txid,witnessBytes,vsize:paid.vsize,feeSats:sats(paid.fee),
      pendingPoolsBeforeMining:[1,1,1],confirmedBy:'B',spendableSats:AMOUNT * COIN,
      common,disconnectedC:{tip:losing,height:isolated.blocks,chainwork:isolated.chainwork},
      joined,orphanedRewardRemoved:true,restored,verifyChainLevel4:true,cleanShutdown:true,
    };
  } finally {
    await Promise.allSettled([a,b,c].filter(Boolean).map(n=>n.shutdown()));
    rmSync(root,{recursive:true,force:true});
  }
}

if (import.meta.main) {
  if (process.argv.length !== 3) {
    console.error('Usage: node core/check-p2p.mjs bin/qbitd-p2p');
    process.exitCode = 2;
  } else {
    try { console.log(JSON.stringify(await run(resolve(process.argv[2])),null,2)); }
    catch (error) {
      const location = error.stack?.match(/(check-p2p|p2p-node)\.mjs:(\d+):/);
      const code = Number.isInteger(error.code) ? ' RPC ' + error.code : '';
      console.error('P2P check failed during ' + stage + code +
        (location ? ' at ' + location[1] + '.mjs:' + location[2] : ''));
      process.exitCode = 1;
    }
  }
}
