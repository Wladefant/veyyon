# launch

> Launch and control long-running project processes shared by every veyyon instance of one profile in the same directory.

## Source
- Tool: `packages/coding-agent/src/tools/shell/launch.ts`
- Broker client: `packages/coding-agent/src/launch/client.ts`
- Broker runtime: `packages/coding-agent/src/launch/broker.ts`
- Veyyon process presence: `packages/coding-agent/src/launch/presence.ts`
- Protocol: `packages/coding-agent/src/launch/protocol.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/launch.md`

## When to use it
Use `launch` for processes that stay alive after one tool call or need later interaction:
- web development servers and file watchers
- debuggers such as lldb and gdb
- REPLs and interactive application consoles
- local services whose logs or readiness must be observed

Use `bash` for commands that finish. Async bash remains appropriate for finite commands that need no later stdin; it is not a process supervisor.

## Operations

| Operation | Purpose | Main fields |
| --- | --- | --- |
| `start` | Launch a named process. | `name`, `application`, `args`, `env`, `cwd`, `pty`, `ready`, `restart`, `persist`, `detached` |
| `list` | Snapshot every managed process in the current project scope. | none |
| `logs` | Read, filter, or follow captured combined output. | `name`, `lines`, `head`, `grep`, `follow`, `cursor`, `timeout` |
| `wait` | Wait for readiness, exit, or an output regex. | `name`, `for`, `pattern`, `timeout`, `expectedId`, `expectedGeneration` |
| `send` | Write stdin, terminal keys, or a process signal. | `name`, `text`, `enter`, `keys`, `signal`, `expectedId`, `expectedGeneration` |
| `stop` | Gracefully terminate the managed process tree, then hard-kill if needed. | `name`, `timeout`, `expectedId`, `expectedGeneration` |
| `restart` | Stop and relaunch using the retained launch specification. | `name`, `expectedId`, `expectedGeneration` |
| `describe` | Show the retained launch specification and live state. | `name` |

Names are stable and unique within one profile's project directory. Two profiles in the same directory have separate brokers and separate names. A live name must be stopped or restarted; starting a completed name creates a new launch and rotates its prior output log.

## Starting and readiness
`application` and `args` are separate fields, so callers do not need shell quoting:

```json
{
  "op": "start",
  "name": "web",
  "application": "bun",
  "args": ["run", "dev"],
  "ready": {
    "log": "Local:.*http",
    "port": 5173,
    "timeout": 30
  }
}
```

Defaults:
- `cwd`: current coding-agent session directory
- `args`: `[]`
- `env`: `{}` over the broker's inherited environment
- `pty`: `true`
- `restart`: `no`
- `persist`: `false`
- `detached`: `false`
- readiness timeout: 30 seconds

`detached: true` implies `persist: true`, forces `pty: false`, and disables stdin. Its process survives broker shutdown and every veyyon exit; a later broker reconnects to its records for logs and explicit `stop`.

`ready.log` is a regular expression matched against captured output. `ready.port` probes TCP at `ready.host` (default `127.0.0.1`). When both are present, both must pass. A readiness timeout leaves the process running and returns its current state so the caller can inspect logs or stop it.

Without a readiness condition, a successfully created process enters `running`. With readiness configured, it moves `starting` → `ready`; launch or nonzero-exit failures move to `failed`.

## Logs and following
stdout and stderr are captured into one ordered stream when possible. PTY output is naturally combined.

```json
{"op":"logs","name":"web","lines":100}
{"op":"logs","name":"web","grep":"error|warn","lines":50}
{"op":"logs","name":"web","follow":true,"cursor":1842,"timeout":30}
```

Each logs result returns a byte cursor. `follow: true` waits until output advances beyond the supplied cursor, the process exits, or the timeout elapses, then returns a fresh window. `head: true` reads from the beginning; the default reads the tail.

The broker keeps a 25 MiB current log and one 25 MiB rotated log while it owns a process's output stream. A detached process writes directly to its disk log so it survives broker exit; output is not rotated while no broker is running.

## Input and signals

```json
{"op":"send","name":"debugger","text":"breakpoint set --name main"}
{"op":"send","name":"debugger","text":"run"}
{"op":"send","name":"debugger","keys":["CTRL_C"]}
```

`enter` defaults to true when `text` is present. Supported keys are `ENTER`, `TAB`, `ESCAPE`, `CTRL_C`, `CTRL_D`, `UP`, `DOWN`, `LEFT`, and `RIGHT`. Supported signals are `SIGINT`, `SIGTERM`, `SIGHUP`, `SIGQUIT`, and `SIGKILL`.

All project clients may observe the same managed process. Input is one shared stream: each send operation is serialized, but two clients writing independently still address the same process stdin.

The broker refuses text and keys to recognized shells, including PowerShell and
cmd, even when the input is split across clients. Use `bash` for a complete command
or launch the receiving program directly. Signal-only requests still work.

## Cross-instance lifecycle
Every veyyon session registers its process in the canonical project scope of its profile. The first `launch` call starts a detached broker over a private socket; later `launch` calls from any registered veyyon process of the same profile connect to the same broker and see the same names, logs, and state.

Each process-shared client also registers its owner in the canonical project it contacts, before connecting to the broker. This keeps launched processes alive after a workdir change, even when Main started elsewhere. Closing the shared clients removes only their registrations.

Runtime data lives under `~/.veyyon/profiles/<profile>/run/daemons/<project-key>/`, where `<project-key>` is a hash of the profile's agent directory and the project directory:

| Path | What it holds |
| --- | --- |
| `broker.sock` | The broker's listening socket. On Windows there is no file here: the broker listens on the named pipe `\\.\pipe\veyyon-daemon-<project-key>` instead. |
| `broker.token` | The shared secret, mode `0600`. The first client to need it creates it; the broker reads it at startup and rejects a request that does not present it. |
| `broker.pid` | The lease that elects one broker per project. A process claims the broker role by creating this file exclusively, and a stale file whose PID is dead is reclaimed by the next starter. |
| `clients/<pid>-<uuid>.json` | One entry per live veyyon process holding the project open. |
| `daemons/<name>/meta.json` | One managed process's persisted snapshot and spec, reread when a broker recovers. |
| `daemons/<name>/output.log` | That process's captured output. |
| `daemons/<name>/output.previous.log` | The log kept from before the last rotation. `logs` reads both files so a request spanning a rotation is still answered in order. |
| `daemons/<name>/process.pid` | That process's PID. Distinct from `broker.pid`, which is the broker's own lease. |

These names are a contract between separate processes, so they are declared in exactly one place in the source (`src/launch/paths.ts`) and every reader and writer asks it for a path. Renaming one is a break for any broker already running against the old layout.

A process-shared client destroys its socket after no pending requests remain for its idle grace period (default 3,000 ms). It retains the client object in memory. New calls reconnect automatically. Independent clients keep their sockets until closed, unless their caller sets `idleDisconnectMs`.

After the last tool socket disconnects, the broker evaluates managed processes. An idle empty broker manages no nonterminal processes. It ignores live project presence and exits after its idle grace period.

When active non-persistent processes exist, live veyyon PIDs keep them running even when those sessions make no active launch calls. Dead PIDs are removed. Once every veyyon process exits, the broker waits three seconds, stops non-persistent managed processes, and exits. This PID check works even if a veyyon process dies without cleanup.

A connected client holds the broker up only while the broker runs a managed process that ends with it. Once nothing it started is still running, `detached` processes aside, the broker exits three seconds after its last request whether or not clients are connected. Before it exits it sends every connection a notice and acts on no further request. A client sends each request the old broker left unanswered, and its next request, to a new broker, which it starts once the old one has released `broker.pid`.

`persist: true` explicitly opts a managed process out of last-client teardown. A broker with a live persistent process remains available without clients until another veyyon reconnects and stops it, or until the persistent process ends on its own. The non-persistent processes beside it are still stopped at the idle grace, recorded as `terminated-by=idle-reaper`; once the persistent process ends, the broker re-arms the same grace and exits. Broker recovery terminates stale recorded children and preserves their records as exited instead of adopting an unknown process state.

A process that dies to a signal nothing in veyyon sent is recorded as `terminated-by=external-signal` with the signal name (`SIGKILL`, `SIGTERM`), under a PTY and under pipes alike; the PTY run reports the signal from the child's wait status rather than the shell's exit code.

## Restart policies
- `no`: never restart automatically (default)
- `on-failure`: restart after a nonzero exit or runtime failure
- `always`: restart after any unexpected exit

Automatic restarts use bounded exponential backoff up to 30 seconds. Explicit `stop` suppresses restart. `restart` always reuses the retained application, arguments, environment, working directory, PTY, readiness, persistence, and detached settings.

## Guarded identity and incarnation control
Control operations (`send`, `stop`, `wait`, `restart`) accept optional incarnation guards to guarantee operations act only on the intended daemon instance:
- `expectedId`: the expected launch UUID (`id` from `DaemonSnapshot` / `DaemonCompletionRecord`).
- `expectedGeneration`: the expected monotonic incarnation counter (`generation` from `DaemonSnapshot`, a positive safe integer).

### Guard rules and validation
- `expectedId` and `expectedGeneration` must be supplied together. Omitting either while supplying the other throws `expectedId and expectedGeneration must be supplied together`.
- `expectedId` must be a non-empty string.
- `expectedGeneration` must be a positive safe integer ($\ge 1$).
- Other operations (`start`, `logs`, `list`, `describe`, `shutdown`) do not support guarded identity; supplying guard parameters to them throws an error.
- When guards are present, the broker verifies both `snapshot.id === expectedId` and `snapshot.generation === expectedGeneration` (and that the live record has not been replaced). Any mismatch rejects the operation with `Daemon identity mismatch`.

### Incarnation generation and restart behavior
Each launch tracks a monotonic `daemon.generation` counter:
- When admitted and spawned initially, a daemon starts at `generation: 1`.
- When a live daemon restarts (via explicit `restart` or automatic restart policies `on-failure` / `always`), it retains its launch `id` but increments its `generation` ($N \to N+1$).
- Guarded operations specifying the older generation $N$ fail with `Daemon identity mismatch`.
- In-flight or pending guarded `wait` operations targeting generation $N$ reject with `Daemon identity mismatch` upon restart rather than following or waiting on the new generation.
- When a daemon terminates and a replacement is started under the same name via `start`, the replacement receives a fresh launch `id` (at `generation: 1`). Guarded operations targeting the prior `id` fail with `Daemon identity mismatch`, preventing stale callers from signaling, stopping, waiting on, or restarting the replacement.

### Probing capabilities before spawn
A live broker supporting guarded identity announces the capability in the `list` response:
- `list` tool details return `capabilities: { guardedIdentity: 1 }` (mirrored in wire `DaemonRpcResult` for `list`).
- Callers should call `list` before spawn to inspect `details.capabilities.guardedIdentity === 1`.
- This probe discovers whether the active running broker supports guarded identity before callers depend on it. Do not rely on an unverified claim about an installed runtime version: an existing background broker started before an update remains on its older binary until stopped; checking `capabilities.guardedIdentity` confirms live broker support.

### Legacy snapshots and compatibility
- Snapshots and completion records persisted before incarnation support was introduced lack the `generation` field (`generation` is `undefined`).
- Legacy snapshots missing `generation` are unguardable: they cannot satisfy guarded control operations (which require a positive safe integer `expectedGeneration`) and can only be controlled using unguarded operations.

### Wire protocol and fail-closed mechanism
- On the socket wire, guarded operations are serialized inside a discriminator envelope: `{ op: "guarded", operation: ... }` (`DaemonGuardedWireOperation`).
- Guard fields are forbidden on ordinary top-level wire operations; supplying them throws `Guard fields are not allowed on ordinary wire operations`.
- When a guarded operation is sent to an older or unpatched broker daemon that lacks incarnation guard support, the legacy broker's operation dispatcher rejects the request with `Unknown daemon operation: guarded`. This guarantees that legacy brokers fail closed immediately, rather than silently stripping the guard fields and executing an unguarded operation against an unintended process.

## Errors and limits
- Names must be 1-48 letters, numbers, dots, underscores, or hyphens.
- `ready.port` must be an integer from 1 through 65535.
- Invalid readiness, wait, or log regular expressions are rejected before use.
- Sending to a stopped managed process or to unavailable stdin is an error.
- `logs`, `wait`, and `stop` timeouts are capped at one hour by the tool.
- PTY process-group signaling is POSIX-native. Windows ConPTY accepts input and Ctrl-C; other POSIX signals become hard termination because Windows has no equivalent signal model.
- Guarded operations require both `expectedId` (non-empty string) and `expectedGeneration` (positive safe integer) together.
- Guarded identity or generation mismatch between expected parameters and the live/retained daemon throws `Daemon identity mismatch`.
- Legacy daemon snapshots missing `generation` are unguardable.
