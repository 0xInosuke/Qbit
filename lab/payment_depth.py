"""Recover a private return after empty blocks extend its confirmation."""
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
from payment_reconfirm import pair, receipt
from payment_renew import distinct, replace_file
from payment_renew_check import displaced
from payment_supervisor import generation


def confirmed(node, row, boot, record, branch):
    height = row['height']
    require(type(height) is int and 114 <= height <= 116)
    children = row['descendants']
    require(isinstance(children, list) and len(children) == height - 113)
    depth = len(children) + 1

    # The original file binds the displaced payment. After replacement,
    # the file must keep naming the same active block as the tip advances.
    old = dict(height=111, hash=row['inclusion']['hash'], previous=row['inclusion']['previous'], active=False)
    inclusion = row['activeInclusion']
    active = dict(height=113, hash=inclusion['hash'], previous=inclusion['previous'], active=True)
    saved = old if record['height'] == 111 else active
    require(saved['hash'] == record['blockHash'])
    history = {key: row[key] for key in ('block107', 'orphan107', 'block109', 'orphan109')}
    distinct(record['txid'], record['signedDigest'], row['utxoHash'], *history.values(),
             branch['block104'], branch['orphan'], branch['block105'], branch['block106'],
             old['previous'], old['hash'], active['previous'], active['hash'], *children)

    previous = children[-2] if len(children) > 1 else active['hash']
    proof = dict(identity(record), **history, event=f'return-depth-{height}', height=height,
                 chainwork=f'{2 * (height + 1):064x}', tip=children[-1], previous=previous,
                 utxoHash=row['utxoHash'], branch=branch, inclusion=old, activeInclusion=active,
                 descendants=children, replacementTransactions=1, tipTransactions=1, pending=0,
                 confirmations=depth, feeSats=2910, networkactive=True, verified=True)
    role = peer_state(node, True, boot)
    if node != 'B':
        role['walletConfirmations'] = depth
    if node == 'C':
        role['debit'] = dict(txid=record['txid'], sends=1, debitSats=250_000_000, feeSats=2910,
                             changeSats=449_997_090, confirmations=depth, blockHash=active['hash'])
    require(canonical(row) == canonical(dict(id=node, **proof, **role)))
    return proof


def observe(node, record):
    row = request(node, 'lookup-return')
    boot = row.get('boot')
    branch = {key: row['branch'][key] for key in ('block104', 'orphan', 'block105', 'block106')}
    branch['orphanConfirmations'] = -1
    if row['event'] == 'renewal-displaced':
        require(record['height'] == 111)
        return displaced(node, row, boot, record, branch), boot
    return confirmed(node, row, boot, record, branch), boot


def recover(online, path):
    require(online in ('A', 'C'))
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        original = generation(path)
        record = receipt(directory, path, original)
        print(json.dumps(dict(mode='recover-depth', journalSha256=journal_hash(record))), flush=True)
        proof, boots = pair(online, observe, record)
        if record['height'] == 111:
            require(pair(online, observe, record) == (proof, boots))

        # A competing writer may have won during the peer reads.
        fcntl.flock(directory, fcntl.LOCK_EX | fcntl.LOCK_NB)
        require(receipt(directory, path, original) == record)
        if proof['event'] == 'renewal-displaced':
            print(json.dumps(dict(result='displaced', height=112, pending=True, exit=DISPLACED)), flush=True)
            return DISPLACED

        updated = dict(record, height=113, blockHash=proof['activeInclusion']['hash'])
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
        sys.exit(recover(sys.argv[1], Path(sys.argv[2])))
    except (KeyError, ValueError, TypeError, OSError, RuntimeError):
        sys.exit('Depth recovery stopped.')
