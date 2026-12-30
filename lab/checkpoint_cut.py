"""Cut receiver VM power during checkpoint replacement on an isolated regtest mesh."""
import argparse
from hashlib import sha256
import json
from pathlib import Path
import signal
import sys

sys.dont_write_bytecode = True
from cluster import Cluster, IPS, ROOT, digest, require, same
from retry_trial import FILES, check_idle, check_transfer, empty_bytes, growth_stats, seed


def power_cut(lab, guest):
    marker = guest.act('interrupt')
    require(guest.name == 'C' and guest.vm.poll() is None, 'receiver exited before power cut')
    guest.vm.kill()
    require(guest.vm.wait(timeout=30) == -signal.SIGKILL, 'QEMU was not killed')
    # Only this confirmed power loss is exempt from Cluster's clean halt check.
    lab.boots.remove(marker['boot'])
    event = {k: marker[k] for k in ('id', 'boot', 'height', 'tip', 'chainwork', 'pending')}
    lab.events.append(dict(event, event='power-cut', signal='SIGKILL'))


def expected_files(initial, first, second, prior, extended):
    # Rebuild both byte sequences independently of the guest's filesystem.
    def encode(value):
        return json.dumps(value, separators=(',', ':')).encode()

    routes = dict(slow=[IPS['A'], 4719], prefix=[IPS['A'], 4720], middle=[IPS['B'], 4719])

    def snapshot(row):
        return dict(version=1, genesis=initial['tip'], scope=encode(routes).decode(), tip=row['tip'],
                    peers=[['slow', row['tip']], ['prefix', first['tip']], ['middle', second['tip']]])

    saved = snapshot(prior)
    full = encode(snapshot(extended))
    partial = full[:len(full) // 2]
    return dict(tip=prior['tip'], peers=saved['peers'], digest=sha256(encode(saved)).hexdigest(),
                partialDigest=sha256(partial).hexdigest(), partialBytes=len(partial), fullBytes=len(full))


def verify(events, advance):
    stream = iter(events)
    boots = {}
    seen = set()

    def take(guest, event, height):
        row = next(stream, None)
        require(row and (row['id'], row['event'], row['height'], row['pending']) ==
                (guest, event, height, 0), f'expected {guest} {event} at {height}')
        if event == 'ready':
            require(row['boot'] and row['boot'] not in seen and row['offline'] is (height > 0),
                    'missing fresh boot or wrong link state')
            seen.add(row['boot'])
            boots[guest] = row['boot']
        require(row['boot'] == boots[guest], 'wrong guest boot')
        return row

    initial = take('A', 'ready', 0)
    for guest in 'BC':
        same(initial, take(guest, 'ready', 0))
    first = take('A', 'mine', 8)
    prefix = take('B', 'seed', 8)
    second = take('A', 'mine', 16)
    middle = take('B', 'seed', 16)
    prior = take('A', 'mine', 24)
    paused = take('C', 'pull', 16)
    released = take('A', 'release', 24)
    result = take('C', 'collect', 24)
    for source, receiver in ((first, prefix), (second, middle), (second, paused),
                             (prior, released), (prior, result)):
        same(source, receiver)
    require(paused['retryBodyPending'] is True, 'missing delayed retry')
    check_idle(take('C', 'idle', 24), initial, first, second, prior)
    extended = take('A', 'extend', 33)
    marker = take('C', 'interrupt', 33)
    growth_stats(marker, initial, first, second, prior, extended, 9)
    files = expected_files(initial, first, second, prior, extended)
    require(marker['checkpoint'] == files, 'wrong committed snapshot or write fragment')
    cut = take('C', 'power-cut', 33)
    same(extended, cut)
    require(cut['signal'] == 'SIGKILL', 'missing VM power loss')
    live = take('A', 'advance', 41) if advance else extended
    same(extended, take('C', 'ready', 33))
    disk = take('C', 'inspect', 33)
    same(extended, disk)
    require(disk['verified'] is True and disk['offline'] is True and disk['checkpoint'] == files
            and disk['utxoHash'] == marker['utxoHash'], 'file or ledger changed on disk')
    height = live['height']
    resumed = take('C', 'resume', height)
    if advance:
        require(resumed['sync'] == growth_stats(resumed, initial, first, second, extended, live, 8),
                'expected only blocks 34 through 41')
    else:
        check_idle(resumed, initial, first, second, live)
    check_idle(take('C', 'recovered', height), initial, first, second, live)
    catchup = take('B', 'seed', height)
    same(live, catchup)
    require(catchup['anchor'] == second['tip'] and
            catchup['received'] == catchup['accepted'] == height - 16 and
            catchup['duplicate'] == catchup['staged'] == 0, 'wrong independent catch-up')
    suffix = catchup['bytes'] - extended['bytes'] + empty_bytes(initial, prior) - 1
    if advance:
        suffix += empty_bytes(initial, extended) - live['bytes'] - 1
    check_transfer(result, initial, first, second, (prefix['bytes'], middle['bytes'], suffix), released)
    audits = [take(guest, 'audit', height) for guest in 'ABC']
    for audit in audits:
        same(live, audit)
        require(audit['offline'] is False and audit['verified'] is True and
                audit['utxoHash'] == audits[0]['utxoHash'], 'final ledger mismatch')
    require((audits[0]['utxoHash'] != disk['utxoHash']) == advance, 'unexpected ledger change')
    for guest in 'CBA':
        halt = take(guest, 'halt', height)
        same(live, halt)
        require(halt['daemonStopped'] is True, 'missing clean shutdown after recovery')
    require(next(stream, None) is None, 'unexpected extra event')


def run(args):
    expected = json.loads((ROOT / 'evidence/v0.8/stability.json').read_bytes())['daemon_sha256']
    require(digest(args.binary) == expected, 'expected the pinned offline daemon')
    modules = [*FILES, 'lab/body_trial.py', 'lab/retry_trial.py', 'lab/checkpoint-cut.mjs']
    with Cluster(args.tools, args.binary, 'lab/retry-guest.mjs', modules, args.report) as lab:
        require(lab.daemon == expected, 'daemon changed before launch')
        a, b, c = [lab.boot(name) for name in 'ABC']
        initial, *_ = map(lab.ready, (a, b, c))
        first = a.act('mine')
        seed(b, initial['tip'], first)
        second = a.act('mine')
        seed(b, first['tip'], second)
        prior = a.act('mine')
        c.act('pull')
        a.act('release')
        c.act('collect')
        check_idle(c.act('idle'), initial, first, second, prior)
        extended = a.act('extend')
        power_cut(lab, c)
        live = a.act('advance') if args.advance else extended
        c = lab.boot('C')
        same(extended, lab.ready(c, restored=True))
        offline = c.act('inspect')
        same(extended, offline)
        require(offline['offline'] and offline['verified'], 'offline audit failed')
        same(live, c.act('resume'))
        same(live, c.act('recovered'))
        same(live, b.act('seed'))
        for vm in (a, b, c):
            vm.act('audit')
        for vm in (c, b, a):
            same(live, vm.act('halt'))
        verify(lab.events, args.advance)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('tools', type=Path)
    parser.add_argument('binary', type=Path)
    parser.add_argument('report', type=Path)
    parser.add_argument('--advance', action='store_true', help='mine eight blocks while C is off')
    run(parser.parse_args())
    print('PASS', parser.prog)
