import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

// These fixtures run the actual controllers over pipes. Change the
// supervisor's inputs before the inspector can commit a decision.
const scenario = String.raw`
import json
import sys
from contextlib import ExitStack
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
sys.path.insert(0, 'lab')
from controller_trial import SettlementSupervisor

fault = sys.argv[1]
hold = fault == 'advanced'
mode = 'control' if hold else 'double'
trace = json.loads(Path('evidence/v0.12-dev.11', mode + '-vm.json').read_bytes())['events']
start = next(i for i, row in enumerate(trace) if row['event'] == 'retry-without-reply')
# Unlike the immediate recheck trial, the pool reply is never delivered.
events = [row for row in trace[start:] if row['event'] != 'recheck-relay']
lab = SimpleNamespace(events=[])

class Guest:
    def __init__(self, name):
        self.name = name

    def act(self, command):
        row = events[len(lab.events)]
        assert (row['id'], row['event']) == (self.name, command)
        lab.events.append(row)
        if command == 'remine' and fault == 'missing':
            return dict(row, pending=1)
        if command == 'reconfirmed' and self.name == 'B':
            if fault == 'changed':
                return dict(row, boot=events[0]['boot'])
            if fault == 'fork':
                return dict(row, branch=dict(row['branch'], block104=row['branch']['orphan']))
        if command == 'recheck-replacement' and fault == 'advanced':
            return dict(row, tip='a' * 64)
        return row

with TemporaryDirectory() as directory, ExitStack() as stack:
    path = Path(directory) / 'intent.json'
    supervisor = SettlementSupervisor(lab, stack, path, hold, interrupt_receipt=True)
    supervisor.payment = {key: events[0][key] for key in ('txid', 'signedDigest')}
    try:
        for row in events:
            if row['event'] == 'recheck-late':
                continue  # the supervisor issues this read inside relay-received
            if row['event'] == 'relay-sent' and fault == 'repeat':
                supervisor.route(Guest('C'), 'retry-without-reply')
            supervisor.route(Guest(row['id']), row['event'])
    except RuntimeError as error:
        assert 'restart' in supervisor.evidence and 'result' not in supervisor.evidence
        supervisor.pending_digest()
        assert sum(row['event'] == 'retry-without-reply' for row in lab.events) == 1
        print(error)
    else:
        raise AssertionError('settlement accepted an inconsistent trace')
`;

for (const [fault, reason] of [
  ['missing', 'missing settlement block'],
  ['changed', 'miner changed while offline'],
  ['fork', 'settlement is not on the expected branch'],
  ['advanced', 'control chain advanced'],
  ['repeat', 'unexpected activity during outage'],
]) {
  test('settlement keeps the pending journal on ' + reason, () => {
    const output = execFileSync('python3', ['-B', '-c', scenario, fault], {
      cwd: new URL('../', import.meta.url), encoding: 'utf8', timeout: 15_000,
    });
    assert.equal(output.trim(), reason);
  });
}
