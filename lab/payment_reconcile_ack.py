"""Recover a lost reply after the private payment journal was synced at 107."""
import fcntl
import json
import os
from pathlib import Path
import signal
import stat
import sys
from uuid import UUID

sys.path.insert(0, str(Path(__file__).resolve().parent))
from payment_concurrent import journal_hash
from payment_controller import canonical, identity, request, require, unique
from payment_reconcile import check_confirmation, reconcile
from payment_supervisor import generation
from rollback_controller import valid_hash


def stop_before_reply():
    os.kill(os.getpid(), signal.SIGSTOP)
    raise RuntimeError('Interrupted publisher resumed.')


def read_confirmation(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as source:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o600
                and info.st_uid == os.geteuid() and info.st_nlink == 1 and info.st_size < 512)
        raw = source.read(512)
    row = json.loads(raw, object_pairs_hook=unique)
    expected = dict(identity(row), version=1, state='confirmed', height=107, blockHash=row['blockHash'])
    for key in ('txid', 'signedDigest', 'blockHash'):
        valid_hash(expected[key])
    require(raw == canonical(expected))
    return expected


def observe(node, record):
    row = request(node, 'lookup-return')
    require(row['tip'] == record['blockHash'])
    branch = {key: row['branch'][key] for key in ('block104', 'orphan', 'block105', 'block106')}
    branch['orphanConfirmations'] = -1
    boot = row.get('boot')
    if boot is not None:
        require(isinstance(boot, str) and str(UUID(boot)) == boot)
    return check_confirmation(node, row, record, branch, boot), boot


def recover(online, path):
    require(online in ('A', 'C'))
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        parent = os.fstat(directory)
        require(stat.S_IMODE(parent.st_mode) == 0o700 and parent.st_uid == os.geteuid())
        original = generation(path)
        record = read_confirmation(path)
        require(generation(path) == original and os.path.samestat(parent, path.parent.lstat()))
        digest = journal_hash(record)
        print(json.dumps(dict(mode='recover-confirmed', journalSha256=digest)), flush=True)

        miner, first = observe('B', record)
        wallet, second = observe(online, record)
        require(miner == wallet)
        require((first is None and second is None) or (first and second and first != second))

        # Serialize the final comparison and receipt without locking during network reads.
        fcntl.flock(directory, fcntl.LOCK_EX | fcntl.LOCK_NB)
        require(os.path.samestat(parent, path.parent.lstat()))
        require(generation(path) == original and read_confirmation(path) == record)
        require(generation(path) == original and os.path.samestat(parent, path.parent.lstat()))
        print(json.dumps(dict(result='confirmed', outcome='reused', height=107,
                              journalSha256=digest)), flush=True)
    finally:
        os.close(directory)


if __name__ == '__main__':
    try:
        require(len(sys.argv) == 4 and sys.argv[3] in ('publish', 'recover'))
        online, path, mode = sys.argv[1:]
        if mode == 'publish':
            reconcile(online, Path(path), after_sync=stop_before_reply)
        else:
            recover(online, Path(path))
    except (KeyError, ValueError, TypeError, OSError, RuntimeError):
        sys.exit('Payment receipt recovery stopped.')
