"""Export or replay the first 24 hours of one continuous private VM exercise."""
import argparse
import hashlib
from importlib.util import module_from_spec, spec_from_file_location
import json
from pathlib import Path
import re
import sys

sys.dont_write_bytecode = True
spec = spec_from_file_location('continuity', Path(__file__).with_name('soak-continuity.py'))
continuity = module_from_spec(spec)
spec.loader.exec_module(continuity)
window = continuity.window
check = window.check

DAY = 86_400
FIELDS = {'started_utc', 'observed_utc', 'hours', 'elapsed_seconds', 'longest_gap_seconds',
          'cycles', 'samples', 'height', 'tip', 'resources', 'follower'}
RESOURCE = {'daemon', 'relay', 'usedDiskBytes', 'rxBytes', 'txBytes'}
PROCESS = {'cpuTicks', 'rssKiB', 'readBytes', 'writeBytes'}


def encode(row):
    return (json.dumps(row, sort_keys=True, separators=(',', ':'), allow_nan=False) + '\n').encode()


def decode(data):
    def unique(pairs):
        row = dict(pairs)
        check(len(pairs) == len(row), 'duplicate field')
        return row

    return json.loads(data, object_pairs_hook=unique)


def validate_sample(row, previous, number):
    check(set(row) == FIELDS and row['hours'] in (24, 72), 'unexpected sample fields')
    for key in ('samples', 'cycles', 'hours', 'height'):
        check(type(row[key]) is int, 'invalid sample number')
    check(row['samples'] == number, 'missing sample')
    if previous:
        check(all(previous[k] == row[k] for k in ('started_utc', 'hours')), 'mixed runs')
    elapsed = window.centiseconds(row)
    gap = elapsed - (window.centiseconds(previous) if previous else 0)
    longest = max(gap / 100, previous['longest_gap_seconds'] if previous else 0)
    check(type(row['longest_gap_seconds']) in (float, int) and 0 < gap <= 15001
          and abs(row['longest_gap_seconds'] - longest) <= 0.011
          and row['longest_gap_seconds'] <= 150, 'sampling gap')

    cycles = row['cycles']
    step = cycles - (previous['cycles'] if previous else 0)
    check(step in (0, 1) and cycles > 0 and row['height'] == 102 + cycles, 'wrong height')
    check(re.fullmatch('[0-9a-f]{64}', row['tip']) and
          (not previous or (row['tip'] != previous['tip']) == bool(step)), 'wrong block transition')

    counts = row['follower']
    check(set(counts) == {*window.COUNTERS, 'failed'} and counts['failed'] is False, 'follower failure')
    prior = previous['follower'] if previous else dict.fromkeys(window.COUNTERS, 0)
    for key in window.COUNTERS:
        check(type(counts[key]) is int and counts[key] >= prior[key], 'follower counter reset')
    check(counts['outages'] >= cycles and counts['outages'] - prior['outages'] <=
          counts['rounds'] - prior['rounds'] and counts['duplicate'] == 0, 'unexpected download')
    check(isinstance(row['resources'], list) and len(row['resources']) == 3, 'missing node')
    for i, node in enumerate(row['resources']):
        check(set(node) == RESOURCE and all(set(node[k]) == PROCESS for k in window.PROCESSES),
              'unexpected resource fields')
        window.status.validate_resources(node, previous['resources'][i] if previous else None)


def summarize(data):
    rows = []
    for number, line in enumerate(data.splitlines(keepends=True), 1):
        check(not rows or rows[-1]['elapsed_seconds'] < DAY, 'extra sample after checkpoint')
        row = decode(line)
        check(encode(row) == line, 'noncanonical sample')
        validate_sample(row, rows[-1] if rows else None, number)
        rows.append(row)
    check(rows and rows[-1]['elapsed_seconds'] >= DAY and rows[-1]['cycles'] >= 144, 'short run')
    timing = continuity.gaps(rows)
    check(timing['consistent'] and timing['max_offset_seconds'] <= 15.01, 'inconsistent clocks')
    fields = ('started_utc', 'observed_utc', 'hours', 'samples', 'cycles', 'height',
              'elapsed_seconds', 'follower')
    return dict({key: rows[-1][key] for key in fields}, samples_sha256=hashlib.sha256(data).hexdigest(),
                timing=timing, window=window.window(rows))


def export(report, directory):
    # Bind the export to a verified live or completed run. The supervisor
    # may append later rows, but the committed first-day prefix must not move.
    checkpoint = report.with_suffix('.24h.json')
    original = checkpoint.read_bytes()
    marker = decode(original)
    check(marker['status'] == '24h sample' and type(marker['samples']) is int
          and marker['samples'] > 0, 'invalid checkpoint')
    lines = window.read_prefix(report, marker)
    state, summary = continuity.observe(report, minutes=10)
    check(state['state'] in ('running', 'pass') and summary['checkpoint_24h_verified'],
          'day checkpoint not verified')
    check(original == checkpoint.read_bytes() and lines == window.read_prefix(report, marker),
          'checkpoint changed')
    rows = list(map(decode, lines))
    check(encode(marker) == encode(dict(status='24h sample', **rows[-1])), 'checkpoint mismatch')
    for row in rows:
        check(row.pop('pid') == marker['pid'], 'mixed supervisors')
    data = b''.join(map(encode, rows))
    result = summarize(data)
    samples = directory / 'day-1.samples.jsonl'
    receipt = directory / 'day-1.json'
    check(not receipt.exists() and not receipt.is_symlink(), 'existing summary')
    with samples.open('xb') as stream:
        stream.write(data)
    with receipt.open('x') as stream:
        json.dump(result, stream, indent=2)
        stream.write('\n')


def verify(directory):
    data = (directory / 'day-1.samples.jsonl').read_bytes()
    expected = summarize(data)
    # Compare exact JSON types, including integer counts and boolean flags.
    check(encode(expected) == encode(decode((directory / 'day-1.json').read_bytes())),
          'inconsistent checkpoint summary')
    return expected


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(required=True, dest='action')
    save = actions.add_parser('export')
    save.add_argument('report', type=Path)
    for command in (save, actions.add_parser('verify')):
        command.add_argument('directory', type=Path)
    args = parser.parse_args()
    try:
        if args.action == 'export':
            export(args.report, args.directory)
        result = verify(args.directory)
    except (ValueError, OSError, KeyError, TypeError, AttributeError, ArithmeticError, IndexError, RuntimeError):
        sys.exit('Unable to verify the first-day stability record.')
    print('Verified the 24-hour checkpoint with', result['samples'], 'samples and', result['cycles'], 'cycles.')
