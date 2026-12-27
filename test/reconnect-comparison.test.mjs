import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { compare, verifyControl } from '../lab/compare-reconnect.mjs';
import { verifyCrash, verifyPolicy } from '../lab/verify-pair-crash.mjs';
import { verifyPartition } from '../lab/verify-partition.mjs';

const read=name=>JSON.parse(readFileSync(new URL('../evidence/v0.9-dev.5/'+name+'.json',import.meta.url)));

test('comparison reports the original watch clocks and preserves missing host times',()=>{
  const rows=compare();
  assert.equal(rows.length,10);
  assert.deepEqual(rows.map(r=>r.source),['C','A','C','A','C','A','C','A','C','A']);
  for (const row of rows) {
    assert.equal(row.initial,'unobserved');
    assert.equal(row.relayRequested,true);
    assert.ok(row.parentMs<=row.childMs);
    if (row.name==='proc-taproot') assert.equal(row.totalMs,null);
    else {
      const e=read(row.name).events.find(e=>e.event==='watch '+row.source+' 45000');
      assert.equal(row.totalMs,e.hostSinceJoinMs);
      assert.deepEqual([row.parentMs,row.childMs],e.watch.firstMs);
    }
  }
});

test('Taproot results cannot substitute peers, shorten a passive window or double a credit',()=>{
  verifyControl(read('taproot'));
  for (const alter of [
    r=>r.binarySha256='0'.repeat(64),r=>r.trials[1].source='C',
    r=>r.trials[0].dump=true,r=>r.trials[0].signal='SIGTERM',
    r=>r.trials[0].passive.elapsedMs=14999,r=>r.trials[1].passive.largestGapMs=3100,
    r=>r.trials[0].passive.firstMs=[null,45],r=>r.trials[1].explicitRelay=false,
    r=>r.trials[0].afterRelay.firstMs=[200,100],r=>r.trials[0].restored.reverse(),
    r=>r.final.receipts=2,r=>r.final.utxos[0]=r.utxo101,
  ]) {
    const r=read('taproot');
    alter(r);
    assert.throws(()=>verifyControl(r),assert.AssertionError);
  }
});

test('fresh fork, loopback, recovery and historical policy controls still agree',()=>{
  const ids=[...verifyPartition(read('fork-proc'),false),...verifyPartition(read('fork-vm'),true)];
  assert.equal(new Set(ids).size,ids.length);
  verifyCrash(read('crash'),'API');
  verifyPolicy(read('policy'));
  const storage=read('storage');
  assert.deepEqual(storage,{plaintextWalletRejected:true,reserveBatch:16,issuedBeforeBackup:17,
    storedEncryptedSlots:32,missingPoolRefused:true,damagedReserveBlockedUnlock:true,
    intactBackupUnlocked:true,uniqueAddresses:18});
  const guard=read('loopback');
  assert.equal(guard.daemonSHA256,read('vm-wait').daemon_sha256);
  assert.deepEqual([guard.result,guard.cleanShutdown,guard.filesUnchanged],['pass',true,true]);
  for (const protocol of ['rpc','p2p'])
    assert.deepEqual(guard.sockets[protocol],{source:'closed',destination:'no listener'});
});
