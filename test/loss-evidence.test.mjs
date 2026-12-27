import test, { before, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { verifyArchive, verifyLoss } from '../lab/verify-loss.mjs';

function reject(name,mutate,vm=true) {
  test('rejects '+name,()=>{
    const fixture = vm ? 'vm-a' : 'proc-a';
    const report = JSON.parse(readFileSync(new URL('../evidence/v0.9-dev.4/'+fixture+'.json',import.meta.url)));
    const row = (id,action,n=0)=>{
      const hit = report.events.filter(e=>e.id===id && e.event.split(' ')[0]===action)[n];
      assert.ok(hit,'Missing fixture event '+id+' '+action);
      return hit;
    };
    mutate(row,report);
    assert.throws(()=>verifyLoss(report,vm),assert.AssertionError);
  });
}

describe('unsaved miner pool evidence',()=>{
  // Check the original records first so a broken fixture cannot make a
  // negative test pass. Every mutation below uses a fresh in-memory copy.
  before(verifyArchive);

  reject('a different daemon',(_,r)=>r.daemon_sha256='0'.repeat(64));
  reject('an omitted failure injector',(_,r)=>delete r.source_sha256['lab/miner-process.mjs']);
  reject('a changed pair observer',(_,r)=>r.source_sha256['core/pair-status.mjs']='1'.repeat(64),false);
  reject('missing VM host dependencies',(_,r)=>delete r.source_sha256['lab/partition.py']);
  reject('a process run labeled as a VM run',(_,r)=>r.topology='Three QEMU TCG Linux guests on one host, private socketpair Ethernet',false);
  reject('an incomplete VM shutdown',(_,r)=>r.all_guests_powered_off=false);
  reject('a truncated history',(_,r)=>r.events.pop());
  reject('a repeated final event',(_,r)=>r.events.push(r.events.at(-1)),false);
  reject('a second kill reported as a normal shutdown',row=>row('B','halt',1).exit='clean');
  reject('a missing daemon stop',row=>row('B','halt').daemonStopped=false);
  reject('a partial pool before interruption',row=>row('B','arm').pending=1,false);
  reject('a pool file before the second interruption',row=>row('B','arm',1).dumpPresent=true);
  reject('a saved pool after SIGKILL',row=>row('B','halt').dumpPresent=true);
  reject('a reused miner boot',row=>row('B','ready',2).boot=row('B','ready',1).boot);
  reject('a different listener after restart',row=>row('B','ready',1).endpoint=row('A','ready').endpoint,false);
  reject('a wallet available on the second restart',row=>row('B','ready',2).walletCount=1);
  reject('an active VM interface before recovery',row=>row('B','ready',1).offline=false);
  reject('an active link during the offline probe',row=>row('B','probe').channels=['10.17.17.3']);
  reject('a pool file at the first restart',row=>row('B','ready',1).dumpPresent=true,false);
  reject('a surviving payment at the second restart',row=>row('B','ready',2).pending=2);
  reject('a probe of another payment',row=>row('B','probe').event='probe '+row('A','pending').pair.ids.toReversed().join(' '));
  reject('an online probe',row=>row('B','probe',1).networkactive=true,false);
  reject('a missing offline CLI check',row=>delete row('B','probe').interface,false);
  reject('an observed transaction before reconnection',row=>row('B','probe',1).observation='partial');
  reject('transaction traffic before reconnection',row=>row('B','listen').txReceivedBytes=1);
  reject('a changed ledger after the first crash',row=>row('B','ready',1).utxoHash='a'.repeat(64));
  reject('a different tip after the second crash',row=>row('B','ready',2).tip='b'.repeat(64));
  reject('a lost initial recipient transfer',row=>row('C','pending').txReceivedBytes=0);
  reject('the wrong recovery peer',row=>row('B','peer').channels=['10.17.17.1']);
  reject('two simultaneous sources',row=>row('B','pending',2).connections=2,false);
  reject('a skipped disconnect',row=>row('A','disconnect').networkactive=true);
  reject('a missing relay preview',row=>row('C','relay').previewOnly=false);
  reject('a relay without explicit approval',row=>row('A','relay').explicitRelay=false,false);
  reject('a substituted relay interface',row=>row('C','relay').interface='CLI');
  reject('unequal byte counts during the second recovery',row=>row('B','pending',2).txReceivedBytes--,false);
  reject('matching but incomplete first recovery traffic',row=>{
    row('C','pending',1).txSentBytes=row('B','pending',1).txReceivedBytes=5000;
  });
  reject('a duplicate pair transfer',row=>{
    row('A','pending',1).txSentBytes*=2;
    row('B','pending',2).txReceivedBytes*=2;
  });
  reject('new transaction traffic after C rejoins',row=>row('C','reconnect',1).txReceivedBytes=10813);
  reject('reversed dependency order',row=>row('C','relay').pair.ids.reverse());
  reject('changed child witness bytes on recovery',row=>row('B','pending',2).pair.digests[1]='f'.repeat(64));
  reject('a changed transaction fee throughout the run',(_,r)=>{
    for (const e of r.events) if (e.pair) e.pair.fees[0]++;
  },false);
  reject('the same digest for both signed transactions',(_,r)=>{
    for (const e of r.events) if (e.pair) e.pair.digests[1]=e.pair.digests[0];
  });
  reject('prematurely spendable funds',row=>row('C','relay').receipt.spendableSats=700_000_000);
  reject('a duplicate recipient credit',row=>row('C','audit').receipt.receipts=2);
  reject('a missing confirmation',row=>row('B','audit').observation='pending');
  reject('a different confirmed ledger on C',row=>row('C','audit').utxoHash='c'.repeat(64));
  reject('a lost final pool checkpoint',row=>row('B','ready',3).dumpPresent=false);
  reject('a stale chain after clean restart',row=>row('B','ready',3).chainwork=row('B','ready',1).chainwork);
  reject('missing final ledger validation',row=>row('B','ready',3).verified=false,false);
  reject('changed parent bytes in the recovered block',row=>row('B','ready',3).pair.digests[0]='e'.repeat(64));
  reject('a final unclean exit',row=>row('B','halt',3).exit='SIGKILL');
});
