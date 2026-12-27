"""Replace a displaced receipt only after the same return is mined again."""
import fcntl
import json
import os
from pathlib import Path
import secrets
import stat
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from payment_advanced import observe, peer_state
from payment_concurrent import journal_hash
from payment_controller import canonical, identity, request, require
from payment_reconcile_ack import read_confirmation
from payment_supervisor import generation
from rollback_controller import valid_hash


def check_confirmation(node, row, boot, payment, branch, inactive, parent, replacement):
    hashes = [payment['txid'], payment['signedDigest'], row['tip'], row['utxoHash'],
              inactive, parent, replacement, *(branch[k] for k in ('block104', 'orphan', 'block105', 'block106'))]
    for value in hashes:
        valid_hash(value)
    require(len(set(hashes)) == len(hashes))
    inclusion = dict(height=107, hash=inactive, previous=branch['block106'], active=False)
    proof = dict(identity(payment), event='resettled', height=109, chainwork=f'{220:064x}',
                 branch=branch, inclusion=inclusion, networkactive=True, verified=True, replacementTransactions=1,
                 tip=row['tip'], utxoHash=row['utxoHash'], previous=parent, replacement=replacement,
                 parentTransactions=1, tipTransactions=2, pending=0, confirmations=1, feeSats=2910)
    role = peer_state(node, True, boot)
    if node != 'B':
        role['walletConfirmations'] = 1
    require(canonical(row) == canonical(dict(id=node, **proof, **role)))
    return proof


def confirmation(node, pending, boot):
    # Bind the new block to the pending branch observed before mining.
    row = request(node, 'lookup-return')
    require(pending['utxoHash'] not in (row['tip'], row['utxoHash']))
    return check_confirmation(node, row, boot, pending, pending['branch'], pending['inclusion']['hash'],
                              pending['tip'], pending['previous'])


def replacement(online, record):
    pending, miner_boot = observe('B', record)
    require(pending['event'] == 'superseded')
    wallet, wallet_boot = observe(online, record)
    require(wallet == pending)
    require((miner_boot is None and wallet_boot is None) or
            (miner_boot and wallet_boot and miner_boot != wallet_boot))
    mined = confirmation('B', pending, miner_boot)
    require(confirmation(online, pending, wallet_boot) == mined)
    return dict(record, height=mined['height'], blockHash=mined['tip'])


def publish(directory, path, original, record, updated, *, before_sync=None):
    # The peer lookups may block. Serialize only the comparison, publication
    # and receipt, keeping the directory descriptor pinned throughout.
    fcntl.flock(directory, fcntl.LOCK_EX | fcntl.LOCK_NB)

    def unchanged():
        parent = os.fstat(directory)
        require(os.path.samestat(parent, path.parent.lstat()))
        require(stat.S_IMODE(parent.st_mode) == 0o700 and parent.st_uid == os.geteuid())
        require(generation(path) == original)

    unchanged()
    require(read_confirmation(path) == record)
    unchanged()
    data = canonical(updated)
    name = '.settle-' + secrets.token_hex(16)
    flags = os.O_RDWR | os.O_EXCL | os.O_CREAT | os.O_NOFOLLOW
    fd = os.open(name, flags, 0o600, dir_fd=directory)
    with os.fdopen(fd, 'w+b') as staged:
        try:
            staged.write(data)
            staged.flush()
            os.fsync(fd)
            unchanged()
            info = os.fstat(fd)
            require(stat.S_IMODE(info.st_mode) == 0o600 and info.st_nlink == 1)
            require(os.path.samestat(info, os.stat(name, dir_fd=directory, follow_symlinks=False)))
            os.replace(name, path.name, src_dir_fd=directory, dst_dir_fd=directory)
        except BaseException:
            os.unlink(name, dir_fd=directory)
            raise
        visible = generation(path)
        if before_sync is not None:
            before_sync()
        os.fsync(directory)
        staged.seek(0)
        require(staged.read(512) == data)
        require(os.path.samestat(os.fstat(directory), path.parent.lstat()))
        require(os.path.samestat(os.fstat(fd), path.lstat()))
        require(generation(path) == visible and visible[:2] != original[:2])
    print(json.dumps(dict(result='confirmed', height=updated['height'],
                          journalSha256=journal_hash(updated), directorySynced=True)), flush=True)


def settle(online, path, *, before_sync=None):
    require(online in ('A', 'C'))
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        parent = os.fstat(directory)
        require(stat.S_IMODE(parent.st_mode) == 0o700 and parent.st_uid == os.geteuid())
        original = generation(path)
        record = read_confirmation(path)
        require(generation(path) == original and os.path.samestat(parent, path.parent.lstat()))
        print(json.dumps(dict(mode='settle', journalSha256=journal_hash(record))), flush=True)
        updated = replacement(online, record)
        publish(directory, path, original, record, updated, before_sync=before_sync)
    finally:
        os.close(directory)


if __name__ == '__main__':
    try:
        require(len(sys.argv) == 3)
        settle(sys.argv[1], Path(sys.argv[2]))
    except (KeyError, ValueError, TypeError, OSError, RuntimeError):
        sys.exit('Payment settlement stopped.')
