import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { verifyArchive, verifyPair } from '../lab/verify-pair.mjs';

function fixture(vm=true) {
  const name = vm ? 'vm-a' : 'proc-a';
  const path = new URL('../evidence/v0.9-dev.3/'+name+'.json',import.meta.url);
  return JSON.parse(readFileSync(path));
}

function reject(name,mutate,vm=true) {
  test('pair verifier rejects '+name,()=>{
    const r = fixture(vm);
    const event = (id,label,n=0)=>{
      const match = r.events.filter(e=>e.id===id && e.event===label)[n];
      assert.ok(match,'Missing fixture event');
      return match;
    };
    mutate(event,r);
    assert.throws(()=>verifyPair(r,vm),assert.AssertionError);
  });
}

test('dependent payments agree across all four independent archived runs',verifyArchive);
reject('missing shutdown',(_,r)=>r.events.pop());
reject('a changed daemon',(_,r)=>r.daemon_sha256='0'.repeat(64));
reject('an unrecorded source',(_,r)=>delete r.source_sha256['core/relay-pair.mjs']);
reject('a process run labeled as a VM run',(_,r)=>r.topology='Three QEMU TCG Linux guests on one host, private socketpair Ethernet',false);
reject('reused miner boot',row=>row('B','ready',1).boot=row('B','ready').boot);
reject('miner reload with a connected peer',row=>row('B','ready',1).connections=1);
reject('lost pool contents during miner reload',row=>row('B','ready',1).pending=0,false);
reject('payment bytes received during isolated reload',row=>row('B','ready',1).txReceivedBytes=1);
reject('a missing disk recovery flag',row=>row('B','ready',1).loadedFromDisk=false,false);
reject('a premature credit on the isolated peer',row=>row('C','empty').pending=1);
reject('a wrong peer during confirmation',row=>row('B','audit 102').channels=['10.17.17.1']);
reject('an incomplete rollback',row=>row('C','audit 103').pending=1);
reject('a rejected branch with invented work',row=>row('A','fork').chainwork='f'.repeat(64));
reject('inconsistent chain tips',row=>row('B','audit 104').tip='1'.repeat(64));
reject('inconsistent UTXOs after cold restart',row=>row('C','ready',1).utxoHash='a'.repeat(64));
reject('a missing final audit',row=>row('C','ready',1).verified=false,false);
reject('the wrong client link on restored B',row=>row('B','ready',1).channels=['10.17.17.1']);
reject('a missing offline refusal',row=>row('B','ready',1).offlineRelayRefused=false);
reject('a changed relay interface',row=>row('B','relay').interface='API',false);
reject('missing process CLI evidence',(_,r)=>delete r.source_sha256['core/pair-cli.mjs'],false);
reject('an empty dump at restart',row=>row('B','ready',1).dumpBytes=0);
reject('a missing confirmation for rebroadcast',row=>row('B','relay').explicitRelay=false,false);
reject('unequal native byte counts on the first hop',row=>row('B','pending').txReceivedBytes--);
reject('a missing native transaction on the second hop',row=>row('C','pending').txReceivedBytes=0,false);
reject('reversed dependency order after the miner restart',row=>row('B','ready',1).pair.ids.reverse());
reject('altered child witness bytes during rollback',row=>row('C','audit 103').pair.digests[1]='0'.repeat(64));
reject('a child fee change across every event',(_,r)=>{
  for (const row of r.events) if (row.pair) ++row.pair.fees[1];
});
reject('a collapsed parent and child identity',(_,r)=>{
  for (const row of r.events) if (row.pair) row.pair.ids[1]=row.pair.ids[0];
},false);
reject('a confirmed output that remains pending',row=>row('C','audit 102').receipt.pendingSats=700_000_000);
reject('a retained credit during rollback',row=>row('C','audit 103').receipt.spendableSats=700_000_000);
reject('a second receipt after reconfirmation',row=>row('C','audit 104').receipt.receipts=2,false);
reject('a missing wallet reload',row=>row('C','ready',1).walletReloaded=false,false);
reject('an unlocked wallet after recovery',row=>row('C','ready',1).receipt.locked=false);
reject('a doubled payment after recovery',row=>row('C','ready',1).receipt.spendableSats*=2);

test('early peer discovery can precede an explicit relay request',()=>{
  const r = fixture(false);
  const reconnect = r.events.find(e=>e.id==='C' && e.event==='reconnect');
  const settled = r.events.find(e=>e.id==='C' && e.event==='pending');
  reconnect.pending = 2;
  reconnect.txReceivedBytes = settled.txReceivedBytes;
  verifyPair(r,false);
});
