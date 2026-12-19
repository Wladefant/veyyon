# Session sync benchmark • Refs #1441

## Frozen Loop Card, 2026-12-19

The dashboard should pick up an appended user or tool entry without reading an entire
conversation for billing state. Assistant replies must still inherit the latest service
tier, including a reset. Full imports should retain the projected rows without keeping
every decoded payload alive.

Compare origin/main c8f90755e054834456db6938d76982ef5d983f40 to this branch on the
same Windows host with Bun 1.4.4. The unchanged parser took 695.61, 877.03, 918.11,
655.88 and 799.22 ms after two warmups to read the last 241 bytes of an 83,014,359
byte local session. Each read returned one user row at EOF. Never publish its contents.

Run session-sync.bench.ts offline in separate processes. Replay the checked-in demo
messages with repository source as tool output at 16 MiB. Measure serial sync through
SQLite and dashboard queries after a user append, parse user and assistant tails,
and measure a full import and a short-session control. Confirm the user-tail result on
the read-only local session. Warm twice, alternate base/head then head/base for ten
pairs including the first three pilot pairs. Record elapsed ms, process peak RSS in
KiB and output parity. Negative head minus base is better. Report paired ranges and
the distribution-free median interval from order statistics 2 and 9 (97.85% coverage
under independent continuous pairs). Shared host load and filesystem cache can vary.

Keep only with at least 10× lower median elapsed time on a real incremental path,
lower median peak RSS at scale, identical results and green focused checks. Report
all arms and any failures. Stop after ten pairs or ten minutes of measurement.
No model calls, network requests or writes to the original profile.

## Second Loop Card, 2026-12-19

Drop the 1 MiB batch size. The first ten pairs showed 122.5207 → 303.4986 ms
for a full import despite lower peak memory. Reduce asynchronous read round
trips by using a 16 MiB window capped by the requested range and pass a
Uint8Array view to the shared walker. Keep the same source, harness, controls,
ten-pair stop rule and thresholds above. Also require no clear slowdown on
the full import (the lower endpoint of the paired interval must be ≤ 0).
Report both experiments.

## Reproduce from a checkout of the PR

Use PowerShell at the repository root with Bun 1.4.4. The baseline uses the same
dependencies and harness with the stats sources extracted from the pinned commit.
The benchmark runs offline after dependencies are installed. Each child creates
an isolated session directory. The dashboard arm seeds SQLite with the full
history before timing serial sync and all-time dashboard queries. Between samples
it removes the appended user row and restores the offset outside the timer.

```powershell
$base = 'c8f90755e054834456db6938d76982ef5d983f40'
bun install --frozen-lockfile --ignore-scripts
New-Item -ItemType Directory -Force node_modules/bench1441/base/apps/stats/test | Out-Null
git archive --format=tar -o node_modules/bench1441/base.tar $base apps/stats/src
tar -xf node_modules/bench1441/base.tar -C node_modules/bench1441/base
Copy-Item apps/stats/test/session-sync.bench.ts node_modules/bench1441/base/apps/stats/test/
$env:USERPROFILE="$PWD/node_modules/isolated-home"
$env:HOME=$env:USERPROFILE
$env:VEYYON_CONFIG_DIR=$null
$env:VEYYON_CODING_AGENT_DIR=$null
$env:VEYYON_PROFILE=$null
$env:XDG_DATA_HOME=$null
$env:XDG_CACHE_HOME=$null
$env:XDG_STATE_HOME=$null
bun apps/stats/test/session-sync.bench.ts
```

By default this runs all public workloads. The optional private replay sets
`AUDIT_SOURCE` to an existing read-only transcript before launch. Its size, last
user offset and row count are assertions for this specific capture. The private
input is excluded from the repository. No session text is printed.

RSS is the process high-water mark including setup, warmup and output checks.
The incremental process covers short, user and assistant parses together.
The dashboard process includes the initial import. The full import and private
replay each have a separate process. Compare each group only to its counterpart.
The timings exclude setup and digest computation. Each pair must agree on the
digest of the returned rows with the temporary session path normalized, or the
dashboard counts, overall statistics and offset for the SQLite case.
