// Exercise the actual coordinator without launching daemons. Replay C's
// recorded replies, changing only the observations needed for each branch.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';

const replay = String.raw`
import copy, json, sys
from pathlib import Path
sys.path.insert(0, 'lab')
from reconnect import recover

scenario = sys.argv[1]
events = json.loads(Path('evidence/v0.9-dev.5/proc-wait.json').read_bytes())['events']
signed = next(e for e in events if e['event'].startswith('create '))
start = next(i for i,r in enumerate(events) if r['id']=='C' and r['event']=='reconnect')
rows = {(r['id'],r['event']): r for r in events[start:] if r['event']!='reconnect' or r is events[start]}
calls = []

class Role:
    def __init__(self, name):
        self.name = name

    def act(self, event):
        calls.append(self.name + ' ' + event)
        record = copy.deepcopy(rows[self.name,event])
        if event=='watch C 15000':
            watch = record['watch']
            if scenario=='present':
                record = copy.deepcopy(rows['B','watch C 45000'])
                record['watch']['budgetMs'] = 15000
            if scenario=='unknown': watch['state'] = 'unknown'
            if scenario=='short': watch['elapsedMs'] = 14999
            if scenario=='sparse': watch['samples'] = 5
            if scenario=='pause': watch['largestGapMs'] = 3001
            if scenario=='tip': watch['tip'] = '0'*64
            if scenario=='busy': record['connections'] = 2
            if scenario=='partial': watch.update(state='partial',firstMs=[50,None])
            if scenario=='error': raise OSError('simulated RPC failure')
        if event=='watch C 45000':
            if scenario=='lost': record['watch'].update(state='unobserved',digests=None)
            if scenario=='changed': record['watch']['peerId'] += 1
            if scenario=='wrong': record['watch']['digests'].reverse()
        if event=='relay' and scenario=='refused': raise OSError('simulated refusal')
        return record

try:
    recover(Role('B'), Role('C'), 'wait', signed)
    result = 'complete'
except (OSError, RuntimeError):
    result = 'aborted'
print(json.dumps([result,calls]))
`;

function outcome(scenario) {
  return JSON.parse(execFileSync('python3',['-B','-c',replay,scenario],{
    cwd:new URL('../',import.meta.url),encoding:'utf8',timeout:10_000,
  }));
}

const first = ['C reconnect','B watch C 15000'];
const retried = [...first,'C relay','B watch C 45000'];

test('the controller skips relay if the original pair is already present',()=>{
  assert.deepEqual(outcome('present'),['complete',[...first,'C pending']]);
});

test('the controller retries exactly once for a missing pair or parent-only observation',()=>{
  for (const scenario of ['absent','partial'])
    assert.deepEqual(outcome(scenario),['complete',[...retried,'C pending']]);
});

test('the controller never requests a relay on ambiguous or interrupted observations',()=>{
  for (const scenario of ['unknown','short','sparse','pause','tip','busy','error'])
    assert.deepEqual(outcome(scenario),['aborted',first],scenario);
});

test('the controller refuses a second retry on timeout, refusal, peer change or digest mismatch',()=>{
  for (const scenario of ['lost','changed','wrong'])
    assert.deepEqual(outcome(scenario),['aborted',retried],scenario);
  assert.deepEqual(outcome('refused'),['aborted',[...first,'C relay']]);
});
