import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

function run(script, ...args) {
  const output = execFileSync('python3', ['-I', '-B', '-c', script, ...args], {
    cwd: new URL('../', import.meta.url), encoding: 'utf8', stdio: 'pipe', timeout: 20_000,
  });
  assert.equal(output.trim(), 'PASS');
}

// Only the native responses are fixtures. The interpreters, journal, pipes,
// supervisor interruption and directory lock are real.
const trial = String.raw`
from contextlib import ExitStack
import json
from pathlib import Path
import signal
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace

sys.path.insert(0, 'lab')
from concurrent_trial import ConcurrentTrial

fork, mode = sys.argv[1:]
archive = {'cold': 'v0.12-dev.20', 'takeover': 'v0.12-dev.19', 'ordinary': 'v0.12-dev.18'}[mode]
events = json.loads(Path('evidence', archive, f'fork-{fork.lower()}-proc.json').read_bytes())['events']
if mode == 'cold':
    # The fresh interpreter must issue both requests even on a stable tip.
    events[41:41] = events[39:41]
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


with TemporaryDirectory() as directory, ExitStack() as stack:
    path = Path(directory) / 'intent.json'
    trial = ConcurrentTrial(lab, stack, path, fork)
    trial.takeover = mode == 'takeover'
    trial.cold_restart = mode == 'cold'
    trial.nodes = {name: Guest(name) for name in 'ABC'}
    while len(lab.events) < len(events):
        row = events[len(lab.events)]
        trial.route(trial.nodes[row['id']], row['event'])
    exits = [0, 0]
    outcomes = ['published', 'reused']
    reads = [[23, 27, 29, 32, 34], [36, 38], [39, 40]]
    if trial.cold_restart:
        exits = [-signal.SIGKILL, -signal.SIGKILL, 0]
        outcomes = ['peer-interrupted', 'writer-interrupted']
        reads.append([41, 42])
        writer = trial.fault['writer']
        assert trial.race['outcomes'][writer] == 'writer-interrupted'
        assert trial.fault['peer'] == 1 - writer
        assert trial.fault['acknowledged'] == [False, False]
        assert trial.fault['directorySynced'] is True and trial.fault['sameFile'] is True
        assert trial.fault['outcome'] == 'reused'
        assert trial.starts[-1]['mode'] == 'confirm-only'
        assert trial.starts[-1]['journalSha256'] == trial.race['journalSha256']
        assert trial.steps[-1]['beforeSha256'] == trial.steps[-1]['afterSha256'] == trial.fault['journalSha256']
    if trial.takeover:
        writer = trial.fault['writer']
        exits[writer] = -signal.SIGKILL
        outcomes[0] = 'interrupted'
        assert trial.race['outcomes'][writer] == 'interrupted'
        assert trial.fault == dict(checkpoint='after-replace-before-directory-sync',
                                   writer=writer, survivor=1 - writer, stop='SIGSTOP', signal='SIGKILL',
                                   lockHeld=True, acknowledged=False, directorySynced=True,
                                   journalSha256=trial.steps[-1]['afterSha256'])
    assert [x['exit'] for x in trial.steps] == [75, 76, -signal.SIGKILL, *exits]
    assert [x['exit'] for x in trial.starts[1:]] == exits
    assert [x['reads'] for x in trial.starts] == reads
    assert trial.starts[1]['journalSha256'] == trial.starts[2]['journalSha256'] == trial.steps[0]['beforeSha256']
    assert trial.race['blocked'] == [0, 1] and trial.race['sameFile'] is True
    assert sorted(trial.race['outcomes']) == outcomes
    assert json.loads(path.read_bytes()) == trial.current
    print('PASS')
`;

test('two live recoveries must both encounter the lock before the harness releases them', () => {
  for (const fork of ['A', 'C']) run(trial, fork, 'ordinary');
});

test('the surviving contender finishes after a real stop and kill under the journal lock', () => {
  for (const fork of ['A', 'C']) run(trial, fork, 'takeover');
});

test('only a fresh reader can finish once both contenders die before directory sync', () => {
  for (const fork of ['A', 'C']) run(trial, fork, 'cold');
});

test('an unlocked directory or a shared reader cannot prove that the writer still holds the lock', () => {
  run(String.raw`
import fcntl
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory

sys.path.insert(0, 'lab')
from concurrent_trial import check_exclusive_lock

with TemporaryDirectory() as directory:
    handle = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
    try:
        for mode in (fcntl.LOCK_UN, fcntl.LOCK_SH):
            fcntl.flock(handle, mode)
            try:
                check_exclusive_lock(Path(directory))
            except RuntimeError as error:
                assert 'released' in str(error)
            else:
                raise AssertionError('missing exclusive lock was accepted')
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        check_exclusive_lock(Path(directory))
    finally:
        os.close(handle)
print('PASS')
`);
});

// Trace synchronization while retaining real filesystem operations. Holding
// an unrelated descriptor verifies that the timeout leaves the record alone.
const storage = String.raw`
from contextlib import redirect_stdout
import fcntl
import io
import json
import os
from pathlib import Path
import stat
import sys
from tempfile import TemporaryDirectory
from unittest.mock import patch

sys.path.insert(0, 'lab')
import payment_concurrent as worker
from payment_controller import canonical

case = sys.argv[1]
run = json.loads(Path('evidence/v0.12-dev.18/fork-a-proc.json').read_bytes())
intent = run['controller']['before']
confirmed = dict(intent, state='confirmed', height=105, blockHash=run['events'][36]['tip'])
steps = []
real_sync = os.fsync
real_replace = os.replace


def sync(fd):
    kind = 'directory' if stat.S_ISDIR(os.fstat(fd).st_mode) else 'file'
    steps.append(kind)
    if case == kind:
        raise OSError('sync failure')
    if case == 'substitution' and kind == 'directory':
        replacement = path.with_suffix('.copy')
        replacement.write_bytes(path.read_bytes())
        replacement.chmod(0o600)
        real_replace(replacement, path)
    real_sync(fd)


def publish(source, target):
    steps.append('publish')
    real_replace(source, target)


with TemporaryDirectory() as directory:
    path = Path(directory) / 'intent.json'
    path.write_bytes(canonical(intent))
    path.chmod(0o600)
    original = worker.generation(path)
    output = io.StringIO()
    if case == 'timeout':
        owner = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
        contender = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
        try:
            fcntl.flock(owner, fcntl.LOCK_EX)
            with redirect_stdout(output):
                try:
                    worker.acquire(contender, timeout=0)
                except TimeoutError:
                    pass
                else:
                    raise AssertionError('lock was not exclusive')
            assert json.loads(output.getvalue()) == {'waiting': True}
            assert worker.generation(path) == original
        finally:
            os.close(contender)
            os.close(owner)
    else:
        with (redirect_stdout(output), patch.object(worker, 'final_pair', return_value=confirmed),
              patch.object(os, 'fsync', sync), patch.object(os, 'replace', publish)):
            try:
                worker.recover('C', path)
            except OSError as error:
                assert str(error) == 'sync failure'
                assert len(output.getvalue().splitlines()) == 1
            except ValueError as error:
                assert case == 'substitution' and str(error) == 'invalid controller state'
                assert len(output.getvalue().splitlines()) == 1
            else:
                assert case == 'ok'
                assert json.loads(output.getvalue().splitlines()[-1])['outcome'] == 'published'
            if case == 'file':
                assert steps == ['file'] and worker.generation(path) == original
                assert path.read_bytes() == canonical(intent)
            else:
                assert steps == ['file', 'publish', 'directory']
                assert path.read_bytes() == canonical(confirmed)
                published = worker.generation(path)
                case = 'ok'
                worker.recover('C', path)
                assert json.loads(output.getvalue().splitlines()[-1])['outcome'] == 'reused'
                assert worker.generation(path) == published
                assert steps == ['file', 'publish', 'directory', 'directory']
    assert list(path.parent.iterdir()) == [path]
    print('PASS')
`;

for (const [scenario, title] of [
  ['timeout', 'a busy directory lock times out without changing the intent'],
  ['file', 'a failed file sync prevents publication and acknowledgement'],
  ['directory', 'directory sync failure withholds success and a later reader syncs without rewriting'],
  ['substitution', 'replacing a confirmation with identical bytes during directory sync withholds success'],
  ['ok', 'only the publishing process syncs the confirmation file and replaces the intent'],
]) {
  test(title, () => run(storage, scenario));
}
