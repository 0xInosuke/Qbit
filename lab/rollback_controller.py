"""Reconcile one signed return across the private lab's three fork snapshots."""
import fcntl
import json
import os
from pathlib import Path
import re
import stat
import sys
from tempfile import NamedTemporaryFile

sys.path.insert(0, str(Path(__file__).resolve().parent))
from payment_controller import canonical, fields, identity, read_message, request, require


# These heights and amounts describe the fixed regtest exercise only.
NEXT_READ = {
    'unknown': ('first-confirmed', 103),
    'confirmed': ('rolled-back', 104),
    'pending': ('reconfirmed', 105),
}


def valid_hash(value):
    require(isinstance(value, str) and re.fullmatch('[0-9a-f]{64}', value) and int(value, 16))


def load(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as source:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o600
                and info.st_uid == os.getuid() and info.st_nlink == 1 and info.st_size < 512)
        data = source.read(512)
    row = json.loads(data)
    require(row['state'] in NEXT_READ)
    expected = dict(identity(row), version=1, state=row['state'])
    if row['state'] == 'confirmed':
        valid_hash(row['blockHash'])
        expected.update(height=103, blockHash=row['blockHash'])
    require(data == canonical(expected))
    return expected


def replace(path, previous, current):
    # Serialize writers in the private trial directory. Recheck the original
    # record under the lock, after both potentially slow network observations.
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(directory, fcntl.LOCK_EX | fcntl.LOCK_NB)
        require(load(path) == previous)
        temp = NamedTemporaryFile(dir=path.parent, delete=False)
        try:
            with temp:
                temp.write(canonical(current))
                temp.flush()
                os.fsync(temp.fileno())
            os.replace(temp.name, path)
            os.fsync(directory)
        finally:
            Path(temp.name).unlink(missing_ok=True)
    finally:
        os.close(directory)


def check_branch(row, previous, height):
    branch = row['branch']
    hashes = [branch['creditBlock'], branch['block103'], row['utxoHash']]
    if height == 103:
        fields(branch, block103=row['tip'], block104=None, orphan=None)
    else:
        hashes.extend([branch['block104'], branch['orphan']])
        if height == 104:
            fields(branch, block104=row['tip'], orphan=previous['blockHash'])
        else:
            hashes.append(row['tip'])
    for value in hashes:
        valid_hash(value)
    require(len(set(hashes)) == len(hashes))


def check_index(row, height, pending):
    index, credit, spend = row['index'], row['credit'], row['spend']
    fields(index, stale=False, height=height, tip=row['tip'], peers=row['connections'],
           pending=int(pending))
    fields(index['credit'], txid=credit['txid'], vout=0, address=credit['address'],
           sats=credit['amountSats'], blockHash=row['branch']['creditBlock'],
           height=102, confirmations=height - 101)
    for vout, key, address, amount in (
        (0, 'returned', 'address', 'amountSats'),
        (1, 'change', 'changeAddress', 'changeSats'),
    ):
        fields(index[key], txid=spend['txid'], vout=vout, address=spend[address], sats=spend[amount],
               height=None if pending else height, blockHash=None if pending else row['tip'],
               confirmations=0 if pending else 1)
    change = spend['changeSats']
    fields(index['changeAccount'], address=spend['changeAddress'],
           spendableSats=0 if pending else change, pendingSats=change if pending else 0)


def check_wallet(row, height, pending):
    # A tracks its incoming return. C tracks the original credit plus change.
    receiver = row['id'] == 'A'
    credit, spend = row['credit'], row['spend']
    amount = spend['amountSats'] if receiver else spend['changeSats']
    base = credit['changeSats'] if receiver else 0
    wallet = row['wallet']
    fields(wallet, spendableSats=base if pending else base + amount,
           pendingSats=amount if pending else 0)
    incoming = spend if receiver else credit
    unconfirmed = receiver and pending
    status = 'pending' if unconfirmed else 'confirmed'
    value = incoming['amountSats']
    receipt = dict(txid=incoming['txid'], vout=0, status=status, amountSats=value,
                   confirmations=(0 if pending else 1) if receiver else height - 101,
                   blockHeight=(None if pending else height) if receiver else 102)
    fields(wallet['receive'], address=incoming['address'], expectedSats=value,
           confirmedSats=0 if unconfirmed else value, pendingSats=value if unconfirmed else 0,
           status=status, payments=[receipt])


def reconcile(previous, online):
    event, height = NEXT_READ[previous['state']]
    pending = event == 'rolled-back'
    common = dict(event=event, height=height, chainwork=f'{2 * (height + 1):064x}',
                  pending=int(pending), networkactive=True, verified=True, onChain=pending,
                  available=False, txReceivedBytes=5428, txSentBytes=5428)
    miner = request('B', 'lookup-return')
    fields(miner, id='B', walletCount=0, connections=1 if height == 103 else 2, **common)
    require(identity(miner['spend']) == identity(previous))
    fields(miner['credit'], amountSats=700000000, changeSats=4299997090, feeSats=2910)
    fields(miner['spend'], inputTxid=miner['credit']['txid'], inputVout=0,
           amountSats=250000000, changeSats=449997090, feeSats=2910)
    check_branch(miner, previous, height)
    check_index(miner, height, pending)

    peer = request(online, 'lookup-return')
    fields(peer, id=online, walletLocked=True, connections=1, **common)
    for key in ('branch', 'tip', 'utxoHash', 'credit', 'spend'):
        require(canonical(peer[key]) == canonical(miner[key]))
    check_wallet(peer, height, pending)

    # Build from the signed identity so the detached block cannot leak
    # through a partial update. There is no transaction submission command.
    current = dict(identity(previous), version=1, state='pending')
    if not pending:
        current.update(state='confirmed', height=height, blockHash=miner['tip'])
    return current


def main(online, path):
    require(online in ('A', 'C'))
    info = path.parent.lstat()
    require(stat.S_ISDIR(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o700
            and info.st_uid == os.getuid())
    previous = load(path)
    current = reconcile(previous, online)
    replace(path, previous, current)
    if current['state'] == 'pending':
        print(json.dumps(dict(checkpoint='rollback-durable')), flush=True)
        # The fault injector interrupts this wait before acknowledgement.
        require(read_message() == {'ack': 'rollback-durable'})
    print(json.dumps(dict(result=current['state'])), flush=True)


if __name__ == '__main__':
    try:
        require(len(sys.argv) == 3)
        main(sys.argv[1], Path(sys.argv[2]))
    except (KeyError, ValueError, TypeError, OSError, RecursionError):
        sys.exit('Rollback controller stopped.')
