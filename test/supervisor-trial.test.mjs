import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

// Substitute guest replies only. Exercise the actual supervisor, delegates,
// journal and signal boundary even on hosts without the private daemon.
const scenario = String.raw`
from contextlib import ExitStack
import json
from pathlib import Path
import signal
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace

sys.path.insert(0, 'lab')
from supervisor_trial import Trial

fork, fault = sys.argv[1:]
archive = Path('evidence/v0.12-dev.16', f'fork-{fork.lower()}-proc.json')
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
        return row


class ObservedTrial(Trial):
    def open_supervisor(self, mode):
        if mode == 'recover':
            assert self.first.returncode == -signal.SIGKILL
            assert self.first.stdin.closed and self.first.stdout.closed
            if fault == 'replace':
                other = self.path.with_suffix('.copy')
                other.write_bytes(self.path.read_bytes())
                other.chmod(0o600)
                other.replace(self.path)
        super().open_supervisor(mode)
        if mode == 'start':
            self.first = self.child
        else:
            assert self.child is not self.first
            assert self.child.args[4:] == ['recover', self.online, self.path]


with TemporaryDirectory() as directory, ExitStack() as stack:
    path = Path(directory) / 'intent.json'
    trial = ObservedTrial(lab, stack, path, fork)
    trial.nodes = {name: Guest(name) for name in 'ABC'}
    try:
        while len(lab.events) < len(events):
            row = events[len(lab.events)]
            trial.route(trial.nodes[row['id']], row['event'])
    except RuntimeError as error:
        assert fault == 'replace' and str(error) == 'premature journal change'
        assert len(lab.events) == 36 and json.loads(path.read_bytes()) == trial.before
        print('rejected')
    else:
        assert [item['exit'] for item in trial.steps] == [75, 76, -signal.SIGKILL, 0]
        assert [item['reads'] for item in trial.starts] == [[23, 27, 29, 32, 34], [36, 38]]
        assert json.loads(path.read_bytes()) == dict(trial.before, state='confirmed',
                                                    height=105, blockHash=events[36]['tip'])
        print('confirmed')
`;

for (const [fault, description, expected] of [
  ['none', 'the harness closes both old pipes and starts recovery with only a wallet role and path', 'confirmed'],
  ['replace', 'the harness catches a byte-identical journal replacement between supervisors', 'rejected'],
]) {
  test(description, () => {
    for (const fork of ['A', 'C']) {
      const result = execFileSync('python3', ['-I', '-B', '-c', scenario, fork, fault], {
        cwd: new URL('../', import.meta.url), encoding: 'utf8', stdio: 'pipe', timeout: 15_000,
      });
      assert.equal(result.trim(), expected);
    }
  });
}
