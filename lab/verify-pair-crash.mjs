// Offline checks on two wallet crash histories and the package policy comparison.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

const file = name=>new URL('../'+name,import.meta.url);
const read = path=>JSON.parse(readFileSync(file(path)));
const daemon = read('evidence/v0.8/stability.json').daemon_sha256;
const hex = /^[a-f0-9]{64}$/;

export function verifyCrash(r,mode) {
  assert.ok(['API','CLI'].includes(mode));
  assert.equal(r.result,'pass');
  assert.match(r.node,/^v24\./);
  assert.ok(Number.isFinite(Date.parse(r.completedUTC)));
  assert.equal(r.daemonSHA256,daemon);
  assert.equal(r.network,'disconnected private regtest');
  assert.equal(r.signal,'SIGKILL');
  assert.deepEqual([r.restarts,r.explicitMempoolSaves,r.dumpAbsentAtEachStop],[3,0,true]);
  assert.deepEqual(r.flushedCheckpoints.map(e=>e.height),[101,102]);
  assert.deepEqual(r.poolSizes,{
    initial:2,beforeWalletLoad:[0,0,0],receiverFirst:0,senderSecond:1,explicitRetry:2,
    senderFirst:1,receiverSecond:2,confirmed:0,restarted:0,
  });
  assert.equal(r.receiverFirstRejectReason,'missing-inputs');
  assert.deepEqual(r.recovery,{
    interface:mode,previewReadOnly:true,submitted:true,trackedSubmissions:mode==='API'?1:null,duplicateSkipped:true,
    rejected:['missingSender','reversedWallets','reversedPayments','unknownChild','rawInput','nonBoolean','confirmed'],
    simulatedSecondReadRefusals:['peerAppeared','inputSpent','otherDescendant','rejectedChild'],
  });
  for (const field of ['replayedChildFromReceiverWallet','senderFirstRestoredPairWithoutExplicitRetry',
    'lockedWalletRecordsMatched','singleReceipt','verifyChainLevel4','cleanShutdown']) {
    assert.equal(r[field],true,field);
  }
  assert.deepEqual([r.parentVout,r.parentSats,r.parentFeeSats,r.childFeeSats],[0,700_000_000,2910,2824]);
  assert.equal(r.changeSats,5_000_000_000-r.parentSats-r.parentFeeSats);
  assert.equal(r.recipientSats,r.parentSats-r.childFeeSats);
  assert.deepEqual(r.confirmedOrder,[r.parent,r.child]);
  const all = [r.parent,r.child,r.parentDigest,r.childDigest,
    ...r.flushedCheckpoints.flatMap(c=>[c.tip,c.utxoHash])];
  for (const value of all) assert.match(value,hex);
  assert.equal(new Set(all).size,all.length);
  return all;
}

export function verifyPolicy(report) {
  assert.equal(report.result,'pass');
  assert.match(report.node,/^v24\./);
  assert.ok(Number.isFinite(Date.parse(report.completedUTC)));
  assert.equal(report.daemonSHA256,daemon);
  assert.deepEqual([report.coreVersion,report.samePatchedBinary,report.independentUpstreamTest,
    report.freshRegtestChains,report.p2p,report.feeRateSatPerVbyte,report.matchingPolicyOutcomes],
    [320100,true,false,2,false,2,true]);
  const {taproot,qbit} = report.comparison;
  for (const [item,kind,weight,witness] of [
    [taproot,'P2TR',[616,444],[64]], [qbit,'ML-DSA-65',[5818,5646],[3309,1952]],
  ]) {
    assert.deepEqual([item.kind,item.weight,item.witnessItemBytes],[kind,weight,witness]);
    assert.deepEqual(item.vsize,weight.map(w=>Math.ceil(w/4)));
    assert.deepEqual(item.feesSats,item.vsize.map(v=>v*report.feeRateSatPerVbyte));
    assert.deepEqual(item.policy,{
      childAlone:'missing-inputs',reverseDryRun:'package-not-sorted',reverseSubmissionCode:-25,
      parentFirstAllowed:[true,true],dryRunPoolEmpty:true,submitpackage:'success',orderedInBlock:true,
      heights:[101,102,101,102],poolSizes:[2,0,2,0],recipientSats:700_000_000,
      exactBytesRetained:true,tipAndUtxosRestored:true,verifyChainLevel4:true,
    });
  }
}

export function verifyCrashes() {
  const binary = file('bin/qbitd-lab');
  if (existsSync(binary)) {
    assert.equal(createHash('sha256').update(readFileSync(binary)).digest('hex'),daemon);
  }
  const values = ['a','b'].flatMap(s=>verifyCrash(read('evidence/v0.9-dev.3/crash-'+s+'.json'),
    s==='a'?'API':'CLI'));
  assert.equal(new Set(values).size,values.length);
}
if (import.meta.main) {
  verifyCrashes();
  verifyPolicy(read('evidence/v0.9-dev.3/policy.json'));
  console.log('Verified two offline wallet recovery histories, six daemon restarts and package policy.');
}
