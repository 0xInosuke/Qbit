"""Restore a powered-off receiver and contact a second peer beyond the dense locator."""
import argparse
import hashlib
import json
from pathlib import Path
import sys
import time

sys.dont_write_bytecode = True
from cluster import Cluster, IPS, ROOT, digest, require, same
from refresh_trial import MODULES


def sequence(ids):
    return hashlib.sha256(bytes.fromhex(''.join(ids))).hexdigest()


def poll(vm, chain, start, end, secondary=None):
    row = vm.act('pull')
    sync, pages = row['sync'], row['pages']
    count = end - start
    expected = sequence(chain[start + 1:end + 1])
    require(not row['offline'] and row['height'] == end and row['tip'] == chain[end]
            and row['pending'] == 0, 'wrong active ledger after pull')
    require(row['submissions'] == count and row['sequence'] == expected,
            'native submissions are not the exact mined suffix')
    require(sync['received'] == sync['accepted'] == count and sync['duplicate'] == sync['staged'] == 0,
            'unexpected downloads or duplicates')
    require(sync['bytes'] == sum(p['bytes'] for p in pages), 'wrong page byte count')
    sources = [('A', start, end, len(chain) - 1)]
    if secondary is not None:
        sources.append(('B', secondary, secondary, secondary))
    require(len(sync['sources']) == len(sources), 'unexpected number of sources')
    for source, (name, anchor, last, tip) in zip(sync['sources'], sources):
        host = IPS[name]
        replies = [p for p in pages if p['host'] == host]
        require(source['host'] == host and source['duplicate'] == source['staged'] == 0,
                'wrong source or duplicate body')
        if anchor == 'offline':
            require(not source['ok'] and not replies and source['bytes'] == 0
                    and source['received'] == source['accepted'] == 0, 'B served while disconnected')
            continue
        require(source['ok'] and len(replies) == 1, 'missing or extra block page')
        page = replies[0]
        locator = page['locator']
        require(len(locator) == len(set(locator)) <= 64 and locator[-1] == chain[0]
                and locator[0] == chain[start if name == 'A' else end], 'wrong locator')
        require(page['anchorHeight'] == anchor and page['anchor'] == chain[anchor] in locator
                and page['tip'] == chain[tip] and page['bytes'] == source['bytes'] > 0,
                'unexpected anchor, tip or reply size')
        require(page['count'] == source['received'] == source['accepted'] == last - anchor
                and page['sequence'] == sequence(chain[anchor + 1:last + 1]),
                'received block headers do not match the exact mined sequence')
    return row


def audit(vm, chain, b_height=None):
    row = vm.act('audit')
    require(row['verified'] is True and len(row['utxoHash']) == 64 and row['pending'] == 0
            and row['height'] == len(chain) - 1 and row['tip'] == chain[-1], 'ledger audit failed')
    if b_height is not None:
        peers = [[IPS['A'], chain[-1]], [IPS['B'], chain[b_height]]]
        require(row['checkpoint'] == dict(peers=peers, tip=chain[-1]), 'wrong persisted peer tips')
    return row


def run(args):
    expected = json.loads((ROOT / 'evidence/v0.8/stability.json').read_bytes())['daemon_sha256']
    require(digest(args.binary) == expected, 'expected the pinned offline daemon')
    modules = [*MODULES, 'lab/refresh_trial.py']
    with Cluster(args.tools, args.binary, 'lab/distant-guest.mjs', modules, args.report) as lab:
        require(lab.daemon == expected, 'daemon changed before launch')
        a, b, c = [lab.boot(name) for name in 'ABC']
        initial = lab.ready(a)
        same(initial, lab.ready(b))
        same(initial, lab.ready(c))
        require(initial['height'] == initial['pending'] == 0, 'expected empty labs')
        chain = [initial['tip']]

        def mine(command, height):
            row = a.act(command)
            chain.extend(row['mined'])
            require(row['height'] == height == len(chain) - 1 and row['tip'] == chain[-1]
                    and len(chain) == len(set(chain)), 'unexpected mining result')

        mine('seed', 16)
        poll(b, chain, 0, 16)
        poll(c, chain, 0, 16, 16)
        before = audit(c, chain, 16)
        same(before, c.act('halt'))
        # Measure only time with the old guest gone and the new one not yet booted.
        stopped = time.monotonic()
        mine('advance', 28)
        middle = poll(b, chain, 16, 28)
        require(b.act('disconnect')['offline'], 'B stayed online')
        mine('extend', 241)
        time.sleep(max(0, args.minimum_offline_seconds - (time.monotonic() - stopped)))
        seconds = time.monotonic() - stopped
        c = lab.boot('C')
        ready = lab.ready(c, restored=True)
        ready['poweredOffSeconds'] = seconds
        same(before, ready)
        restored = audit(c, chain[:17], 16)
        require(restored['offline'] and restored['utxoHash'] == before['utxoHash'],
                'C failed the offline disk check')
        require(not c.act('reconnect')['offline'], 'C did not reconnect')
        poll(c, chain, 16, 144, 'offline')
        poll(c, chain, 144, 241, 'offline')
        distant = audit(c, chain, 16)
        require(chain[28] not in distant['sparse'] and 241 - 28 > 64, 'B tip not in a locator gap')
        up = b.act('reconnect')
        same(middle, up)
        require(not up['offline'] and up['boot'] == middle['boot'], 'B rebooted or failed to reconnect')
        rejoined = poll(c, chain, 241, 241, 28)
        require(rejoined['sync']['sources'][1].get('tipBytes') == 66, 'missing authenticated tip reply')
        audit(c, chain, 28)
        poll(b, chain, 28, 156)
        poll(b, chain, 156, 241)
        poll(b, chain, 241, 241)
        poll(c, chain, 241, 241, 241)
        for vm in (a, b, c):
            row = audit(vm, chain, 241 if vm is c else None)
            same(distant, row)
            require(row['utxoHash'] == distant['utxoHash'], 'UTXO mismatch')
            same(row, vm.act('halt'))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('tools', type=Path)
    parser.add_argument('binary', type=Path)
    parser.add_argument('report', type=Path)
    parser.add_argument('--minimum-offline-seconds', type=int, default=0)
    run(parser.parse_args())
    print('PASS', parser.prog)
