// Compare two independent disconnected exercises with the same payment schedule.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read=path=>JSON.parse(readFileSync(new URL('../evidence/'+path+'.json',import.meta.url)));
const http=read('v0.10-dev.1/http');
const page=read('v0.10-dev.1/browser');

test('offline HTTP trial matched the guarded binary and used only explorer reads',()=>{
  assert.equal(http.result,'pass');
  assert.equal(http.binarySha256,read('v0.8/stability').daemon_sha256);
  assert.deepEqual(http.methods,['getblock','getblockchaininfo','getblockhash','getmempoolinfo',
    'getnetworkinfo','getpeerinfo','getrawmempool','getrawtransaction','help']);
  for (const key of ['cleanShutdown','level4','unchangedPoolAndTip','staleMarked']) assert.equal(http[key],true);
  assert.deepEqual(http.automatic,{initialHeight:101,minedAt:102,seconds:3});
});

test('browser and HTTP trials agree on a single 7 QBIT payment through rollback and reconfirmation',()=>{
  assert.equal(page.result,'pass');
  assert.equal(page.scriptErrors,0);
  assert.deepEqual(page.search,['height','hash','txid','address','missing']);
  assert.ok(page.pauseHeldMs>3000 && page.resumedAt===102);
  for (const key of ['secondPage','staleWarning','oldHashMissing']) assert.equal(page[key],true);
  const ids=[http.txid,http.signedDigest,...http.events.map(e=>e.tip)];
  for (const value of ids) assert.match(value,/^[0-9a-f]{64}$/);
  assert.equal(new Set(ids).size,6);
  assert.equal(http.events.length,4);
  for (const [i,row] of http.events.entries()) {
    const paid=i%2===1;
    assert.deepEqual(row,{height:101+i,tip:row.tip,confirmations:+paid,txBlock:paid?row.tip:null,
      balanceSats:paid?700000000:0,pendingSats:paid?0:700000000,txCount:1,orphanAbsent:i<2?null:true});
  }
  assert.deepEqual(page.observations,http.events.slice(1).map(e=>[e.height,e.balanceSats/1e8,e.pendingSats/1e8]));
});
