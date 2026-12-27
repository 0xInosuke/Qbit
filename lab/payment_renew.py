"""Renew a displaced private receipt once, then verify it on each retry."""
import fcntl
import json
import os
from pathlib import Path
import secrets
import stat
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from payment_advanced import peer_state
from payment_concurrent import journal_hash
from payment_controller import canonical, identity, request, require, unique
from payment_resume import check_revocation
from payment_supervisor import generation
from rollback_controller import valid_hash


def distinct(*values):
    for value in values:
        valid_hash(value)
    require(len(set(values)) == len(values))


def read_record(directory, name):
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    with os.fdopen(os.open(name, flags, dir_fd=directory), 'rb') as source:
        info = os.fstat(source.fileno())
        require(stat.S_ISREG(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o600
                and info.st_uid == os.geteuid() and info.st_nlink == 1 and info.st_size < 512)
        raw = source.read(512)
    row = json.loads(raw, object_pairs_hook=unique)
    require(type(row['height']) is int and row['height'] in (109, 111))
    record = dict(identity(row), version=1, state='confirmed', height=row['height'], blockHash=row['blockHash'])
    distinct(record['txid'], record['signedDigest'], record['blockHash'])
    require(raw == canonical(record))
    return record


def confirmed(node, row, boot, record, branch, pending):
    inclusion = dict(height=109, hash=row['inclusion']['hash'], previous=row['inclusion']['previous'],
                     active=False)
    proof = dict(identity(record), event='pool-confirmed', height=111, chainwork=f'{224:064x}',
                 tip=row['tip'], previous=row['previous'], utxoHash=row['utxoHash'],
                 branch=branch, block107=row['block107'], orphan107=row['orphan107'],
                 inclusion=inclusion, replacementTransactions=1, tipTransactions=2,
                 pending=0, confirmations=1, feeSats=2910, networkactive=True, verified=True)
    # The first publication must extend the observed pending branch. A
    # retry has only the durable receipt and must match its exact block.
    prior = []
    if pending is None:
        require(proof['tip'] == record['blockHash'])
    else:
        require(proof['previous'] == pending['tip'])
        for key in ('branch', 'block107', 'orphan107', 'inclusion'):
            require(proof[key] == pending[key])
        prior = [pending['previous'], pending['utxoHash']]
    distinct(proof['txid'], proof['signedDigest'], proof['tip'], proof['previous'], proof['utxoHash'],
             inclusion['hash'], inclusion['previous'], proof['block107'], proof['orphan107'],
             branch['block104'], branch['orphan'], branch['block105'], branch['block106'], *prior)

    role = peer_state(node, True, boot)
    if node != 'B':
        role['walletConfirmations'] = 1
    if node == 'C':
        role['debit'] = dict(txid=proof['txid'], sends=1, debitSats=250_000_000, feeSats=2910,
                             changeSats=449_997_090, confirmations=1, blockHash=proof['tip'])
    require(canonical(row) == canonical(dict(id=node, **proof, **role)))
    return proof


def observe(online, record, *, pending=None, before_mining=False):
    proofs, boots = [], []
    for node in ('B', online):
        row = request(node, 'lookup-return')
        boot = row.get('boot')
        branch = {k: row['branch'][k] for k in ('block104', 'orphan', 'block105', 'block106')}
        branch['orphanConfirmations'] = -1
        if before_mining:
            proof = check_revocation(node, row, boot, record, branch)
        else:
            proof = confirmed(node, row, boot, record, branch, pending)
        proofs.append(proof)
        boots.append(boot)
    require(proofs[0] == proofs[1])
    require(boots == [None, None] or (all(boots) and boots[0] != boots[1]))
    return proofs[0], boots


def check_file(directory, path, expected, record):
    parent = os.fstat(directory)
    require(os.path.samestat(parent, path.parent.lstat()) and parent.st_uid == os.geteuid()
            and stat.S_IMODE(parent.st_mode) == 0o700)
    require(generation(path) == expected and read_record(directory, path.name) == record)
    require(generation(path) == expected)


def replace_file(directory, path, original, record, updated):
    name = '.renew-' + secrets.token_hex(16)
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
    fd = os.open(name, flags, 0o600, dir_fd=directory)
    with os.fdopen(fd, 'wb') as staged:
        try:
            staged.write(canonical(updated))
            staged.flush()
            os.fsync(fd)
            check_file(directory, path, original, record)
            info = os.fstat(fd)
            require(stat.S_IMODE(info.st_mode) == 0o600 and info.st_nlink == 1)
            require(os.path.samestat(info, os.stat(name, dir_fd=directory, follow_symlinks=False)))
            os.replace(name, path.name, src_dir_fd=directory, dst_dir_fd=directory)
        except BaseException:
            os.unlink(name, dir_fd=directory)
            raise
        visible = generation(path)
        require(visible[:2] != original[:2] and os.path.samestat(info, path.lstat()))
        return visible


def renew(online, path, *, recovery_only=False, stop_after_sync=None):
    """A recovery after a lost reply may only confirm the existing file."""
    require(online in ('A', 'C'))
    require(not recovery_only or stop_after_sync is None)
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        original = generation(path)
        record = read_record(directory, path.name)
        check_file(directory, path, original, record)
        if recovery_only:
            require(record['height'] == 111)
        if stop_after_sync is not None:
            require(record['height'] == 109)
        mode = 'recover-renewal' if recovery_only else 'renew'
        print(json.dumps(dict(mode=mode, journalSha256=journal_hash(record))), flush=True)

        pending = None
        if record['height'] == 109:
            pending, boots = observe(online, record, before_mining=True)
        proof, current = observe(online, record, pending=pending)
        if pending is not None:
            require(boots == current)
        updated = dict(record, height=proof['height'], blockHash=proof['tip'])

        # Keep peer I/O outside the lock. A changed file invalidates the
        # observations even if the replacement has byte-identical contents.
        fcntl.flock(directory, fcntl.LOCK_EX | fcntl.LOCK_NB)
        check_file(directory, path, original, record)
        visible = original
        outcome = 'reused'
        if updated != record:
            visible = replace_file(directory, path, original, record, updated)
            outcome = 'replaced'
        # A previous process may have stopped between rename and fsync.
        # A retry completes the same sync without publishing a second file.
        os.fsync(directory)
        check_file(directory, path, visible, updated)
        if stop_after_sync is not None:
            stop_after_sync()
            # A resumed fault-injection process must never acknowledge.
            raise RuntimeError('Interrupted renewal resumed.')
        print(json.dumps(dict(result='confirmed', outcome=outcome, height=111,
                              journalSha256=journal_hash(updated), directorySynced=True)), flush=True)
    finally:
        os.close(directory)


if __name__ == '__main__':
    try:
        require(len(sys.argv) == 3)
        renew(sys.argv[1], Path(sys.argv[2]))
    except (KeyError, ValueError, TypeError, OSError, RuntimeError):
        sys.exit('Payment renewal stopped.')
