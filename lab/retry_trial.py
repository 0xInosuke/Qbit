"""Verify a bounded retry and link recovery and a receiver reboot on the same disk."""
import argparse
import json
from pathlib import Path
import sys

sys.dont_write_bytecode = True
from cluster import Cluster, ROOT, digest, require, same
from body_trial import FILES
from refresh_suffix import seed


def empty_bytes(initial, source):
    page = dict(version=1, genesis=initial['tip'], anchor=source['tip'], anchorHeight=source['height'],
                tip=source['tip'], tipHeight=source['height'], blocks=[])
    return len(json.dumps(page, separators=(',', ':')).encode())


def check_transfer(result, initial, first, second, sizes, released):
    prefix, middle, suffix = sizes
    # Reconstruct the 9-24 body size from the 9-16 and 17-24 pages.
    # Drop the redundant JSON envelope and join the arrays.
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


def expected_locator(base, checkpoint, restored):
    if restored is not None:
        return restored
    if checkpoint in base:
        return base
    return [base[0], checkpoint, *base[1:]]


def expected_empty(initial, final, routes, attempts, sources, disconnected, restored):
    for name, tip in routes:
        missing = disconnected and name == 'middle'
        size = 0 if missing else empty_bytes(initial, tip)
        attempt = dict(source=name, anchor=final['tip'], bytes=size)
        source = dict(host=name, ok=not missing, received=0, accepted=0, duplicate=0, staged=0, bytes=size)
        if 'base' in final and name != 'slow':
            attempt['locator'] = expected_locator(final['base'], tip['tip'], (restored or {}).get(name))
        if missing:
            attempt['cancelled'] = False
            source['error'] = 'peer unavailable'
        else:
            attempt['replyAnchor'] = tip['tip']
        attempts.append(attempt)
        sources.append(source)


def check_idle(idle, initial, first, second, final, *, disconnected=False, restored=None):
    same(final, idle)
    require(idle['submissions'] == 0, 'idle poll submitted a block')
    if 'base' in final:
        require(idle['tips'] == [], 'unexpected change of tip')
    empty = dict(received=0, accepted=0, duplicate=0, staged=0)
    attempts, sources = [], []
    routes = (('slow', final), ('prefix', first), ('middle', second))
    expected_empty(initial, final, routes, attempts, sources, disconnected, restored)
    require(idle['attempts'] == attempts, 'unexpected idle requests, anchors or response sizes')
    expected = dict(empty, sources=sources, bytes=sum(row['bytes'] for row in sources))
    require(idle['sync'] == expected, 'unexpected source status or nonempty idle page')


def growth_stats(growth, initial, first, second, final, extended, count, *, restored=None, disconnected=False):
    """Validate requests and submissions even if power fails before the poll returns."""
    same(extended, growth)
    mined, base, size = extended['mined'], extended['base'], extended['bytes']
    require(extended['height'] == final['height'] + count and extended['pending'] == 0 and
            extended['chainwork'] > final['chainwork'] and size > 0, 'expected a longer active chain')
    require(len(mined) == len(set(mined)) == growth['submissions'] == count and
            mined == growth['tips'] and mined[-1] == extended['tip'], 'wrong submission sequence')
    require(base[:count + 1] == [*reversed(mined), final['tip']] and base[-1] == initial['tip'] and
            first['tip'] not in base and second['tip'] not in base, 'expected a sparse locator')
    delta = dict(received=count, accepted=count, duplicate=0, staged=0)
    attempts = [dict(source='slow', anchor=final['tip'], replyAnchor=final['tip'], bytes=size)]
    sources = [dict(delta, host='slow', ok=True, bytes=size)]
    routes = (('prefix', first), ('middle', second))
    expected_empty(initial, extended, routes, attempts, sources, disconnected, restored)
    require(growth['attempts'] == attempts, 'missing checkpoint or unexpected request')
    return dict(delta, sources=sources, bytes=sum(row['bytes'] for row in sources))


def check_growth(growth, initial, first, second, final, extended):
    require(extended['height'] == 33 and
            growth['sync'] == growth_stats(growth, initial, first, second, final, extended, 9),
            'expected one nine-block response and two successful empty pages')


def check_reconnect(initial, first, second, extended, before, down, outage, up, recovered, catchup, *, resumed=None):
    same(extended, before)
    require(before['verified'] is True, 'unverified receiver before outage')
    for row, offline in ((down, True), (up, False)):
        same(second, row)
        require(row['boot'] == down['boot'] and row['offline'] is offline and row['replies'] == [],
                'B restarted, reported the wrong link state or served during the outage')
    check_idle(outage, initial, first, second, extended, disconnected=True)
    check_idle(recovered, initial, first, second, extended)
    require(before['boot'] == outage['boot'] == recovered['boot'], 'receiver restarted during outage')
    request = next(row for row in recovered['attempts'] if row['source'] == 'middle')
    replies = [dict(locator=request['locator'], anchor=second['tip'], blocks=0)]
    if resumed is not None:
        check_idle(resumed, initial, first, second, extended)
        request = next(row for row in resumed['attempts'] if row['source'] == 'middle')
        replies.append(dict(locator=request['locator'], anchor=second['tip'], blocks=0))
    require(catchup['replies'] == replies, 'B did not serve one matching empty page per poll')
    same(extended, catchup)
    require(catchup['boot'] == down['boot'] and catchup['anchor'] == second['tip'] and
            catchup['received'] == catchup['accepted'] == 17 and
            catchup['duplicate'] == catchup['staged'] == 0, 'wrong catch-up at B')


def check_restart(stable, stopped, ready, offline, resumed, after):
    for row in (stopped, ready, offline, resumed, after):
        same(stable, row)
    require(stable['boot'] == stopped['boot'] != ready['boot'] and stopped['daemonStopped'] is True,
            'C did not power off and boot again')
    require(ready['offline'] is True and offline['offline'] is True and after['offline'] is False,
            'expected an offline ledger check before bringing C online')
    require(all(row['boot'] == ready['boot'] for row in (offline, resumed, after)),
            'C restarted again during recovery')
    for row in (offline, after):
        require(row['verified'] is True and row['utxoHash'] == stable['utxoHash'],
                'C lost or changed its ledger across restart')


def run(args):
    expected = json.loads((ROOT / 'evidence/v0.8/stability.json').read_bytes())['daemon_sha256']
    require(digest(args.binary) == expected, 'expected the pinned offline daemon')
    modules = [*FILES, 'lab/body_trial.py']
    with Cluster(args.tools, args.binary, 'lab/retry-guest.mjs', modules, args.report) as lab:
        require(lab.daemon == expected, 'daemon changed before launch')
        a, b, c = guests = [lab.boot(name) for name in 'ABC']
        initial, ready_b, ready_c = map(lab.ready, guests)
        require(initial['height'] == initial['pending'] == 0, 'expected empty chain')
        for row in (ready_b, ready_c):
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
        # Keep B at 16 until C has contacted it again after the outage.
        before = c.act('audit')
        same(final, before)
        idle = c.act('idle')
        check_idle(idle, initial, first, second, final)
        after = c.act('audit')
        same(final, after)
        require(before['verified'] is True and after['verified'] is True and
                before['utxoHash'] == after['utxoHash'], 'idle poll changed the ledger')
        extended = a.act('extend')
        growth = c.act('growth')
        check_growth(growth, initial, first, second, final, extended)
        stable = c.act('audit')
        down = b.act('disconnect')
        require(down['boot'] == ready_b['boot'] and down['offline'] is True, 'B did not disconnect')
        outage = c.act('outage')
        up = b.act('reconnect')
        recovered = c.act('recovered')
        # halt waits for QEMU to exit. Reuse only C's disk and pinned identity.
        stopped = c.act('halt')
        c = lab.boot('C')
        guests = [a, b, c]
        ready = lab.ready(c, restored=True)
        same(extended, ready)
        offline = c.act('audit')
        same(extended, offline)
        require(offline['offline'] and offline['verified'] and offline['utxoHash'] == stable['utxoHash'],
                'C did not restore the ledger from disk')
        resumed = c.act('resume')
        catchup = b.act('seed')
        # Split B's 17-33 response at 24. Restore one envelope and drop the
        # comma between the two ranges to recover the original 17-24 size.
        suffix = catchup['bytes'] - extended['bytes'] + empty_bytes(initial, final) - 1
        check_transfer(result, initial, first, second, (prefix, middle, suffix), released)
        audits = [guest.act('audit') for guest in guests]
        check_restart(stable, stopped, ready, offline, resumed, audits[-1])
        check_reconnect(initial, first, second, extended, stable, down, outage, up, recovered,
                        catchup, resumed=resumed)
        require(all(row['boot'] == result['boot'] for row in (before, idle, after, growth, stable)),
                'receiver restarted between pulls')
        require(stable['utxoHash'] == audits[-1]['utxoHash'], 'receiver ledger changed across outage')
        for row in audits:
            same(extended, row)
            require(row['verified'] is True and row['utxoHash'] == audits[0]['utxoHash'],
                    'active ledger verification failed')
        for guest in reversed(guests):
            same(extended, guest.act('halt'))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('tools', type=Path)
    parser.add_argument('binary', type=Path)
    parser.add_argument('report', type=Path)
    run(parser.parse_args())
    print('PASS', parser.prog)
