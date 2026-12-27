// Disconnected lab. A wallet funds a disposable signing key, which pays a
// second encrypted wallet. Check what the wallet records restore in each
// load order when an unsaved mempool disappears with its daemon.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { keyPathScript, signPayment } from './keypath.mjs';
import { recoverPair } from './recover-pair.mjs';
import { start } from './test-core.mjs';

const COIN = 100_000_000;
const BRIDGE = 7 * COIN;
const CHILD_FEE = 2 * 1412;
const CREDIT = BRIDGE - CHILD_FEE;
const sats = value => Math.round(value * COIN);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
let stage = 'startup';

async function create(rpc,name,secret) {
  await rpc('createwallet',name,false,true,secret);
  const wallet = rpc.wallet(name);
  await wallet('walletpassphrase',secret,60);
  try { return await wallet('getnewqbitaddress'); }
  finally { await wallet('walletlock'); }
}

async function count(rpc,...expected) {
  await rpc('syncwithvalidationinterfacequeue');
  const pool = await rpc('getrawmempool');
  assert.deepEqual(pool.sort(),expected.sort());
  return pool.length;
}

// Reading the UTXO hash flushes chainstate. No mempool save is requested.
async function checkpoint(rpc,height) {
  const state = await rpc('gettxoutsetinfo','hash_serialized_3');
  assert.equal(state.height,height);
  assert.equal(state.bestblock,await rpc('getbestblockhash'));
  assert.match(state.hash_serialized_3,/^[0-9a-f]{64}$/);
  assert.equal(await rpc('verifychain',4,0),true);
  return {height,tip:state.bestblock,utxoHash:state.hash_serialized_3};
}

async function fund(rpc,miner) {
  const secret = randomBytes(32).toString('hex');
  const payer = await create(rpc,'sender',secret);
  const destination = await create(rpc,'receiver',randomBytes(32).toString('hex'));
  const recipient = await rpc('validateaddress',destination);
  assert.match(recipient.scriptPubKey,/^5220[0-9a-f]{64}$/);
  const [first] = await rpc('generatetoaddress',1,payer);
  const reward = (await rpc('getblock',first)).tx[0];
  await rpc('generatetoaddress',100,miner);
  const before = await checkpoint(rpc,101);
  const {privateKey} = generateKeyPairSync('ml-dsa-65');
  const scriptPubKey = keyPathScript(privateKey);
  const {address} = await rpc('decodescript',scriptPubKey.toString('hex'));
  const sender = rpc.wallet('sender');
  await sender('walletpassphrase',secret,60);
  let sent;
  try { sent = await sender('sendqbit',address,BRIDGE / COIN,2); }
  finally { await sender('walletlock'); }
  assert.ok(sent.sent && sent.inputs === 1);
  assert.equal(sats(sent.fee),sent.vsize * 2);
  const parent = sent.txid;
  const tx = await rpc('getrawtransaction',parent,true);
  assert.deepEqual([tx.vin[0].txid,tx.vin[0].vout],[reward,0]);
  const output = tx.vout.find(v=>v.scriptPubKey.hex === scriptPubKey.toString('hex'));
  assert.equal(sats(output.value),BRIDGE);
  const childHex = signPayment({
    inputs:[{txid:parent,vout:output.n,amountSats:BigInt(BRIDGE),scriptPubKey,privateKey}],
    outputs:[{scriptPubKey:Buffer.from(recipient.scriptPubKey,'hex'),amountSats:BigInt(CREDIT)}],
    feeSats:BigInt(CHILD_FEE),
  });
  const child = await rpc('sendrawtransaction',childHex);
  const change = sats(sent.change);
  assert.equal(change + sats(sent.fee) + CHILD_FEE + CREDIT,50 * COIN);
  // Retain only public IDs and byte digests. Any retry uses the bytes from
  // the recovered wallet record. Neither signed transaction is returned.
  return {before,reward,parent,child,vout:output.n,change,parentFee:sats(sent.fee),
    parentDigest:digest(Buffer.from(tx.hex,'hex')),childDigest:digest(Buffer.from(childHex,'hex'))};
}

async function walletRecord(rpc,name,txid,expectedDigest,confirmed=false) {
  const wallet = rpc.wallet(name);
  assert.equal((await wallet('getwalletinfo')).unlocked_until,0);
  const record = await wallet('gettransaction',txid);
  assert.equal(record.confirmations,confirmed?1:0);
  assert.deepEqual(record.walletconflicts,[]);
  assert.equal(digest(Buffer.from(record.hex,'hex')),expectedDigest);
  return record.hex;
}

async function credit(rpc,confirmed,pending) {
  const wallet = rpc.wallet('receiver');
  const q = await wallet('getqbitbalance');
  const {mine} = await wallet('getbalances');
  assert.equal(q.wallet_locked,true);
  assert.deepEqual([sats(q.spendable),sats(q.unconfirmed),q.immature],[confirmed,pending,0]);
  assert.deepEqual([sats(mine.trusted),sats(mine.untrusted_pending)],[confirmed,pending]);
}

async function inspect(rpc,pair,block) {
  const {parent,child,reward,vout,change,parentDigest,childDigest} = pair;
  const confirmed = !!block;
  const size = confirmed ? await count(rpc) : await count(rpc,parent,child);
  const parentHex = await walletRecord(rpc,'sender',parent,parentDigest,confirmed);
  const childHex = await walletRecord(rpc,'receiver',child,childDigest,confirmed);
  await assert.rejects(rpc.wallet('sender')('gettransaction',child),{code:-5});
  await assert.rejects(rpc.wallet('receiver')('gettransaction',parent),{code:-5});
  const args = confirmed ? [false,block] : [];
  assert.ok(await rpc('getrawtransaction',parent,...args) === parentHex);
  assert.ok(await rpc('getrawtransaction',child,...args) === childHex);
  if (confirmed) {
    assert.deepEqual((await rpc('getblock',block)).tx.slice(1),[parent,child]);
  } else {
    const p = await rpc('getmempoolentry',parent);
    const c = await rpc('getmempoolentry',child);
    assert.deepEqual(p.spentby,[child]);
    assert.deepEqual(c.depends,[parent]);
    assert.deepEqual([p.descendantcount,c.ancestorcount],[2,2]);
    assert.deepEqual([sats(p.fees.base),sats(c.fees.base)],[pair.parentFee,CHILD_FEE]);
    assert.equal(c.vsize*2,CHILD_FEE);
  }
  assert.equal(await rpc('gettxout',reward,0),null);
  assert.equal(await rpc('gettxout',parent,vout),null);
  const out = await rpc('gettxout',child,0);
  assert.equal(sats(out.value),CREDIT);
  assert.equal(out.confirmations,confirmed?1:0);
  assert.equal((await rpc('gettxout',child,0,false)) !== null,confirmed);
  const sender = await rpc.wallet('sender')('getqbitbalance');
  assert.deepEqual([sats(sender.spendable),sats(sender.unconfirmed)],confirmed?[change,0]:[0,change]);
  await credit(rpc,confirmed?CREDIT:0,confirmed?0:CREDIT);
  const receipts = (await rpc.wallet('receiver')('listtransactions','*',10)).filter(t=>t.category === 'receive');
  assert.equal(receipts.length,1);
  assert.deepEqual([receipts[0].txid,sats(receipts[0].amount),receipts[0].confirmations],
    [child,CREDIT,confirmed?1:0]);
  return size;
}

async function run(binary,useCLI) {
  const dir = mkdtempSync(join(tmpdir(),'qbit-pair-crash-'));
  const dump = join(dir,'regtest','mempool.dat');
  let node;
  async function interrupt(expected) {
    assert.equal(existsSync(dump),false);
    await node.killForTest();
    node = null;
    assert.equal(existsSync(dump),false);
    node = await start(binary,dir);
    const {rpc} = node;
    const deadline = Date.now()+30_000;
    while (!(await rpc('getmempoolinfo')).loaded) {
      assert.ok(Date.now() < deadline);
      await delay(100);
    }
    assert.deepEqual(await rpc('listwallets'),[]);
    await count(rpc);
    assert.deepEqual(await checkpoint(rpc,expected.height),expected);
    return rpc;
  }
  try {
    node = await start(binary,dir);
    const {address:miner} = await node.rpc('decodescript','0014'+randomBytes(20).toString('hex'));
    stage = 'dependent pending transactions';
    const pair = await fund(node.rpc,miner);
    const {parent,child,before,childDigest} = pair;
    const args = ['sender','receiver',parent,child];
    const confirm = {confirm:true};
    const initial = await inspect(node.rpc,pair);

    stage = 'receiver loaded before the parent';
    const one = await interrupt(before);
    for (const id of [parent,child]) await assert.rejects(one('getrawtransaction',id),{code:-5});
    await one('loadwallet','receiver');
    const receiverFirst = await count(one);
    await credit(one,0,0);
    const saved = await walletRecord(one,'receiver',child,childDigest);
    const [missing] = await one('testmempoolaccept',[saved]);
    assert.equal(missing.allowed,false);
    assert.equal(missing['reject-reason'],'missing-inputs');
    await assert.rejects(recoverPair(one,...args,confirm),/Could not verify/);

    stage = 'parent reaccepted and child explicitly retried';
    await one('loadwallet','sender');
    const senderSecond = await count(one,parent);
    const [ready] = await one('testmempoolaccept',[saved]);
    assert.equal(ready.allowed,true);
    assert.equal(ready.txid,child);
    const negativeCases = {
      reversedWallets:['receiver','sender',parent,child,confirm],
      reversedPayments:['sender','receiver',child,parent,confirm],
      unknownChild:['sender','receiver',parent,'0'.repeat(64),confirm],
      rawInput:[...args,{confirm:true,hex:saved}],
      nonBoolean:[...args,{confirm:1}],
    };
    for (const params of Object.values(negativeCases)) await assert.rejects(recoverPair(one,...params));
    await count(one,parent);
    let submissions = 0;
    const tracked = (method,...params)=>{
      if (method === 'sendrawtransaction') {
        assert.ok(params.length === 1 && params[0] === saved);
        ++submissions;
      }
      return one(method,...params);
    };
    tracked.wallet = one.wallet;
    // The CLI uses its own authenticated RPC connection. Count API writes
    // only when they actually pass through the in-process RPC wrapper.
    const command = confirm=>{
      const cli = fileURLToPath(new URL('./pair-cli.mjs',import.meta.url));
      const flags = confirm ? ['--confirm'] : [];
      return JSON.parse(execFileSync(process.execPath,[cli,'--datadir',dir,'--rpcport',String(node.port),
        ...flags,'recover',...args],{encoding:'utf8',timeout:45_000}));
    };
    stage = 'receiver-first read-only preview';
    const preview = await recoverPair(tracked,...args);
    assert.deepEqual(preview,{parentId:parent,childId:child,parentVout:pair.vout,
      recipientSats:CREDIT,parentFeeSats:pair.parentFee,childFeeSats:CHILD_FEE,
      alreadyPresent:false,submitted:false});
    if (useCLI) assert.deepEqual(command(false),preview);
    // Read-only fault injection around a real pending pair. Only the second
    // preflight changes, so each refusal also checks the confirmation path.
    const overrides = {
      peerAppeared:['getnetworkinfo',net=>({...net,networkactive:true})],
      inputSpent:['gettxout',()=>null],
      otherDescendant:['getmempoolentry',entry=>({...entry,spentby:['0'.repeat(64)]})],
      rejectedChild:['testmempoolaccept',()=>[{allowed:false}]],
    };
    for (const [op,change] of Object.values(overrides)) {
      let snapshots = 0;
      const altered = async (method,...params)=>{
        if (method === 'getnetworkinfo') ++snapshots;
        const row = await tracked(method,...params);
        return snapshots === 2 && method === op ? change(row) : row;
      };
      altered.wallet = one.wallet;
      await assert.rejects(recoverPair(altered,...args,confirm),/Could not verify/);
      assert.equal(snapshots,2);
    }
    assert.equal(submissions,0);
    await count(one,parent);
    stage = 'confirmed local recovery and idempotent retry';
    const submitted = useCLI ? command(true) : await recoverPair(tracked,...args,confirm);
    assert.deepEqual(submitted,{...preview,submitted:true});
    await count(one,parent,child);
    const duplicate = useCLI ? command(true) : await recoverPair(tracked,...args,confirm);
    assert.deepEqual(duplicate,{...preview,alreadyPresent:true});
    assert.equal(submissions,useCLI?0:1);
    const explicitRetry = await inspect(one,pair);

    stage = 'sender loaded before receiver';
    const two = await interrupt(before);
    await two('loadwallet','sender');
    const senderFirst = await count(two,parent);
    await two('loadwallet','receiver');
    const receiverSecond = await inspect(two,pair);
    assert.deepEqual(await recoverPair(two,...args,confirm),duplicate);

    stage = 'confirm in dependency order';
    const [block] = await two('generatetoaddress',1,miner);
    const confirmed = await inspect(two,pair,block);
    await assert.rejects(recoverPair(two,...args,confirm),/Could not verify/);
    const after = await checkpoint(two,102);
    assert.equal(after.tip,block);

    stage = 'restart with confirmed transactions';
    const three = await interrupt(after);
    await three('loadwallet','receiver');
    await three('loadwallet','sender');
    const restarted = await inspect(three,pair,block);
    assert.equal(await node.shutdown(),0);
    node = null;
    return {
      result:'pass',completedUTC:new Date().toISOString(),node:process.version,
      daemonSHA256:digest(readFileSync(binary)),network:'disconnected private regtest',
      signal:'SIGKILL',restarts:3,explicitMempoolSaves:0,dumpAbsentAtEachStop:true,
      flushedCheckpoints:[before,after],poolSizes:{initial,beforeWalletLoad:[0,0,0],
        receiverFirst,senderSecond,explicitRetry,senderFirst,receiverSecond,confirmed,restarted},
      receiverFirstRejectReason:missing['reject-reason'],replayedChildFromReceiverWallet:true,
      recovery:{interface:useCLI?'CLI':'API',previewReadOnly:true,submitted:submitted.submitted,
        trackedSubmissions:useCLI?null:submissions,duplicateSkipped:duplicate.alreadyPresent && !duplicate.submitted,
        rejected:['missingSender',...Object.keys(negativeCases),'confirmed'],
        simulatedSecondReadRefusals:Object.keys(overrides)},
      senderFirstRestoredPairWithoutExplicitRetry:true,lockedWalletRecordsMatched:true,
      parent,child,parentDigest:pair.parentDigest,childDigest,parentVout:pair.vout,
      parentSats:BRIDGE,changeSats:pair.change,parentFeeSats:pair.parentFee,
      childFeeSats:CHILD_FEE,recipientSats:CREDIT,confirmedOrder:[parent,child],
      singleReceipt:true,verifyChainLevel4:true,cleanShutdown:true,
    };
  } finally {
    try { if (node) await node.shutdown(); }
    finally { rmSync(dir,{recursive:true,force:true}); }
  }
}

if (import.meta.main) {
  const useCLI = process.argv.length===4 && process.argv[3]==='--cli';
  if (process.argv.length!==3 && !useCLI) {
    console.error('Usage: node core/check-pair-crash.mjs bin/qbitd-lab [--cli]');
    process.exitCode = 2;
  } else {
    try { console.log(JSON.stringify(await run(resolve(process.argv[2]),useCLI),null,2)); }
    catch (err) {
      const line = err.stack?.match(/check-pair-crash\.mjs:(\d+):/);
      const code = Number.isInteger(err.code) ? ' RPC ' + err.code : '';
      console.error('Pair recovery failed during '+stage+code+(line?' at line '+line[1]:''));
      process.exitCode = 1;
    }
  }
}
