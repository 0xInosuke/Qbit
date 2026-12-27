import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {verifyPayment} from '../lab/check-payment-review.mjs';

// Synthetic inputs for the report checker. The end-to-end lab exercises
// real transactions and a separately measured review executable.
const binary='f1'.repeat(32);
const fixture={
  result:'pass',completedUTC:'2026-01-01T00:00:00.000Z',node:'v24.22.3',binarySha256:binary,
  legacySha256:JSON.parse(readFileSync(new URL('../evidence/v0.8/stability.json',import.meta.url))).daemon_sha256,
  heights:[102,101,102,103],tipBefore:'a1'.repeat(32),tipAfter:'a2'.repeat(32),
  conflictInputTxid:'b1'.repeat(32),inputTxid:'b2'.repeat(32),conflictTxid:'c1'.repeat(32),txid:'c2'.repeat(32),
  reserve:[15,15,15,14],inputSats:5000000000,feeRate:2,
  conflictPaymentSats:4999997176,conflictFeeSats:2824,conflictChangeSats:0,conflictVsize:1412,
  paymentSats:250000000,feeSats:2910,changeSats:4749997090,vsize:1455,
  witnessBytes:[3309,1952],lockedReview:true,cancelledWithoutChange:true,
  missingConfirmationRefused:true,wrongIdRefused:true,recipientRefused:true,
  amountRefused:true,rateRefused:true,sameHeightReorgRefused:true,sameTipConflictRefused:true,
  directStaleRefused:true,replayRefused:true,legacySendRefused:true,oldDaemonRefused:true,
  signedMatchesReview:true,minedBoth:true,relocked:true,disconnected:true,level4:true,cleanShutdown:true
};
const reject=edit=>assert.throws(()=>verifyPayment({...fixture,...edit},binary));

test('Reviewed payment evidence pins both builds and two distinct block and payment histories',()=>{
  verifyPayment(fixture,binary);
  assert.throws(()=>verifyPayment(fixture));
  assert.throws(()=>verifyPayment(fixture,fixture.legacySha256));
  reject({legacySha256:binary});
  reject({binarySha256:'12'.repeat(32)});
  reject({heights:[102,101,103,104]});
  reject({tipBefore:fixture.tipAfter});
  reject({conflictInputTxid:fixture.inputTxid});
  reject({conflictTxid:fixture.txid});
  reject({txid:'00'.repeat(31)});
  reject({completedUTC:'invalid'});
});

test('Both reviewed payments account for the entire input with one change reservation',()=>{
  assert.equal(fixture.inputSats,fixture.paymentSats+fixture.feeSats+fixture.changeSats);
  assert.equal(fixture.inputSats,fixture.conflictPaymentSats+fixture.conflictFeeSats);
  for(const [field,value] of Object.entries(fixture)) {
    if(typeof value==='number') reject({[field]:value+1});
  }
  reject({reserve:[15,14,14,13]});
  reject({reserve:[15,15,14,14]});
  reject({witnessBytes:[1952,3309]});
});

test('Reviewed payment reports reject missing checks, unverified controls or unexpected metadata',()=>{
  for(const [field,value] of Object.entries(fixture)) {
    const partial={...fixture};
    delete partial[field];
    assert.throws(()=>verifyPayment(partial,binary));
    if(value===true) reject({[field]:false});
  }
  reject({unexpected:'extra'});
});
