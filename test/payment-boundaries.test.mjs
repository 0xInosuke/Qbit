import assert from 'node:assert/strict';
import test from 'node:test';
import {verifyBoundaries} from '../lab/check-payment-boundaries.mjs';
import {verifyGuard} from '../lab/verify-payment.mjs';
import {readFileSync} from 'node:fs';

const hash='01'.repeat(32);
const report={
  result:'pass',node:'v24.22.3',completedUTC:'2026-12-22T17:38:38.049Z',binarySha256:hash,
  inputs:['02'.repeat(32),'03'.repeat(32)],txid:'04'.repeat(32),height:103,reserves:[15,0,15,14],
  ratePair:[30,31],sameTxidFeeSats:43772,sameTxidDifferentApproval:true,changedRateRejected:true,
  exhaustionRejected:true,changeAfterRefillRejected:true,emptyPoolBeforePay:true,totalSats:10000000000,
  paymentSats:7000000000,feeSats:5626,changeSats:2999994374,vsize:2813,
  witnessBytes:[[3309,1952],[3309,1952]],minedMatchesReview:true,locked:true,disconnected:true,
  level4:true,cleanShutdown:true
};

test('Payment boundary report binds both inputs, witness sizes, fee and final change to a distinct daemon',()=>{
  verifyBoundaries(report,hash);
  assert.throws(()=>verifyBoundaries(report,report.txid));
  for(const fields of [{inputs:[report.inputs[0],report.inputs[0]]},{inputs:[report.txid,report.inputs[0]]},
    {paymentSats:report.paymentSats+1},{feeSats:5627},{changeSats:2999994373},
    {witnessBytes:[[3309,1952]]},{reserves:[15,0,15,15]},{ratePair:[30,30]},{extra:0}])
    assert.throws(()=>verifyBoundaries({...report,...fields},hash));
});

test('Payment boundary report requires evidence of refusals, isolation, relock and shutdown',()=>{
  for(const [field,value] of Object.entries(report)) {
    if(value===true) assert.throws(()=>verifyBoundaries({...report,[field]:false},hash));
    const partial={...report};
    delete partial[field];
    assert.throws(()=>verifyBoundaries(partial,hash));
  }
});

test('Offline guard records must cover all startup cases, disabled networking and rollback',()=>{
  const guard=JSON.parse(readFileSync(new URL('../evidence/v0.11-dev.6/guard.json',import.meta.url)));
  verifyGuard(guard);
  for(const fields of [{p2p:true},{networkReactivation:true},{rejectedStartupOptions:guard.rejectedStartupOptions.slice(1)},
    {rejectedByMempoolAndBlock:[]},{rollback:guard.rollback.slice(1)},{verifyChainLevel4:false}])
    assert.throws(()=>verifyGuard({...guard,...fields}));
});
