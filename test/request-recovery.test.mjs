import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {verifyRecovery} from '../lab/check-request-recovery.mjs';

const read=name=>JSON.parse(readFileSync(new URL('../evidence/'+name+'.json',import.meta.url)));
const archive=read('v0.11-dev.3/recovery');

function reject(...changes) {
  for (const change of changes) {
    const report=structuredClone(archive);
    change(report);
    assert.throws(()=>verifyRecovery(report),assert.AssertionError);
  }
}

test('request recovery report requires two distinct bindings through restart, restore and payment',()=>{
  assert.equal(archive.binarySha256,read('v0.8/stability').daemon_sha256);
  verifyRecovery(archive);
  reject(r=>{ r.issued[0]=r.issued[1]; },r=>{ r.restarted.pop(); },
    r=>{ r.restored[1]=r.restored[0]; },r=>{ r.afterPayment.reverse(); },
    r=>{ r.abruptRestart=false; },r=>{ r.renamedRestore=false; },
    r=>{ r.encryptedBackupsUnchanged=false; },r=>{ r.twoDistinctAddresses=false; },
    r=>{ r.twoDistinctIds=false; });
});

test('request recovery evidence rejects duplicate issuance and incorrect or stale payment attribution',()=>{
  reject(r=>{ r.unpaidCollisionRefused=false; },r=>{ r.noCollisionBackup=false; },
    r=>{ r.foreignRefused=false; },r=>{ r.wrongAmountRefused=false; },
    r=>{ r.staleLegacyRefused=false; },r=>{ r.oldCursorUnchanged=false; },r=>{ r.nativeCollisionProved=false; },
    r=>{ r.staleAddressCleared=false; },r=>{ r.labelRecovered=false; },
    r=>{ r.observations[1].pending++; },r=>{ r.observations[2].outputs++; },
    r=>{ r.observations[3].height++; },r=>{ r.observations[4]=r.observations[2]; },
    r=>{ r.observations.pop(); });
});

test('request recovery evidence requires local isolation, a clean shutdown and exact public fields',()=>{
  reject(r=>{ r.result='failed'; },r=>{ r.binarySha256='invalid'; },
    r=>{ r.receiverLocked=false; },r=>{ r.disconnected=false; },
    r=>{ r.level4=false; },r=>{ r.cleanShutdown=false; },
    r=>{ r.observations[0].extra='unexpected'; },r=>{ r.extra='unexpected'; });
});

test('only the reservation directory and encrypted backup travel to the fresh chain',()=>{
  reject(r=>{ r.missingBookListRefused=false; },r=>{ r.missingBookViewRefused=false; },
    r=>{ r.reservedLabelRefused=false; },r=>{ r.copiedBookRecovered=false; },
    r=>{ r.freshRestore.pop(); },r=>{ r.freshHistoryEmpty=false; },
    r=>{ r.observations[5]=r.observations[2]; });
});
