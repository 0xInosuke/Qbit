import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

// Run the real supervisor and child interpreters against local fixtures.
// A contradiction should stop the exchange before a worker can settle it.
const exercise = String.raw`
import json
import sys
from contextlib import ExitStack
from pathlib import Path
from tempfile import TemporaryDirectory
sys.path.insert(0, 'lab')
from controller_trial import Supervisor

scenario, change = sys.argv[1:]
hold = scenario == 'control'
archive = Path('evidence/v0.12-dev.11') / (scenario + '-proc.json')
events = json.loads(archive.read_bytes())['events']
start = next(i for i, row in enumerate(events) if row['event'] == 'retry-without-reply')
calls = []
rows = iter(events[start:])

class Guest:
    def __init__(self, name):
        self.name = name

    def act(self, command):
        row = next(rows)
        assert (row['id'], row['event']) == (self.name, command)
        calls.append(command)
        if command == 'recheck-relay':
            if change == 'peer':
                return dict(row, samePeer=False)
            if change == 'tip':
                return dict(row, tip='1' * 64)
            if change == 'pool':
                # Both observations are individually valid, but only one
                # shows the original payment. The run must stop on change.
                payment = events[start]
                return dict(row, pending=int(hold), sequence=1 + int(hold),
                            txid=payment['txid'] if hold else None,
                            signedDigest=payment['signedDigest'] if hold else None,
                            txReceivedBytes=5428 if hold else 0, retrySuppressed=hold)
        return row

with TemporaryDirectory() as directory, ExitStack() as stack:
    path = Path(directory) / 'intent.json'
    supervisor = Supervisor(None, stack, path, hold, interrupt_receipt=True)
    supervisor.payment = {k: events[start][k] for k in ('txid', 'signedDigest')}
    try:
        for row in events[start:]:
            # The supervisor requests these extra samples inside the
            # ordinary spend steps, as it does in the live trial.
            if row['event'] not in ('recheck-late', 'recheck-relay'):
                supervisor.route(Guest(row['id']), row['event'])
    except RuntimeError as error:
        assert str(error) in ('miner changed across controller restart', 'inconsistent tip')
    else:
        raise AssertionError('inconsistent observation accepted')
    assert supervisor.evidence['restart']['signal'] == 'SIGKILL'
    assert 'result' not in supervisor.evidence
    assert supervisor.pending_digest() == supervisor.evidence['beforeSha256']
    print(json.dumps(calls))
`;

for (const mode of ['single', 'control']) {
  test('inconsistent fresh reads preserve the unknown journal in the ' + mode + ' trial', () => {
    for (const change of ['peer', 'tip', 'pool']) {
      const output = execFileSync('python3', ['-B', '-c', exercise, mode, change], {
        cwd: new URL('../', import.meta.url), encoding: 'utf8', timeout: 15_000,
      });
      const calls = JSON.parse(output);
      assert.equal(calls.at(-1), 'recheck-relay');
      assert.deepEqual(calls.filter(name => name.startsWith('retry')), ['retry-without-reply']);
    }
  });
}
