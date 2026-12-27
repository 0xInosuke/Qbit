// The receiver compares the private descriptor inventory inside the guest.
// Validate its public projection before replaying the backup and P2P checks.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { verifyBackupSet } from './verify-backup-set.mjs';

const bytes=path=>readFileSync(new URL('../'+path,import.meta.url));
const digest=path=>createHash('sha256').update(bytes(path)).digest('hex');
const read=path=>JSON.parse(bytes(path));
const added=['lab/freshness.py','lab/freshness-guest.mjs','wallet/pool-state.mjs'];
const checkpoints=['backup','audit 101','audit 102','restore','audit 103','audit 104'];

export function verifyFreshMesh(run,vm) {
  const hashes={...run.source_sha256};
  for (const path of added) {
    assert.equal(hashes[path],digest(path),'Source mismatch for '+path);
    delete hashes[path];
  }
  assert.ok(Array.isArray(run.events));
  const seen=[];
  const events=run.events.map(row=>{
    const observed=row.id==='C' && checkpoints.includes(row.event);
    assert.equal(Object.hasOwn(row,'poolState'),observed);
    if (!observed) return row;
    seen.push(row.event);
    const {poolState,...event}=row;
    assert.deepEqual(poolState,{size:16,reserve:14,sameInventory:true,sameReserve:true});
    return event;
  });
  assert.deepEqual(seen,checkpoints);
  return verifyBackupSet({...run,events,source_sha256:hashes},vm);
}

export function verifyArchive() {
  if (existsSync(new URL('../bin/qbitd-p2p',import.meta.url))) {
    assert.equal(digest('bin/qbitd-p2p'),read('evidence/v0.9/guard.json').daemonSHA256);
  }
  const ids=['proc','vm'].flatMap(mode=>
    verifyFreshMesh(read('evidence/v0.11-dev.5/'+mode+'.json'),mode==='vm'));
  assert.equal(new Set(ids).size,ids.length,'Expected independent payment and request identities');
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified a stable receiver pool across backup, restore and reorganization in two isolated trials.');
}
