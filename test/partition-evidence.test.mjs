import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { verifyArchive, verifyConflict, verifyPartition, verifyWalletRollback } from '../lab/verify-partition.mjs';

const fixture = name => JSON.parse(readFileSync(new URL('../evidence/v0.9-dev.2/'+name+'-a.json',import.meta.url)));
test('partition archive contains independent runs with consistent payment and ledger histories',verifyArchive);

for (const [name,mutate] of [
  ['missing guest shutdown',r=>r.events.pop()],
  ['unrecognized source',r=>delete r.source_sha256['core/reannounce.mjs']],
  ['duplicate guest identity',r=>r.events[1].boot=r.events[0].boot],
  ['missing relay hop',r=>r.events.find(e=>e.id==='B' && e.event==='pending').txSentBytes=0],
  ['new signed bytes after rollback',r=>r.events.find(e=>e.event==='audit 103').signedDigest='0'.repeat(64)],
  ['credit retained during rollback',r=>r.events.find(e=>e.event==='audit 103').creditedOnChain=true],
  ['double credit',r=>r.events.find(e=>e.id==='C' && e.event==='audit 104').wallet.spendableSats*=2],
]) {
  test('partition verifier rejects '+name,()=>{
    const r = fixture('vm');
    mutate(r);
    assert.throws(()=>verifyPartition(r,true),assert.AssertionError);
  });
}
test('conflict verifier rejects a losing payment recovered on restart',()=>{
  const r = fixture('conflict');
  r.restarted.losingSats = r.losing.originalCreditSats;
  assert.throws(()=>verifyConflict(r),assert.AssertionError);
});
test('wallet comparison rejects a false parity claim or a changed fee',()=>{
  const path = new URL('../evidence/v0.9-dev.2/wallet-rollback.json',import.meta.url);
  for (const change of [
    r=>r.independentUpstream=true,
    r=>r.taproot.feeSats-=2,
    r=>r.qbit.checkpoints[2].trustedSats=700_000_000,
  ]) {
    const r = JSON.parse(readFileSync(path));
    change(r);
    assert.throws(()=>verifyWalletRollback(r),assert.AssertionError);
  }
});
