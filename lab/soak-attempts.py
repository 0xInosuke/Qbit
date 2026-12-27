"""Inspect a numbered family of local stability reports without joining their clocks."""
import argparse
from importlib.util import module_from_spec, spec_from_file_location
import json
from pathlib import Path
import re
import stat
import sys

sys.dont_write_bytecode = True
spec = spec_from_file_location('soak_continuity', Path(__file__).with_name('soak-continuity.py'))
continuity = module_from_spec(spec)
spec.loader.exec_module(continuity)
ERRORS = (ValueError, OSError, KeyError, IndexError, TypeError, ArithmeticError, AttributeError, RuntimeError)
FINISHED = ('pass', 'not_running', 'interrupted')


def discover(base):
    # Use literal names even if the operator's directory or stem contains glob characters.
    if (base.suffix != '.json' or base.stem.endswith(('.status', '.24h'))
            or re.search(r'-r[0-9]+$', base.stem)):
        raise ValueError('expected the original report')
    pattern = re.compile(re.escape(base.stem) + r'(?:-r([0-9]+))?(?:\.status\.json|\.samples\.jsonl|\.24h\.json|\.json)')
    files = {}
    for path in base.parent.iterdir():
        match = pattern.fullmatch(path.name)
        if not match:
            continue
        digits = match[1]
        number = int(digits) if digits else 1
        if digits and (number < 2 or str(number) != digits):
            raise ValueError('ambiguous numbering')
        meta = path.lstat()
        if not stat.S_ISREG(meta.st_mode):
            raise ValueError('expected a regular file')
        files.setdefault(number, {})[path.name] = (meta.st_ino, meta.st_size, meta.st_mtime_ns)
    return files


def inspect_one(report, number, *, snapshot=False):
    row = dict(attempt=number)
    try:
        checked, summary = continuity.observe(report, minutes=10 if snapshot else None)
        header = json.loads(report.with_suffix('.status.json').read_bytes())
        # Use actual UTC interval endpoints, never an estimate from sample count.
        start = continuity.timestamp(header.get('started_utc', header['observed_utc']))
        end = continuity.timestamp(checked['observed_utc'])
        if checked['state'] == 'pass':
            final = json.loads(report.read_bytes())
            start = continuity.timestamp(final['started_utc'])
            end = continuity.timestamp(final['completed_utc'])
        elif checked['state'] == 'interrupted' and 'ended_utc' in header:
            stop = continuity.timestamp(header['ended_utc'])
            if stop < end:
                raise ValueError('clock discontinuity')
            end = stop
        if end < start:
            raise ValueError('clock discontinuity')
        fields = ('state', 'observed_utc', 'samples', 'cycles', 'recorded_seconds',
                  'requested_hours', 'completed_hours')
        row.update({key: checked[key] for key in fields})
        return row, (start, end), (checked, summary)
    except ERRORS as exc:
        row['state'] = {'missing interval': 'sample_gap', 'clock discontinuity': 'clock_gap',
                        'sample set changed': 'changed_during_read'}.get(str(exc), 'unverified')
        return row, None, None


def check(base, *, snapshot=False):
    attempts = []
    result = dict(state='inconclusive', live=False, active_attempt=None, completed_attempt=None,
                  recorded_seconds=0, completed_hours=0, attempts=attempts)
    try:
        files = discover(base)
        if not files:
            result['state'] = 'missing'
            return result
        windows = []
        latest = max(files)
        for number in sorted(files):
            report = base if number == 1 else base.with_name(f'{base.stem}-r{number}.json')
            row, interval, details = inspect_one(report, number, snapshot=snapshot and number == latest)
            attempts.append(row)
            if interval is not None:
                windows.append(interval)
        if files != discover(base):
            result['state'] = 'changed_during_read'
        elif sorted(files) != list(range(1, len(files) + 1)):
            result['state'] = 'missing'
        elif len(windows) != len(attempts):
            return result
        elif any(a[1] >= b[0] for a, b in zip(windows, windows[1:])):
            result['state'] = 'overlap'
        elif (len({a['requested_hours'] for a in attempts}) != 1 or
              any(a['state'] not in FINISHED for a in attempts[:-1])):
            result['state'] = 'ambiguous'
        else:
            last = attempts[-1]
            result['state'] = last['state']
            if last['state'] == 'running':
                result.update(live=True, active_attempt=last['attempt'],
                              recorded_seconds=last['recorded_seconds'])
            elif last['state'] == 'pass':
                result.update(completed_attempt=last['attempt'], recorded_seconds=last['recorded_seconds'],
                              completed_hours=last['completed_hours'])
            # Only publish measurements once the whole family is stable and
            # the last attempt alone qualifies for elapsed-time credit.
            if snapshot and last['state'] in ('running', 'pass'):
                result['continuity'], result['window'] = details
    except ERRORS:
        # File and parse errors can include local paths or raw journal data.
        result['state'] = 'inconclusive'
    return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('report', type=Path)
    parser.add_argument('--snapshot', action='store_true',
                        help='Include continuity and resource windows for the selected attempt.')
    args = parser.parse_args()
    result = check(args.report, snapshot=args.snapshot)
    print(json.dumps(result, separators=(',', ':'), allow_nan=False))
    raise SystemExit(0 if result['state'] in ('running', 'pass') else 1)
