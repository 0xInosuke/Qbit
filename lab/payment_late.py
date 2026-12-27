"""Recover a private payment whose new block may predate this process."""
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
from payment_reconfirm import observe as verify_saved, pair, receipt
from payment_renew import distinct, replace_file
from payment_renew_check import displaced
from payment_supervisor import generation


def inspect_replacement(node, record):
    """Bind the inactive block to disk even without a prior view of the new branch."""
    row = request(node, 'lookup-return')
    boot = row.get('boot')
    branch = {key: row['branch'][key] for key in ('block104', 'orphan', 'block105', 'block106')}
    if row['event'] == 'renewal-displaced':
        branch['orphanConfirmations'] = -1
        return displaced(node, row, boot, record, branch), boot

    history = {key: row[key] for key in ('block107', 'orphan107', 'block109', 'orphan109')}
    old = dict(height=111, hash=record['blockHash'], previous=row['inclusion']['previous'], active=False)
    distinct(record['txid'], record['signedDigest'], old['hash'], old['previous'],
             row['tip'], row['previous'], row['utxoHash'], *history.values(), *branch.values())
    proof = dict(identity(record), **history, event='return-confirmed', height=113,
                 chainwork=f'{228:064x}', tip=row['tip'], previous=row['previous'],
                 utxoHash=row['utxoHash'], branch=dict(branch, orphanConfirmations=-1),
                 inclusion=old, replacementTransactions=1, tipTransactions=2, pending=0,
                 confirmations=1, feeSats=2910, networkactive=True, verified=True)
    role = peer_state(node, True, boot)
    if node != 'B':
        role['walletConfirmations'] = 1
    if node == 'C':
        role['debit'] = dict(txid=record['txid'], sends=1, debitSats=250_000_000, feeSats=2910,
                             changeSats=449_997_090, confirmations=1, blockHash=proof['tip'])
    require(canonical(row) == canonical(dict(id=node, **proof, **role)))
    return proof, boot


def agreed_state(online, record):
    if record['height'] == 113:
        proof, _ = pair(online, verify_saved, record, None)
        return proof

    # No cached observation of 112 is supplied. Require the same two
    # independent peers and the same ledger on a second round of reads.
    proof, boots = pair(online, inspect_replacement, record)
    require(pair(online, inspect_replacement, record) == (proof, boots))
    return proof


def recover(online, path):
    require(online in ('A', 'C'))
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        original = generation(path)
        record = receipt(directory, path, original)
        print(json.dumps(dict(mode='recover-late', journalSha256=journal_hash(record))), flush=True)
        proof = agreed_state(online, record)

        # Reads can block. Check that no other writer won the race before
        # acting on them, then hold the lock through the acknowledgement.
        fcntl.flock(directory, fcntl.LOCK_EX | fcntl.LOCK_NB)
        require(receipt(directory, path, original) == record)
        if proof['event'] == 'renewal-displaced':
            print(json.dumps(dict(result='displaced', height=112, pending=True, exit=DISPLACED)), flush=True)
            return DISPLACED

        updated = dict(record, height=113, blockHash=proof['tip'])
        visible = original
        if record != updated:
            visible = replace_file(directory, path, original, record, updated)
        os.fsync(directory)
        require(receipt(directory, path, visible) == updated)
        outcome = 'reused' if record == updated else 'replaced'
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
        sys.exit('Late recovery stopped.')
