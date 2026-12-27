"""Check one fresh pair of private payment observations after a reorganization."""
import json
import os
from pathlib import Path
import stat
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from mixed_controller import check_snapshot
from payment_controller import canonical, fields, identity, read_message, request, require
from rollback_controller import check_branch, check_index, check_wallet, load, replace, valid_hash

DEFERRED = 76


def read_branch():
    # Only the observed branch crosses the process boundary. Never accept a
    # proposed next tip, a transaction decision or a wallet reply in its place.
    branch = read_message()
    require(set(branch) == {'creditBlock', 'orphan', 'block103', 'block104'})
    for value in branch.values():
        valid_hash(value)
    require(len(set(branch.values())) == len(branch))
    return branch


def observe(node, payment, branch):
    row = request(node, 'lookup-return')
    require(canonical(row['branch']) == canonical(branch))
    if row['event'] == 'rolled-back':
        check_snapshot(row, node, payment, branch)
        return row

    # In this exercise the next block is a direct extension of the 104 tip.
    # Each guest verifies that link from its own copy of the chain.
    height = 105
    fields(row, id=node, event='reconfirmed', height=height, chainwork=f'{2 * (height + 1):064x}',
           pending=0, networkactive=True, verified=True, onChain=False, available=False,
           txReceivedBytes=5428, txSentBytes=5428)
    require(identity(row['spend']) == payment)
    fields(row['credit'], amountSats=700000000, changeSats=4299997090, feeSats=2910)
    fields(row['spend'], inputTxid=row['credit']['txid'], inputVout=0,
           amountSats=250000000, changeSats=449997090, feeSats=2910)
    check_branch(row, {}, height)
    if node == 'B':
        fields(row, connections=2, walletCount=0)
        check_index(row, height, pending=False)
    else:
        fields(row, connections=1, walletLocked=True)
        check_wallet(row, height, pending=False)
    return row


def read_pair(online, payment, branch):
    miner = observe('B', payment, branch)
    wallet = observe(online, payment, branch)
    for key in ('spend', 'credit'):
        require(canonical(wallet[key]) == canonical(miner[key]))

    if miner['height'] != wallet['height']:
        require(miner['height'] == 104 and wallet['height'] == 105)
        require(miner['chainwork'] < wallet['chainwork'] and miner['utxoHash'] != wallet['utxoHash'])
        return None

    fields(wallet, tip=miner['tip'], utxoHash=miner['utxoHash'])
    if miner['pending']:
        return dict(payment, version=1, state='pending')
    return dict(payment, version=1, state='confirmed', height=miner['height'], blockHash=miner['tip'])


def main(online, path):
    require(online in ('A', 'C'))
    info = path.parent.lstat()
    require(stat.S_ISDIR(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o700
            and info.st_uid == os.getuid())
    previous = load(path)
    require(previous['state'] == 'unknown')
    current = read_pair(online, identity(previous), read_branch())
    if current is None:
        # End this observation after two replies. A later reconciliation
        # must open the journal again and obtain its own pair of responses.
        require(load(path) == previous)
        print(json.dumps(dict(result='deferred')), flush=True)
        return DEFERRED
    replace(path, previous, current)
    print(json.dumps(dict(result=current['state'])), flush=True)
    return 0


if __name__ == '__main__':
    try:
        require(len(sys.argv) == 3)
        sys.exit(main(sys.argv[1], Path(sys.argv[2])))
    except (KeyError, ValueError, TypeError, OSError, RecursionError):
        sys.exit('Bounded observer stopped.')
