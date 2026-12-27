// Exercise the reporting process only. All journal mutations use temporary
// copies of an archived short run, independent of any ongoing VM exercise.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const reporter = fileURLToPath(new URL('../lab/soak-status.py',import.meta.url));
const archived = readFileSync(new URL('../evidence/v0.8/stability.json',import.meta.url),'utf8');

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),'qbit-report-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const report = join(dir,'run.json');
  const final = JSON.parse(archived);
  const rows = final.events.filter(e=>e.event === 'measurement').map(({event,...row})=>structuredClone(row));
  const status = {...structuredClone(rows.at(-1)),status:'pass'};
  function inspect({valid=true,tail='',terminal=true}={}) {
    writeFileSync(join(dir,'run.status.json'),JSON.stringify(status));
    writeFileSync(join(dir,'run.samples.jsonl'),rows.map(row=>JSON.stringify(row)+'\n').join('')+tail);
    if (terminal) writeFileSync(report,JSON.stringify(final));
    const run = spawnSync('python3',['-B',reporter,report],{encoding:'utf8',timeout:5000,stdio:['ignore','pipe','pipe']});
    assert.ifError(run.error);
    if (!valid) {
      assert.equal(run.status,1);
      assert.equal(run.stdout,'');
      assert.match(run.stderr,/^Unable to verify a contiguous stability record\.\s*$/);
      return;
    }
    assert.equal(run.status,0,run.stderr);
    return JSON.parse(run.stdout);
  }
  return {dir,report,final,rows,status,inspect};
}

test('soak report reconstructs the completed short run without awarding long-run credit',t=>{
  const {rows,inspect} = fixture(t);
  const summary = inspect();
  assert.deepEqual([summary.state,summary.samples,summary.cycles,summary.height],['pass',3,3,105]);
  assert.equal(summary.completed_hours,0);
  assert.equal(summary.continuous_seconds,rows.at(-1).elapsed_seconds);
  assert.equal(summary.max_gap_seconds,rows.at(-1).longest_gap_seconds);
  assert.deepEqual(Object.keys(summary.nodes),['A','B','C']);
});

test('soak reporter refuses incomplete, mixed and overstated completion records',t=>{
  for (const mutation of [
    ({status})=>{ delete status.samples; },
    ({status})=>{ status.samples = 0; },
    ({status})=>{ status.hours = 1; },
    ({rows})=>{ rows[0].pid++; },
    ({rows})=>{ rows[0].resources[1].rxBytes++; },
    ({rows})=>{ rows[0].elapsed_seconds = 151; },
    ({rows})=>{ rows[1].longest_gap_seconds = 100; },
    ({rows})=>{ rows[1].follower.failed = true; },
    ({final})=>{ final.events.find(e=>e.event === 'measurement').cycles++; },
    ({rows,status,final})=>{
      status.hours = 72;
      for (const row of [...rows,...final.events.filter(e=>e.event === 'measurement')]) row.hours = 72;
    },
  ]) {
    const f = fixture(t);
    mutation(f);
    f.inspect({valid:false});
  }
  fixture(t).inspect({valid:false,tail:'{}\n'});
  fixture(t).inspect({valid:false,terminal:false});
});

test('soak reporter requires three distinct final audits and every boot to shut down cleanly',t=>{
  for (const mutate of [
    (audits,halts,boots)=>{ boots[3].boot = boots[2].boot; },
    (audits,halts)=>{ halts[0].daemonStopped = false; },
    (audits,halts)=>{ halts.at(-1).height--; },
    audits=>Object.assign(audits[1],audits[0]),
    audits=>{ audits[0].height--; },
    audits=>{ audits[1].pending++; },
    audits=>{ audits[2].tip = '00'.repeat(32); },
    audits=>{ audits[2].utxoHash = '00'.repeat(32); },
    audits=>{ for (const row of audits) row.utxoHash = 'invalid'; },
    audits=>{ audits[2].totals.failed = true; },
  ]) {
    const {final,inspect} = fixture(t);
    const events = name=>final.events.filter(e=>e.event === name);
    mutate(events('audit'),events('halt'),events('ready'));
    inspect({valid:false});
  }
});

test('interrupted samples never become completed duration',t=>{
  const {status,inspect} = fixture(t);
  status.status = 'interrupted';
  const summary = inspect({terminal:false});
  assert.equal(summary.state,'interrupted');
  assert.equal(summary.completed_hours,0);
  assert.equal(summary.samples,3);
});

test('a fresh live sample needs no final report and ignores a pending append',
  {skip:process.platform !== 'linux'},async t=>{
    const {dir,report,rows,status,inspect} = fixture(t);
    // This local placeholder only waits for EOF. It never starts guests.
    const stub = join(dir,'stability.py');
    writeFileSync(stub,"import sys\nprint('ready',flush=True)\nsys.stdin.read()\n");
    const runner = spawn('python3',['-B',stub,report]);
    try {
      await once(runner.stdout,'data');
      const now = Date.now();
      Object.assign(rows[0],{
        pid:runner.pid,hours:72,started_utc:new Date(now-rows[0].elapsed_seconds*1000).toISOString(),
        observed_utc:new Date(now).toISOString(),
      });
      rows.length = 1;
      Object.assign(status,rows[0],{status:'running'});
      const live = inspect({terminal:false,tail:'{"pending":'});
      assert.deepEqual([live.state,live.samples,live.completed_hours],['running',1,0]);
      const other = fixture(t);
      other.rows.splice(0,other.rows.length,...rows);
      Object.assign(other.status,status);
      assert.equal(other.inspect({terminal:false}).state,'stale');
      Object.assign(rows[0],{
        started_utc:new Date(now-180_000-rows[0].elapsed_seconds*1000).toISOString(),
        observed_utc:new Date(now-180_000).toISOString(),
      });
      Object.assign(status,rows[0]);
      assert.equal(inspect({terminal:false}).state,'stale');
    } finally {
      const closed = once(runner,'close');
      runner.stdin.end();
      await closed;
    }
  });

test('short run cannot earn a day checkpoint, even with an extra snapshot on disk',t=>{
  const {dir,inspect,status} = fixture(t);
  writeFileSync(join(dir,'run.24h.json'),JSON.stringify({...status,status:'24h sample'}));
  const observed = inspect();
  assert.equal(observed.checkpoint_24h_verified,false);
  assert.equal(observed.completed_hours,0);
  for (const n of Object.values(observed.nodes)) {
    assert.ok(n.read_bytes>=0 && n.write_bytes>=0 && n.cpu_ticks>0);
  }
});

test('completed soak requires the original guest samples and paired outages',t=>{
  for (const change of [
    events=>{ events.find(e=>e.event==='sample' && e.id==='B').resources.daemon.cpuTicks++; },
    events=>{ events.find(e=>e.event==='sample' && e.id==='A').tip='0'.repeat(64); },
    events=>{ events.find(e=>e.event.startsWith('caught ')).event='sample'; },
    events=>{ events.find(e=>e.event.startsWith('outage ')).event='sample'; },
  ]) {
    const {final,inspect} = fixture(t);
    change(final.events);
    inspect({valid:false});
  }
});

test('interrupted journals still reject reset process, network and recovery counters',t=>{
  for (const change of [
    r=>r.resources[2].daemon.cpuTicks=0,
    r=>r.resources[0].relay.rssKiB=-1,
    r=>r.resources[1].txBytes=0,
    r=>r.follower.outages=0,
    r=>r.cycles=5,
  ]) {
    const {rows,status,inspect} = fixture(t);
    status.status = 'interrupted';
    change(rows[1]);
    inspect({valid:false,terminal:false});
  }
});
