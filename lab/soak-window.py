"""Read committed resource deltas for one stability exercise without controlling it."""
import argparse
from decimal import Decimal
from importlib.util import module_from_spec, spec_from_file_location
import json
from pathlib import Path
import sys

sys.dont_write_bytecode = True
spec = spec_from_file_location('soak_status', Path(__file__).with_name('soak-status.py'))
status = module_from_spec(spec)
spec.loader.exec_module(status)
check = status.check
COUNTERS = ('rounds', 'outages', 'received', 'duplicate', 'bytes')
PROCESSES = ('daemon', 'relay')


def centiseconds(row):
    value = row['elapsed_seconds']
    check(type(value) in (float, int) and value > 0, 'invalid sample clock')
    ticks = Decimal(str(value)) * 100
    check(ticks.is_finite() and ticks == int(ticks), 'unexpected clock precision')
    return int(ticks)


def read_prefix(report, header):
    count = header.get('samples', 0)
    check(type(count) is int and count >= 0, 'invalid sample count')
    with report.with_suffix('.samples.jsonl').open('rb') as journal:
        lines = []
        for _ in range(count):
            line = journal.readline()
            check(line.endswith(b'\n'), 'partial committed sample')
            lines.append(line)
        if header['status'] == 'pass':
            check(not journal.read(1), 'unexpected terminal tail')
        return lines


def verified_rows(report):
    path = report.with_suffix('.status.json')
    before = path.read_bytes()
    header = json.loads(before)
    lines = read_prefix(report, header)
    verified = status.inspect(report)
    # The writer fsyncs a row before replacing the status file. Accept an
    # uncommitted append, never two generations of the committed prefix.
    check(lines == read_prefix(report, header) and before == path.read_bytes()
          and verified['samples'] == len(lines), 'sample set changed')
    rows = [json.loads(line) for line in lines]
    previous = dict.fromkeys(COUNTERS, 0)
    for i, row in enumerate(rows, 1):
        check(type(row['pid']) is int and type(row['samples']) is int and row['samples'] == i
              and type(row['hours']) is int and type(row['height']) is int, 'bad sample identity')
        centiseconds(row)
        current = row['follower']
        for key in COUNTERS:
            check(type(current[key]) is int and current[key] >= previous[key], 'follower reset')
        for part, total in [('outages', 'rounds'), ('duplicate', 'received')]:
            check(current[part] - previous[part] <= current[total] - previous[total],
                  'inconsistent follower counters')
        previous = current
    return verified, rows


def metrics(series, owners):
    def total(row, key):
        return sum(row[who][key] for who in owners)

    rss = [total(row, 'rssKiB') for row in series]
    result = dict(first_rss_kib=rss[0], last_rss_kib=rss[-1], peak_rss_kib=max(rss),
                  rss_delta_kib=rss[-1] - rss[0])
    for field, name in [('cpuTicks', 'cpu_ticks'), ('readBytes', 'read_bytes'),
                        ('writeBytes', 'write_bytes')]:
        result[name] = total(series[-1], field) - total(series[0], field)
    return result


def window(rows):
    if not rows:
        return None
    first, last = rows[0], rows[-1]
    seconds = (centiseconds(last) - centiseconds(first)) / 100
    nodes = {}
    for pos, name in enumerate('ABC'):
        series = [row['resources'][pos] for row in rows]
        node = metrics(series, PROCESSES)
        node['processes'] = {who: metrics(series, [who]) for who in PROCESSES}
        for field, key in [('usedDiskBytes', 'disk_growth_bytes'), ('rxBytes', 'rx_bytes'),
                           ('txBytes', 'tx_bytes')]:
            node[key] = series[-1][field] - series[0][field]
        for key in ('cpu_ticks', 'rx_bytes', 'tx_bytes'):
            node[key + '_per_second'] = round(node[key] / seconds, 3) if seconds else None
        nodes[name] = node
    return dict(first_sample=first['samples'], last_sample=last['samples'], samples=len(rows),
                first_elapsed_seconds=first['elapsed_seconds'], last_elapsed_seconds=last['elapsed_seconds'],
                interval_seconds=seconds, cycles=last['cycles'] - first['cycles'],
                follower={k: last['follower'][k] - first['follower'][k] for k in COUNTERS}, nodes=nodes)


def summarize(report, minutes):
    return summarize_rows(*verified_rows(report), minutes)


def summarize_rows(verified, rows, minutes):
    """Compute both windows from the same validated journal prefix."""
    cutoff = centiseconds(rows[-1]) - minutes * 6000 if rows else 0
    recent = [row for row in rows if centiseconds(row) >= cutoff]
    fields = ('state', 'observed_utc', 'requested_hours', 'completed_hours', 'samples',
              'continuous_seconds', 'cycles', 'height', 'max_gap_seconds', 'checkpoint_24h_verified')
    result = {key: verified[key] for key in fields if key in verified}
    result.update(requested_minutes=float(minutes), full=window(rows), recent=window(recent))
    return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('report', type=Path)
    parser.add_argument('--minutes', default='10')
    args = parser.parse_args()
    try:
        minutes = Decimal(args.minutes)
        check(minutes.is_finite() and 0 < minutes <= sys.maxsize and minutes * 6000 >= 1,
              'invalid interval')
        print(json.dumps(summarize(args.report, minutes), indent=2, allow_nan=False))
    except (ValueError, OSError, KeyError, IndexError, TypeError, ArithmeticError, AttributeError):
        raise SystemExit('Unable to verify a consistent stability window.')
