"""Compare resource use in sampling intervals with and without recovery activity."""
import argparse
import hashlib
from importlib.util import module_from_spec, spec_from_file_location
from itertools import pairwise
import json
from pathlib import Path
import sys

sys.dont_write_bytecode = True
spec = spec_from_file_location('prefix', Path(__file__).with_name('soak-prefix.py'))
prefix = module_from_spec(spec)
spec.loader.exec_module(prefix)
day = prefix.day
window = day.window


def observations(directory, checkpoint):
    if not checkpoint:
        snapshot = prefix.read(directory)
        return prefix.validate(snapshot), snapshot.data
    data = (directory / 'day-1.samples.jsonl').read_bytes()
    prefix.match(day.summarize(data), day.decode((directory / 'day-1.json').read_bytes()))
    return [day.decode(line) for line in data.splitlines()], data


def recovery(previous, current):
    # Mining and the follower's download may fall on opposite sides of a
    # sample boundary. Keep the intervening wait out of the baseline too.
    return (previous['cycles'] != current['cycles']
            or previous['follower']['outages'] != current['follower']['outages']
            or any(row['cycles'] != row['follower']['received'] for row in (previous, current)))


def download_report(rows, data):
    # The guest observes its tip via RPC, while the polling loop publishes
    # transfer totals only after it finishes the round. Pair the nth height
    # increase with the nth reported download, even across sample boundaries.
    delayed = []
    pending = None
    cycles = 0
    for row in rows:
        received = row['follower']['received']
        day.check(0 <= row['cycles'] - received <= 1, 'inconsistent download count')
        if pending and received >= pending['cycle']:
            seconds = (window.centiseconds(row) - window.centiseconds(rows[pending['sample'] - 1])) / 100
            delayed.append(dict(**pending, reported_sample=row['samples'], observation_seconds=seconds))
            pending = None
        if row['cycles'] != cycles:
            cycles = row['cycles']
            if received < cycles:
                pending = dict(cycle=cycles, height=row['height'], sample=row['samples'])

    last = rows[-1]
    totals = last['follower']
    return dict(samples_sha256=hashlib.sha256(data).hexdigest(), samples=len(rows),
                observed_utc=last['observed_utc'], elapsed_seconds=last['elapsed_seconds'],
                cycles=cycles, received=totals['received'], duplicates=totals['duplicate'],
                same_sample=totals['received'] - len(delayed), delayed=delayed, outstanding=pending)


def poll_report(rows, data):
    """Measure completed polls independently of whether a new block was mined."""
    day.check(len(rows) >= 2, 'need two observations')
    gaps = []
    successes = []
    baseline_rounds = baseline_bytes = 0
    for previous, current in pairwise(rows):
        before, after = previous['follower'], current['follower']
        rounds = after['rounds'] - before['rounds']
        outages = after['outages'] - before['outages']
        size = after['bytes'] - before['bytes']
        day.check(rounds or (not size and after['received'] == before['received']),
                  'transfer without a completed poll')
        successes.append(rounds - outages)
        if not recovery(previous, current):
            baseline_rounds += rounds
            baseline_bytes += size
        if rounds == outages:
            # A silent counter and completed but unsuccessful polls indicate
            # different conditions. Never infer a precise outage duration.
            reason = 'no_success' if rounds else 'no_completion'
            start = previous['samples']
            if gaps and gaps[-1]['last_sample'] == start and gaps[-1]['reason'] == reason:
                start = gaps.pop()['first_sample']
            first = rows[start - 1]
            seconds = (window.centiseconds(current) - window.centiseconds(first)) / 100
            gaps.append(dict(reason=reason, first_sample=start, last_sample=current['samples'],
                             interval_seconds=seconds, rounds=after['rounds'] - first['follower']['rounds']))

    rounds = rows[-1]['follower']['rounds'] - rows[0]['follower']['rounds']
    return dict(samples_sha256=hashlib.sha256(data).hexdigest(), samples=len(rows),
                observed_utc=rows[-1]['observed_utc'], intervals=len(successes), rounds=rounds,
                successful_rounds=sum(successes), minimum_successes=min(successes),
                maximum_successes=max(successes), gaps=gaps, baseline_rounds=baseline_rounds,
                baseline_bytes=baseline_bytes,
                baseline_bytes_per_round=round(baseline_bytes / baseline_rounds, 3) if baseline_rounds else None)


def summarize(intervals):
    # Use differences of adjacent readings only. Joining non-adjacent
    # endpoints would charge the work in between to the wrong group.
    seconds = sum(round(part['interval_seconds'] * 100) for part in intervals) / 100
    nodes = {}
    for name in 'ABC':
        readings = [part['nodes'][name] for part in intervals]
        totals = {key: sum(row[key] for row in readings)
                  for key in ('rx_bytes', 'tx_bytes', 'cpu_ticks', 'disk_growth_bytes')}
        for key in ('rx_bytes', 'tx_bytes', 'cpu_ticks'):
            totals[key + '_per_second'] = round(totals[key] / seconds, 3) if seconds else None
        totals['peak_rss_kib'] = max((row['peak_rss_kib'] for row in readings), default=None)
        nodes[name] = totals
    return dict(intervals=len(intervals), seconds=seconds,
                cycles=sum(part['cycles'] for part in intervals),
                follower={key: sum(part['follower'][key] for part in intervals) for key in window.COUNTERS},
                nodes=nodes)


def profile(directory, checkpoint):
    rows, data = observations(directory, checkpoint)
    day.check(len(rows) >= 2, 'need two observations')
    active, baseline = [], []
    for previous, current in pairwise(rows):
        group = active if recovery(previous, current) else baseline
        group.append(window.window([previous, current]))
    return dict(samples_sha256=hashlib.sha256(data).hexdigest(), samples=len(rows),
                started_utc=rows[0]['started_utc'], observed_utc=rows[-1]['observed_utc'],
                elapsed_seconds=rows[-1]['elapsed_seconds'],
                recovery_end_samples=[part['last_sample'] for part in active],
                recovery=summarize(active), baseline=summarize(baseline))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('directory', type=Path)
    parser.add_argument('--day', action='store_true', help='read the first-day checkpoint')
    reports = parser.add_mutually_exclusive_group()
    reports.add_argument('--downloads', action='store_true', help='reconcile tip changes with follower totals')
    reports.add_argument('--polls', action='store_true', help='identify intervals without a successful poll')
    parser.add_argument('--require-progress', action='store_true',
                        help='exit 4 if any interval has no successful poll')
    parser.add_argument('--require-accounted', action='store_true',
                        help='exit 3 if the last download counter is still outstanding')
    parser.add_argument('--verify', type=Path, help='compare a saved profile with the original measurements')
    args = parser.parse_args()
    if args.require_accounted and not args.downloads:
        parser.error('--require-accounted needs --downloads')
    if args.require_progress and not args.polls:
        parser.error('--require-progress needs --polls')
    try:
        if args.downloads or args.polls:
            analyze = download_report if args.downloads else poll_report
            report = analyze(*observations(args.directory, args.day))
        else:
            report = profile(args.directory, args.day)
        if args.verify:
            prefix.match(report, day.decode(args.verify.read_bytes()))
    except prefix.family.ERRORS:
        sys.exit('Unable to verify the stability load profile.')
    if args.require_accounted and report['outstanding']:
        print('Waiting for the follower download counter.', file=sys.stderr)
        sys.exit(3)
    if args.require_progress and report['gaps']:
        print('Found intervals without a successful poll.', file=sys.stderr)
        sys.exit(4)
    if args.verify and args.polls:
        print('Verified follower activity across', report['intervals'], 'sampling intervals.')
    elif args.verify and args.downloads:
        print('Verified follower counters across', report['cycles'], 'height changes.')
    elif args.verify:
        print('Verified resource use across', report['samples'] - 1, 'sampling intervals.')
    else:
        print(json.dumps(report, allow_nan=False, indent=2))
