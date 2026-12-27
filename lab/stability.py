"""Measure real-time recovery on three isolated VMs. Never join interrupted runs."""
import argparse
import json
import signal
import os
from pathlib import Path
import sys
import time
sys.dont_write_bytecode = True
from cluster import Cluster, require, same, save, utc

MODULES = ['core/test-core.mjs', 'core/keypath.mjs', 'core/bitcoin-rules.mjs', 'core/relay-cli.mjs',
           'core/private-relay.mjs', 'core/relay-transport.mjs', 'core/recovery-relay.mjs']


def run(args):
    progress = args.report.with_suffix('.status.json')
    records = args.report.with_suffix('.samples.jsonl')
    require(not any(path.exists() for path in (progress, records, args.report, args.report.with_suffix('.24h.json'))),
            'choose a new run path')
    records.touch(mode=0o600, exist_ok=False)
    save(progress, dict(status='starting', pid=os.getpid(), observed_utc=utc(), hours=args.hours))
    with Cluster(args.tools, args.binary, 'lab/stability-guest.mjs', MODULES, args.report) as lab:
        a, b, c = map(lab.boot, 'ABC')
        initial, receiver, follower = map(lab.ready, (a, b, c))
        same(initial, receiver)
        same(initial, follower)
        first = a.act('mine')
        require(first['height'] == 1, 'bad first block')
        for vm in (b, c):
            row = vm.act('pull')
            same(first, row)
            require(row['sync']['accepted'] == row['sync']['received'] == 1, 'duplicate initial download')
        same(first, c.act('halt'))
        paid = a.act('pay ' + receiver['recipient'])
        require(paid['height'] == 102 and paid['feeSats'] == 2 * paid['vsize'], 'unconfirmed payment')
        live = b.act('pull')
        same(paid, live)
        require([s['ok'] for s in live['sync']['sources']] == [True, False], 'wrong failure attribution')
        c = lab.boot('C')
        same(first, lab.ready(c, restored=True))
        returned = c.act('rejoin')
        same(paid, returned)
        sync = returned['sync']
        require(all(row['ok'] for row in sync['sources']), 'rejoin failed')
        require(sync['accepted'] == sync['received'] == 101 and sync['duplicate'] == 0, 'redundant transfer')
        require(sync['bytes'] < 127840, 'no improvement over archived two-source transfer')
        machines = (a, b, c)
        digests = set()
        for vm in machines:
            checked = vm.act('verify')
            same(paid, checked)
            require(checked['txid'] == paid['txid'], 'wrong payment')
            digests.add(checked['utxoHash'])
        require(len(digests) == 1, 'different UTXO sets')
        c.act('watch ' + ('10000' if args.hours else '1000'))
        begin, wall, last = time.monotonic(), time.time(), time.monotonic()
        start_utc = utc()
        cycles = samples = 0
        target = paid
        elapsed, longest = 0, 0
        next_cycle = 0
        while True:
            if elapsed >= next_cycle:
                before = c.act('sample')['totals']['outages']
                for vm in (a, b):
                    vm.act('pause')
                same(target, c.act('outage ' + str(before + 1)))
                target = a.act('mine')
                a.act('resume')
                b.act('resume')
                same(target, b.act('pull'))
                # Force C to fetch from the alternate source at least once.
                if cycles % 2 == 0:
                    a.act('pause')
                same(target, c.act('caught ' + str(target['height'])))
                if cycles % 2 == 0:
                    a.act('resume')
                cycles += 1
                next_cycle += 600 if args.hours else 0
            rows = [vm.act('sample') for vm in machines]
            for row in rows:
                same(target, row)
                require(not row['totals']['failed'], 'background poll failed')
            samples += 1
            now = time.monotonic()
            elapsed = now - begin
            longest = max(longest, now - last)
            last = now
            require(longest <= 150 and abs(time.time() - wall - elapsed) <= 15, 'interrupted clock or sampling')
            snapshot = dict(started_utc=start_utc, observed_utc=utc(), pid=os.getpid(), hours=args.hours,
                            elapsed_seconds=round(elapsed, 2), longest_gap_seconds=round(longest, 2),
                            cycles=cycles, samples=samples, height=target['height'], tip=target['tip'],
                            resources=[row['resources'] for row in rows], follower=rows[-1]['totals'])
            lab.events.append(dict(event='measurement', **snapshot))
            with records.open('a') as journal:
                journal.write(json.dumps(snapshot, separators=(',', ':')) + '\n')
                journal.flush()
                os.fsync(journal.fileno())
            save(progress, dict(status='running', **snapshot))
            if args.hours and elapsed >= 86400 and not args.report.with_suffix('.24h.json').exists():
                save(args.report.with_suffix('.24h.json'), dict(status='24h sample', **snapshot))
            if (args.hours and elapsed >= 3600*args.hours) or (not args.hours and cycles >= 3):
                break
            if args.hours:
                time.sleep(max(0, 60 - (time.monotonic() - begin) % 60))
        audits = [vm.act('audit') for vm in machines]
        for row in audits:
            same(target, row)
        require(len({x['utxoHash'] for x in audits}) == 1, 'different final UTXO sets')
        for vm in reversed(machines):
            same(target, vm.act('halt'))
    save(progress, dict(status='pass', **snapshot))
    print('PASS', args.report, flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('tools', type=Path)
    parser.add_argument('binary', type=Path)
    parser.add_argument('report', type=Path)
    parser.add_argument('--hours', type=int, choices=(0, 24, 72), default=0)
    args = parser.parse_args()
    def interrupt(signum, frame):
        raise InterruptedError('stability run interrupted')
    signal.signal(signal.SIGTERM, interrupt)
    signal.signal(signal.SIGHUP, interrupt)
    try:
        run(args)
    except BaseException:
        progress = args.report.with_suffix('.status.json')
        if progress.is_file():
            last = json.loads(progress.read_text())
            if last.get('pid') == os.getpid() and last['status'] in ('starting','running'):
                save(progress, dict(last, status='interrupted', ended_utc=utc()))
        raise
