// Only the archived short run is copied. No test launches a supervisor or VM.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const reader = fileURLToPath(new URL('../lab/soak-window.py',import.meta.url));
const archive = readFileSync(new URL('../evidence/v0.8/stability.json',import.meta.url),'utf8');

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),'qbit-window-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const report = join(dir,'run.json');
  const rows = JSON.parse(archive).events.filter(e=>e.event==='measurement').map(({event,...r})=>r);
  writeFileSync(report,archive);
  function run({minutes,status='pass',tail='',invalid=false,race=false}={}) {
    writeFileSync(join(dir,'run.samples.jsonl'),rows.map(r=>JSON.stringify(r)+'\n').join('')+tail);
    writeFileSync(join(dir,'run.status.json'),JSON.stringify({...rows.at(-1),status}));
    const command = race ? ['-c',raceScript,reader,report] : [reader,report];
    if (minutes !== undefined) command.push('--minutes',String(minutes));
    const result = spawnSync('python3',['-B',...command],{encoding:'utf8',timeout:8000,stdio:['ignore','pipe','pipe']});
    assert.ifError(result.error);
    if (invalid) {
      assert.equal(result.status,1);
      assert.equal(result.stdout,'');
      assert.equal(result.stderr.trim(),'Unable to verify a consistent stability window.');
      return;
    }
    assert.equal(result.status,0,result.stderr);
    assert.doesNotMatch(result.stdout,/pid|secret|tip|cookie/i);
    return JSON.parse(result.stdout);
  }
  return {rows,run};
}

test('resource intervals use only measured endpoints, including role-specific deltas',t=>{
  const {rows,run} = fixture(t);
  const {full,recent,completed_hours,continuous_seconds,checkpoint_24h_verified} = run({minutes:0.1});
  assert.deepEqual([completed_hours,continuous_seconds,checkpoint_24h_verified],[0,11.13,false]);
  assert.deepEqual([full.samples,full.interval_seconds,full.cycles],[3,7.64,2]);
  assert.deepEqual([recent.first_sample,recent.last_sample,recent.interval_seconds],[2,3,4.24]);
  assert.deepEqual(recent.follower,{rounds:3,outages:1,received:2,duplicate:0,bytes:2188});
  assert.deepEqual(run().recent,full);
  for (const [index,key] of ['A','B','C'].entries()) {
    const node = recent.nodes[key];
    const start = rows[1].resources[index], end = rows[2].resources[index];
    for (const [name,source] of [['rx_bytes','rxBytes'],['tx_bytes','txBytes'],['disk_growth_bytes','usedDiskBytes']])
      assert.equal(node[name],end[source]-start[source]);
    for (const [name,source] of [['cpu_ticks','cpuTicks'],['read_bytes','readBytes'],
      ['write_bytes','writeBytes'],['rss_delta_kib','rssKiB']]) {
      let sum = 0;
      for (const role of ['daemon','relay']) {
        const delta = end[role][source]-start[role][source];
        assert.equal(node.processes[role][name],delta);
        sum += delta;
      }
      assert.equal(node[name],sum);
    }
    const rss = r=>r.daemon.rssKiB+r.relay.rssKiB;
    assert.equal(node.peak_rss_kib,Math.max(rss(start),rss(end)));
    assert.ok(Math.abs(node.cpu_ticks_per_second-node.cpu_ticks/4.24)<=0.00051);
  }
});

test('one sample supplies no rate and uncommitted appends earn no coverage',t=>{
  const {run,rows} = fixture(t);
  rows.at(-1).unrelated = 'secret';
  const summary = run({minutes:0.01,status:'interrupted',tail:'{"partial":'});
  assert.deepEqual([summary.state,summary.samples,summary.completed_hours],['interrupted',3,0]);
  const {recent} = summary;
  assert.deepEqual([recent.samples,recent.interval_seconds,recent.nodes.B.cpu_ticks_per_second],[1,0,null]);
  assert.equal(recent.nodes.A.rx_bytes,0);
});

test('window reports positive duplicate growth and falling resident or disk usage',t=>{
  const {rows,run} = fixture(t);
  rows[2].follower.duplicate = 1;
  rows[2].resources[1].usedDiskBytes = rows[1].resources[1].usedDiskBytes - 4096;
  rows[2].resources[1].relay.rssKiB = rows[1].resources[1].relay.rssKiB - 4;
  const {recent} = run({minutes:0.1,status:'interrupted'});
  assert.equal(recent.follower.duplicate,1);
  assert.equal(recent.nodes.B.disk_growth_bytes,-4096);
  assert.equal(recent.nodes.B.processes.relay.rss_delta_kib,-4);
});

test('interrupted runs reject mixed identities, counter resets and impossible follower deltas',t=>{
  for (const change of [
    r=>r.pid++,r=>r.elapsed_seconds=6.891,r=>r.resources[1].relay.cpuTicks=0,
    r=>r.resources[2].txBytes=0,r=>r.follower.duplicate=1,r=>r.follower.rounds=1,
    r=>r.follower.bytes=-1,r=>r.follower.outages=true,r=>r.follower.received=0,
  ]) {
    const {run,rows} = fixture(t);
    change(rows[1]);
    run({status:'interrupted',invalid:true});
  }
  const {run} = fixture(t);
  for (const minutes of [0,-1,'NaN','Infinity']) run({minutes,invalid:true});
  run({tail:'{}\n',invalid:true});
});

// Deterministically simulate an earlier row being replaced immediately after
// the underlying validator returns. The last row and status are unchanged.
const raceScript = `
import importlib.util as util, sys
from pathlib import Path
from decimal import Decimal
spec = util.spec_from_file_location('window',sys.argv[1])
module = util.module_from_spec(spec)
spec.loader.exec_module(module)
inspect = module.status.inspect
def race(path):
    result = inspect(path)
    journal = path.with_suffix('.samples.jsonl')
    journal.write_bytes(b' ' + journal.read_bytes())
    return result
module.status.inspect = race
try:
    module.summarize(Path(sys.argv[2]), Decimal('10'))
except ValueError as error:
    assert str(error) == 'sample set changed'
    raise SystemExit('Unable to verify a consistent stability window.')
`;

test('an unchanged status cannot hide a concurrently replaced journal prefix',t=>{
  fixture(t).run({race:true,invalid:true});
});
