"""Detect a second private reorg without acknowledging the old confirmation."""
import fcntl
import json
import os
from pathlib import Path
import stat
import sys
from uuid import UUID

sys.path.insert(0, str(Path(__file__).resolve().parent))
from payment_ack import read_intent
from payment_concurrent import journal_hash
from payment_controller import canonical, identity, request, require
from payment_supervisor import generation
from rollback_controller import valid_hash

DISPLACED = 77


def observe(node, intent):
    row = request(node, 'lookup-return')
    branch = row['branch']
    expected = dict(block104=branch['block104'], orphan=intent['blockHash'],
                    block105=branch['block105'], block106=row['tip'], orphanConfirmations=-1)
    hashes = [expected[key] for key in ('block104', 'orphan', 'block105', 'block106')]
    hashes.extend([row['utxoHash'], intent['txid'], intent['signedDigest']])
    for value in hashes:
        valid_hash(value)
    require(len(set(hashes)) == len(hashes))

    proof = dict(event='displaced', height=106, chainwork=f'{214:064x}', tip=row['tip'],
                 pending=1, confirmations=0, utxoHash=row['utxoHash'], verified=True,
                 branch=expected, networkactive=True, **identity(intent))
    miner = node == 'B'
    role = (dict(walletCount=0, connections=2) if miner else
            dict(walletLocked=True, walletConfirmations=0, connections=1))
    boot = row.get('boot')
    if boot is not None:
        require(isinstance(boot, str) and str(UUID(boot)) == boot)
        role.update(boot=boot, channels=['10.17.17.1', '10.17.17.3'] if miner else ['10.17.17.2'])
    # Compare exact JSON types, including the integer mempool and confirmation counts.
    require(canonical(row) == canonical(dict(id=node, **proof, **role)))
    return proof, boot


def check_active(online, path):
    require(online in ('A', 'C'))
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(directory)
        require(stat.S_IMODE(info.st_mode) == 0o700 and info.st_uid == os.geteuid())
        original = generation(path)
        intent = read_intent(path)
        require(intent['state'] == 'confirmed' and generation(path) == original)
        print(json.dumps(dict(mode='check-active', journalSha256=journal_hash(intent))), flush=True)

        miner, first = observe('B', intent)
        wallet, second = observe(online, intent)
        require(miner == wallet)
        require((first is None and second is None) or (first and second and first != second))

        # Serialize the final comparison and reply, never the network reads.
        fcntl.flock(directory, fcntl.LOCK_EX | fcntl.LOCK_NB)
        require(os.path.samestat(info, path.parent.lstat()))
        require(generation(path) == original and read_intent(path) == intent)
        require(generation(path) == original and os.path.samestat(info, path.parent.lstat()))
        print(json.dumps(dict(result='displaced', height=106, pending=True, exit=DISPLACED)), flush=True)
    finally:
        os.close(directory)


if __name__ == '__main__':
    try:
        require(len(sys.argv) == 3)
        check_active(sys.argv[1], Path(sys.argv[2]))
    except (KeyError, ValueError, TypeError, OSError, RuntimeError):
        sys.exit('Active branch check stopped.')
    sys.exit(DISPLACED)
