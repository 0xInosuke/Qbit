import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { verifyCrash,verifyCrashes,verifyPolicy } from '../lab/verify-pair-crash.mjs';

test('offline evidence binds unsaved pool recovery to two distinct payment pairs',verifyCrashes);

test('offline evidence rejects a saved pool, duplicate relay, premature recovery or duplicate receipt',()=>{
  const path = new URL('../evidence/v0.9-dev.3/crash-a.json',import.meta.url);
  for (const change of [
    r=>r.dumpAbsentAtEachStop=false,
    r=>r.poolSizes.senderSecond=2,
    r=>r.poolSizes.receiverSecond=1,
    r=>r.poolSizes.beforeWalletLoad[1]=1,
    r=>r.poolSizes.restarted=2,
    r=>r.recovery.trackedSubmissions=2,
    r=>r.recovery.previewReadOnly=false,
    r=>r.recovery.interface='CLI',
    r=>r.recovery.duplicateSkipped=false,
    r=>r.confirmedOrder.reverse(),
    r=>r.recipientSats*=2,
    r=>r.singleReceipt=false,
    r=>r.childDigest=r.parentDigest,
    r=>r.flushedCheckpoints.pop(),
  ]) {
    const record = JSON.parse(readFileSync(path));
    change(record);
    assert.throws(()=>verifyCrash(record,'API'),assert.AssertionError);
  }
});

test('policy comparison checks fees, rollback and the same-binary test boundary',()=>{
  const path = new URL('../evidence/v0.9-dev.3/policy.json',import.meta.url);
  verifyPolicy(JSON.parse(readFileSync(path)));
  for (const change of [
    r=>r.independentUpstreamTest=true,
    r=>r.comparison.taproot.feesSats[0]+=2,
    r=>r.comparison.qbit.policy.poolSizes[2]=1,
    r=>r.comparison.qbit.policy.reverseSubmissionCode=0,
    r=>r.comparison.taproot.policy.orderedInBlock=false,
  ]) {
    const r = JSON.parse(readFileSync(path));
    change(r);
    assert.throws(()=>verifyPolicy(r),assert.AssertionError);
  }
});
