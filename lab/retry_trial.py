"""Verify one retry across two advances and the receiver's first idle poll."""
import argparse
import json
from pathlib import Path
import sys

sys.dont_write_bytecode = True
from cluster import Cluster, ROOT, digest, require, same
from body_trial import FILES, GUEST
from refresh_suffix import seed


def empty_bytes(initial, source):
    page = dict(version=1, genesis=initial['tip'], anchor=source['tip'], anchorHeight=source['height'],
                tip=source['tip'], tipHeight=source['height'], blocks=[])
    return len(json.dumps(page, separators=(',', ':')).encode())


def check_transfer(result, initial, first, second, sizes, released):
    prefix, middle, suffix = sizes
    # Reconstruct the 9-24 body size from B's independent 9-16 and 17-24
    # downloads. Drop the redundant JSON envelope and join the arrays.
    retry = middle + suffix - empty_bytes(initial, second) + 1
    require(released['cancelledBeforeBody'] is True and released['retryBytes'] == retry,
            'unexpected cancellation or retry size at A')
    attempts = [
        dict(source='slow', anchor=initial['tip'], bytes=0, cancelled=True, cancellable=True),
        dict(source='prefix', anchor=initial['tip'], bytes=prefix),
        dict(source='slow', anchor=first['tip'], bytes=retry, cancellable=False),
        dict(source='middle', anchor=first['tip'], bytes=middle),
    ]
    require(result['attempts'] == attempts, 'unexpected request order, anchor or byte count at C')
    common = dict(ok=True, accepted=8, staged=0)
    sources = [
        dict(common, host='slow', bytes=retry, received=16, duplicate=8, refreshed=True),
        dict(common, host='prefix', bytes=prefix, received=8, duplicate=0),
        dict(common, host='middle', bytes=middle, received=8, duplicate=0),
    ]
    expected = dict(sources=sources, bytes=prefix + middle + retry, received=32,
                    accepted=24, duplicate=8, staged=0)
    require(result['sync'] == expected, 'incorrect per-source or total counters')


def check_idle(idle, initial, first, second, final):
    same(final, idle)
    require(idle['submissions'] == 0, 'idle poll submitted a block')
    empty = dict(received=0, accepted=0, duplicate=0, staged=0)
    attempts, sources = [], []
    for name, tip in (('slow', final), ('prefix', first), ('middle', second)):
        size = empty_bytes(initial, tip)
        attempts.append(dict(source=name, anchor=final['tip'], replyAnchor=tip['tip'], bytes=size))
        sources.append(dict(empty, host=name, ok=True, bytes=size))
    require(idle['attempts'] == attempts, 'unexpected idle requests, anchors or response sizes')
    expected = dict(empty, sources=sources, bytes=sum(row['bytes'] for row in sources))
    require(idle['sync'] == expected, 'expected one successful empty page per source')


def run(args):
    expected = json.loads((ROOT / 'evidence/v0.8/stability.json').read_bytes())['daemon_sha256']
    require(digest(args.binary) == expected, 'expected the pinned offline daemon')
    modules = [*FILES, GUEST, 'lab/body_trial.py']
    with Cluster(args.tools, args.binary, 'lab/retry-guest.mjs', modules, args.report) as lab:
        require(lab.daemon == expected, 'daemon changed before launch')
        a, b, c = guests = [lab.boot(name) for name in 'ABC']
        initial, *others = map(lab.ready, guests)
        require(initial['height'] == initial['pending'] == 0, 'expected empty chain')
        for row in others:
            same(initial, row)
        first = a.act('mine')
        prefix = seed(b, initial['tip'], first)
        second = a.act('mine')
        middle = seed(b, first['tip'], second)
        final = a.act('mine')
        for height, tip in zip((8, 16, 24), (first, second, final)):
            require(tip['height'] == height and tip['pending'] == 0, 'wrong height or mempool')

        paused = c.act('pull')
        same(second, paused)
        require(paused['retryBodyPending'] is True, 'retry was not stalled at height 16')
        released = a.act('release')
        same(final, released)
        result = c.act('collect')
        same(final, result)
        # Leave B at 16 until C has polled all three routes again.
        before = c.act('audit')
        same(final, before)
        idle = c.act('idle')
        check_idle(idle, initial, first, second, final)
        suffix = seed(b, second['tip'], final)
        check_transfer(result, initial, first, second, (prefix, middle, suffix), released)
        audits = [guest.act('audit') for guest in guests]
        require(result['boot'] == before['boot'] == idle['boot'] == audits[-1]['boot'],
                'receiver restarted between pulls')
        for row in [before, *audits]:
            same(final, row)
            require(row['verified'] is True and row['utxoHash'] == audits[0]['utxoHash'],
                    'active ledger verification failed')
        for guest in reversed(guests):
            same(final, guest.act('halt'))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('tools', type=Path)
    parser.add_argument('binary', type=Path)
    parser.add_argument('report', type=Path)
    run(parser.parse_args())
    print('PASS', parser.prog)
