import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyArchive, verifyRequests } from '../lab/verify-requests.mjs';

function reject(mode,changes) {
  const path=new URL('../evidence/v0.11-dev.3/'+mode+'.json',import.meta.url);
  const original=JSON.parse(readFileSync(path));
  for (const change of changes) {
    const report=structuredClone(original);
    const row=(event,node='C')=>report.events.find(r=>r.event===event && r.id===node);
    change(row,report);
    assert.throws(()=>verifyRequests(report,mode==='vm'),assert.AssertionError);
  }
}

test('two equal requests survive receiver restoration and only one follows the paid branch',verifyArchive);

test('request reports reject identical destinations, changed identity and omitted unpaid entries',()=>{
  reject('proc',[
    row=>{ row('ready').requests[1].id=row('ready').requests[0].id; },
    row=>{ row('ready').requests[1].address=row('ready').requests[0].address; },
    row=>{ row('ready').requests[0].expectedSats++; },
    row=>{ row('ready').recipient=row('ready').requests[1].address; },
    row=>{ row('backup').requests.pop(); },
    row=>{ row('audit 101').requests.reverse(); },
    row=>{ row('audit 102').requests[0].id='1'.repeat(32); },
    row=>{ delete row('restore').requests; },
    row=>{ row('restore').requests[1].expectedSats--; },
    row=>{ row('restore').requests[1].address=row('restore').requests[0].address; },
    row=>{ row('audit 103').requests[0].extra='unrecognized'; },
    row=>{ row('audit 104').requests.push(row('ready').requests[0]); },
  ]);
});

test('the unpaid address stays waiting before and after branch replacement',()=>{
  reject('vm',[
    row=>{ row('backup').untouched.address=row('ready').recipient; },
    row=>{ row('audit 101').untouched.status='pending'; },
    row=>{ row('audit 102').untouched.confirmedSats=700000000; },
    row=>{ row('restore').untouched.expectedSats++; },
    row=>{ row('restore').wallet.receive.address=row('restore').untouched.address; },
    row=>{ row('audit 103').untouched.pendingSats=1; },
    row=>{ row('audit 104').untouched.payments=row('audit 104').wallet.receive.payments; },
    row=>{ delete row('audit 104').untouched; },
    row=>{ row('audit 104','B').index.address=row('ready').requests[1].address; },
    row=>{ row('restore').restoredIntoNewWallet=false; },
    row=>{ row('audit 103','B').signedDigest='a'.repeat(64); },
  ]);
});

test('request replay verifies shared and added sources, topology and event boundaries',()=>{
  reject('vm',[
    (_row,r)=>{ delete r.source_sha256['wallet/requests.mjs']; },
    (_row,r)=>{ r.source_sha256['wallet/reservations.mjs']='b'.repeat(64); },
    (_row,r)=>{ delete r.source_sha256['lab/requests.py']; },
    (_row,r)=>{ delete r.source_sha256['lab/requests-guest.mjs']; },
    (_row,r)=>{ delete r.source_sha256['lab/receive.py']; },
    (_row,r)=>{ r.source_sha256.unexpected='c'.repeat(64); },
    (_row,r)=>{ r.unexpected=true; },
    row=>{ row('connected','A').requests=row('ready').requests; },
    row=>{ row('ready').untouched=row('backup').untouched; },
    row=>{ row('restore').boot=row('ready','B').boot; },
    row=>{ row('audit 103').channels=[]; },
    (_row,r)=>{ r.events=r.events.filter(row=>row.event!=='restore'); },
    (_row,r)=>{ r.all_guests_powered_off=false; },
  ]);
});
