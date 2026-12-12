# irc

> Send and receive messages between agents over a process-global mailbox bus or durable notices between registered sessions on the same host.

## Source
- Entry: `packages/coding-agent/src/tools/agent/irc.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/irc.md`
- Key collaborators:
  - `packages/coding-agent/src/task/irc-bus.ts`: process-global `IrcBus`: per-agent mailboxes, delivery, waiter matching.
  - `packages/coding-agent/src/registry/agent-registry.ts`: process-global agent directory and status.
  - `packages/coding-agent/src/registry/agent-lifecycle.ts`: revival of parked recipients on direct send.
  - `packages/coding-agent/src/session/agent-session.ts`: `deliverIrcMessage(...)`: recipient-side injection and wake turns.
  - `packages/coding-agent/src/prompts/side-channel/irc-incoming.md`: incoming-message rendering for the recipient.
  - `packages/coding-agent/src/prompts/side-channel/irc-autoreply.md`: prompt for the ephemeral auto-reply side turn (busy recipient, async disabled).
  - `packages/coding-agent/src/config/settings-domains/tools.ts`: `irc.timeoutMs`.
  - `packages/coding-agent/src/modes/terminal/controllers/event-controller.ts`: renders IRC events into chat UI.

## Artifact links

A local IRC send adds the source session to numeric `artifact://` links. The recipient reads the source store, even if its own store has the same numeric ID. Line selectors and links that already name a session stay intact. A bare numeric link still reads from the current session when used directly.

Use an absolute artifact file path for a durable `session:` notice. Those notices can cross processes, where the source store may not be registered.

## Cross-session notices

Use `irc({ op: "list" })` to see same-conversation agents **and** registered live sessions. For a session on the same host, send `{ op: "send", to: "session:project=polysimulator", message: "..." }` when the terminal owner publishes a workspace ending in `polysimulator`. The project label is the last component of its reported absolute cwd, case-insensitive for project matching; it is not verified Git project identity. For multiple worktrees or a differently named cwd, use the exact id from the roster or `session:cwd=<absolute path>`.

Session aliases resolve against live owner-only terminal records, not offline queues. Unknown and multiple matches fail with named candidates and **never** fall back to `session:all`. Explicit `session:<id>` remains usable for a previously announced offline queue; `session:all` considers every other live owner and refuses the entire send if even one does not advertise notice support. Replies are not supported by session notices (`await` is invalid). Send receipts report each live recipient's project/cwd; notices include the sending session's project/cwd snapshot when its live record exists. Live-session metadata is absent for offline or legacy owners, rather than guessed. Project names are not unique: use a session ID whenever ambiguity exists. The live roster labels each entry `notices supported`, `notices unsupported` or `notices unverified` from the loaded owner capability list; an unsupported or unverified live owner cannot receive notices even when it appears in the roster. An installed binary version is not evidence that a live session supports notices.

## Inputs

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `op` | `"send" \| "wait" \| "inbox" \| "list" \| "cancel"` | Yes | Operation. |
| `to` | `string` | `send` / `cancel` | Send to an agent, broadcast, or session notice address. Cancel takes the exact child agent ID. |
| `message` | `string` | `send` | Message body. Empty-after-trim is rejected. |
| `replyTo` | `string` | No | `send`: message id being answered. |
| `messageId` | `string` | `cancel` | Message ID from a direct send. |
| `await` | `boolean` | No | `send`: after delivery, block until the next message from that peer arrives (round-trip sugar). Invalid with `to: "all"`. |
| `from` | `string` | No | `wait`: only accept a message from this agent id. |
| `timeoutMs` | `number` | No | `wait` / `send await:true`: timeout in milliseconds; `0` waits indefinitely. Defaults to `irc.timeoutMs`. |
| `peek` | `boolean` | No | `inbox`: list messages without consuming them. |

## Outputs
- Single-shot `AgentToolResult`; no streaming updates.
- `content` is one text block:
  - `list`: `No other agents.` or `<n> peer(s):` bullets: `id [displayName · kind · status]` plus unread count, parent, and last-activity age; a footer notes that parked agents are revived automatically when messaged.
    A separate list shows the caller's own same-conversation detached children while they queue or start, and after a pre-ready failure or cancellation while the job is retained. These rows show the setup phase, registration, attachment, and whether IRC can route to the child. They do not add recipients to the live roster.
  - `send`: per-recipient delivery receipts (`injected` / `woken` / `revived` / `failed — <error>`); with `await: true`, the reply body or a clean no-reply timeout note.
    A direct send reports its message ID when it reaches the bus, even if delivery is unconfirmed.
    A local send without `await` names any unconfirmed recipients after three seconds. Their delivery may still finish. Do not resend it.
    A parent can address a detached child by its allocated agent ID before the child joins IRC. If the child is queued, starting, or registered without a session, the send fails immediately, even with `await: true`. The message is not buffered. Check the receipt's `jobId` before trying again.
  - `wait`: the consumed message as `[<msgId>] <from>: <body>` (with a reply-to tag), or `No message within <duration>.`
  - `inbox`: `Inbox empty.` or `<n> message(s):` bullets.
  - `cancel`: confirmation after the child syncs the cancellation to its journal, or an error.
- `details: IrcDetails`: `{ op, from?, to?, messageId?, receipts?, waited?, inbox?, peers? }`. `waited` is `null` when a wait timed out; `receipts` carry `{ to, outcome, error? }`.
  Startup refusals also carry a `code` (`queued_not_yet_on_irc`, `starting_not_yet_on_irc`, `registered_no_live_session`, `recipient_cancelled`, or `recipient_job_failed`), `jobId`, and explicit `accepted: false`, `retained: false`, and `delivered: false` flags. Cancelled and failed jobs are identifiable only while the job manager retains them. Broadcasts do not include unregistered jobs.
  Detached child rows are in `details.startingChildren`. If known, a startup refusal also includes `phase` and a terminal reason.

## Flow
1. `IrcTool.createIf` constructs the tool only when `isIrcEnabled` passes and the session has both an `AgentRegistry` and `getAgentId`. There is no `irc.enabled` setting: availability is derived: true for every agent (`taskDepth > 0`; a parent always exists) and for any session that can still spawn agents through the task tool. Only a top-level session with task spawning unavailable has no peers, hence no irc.
2. `execute` resolves the registry and sender id; missing either returns a text error result instead of throwing.
3. `op: "list"`: `registry.list()` minus self, minus `aborted` agents, and minus advisor-kind transcripts: `parked` peers ARE listed. Each row includes the unread count from `IrcBus.unreadCount(...)` and last activity.
4. `op: "send"` validates `to`/`message`, rejects self-sends, and rejects `await` with `to: "all"`.
5. Target resolution: broadcasts fan out to `registry.listVisibleTo(senderId)` (live peers only: `running`/`idle`; reviving every parked agent on a broadcast would be a stampede). Direct sends go through the bus unfiltered, so a parked recipient is revived.
6. `IrcBus.send(...)` is fire-and-forget: it never blocks on the recipient generating anything. Delivery by recipient status:
   - `running` → message enqueued and injected as a non-interrupting aside at the recipient's next step boundary (`AgentSession.deliverIrcMessage`, rendered from `irc-incoming.md`, persisted as an `irc:incoming` custom message), receipt `injected`. If the sender awaits a reply (`expectsReply` from `await: true`) and the recipient has `async.enabled` off, the recipient also generates an ephemeral no-tools auto-reply (`runEphemeralTurn`, the `/btw` pipeline) and sends it back over the bus with `replyTo` set, recording an `irc:autoreply` aside in its own history, a recipient blocked in a synchronous task spawn can never reach a step boundary before the sender's timeout otherwise;
   - `idle` (live session) → enqueued and a real turn is started, the message wakes the agent, receipt `woken`;
   - `parked` → `AgentLifecycleManager.global().ensureLive(to)` revives the session first, then the wake path: receipt `revived`;
   - resolution/revival failure → receipt `failed` with the error; other recipients still complete.
7. `send` with `await: true` then calls `IrcBus.wait(senderId, { from: to }, timeoutMs, signal)` and appends the reply (or a no-reply note suggesting `inbox`/`wait`) to the result. Awaited sends pass `{ expectsReply: true }` to `IrcBus.send` so a busy recipient can auto-reply (see step 6).
8. `op: "wait"` blocks until a message for the caller (optionally filtered by `from`) arrives, consumes it, and returns it. Timeout returns a clean "no message" result, not an error.
9. `op: "inbox"` drains pending messages (or peeks with `peek: true`) without blocking.
10. Timeouts resolve as `params.timeoutMs ?? irc.timeoutMs`, normalized: `0` disables the timeout, negative/non-finite values fall back to the default `120_000`, positive values are truncated and clamped to ≥ 1 ms.

## Modes / Variants
- `list`: enumerate peers with status (`running`/`idle`/`parked`), unread counts, and last activity.
- `send` direct: one exact peer id; wakes idle peers, revives parked ones.
- `send` broadcast: `to: "all"` to every live peer; parked peers are skipped.
- `send` + `await: true`: round-trip convenience: send, then wait for the next message from that peer. Marks the send `expectsReply`, enabling the busy-recipient auto-reply path when async execution is disabled.
- `wait`: block for an incoming message, optionally filtered by sender.
- `inbox`: non-blocking drain or peek.
- `cancel`: the verified direct parent withdraws one queued message before the child claims it for a turn. This does not wake or stop the child. The child needs a live session. Unknown or foreign IDs, legacy phases without a queue marker, live steering, and native completions cannot be cancelled.

## Side Effects
- Session state
  - Reads the process-global `AgentRegistry`; direct sends to parked agents revive their sessions through the lifecycle manager.
  - Persists `irc:incoming` custom messages into recipient history; replies are ordinary turns in the recipient's own session.
  - Waking an idle/parked recipient starts a real agent turn (model requests, tool use) in that recipient.
- User-visible prompts / interactive UI
  - IRC events render as transcript cards in the TUI. The agent dashboard shows per-agent unread counts on the Live roster, and its Comms view streams every message as it is sent.
- Background work / cancellation
  - A local send without `await` limits its receipt wait to three seconds. Cancelling that wait does not cancel delivery. `wait` and `await: true` can wait for a reply.
  - To withdraw a queued phase, call `cancel` separately. If cancellation cannot confirm a disk sync, retry the same cancellation by ID.
- Network
  - No IRC server connection. Woken recipients make their own model-provider calls as part of their turn.
- Filesystem
  - No direct filesystem writes in the tool itself; recipient turns persist to their session JSONL as usual.

## Limits & Caps
- Availability gates: `isIrcEnabled` (running as an agent, or task spawning available: there is no `irc.enabled` setting), an `AgentRegistry`, and a caller agent id.
- Mailboxes are bounded at 100 messages per agent (`MAILBOX_CAP` in `packages/coding-agent/src/task/irc-bus.ts`); oldest messages are dropped beyond the cap.
- `irc.timeoutMs` defaults to `120_000` and is the default `wait` / `send await:true` timeout; `0` disables the timeout, non-finite or negative values fall back to the default, positive values are truncated and clamped to at least `1` ms.
- Broadcast scope: live peers only (`running`/`idle`) via `listVisibleTo`; direct sends address any non-aborted agent, including parked ones.

## Errors
- The tool returns text errors (with `isError: true`), not thrown exceptions, for:
  - missing registry: `IRC is unavailable in this session.`
  - missing sender id: `IRC is unavailable: caller has no agent id.`
  - missing `to` / `message` on `send`
  - self-send: `Cannot send an IRC message to yourself.`
  - `await` with `to: "all"`
  - unknown op
- Per-recipient delivery failures surface as `failed` receipts with the error message; `send` is marked `isError` only when no recipient received the message.
- `wait` timeout is a normal result (`waited: null`), not an error.

## Notes
- This is IRC-like naming only: no servers, sockets, channels, or join/part state. Addressing is by exact registry agent id.
- Replies are real turns by the recipient, with one exception: an awaited send to a mid-turn recipient with `async.enabled` off triggers an ephemeral no-tools auto-reply (the old `respondAsBackground` path), because a recipient blocked in a synchronous task spawn whose batch includes the sender can never run a real turn before the sender's timeout. A recipient may otherwise keep working before answering; check `inbox` or `wait` again rather than re-sending.
- Wake-on-message is the only resume primitive: messaging a parked agent revives it (same `ensureLive` path the agent dashboard uses when you open one). The task tool has no `resume` parameter.
- Message ids are Snowflakes; pass them as `replyTo` to thread an answer to a specific message.
- Persistence is per recipient history: the sender gets receipts in the tool result; the recipient sees the injected `irc:incoming` message in its own transcript (visible via `history://<id>`).

## Cross-session notices
- `to: "session:<sessionId>"` or `to: "session:all"` (every other live session) queues a durable notice instead of an in-process message. `await` is refused.
- Code: `packages/coding-agent/src/launch/session-notices.ts`. One file per notice under `<config root>/run/notices/<sessionId>/`, written atomically: pending in the directory, `claimed/` while the recipient holds it, `delivered/` once it is in the recipient's turn. The sender's receipt is where the file is. Delivery is at least once: the recipient claims (a rename, so two readers cannot both win), puts the notice into its turn, then acknowledges it. A claim not acknowledged within 60 seconds is offered again, and the recipient drops a repeat by notice id. A file that cannot be moved stays queued and never blocks the others.
- Limits: notices expire after 24 hours and expired files do not count; bodies are limited to 8 KB; a session holds at most 100 unread ones. Old `claimed/`, `delivered/` and `expired/` files are pruned on every read. A recipient must have a live terminal owner or have announced its queue on an earlier turn, otherwise the send fails with `Unknown session`. The body is stored as written, with no secret scrubbing, as for any `irc` message; the directory is mode 0700.
- Header: every delivered notice starts with the sender, `Sent:` and `Delivered:` times in Europe/Berlin and UTC, and, when delivery lagged the send by a minute or more, the delay, for example `Delivered: 2026-10-10 17:40 Europe/Berlin (15:40 UTC), 1h35 late`.
- Expiry: a notice that is older than its delivery limit when the recipient reads it is not injected. The limit is 2 hours, or `ttlMinutes` on the send (at most 1440). The file moves to `expired/`, the sender's receipt reads `expired`, and the sender gets a `Not delivered` notice from `delivery-status` at its next read, if its queue exists. A delivery report is never reported on in turn. Notices written without `ttlMs` by older senders get the 2 hour limit.
- The driving session of the recipient reads its queue at the start of every prompt and, at most once a second, at each step boundary (`AgentSession.#pullSessionNotices`). It adds each notice to its context as a `session:notice` message and sends it to every running lane over the `IrcBus`.
- It does not wake an idle session: the notice waits for the next turn. A session whose pipe dropped, or whose terminal is gone, still gets the notice. The queue lives under the active profile's config root, like `run/terminals`, so sessions of different profiles do not see each other.
- Why a file: the terminal control pipe reaches the main agent of one live terminal only, and a request on a dropped socket fails with `Terminal owner disconnected` and is not retried. See [Wladefant/veyyon#537](https://github.com/Wladefant/veyyon/issues/537).
