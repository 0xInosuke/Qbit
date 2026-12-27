"""Reconcile the same private payment in independent recovery processes."""
import argparse
from enum import Enum, auto
import fcntl
import hashlib
import json
import os
from pathlib import Path
import signal
import stat
import sys
from tempfile import NamedTemporaryFile
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
from payment_ack import read_intent
from payment_controller import canonical, identity, require
from payment_supervisor import final_pair, generation


class Mode(Enum):
    RECOVER = auto()
    STOP_WRITER = auto()
    STOP_BOTH = auto()
    CONFIRM_ONLY = auto()


def journal_hash(row):
    return hashlib.sha256(canonical(row)).hexdigest()


def acquire(directory, timeout=10):
    """Wait for a cooperating writer without blocking indefinitely."""
    deadline = time.monotonic() + timeout
    reported = False
    while True:
        try:
            fcntl.flock(directory, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return
        except BlockingIOError:
            if not reported:
                print(json.dumps(dict(waiting=True)), flush=True)
                reported = True
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError('Payment journal is busy.')
            time.sleep(min(0.01, remaining))


def publish(path, original, confirmed):
    """The caller holds the directory lock through the directory sync."""
    temp = NamedTemporaryFile(dir=path.parent, delete=False)
    try:
        with temp:
            temp.write(canonical(confirmed))
            temp.flush()
            os.fsync(temp.fileno())
        require(generation(path) == original)
        os.replace(temp.name, path)
    finally:
        Path(temp.name).unlink(missing_ok=True)


def settle(directory, path, original, intent, observed, *, mode=Mode.RECOVER):
    if mode is Mode.CONFIRM_ONLY:
        require(intent['state'] == 'confirmed' and intent == observed)
    acquire(directory)
    require(os.path.samestat(os.fstat(directory), path.parent.lstat()))
    current = generation(path)
    saved = read_intent(path)
    require(generation(path) == current)

    if current == original and intent['state'] == 'unknown':
        require(saved == intent)
        publish(path, original, observed)
        current = generation(path)
        require(current[:2] != original[:2])
        outcome = 'published'
    else:
        # Only an atomic transition from this intent to exactly the observed
        # confirmation is allowed. A changed pending record is never retryable.
        if intent['state'] == 'unknown':
            require(current[:2] != original[:2])
        else:
            require(current == original and intent == observed)
        require(saved == observed)
        outcome = 'reused'

    if mode is Mode.STOP_BOTH or (mode is Mode.STOP_WRITER and outcome == 'published'):
        # Fault injection stops the worker under the lock, before any receipt.
        os.kill(os.getpid(), signal.SIGSTOP)

    # A previous writer could have exited between rename and directory sync.
    # Repeat the sync on reuse without rewriting the visible confirmation.
    os.fsync(directory)
    require(read_intent(path) == observed and generation(path) == current)
    require(os.path.samestat(os.fstat(directory), path.parent.lstat()))
    receipt = dict(result='confirmed', outcome=outcome, journalSha256=journal_hash(observed),
                   generation=current)
    if mode is not Mode.RECOVER:
        receipt['directorySynced'] = True
    return receipt


def recover(online, path, *, mode=Mode.RECOVER):
    require(online in ('A', 'C') and isinstance(mode, Mode))
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(directory)
        require(stat.S_IMODE(info.st_mode) == 0o700 and info.st_uid == os.geteuid())
        original = generation(path)
        intent = read_intent(path)
        require(generation(path) == original)
        if mode is Mode.CONFIRM_ONLY:
            # A cold reader has no authority to turn a pending intent into a write.
            require(intent['state'] == 'confirmed')
        label = 'confirm-only' if mode is Mode.CONFIRM_ONLY else 'recover'
        print(json.dumps(dict(mode=label, journalSha256=journal_hash(intent))), flush=True)
        # Every contender queries both nodes before competing for the lock.
        observed = final_pair(online, identity(intent), first=False)
        result = settle(directory, path, original, intent, observed, mode=mode)
    finally:
        os.close(directory)
    print(json.dumps(result), flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('wallet', choices=['A', 'C'])
    parser.add_argument('journal', type=Path)
    mode = parser.add_mutually_exclusive_group()
    parser.set_defaults(mode=Mode.RECOVER)
    mode.add_argument('--pause-before-directory-sync', action='store_const', dest='mode', const=Mode.STOP_WRITER,
                      help='Stop the publishing process after replacement for the takeover trial.')
    mode.add_argument('--pause-both-before-sync', action='store_const', dest='mode', const=Mode.STOP_BOTH,
                      help='Stop either contender before directory sync in the cold restart trial.')
    mode.add_argument('--confirm-only', action='store_const', dest='mode', const=Mode.CONFIRM_ONLY,
                      help='Recheck and sync an existing confirmation without publishing a new one.')
    args = parser.parse_args()
    try:
        recover(args.wallet, args.journal, mode=args.mode)
    except (KeyError, ValueError, TypeError, OSError, RuntimeError):
        sys.exit('Concurrent recovery stopped.')
