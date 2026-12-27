import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyArchive, verifyFreshMesh } from '../lab/verify-freshness.mjs';

function report(mode,version='v0.11-dev.5') {
  return JSON.parse(readFileSync(new URL('../evidence/'+version+'/'+mode+'.json',import.meta.url)));
}

function reject(mode,changes) {
  const original=report(mode);
  for (const change of changes) {
    const run=structuredClone(original);
    const row=(event,node='C')=>run.events.find(r=>r.id===node && r.event===event);
    change(row,run);
    assert.throws(()=>verifyFreshMesh(run,mode==='vm'),assert.AssertionError);
  }
}

test('two live trials kept the locked receiver pool stable through restore and reorganization',verifyArchive);

test('a historical backup report or an unverified pool reader cannot prove freshness',()=>{
  for (const mode of ['proc','vm']) {
    assert.throws(()=>verifyFreshMesh(report(mode,'v0.11-dev.4'),mode==='vm'),assert.AssertionError);
    reject(mode,[
      (_,run)=>{ delete run.source_sha256['lab/freshness.py']; },
      (_,run)=>{ run.source_sha256['lab/freshness-guest.mjs']='1'.repeat(64); },
      (_,run)=>{ run.source_sha256['wallet/pool-state.mjs']='2'.repeat(64); },
      (_,run)=>{ delete run.source_sha256['lab/backup-set-guest.mjs']; },
      (_,run)=>{ run.source_sha256.unexpected='3'.repeat(64); },
    ]);
  }
});

test('all six receiver checkpoints require matching inventory and reserve counts',()=>{
  for (const event of ['backup','audit 101','audit 102','restore','audit 103','audit 104']) {
    reject('proc',[
      row=>{ delete row(event).poolState; },
      row=>{ row(event).poolState.sameInventory=false; },
      row=>{ row(event).poolState.sameReserve=1; },
      row=>{ row(event).poolState.size+=16; },
      row=>{ row(event).poolState.reserve--; },
    ]);
  }
});

test('pool observations exclude descriptor digests and unrelated nodes or events',()=>{
  reject('vm',[
    row=>{ row('backup').poolState.digest='0'.repeat(64); },
    row=>{ row('restore').poolState.addresses=[]; },
    row=>{ row('ready').poolState=row('backup').poolState; },
    row=>{ row('halt').poolState=row('audit 104').poolState; },
    row=>{ row('audit 102','B').poolState=row('audit 102').poolState; },
    row=>{ row('audit 103','A').poolState=row('audit 103').poolState; },
  ]);
});

test('inventory agreement cannot replace payment, backup, reorg and shutdown checks',()=>{
  reject('vm',[
    row=>{ row('backup').backupSet.wrongFingerprintRejected=false; },
    row=>{ row('audit 101').txReceivedBytes=0; },
    row=>{ row('restore').backupSet.independentCopy=false; },
    row=>{ row('restore').restored=false; },
    row=>{ row('restore').wallet.walletLocked=false; },
    row=>{ row('audit 103').wallet.receive.status='confirmed'; },
    row=>{ row('audit 104').untouched.status='confirmed'; },
    row=>{ row('audit 104','B').utxoHash='4'.repeat(64); },
    (_,run)=>{ run.all_guests_powered_off=false; },
  ]);
});
