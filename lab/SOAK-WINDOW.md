# Read a stability sampling window

Run from the project root with Python 3.11 or later.

```sh
python3 -B lab/soak-window.py /path/to/run.json --minutes 10
```

Supply the base report path, even while the final JSON is still pending. The
reader uses `soak-status.py` to verify that run's committed samples, status and
applicable checkpoints. It reads the committed prefix before and after
verification. If the status or that prefix changes, retry the read. An append
beyond the committed count is ignored while the report is unfinished. No
supervisor or VM is started, stopped or signaled.

- `continuous_seconds` is the recorded elapsed time from run start. Only the
  status verifier awards `completed_hours` after the terminal checks. A stale
  or interrupted series describes historical observations. Durations from
  separate runs cannot be added for credit.
- `full` compares the first and last committed measurements. The initial time
  before the first measurement has no resource baseline. `recent` selects
  samples at or after the last measurement minus the requested minutes
  (default 10, decimal values supported). It ends at the last sample, even
  when that sample is old.
- `interval_seconds` is the difference of recorded monotonic endpoints at
  centisecond precision. Neither interval is padded to its requested length.
  No observations yield null windows. One observation gives a zero interval
  and null rates.
- Node totals combine the daemon and relay. `processes` separates them.
  RSS peaks use simultaneous samples and may miss brief peaks. RSS deltas and
  disk growth may be negative. CPU ticks are guest kernel accounting units.
  Read and write bytes come from process I/O counters. RX and TX count all
  guest interface traffic. Rates use actual interval seconds and are rounded
  to three decimal places.
- Window `cycles` counts additional completed recovery cycles. `follower`
  shows changes in C's polling counters. An outage counts a poll with no
  available source. Multiple such polls can occur in one cycle. Duplicate
  blocks and application bytes are separate from interface traffic.

Run the fixture checks with
`node --test --test-isolation=none --test-reporter=spec test/soak-window.test.mjs`.
They use temporary copies of the archived short exercise.

## Compare recovery and baseline intervals

Run these commands from the repository root. They read archived files only.
The third command analyzes an earlier run independently.

```sh
python3 -B lab/soak-load.py evidence/v0.12-dev.33
python3 -B lab/soak-load.py evidence/v0.12-dev.33 --verify evidence/v0.12-dev.33/load.json
python3 -B lab/soak-load.py --day evidence/v0.12-dev.24
```

The reader validates the snapshot or first-day checkpoint before comparing
adjacent observations. Each interval belongs to exactly one group.

- Recovery includes intervals where the outage or cycle counter changes
  or the download count trails the cycle count at either endpoint.
  If the next sample reports the download, both intervals count.
- Baseline covers the remaining observations, including regular polling.
  The first sample supplies the starting counters. No load is assigned
  before it. The report lists the end sample of each recovery interval.

For each guest, the tool adds the measured changes in network bytes, CPU
ticks and disk use within each group. It divides the totals by the group's
actual seconds. RSS is the largest simultaneous daemon and relay reading
at either endpoint. Adjacent groups can share a peak reading. Rates and
peaks are null when a group has no observations.

These are whole sampling intervals. They include unrelated guest activity
and cannot measure the exact duration or incremental cost of a reconnection.
The output binds the measurements to the sample file's SHA-256 digest.
Check the release manifest before relying on a downloaded report.

## Reconcile download counters

Each cycle mines one block after the initial sync to height 102. The
guest checks the current height over RPC. Its background poll publishes
download counters when the round finishes. These two observations can
land in adjacent samples even though A, B and C already agree on the tip.

```sh
python3 -B lab/soak-load.py evidence/v0.12-dev.34 --downloads
python3 -B lab/soak-load.py evidence/v0.12-dev.34 --downloads --require-accounted \
  --verify evidence/v0.12-dev.34/downloads.json
python3 -B lab/soak-load.py --day evidence/v0.12-dev.24 --downloads
```

For this single-block exercise, match each height increase to the first
sample showing its corresponding download count. The first sample counts
toward these run totals. The separate load profile measures intervals
between samples and excludes transfers before the first sample.

- `same_sample` counts height changes already reflected in that sample's
  download total. Each entry in `delayed` records the first sample with
  the new height and the first with the updated counter. The time between
  readings measures sampling cadence. Actual transfer latency is unknown.
- `outstanding` identifies a height whose download count has yet to appear.
  With `--require-accounted`, a valid snapshot in this state exits 3.
  Capture a later snapshot to check it again. Validation errors exit 1
  and argument errors exit 2. A complete match exits 0.

The reader checks the original journal and associated summaries first.
It neither starts another exercise nor advances any stability checkpoint.

## Check follower polls

A stable tip alone cannot tell whether C still contacts A and B. Use the
follower's round and outage counters to check every adjacent sample pair.
A round succeeds when at least one source supplies a valid response, even
if the response contains no new block.

```sh
python3 -B lab/soak-load.py evidence/v0.12-dev.35 --polls
python3 -B lab/soak-load.py evidence/v0.12-dev.35 --polls --require-progress \
  --verify evidence/v0.12-dev.35/polls.json
python3 -B lab/soak-load.py evidence/v0.12-dev.24 --day --polls
```

The first reading supplies the starting counters. Subtract the increase
in outages from the increase in completed rounds for each interval.
The minimum and maximum describe successful rounds per interval. A gap
can appear even when the clock checks pass.

- `no_completion` means no poll finished between the readings.
- `no_success` means polls finished but every source failed in each one.

The report merges adjacent intervals of the same kind. The span measures
time between observations. It cannot pinpoint the start or end of an
outage. A short interruption may fall between successful polls within a
single interval. Use `--require-progress` to exit 4 on either kind of gap.
The default report lists gaps without failing. A counter reset or a
transfer with no completed round fails validation.

Baseline bytes count the relay response bodies in the baseline intervals
defined above. They exclude TLS, HTTP headers and requests. For total
guest network use, consult the RX and TX counters in `load.json`.
