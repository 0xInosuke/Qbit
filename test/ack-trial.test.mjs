import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

function run(script, ...args) {
  const output = execFileSync('python3', ['-I', '-B', '-c', script, ...args], {
    cwd: new URL('../', import.meta.url), encoding: 'utf8', stdio: 'pipe', timeout: 15_000,
  });
  assert.equal(output.trim(), 'PASS');
}

// Use real interpreters and kernel signals. Only the guest responses are
// fixtures. The extra pair at the same tip comes from the prior trial.
const trial = String.raw`
from contextlib import ExitStack
import json
from pathlib import Path
import signal
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace

sys.path.insert(0, 'lab')
from ack_trial import AckTrial

fork = sys.argv[1]
events = json.loads(Path('evidence/v0.12-dev.17', f'fork-{fork.lower()}-proc.json').read_bytes())['events']
events[39:39] = [events[36], events[38]]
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
    trial = AckTrial(lab, stack, path, fork)
    trial.nodes = {name: Guest(name) for name in 'ABC'}
    while len(lab.events) < len(events):
        row = events[len(lab.events)]
        trial.route(trial.nodes[row['id']], row['event'])
    assert [x['exit'] for x in trial.steps] == [75, 76, -signal.SIGKILL, -signal.SIGKILL, 0]
    assert [x['reads'] for x in trial.starts] == [[23, 27, 29, 32, 34], [36, 38], [39, 40]]
    assert json.loads(path.read_bytes()) == trial.current
    assert trial.commit['acknowledged'] is False and trial.commit['unchangedOnReplay'] is True
    write, replay = trial.steps[-2:]
    assert write['beforeSha256'] != write['afterSha256']
    assert write['afterSha256'] == replay['beforeSha256'] == replay['afterSha256']
    assert path.stat().st_ino == trial.original.st_ino
    assert path.stat().st_ctime_ns == trial.original.st_ctime_ns
    print('PASS')
`;

test('a stopped writer dies without replying and a third process confirms without a second write', () => {
  for (const fork of ['A', 'C']) run(trial, fork);
});

// Trace the actual file and directory sync calls. Stop at the signal
// boundary inside this interpreter so an ordering error is observable.
const ordering = String.raw`
from contextlib import redirect_stdout
import io
import json
import os
from pathlib import Path
import signal
import stat
import sys
from tempfile import TemporaryDirectory
from unittest.mock import patch

sys.path.insert(0, 'lab')
import payment_ack
from payment_controller import canonical

fault = sys.argv[1]
report = json.loads(Path('evidence/v0.12-dev.17/fork-a-proc.json').read_bytes())
intent = report['controller']['before']
confirmed = dict(intent, state='confirmed', height=105, blockHash=report['events'][36]['tip'])
steps = []
real_sync = os.fsync
real_replace = os.replace


class AtCheckpoint(Exception):
    pass


def sync(fd):
    kind = 'directory' if stat.S_ISDIR(os.fstat(fd).st_mode) else 'file'
    steps.append(kind)
    if kind == fault:
        raise OSError('sync failed')
    real_sync(fd)


def publish(source, target):
    steps.append('publish')
    return real_replace(source, target)


def stop(pid, sig):
    assert (pid, sig) == (os.getpid(), signal.SIGSTOP)
    steps.append('stop')
    raise AtCheckpoint()


with TemporaryDirectory() as directory:
    path = Path(directory) / 'intent.json'
    path.write_bytes(canonical(intent))
    path.chmod(0o600)
    output = io.StringIO()
    with (redirect_stdout(output), patch.object(payment_ack, 'final_pair', return_value=confirmed),
          patch.object(os, 'fsync', sync), patch.object(os, 'replace', publish), patch.object(os, 'kill', stop)):
        try:
            payment_ack.recover('C', path, pause_after_sync=True)
        except AtCheckpoint:
            assert fault == 'none' and steps == ['file', 'publish', 'directory', 'stop']
        except OSError as error:
            assert str(error) == 'sync failed'
            assert steps == {'file': ['file'], 'directory': ['file', 'publish', 'directory']}[fault]
        else:
            raise AssertionError('unexpected acknowledgement')
    lines = output.getvalue().splitlines()
    assert len(lines) == 1 and json.loads(lines[0])['mode'] == 'recover'
    assert path.read_bytes() == canonical(intent if fault == 'file' else confirmed)
    assert list(path.parent.iterdir()) == [path]
    print('PASS')
`;

test('the stop occurs only after file sync, atomic replacement and directory sync in order', () => {
  run(ordering, 'none');
});

test('a failed file or directory sync cannot yield an acknowledgement or a successful stop', () => {
  for (const fault of ['file', 'directory']) run(ordering, fault);
});
