import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

// Real CLI processes and a private journal. Only the node replies are fixtures.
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

fork, case = sys.argv[1:]
run = json.loads(Path('evidence/v0.12-dev.20', f'fork-{fork}-proc.json').read_bytes())
events = run['events']
miner, wallet = events[39:41]
intent = run['controller']['before']
confirmed = dict(intent, state='confirmed', height=105, blockHash=miner['tip'])
digest = hashlib.sha256(canonical(confirmed)).hexdigest()
assert digest == run['controller']['race']['journalSha256']

# Instrument only directory sync. An early sync by either contender is a
# failure, even if the process later stops without producing a receipt.
observe_sync = """
import os, runpy, signal, stat, sys
action = sys.argv.pop(1)
sync = os.fsync
def checked(fd):
    if stat.S_ISDIR(os.fstat(fd).st_mode):
        assert os.path.samestat(os.fstat(fd), os.stat('.'))
        if action == 'fail':
            print('sync failed', file=sys.stderr, flush=True)
            raise OSError('injected sync failure')
        os.kill(os.getpid(), signal.SIGSTOP)
        sync(fd)
        print('synced', file=sys.stderr, flush=True)
    else:
        sync(fd)
os.fsync = checked
sys.argv.pop(0)
runpy.run_path(sys.argv[0], run_name='__main__')
"""


def launch(*flags, trace=None):
    command = [sys.executable, '-I', '-B']
    if trace:
        command.extend(['-c', observe_sync, trace])
    command.extend([Path('lab/payment_concurrent.py').resolve(), wallet['id'], path, *flags])
    child = stack.enter_context(subprocess.Popen(
        command, cwd=path.parent, env={}, bufsize=0, stdin=subprocess.PIPE,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE))
    stack.callback(child.kill)
    return child


def lookup(child, mode, reply):
    expect(child, mode=mode, journalSha256=hashlib.sha256(path.read_bytes()).hexdigest())
    expect(child, node='B', command='lookup-return')
    deliver(child, reply)
    expect(child, node=wallet['id'], command='lookup-return')


def stopped_under_lock(child):
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        event = os.waitid(os.P_PID, child.pid, os.WSTOPPED | os.WEXITED | os.WNOHANG | os.WNOWAIT)
        if event:
            assert event.si_code == os.CLD_STOPPED and event.si_status == signal.SIGSTOP
            break
        time.sleep(0.005)
    else:
        raise AssertionError('missing stop before directory sync')
    assert not select.select([child.stdout, child.stderr], [], [], 0)[0]
    try:
        fcntl.flock(probe, fcntl.LOCK_SH | fcntl.LOCK_NB)
    except BlockingIOError:
        return
    raise AssertionError('no exclusive journal lock at the stop')


def interrupt(child):
    child.kill()
    assert child.wait(timeout=5) == -signal.SIGKILL
    assert child.stdout.read() == child.stderr.read() == b''


def crash_both():
    original = generation(path)
    writer = launch('--pause-both-before-sync', trace='fail')
    peer = launch('--pause-both-before-sync', trace='fail')
    lookup(writer, 'recover', events[36])
    lookup(peer, 'recover', miner)
    deliver(writer, events[38])
    stopped_under_lock(writer)
    saved = generation(path)
    assert saved[:2] != original[:2] and path.read_bytes() == canonical(confirmed)
    deliver(peer, wallet)
    expect(peer, waiting=True)
    interrupt(writer)
    stopped_under_lock(peer)
    assert generation(path) == saved
    interrupt(peer)
    fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
    fcntl.flock(probe, fcntl.LOCK_UN)
    assert generation(path) == saved and path.read_bytes() == canonical(confirmed)


def recover():
    saved = generation(path)
    before = path.read_bytes()
    if case == 'flags':
        for flag in ('--pause-before-directory-sync', '--pause-both-before-sync'):
            child = launch('--confirm-only', flag)
            assert child.wait(timeout=5) == 2 and child.stdout.read() == b''
    else:
        trace = {'crash': 'pause', 'sync-error': 'fail'}.get(case)
        child = launch('--confirm-only', trace=trace)
        if case != 'pending':
            lookup(child, 'confirm-only', miner)
            if case == 'swap':
                temp = path.with_suffix('.new')
                temp.write_bytes(before)
                temp.chmod(0o600)
                temp.replace(path)
                assert generation(path)[:2] != saved[:2]
                saved = generation(path)
            if case == 'eof':
                child.stdin.close()
            else:
                reply = dict(wallet, utxoHash=miner['branch']['orphan']) if case == 'conflict' else wallet
                deliver(child, reply)
        if case == 'crash':
            stopped_under_lock(child)
            assert generation(path) == saved
            child.send_signal(signal.SIGCONT)
            expect(child, result='confirmed', outcome='reused', journalSha256=digest,
                   generation=list(saved), directorySynced=True)
            assert child.wait(timeout=5) == 0
            assert child.stderr.read().splitlines() == [b'synced']
        else:
            assert child.wait(timeout=5) == 1
            errors = [b'sync failed'] if case == 'sync-error' else []
            assert child.stderr.read().splitlines() == [*errors, b'Concurrent recovery stopped.']
        assert child.stdout.read() == b''
    assert generation(path) == saved and path.read_bytes() == before
    assert list(path.parent.iterdir()) == [path]


with TemporaryDirectory() as directory, ExitStack() as stack:
    path = Path(directory) / 'intent.json'
    row = intent if case in ('pending', 'crash') else confirmed
    if case == 'stale':
        row = dict(confirmed, blockHash=miner['branch']['orphan'])
    path.write_bytes(canonical(row))
    path.chmod(0o600)
    probe = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
    stack.callback(os.close, probe)
    if case == 'crash':
        crash_both()
    recover()
    print('PASS')
`;

for (const [fork, scenario, title] of [
  ['a', 'crash', 'a cold reader checks wallet C and syncs the same file after both contenders die'],
  ['c', 'crash', 'a cold reader checks wallet A and syncs the same file after both contenders die'],
  ['a', 'pending', 'confirmation-only recovery refuses an unresolved intent before any lookup'],
  ['c', 'stale', 'fresh replies cannot validate a saved confirmation on the displaced block'],
  ['a', 'swap', 'a cold reader rejects an identical replacement during its wallet lookup'],
  ['c', 'conflict', 'a cold reader withholds success when the wallet disagrees with the miner'],
  ['a', 'eof', 'a visible confirmation cannot substitute for a missing wallet reply'],
  ['c', 'sync-error', 'a cold reader withholds success on directory sync failure'],
  ['a', 'flags', 'confirmation-only recovery cannot enable a contender stop flag'],
]) {
  test(title, () => {
    const output = execFileSync('python3', ['-I', '-B', '-c', exercise, fork, scenario], {
      cwd: new URL('../', import.meta.url), encoding: 'utf8', stdio: 'pipe', timeout: 30_000,
    });
    assert.equal(output.trim(), 'PASS');
  });
}
