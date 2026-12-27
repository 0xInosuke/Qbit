// Compare validated private observations without starting a daemon.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { verifyArchive, verifyReconnect } from './verify-reconnect.mjs';

const read = name=>JSON.parse(readFileSync(new URL('../evidence/v0.9-dev.5/'+name+'.json',import.meta.url)));
const hex = /^[a-f0-9]{64}$/;
const time = value=>Number.isSafeInteger(value) && value>=0;

function checkWindow(w,budget) {
  assert.equal(w.budgetMs,budget);
  assert.ok(time(w.elapsedMs) && time(w.largestGapMs) && w.largestGapMs<=w.elapsedMs);
  assert.ok(Number.isSafeInteger(w.samples) && w.samples>=1);
  assert.equal(w.firstMs.length,2);
  const [p,c]=w.firstMs;
  for (const t of [p,c]) assert.ok(t===null || (time(t) && t<=w.elapsedMs));
  assert.ok(c===null || (p!==null && p<=c));
  assert.equal(w.state,c!==null?'pending':p!==null?'partial':'unobserved');
  if (budget===15_000) {
    assert.ok(w.elapsedMs>=budget && w.samples>=6 && w.largestGapMs<=3000);
  } else assert.equal(w.state,'pending');
}

export function verifyControl(r) {
  assert.equal(r.result,'pass');
  assert.equal(r.binarySha256,read('proc-wait').daemon_sha256);
  assert.equal(r.samePatchedBinary,true);
  assert.equal(r.control,'P2TR');
  assert.equal(r.network,'loopback regtest');
  assert.equal(r.processes,3);
  assert.equal(r.rateSatVb,2);
  assert.deepEqual(r.feesSats,[308,222]);
  assert.equal(r.ids.length,2);
  assert.equal(r.digests.length,2);
  const f=r.final;
  const unique=[...r.ids,...r.digests,r.tip101,r.utxo101,f.block,f.utxos[0]];
  unique.forEach(x=>assert.match(x,hex));
  assert.equal(new Set(unique).size,unique.length);
  assert.deepEqual(r.trials.map(t=>t.source),['C','A']);
  for (const t of r.trials) {
    assert.equal(t.signal,'SIGKILL');
    assert.equal(t.dump,false);
    assert.equal(t.restartedEmpty,true);
    checkWindow(t.passive,15_000);
    assert.equal(t.explicitRelay,t.passive.state!=='pending');
    if (t.explicitRelay) checkWindow(t.afterRelay,45_000);
    else assert.equal(t.afterRelay,null);
    assert.deepEqual(t.restored,r.digests);
  }
  assert.deepEqual(f.utxos,Array(3).fill(f.utxos[0]));
  assert.deepEqual([f.height,f.verified,f.receipts,f.amountSats,f.confirmations],[102,3,1,700_000_000,1]);
  return unique;
}

function observation(name,source,initial,retry,totalMs=null) {
  // Times are relative to the start of the *successful* watch. The host
  // time includes setup, any wait, the source's request and final checks.
  const [parentMs,childMs]=(retry??initial).firstMs;
  return {name,source,initial:initial.state,samples:initial.samples,
    relayRequested:Boolean(retry),parentMs,childMs,totalMs};
}

export function describe(run,vm,policy) {
  verifyReconnect(run,vm,policy);
  return ['C','A'].map(source=>{
    const records=run.events.filter(e=>e.event.startsWith('watch '+source+' '));
    return observation((vm?'vm':'proc')+'-'+policy,source,records[0].watch,
      records[1]?.watch,records.at(-1).hostSinceJoinMs);
  });
}

export function compare() {
  verifyArchive();
  const rows=[];
  for (const kind of ['proc','vm']) {
    for (const policy of ['immediate','wait'])
      rows.push(...describe(read(kind+'-'+policy),kind==='vm',policy));
  }
  const control=read('taproot');
  verifyControl(control);
  for (const t of control.trials)
    rows.push(observation('proc-taproot',t.source,t.passive,t.afterRelay));
  return rows;
}

if (import.meta.main) {
  const rows=compare();
  if (process.argv[2]==='--json') console.log(JSON.stringify(rows,null,2));
  else {
    console.table(rows);
    console.log('Parent and child times start at the successful watch. Total times start after reconnect acknowledgment.');
    console.log('A missing total was not measured. The Taproot control used the same patched executable.');
  }
}
