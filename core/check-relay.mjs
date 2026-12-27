// Exercise batch validation against two independent, disconnected native nodes.
// This deliberately bypasses the transport to isolate paging and fork choice.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { start } from './test-core.mjs';
import { GENESIS, MAX_BLOCKS, applyBatch, blockBatch, locatorFor, verifyLab } from './private-relay.mjs';
import { relayRpc } from './relay-cli.mjs';

const LOCAL = 140;
const REMOTE = 150;
const PARTIAL = 137;
let stage = 'startup';

async function connect(dir,node) {
  const rpc = relayRpc(dir,node.port);
  await verifyLab(rpc);
  await assert.rejects(rpc('listwallets'),/Disallowed relay RPC/);
  return rpc;
}

async function mine(rpc, height) {
  assert.equal(await rpc('getblockcount'),0);
  const {address} = await rpc('decodescript','0014'+randomBytes(20).toString('hex'));
  const hashes = await rpc('generatetoaddress',height,address);
  assert.equal(hashes.length,height);
  return [GENESIS,...hashes];
}

async function chain(rpc) {
  const {blocks,bestblockhash,chainwork} = await rpc('getblockchaininfo');
  return {height:blocks,tip:bestblockhash,work:BigInt('0x'+chainwork)};
}

async function verify(rpc, expected) {
  assert.deepEqual(await chain(rpc),expected);
  assert.equal(await rpc('verifychain',4,0),true);
  const state = await rpc('gettxoutsetinfo','hash_serialized_3');
  assert.equal(state.bestblock,expected.tip);
  assert.equal(state.height,expected.height);
  assert.match(state.hash_serialized_3,/^[0-9a-f]{64}$/);
  return state.hash_serialized_3;
}

// The active chain is longer throughout this reverse-direction pull. A fresh
// locator after restart has no cursor for the partially stored side branch.
async function storeSideBranch(receiver,source,replaying) {
  let cursor;
  const pages = [];
  const height = replaying ? LOCAL : PARTIAL;
  for (const anchor of [0,MAX_BLOCKS]) {
    const locator = await locatorFor(receiver,cursor);
    const page = await blockBatch(source,locator);
    assert.equal(page.anchorHeight,anchor);
    assert.equal(page.tipHeight,height);
    assert.equal(page.blocks.length,Math.min(MAX_BLOCKS,height-anchor));
    const result = await applyBatch(receiver,locator,page);
    const duplicate = replaying ? Math.min(MAX_BLOCKS,PARTIAL-anchor) : 0;
    assert.equal(result.duplicate,duplicate);
    assert.equal(result.accepted,0);
    assert.equal(result.staged,page.blocks.length-duplicate);
    cursor = result.cursor;
    assert.equal(cursor,anchor === 0 ? await source('getblockhash',MAX_BLOCKS) : undefined);
    pages.push({anchor,duplicate,staged:result.staged,
      responseJsonBytes:Buffer.byteLength(JSON.stringify(page))});
  }
  const tips = await receiver('getchaintips');
  const last = await source('getblockhash',height);
  assert.ok(tips.some(t=>t.hash === last && t.height === height && t.status === 'valid-headers'));
  return pages;
}

async function run(binary) {
  const dir = mkdtempSync(join(tmpdir(),'qbit-fork-'));
  let local,remote;
  try {
    const receiver = mkdtempSync(join(dir,'receiver-'));
    local = await start(binary,receiver);
    const source = mkdtempSync(join(dir,'source-'));
    remote = await start(binary,source);
    const a = await connect(receiver,local);
    const initialSource = await connect(source,remote);
    stage = 'independent branches';
    assert.ok(MAX_BLOCKS < PARTIAL && PARTIAL < LOCAL && LOCAL < REMOTE && REMOTE <= 2 * MAX_BLOCKS);
    const left = await mine(local.rpc,PARTIAL);
    const right = await mine(remote.rpc,REMOTE);
    assert.notEqual(left[1],right[1]);
    const target = await chain(initialSource);
    const expected = await verify(remote.rpc,target);

    stage = 'store shorter side branch';
    const initial = await storeSideBranch(initialSource,a,false);
    assert.deepEqual(await chain(initialSource),target);
    assert.equal(await remote.shutdown(),0);
    remote = null;
    stage = 'restart with no cursor and replay an interior page';
    const {address} = await local.rpc('decodescript','0014'+randomBytes(20).toString('hex'));
    left.push(...await local.rpc('generatetoaddress',LOCAL-PARTIAL,address));
    remote = await start(binary,source);
    const b = await connect(source,remote);
    const replay = await storeSideBranch(b,a,true);
    assert.equal(await verify(remote.rpc,target),expected);
    const old = await chain(a);
    assert.equal(old.tip,left[LOCAL]);
    assert.equal(target.tip,right[REMOTE]);
    assert.ok(old.work < target.work);

    let submitted = 0, deferred = 0;
    // Observe the native result at equal work and immediately after overtaking.
    async function observe(method,...args) {
      const result = await a(method,...args);
      if (method === 'submitblock') {
        ++submitted;
        if (result === 'inconclusive') ++deferred;
        if (submitted === LOCAL) {
          stage = 'equal work';
          assert.equal(BigInt('0x'+(await a('getblockheader',right[LOCAL])).chainwork),old.work);
          assert.deepEqual(await chain(a),old);
        } else if (submitted === LOCAL + 1) {
          stage = 'higher work';
          const next = await chain(a);
          assert.equal(next.tip,right[LOCAL + 1]);
          assert.ok(next.work > old.work);
        }
      }
      return result;
    }

    const pages = [];
    let cursor;
    for (const [anchor,count] of [[0,MAX_BLOCKS],[MAX_BLOCKS,REMOTE-MAX_BLOCKS],[REMOTE,0]]) {
      stage = 'page from height '+anchor;
      const locator = await locatorFor(a,cursor);
      assert.equal(locator[0],cursor ?? (anchor === 0 ? old.tip : target.tip));
      const data = await blockBatch(b,locator);
      assert.equal(data.anchorHeight,anchor);
      assert.equal(data.anchor,right[anchor]);
      assert.equal(data.tip,target.tip);
      assert.equal(data.tipHeight,REMOTE);
      assert.equal(data.blocks.length,count);
      const before = submitted, priorDeferred = deferred;
      const result = await applyBatch(observe,locator,data);
      assert.equal(submitted-before,count);
      assert.equal(result.duplicate,0);
      assert.equal(result.staged,deferred-priorDeferred);
      assert.equal(result.accepted,count-result.staged);
      cursor = result.cursor;
      assert.equal(cursor,anchor === 0 ? right[MAX_BLOCKS] : undefined);
      const active = await chain(a);
      assert.deepEqual(active,anchor === 0 ? old : target);
      if (cursor) {
        const side = await a('getblockheader',cursor);
        assert.equal(side.confirmations,-1);
        assert.ok(BigInt('0x'+side.chainwork) < old.work);
        assert.equal(await a('getblock',cursor,0),data.blocks.at(-1));
      }
      pages.push({anchor,blocks:count,staged:result.staged,accepted:result.accepted,
        responseJsonBytes:Buffer.byteLength(JSON.stringify(data)),
        activeHeight:active.height});
    }
    assert.equal(submitted,REMOTE);
    assert.equal(deferred,LOCAL);
    stage = 'reorganized ledger';
    assert.equal((await a('getblockheader',old.tip)).confirmations,-1);
    assert.equal(await verify(local.rpc,target),expected);
    assert.equal(await remote.shutdown(),0);
    remote = null;
    assert.equal(await local.shutdown(),0);
    local = null;
    stage = 'receiver restart';
    local = await start(binary,receiver);
    assert.deepEqual(await chain(await connect(receiver,local)),target);
    assert.equal(await verify(local.rpc,target),expected);
    assert.equal(await local.shutdown(),0);
    local = null;
    return {
      network:'private regtest',transport:'direct batch API',rpc:'relay CLI loopback',processes:2,
      listWalletsRpcDenied:true,
      reversePull:{storedHeight:PARTIAL,initial,replayAfterRestart:replay,tipRetained:true},
      forkHeight:0,initialHeight:LOCAL,sourceHeight:REMOTE,pages,submitted,deferred,
      initialWork:old.work.toString(),sourceWork:target.work.toString(),
      equalWorkRetained:true,activatedAt:LOCAL+1,utxoHashMatched:true,
      receiverRestarted:true,verifyChainLevel4:true,
    };
  } finally {
    await Promise.allSettled([local?.shutdown(),remote?.shutdown()]);
    rmSync(dir,{recursive:true,force:true});
  }
}

if (import.meta.main) {
  if (process.argv.length !== 3) {
    console.error('Usage: node core/check-relay.mjs /path/to/qbitd-lab');
    process.exitCode = 2;
  } else {
    try {
      console.log(JSON.stringify(await run(resolve(process.argv[2]))));
    } catch (error) {
      const code = Number.isInteger(error.code) ? ' RPC code ' + error.code : '';
      const line = error.stack?.match(/(check-relay|private-relay|relay-cli)\.mjs:(\d+):\d+/);
      console.error('Fork check failed during ' + stage + code + (line ? ' at '+line[1]+':'+line[2] : ''));
      process.exitCode = 1;
    }
  }
}
