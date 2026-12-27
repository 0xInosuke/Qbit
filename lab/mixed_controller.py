"""Read a private return across a tip change without committing mixed observations."""
import json
import os
from pathlib import Path
import stat
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from payment_controller import canonical, fields, identity, read_message, request, require
from rollback_controller import check_branch, check_index, check_wallet, load, replace, valid_hash

RETRY = 75


def check_snapshot(row, node, payment, anchor):
    # In this fixed exercise B's first confirmation is at 103. Only a
    # verified successor fork rooted at the same credit permits a retry.
    pending = bool(anchor)
    height = 104 if pending else 103
    fields(row, id=node, event='rolled-back' if pending else 'first-confirmed',
           height=height, chainwork=f'{2 * (height + 1):064x}', pending=int(pending),
           networkactive=True, verified=True, onChain=pending, available=False,
           txReceivedBytes=5428, txSentBytes=5428)
    require(identity(row['spend']) == payment)
    fields(row['credit'], amountSats=700000000, changeSats=4299997090, feeSats=2910)
    fields(row['spend'], inputTxid=row['credit']['txid'], inputVout=0,
           amountSats=250000000, changeSats=449997090, feeSats=2910)
    if pending:
        fields(row['branch'], **anchor)
    check_branch(row, {'blockHash': anchor.get('orphan')}, height)
    if node == 'B':
        fields(row, connections=2 if pending else 1, walletCount=0)
        check_index(row, height, pending)
    else:
        fields(row, connections=1, walletLocked=True)
        check_wallet(row, height, pending)


def read_pair(online, payment, anchor):
    miner = request('B', 'lookup-return')
    check_snapshot(miner, 'B', payment, anchor)
    wallet = request(online, 'lookup-return')
    for key in ('spend', 'credit'):
        require(canonical(wallet[key]) == canonical(miner[key]))

    if not anchor and wallet['event'] == 'rolled-back':
        displaced = dict(orphan=miner['tip'], creditBlock=miner['branch']['creditBlock'])
        check_snapshot(wallet, online, payment, displaced)
        require(wallet['utxoHash'] != miner['utxoHash'])
        return None

    check_snapshot(wallet, online, payment, anchor)
    for key in ('tip', 'branch', 'utxoHash'):
        require(canonical(wallet[key]) == canonical(miner[key]))
    current = dict(payment, version=1, state='pending')
    if not anchor:
        current.update(state='confirmed', height=miner['height'], blockHash=miner['tip'])
    return current


def main(online, path):
    require(online in ('A', 'C'))
    info = path.parent.lstat()
    require(stat.S_ISDIR(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o700
            and info.st_uid == os.getuid())
    previous = load(path)
    require(previous['state'] == 'unknown')
    anchor = read_message()
    if anchor:
        # The supervisor supplies only the old block and its parent. Neither
        # a payment decision nor a cached wallet reply crosses the restart.
        require(set(anchor) == {'orphan', 'creditBlock'})
        for value in anchor.values():
            valid_hash(value)
        require(anchor['orphan'] != anchor['creditBlock'])

    current = read_pair(online, identity(previous), anchor)
    if current is None:
        require(load(path) == previous)
        print(json.dumps(dict(result='retry')), flush=True)
        return RETRY

    replace(path, previous, current)
    print(json.dumps(dict(result=current['state'])), flush=True)
    return 0


if __name__ == '__main__':
    try:
        require(len(sys.argv) == 3)
        sys.exit(main(sys.argv[1], Path(sys.argv[2])))
    except (KeyError, ValueError, TypeError, OSError, RecursionError):
        sys.exit('Mixed-read controller stopped.')
