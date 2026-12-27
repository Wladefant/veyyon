# Evals Reference

`@veyyon/evals` runs evaluations, offline benchmarks, and telemetry measurements across models, harness adapters, and execution backends in this repository. It contains evaluation suites, harness adapters for agent CLIs, execution backends for containerized and in-process isolation, offline benchmarks, transcript analysis tools, a run store, a REST and Server-Sent Events API server, and a web dashboard.

## Entrypoint and Flag Grammar

The primary CLI entrypoint is `bun evals.ts`, mapped to the binary name `evals`.

### Operational Modes

- `evals --list`: Prints the loaded suites, backends, and harnesses.
- `evals --list --suite <ids>`: Lists discovered task identifiers for each named suite.
- `evals --suite <ids> --model <ids>`: Executes evaluation suites across the selected axes.
- `evals --resume --run-id <id>`: Resumes an interrupted run from its journal.
- `evals --dry-run`: Validates preflight requirements, parses paths and axes, prints the execution plan, and exits without executing trials.
- `evals bench`: Lists the benches. `evals bench <id> [args...]` runs one, forwarding the remaining arguments to it.
- `evals measure`: Lists the measurements. `evals measure <id> [args...]` runs one, forwarding the remaining arguments to it.
- `evals tool`: Lists the tools. `evals tool <id> [args...]` runs one, forwarding the remaining arguments to it.
- `evals serve`: Starts the manager server (REST + SSE API, dashboard, run launcher) on port 4700.

### Flag Grammar

`bench`, `measure`, `tool`, and `serve` are the only positional arguments the entrypoint reads, and each must come first. Every other input is named by a flag starting with `--`. Any other positional argument is a usage error. Flags accept `--flag value` and `--flag=value` syntax.

Boolean flags take no value; passing a value causes an error:
- `--dry-run`: Print the run plan and preflight checks without executing trials.
- `--list`: List registered members or suite task identifiers.
- `--resume`: Resume an existing run from its journal file.
- `--help`: Print CLI usage instructions.

Value flags require a non-empty string argument:
- `--suite <name,name>`: Evaluation suite identifiers. Required to run trials.
- `--harness <a,b>`: Harness adapter identifiers. Defaults to `veyyon`.
- `--config <path,path>`: Configuration overlay file paths. Each path defines one variant.
- `--prompts <path,path>`: Prompt overlay file paths. Each path defines one variant.
- `--model <id,id>`: Target model identifiers. Required to run trials.
- `--tasks <ids|path>`: Comma-separated task identifiers, or a task-list file (`.txt`, `.jsonl`, `.list`, `.tasks`, or containing a path separator). Prefix an entry with `<suite>=` to scope it to one suite.
- `--limit <n>`: Run only the first n selected tasks (integer, n >= 1). Applied after selection, so a dropped task is never described.
- `--repeats <n>`: Trial repetitions per matrix cell (integer, n >= 1, default 1).
- `--attempts <n>`: Maximum attempts per trial on unhandled execution failures (integer, 1 to 5, default 2).
- `--jobs <n>`: Concurrent trials in flight (integer, n >= 1, default 1).
- `--runs-dir <path>`: Output directory for run artifacts and journals (default `tests/evals/runs`).
- `--work-dir <path>`: Working directory passed to the execution backend (default current working directory).
- `--dataset-dir <path>`: Path overriding a suite dataset directory (single-suite runs only).
- `--run-id <name>`: Identifier for the run directory and journal. It must be a single path segment.
- `--trial-timeout <sec>`: Seconds overriding each task time budget (integer, at least 1).
- `--agent-timeout <sec>`: Seconds bounding agent execution alone (integer, at least 1).
- `--timeout-multiplier <x>`: Positive multiplier scaling whichever budget applies.

Harness-declared flags:
Harness adapters declare additional flags via `HarnessAdapter.flags`. The entrypoint accepts these flags as `--<flag> <value>` and passes them to the matching adapter options bag. Examples include `--auth-db <path>`, `--vey-binary <path>`, `--omp-binary <path>`, `--factory-binary <path>`, and `--factory-auth <key>`.

Package scripts in `package.json`:
- `bun run evals`: Runs `bun evals.ts`.
- `bun run list`: Runs `bun evals.ts --list`.
- `bun run bench`: Runs `bun evals.ts bench`.
- `bun run measure`: Runs `bun evals.ts measure`.
- `bun run serve`: Runs `bun evals.ts serve` on port 4700.
- `bun run dev`: Runs `bun --hot evals.ts serve`.
- `bun run tool`: Runs `bun evals.ts tool`.
- `bun run test`: Runs unit test suites via Bun test runner.
- `bun run test:py`: Runs Python container agent test suites via unittest.

## Member Kinds

The member kinds declared in `engine/members/discovery.ts` (`MEMBER_KINDS`) are:

| Kind | Directory | Noun | Shape |
|---|---|---|---|
| `suite` | `suites` | `suite` | `descriptor` |
| `harness` | `harnesses` | `harness` | `descriptor` |
| `backend` | `backends` | `backend` | `descriptor` |
| `bench` | `benches` | `bench` | `program` |
| `measurement` | `measurements` | `measurement` | `program` |
| `tool` | `tools` | `tool` | `program` |

Naming rules:
- Single-file members live at `<dir>/<id>.ts` (excluding `.d.ts` files). Multi-file members live at `<dir>/<id>/main.ts`.
- A leading underscore (`_`) or dot (`.`) marks a helper file or directory that is excluded from discovery.
- Descriptor members default-export their descriptor object. The descriptor `id` property must match the file or directory name.
- Program members execute for side effects and output reports; they have no default export.
- Descriptor members are loaded at import time in `engine/members/loaded.ts`, and program members are discovered on demand via `findMembers`. Adding a member requires no registration function call, registry edit, or barrel re-export.

## Adding a Member

### Adding a Suite

1. Create `suites/<id>.ts` (or `suites/<id>/main.ts`) default-exporting an object that implements `EvalSuite`. Set `id` to `<id>`, specify `version`, `displayName`, `description`, and `backend`, and implement `discoverTasks`, `describeTask`, `provenance`, `scoreTrial`, and `preflight`.
2. Run `bun evals.ts --suite <id> --model <model-id> --dry-run`.

### Adding a Harness

1. Create `harnesses/<id>.ts` (or `harnesses/<id>/main.ts`) default-exporting an object that implements `HarnessAdapter`. Set `id` to `<id>`, specify `displayName`, `description`, `defaultModel`, `capabilities`, `flags`, and `backends`, and implement `preflight` and `stageAssets`.
2. Run `bun evals.ts --suite <suite-id> --harness <id> --model <model-id> --dry-run`.

### Adding a Backend

1. Create `backends/<id>.ts` (or `backends/<id>/main.ts`) default-exporting an object that implements `ExecutionBackend`. Set `id` to `<id>`, and implement `preflight`, `prepare`, `runTrial`, and `cleanup`.
2. Run `bun evals.ts --suite <suite-id> --model <model-id> --dry-run`.

### Adding a Bench

1. Create `benches/<id>.ts`, or `benches/<id>/main.ts` when it needs more than one file, as a script that runs its workload under `import.meta.main`. A bench is a program member: it has no default export.
2. Run `bun evals.ts bench <id>`.

### Adding a Measurement

1. Create `measurements/<id>.ts`, or `measurements/<id>/main.ts` when it needs more than one file, as a script that runs its workload under `import.meta.main`. A measurement is a program member: it has no default export.
2. Run `bun evals.ts measure <id>`.

### Adding a Tool

1. Create `tools/<id>.ts`, or `tools/<id>/main.ts` when it needs more than one file, as a script that runs its workload under `import.meta.main`. A tool is a program member: it has no default export.
2. Run `bun evals.ts tool <id>`.

## Arms

Arms are cross-suite configuration overlays in `arms/`. Each arm modifies a single variable relative to default configuration, isolating the cause of performance deltas.

An arm is selected as `--config arms/<name>.yml`. Each `--config` path is one variant, so `--config arms/a.yml,arms/b.yml` runs both arms over the same task and model matrix.

Arm files and companion overlays:
- `<name>.yml`: Configuration settings overlay modifying feature flags and runtime settings (e.g. `argot.enabled`, `defaultEffort`, context thresholds).
- `<name>.sections.yml`: System prompt section body text overrides. Keys map to recognized section identifiers: `conventions`, `role`, `runtime`, `toolPolicy`, `executionWorkflow`, `deliveryContract`.
- `<name>.statements.yml`: System prompt statement overrides or ablations. Keys map to statement identifiers. Setting a value to `null` ablates the statement; setting a string replaces its text.
- `<name>.prompts.yml`: Prompt registry overrides for tool descriptions, agent prompts, or agent directives.
- `<name>.rule.md`: Behavioral rule file mounted into agent context.

The arm digest covers all associated files (`.yml`, `.sections.yml`, `.statements.yml`, `.prompts.yml`, `.rule.md`). Two arms sharing identical YAML settings but differing companion files are distinct and do not collide.

## Run Output

Finished runs write structured output under `<runs-dir>/<run-id>/`:

```
runs/<run-id>/
├── run.json                                  # EvalRunRecord written when the run finishes
├── trials.jsonl                              # Append-only journal of settled trials
├── skill-experiment.json                     # Skill experiment summary (skill experiment runs only)
├── report.md                                 # Suite Markdown report (DeepSWE and kit suites)
├── summary.json                              # Kit suite JSON summary (browser, miniwob)
├── results.json                              # DeepSWE reaggregated run provenance and trial results
├── <variant>/<task>/repeat-<n>/              # Per-trial outputs (in-process and local-cli backends)
├── assets/                                   # Pier staged binary, auth DB, and arm/program assets
├── configs/                                  # Pier job configs (<run>__<variant>__<task>__r<n>.yaml)
├── jobs/<run>__<variant>__<task>__r<n>/      # Pier per-trial execution artifacts
├── _assets/                                  # Harbor staged container programs
└── <run>__<variant>__<task>__r<n>_<ms>/      # Harbor per-trial job directories
```

Top-level files and directories:
- `run.json`: Serialized `EvalRunRecord` written by `engine/run/output.ts` when a run finishes.
- `trials.jsonl`: Append-only execution journal recording `RUN_JOURNAL_KIND`, `RUN_JOURNAL_VERSION`, the plan digest, and settled trial records.
- `skill-experiment.json`: Paired skill-arm summary (`SKILL_EXPERIMENT_REPORT_FILE` in `engine/skills/report.ts`) written by `engine/run/output.ts` for skill experiment runs.
- `report.md`: Suite Markdown summary report (when the suite implements `writeRunReport`):
  - DeepSWE (`suites/deep-swe/aggregate/report-render.ts`) renders per-arm totals, pass rates with Wilson 95% confidence intervals, reference cost tables, prompt cache invalidations, per-task breakdowns, and paired sign test comparisons.
  - Kit suites (`browser`, `miniwob`, via `engine/kit/suite.ts` and `engine/kit/report.ts`) render per-arm pass rates with Wilson 95% confidence intervals, mean partial credit, errors, timeouts, token/turn/wall-second totals, capability and difficulty breakdowns, passes-within turn/token/second budget curves, and paired sign test comparisons against the first arm.
- `summary.json`: Structured `KitRunSummary` JSON written beside `report.md` by kit suites (`engine/kit/report.ts`).
- `results.json`: DeepSWE reaggregated summary JSON containing run provenance (`model`, `binarySha`, `arms`, `tasks`, `repeats`, etc.) and its `results` array.
- `<variant>/<task>/repeat-<n>/`: Nested per-trial directories (`trialDirFor` in `engine/run/layout.ts`) written by the `in-process` (`typescript-edit`) and `local-cli` (`browser`, `miniwob`) backends.
- Pier backend (`backends/pier/main.ts`, `backends/pier/asset-staging.ts`):
  - `assets/`: Staged binary (`vey`), SQLite credential store (`auth-agent.db`), resolved arm configuration files (`arms/<variant>.yml`), attachment manifests (`attachments.json`), and staged container programs (`programs/<harness>/<variant>/`).
  - `configs/`: Per-trial container job configuration files named `<run>__<variant>__<task>__r<repeat>.yaml` (via `trialJobName` in `engine/run/layout.ts`).
  - `jobs/`: Per-trial execution directories named `<run>__<variant>__<task>__r<repeat>/` containing `config.json`, `result.json`, `job.log`, `lock.json`, and `<task>__<id>/` subdirectories with `trial.log`, `agent/` outputs, `verifier/` scores (`reward.json`, `ctrf.json`, `test-stdout.txt`), `artifacts/` (`model.patch`), and `egress-proxy/` logs.
- Harbor backend (`backends/harbor/main.ts`, `backends/harbor/launch-args.ts`):
  - `_assets/`: Staged container programs (`programs/<harness>/<variant>/`) under an underscore-prefixed directory so Harbor job scans skip it.
  - `<run>__<variant>__<task>__r<repeat>_<ms>/`: Per-trial job directories written directly under `<runs-dir>/<run-id>/` via `harbor run -o <runDir> --job-name <jobName>` (timestamp-suffixed `trialJobName`).

Run record data model (`engine/run/record.ts`, with trial contracts in `engine/contracts.ts`):
- `EvalRunRecord`: Represents a completed or settled suite run. Contains `id`, `suite` (`name`, `version`, optional `provenanceSha`), `variants`, `tasks`, `repeats`, `results`, `createdAt`, and optional `provenance`, `completedAt`, and `metadata`.
- `TrialResultRecord`: Represents one settled trial execution. Contains `cell` (`variant`, `suite`, `task`, `repeat`), `score` (`reward`, `partial`, `error`, `usage`, `extra`), optional `artifacts` (`logPaths`, `trialDir`, `rawOutput`, `filePaths`, `usage`, `extra`), and optional `startedAt`, `finishedAt`, and `durationMs`.
- `TrialUsage`: Token, cost, and latency metrics (`engine/contracts.ts`). Contains optional nullable `inputTokens`, `outputTokens`, `cacheTokens`, `cacheReadTokens`, `cacheWriteTokens`, `costUsd`, `durationSec`, and optional `extra`. Unmeasured fields are `null` or absent, never `0`.
- `CellSummary`: Summarizes grouped trial outcomes for a variant. Contains `variant`, `total`, `passes`, `errors`, `unscored`, `timedOut`, `scored`, `denominator`, `passRate`, `meanReward`, `meanPartial`, `totalCostUsd`, `totalInputTokens`, and `totalOutputTokens`.
- `RunVerdict`: Assessment of run completion status returned by `judgeRunOutcome`, containing `exitCode` (`0` or `1`), `settled`, `measured`, `errors`, and `failure` (`"infrastructure-errors" | "no-trial-settled" | "nothing-measured" | null`).

## Datasets and Agents

Directories holding task fixtures, agent container runtimes, and execution outputs:
- `datasets/`: Task definitions, task lists, corpora, fixture archives, and static dictionaries. Contains `datasets/deep-swe/tasks/` and `datasets/terminal-bench/tasks/` with task lists carrying `@headline` and `@biased` provenance directives; `datasets/typescript-edit/fixtures.tar.gz` holding the synthetic mutation corpus; and `datasets/dicts/*.AGENTS.dict` holding repository vocabulary dictionaries.
- `agents/`: Container agent implementations in Python and shared execution helpers.
  - `agents/pier/`: Pier backend container agents (`VeyyonAgent`, `OmpAgent`, `FactoryAgent`, `HermesAgent`).
  - `agents/harbor/`: Harbor backend container agents (`VeyyonAgent`, `ProgramAgent`).
  - `agents/common/`: Shared container program executor (`container_program.py`), session token usage readers (`session_usage.py`), model catalog bootstrap helper (`model_catalog_bootstrap.py`), and arm attachment loader (`arm_attachments.py`).

Account cache rates and cold-cache misses can be measured from session JSONL files with:

```sh
python tests/evals/agents/common/cache_rates.py --since 2026-10-01T00:00:00Z --until 2026-10-02T00:00:00Z path/to/session.jsonl
```

The report contains counts and aggregate token rates only, not transcript content. Time bounds include both endpoints.
Cache hit rate is `cacheRead / (input + cacheRead + cacheWrite)` for each total, account, model, or transport group.
A cold miss requires a preceding assistant turn in the same file and provider/model identity, with more than 30,000 cache-read tokens.
The current turn is a miss when its cache reads are below half the preceding turn's cache reads.
Compaction, `prompt_cache_invalidated`, an error or abort turn, an invalid timestamp, or a provider/model change breaks continuity.
Per-account cold miss rate is misses divided by eligible turns attributed to that account.
The preceding turn can fall before the window. Only the current turn must fall within the window.
Numeric timestamps use milliseconds since the Unix epoch.
Legacy records fall back to `message.model`. Missing account, transport, or model values become `unknown`.
Missing files fail the command.

- `assets/`: Ephemeral staging root for binary assets, credentials, and container programs created during evaluation runs.
- `runs/`: Output directory where finished evaluation runs, trial artifacts, execution journals, reports, and SQLite manager databases (`_manager/evals.sqlite`) are stored.

## Measurements

Measurement programs in `tests/evals/measurements/`:
- `measurements/prefix-composition.ts`: Reports prompt category token decomposition, cache hit rates, prefix mass distribution, and simulated cache invalidation cost impact from session transcripts.
- `measurements/online-codec-ceiling.ts`: Reports theoretical and empirical token and cost savings achievable by an append-only online dictionary codec without prefix cache invalidation.
- `measurements/retype-likelihood.ts`: Reports the empirical emission frequency of dictionary candidate strings in actual agent transcripts compared to corpus document frequency predictions.
