"""Replace the lost confirmation at 111 only after the same return is mined at 113."""
import fcntl
import json
import os
from pathlib import Path
import stat
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from payment_advanced import peer_state
from payment_concurrent import journal_hash
from payment_controller import canonical, identity, request, require, unique
from payment_displaced import DISPLACED
from payment_renew import distinct, replace_file
from payment_renew_check import displaced, observe as observe_prior
from payment_supervisor import generation


def receipt(directory, path, expected):
    parent = os.fstat(directory)
    require(os.path.samestat(parent, path.parent.lstat()) and parent.st_uid == os.geteuid()
            and stat.S_IMODE(parent.st_mode) == 0o700)
    require(generation(path) == expected)
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    with os.fdopen(os.open(path.name, flags, dir_fd=directory), 'rb') as source:
        info = os.fstat(source.fileno())
        require(stat.S_ISREG(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o600
                and info.st_uid == os.geteuid() and info.st_nlink == 1 and info.st_size < 512)
        raw = source.read(512)
    row = json.loads(raw, object_pairs_hook=unique)
    require(type(row['height']) is int and row['height'] in (111, 113))
    record = dict(identity(row), version=1, state='confirmed', height=row['height'], blockHash=row['blockHash'])
    distinct(record['txid'], record['signedDigest'], record['blockHash'])
    require(raw == canonical(record) and generation(path) == expected)
    return record


def observe(node, record, pending):
    row = request(node, 'lookup-return')
    boot = row.get('boot')
    branch = {key: row['branch'][key] for key in ('block104', 'orphan', 'block105', 'block106')}
    branch['orphanConfirmations'] = -1
    if row['event'] == 'renewal-displaced':
        proof = displaced(node, row, boot, record, branch)
        require(proof == pending)
        return proof, boot

    inclusion = dict(height=111, hash=row['inclusion']['hash'], previous=row['inclusion']['previous'],
                     active=False)
    proof = dict(identity(record), event='return-confirmed', height=113, chainwork=f'{228:064x}',
                 tip=row['tip'], previous=row['previous'], utxoHash=row['utxoHash'], branch=branch,
                 block107=row['block107'], orphan107=row['orphan107'],
                 block109=row['block109'], orphan109=row['orphan109'], inclusion=inclusion,
                 replacementTransactions=1, tipTransactions=2, pending=0, confirmations=1,
                 feeSats=2910, networkactive=True, verified=True)
    # On the first read bind 113 to the pending branch. A fresh retry has
    # only the durable payment identity and the exact block it must match.
    prior = []
    if pending is None:
        require(proof['tip'] == record['blockHash'])
    else:
        require(proof['previous'] == pending['tip'])
        for key in ('branch', 'block107', 'orphan107', 'block109', 'orphan109', 'inclusion'):
            require(proof[key] == pending[key])
        prior = [pending['previous'], pending['utxoHash']]
    distinct(record['txid'], record['signedDigest'], inclusion['hash'], inclusion['previous'],
             proof['tip'], proof['previous'], proof['utxoHash'], proof['block107'], proof['orphan107'],
             proof['block109'], proof['orphan109'], branch['block104'], branch['orphan'],
             branch['block105'], branch['block106'], *prior)

    role = peer_state(node, True, boot)
    if node != 'B':
        role['walletConfirmations'] = 1
    if node == 'C':
        role['debit'] = dict(txid=record['txid'], sends=1, debitSats=250_000_000, feeSats=2910,
                             changeSats=449_997_090, confirmations=1, blockHash=proof['tip'])
    require(canonical(row) == canonical(dict(id=node, **proof, **role)))
    return proof, boot


def pair(online, reader, *args):
    miner, first = reader('B', *args)
    wallet, second = reader(online, *args)
    require(miner == wallet)
    require((first is None and second is None) or (first and second and first != second))
    return miner, (first, second)


def reconfirm(online, path):
    require(online in ('A', 'C'))
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        original = generation(path)
        record = receipt(directory, path, original)
        print(json.dumps(dict(mode='reconfirm', journalSha256=journal_hash(record))), flush=True)
        pending = None
        if record['height'] == 111:
            pending, boots = pair(online, observe_prior, record)
            require(pending['event'] == 'renewal-displaced')
        proof, current = pair(online, observe, record, pending)
        if pending is not None:
            require(boots == current)

        # Keep the lock across the final generation check, rename, sync
        # and reply. A pending payment leaves the historical file intact.
        fcntl.flock(directory, fcntl.LOCK_EX | fcntl.LOCK_NB)
        require(receipt(directory, path, original) == record)
        if proof == pending:
            print(json.dumps(dict(result='displaced', height=112, pending=True, exit=DISPLACED)), flush=True)
            return DISPLACED
        updated = dict(record, height=113, blockHash=proof['tip'])
        visible = original
        if updated != record:
            visible = replace_file(directory, path, original, record, updated)
        os.fsync(directory)
        require(receipt(directory, path, visible) == updated)
        outcome = 'reused' if updated == record else 'replaced'
        print(json.dumps(dict(result='confirmed', outcome=outcome, height=113,
                              journalSha256=journal_hash(updated), directorySynced=True)), flush=True)
        return 0
    finally:
        os.close(directory)


if __name__ == '__main__':
    try:
        require(len(sys.argv) == 3)
        sys.exit(reconfirm(sys.argv[1], Path(sys.argv[2])))
    except (KeyError, ValueError, TypeError, OSError, RuntimeError):
        sys.exit('Reconfirmation stopped.')
