"""One private relay trial. Reopening the journal never authorizes a send."""
import json
import os
import re
import stat
import sys
from pathlib import Path
from tempfile import NamedTemporaryFile


def require(condition):
    if not condition:
        raise ValueError('invalid controller state')


def canonical(value):
    return (json.dumps(value, sort_keys=True, separators=(',', ':')) + '\n').encode()


def identity(row):
    payment = {key: row[key] for key in ('txid', 'signedDigest')}
    for value in payment.values():
        require(isinstance(value, str) and re.fullmatch('[0-9a-f]{64}', value))
    return payment


def record(payment, state):
    return canonical(dict(payment, version=1, state=state))


def load_pending(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as source:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o600
                and info.st_uid == os.getuid() and info.st_nlink == 1 and info.st_size < 512)
        data = source.read(512)
    payment = identity(json.loads(data))
    require(data == record(payment, 'unknown'))
    return payment


def persist(path, payment, state, *, block=None):
    # The supervisor provides an exclusive private directory for one payment.
    # Publish a complete, durable intent without replacing a prior decision.
    temp = NamedTemporaryFile(dir=path.parent, delete=False)
    try:
        with temp:
            details = dict(payment, blockHash=block['tip'], height=block['height']) if block else payment
            temp.write(record(details, state))
            temp.flush()
            os.fsync(temp.fileno())
        if state == 'unknown':
            os.link(temp.name, path)
        else:
            require(load_pending(path) == payment)
            os.replace(temp.name, path)
    finally:
        Path(temp.name).unlink(missing_ok=True)
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def unique(fields):
    row = dict(fields)
    require(len(row) == len(fields))
    return row


def read_message():
    line = sys.stdin.buffer.readline(4096)
    require(line.endswith(b'\n'))
    row = json.loads(line, object_pairs_hook=unique)
    require(isinstance(row, dict))
    return row


def request(node, command):
    print(json.dumps(dict(node=node, command=command)), flush=True)
    return read_message()


class Relay:
    def __init__(self):
        self.chain = None
        self.boots = {}

    def check(self, node, command, **expected):
        self.validate(request(node, command), node, command, **expected)

    def validate(self, row, node, command, *, connections=1, networkactive=True, **expected):
        if self.chain is None:
            self.chain = {key: row[key] for key in ('tip', 'chainwork')}
            for value in self.chain.values():
                require(isinstance(value, str) and re.fullmatch('[0-9a-f]{64}', value))
        # Optional guest metadata is also validated by the topology verifier.
        boot = row.pop('boot', None)
        require(boot == self.boots.setdefault(node, boot))
        row.pop('channels', None)
        if command == 'observe-replacement':
            elapsed = row.pop('elapsedMs')
            require(type(elapsed) is int and elapsed >= 15_000)
        role = dict(walletCount=0) if node == 'B' else dict(walletLocked=True, sendCalls=1)
        expected.update(id=node, event=command, height=104, connections=connections,
                        networkactive=networkactive, **role, **self.chain)
        # Compare JSON types exactly. In Python, True == 1 and 0.0 == 0.
        require(canonical(row) == canonical(expected))


def reconcile(payment, mode):
    relay = Relay()
    check = relay.check
    idle = dict(txReceivedBytes=0, txSentBytes=0)
    vacant = dict(pending=0, sequence=1, txid=None, signedDigest=None, **idle)
    received = dict(pending=1, sequence=2, txReceivedBytes=5428, txSentBytes=0, **payment)
    empty = dict(delivery='unknown', **vacant)
    waiting = dict(pending=1, sequence=2, delivery='unknown', **idle, **payment)

    if mode == 'inspect':
        # The previous read died with its controller. Query B again and
        # validate the entire observation before choosing the next action.
        row = request('B', 'recheck-relay')
        hold = row['pending'] == 0
        relay.validate(row, 'B', 'recheck-relay', samePeer=True, retrySuppressed=not hold,
                       **(vacant if hold else received))
    else:
        check('B', 'receipt-pending', samePeer=True, **empty)
        hold = mode == 'hold'

    if mode == 'hold':
        check('C', 'drop-return', connections=0, networkactive=False, pending=1,
              outboundPaused=False, discarded=True, delivery='unknown', **idle)
        check('B', 'miner-unlinked', connections=0, pending=0, delivery='unknown')
        check('C', 'return-reconnected', peerChanged=True, **waiting)
        check('B', 'observe-replacement', peerChanged=True, windowMs=15_000, automatic=False, **empty)
    if hold:
        check('B', 'recheck-replacement', samePeer=True, retrySuppressed=False, **empty)
        check('C', 'hold-return', samePeer=True, **waiting)
        return 'unknown'

    if mode != 'inspect':
        check('C', 'resume-return', pending=1, outboundPaused=False, delivery='unknown', **payment)
    if mode == 'watch':
        # The supervisor kills this process before returning the observation.
        request('B', 'recheck-late')
        raise ValueError('unexpected response')

    check('B', 'relay-received', **received)
    check('C', 'relay-sent', pending=1, sequence=2, txReceivedBytes=0, txSentBytes=5428,
          announcement='retry', replyWithheld=True, **payment)
    return 'received'


def fields(row, **expected):
    # Keep booleans, fractional heights and integers distinct on the wire.
    require(canonical({key: row[key] for key in expected}) == canonical(expected))


def check_block(row, node, payment):
    """The private trial has exactly one new block above the replacement fork."""
    fields(row, id=node, event='reconfirmed', height=105, pending=0, networkactive=True,
           verified=True, onChain=False, available=False)
    require(identity(row['spend']) == payment)
    branch = row['branch']
    hashes = [row['tip'], branch['creditBlock'], branch['block103'], branch['block104'],
              branch['orphan'], row['utxoHash']]
    for value in hashes + [row['chainwork']]:
        require(isinstance(value, str) and re.fullmatch('[0-9a-f]{64}', value) and int(value, 16))
    require(len(set(hashes)) == len(hashes))


def check_miner(row, payment):
    check_block(row, 'B', payment)
    fields(row, connections=2, walletCount=0, txReceivedBytes=5428, txSentBytes=0)
    index = row['index']
    fields(index, stale=False, tip=row['tip'], height=105, pending=0)
    # Both the payment and its change must refer to this active block.
    spend = row['spend']
    for vout, key, address, amount in (
        (0, 'returned', 'address', 'amountSats'),
        (1, 'change', 'changeAddress', 'changeSats'),
    ):
        fields(index[key], txid=payment['txid'], vout=vout, height=105, confirmations=1,
               blockHash=row['tip'], address=spend[address], sats=spend[amount])


def settle(payment):
    """Read both peers anew. The process receives no earlier pool reply."""
    miner = request('B', 'lookup-return')
    if miner['event'] == 'recheck-replacement':
        relay = Relay()
        idle = dict(samePeer=True, delivery='unknown', txSentBytes=0, txReceivedBytes=0)
        relay.validate(miner, 'B', 'recheck-replacement', pending=0, sequence=1, txid=None,
                       signedDigest=None, retrySuppressed=False, **idle)
        relay.validate(request('C', 'lookup-return'), 'C', 'hold-return', pending=1,
                       sequence=2, **idle, **payment)
        return None

    check_miner(miner, payment)
    sender = request('C', 'lookup-return')
    check_block(sender, 'C', payment)
    fields(sender, connections=1, walletLocked=True, txReceivedBytes=0, txSentBytes=5428)
    for key in ('tip', 'branch', 'chainwork', 'utxoHash', 'spend', 'credit'):
        require(canonical(sender[key]) == canonical(miner[key]))
    spend = miner['spend']
    fields(sender['wallet'], pendingSats=0, spendableSats=spend['changeSats'])
    if 'accounting' in sender:
        fields(sender['accounting'], sends=1, txid=payment['txid'], blockHash=miner['tip'],
               confirmations=1, debitSats=spend['amountSats'], feeSats=spend['feeSats'],
               changeSats=spend['changeSats'])
    return miner


def main(mode, path):
    info = path.parent.lstat()
    require(stat.S_ISDIR(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o700 and info.st_uid == os.getuid())
    if mode == 'begin':
        row = read_message()
        payment = identity(row)
        require(row == payment)
        persist(path, payment, 'unknown')
        request('C', 'retry-without-reply')
        # No response here constitutes an independent receipt.
        raise ValueError('unexpected response')

    require(mode in ('recover', 'hold', 'watch', 'inspect', 'settle'))
    payment = load_pending(path)
    block = None
    if mode == 'settle':
        block = settle(payment)
        result = 'confirmed' if block else 'unknown'
    else:
        result = reconcile(payment, mode)
    if result in ('received', 'confirmed'):
        persist(path, payment, result, block=block)
    else:
        require(load_pending(path) == payment)
    print(json.dumps(dict(result=result)), flush=True)


if __name__ == '__main__':
    try:
        require(len(sys.argv) == 3)
        main(sys.argv[1], Path(sys.argv[2]))
    except (KeyError, ValueError, TypeError, OSError, RecursionError):
        sys.exit('Payment controller stopped without confirming delivery.')
