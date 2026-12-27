"""Defer receipt publication when a block separates the miner and wallet reads."""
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
from payment_moving import ADVANCED, publish, require_child
from payment_reconfirm import receipt
from payment_supervisor import generation

SPLIT = 79


def read_pair(online, record):
    miner, first = observe('B', record)
    wallet, second = observe(online, record)
    require((first is None and second is None) or (first and second and first != second))
    return miner, wallet, (first, second)


def inspect_views(online, record):
    """Return either an agreed inclusion or a refusal that carries no receipt."""
    first, wallet, boots = read_pair(online, record)
    miner = first
    if first == wallet and record['height'] == 111:
        # A stale receipt needs two agreeing pairs before it can be replaced.
        miner, wallet, current_boots = read_pair(online, record)
        require(current_boots == boots)

    if miner != wallet:
        # Only the wallet may have advanced, by exactly one empty block.
        # A changed miner plus a changed wallet would span two transitions.
        require(miner == first)
        require_child(miner, wallet)
        return None, dict(result='split', minerHeight=miner['height'],
                          walletHeight=wallet['height'], exit=SPLIT)
    if first != miner:
        require_child(first, miner)
        return None, dict(result='advanced', fromHeight=first['height'],
                          toHeight=miner['height'], exit=ADVANCED)
    if first['event'] == 'renewal-displaced':
        return None, dict(result='displaced', height=112, pending=True, exit=DISPLACED)
    return first['activeInclusion'], None


def recover(online, path):
    require(online in ('A', 'C'))
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        original = generation(path)
        record = receipt(directory, path, original)
        print(json.dumps(dict(mode='recover-split', journalSha256=journal_hash(record))), flush=True)
        inclusion, refusal = inspect_views(online, record)

        # A competing writer invalidates the decision even on a retryable split.
        fcntl.flock(directory, fcntl.LOCK_EX | fcntl.LOCK_NB)
        require(receipt(directory, path, original) == record)
        if refusal is not None:
            print(json.dumps(refusal), flush=True)
            return refusal['exit']
        return publish(directory, path, original, record, inclusion)
    finally:
        os.close(directory)


if __name__ == '__main__':
    try:
        require(len(sys.argv) == 3)
        sys.exit(recover(sys.argv[1], Path(sys.argv[2])))
    except (KeyError, ValueError, TypeError, OSError, RuntimeError):
        sys.exit('Split recovery stopped.')
