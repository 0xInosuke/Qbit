"""Advance B after the request reaches it, then repeat with B mining new blocks."""
import argparse
import json
from pathlib import Path
import sys

sys.dont_write_bytecode = True
from cluster import Cluster, IPS, ROOT, digest, require, same
from distant import audit, poll, sequence
from refresh_trial import MODULES


def transfer(row, chain, peer, start, end, repeats=0):
    """Compare every completed page and submitted header to the mined sequence."""
    sync = row['sync']
    count = end - start
    expected = sequence(chain[start + 1:end + 1])
    require(row['sequence'] == expected and row['submissions'] == sync['received'] == count,
            'wrong submissions or header order')
    require(sync['accepted'] == count - repeats and sync['duplicate'] == repeats and sync['staged'] == 0,
            'wrong native disposition')
    require(sync['bytes'] == sum(p['bytes'] for p in row['pages']), 'wrong page byte count')
    require(len(sync['sources']) == len(row['pages']) and all(s['ok'] for s in sync['sources']),
            'missing or extra page')
    for source in sync['sources']:
        page, = [p for p in row['pages'] if p['host'] == source['host']]
        locator = page['locator']
        require(1 <= len(set(locator)) == len(locator) <= 64 and locator[-1] == chain[0]
                and page['anchor'] == chain[page['anchorHeight']] in locator, 'invalid page anchor')
        require(page['bytes'] == source['bytes'] > 0 and page['count'] == source['received'],
                'inconsistent page size')
        if source['host'] == IPS[peer]:
            require(page['anchorHeight'] == start and page['tip'] == chain[end]
                    and page['sequence'] == expected and page['count'] == count,
                    'peer returned the wrong suffix')
        else:
            require(page['count'] == 0 and page['tip'] == page['anchor'], 'unexpected extra bodies')
    require(any(s['host'] == IPS[peer] for s in sync['sources']), 'missing source')


def race(b, c, chain, mining, control=False):
    before, parent = (28, 41) if mining else (16, 28)
    action = 'arm-mine' if mining else 'arm-sync'
    require(b.act(action)['tip'] == chain[before], 'wrong initial B tip')
    row = c.act('unconditional' if control else 'pull')
    move = b.act('movement')
    require(move['action'] == action and move['before'] == chain[before] and move['parent'] == chain[parent],
            'B did not advance during the page request')
    transfer(move['transfer'], chain, 'A', before, parent)
    chain.extend(move['mined'])
    end = 44 if mining else 28
    require(len(move['mined']) == end - parent and move['tip'] == chain[end] and move['height'] == end
            and len(chain) == len(set(chain)), 'wrong tip after the move')
    probes = [p for p in row['probes'] if p['host'] == IPS['B']]
    requests = [p for p in row['requests'] if p['host'] == IPS['B']]
    source, = [s for s in row['sync']['sources'] if s['host'] == IPS['B']]
    require(requests[0]['locator'] == move['locator'] and move['locator'][:2] == [chain[41], chain[before]]
            and chain[end] not in move['locator'], 'first request did not cross the intended gap')
    require(all(p['guarded'] and p['bytes'] == 66 for p in probes)
            and source['tipBytes'] == len(probes) * 66, 'unexpected tip reply')
    if control:
        require([p['data'] for p in probes] == [chain[before]] and len(requests) == 1
                and 'expectedTip' not in requests[0], 'control used a guard')
        transfer(row, chain, 'B', 16, 28, repeats=12)
    else:
        require([p['data'] for p in probes] == [chain[before], chain[end]]
                and len(requests) == 2 and requests[0]['expectedTip'] == chain[before]
                and requests[0]['changed'] and not requests[1].get('changed')
                and source['tipChanges'] == 1, 'missing conditional refusal or retry')
        transfer(row, chain, 'B', 41 if mining else 28, end)
    require(row['height'] == len(chain) - 1 and row['tip'] == chain[-1] and not row['pending'],
            'receiver did not reach the expected tip')


def run(args):
    expected = json.loads((ROOT / 'evidence/v0.8/stability.json').read_bytes())['daemon_sha256']
    require(digest(args.binary) == expected, 'expected the pinned offline daemon')
    modules = [*MODULES, 'lab/refresh_trial.py', 'lab/distant.py']
    with Cluster(args.tools, args.binary, 'lab/distant-guest.mjs', modules, args.report) as lab:
        require(lab.daemon == expected, 'daemon changed before launch')
        a, b, c = [lab.boot(name) for name in 'ABC']
        initial = lab.ready(a)
        same(initial, lab.ready(b))
        same(initial, lab.ready(c))
        require(initial['height'] == initial['pending'] == 0, 'expected empty labs')
        chain = [initial['tip']]
        chain.extend(a.act('seed')['mined'])
        poll(b, chain, 0, 16)
        poll(c, chain, 0, 16, 16)
        chain.extend(a.act('advance')['mined'])
        poll(c, chain, 16, 28, 16)
        chain.extend(c.act('lead')['mined'])
        require(len(chain) == 42 and chain[28] not in audit(c, chain)['sparse'], 'no gap at 28')
        race(b, c, chain, mining=False, control=args.control)
        transfer(a.act('pull'), chain, 'C', 28, 41)
        race(b, c, chain, mining=True)
        transfer(a.act('pull'), chain, 'C', 41, 44)
        transfer(a.act('pull'), chain, 'C', 44, 44)
        poll(b, chain, 44, 44)
        poll(c, chain, 44, 44, 44)
        final = audit(c, chain, 44)
        for vm in (a, b, c):
            row = final if vm is c else audit(vm, chain)
            same(final, row)
            require(row['utxoHash'] == final['utxoHash'], 'UTXO mismatch')
            same(row, vm.act('halt'))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('tools', type=Path)
    parser.add_argument('binary', type=Path)
    parser.add_argument('report', type=Path)
    parser.add_argument('--control', action='store_true', help='omit the condition on the first B race only')
    run(parser.parse_args())
    print('PASS', parser.prog)
