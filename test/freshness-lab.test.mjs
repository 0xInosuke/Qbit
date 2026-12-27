import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {verifyFreshness} from '../lab/check-freshness.mjs';

// Synthetic verifier input only. The live lab generates its own independent
// transaction IDs and observations when run against the pinned daemon.
const fixture={
  result:'pass',completedUTC:'2026-01-01T00:00:00.000Z',node:'v24.22.3',
  binarySha256:JSON.parse(readFileSync(new URL('../evidence/v0.8/stability.json',import.meta.url))).daemon_sha256,
  inputTxid:'a1'.repeat(32),txid:'b2'.repeat(32),heights:[101,102,103],
  incomingSats:700000000,paymentSats:250000000,feeSats:2910,changeSats:449997090,
  requests:1,reservations:1,ordinaryAddresses:16,reserve:[15,14,14,14,13],descriptors:[16,16,32,32,32],
  wrongWalletRefused:true,bookUnchanged:true,bookOnlyStillPassed:true,
  staleChangeRefused:true,staleBatchRefused:true,refusalsLeftEmpty:true,
  freshAccepted:true,nextAddressMatched:true,restoredChange:true,sourceUnchanged:true,
  locked:true,disconnected:true,level4:true,cleanShutdown:true
};
function rejects(...edits) {
  for (const edit of edits) assert.throws(()=>verifyFreshness({...fixture,...edit}));
}

test('Freshness report binds payment amounts, transaction identity and confirmation heights',()=>{
  verifyFreshness(fixture);
  rejects({heights:[101,102,102]},{txid:fixture.inputTxid},{inputTxid:'1'.repeat(63)},
    {txid:'x'.repeat(64)},{paymentSats:250000001},{feeSats:2909},{changeSats:449997091},
    {incomingSats:700000001},{binarySha256:'0'.repeat(64)},{node:'v20.0.0'},
    {completedUTC:'2000-01-01'},{result:'failed'});
});

test('Freshness report requires changed reserve and equal-reserve inventory growth in sequence',()=>{
  rejects({reserve:[15,15,14,14,13]},{reserve:[15,14,15,14,13]},{reserve:[15,14,14,13,12]},
    {reserve:[15,14,14,14,14]},{descriptors:[16,16,16,16,16]},{descriptors:[16,32,32,32,32]},
    {descriptors:[16,16,32,16,16]},{ordinaryAddresses:15},{requests:0},{reservations:2});
});

test('Freshness report rejects missing controls, failed checks and extra metadata',()=>{
  for (const [field,value] of Object.entries(fixture)) {
    const incomplete={...fixture};
    delete incomplete[field];
    assert.throws(()=>verifyFreshness(incomplete));
    if (value===true) rejects({[field]:false});
  }
  rejects({extra:'unexpected'});
});
