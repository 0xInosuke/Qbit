"""Replay the last committed samples of a stopped 72-hour exercise offline."""
import argparse
import hashlib
from importlib.util import module_from_spec, spec_from_file_location
import math
from pathlib import Path
import sys

sys.dont_write_bytecode = True
spec = spec_from_file_location('day', Path(__file__).with_name('soak-day.py'))
day = module_from_spec(spec)
spec.loader.exec_module(day)
check = day.check
timestamp = day.continuity.timestamp


def same(actual, expected):
    # JSON booleans must never substitute for integer observations.
    check(day.encode(actual) == day.encode(expected), 'unexpected observation')


def check_history(attempts, rows, checkpoint):
    # The day-one snapshot must describe the same attempt at an actual
    # sample. Earlier attempts stay unchanged and contribute no duration.
    active = len(attempts)
    index = checkpoint['attempts'][-1]['samples']
    check(type(index) is int and 1 <= index <= len(rows), 'missing checkpoint observation')
    sample = rows[index - 1]
    check(sample['elapsed_seconds'] >= day.DAY, 'premature checkpoint')
    running = dict(state='running', requested_hours=72, completed_hours=0, attempt=active,
                   samples=index, cycles=sample['cycles'], observed_utc=sample['observed_utc'],
                   recorded_seconds=sample['elapsed_seconds'])
    same(checkpoint, dict(state='running', live=True, active_attempt=active, completed_attempt=None,
                          recorded_seconds=sample['elapsed_seconds'], completed_hours=0,
                          attempts=[*attempts[:-1], running]))
    start = timestamp(rows[0]['started_utc'])
    previous = None
    for number, prior in enumerate(attempts[:-1], 1):
        samples, cycles, seconds = (prior[k] for k in ('samples', 'cycles', 'recorded_seconds'))
        check(type(samples) is int and type(cycles) is int and 0 < cycles <= samples, 'invalid counts')
        check(type(seconds) in (int, float) and 0 < seconds < 72 * 3600, 'invalid duration')
        check(prior['state'] in ('not_running', 'interrupted'), 'unexpected earlier state')
        same(prior, dict(attempt=number, requested_hours=72, completed_hours=0, state=prior['state'],
                         samples=samples, cycles=cycles, recorded_seconds=seconds, observed_utc=prior['observed_utc']))
        stop = timestamp(prior['observed_utc'])
        check(stop < start and (previous is None or previous < stop), 'mixed attempt history')
        previous = stop


def check_stop(directory, rows, checkpoint):
    last = rows[-1]
    family = day.decode((directory / 'stopped.json').read_bytes())
    attempts = family['attempts']
    check(isinstance(attempts, list) and attempts, 'missing attempt')
    same(family, dict(state='not_running', live=False, active_attempt=None, completed_attempt=None,
                      recorded_seconds=0, completed_hours=0, attempts=attempts))
    check_history(attempts, rows, checkpoint)
    state = dict(state='not_running', requested_hours=72, completed_hours=0,
                 samples=len(rows), cycles=last['cycles'], observed_utc=last['observed_utc'],
                 recorded_seconds=last['elapsed_seconds'])
    same(attempts[-1], dict(state, attempt=len(attempts)))
    timing = day.continuity.gaps(rows)
    check(timing['consistent'] and timing['max_offset_seconds'] <= 15.01, 'clock inconsistency')
    stopped = day.decode((directory / 'stop-continuity.json').read_bytes())
    age = stopped['sample_age_seconds']
    check(type(age) in (float, int) and math.isfinite(age) and age >= 0, 'invalid observation time')
    same(stopped, dict(state, supervisor='not_running', live=False, sample_age_seconds=age, timing=timing))


def verify(checkpoint, directory):
    first = (checkpoint / 'day-1.samples.jsonl').read_bytes()
    summary = day.summarize(first)
    same(day.decode((checkpoint / 'day-1.json').read_bytes()), summary)
    check(summary['hours'] == 72, 'expected a 72-hour target')
    rows = list(map(day.decode, first.splitlines()))
    tail = (directory / 'interrupted-tail.samples.jsonl').read_bytes()
    check(tail, 'missing post-checkpoint samples')
    for line in tail.splitlines(keepends=True):
        row = day.decode(line)
        check(day.encode(row) == line, 'noncanonical sample')
        # Cross the checkpoint boundary with the previous sample intact.
        day.validate_sample(row, rows[-1], len(rows) + 1)
        rows.append(row)
    last = rows[-1]
    check(last['elapsed_seconds'] < 72 * 3600, 'expected an interrupted exercise')
    check_stop(directory, rows, day.decode((checkpoint / 'attempts.json').read_bytes()))
    result = dict(day_sha256=summary['samples_sha256'], tail_sha256=hashlib.sha256(tail).hexdigest(),
                  samples=len(rows), cycles=last['cycles'], height=last['height'],
                  elapsed_seconds=last['elapsed_seconds'], state='not_running', completed_hours=0,
                  window=day.window.window(rows))
    same(day.decode((directory / 'interrupted.json').read_bytes()), result)
    return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['verify'])
    parser.add_argument('checkpoint', type=Path)
    parser.add_argument('directory', type=Path)
    args = parser.parse_args()
    try:
        result = verify(args.checkpoint, args.directory)
    except (ValueError, OSError, KeyError, TypeError, AttributeError, ArithmeticError, IndexError, RuntimeError):
        sys.exit('Unable to verify the interrupted stability record.')
    print('Verified interrupted run with', result['samples'], 'samples and zero completed hours.')
