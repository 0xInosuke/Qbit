import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

// Replay native observations through real observer pipes. Inject faults
// into the supervisor between reads without starting another network.
const scenario = String.raw`
from contextlib import ExitStack
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace

sys.path.insert(0, 'lab')
from bounded_trial import BoundedSupervisor

fault, fork = sys.argv[1:]
archive = Path('evidence/v0.12-dev.15', f'fork-{fork.lower()}-proc.json')
events = json.loads(archive.read_bytes())['events']
start = next(i for i, row in enumerate(events) if row['id'] == 'C' and row['event'] == 'spend-pending')
lab = SimpleNamespace(events=events[:start])

class Guest:
    def __init__(self, name):
        self.name = name

    def act(self, command):
        row = events[len(lab.events)]
        assert (row['id'], row['event']) == (self.name, command)
        lab.events.append(row)
        if fault == 'block' and command == 'remine':
            return dict(row, tip=supervisor.miner['tip'])
        return row

with TemporaryDirectory() as directory, ExitStack() as stack:
    path = Path(directory) / 'intent.json'
    supervisor = BoundedSupervisor(lab, stack, path, fork)
    supervisor.nodes = {name: Guest(name) for name in 'ABC'}
    try:
        while len(lab.events) < len(events):
            row = events[len(lab.events)]
            if row['event'] == 'reconfirmed' and row['id'] == 'B':
                assert [step['exit'] for step in supervisor.steps] == [75, 76]
                if fault == 'repeat':
                    supervisor.start('rolled-back')
                if fault == 'replace':
                    copy = path.with_name('replacement.json')
                    copy.write_bytes(path.read_bytes())
                    copy.chmod(0o600)
                    copy.replace(path)
            supervisor.route(supervisor.nodes[row['id']], row['event'])
    except RuntimeError as error:
        assert json.loads(path.read_bytes()) == supervisor.before
        print(error)
    else:
        assert [step['exit'] for step in supervisor.steps] == [75, 76, 0]
        assert json.loads(path.read_bytes())['blockHash'] == events[-1]['tip']
        print('confirmed')
`;

function replay(fault, expected) {
  for (const fork of ['A', 'C']) {
    const result = execFileSync('python3', ['-I', '-B', '-c', scenario, fault, fork], {
      cwd: new URL('../', import.meta.url), encoding: 'utf8', timeout: 10000,
    });
    assert.equal(result.trim(), expected);
  }
}

test('a clean final observation still settles the original signed return', () => {
  replay('none', 'confirmed');
});

test('the retry cannot use a wallet block different from the one just mined', () => {
  replay('block', 'unexpected extension');
});

test('deferral cannot enter another automatic retry', () => {
  replay('repeat', 'unexpected read after retry limit');
});

test('even a byte-identical journal replacement breaks continuity before the final read', () => {
  replay('replace', 'premature journal change');
});
