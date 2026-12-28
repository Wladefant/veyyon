# The ACP server

`veyyon acp` runs Veyyon as an Agent Client Protocol server: JSON-RPC over stdio, spoken by an
editor or client that spawns the process. stdout is the transport, so nothing else is printed
there; logs go to `~/.veyyon/profiles/<name>/logs/`.

```bash
veyyon acp
veyyon acp --model anthropic/claude-sonnet-4-5
veyyon acp --approval-mode yolo
veyyon acp --config ./acp.yml
```

`acp` takes every launch flag (`veyyon --help` lists them) and forces `--mode acp`. Run by hand
with a terminal on stdin, it prints a notice on stderr and waits for protocol frames.

Extension flags are read per session, against the session's directory, so an unknown flag is
reported at `session/new` rather than at startup: the request fails with
`unknown flag: --aproval-mode` and the nearest known flag, and no session is created.

Implementation: `packages/coding-agent/src/modes/acp/`. The RPC surface in
[The RPC surface](./rpc.md) is a separate protocol; a client uses one or the other.

## Run Antigravity from Veyyon

`veyyon antigravity` is an ACP **client**. It starts the official Google CLI as `agy acp`
and sends one prompt. It does not expose a Gemini model to Veyyon's own agent loop.

Pass the absolute path to the Google-installed executable (`agy.exe` on Windows). Run the
command in the workspace you want Antigravity to see. Select an existing native
Antigravity profile and pass its account fingerprint and model ID.

```console
$ veyyon antigravity profile "Explain the parser." --binary /absolute/path/to/agy \
  --profile-dir /absolute/path/to/profile/antigravity-acp \
  --account-sha256 <64-lowercase-hex-digits> --model gemini-pro-orchestrator-neon
```

The directory must contain the native personal OAuth settings and a local native sign-in.
Veyyon checks for a fresh receipt from the launched process in that profile's log directory.
It checks the account fingerprint before sending the prompt. It does not import credentials,
use the default sign-in, or accept a T3 Code account name.

Use `--model gemini-4-hydrogen` to choose a model for this turn only. Use the ID from
Antigravity's ACP options, not a Veyyon model name or an effort suffix from `agy models`.
Veyyon prints the model that agy confirms for the session. If the model is unavailable
or agy cannot confirm the switch, the command ends before it sends the prompt. This
does not change the default model in Veyyon or Antigravity.

The command uses Antigravity plan limits, not the Google AI Ultra third-party pilot.
Turn **Use AI Credits** off in `agy` with `agy /config`. The selected profile must explicitly set `useG1Credits` to `false`. The command refuses known API billing
or credit overage settings and does not inherit API-key or alternate-profile variables.
It does not retry failures or switch accounts. Veyyon holds an exclusive per-profile lock
for the duration of each `agy acp` turn so concurrent turns cannot share one native profile
directory; if the profile lock is already held by another active turn, the request fails
closed without falling back to another profile, and releases the lock on exit, error, abort,
or timeout.

Antigravity keeps its own tools, permissions and conversation history. Veyyon requests the
Antigravity terminal sandbox and denies permission requests it receives; it cannot override
native rules that already grant a tool access. Use a trusted workspace. Press Ctrl+C to cancel.
Veyyon prints the reply on stdout and the route and result status on stderr.
The command and task roles fail if the turn ends without usable assistant text.
If ACP ends the turn without usable text, Veyyon reports the stop category and
counts the updates and permission denials it observed. Terminal controls do not
count as reply text, even when split across updates. Control strings are discarded
until their terminator or the end of the turn, regardless of length. BEL ends
only an OSC string. Veyyon rejects malformed ACP frames, including invalid UTF-8
and responses without exactly one result or error.
It does not print the malformed frame, reasoning, tool contents, or raw stop metadata.

[Google's ACP guide](https://antigravity.google/docs/cli/acp/) ·
[AI credit settings](https://antigravity.google/docs/cli/credits/)

### Opt in to an Antigravity task role

An Antigravity task role runs one turn through `agy acp`. It returns through the
normal `task` job result, but you cannot send it a follow-up or revive it.
Veyyon does not give it Veyyon tools, MCP servers, or repository grants. Native
Antigravity permissions still apply, just as in standalone mode.

1. Copy the exact model ID from your authorized Antigravity ACP session's model
   options. The name shown in the model picker is not the ID.
2. Save this template as `~/.veyyon/subagents/agy-research.md`. Replace the
   `antigravityModel` value with your exact model ID.

   ```markdown
   ---
   name: agy-research
   description: Run one research turn in Antigravity.
   antigravityModel: "<exact ACP model ID>"
   # Illustrative Neon example: antigravityModel: gemini-4-neon
   # Illustrative Hydrogen example: antigravityModel: gemini-4-hydrogen
   ---
   Return findings and supporting evidence. Do not change files.
   ```

3. Opt in from the active profile's `config.yml`. Use the absolute path to the
   Google-installed `agy` (`agy.exe` on Windows). A `--config` overlay cannot
   supply this path or the role's native profile. Use the same profile directory
   and account fingerprint you verified with the standalone command.

   ```yaml
   agent:
     antigravityBinary: /absolute/path/to/agy
     antigravityProfiles:
       agy-research:
         directory: /absolute/path/to/profile/antigravity-acp
         accountSha256: "<lowercase SHA-256 of your Google account address>"
     agents:
       agy-research:
         enabled: true
   ```

4. Ask Veyyon to delegate a task to `agy-research`.

Only user roles can use these bindings. To delegate to a different account,
create a second role with its own profile binding. Every entry in
`agent.antigravityProfiles` must resolve to a distinct canonical profile
directory and a distinct normalized `accountSha256`; duplicate directories
(including symlink or relative aliases) or duplicate account fingerprints fail
closed before spawning `agy`. If authentication fails or the selected account
runs out of quota, the job ends without switching accounts.

No Antigravity role ships enabled. The pin does not appear in `/model` and does
not change the parent's model. If `agy` does not confirm the requested model,
Veyyon does not send the prompt. Plan mode, Veyyon isolation, successor
checkpoints, ownership leases, and repository grants are not supported.

## Client configuration

Zed:

```json
{
  "agent_servers": {
    "Veyyon": { "command": "veyyon", "args": ["acp"] }
  }
}
```

## Capabilities

`initialize` advertises:

| Capability | Value |
| --- | --- |
| `loadSession` | `true` |
| `mcpCapabilities` | `http`, `sse` |
| `promptCapabilities` | `embeddedContext`, `image` |
| `sessionCapabilities` | `list`, `fork`, `resume`, `close` |

Auth methods:

| Method id | When offered | Effect |
| --- | --- | --- |
| `agent` | always | Use the provider keys and OAuth state already configured under the active profile. |
| `terminal` | the client reports `auth.terminal` | Re-run the same command with `--acp-terminal-auth`, which opens the interactive TUI to add keys and pick models instead of serving ACP. |

`authenticate` with any other `methodId` fails.

## Sessions

`session/new`, `session/load`, `session/resume` and `session/fork` require an absolute `cwd`;
a relative one fails. Each accepts `mcpServers` for the session. `session/list` pages 50 per
page. `session/close` releases the session.

`session/load` and `session/fork` search stored history when the session is not loaded.
The ID must name one canonical transcript.
Distinct transcripts with the same ID fail with `ACP session ID is ambiguous` before either history changes.
A fork of a loaded session uses that session's own transcript.
`session/resume` stays scoped to the requested directory.

`session/load` replays the conversation in order, including messages before compaction.
It sends custom messages only when the session records them with `display: true`.
Replayed assistant turns use the session's display copy, expanding Argot handles and restoring display-permitted secret placeholders while keeping withheld credentials redacted.
It sends the latest saved checklist as one `plan` update, not one update per past todo tool call.
`session/resume` and `session/fork` also send the saved checklist, when present.

The session's MCP servers, approval mode and settings come from the active profile's
`config.yml`, plus any `--config` overlay passed to the server process; see
[Approval modes](./approval-mode.md#acp-sessions).

### Modes

| Mode id | Present when | Behaviour |
| --- | --- | --- |
| `default` | always | Headless run. |
| `plan` | `plan.enabled` is true | Read-only planning that writes a Markdown plan before any code change; the plan is returned with the options `Approve and execute` and `Refine plan`. |

`session/set_mode` with any other id fails, and a change is echoed as a `current_mode_update`.

### Config options

`session/set_config_option` accepts four string-valued options; a boolean or non-string value fails.

| `configId` | Value |
| --- | --- |
| `mode` | A mode id from the table above. |
| `approval_mode` | `ask`, `ask-command`, `auto`, or `yolo`. Applies a session-scoped runtime override to `tools.approvalMode` without persisting to disk. |
| `model` | `provider/model`, chosen from the models the session lists. |
| `thinking` | A thinking level the current model accepts, or `off`. |

The response and a `config_option_update` contain the resolved option set.

### Prompting

`session/prompt` accepts text, embedded context and image blocks. A prompt that begins with a
slash runs the matching slash or skill command and streams the command's output as agent text.
Commands that change `/todo` also send the full checklist as a `plan` update.
Clearing it sends an empty checklist.
A prompt sent while a turn is still streaming cancels that turn first, then runs. `session/cancel`
aborts the running turn; the prompt response reports `cancelled`.

Tool calls that require approval go to the client through `session/request_permission`. A client
that reports `fs.readTextFile`, `fs.writeTextFile` or `terminal` capabilities has those calls
routed through it; otherwise Veyyon reads, writes and runs locally.

## Extension methods

Custom methods are prefixed `_veyyon/`; the older `_omp/` prefix is accepted and mapped.

| Method | Params | Returns |
| --- | --- | --- |
| `_veyyon/sessions/listAll` | `limit` (1–5000, default 1000) | Every stored session, newest first, plus `total`. |
| `_veyyon/projects/list` | | Sessions grouped by `cwd` with counts and last activity. |
| `_veyyon/chats/byCwd` | `cwd` (required), `limit` (1–500, default 100) | Sessions for one directory. |
| `_veyyon/usage` | | Provider usage reports for the active session. |
| `_veyyon/extensions` | `cwd` | The loaded extensions, minus `disabledExtensions`. |
| `_veyyon/extensions/toggle` | `providerId`, `enabled` | Enables or disables a discovery provider for this process. |
| `_veyyon/sessions/background` | `sessionId` (required) | Moves a streaming session to the background; `background` is the handoff, or `null` when no turn is streaming. |
| `_veyyon/sessions/background/list` | | The conversations running in the background, as `sessions`. |
| `_veyyon/sessions/background/cancel` | `sessionId` (required) | Aborts that background conversation's turn and waits until it is disposed. |
| `speech.models.list` | | The on-device speech model catalog. |

An unknown method fails with `Unknown ACP ext method`.

### Background sessions

`_veyyon/sessions/background` stops `session/update` notifications for the session while its turn
keeps running. The pending `session/prompt` resolves when the turn ends, with the turn's own stop
reason. `session/prompt`, `session/cancel` and the config methods fail for the session, and
`session/close` leaves it running. `session/load` or `session/resume` with the same `cwd`
re-attaches the live session; notifications resume from the next event, and `session/load` first
replays the history written so far.

The handoff is `{ sessionId, sessionFile, streaming, displaced, message }`. `streaming` is true: only
a session with a streaming turn moves. `displaced` lists the session ids of older conversations
stopped to stay within `session.backgroundLimit`. Each listed conversation
is `{ sessionId, sessionFile, title, detachedAt, streaming, stopping }`. A background conversation
ends when its turn and its background jobs finish. Closing the connection stops the conversations
it moved to the background.

## Exit

The process exits `0` when the client closes the connection. Other codes follow
[Exit codes](./exit-codes.md).
