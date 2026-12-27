# Inspect separate stability attempts

Run on the Linux host as the supervisor's user, with the same Python 3.11+
interpreter and access to its process metadata. Always supply the original
report path, even when the report has yet to be written.

```sh
python3 -B lab/soak-attempts.py /path/to/soak-72h.json
```

The observer reads the original report family and numbered siblings such as
`soak-72h-r2.json` and `soak-72h-r3.json`. Discovery includes status files,
sample journals and 24-hour checkpoints. Use a trusted directory of regular
files. Keep numbered attempts contiguous from 1, with the same requested
duration. Each attempt needs a separate status and journal.

Each row in `attempts` comes from an independent [continuity check](SOAK-CONTINUITY.md).
The observer compares UTC intervals in attempt order, including startup and
shutdown times when available in the final reports. An interrupted attempt's
last recorded observation only bounds the sampled interval. The actual stop
time may be unknown.

| Top-level field | Meaning |
| --- | --- |
| `state` | Overall observation. Exit code 0 requires `running` or `pass`. |
| `active_attempt`, `live` | Only the latest uniquely verified live run qualifies. |
| `completed_attempt` | Latest attempt with a verified terminal report, if selected. |
| `recorded_seconds` | The selected attempt's own monotonic sample duration. Zero if no attempt qualifies. |
| `completed_hours` | Only a verified terminal 24- or 72-hour run earns hours. Short runs earn zero. |

For example, when attempt 1 has stopped after 114 minutes and attempt 2 has
recorded 120 seconds, the live duration is 120 seconds. There is no cumulative
duration or credit for the gap.

Missing numbers produce `missing`. Intersecting or reversed intervals produce
`overlap`. Mixed targets or a prior unresolved supervisor produce `ambiguous`.
A file change during observation can produce `changed_during_read`. An invalid
journal, unsafe path or incomplete set can produce `inconclusive`. Inspect
individual rows and retry a concurrent read. No result authorizes a restart.
This observer cannot detect a separate supervisor outside the named family.
It never starts, stops or repairs a run and omits process IDs and local paths.

## Capture one consistent observation

```sh
python3 -B lab/soak-attempts.py /path/to/soak-72h.json --snapshot
```

Use this form when archiving a progress report. The selected attempt's
`continuity` and `window` fields share one verified journal prefix. The
[window](SOAK-WINDOW.md) includes all samples from that attempt and a
ten-minute view ending at the latest committed sample. Resource deltas
start at the first sample in each window. Elapsed time starts at launch.

Only `running` and `pass` include the two fields. A change to the report
family during the read invalidates the observation. Retry the read if this
happens. A saved snapshot describes the capture time. To check whether a
run is still live, query the original report family again.

## Verify the first day

A long run saves its first sample at or beyond 86,400 seconds as a
separate checkpoint. To replay the archived first day
on any machine with Python 3.11+, run this command from the repository root.

```sh
python3 -B lab/soak-day.py verify evidence/v0.12-dev.24
```

The verifier checks the sample digest, strict sequence, elapsed time,
UTC clock, block transitions, recovery and resource counters. It requires
at least 144 cycles, no duplicate downloads and no follower failure.
It recomputes the entire summary from the samples. The archive records a
past observation. Verifying it does not establish that a process is live
now or that the remaining 48 hours of a 72-hour run succeeded.

To export a new checkpoint, first check the report family with
`--snapshot` as above. Select the **specific** verified attempt and use
a fresh destination. The following example uses the second attempt.

```sh
mkdir -m 700 day-check
python3 -B lab/soak-day.py export /path/to/soak-72h-r2.json day-check
python3 -B lab/soak-day.py verify day-check
```

The exporter checks the live supervisor or completed report, verifies
the checkpoint against the original journal and reads the prefix again
to detect a change. It writes only the samples through that checkpoint
and removes the local process ID. Keep both files and their checksums.
A changed or unavailable run cannot be exported as a successful day.

The last sample contains cumulative follower counts. The resource window
reports differences from the first sample, which follows the initial
outage and catch-up. In this run the cumulative count was 144 and the
window contained 143 additional cycles. See [sampling windows](SOAK-WINDOW.md)
for the units and scope of the counters.

## Compare two snapshots before the first day

Use this check for an ongoing exercise with the original single-block
recovery schedule. The previous directory must contain a trusted snapshot
of the same attempt with its redacted sample journal. This example replays
two saved observations offline from the repository root.

```sh
python3 -B lab/soak-prefix.py verify evidence/v0.12-dev.31 evidence/v0.12-dev.32
```

To capture a later prefix of that same run on its host, pass the original
family report and a new destination. Export reads the live supervisor
and checks the journal and status again before creating the directory.
If the sample changes during capture, retry with a stable observation.

```sh
python3 -B lab/soak-prefix.py export evidence/v0.12-dev.32 next-snapshot \
  --report /path/to/soak-72h.json
python3 -B lab/soak-prefix.py verify evidence/v0.12-dev.32 next-snapshot
```

The previous samples must be an exact byte prefix after removing process
IDs. Both snapshots must match their sample clocks, history, counters and
resource windows. The change interval starts at the last old observation.
The final height can advance before the current poll reports a download.
The observer preserves this difference and rejects duplicate transfers.
Offline replay checks the archived observation only. It cannot confirm a
currently running process. Use the checkpoint exporter at 24 hours.

## Replay a stopped run after its first day

The second 72-hour attempt stopped after the first-day checkpoint. The
archive contains the remaining 245
samples with local process identifiers removed, the stopped supervisor
observation, the attempt history and a summary. Run this from the repository
root with Python 3. No live processes are needed.

```sh
python3 -B lab/soak-interruption.py verify evidence/v0.12-dev.24 evidence/v0.12-dev.31
```

Replay checks both sample digests, the day-one observation against its
sample, and every transition across the boundary. It recomputes clock
offsets, the final counters and resource window. An interrupted run keeps
its verified first day but earns no 72-hour completion. A later attempt
starts from zero, even when the same binaries are used.

## Test the observer

The following tests use temporary copies of archived samples and simulated
supervisor results. They contribute no real-time stability evidence.

```sh
node --test --test-isolation=none --test-reporter=spec test/soak-attempts.test.mjs test/soak-interruption.test.mjs test/soak-prefix.test.mjs
```
