"""Check whether the saved return still belongs to the active private chain."""
import fcntl
import json
import os
from pathlib import Path
import stat
import sys
from uuid import UUID

sys.path.insert(0, str(Path(__file__).resolve().parent))
from payment_concurrent import journal_hash
from payment_controller import canonical, identity, request, require
from payment_displaced import DISPLACED
from payment_reconcile_ack import read_confirmation
from payment_supervisor import generation
from rollback_controller import valid_hash


def peer_state(node, active, boot):
    if node == 'B':
        role = dict(walletCount=0, connections=2)
    else:
        # A keeps the change from funding C. Only the return and its change
        # move between spendable and pending when block 107 leaves the chain.
        retained = 4_299_997_090 if node == 'A' else 0
        output = 250_000_000 if node == 'A' else 449_997_090
        role = dict(walletLocked=True, connections=1, walletConfirmations=2 if active else 0,
                    spendableSats=retained + output if active else retained,
                    pendingSats=0 if active else output)
    if boot is not None:
        require(isinstance(boot, str))
        guest = UUID(boot)
        require(guest.version == 4 and str(guest) == boot)
        role.update(boot=boot, channels=['10.17.17.1', '10.17.17.3'] if node == 'B' else ['10.17.17.2'])
    return role


def observe(node, record):
    row = request(node, 'lookup-return')
    require(row['event'] in ('advanced', 'superseded'))
    active = row['event'] == 'advanced'
    branch = {key: row['branch'][key] for key in ('block104', 'orphan', 'block105', 'block106')}
    hashes = [*branch.values(), row['tip'], row['utxoHash'], record['blockHash'],
              record['txid'], record['signedDigest']]
    if not active:
        hashes.append(row['previous'])
    for value in hashes:
        valid_hash(value)
    require(len(set(hashes)) == len(hashes))

    # The journal always names the original inclusion. On a competing
    # branch the tip's parent must be a distinct coinbase-only block.
    branch['orphanConfirmations'] = -1
    inclusion = dict(height=record['height'], hash=record['blockHash'],
                     previous=branch['block106'], active=active)
    proof = dict(identity(record), event=row['event'], height=108, chainwork=f'{218:064x}',
                 tip=row['tip'], previous=record['blockHash'] if active else row['previous'],
                 tipTransactions=1, utxoHash=row['utxoHash'], pending=0 if active else 1,
                 confirmations=2 if active else 0, verified=True,
                 networkactive=True, branch=branch, inclusion=inclusion)
    if not active:
        proof['replacementTransactions'] = 1
    boot = row.get('boot')
    role = peer_state(node, active, boot)
    require(canonical(row) == canonical(dict(id=node, **proof, **role)))
    return proof, boot


def recover(online, path):
    require(online in ('A', 'C'))
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        parent = os.fstat(directory)
        require(stat.S_IMODE(parent.st_mode) == 0o700 and parent.st_uid == os.geteuid())
        original = generation(path)

        def unchanged():
            require(os.path.samestat(parent, path.parent.lstat()) and generation(path) == original)

        record = read_confirmation(path)
        unchanged()
        digest = journal_hash(record)
        print(json.dumps(dict(mode='recover-advanced', journalSha256=digest)), flush=True)

        miner, first = observe('B', record)
        wallet, second = observe(online, record)
        require(miner == wallet)
        require((first is None and second is None) or (first and second and first != second))

        # Network reads can block. Lock only for the final comparison and reply.
        fcntl.flock(directory, fcntl.LOCK_EX | fcntl.LOCK_NB)
        unchanged()
        require(read_confirmation(path) == record)
        unchanged()
        if not miner['inclusion']['active']:
            print(json.dumps(dict(result='displaced', height=miner['height'],
                                  pending=True, exit=DISPLACED)), flush=True)
            return DISPLACED
        print(json.dumps(dict(result='confirmed', outcome='reused', height=record['height'],
                              tipHeight=miner['height'], confirmations=miner['confirmations'],
                              journalSha256=digest)), flush=True)
        return 0
    finally:
        os.close(directory)


if __name__ == '__main__':
    try:
        require(len(sys.argv) == 3)
        sys.exit(recover(sys.argv[1], Path(sys.argv[2])))
    except (KeyError, ValueError, TypeError, OSError, RuntimeError):
        sys.exit('Advanced receipt recovery stopped.')
