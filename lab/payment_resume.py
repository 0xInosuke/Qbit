"""Recover a visible return at 109 only if it survived the interrupted update."""
import fcntl
import json
import os
from pathlib import Path
import signal
import stat
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from payment_advanced import peer_state
from payment_concurrent import journal_hash
from payment_controller import canonical, identity, request, require, unique
from payment_displaced import DISPLACED
from payment_settle import check_confirmation, settle
from payment_supervisor import generation
from rollback_controller import valid_hash


def stop_before_sync():
    os.kill(os.getpid(), signal.SIGSTOP)
    raise RuntimeError('Interrupted publisher resumed.')


def read_visible(directory, name):
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    with os.fdopen(os.open(name, flags, dir_fd=directory), 'rb') as source:
        info = os.fstat(source.fileno())
        require(stat.S_ISREG(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o600
                and info.st_uid == os.geteuid() and info.st_nlink == 1 and info.st_size < 512)
        raw = source.read(512)
    row = json.loads(raw, object_pairs_hook=unique)
    record = dict(identity(row), version=1, state='confirmed', height=109, blockHash=row['blockHash'])
    hashes = [record[k] for k in ('txid', 'signedDigest', 'blockHash')]
    for value in hashes:
        valid_hash(value)
    require(len(set(hashes)) == len(hashes) and raw == canonical(record))
    return record


def check_revocation(node, row, boot, record, branch):
    # The inactive 109 and its replacement share the same parent at 108.
    # The two 107s remain separate from both branches at 109.
    parent = row['inclusion']['previous']
    hashes = [record['txid'], record['signedDigest'], record['blockHash'], parent,
              row['previous'], row['tip'], row['utxoHash'], row['block107'], row['orphan107'],
              *(branch[k] for k in ('block104', 'orphan', 'block105', 'block106'))]
    for value in hashes:
        valid_hash(value)
    require(len(set(hashes)) == len(hashes))
    inclusion = dict(height=record['height'], hash=record['blockHash'], previous=parent, active=False)
    proof = dict(identity(record), event='revoked', height=110, chainwork=f'{222:064x}',
                 tip=row['tip'], previous=row['previous'], utxoHash=row['utxoHash'],
                 branch=branch, block107=row['block107'], orphan107=row['orphan107'],
                 inclusion=inclusion, replacementTransactions=1, tipTransactions=1,
                 pending=1, confirmations=0, feeSats=2910, networkactive=True, verified=True)
    require(canonical(row) == canonical(dict(id=node, **proof, **peer_state(node, False, boot))))
    return proof


def observe(node, record):
    # Both peers must supply the same ancestry and outputs for this payment.
    row = request(node, 'lookup-return')
    branch = {key: row['branch'][key] for key in ('block104', 'orphan', 'block105', 'block106')}
    branch['orphanConfirmations'] = -1
    boot = row.get('boot')
    if row['event'] == 'revoked':
        return check_revocation(node, row, boot, record, branch), boot
    require(row['tip'] == record['blockHash'])
    proof = check_confirmation(node, row, boot, record, branch, row['inclusion']['hash'],
                               row['previous'], row['replacement'])
    return proof, boot


def recover(online, path):
    require(online in ('A', 'C'))
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        original = generation(path)

        def unchanged():
            parent = os.fstat(directory)
            require(os.path.samestat(parent, path.parent.lstat()))
            require(stat.S_IMODE(parent.st_mode) == 0o700 and parent.st_uid == os.geteuid())
            require(generation(path) == original)

        unchanged()
        record = read_visible(directory, path.name)
        unchanged()
        digest = journal_hash(record)
        print(json.dumps(dict(mode='resume', journalSha256=digest)), flush=True)
        miner, first = observe('B', record)
        wallet, second = observe(online, record)
        require(miner == wallet)
        require((first is None and second is None) or (first and second and first != second))

        # Bind either decision to the same visible file under the directory lock.
        fcntl.flock(directory, fcntl.LOCK_EX | fcntl.LOCK_NB)
        unchanged()
        require(read_visible(directory, path.name) == record)
        unchanged()
        if miner['event'] == 'revoked':
            print(json.dumps(dict(result='displaced', height=miner['height'],
                                  pending=True, exit=DISPLACED)), flush=True)
            return DISPLACED

        # Only an active confirmation may complete the interrupted directory sync.
        os.fsync(directory)
        unchanged()
        require(read_visible(directory, path.name) == record)
        unchanged()
        print(json.dumps(dict(result='confirmed', outcome='reused', height=109,
                              journalSha256=digest, directorySynced=True)), flush=True)
        return 0
    finally:
        os.close(directory)


if __name__ == '__main__':
    try:
        require(len(sys.argv) == 4 and sys.argv[3] in ('publish', 'recover'))
        online, path, mode = sys.argv[1:]
        if mode == 'publish':
            settle(online, Path(path), before_sync=stop_before_sync)
        else:
            status = recover(online, Path(path))
            if status:
                sys.exit(status)
    except (KeyError, ValueError, TypeError, OSError, RuntimeError):
        sys.exit('Payment resumption stopped.')
