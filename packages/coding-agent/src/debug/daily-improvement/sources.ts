/**
 * Bounded, consent-gated Veyyon source adapters for the daily self-improvement loop:
 * - Local JSONL session storage (`~/.veyyon/profiles/<profile>/agent/sessions/`)
 * - SQL session storage (`veyyon_session_files` keyset-cursor scan)
 * - OpenTelemetry GenAI span summaries (`invoke_agent`, `chat`, `execute_tool`, `handoff`)
 * - Pre-normalized Schema v1 JSONL streams
 *
 * Every adapter enforces UTC 24-hour windowing `[end - 24h, end)`, overlap deduplication by
 * `event_id`, live consent re-checks, strict `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=none`,
 * zero raw prompt/output/argument/diff/DOM extraction, and fail-closed `unknown` coverage on any
 * corrupt, partial, truncated, or unreadable input.
 */

import * as crypto from "node:crypto";
import type * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { readSessionExit, TOOL_EXECUTION_START_CUSTOM_TYPE } from "@veyyon/kernel/session/exit-diagnostics";
import type { SessionEntry, SessionHeader } from "@veyyon/kernel/session/session-entries";
import type { SqlSessionStorageAdapter, SqlSessionStorageClient } from "@veyyon/kernel/session/sql-session-storage";
import { type ConsentDecision, type ConsentRecord, type CredentialPersistenceGate, evaluateConsent } from "./consent";
import {
	type ActorKind,
	assertOtelContentCaptureDisabled,
	type BackendEffect,
	type BoundaryName,
	DAILY_IMPROVEMENT_PRODUCT,
	DAILY_IMPROVEMENT_SCHEMA_VERSION,
	type DailyImprovementEnvironment,
	type DailyImprovementEvent,
	DEFAULT_CAPTURE_POLICY_VERSION,
	type DependencyName,
	deriveTelemetrySessionId,
	detectPrivacyCanary,
	detectSensitiveToolDocCanary,
	deterministicUuidV7,
	type ErrorCode,
	type EventKind,
	type EventOutcome,
	type FlowName,
	FORBIDDEN_OTEL_CONTENT_ATTRIBUTES,
	type IdentityUnit,
	type InvariantName,
	type OperationName,
	parseUtcIsoTimestamp,
	pseudonymizeActorKey,
	type StepName,
	validateEvent,
} from "./schema";

export const DAILY_WINDOW_MS = 24 * 60 * 60 * 1000;
export const MAX_EVENTS_PER_WINDOW = 50_000;
export const MAX_JSONL_FILE_BYTES = 4 * 1024 * 1024;
export const MAX_JSONL_LINE_BYTES = 256 * 1024;
export const MAX_FILES_PER_SCAN = 2_000;
export const MAX_TOTAL_SCAN_BYTES = 256 * 1024 * 1024;
export const MAX_OTLP_ATTR_BYTES = 64 * 1024;
export const MAX_OTLP_SPANS_PER_RUN = 100_000;
export const DEFAULT_SQL_MAX_PAGES = 200;
export const DEFAULT_OVERLAP_MS = 5 * 60 * 1000;

const SQL_TABLE_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const TRACE_ID_HEX_RE = /^[0-9a-f]{32}$/;
const SPAN_ID_HEX_RE = /^[0-9a-f]{16}$/;

export interface UtcWindow {
	readonly start: string;
	readonly end: string;
	readonly startMs: number;
	readonly endMs: number;
}

export type CoverageStatus = "complete" | "unknown";

export type SourceKind = "session_jsonl" | "sql_session" | "otlp_spans" | "schema_jsonl";

export interface SourceHealth {
	readonly source: string;
	readonly kind: SourceKind;
	readonly status: "available" | "partial" | "missing" | "unreadable" | "blocked";
	readonly filesScanned: number;
	readonly recordsRead: number;
	readonly eventsEmitted: number;
	readonly corruptRecords: number;
	readonly droppedRecords: number;
	readonly reasons: readonly string[];
}

export interface SqlCursor {
	readonly mtimeMs: number;
	readonly path: string;
}

export interface IngestWatermark {
	readonly windowEnd: string;
	readonly lastObservedAt: string | null;
	readonly sqlCursor?: SqlCursor;
}

export interface CoverageReport {
	readonly status: CoverageStatus;
	readonly identityContinuityVerified: boolean;
	readonly reasons: readonly string[];
	readonly duplicateCount: number;
	readonly outOfWindowCount: number;
	readonly corruptRecordCount: number;
	readonly orphanSessionStarts: number;
	readonly droppedCount: number;
	readonly sampledEventCount: number;
	readonly privacyViolationCount: number;
	readonly sources: readonly SourceHealth[];
}

export interface SourceIngestResult {
	readonly events: readonly DailyImprovementEvent[];
	readonly coverage: CoverageReport;
	readonly nextWatermark: IngestWatermark | null;
	readonly blockedReason: string | null;
}

export interface SessionAdapterContext {
	readonly sourceKey: string;
	readonly environment: DailyImprovementEnvironment;
	readonly build: string;
	readonly actorKind: ActorKind;
	readonly principalId?: string;
	readonly hmacSecret?: string;
	readonly tenantId?: string;
	readonly telemetrySessionSalt: string;
	readonly flow?: FlowName;
	readonly consentPurpose: string;
	readonly consentVersion: string;
	readonly observedAtIso?: string;
	readonly traceLinkByToolCallId?: Readonly<
		Record<string, { readonly traceId: string; readonly spanId: string; readonly parentSpanId?: string }>
	>;
	readonly sessionTraceId?: string;
	readonly sessionSpanId?: string;
}

/**
 * Structural OTLP span record compatible with `@opentelemetry/sdk-trace-base` `ReadableSpan`
 * as well as serialized OTLP trace summaries.
 */
export interface OtlpSpanLike {
	readonly name: string;
	readonly spanContext?: () => { readonly traceId: string; readonly spanId: string };
	readonly traceId?: string;
	readonly spanId?: string;
	readonly parentSpanContext?: { readonly spanId: string };
	readonly parentSpanId?: string;
	readonly startTime: readonly [number, number] | number | string;
	readonly endTime: readonly [number, number] | number | string;
	readonly status?: { readonly code: number; readonly message?: string };
	readonly attributes: Readonly<Record<string, unknown>>;
	readonly events?: ReadonlyArray<{
		readonly name: string;
		readonly attributes?: Readonly<Record<string, unknown>>;
	}>;
}

export interface AdaptOtlpSpansInput {
	readonly spans: readonly OtlpSpanLike[];
	readonly window: UtcWindow;
	readonly environment: DailyImprovementEnvironment;
	readonly build: string;
	readonly actorKind: ActorKind;
	readonly principalId?: string;
	readonly hmacSecret?: string;
	readonly tenantId?: string;
	readonly telemetrySessionSalt: string;
	readonly flow?: FlowName;
	readonly sampled?: boolean;
	readonly consentRecord: ConsentRecord | null | undefined;
	readonly gate?: Partial<CredentialPersistenceGate>;
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly observedAtIso?: string;
}

export interface ReadSessionJsonlFilesInput {
	readonly roots: readonly string[];
	readonly window: UtcWindow;
	readonly environment: DailyImprovementEnvironment;
	readonly build: string;
	readonly actorKind: ActorKind;
	readonly principalId?: string;
	readonly hmacSecret?: string;
	readonly tenantId?: string;
	readonly telemetrySessionSalt: string;
	readonly flow?: FlowName;
	readonly consentReader: () => ConsentRecord | null | undefined;
	readonly gate?: Partial<CredentialPersistenceGate>;
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly observedAtIso?: string;
	readonly overlapMs?: number;
	readonly maxFileBytes?: number;
	readonly maxLineBytes?: number;
	readonly maxEvents?: number;
}

export interface ReadSqlSessionStorageInput {
	readonly client: SqlSessionStorageClient;
	readonly adapter?: SqlSessionStorageAdapter;
	readonly table?: string;
	readonly cursor?: SqlCursor;
	readonly batchSize?: number;
	readonly maxPages?: number;
	readonly overlapMs?: number;
	readonly window: UtcWindow;
	readonly environment: DailyImprovementEnvironment;
	readonly build: string;
	readonly actorKind: ActorKind;
	readonly principalId?: string;
	readonly hmacSecret?: string;
	readonly tenantId?: string;
	readonly telemetrySessionSalt: string;
	readonly flow?: FlowName;
	readonly consentReader: () => ConsentRecord | null | undefined;
	readonly gate?: Partial<CredentialPersistenceGate>;
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly observedAtIso?: string;
}

export interface ReadSchemaEventsJsonlInput {
	readonly files: readonly string[];
	readonly window: UtcWindow;
	readonly environment: DailyImprovementEnvironment;
	readonly actorKind?: ActorKind;
	readonly consentReader: () => ConsentRecord | null | undefined;
	readonly gate?: Partial<CredentialPersistenceGate>;
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly maxFileBytes?: number;
	readonly maxLineBytes?: number;
	readonly maxEvents?: number;
}

/** Resolve a complete UTC 24-hour analysis window `[end - 24h, end)`. */
export function resolveUtcDailyWindow(endIso: string): UtcWindow {
	const endMs = parseUtcIsoTimestamp(endIso, "windowEnd");
	const startMs = endMs - DAILY_WINDOW_MS;
	return {
		start: new Date(startMs).toISOString(),
		end: new Date(endMs).toISOString(),
		startMs,
		endMs,
	};
}

/**
 * Parse a JSON line while rejecting duplicate object keys at any nesting depth.
 * Duplicate keys can silently flip `isError`, `outcome`, or `consent_status` under standard
 * last-key-wins decoding.
 */
export function parseStrictJsonObject(rawLine: string): Record<string, unknown> {
	if (hasDuplicateJsonObjectKeys(rawLine)) {
		throw new Error("duplicate JSON key");
	}
	const parsed: unknown = JSON.parse(rawLine);
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("expected JSON object");
	}
	return parsed as Record<string, unknown>;
}

/**
 * Linear-time structural scanner that detects duplicate keys inside any JSON object literal.
 */
function hasDuplicateJsonObjectKeys(input: string): boolean {
	const len = input.length;
	let pos = 0;

	const skipWs = (): void => {
		while (pos < len) {
			const code = input.charCodeAt(pos);
			if (code === 32 || code === 9 || code === 10 || code === 13) pos += 1;
			else break;
		}
	};

	const readString = (): string | null => {
		if (input.charCodeAt(pos) !== 34) return null;
		const start = pos;
		pos += 1;
		while (pos < len) {
			const ch = input.charCodeAt(pos);
			if (ch === 92) {
				pos += 2;
				continue;
			}
			if (ch === 34) {
				pos += 1;
				try {
					return JSON.parse(input.slice(start, pos)) as string;
				} catch {
					return null;
				}
			}
			pos += 1;
		}
		return null;
	};

	const scanValue = (): boolean => {
		skipWs();
		if (pos >= len) return false;
		const ch = input.charCodeAt(pos);
		if (ch === 123) {
			// '{'
			pos += 1;
			skipWs();
			const seen = new Set<string>();
			if (pos < len && input.charCodeAt(pos) === 125) {
				pos += 1;
				return false;
			}
			while (pos < len) {
				skipWs();
				const key = readString();
				if (key === null) return false;
				if (seen.has(key)) return true;
				seen.add(key);
				skipWs();
				if (input.charCodeAt(pos) !== 58) return false; // ':'
				pos += 1;
				if (scanValue()) return true;
				skipWs();
				if (input.charCodeAt(pos) === 44) {
					pos += 1;
					continue;
				}
				if (input.charCodeAt(pos) === 125) {
					pos += 1;
					return false;
				}
				return false;
			}
			return false;
		}
		if (ch === 91) {
			// '['
			pos += 1;
			skipWs();
			if (pos < len && input.charCodeAt(pos) === 93) {
				pos += 1;
				return false;
			}
			while (pos < len) {
				if (scanValue()) return true;
				skipWs();
				if (input.charCodeAt(pos) === 44) {
					pos += 1;
					continue;
				}
				if (input.charCodeAt(pos) === 93) {
					pos += 1;
					return false;
				}
				return false;
			}
			return false;
		}
		if (ch === 34) {
			readString();
			return false;
		}
		// Number / boolean / null primitive
		while (pos < len) {
			const code = input.charCodeAt(pos);
			if (code === 44 || code === 125 || code === 93 || code === 32 || code === 9 || code === 10 || code === 13) {
				break;
			}
			pos += 1;
		}
		return false;
	};

	return scanValue();
}

function sha256Hex(input: string): string {
	return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

function resolveActorIdentity(
	context: Pick<SessionAdapterContext, "actorKind" | "principalId" | "hmacSecret" | "tenantId">,
	occurredAtIso: string,
): { readonly actorKind: ActorKind; readonly actorKey: string; readonly identityUnit: IdentityUnit } {
	if (context.actorKind === "unknown" || !context.principalId || !context.hmacSecret) {
		return { actorKind: context.actorKind, actorKey: "unknown", identityUnit: "unknown" };
	}
	const actorKey = pseudonymizeActorKey({
		principalId: context.principalId,
		secret: context.hmacSecret,
		tenantId: context.tenantId,
		occurredAt: occurredAtIso,
	});
	return { actorKind: context.actorKind, actorKey, identityUnit: "principals" };
}

function resolveTimestampMs(value: unknown): number | null {
	if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
		return Math.floor(value);
	}
	if (typeof value === "string" && value.trim().length > 0) {
		const parsed = Date.parse(value);
		if (Number.isFinite(parsed) && parsed >= 0) {
			return Math.floor(parsed);
		}
	}
	return null;
}

function normalizeTraceId(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const lowered = raw.trim().toLowerCase();
	if (!TRACE_ID_HEX_RE.test(lowered) || /^0+$/.test(lowered)) return null;
	return lowered;
}

function normalizeSpanId(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const lowered = raw.trim().toLowerCase();
	if (!SPAN_ID_HEX_RE.test(lowered) || /^0+$/.test(lowered)) return null;
	return lowered;
}

function normalizeSafeFrame(raw: string): string | null {
	const trimmed = raw.trim().toLowerCase();
	if (!trimmed || trimmed.length > 64) return null;
	const cleaned = trimmed.replace(/[^a-z0-9_./:-]/g, "_").slice(0, 64);
	if (!cleaned || detectPrivacyCanary(cleaned) !== null) return null;
	return cleaned;
}

/**
 * Adapt already-parsed Veyyon session entries into closed Schema v1 events.
 * Strictly ignores raw prompt text, assistant prose, system instructions, tool arguments,
 * tool output text/details, code diffs, and DOM snapshots.
 */
export function adaptVeyyonSessionEntries(
	entries: readonly Record<string, unknown>[],
	context: SessionAdapterContext,
): {
	readonly events: readonly DailyImprovementEvent[];
	readonly corruptRecords: number;
	readonly hasSessionStart: boolean;
	readonly hasTerminalSessionEnd: boolean;
} {
	const flow: FlowName = context.flow ?? "turn_tool_cycle";
	// Align correlation session_id and action_id with OTLP `gen_ai.conversation.id` whenever the
	// session header carries its canonical id, preventing cross-source double-counting.
	let sessionHeaderId: string | null = null;
	for (const candidate of entries) {
		if (
			candidate &&
			typeof candidate === "object" &&
			!Array.isArray(candidate) &&
			candidate.type === "session" &&
			typeof candidate.id === "string" &&
			candidate.id.trim().length > 0
		) {
			sessionHeaderId = candidate.id.trim();
			break;
		}
	}
	const canonicalSessionSeed = sessionHeaderId ?? context.sourceKey;
	const telemetrySessionId = deriveTelemetrySessionId(canonicalSessionSeed, context.telemetrySessionSalt);
	const observedBaseMs = context.observedAtIso
		? parseUtcIsoTimestamp(context.observedAtIso, "observedAtIso")
		: Date.now();
	const events: DailyImprovementEvent[] = [];
	const toolStartEventIdByCallId = new Map<string, string>();
	const toolStartMsByCallId = new Map<string, number>();
	let corruptRecords = 0;
	let sequence = 0;
	let assistantStepNumber = 0;
	let hasSessionStart = false;
	let hasTerminalSessionEnd = false;
	let lastTimestampMs: number | null = null;

	const emitRecord = (input: {
		readonly seedSuffix: string;
		readonly occurredMs: number;
		readonly eventKind: EventKind;
		readonly step: StepName;
		readonly operation: OperationName;
		readonly outcome: EventOutcome;
		readonly backendEffect: BackendEffect;
		readonly visibleOutcome: EventOutcome;
		readonly errorCode: ErrorCode;
		readonly durationMs: number;
		readonly dependency: DependencyName;
		readonly boundary: BoundaryName;
		readonly actionSeed: string;
		readonly causalPredecessors?: readonly string[];
		readonly frames?: readonly string[];
		readonly expectedRejection?: boolean;
		readonly failedInvariant?: InvariantName;
		readonly traceId?: string | null;
		readonly spanId?: string | null;
		readonly parentSpanId?: string | null;
	}): DailyImprovementEvent => {
		const occurredIso = new Date(input.occurredMs).toISOString();
		const observedMs = Math.max(observedBaseMs, input.occurredMs);
		const observedIso = new Date(observedMs).toISOString();
		const identity = resolveActorIdentity(context, occurredIso);
		const eventId = deterministicUuidV7(`${context.sourceKey}:${input.seedSuffix}`, input.occurredMs);
		const actionId = `act_${sha256Hex(`${canonicalSessionSeed}:${input.actionSeed}`).slice(0, 24)}`;
		const evidenceId = `ev_${sha256Hex(`${context.sourceKey}:${eventId}`).slice(0, 24)}`;
		const traceId = input.traceId ?? normalizeTraceId(context.sessionTraceId);
		const spanId = traceId ? (input.spanId ?? normalizeSpanId(context.sessionSpanId)) : null;
		const parentSpanId = traceId && spanId ? (input.parentSpanId ?? null) : null;
		const currentSeq = sequence;
		sequence += 1;
		const validated = validateEvent({
			schema_version: DAILY_IMPROVEMENT_SCHEMA_VERSION,
			event_id: eventId,
			occurred_at: occurredIso,
			observed_at: observedIso,
			product: DAILY_IMPROVEMENT_PRODUCT,
			environment: context.environment,
			build: context.build,
			actor_kind: identity.actorKind,
			actor_key: identity.actorKey,
			session_id: telemetrySessionId,
			trace_id: traceId,
			span_id: spanId,
			parent_span_id: parentSpanId,
			sequence: currentSeq,
			producer_sequence: currentSeq,
			action_id: actionId,
			causal_predecessors: input.causalPredecessors ?? [],
			event_kind: input.eventKind,
			flow,
			step: input.step,
			operation: input.operation,
			outcome: input.outcome,
			backend_effect: input.backendEffect,
			visible_outcome: input.visibleOutcome,
			error_code: input.errorCode,
			duration_ms: Math.max(0, Math.min(86_400_000, Math.round(input.durationMs))),
			dependency: input.dependency,
			boundary: input.boundary,
			frames: input.frames ?? [],
			expected_rejection: input.expectedRejection ?? false,
			failed_invariant: input.failedInvariant ?? null,
			identity_unit: identity.identityUnit,
			evidence_id: evidenceId,
			sampled: false,
			consent_purpose: context.consentPurpose,
			consent_version: context.consentVersion,
			consent_status: "granted",
			capture_policy_version: DEFAULT_CAPTURE_POLICY_VERSION,
		});
		events.push(validated);
		return validated;
	};

	for (let index = 0; index < entries.length; index += 1) {
		const raw = entries[index];
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
			corruptRecords += 1;
			continue;
		}
		const type = raw.type;
		if (type === "title") continue;

		if (type === "session") {
			const header = raw as unknown as SessionHeader;
			const tsMs = resolveTimestampMs(header.timestamp);
			if (tsMs === null || typeof header.id !== "string" || !header.id) {
				corruptRecords += 1;
				continue;
			}
			lastTimestampMs = tsMs;
			if (!hasSessionStart) {
				hasSessionStart = true;
				emitRecord({
					seedSuffix: `session_header:${index}:${header.id}`,
					occurredMs: tsMs,
					eventKind: "session_start",
					step: "start",
					operation: "session_start",
					outcome: "started",
					backendEffect: "applied",
					visibleOutcome: "started",
					errorCode: null,
					durationMs: 0,
					dependency: "session_storage",
					boundary: "storage",
					actionSeed: `session:${header.id}`,
				});
			}
			continue;
		}

		const entryId = typeof raw.id === "string" && raw.id.length > 0 ? raw.id : `idx-${index}`;
		const entryTsMs = resolveTimestampMs(raw.timestamp);

		if (type === "session_lifecycle") {
			const state = raw.state;
			if (entryTsMs === null || (state !== "running" && state !== "ended")) {
				corruptRecords += 1;
				continue;
			}
			lastTimestampMs = entryTsMs;
			if (state === "running") {
				if (!hasSessionStart) {
					hasSessionStart = true;
					emitRecord({
						seedSuffix: `lifecycle_start:${entryId}`,
						occurredMs: entryTsMs,
						eventKind: "session_start",
						step: "start",
						operation: "session_start",
						outcome: "started",
						backendEffect: "applied",
						visibleOutcome: "started",
						errorCode: null,
						durationMs: 0,
						dependency: "session_storage",
						boundary: "process",
						actionSeed: `lifecycle:${entryId}`,
					});
				}
			} else {
				hasTerminalSessionEnd = true;
				emitRecord({
					seedSuffix: `lifecycle_end:${entryId}`,
					occurredMs: entryTsMs,
					eventKind: "session_end",
					step: "end",
					operation: "session_end",
					outcome: "ended",
					backendEffect: "applied",
					visibleOutcome: "ended",
					errorCode: null,
					durationMs: 0,
					dependency: "session_storage",
					boundary: "process",
					actionSeed: `lifecycle:${entryId}`,
				});
			}
			continue;
		}

		if (type === "custom") {
			const customType = raw.customType;
			if (customType === TOOL_EXECUTION_START_CUSTOM_TYPE) {
				const data = raw.data;
				if (!data || typeof data !== "object" || Array.isArray(data)) {
					corruptRecords += 1;
					continue;
				}
				const dataRecord = data as Record<string, unknown>;
				const toolCallId = typeof dataRecord.toolCallId === "string" ? dataRecord.toolCallId : "";
				const toolName = typeof dataRecord.toolName === "string" ? dataRecord.toolName : "";
				const startTsMs = resolveTimestampMs(dataRecord.startedAt) ?? entryTsMs;
				if (!toolCallId || !toolName || startTsMs === null) {
					corruptRecords += 1;
					continue;
				}
				lastTimestampMs = startTsMs;
				const frame = normalizeSafeFrame(`tool:${toolName}`);
				const traceLink = context.traceLinkByToolCallId?.[toolCallId];
				const emitted = emitRecord({
					seedSuffix: `tool_start:${entryId}:${toolCallId}`,
					occurredMs: startTsMs,
					eventKind: "internal_operation",
					step: "tool_start",
					operation: "tool_call",
					outcome: "started",
					backendEffect: "unknown",
					visibleOutcome: "started",
					errorCode: null,
					durationMs: 0,
					dependency: "tool",
					boundary: "tool",
					actionSeed: `tool:${toolCallId}`,
					frames: frame ? [frame] : [],
					traceId: normalizeTraceId(traceLink?.traceId),
					spanId: normalizeSpanId(traceLink?.spanId),
					parentSpanId: normalizeSpanId(traceLink?.parentSpanId),
				});
				toolStartEventIdByCallId.set(toolCallId, emitted.event_id);
				toolStartMsByCallId.set(toolCallId, startTsMs);
				continue;
			}

			const sessionExit = readSessionExit(raw as unknown as SessionEntry);
			if (sessionExit) {
				const exitTsMs = resolveTimestampMs(sessionExit.recordedAt) ?? entryTsMs;
				if (exitTsMs === null) {
					corruptRecords += 1;
					continue;
				}
				lastTimestampMs = exitTsMs;
				hasTerminalSessionEnd = true;
				const pendingCount = sessionExit.pendingToolCalls?.length ?? 0;
				const isFatal = sessionExit.kind === "fatal";
				const isCleanNormal = sessionExit.kind === "normal" && pendingCount === 0;
				const outcome: EventOutcome = isFatal ? "failure" : isCleanNormal ? "ended" : "abandoned";
				const errorCode: ErrorCode = isFatal
					? "fatal_exit"
					: pendingCount > 0 || !isCleanNormal
						? "abrupt_exit"
						: null;
				const failedInvariant: InvariantName = isFatal
					? "availability"
					: pendingCount > 0
						? "visible_result"
						: null;
				const frames = [normalizeSafeFrame(`exit:${sessionExit.kind}`)].filter((f): f is string => f !== null);
				emitRecord({
					seedSuffix: `session_exit:${entryId}:${sessionExit.kind}`,
					occurredMs: exitTsMs,
					eventKind: "session_end",
					step: "exit_diagnostic",
					operation: "exit_diagnostic",
					outcome,
					backendEffect: isCleanNormal ? "applied" : "unknown",
					visibleOutcome: outcome,
					errorCode,
					durationMs: 0,
					dependency: "process",
					boundary: "process",
					actionSeed: `exit:${entryId}`,
					frames,
					failedInvariant,
				});
				continue;
			}
			continue;
		}

		if (type === "message") {
			const message = raw.message;
			if (!message || typeof message !== "object" || Array.isArray(message)) {
				corruptRecords += 1;
				continue;
			}
			const msg = message as Record<string, unknown>;
			const role = msg.role;
			const msgTsMs: number | null = resolveTimestampMs(msg.timestamp) ?? entryTsMs ?? lastTimestampMs;
			if (msgTsMs === null) {
				corruptRecords += 1;
				continue;
			}
			lastTimestampMs = msgTsMs;

			if (role === "user") {
				// Never read raw prompt text from `msg.content`.
				emitRecord({
					seedSuffix: `user_turn:${entryId}`,
					occurredMs: msgTsMs,
					eventKind: "user_step",
					step: "turn_start",
					operation: "turn_start",
					outcome: "started",
					backendEffect: "unknown",
					visibleOutcome: "started",
					errorCode: null,
					durationMs: 0,
					dependency: "application",
					boundary: "turn",
					actionSeed: `turn:${entryId}`,
				});
				continue;
			}

			if (role === "toolResult") {
				// Never read raw tool result text/details; inspect only boolean error and structured timing metrics.
				if (typeof msg.isError !== "boolean") {
					corruptRecords += 1;
					continue;
				}
				const toolCallId =
					typeof msg.toolCallId === "string" && msg.toolCallId.length > 0 ? msg.toolCallId : entryId;
				const toolName = typeof msg.toolName === "string" && msg.toolName.length > 0 ? msg.toolName : "unknown";
				const metrics =
					msg.metrics && typeof msg.metrics === "object" && !Array.isArray(msg.metrics)
						? (msg.metrics as Record<string, unknown>)
						: null;
				const metricStatus = typeof metrics?.status === "string" ? metrics.status : undefined;
				const startEventId = toolStartEventIdByCallId.get(toolCallId);
				const startTsMs = toolStartMsByCallId.get(toolCallId);
				const rawDuration =
					typeof metrics?.durationMs === "number" && Number.isFinite(metrics.durationMs)
						? metrics.durationMs
						: startTsMs !== undefined
							? Math.max(0, msgTsMs - startTsMs)
							: 0;
				const isBlocked = metricStatus === "blocked";
				const isAborted = metricStatus === "aborted";
				const isTimeout = metricStatus === "timeout";
				const isFailure = msg.isError || metricStatus === "error" || isTimeout;
				const outcome: EventOutcome = isBlocked
					? "rejected"
					: isAborted
						? "abandoned"
						: isFailure
							? "failure"
							: "success";
				const errorCode: ErrorCode = isTimeout
					? "timeout"
					: isBlocked
						? "authorization_denied"
						: isAborted
							? "cancelled"
							: isFailure
								? "tool_error"
								: null;
				const frame = normalizeSafeFrame(`tool:${toolName}`);
				const traceLink = context.traceLinkByToolCallId?.[toolCallId];
				emitRecord({
					seedSuffix: `tool_result:${entryId}:${toolCallId}`,
					occurredMs: msgTsMs,
					eventKind: "internal_operation",
					step: "tool_result",
					operation: "tool_call",
					outcome,
					backendEffect: outcome === "success" ? "applied" : outcome === "rejected" ? "not_applied" : "unknown",
					visibleOutcome: outcome,
					errorCode,
					durationMs: rawDuration,
					dependency: "tool",
					boundary: "tool",
					actionSeed: `tool:${toolCallId}`,
					causalPredecessors: startEventId ? [startEventId] : [],
					frames: frame ? [frame] : [],
					expectedRejection: isBlocked,
					failedInvariant: isFailure ? "availability" : null,
					traceId: normalizeTraceId(traceLink?.traceId),
					spanId: normalizeSpanId(traceLink?.spanId),
					parentSpanId: normalizeSpanId(traceLink?.parentSpanId),
				});
				continue;
			}

			if (role === "assistant") {
				// Never read raw assistant response text or error message bodies.
				const stopReason = typeof msg.stopReason === "string" ? msg.stopReason : "stop";
				const isErrorStop = stopReason === "error";
				const isAbortedStop = stopReason === "aborted";
				const outcome: EventOutcome = isErrorStop ? "failure" : isAbortedStop ? "abandoned" : "success";
				const errorCode: ErrorCode = isErrorStop ? "unavailable" : isAbortedStop ? "cancelled" : null;
				const durationMs =
					typeof msg.duration === "number" && Number.isFinite(msg.duration) && msg.duration >= 0
						? msg.duration
						: 0;
				const providerFrame =
					typeof msg.provider === "string" ? normalizeSafeFrame(`provider:${msg.provider}`) : null;
				assistantStepNumber += 1;
				emitRecord({
					seedSuffix: `assistant_outcome:${entryId}`,
					occurredMs: msgTsMs,
					eventKind: "visible_outcome",
					step: stopReason === "toolUse" ? "visible_outcome" : "stop",
					operation: "model_request",
					outcome,
					backendEffect: outcome === "success" ? "applied" : "unknown",
					visibleOutcome: outcome,
					errorCode,
					durationMs,
					dependency: "model",
					boundary: "provider",
					actionSeed: `chat:step:${assistantStepNumber}`,
					frames: providerFrame ? [providerFrame] : [],
					failedInvariant: isErrorStop ? "visible_result" : null,
				});
			}
		}
	}

	return {
		events,
		corruptRecords,
		hasSessionStart,
		hasTerminalSessionEnd,
	};
}

function spanHrTimeToMs(value: readonly [number, number] | number | string): number | null {
	if (Array.isArray(value) && value.length === 2) {
		const [sec, nano] = value;
		if (typeof sec === "number" && typeof nano === "number" && Number.isFinite(sec) && Number.isFinite(nano)) {
			return Math.floor(sec * 1_000 + nano / 1_000_000);
		}
		return null;
	}
	return resolveTimestampMs(value);
}

/**
 * Adapt OpenTelemetry GenAI spans (`invoke_agent`, `chat`, `execute_tool`, `handoff`) into
 * closed Schema v1 events. Enforces `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT === "none"`
 * and rejects any span containing forbidden content-capture attributes or privacy canaries.
 */
export function adaptOtlpSpans(input: AdaptOtlpSpansInput): SourceIngestResult {
	const decision: ConsentDecision = evaluateConsent(input.consentRecord, {
		environment: input.environment,
		cohort: input.actorKind,
		gate: input.gate,
	});
	if (!decision.allowed || decision.evidence === null) {
		return blockedIngestResult("otlp_spans", decision.reason);
	}

	const captureCheck = assertOtelContentCaptureDisabled(input.env ?? process.env);
	if (!captureCheck.ok) {
		return {
			events: [],
			coverage: {
				status: "unknown",
				identityContinuityVerified: false,
				reasons: ["otel_content_capture_enabled"],
				duplicateCount: 0,
				outOfWindowCount: 0,
				corruptRecordCount: 0,
				orphanSessionStarts: 0,
				droppedCount: input.spans.length,
				sampledEventCount: 0,
				privacyViolationCount: input.spans.length > 0 ? input.spans.length : 1,
				sources: [
					{
						source: "otlp_spans",
						kind: "otlp_spans",
						status: "blocked",
						filesScanned: 0,
						recordsRead: input.spans.length,
						eventsEmitted: 0,
						corruptRecords: 0,
						droppedRecords: input.spans.length,
						reasons: ["otel_content_capture_enabled"],
					},
				],
			},
			nextWatermark: null,
			blockedReason: "otel_content_capture_enabled",
		};
	}

	const flow: FlowName = input.flow ?? "turn_tool_cycle";
	const observedBaseMs = input.observedAtIso ? parseUtcIsoTimestamp(input.observedAtIso, "observedAtIso") : Date.now();
	const events: DailyImprovementEvent[] = [];
	const seenIds = new Set<string>();
	const reasons = new Set<string>();
	let duplicateCount = 0;
	let outOfWindowCount = 0;
	let corruptRecordCount = 0;
	let privacyViolationCount = 0;
	let sampledEventCount = 0;
	let sequence = 0;
	let latestObservedMs: number | null = null;
	let droppedForCap = 0;

	// Propagate `gen_ai.conversation.id` across sibling spans sharing a trace so child
	// `execute_tool` spans correlate to the exact same telemetry session and action_id as JSONL.
	const conversationIdByTraceId = new Map<string, string>();
	const boundedSpanCount = Math.min(input.spans.length, MAX_OTLP_SPANS_PER_RUN);
	if (input.spans.length > MAX_OTLP_SPANS_PER_RUN) {
		reasons.add("span_cap");
		droppedForCap = input.spans.length - MAX_OTLP_SPANS_PER_RUN;
	}
	for (let index = 0; index < boundedSpanCount; index += 1) {
		const span = input.spans[index];
		if (!span) continue;
		const ctx = span.spanContext ? span.spanContext() : undefined;
		const traceId = normalizeTraceId(ctx?.traceId ?? span.traceId);
		const conv = span.attributes["gen_ai.conversation.id"];
		if (traceId && typeof conv === "string" && conv.trim().length > 0 && conv.length <= 256) {
			if (!conversationIdByTraceId.has(traceId)) {
				conversationIdByTraceId.set(traceId, conv.trim());
			}
		}
	}

	for (let index = 0; index < boundedSpanCount; index += 1) {
		const span = input.spans[index];
		if (!span) continue;

		// Privacy fail-closed inspection: reject any span carrying content attributes, oversized
		// string payloads, or privacy canaries.
		let spanHasPrivacyViolation = false;
		for (const [attrKey, attrVal] of Object.entries(span.attributes)) {
			if (FORBIDDEN_OTEL_CONTENT_ATTRIBUTES.has(attrKey)) {
				spanHasPrivacyViolation = true;
				break;
			}
			if (typeof attrVal === "string") {
				if (attrVal.length > MAX_OTLP_ATTR_BYTES) {
					spanHasPrivacyViolation = true;
					break;
				}
				const hit =
					attrKey === "gen_ai.tool.description"
						? detectSensitiveToolDocCanary(attrVal)
						: detectPrivacyCanary(attrVal);
				if (hit !== null) {
					spanHasPrivacyViolation = true;
					break;
				}
			}
		}
		if (!spanHasPrivacyViolation && span.events) {
			for (const spanEvent of span.events) {
				if (spanEvent.name.length > MAX_OTLP_ATTR_BYTES || detectPrivacyCanary(spanEvent.name) !== null) {
					spanHasPrivacyViolation = true;
					break;
				}
				if (spanEvent.attributes) {
					for (const [evKey, evVal] of Object.entries(spanEvent.attributes)) {
						if (FORBIDDEN_OTEL_CONTENT_ATTRIBUTES.has(evKey)) {
							spanHasPrivacyViolation = true;
							break;
						}
						if (typeof evVal === "string") {
							if (evVal.length > MAX_OTLP_ATTR_BYTES || detectPrivacyCanary(evVal) !== null) {
								spanHasPrivacyViolation = true;
								break;
							}
						}
					}
				}
				if (spanHasPrivacyViolation) break;
			}
		}
		if (spanHasPrivacyViolation) {
			privacyViolationCount += 1;
			reasons.add("otel_span_privacy_violation");
			continue;
		}

		const ctx = span.spanContext ? span.spanContext() : undefined;
		const traceId = normalizeTraceId(ctx?.traceId ?? span.traceId);
		const spanId = normalizeSpanId(ctx?.spanId ?? span.spanId);
		const parentSpanId = normalizeSpanId(span.parentSpanContext?.spanId ?? span.parentSpanId);
		const startMs = spanHrTimeToMs(span.startTime);
		const endMs = spanHrTimeToMs(span.endTime);

		if (!traceId || !spanId || startMs === null || endMs === null) {
			corruptRecordCount += 1;
			reasons.add("invalid_otlp_span");
			continue;
		}

		if (startMs < input.window.startMs || startMs >= input.window.endMs) {
			outOfWindowCount += 1;
			continue;
		}

		const opRaw =
			typeof span.attributes["gen_ai.operation.name"] === "string" ? span.attributes["gen_ai.operation.name"] : "";
		let eventKind: EventKind;
		let step: StepName;
		let operation: OperationName;
		let dependency: DependencyName;
		let boundary: BoundaryName;
		let frame: string | null = null;

		if (opRaw === "invoke_agent") {
			eventKind = "visible_outcome";
			step = "stop";
			operation = "session_end";
			dependency = "application";
			boundary = "turn";
		} else if (opRaw === "chat") {
			eventKind = "internal_operation";
			step = "turn_start";
			operation = "model_request";
			dependency = "model";
			boundary = "provider";
			const provider = span.attributes["gen_ai.provider.name"];
			if (typeof provider === "string") frame = normalizeSafeFrame(`provider:${provider}`);
		} else if (opRaw === "execute_tool") {
			eventKind = "internal_operation";
			step = "tool_result";
			operation = "tool_call";
			dependency = "tool";
			boundary = "tool";
			const toolName = span.attributes["gen_ai.tool.name"];
			if (typeof toolName === "string") frame = normalizeSafeFrame(`tool:${toolName}`);
		} else if (opRaw === "handoff") {
			eventKind = "internal_operation";
			step = "execute";
			operation = "dispatch";
			dependency = "application";
			boundary = "process";
		} else {
			continue;
		}

		const toolStatus =
			typeof span.attributes["pi.gen_ai.tool.status"] === "string"
				? span.attributes["pi.gen_ai.tool.status"]
				: undefined;
		const statusIsError = span.status?.code === 2;
		const isBlocked = toolStatus === "blocked";
		const isAborted = toolStatus === "aborted";
		const isTimeout = toolStatus === "timeout";
		const isError = statusIsError || toolStatus === "error" || isTimeout;
		const outcome: EventOutcome = isBlocked ? "rejected" : isAborted ? "abandoned" : isError ? "failure" : "success";
		const errorCode: ErrorCode = isTimeout
			? "timeout"
			: isBlocked
				? "authorization_denied"
				: isAborted
					? "cancelled"
					: isError
						? opRaw === "execute_tool"
							? "tool_error"
							: "unavailable"
						: null;

		const conversationAttr = span.attributes["gen_ai.conversation.id"];
		const sessionSeed =
			typeof conversationAttr === "string" && conversationAttr.trim().length > 0
				? conversationAttr.trim()
				: (conversationIdByTraceId.get(traceId) ?? `trace:${traceId}`);
		const telemetrySessionId = deriveTelemetrySessionId(sessionSeed, input.telemetrySessionSalt);
		const occurredIso = new Date(startMs).toISOString();
		const observedMs = Math.max(observedBaseMs, endMs, startMs);
		const observedIso = new Date(observedMs).toISOString();
		latestObservedMs = latestObservedMs === null ? observedMs : Math.max(latestObservedMs, observedMs);
		const identity = resolveActorIdentity(input, occurredIso);
		const eventId = deterministicUuidV7(`otlp:${traceId}:${spanId}`, startMs);
		if (seenIds.has(eventId)) {
			duplicateCount += 1;
			continue;
		}
		seenIds.add(eventId);
		const toolCallIdAttr = span.attributes["gen_ai.tool.call.id"];
		const stepNumberAttr = span.attributes["pi.gen_ai.agent.step.number"];
		const actionId =
			opRaw === "execute_tool" && typeof toolCallIdAttr === "string" && toolCallIdAttr.trim().length > 0
				? `act_${sha256Hex(`${sessionSeed}:tool:${toolCallIdAttr.trim()}`).slice(0, 24)}`
				: opRaw === "chat" &&
						typeof stepNumberAttr === "number" &&
						Number.isInteger(stepNumberAttr) &&
						stepNumberAttr > 0
					? `act_${sha256Hex(`${sessionSeed}:chat:step:${stepNumberAttr}`).slice(0, 24)}`
					: `act_${sha256Hex(`otlp:${traceId}:${spanId}`).slice(0, 24)}`;
		const evidenceId = `ev_${sha256Hex(`otlp:${eventId}`).slice(0, 24)}`;
		const sampled = input.sampled === true;
		if (sampled) sampledEventCount += 1;
		const currentSeq = sequence;
		sequence += 1;

		try {
			const validated = validateEvent({
				schema_version: DAILY_IMPROVEMENT_SCHEMA_VERSION,
				event_id: eventId,
				occurred_at: occurredIso,
				observed_at: observedIso,
				product: DAILY_IMPROVEMENT_PRODUCT,
				environment: input.environment,
				build: input.build,
				actor_kind: identity.actorKind,
				actor_key: identity.actorKey,
				session_id: telemetrySessionId,
				trace_id: traceId,
				span_id: spanId,
				parent_span_id: parentSpanId,
				sequence: currentSeq,
				producer_sequence: currentSeq,
				action_id: actionId,
				causal_predecessors: parentSpanId ? [`span_${parentSpanId}`] : [],
				event_kind: eventKind,
				flow,
				step,
				operation,
				outcome,
				backend_effect: outcome === "success" ? "applied" : outcome === "rejected" ? "not_applied" : "unknown",
				visible_outcome: outcome,
				error_code: errorCode,
				duration_ms: Math.max(0, endMs - startMs),
				dependency,
				boundary,
				frames: frame ? [frame] : [],
				expected_rejection: isBlocked,
				failed_invariant: isError ? "availability" : null,
				identity_unit: identity.identityUnit,
				evidence_id: evidenceId,
				sampled,
				consent_purpose: decision.evidence.purpose,
				consent_version: decision.evidence.version,
				consent_status: "granted",
				capture_policy_version: DEFAULT_CAPTURE_POLICY_VERSION,
			});
			events.push(validated);
		} catch {
			corruptRecordCount += 1;
			reasons.add("invalid_otlp_span");
		}
	}

	const status: CoverageStatus = reasons.size === 0 ? "complete" : "unknown";
	const identityContinuityVerified = Boolean(input.principalId && input.hmacSecret && input.actorKind !== "unknown");
	return {
		events,
		coverage: {
			status,
			identityContinuityVerified,
			reasons: [...reasons].sort(),
			duplicateCount,
			outOfWindowCount,
			corruptRecordCount,
			orphanSessionStarts: 0,
			droppedCount: privacyViolationCount + corruptRecordCount + droppedForCap,
			sampledEventCount,
			privacyViolationCount,
			sources: [
				{
					source: "otlp_spans",
					kind: "otlp_spans",
					status: status === "complete" ? "available" : "partial",
					filesScanned: 0,
					recordsRead: boundedSpanCount,
					eventsEmitted: events.length,
					corruptRecords: corruptRecordCount,
					droppedRecords: privacyViolationCount + corruptRecordCount + droppedForCap,
					reasons: [...reasons].sort(),
				},
			],
		},
		nextWatermark:
			status === "complete"
				? {
						windowEnd: input.window.end,
						lastObservedAt: latestObservedMs !== null ? new Date(latestObservedMs).toISOString() : null,
					}
				: null,
		blockedReason: null,
	};
}

/**
 * Scan local Veyyon JSONL session files under configured roots (`~/.veyyon/profiles/<name>/agent/sessions/`)
 * with live consent checks before every directory, file, and line.
 */
export async function readSessionJsonlFiles(input: ReadSessionJsonlFilesInput): Promise<SourceIngestResult> {
	const checkConsent = (): ConsentDecision =>
		evaluateConsent(input.consentReader(), {
			environment: input.environment,
			cohort: input.actorKind,
			gate: input.gate,
		});

	const initialDecision = checkConsent();
	if (!initialDecision.allowed || initialDecision.evidence === null) {
		return blockedIngestResult("session_jsonl", initialDecision.reason);
	}

	const captureCheck = assertOtelContentCaptureDisabled(input.env ?? process.env);
	if (!captureCheck.ok) {
		return blockedIngestResult("session_jsonl", "otel_content_capture_enabled");
	}

	const overlapMs = Math.max(0, Math.floor(input.overlapMs ?? DEFAULT_OVERLAP_MS));
	const minRelevantMtimeMs = input.window.startMs - overlapMs;
	const maxFileBytes = input.maxFileBytes ?? MAX_JSONL_FILE_BYTES;
	const maxLineBytes = input.maxLineBytes ?? MAX_JSONL_LINE_BYTES;
	const maxEvents = Math.min(input.maxEvents ?? MAX_EVENTS_PER_WINDOW, MAX_EVENTS_PER_WINDOW);
	const events: DailyImprovementEvent[] = [];
	const seenEventIds = new Set<string>();
	const reasons = new Set<string>();
	const sources: SourceHealth[] = [];
	let duplicateCount = 0;
	let outOfWindowCount = 0;
	let corruptRecordCount = 0;
	let orphanSessionStarts = 0;
	let droppedCount = 0;
	let totalFiles = 0;
	let totalBytes = 0;
	let latestObservedMs: number | null = null;

	for (let rootIndex = 0; rootIndex < input.roots.length; rootIndex += 1) {
		const root = input.roots[rootIndex]!;
		const sourceLabel = `session_jsonl_${rootIndex + 1}`;
		const decisionBeforeRoot = checkConsent();
		if (!decisionBeforeRoot.allowed || decisionBeforeRoot.evidence === null) {
			return blockedIngestResult(sourceLabel, decisionBeforeRoot.reason);
		}

		const rootReasons = new Set<string>();
		let rootFiles = 0;
		let rootRecords = 0;
		let rootEmitted = 0;
		let rootCorrupt = 0;

		let rootStat: nodeFs.Stats | null = null;
		try {
			rootStat = await fs.lstat(root);
		} catch {
			rootReasons.add("source_missing");
			reasons.add("source_missing");
			sources.push({
				source: sourceLabel,
				kind: "session_jsonl",
				status: "missing",
				filesScanned: 0,
				recordsRead: 0,
				eventsEmitted: 0,
				corruptRecords: 0,
				droppedRecords: 0,
				reasons: ["source_missing"],
			});
			continue;
		}
		if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
			rootReasons.add("source_unreadable");
			reasons.add("source_unreadable");
			sources.push({
				source: sourceLabel,
				kind: "session_jsonl",
				status: "unreadable",
				filesScanned: 0,
				recordsRead: 0,
				eventsEmitted: 0,
				corruptRecords: 0,
				droppedRecords: 0,
				reasons: ["source_unreadable"],
			});
			continue;
		}

		const stack: string[] = [root];
		while (stack.length > 0) {
			const liveConsent = checkConsent();
			if (!liveConsent.allowed || liveConsent.evidence === null) {
				return blockedIngestResult(sourceLabel, liveConsent.reason);
			}
			const dir = stack.pop()!;
			let entries: Array<{
				name: string;
				isDirectory: () => boolean;
				isFile: () => boolean;
				isSymbolicLink: () => boolean;
			}>;
			try {
				entries = await fs.readdir(dir, { withFileTypes: true });
			} catch {
				rootReasons.add("source_unreadable");
				reasons.add("source_unreadable");
				continue;
			}
			entries.sort((left, right) => left.name.localeCompare(right.name));

			for (const dirent of entries) {
				const midConsent = checkConsent();
				if (!midConsent.allowed || midConsent.evidence === null) {
					return blockedIngestResult(sourceLabel, midConsent.reason);
				}
				if (
					dirent.name === "local" ||
					dirent.name.startsWith(".artifact-id-") ||
					dirent.name.startsWith(".artifact-sequence")
				) {
					continue;
				}
				if (dirent.isSymbolicLink()) continue;
				const fullPath = path.join(dir, dirent.name);
				if (dirent.isDirectory()) {
					stack.push(fullPath);
					continue;
				}
				if (!dirent.isFile() || !dirent.name.endsWith(".jsonl")) continue;

				let fileStat: nodeFs.Stats;
				try {
					fileStat = await fs.lstat(fullPath);
				} catch {
					rootReasons.add("source_unreadable");
					reasons.add("source_unreadable");
					continue;
				}
				if (fileStat.isSymbolicLink() || !fileStat.isFile()) continue;
				// Filter out historical session files untouched since before the window (+ overlap)
				// BEFORE applying file count / size / total-byte caps so old archives never force
				// coverage "unknown" for recent windows.
				if (fileStat.mtimeMs < minRelevantMtimeMs) {
					outOfWindowCount += 1;
					continue;
				}
				if (totalFiles >= MAX_FILES_PER_SCAN) {
					rootReasons.add("file_cap");
					reasons.add("file_cap");
					break;
				}
				if (fileStat.size > maxFileBytes) {
					rootReasons.add("file_size_cap");
					reasons.add("file_size_cap");
					droppedCount += 1;
					continue;
				}
				if (totalBytes + fileStat.size > MAX_TOTAL_SCAN_BYTES) {
					rootReasons.add("byte_cap");
					reasons.add("byte_cap");
					break;
				}

				totalFiles += 1;
				rootFiles += 1;
				totalBytes += fileStat.size;

				let content: string;
				try {
					content = await fs.readFile(fullPath, "utf8");
				} catch {
					rootReasons.add("source_unreadable");
					reasons.add("source_unreadable");
					continue;
				}

				const parsedEntries: Record<string, unknown>[] = [];
				const lines = content.split("\n");
				for (const rawLine of lines) {
					const lineConsent = checkConsent();
					if (!lineConsent.allowed || lineConsent.evidence === null) {
						return blockedIngestResult(sourceLabel, lineConsent.reason);
					}
					const trimmed = rawLine.trim();
					if (trimmed.length === 0) continue;
					if (Buffer.byteLength(trimmed, "utf8") > maxLineBytes) {
						rootCorrupt += 1;
						corruptRecordCount += 1;
						rootReasons.add("line_cap");
						reasons.add("line_cap");
						continue;
					}
					rootRecords += 1;
					try {
						parsedEntries.push(parseStrictJsonObject(trimmed));
					} catch {
						rootCorrupt += 1;
						corruptRecordCount += 1;
						rootReasons.add("corrupt_line");
						reasons.add("corrupt_line");
					}
				}

				const relKey = path.relative(root, fullPath).replaceAll("\\", "/");
				const adapted = adaptVeyyonSessionEntries(parsedEntries, {
					sourceKey: `${sourceLabel}:${relKey}`,
					environment: input.environment,
					build: input.build,
					actorKind: input.actorKind,
					principalId: input.principalId,
					hmacSecret: input.hmacSecret,
					tenantId: input.tenantId,
					telemetrySessionSalt: input.telemetrySessionSalt,
					flow: input.flow,
					consentPurpose: midConsent.evidence.purpose,
					consentVersion: midConsent.evidence.version,
					observedAtIso: input.observedAtIso,
				});
				if (adapted.corruptRecords > 0) {
					rootCorrupt += adapted.corruptRecords;
					corruptRecordCount += adapted.corruptRecords;
					rootReasons.add("invalid_session_entry");
					reasons.add("invalid_session_entry");
				}
				if (adapted.hasSessionStart && !adapted.hasTerminalSessionEnd) {
					orphanSessionStarts += 1;
				}

				for (const event of adapted.events) {
					const occurredMs = Date.parse(event.occurred_at);
					if (occurredMs < input.window.startMs || occurredMs >= input.window.endMs) {
						outOfWindowCount += 1;
						continue;
					}
					if (seenEventIds.has(event.event_id)) {
						duplicateCount += 1;
						continue;
					}
					if (events.length >= maxEvents) {
						rootReasons.add("event_cap");
						reasons.add("event_cap");
						droppedCount += 1;
						continue;
					}
					seenEventIds.add(event.event_id);
					events.push(event);
					rootEmitted += 1;
					const obsMs = Date.parse(event.observed_at);
					latestObservedMs = latestObservedMs === null ? obsMs : Math.max(latestObservedMs, obsMs);
				}
			}
		}

		sources.push({
			source: sourceLabel,
			kind: "session_jsonl",
			status: rootReasons.size === 0 ? "available" : "partial",
			filesScanned: rootFiles,
			recordsRead: rootRecords,
			eventsEmitted: rootEmitted,
			corruptRecords: rootCorrupt,
			droppedRecords: droppedCount,
			reasons: [...rootReasons].sort(),
		});
	}

	const status: CoverageStatus = reasons.size === 0 ? "complete" : "unknown";
	const identityContinuityVerified = Boolean(input.principalId && input.hmacSecret && input.actorKind !== "unknown");
	return {
		events,
		coverage: {
			status,
			identityContinuityVerified,
			reasons: [...reasons].sort(),
			duplicateCount,
			outOfWindowCount,
			corruptRecordCount,
			orphanSessionStarts,
			droppedCount,
			sampledEventCount: 0,
			privacyViolationCount: 0,
			sources,
		},
		nextWatermark:
			status === "complete"
				? {
						windowEnd: input.window.end,
						lastObservedAt: latestObservedMs !== null ? new Date(latestObservedMs).toISOString() : null,
					}
				: null,
		blockedReason: null,
	};
}

/**
 * Streaming keyset-cursor scan over `SqlSessionStorage` (`veyyon_session_files` rows).
 * Uses bound SQL parameters and validates the table identifier.
 */
export async function readSqlSessionStorage(input: ReadSqlSessionStorageInput): Promise<SourceIngestResult> {
	const checkConsent = (): ConsentDecision =>
		evaluateConsent(input.consentReader(), {
			environment: input.environment,
			cohort: input.actorKind,
			gate: input.gate,
		});
	const initialDecision = checkConsent();
	if (!initialDecision.allowed || initialDecision.evidence === null) {
		return blockedIngestResult("sql_session", initialDecision.reason);
	}
	const captureCheck = assertOtelContentCaptureDisabled(input.env ?? process.env);
	if (!captureCheck.ok) {
		return blockedIngestResult("sql_session", "otel_content_capture_enabled");
	}

	const table = input.table ?? "veyyon_session_files";
	if (!SQL_TABLE_IDENT_RE.test(table)) {
		throw new Error(`Invalid SQL session table identifier: ${table}`);
	}
	const adapter = input.adapter ?? inferSqlAdapter(input.client);
	const isPg = adapter === "postgres";
	const p = (index: number): string => (isPg ? `$${index}` : "?");
	const batchSize = Math.max(1, Math.min(500, Math.floor(input.batchSize ?? 100)));
	const maxPages = Math.max(1, Math.min(1000, Math.floor(input.maxPages ?? DEFAULT_SQL_MAX_PAGES)));
	const overlapMs = Math.max(0, Math.floor(input.overlapMs ?? DEFAULT_OVERLAP_MS));
	const lowerBoundMs = input.window.startMs - overlapMs;

	let cursorMtime = input.cursor?.mtimeMs ?? lowerBoundMs - 1;
	let cursorPath = input.cursor?.path ?? "";
	const events: DailyImprovementEvent[] = [];
	const seenIds = new Set<string>();
	const reasons = new Set<string>();
	let rowsRead = 0;
	let corruptRecordCount = 0;
	let duplicateCount = 0;
	let outOfWindowCount = 0;
	let orphanSessionStarts = 0;
	let droppedCount = 0;
	let latestObservedMs: number | null = null;
	let lastCursor: SqlCursor | undefined = input.cursor;
	let exhausted = false;

	// Do NOT filter out rows with `mtime_ms >= window.endMs`: a session modified after the window
	// boundary may still contain events that occurred inside `[window.start, window.end)`. Per-event
	// timestamp filtering keeps only in-window events, while `lastCursor` advances strictly over
	// rows with `mtime_ms < window.endMs` so subsequent windows never miss post-boundary events.
	const query =
		`SELECT path, content, mtime_ms FROM ${table} ` +
		`WHERE mtime_ms >= ${p(1)} ` +
		`AND (mtime_ms > ${p(2)} OR (mtime_ms = ${p(3)} AND path > ${p(4)})) ` +
		`ORDER BY mtime_ms ASC, path ASC LIMIT ${p(5)}`;

	for (let page = 0; page < maxPages; page += 1) {
		const liveConsent = checkConsent();
		if (!liveConsent.allowed || liveConsent.evidence === null) {
			return blockedIngestResult("sql_session", liveConsent.reason);
		}
		let rows: unknown[];
		try {
			rows = await input.client.unsafe(query, [lowerBoundMs, cursorMtime, cursorMtime, cursorPath, batchSize]);
		} catch {
			reasons.add("sql_query_failed");
			break;
		}
		if (!Array.isArray(rows) || rows.length === 0) {
			exhausted = true;
			break;
		}

		for (const rawRow of rows) {
			const rowConsent = checkConsent();
			if (!rowConsent.allowed || rowConsent.evidence === null) {
				return blockedIngestResult("sql_session", rowConsent.reason);
			}
			if (!rawRow || typeof rawRow !== "object" || Array.isArray(rawRow)) {
				corruptRecordCount += 1;
				reasons.add("invalid_sql_row");
				continue;
			}
			const row = rawRow as Record<string, unknown>;
			const rowPath = typeof row.path === "string" ? row.path : "";
			const rowContent = typeof row.content === "string" ? row.content : null;
			const rowMtime = typeof row.mtime_ms === "bigint" ? Number(row.mtime_ms) : Number(row.mtime_ms);
			if (!rowPath || rowContent === null || !Number.isFinite(rowMtime)) {
				corruptRecordCount += 1;
				reasons.add("invalid_sql_row");
				continue;
			}
			rowsRead += 1;
			cursorMtime = rowMtime;
			cursorPath = rowPath;
			if (rowMtime < input.window.endMs) {
				lastCursor = { mtimeMs: rowMtime, path: rowPath };
			}

			const parsedEntries: Record<string, unknown>[] = [];
			for (const line of rowContent.split("\n")) {
				const trimmed = line.trim();
				if (!trimmed) continue;
				if (Buffer.byteLength(trimmed, "utf8") > MAX_JSONL_LINE_BYTES) {
					corruptRecordCount += 1;
					reasons.add("line_cap");
					continue;
				}
				try {
					parsedEntries.push(parseStrictJsonObject(trimmed));
				} catch {
					corruptRecordCount += 1;
					reasons.add("corrupt_line");
				}
			}

			const adapted = adaptVeyyonSessionEntries(parsedEntries, {
				sourceKey: `sql:${rowPath}`,
				environment: input.environment,
				build: input.build,
				actorKind: input.actorKind,
				principalId: input.principalId,
				hmacSecret: input.hmacSecret,
				tenantId: input.tenantId,
				telemetrySessionSalt: input.telemetrySessionSalt,
				flow: input.flow,
				consentPurpose: rowConsent.evidence.purpose,
				consentVersion: rowConsent.evidence.version,
				observedAtIso: input.observedAtIso,
			});
			if (adapted.corruptRecords > 0) {
				corruptRecordCount += adapted.corruptRecords;
				reasons.add("invalid_session_entry");
			}
			if (adapted.hasSessionStart && !adapted.hasTerminalSessionEnd) {
				orphanSessionStarts += 1;
			}
			for (const event of adapted.events) {
				const occurredMs = Date.parse(event.occurred_at);
				if (occurredMs < input.window.startMs || occurredMs >= input.window.endMs) {
					outOfWindowCount += 1;
					continue;
				}
				if (seenIds.has(event.event_id)) {
					duplicateCount += 1;
					continue;
				}
				if (events.length >= MAX_EVENTS_PER_WINDOW) {
					reasons.add("event_cap");
					droppedCount += 1;
					continue;
				}
				seenIds.add(event.event_id);
				events.push(event);
				const obsMs = Date.parse(event.observed_at);
				latestObservedMs = latestObservedMs === null ? obsMs : Math.max(latestObservedMs, obsMs);
			}
		}

		if (rows.length < batchSize) {
			exhausted = true;
			break;
		}
	}

	if (!exhausted && !reasons.has("sql_query_failed")) {
		reasons.add("sql_page_cap");
	}

	const status: CoverageStatus = reasons.size === 0 ? "complete" : "unknown";
	const identityContinuityVerified = Boolean(input.principalId && input.hmacSecret && input.actorKind !== "unknown");
	return {
		events,
		coverage: {
			status,
			identityContinuityVerified,
			reasons: [...reasons].sort(),
			duplicateCount,
			outOfWindowCount,
			corruptRecordCount,
			orphanSessionStarts,
			droppedCount,
			sampledEventCount: 0,
			privacyViolationCount: 0,
			sources: [
				{
					source: `sql:${table}`,
					kind: "sql_session",
					status: status === "complete" ? "available" : "partial",
					filesScanned: rowsRead,
					recordsRead: rowsRead,
					eventsEmitted: events.length,
					corruptRecords: corruptRecordCount,
					droppedRecords: droppedCount,
					reasons: [...reasons].sort(),
				},
			],
		},
		nextWatermark:
			status === "complete"
				? {
						windowEnd: input.window.end,
						lastObservedAt: latestObservedMs !== null ? new Date(latestObservedMs).toISOString() : null,
						sqlCursor: lastCursor,
					}
				: null,
		blockedReason: null,
	};
}

/** Read pre-normalized Schema v1 JSONL files with strict schema, consent, window, and dedupe enforcement. */
export async function readSchemaEventsJsonl(input: ReadSchemaEventsJsonlInput): Promise<SourceIngestResult> {
	const checkConsent = (): {
		readonly record: ConsentRecord | null | undefined;
		readonly decision: ConsentDecision;
	} => {
		const record = input.consentReader();
		const decision = evaluateConsent(record, {
			environment: input.environment,
			cohort: input.actorKind,
			gate: input.gate,
		});
		return { record, decision };
	};
	const initial = checkConsent();
	if (!initial.decision.allowed || initial.decision.evidence === null) {
		return blockedIngestResult("schema_jsonl", initial.decision.reason);
	}
	const captureCheck = assertOtelContentCaptureDisabled(input.env ?? process.env);
	if (!captureCheck.ok) {
		return blockedIngestResult("schema_jsonl", "otel_content_capture_enabled");
	}

	const maxFileBytes = input.maxFileBytes ?? MAX_JSONL_FILE_BYTES;
	const maxLineBytes = input.maxLineBytes ?? MAX_JSONL_LINE_BYTES;
	const maxEvents = Math.min(input.maxEvents ?? MAX_EVENTS_PER_WINDOW, MAX_EVENTS_PER_WINDOW);
	const events: DailyImprovementEvent[] = [];
	const seenIds = new Set<string>();
	const reasons = new Set<string>();
	const sources: SourceHealth[] = [];
	let duplicateCount = 0;
	let outOfWindowCount = 0;
	let corruptRecordCount = 0;
	let droppedCount = 0;
	let sampledEventCount = 0;
	let privacyViolationCount = 0;
	let totalBytes = 0;
	let latestObservedMs: number | null = null;
	let allPrincipals = true;

	for (let index = 0; index < input.files.length; index += 1) {
		const filePath = input.files[index]!;
		const sourceLabel = `schema_jsonl_${index + 1}`;
		const fileReasons = new Set<string>();
		let recordsRead = 0;
		let emitted = 0;
		let fileCorrupt = 0;

		const live = checkConsent();
		if (!live.decision.allowed || live.decision.evidence === null) {
			return blockedIngestResult(sourceLabel, live.decision.reason);
		}
		let content: string;
		try {
			const stat = await fs.lstat(filePath);
			if (stat.isSymbolicLink() || !stat.isFile()) {
				fileReasons.add("source_unreadable");
				reasons.add("source_unreadable");
				sources.push({
					source: sourceLabel,
					kind: "schema_jsonl",
					status: "unreadable",
					filesScanned: 0,
					recordsRead: 0,
					eventsEmitted: 0,
					corruptRecords: 0,
					droppedRecords: 0,
					reasons: ["source_unreadable"],
				});
				continue;
			}
			if (stat.size > maxFileBytes) {
				fileReasons.add("file_size_cap");
				reasons.add("file_size_cap");
				droppedCount += 1;
				sources.push({
					source: sourceLabel,
					kind: "schema_jsonl",
					status: "partial",
					filesScanned: 0,
					recordsRead: 0,
					eventsEmitted: 0,
					corruptRecords: 0,
					droppedRecords: 1,
					reasons: ["file_size_cap"],
				});
				continue;
			}
			if (totalBytes + stat.size > MAX_TOTAL_SCAN_BYTES) {
				fileReasons.add("byte_cap");
				reasons.add("byte_cap");
				droppedCount += 1;
				sources.push({
					source: sourceLabel,
					kind: "schema_jsonl",
					status: "partial",
					filesScanned: 0,
					recordsRead: 0,
					eventsEmitted: 0,
					corruptRecords: 0,
					droppedRecords: 1,
					reasons: ["byte_cap"],
				});
				break;
			}
			totalBytes += stat.size;
			content = await fs.readFile(filePath, "utf8");
		} catch {
			fileReasons.add("source_missing");
			reasons.add("source_missing");
			sources.push({
				source: sourceLabel,
				kind: "schema_jsonl",
				status: "missing",
				filesScanned: 0,
				recordsRead: 0,
				eventsEmitted: 0,
				corruptRecords: 0,
				droppedRecords: 0,
				reasons: ["source_missing"],
			});
			continue;
		}

		for (const line of content.split("\n")) {
			const liveLine = checkConsent();
			if (!liveLine.decision.allowed || liveLine.decision.evidence === null || !liveLine.record) {
				return blockedIngestResult(sourceLabel, liveLine.decision.reason);
			}
			const trimmed = line.trim();
			if (!trimmed) continue;
			if (Buffer.byteLength(trimmed, "utf8") > maxLineBytes) {
				fileCorrupt += 1;
				corruptRecordCount += 1;
				fileReasons.add("line_cap");
				reasons.add("line_cap");
				continue;
			}
			recordsRead += 1;
			let parsed: Record<string, unknown>;
			try {
				parsed = parseStrictJsonObject(trimmed);
			} catch {
				fileCorrupt += 1;
				corruptRecordCount += 1;
				fileReasons.add("corrupt_line");
				reasons.add("corrupt_line");
				continue;
			}
			let validated: DailyImprovementEvent;
			try {
				validated = validateEvent(parsed);
			} catch (error) {
				const msg = error instanceof Error ? error.message : "";
				if (msg.includes("privacy canary")) {
					privacyViolationCount += 1;
					fileReasons.add("privacy_canary_rejected");
					reasons.add("privacy_canary_rejected");
				} else {
					fileCorrupt += 1;
					corruptRecordCount += 1;
					fileReasons.add("invalid_schema_event");
					reasons.add("invalid_schema_event");
				}
				continue;
			}

			if (
				validated.consent_status !== "granted" ||
				validated.consent_purpose !== liveLine.decision.evidence.purpose ||
				validated.consent_version !== liveLine.decision.evidence.version
			) {
				fileReasons.add("consent_scope_mismatch");
				reasons.add("consent_scope_mismatch");
				droppedCount += 1;
				continue;
			}

			// Enforce strict environment and cohort matching against both the active run and the
			// live consent record so production or real_user events can never slip through under
			// local QA consent.
			if (validated.environment !== input.environment || validated.environment !== liveLine.record.environment) {
				fileReasons.add("environment_mismatch");
				reasons.add("environment_mismatch");
				droppedCount += 1;
				continue;
			}
			if (
				validated.actor_kind !== liveLine.record.cohort ||
				(input.actorKind !== undefined && validated.actor_kind !== input.actorKind)
			) {
				fileReasons.add("actor_kind_mismatch");
				reasons.add("actor_kind_mismatch");
				droppedCount += 1;
				continue;
			}
			const eventConsent = evaluateConsent(liveLine.record, {
				environment: validated.environment,
				cohort: validated.actor_kind,
				gate: input.gate,
			});
			if (!eventConsent.allowed) {
				fileReasons.add(eventConsent.reason);
				reasons.add(eventConsent.reason);
				droppedCount += 1;
				continue;
			}

			const occurredMs = Date.parse(validated.occurred_at);
			if (occurredMs < input.window.startMs || occurredMs >= input.window.endMs) {
				outOfWindowCount += 1;
				continue;
			}
			if (seenIds.has(validated.event_id)) {
				duplicateCount += 1;
				continue;
			}
			if (events.length >= maxEvents) {
				fileReasons.add("event_cap");
				reasons.add("event_cap");
				droppedCount += 1;
				continue;
			}
			seenIds.add(validated.event_id);
			if (validated.sampled) sampledEventCount += 1;
			if (validated.identity_unit !== "principals") allPrincipals = false;
			events.push(validated);
			emitted += 1;
			const obsMs = Date.parse(validated.observed_at);
			latestObservedMs = latestObservedMs === null ? obsMs : Math.max(latestObservedMs, obsMs);
		}

		sources.push({
			source: sourceLabel,
			kind: "schema_jsonl",
			status: fileReasons.size === 0 ? "available" : "partial",
			filesScanned: 1,
			recordsRead,
			eventsEmitted: emitted,
			corruptRecords: fileCorrupt,
			droppedRecords: droppedCount,
			reasons: [...fileReasons].sort(),
		});
	}

	const status: CoverageStatus = reasons.size === 0 ? "complete" : "unknown";
	return {
		events,
		coverage: {
			status,
			identityContinuityVerified: events.length > 0 && allPrincipals,
			reasons: [...reasons].sort(),
			duplicateCount,
			outOfWindowCount,
			corruptRecordCount,
			orphanSessionStarts: 0,
			droppedCount,
			sampledEventCount,
			privacyViolationCount,
			sources,
		},
		nextWatermark:
			status === "complete"
				? {
						windowEnd: input.window.end,
						lastObservedAt: latestObservedMs !== null ? new Date(latestObservedMs).toISOString() : null,
					}
				: null,
		blockedReason: null,
	};
}

/** Merge multiple source ingestion results while preserving fail-closed `unknown` coverage and event deduplication. */
export function mergeIngestResults(window: UtcWindow, results: readonly SourceIngestResult[]): SourceIngestResult {
	const events: DailyImprovementEvent[] = [];
	const seenIds = new Set<string>();
	const reasons = new Set<string>();
	const sources: SourceHealth[] = [];
	let duplicateCount = 0;
	let outOfWindowCount = 0;
	let corruptRecordCount = 0;
	let orphanSessionStarts = 0;
	let droppedCount = 0;
	let sampledEventCount = 0;
	let privacyViolationCount = 0;
	let identityContinuityVerified = results.length > 0;
	let latestObservedMs: number | null = null;
	let sqlCursor: SqlCursor | undefined;
	let blockedReason: string | null = null;

	for (const result of results) {
		if (result.blockedReason !== null && blockedReason === null) {
			blockedReason = result.blockedReason;
		}
		if (!result.coverage.identityContinuityVerified) {
			identityContinuityVerified = false;
		}
		for (const reason of result.coverage.reasons) reasons.add(reason);
		duplicateCount += result.coverage.duplicateCount;
		outOfWindowCount += result.coverage.outOfWindowCount;
		corruptRecordCount += result.coverage.corruptRecordCount;
		orphanSessionStarts += result.coverage.orphanSessionStarts;
		droppedCount += result.coverage.droppedCount;
		sampledEventCount += result.coverage.sampledEventCount;
		privacyViolationCount += result.coverage.privacyViolationCount;
		for (const src of result.coverage.sources) sources.push(src);
		if (result.nextWatermark?.sqlCursor) sqlCursor = result.nextWatermark.sqlCursor;

		for (const event of result.events) {
			if (seenIds.has(event.event_id)) {
				duplicateCount += 1;
				continue;
			}
			if (events.length >= MAX_EVENTS_PER_WINDOW) {
				reasons.add("event_cap");
				droppedCount += 1;
				continue;
			}
			seenIds.add(event.event_id);
			events.push(event);
			const obsMs = Date.parse(event.observed_at);
			latestObservedMs = latestObservedMs === null ? obsMs : Math.max(latestObservedMs, obsMs);
		}
	}

	const status: CoverageStatus = blockedReason === null && reasons.size === 0 ? "complete" : "unknown";
	return {
		events,
		coverage: {
			status,
			identityContinuityVerified: status === "complete" && identityContinuityVerified,
			reasons: [...reasons].sort(),
			duplicateCount,
			outOfWindowCount,
			corruptRecordCount,
			orphanSessionStarts,
			droppedCount,
			sampledEventCount,
			privacyViolationCount,
			sources,
		},
		nextWatermark:
			status === "complete"
				? {
						windowEnd: window.end,
						lastObservedAt: latestObservedMs !== null ? new Date(latestObservedMs).toISOString() : null,
						...(sqlCursor ? { sqlCursor } : {}),
					}
				: null,
		blockedReason,
	};
}

function blockedIngestResult(source: string, reason: string): SourceIngestResult {
	return {
		events: [],
		coverage: {
			status: "unknown",
			identityContinuityVerified: false,
			reasons: [reason],
			duplicateCount: 0,
			outOfWindowCount: 0,
			corruptRecordCount: 0,
			orphanSessionStarts: 0,
			droppedCount: 0,
			sampledEventCount: 0,
			privacyViolationCount: 0,
			sources: [
				{
					source,
					kind:
						source === "otlp_spans" ? "otlp_spans" : source === "sql_session" ? "sql_session" : "session_jsonl",
					status: "blocked",
					filesScanned: 0,
					recordsRead: 0,
					eventsEmitted: 0,
					corruptRecords: 0,
					droppedRecords: 0,
					reasons: [reason],
				},
			],
		},
		nextWatermark: null,
		blockedReason: reason,
	};
}

function inferSqlAdapter(client: SqlSessionStorageClient): SqlSessionStorageAdapter {
	const reported = String(client.options?.adapter ?? "").toLowerCase();
	if (reported === "postgres" || reported === "postgresql" || reported === "pg") return "postgres";
	if (reported === "mysql" || reported === "mariadb") return "mysql";
	return "sqlite";
}
