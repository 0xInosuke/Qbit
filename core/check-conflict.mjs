// Private regression fixture. Each side reads the same mature lab reward from
// its own node. Only the disposable offline signer is shared between partitions.
// All transaction and block propagation between nodes uses native P2P.
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { keyPathScript, signPayment } from './keypath.mjs';
import { freePort, startP2P, waitFor } from './p2p-node.mjs';

const COIN = 100_000_000;
const FEE = 2 * 1412; // Two sat/vB for one ML-DSA-65 input and one output.
const CREDIT = 50 * COIN - FEE;
const sats = n => Math.round(n * COIN);
const hash = /^[0-9a-f]{64}$/;
let stage = 'start isolated nodes';

async function connections({rpc},count) {
  return waitFor('native peers',async ()=>{
    const list = await rpc('getpeerinfo');
    for (const p of list) assert.match(p.addr,/^127\.0\.0\.1:[0-9]+$/);
    return list.length === count && list.every(p=>p.version > 0 && p.relaytxes && p.minfeefilter <= 0.00002);
  });
}

async function converge(nodes,tip) {
  await waitFor('automatic block relay',async ()=>{
    const infos = await Promise.all(nodes.map(n=>n.rpc('getblockchaininfo')));
    return infos.every(i=>i.bestblockhash === tip && !i.initialblockdownload);
  });
}

async function recipient({rpc}) {
  const passphrase = randomBytes(32).toString('hex');
  await rpc('createwallet','receipt',false,true,passphrase);
  const wallet = rpc.wallet('receipt');
  await wallet('walletpassphrase',passphrase,60);
  let address;
  try { address = await wallet('getnewqbitaddress'); }
  finally { await wallet('walletlock'); }
  assert.match(address,/^qbcrt1z/);
  const {scriptPubKey} = await rpc('validateaddress',address);
  assert.match(scriptPubKey,/^5220[0-9a-f]{64}$/);
  return scriptPubKey;
}

async function balance({rpc},confirmed,pending=0) {
  await rpc('syncwithvalidationinterfacequeue');
  const info = await rpc.wallet('receipt')('getqbitbalance');
  assert.equal(info.wallet_locked,true);
  assert.deepEqual([sats(info.spendable),sats(info.unconfirmed),info.immature,info.locked],
    [confirmed,pending,0,0]);
  return sats(info.spendable);
}

async function submit({rpc},key,destination) {
  const first = await rpc('getblock',await rpc('getblockhash',1));
  const txid = first.tx[0], vout = 0;
  const reward = await rpc('gettxout',txid,vout);
  assert.equal(reward.coinbase,true);
  assert.equal(reward.confirmations,101);
  assert.equal(sats(reward.value),50 * COIN);
  const scriptPubKey = Buffer.from(reward.scriptPubKey.hex,'hex');
  assert.deepEqual(scriptPubKey,keyPathScript(key));
  const raw = signPayment({
    inputs:[{txid,vout,scriptPubKey,privateKey:key,amountSats:BigInt(sats(reward.value))}],
    outputs:[{scriptPubKey:Buffer.from(destination,'hex'),amountSats:BigInt(CREDIT)}],
    feeSats:BigInt(FEE),
  });
  const payment = await rpc('sendrawtransaction',raw);
  const item = await rpc('getmempoolentry',payment);
  assert.equal(item.vsize,1412);
  assert.equal(sats(item.fees.base),FEE);
  assert.deepEqual(await rpc('getrawmempool'),[payment]);
  return {txid:payment,input:{txid,vout},destination};
}

async function checkBlock({rpc},id,payment,parent) {
  const block = await rpc('getblock',id,2);
  assert.equal(block.height,102);
  assert.equal(block.previousblockhash,parent);
  assert.equal(block.tx.length,2);
  const tx = block.tx[1];
  assert.equal(tx.txid,payment.txid);
  assert.equal(tx.vin.length,1);
  assert.equal(tx.vout.length,1);
  const [{txid,vout,txinwitness}] = tx.vin;
  assert.deepEqual({txid,vout},payment.input);
  assert.deepEqual(txinwitness.map(v=>v.length/2),[3309,1952]);
  assert.equal(tx.vout[0].scriptPubKey.hex,payment.destination);
  assert.equal(sats(tx.vout[0].value),CREDIT);
}

async function snapshot({rpc},height) {
  const {bestblockhash:tip,blocks,chainwork} = await rpc('getblockchaininfo');
  assert.equal(blocks,height);
  assert.deepEqual(await rpc('getrawmempool'),[]);
  assert.equal(await rpc('verifychain',4,0),true);
  const state = await rpc('gettxoutsetinfo','hash_serialized_3');
  assert.equal(state.bestblock,tip);
  assert.match(state.hash_serialized_3,hash);
  return {height,tip,chainwork,utxoHash:state.hash_serialized_3};
}

async function audit([a,b,c],winning,losing,orphan,expected) {
  for (const node of [a,b,c]) {
    assert.deepEqual(await snapshot(node,104),expected);
    assert.equal(await node.rpc('gettxout',winning.input.txid,winning.input.vout),null);
    assert.equal(await node.rpc('gettxout',losing.txid,0),null);
    const output = await node.rpc('gettxout',winning.txid,0);
    assert.equal(output.scriptPubKey.hex,winning.destination);
    assert.equal(sats(output.value),CREDIT);
    assert.equal(output.confirmations,3);
  }
  assert.equal((await c.rpc('getblockheader',orphan)).confirmations,-1);
  const winningSats = await balance(a,CREDIT);
  const losingSats = await balance(c,0);
  const winner = await a.rpc.wallet('receipt')('gettransaction',winning.txid);
  const loser = await c.rpc.wallet('receipt')('gettransaction',losing.txid);
  assert.equal(winner.confirmations,3);
  // Core retains the historical record, but the losing receipt has no credit.
  assert.equal(loser.confirmations,-3);
  assert.deepEqual(await c.rpc.wallet('receipt')('listunspent',0),[]);
  return {winningSats,losingSats,winningDepth:winner.confirmations,losingDepth:loser.confirmations,
    poolSizes:[0,0,0],utxoHash:expected.utxoHash};
}

async function run(binary) {
  const root = mkdtempSync(join(tmpdir(),'qbit-conflict-'));
  const dir = id => mkdtempSync(join(root,id+'-'));
  let a,b,c;
  try {
    b = await startP2P(binary,dir('B'),{port:await freePort()});
    const leaf = async path => startP2P(binary,path,{port:await freePort(),peers:[b.p2pPort]});
    a = await leaf(dir('A'));
    const restore = dir('C');
    c = await leaf(restore);
    const nodes = () => [a,b,c];
    const onA = await recipient(a), onC = await recipient(c);
    assert.notEqual(onA,onC);
    const {privateKey} = generateKeyPairSync('ml-dsa-65');
    const {address:fund} = await b.rpc('decodescript',keyPathScript(privateKey).toString('hex'));
    const {address:miner} = await b.rpc('decodescript','0014'+randomBytes(20).toString('hex'));

    stage = 'single shared reward';
    await b.rpc('generatetoaddress',1,fund);
    const parent = (await b.rpc('generatetoaddress',100,miner)).at(-1);
    await converge(nodes(),parent);
    await Promise.all([connections(a,1),connections(b,2),connections(c,1)]);
    const common = await snapshot(b,101);
    for (const leaf of [a,c]) assert.deepEqual(await snapshot(leaf,101),common);

    stage = 'isolate C and confirm the first receipt';
    assert.equal(await c.rpc('setnetworkactive',false),false);
    await Promise.all([connections(b,1),connections(c,0)]);
    const losing = await submit(c,privateKey,onC);
    await balance(c,0,CREDIT);
    const [orphan] = await c.rpc('generatetoaddress',1,miner);
    await checkBlock(c,orphan,losing,parent);
    const shorter = await snapshot(c,102);
    const originalCreditSats = await balance(c,CREDIT);
    assert.equal((await c.rpc.wallet('receipt')('gettransaction',losing.txid)).confirmations,1);
    for (const {rpc} of [a,b]) {
      assert.equal(await rpc('getbestblockhash'),parent);
      assert.deepEqual(await rpc('getrawmempool'),[]);
    }

    stage = 'independent payment on A and native relay to B';
    const winning = await submit(a,privateKey,onA);
    assert.deepEqual(winning.input,losing.input);
    assert.notEqual(winning.txid,losing.txid);
    await waitFor('native transaction propagation',async ()=> (await b.rpc('getrawmempool')).length);
    assert.deepEqual(await b.rpc('getrawmempool'),[winning.txid]);
    await balance(a,0,CREDIT);
    const [peer] = await b.rpc('getpeerinfo');
    const txBytes = peer.bytesrecv_per_msg.tx;
    assert.ok(txBytes > 0);

    stage = 'confirm the competing receipt on B';
    const blocks = await b.rpc('generatetoaddress',3,miner);
    await checkBlock(b,blocks[0],winning,parent);
    assert.notEqual(orphan,blocks[0]);
    await converge([a,b],blocks.at(-1));
    const longer = await snapshot(b,104);
    assert.ok(BigInt('0x'+longer.chainwork) > BigInt('0x'+shorter.chainwork));
    assert.deepEqual(await snapshot(c,102),shorter);
    await balance(a,CREDIT);
    await balance(c,CREDIT);

    stage = 'native reorganization on C';
    assert.equal(await c.rpc('setnetworkactive',true),true);
    await connections(b,2);
    await converge(nodes(),longer.tip);
    const joined = await audit(nodes(),winning,losing,orphan,longer);

    stage = 'C restart with wallet initially unloaded';
    assert.equal(await c.shutdown(),0);
    c = null;
    await connections(b,1);
    c = await leaf(restore);
    await waitFor('mempool replay',async ()=> (await c.rpc('getmempoolinfo')).loaded);
    assert.deepEqual(await c.rpc('listwallets'),[]);
    assert.deepEqual(await c.rpc('getrawmempool'),[]);
    await c.rpc('loadwallet','receipt');
    await connections(b,2);
    const restarted = await audit(nodes(),winning,losing,orphan,longer);
    assert.deepEqual(restarted,joined);

    stage = 'clean shutdown';
    for (const code of await Promise.all(nodes().map(n=>n.shutdown()))) assert.equal(code,0);
    a = b = c = null;
    return {
      result:'pass',completedUTC:new Date().toISOString(),node:process.version,
      daemonSHA256:createHash('sha256').update(readFileSync(binary)).digest('hex'),
      network:'native loopback regtest',processes:3,topology:'A -> B <- C',common,
      input:winning.input,feeSats:FEE,vsize:1412,witnessBytes:[3309,1952],
      losing:{txid:losing.txid,confirmedBy:'C',originalCreditSats,...shorter},
      winning:{txid:winning.txid,confirmedBy:'B',paymentBlock:blocks[0],txBytesReceivedByB:txBytes,...longer},
      joined,restarted,losingOutputAbsent:true,verifyChainLevel4:true,cleanShutdown:true,
    };
  } finally {
    await Promise.allSettled([a,b,c].filter(Boolean).map(node=>node.shutdown()));
    rmSync(root,{recursive:true,force:true});
  }
}

if (import.meta.main) {
  if (process.argv.length !== 3) {
    console.error('Usage: node core/check-conflict.mjs bin/qbitd-p2p');
    process.exitCode = 2;
  } else {
    try { console.log(JSON.stringify(await run(resolve(process.argv[2])),null,2)); }
    catch (err) {
      const line = err.stack?.match(/check-conflict\.mjs:(\d+):/);
      const code = Number.isInteger(err.code) ? ' RPC ' + err.code : '';
      console.error('Conflict check failed during '+stage+code+(line?' at line '+line[1]:''));
      process.exitCode = 1;
    }
  }
}
