"""Read one stability run and check the live Linux supervisor and sample clocks."""
import argparse
from datetime import UTC, datetime
from importlib.util import module_from_spec, spec_from_file_location
import json
import os
from pathlib import Path
import sys
import time

sys.dont_write_bytecode = True
spec = spec_from_file_location('soak_window', Path(__file__).with_name('soak-window.py'))
window = module_from_spec(spec)
spec.loader.exec_module(window)
timestamp = window.status.timestamp
PROC = Path('/proc')
SUPERVISOR = Path(__file__).with_name('stability.py')


def process_stat(proc):
    # comm may contain spaces and parentheses. State and starttime are fields
    # 3 and 22 of /proc/PID/stat. starttime uses ticks since Linux boot.
    fields = (proc / 'stat').read_bytes().rsplit(b')', 1)[1].split()
    return fields[0], int(fields[19])


def matches(proc, report, hours):
    if proc.stat().st_uid != os.geteuid() or not (proc / 'exe').samefile(sys.executable):
        return False
    args = (proc / 'cmdline').read_bytes().rstrip(b'\0').decode().split('\0')[1:]
    while args and args[0] in ('-B', '-u'):
        args.pop(0)
    if not args:
        return False
    script = proc / 'cwd' / args.pop(0)
    if (script.name != 'stability.py' or not script.is_file()
            or script.stat().st_size != SUPERVISOR.stat().st_size
            or script.read_bytes() != SUPERVISOR.read_bytes()):
        return False
    if args[-2:] == ['--hours', str(hours)]:
        args = args[:-2]
    elif args[-1:] == ['--hours=' + str(hours)]:
        args = args[:-1]
    elif hours:
        return False
    return len(args) == 3 and (proc / 'cwd' / args[-1]).resolve() == report.resolve()


def supervisor(header, report):
    # Do not infer liveness from the existence of a PID or a recent timestamp.
    try:
        proc = PROC / str(header['pid'])
        state, start = process_stat(proc)
        if state in (b'Z', b'X', b'x'):
            return 'not_running', None
        if not matches(proc, report, header['hours']):
            return 'identity_mismatch', None
        ticks = os.sysconf('SC_CLK_TCK')
        lifetime = time.clock_gettime(time.CLOCK_BOOTTIME) - start / ticks
        baseline = timestamp(header.get('started_utc', header['observed_utc']))
        # A reused PID, even with identical arguments, can be younger than the run.
        if lifetime + 1 / ticks + 0.01 < time.time() - baseline:
            return 'started_too_late', None
        if state in (b'T', b't'):
            return 'suspended', start
        if state not in (b'R', b'S'):
            return 'blocked', start
        return 'matched', start
    except (FileNotFoundError, ProcessLookupError):
        return ('not_running' if PROC.is_dir() and not proc.exists() else 'unavailable'), None
    except (OSError, ValueError, IndexError, AttributeError, RuntimeError):
        return 'unavailable', None


def gaps(rows):
    if not rows:
        return None
    origin = wall = timestamp(rows[0]['started_utc'])
    elapsed = 0
    max_wall = max_elapsed = max_drift = max_offset = 0
    ordered = True
    for row in rows:
        current = timestamp(row['observed_utc'])
        seconds = row['elapsed_seconds']
        delta = current - wall
        step = seconds - elapsed
        ordered &= delta > 0
        max_wall = max(max_wall, delta)
        max_elapsed = max(max_elapsed, step)
        max_drift = max(max_drift, abs(delta - step))
        max_offset = max(max_offset, abs(current - origin - seconds))
        wall, elapsed = current, seconds
    valid = ordered and max_wall <= 150.01 and max_drift <= 15.01
    return dict(consistent=valid, max_wall_gap_seconds=round(max_wall, 3),
                max_elapsed_gap_seconds=round(max_elapsed, 2),
                max_interval_drift_seconds=round(max_drift, 3), max_offset_seconds=round(max_offset, 3))


def check(report):
    result, _ = observe(report)
    return result


def observe(report, *, minutes=None):
    """Optionally derive resource usage without reopening the sample journal."""
    path = report.with_suffix('.status.json')
    before = path.read_bytes()
    header = json.loads(before)
    window.check(type(header['pid']) is int and header['pid'] > 0, 'invalid supervisor')
    active = header['status'] in ('starting', 'running')
    if active:
        first = supervisor(header, report)
    verified, rows = window.verified_rows(report)
    timing = gaps(rows)
    process = 'not_required'
    state = header['status']
    if active:
        last = supervisor(header, report)
        process = next((s for s, _ in (first, last) if s != 'matched'), 'matched')
        if process == 'matched' and first != last:
            process = 'identity_changed'
    window.check(path.read_bytes() == before, 'sample set changed')
    observed = timestamp(verified['observed_utc'])
    age = time.time() - observed
    if timing and not timing['consistent']:
        state = 'clock_gap'
    elif active:
        if process in ('not_running', 'blocked', 'suspended'):
            state = process
        elif age > (600 if state == 'starting' else 150) or age < -5:
            state = 'stale'
        elif process != 'matched' or verified['state'] != state or age < 0:
            state = 'inconclusive'
    elif age < -5:
        state = 'inconclusive'
    result = dict(state=state, live=state == 'running', supervisor=process,
                  observed_utc=datetime.fromtimestamp(observed, UTC).isoformat(),
                  sample_age_seconds=round(age, 2) if rows else None,
                  samples=len(rows), cycles=verified.get('cycles', 0),
                  recorded_seconds=verified['continuous_seconds'], requested_hours=verified['requested_hours'],
                  completed_hours=verified['completed_hours'] if state == 'pass' else 0, timing=timing)
    summary = None
    if minutes is not None and state in ('running', 'pass'):
        summary = window.summarize_rows(verified, rows, minutes)
    return result, summary


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('report', type=Path)
    try:
        result = check(parser.parse_args().report)
    except (ValueError, OSError, KeyError, IndexError, TypeError, ArithmeticError, AttributeError, RuntimeError) as err:
        state = {'missing interval': 'sample_gap', 'clock discontinuity': 'clock_gap',
                 'sample set changed': 'changed_during_read'}.get(str(err), 'unverified')
        result = dict(state=state, live=False, completed_hours=0)
    print(json.dumps(result, separators=(',', ':'), allow_nan=False))
    raise SystemExit(0 if result['state'] in ('running', 'pass') else 1)
