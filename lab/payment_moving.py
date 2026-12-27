"""Withhold a private receipt if a new block separates two agreed observations."""
import fcntl
import json
import os
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from payment_concurrent import journal_hash
from payment_controller import require
from payment_depth import observe
from payment_displaced import DISPLACED
from payment_reconfirm import pair, receipt
from payment_renew import distinct, replace_file
from payment_supervisor import generation

ADVANCED = 78


def require_child(before, after):
    """Only a single empty child of the observed tip qualifies for a retry."""
    require('descendants' in before and 'descendants' in after)
    height = before['height'] + 1
    distinct(before['utxoHash'], after['utxoHash'], after['tip'])
    expected = dict(before, height=height, event=f'return-depth-{height}',
                    tip=after['tip'], previous=before['tip'], utxoHash=after['utxoHash'],
                    chainwork=f"{int(before['chainwork'], 16) + 2:064x}",
                    confirmations=before['confirmations'] + 1,
                    descendants=[*before['descendants'], after['tip']])
    require(after == expected)


def read_views(online, record):
    first, boots = pair(online, observe, record)
    # Reuse already binds the active inclusion on disk. Replacing a stale
    # receipt requires two consistent peer pairs in this process.
    if record['height'] == 113:
        return first, None
    second, current_boots = pair(online, observe, record)
    require(current_boots == boots)
    if first == second:
        return first, None
    require_child(first, second)
    return first, second['height']


def publish(directory, path, original, record, inclusion):
    updated = dict(record, height=inclusion['height'], blockHash=inclusion['hash'])
    visible = original
    if updated != record:
        visible = replace_file(directory, path, original, record, updated)
    os.fsync(directory)
    require(receipt(directory, path, visible) == updated)
    outcome = 'reused' if updated == record else 'replaced'
    print(json.dumps(dict(result='confirmed', outcome=outcome, height=updated['height'],
                          journalSha256=journal_hash(updated), directorySynced=True)), flush=True)
    return 0


def recover(online, path):
    require(online in ('A', 'C'))
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        original = generation(path)
        record = receipt(directory, path, original)
        print(json.dumps(dict(mode='recover-moving', journalSha256=journal_hash(record))), flush=True)
        view, advanced_to = read_views(online, record)

        # A competing writer invalidates even a retryable result.
        fcntl.flock(directory, fcntl.LOCK_EX | fcntl.LOCK_NB)
        require(receipt(directory, path, original) == record)
        if advanced_to is not None:
            print(json.dumps(dict(result='advanced', fromHeight=view['height'],
                                  toHeight=advanced_to, exit=ADVANCED)), flush=True)
            return ADVANCED
        if view['event'] == 'renewal-displaced':
            print(json.dumps(dict(result='displaced', height=112, pending=True, exit=DISPLACED)), flush=True)
            return DISPLACED
        return publish(directory, path, original, record, view['activeInclusion'])
    finally:
        os.close(directory)


if __name__ == '__main__':
    try:
        require(len(sys.argv) == 3)
        sys.exit(recover(sys.argv[1], Path(sys.argv[2])))
    except (KeyError, ValueError, TypeError, OSError, RuntimeError):
        sys.exit('Moving recovery stopped.')
