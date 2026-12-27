import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyArchive, verifyBackupSet } from '../lab/verify-backup-set.mjs';

function report(mode,version='v0.11-dev.4') {
  return JSON.parse(readFileSync(new URL('../evidence/'+version+'/'+mode+'.json',import.meta.url)));
}

function reject(mode,changes) {
  const original=report(mode);
  for (const change of changes) {
    const run=structuredClone(original);
    const row=(event,node='C')=>run.events.find(r=>r.event===event && r.id===node);
    change(row,run);
    assert.throws(()=>verifyBackupSet(run,mode==='vm'),assert.AssertionError);
  }
}

test('two equal requests survive independent wallet and reservation copies in each topology',verifyArchive);

test('a wallet-only restore or a report with changed dependencies cannot prove set recovery',()=>{
  for (const mode of ['proc','vm']) {
    assert.throws(()=>verifyBackupSet(report(mode,'v0.11-dev.3'),mode==='vm'),assert.AssertionError);
  }
  reject('vm',[
    (_row,r)=>{ delete r.source_sha256['wallet/backup-set.mjs']; },
    (_row,r)=>{ r.source_sha256['wallet/request-backup.mjs']='0'.repeat(64); },
    (_row,r)=>{ delete r.source_sha256['lab/backup-set.py']; },
    (_row,r)=>{ delete r.source_sha256['lab/backup-set-guest.mjs']; },
    (_row,r)=>{ delete r.source_sha256['lab/requests.py']; },
    (_row,r)=>{ r.source_sha256['wallet/reservations.mjs']='a'.repeat(64); },
    (_row,r)=>{ r.source_sha256.unexpected='b'.repeat(64); },
    (_row,r)=>{ r.daemon_sha256='c'.repeat(64); },
  ]);
});

test('the private set must be verified before payment with both requests and a locked wallet',()=>{
  reject('proc',[
    row=>{ row('backup').backupSet.wrongFingerprintRejected=false; },
    row=>{ row('backup').backupSet.book='recovered'; },
    row=>{ row('backup').backupSet.requestCount--; },
    row=>{ row('backup').backupSet.reservationCount++; },
    row=>{ row('backup').walletLocked=false; },
    row=>{ row('backup').backupCreated=false; },
    row=>{ row('backup').backupSet.fingerprint='unexpected'; },
    row=>{ row('ready').backupSet=row('backup').backupSet; },
    row=>{ row('audit 102','B').backupSet=row('audit 102').backupSet; },
    row=>{ delete row('audit 102').backupSet; },
  ]);
});

test('recovery requires a new private destination and leaves the pinned source intact',()=>{
  reject('vm',[
    row=>{ row('restore').backupSet.originalBookDetached=false; },
    row=>{ row('restore').backupSet.wrongCopyRejected=false; },
    row=>{ row('restore').backupSet.destinationStayedEmpty=false; },
    row=>{ row('restore').backupSet.independentCopy=false; },
    row=>{ row('restore').backupSet.sourceVerified=false; },
    row=>{ row('restore').backupSet.book='original'; },
    row=>{ row('restore').backupUnchanged=false; },
    row=>{ row('restore').previousDaemonStopped=false; },
    row=>{ row('restore').wallet.walletLocked=false; },
    row=>{ row('restore').requests[1].id=row('restore').requests[0].id; },
    row=>{ row('restore').untouched.status='pending'; },
  ]);
});

test('fork recovery still requires the recovered book, relay evidence and independent ledger checks',()=>{
  reject('vm',[
    row=>{ row('audit 103').backupSet.book='original'; },
    row=>{ row('audit 103').backupSet.sourceVerified=false; },
    row=>{ row('audit 104').backupSet.reservationCount=1; },
    row=>{ row('audit 104').requests[0].expectedSats--; },
    row=>{ row('audit 104').untouched.confirmedSats++; },
    row=>{ row('audit 103','B').index.address=row('ready').requests[1].address; },
    row=>{ row('audit 104','B').utxoHash='d'.repeat(64); },
    row=>{ row('audit 101').txReceivedBytes=0; },
    row=>{ row('ready').boot=row('ready','B').boot; },
    row=>{ row('restore').channels=[]; },
    (_row,r)=>{ r.all_guests_powered_off=false; },
  ]);
});
