// Replay the complete two-request experiment after checking the additional
// source digests and six observations of the private backup on C.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { verifyRequests } from './verify-requests.mjs';

const bytes=path=>readFileSync(new URL('../'+path,import.meta.url));
const digest=path=>createHash('sha256').update(bytes(path)).digest('hex');
const read=path=>JSON.parse(bytes(path));
const added=['lab/backup-set.py','lab/backup-set-guest.mjs','wallet/backup-set.mjs','wallet/request-backup.mjs'];
const checkpoints=['backup','audit 101','audit 102','restore','audit 103','audit 104'];

export function verifyBackupSet(run,vm) {
  const hashes={...run.source_sha256};
  for (const path of added) {
    assert.equal(hashes[path],digest(path),'Source mismatch for '+path);
    delete hashes[path];
  }
  assert.ok(Array.isArray(run.events));
  const seen=[];
  let recovered=false;
  const events=run.events.map(row=>{
    const observed=row.id==='C' && checkpoints.includes(row.event);
    assert.equal(Object.hasOwn(row,'backupSet'),observed);
    if (!observed) return row;
    seen.push(row.event);
    const {backupSet,...event}=row;
    if (row.event==='restore') recovered=true;
    assert.equal(row.restored,recovered);
    assert.equal(row.walletLocked,true);
    assert.equal(row.wallet?.walletLocked,true);
    assert.equal(row.requests?.length,2);
    // A field-by-field whitelist keeps the fingerprint, private filenames and
    // manifest out of the report. Verify the original book was retired before
    // the first observation of the restored wallet, even at the same height.
    assert.deepEqual(backupSet,{
      requestCount:2,reservationCount:2,sourceVerified:true,book:recovered?'recovered':'original',
      ...(row.event==='backup'?{wrongFingerprintRejected:true}:{}),
      ...(row.event==='restore'?{originalBookDetached:true,wrongCopyRejected:true,
        destinationStayedEmpty:true,independentCopy:true}:{}),
    });
    return event;
  });
  assert.deepEqual(seen,checkpoints);
  return verifyRequests({...run,events,source_sha256:hashes},vm);
}

export function verifyArchive() {
  if (existsSync(new URL('../bin/qbitd-p2p',import.meta.url))) {
    assert.equal(digest('bin/qbitd-p2p'),read('evidence/v0.9/guard.json').daemonSHA256);
  }
  const ids=['proc','vm'].flatMap(mode=>
    verifyBackupSet(read('evidence/v0.11-dev.4/'+mode+'.json'),mode==='vm'));
  assert.equal(new Set(ids).size,ids.length,'Expected independent payment and request identities');
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified two independent fresh-directory wallet and reservation restores across reorganizations.');
}
