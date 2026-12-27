"""Supervise the split reads and recover a signed return from its journal."""
import hashlib
import json
import os
from pathlib import Path
import stat
import subprocess
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from bounded_trial import inspector as bounded_reader
from controller_trial import expect, send
from mixed_trial import inspector as mixed_reader
from payment_controller import (canonical, check_block, fields, identity, persist,
                                read_message, request, require)
from rollback_controller import check_index, check_wallet, load, replace


def generation(path):
    info = path.lstat()
    return info.st_dev, info.st_ino, info.st_ctime_ns


def delegate(reader, online, result, status):
    """Relay only the two expected lookups. Reap the worker before proceeding."""
    with reader as child:
        for node in ('B', online):
            expect(child, dict(node=node, command='lookup-return'))
            reply = request(node, 'lookup-return')
            send(child, reply)
        expect(child, dict(result=result))
        child.stdin.close()
        code = child.wait(timeout=10)
        require(code == status and not child.stdout.read(1))
    print(json.dumps(dict(result=result, exit=code)), flush=True)
    return reply['branch']


def final_pair(online, payment, *, first):
    # After restart B supplies the branch from its live index. The supervisor
    # receives no cached anchor, expected block hash or decision from the lab.
    miner = request('B', 'lookup-return')
    check_block(miner, 'B', payment)
    common = dict(chainwork=f'{212:064x}', txReceivedBytes=5428, txSentBytes=5428)
    fields(miner, walletCount=0, connections=2, **common)
    fields(miner['credit'], amountSats=700_000_000, changeSats=4_299_997_090, feeSats=2910)
    fields(miner['spend'], inputTxid=miner['credit']['txid'], inputVout=0,
           amountSats=250_000_000, changeSats=449_997_090, feeSats=2910)
    fields(miner['index'], readBlocks=int(first))
    check_index(miner, 105, pending=False)

    wallet = request(online, 'lookup-return')
    check_block(wallet, online, payment)
    fields(wallet, walletLocked=True, connections=1, **common)
    for key in ('branch', 'tip', 'utxoHash', 'credit', 'spend'):
        require(canonical(miner[key]) == canonical(wallet[key]))
    check_wallet(wallet, 105, pending=False)
    return dict(payment, version=1, state='confirmed', height=105, blockHash=miner['tip'])


def supervise(mode, online, path):
    require(mode in ('start', 'recover') and online in ('A', 'C'))
    directory = path.parent.lstat()
    require(stat.S_ISDIR(directory.st_mode) and stat.S_IMODE(directory.st_mode) == 0o700
            and directory.st_uid == os.geteuid())
    if mode == 'start':
        payment = read_message()
        require(payment == identity(payment))
        persist(path, payment, 'unknown')

    original = generation(path)
    intent = load(path)
    require(intent['state'] == 'unknown')
    digest = hashlib.sha256(canonical(intent)).hexdigest()
    print(json.dumps(dict(mode=mode, journalSha256=digest)), flush=True)

    if mode == 'start':
        branch = delegate(mixed_reader(online, path, {}), online, 'retry', 75)
        delegate(bounded_reader(online, path, branch), online, 'deferred', 76)

    require(generation(path) == original and load(path) == intent)
    decision = final_pair(online, identity(intent), first=mode == 'start')
    require(generation(path) == original)
    # replace() locks the journal directory and rereads the unresolved
    # payment before publishing and syncing the decision.
    replace(path, intent, decision)
    print(json.dumps(dict(result=decision['state'])), flush=True)


if __name__ == '__main__':
    try:
        require(len(sys.argv) == 4)
        supervise(sys.argv[1], sys.argv[2], Path(sys.argv[3]))
    except (KeyError, ValueError, TypeError, OSError, RuntimeError, subprocess.TimeoutExpired):
        sys.exit('Payment supervisor stopped.')
