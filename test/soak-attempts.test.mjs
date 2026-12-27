import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli=fileURLToPath(new URL('../lab/soak-attempts.py',import.meta.url));
const archive=JSON.parse(readFileSync(new URL('../evidence/v0.8/stability.json',import.meta.url)));
const records=archive.events.filter(r=>r.event==='measurement').map(({event,...r})=>r);
const last=records.at(-1).elapsed_seconds;

// Simulate process identity and concurrent reads without changing the fixture.
// Journal, resource, interval and terminal checks still run for every attempt.
const shim=`
import importlib.util as util, json, sys
from decimal import Decimal
from pathlib import Path
file, path, mode, *options = sys.argv[1:]
spec = util.spec_from_file_location('attempts',file)
m = util.module_from_spec(spec)
spec.loader.exec_module(m)
m.continuity.supervisor = lambda h, p: ('not_running',None) if h['pid']==8000001 else ('matched',1)
window = m.continuity.window
window.status.live_runner = lambda *_: True
if mode=='race':
    original = m.discover
    def race(base):
        m.discover = lambda *_: {}
        return original(base)
    m.discover = race
elif mode=='journal-race':
    original = window.read_prefix
    def race(report, header):
        rows = original(report, header)
        window.read_prefix = original
        return [b' ' + rows[0], *rows[1:]]
    window.read_prefix = race
elif mode=='compare':
    # Use the same observation time for sample age in both readers.
    now = m.continuity.time.time()
    m.continuity.time.time = lambda: now
    seen = []
    original = window.verified_rows
    def count(report):
        seen.append(report)
        return original(report)
    window.verified_rows = count
result = m.check(Path(path), snapshot=True) if options else m.check(Path(path))
if mode=='compare':
    base = Path(path)
    latest = base.with_name(base.stem+'-r2.json')
    assert seen == [base, latest]
    window.verified_rows = original
    assert result['continuity'] == m.continuity.check(latest)
    assert result['window'] == window.summarize(latest, Decimal('10'))
print(json.dumps(result))
`;

function setup(t) {
  const dir=mkdtempSync(join(tmpdir(),'qbit-attempts-'));
  t.after(()=>rmSync(dir,{force:true,recursive:true}));
  const base=join(dir,'check[1]');
  function attempt(number,{state='interrupted',age=10,hours=72,stopped=false,alter=()=>{}}={}) {
    const stem=number===1?base:base+'-r'+number;
    const rows=structuredClone(records);
    if (state==='pass') writeFileSync(stem+'.json',JSON.stringify(archive));
    else {
      const start=Date.now()-(age+last)*1000;
      for (const row of rows) Object.assign(row,{hours,pid:stopped?8000001:8000002,
        started_utc:new Date(start).toISOString(),observed_utc:new Date(start+row.elapsed_seconds*1000).toISOString()});
    }
    alter(rows);
    writeFileSync(stem+'.status.json',JSON.stringify({...rows.at(-1),status:state}));
    writeFileSync(stem+'.samples.jsonl',rows.map(row=>JSON.stringify(row)+'\n').join(''));
  }
  function run(mode='mock',expected=0,snapshot=false) {
    const contents=()=>readdirSync(dir).sort().map(name=>[name,readFileSync(join(dir,name),'utf8')]);
    const before=contents();
    const args=mode==='cli'?[cli,base+'.json']:['-c',shim,cli,base+'.json',mode];
    if (snapshot) args.push('--snapshot');
    const r=spawnSync('python3',['-B',...args],{encoding:'utf8',timeout:10_000});
    assert.ifError(r.error);
    assert.equal(r.status,expected,r.stderr);
    assert.equal(r.stderr,'');
    assert.doesNotMatch(r.stdout,/800000[12]|pid|secret|cookie|qbit-attempts|\/proc/i);
    assert.deepEqual(contents(),before);
    return JSON.parse(r.stdout);
  }
  const snapshot = (mode,expected) => run(mode,expected,true);
  return {run,snapshot,attempt,base};
}

function noCredit(row,state) {
  assert.equal(row.state,state);
  assert.ok(!Object.hasOwn(row,'continuity') && !Object.hasOwn(row,'window'));
  assert.deepEqual([row.live,row.active_attempt,row.completed_attempt,row.recorded_seconds,row.completed_hours],
    [false,null,null,0,0]);
}

test('the snapshot CLI preserves the default summary and gives a short pass no long-run credit', t => {
  const {attempt,run,snapshot} = setup(t);
  attempt(1,{state:'pass'});
  const {continuity,window,...summary} = snapshot('cli');
  assert.deepEqual(summary,run('cli'));
  assert.equal(summary.completed_attempt,1);
  assert.equal(continuity.supervisor,'not_required');
  assert.equal(continuity.live,false);
  assert.equal(continuity.timing.consistent,true);
  assert.deepEqual([summary.completed_hours,continuity.completed_hours,window.completed_hours],[0,0,0]);
  assert.equal(window.checkpoint_24h_verified,false);
  assert.equal(window.requested_minutes,10);
  assert.deepEqual(window.recent,window.full);
  assert.equal(window.full.last_elapsed_seconds,last);
});

test('a snapshot verifies each attempt once and uses only the live restart for timing and resources', t => {
  const {attempt,run,snapshot} = setup(t);
  attempt(1,{state:'running',age:380,stopped:true});
  attempt(2,{state:'running',alter:rows => {
    rows.at(-1).follower.bytes += 125;
    rows.at(-1).resources[1].relay.cpuTicks += 9;
  }});
  const {continuity,window,...summary} = snapshot('compare');
  assert.deepEqual(summary,run());
  assert.equal(summary.attempts[0].state,'not_running');
  assert.equal(summary.active_attempt,2);
  assert.equal(continuity.supervisor,'matched');
  assert.equal(continuity.observed_utc,summary.attempts[1].observed_utc);
  assert.equal(Date.parse(window.observed_utc),Date.parse(continuity.observed_utc));
  assert.deepEqual([summary.recorded_seconds,continuity.recorded_seconds,window.continuous_seconds],[last,last,last]);
  assert.deepEqual([window.full.samples,window.recent.samples,continuity.samples],Array(3).fill(records.length));
  assert.equal(window.full.follower.bytes,records.at(-1).follower.bytes - records[0].follower.bytes + 125);
});

test('a changing family or committed journal suppresses both snapshot reports', t => {
  const {attempt,snapshot} = setup(t);
  attempt(1,{state:'running'});
  noCredit(snapshot('race'),'changed_during_read');
  const changed = snapshot('journal-race');
  noCredit(changed,'inconclusive');
  assert.equal(changed.attempts[0].state,'changed_during_read');
});

test('missing, interrupted, overlapping and ambiguous attempts expose no snapshot', t => {
  const {attempt,snapshot} = setup(t);
  noCredit(snapshot('cli',1),'missing');
  attempt(1);
  noCredit(snapshot('cli',1),'interrupted');
  attempt(1,{state:'running',age:15});
  attempt(2,{state:'running'});
  noCredit(snapshot(),'overlap');
  attempt(1,{state:'running',age:70});
  noCredit(snapshot(),'ambiguous');
});

test('attempt observer credits a verified short completion without awarding long-run hours',t=>{
  const {attempt,run}=setup(t);
  attempt(1,{state:'pass'});
  const result=run('cli');
  assert.deepEqual([result.state,result.completed_attempt,result.completed_hours,result.recorded_seconds,result.live],
    ['pass',1,0,last,false]);
});

test('attempt observer keeps a dead supervisor separate from the fresh restart',t=>{
  const {attempt,run}=setup(t);
  attempt(1,{state:'running',age:380,stopped:true});
  attempt(2,{state:'running'});
  const result=run();
  assert.deepEqual(result.attempts.map(a=>[a.attempt,a.state,a.recorded_seconds]),
    [[1,'not_running',last],[2,'running',last]]);
  assert.deepEqual([result.live,result.active_attempt,result.recorded_seconds,result.completed_hours],[true,2,last,0]);
  noCredit(run('race'),'changed_during_read');
});

test('attempt observer refuses overlapping sample intervals, mixed targets and two live supervisors',t=>{
  const {attempt,run}=setup(t);
  attempt(1,{age:12});
  attempt(2,{state:'running'});
  noCredit(run(),'overlap');
  attempt(1,{age:70,hours:24});
  noCredit(run(),'ambiguous');
  attempt(1,{age:70,state:'running'});
  noCredit(run(),'ambiguous');
  attempt(1,{age:400,state:'running'});
  noCredit(run(),'ambiguous');
});

test('attempt observer fails closed for missing numbers, orphaned journals and noncanonical names',t=>{
  const {attempt,run,base}=setup(t);
  noCredit(run('cli',1),'missing');
  attempt(2);
  noCredit(run('cli',1),'missing');
  writeFileSync(base+'.samples.jsonl','secret');
  noCredit(run('cli',1),'inconclusive');
  writeFileSync(base+'-r02.status.json','secret');
  noCredit(run('cli',1),'inconclusive');
});

test('attempt observer verifies every numbered run in numeric order and rejects damaged history',t=>{
  const {attempt,run}=setup(t);
  for (let n=1;n<=10;n++) attempt(n,{age:20*(11-n)});
  const result=run('cli',1);
  noCredit(result,'interrupted');
  assert.deepEqual(result.attempts.map(a=>a.attempt),[1,2,3,4,5,6,7,8,9,10]);
  attempt(10,{state:'running'});
  assert.equal(run().active_attempt,10);
  attempt(3,{age:160,alter:rows=>{rows[1].elapsed_seconds=175;}});
  const corrupt=run();
  noCredit(corrupt,'inconclusive');
  assert.equal(corrupt.attempts[2].state,'sample_gap');
  assert.equal(corrupt.attempts.length,10);
});
