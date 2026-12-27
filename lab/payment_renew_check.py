"""Read a synced receipt at 111 after losing its reply, even across a fork."""
import fcntl
import json
import os
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from payment_advanced import peer_state
from payment_concurrent import journal_hash
from payment_controller import canonical, identity, request, require
from payment_displaced import DISPLACED
from payment_renew import check_file, confirmed, distinct, read_record
from payment_supervisor import generation


def displaced(node, row, boot, record, branch):
    # The abandoned and replacement blocks at 111 share the parent at 110.
    # The two empty blocks on the new branch leave the return pending.
    inclusion = dict(height=111, hash=record['blockHash'], previous=row['inclusion']['previous'], active=False)
    distinct(record['txid'], record['signedDigest'], record['blockHash'], inclusion['previous'],
             row['tip'], row['previous'], row['utxoHash'], row['block107'], row['orphan107'],
             row['block109'], row['orphan109'], branch['block104'], branch['orphan'],
             branch['block105'], branch['block106'])
    proof = dict(identity(record), event='renewal-displaced', height=112, chainwork=f'{226:064x}',
                 tip=row['tip'], previous=row['previous'], utxoHash=row['utxoHash'], branch=branch,
                 block107=row['block107'], orphan107=row['orphan107'],
                 block109=row['block109'], orphan109=row['orphan109'], inclusion=inclusion,
                 replacementTransactions=1, tipTransactions=1, pending=1, confirmations=0,
                 feeSats=2910, networkactive=True, verified=True)
    role = peer_state(node, False, boot)
    if node == 'C':
        role['debit'] = dict(txid=record['txid'], sends=1, debitSats=250_000_000, feeSats=2910,
                             changeSats=449_997_090, confirmations=0, blockHash=None)
    require(canonical(row) == canonical(dict(id=node, **proof, **role)))
    return proof


def observe(node, record):
    row = request(node, 'lookup-return')
    boot = row.get('boot')
    branch = {key: row['branch'][key] for key in ('block104', 'orphan', 'block105', 'block106')}
    branch['orphanConfirmations'] = -1
    if row['event'] == 'renewal-displaced':
        return displaced(node, row, boot, record, branch), boot
    return confirmed(node, row, boot, record, branch, pending=None), boot


def recover(online, path):
    require(online in ('A', 'C'))
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        original = generation(path)
        record = read_record(directory, path.name)
        require(record['height'] == 111)
        check_file(directory, path, original, record)
        digest = journal_hash(record)
        print(json.dumps(dict(mode='check-renewal', journalSha256=digest)), flush=True)
        miner, first = observe('B', record)
        wallet, second = observe(online, record)
        require(miner == wallet)
        require((first is None and second is None) or (first and second and first != second))

        # Neither result applies if the file changed during the two reads.
        fcntl.flock(directory, fcntl.LOCK_EX | fcntl.LOCK_NB)
        check_file(directory, path, original, record)
        if miner['event'] == 'renewal-displaced':
            print(json.dumps(dict(result='displaced', height=112, pending=True, exit=DISPLACED)), flush=True)
            return DISPLACED
        os.fsync(directory)
        check_file(directory, path, original, record)
        print(json.dumps(dict(result='confirmed', outcome='reused', height=111,
                              journalSha256=digest, directorySynced=True)), flush=True)
        return 0
    finally:
        os.close(directory)


if __name__ == '__main__':
    try:
        require(len(sys.argv) == 3)
        sys.exit(recover(sys.argv[1], Path(sys.argv[2])))
    except (KeyError, ValueError, TypeError, OSError, RuntimeError):
        sys.exit('Renewal check stopped.')
