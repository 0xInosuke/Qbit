// Crash before any mempool save. Keep a wallet-owned payment and an unrelated
// offline-signed payment in the same pool to distinguish their recovery paths.
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { keyPathScript, signPayment } from './keypath.mjs';
import { start } from './test-core.mjs';

const COIN = 100_000_000;
const PRICE = 825_000_001;
const OFFLINE_FEE = 3_000;
const REWARD = 50 * COIN;
let stage = 'startup';

async function walletAddress(rpc,name,passphrase) {
  await rpc('createwallet',name,false,true,passphrase);
  const wallet = rpc.wallet(name);
  await wallet('walletpassphrase',passphrase,120);
  try {
    const address = await wallet('getnewqbitaddress');
    assert.match(address,/^qbcrt1z/);
    return address;
  } finally {
    await wallet('walletlock');
  }
}

async function pool(rpc,...ids) {
  await rpc('syncwithvalidationinterfacequeue');
  const pending = await rpc('getrawmempool');
  assert.deepEqual(pending.sort(),ids.sort());
  return pending.length;
}

// Only the test process retains these signed bytes across the daemon crash.
// Neither the input nor the output belongs to either loaded wallet.
async function externalPayment(rpc,miner) {
  const {privateKey} = generateKeyPairSync('ml-dsa-65');
  const scriptPubKey = keyPathScript(privateKey);
  const destination = keyPathScript(generateKeyPairSync('ml-dsa-65').publicKey);
  const {address} = await rpc('decodescript',scriptPubKey.toString('hex'));
  const [block] = await rpc('generatetoaddress',1,address);
  const reward = (await rpc('getblock',block,2)).tx[0];
  assert.equal(reward.vout[0].value,50);
  assert.equal(reward.vout[0].scriptPubKey.hex,scriptPubKey.toString('hex'));
  await rpc('generatetoaddress',100,miner);
  const hex = signPayment({
    inputs:[{txid:reward.txid,vout:0,amountSats:BigInt(REWARD),scriptPubKey,privateKey}],
    outputs:[{scriptPubKey:destination,amountSats:BigInt(REWARD-OFFLINE_FEE)}],
    feeSats:BigInt(OFFLINE_FEE),
  });
  return {hex,txid:(await rpc('decoderawtransaction',hex)).txid,input:reward.txid};
}

async function balances(rpc,txid,externalId,change,confirmed) {
  for (const [name,amount] of [['sender',change],['receiver',PRICE]]) {
    const wallet = rpc.wallet(name);
    const balance = await wallet('getqbitbalance');
    assert.equal(balance.wallet_locked,true);
    assert.equal(balance.spendable,confirmed ? amount / COIN : 0);
    assert.equal(balance.unconfirmed,confirmed ? 0 : amount / COIN);
    assert.equal(balance.immature,0);
    assert.equal(balance.locked,0);
    assert.equal((await wallet('gettransaction',txid)).confirmations,confirmed ? 1 : 0);
    await assert.rejects(wallet('gettransaction',externalId),{code:-5});
  }
}

async function emptyStartup(rpc,checkpoint) {
  const deadline = Date.now()+30_000;
  while (!(await rpc('getmempoolinfo')).loaded) {
    assert.ok(Date.now() < deadline,'Mempool load timed out');
    await sleep(100);
  }
  assert.deepEqual(await rpc('listwallets'),[]);
  const count = await pool(rpc);
  const state = await rpc('gettxoutsetinfo','hash_serialized_3');
  assert.equal(state.height,checkpoint.height);
  assert.equal(state.bestblock,checkpoint.bestblock);
  assert.match(state.hash_serialized_3,/^[0-9a-f]{64}$/);
  assert.equal(state.hash_serialized_3,checkpoint.hash_serialized_3);
  assert.equal(await rpc('verifychain',4,0),true);
  return count;
}

async function run(binary) {
  const dir = mkdtempSync(join(tmpdir(),'qbit-unsaved-'));
  const dump = join(dir,'regtest','mempool.dat');
  let node;
  try {
    node = await start(binary,dir);
    const {rpc} = node;
    assert.equal(await rpc('getblockcount'),0);
    stage = 'two independent rewards';
    const password = randomBytes(32).toString('hex');
    const source = await walletAddress(rpc,'sender',password);
    const target = await walletAddress(rpc,'receiver',randomBytes(32).toString('hex'));
    const {address:miner} = await rpc('decodescript','0014'+randomBytes(20).toString('hex'));
    await rpc('generatetoaddress',1,source);
    const external = await externalPayment(rpc,miner);
    const externalId = external.txid;
    await pool(rpc);
    // Flush the ledger before submitting either transaction. The test makes
    // no claim about losing power or recovering unflushed chainstate.
    const state = await rpc('gettxoutsetinfo','hash_serialized_3');
    assert.equal(state.height,102);

    stage = 'two unsaved payments';
    const sender = rpc.wallet('sender');
    await sender('walletpassphrase',password,120);
    const payment = await sender('sendqbit',target,PRICE/COIN,2);
    await sender('walletlock');
    assert.equal(payment.sent,true);
    assert.equal(payment.inputs,1);
    const {txid} = payment;
    const fee = payment.vsize*2;
    const change = REWARD-PRICE-fee;
    assert.equal(payment.fee,fee/COIN);
    assert.equal(payment.change,change/COIN);
    const signed = await rpc('getrawtransaction',txid);
    assert.equal(await rpc('sendrawtransaction',external.hex),externalId);
    const beforeCrash = await pool(rpc,txid,externalId);
    await balances(rpc,txid,externalId,change,false);
    assert.equal(existsSync(dump),false);
    await node.killForTest();
    node = null;
    assert.equal(existsSync(dump),false);

    stage = 'restart before loading wallets';
    node = await start(binary,dir);
    const second = node.rpc;
    const beforeWalletLoad = await emptyStartup(second,state);
    for (const id of [txid,externalId]) await assert.rejects(second('getrawtransaction',id),{code:-5});
    stage = 'locked sender wallet reacceptance';
    await second('loadwallet','sender');
    const senderLoaded = await pool(second,txid);
    assert.equal((await second.wallet('sender')('getqbitbalance')).wallet_locked,true);
    const recovered = await second.wallet('sender')('gettransaction',txid);
    assert.equal(recovered.hex,signed);
    assert.equal(await second('getrawtransaction',txid),signed);
    await second('loadwallet','receiver');
    const bothLoaded = await pool(second,txid);
    await balances(second,txid,externalId,change,false);

    stage = 'external transaction replay';
    assert.equal((await second('gettxout',external.input,0,true)).value,50);
    const [preview] = await second('testmempoolaccept',[external.hex]);
    assert.equal(preview.txid,externalId);
    assert.equal(preview.allowed,true);
    await pool(second,txid);
    assert.equal(await second('sendrawtransaction',external.hex),externalId);
    const externalResubmitted = await pool(second,txid,externalId);
    assert.equal(await second('gettxout',external.input,0,true),null);

    stage = 'single confirmation and second restart';
    const [hash] = await second('generatetoaddress',1,miner);
    assert.deepEqual((await second('getblock',hash)).tx.slice(1).sort(),[txid,externalId].sort());
    const afterConfirmation = await pool(second);
    await balances(second,txid,externalId,change,true);
    const confirmed = await second('gettxoutsetinfo','hash_serialized_3');
    assert.equal(confirmed.height,103);
    assert.equal(confirmed.bestblock,hash);
    await node.killForTest();
    node = null;
    assert.equal(existsSync(dump),false);
    node = await start(binary,dir);
    const last = node.rpc;
    const afterRestart = await emptyStartup(last,confirmed);
    await last('loadwallet','sender');
    await last('loadwallet','receiver');
    await pool(last);
    await balances(last,txid,externalId,change,true);
    assert.equal(await last('getrawtransaction',txid,false,hash),signed);
    assert.equal(await last('getrawtransaction',externalId,false,hash),external.hex);
    assert.equal((await last('gettxout',externalId,0)).value,(REWARD-OFFLINE_FEE)/COIN);
    assert.equal(await node.shutdown(),0);
    node = null;
    return {
      network:'private regtest',signal:'SIGKILL',restarts:2,explicitMempoolSaves:0,
      dumpAbsentAtBothInterruptions:true,checkpointHeights:[state.height,confirmed.height],
      poolSizes:{beforeCrash,beforeWalletLoad,senderLoaded,bothLoaded,externalResubmitted,confirmed:afterConfirmation,afterRestart},
      lockedSenderReacceptedIdenticalBytes:true,externalAbsentFromBothWallets:true,
      externalResubmittedFromTestProcess:true,confirmedBothExactlyOnce:true,
      walletPaymentSats:PRICE,walletChangeSats:change,walletFeeSats:fee,externalFeeSats:OFFLINE_FEE,
      tipsAndUtxoHashesMatched:true,verifyChainLevel4BothRestarts:true,
    };
  } finally {
    try { if (node) await node.shutdown(); }
    finally { rmSync(dir,{recursive:true,force:true}); }
  }
}

if (import.meta.main) {
  if (process.argv.length !== 3) {
    console.error('Usage: node core/check-unsaved.mjs /path/to/qbitd-lab');
    process.exitCode = 2;
  } else {
    try {
      console.log(JSON.stringify(await run(resolve(process.argv[2])),null,2));
    } catch (error) {
      // Never expose raw transaction records, RPC diagnostics or credentials.
      const code = Number.isInteger(error.code) ? ' RPC code ' + error.code : '';
      const line = error.stack?.match(/check-unsaved\.mjs:(\d+):\d+/)?.[1];
      console.error('Unsaved payment check failed during '+stage+code+(line ? ' at line '+line : ''));
      process.exitCode = 1;
    }
  }
}
