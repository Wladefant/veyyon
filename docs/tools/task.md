# task

> Spawn agents: one per call, or a `tasks[]` batch per call (`agent.batch`, default on). With `async.enabled=true`, spawns run in the background; otherwise the call blocks until they finish. Execution mode is per item: an item whose agent type declares `blocking: true` in its frontmatter runs inline and returns its result in the call, while non-blocking items in the same call still spawn as background jobs. No bundled agent type declares `blocking`.

## Source
- Entry: `packages/coding-agent/src/task/index.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/task.md`
- Key collaborators:
  - `packages/coding-agent/src/task/types.ts`: dynamic schema, progress/result types, output caps.
  - `packages/coding-agent/src/task/spawn-scheduler.ts`: `SpawnScheduler` inline/background/mixed scheduling, semaphore admission, `BackgroundBatch` progress snapshots, and async job registration.
  - `packages/coding-agent/src/task/spawn-run.ts`: `runSpawn` / `prepareSpawn` / `planModeAgent` / `buildResultPayload` per-spawn validation, model/plan/isolation setup, and summary rendering.
  - `packages/coding-agent/src/task/spawn-semaphore.ts`: `treeSpawnSemaphore` keeps one concurrency semaphore per session tree (budget group), shared by every spawner in that tree.
  - `packages/coding-agent/src/task/agent-settings.ts`: `resolveEnabledAgents`, `isAgentEnabled`, `resolveAgentModel`, `resolveAgentThinkingLevel`, and nested depth/budget resolution.
  - `packages/coding-agent/src/task/discovery.ts`: discover user (`~/.veyyon/subagents`), extension-package, user-scope Claude plugin, and bundled agents.
  - `packages/coding-agent/src/task/agents.ts`: bundled agent definitions and frontmatter parsing.
  - `packages/coding-agent/src/task/executor.ts`: create child sessions, run agents, collect output, hand finished sessions to the lifecycle manager.
  - `packages/coding-agent/src/task/run-monitor.ts`: per-run progress, abort and soft request-budget enforcement, usage totals, output capture, and timed wait hints for expensive child models.
  - `packages/coding-agent/src/task/provider-error-reporter.ts`: report terminal provider HTTP 429/402 lane errors to `model_routing.py record-error`.
  - `packages/coding-agent/src/registry/agent-lifecycle.ts`: idle-TTL parking and revival of finished agents.
  - `packages/coding-agent/src/registry/agent-registry.ts`: process-global agent directory (`running | idle | parked | aborted`).
  - `packages/coding-agent/src/async/job-manager.ts`: background job registration, progress, and result delivery.
  - `packages/coding-agent/src/task/parallel.ts`: `Semaphore` and `mapWithConcurrencyLimit` used for concurrency bounding (shared across the session tree via `treeSpawnSemaphore` when a budget group exists, or owned by `SpawnScheduler` otherwise).
  - `@veyyon/natives` (`natives/fs/iso`): isolation PAL: `isoResolve` / `isoStart` / `isoStop` backend resolution and fallback.
  - `packages/coding-agent/src/task/isolation-runner.ts`: `prepareIsolationContext`, `runIsolatedSubprocess`, `mergeIsolatedChanges`, and workspace retention on capture failure.
  - `packages/coding-agent/src/task/worktree.ts`: isolation mode mapping (`parseIsolationMode`) and lifecycle (`ensureIsolation`/`cleanupIsolation`), patch capture, branch merge.
  - `packages/coding-agent/src/task/output-manager.ts`: session-scoped `agent://` id allocation.
  - `packages/coding-agent/src/task/name-generator.ts`: default AdjectiveNoun agent ids.
  - `packages/coding-agent/src/internal-urls/agent-protocol.ts`: resolve `agent://<id>` to saved agent output.
  - `packages/coding-agent/src/internal-urls/history-protocol.ts`: resolve `history://<id>` to a concise transcript.
  - `packages/coding-agent/src/tools/index.ts`: tool registration and recursion-depth gating.
  - `packages/coding-agent/src/sdk.ts`: child-session router/tool wiring and per-agent `AgentOutputManager`.
  - `docs/internal/task-agent-discovery.md`: deeper discovery and precedence notes.

### Phase watchdog

The run monitor measures progress from session events, not transcript age or display refreshes. Its default no-progress limits (`PHASE_WATCHDOG_LIMITS_MS` in `packages/coding-agent/src/task/run-monitor.ts`) are 5 minutes 30 seconds during `startup` and `streaming` (the 5-minute default transport wait plus 30 seconds of `WATCHDOG_TRANSPORT_SLACK_MS`), 15 minutes during `session-initializing` and `tool-running`, and 30 minutes during `waiting-child`. Nonempty text and thinking deltas renew the clock, as do retry lifecycle changes. For `startup` and `streaming`, `resolveWatchdogPhaseLimitMs` extends the limit to match longer effective stream idle/first-event transport budgets (`providers.streamIdleTimeoutSeconds`, `providers.streamFirstEventTimeoutSeconds`, env stream timeout settings, or `model.compat.streamIdleTimeoutMs`) plus 30 seconds of slack. A first stall aborts the same session and permits one recovery only after the abort settles and the session stops streaming. A second stall ends the run with the `stalled` terminal outcome. A pending or unresolved abort never permits recovery.
### Parked-agent retention

Parked terminal agents remain registered for five minutes, then lifecycle releases the live ref while preserving the transcript for `history://`. A parked task whose recorded parent no longer exists is released on the bounded 30-second orphan recheck. An unfinished task receives a persisted `stalled` outcome before release. Parentless root sessions are not treated as orphans.

### Long waits on expensive lanes

When an expensive-model child stays inside one supported wait operation for more than five minutes, the run monitor emits one operator warning. It recommends handing the wait to a `task` or Luna child when that fits. The warning does not queue steering, interrupt the tool, or make another model request. Fast operations and cheap model families receive no warning.

## Inputs

The wire schema is shape-swapped by `agent.batch` (default on). One unit of work is the task item `{ name?, agent?, task, cwd?, isolated?, successorOf?, priority?, ownershipLease?, grants? }` (`isolated` only when `agent.isolation.mode` is not `none`):

- **Batch shape** (`agent.batch` on): `{ context, tasks: item[] }`: one agent per item, all run under the same fan-out rules; there is no top-level agent field. `context` is **required** shared background rendered into every spawned agent's system prompt (`CONTEXT` section); `agent` and `isolated` are per item, so one call may mix agent types.
- **Flat shape** (`agent.batch` off): `{ ...item }`: exactly one spawn per call. Shared background goes into a `local://` file (e.g. `local://ctx.md`) that each spawn's `task` references; agents share the parent's `local://` root.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `context` | `string` | Yes (batch) | Shared background prepended to every spawn of the call via the agent system prompt. Rejected when `agent.batch` is off. |
| `tasks` | `array` | Yes (batch) | One task item per agent. Provided names must be unique within the call (case-insensitive). Rejected when `agent.batch` is off. |
| `name` | `string` | No | Stable agent name, becomes the registry/IRC id. Defaults to a generated AdjectiveNoun name. Uniquified per session by `AgentOutputManager`. Item field in batch shape, top-level in flat shape. |
| `agent` | `string` | No | Agent type to run this item (e.g. `scout`). Defaults to the spawn policy's default agent (`deep` under an unrestricted `spawns: "*"`, otherwise the first name the parent's `spawns` list allows); items in one batch call may use different agent types. Item field in batch shape, top-level in flat shape. |
| `task` | `string` | Yes | The work, complete, self-contained instructions. Empty-after-trim is rejected. Item field in batch shape, top-level in flat shape. |
| `cwd` | `string` | No | Per-spawn working-directory override. Item field in batch shape, top-level in flat shape. |
| `isolated` | `boolean` | No | Run in an isolated workspace and return patches. Exists only when `agent.isolation.mode` is not `none`; per item in batch shape, top-level in flat shape. Isolated agents are torn down at completion, not revivable. |
| `successorOf` | `string` | No | Predecessor agent id when resuming a non-isolated task with a persisted parent session from its acknowledged version-3 checkpoint (matching task, agent contract, context, output schema, and cwd; at most two successors per slice, one claim per checkpoint). Item field in batch shape, top-level in flat shape. |
| `priority` | `"normal" \| "high"` | No | Per-spawn concurrency-queue priority (`high` queues ahead of `normal` without preempting running spawns or raising `agent.maxConcurrency`; FIFO within each priority). Item field in batch shape, top-level in flat shape. |
| `ownershipLease` | `{ paths: string[], expiresAt: string }` | No | Explicit dirty-path handoff for a non-isolated spawn. Paths resolve inside the child's canonical worktree. Expiry must be a future timestamp. |
| `grants` | `{ mergeRepos: string[], dismissRepos: string[] }` | No | Explicit root-session repository grants (`OWNER/REPO` scopes) for merge and review dismissal; requires a persisted root session (`taskDepth === 0`) and is recorded via `recordSubagentLaunchGrant` before child start. Item field in batch shape, top-level in flat shape. |

The runtime supplies the lease's grantor and allocated child owner. It resolves existing symlinks before checking path scope, including the existing parent of a new file. It rejects expired, empty and out-of-worktree grants before starting the child. Isolated spawns cannot inherit dirty-path ownership.

A lease writes `<URL-encoded-id>.ownership-lease.json` beside the child's transcript. Its versioned JSON records the canonical worktree, paths, grantor, owner and expiry. The child receives the same record in its runtime context. While the lease is valid, dirty files from the granting ancestor do not require a competing-writer question on those paths.

Outside the recorded scope, or after expiry, the unknown-writer guard still applies. A separate peer with fresh overlapping activity still requires coordination. The lease changes no filesystem permissions or human, production, secret or security approval.

There is no wire label field: the one-line UI label shown in the TUI/registry is generated automatically from the `task` text by the tiny/title model (fire-and-forget), so callers never provide it.

Runtime stays permissive: the flat form is accepted even while `agent.batch` is on (internal callers such as the commit flow's `analyze_files`, and stale transcripts). The model only ever sees one shape.

There is no per-call `schema` parameter. Structured output comes from the agent definition's `output` frontmatter, the inherited parent session schema, or, for ad-hoc workflows, the eval bridge's `agent(prompt, schema)`.

## Outputs

The tool returns one text block plus `details: TaskToolDetails`.

Background response (`async.enabled=true`):
- `content`: `` Spawned agent `<id>` (job `<jobId>`). The result will be delivered when it yields. ... `` plus a coordination hint (`irc` DM when enabled, otherwise `job`). A batch call instead returns `` Spawned N background agents using <agent types>. ... `` (the deduped per-item agent types, comma-joined) with a per-agent `- `<id>` (job `<jobId>`)` listing.
- `details`: `{ projectAgentsDir, results, totalDurationMs, progress: [<AgentProgress per spawn>], async: { state, jobId, type: "task" } }`. The call keeps one shared `progress[]` snapshot; `async.jobId` is the first started job and `async.state` aggregates over the async spawns ("running" until every job settles, "failed" if any spawn failed): jobs that settled before the call returned are already reflected. A mixed call's `results` carries the blocking spawns' inline `SingleResult`s (pure background calls return `results: []`).
- Live progress keeps streaming into the same tool block via `onUpdate(...)`; each final result arrives later as an async-result injection into the parent conversation. The delivery text appends a follow-up hint: `` <id> is now idle — message it via `irc` to follow up; transcript at history://<id> `` (isolated and hard-aborted variants point at the transcript only; a stopped-but-resumable agent such as a soft-budget stop still offers `irc` resume).

Settled response (`async.enabled=false`, every item's agent `blocking: true`, or async job body):
- `content`: summary rendered from `packages/coding-agent/src/prompts/tools/task-summary.md` with a preview capped at 5000 chars; `agent://<id>` holds the full output. A sync batch concatenates the per-spawn summaries.
- `details.results`: one `SingleResult` per spawn; `usage`, `outputPaths` populated (aggregated across spawns for a sync batch).

`SingleResult` includes:
- identity: `index`, `id`, `agent`, `agentSource`, `description`, optional `assignment` (internal payload names; the wire fields are `name`/`agent`/`task`)
- status: `exitCode`, optional `error`, optional `aborted`, optional `abortReason`, optional `retryFailure`
- output: `output`, `stderr`, `truncated`, `durationMs`, `tokens`, `requests`, optional `contextTokens`/`contextWindow`
- artifact metadata: `outputPath?`, `patchPath?`, `branchName?`, `nestedPatches?`, `outputMeta?`
- extracted tool data: `extractedToolData?` from registered subprocess tool handlers such as `yield` and `report_finding`

Artifacts and side channels:
- Every agent with an artifacts dir writes `<id>.md`; `agent://<id>` resolves to that file.
- If the output file is JSON, `agent://<id>/<path>` and `agent://<id>?q=<query>` perform JSON extraction.
- Each agent gets a durable `<id>.jsonl` session transcript (in the parent's artifacts dir when the parent has a session file, or in an orphan directory under the durable sessions dir otherwise); `history://<id>` renders it as a concise transcript for live and parked agents, and its on-disk fallback scan covers transcripts under registered session-file trees (and explicitly registered artifact dirs) after pruning — orphan directories created for a fileless parent stay durable on disk but are not scanned by `history://` once their ref is pruned.
- Isolated patch mode writes `<id>.patch` before merge.

## Flow
1. `TaskTool.create(...)` (`packages/coding-agent/src/task/index.ts`) discovers agents once per cwd through a process-level memo (`discoverAgentsForCreate`) to render the dynamic prompt description, parameter schema, and `enabledAgentNames`.
2. Double-encoded prose in `task`, `context`, and `tasks[].task` is repaired before tool execution by `repairTaskParams` (`packages/coding-agent/src/task/repair-args.ts`), registered under `TOOL_ARGUMENT_REPAIRS` in `packages/coding-agent/src/tools/core/repair/tool-repairs.ts` (and reused by `packages/coding-agent/src/task/task-view.ts` for streamed preview display). `TaskTool.execute(...)` then validates shape and spawn params (`validateShapeParams`, `validateSpawnParams`): `schema` is always rejected; `tasks`/`context` are rejected unless `agent.batch` is on; batch calls need a non-empty `tasks` (a `task` per item, case-insensitive unique provided names), a non-empty shared `context`, and no top-level `task` alongside `tasks`; flat calls need `task`. It then reloads changed config (`settings.reloadConfigIfChanged()`), rediscovers agents fresh (`discoverAgents(this.session.cwd)`), checks `agentsEnabled`, normalizes the call into `spawnItems` (`resolveSpawnItems`), resolves every item (`resolveCallSpawns` / `resolveCallSpawn`), and rejects `VEYYON_BLOCKED_AGENT` self-recursion and homogeneous triage fan-outs (`isHomogeneousTriageFanout`).
3. Per-item execution split: items whose resolved agent type declares `blocking: true` run inline; non-blocking items become background jobs when `async.enabled=true` and `session.asyncJobManager` is available. If `async.enabled=true` with any non-blocking item and no `AsyncJobManager`, `TaskTool.execute(...)` refuses the entire call with a tool error (`createTaskModeError`) rather than falling back to sync (including any `blocking: true` items in the same call). When `async.enabled=false` or every item is blocking, `TaskTool.execute(...)` delegates to `SpawnScheduler.runInline(...)` (`packages/coding-agent/src/task/spawn-scheduler.ts`), which admits each spawn through the spawn `Semaphore` (`treeSpawnSemaphore` shared across the session tree when a budget group exists, otherwise a scheduler-local fallback `Semaphore`) and invokes `runSpawn(...)` (`packages/coding-agent/src/task/spawn-run.ts`).
4. Background execution (any non-blocking item with `async.enabled=true` and an `AsyncJobManager`, via `SpawnScheduler.runInBackground(...)` in `packages/coding-agent/src/task/spawn-scheduler.ts`):
   - agent ids are allocated up front via `#claimIds(...)` → `allocateAgentId(...)` → `AgentOutputManager.allocate(...)`, using each item's `name` or a generated AdjectiveNoun name (`generateTaskName`), one per spawn;
   - one `type: "task"` job per non-blocking spawn is registered with `session.asyncJobManager` via `#startJobs(...)` / `#registerJob(...)` (`id` = agent id, `agentId` = agent id, `queued: true`, `ownerId` = caller agent id, `ownerScope`, `toolCallId`), and pure background calls return immediately via `reportStartedJobs(...)`;
   - each job body acquires a permit via `#admitJob(...)` on the spawn `Semaphore` (`treeSpawnSemaphore(...)` across the session tree when a budget group exists, else the scheduler's fallback `Semaphore`, sized from `agent.maxConcurrency` and resized on every acquire and release), calls `markRunning()`, invokes `runSpawn(...)` (`packages/coding-agent/src/task/spawn-run.ts`) with that spawn's params (`spawnParamsFor(...)`), and reports progress through the shared `BackgroundBatch.details()` / `onUpdate`;
   - a failed or aborted run throws a plain `Error` carrying the formatted delivery text so the job lands `failed`, while non-isolated kept-alive agents stay registered and interrogable;
   - a mixed call (`#runMixed(...)`) registers the async jobs first, then runs its blocking items inline via `#runInlineSpawns(...)` and returns once they settle: the text combines the inline summaries with the spawned-job listing, and the block keeps rendering the still-running background rows beside the inline results.
5. Both inline and background paths execute each spawn through `runSpawn(...)` (`packages/coding-agent/src/task/spawn-run.ts`), which rediscovers agents fresh from disk (`discoverAgents(session.cwd)`), validates any repository `grants`, and calls `prepareSpawn(...)`, so runtime resolution can differ from the create-time description.
6. `TaskTool.execute(...)` enforces parent spawn policy (`resolveEnabledAgents` + `resolveCallSpawn`) and checks `VEYYON_BLOCKED_AGENT` directly for self-recursion prevention upfront, and both `resolveCallSpawn` and `prepareSpawn(...)` (`disabledAgentRefusal`) resolve the requested `agent` type via `getAgent(...)` and reject unknown agents and any disabled agent (`agent.agents.<name>.enabled: false`, or any bundled specialist or user-authored agent with no enabled row, since only `deep` ships enabled by default). A disabled agent passes only when a `/` command declared it for this turn (`CustomCommand.spawnsAgents` → `session.agentGrantedThisTurn`), which is how `/review` reaches `reviewer`. `prepareSpawn(...)` also resolves the child's model and thinking level (`resolveSpawnModel` → `resolveAgentModel` / `resolveAgentThinkingLevel`), or Antigravity binary/profile checks when the agent declares `antigravityModel`.
7. Output schema priority in `runPreparedSpawn(...)` (`packages/coding-agent/src/task/spawn-run.ts`): agent frontmatter `output` → inherited parent session `outputSchema` (`spawn.runAgent.output ?? session.outputSchema`, or `spawn.agent.output ?? session.outputSchema` for Antigravity spawns; the call itself never carries one).
8. When plan mode is active (latched at Gate A admission via `admittedInPlanMode`, or live via `session.getPlanModeState?.()?.enabled`), `prepareSpawn(...)` calls `planModeAgent(agent)` (`packages/coding-agent/src/task/spawn-run.ts`) to build `runAgent` — prepending the `plan-mode/agent` prompt, restricting tools to `read`, `search`, `lsp`, and `web_search` plus `report_finding` when declared (`PLAN_MODE_AGENT_TOOL_ALLOWLIST`), and clearing `spawns`; `runSubprocess(...)` receives `spawn.runAgent`.
9. If `isolated`, `prepareSpawn(...)` calls `prepareIsolationContext(session.cwd)` (`packages/coding-agent/src/task/isolation-runner.ts`, calling `getRepoRoot(...)` and `captureBaseline(...)` from `packages/coding-agent/src/task/worktree.ts`), and `runPreparedSpawn(...)` maps `agent.isolation.mode` to a backend-kind hint (`parseIsolationMode`) and runs `runIsolatedSubprocess(...)`, which materializes the workspace via the natives PAL (`ensureIsolation` → `isoResolve`/`isoStart`), walking the candidate list when a backend is unavailable. An explicit mode other than `auto` that the host cannot honour still runs on the next available backend; the run records `isolationFallback` (`requested`, `actual`, `reason`), the merge summary opens with `<system-notification>Isolation fell back from <requested> to <actual>: <reason></system-notification>`, and a `warn` log records the fallback details. `auto` records nothing: the resolver's pick is what `auto` requests.
10. `spawnArtifacts(sessionFile)` (`packages/coding-agent/src/task/spawn-run.ts`) places artifacts beside the parent session file when available, otherwise creates a fresh directory under the durable sessions dir (`getSessionsDir()`, prefixed with `ORPHAN_AGENT_TRANSCRIPT_PREFIX`) — never `os.tmpdir`. When the session is executing an approved plan (outside plan mode and Antigravity tasks), `loadOverallPlanReference(...)` hands the plan reference to the agent.
11. Non-isolated spawns call `runSubprocess(...)` directly with the resolved `spawnCwd` (`resolveSpawnCwd(params.cwd, session.cwd)` — parent cwd by default or `"inherit"`, or the per-spawn `cwd` override); isolated spawns run inside the isolation workspace via `runIsolatedSubprocess(...)`, capture changes (commit to a branch when `mergeMode === "branch"` or write a patch), clean up the workspace in `runIsolatedSubprocess`'s `finally` block via `cleanupIsolation(...)` (retaining it via `retainIsolationWorkspace(...)` only when change capture fails so work is not lost), and then land the captured changes into the parent repository via `landIsolatedChanges(...)` (`mergeIsolatedChanges` + `applyEligibleNestedPatches`).
12. `runSubprocess(...)` creates a child agent session (`createSubagentSession`) with a destination-scoped settings fork (`createSubagentSettingsForCwd`, forcing `async.enabled = false` and `bash.autoBackground.enabled = false`: agents are internally synchronous), child `agentId` equal to the allocated id, child internal URL router/`AgentOutputManager`, output schema, the shared `context` (batch calls) in the system prompt's `CONTEXT` section, and runtime identity/ancestry (`selfId`, `parentId`, `ancestorIds`) plus IRC coordination instructions (pointing at `irc` `op:"list"` for the live roster) in the system prompt's `COOP` section.
13. Child tool availability (`resolveChildToolNames` and `startChildSession` in `packages/coding-agent/src/task/executor.ts`): explicit `agent.tools` if provided; auto-add `task` when the agent has `spawns` and depth allows; strip `task` once depth exceeds the resolved limit (`resolveAgentMaxNestedSpawnDepth`); ensure `irc` is present in explicit tool lists; expand `exec` to `bash` plus `eval` when an eval backend is available; strip parent-owned `todo` (`PARENT_OWNED_TOOL_NAMES`).
14. The child must finish through the hidden `yield` tool; up to 3 reminder prompts, the last forcing `toolChoice = yield` when supported. `finalizeSubprocessOutput(...)` reconciles raw text, `yield` payloads, structured schemas, `report_finding` data, and abort states.
15. End-of-run lifecycle (`finalizeSubagentLifecycle` in `packages/coding-agent/src/task/executor.ts`):
    - hard abort (caller signal / wall-clock / stall / internal termination) → registry status `aborted`, session disposed and detached: terminal (a soft-budget abort on a kept-alive, non-isolated, revivable agent is *not* terminal and falls through to the `idle` keep-alive path below so it remains resumable via `irc`);
    - isolated run → status `parked` without a reviver (workspace is cleaned and changes merged, so the session is not revivable; transcript stays readable via `history://` while parked, and via on-disk scan after pruning under persisted session trees), session disposed and detached, and adopted with `idleTtlMs: 0` plus prune budgets so the parked ref is later pruned;
    - everything else (success, failure, and kept-alive soft-budget stops alike) → status `idle` with the live session attached, and `AgentLifecycleManager.global().adopt(id, { idleTtlMs, pruneAfterMs, pruneWaitingAfterMs, revive })` arms the park timer. The reviver (`createSessionReviver`) reopens the session JSONL (park closed the writer, so the single-writer lock is taken cleanly).
16. Lifecycle thereafter: `idle` agents are parked after `agent.idleTtlMs`, which defaults to 5 minutes regardless of model or provider. Parking disposes the live session but retains the `AgentRef` and session file; messaging (`irc`), or opening the agent in the agent dashboard, revives it back to `idle`. Parked refs are later pruned per `agent.prune.*` (or after 5 minutes for terminal outcomes), preserving the transcript on disk (still discoverable via `history://` under persisted session-file trees; orphan directories from a fileless parent remain on disk but are outside `history://`'s disk scan once pruned). Driving agents (`kind === "main"` / `"Main"`) are never parked.

## Modes / Variants
- Execution mode
  - Background job: `async.enabled=true`; non-blocking spawns go through `AsyncJobManager`.
  - Sync inline: `async.enabled=false` or the item's agent declares `blocking: true` (per item: a mixed call runs both modes).
- Batch mode (`agent.batch`, default on)
  - on: `{ context, tasks[] }`: one independent spawn per item, required `context` shared across the call's spawns, `agent`/`isolated` per item. Lifecycle, revival, and concurrency semantics match N parallel single calls.
  - off: single spawn per call; `tasks`/`context` are rejected and removed from the schema.
- Isolation mode (`agent.isolation.mode`): `none`, `auto`, `apfs`, `btrfs`, `zfs`, `reflink`, `overlayfs`, `projfs`, `block-clone`, `rcopy` (legacy `worktree`, `fuse-overlay`, `fuse-projfs` accepted for back-compat); the PAL resolves the actual backend with fallback.
- Isolation merge strategy: patch mode (capture/apply root patches) or branch mode (commit to `veyyon/task/<id>`, cherry-pick into parent).
- Agent source precedence: user-authored agents in `~/.veyyon/subagents`, then Veyyon extension-package `agents/` dirs, then user-scope Claude plugin `agents/` dirs, then bundled agents, which are `scout`, `designer`, `reviewer`, `librarian`, `deep`, `sonic` in that order. `task` was the old name for `deep` and still resolves through `RETIRED_AGENT_NAMES` (`packages/coding-agent/src/task/spawn-policy.ts`), so a settings row, a saved transcript, or an SDK caller still carrying it keeps working; the roster itself no longer holds that name.
- Which of those the model may pick is `agent.agents` (Settings → Agents → Roster). Only the general-purpose `deep` worker ships enabled by default; the bundled specialists and user-authored agents under `~/.veyyon/subagents/` stay disabled until you enable them, so their descriptions cost nothing until enabled. There are two states and no third: a disabled agent is refused even when a caller names it outright. The one exception is a `/` command that declares the agent for its own turn (`CustomCommand.spawnsAgents` → `session.agentGrantedThisTurn`), which is how `/review` reaches `reviewer` without `reviewer` being enabled.
- The model each spawn runs comes from `resolveAgentModel` (`packages/coding-agent/src/task/agent-settings.ts`), on two exclusive scopes selected by `agent.sharedModel`. On, `agent.model` decides for every agent and nothing else is read. Off, highest layer first: the `agent.agents.<name>` lane governing the spawn's own depth, then the agent definition's `model:`, otherwise the spawning session's live model. `agent.modelByDepth` is retired in both. A configured value that matches no available model refuses the spawn and names the setting, rather than falling through to the next layer.

## Side Effects
- Filesystem
  - Writes `<id>.jsonl` and `<id>.md` under the parent session artifacts dir (or an orphan directory under the durable sessions dir when the parent has no session file); isolated patch mode writes `<id>.patch` (plus `<id>.nested-<index>-<rel>.patch` for nested repos), and ownership leases write `<URL-encoded-id>.ownership-lease.json`.
  - Creates/removes worktrees or overlay mount directories; branch mode creates temporary worktrees and task branches.
- Network
  - Child sessions may use whichever networked tools/models their active tool set permits.
  - MCP proxy tools reuse parent connections and their configured transport deadlines; the proxy adds no independent timeout.
- Subprocesses / native bindings
  - Isolation backends run through the `veyyon-natives` PAL (`natives/fs/iso`): kernel `overlay` with `fuse-overlayfs`/`fusermount[3]` fallback on Linux, APFS/Btrfs/ZFS/reflink clones, ProjFS on Windows, recursive copy as last resort.
  - Git operations for baseline capture, patch apply, worktrees, branches, stash, cherry-pick, commits.
  - Provider error reporter spawns `python <script> record-error --model <model>` with stdin payload on provider HTTP 429/402 errors.
- Session state (transcript, memory, jobs, checkpoints, registries)
  - Creates child `AgentSession` instances with isolated settings snapshots; finished sessions stay registered in the process-global `AgentRegistry` as `idle`/`parked` until pruned, explicitly released, or process teardown.
  - With `async.enabled=true`, registers one async job per non-blocking spawn in `session.asyncJobManager`; completion is injected into the parent as an async-result message.
  - Arms idle-TTL timers in `AgentLifecycleManager` (unref'd; they never hold the process open).
  - Emits `task:agent:event`, `task:subagent:progress`, and `task:subagent:lifecycle` on the parent event bus; the two `subagent` spellings are wire vocabulary a collab guest matches on.
  - Allocates session-scoped output ids through `AgentOutputManager` so `agent://` stays unique across invocations.
  - Shares the parent `local://` root and `ArtifactManager` with agents.
- Background work / cancellation
  - `job cancel` (or parent tool-call abort) cancels background jobs; parent tool-call abort cancels sync runs through the call signal. A hard-aborted run lands `aborted` and is torn down.
  - An inline batch reports cancelled children separately from failures and keeps the results of children that finished.
  - Missing-`yield` recovery sends up to three internal reminder prompts to the child session.

## Limits & Caps
- Concurrency: inline spawns and background jobs acquire a permit in `SpawnScheduler`. The semaphore is shared across the session tree when it has a budget group; otherwise the scheduler owns it. The scheduler applies `agent.maxConcurrency` on every acquire and release.
  - The info log `agent permit wait` records one outcome (`admitted` or `cancelled`) for each finished permit wait. `waitMs` measures elapsed monotonic time in whole milliseconds from the acquire attempt until its outcome. `toolCallId`, `index`, and `detached` identify the item within its task call. An admitted permit does not mean the child session opened; see `agent launch timing` for later startup phases.
- Idle TTL: `agent.idleTtlMs`, default 5 minutes. A positive millisecond value overrides it; `<= 0` disables parking and keeps idle sessions live until exit.
- Per-agent output truncation: `MAX_OUTPUT_BYTES = 500_000` and `MAX_OUTPUT_LINES = 5000` in `packages/coding-agent/src/task/types.ts` (overridable via `VEYYON_TASK_MAX_OUTPUT_BYTES` / `VEYYON_TASK_MAX_OUTPUT_LINES`). Full raw output is still written to `<id>.md`.
- Progress coalescing: `PROGRESS_COALESCE_MS = 150`; recent-output tail: `RECENT_OUTPUT_TAIL_BYTES = 8 * 1024` (last 8 non-empty lines).
- Missing-`yield` reminder retries: `MAX_YIELD_RETRIES = 3` in `packages/coding-agent/src/task/executor.ts`; MCP proxy tools share parent connection transport deadlines.
- Name/label caps: the wire `name` has no schema length cap (prompt text suggests `≤32` chars: guidance only); one-line display text (roster line, registry `displayName`) is normalized by `oneLineLabel(...)` and capped at `LABEL_MAX = 80` chars in `packages/coding-agent/src/task/types.ts`.
- Soft request budget (`agent.softRequestBudget`) and wall clock (`agent.maxRuntimeMs`) apply to every spawn.
- Nested spawn depth gate: `agent.maxNestedSpawnDepth`, or per-agent lane chains `agent.agents.<name>.agents.enabled` (legacy `agent.agents.<name>.maxNestedSpawnDepth` is still honored when no `agents` chain is set). A session may spawn while its own depth is at or below the limit, so the default `0` still permits direct children and forbids grandchildren; `-1` removes the cap. `packages/coding-agent/src/tools/index.ts` hides the `task` tool once depth is past the limit, and `runSubprocess(...)` also strips child `task` access at max depth.
- Final inline summary preview uses `fullOutputThreshold = 5000` chars in `packages/coding-agent/src/task/spawn-run.ts` (`buildResultPayload`); `agent://<id>` points to the full artifact.

## Errors
- Pre-dispatch validation and admission failures checked in `TaskTool.execute(...)` are returned immediately as tool error results (`isError: true`) with empty `results`:
  - `schema` (never accepted)
  - `tasks` / `context` while `agent.batch` is disabled
  - batch calls: missing/empty `tasks`, an item without `task`, duplicate provided names, missing shared `context`, top-level `task` alongside `tasks`
  - flat calls: missing/empty `task`
  - unknown or settings-disabled agent type, spawn-policy denial, no enabled default agent, or `VEYYON_BLOCKED_AGENT` self-recursion
  - `async.enabled=true` with non-blocking items and no `AsyncJobManager` (`Async task execution is enabled, but no AsyncJobManager is available. ...`, refusing the whole call), agents disabled (`Agents are disabled in settings.`), or homogeneous triage fan-outs (`Refused N parallel triage agents. ...`)
- Per-spawn refusals detected inside `runSpawn(...)` / `prepareSpawn(...)` / `runPreparedSpawn(...)` (such as requesting `isolated` while `agent.isolation.mode` is `none`, isolated execution outside a git repository or with `ownershipLease`, an unresolved configured model, Antigravity profile/option violations, invalid `grants`, invalid `cwd`, invalid/expired `ownershipLease`, or invalid/unsettled `successorOf` checkpoint claims) return `isError: true` with empty `results` for inline/synchronous spawns, whereas for background spawns (the default) they arrive later as failed async jobs after permit admission (`runSpawn(...)` returns a refusal with empty `results`, which `SpawnScheduler` marks `failed` and throws as a failed job delivery).
- Isolated execution without a git repo refuses with `Isolated task execution requires a git repository. ...` (immediate tool error inline; failed async job in background mode); unavailable backends fall back through the PAL candidate list (an explicit mode reports the fallback as described under Flow step 9), other backend errors rethrow, and exhausting every candidate errors with the fallback reason.
- Job registration failure returns `Failed to start background task job(s): ...`; a batch that schedules only some jobs reports the failed ids in the immediate text and keeps the started ones running.
- Child failures surface as `SingleResult.exitCode = 1` with `stderr`/`error` populated; the async job is marked failed but the delivery text still carries the output plus a follow-up/transcript hint.
- An isolated child that exits 0 but whose changes do not land (the patch does not apply, the branch does not cherry-pick, the branch commit fails, or a nested repository patch fails) surfaces as `status="merge failed"` with `isError: true` and `SingleResult.error` starting `Merge failed:`; the patch artifact or unmerged branch is preserved and named in the merge summary. `classifyAgentOutcome` (`packages/coding-agent/src/task/outcome.ts`) keys this on a non-empty `error` at exit 0.
- If the child omits `yield`, `finalizeSubprocessOutput(...)` injects warnings such as `SYSTEM WARNING: Agent exited without calling yield tool after 3 reminders.`
- `agent://<id>` resolution errors are model-visible when another tool reads them: no session, no artifacts dir, missing id, conflicting extraction syntax, or invalid JSON for extraction.

- Terminal provider 429 and 402 lane errors:
  - `reportProviderError(model, body, options?)` in `packages/coding-agent/src/task/provider-error-reporter.ts` reports HTTP 429 and 402 errors to `model_routing.py record-error`.
  - The default script is `~/.veyyon/workflows/model_routing.py`. The environment variable `VEYYON_MODEL_ROUTING_SCRIPT` overrides this script path.
  - If the routing script is missing, reporting is a silent no-op.
  - The reporter ignores arbitrary numeric text and non-429/non-402 responses.
  - The reporter spawns `python <script> record-error --model <model>` with the error body piped through stdin.
  - The spawned process runs unreferenced with a 10-second timeout and `windowsHide: true`.
  - Spawn and stdin failures log generic warning messages. The reporter never logs or leaks error payloads.
## Slot left after a crash during setup
Isolation slots live under the worktrees directory (`VEYYON_WORKTREE_DIR`, else the `worktree.base` setting, else the profile `wt/` directory), one `t<9 hex>` directory per repository and task id. Setup mounts the backend first and writes `.veyyon-retained-backend.json` second. If the owner process dies between those two steps, the slot has an owner record (`.veyyon-owner.json`) and a mount directory (`m-<16 hex>`), but no backend record.

Both `veyyon worktree clear` and a new isolated task with the same id then refuse the slot:

- clear: `Missing retained backend metadata in <slot>; refusing removal`
- reuse: `Isolation slot already exists or cannot be claimed: <slot>; refusing replacement`

This is deliberate (fail-closed). Without the backend record, veyyon cannot tell a copy backend from a live overlay mount. Removing a live mount with a recursive delete can destroy the preserved layer or fail on the mount point. Automatic removal on owner PID alone is not safe, so a person confirms the state and removes the slot. The decision is recorded on [Wladefant/veyyon#498](https://github.com/Wladefant/veyyon/issues/498).

Recovery:

1. Find the slot. Run `veyyon worktree list --json`, or look in the worktrees directory for a `t<9 hex>` directory that holds `.veyyon-owner.json` and an `m-*` directory but no `.veyyon-retained-backend.json`. Call it `<slot>`.
2. Confirm the owner is gone. Read `pid` and `startIdentity` from `<slot>/.veyyon-owner.json`. Linux: `ps -p <pid>`. Windows: `tasklist /FI "PID eq <pid>"`. If a process with that PID exists, check that it is not a veyyon process (PIDs are reused). Stop here if the owner or any task shell is still running: the slot is in use.
3. Confirm nothing holds the mount. Linux: `fuser -vm <slot>/m-*` (or `lsof +D <slot>/m-*`) must list no process. Close shells whose working directory is inside the slot.
4. Linux, find the backend. Run `findmnt -T <slot>/m-*`. Type `overlay` is a kernel overlay. Type `fuse.fuse-overlayfs` is a FUSE overlay. A plain directory (`findmnt` names the parent file system) is a copy backend: go to step 6.
5. Linux, unmount. Kernel overlay: `sudo umount -l <slot>/m-*` (veyyon itself uses a lazy `umount2`). FUSE overlay: `fusermount3 -u <slot>/m-*`, or `fusermount -u` when `fusermount3` is missing. Run `findmnt -T <slot>/m-*` again and continue only when it no longer reports an overlay.
6. Remove the slot: `rm -rf <slot>` (Linux), or `rmdir /s /q <slot>` (Windows). Never run this while step 5 is still pending.
7. If the mount directory held a git checkout (a `.git` file inside `m-*`, which is the `rcopy` backend on any OS), the source repository still lists a worktree for it. Before step 6, read the `gitdir:` line in `<slot>/m-*/.git` to find the repository. After step 6, run `git -C <repo> worktree prune`.

Windows: the `rcopy` and `block-clone` backends mount nothing, so steps 3 to 7 reduce to removing the slot and pruning the registration. The `projfs` backend keeps its projection handles inside the crashed owner process. Once that process is gone, there is no veyyon command that stops the projection, and veyyon does not exercise the manual delete of a left-over projection root (not tested; [INFERENCE] it deletes like an ordinary directory). After the slot is gone, the same task id can be used again.

## Notes
- Parallelism is parallel `task` calls in one assistant message: or, with `agent.batch`, a `tasks[]` batch in one call; either way `SpawnScheduler`'s semaphore (`treeSpawnSemaphore` across the session tree when a budget group exists) bounds the fan-out. With `async.enabled=true`, each spawn is an independent background job.
- Shared background convention without batch mode: write it once to a `local://` file and reference that path in each spawn's `task`: agents share the parent's `local://` root. With `agent.batch`, the required `context` parameter carries the shared background directly into each spawn's system prompt.
- Prefer messaging an existing agent (`irc`) over a fresh spawn for follow-up work: it already holds the relevant context. `irc` op:"list" shows idle/parked candidates; messaging a parked agent revives it. `history://<id>` shows what an agent has done.
- `irc` availability is derived, not configured (`isIrcEnabled` in `packages/coding-agent/src/tools/agent/irc-enabled.ts`): it exists exactly when there is someone to message: the session can spawn agents, or it is an agent itself. Messaging is the only follow-up path to a finished agent, so task without irc would strand idle agents.
- `tools.discoveryMode: all` hides non-essential built-ins, and `task` is a carve-out. At `agent.delegation` `preferred` (the default) or `required` the prompt asks you to delegate, so `task` stays in the request; hiding it would leave an instruction you cannot follow. At `allowed` nothing asks for delegation, so `task` is hidden like any other discoverable built-in and you reach it through `search_tool_bm25`, and the prompt drops its delegation section to match. The decision is made in `sdk.ts` before agent discovery runs, from the strength alone: whether any agent is enabled is not knowable yet at that point.
- Only the general-purpose `deep` agent ships enabled; other agent names require `agent.agents.<name>.enabled = true` before the model may choose them, including definitions added under `~/.veyyon/subagents/`.
- Agents are internally synchronous: the executor forces `async.enabled = false` and `bash.autoBackground.enabled = false` in the child settings snapshot, so there are no fire-and-forget grandchildren.
- Agent discovery precedence is first-wins by exact name: the authored `~/.veyyon/subagents` dir first (a repository's `.veyyon/agents` is not a source, and `.claude`/`.codex`/`.gemini` agent dirs are skipped), then extension-package agent dirs, then Claude plugin agent dirs, bundled agents last. Create-time discovery is memoized per cwd for the prompt description; execution-time discovery stays fresh.
- Child sessions do not inherit conversation history. Built-in carry-over is the workspace tree/skills/context files, the shared `local://` root, and the approved-plan reference when one exists.
- When the parent passes `mcpManager`, child sessions disable standalone MCP discovery and get proxy tools that reuse parent connections.
- Branch-mode merge temporarily stashes the parent repo before cherry-picking; a stash-pop conflict does not unmerge the cherry-picked commits: they stay on HEAD, the stash entry is preserved, and the conflict is surfaced separately as `stashConflict`. Patch mode only applies the combined root patch when `git.patch.canApplyText(...)` succeeds; failures leave the `.patch` artifact for manual handling.
- Nested git repos are diffed independently inside isolated workspaces and merged separately with `applyNestedPatches(...)`.
- `agent://` ids are name-based (`Task` first, `Task-2`/`Task-3` only when the name repeats, nested like `Parent.Child`) by `AgentOutputManager`; this is what prevents artifact collisions across repeated or nested invocations.
