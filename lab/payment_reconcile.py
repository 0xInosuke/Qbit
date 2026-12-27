"""Replace an inactive private payment confirmation after independent fresh reads."""
import fcntl
import json
import os
from pathlib import Path
import secrets
import stat
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from payment_ack import read_intent
from payment_concurrent import journal_hash
from payment_controller import canonical, identity, request, require
from payment_displaced import observe
from payment_supervisor import generation
from rollback_controller import valid_hash


def check_confirmation(node, row, payment, branch, boot):
    """Check the active branch and the node's exact role in the private trial."""
    hashes = [row['tip'], row['utxoHash'], payment['txid'], payment['signedDigest']]
    hashes.extend(branch[key] for key in ('block104', 'orphan', 'block105', 'block106'))
    for value in hashes:
        valid_hash(value)
    require(len(set(hashes)) == len(hashes))

    proof = dict(identity(payment), event='reconciled', height=107, chainwork=f'{216:064x}',
                 tip=row['tip'], previous=branch['block106'], utxoHash=row['utxoHash'],
                 pending=0, confirmations=1, verified=True, networkactive=True, branch=branch)
    miner = node == 'B'
    role = (dict(walletCount=0, connections=2) if miner else
            dict(walletLocked=True, connections=1, walletConfirmations=1, pendingSats=0,
                 spendableSats=4_549_997_090 if node == 'A' else 449_997_090))
    if boot is not None:
        role.update(boot=boot, channels=['10.17.17.1', '10.17.17.3'] if miner else ['10.17.17.2'])
    require(canonical(row) == canonical(dict(id=node, **proof, **role)))
    return proof


def confirmation(node, pending, boot):
    row = request(node, 'lookup-return')
    require(pending['utxoHash'] not in (row['tip'], row['utxoHash']))
    return check_confirmation(node, row, pending, pending['branch'], boot)


def replacement(online, intent):
    pending, miner_boot = observe('B', intent)
    wallet, wallet_boot = observe(online, intent)
    require(wallet == pending)
    require((miner_boot is None and wallet_boot is None) or
            (miner_boot and wallet_boot and miner_boot != wallet_boot))
    mined = confirmation('B', pending, miner_boot)
    require(confirmation(online, pending, wallet_boot) == mined)
    return dict(intent, height=mined['height'], blockHash=mined['tip'])


def publish(directory, path, original, intent, updated, *, after_sync=None):
    """Hold the directory lock through replacement, sync and acknowledgement."""
    fcntl.flock(directory, fcntl.LOCK_EX | fcntl.LOCK_NB)
    parent = os.fstat(directory)
    require(os.path.samestat(parent, path.parent.lstat()))
    require(generation(path) == original and read_intent(path) == intent)
    data = canonical(updated)
    name = '.reconcile-' + secrets.token_hex(16)
    flags = os.O_RDWR | os.O_EXCL | os.O_CREAT | os.O_NOFOLLOW
    fd = os.open(name, flags, 0o600, dir_fd=directory)
    with os.fdopen(fd, 'w+b') as staged:
        try:
            staged.write(data)
            staged.flush()
            os.fsync(fd)
            require(os.path.samestat(parent, path.parent.lstat()) and generation(path) == original)
            os.replace(name, path.name, src_dir_fd=directory, dst_dir_fd=directory)
        except BaseException:
            os.unlink(name, dir_fd=directory)
            raise
        visible = generation(path)
        os.fsync(directory)
        # Read from the original descriptor and require that exact file at the
        # destination. Byte-identical substitutions must never earn a receipt.
        staged.seek(0)
        require(staged.read(512) == data)
        info = os.fstat(fd)
        require(stat.S_IMODE(info.st_mode) == 0o600 and info.st_nlink == 1)
        require(os.path.samestat(parent, path.parent.lstat()) and os.path.samestat(info, path.lstat()))
        require(generation(path) == visible and visible[:2] != original[:2])
    if after_sync is not None:
        after_sync()
    print(json.dumps(dict(result='confirmed', height=107, journalSha256=journal_hash(updated),
                          directorySynced=True)), flush=True)


def reconcile(online, path, *, after_sync=None):
    require(online in ('A', 'C'))
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(directory)
        require(stat.S_IMODE(info.st_mode) == 0o700 and info.st_uid == os.geteuid())
        original = generation(path)
        intent = read_intent(path)
        require(intent['state'] == 'confirmed' and generation(path) == original)
        print(json.dumps(dict(mode='reconcile', journalSha256=journal_hash(intent))), flush=True)
        updated = replacement(online, intent)
        publish(directory, path, original, intent, updated, after_sync=after_sync)
    finally:
        os.close(directory)


if __name__ == '__main__':
    try:
        require(len(sys.argv) == 3)
        reconcile(sys.argv[1], Path(sys.argv[2]))
    except (KeyError, ValueError, TypeError, OSError, RuntimeError):
        sys.exit('Payment reconciliation stopped.')
