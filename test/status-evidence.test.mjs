import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { verifyCrash, verifyPolicy } from '../lab/verify-pair-crash.mjs';

const bytes = path=>readFileSync(new URL('../'+path,import.meta.url));
const report = name=>JSON.parse(bytes('evidence/v0.9-dev.4/'+name+'.json'));

test('the recorded pair queries distinguish pool visibility from block confirmation',()=>{
  const r = report('status');
  assert.equal(r.result,'pass');
  assert.equal(r.observerSHA256,createHash('sha256').update(bytes('core/pair-status.mjs')).digest('hex'));
  assert.equal(r.daemonSHA256,JSON.parse(bytes('evidence/v0.8/stability.json')).daemon_sha256);
  assert.equal(r.network,'disconnected private regtest');
  assert.deepEqual([r.coreVersion,r.connections,r.loadedWallets,r.checks],[320100,0,0,12]);
  assert.deepEqual(r.events.map(e=>[e.name,e.height,e.poolSize,e.state,e.seen]),[
    ['empty',101,0,'unobserved',[false,false]],
    ['parent only',101,1,'partial',[true,false]],
    ['child only after parent mined',102,1,'partial',[false,true]],
    ['incomplete block',102,1,'refused',undefined],
    ['pending pair',101,2,'pending',[true,true]],
    ['reversed pending IDs',101,2,'refused',undefined],
    ['mined pair without block selector',102,0,'unobserved',[false,false]],
    ['mined pair',102,0,'confirmed',[true,true]],
    ['reversed confirmed IDs',102,0,'refused',undefined],
    ['stale block',101,2,'refused',undefined],
    ['restored pool',101,2,'pending',[true,true]],
    ['reconsidered block',102,0,'confirmed',[true,true]],
  ]);
  for (const field of ['observerPreservedTipAndUtxos','observerPreservedMempoolSequenceAndBytes',
    'signedDigestsMatched','tipAndUtxosRestored','verifyChainLevel4']) assert.equal(r[field],true);
  assert.deepEqual([r.finalHeight,r.recipientSats],[102,700_000_000]);
});

test('the offline wallet and policy checks remain reproducible alongside the peer trials',()=>{
  const values = ['API','CLI'].flatMap(mode=>verifyCrash(report('crash-'+mode.toLowerCase()),mode));
  assert.equal(new Set(values).size,values.length);
  verifyPolicy(report('policy'));
});
