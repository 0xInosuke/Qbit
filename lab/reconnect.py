"""Compare passive reconnection with an immediate request to re-announce an existing pair."""
import argparse
from pathlib import Path
import queue
import subprocess
import sys
import threading
import time

sys.dont_write_bytecode = True
from cluster import Cluster, ROOT, digest, require, same
from pair import MODULES as PAIR_MODULES, PairProcesses
from partition import Local

GUEST = 'lab/reconnect-guest.mjs'
MODULES = ['lab/pair-guest.mjs', 'lab/miner-process.mjs', 'core/pair-status.mjs',
           'core/watch-pair.mjs', *PAIR_MODULES]


class ReconnectCluster(Cluster):
    def source_hashes(self):
        hashes = super().source_hashes()
        for path in ('lab/pair.py', 'lab/partition.py'):
            hashes[path] = digest(ROOT / path)
        return hashes


class ReconnectProcess(Local):
    def __init__(self, work, binary, name, events, hub):
        self.name, self.events = name, events
        self.lines = queue.Queue()
        data = work / name
        data.mkdir(mode=0o700, exist_ok=True)
        self.vm = subprocess.Popen(['node', ROOT / GUEST, name, binary, data, str(hub)],
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   text=True, errors='replace')
        threading.Thread(target=self._read, daemon=True).start()


class ReconnectProcesses(PairProcesses):
    def source_hashes(self):
        return {name: digest(ROOT / name) for name in
                ['lab/cluster.py', 'lab/partition.py', 'lab/pair.py', 'lab/reconnect.py', 'lab/accept.py',
                 'link.mjs', 'core/pair-cli.mjs', GUEST, *MODULES]}

    def boot(self, name):
        node = ReconnectProcess(self.work, self.binary, name, self.events, self.hub)
        self.stack.callback(node.close)
        return node


def recover(miner, source, policy, signed):
    """Allow one trusted source to announce its original pair at most once."""
    budget = {'immediate': 0, 'wait': 15000}[policy]
    same(signed, source.act('reconnect'))
    joined = time.monotonic_ns()
    pair = signed['pair']

    def watch(limit):
        row = miner.act(f'watch {source.name} {limit}')
        row['hostSinceJoinMs'] = (time.monotonic_ns() - joined) // 1_000_000
        info = row['watch']
        require(info['budgetMs'] == limit and info['tip'] == signed['tip'] and
                row['connections'] == 1 and row['generation'] == (2 if source.name == 'C' else 3),
                'unexpected peer or tip')
        return row

    row = watch(budget)
    before = row['watch']
    if before['state'] != 'pending':
        # Never interpret an RPC error, a stale tip, a changed peer or a
        # partial observation window as grounds to request another relay.
        require(before['state'] in ('unobserved', 'partial') and before['elapsedMs'] >= budget and
                before['largestGapMs'] <= 3000 and (not budget or before['samples'] >= 6),
                'inconclusive passive period')
        retry = source.act('relay')
        retry['hostSinceJoinMs'] = (time.monotonic_ns() - joined) // 1_000_000
        same(signed, retry)
        require(retry['pair'] == pair and retry['previewOnly'] and retry['explicitRelay'],
                'source did not relay the original pair')
        row = watch(45000)
        require(row['watch']['peerId'] == before['peerId'], 'peer changed across retry')
    same(signed, row)
    require(row['watch']['state'] == 'pending' and row['watch']['digests'] == pair['digests'],
            'pair did not reach the miner')
    sent = source.act('pending')
    same(signed, sent)
    require(sent['pair'] == pair and sent['connections'] == 1 and
            row['txReceivedBytes'] == sent['txSentBytes'] > 0 and row['txSentBytes'] == 0,
            'source and miner disagree on signed transaction traffic')


def exercise(lab, policy):
    b = lab.boot('B')
    initial = lab.ready(b)
    a = lab.boot('A')
    sender = lab.ready(a)
    c = lab.boot('C')
    recipient = lab.ready(c)
    same(initial, sender)
    same(initial, recipient)
    nodes = (a, b, c)
    funded = a.act('fund')
    for node in nodes:
        same(funded, node.act('connected'))
    signed = a.act('create ' + recipient['recipient'])
    pair = signed['pair']
    require(signed['height'] == 101 and signed['pending'] == 2, 'missing payment')
    seen = c.act('pending')
    middle = b.act('pending ' + ' '.join(pair['ids']))
    sent = a.act('pending')
    for row in (seen, middle, sent):
        same(signed, row)
    require(pair == seen['pair'] == sent['pair'] and middle['digests'] == pair['digests'] and
            sent['txSentBytes'] == middle['txReceivedBytes'] > 0 and
            middle['txSentBytes'] == seen['txReceivedBytes'] > 0, 'initial relay failed')

    for source, live in [(c, (a, c)), (a, (c,))]:
        crashed = b.act('crash')
        same(signed, crashed)
        require(crashed['exit'] == 'SIGKILL' and not crashed['dumpPresent'] and
                crashed['connections'] == len(live), 'wrong interruption')
        for node in live:
            same(signed, node.act('disconnect'))
        offline = b.act('restart')
        same(dict(signed, pending=0), offline)
        require(not offline['networkactive'] and not offline['dumpPresent'] and
                offline['connections'] == offline['walletCount'] == 0 and
                offline['observation'] == 'unobserved' and offline['utxoHash'] == middle['utxoHash'],
                'miner was not empty and isolated')
        same(offline, b.act('listen'))
        recover(b, source, policy, signed)

    same(signed, c.act('reconnect'))
    same(signed, b.act('connected'))
    mined = b.act('mine')
    require(mined['height'] == 102 and mined['pending'] == 0, 'unexpected final block')
    audits = [node.act('audit 102') for node in nodes]
    for row in audits:
        same(mined, row)
    require(all(row['verified'] for row in audits) and len({row['utxoHash'] for row in audits}) == 1,
            'ledger mismatch')
    require(audits[0]['pair'] == audits[2]['pair'] == pair and audits[1]['digests'] == pair['digests']
            and audits[2]['receipt']['receipts'] == 1 and audits[2]['receipt']['spendableSats'] == 700_000_000,
            'incorrect payment or duplicate credit')
    for node in (c, a, b):
        same(mined, node.act('halt'))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('binary', type=Path)
    parser.add_argument('report', type=Path)
    parser.add_argument('--policy', choices=['wait', 'immediate'], required=True)
    parser.add_argument('--vm-tools', type=Path)
    args = parser.parse_args()
    with (ReconnectCluster(args.vm_tools, args.binary, GUEST, MODULES, args.report)
          if args.vm_tools else ReconnectProcesses(args.binary, args.report)) as lab:
        exercise(lab, args.policy)
    print('PASS', args.report)
