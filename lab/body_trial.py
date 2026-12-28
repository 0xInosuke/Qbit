"""Test a locator change after headers and on either side of the first body byte."""
import argparse
import json
from pathlib import Path
import sys

sys.dont_write_bytecode = True
from cluster import Cluster, IPS, ROOT, digest, require, same
from refresh_suffix import seed
from refresh_trial import MODULES

GUEST = 'lab/body-guest.mjs'
FILES = [*MODULES, 'core/body-refresh.mjs', 'lab/refresh_trial.py', 'lab/refresh_suffix.py']


def check_transfer(result, source, anchor, middle, prefix, suffix, refresh, partial):
    require(source['headersSent'] is True and source['closedBeforeBody'] is refresh,
            'expected a delayed body after successful headers')
    require(source['delayMs'] > result['graceMs'] == 1500, 'body did not stall past the grace period')
    require(source['anchors'] == ([anchor, middle] if refresh else [anchor]), 'wrong locator sequence')
    full = source['fullBytes']
    require(full > max(prefix, suffix) > 0, 'missing full page')

    def request(node, start, size):
        return dict(host=IPS[node], anchor=start, bytes=size, cancelled=size == 0, headersReceived=True)

    requests = [request('A', anchor, 0 if refresh else full), request('B', anchor, prefix)]
    if partial:
        require(source['bytesBeforeHold'] == 1, 'expected a single byte before the delay')
        requests[0]['bodyStarted'] = True
    if refresh:
        requests.append(request('A', middle, suffix))
    require(result['requests'] == requests, 'wrong request path, headers or body size')
    alternate = dict(host=IPS['B'], ok=True, accepted=8, received=8, staged=0, duplicate=0, bytes=prefix)
    if refresh:
        primary = dict(alternate, host=IPS['A'], bytes=suffix, refreshed=True)
    else:
        primary = dict(alternate, host=IPS['A'], received=16, duplicate=8, bytes=full)
    size = sum(row['bytes'] for row in requests)
    expected = dict(sources=[primary, alternate], received=16 if refresh else 24, accepted=16,
                    duplicate=0 if refresh else 8, staged=0, bytes=size)
    require(result['sync'] == expected, 'download counters disagree')
    return size


def exercise(guests, prior, mode):
    a, b, c = guests
    middle = a.act('mine')
    prefix = seed(b, prior['tip'], middle)
    final = a.act('mine')
    for before, after in ((prior, middle), (middle, final)):
        require(after['height'] == before['height'] + 8 and after['pending'] == 0
                and after['chainwork'] > before['chainwork'] and after['tip'] != before['tip'],
                'expected eight more blocks')

    refresh = mode == 'refresh'
    same(final, a.act('hold-' + mode))
    if refresh:
        result = c.act('refresh')
    else:
        same(middle, c.act(mode))
        same(final, a.act('release'))
        result = c.act('collect')
    same(final, result)

    # B cannot supply the last eight to C. Only after C finishes do we
    # let B download them independently to establish the suffix size.
    source = a.act('audit')
    suffix = seed(b, middle['tip'], final)
    for audit in (source, b.act('audit'), c.act('audit')):
        same(final, audit)
        require(audit['verified'] and audit['utxoHash'] == source['utxoHash'], 'ledger disagreement')
    size = check_transfer(result, source, prior['tip'], middle['tip'], prefix, suffix, refresh, mode == 'byte')
    return dict(final, bytes=size, utxoHash=source['utxoHash'])


def run(args):
    expected = json.loads((ROOT / 'evidence/v0.8/stability.json').read_bytes())['daemon_sha256']
    require(digest(args.binary) == expected, 'expected the pinned offline daemon')
    with Cluster(args.tools, args.binary, GUEST, FILES, args.report) as lab:
        require(lab.daemon == expected, 'daemon changed before launch')
        guests = [lab.boot(name) for name in 'ABC']
        initial, *others = map(lab.ready, guests)
        require(initial['height'] == initial['pending'] == 0, 'expected empty chain')
        for row in others:
            same(initial, row)
        control = exercise(guests, initial, 'byte' if args.partial else 'control')
        current = exercise(guests, control, 'refresh')
        require(current['utxoHash'] != control['utxoHash'] and current['bytes'] < control['bytes'],
                'no ledger advance or no reduction in response bytes')
        for guest in reversed(guests):
            same(current, guest.act('halt'))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('tools', type=Path)
    parser.add_argument('binary', type=Path)
    parser.add_argument('report', type=Path)
    parser.add_argument('--partial', action='store_true', help='send one byte before the first delay')
    run(parser.parse_args())
    print('PASS', parser.prog)
