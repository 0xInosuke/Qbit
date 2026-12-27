"""Stop the payer's daemon before mining and catch up through native P2P."""
import argparse
from pathlib import Path
import queue
import subprocess
import sys
import threading

sys.dont_write_bytecode = True
from cluster import ROOT, digest, require, same
from partition import Local, Processes, GUEST as PEER, MODULES as DEPS
from receive import ReceiveCluster

GUEST = 'lab/payer-offline-guest.mjs'
RECOVERY = ['lab/interrupt-recovery.mjs', 'lab/payer-resume.mjs']
MODULES = [PEER, *DEPS, 'lab/receive.py', *RECOVERY]


class Payer(Local):
    def __init__(self, work, binary, events, hub):
        self.name, self.events = 'A', events
        self.lines = queue.Queue()
        data = work / self.name
        data.mkdir(mode=0o700)
        self.vm = subprocess.Popen(['node', ROOT / GUEST, self.name, binary, data, str(hub)],
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   text=True, errors='replace')
        threading.Thread(target=self._read, daemon=True).start()


class PayerProcesses(Processes):
    def source_hashes(self):
        files = ['lab/payer-offline.py', GUEST, 'lab/receive.py', *RECOVERY]
        return {**super().source_hashes(), **{p: digest(ROOT / p) for p in files}}

    def boot(self, name):
        if name != 'A':
            return super().boot(name)
        node = Payer(self.work, self.binary, self.events, self.hub)
        self.stack.callback(node.close)
        return node


def exercise(lab):
    b = lab.boot('B')
    genesis = lab.ready(b)
    a, c = lab.boot('A'), lab.boot('C')
    same(genesis, lab.ready(a))
    receiver = lab.ready(c)
    same(genesis, receiver)
    funded = a.act('fund')
    require(funded['height'] == 101 and funded['pending'] == 0, 'funding failed')
    for node in (a, b, c):
        same(funded, node.act('connected'))

    sent = a.act('pay ' + receiver['recipient'])
    credit, relay, debit = [node.act('pending') for node in (c, b, a)]
    for row in (credit, relay, debit):
        same(sent, row)
        require(row['pending'] == 1 and row['txid'] == sent['txid'] and
                row['signedDigest'] == sent['signedDigest'], 'payment changed')
    require(debit['txSentBytes'] == relay['txReceivedBytes'] > 0 and
            relay['txSentBytes'] == credit['txReceivedBytes'] > 0, 'missing native relay')
    crash = a.act('crash')
    require(crash['signal'] == 'SIGKILL' and crash['noDump'] and crash['cookieCleared'],
            'payer interruption did not leave a clean restart boundary')
    sole = b.act('one-peer')
    same(sent, sole)
    require(sole['connections'] == 1, 'payer still connected')
    mined = b.act('confirm')
    require(mined['height'] == 102 and mined['pending'] == 0, 'confirmation failed')
    receipts = [node.act('audit 102') for node in (b, c)]

    # No transaction, block or wallet crosses this command channel.
    back = a.act('resume')
    require(back['recovery'] == ['preflight', 'startup', 'connection', 'download', 'inclusion',
                                 'wallet-load', 'accounting', 'ledger', 'status'],
            'incomplete payer recovery sequence')
    require(back['loadedAfterSync'] and back['txSentBytes'] == 0 and
            back['blockBytes'] > 0, 'payer did not learn the block from the miner')
    for row in receipts + [back, b.act('audit 102'), c.act('audit 102')]:
        same(mined, row)
        require(row['verified'] and row['txid'] == sent['txid'] and
                row['utxoHash'] == back['utxoHash'], 'confirmed ledger mismatch')
    for node in (c, a, b):
        same(mined, node.act('halt'))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('binary', type=Path)
    parser.add_argument('report', type=Path)
    parser.add_argument('--vm-tools', type=Path)
    args = parser.parse_args()
    with (ReceiveCluster(args.vm_tools, args.binary, GUEST, MODULES, args.report)
          if args.vm_tools else PayerProcesses(args.binary, args.report)) as lab:
        exercise(lab)
    print('PASS', args.report)
