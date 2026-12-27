"""Compare two delayed block replies over a three-guest private mesh."""
import argparse
import json
from pathlib import Path
import sys

sys.dont_write_bytecode = True
from cluster import Cluster, IPS, ROOT, digest, require, same

GUEST = 'lab/refresh-guest.mjs'
MODULES = ['core/test-core.mjs', 'core/keypath.mjs', 'core/bitcoin-rules.mjs', 'core/relay-cli.mjs',
           'core/private-relay.mjs', 'core/relay-transport.mjs', 'core/recovery-relay.mjs']


def check_download(row, prior, seed, source, refresh):
    old, tip = prior['tip'], row['tip']
    require(source['anchors'] == ([old, tip] if refresh else [old]), 'wrong delayed request anchors')
    require(source['closedBeforeHeaders'] is refresh, 'unexpected first reply disposition')
    require(source['delayMs'] > row['graceMs'] == 1500, 'first reply did not exceed grace')
    full = seed['bytes']
    require(full == source['fullBytes'] > 0, 'full pages do not match')
    empty = dict(version=1, genesis=prior['genesis'], anchor=tip, anchorHeight=row['height'],
                 tip=tip, tipHeight=row['height'], blocks=[])
    short = len(json.dumps(empty, separators=(',', ':')).encode())
    requests = [dict(host=IPS['A'], anchor=old, bytes=0 if refresh else full, cancelled=refresh),
                dict(host=IPS['B'], anchor=old, bytes=full, cancelled=False)]
    if refresh:
        requests.append(dict(host=IPS['A'], anchor=tip, bytes=short, cancelled=False))
    require(row['requests'] == requests, 'unexpected path, body size or cancellation')
    fallback = dict(host=IPS['B'], ok=True, received=8, accepted=8, staged=0, duplicate=0, bytes=full)
    delayed = dict(fallback, host=IPS['A'], accepted=0, duplicate=8)
    if refresh:
        delayed.update(received=0, duplicate=0, bytes=short, refreshed=True)
    sources = [delayed, fallback]
    totals = {key: sum(item[key] for item in sources)
              for key in ('received', 'accepted', 'staged', 'duplicate', 'bytes')}
    require(row['sync'] == dict(sources=sources, **totals), 'inconsistent relay totals')
    require(totals['bytes'] == sum(item['bytes'] for item in requests), 'unaccounted response bytes')


def exercise(guests, prior, refresh):
    a, b, c = guests
    mined = a.act('mine')
    require(mined['height'] == prior['height'] + 8 and mined['pending'] == 0
            and mined['tip'] != prior['tip'] and mined['chainwork'] > prior['chainwork'], 'mining failed')
    seed = b.act('seed')
    same(mined, seed)
    require(seed['anchor'] == prior['tip'] and seed['accepted'] == 8
            and seed['duplicate'] == seed['staged'] == 0, 'B did not import eight blocks')
    same(mined, a.act('hold-refresh' if refresh else 'hold-control'))
    if refresh:
        result = c.act('refresh')
    else:
        same(mined, c.act('control'))
        same(mined, a.act('release'))
        result = c.act('collect')
    same(mined, result)
    audits = [vm.act('audit') for vm in guests]
    for row in audits:
        same(mined, row)
        require(row['verified'] and row['utxoHash'] == audits[0]['utxoHash'], 'ledger disagreement')
    check_download(result, prior, seed, audits[0], refresh)
    return dict(mined, genesis=prior['genesis'], utxoHash=audits[0]['utxoHash'], bytes=result['sync']['bytes'])


def run(args):
    expected = json.loads((ROOT / 'evidence/v0.8/stability.json').read_bytes())['daemon_sha256']
    require(digest(args.binary) == expected, 'expected the pinned offline daemon')
    with Cluster(args.tools, args.binary, GUEST, MODULES, args.report) as lab:
        require(lab.daemon == expected, 'daemon changed before launch')
        guests = [lab.boot(name) for name in 'ABC']
        initial, *others = map(lab.ready, guests)
        require(initial['height'] == initial['pending'] == 0, 'expected an empty chain')
        for row in others:
            same(initial, row)
        control = exercise(guests, dict(initial, genesis=initial['tip']), False)
        current = exercise(guests, control, True)
        require(current['utxoHash'] != control['utxoHash'], 'second batch did not advance the ledger')
        require(current['bytes'] < control['bytes'], 'no reduction in received response bytes')
        for vm in reversed(guests):
            same(current, vm.act('halt'))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('tools', type=Path)
    parser.add_argument('binary', type=Path)
    parser.add_argument('report', type=Path)
    run(parser.parse_args())
    print('PASS', parser.prog)
