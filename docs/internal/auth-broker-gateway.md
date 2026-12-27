# Auth Broker and Auth Gateway

The auth broker and auth gateway are two cooperating HTTP services that move OAuth refresh tokens and provider access tokens off developer laptops and into a single broker host.

- **`veyyon auth-broker serve`** holds the canonical SQLite credential vault, performs OAuth refreshes, and exposes a small REST API (`/v1/snapshot`, `/v1/snapshot/stream`, `/v1/credential`, `/v1/credential/:id/refresh`, `/v1/credential/:id/disable`, `/v1/credential/:id/block`, `/v1/credential/:id/blocks`, `/v1/usage`, `/v1/usage/stale`, `/v1/healthz`).
- **`veyyon auth-gateway serve`** is a forward-proxy. It accepts OpenAI Chat Completions, Anthropic Messages, OpenAI Responses, and pi-native stream requests, resolves the broker-backed credential, and dispatches through `pi-ai` provider logic. Clients (containerised veyyon, llm-git, the macOS usage widget, …) never see the access token.

Transport security between operator, broker, and gateway is delegated to the operator (Tailscale / Wireguard / reverse proxy + TLS). Every endpoint except `/v1/healthz` (broker) and `/healthz` (gateway) requires a bearer token.

**Successful REST JSON error diagnostic boundary.** Broker HTTP 200 snapshots and other JSON replies can include access tokens or API keys despite the redacted OAuth refresh slot. A malformed JSON response or one failing schema validation is rejected with the existing protocol message and HTTP status, without retaining the raw response text, JSON parser exception, or value-bearing schema summary in the throwable error. Valid JSON replies and the separate non-2xx status/body contract are unchanged.

**SSE error diagnostic boundary.** Broker snapshot streams carry access-token or API-key values even though OAuth refresh values are redacted. A stream that starts with the wrong event, carries malformed JSON, or fails event-schema validation reports a generic broker protocol error without retaining the raw `data` frame, parser exception, or value-bearing schema summary in the throwable error. A faulty broker/intermediary cannot turn invalid event data into a credential-bearing diagnostic; valid snapshot and subsequent entry/removal events are unchanged.

Source: `packages/ai/src/auth-broker/`, `packages/ai/src/auth-gateway/`, `packages/coding-agent/src/cli/auth-broker-cli.ts`, `packages/coding-agent/src/cli/auth-gateway-cli.ts`, `packages/coding-agent/src/session/auth-broker-config.ts`.

**Full-snapshot encrypted cache publication (in-process).** `writeAuthBrokerSnapshotCache` resolves each cache path to a filesystem-canonical FIFO key synchronously before admission, including existing basename/parent symlink aliases and destinations whose cache file does not exist yet. An older encrypted full snapshot cannot publish after a newer one accepted through another alias of the same stable target; failed writes release the queue and unrelated basenames remain independent. Canonical queue keys are conservatively case-folded before admission, so case-only spellings of a not-yet-created cache file serialize on case-insensitive volumes; on case-sensitive volumes, two distinct filenames differing only by case also serialize without changing their file contents. This preserves the atomic writer's path/symlink semantics, encrypted format, mode `0600`, broker token/URL binding, offline TTL and broker-only OAuth refresh. Concurrent writers in other processes, an externally retargeted alias while a write is queued, incremental SSE-only revocation durability and cross-host clock skew remain unproven.

## Data flow

```
                ┌───────────────────────────────────────────────────────────────┐
                │ broker host                                                   │
                │                                                               │
  developer ──▶ │  ┌─────────────────────────────┐    ┌────────────────────┐    │
  laptop /      │  │  veyyon auth-broker serve   │◀──▶│  SQLite agent.db   │    │
  CI / robomp   │  │  - holds refresh tokens     │    │  (canonical writer)│    │
                │  │  - background refresher     │    └────────────────────┘    │
                │  │  /v1/{snapshot,refresh,…}   │                              │
                │  └─────────┬───────────────────┘                              │
                │            │  bearer ($CONFIG_DIR/auth-broker.token)          │
                │            ▼                                                  │
                │  ┌─────────────────────────────┐                              │
                │  │  veyyon auth-gateway serve  │  RemoteAuthCredentialStore   │
                │  │  /v1/{chat,messages,…}      │  receives snapshot stream,   │
                │  │  /v1/usage,/v1/models       │  refreshes credentials by id │
                │  │  /v1/credentials/check      │  via the broker on expiry    │
                │  └─────────┬───────────────────┘                              │
                └────────────┼──────────────────────────────────────────────────┘
                             │  bearer ($CONFIG_DIR/auth-gateway.token)
                             ▼
                  gateway clients
                  (llm-git, macOS widget, robomp containers, IDE plugins, …)
                                │
                                ▼ provider request with broker-resolved credential
                  api.anthropic.com / api.openai.com / …
```

The broker is the only writer of OAuth refresh tokens. Clients (including the gateway itself) load a redacted snapshot in which every `refresh` field has been replaced with `REMOTE_REFRESH_SENTINEL`; when an access token expires the client calls `POST /v1/credential/:id/refresh` and the broker performs the refresh server-side. `RemoteAuthCredentialStore` rejects local replace/upsert/delete-by-provider mutations, with errors pointing at `veyyon auth-broker login` / `veyyon auth-broker logout`.

**Refresh-response identity boundary.** A remote store must accept the refresh response only if its credential row ID and provider equal the credential it requested, the payload is OAuth, and its refresh slot is the broker redaction sentinel. A mismatched row or a non-redacted refresh field is a broker protocol failure: no returned access token may be handed to a model and no local snapshot entry may be replaced. The broker remains the only refresh-token owner. This validation is independent of server correctness and must be covered with synthetic mismatched-ID, mismatched-provider, leaked-refresh and matching-response cases; it does not grant a remote host vault access.

**Refresh request and revocation fence.** Before invoking the broker refresh endpoint, the remote store requires the requested ID to exist in its current redacted snapshot as an OAuth grant for the requested provider; unknown IDs, wrong providers, API keys and unexpected refresh values refuse locally rather than causing a different server-side refresh. After awaiting the broker reply, the store verifies the selected row remains eligible: a row revoked mid-flight must neither return a stale access token nor reappear in the local snapshot. The broker remains the sole refresh authority; no worker obtains refresh ownership.

**Broker upload-response identity boundary.** A successful `POST /v1/credential` response carries the authoritative provider row list, but the remote store must not install an entry for a different requested provider or an OAuth entry exposing a refresh value rather than `REMOTE_REFRESH_SENTINEL`. Reject all entries before mutating the local provider view if any member fails this check; a server-side write may already have happened and needs normal broker reconciliation, not a second refresh-token owner. The existing broker normally returns only matching-provider, redacted OAuth rows; verify the fail-closed client boundary with synthetic transport replies and a genuine loopback-broker success case.

**Synchronous disable and CAS boundary.** The remote store's legacy `void deleteAuthCredential` cannot report an authoritative result synchronously: it retains a credential locally until the broker replies `ok:true`, then removes it only if no newer snapshot/edit superseded the request and reconciles with the broker. A rejected request or `ok:false` warns without optimistically hiding a still-active grant. `tryDisableAuthCredentialIfMatches` fails closed with `false` and performs no disable: the client's redacted snapshot cannot compare a current serialized broker grant or confirm an atomic broker CAS. Use awaited `deleteAuthCredentialRemote` for a confirmed individual disable; if a newer broker snapshot or local change is accepted while its disable is pending, it rejects the superseded result and retains the newer credential rather than erasing it on a late acknowledgment, then requests broker reconciliation. Remote refresh-token rotation and stale-credential arbitration remain broker-owned.

**Provider-wide revocation failure.** A remote provider logout or replacement must not return success if any broker disable request fails. Each broker-confirmed disable may remove exactly that row from the local view; a refused disable leaves its row visible, stops the remaining replace/logout operation, and forbids uploading replacement credentials until the previous grants were disabled. After any confirmed partial changes, reconcile the client with the broker. This is not an atomic transaction across grants, and an unavailable broker is an explicit error, not a completed logout or replacement.

**Provider-wide revocation supersession.** For each awaited broker disable in provider logout or replacement, retain the client's currently accepted grant if a newer snapshot or local edit arrived while that disable was pending and the same credential ID is still present. An older `ok:true` acknowledgment is not proof the newly accepted grant was revoked: abort the remaining provider operation, do not upload replacement credentials, and initiate broker snapshot reconciliation. A stream may already have removed the disabled ID; that independently observed removal may continue without reintroducing it. This is a local race fence, not a new token refresh authority.

**Failed broker credential-block upsert reconciliation.** A remote store may apply a speculative local credential block before its broker POST responds to avoid using an apparently limited account. The POST is successful only on `ok:true`; a rejected request or `ok:false` must trigger one authoritative snapshot GET even when the broker SSE stream is active, because a failed write emits no update frame. Reconciliation retires a phantom local block when the broker never recorded it. The existing accepted-state revision fence prevents an older GET from overwriting a newer block; when an unrelated SSE update supersedes that GET, make bounded fresh attempts rather than silently retaining a phantom block. When overlapping writes target distinct block scopes on the same credential, failure of one scope still needs authoritative reconciliation; a newer write to the same scope supersedes the older speculative intent. Defer a failed-mutation full GET until all in-flight credential-block writes have settled, including writes to other credentials, so broker snapshots cannot erase pending speculative protection before its POST commits. Bound the GET retries across intervening stream changes and writes; exhausted retries or a failed GET retain conservative local state and warn rather than claiming synchronization. The broker alone owns refresh tokens and credential grants.

**Pending block mutation versus an incoming broker read.** A full broker GET or SSE entry can describe a credential before that credential's speculative local block POST has committed. While any block mutation for that credential remains outstanding, the remote store preserves its locally speculative safety blocks **and** accepts newly broker-authoritative blocks for separate provider/scope keys. On a shared key it retains the stricter active block deadline rather than shortening an unsettled restriction. Non-block broker fields and actual credential-removal events still apply. These combined blocks are conservative in-memory protection, **not** confirmed broker mutation results: the client queues one canonical full-snapshot reconciliation after *all* outstanding block writes across credential IDs settle, including when SSE appears active but is stalled. This reconciliation removes speculative restrictions the broker did not accept while preserving separate peer-committed scopes. Once no block mutation is pending, ordinary broker frames apply without this overlay. Negative or missing POST acknowledgments still reconcile by the established bounded failure path. This is a transient in-memory safety fence, not an additional credential or refresh authority.

**Broker credential-block deletion confirmation.** A remote store keeps its currently known credential blocks and reconciliation deadlines until the broker confirms the DELETE; a failed request must not optimistically unblock a credential while the broker still considers it blocked. A delayed successful DELETE can clear the old local block only if no newer local or broker state was accepted while it was in flight; otherwise normal SSE/poll reconciliation decides the resulting block state. This preserves the synchronous store API and does not grant the worker authority to refresh OAuth credentials. If the broker committed a deletion but its HTTP acknowledgment was lost, a failed DELETE must also attempt an authoritative snapshot GET even while SSE appears active: a stalled stream cannot retire a phantom local block. A superseded GET is retried up to a fixed bound so unrelated SSE activity does not silently prevent reconciliation. A successful delete-all acknowledgement waits for other in-flight block mutations before reconciling instead of erasing a newer or still-pending block. A negative acknowledgment leaves a real broker block intact after the same reconciliation; failure to fetch retains the conservative block and warns.

**Post-refresh snapshot reconciliation.** A refresh may await a non-streaming full-snapshot pull after the broker's reply. Validate the selected OAuth row again after that await: a row removed by the new snapshot must not release its earlier access token. If the selected row's access changed to a different value from both the pre-request view and this reply, the reply has been superseded and must not overwrite the newly observed access. The suspect-credential refresh path also checks for supersession after its awaited broker reply and refuses to overwrite a newer locally observed broker token. A failed snapshot pull still reports a stale view, rather than transferring refresh ownership or treating an unobserved revocation as fact.

**SSE reconnect and broker restart ordering.** Each new SSE connection begins with a complete broker snapshot. Its initial generation may be lower than the locally cached one after a legitimate broker restart, so the client accepts that first frame as the new connection's authoritative baseline only when no other local snapshot or SSE update was applied while the connection was opening. A superseded first frame is discarded by abandoning and reconnecting the stream, not by installing stale credentials. An equal-generation initial frame containing the *same effective credential/refresher state* is not new progress merely because it arrives on a fresh connection: it uses the existing subsequent-frame no-progress comparison, leaving the idle canonical-GET deadline intact. A genuinely changed equal-generation first frame and a legitimate lower-generation restart baseline still apply. Subsequent frames on an established connection retain their generation-order guard. This applies the same local revision fence used for delayed full GETs without making numeric broker generations comparable across restarts.

**Idle SSE snapshot reconciliation.** A remote broker reader starts a cancellable, request-timeout-bounded canonical snapshot GET verifier **while establishing the SSE stream, before the first decoded frame**. It checks at the existing 60-second cadence whenever no accepted snapshot or data delta has arrived for that interval. This also bounds a stale credential view while the initial SSE handshake/body stalls without producing a frame; it does **not** cause the stalled transport itself to fall back to long-poll. Comment-only heartbeat frames are not delivered to the remote-store consumer, and a silent half-open established connection likewise cannot suppress canonical reconciliation. A data frame with changed credential/refresher state (even at the same broker generation) resets the idle interval; volatile broker-computed `rotatesInMs` and `nextSweepInMs` countdowns do **not** by themselves indicate state progress, while genuine `enabled`, `intervalMs`, `skewMs`, credential and safety-block changes still do. Wire snapshots retain their original countdown values for expiration decisions; same-generation replays of an unchanged full snapshot (including reordered credential rows), already-present entry or already-absent removal do not count as progress or supersede an in-flight GET. This equality uses the effective view with locally pending safety blocks retained, so an old broker frame that omits an uncommitted local block cannot repeatedly masquerade as new progress. Elapsed idle duration uses a monotonic clock so a backward wall-clock correction cannot suspend verification, while broker credential-rotation/expiry remains wall-clock based. A relay that continuously alternates *different* schema-valid stale states still requires an authoritative sequencing/freshness policy; this no-progress guard alone is not proof of liveness against that stronger relay fault. A superseded canonical GET cannot overwrite a newer SSE frame because the applied-state revision fence is retained. Pending safety blocks remain protected. Failed GETs retain the last known local restrictions and report stale state, retrying on the next cadence rather than spinning; they **do not prove revocations have arrived**. A clean SSE EOF (including one with no first frame) is treated as a failed connection using the existing bounded backoff; after the monotonic idle deadline, the consumer also performs one canonical GET before reconnecting, so repeated short empty SSE responses cannot prevent reconciliation by continuously canceling per-connection watchdogs. This does not prove liveness against a proxy that repeatedly sends different stale payloads or a hung snapshot GET. Initial SSE response/error-body deadlines, correct 404 fallback, and a fully unreachable broker remain separate transport/outage acceptance requirements. No client-side OAuth refresh ownership, automatic provider fallback, or change to snapshot-cache defaults is introduced.

**Long-poll broker restart generation collisions.** Broker snapshot generation is process-local and may repeat numerically across a restart even when canonical credential rows have changed. A stream-disabled worker (or one that permanently fell back to polling after a 404 stream response) normally uses a 30-second conditional snapshot GET. If no new broker state has been accepted for the existing monotonic 60-second freshness interval, the background poll uses an unconditional canonical snapshot GET instead, so repeated 304 responses at a coincidentally equal generation cannot hide a peer revocation indefinitely. The accepted-state revision fence still rejects a stale in-flight GET, and no client obtains broker OAuth refresh authority. A relay that returns a conditional 304 earlier than the requested 30-second wait cannot hot-loop the worker: it paces the unused long-poll window only until the earlier monotonic canonical-verification deadline, and aborts that pacing on shutdown. A genuinely changed conditional 200 response applies immediately, including same-generation credential and refresh-policy changes; a repeated equal-generation 200 with only volatile timestamps or countdowns is instead treated as no progress and paced like an early 304, without postponing the canonical GET. This comparison preserves locally pending safety blocks and ignores credential row ordering while retaining the broker wire snapshot unchanged. An unconditional canonical 200 always applies even after a broker generation collision; an invalid 304 to that canonical read is treated as a failed verification with existing bounded backoff, not as fresh broker truth. This does not make a held network response or unreachable broker available, does not persist generation epochs, and is not proof of installation or second-host acceptance.

**Explicit snapshot refresh status.** `RemoteAuthCredentialStore.refreshSnapshot()` requests an unconditional broker snapshot. An unexpected HTTP 304 is a protocol failure and rejects the refresh promise without changing local credentials or reporting a successful reconciliation; only a full validated HTTP 200 can establish a new canonical view. This is distinct from ordinary conditional long-poll 304 responses and does not change offline snapshot cache defaults or broker refresh ownership.

**Full snapshot generation consistency.** The broker returns each full HTTP 200 snapshot with a strong ETag carrying the same generation as the schema-validated response body. The client refuses an inconsistent ETag/body pair rather than recording an applied generation different from the credential snapshot. A missing or unusable ETag still falls back to the validated body generation, and an unchanged conditional HTTP 304 retains its existing behavior. This protects the worker from a broken intermediary's conflicting metadata without delegating broker credential or OAuth refresh authority.

## auth-broker

### CLI

```
veyyon auth-broker serve     [--bind=host:port]                    # boot the broker
veyyon auth-broker token     [--regenerate] [--json]               # print or rotate the bearer token
veyyon auth-broker login     [<provider>] [--via=user@host] [--dry-run]
veyyon auth-broker logout    [<provider>]
veyyon auth-broker list      [--json]
veyyon auth-broker import    <file|dir> [--provider=<id>] [--include-disabled] [--dry-run] [--json]
veyyon auth-broker migrate   --from-local [--include-oauth] [--include-env] [--dry-run] [--json]
veyyon auth-broker status    [--json]
```

- `serve` opens the active SQLite credential store at `getActiveAuthDbPath()` (the machine-wide shared store when profile sharing is on, otherwise the profile's `agent.db`) and binds an HTTP listener (default `127.0.0.1:8765`). On startup a token is ensured at `<config-dir>/auth-broker.token` (mode `0600`, `0700` parent dir). The background refresher refreshes any OAuth credential whose `expires - Date.now() < refreshSkewMs` (default 5 min) every `refreshIntervalMs` (default 60 s).
- `token` prints the cached bearer or generates a new one. `--regenerate` rotates it.
- `login [<provider>]` runs the per-provider OAuth flow locally, when no provider is supplied, it falls back to an interactive numbered picker. With `--via=user@host` it shells out `ssh -L <callback-port>:127.0.0.1:<callback-port> user@host veyyon auth-broker login <provider>` so the OAuth callback hits the local browser but the credential is written on the broker host (`--via` requires `<provider>`). Callback ports come from each provider registry entry's `callbackPort`: `anthropic:54545`, `openai-codex:1455`, `google-gemini-cli:8085`, `google-antigravity:51121`, `gitlab-duo:8080`, `gitlab-duo-agent:8080`, `devin:59653`. The OAuth dance is driven in-process via `AuthStorage.login()`, there is no longer a `pi-ai` bin to spawn.
- `logout [<provider>]` deletes every credential row for `<provider>`. With no argument it shows an interactive numbered picker of currently-stored providers.
- `list` enumerates every registered OAuth provider id/name (the union of built-ins + `registerOAuthProvider` custom providers). `--json` emits a machine-readable array.
- `import <file|dir>` imports CLIProxyAPI-style JSON credentials into the local SQLite store. Maps `type` field → veyyon provider (`claude → anthropic`, `codex → openai-codex`, `gemini → google-gemini-cli`, `antigravity → google-antigravity`, `gemini-cli → google-gemini-cli`).
- `migrate --from-local` uploads local SQLite credentials to the configured broker (`POST /v1/credential`). Local API keys are included by default; local OAuth rows are skipped unless `--include-oauth` is set; environment-derived API keys are skipped unless `--include-env` is set. Re-runs are idempotent against the broker snapshot.
- `status` health-pings the configured remote broker.

### Endpoints

| Method   | Path                         | Auth   | Purpose                                                 |
| -------- | ---------------------------- | ------ | ------------------------------------------------------- |
| `GET`    | `/v1/healthz`                | none   | Liveness + version                                      |
| `GET`    | `/v1/snapshot`               | bearer | Redacted snapshot (refresh tokens replaced by sentinel) |
| `GET`    | `/v1/snapshot/stream`        | bearer | SSE snapshot stream with delta events and keepalives    |
| `POST`   | `/v1/credential`             | bearer | Upsert one OAuth or API-key credential                  |
| `POST`   | `/v1/credential/:id/refresh` | bearer | Force-refresh one OAuth credential                      |
| `POST`   | `/v1/credential/:id/disable` | bearer | Disable one credential with a recorded cause            |
| `POST`   | `/v1/credential/:id/block`   | bearer | Upsert a usage block (provider key, scope, until)       |
| `DELETE` | `/v1/credential/:id/blocks`  | bearer | Delete every usage block on one credential              |
| `GET`    | `/v1/usage`                  | bearer | Aggregate `UsageReport[]` across credentials            |
| `POST`   | `/v1/usage/stale`            | bearer | Invalidate the broker's usage-report cache              |

Requests use `Authorization: Bearer <token>`. Both the broker and the gateway compare the presented token against an in-memory allow-list with a timing-safe comparison (`BearerAllowList`, `packages/ai/src/utils/http-server.ts`).

### Background refresher

`AuthBrokerRefresher` iterates active OAuth credentials at `refreshIntervalMs` cadence and refreshes any within `refreshSkewMs` of expiry. Refreshes are single-flighted per credential id inside `AuthStorage`, so a manual `POST /v1/credential/:id/refresh` and a background sweep share one upstream attempt. Failures are classified by `isDefinitiveOAuthFailure`:

- **definitive failures** (`invalid_grant`, `invalid_token`, `revoked`, unauthorized refresh-token, 401/403 not from a network blip): `AuthStorage.refreshCredentialById` disables the row with a compare-and-set, only when no peer refresh or login rotated it first, so the next snapshot pull surfaces a clean delete on the client;
- **transient failures** (timeout / ECONNREFUSED / fetch failed): left in place for the next sweep.

## auth-gateway

### CLI

```
veyyon auth-gateway serve   [--bind=host:port] [--no-auth]
veyyon auth-gateway token   [--regenerate] [--json]
veyyon auth-gateway status  [--json]
veyyon auth-gateway check   [--strict] [--json]
```

- `serve` requires `VEYYON_AUTH_BROKER_URL` (or `auth.broker.url` in `config.yml`): the gateway is itself a broker client. It calls `AuthBrokerClient.fetchSnapshot()`, wraps it in `RemoteAuthCredentialStore`, and constructs an `AuthStorage` that resolves access tokens through the broker. Default bind is `127.0.0.1:4000`. The gateway token is stored at `<config-dir>/auth-gateway.token` (`0600`); `--no-auth` disables the bearer check entirely (loopback-only use).
- `token` / `status` manage and inspect the gateway bearer token and upstream broker readiness.
- `check` probes broker-backed credentials through the gateway store. Without `--strict` it uses provider usage probes; `--strict` also exercises each credential against its chat-completion endpoint and can consume a small amount of quota.

### Endpoints

| Method | Path                    | Auth   | Purpose                                                      |
| ------ | ----------------------- | ------ | ------------------------------------------------------------ |
| `GET`  | `/healthz`              | none   | Liveness + version                                           |
| `GET`  | `/v1/usage`             | bearer | Aggregate `UsageReport[]` (proxied through `AuthStorage`)    |
| `GET`  | `/v1/models`            | bearer | Bundled-model catalog filtered to providers with credentials |
| `GET`  | `/v1/credentials/check` | bearer | Per-credential auth health probe                             |
| `POST` | `/v1/chat/completions`  | bearer | OpenAI Chat Completions wire format                          |
| `POST` | `/v1/messages`          | bearer | Anthropic Messages wire format                               |
| `POST` | `/v1/responses`         | bearer | OpenAI Responses wire format                                 |
| `POST` | `/v1/pi/stream`         | bearer | Native `pi-ai` stream wire format                            |

The model id is read from the top-level `model` field for foreign wire formats and from the pi-native request body for `/v1/pi/stream`. The gateway picks the first bundled `Model<Api>` matching that id, parses the inbound wire format into a veyyon `Context`, resolves the provider credential from broker-backed `AuthStorage`, dispatches through `streamSimple()`, and re-encodes the result to the inbound format (SSE for streamed responses).

There is no raw provider passthrough path. All supported routes go through `pi-ai` provider logic so credential-specific request shaping, OAuth refresh-on-auth-error, and provider quirks stay centralized.

`idleTimeout` on the underlying `Bun.serve` is set to `255 s` so long thinking-budget calls do not get killed by Bun’s default idle timeout.

## Usage cache: server-side 5-min jitter + client-side 15 s single-flight

Two layers cache the aggregate provider-usage report. Both are intentional and stacked.

### Server-side cache (broker `AuthStorage`)

`AuthStorage` caches each credential’s `UsageReport` in the broker’s SQLite store at a **5-minute per-credential TTL with ±25 % jitter**, through its `UsageReporting` collaborator (`packages/ai/src/auth-storage/usage-reporting.ts`). Anthropic and OpenAI rate-limit `/usage` aggressively per source IP, and a synchronized 5-credential fan-out trips 429s every cycle; the jitter decorrelates refresh times within a few cycles. On fetch failure the store keeps the **last-good** report for up to 24 h with a short jittered re-poll window, so a transient upstream blip never blanks out the widget.

Constants: `USAGE_REPORT_TTL_MS = 5 * 60_000` (`packages/ai/src/auth-credential-rows.ts`), `USAGE_LAST_GOOD_RETENTION_MS = 24 * 60 * 60_000` (`packages/ai/src/auth-storage/usage-cache.ts`).

### Client-side single-flight (`RemoteAuthCredentialStore`)

When the gateway (or any other broker client) calls `fetchUsageReports()` / `getUsageReport(provider, credential)`, `RemoteAuthCredentialStore` coalesces concurrent calls into a single `GET /v1/usage` round-trip and caches the result for **15 s** in memory.

- `USAGE_CACHE_TTL_MS = 15_000` (`packages/ai/src/auth-broker/remote-store.ts`).
- A single `#usageInflight` promise is shared across all callers; a per-caller `AbortSignal` is **raced** against the shared promise, not threaded into it, so one caller’s abort never cascades into a peer’s in-flight request.
- On fetch failure the rejected promise is logged and the awaited value is `null`: callers (`AuthStorage.fetchUsageReports`, `UsageReporting.reportFor`) treat a `null` report as "no usage signal for this cycle" and proceed without it. **This is the 15 s TTL fallback**: the client absorbs transient broker outages by suppressing the error, returning `null` to ranking, and re-attempting after the 15 s window.

The 15 s client window deliberately sits below the broker’s 5 min server cache, so almost every client poll is served from the broker’s already-cached value; the client cache exists to absorb the parallel fan-out generated by `CredentialRanking.rankOAuthSelections` into a single broker round-trip.

## Snapshot reply ordering

Remote broker credential readers reject a delayed full-snapshot GET when an SSE frame, another accepted GET, or a locally applied credential/usage-block mutation changed the local applied-state revision during that request, regardless of numeric broker generation. In particular, a successful broker disable must not be undone by an older GET whose HTTP response was formed before the disable; the local remover advances the fence even before a subsequent broker snapshot arrives. After a broker restart resets generation, a pre-restart response with a *higher* generation must not restore a credential removed by the newer, lower-generation snapshot. Direct refresh, long polling and wait-for-fresh calls share this fence. A lower-generation full snapshot is still accepted when no local state was applied during the request, so a restart can be reconciled safely. This ordering safeguard does not introduce worker-side refresh-token ownership or replace broker revocation.

Broker credential-upload responses have the same ordering hazard: a `POST /v1/credential` response can be delayed until after the client has accepted a newer snapshot or stream removal. The remote store fences each upload reply against the applied-state revision at the start of that upload and ignores a superseded provider list rather than restoring a revoked credential. Ordinary broker stream or snapshot reconciliation still supplies the current state; ignoring a delayed reply neither rolls back a broker write nor grants a worker refresh-token authority.

Failed credential-block reconciliation tracks all outstanding mutations by credential and scope. Failed writes to distinct scopes still require reconciliation, while a newer same-scope intent can supersede an older failed speculative update. Full broker GETs are deferred until pending block writes across credentials settle; an incoming GET or SSE entry for a currently pending credential preserves its local speculative block projection and schedules a later authoritative reconciliation. Obsolete successful POST or DELETE acknowledgments cannot trigger a premature refresh; a lone failed block still reconciles, with bounded retries after unrelated stream revisions.

## Client snapshot cache

`discoverAuthStorage()` persists the broker snapshot to `<config-dir>/cache/auth-broker-snapshot.enc` after the initial `/v1/snapshot` fetch, before the background sync starts, and after later broker-sourced full snapshots. The file is AES-256-GCM encrypted with `SHA-256(<broker bearer token>)` and authenticated with the broker URL as additional data, so changing either the token or URL makes the cache unreadable. The file is written atomically with mode `0600`.

Freshness is anchored to the broker-stamped `snapshot.generatedAt`, not local write time. Default TTL is 1 h (`VEYYON_AUTH_BROKER_SNAPSHOT_TTL_MS`); `0` disables the cache and restores the old always-fetch boot path. When the cached snapshot is still fresh, `veyyon` boots from it and skips the blocking `/v1/snapshot` query. `RemoteAuthCredentialStore` still starts its normal SSE / long-poll background sync immediately, so deleted or rotated credentials reconcile after startup, and expired OAuth access tokens still refresh through `POST /v1/credential/:id/refresh`.

If the broker is down at boot and a fresh cache exists, startup now succeeds from the cached snapshot. If the cache is missing, expired, corrupt, written for a different URL, or encrypted with a different token, startup falls back to the live fetch and fails the same way it did before if the broker is unreachable.

## Operator opt-in

The broker is **off** unless `VEYYON_AUTH_BROKER_URL` (or `auth.broker.url` in `config.yml`) is set. When set, `discoverAuthStorage` (`packages/coding-agent/src/session/auth-broker-config.ts`, delegating to `packages/ai/src/auth-broker/discover.ts`) swaps the local SQLite credential store for `RemoteAuthCredentialStore` and every API call resolves credentials through the broker.

### Environment variables

| Variable                | Purpose                                                                                                                                            | Required when                                                                                                             |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `VEYYON_AUTH_BROKER_URL`   | Base URL of the remote auth-broker (e.g. `https://broker.tailnet:8765`). Selecting this puts the client in broker mode, local SQLite is bypassed. | Any time the veyyon client should resolve credentials through a broker (and required by `veyyon auth-gateway serve`).           |
| `VEYYON_AUTH_BROKER_TOKEN` | Bearer token used for every broker endpoint except `/v1/healthz`.                                                                                  | When `VEYYON_AUTH_BROKER_URL` is set and no token is available from `auth.broker.token` or `<config-dir>/auth-broker.token`. |
| `VEYYON_AUTH_BROKER_SNAPSHOT_TTL_MS` | Freshness window for the encrypted local snapshot cache. Default `3600000` (1 h); `0` disables cache reads and writes. | Optional in broker mode. |
| `VEYYON_AUTH_BROKER_SNAPSHOT_CACHE`  | Path override for the encrypted local snapshot cache. Default `<config-dir>/cache/auth-broker-snapshot.enc` (or the XDG cache equivalent). | Optional in broker mode. |

Resolution order in `resolveAuthBrokerConfig()`:

1. `VEYYON_AUTH_BROKER_URL` env (else `auth.broker.url` from the profile's `config.yml`, else from the global `~/.veyyon/config.yml`, resolved through `resolveConfigValue`);
2. `VEYYON_AUTH_BROKER_TOKEN` env (else `auth.broker.token` from the profile's, then the global, `config.yml`, else `<config-dir>/auth-broker.token`);
3. URL set but no token resolvable → hard error pointing at the token file path.

Only the config value that supplies a key is resolved: a value an env var overrides, and the token when no URL is configured, are never passed to `resolveConfigValue`, so their `!command` does not run. A config value that resolves to an empty string counts as unset.

The gateway has no dedicated env vars, it inherits `VEYYON_AUTH_BROKER_*` because it is itself a broker client.

### `config.yml` keys

| Key                 | Default | Purpose                                                                                                                                                                            |
| ------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `auth.broker.url`   | unset   | Same as `VEYYON_AUTH_BROKER_URL`; env wins. Hidden from the settings UI. Values are resolved as a literal, an environment variable name, or `!<shell command>` to use trimmed stdout. |
| `auth.broker.token` | unset   | Same as `VEYYON_AUTH_BROKER_TOKEN`; env wins. Values are resolved the same way.                                                                                                       |

### Token files

| Path                              | Owner                                                | Mode                          |
| --------------------------------- | ---------------------------------------------------- | ----------------------------- |
| `<config-dir>/auth-broker.token`  | `veyyon auth-broker serve` (created at first start)     | `0600` in a `0700` parent dir |
| `<config-dir>/auth-gateway.token` | `veyyon auth-gateway serve` (skipped under `--no-auth`) | `0600` in a `0700` parent dir |

`<config-dir>` resolves to the active profile's root, `~/.veyyon/profiles/<profile>/` (respecting `VEYYON_CONFIG_DIR`).

## Interaction with the local API-key resolution order

The broker only owns OAuth credentials and provider-API-key credentials that were uploaded to it. The standard credential ladder in `../handbook/src/reference/models-yml.md` (`Auth and API key resolution order`) is preserved, with one addition committed alongside the gateway:

- `AuthStorage.setConfigApiKey / removeConfigApiKey / clearConfigApiKeys` let a `models.yml` `apiKey` beat a stored OAuth token **without** overriding an explicit `--api-key`. This is what allows a broker-resolved OAuth credential to be reliably shadowed by a per-environment `models.yml` config key when both are present.

## See also

- [`../handbook/src/architecture/secrets.md`](../handbook/src/architecture/secrets.md): secret obfuscation around tokens that _do_ leak through (e.g. `VEYYON_AUTH_BROKER_TOKEN` in shell output).
- [`../handbook/src/reference/models-yml.md`](../handbook/src/reference/models-yml.md): provider auth resolution order; the broker plugs in at layers 2–3 (stored credentials).
- [`../handbook/src/reference/environment-complete.md`](../handbook/src/reference/environment-complete.md): full env reference including `VEYYON_AUTH_BROKER_URL` / `VEYYON_AUTH_BROKER_TOKEN`.

*Verified against `e8092012db0ecd7c805b487c3069fdc39b583356` on 2026-12-27.*
