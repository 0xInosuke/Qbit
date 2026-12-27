import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { verifyArchive, verifyReconnect } from '../lab/verify-reconnect.mjs';

function fixture(vm=true,policy='wait') {
  const name = (vm?'vm-':'proc-')+policy;
  const report = JSON.parse(readFileSync(new URL('../evidence/v0.9-dev.5/'+name+'.json',import.meta.url)));
  const row = (id,verb,n=0)=>{
    const hit = report.events.filter(e=>e.id===id && e.event.split(' ')[0]===verb)[n];
    assert.ok(hit,'Missing '+id+' '+verb+' fixture event');
    return hit;
  };
  const watch = (peer,budget=policy==='wait'?15_000:0)=>{
    const hit = report.events.find(e=>e.event==='watch '+peer+' '+budget);
    assert.ok(hit,'Missing '+peer+' watch with '+budget+' ms budget');
    return hit;
  };
  return {report,row,watch};
}

function reject(name,mutate,vm=true,policy='wait') {
  test('reconnect verifier rejects '+name,()=>{
    const fixtureData = fixture(vm,policy);
    mutate(fixtureData);
    assert.throws(()=>verifyReconnect(fixtureData.report,vm,policy),assert.AssertionError);
  });
}

test('both archived reconnect policies agree across independent process and VM runs',verifyArchive);
test('reconnect verifier binds requested policy to the actual watch durations',()=>{
  const {report} = fixture(false,'immediate');
  for (const policy of ['wait','unknown',undefined]) {
    assert.throws(()=>verifyReconnect(report,false,policy),assert.AssertionError);
  }
});

reject('a changed native daemon',({report:r})=>r.daemon_sha256='0'.repeat(64));
reject('an unrecorded observer',({report:r})=>delete r.source_sha256['core/watch-pair.mjs']);
reject('a missing process CLI',({report:r})=>delete r.source_sha256['core/pair-cli.mjs'],false);
reject('a missing VM shutdown',({report:r})=>r.all_guests_powered_off=false);
reject('a truncated history',({report:r})=>r.events.pop());
reject('a duplicate event',({report:r})=>r.events.push(r.events.at(-1)),false);
reject('a new VM boot during miner recovery',({row})=>row('B','restart').boot=row('A','ready').boot);
reject('an unchanged daemon generation',({row})=>row('B','restart',1).generation=2,false);
reject('a normal shutdown instead of a crash',({row})=>row('B','crash',1).exit='clean');
reject('a missing daemon stop',({row})=>row('B','crash').daemonStopped=false);
reject('a saved mempool at crash time',({row})=>row('B','crash').dumpPresent=true,false);
reject('a connected restart',({row})=>row('B','restart',1).networkactive=true);
reject('an active VM interface before listen',({row})=>row('B','restart').offline=false);
reject('a miner wallet',({row})=>row('B','restart').walletCount=1);
reject('a surviving payment at restart',({row})=>row('B','restart').observation='partial');
reject('an unobserved pair with digests',({row})=>row('B','restart').digests=row('B','pending').digests);
reject('a different ledger at restart',({row})=>row('B','restart',1).utxoHash='a'.repeat(64));
reject('a wrong transaction ID in the initial miner command',({row})=>{
  row('B','pending').event='pending '+row('A','pending').pair.ids.toReversed().join(' ');
});
reject('a changed dependency between failures',({row})=>row('B','crash',1).digests.reverse());
reject('a changed source payment',({row})=>row('C','pending',1).pair.digests[1]='e'.repeat(64));
reject('a wrong VM peer',({watch})=>watch('C').channels=['10.17.17.1']);
reject('two recovery sources',({watch})=>watch('A').connections=2,false);
reject('a different watch tip',({watch})=>watch('A').watch.tip='a'.repeat(64));
reject('a different passive window',({watch})=>watch('C').watch.budgetMs=0);
reject('a different poll interval',({watch})=>watch('C').watch.intervalMs=500);
reject('an early fallback',({watch})=>watch('A').watch.elapsedMs=14_999);
reject('a passive window with too few samples',({watch})=>watch('A').watch.samples=5);
reject('a gap beyond the passive limit',({watch})=>watch('C').watch.largestGapMs=3001);
reject('a missing host timestamp',({watch})=>delete watch('A').hostSinceJoinMs);
reject('a relay before the first observation',({row})=>row('C','relay').hostSinceJoinMs=0);
reject('a reversed watch timeline',({watch,row})=>{
  watch('A',45_000).hostSinceJoinMs=row('A','relay').hostSinceJoinMs-1;
});
reject('repeated immediate polls',({watch})=>watch('C').watch.samples=2,false,'immediate');
reject('a gap in a single poll',({watch})=>watch('A').watch.largestGapMs=1,true,'immediate');
reject('a fabricated gap',({watch})=>{
  const w = watch('C').watch;
  w.largestGapMs=w.elapsedMs+1;
});
reject('fractional poll times',({watch})=>watch('C',45_000).watch.firstMs[0]=0.5);
reject('a child without a parent',({watch})=>watch('A',45_000).watch.firstMs=[null,0]);
reject('a child observed before its parent',({watch})=>watch('C',45_000).watch.firstMs=[8,7]);
reject('a sighting after the watch ended',({watch})=>{
  const w = watch('A',45_000).watch;
  w.firstMs[1]=w.elapsedMs+1;
});
reject('a substituted fallback peer',({watch})=>watch('C',45_000).watch.peerId++);
reject('a disconnected peer identifier',({watch})=>watch('A').watch.peerId=-1,false);
reject('a missing relay preview',({row})=>row('C','relay').previewOnly=false);
reject('a relay without explicit confirmation',({row})=>row('A','relay').explicitRelay=false,false);
reject('the wrong relay interface',({row})=>row('C','relay').interface='API',false);
reject('a skipped fallback',({report:r,row})=>r.events.splice(r.events.indexOf(row('C','relay')),1));
reject('a second announcement',({report:r,row})=>{
  const relay = row('A','relay');
  r.events.splice(r.events.indexOf(relay),0,structuredClone(relay));
});
reject('a wrong fallback window',({watch})=>watch('C',45_000).watch.budgetMs=15_000);
reject('a partial recovery',({watch})=>{
  const w = watch('A',45_000).watch;
  Object.assign(w,{firstMs:[w.firstMs[0],null],state:'partial',digests:null,elapsedMs:45_001});
});
reject('a changed signed transaction during recovery',({watch})=>watch('C',45_000).watch.digests[0]='0'.repeat(64));
reject('a dropped pool entry after a successful watch',({watch})=>watch('A',45_000).pending=1);
reject('missing transaction traffic',({watch})=>watch('C',45_000).txReceivedBytes=0);
reject('unequal transaction byte counts',({row})=>row('A','pending',1).txSentBytes--);
reject('a duplicated payment on the wire',({row,watch})=>{
  row('C','pending',1).txSentBytes*=2;
  watch('C',45_000).txReceivedBytes*=2;
});
reject('additional traffic when C returns',({row})=>row('C','reconnect',1).txReceivedBytes=10813);
reject('a duplicate wallet credit',({row})=>row('C','audit').receipt.receipts=2);
reject('a missing confirmation',({row})=>row('B','audit').observation='pending');
reject('an inconsistent final UTXO set',({row})=>row('A','audit').utxoHash='b'.repeat(64));
reject('an unverified shutdown',({row})=>row('B','halt').verified=false);
reject('a lost shutdown checkpoint',({row})=>row('B','halt').dumpPresent=false);

// Synthetic branches exercise valid alternate timing. All edits stay in memory.
test('a passive completion must skip the relay and the second watch',()=>{
  const {report,watch} = fixture(false,'immediate');
  const first = watch('C'), last = watch('C',45_000);
  first.pending=2;
  first.txReceivedBytes=last.txReceivedBytes;
  Object.assign(first.watch,{state:'pending',digests:last.watch.digests,firstMs:[1,1],elapsedMs:7});
  assert.throws(()=>verifyReconnect(report,false,'immediate'),assert.AssertionError);
  report.events.splice(report.events.indexOf(first)+1,2);
  verifyReconnect(report,false,'immediate');
});

test('an incomplete passive watch may see only the parent before fallback',()=>{
  const {report,watch,row} = fixture();
  const first = watch('A');
  first.pending=1;
  first.txReceivedBytes=5407+21;
  row('A','relay').txSentBytes=first.txReceivedBytes;
  Object.assign(first.watch,{state:'partial',firstMs:[50,null],digests:null});
  verifyReconnect(report,true,'wait');
});
