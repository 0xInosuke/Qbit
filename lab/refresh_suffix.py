"""Prove that refreshing a delayed request still retrieves a longer branch."""
import argparse
import json
from pathlib import Path
import sys

sys.dont_write_bytecode = True
from cluster import Cluster, IPS, ROOT, digest, require, same
from refresh_trial import GUEST, MODULES


def seed(b, anchor, expected):
    row = b.act('seed')
    same(row, expected)
    require(row['anchor'] == anchor and row['accepted'] == 8 and row['bytes'] > 0
            and row['duplicate'] == row['staged'] == 0, 'B did not accept exactly eight new blocks')
    return row['bytes']


def check_download(result, source, old, middle, prefix_bytes, suffix_bytes, refresh):
    full = source['fullBytes']
    require(full > max(prefix_bytes, suffix_bytes), 'missing longer offer')
    require(source['anchors'] == ([old, middle] if refresh else [old]), 'unexpected locator sequence')
    require(source['delayMs'] > result['graceMs'] == 1500, 'missing delayed response')
    require(source['closedBeforeHeaders'] is refresh, 'unexpected cancellation')
    requests = [dict(host=IPS['A'], anchor=old, bytes=0 if refresh else full, cancelled=refresh),
                dict(host=IPS['B'], anchor=old, bytes=prefix_bytes, cancelled=False)]
    if refresh:
        requests.append(dict(host=IPS['A'], anchor=middle, bytes=suffix_bytes, cancelled=False))
    require(result['requests'] == requests, 'unexpected request path or byte count')
    fallback = dict(host=IPS['B'], ok=True, received=8, accepted=8, staged=0, duplicate=0, bytes=prefix_bytes)
    primary = dict(fallback, host=IPS['A'], received=16, duplicate=8, bytes=full)
    if refresh:
        primary.update(received=8, duplicate=0, bytes=suffix_bytes, refreshed=True)
    sources = [primary, fallback]
    totals = {key: sum(row[key] for row in sources)
              for key in ('received', 'accepted', 'staged', 'duplicate', 'bytes')}
    require(result['sync'] == dict(sources=sources, **totals), 'relay accounting disagrees')
    require(totals['bytes'] == sum(row['bytes'] for row in requests), 'unaccounted response bytes')
    return totals['bytes']


def exercise(guests, prior, refresh):
    a, b, c = guests
    prefix = a.act('mine')
    prefix_bytes = seed(b, prior['tip'], prefix)
    final = a.act('mine')
    for before, after in ((prior, prefix), (prefix, final)):
        require(after['height'] == before['height'] + 8 and after['pending'] == 0
                and after['chainwork'] > before['chainwork'] and after['tip'] != before['tip'],
                'invalid chain extension')

    # B has only the first eight blocks. C must get the other eight from A.
    same(final, a.act('hold-refresh' if refresh else 'hold-control'))
    if refresh:
        result = c.act('refresh')
    else:
        same(prefix, c.act('control'))
        same(final, a.act('release'))
        result = c.act('collect')
    same(final, result)

    # Close A's observation window before B's independent suffix request.
    source = a.act('audit')
    suffix_bytes = seed(b, prefix['tip'], final)
    for audit in (source, b.act('audit'), c.act('audit')):
        same(final, audit)
        require(audit['verified'] and audit['utxoHash'] == source['utxoHash'], 'ledger disagreement')
    size = check_download(result, source, prior['tip'], prefix['tip'], prefix_bytes, suffix_bytes, refresh)
    return dict(final, bytes=size, utxoHash=source['utxoHash'])


def run(args):
    expected = json.loads((ROOT / 'evidence/v0.8/stability.json').read_bytes())['daemon_sha256']
    require(digest(args.binary) == expected, 'expected the pinned offline daemon')
    with Cluster(args.tools, args.binary, GUEST, [*MODULES, 'lab/refresh_trial.py'], args.report) as lab:
        require(lab.daemon == expected, 'daemon changed before launch')
        guests = [lab.boot(name) for name in 'ABC']
        initial, *others = map(lab.ready, guests)
        require(initial['height'] == initial['pending'] == 0, 'expected empty chain')
        for row in others:
            same(initial, row)
        control = exercise(guests, initial, False)
        current = exercise(guests, control, True)
        require(current['utxoHash'] != control['utxoHash'] and current['bytes'] < control['bytes'],
                'no ledger advance or no reduction in response bytes')
        for vm in reversed(guests):
            same(current, vm.act('halt'))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('tools', type=Path)
    parser.add_argument('binary', type=Path)
    parser.add_argument('report', type=Path)
    run(parser.parse_args())
    print('PASS', parser.prog)
