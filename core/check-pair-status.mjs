// Drive one disposable offline daemon from this test harness. The separate
// observer process must leave the active chain and mempool unchanged.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { keyPathScript, signPayment } from './keypath.mjs';
import { start } from './test-core.mjs';

const CLI = fileURLToPath(new URL('./pair-status.mjs',import.meta.url));
const sha = bytes=>createHash('sha256').update(bytes).digest('hex');
const COIN = 100_000_000n;
let stage = 'setup';

async function fixture(rpc) {
  const key = ()=>{
    const {privateKey} = generateKeyPairSync('ml-dsa-65');
    return {privateKey,scriptPubKey:keyPathScript(privateKey)};
  };
  const payer = key(), bridge = key(), change = key(), receiver = key();
  const {address} = await rpc('decodescript',payer.scriptPubKey.toString('hex'));
  const {address:miner} = await rpc('decodescript','0014'+randomBytes(20).toString('hex'));
  const [first] = await rpc('generatetoaddress',1,address);
  const [reward] = (await rpc('getblock',first,2)).tx;
  assert.equal(reward.vout[0].value,50);
  assert.equal(reward.vout[0].scriptPubKey.hex,payer.scriptPubKey.toString('hex'));
  await rpc('generatetoaddress',100,miner);
  const deadline = Date.now()+30_000;
  while (!(await rpc('getmempoolinfo')).loaded || (await rpc('getblockchaininfo')).initialblockdownload) {
    assert.ok(Date.now()<deadline);
    await delay(100);
  }
  const bridgeValue = 7n*COIN+2824n;
  const parent = signPayment({
    inputs:[{...payer,txid:reward.txid,vout:0,amountSats:50n*COIN}],
    outputs:[{scriptPubKey:bridge.scriptPubKey,amountSats:bridgeValue},
      {scriptPubKey:change.scriptPubKey,amountSats:50n*COIN-bridgeValue-2910n}],feeSats:2910n,
  });
  const parentId = (await rpc('decoderawtransaction',parent)).txid;
  const child = signPayment({
    inputs:[{...bridge,txid:parentId,vout:0,amountSats:bridgeValue}],
    outputs:[{scriptPubKey:receiver.scriptPubKey,amountSats:7n*COIN}],feeSats:2824n,
  });
  const childId = (await rpc('decoderawtransaction',child)).txid;
  return {miner,parent,child,ids:[parentId,childId],digests:[parent,child].map(raw=>sha(Buffer.from(raw,'hex')))};
}

async function snapshot(rpc) {
  const network = await rpc('getnetworkinfo');
  assert.equal(network.networkactive,false);
  assert.equal(network.connections,0);
  assert.deepEqual(await rpc('listwallets'),[]);
  const {height,bestblock,hash_serialized_3} = await rpc('gettxoutsetinfo','hash_serialized_3');
  assert.match(hash_serialized_3,/^[0-9a-f]{64}$/);
  assert.equal(bestblock,await rpc('getbestblockhash'));
  const {txids,mempool_sequence} = await rpc('getrawmempool',false,true);
  assert.ok(Number.isSafeInteger(mempool_sequence));
  const signed = [];
  for (const id of txids.sort()) signed.push(sha(Buffer.from(await rpc('getrawtransaction',id),'hex')));
  return {height,bestblock,hash_serialized_3,txids,mempool_sequence,signed};
}

async function exercise(binary,dir,node) {
  const {rpc} = node;
  assert.equal(node.version,320100);
  assert.equal(await rpc('getblockcount'),0);
  stage = 'disposable native pair';
  const {miner,parent,child,ids,digests} = await fixture(rpc);
  const events = [];
  const inspect = async (name,pool,state,{block,reverse=false}={})=>{
    stage = name;
    const before = await snapshot(rpc);
    assert.deepEqual(before.txids,pool.map(i=>ids[i]).sort());
    const args = [CLI,'--datadir',dir,'--rpcport',String(node.port)];
    if (block) args.push('--block',block);
    args.push(...(reverse ? [...ids].reverse() : ids));
    const result = spawnSync(process.execPath,args,{cwd:dir,encoding:'utf8',timeout:30_000,
      env:{...process.env,HOME:dir,XDG_CONFIG_HOME:dir,XDG_DATA_HOME:dir}});
    if (result.error) throw result.error;
    assert.deepEqual(await snapshot(rpc),before);
    const event = {name,height:before.height,poolSize:pool.length,state};
    if (state === 'refused') {
      assert.equal(result.status,1);
      assert.equal(result.stdout,'');
      assert.match(result.stderr,/^Pair status could not be verified\./);
    } else {
      assert.equal(result.status,0);
      assert.equal(result.stderr,'');
      const seen = block ? [true,true] : ids.map((_,i)=>pool.includes(i));
      const observed = JSON.parse(result.stdout);
      assert.deepEqual(observed,{state,ids,seen,...(seen.every(Boolean)?{digests}:{}),
        ...(block?{blockHash:block,height:before.height,confirmations:1}:{})});
      event.seen = seen;
    }
    events.push(event);
    return {tip:before.bestblock,utxos:before.hash_serialized_3};
  };

  const base = await inspect('empty',[],'unobserved');
  assert.equal(await rpc('sendrawtransaction',parent),ids[0]);
  await inspect('parent only',[0],'partial');
  const [first] = await rpc('generatetoaddress',1,miner);
  assert.equal(await rpc('sendrawtransaction',child),ids[1]);
  await inspect('child only after parent mined',[1],'partial');
  await inspect('incomplete block',[1],'refused',{block:first});
  await rpc('invalidateblock',first);
  assert.deepEqual(await inspect('pending pair',[0,1],'pending'),base);
  await inspect('reversed pending IDs',[0,1],'refused',{reverse:true});

  stage = 'mine together';
  const [block] = await rpc('generatetoaddress',1,miner);
  assert.deepEqual((await rpc('getblock',block)).tx.slice(1),ids);
  await inspect('mined pair without block selector',[],'unobserved');
  const confirmed = await inspect('mined pair',[],'confirmed',{block});
  await inspect('reversed confirmed IDs',[],'refused',{block,reverse:true});
  await rpc('invalidateblock',block);
  await inspect('stale block',[0,1],'refused',{block});
  assert.deepEqual(await inspect('restored pool',[0,1],'pending'),base);
  await rpc('reconsiderblock',block);
  assert.deepEqual(await inspect('reconsidered block',[],'confirmed',{block}),confirmed);

  stage = 'final verification';
  assert.equal(await rpc('getbestblockhash'),block);
  assert.equal(await rpc('getblockcount'),102);
  assert.equal((await rpc('gettxout',ids[1],0)).value,7);
  assert.equal(await rpc('verifychain',4,0),true);
  return {result:'pass',completedUTC:new Date().toISOString(),node:process.version,coreVersion:node.version,
    daemonSHA256:sha(readFileSync(binary)),observerSHA256:sha(readFileSync(CLI)),
    network:'disconnected private regtest',connections:0,loadedWallets:0,events,
    checks:events.length,observerPreservedTipAndUtxos:true,observerPreservedMempoolSequenceAndBytes:true,
    signedDigestsMatched:true,finalHeight:102,tipAndUtxosRestored:true,recipientSats:700000000,verifyChainLevel4:true};
}

async function run(binary) {
  const dir = mkdtempSync(join(tmpdir(),'qbit-status-'));
  let node;
  try {
    node = await start(binary,dir);
    return await exercise(binary,dir,node);
  } finally {
    try { if (node) assert.equal(await node.shutdown(),0); }
    finally { rmSync(dir,{recursive:true,force:true}); }
  }
}

if (import.meta.main) {
  if (process.argv.length !== 3) {
    console.error('Usage: node core/check-pair-status.mjs /path/to/qbitd-lab');
    process.exitCode = 2;
  } else {
    run(resolve(process.argv[2])).then(result=>console.log(JSON.stringify(result,null,2))).catch(error=>{
      const line = error.stack?.match(/check-pair-status\.mjs:(\d+):/)?.[1];
      const code = Number.isInteger(error.code) ? ' RPC '+error.code : '';
      console.error('Pair observer check failed during '+stage+code+(line?' at line '+line:''));
      process.exitCode = 1;
    });
  }
}
