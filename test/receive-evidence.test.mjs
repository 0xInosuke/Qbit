import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyArchive, verifyReceive } from '../lab/verify-receive.mjs';

// For every negative check, start with an independent copy of the same run.
function reject(mode,changes) {
  const path=new URL('../evidence/v0.11-dev.2/'+mode+'.json',import.meta.url);
  const source=JSON.parse(readFileSync(path));
  for (const change of changes) {
    const run=structuredClone(source);
    const get=(id,event)=>run.events.find(row=>row.id===id && row.event===event);
    const receiver=event=>get('C',event);
    change(receiver,get,run);
    assert.throws(()=>verifyReceive(run,mode==='vm'),assert.AssertionError);
  }
}

test('locked C restores its pre-payment backup and observes the same receipt in both native trials',verifyArchive);

test('receipt evidence requires a private backup of an owned address before any payment',()=>{
  reject('proc',[
    c=>{ c('backup').backupCreated=false; },
    c=>{ c('backup').owned=false; },
    c=>{ c('backup').restored=true; },
    c=>{ c('backup').wallet.receive.expectedSats++; },
    c=>{ c('backup').wallet.receive.status='confirmed'; },
    c=>{ c('backup').wallet.receive.pendingSats=1; },
    c=>{ c('backup').wallet.receipts=c('audit 101').wallet.receipts; },
    c=>{ c('backup').extra='unexpected'; },
    (_c,_get,r)=>{ r.events=r.events.filter(e=>e.event!=='backup'); },
  ]);
});

test('receipt evidence rejects an unchanged live wallet, incomplete restoration and altered ownership',()=>{
  reject('proc',[
    c=>{ c('restore').originalUnloaded=false; },
    c=>{ c('restore').previousDaemonStopped=false; },
    c=>{ c('restore').backupUnchanged=false; },
    c=>{ c('restore').restoredIntoNewWallet=false; },
    c=>{ c('restore').restored=false; },
    c=>{ c('restore').owned=false; },
    c=>{ c('restore').walletLocked=false; },
    c=>{ c('restore').wallet.walletLocked=false; },
    c=>{ c('restore').wallet.receive.address+='q'; },
    c=>{ c('restore').wallet.updatedAt=c('audit 102').wallet.updatedAt; },
    c=>{ c('restore').wallet.receive.payments[0].amountSats++; },
    c=>{ c('restore').wallet.receive.payments[0].vout++; },
    c=>{ c('restore').wallet.receipts[0].txid='0'.repeat(64); },
  ]);
});

test('receipt evidence tracks both branches and rejects a stale or duplicated payment',()=>{
  reject('vm',[
    c=>{ c('audit 101').wallet.receive.status='confirmed'; },
    c=>{ c('audit 103').restored=false; },
    c=>{ c('audit 103').wallet.stale=true; },
    c=>{ c('audit 103').wallet.receive.confirmedSats=700000000; },
    c=>{ c('audit 103').wallet.receive.pendingSats=0; },
    c=>{ c('audit 103').wallet.receive.payments[0].blockHeight=102; },
    c=>{ c('audit 104').wallet.receive.confirmedSats*=2; },
    c=>{ c('audit 104').wallet.receive.payments.push(c('audit 102').wallet.receive.payments[0]); },
    c=>{ c('audit 104').wallet.receipts[0].confirmations++; },
    c=>{ c('audit 104').balance.spendableSats++; },
    (_c,get)=>{ get('B','audit 103').index.removedHash=get('B','audit 103').tip; },
    (_c,get)=>{ get('B','audit 104').index.receipts++; },
  ]);
});

test('receipt evidence requires matching code, isolated guests, native relay and clean stops',()=>{
  reject('vm',[
    (_c,_get,r)=>{ delete r.source_sha256['wallet/receive.mjs']; },
    (_c,_get,r)=>{ r.daemon_sha256='f'.repeat(64); },
    (c,get)=>{ c('restore').boot=get('B','ready').boot; },
    c=>{ c('restore').channels=[]; },
    c=>{ c('audit 101').txReceivedBytes=0; },
    c=>{ c('audit 104').utxoHash='0'.repeat(64); },
    (_c,get)=>{ get('B','audit 104').walletCount=1; },
    (_c,get)=>{ get('A','audit 103').signedDigest='0'.repeat(64); },
    (_c,_get,r)=>{ r.all_guests_powered_off=false; },
    (_c,_get,r)=>{ r.events.pop(); },
  ]);
});
