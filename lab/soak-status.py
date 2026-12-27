"""Read a single Qbit stability run. Stale or restarted processes earn no coverage."""
import argparse
import datetime
import json
from pathlib import Path
import re


def check(ok, label):
    if not ok:
        raise ValueError(label)


def timestamp(value):
    instant = datetime.datetime.fromisoformat(value)
    check(instant.utcoffset() == datetime.timedelta(0), 'missing UTC offset')
    return instant.timestamp()


def live_runner(pid, report):
    proc = Path('/proc', str(pid))
    try:
        args = [Path(arg.decode()) for arg in (proc / 'cmdline').read_bytes().split(b'\0') if arg]
        if not any(arg.name == 'stability.py' for arg in args):
            return False
        # Resolve relative arguments against the supervisor's own directory.
        # An unrelated process writing a different directory may reuse a name.
        return any((proc / 'cwd' / arg).resolve() == report.resolve()
                   for arg in args if arg.name == report.name)
    except (OSError, UnicodeError, RuntimeError):
        return False


def validate_resources(current, previous):
    def counter(n, lower=0):
        check(type(n) == int and n >= lower, 'invalid or reset resource counter')
    counter(current['usedDiskBytes'])
    for name in ('rxBytes', 'txBytes'):
        counter(current[name], previous[name] if previous else 0)
    for proc in ('daemon', 'relay'):
        counter(current[proc]['rssKiB'], 1)
        for name in ('cpuTicks', 'readBytes', 'writeBytes'):
            counter(current[proc][name], previous[proc][name] if previous else 0)


def verify_final(report, status, rows):
    final = json.loads(report.read_text())
    check(final['result'] == 'pass' and final['all_guests_powered_off'] is True, 'incomplete shutdown')
    check(timestamp(final['started_utc']) <= timestamp(status['started_utc']) and
          timestamp(status['observed_utc']) <= timestamp(final['completed_utc']), 'inconsistent run times')
    check(rows[-1]['elapsed_seconds'] >= status['hours'] * 3600, 'elapsed duration too short')
    check(status['cycles'] >= (status['hours'] * 6 or 3), 'missing outage cycles')
    # Bind each committed journal entry to the matching VM run, including
    # its resource counters. The terminal audits must follow the final sample.
    events = final['events']
    measurements = [e for e in events if e['event'] == 'measurement']
    check(len(measurements) == len(rows) and all(e == dict(event='measurement', **row)
          for e, row in zip(measurements, rows)), 'measurements differ from journal')
    check([e['event'] for e in events[-7:]] == ['measurement'] + ['audit'] * 3 + ['halt'] * 3,
          'missing final audits or shutdown')
    active, boots, audits = {}, set(), set()
    digest = None
    caught = 0
    outage = False
    for pos, row in enumerate(events):
        action = row['event']
        if action == 'measurement':
            samples = events[pos-3:pos]
            check(not outage and caught == row['cycles'], 'incomplete recovery')
            check([s.get('id') for s in samples] == list('ABC') and
                  all(s['event'] == 'sample' and s['tip'] == row['tip'] and
                      s['height'] == row['height'] and s['pending'] == 0 and
                      s['totals']['failed'] is False for s in samples), 'missing guest sample')
            check([s['resources'] for s in samples] == row['resources'] and
                  samples[-1]['totals'] == row['follower'], 'guest data differs from journal')
            continue
        guest, boot = row['id'], row['boot']
        if action == 'ready':
            check(guest in ('A', 'B', 'C') and guest not in active and boot not in boots and
                  re.fullmatch(r'[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}', boot), 'invalid guest boot')
            active[guest] = boot
            boots.add(boot)
        check(guest in active and active[guest] == boot, 'unknown guest boot')
        if action.startswith('outage '):
            check(guest == 'C' and not outage and row['height'] == 102 + caught and
                  row['totals']['outages'] >= int(action.split()[1]), 'invalid outage')
            outage = True
        elif action.startswith('caught '):
            check(guest == 'C' and outage and row['height'] == 103 + caught and
                  action == 'caught ' + str(row['height']), 'invalid catch-up')
            caught += 1
            outage = False
        if action == 'audit' or (action == 'halt' and guest in audits):
            check(row['tip'] == status['tip'] and row['height'] == status['height'] and
                  row['pending'] == 0 and row['totals']['failed'] is False, 'final ledger disagreement')
        if action == 'audit':
            check(guest not in audits and re.fullmatch('[0-9a-f]{64}', row['utxoHash']), 'invalid audit')
            digest = digest or row['utxoHash']
            check(row['utxoHash'] == digest, 'final UTXO disagreement')
            audits.add(guest)
        elif action == 'halt':
            check(row['daemonStopped'] is True, 'unclean shutdown')
            del active[guest]
    check(len(boots) == 4 and not active and audits == set('ABC') and
          not outage and caught == status['cycles'], 'incomplete guest lifecycle')


def inspect(report):
    status = json.loads(report.with_suffix('.status.json').read_text())
    now = datetime.datetime.now(datetime.UTC).timestamp()
    age = now - timestamp(status['observed_utc'])
    state = status['status']
    pid = status['pid']
    check(type(pid) is int and pid > 0, 'invalid process')
    check(type(status['hours']) is int and status['hours'] in (0, 24, 72), 'invalid target')
    check(state in ('starting', 'running', 'interrupted', 'pass'), 'unexpected state')
    if state in ('running', 'pass') or 'samples' in status:
        check(type(status.get('samples')) is int and status['samples'] > 0, 'missing samples')
    if state in ('starting', 'running'):
        if not live_runner(pid, report) or age < -5 or age > (600 if state == 'starting' else 150):
            state = 'stale'
    summary = dict(state=state, observed_utc=status['observed_utc'], requested_hours=status['hours'],
                   completed_hours=0, samples=0, continuous_seconds=0)
    if 'samples' not in status:
        return summary
    last = longest = 0
    rows = []
    with report.with_suffix('.samples.jsonl').open() as stream:
        for i, line in enumerate(stream, start=1):
            if i > status['samples']:
                check(state != 'pass', 'unexpected final journal tail')
                break  # Ignore an uncommitted append while a sample is being saved.
            row = json.loads(line)
            elapsed = row['elapsed_seconds']
            check(row['pid'] == pid and row['started_utc'] == status['started_utc'], 'mixed runs')
            check(row['hours'] == status['hours'] and row['samples'] == i, 'sample identity changed')
            check(0 < elapsed - last <= 150.01, 'missing interval')
            longest = max(longest, elapsed - last)
            check(abs(longest - row['longest_gap_seconds']) <= 0.011 and row['longest_gap_seconds'] <= 150,
                  'inconsistent sample gap')
            check(abs(timestamp(row['observed_utc']) - timestamp(row['started_utc']) - elapsed) <= 15.01,
                  'clock discontinuity')
            previous = rows[-1] if rows else None
            cycles = row['cycles']
            check(type(cycles) == int and cycles >= 1 and
                  cycles - (previous['cycles'] if previous else 0) in (0, 1) and
                  row['follower']['outages'] >= cycles, 'missing recovery')
            if previous:
                check((cycles == previous['cycles']) == (row['tip'] == previous['tip']),
                      'unexpected block transition')
            check(row['follower']['failed'] is False and row['height'] == 102 + row['cycles'] and
                  re.fullmatch('[0-9a-f]{64}', row['tip']), 'follower error')
            check(len(row['resources']) == 3, 'missing samples')
            for pos, entry in enumerate(row['resources']):
                validate_resources(entry, previous['resources'][pos] if previous else None)
            last = elapsed
            rows.append(row)
    check(len(rows) == status['samples'] and all(status[k] == v for k, v in rows[-1].items()),
          'status and journal differ')
    summary.update(samples=len(rows), continuous_seconds=last, cycles=rows[-1]['cycles'],
                   height=rows[-1]['height'], max_gap_seconds=rows[-1]['longest_gap_seconds'])
    # The supervisor writes this after committing the first >=24h sample.
    # A running observation may land between those two atomic writes.
    checkpoint = report.with_suffix('.24h.json')
    summary['checkpoint_24h_verified'] = False
    if status['hours'] and last >= 86400 and (checkpoint.exists() or state == 'pass'):
        first_day = next(row for row in rows if row['elapsed_seconds'] >= 86400)
        check(first_day['cycles'] >= 144 and
              json.loads(checkpoint.read_text()) == dict(status='24h sample', **first_day),
              'invalid day checkpoint')
        summary['checkpoint_24h_verified'] = True
    if state == 'pass':
        verify_final(report, status, rows)
        summary['completed_hours'] = status['hours']
    summary['nodes'] = {}
    for pos, name in enumerate('ABC'):
        series = [row['resources'][pos] for row in rows]
        first, end = series[0], series[-1]
        def rss(row):
            return sum(row[who]['rssKiB'] for who in ('daemon', 'relay'))
        summary['nodes'][name] = dict(first_rss_kib=rss(first), last_rss_kib=rss(end),
            peak_rss_kib=max(map(rss, series)), disk_growth=end['usedDiskBytes'] - first['usedDiskBytes'],
            cpu_ticks=sum(end[k]['cpuTicks'] - first[k]['cpuTicks'] for k in ('daemon','relay')),
            read_bytes=sum(end[k]['readBytes'] - first[k]['readBytes'] for k in ('daemon','relay')),
            write_bytes=sum(end[k]['writeBytes'] - first[k]['writeBytes'] for k in ('daemon','relay')),
            rx_bytes=end['rxBytes'] - first['rxBytes'], tx_bytes=end['txBytes'] - first['txBytes'])
    return summary


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('report', type=Path)
    try:
        print(json.dumps(inspect(parser.parse_args().report), indent=2))
    except (ValueError, OSError, KeyError, IndexError, TypeError, OverflowError):
        raise SystemExit('Unable to verify a contiguous stability record.')
