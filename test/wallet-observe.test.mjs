// Replay mutations on copies so the accepted evidence stays immutable.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyArchive, verifyWalletObserve } from '../lab/verify-wallet-observe.mjs';

const read=mode=>JSON.parse(readFileSync(new URL('../evidence/v0.11-dev.1/'+mode+'.json',import.meta.url)));
const otherHash='f'.repeat(64);

function rejectMutations(mode,changes) {
  const archived=read(mode);
  for (const mutate of changes) {
    const copy=structuredClone(archived);
    const row=(id,event)=>copy.events.find(r=>r.id===id && r.event===event);
    const walletRows=copy.events.filter(r=>r.wallet);
    mutate(copy,row,walletRows);
    assert.throws(()=>verifyWalletObserve(copy,mode==='vm'),assert.AssertionError);
  }
}

test('private receiver wallet and independent miner agree across restart and reorganization',verifyArchive);

test('wallet replay rejects missing restart, changed address, changed output and stale lock state',()=>{
  rejectMutations('proc',[
    (_r,_row,w)=>{ w[2].previousDaemonStopped=false; },
    (_r,_row,w)=>{ w[2].walletReloaded=false; },
    (_r,_row,w)=>{ w[2].wallet.updatedAt=w[1].wallet.updatedAt; },
    (_r,_row,w)=>{ w[2].wallet.receipts[0].time++; },
    (_r,_row,w)=>{ w[2].wallet.receipts[0].address+='q'; },
    (_r,_row,w)=>{ w[2].wallet.receipts[0].vout++; },
    (_r,_row,w)=>{ w[0].wallet.stale=true; },
    (_r,_row,w)=>{ w[1].wallet.walletLocked=false; },
    (_r,_row,w)=>{ w[2].walletLocked=false; },
    (_r,_row,w)=>{ w[3].balance.locked=false; },
    (run)=>{ run.events=run.events.filter(r=>r.event!=='restart'); },
  ]);
});

test('wallet replay rejects double credit, incorrect reorg and divergence from independent records',()=>{
  rejectMutations('proc',[
    (_r,_row,w)=>{ w[0].wallet.receipts[0].status='confirmed'; },
    (_r,_row,w)=>{ w[1].wallet.receipts[0].amountSats++; },
    (_r,_row,w)=>{ w[2].wallet.lockedSats++; },
    (_r,_row,w)=>{ w[3].wallet.receipts[0].blockHeight=102; },
    (_r,_row,w)=>{ w[3].wallet.spendableSats=700000000; },
    (_r,_row,w)=>{ w[3].balance.pendingSats=0; },
    (_r,_row,w)=>{ w[3].creditedOnChain=true; },
    (_r,_row,w)=>{ w[4].wallet.receipts.push(w[4].wallet.receipts[0]); },
    (_r,_row,w)=>{ w[4].wallet.spendableSats*=2; },
    (_r,_row,w)=>{ w[4].wallet.receipts[0].confirmations++; },
    (_r,row)=>{ row('A','compete').replacement=otherHash; },
    (_r,row)=>{ row('B','audit 103').index.balanceSats=700000000; },
    (_r,row)=>{ row('B','audit 103').index.removedHash=otherHash; },
    (_r,row)=>{ row('B','audit 104').index.receipts++; },
  ]);
});

test('wallet replay rejects missing relay, VM identity, ledger, executable and source evidence',()=>{
  rejectMutations('vm',[
    r=>{ r.daemon_sha256=otherHash; },
    r=>{ r.source_sha256['wallet/snapshot.mjs']=otherHash; },
    r=>{ r.all_guests_powered_off=false; },
    (_r,row)=>{ row('C','ready').boot=row('A','ready').boot; },
    (_r,row)=>{ row('C','restart').boot=row('B','ready').boot; },
    (_r,row)=>{ row('C','restart').channels=[]; },
    (_r,row)=>{ row('C','audit 101').txReceivedBytes=0; },
    (_r,row)=>{ row('A','audit 101').txSentBytes=0; },
    (_r,row)=>{ row('B','audit 102').walletCount=1; },
    (_r,row)=>{ row('A','audit 103').signedDigest=otherHash; },
    (_r,row)=>{ row('C','audit 104').utxoHash=otherHash; },
    r=>{ r.events.pop(); },
  ]);
});
