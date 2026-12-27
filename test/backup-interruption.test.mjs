import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {verifyInterruption} from '../lab/check-backup-interruption.mjs';

const report=JSON.parse(readFileSync(new URL('../evidence/v0.11-dev.4/interruption.json',import.meta.url)));

function reject(...mutations) {
  for (const mutate of mutations) {
    const altered=structuredClone(report);
    mutate(altered);
    assert.throws(()=>verifyInterruption(altered),assert.AssertionError);
  }
}

test('interrupted client recovery preserves the original binding and key cursor before any backup',()=>{
  verifyInterruption(report);
  reject(r=>{ r.clientSignal='SIGTERM'; },r=>{ r.lockedAtBarrier=false; },
    r=>{ r.backupCallsBeforeKill=1; },r=>{ r.reserveAfterKill++; },
    r=>{ r.reserveAfterBackup--; },r=>{ r.sameBindingRecovered=false; },
    r=>{ r.bindingSha256='invalid'; },r=>{ r.expectedSats--; });
});

test('an old valid backup cannot displace a current backup or overwrite a partial destination',()=>{
  reject(r=>{ r.incompletePreserved=false; },r=>{ r.completePreserved=false; },
    r=>{ r.first.requests++; },r=>{ r.first.reservations++; },
    r=>{ r.latest.requests++; },r=>{ r.latest.reservations--; },
    r=>{ r.currentInitially=false; },r=>{ r.priorStillValid=false; },
    r=>{ r.priorRejectedAsCurrent=false; },r=>{ r.latestCurrent=false; });
});

test('rehearsal checks the encrypted wallet against the actual assignment and full reservation book',()=>{
  reject(r=>{ r.wrongFingerprintRejected=false; },r=>{ r.damagedWalletRejected=false; },
    r=>{ r.swappedWalletRejected=false; },r=>{ r.wrongBookRejected=false; },
    r=>{ r.wrongAssignmentRejected=false; },r=>{ r.restoredAndUnlocked=false; },
    r=>{ r.relocked=false; });
});

test('interruption evidence requires exact public fields, isolation, integrity and cleanup',()=>{
  reject(r=>{ r.result='failed'; },r=>{ r.binarySha256='0'.repeat(64); },
    r=>{ r.node='v22.1.0'; },r=>{ r.extra='unexpected'; },
    r=>{ r.latest.extra='unexpected'; },r=>{ r.sourceUnchanged=false; },
    r=>{ r.temporaryRemoved=false; },r=>{ r.disconnected=false; },r=>{ r.cleanShutdown=false; });
});
