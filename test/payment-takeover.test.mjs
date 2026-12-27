import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

// Only the miner and wallet replies are fixtures. Each worker has its own
// interpreter, pipes and directory descriptor. Drive the race by holding back
// the second wallet reply until the kernel reports the writer has stopped.
const exercise = String.raw`
from contextlib import ExitStack
import fcntl
import hashlib
import json
import os
from pathlib import Path
import select
import signal
import subprocess
import sys
from tempfile import TemporaryDirectory
import time

sys.path.insert(0, 'lab')
from payment_controller import canonical
from payment_supervisor import generation
from supervisor_trial import deliver, expect

fork, scenario = sys.argv[1:]
run = json.loads(Path('evidence/v0.12-dev.19', f'fork-{fork}-proc.json').read_bytes())
events = run['events']
intent = run['controller']['before']
confirmed = canonical(dict(intent, state='confirmed', height=105, blockHash=events[36]['tip']))
digest = hashlib.sha256(confirmed).hexdigest()
assert digest == run['controller']['steps'][-1]['afterSha256']

# A failing directory sync also detects an incorrectly placed checkpoint.
# A publisher that attempted the sync before stopping would already have exited.
fail_sync = """
import os, runpy, stat, sys
sync = os.fsync
def checked(fd):
    if stat.S_ISDIR(os.fstat(fd).st_mode):
        print('sync attempted', file=sys.stderr, flush=True)
        raise OSError('directory sync failed')
    sync(fd)
os.fsync = checked
sys.argv.pop(0)
runpy.run_path(sys.argv[0], run_name='__main__')
"""


def start(stack, path, miner, wallet, fail=False):
    command = [sys.executable, '-I', '-B']
    if fail:
        command.extend(['-c', fail_sync])
    command.extend([Path('lab/payment_concurrent.py').resolve(), wallet['id'], path,
                    '--pause-before-directory-sync'])
    child = stack.enter_context(subprocess.Popen(
        command, cwd=path.parent, env={}, bufsize=0,
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE))
    stack.callback(child.kill)
    expect(child, mode='recover', journalSha256=hashlib.sha256(path.read_bytes()).hexdigest())
    expect(child, node='B', command='lookup-return')
    deliver(child, miner)
    expect(child, node=wallet['id'], command='lookup-return')
    return child


def wait_for_stop(child):
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        event = os.waitid(os.P_PID, child.pid, os.WSTOPPED | os.WEXITED | os.WNOHANG | os.WNOWAIT)
        if event:
            assert event.si_code == os.CLD_STOPPED and event.si_status == signal.SIGSTOP
            return
        time.sleep(0.005)
    raise AssertionError('writer did not stop')


def receipt(child, outcome, saved):
    expect(child, result='confirmed', outcome=outcome, journalSha256=digest,
           generation=list(saved), directorySynced=True)
    assert child.wait(timeout=5) == 0
    assert child.stdout.read() == child.stderr.read() == b''


def withheld(child):
    assert child.wait(timeout=5) == 1
    assert child.stdout.read() == b''
    assert child.stderr.read().splitlines() == [b'sync attempted', b'Concurrent recovery stopped.']


with TemporaryDirectory() as directory, ExitStack() as stack:
    path = Path(directory) / 'intent.json'
    path.write_bytes(canonical(intent))
    path.chmod(0o600)
    original = generation(path)
    writer = start(stack, path, events[36], events[38], fail=scenario == 'writer-fails')
    reader = start(stack, path, events[39], events[40], fail=scenario == 'reader-fails')
    deliver(writer, events[38])
    wait_for_stop(writer)
    saved = generation(path)
    assert saved[:2] != original[:2] and path.read_bytes() == confirmed
    probe = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
    stack.callback(os.close, probe)
    try:
        fcntl.flock(probe, fcntl.LOCK_SH | fcntl.LOCK_NB)
    except BlockingIOError:
        pass
    else:
        raise AssertionError('writer lost the exclusive directory lock')

    deliver(reader, events[40])
    expect(reader, waiting=True)
    assert not select.select([writer.stdout, reader.stdout], [], [], 0)[0]
    if scenario in ('resume', 'writer-fails'):
        writer.send_signal(signal.SIGCONT)
        if scenario == 'resume':
            receipt(writer, 'published', saved)
        else:
            withheld(writer)
    else:
        writer.kill()
        assert writer.wait(timeout=5) == -signal.SIGKILL
        assert writer.stdout.read() == writer.stderr.read() == b''
    if scenario == 'reader-fails':
        withheld(reader)
        assert generation(path) == saved
        reader = start(stack, path, events[36], events[38])
        deliver(reader, events[38])
    receipt(reader, 'reused', saved)
    fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
    assert generation(path) == saved and path.read_bytes() == confirmed
    assert list(path.parent.iterdir()) == [path]
    print('PASS')
`;

for (const [fork, scenario, title] of [
  ['a', 'kill', 'wallet C reuses the same confirmation after the publisher is killed'],
  ['c', 'kill', 'wallet A reuses the same confirmation after the publisher is killed'],
  ['a', 'resume', 'a resumed writer and a waiting reader both sync the same generation'],
  ['c', 'writer-fails', 'the publisher stops before directory sync and withholds success on sync failure'],
  ['a', 'reader-fails', 'failed takeover withholds success until a fresh process syncs the same file'],
]) {
  test(title, () => {
    const output = execFileSync('python3', ['-I', '-B', '-c', exercise, fork, scenario], {
      cwd: new URL('../', import.meta.url), encoding: 'utf8', stdio: 'pipe', timeout: 30_000,
    });
    assert.equal(output.trim(), 'PASS');
  });
}
