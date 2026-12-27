// Same-binary comparison on independent, disconnected lab chains. The
// reference spend uses Core's native Taproot wallet in the patched daemon.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { start } from './test-core.mjs';

const COIN = 100_000_000, AMOUNT = 7, RATE = 2;
const sats = amount => Math.round(amount * COIN);
const digest = buf => createHash('sha256').update(buf).digest('hex');
let stage = 'startup';

async function create(rpc,name,qbit) {
  const key = randomBytes(32).toString('hex');
  await rpc('createwallet',name,false,qbit,key);
  const wallet = rpc.wallet(name);
  async function unlock(method,...args) {
    await wallet('walletpassphrase',key,60);
    try { return await wallet(method,...args); }
    finally { await wallet('walletlock'); }
  }
  const address = qbit ? await unlock('getnewqbitaddress') : await unlock('getnewaddress','','bech32m');
  const {scriptPubKey} = await rpc('validateaddress',address);
  assert.match(scriptPubKey,qbit ? /^5220[0-9a-f]{64}$/ : /^5120[0-9a-f]{64}$/);
  return {wallet,address,unlock,scriptPubKey};
}

async function run(binary,qbit) {
  const kind = qbit ? 'ML-DSA-65' : 'P2TR';
  const dir = mkdtempSync(join(tmpdir(),'qbit-wallet-rollback-'));
  let node;
  try {
    stage = kind+' wallet creation';
    node = await start(binary,dir);
    const {rpc} = node;
    const from = await create(rpc,'payer',qbit);
    const to = await create(rpc,'recipient',qbit);
    const {address:miner} = await rpc('decodescript','0014'+randomBytes(20).toString('hex'));
    stage = kind+' single reward';
    const [first] = await rpc('generatetoaddress',1,from.address);
    const reward = (await rpc('getblock',first)).tx[0];
    const parent = (await rpc('generatetoaddress',100,miner)).at(-1);
    const funding = await rpc('gettxout',reward,0);
    assert.equal(funding.scriptPubKey.hex,from.scriptPubKey);
    assert.equal(funding.value,50);
    assert.equal(funding.confirmations,101);
    assert.deepEqual(await rpc('getrawmempool'),[]);
    stage = kind+' payment';
    const txid = qbit
      ? (await from.unlock('sendqbit',to.address,AMOUNT,RATE)).txid
      : await from.unlock('sendtoaddress',to.address,AMOUNT,null,null,false,true,null,'unset',null,RATE);
    const raw = await rpc('getrawtransaction',txid);
    const tx = await rpc('decoderawtransaction',raw);
    assert.equal(tx.txid,txid);
    assert.equal(tx.vin.length,1);
    assert.equal(tx.vout.length,2);
    const [input] = tx.vin;
    assert.deepEqual([input.txid,input.vout],[reward,0]);
    const witnessBytes = input.txinwitness.map(item=>item.length/2);
    assert.deepEqual(witnessBytes,qbit ? [3309,1952] : [64]);
    for (const out of tx.vout) assert.match(out.scriptPubKey.hex,qbit ? /^5220[0-9a-f]{64}$/ : /^5120[0-9a-f]{64}$/);
    const payment = tx.vout.find(o=>o.scriptPubKey.hex === to.scriptPubKey);
    assert.equal(payment.value,AMOUNT);
    const feeSats = sats(funding.value)-tx.vout.reduce((sum,o)=>sum+sats(o.value),0);
    // sendtoaddress estimates maximum signed size. The actual default
    // Taproot key-path signature can occupy one fewer byte than estimated.
    assert.ok(feeSats >= RATE*tx.vsize && feeSats <= RATE*(tx.vsize+(qbit?0:1)));
    assert.equal(sats(-(await from.wallet('gettransaction',txid)).fee),feeSats);
    const checkpoints = [];
    let block;
    async function inspect(step,confirmed) {
      stage = kind+' '+step;
      await rpc('syncwithvalidationinterfacequeue');
      const tip = confirmed ? block : parent;
      const depth = confirmed ? 1 : 0;
      assert.equal(await rpc('getbestblockhash'),tip);
      const height = await rpc('getblockcount');
      assert.equal(height,101+depth);
      const pool = await rpc('getrawmempool');
      assert.deepEqual(pool,confirmed ? [] : [txid]);
      if (confirmed) {
        const mined = await rpc('getblock',block);
        assert.deepEqual(mined.tx.slice(1),[txid]);
        assert.equal(mined.previousblockhash,parent);
        assert.ok(await rpc('getrawtransaction',txid,false,block) === raw);
      } else {
        assert.ok(await rpc('getrawtransaction',txid) === raw);
        const entry = await rpc('getmempoolentry',txid);
        assert.equal(entry.vsize,tx.vsize);
        assert.equal(sats(entry.fees.base),feeSats);
      }
      const onChain = await rpc('gettxout',txid,payment.n,false);
      const projected = await rpc('gettxout',txid,payment.n,true);
      assert.equal(onChain !== null,confirmed);
      assert.equal(projected.value,AMOUNT);
      assert.equal(projected.confirmations,depth);
      assert.equal((await rpc('gettxout',reward,0,false)) === null,confirmed);
      assert.equal(await rpc('gettxout',reward,0,true),null);
      const receipt = await to.wallet('gettransaction',txid);
      assert.equal(receipt.confirmations,depth);
      assert.ok(receipt.hex === raw);
      assert.equal(receipt.amount,AMOUNT);
      assert.deepEqual(receipt.walletconflicts,[]);
      const credits = (await to.wallet('listtransactions','*',10)).filter(t=>t.category==='receive');
      assert.equal(credits.length,1);
      assert.deepEqual([credits[0].txid,credits[0].amount,credits[0].confirmations],[txid,AMOUNT,depth]);
      const confirmedOutputs = await to.wallet('listunspent',1);
      assert.equal(confirmedOutputs.length,depth);
      if (confirmed) assert.equal(confirmedOutputs[0].txid,txid);
      const {mine} = await to.wallet('getbalances');
      assert.equal(mine.immature,0);
      assert.equal(mine.trusted,confirmed ? AMOUNT : 0);
      assert.equal(mine.untrusted_pending,confirmed ? 0 : AMOUNT);
      if (qbit) {
        const credit = await to.wallet('getqbitbalance');
        assert.deepEqual([credit.spendable,credit.unconfirmed],[mine.trusted,mine.untrusted_pending]);
      }
      for (const {wallet} of [from,to]) assert.equal((await wallet('getwalletinfo')).unlocked_until,0);
      assert.equal(await rpc('verifychain',4,0),true);
      checkpoints.push({step,height,mempoolSize:pool.length,confirmations:depth,
        trustedSats:sats(mine.trusted),untrustedPendingSats:sats(mine.untrusted_pending),
        confirmedOutputs:confirmedOutputs.length,receiptCount:credits.length});
    }
    await inspect('pending',false);
    [block] = await rpc('generatetoaddress',1,miner);
    await inspect('confirmed',true);
    await rpc('invalidateblock',block);
    await inspect('invalidated',false);
    await rpc('reconsiderblock',block);
    await inspect('reconsidered',true);
    const network = await rpc('getnetworkinfo');
    assert.equal(network.networkactive,false);
    assert.equal(network.connections,0);
    assert.equal(await node.shutdown(),0);
    node = null;
    return {kind,txid,block,signedDigest:digest(Buffer.from(raw,'hex')),witnessBytes,
      vsize:tx.vsize,weight:tx.weight,feeSats,excessOverRequestedRateSats:feeSats-RATE*tx.vsize,checkpoints};
  } finally {
    try { if (node) await node.shutdown(); }
    finally { rmSync(dir,{recursive:true,force:true}); }
  }
}

async function compare(binary) {
  const daemonSHA256 = digest(readFileSync(binary));
  const taproot = await run(binary,false);
  const qbit = await run(binary,true);
  stage = 'same-binary comparison';
  assert.equal(digest(readFileSync(binary)),daemonSHA256);
  assert.notEqual(taproot.txid,qbit.txid);
  assert.notEqual(taproot.block,qbit.block);
  assert.deepEqual(taproot.checkpoints,qbit.checkpoints);
  return {result:'pass',completedUTC:new Date().toISOString(),node:process.version,daemonSHA256,
    network:'disconnected private regtest',samePatchedBinary:true,independentUpstream:false,
    separateDataDirectories:true,amountSats:AMOUNT*COIN,requestedFeeRateSatPerVb:RATE,
    taproot,qbit,matchedReceiverStates:true,sameSignedBytesWithinEachRun:true,
    verifyChainLevel4:true,cleanShutdown:true};
}

if (import.meta.main) {
  if (process.argv.length !== 3) {
    console.error('Usage: node core/check-wallet-rollback.mjs bin/qbitd-lab');
    process.exitCode = 2;
  } else {
    try { console.log(JSON.stringify(await compare(resolve(process.argv[2])),null,2)); }
    catch (err) {
      const line = err.stack?.match(/check-wallet-rollback\.mjs:(\d+):/);
      const code = Number.isInteger(err.code) ? ' RPC ' + err.code : '';
      console.error('Wallet comparison failed during '+stage+code+(line?' at line '+line[1]:''));
      process.exitCode = 1;
    }
  }
}
