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


def power_cut(lab, guest, command='interrupt'):
    marker = guest.act(command)
    require(guest.name == 'C' and guest.vm.poll() is None, 'receiver exited before power cut')
    guest.vm.kill()
    require(guest.vm.wait(timeout=30) == -signal.SIGKILL, 'QEMU was not killed')
    # Only this confirmed power loss is exempt from Cluster's clean halt check.
    lab.boots.remove(marker['boot'])
    event = {k: marker[k] for k in ('id', 'boot', 'height', 'tip', 'chainwork', 'pending')}
    lab.events.append(dict(event, event='power-cut', signal='SIGKILL'))
    return marker


def encode(value):
    return json.dumps(value, separators=(',', ':')).encode()


def snapshot(initial, first, second, row):
    routes = dict(slow=[IPS['A'], 4719], prefix=[IPS['A'], 4720], middle=[IPS['B'], 4719])
    return dict(version=1, genesis=initial['tip'], scope=encode(routes).decode(), tip=row['tip'],
                peers=[['slow', row['tip']], ['prefix', first['tip']], ['middle', second['tip']]])


def committed(initial, first, second, live, pending=False):
    state = snapshot(initial, first, second, live)
    if pending:
        state['pending'] = ['middle']
    return dict(digest=sha256(encode(state)).hexdigest(),
                **{k: state[k] for k in ('tip', 'peers', 'pending') if k in state})


def expected_files(initial, first, second, prior, extended):
    # Rebuild both byte sequences independently of the guest's filesystem.
    saved = snapshot(initial, first, second, prior)
    full = encode(snapshot(initial, first, second, extended))
    partial = full[:len(full) // 2]
    return dict(tip=prior['tip'], peers=saved['peers'], digest=sha256(encode(saved)).hexdigest(),
                partialDigest=sha256(partial).hexdigest(), partialBytes=len(partial), fullBytes=len(full))


def recovery_locator(initial, rounds):
    # Reconstruct the expected request from A's mining results, independently
    # of C's RPC responses. Below 8 the ordinary locator keeps 1 at tip 41.
    chain = [initial['tip']]
    for row in rounds:
        chain.extend(row['mined'])
        require(len(chain) == row['height'] + 1 and chain[-1] == row['tip'], 'wrong mining sequence')
    require(len(chain) == len(set(chain)), 'reused mined block')
    return [*reversed(chain[8:]), *reversed(chain[:2 if len(chain) == 42 else 1])]


def verify(events, advance, moving=False, late=False, twice=False):
    require(not late or moving, 'a late return requires a moving source')
    require(not twice or late, 'two power cuts require a late return')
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
    peer = second
    if moving:
        peer = take('B', 'catchup', 28)
        require(peer['anchor'] == second['tip'] and peer['tip'] == extended['mined'][28 - 25] and
                peer['received'] == peer['accepted'] == 12 and peer['bytes'] > 0 and
                peer['duplicate'] == peer['staged'] == 0 and peer['replies'] == [],
                'B did not independently fetch blocks 17 through 28 during the outage')
    live = take('A', 'advance', 41) if advance else extended
    dense = recovery_locator(initial, [first, second, prior, extended] + ([live] if advance else []))
    restored = dict(prefix=dense, middle=dense)
    same(extended, take('C', 'ready', 33))
    disk = take('C', 'inspect', 33)
    same(extended, disk)
    require(disk['verified'] is True and disk['offline'] is True and disk['checkpoint'] == files
            and disk['utxoHash'] == marker['utxoHash'], 'file or ledger changed on disk')
    height = live['height']
    if late:
        down = take('B', 'disconnect', 28)
        same(peer, down)
        require(down['offline'] is True and down['replies'] == [], 'B did not go offline')
    resumed = take('C', 'resume', height)
    if advance:
        require(resumed['sync'] == growth_stats(resumed, initial, first, peer, extended, live, 8,
                                                restored=restored, disconnected=late),
                'expected only blocks 34 through 41')
    else:
        check_idle(resumed, initial, first, peer, live, restored=restored, disconnected=late)
    if twice:
        persisted = take('C', 'persist', height)
        same(live, persisted)
        require(persisted['offline'] is False and persisted['verified'] is True and
                (persisted['utxoHash'] != disk['utxoHash']) == advance, 'ledger before second cut')
        cut = take('C', 'power-cut', height)
        same(live, cut)
        require(cut['signal'] == 'SIGKILL', 'missing second VM power loss')
        same(live, take('C', 'ready', height))
        reopened = take('C', 'reinspect', height)
        same(live, reopened)
        require(reopened['offline'] is True and reopened['verified'] is True and
                persisted['utxoHash'] == reopened['utxoHash'] and
                persisted['checkpoint'] == reopened['checkpoint'] == committed(initial, first, second, live, True),
                'missing pending peer or changed ledger on second boot')
        # Only B still needs a recent locator. Its saved hash is at 16.
        # The sparse active tail below 16 retains 9 at 33 or 1 at 41.
        dense = dense[:height - 16 + 1] + [live['base'][-2], initial['tip']]
    if late:
        up = take('B', 'reconnect', 28)
        same(peer, up)
        require(up['offline'] is False and up['replies'] == [], 'B stayed down or served during the outage')
    recovered = take('C', 'rejoin' if twice else 'recovered', height)
    check_idle(recovered, initial, first, peer, live, restored=dict(middle=dense) if late else None)
    if twice:
        require(recovered['checkpoint'] == committed(initial, first, peer, live),
                'successful return did not clear the pending peer')
    if late:
        steady = take('C', 'steady', height)
        check_idle(steady, initial, first, peer, live)
    catchup = take('B', 'seed', height)
    same(live, catchup)
    require(catchup['anchor'] == peer['tip'] and
            catchup['received'] == catchup['accepted'] == height - peer['height'] and
            catchup['duplicate'] == catchup['staged'] == 0, 'wrong independent catch-up')
    suffix = catchup['bytes'] - extended['bytes'] + empty_bytes(initial, prior) - 1
    if moving:
        served = (recovered, steady) if late else (resumed, recovered)
        replies = [dict(locator=attempt['locator'], anchor=peer['tip'], blocks=0)
                   for poll in served for attempt in poll['attempts']
                   if attempt['source'] == 'middle']
        require(catchup['replies'] == replies, 'B did not serve two matching empty pages')
        # Join the 17–28 and 29–tip pages before subtracting A's later blocks.
        suffix += peer['bytes'] - empty_bytes(initial, peer) + 1
    if advance:
        suffix += empty_bytes(initial, extended) - live['bytes'] - 1
    check_transfer(result, initial, first, second, (prefix['bytes'], middle['bytes'], suffix), released)
    audits = [take(guest, 'audit', height) for guest in 'ABC']
    for audit in audits:
        same(live, audit)
        require(audit['offline'] is False and audit['verified'] is True and
                audit['utxoHash'] == audits[0]['utxoHash'], 'final ledger mismatch')
    require((audits[0]['utxoHash'] != disk['utxoHash']) == advance, 'unexpected ledger change')
    if twice:
        require(audits[0]['utxoHash'] == reopened['utxoHash'], 'ledger changed after second restart')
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
        if args.moving:
            b.act('catchup')
        live = a.act('advance') if args.advance else extended
        c = lab.boot('C')
        same(extended, lab.ready(c, restored=True))
        offline = c.act('inspect')
        same(extended, offline)
        require(offline['offline'] and offline['verified'], 'offline audit failed')
        if args.late:
            b.act('disconnect')
        same(live, c.act('resume'))
        if args.twice:
            marker = power_cut(lab, c, 'persist')
            same(live, marker)
            c = lab.boot('C')
            same(live, lab.ready(c, restored=True))
            restored = c.act('reinspect')
            same(live, restored)
            require(restored['offline'] and restored['verified'] and
                    marker['utxoHash'] == restored['utxoHash'] and marker['checkpoint'] == restored['checkpoint'],
                    'second offline audit failed')
        if args.late:
            b.act('reconnect')
        same(live, c.act('rejoin' if args.twice else 'recovered'))
        if args.late:
            same(live, c.act('steady'))
        same(live, b.act('seed'))
        for vm in (a, b, c):
            vm.act('audit')
        for vm in (c, b, a):
            same(live, vm.act('halt'))
        verify(lab.events, args.advance, args.moving, args.late, args.twice)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('tools', type=Path)
    parser.add_argument('binary', type=Path)
    parser.add_argument('report', type=Path)
    parser.add_argument('--advance', action='store_true', help='mine eight blocks while C is off')
    parser.add_argument('--moving', action='store_true', help='let B fetch blocks 17 through 28 while C is off')
    parser.add_argument('--late', action='store_true', help='disconnect moving B for the first post-boot poll')
    parser.add_argument('--twice', action='store_true', help='cut C again before B reconnects')
    args = parser.parse_args()
    if args.late and not args.moving:
        parser.error('--late requires --moving')
    if args.twice and not args.late:
        parser.error('--twice requires --late')
    run(args)
    print('PASS', parser.prog)
