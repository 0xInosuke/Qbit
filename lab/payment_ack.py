"""Recover one return when its durable confirmation may have lost its reply."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import signal
import stat
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from payment_controller import canonical, identity, require, unique
from payment_supervisor import final_pair, generation
from rollback_controller import replace, valid_hash


def read_intent(path):
    """Accept only the two records possible at this trial's final height."""
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as source:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o600
                and info.st_uid == os.geteuid() and info.st_nlink == 1 and info.st_size < 512)
        raw = source.read(512)
    row = json.loads(raw, object_pairs_hook=unique)
    require(isinstance(row, dict))
    expected = dict(identity(row), version=1, state='unknown')
    if row['state'] == 'confirmed':
        valid_hash(row['blockHash'])
        expected.update(state='confirmed', height=105, blockHash=row['blockHash'])
    require(raw == canonical(expected))
    return expected


def acknowledge(path, confirmed, original):
    # Serialize the last read and reply with cooperating writers. Never hold
    # the lock while waiting for the miner or wallet to answer.
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(directory, fcntl.LOCK_SH | fcntl.LOCK_NB)
        require(generation(path) == original and read_intent(path) == confirmed)
        print(json.dumps(dict(result='confirmed')), flush=True)
    finally:
        os.close(directory)


def recover(online, path, *, pause_after_sync=False):
    directory = path.parent.lstat()
    require(online in ('A', 'C') and stat.S_ISDIR(directory.st_mode)
            and stat.S_IMODE(directory.st_mode) == 0o700 and directory.st_uid == os.geteuid())

    original = generation(path)
    intent = read_intent(path)
    digest = hashlib.sha256(canonical(intent)).hexdigest()
    print(json.dumps(dict(mode='recover', journalSha256=digest)), flush=True)
    observed = final_pair(online, identity(intent), first=False)
    require(generation(path) == original)
    if intent['state'] == 'unknown':
        # replace() compares under a lock, syncs the new file, renames it
        # and syncs the directory. The private trial can stop at this exact
        # boundary without sending an acknowledgement or relying on a timer.
        replace(path, intent, observed)
        original = generation(path)
        if pause_after_sync:
            os.kill(os.getpid(), signal.SIGSTOP)
    else:
        # A matching transaction in a different block needs reconciliation.
        # A lost acknowledgement alone never authorizes a second write.
        require(intent == observed)
    acknowledge(path, observed, original)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('wallet', choices=['A', 'C'])
    parser.add_argument('journal', type=Path)
    parser.add_argument('--pause-after-sync', action='store_true',
                        help='Stop after a new durable write for the private fault trial.')
    args = parser.parse_args()
    try:
        recover(args.wallet, args.journal, pause_after_sync=args.pause_after_sync)
    except (KeyError, ValueError, TypeError, OSError, RuntimeError):
        sys.exit('Payment recovery stopped.')
