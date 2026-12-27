# Check stability exercise continuity

Use the report's base JSON path, even before that file exists. Run on the
Linux host as the supervisor's user, with the same Python interpreter
(3.11 or later) and permission to read its process metadata.

```sh
python3 -B lab/soak-continuity.py /path/to/run.json
```

The command only reads files and clocks. It never signals a process, repairs
a journal or starts an exercise. It prints a single JSON object. Exit code
zero means either a fresh running observation or a verified final report.
All other observations exit with code one.

| State | Interpretation |
| --- | --- |
| `running` | The committed sample is fresh and both Linux process checks matched. |
| `starting` | Initialization is still pending. There is no sampled duration yet. |
| `pass` | The archived final checks succeeded. The exercise has ended. |
| `suspended`, `blocked`, `not_running` | The supervisor was stopped, outside normal running or sleeping states, missing or a zombie. A blocked state can be transient. |
| `stale`, `interrupted` | Freshness failed or the supervisor recorded an interruption. |
| `sample_gap`, `clock_gap` | Sample spacing or clock consistency failed. |
| `changed_during_read`, `inconclusive`, `unverified` | Retry a concurrent update. Check file integrity, process visibility and interpreter or script identity before relying on the result. |

Only `running` sets `live` to true. The observer checks the same supervisor
start tick before and after journal verification. It compares Linux boot-time
process age with the run baseline, checks the executable and owner, and
requires a byte-identical copy of `stability.py` with the expected positional
report path and hours. It accepts the lab's optional Python flags `-B` and
`-u`, and a trailing `--hours` option. Restricted access to the executable or
working directory can make a live exercise inconclusive.

[The window reader](SOAK-WINDOW.md) verifies the committed sample prefix,
resource counters and applicable final checks. The continuity check compares
every adjacent pair of UTC and monotonic timestamps, including the initial
interval from the run baseline. It flags non-increasing UTC, a wall gap above
150.01 seconds, or interval drift above 15.01 seconds. The extra hundredth
allows for the recorded clock precision. Samples older than 150 seconds are
stale. The startup allowance is 600 seconds. A future observation cannot
qualify as live.

`recorded_seconds` ends at the latest committed sample. It excludes the time
since that sample. Only a verified final report can earn `completed_hours`.
A short exercise earns zero. The checks can reveal gaps and a currently
stopped process. They cannot establish uninterrupted uptime between samples,
detect every short pause or authenticate a compromised host. Keep separate
runs separate.

```sh
node --test --test-isolation=none --test-reporter=spec test/soak-continuity.test.mjs
```

The tests use temporary copies of the short archived run and simulated Linux
process metadata. They never operate on the live supervisor.
