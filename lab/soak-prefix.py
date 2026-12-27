"""Export or compare two pre-checkpoint snapshots of one live VM exercise."""
import argparse
from decimal import Decimal
from importlib.util import module_from_spec, spec_from_file_location
import json
from pathlib import Path
import sys
from typing import NamedTuple

sys.dont_write_bytecode = True


def load(name):
    spec = spec_from_file_location(name, Path(__file__).with_name(name + '.py'))
    module = module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


day = load('soak-day')
family = load('soak-attempts')
check = day.check


class Snapshot(NamedTuple):
    attempts: dict
    continuity: dict
    window: dict
    data: bytes


def match(actual, expected):
    # Numeric equality alone would accept boolean counts and flags.
    check(day.encode(actual) == day.encode(expected), 'inconsistent snapshot')


def read(directory):
    def document(name):
        return day.decode((directory / name).read_bytes())

    attempts = document('attempts.json')
    number = attempts['active_attempt']
    check(type(number) is int and number > 0, 'missing active attempt')
    data = (directory / f'attempt-{number}.samples.jsonl').read_bytes()
    return Snapshot(attempts, document('continuity.json'), document('window.json'), data)


def check_history(history, first):
    end = None
    for number, entry in enumerate(history, 1):
        observed = day.continuity.timestamp(entry['observed_utc'])
        check(end is None or end < observed, 'unordered attempts')
        end = observed
        check(entry['state'] in ('not_running', 'interrupted'), 'unresolved attempt')
        cycles, count, seconds = entry['cycles'], entry['samples'], entry['recorded_seconds']
        check(type(cycles) is int and type(count) is int and 0 < cycles <= count, 'invalid counters')
        check(type(seconds) in (float, int) and 0 < seconds < first['hours'] * 3600, 'invalid elapsed time')
        match(entry, dict(attempt=number, state=entry['state'], observed_utc=entry['observed_utc'],
                          cycles=cycles, samples=count, requested_hours=first['hours'],
                          recorded_seconds=seconds, completed_hours=0))
    check(end is None or end < day.continuity.timestamp(first['started_utc']), 'overlapping runs')


def validate(snapshot):
    attempts, continuity, window, data = snapshot
    rows = []
    for number, line in enumerate(data.splitlines(keepends=True), 1):
        row = day.decode(line)
        check(day.encode(row) == line, 'noncanonical sample')
        day.validate_sample(row, rows[-1] if rows else None, number)
        # Height can advance while the poll that fetched the block is
        # still running. Do not manufacture a download from the height.
        check(0 <= row['cycles'] - row['follower']['received'] <= 1, 'unexpected download count')
        rows.append(row)
    check(rows and rows[-1]['elapsed_seconds'] < day.DAY, 'use the day checkpoint for longer runs')
    timing = day.continuity.gaps(rows)
    check(timing['consistent'] and timing['max_offset_seconds'] <= 15.01, 'clock discontinuity')
    age = continuity['sample_age_seconds']
    check(type(age) in (int, float) and 0 <= age <= 150, 'stale observation')
    last = rows[-1]
    state = dict(state='running', observed_utc=last['observed_utc'], requested_hours=last['hours'],
                 completed_hours=0, samples=len(rows), cycles=last['cycles'])
    record = dict(state, recorded_seconds=last['elapsed_seconds'])
    match(continuity, dict(record, live=True, supervisor='matched', timing=timing, sample_age_seconds=age))
    history = attempts['attempts'][:-1]
    check_history(history, rows[0])
    active = len(history) + 1
    match(attempts, dict(state='running', live=True, active_attempt=active, completed_attempt=None,
                         recorded_seconds=last['elapsed_seconds'], completed_hours=0,
                         attempts=[*history, dict(record, attempt=active)]))
    status = dict(state, continuous_seconds=last['elapsed_seconds'], height=last['height'],
                  max_gap_seconds=last['longest_gap_seconds'], checkpoint_24h_verified=False)
    match(window, day.window.summarize_rows(status, rows, Decimal('10')))
    return rows


def compare(previous, current):
    old = validate(previous)
    rows = validate(current)
    match(current.attempts['attempts'][:-1], previous.attempts['attempts'][:-1])
    check(len(rows) > len(old) and current.data.startswith(previous.data), 'prefix changed')
    # Include the former endpoint exactly once for interval deltas.
    return day.window.window(rows[len(old) - 1:])


def capture(base, previous):
    number = previous.attempts['active_attempt']
    report = base if number == 1 else base.with_name(f'{base.stem}-r{number}.json')
    status = report.with_suffix('.status.json')
    before = status.read_bytes()
    header = day.decode(before)
    lines = day.window.read_prefix(report, header)
    attempts = family.check(base, snapshot=True)
    check(attempts['active_attempt'] == number and attempts['live'], 'attempt changed')
    check(lines == day.window.read_prefix(report, header) and status.read_bytes() == before, 'journal changed')
    clean = []
    for line in lines:
        row = day.decode(line)
        check(type(row['pid']) is int and row.pop('pid') == header['pid'], 'mixed supervisors')
        clean.append(day.encode(row))
    continuity = attempts.pop('continuity')
    window = attempts.pop('window')
    return Snapshot(attempts, continuity, window, b''.join(clean))


def save(directory, snapshot):
    attempts, continuity, window, data = snapshot
    # A fresh destination prevents overwriting the source or a previous run.
    directory.mkdir(mode=0o700)
    for name, value in [('attempts', attempts), ('continuity', continuity), ('window', window)]:
        with (directory / (name + '.json')).open('x') as out:
            json.dump(value, out, indent=2, allow_nan=False)
            out.write('\n')
    with (directory / f"attempt-{attempts['active_attempt']}.samples.jsonl").open('xb') as out:
        out.write(data)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=('export', 'verify'))
    parser.add_argument('previous', type=Path)
    parser.add_argument('current', type=Path)
    parser.add_argument('--report', type=Path, help='Original family report, required only for export')
    args = parser.parse_args()
    if (args.action == 'export') != bool(args.report):
        parser.error('Pass --report only when exporting a live observation.')
    try:
        previous = read(args.previous)
        current = capture(args.report, previous) if args.report else read(args.current)
        change = compare(previous, current)
        if args.report:
            save(args.current, current)
            saved = read(args.current)
            check(saved == current, 'saved snapshot changed')
            match(compare(previous, saved), change)
    except family.ERRORS:
        sys.exit('Unable to verify stability progress.')
    print('Verified', change['samples'] - 1, 'new samples over', change['interval_seconds'],
          'seconds with', change['cycles'], 'recoveries and', change['follower']['duplicate'], 'duplicates.')
