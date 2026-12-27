# Daily Self-Improvement Turn and Tool Telemetry

Veyyon's daily self-improvement pipeline (`packages/coding-agent/src/debug/daily-improvement/`) turns
consented, redacted runtime turn and tool telemetry (`turn/tool start -> tool result -> visible outcome/stop`)
into deterministic cohort-isolated findings and daily UTC digests while staying dry-run by default.

Parent design contract: `Wladefant/superboard#1470` and its research-informed design amendment.
Tracking issue: `Wladefant/veyyon#700`.

## Inventory of Inspected Veyyon Sources

| Surface | Owning module | Role in pipeline |
| --- | --- | --- |
| OTLP trace export bootstrap | `packages/coding-agent/src/telemetry-export.ts` | Registers `NodeTracerProvider` only when an `http/protobuf` OTLP endpoint is configured |
| Agent loop OTEL spans & capture gate | `packages/agent/src/telemetry.ts` | Emits `invoke_agent`, `chat`, `execute_tool`, `handoff`; enforces `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=none` |
| Local JSONL session storage | `kernel/src/session/session-storage.ts` | Persists session headers, lifecycle transitions, tool start markers, tool result metrics, and exit diagnostics |
| SQL session storage | `kernel/src/session/sql-session-storage.ts` | Keyset-cursor `(mtime_ms, path)` scan over `veyyon_session_files` |
| Exit diagnostics | `kernel/src/session/exit-diagnostics.ts` | Parses `session_exit` (`normal` / `signal` / `fatal` / `process_exit`) and pending tool calls |
| Failed turn replay safety | `packages/coding-agent/src/session/failed-turn.ts` | Classifies replay-safe vs side-effecting failed turns |
| Storage maintenance / GC | `packages/coding-agent/src/commands/gc.ts` | Independent session storage maintenance; untouched by the telemetry loop |
| Session heartbeat | `packages/utils/src/session-heartbeat.ts` | Process liveness and memory heartbeat |
| Raw credential persistence protection | `Wladefant/veyyon#682` | Verified merged on `main` via PRs `#683`, `#750`, `#765`, and `#1366` (`DEFAULT_CREDENTIAL_PERSISTENCE_GATE`); callers may still re-engage `rawPersistenceHold: true` fail-closed |

## Module Layout

- `packages/coding-agent/src/debug/daily-improvement/schema.ts`: Closed Schema v1 validator (`validateEvent`),
  RFC 9562 UUIDv7 generator (`generateUuidV7`, `deterministicUuidV7`), event-time-epoch HMAC-SHA256
  `actor_key` pseudonymization (`pseudonymizeActorKey`), linear-time privacy canary detector
  (`detectPrivacyCanary`), `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=none` guard
  (`assertOtelContentCaptureDisabled`), and fail-open `BoundedTelemetryEmitter`.
- `packages/coding-agent/src/debug/daily-improvement/consent.ts`: Purpose-specific `daily_improvement` v1
  consent gate (`evaluateConsent`), Issue `#682` fail-closed gate, production activation dormancy guard,
  and isolated cohort thresholds (`qa`/`operator`/`synthetic` = `1`, `real_user` = `3`).
- `packages/coding-agent/src/debug/daily-improvement/sources.ts`: Bounded adapters for Veyyon JSONL
  sessions (`readSessionJsonlFiles`), SQL session storage (`readSqlSessionStorage`), OTLP GenAI spans
  (`adaptOtlpSpans`), and Schema v1 JSONL streams (`readSchemaEventsJsonl`) over UTC `[end - 24h, end)`.
- `packages/coding-agent/src/debug/daily-improvement/aggregate.ts`: Deterministic denominators, sampled-trace
  exclusion, expected-rejection separation, incomplete-session detection, dependency-separated versioned
  fingerprints, single-event restricted privacy/integrity incident routing, cheap Luna/Flash model budget
  limits (`$1/day`, `5m`, `50k` events, `20k` in / `2k` out, `1` call/UTC day, zero credentials/tools),
  actor-free prompt bundle, and prompt-injection-resistant proposal validation.
- `packages/coding-agent/src/debug/daily-improvement/publisher.ts`: Single-writer PID-liveness lock with
  race-safe stale-lock reclamation, `@veyyon/utils/atomic-write` (`followSymlinks: false`) persistence,
  versioned state and crash-safe outbox with publication-key reconciliation, header-only marker
  deduplication, live consent/hold checks before every external publish or restricted-incident write,
  max `5` new issues/day and max `1` update/issue/day caps, no auto-reopening of closed issues,
  uncertain semantic-overlap triage reporting, isolated dry-run digests (never advancing watermarks),
  and canonical `lstat`+`realpath`-verified telemetry-store-only retention pruning.
- `packages/coding-agent/src/debug/daily-improvement/runner.ts`: Dry-run-by-default orchestrator
  (`runDailyImprovementLoop`).
- `scripts/daily-improvement-loop.ts`: Offline dry-run CLI entrypoint.

## Privacy, Retention, and Activation Boundary

1. `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT` must remain strictly `"none"`. Any span carrying
   content-bearing attributes (`gen_ai.input.messages`, `gen_ai.output.messages`, `gen_ai.system_instructions`,
   `gen_ai.tool.call.arguments`, `gen_ai.tool.call.result`, `pi.gen_ai.request.messages`,
   `pi.gen_ai.response.text`) fails closed and marks coverage `"unknown"`.
2. Raw prompt text, assistant prose, tool arguments, tool outputs, code diffs, DOM trees, credentials,
   emails, URLs, and personal paths are excluded at source adaptation and blocked by privacy canary checks
   before prompt bundles, digests, or issues.
3. `actor_key` is treated as pseudonymous personal data, scoped by product, tenant, and event-time epoch,
   and stripped from model prompt bundles and GitHub outputs.
4. Scoped retention caps apply strictly inside the dedicated telemetry store (`storeDir`):
   - `events/`: 14 days maximum
   - `extracts/`: 7 days maximum
   - `digests/`: 90 days maximum
   - Existing Veyyon session journals, SQLite databases, and diagnostic logs are never modified or deleted.
5. **Activation boundary:** This implementation ships strictly offline and dry-run by default. Enabling live
   production collection, external real-user telemetry, live model credentials, GitHub publication, or
   scheduled jobs requires separate explicit deployment authorization and verified consent collection.

## Linked Harness Work and Explicit Exclusions

- Linked harness learning work: `Wladefant/superboard#837`, `Wladefant/superboard#838`–`#841`, and
  `Wladefant/veyyon#617`.
- Explicitly excluded scopes: tool-failure corpus (`Wladefant/veyyon#695`), context census
  (`Wladefant/veyyon#696`), schema compaction (`Wladefant/veyyon#697`), rule ownership
  (`Wladefant/veyyon#699`), and harness scan (`Wladefant/superboard#1479`).
