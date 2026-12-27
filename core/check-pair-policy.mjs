// Compare two spending paths in separate fresh regtest directories under
// the same patched binary. No peers, raw transaction logs or persistent keys.
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { keyPathScript, signPayment } from './keypath.mjs';
import { start } from './test-core.mjs';

const COIN = 100_000_000, CREDIT = 7*COIN, REWARD = 50*COIN, RATE = 2;
const sats = x=>Math.round(x*COIN);
const checksum = binary=>createHash('sha256').update(readFileSync(binary)).digest('hex');
let stage = 'initialization';

async function signer(rpc,qbit) {
  if (qbit) {
    return {
      async key() {
        const {privateKey} = generateKeyPairSync('ml-dsa-65');
        const scriptPubKey = keyPathScript(privateKey);
        const {address} = await rpc('decodescript',scriptPubKey.toString('hex'));
        return {privateKey,scriptPubKey,address};
      },
      async sign(input,outputs,fee) {
        return signPayment({inputs:[input],outputs,feeSats:BigInt(fee)});
      },
      async lock() {},
    };
  }
  const password = randomBytes(32).toString('hex');
  await rpc('createwallet','taproot',false,false,password);
  const wallet = rpc.wallet('taproot');
  await wallet('walletpassphrase',password,120);
  return {
    async key() {
      const address = await wallet('getnewaddress','','bech32m');
      const {scriptPubKey} = await rpc('validateaddress',address);
      assert.match(scriptPubKey,/^5120[0-9a-f]{64}$/);
      return {address,scriptPubKey:Buffer.from(scriptPubKey,'hex')};
    },
    async sign({txid,vout,amountSats,scriptPubKey},outputs) {
      const unsigned = await rpc('createrawtransaction',[{txid,vout,sequence:0xfffffffd}],
        outputs.map(out=>({[out.address]:Number(out.amountSats)/COIN})),0,true);
      // The child spends an output Core has not yet seen in its mempool.
      const prev = {txid,vout,scriptPubKey:scriptPubKey.toString('hex'),amount:Number(amountSats)/COIN};
      const result = await wallet('signrawtransactionwithwallet',unsigned,[prev],'DEFAULT');
      assert.equal(result.complete,true);
      return result.hex;
    },
    async lock() {
      await wallet('walletlock');
      assert.equal((await wallet('getwalletinfo')).unlocked_until,0);
    },
  };
}

async function build(rpc,qbit) {
  const who = await signer(rpc,qbit);
  const source = await who.key(), bridge = await who.key(), change = await who.key(), recipient = await who.key();
  const {address:miner} = await rpc('decodescript','0014'+randomBytes(20).toString('hex'));
  const [block] = await rpc('generatetoaddress',1,source.address);
  const [reward] = (await rpc('getblock',block,2)).tx;
  assert.equal(sats(reward.vout[0].value),REWARD);
  assert.equal(reward.vout[0].scriptPubKey.hex,source.scriptPubKey.toString('hex'));
  await rpc('generatetoaddress',100,miner);
  await rpc('syncwithvalidationinterfacequeue');
  const [parentFee,childFee] = (qbit ? [1455,1412] : [154,111]).map(v=>v*RATE);
  const intermediate = CREDIT+childFee, remainder = REWARD-intermediate-parentFee;
  const output = (key,n)=>({address:key.address,scriptPubKey:key.scriptPubKey,amountSats:BigInt(n)});
  const p = await who.sign({...source,txid:reward.txid,vout:0,amountSats:BigInt(REWARD)},
    [output(bridge,intermediate),output(change,remainder)],parentFee);
  const parent = await rpc('decoderawtransaction',p);
  assert.equal(parent.vout[0].scriptPubKey.hex,bridge.scriptPubKey.toString('hex'));
  const c = await who.sign({...bridge,txid:parent.txid,vout:0,amountSats:BigInt(intermediate)},
    [output(recipient,CREDIT)],childFee);
  await who.lock();
  const child = await rpc('decoderawtransaction',c);
  assert.equal(child.vin[0].txid,parent.txid);
  assert.equal(child.vin[0].vout,0);
  assert.equal(child.vout[0].scriptPubKey.hex,recipient.scriptPubKey.toString('hex'));
  const pair = [parent,child], fees = [parentFee,childFee];
  for (const [i,tx] of pair.entries()) {
    assert.equal(tx.version,2);
    assert.equal(tx.vin.length,1);
    assert.equal(tx.vout.length,2-i);
    assert.equal(tx.vsize*RATE,fees[i]);
    assert.deepEqual(tx.vin[0].txinwitness.map(item=>item.length/2),qbit ? [3309,1952] : [64]);
  }
  return {pair,fees,raw:[p,c],miner,reward:reward.txid,remainder};
}

async function state(rpc,data,height) {
  const {pair:[parent,child],raw,reward,remainder} = data;
  const pending = height === 101;
  const ids = [parent.txid,child.txid];
  assert.equal(await rpc('getblockcount'),height);
  assert.deepEqual((await rpc('getrawmempool')).sort(),pending ? [...ids].sort() : []);
  if (pending) {
    assert.deepEqual((await rpc('getmempoolentry',parent.txid)).spentby,[child.txid]);
    assert.deepEqual((await rpc('getmempoolentry',child.txid)).depends,[parent.txid]);
  } else {
    const block = await rpc('getblock',await rpc('getbestblockhash'));
    assert.deepEqual(block.tx.slice(1),ids);
  }
  for (const [i,txid] of ids.entries()) {
    const args = pending ? [] : [await rpc('getbestblockhash')];
    assert.ok(await rpc('getrawtransaction',txid,false,...args) === raw[i]);
  }
  assert.equal(await rpc('gettxout',reward,0),null);
  assert.equal(await rpc('gettxout',parent.txid,0),null);
  const change = await rpc('gettxout',parent.txid,1);
  const output = await rpc('gettxout',child.txid,0);
  assert.equal(sats(change.value),remainder);
  assert.equal(sats(output.value),CREDIT);
  assert.equal(output.confirmations,pending ? 0 : 1);
  const utxos = await rpc('gettxoutsetinfo','hash_serialized_3');
  assert.equal(utxos.height,height);
  assert.match(utxos.hash_serialized_3,/^[0-9a-f]{64}$/);
  return {tip:utxos.bestblock,utxoHash:utxos.hash_serialized_3};
}

async function exercise(binary,qbit) {
  const kind = qbit ? 'ML-DSA-65' : 'P2TR';
  const dir = mkdtempSync(join(tmpdir(),'qbit-policy-'));
  let node;
  try {
    stage = kind+' startup';
    node = await start(binary,dir);
    const {rpc} = node;
    assert.equal(node.version,320100);
    assert.equal(await rpc('getblockcount'),0);
    stage = kind+' signing';
    const data = await build(rpc,qbit);
    const {raw:[parent,child],raw,pair,fees} = data;
    stage = kind+' child alone';
    assert.deepEqual(await rpc('getrawmempool'),[]);
    const [alone] = await rpc('testmempoolaccept',[child]);
    assert.equal(alone.allowed,false);
    assert.equal(alone['reject-reason'],'missing-inputs');
    stage = kind+' reverse order';
    const reverse = await rpc('testmempoolaccept',[child,parent]);
    assert.deepEqual(reverse.map(row=>row['package-error']),['package-not-sorted','package-not-sorted']);
    let reverseCode;
    await assert.rejects(rpc('submitpackage',[child,parent]),err=>{
      reverseCode = err.code;
      return Number.isInteger(err.code) && /package topology disallowed/.test(err.message);
    });
    assert.deepEqual(await rpc('getrawmempool'),[]);
    stage = kind+' parent first';
    const dry = await rpc('testmempoolaccept',raw);
    assert.deepEqual(dry.map(row=>row.allowed),[true,true]);
    assert.deepEqual(dry.map(row=>row.wtxid),pair.map(tx=>tx.hash));
    assert.deepEqual(dry.map(row=>sats(row.fees.base)),fees);
    assert.deepEqual(await rpc('getrawmempool'),[]);
    const accepted = await rpc('submitpackage',raw);
    assert.equal(accepted.package_msg,'success');
    for (const tx of pair) {
      const row = accepted['tx-results'][tx.hash];
      assert.equal(row.txid,tx.txid);
      assert.equal(row.error,undefined);
    }
    const before = await state(rpc,data,101);
    stage = kind+' ordered confirmation';
    const [hash] = await rpc('generatetoaddress',1,data.miner);
    const confirmed = await state(rpc,data,102);
    assert.equal(confirmed.tip,hash);
    stage = kind+' rollback';
    await rpc('invalidateblock',hash);
    assert.deepEqual(await state(rpc,data,101),before);
    stage = kind+' reconsideration';
    await rpc('reconsiderblock',hash);
    assert.deepEqual(await state(rpc,data,102),confirmed);
    assert.equal(await rpc('verifychain',4,0),true);
    const net = await rpc('getnetworkinfo');
    assert.equal(net.networkactive,false);
    assert.equal(net.connections,0);
    assert.equal(await node.shutdown(),0);
    node = undefined;
    return {kind,vsize:pair.map(tx=>tx.vsize),weight:pair.map(tx=>tx.weight),feesSats:fees,
      witnessItemBytes:pair[0].vin[0].txinwitness.map(item=>item.length/2),policy:{
        childAlone:alone['reject-reason'],reverseDryRun:reverse[0]['package-error'],
        reverseSubmissionCode:reverseCode,parentFirstAllowed:dry.map(row=>row.allowed),
        dryRunPoolEmpty:true,submitpackage:accepted.package_msg,orderedInBlock:true,
        heights:[101,102,101,102],poolSizes:[2,0,2,0],recipientSats:CREDIT,
        exactBytesRetained:true,tipAndUtxosRestored:true,verifyChainLevel4:true,
      }};
  } finally {
    try { if (node) await node.shutdown(); }
    finally { rmSync(dir,{recursive:true,force:true}); }
  }
}

async function run(binary) {
  const daemonSHA256 = checksum(binary);
  const taproot = await exercise(binary,false);
  const qbit = await exercise(binary,true);
  stage = 'policy comparison';
  assert.equal(checksum(binary),daemonSHA256);
  assert.deepEqual(taproot.policy,qbit.policy);
  return {result:'pass',completedUTC:new Date().toISOString(),node:process.version,coreVersion:320100,
    daemonSHA256,samePatchedBinary:true,independentUpstreamTest:false,freshRegtestChains:2,
    p2p:false,feeRateSatPerVbyte:RATE,comparison:{taproot,qbit},matchingPolicyOutcomes:true};
}

if (import.meta.main) {
  if (process.argv.length !== 3) {
    console.error('Usage: node core/check-pair-policy.mjs /path/to/qbitd-lab');
    process.exitCode = 2;
  } else {
    run(resolve(process.argv[2])).then(result=>console.log(JSON.stringify(result,null,2))).catch(err=>{
      const frame = err.stack?.match(/check-pair-policy\.mjs:(\d+):/);
      const code = Number.isInteger(err.code) ? ' RPC '+err.code : '';
      console.error('Pair policy check failed during '+stage+code+(frame ? ' at line '+frame[1] : ''));
      process.exitCode = 1;
    });
  }
}
