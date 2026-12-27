"""Compare C's locked wallet with B's wallet-free index across backup restoration and reorg."""
import argparse
from pathlib import Path
import queue
import subprocess
import sys
import threading

sys.dont_write_bytecode = True
from cluster import Cluster, ROOT, digest, require, same
from partition import Local, Processes, MODULES as PARTITION_MODULES

GUEST = 'lab/receive-guest.mjs'
MODULES = ['lab/wallet-observe-guest.mjs', 'wallet/receive.mjs', 'wallet/snapshot.mjs', 'native/index.mjs', 'lab/explorer-guest.mjs',
           'lab/partition-guest.mjs', *PARTITION_MODULES]


class ReceiveCluster(Cluster):
    def source_hashes(self):
        return {**super().source_hashes(), 'lab/partition.py': digest(ROOT / 'lab/partition.py')}


class ReceiveProcess(Local):
    def __init__(self, work, binary, name, events, hub):
        self.name, self.events = name, events
        self.lines = queue.Queue()
        data = work / name
        data.mkdir(mode=0o700)
        self.vm = subprocess.Popen(['node', ROOT / GUEST, name, binary, data, str(hub)],
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   text=True, errors='replace')
        threading.Thread(target=self._read, daemon=True).start()


class ReceiveProcesses(Processes):
    def source_hashes(self):
        files = ['lab/receive.py', GUEST, *MODULES]
        return {**super().source_hashes(), **{p: digest(ROOT / p) for p in files}}

    def boot(self, name):
        node = ReceiveProcess(self.work, self.binary, name, self.events, self.hub)
        self.stack.callback(node.close)
        return node


def exercise(lab):
    b = lab.boot('B')
    initial = lab.ready(b)
    a, c = lab.boot('A'), lab.boot('C')
    same(initial, lab.ready(a))
    recipient = lab.ready(c)
    same(initial, recipient)
    address = recipient['recipient']
    funded = a.act('fund')
    for node in (a, b, c):
        same(funded, node.act('connected'))
    waiting = c.act('backup')
    same(funded, waiting)
    require(waiting['wallet']['receive']['status'] == 'waiting' and waiting['backupCreated'],
            'expected pre-payment backup')
    sent = a.act('pay ' + address)
    require(sent['height'] == 101 and sent['pending'] == 1, 'missing payment')

    def compare(target, restore=False):
        height = target['height']
        event = 'audit ' + str(height)
        wallet_row = c.act('restore' if restore else event)
        index_row = b.act('scan ' + address if height == 101 else event)
        rows = [wallet_row, index_row]
        if height != 102:
            rows.append(a.act(event))
        for row in rows:
            same(target, row)
            require(row['verified'] and row['txid'] == sent['txid'] and
                    row['signedDigest'] == sent['signedDigest'], 'different signed payment')
            require(row['utxoHash'] == index_row['utxoHash'], 'ledger disagreement')
        wallet, index = wallet_row['wallet'], index_row['index']
        require(wallet['walletLocked'] and len(wallet['receipts']) == index['receipts'] == 1,
                'wallet lock or history mismatch')
        receipt = wallet['receipts'][0]
        for field in ('height', 'tip', 'spendableSats', 'pendingSats'):
            require(wallet[field] == index[field], 'wallet and index disagree on ' + field)
        for field in ('txid', 'address', 'confirmations'):
            require(receipt[field] == index[field], 'receipt differs from explorer')
        if height == 101:
            require(rows[2]['txSentBytes'] == index_row['txReceivedBytes'] > 0 and
                    index_row['txSentBytes'] == wallet_row['txReceivedBytes'] > 0, 'native relay missing')
        return wallet

    compare(sent)
    # The payer builds a competing empty branch. The recipient sees both
    # confirmations via native peer traffic, including the first one before restore.
    same(sent, a.act('disconnect'))
    same(sent, b.act('one-peer'))
    first = b.act('confirm')
    before = compare(first)
    after = compare(first, restore=True)
    # Restore rescans can assign a new wallet-local time. The chain identity
    # and economic details must remain identical across that rescan.
    fields = ('address', 'txid', 'vout', 'blockHeight', 'confirmations', 'amountSats', 'status')
    require(all(before['receipts'][0][k] == after['receipts'][0][k] for k in fields),
            'receipt changed across restore')
    branch = a.act('compete')
    require(branch['height'] == 103 and int(branch['chainwork'], 16) > int(first['chainwork'], 16),
            'insufficient competing work')
    a.act('reconnect')
    compare(branch)
    final = b.act('confirm')
    compare(final)
    for node in (c, a, b):
        same(final, node.act('halt'))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('binary', type=Path)
    parser.add_argument('report', type=Path)
    parser.add_argument('--vm-tools', type=Path)
    args = parser.parse_args()
    with (ReceiveCluster(args.vm_tools, args.binary, GUEST, MODULES, args.report)
          if args.vm_tools else ReceiveProcesses(args.binary, args.report)) as lab:
        exercise(lab)
    print('PASS', args.report)
