# CLI reference

The command is **`veyyon`**. Run `veyyon` with no subcommand to start an interactive session; use a
registered subcommand for everything else. `veyyon --help` and per-command `--help` are the
generated source of truth.

## Starting a session

```console
$ veyyon
$ veyyon "fix the failing test in auth.rs"
```

Common launch options:

| Option | Purpose |
| --- | --- |
| `[PROMPT]` | Optional initial user prompt |
| `-c, --continue` | Continue the previous session |
| `--config <file>` | Load an extra config.yml-style overlay for this run (repeatable) |
| `--mcp-config <absolute-file>` | Add explicit MCP servers for this run, including ACP sessions; never writes the active profile |
| `--approval-mode <policy>` | When to ask before running commands |
| `--profile <name>` | Use an isolated profile agent directory |
| `--model <id>` | Select a model (`provider/model`) |
| `--compaction-model <id>` | Model for context compaction |
| `-p, --print` | Single-shot run: send the prompt, print the answer, exit |
| `--account <number>` | Pin one stored OAuth account for an explicit print-mode model |
| `--mode <mode>` | Output mode: `text` (default), `json`, `rpc`, `rpc-ui` ([RPC](./rpc.md)), or `acp` ([ACP](./acp.md)) |

Config precedence: CLI flags → `--config` overlays → profile config → defaults. See
[Configuration](../using/configuration.md).

In print mode, an explicit `--model` that returns HTTP 404 fails the command.
The error names the model, provider, account when known, and HTTP status.
Configured fallback chains can still change models when you do not pin a model with `--model`.
Print mode writes a fallback warning to stderr in both text and JSON modes.

Run `veyyon token <provider> --list` to find the account number. Then pass it to
`veyyon -p --model <provider/model> --account <number> <prompt>`.
This selects an OAuth account for this run only. It does not change the saved account
choice or replace the selected account with a sibling if it fails.

## Registered subcommands

Unknown first tokens route to `launch` as a prompt:

| Command | Aliases | Purpose |
| --- | --- | --- |
| `launch` | (default) | Interactive or prompted session |
| `acp` | | Agent Client Protocol server mode |
| `agents` | | Manage agent definitions |
| `auth-broker` | | Shared auth broker (headless login) |
| `auth-gateway` | | Auth gateway helper |
| `bench/throughput` | | Throughput benchmark harness |
| `commit` | | Agentic commit workflow |
| `completions` | | Shell completion scripts |
| `config` | | List/get/set settings |
| `dry-balance` | | Dry-run OAuth account balancing |
| `gc` | | Garbage-collect session artifacts |
| `grep` | | Grep-tool CLI probe |
| `gallery` | | TUI gallery / fixtures |
| `grievances` | | Internal grievance reporter |
| `install` | | Install or link an extension package (alias of `plugin install`/`plugin link`) |
| `join` | | Join collab session |
| `licenses` | | Print Veyyon and third-party license notices |
| `models` | | List models and providers |
| `omp` | | Open stock omp for the Google AI Ultra pilot |
| `plugin` | | Plugin lifecycle (`list`, `install`, …) |
| `profile` | `profiles` | List, create, or remove self-contained profiles |
| `prompt` | | Inspect the assembled system prompt without starting a session |
| `read` | | Read-tool CLI probe |
| `rollback` | | Move this install to another published version |
| `say` | | Speak text with local TTS (`--voices` lists voices) |
| `search` | `q` | Web search probe |
| `session` | `sessions` | Study a stored session (`stats`: timing, tool cost, turn cadence) |
| `setup` | | First-run setup wizard |
| `shell` | | Native shell probe |
| `ssh` | | SSH host configuration |
| `stats` | | Usage statistics dashboard (`--summary` prints to console, `--json` for machines) |
| `terminal-control` | | Rotate credentials for a live terminal owned by your OS account |
| `tiny-models` | | On-device tiny model utilities |
| `token` | | Print a provider's API key or OAuth token |
| `ttsr` | | Time-traveling stream rules test |
| `trust` | | Decide whether this project's code may run ([Project trust](./project-trust.md)) |
| `update` | | Self-update |
| `usage` | | Provider usage limits |
| `worktree` | `wt` | Git worktree helpers |

Hidden worker selectors and `--smoke-test` are for CI/packaging, not daily use.

## Open stock omp for Google AI Ultra

Install the [stock omp binary](https://omp.sh/docs/install). Veyyon uses its standard
standalone location or finds it on `PATH`. No Veyyon sign-in or model role is used.

1. In a terminal, run `veyyon omp --login`. Stock omp opens Google's sign-in.
2. Select your eligible personal Google AI Ultra account. Check that the consent screen says omp.
   Do not select an upgrade or an API key. Keep just one account in this omp profile.
3. From a project you trust, run `veyyon omp --model gemini-4-hydrogen`. Start the turn in omp.
   You can also choose `gemini-4-neon`, `gemini-4-carbon`, or `gemini-3.5-flash-lite`.

To keep sign-ins separate, pass the same `--omp-profile` label for login and chat:

```console
$ veyyon omp --omp-profile personal --login
$ veyyon omp --omp-profile personal --model gemini-4-neon
```

This uses omp profile `veyyon-ultra-personal`. With no label, the profile is `veyyon-ultra`.
Both live under omp's standard `~/.omp` root, even if a project's `.env` names a different root.
Sign in to each profile separately with its eligible account. Veyyon does not switch profiles
when a model is unavailable or the allowance runs out.

The command starts a separate stock omp session in the same terminal. omp owns consent, requests,
tool permissions, and the transcript. A missing pilot model stops the launch without selecting an
API-key model. The launcher disables omp's automatic model fallback for this run.
This is not a Veyyon model provider or an Antigravity session. Google's [pilot
documentation](https://aistudio.google.com/docs/google-ai-plan-in-other-apps) explains eligibility
and the shared third-party allowance.

## Rotating terminal credentials

Run `veyyon terminal-control rotate <session-id>` as the terminal's OS owner.
Use the same profile as the target terminal.
The command reads private local discovery and prints only `Rotation succeeded.` on success.
Never pass a credential as an argument.

Rotation keeps the terminal and its active turn running.
It replaces private discovery atomically, rejects old credentials, and disconnects existing subscribers.
Clients must rediscover the terminal and authenticate with the new credential.
Accepted deliveries continue; rotation does not erase delivery deduplication.

If discovery replacement fails, rotation leaves the previous credential active.
The command reports failure with a nonzero exit code.

## Studying a session

`veyyon session stats [id]` reads a stored session and reports how it spent its
time and tokens. With no id it studies the most recent session in the current
directory; give a session id or filename prefix to pick another one. The command
reads only, so it is safe to run against a session another process is writing.

```console
$ veyyon session stats
$ veyyon session stats 3f8a
$ veyyon session stats --json
```

Cloud checkpoint handoff moves a stopped native session between configured nodes.
Set `VEYYON_CHECKPOINT_NODE` to the node identity on each device. On the source,
run `veyyon session handoff <id> --file ./session.jsonl --to laptop-b --workspace src`
after stopping the source runtime. The command commits an encrypted checkpoint,
then atomically transfers the lease to `laptop-b`. On the destination, keep
`VEYYON_CHECKPOINT_NODE=laptop-b` and run
`veyyon session checkpoint-restore <id> --output ./restored-session`. The runtime
must use the same node identity to admit prompts or tools. The lease expires if
the destination stays offline; another node may then acquire it. Handoff preserves
the source files. It does not move running tools, browser sessions, or eval kernels.
Use `veyyon session checkpoint-fork --file ./session.jsonl` for an explicit local fork.

It reports, in one pass:

- **Totals**: wall clock, turn and tool-call counts, token usage, request time, tool execution time, queue wait, and tool-result weight.
- **Lifecycle**: sequence coverage, checkpoints, and the latest running or ended state.
- **Context**: prompt, non-message, stored-message, and tail-token attribution when recorded.
- **Agent communication**: sent and received message counts, payload bytes, outcomes, and delivery routes.
- **Task state**: latest open, active, dropped, and completed counts plus recorded transitions.
- **Tool latency and cost**: per-tool execution percentiles, scheduler wait, returned tokens, and returned bytes.
- **Repeated argument fingerprints**: tools called more than once with the same collision-resistant argument digest. Older sessions with only 32-bit fingerprints are analyzed in a separate legacy namespace.
- **Per-turn**: each assistant turn's model, request time, tool calls, and token usage.

The `session.instrumentation` setting controls the stored detail:

- `off` stores the normal resumable conversation and tool history without extra telemetry. Stats still use normal assistant usage and messages.
- `basic` adds lifecycle and checkpoints, task-state transitions, tool wall-clock and status, and model request timing.
- `rich` adds context attribution, agent-message delivery, tool scheduling and result weight, model token throughput, and richer rollups.
- `ultra` adds argument fingerprints, abort state, compaction links, directional agent routes, per-task transitions, cache and reasoning detail, and upstream-provider details.

The setting applies immediately. A new level starts a new measured lifecycle interval. A turn already in flight keeps the lower of its dispatch level and the current level when it is stored. If you turn instrumentation off before that turn finishes, its added study fields are omitted. Normal conversation and tool history remain resumable.

Use `ultra` for a session you want to study in full, or create a study profile with
`veyyon profile new dev --from dev`. See [Profiles](../features/profiles.md) for the
setting and profile behavior.

`--json` prints the complete report, including every turn; the text view caps the
longest tables and reports it when it does.

There are no `veyyon app-server`, `exec-server`, `execpolicy`, or `responses-api-proxy` subcommands,
and no top-level `resume` / `fork` / `archive` verbs. Resume and branch from the TUI (`/resume`,
`/fork`, `/session`) or the launch session picker; for non-interactive resume use `veyyon --print
--resume <id>` / `--continue`.

## Exit codes

See [Exit codes](./exit-codes.md).
