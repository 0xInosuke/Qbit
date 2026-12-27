// Only mutate in-memory copies. The two archived runs stay byte-for-byte intact.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyArchive, verifyExplorer } from '../lab/verify-explorer.mjs';

const read = name=>JSON.parse(readFileSync(new URL('../evidence/v0.10-dev.1/'+name+'.json',import.meta.url)));

test('native explorer observations match both independent three-node runs',verifyArchive);

test('a stale, duplicated or incorrectly credited transaction cannot pass replay',()=>{
  const run = read('proc');
  for (const change of [
    observations=>{ observations[0].pendingSats=0; },
    observations=>{ observations[1].blockHash=null; },
    observations=>{ observations[2].removedHash=observations[2].replacement; },
    observations=>{ observations[2].replacement=observations[1].tip; },
    observations=>{ observations[2].balanceSats=700_000_000; },
    observations=>{ observations[2].stale=true; },
    observations=>{ observations[3].replacement=observations[3].tip; },
    observations=>{ observations[3].receipts++; },
    observations=>{ observations[3].confirmations++; },
    observations=>{ observations[3].feeSats++; },
  ]) {
    const copy = structuredClone(run);
    change(copy.events.filter(row=>row.index).map(row=>row.index));
    assert.throws(()=>verifyExplorer(copy,false),assert.AssertionError);
  }
});

test('indexed results need matching native traffic, source, wallet, VM and ledger evidence',()=>{
  const run = read('vm');
  for (const change of [
    copy=>{ copy.source_sha256['native/index.mjs']='0'.repeat(64); },
    copy=>{ copy.all_guests_powered_off=false; },
    copy=>{ copy.events.find(r=>r.index).txReceivedBytes=0; },
    copy=>{ copy.events.find(r=>r.index).walletCount=1; },
    copy=>{ copy.events.find(r=>r.index).channels=[]; },
    copy=>{ copy.events.find(r=>r.index).boot=copy.events.find(r=>r.id==='A').boot; },
    copy=>{ copy.events.find(r=>r.id==='A' && r.event==='audit 103').signedDigest='0'.repeat(64); },
    copy=>{ copy.events.find(r=>r.id==='C' && r.event==='audit 104').wallet.spendableSats=0; },
    copy=>{ copy.events.find(r=>r.id==='C' && r.event==='audit 104').utxoHash='0'.repeat(64); },
    copy=>{ copy.events.pop(); },
  ]) {
    const copy = structuredClone(run);
    change(copy);
    assert.throws(()=>verifyExplorer(copy,true),assert.AssertionError);
  }
});
