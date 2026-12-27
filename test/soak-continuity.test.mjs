import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../lab/soak-continuity.py',import.meta.url));
const archive = readFileSync(new URL('../evidence/v0.8/stability.json',import.meta.url),'utf8');

// Model Linux process metadata in a temporary tree. Never launch a supervisor,
// signal another process or depend on the state of a live exercise.
const simulated = `
import importlib.util as util, json, os, sys, time
from pathlib import Path
file, report, case = sys.argv[1:]
spec = util.spec_from_file_location('continuity',file)
m = util.module_from_spec(spec)
spec.loader.exec_module(m)
report = Path(report)
m.PROC = report.parent / 'proc'
m.PROC.mkdir()
m.window.status.live_runner = lambda *_: True
if case != 'missing':
    proc = m.PROC / '987654321'
    proc.mkdir()
    (proc / 'exe').symlink_to(sys.executable)
    (proc / 'cwd').symlink_to(m.SUPERVISOR.parent)
    state = case if case in ('R','T','t','Z','D') else 'S'
    age = 1 if case == 'newer' else 600
    ticks = int((time.clock_gettime(time.CLOCK_BOOTTIME)-age)*os.sysconf('SC_CLK_TCK'))
    (proc / 'stat').write_text('987654321 (name ) with space) '+state+' '+'0 '*18+str(ticks))
    path = 'other.json' if case == 'wrong' else str(report)
    flags = ['--hours','24' if case == 'wrong_hours' else '72']
    args = [sys.executable,'-B','stability.py','tools','daemon',path,*flags]
    (proc / 'cmdline').write_bytes(b'\\0'.join(s.encode() for s in args)+b'\\0')
print(json.dumps(m.check(report)))
`;

function observe(t,{mode='pass',age=1,alter=()=>{},sim,code=0}={}) {
  const dir = mkdtempSync(join(tmpdir(),'qbit-continuity-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path = join(dir,'copy.json');
  const rows = JSON.parse(archive).events.filter(e=>e.event==='measurement').map(({event,...r})=>r);
  if (mode === 'running') {
    const start = Date.now()-(rows.at(-1).elapsed_seconds+age)*1000;
    for (const r of rows) Object.assign(r,{
      hours:72,pid:987654321,started_utc:new Date(start).toISOString(),
      observed_utc:new Date(start+r.elapsed_seconds*1000).toISOString(),
    });
  }
  alter(rows);
  writeFileSync(path,archive);
  writeFileSync(join(dir,'copy.status.json'),JSON.stringify({...rows.at(-1),status:mode}));
  writeFileSync(join(dir,'copy.samples.jsonl'),rows.map(r=>JSON.stringify(r)+'\n').join(''));
  const args = sim ? ['-c',simulated,cli,path,sim] : [cli,path];
  const reply = spawnSync('python3',['-B',...args],{encoding:'utf8',stdio:['ignore','pipe','pipe']});
  assert.ifError(reply.error);
  assert.equal(reply.status,code,reply.stderr);
  assert.equal(reply.stderr,'');
  assert.doesNotMatch(reply.stdout,/987654321|pid|cookie|secret|\/proc|qbit-continuity/i);
  return JSON.parse(reply.stdout);
}

test('a finished short exercise is historical with no live or long-run credit',t=>{
  const r = observe(t);
  assert.deepEqual([r.state,r.live,r.recorded_seconds,r.completed_hours],['pass',false,11.13,0]);
  assert.equal(r.timing.consistent,true);
  assert.equal(r.timing.max_elapsed_gap_seconds,4.24);
  const old = observe(t,{mode:'interrupted',code:1});
  assert.deepEqual([old.state,old.live,old.completed_hours],['interrupted',false,0]);
});

test('a fresh journal still needs a matching, unsuspended supervisor', {skip:process.platform!=='linux'},t=>{
  for (const [sim,state,supervisor] of [
    ['R','running','matched'],['S','running','matched'],['T','suspended','suspended'],
    ['t','suspended','suspended'],['Z','not_running','not_running'],['D','blocked','blocked'],
    ['missing','not_running','not_running'],['newer','inconclusive','started_too_late'],
    ['wrong','inconclusive','identity_mismatch'],['wrong_hours','inconclusive','identity_mismatch'],
  ]) {
    const r = observe(t,{mode:'running',sim});
    assert.deepEqual([r.state,r.supervisor,r.live,r.completed_hours],[state,supervisor,state==='running',0]);
  }
  const old = observe(t,{mode:'running',sim:'S',age:175});
  assert.deepEqual([old.state,old.live,old.supervisor],['stale',false,'matched']);
});

test('a local clock reversal or a missing monotonic interval blocks credit',t=>{
  const reversal = observe(t,{mode:'interrupted',code:1,alter:rows=>{
    rows[1].observed_utc = rows[0].observed_utc;
  }});
  assert.deepEqual([reversal.state,reversal.timing.consistent,reversal.live],['clock_gap',false,false]);
  const gap = observe(t,{mode:'interrupted',code:1,alter:rows=>{ rows[1].elapsed_seconds=170; }});
  assert.deepEqual(gap,{state:'sample_gap',live:false,completed_hours:0});
});
