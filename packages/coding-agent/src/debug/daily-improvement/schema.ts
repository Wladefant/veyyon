/**
 * Closed Schema v1 contract, privacy canary guard, event-time HMAC pseudonymization,
 * OTLP content-capture assertion, and fail-open bounded telemetry emitter for Veyyon's
 * daily self-improvement loop.
 */

import * as crypto from "node:crypto";

export const DAILY_IMPROVEMENT_SCHEMA_VERSION = 1 as const;
export const DAILY_IMPROVEMENT_PRODUCT = "veyyon" as const;
export const OTEL_CONTENT_CAPTURE_ENV = "OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT" as const;
export const DEFAULT_CAPTURE_POLICY_VERSION = "veyyon_turn_tool_v1" as const;
export const DEFAULT_ACTOR_ROTATION_DAYS = 14 as const;

export const ENVIRONMENTS = ["production", "staging", "local"] as const;
export type DailyImprovementEnvironment = (typeof ENVIRONMENTS)[number];

export const ACTOR_KINDS = ["operator", "qa", "synthetic", "real_user", "unknown"] as const;
export type ActorKind = (typeof ACTOR_KINDS)[number];

export const EVENT_KINDS = [
	"user_step",
	"internal_operation",
	"visible_outcome",
	"session_start",
	"session_end",
] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

export const EVENT_OUTCOMES = ["success", "failure", "rejected", "unknown", "started", "ended", "abandoned"] as const;
export type EventOutcome = (typeof EVENT_OUTCOMES)[number];

export const BACKEND_EFFECTS = ["applied", "not_applied", "unknown"] as const;
export type BackendEffect = (typeof BACKEND_EFFECTS)[number];

export const CONSENT_STATUSES = ["granted", "denied", "unknown"] as const;
export type ConsentStatus = (typeof CONSENT_STATUSES)[number];

export const IDENTITY_UNITS = ["principals", "sessions", "unknown"] as const;
export type IdentityUnit = (typeof IDENTITY_UNITS)[number];

export const OPERATIONS = [
	"turn_start",
	"tool_call",
	"model_request",
	"session_start",
	"session_end",
	"exit_diagnostic",
	"failed_turn_replay",
	"session_persist",
	"validation",
	"authorization",
	"authentication",
	"dispatch",
	"file_read",
	"file_write",
	"http_request",
	"build",
	"test",
] as const;
export type OperationName = (typeof OPERATIONS)[number];

export const FLOWS = ["FLOW-QA", "turn_tool_cycle", "session", "tool_execution", "telemetry", "unknown"] as const;
export type FlowName = (typeof FLOWS)[number];

export const STEPS = [
	"start",
	"turn_start",
	"tool_start",
	"tool_result",
	"execute",
	"persist",
	"visible_outcome",
	"stop",
	"exit_diagnostic",
	"end",
	"unknown",
] as const;
export type StepName = (typeof STEPS)[number];

export const ERROR_CODES = [
	"timeout",
	"authorization_denied",
	"validation_rejected",
	"not_found",
	"conflict",
	"unavailable",
	"rate_limited",
	"cancelled",
	"tool_error",
	"abrupt_exit",
	"fatal_exit",
	"abandoned",
	"corrupt_record",
	"privacy_error",
	"integrity_error",
	"unknown",
] as const;
export type NonNullErrorCode = (typeof ERROR_CODES)[number];
export type ErrorCode = NonNullErrorCode | null;

export const DEPENDENCIES = [
	"model",
	"tool",
	"filesystem",
	"database",
	"network",
	"process",
	"runner",
	"session_storage",
	"otel_exporter",
	"application",
	"unknown",
] as const;
export type DependencyName = (typeof DEPENDENCIES)[number];

export const BOUNDARIES = [
	"turn",
	"tool",
	"provider",
	"storage",
	"auth",
	"validation",
	"process",
	"user_interface",
	"network",
	"unknown",
] as const;
export type BoundaryName = (typeof BOUNDARIES)[number];

export const INVARIANTS = [
	"authorization",
	"validation",
	"integrity",
	"privacy",
	"availability",
	"persistence",
	"visible_result",
	"unknown",
] as const;
export type NonNullInvariantName = (typeof INVARIANTS)[number];
export type InvariantName = NonNullInvariantName | null;

export const SEVERITY_BY_INVARIANT: Readonly<Record<NonNullInvariantName, number>> = {
	unknown: 1,
	validation: 1,
	authorization: 3,
	availability: 3,
	persistence: 3,
	visible_result: 3,
	privacy: 10,
	integrity: 10,
};

/**
 * OpenTelemetry GenAI and project-extension attributes that carry raw prompt text,
 * system instructions, model completions, tool arguments, or tool outputs.
 * Spans carrying any of these keys are rejected fail-closed.
 */
export const FORBIDDEN_OTEL_CONTENT_ATTRIBUTES: ReadonlySet<string> = new Set([
	"gen_ai.input.messages",
	"gen_ai.output.messages",
	"gen_ai.system_instructions",
	"gen_ai.tool.call.arguments",
	"gen_ai.tool.call.result",
	"gen_ai.tool.definitions",
	"gen_ai.prompt",
	"gen_ai.completion",
	"pi.gen_ai.request.messages",
	"pi.gen_ai.response.text",
	"pi.gen_ai.response.tool_calls",
	"pi.gen_ai.tool.call.intent",
]);

export interface DailyImprovementEvent {
	readonly schema_version: typeof DAILY_IMPROVEMENT_SCHEMA_VERSION;
	readonly event_id: string;
	readonly occurred_at: string;
	readonly observed_at: string;
	readonly product: typeof DAILY_IMPROVEMENT_PRODUCT;
	readonly environment: DailyImprovementEnvironment;
	readonly build: string;
	readonly actor_kind: ActorKind;
	readonly actor_key: string;
	readonly session_id: string;
	readonly trace_id: string | null;
	readonly span_id: string | null;
	readonly parent_span_id: string | null;
	readonly sequence: number;
	readonly producer_sequence: number;
	readonly action_id: string;
	readonly causal_predecessors: readonly string[];
	readonly event_kind: EventKind;
	readonly flow: FlowName;
	readonly step: StepName;
	readonly operation: OperationName;
	readonly outcome: EventOutcome;
	readonly backend_effect: BackendEffect;
	readonly visible_outcome: EventOutcome;
	readonly error_code: ErrorCode;
	readonly duration_ms: number;
	readonly dependency: DependencyName;
	readonly boundary: BoundaryName;
	readonly frames: readonly string[];
	readonly expected_rejection: boolean;
	readonly failed_invariant: InvariantName;
	readonly identity_unit: IdentityUnit;
	readonly evidence_id: string;
	readonly sampled: boolean;
	readonly consent_purpose: string;
	readonly consent_version: string;
	readonly consent_status: ConsentStatus;
	readonly capture_policy_version: string;
}

const EVENT_FIELD_SET: ReadonlySet<string> = new Set<keyof DailyImprovementEvent>([
	"schema_version",
	"event_id",
	"occurred_at",
	"observed_at",
	"product",
	"environment",
	"build",
	"actor_kind",
	"actor_key",
	"session_id",
	"trace_id",
	"span_id",
	"parent_span_id",
	"sequence",
	"producer_sequence",
	"action_id",
	"causal_predecessors",
	"event_kind",
	"flow",
	"step",
	"operation",
	"outcome",
	"backend_effect",
	"visible_outcome",
	"error_code",
	"duration_ms",
	"dependency",
	"boundary",
	"frames",
	"expected_rejection",
	"failed_invariant",
	"identity_unit",
	"evidence_id",
	"sampled",
	"consent_purpose",
	"consent_version",
	"consent_status",
	"capture_policy_version",
]);

const ENVIRONMENT_SET: ReadonlySet<string> = new Set(ENVIRONMENTS);
const ACTOR_KIND_SET: ReadonlySet<string> = new Set(ACTOR_KINDS);
const EVENT_KIND_SET: ReadonlySet<string> = new Set(EVENT_KINDS);
const OUTCOME_SET: ReadonlySet<string> = new Set(EVENT_OUTCOMES);
const BACKEND_EFFECT_SET: ReadonlySet<string> = new Set(BACKEND_EFFECTS);
const CONSENT_STATUS_SET: ReadonlySet<string> = new Set(CONSENT_STATUSES);
const IDENTITY_UNIT_SET: ReadonlySet<string> = new Set(IDENTITY_UNITS);
const OPERATION_SET: ReadonlySet<string> = new Set(OPERATIONS);
const FLOW_SET: ReadonlySet<string> = new Set(FLOWS);
const STEP_SET: ReadonlySet<string> = new Set(STEPS);
const ERROR_CODE_SET: ReadonlySet<string> = new Set(ERROR_CODES);
const DEPENDENCY_SET: ReadonlySet<string> = new Set(DEPENDENCIES);
const BOUNDARY_SET: ReadonlySet<string> = new Set(BOUNDARIES);
const INVARIANT_SET: ReadonlySet<string> = new Set(INVARIANTS);

const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const UUID_ANY_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX_64_RE = /^[0-9a-f]{64}$/;
const TRACE_ID_RE = /^[0-9a-f]{32}$/;
const SPAN_ID_RE = /^[0-9a-f]{16}$/;
const OPAQUE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const FRAME_RE = /^[A-Za-z0-9_./:-]{1,96}$/;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * Linear-time privacy canary rules covering credentials, URLs, emails, local home paths,
 * `.veyyon` state paths, code diffs, DOM markup, and explicit synthetic test canaries.
 * JWT and email checks run in dedicated single-pass O(n) scanners to guarantee zero quadratic
 * backtracking on large adversarial inputs.
 */
const PRIVACY_CANARY_RULES: ReadonlyArray<{ readonly kind: string; readonly pattern: RegExp }> = [
	{ kind: "synthetic_canary", pattern: /\bCANARY_(?:PROMPT|OUTPUT|SECRET|CREDENTIAL|TOKEN|DIFF|DOM)_[A-Za-z0-9_-]+/ },
	{
		kind: "credential_prefix",
		pattern:
			/\b(?:sk-[A-Za-z0-9_-]{8,}|sk_live_[A-Za-z0-9_-]{8,}|sk_test_[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/,
	},
	{ kind: "auth_header", pattern: /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/i },
	{ kind: "private_key", pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
	{
		kind: "secret_assignment",
		pattern: /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret|cookie)\s*[:=]\s*\S+/i,
	},
	{ kind: "url_or_query", pattern: /(?:https?:\/\/|www\.|file:\/\/)/i },
	{ kind: "local_home_path", pattern: /(?:\/Users\/|\/home\/|[A-Za-z]:\\Users\\|\/mnt\/[a-z]\/Users\/)/ },
	{ kind: "veyyon_state_path", pattern: /\.veyyon(?:\/|\\)profiles(?:\/|\\)/i },
	{ kind: "code_diff", pattern: /(?:^|\n)(?:diff --git |@@ -\d+,\d+ \+\d+,\d+ @@)/ },
	{ kind: "dom_markup", pattern: /(?:<!DOCTYPE\s+html|<html\b|<script\b|<div\b|<input\b)/i },
];

function isBase64UrlCode(code: number): boolean {
	return (
		(code >= 48 && code <= 57) || // 0-9
		(code >= 65 && code <= 90) || // A-Z
		(code >= 97 && code <= 122) || // a-z
		code === 45 || // -
		code === 95 // _
	);
}

function isEmailLocalCode(code: number): boolean {
	return isBase64UrlCode(code) || code === 46 || code === 37 || code === 43; // . % +
}

function isEmailDomainCode(code: number): boolean {
	return (
		(code >= 48 && code <= 57) ||
		(code >= 65 && code <= 90) ||
		(code >= 97 && code <= 122) ||
		code === 45 ||
		code === 46
	);
}

function isAsciiLetter(code: number): boolean {
	return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isJwtWordCode(code: number): boolean {
	return (
		(code >= 48 && code <= 57) || // 0-9
		(code >= 65 && code <= 90) || // A-Z
		(code >= 97 && code <= 122) || // a-z
		code === 95 // _
	);
}

/** Strict O(n) single-pass detector for compact three-segment JWTs (`eyJ... . eyJ... . ...`). */
function hasJwtToken(text: string): boolean {
	const len = text.length;
	let pos = 0;
	while (pos < len) {
		const start = text.indexOf("eyJ", pos);
		if (start < 0) return false;
		// Enforce regex-`\b`-equivalent word boundary (`[A-Za-z0-9_]`) before the header segment so
		// delimiter-prefixed tokens like `token-eyJ...`, `jwt=eyJ...`, and `auth:eyJ...` are detected.
		if (start > 0 && isJwtWordCode(text.charCodeAt(start - 1))) {
			let skip = start + 3;
			while (skip < len && isJwtWordCode(text.charCodeAt(skip))) skip += 1;
			pos = skip;
			continue;
		}
		let seg1End = start + 3;
		while (seg1End < len && isBase64UrlCode(text.charCodeAt(seg1End))) seg1End += 1;
		if (seg1End - start < 11 || seg1End >= len || text.charCodeAt(seg1End) !== 46) {
			pos = seg1End;
			continue;
		}
		const seg2Start = seg1End + 1;
		if (!text.startsWith("eyJ", seg2Start)) {
			pos = seg2Start;
			continue;
		}
		let seg2End = seg2Start + 3;
		while (seg2End < len && isBase64UrlCode(text.charCodeAt(seg2End))) seg2End += 1;
		if (seg2End - seg2Start < 11 || seg2End >= len || text.charCodeAt(seg2End) !== 46) {
			pos = seg2End;
			continue;
		}
		const seg3Start = seg2End + 1;
		let seg3End = seg3Start;
		while (seg3End < len && isBase64UrlCode(text.charCodeAt(seg3End))) seg3End += 1;
		if (seg3End - seg3Start >= 8 && (seg3End === len || !isBase64UrlCode(text.charCodeAt(seg3End)))) {
			return true;
		}
		// Advance past segment 1 so chained `eyJ... . eyJ... . eyJ... . sig` still matches in O(n).
		pos = seg2Start;
	}
	return false;
}

/** Strict O(n) single-pass detector for email addresses anchored on `@`. */
function hasEmailAddress(text: string): boolean {
	const len = text.length;
	let pos = 0;
	while (pos < len) {
		const at = text.indexOf("@", pos);
		if (at < 0) return false;
		pos = at + 1;
		let localStart = at;
		while (localStart > 0 && at - localStart < 64 && isEmailLocalCode(text.charCodeAt(localStart - 1))) {
			localStart -= 1;
		}
		const localLen = at - localStart;
		if (localLen < 1 || (localStart > 0 && isEmailLocalCode(text.charCodeAt(localStart - 1)))) {
			continue;
		}
		let domainEnd = at + 1;
		while (domainEnd < len && domainEnd - (at + 1) < 153 && isEmailDomainCode(text.charCodeAt(domainEnd))) {
			domainEnd += 1;
		}
		if (domainEnd < len && isEmailDomainCode(text.charCodeAt(domainEnd))) {
			continue;
		}
		// Trim trailing sentence/delimiter punctuation (`.` and `-`) before validating the TLD so
		// prose like "mail alice@example.com. Then retry" is detected reliably.
		let trimmedEnd = domainEnd;
		while (trimmedEnd > at + 1) {
			const tailCode = text.charCodeAt(trimmedEnd - 1);
			if (tailCode === 46 || tailCode === 45) {
				trimmedEnd -= 1;
			} else {
				break;
			}
		}
		if (trimmedEnd <= at + 1) continue;
		const firstDomainCode = text.charCodeAt(at + 1);
		if (firstDomainCode === 46 || firstDomainCode === 45) continue;
		let lastDot = -1;
		for (let idx = trimmedEnd - 1; idx > at + 1; idx -= 1) {
			if (text.charCodeAt(idx) === 46) {
				lastDot = idx;
				break;
			}
		}
		if (lastDot <= at + 1 || text.charCodeAt(lastDot - 1) === 46) {
			continue;
		}
		const tldLen = trimmedEnd - lastDot - 1;
		if (tldLen < 2 || tldLen > 24) continue;
		let tldOk = true;
		for (let idx = lastDot + 1; idx < trimmedEnd; idx += 1) {
			if (!isAsciiLetter(text.charCodeAt(idx))) {
				tldOk = false;
				break;
			}
		}
		if (tldOk) return true;
	}
	return false;
}

/**
 * Inspect text for disallowed raw prompt/output/credential/path/diff/DOM patterns.
 * Returns the matched canary class name, or `null` when clean.
 */
export function detectPrivacyCanary(text: string): string | null {
	if (text.length === 0) return null;
	if (hasJwtToken(text)) return "jwt_token";
	if (hasEmailAddress(text)) return "email_address";
	for (const rule of PRIVACY_CANARY_RULES) {
		if (rule.pattern.test(text)) return rule.kind;
	}
	return null;
}

const STATIC_DOC_ALLOWED_KINDS: ReadonlySet<string> = new Set(["url_or_query", "dom_markup"]);

/**
 * Inspect static tool-help text (`gen_ai.tool.description`, which is never copied into output)
 * for leaked credentials, synthetic canaries, private paths, or diffs, while tolerating benign
 * documentation URLs (such as `https://example.com/:80` in built-in tool docs).
 */
export function detectSensitiveToolDocCanary(text: string): string | null {
	if (text.length === 0) return null;
	if (hasJwtToken(text)) return "jwt_token";
	if (hasEmailAddress(text)) return "email_address";
	for (const rule of PRIVACY_CANARY_RULES) {
		if (STATIC_DOC_ALLOWED_KINDS.has(rule.kind)) continue;
		if (rule.pattern.test(text)) return rule.kind;
	}
	return null;
}

/** Generate an RFC 9562 UUIDv7 identifier anchored at `timestampMs` (defaults to `Date.now()`). */
export function generateUuidV7(timestampMs = Date.now()): string {
	const safeMs = Number.isFinite(timestampMs) && timestampMs >= 0 ? Math.floor(timestampMs) : Date.now();
	const bytes = crypto.randomBytes(16);
	let time = BigInt(safeMs);
	for (let index = 5; index >= 0; index -= 1) {
		bytes[index] = Number(time & 0xffn);
		time >>= 8n;
	}
	// Version 7 in high nibble of byte 6; RFC 4122 variant 10xx in byte 8.
	bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70;
	bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
	const hex = bytes.toString("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Derive a deterministic RFC 9562 UUIDv7-shaped identifier from a stable seed and event timestamp.
 * Used when adapting already-persisted records so re-reading the same overlap window produces the
 * exact same `event_id` for deduplication.
 */
export function deterministicUuidV7(seed: string, timestampMs: number): string {
	const safeMs = Number.isFinite(timestampMs) && timestampMs >= 0 ? Math.floor(timestampMs) : 0;
	const digest = crypto.createHash("sha256").update(seed, "utf8").digest();
	const bytes = Buffer.from(digest.subarray(0, 16));
	let time = BigInt(safeMs);
	for (let index = 5; index >= 0; index -= 1) {
		bytes[index] = Number(time & 0xffn);
		time >>= 8n;
	}
	bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70;
	bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
	const hex = bytes.toString("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function isUuidV7(value: string): boolean {
	return UUID_V7_RE.test(value);
}

/**
 * Derive a fresh telemetry correlation UUID from a local session identifier and telemetry salt.
 * Never reuses auth tokens or raw session paths.
 */
export function deriveTelemetrySessionId(sourceKey: string, salt: string): string {
	if (!sourceKey.trim()) throw new Error("sourceKey must be non-empty");
	if (salt.trim().length < 8) throw new Error("telemetry session salt must be at least 8 characters");
	const digest = crypto
		.createHmac("sha256", salt)
		.update(`${DAILY_IMPROVEMENT_PRODUCT}:telemetry-session:${sourceKey}`, "utf8")
		.digest();
	const bytes = Buffer.from(digest.subarray(0, 16));
	bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
	bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
	const hex = bytes.toString("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export interface PseudonymizeActorKeyInput {
	readonly principalId: string;
	readonly secret: string;
	readonly product?: typeof DAILY_IMPROVEMENT_PRODUCT;
	readonly tenantId?: string;
	readonly occurredAt: string;
	/** Epoch rotation cadence in UTC days (defaults to 14 days to match normalized event retention). */
	readonly rotationDays?: number;
}

/**
 * Compute the UTC rotation epoch index for an event timestamp.
 * Used both when deriving HMAC-SHA256 `actor_key`s and when bounding distinct principal counts
 * across rotation boundaries so one principal never counts twice in the same aggregation window.
 */
export function actorRotationEpoch(occurredAt: string, rotationDays: number = DEFAULT_ACTOR_ROTATION_DAYS): number {
	const occurredMs = parseUtcIsoTimestamp(occurredAt, "occurredAt");
	if (!Number.isInteger(rotationDays) || rotationDays < 1 || rotationDays > 90) {
		throw new Error("rotationDays must be an integer between 1 and 90");
	}
	const utcDay = Math.floor(occurredMs / 86_400_000);
	return Math.floor(utcDay / rotationDays);
}

/**
 * Compute a product-, tenant-, and event-time-epoch-scoped HMAC-SHA256 `actor_key`.
 * Late-arriving events derive their epoch from `occurredAt` rather than wall-clock read time so
 * principal continuity holds across midnight/epoch boundaries.
 */
export function pseudonymizeActorKey(input: PseudonymizeActorKeyInput): string {
	const principal = input.principalId.trim();
	if (!principal) throw new Error("principalId must be non-empty");
	if (input.secret.length < 16) {
		throw new Error("HMAC secret must be at least 16 characters");
	}
	const rotationDays = input.rotationDays ?? DEFAULT_ACTOR_ROTATION_DAYS;
	const epoch = actorRotationEpoch(input.occurredAt, rotationDays);
	const product = input.product ?? DAILY_IMPROVEMENT_PRODUCT;
	const tenant = (input.tenantId ?? "default").trim() || "default";
	return crypto
		.createHmac("sha256", input.secret)
		.update(`${product}:${tenant}:epoch-${epoch}:${principal}`, "utf8")
		.digest("hex");
}

export type OtelContentCaptureCheck =
	| { readonly ok: true; readonly value: "none" }
	| { readonly ok: false; readonly actual: string; readonly reason: string };

/**
 * Enforce that `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT` is strictly disabled (`"none"`
 * or unset). Any truthy/summary/full or unrecognized value fails closed.
 */
export function assertOtelContentCaptureDisabled(
	env: Readonly<Record<string, string | undefined>> = process.env,
): OtelContentCaptureCheck {
	const raw = env[OTEL_CONTENT_CAPTURE_ENV];
	if (raw === undefined || raw.trim() === "") {
		return { ok: true, value: "none" };
	}
	const normalized = raw.trim().toLowerCase();
	if (normalized === "none") {
		return { ok: true, value: "none" };
	}
	return {
		ok: false,
		actual: normalized,
		reason: `${OTEL_CONTENT_CAPTURE_ENV} must remain "none" (observed "${normalized}")`,
	};
}

export function parseUtcIsoTimestamp(value: unknown, field: string): number {
	if (typeof value !== "string" || value.length === 0 || value.length > 40 || value.trim() !== value) {
		throw new Error(`invalid ${field}`);
	}
	if (!ISO_UTC_RE.test(value)) {
		throw new Error(`invalid ${field}: must be ISO 8601 with timezone`);
	}
	const parsed = Date.parse(value);
	if (!Number.isFinite(parsed)) {
		throw new Error(`invalid ${field}: unparseable timestamp`);
	}
	return parsed;
}

function assertCleanString(value: unknown, field: string, maxLength: number): string {
	if (typeof value !== "string" || value.length === 0 || value.length > maxLength || value.trim() !== value) {
		throw new Error(`invalid ${field}`);
	}
	for (let index = 0; index < value.length; index += 1) {
		if (value.charCodeAt(index) < 32) {
			throw new Error(`invalid ${field}: control character not allowed`);
		}
	}
	const canary = detectPrivacyCanary(value);
	if (canary !== null) {
		throw new Error(`privacy canary (${canary}) rejected in ${field}`);
	}
	return value;
}

function assertEnumValue<T extends string>(value: unknown, allowed: ReadonlySet<string>, field: string): T {
	if (typeof value !== "string" || !allowed.has(value)) {
		throw new Error(`invalid ${field}`);
	}
	return value as T;
}

function assertNonNegInt(value: unknown, field: string, max: number): number {
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > max) {
		throw new Error(`invalid ${field}`);
	}
	return value;
}

/**
 * Validate a closed Schema v1 event record and return a frozen normalized copy.
 * Rejects unknown fields, invalid UUIDv7/timestamps, privacy canaries, and `span_id` without `trace_id`.
 */
export function validateEvent(raw: unknown): DailyImprovementEvent {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
		throw new Error("event must be a JSON object");
	}
	const record = raw as Record<string, unknown>;
	const keys = Object.keys(record);
	for (const key of keys) {
		if (!EVENT_FIELD_SET.has(key)) {
			throw new Error(`event contains unknown field: ${key}`);
		}
	}
	for (const required of EVENT_FIELD_SET) {
		if (!(required in record)) {
			throw new Error(`event is missing required field: ${required}`);
		}
	}
	if (record.schema_version !== DAILY_IMPROVEMENT_SCHEMA_VERSION) {
		throw new Error("invalid schema_version");
	}
	if (record.product !== DAILY_IMPROVEMENT_PRODUCT) {
		throw new Error("invalid product");
	}

	const eventId = assertCleanString(record.event_id, "event_id", 64);
	if (!isUuidV7(eventId)) {
		throw new Error("event_id must be a lowercase RFC 9562 UUIDv7");
	}

	const occurredMs = parseUtcIsoTimestamp(record.occurred_at, "occurred_at");
	const observedMs = parseUtcIsoTimestamp(record.observed_at, "observed_at");
	if (observedMs < occurredMs) {
		throw new Error("observed_at must be greater than or equal to occurred_at");
	}
	const occurredAt = new Date(occurredMs).toISOString();
	const observedAt = new Date(observedMs).toISOString();

	const environment = assertEnumValue<DailyImprovementEnvironment>(record.environment, ENVIRONMENT_SET, "environment");
	const build = assertCleanString(record.build, "build", 64);
	if (!OPAQUE_ID_RE.test(build)) {
		throw new Error("invalid build identifier");
	}

	const actorKind = assertEnumValue<ActorKind>(record.actor_kind, ACTOR_KIND_SET, "actor_kind");
	const actorKey = assertCleanString(record.actor_key, "actor_key", 64);
	if (actorKey !== "unknown" && !HEX_64_RE.test(actorKey)) {
		throw new Error("actor_key must be a 64-char hex HMAC digest or 'unknown'");
	}
	if (actorKind === "unknown" && actorKey !== "unknown") {
		throw new Error("actor_kind 'unknown' must pair with actor_key 'unknown'");
	}

	const sessionId = assertCleanString(record.session_id, "session_id", 64);
	if (!UUID_ANY_RE.test(sessionId)) {
		throw new Error("session_id must be a fresh telemetry correlation UUID");
	}

	let traceId: string | null = null;
	if (record.trace_id !== null) {
		traceId = assertCleanString(record.trace_id, "trace_id", 64);
		if (!TRACE_ID_RE.test(traceId)) {
			throw new Error("trace_id must be a 32-char lowercase hex W3C trace id");
		}
	}

	let spanId: string | null = null;
	if (record.span_id !== null) {
		spanId = assertCleanString(record.span_id, "span_id", 32);
		if (!SPAN_ID_RE.test(spanId)) {
			throw new Error("span_id must be a 16-char lowercase hex W3C span id");
		}
		if (traceId === null) {
			throw new Error("span_id requires a non-null trace_id");
		}
	}

	let parentSpanId: string | null = null;
	if (record.parent_span_id !== null) {
		parentSpanId = assertCleanString(record.parent_span_id, "parent_span_id", 32);
		if (!SPAN_ID_RE.test(parentSpanId)) {
			throw new Error("parent_span_id must be a 16-char lowercase hex W3C span id");
		}
		if (traceId === null) {
			throw new Error("parent_span_id requires a non-null trace_id");
		}
	}

	const sequence = assertNonNegInt(record.sequence, "sequence", 1_000_000_000);
	const producerSequence = assertNonNegInt(record.producer_sequence, "producer_sequence", 1_000_000_000);
	const actionId = assertCleanString(record.action_id, "action_id", 128);
	if (!OPAQUE_ID_RE.test(actionId)) {
		throw new Error("invalid action_id");
	}

	if (!Array.isArray(record.causal_predecessors) || record.causal_predecessors.length > 16) {
		throw new Error("invalid causal_predecessors");
	}
	const causalPredecessors: string[] = [];
	for (const item of record.causal_predecessors) {
		const id = assertCleanString(item, "causal_predecessors", 128);
		if (!OPAQUE_ID_RE.test(id)) {
			throw new Error("invalid causal predecessor identifier");
		}
		causalPredecessors.push(id);
	}

	const eventKind = assertEnumValue<EventKind>(record.event_kind, EVENT_KIND_SET, "event_kind");
	const flow = assertEnumValue<FlowName>(record.flow, FLOW_SET, "flow");
	const step = assertEnumValue<StepName>(record.step, STEP_SET, "step");
	const operation = assertEnumValue<OperationName>(record.operation, OPERATION_SET, "operation");
	const outcome = assertEnumValue<EventOutcome>(record.outcome, OUTCOME_SET, "outcome");
	const backendEffect = assertEnumValue<BackendEffect>(record.backend_effect, BACKEND_EFFECT_SET, "backend_effect");
	const visibleOutcome = assertEnumValue<EventOutcome>(record.visible_outcome, OUTCOME_SET, "visible_outcome");

	let errorCode: ErrorCode = null;
	if (record.error_code !== null) {
		errorCode = assertEnumValue<NonNullErrorCode>(record.error_code, ERROR_CODE_SET, "error_code");
	}

	const durationMs = assertNonNegInt(record.duration_ms, "duration_ms", 86_400_000);
	const dependency = assertEnumValue<DependencyName>(record.dependency, DEPENDENCY_SET, "dependency");
	const boundary = assertEnumValue<BoundaryName>(record.boundary, BOUNDARY_SET, "boundary");

	if (!Array.isArray(record.frames) || record.frames.length > 12) {
		throw new Error("invalid frames");
	}
	const frames: string[] = [];
	for (const frame of record.frames) {
		const cleanFrame = assertCleanString(frame, "frames", 96);
		if (!FRAME_RE.test(cleanFrame)) {
			throw new Error("invalid normalized application frame");
		}
		frames.push(cleanFrame);
	}

	if (typeof record.expected_rejection !== "boolean") {
		throw new Error("invalid expected_rejection");
	}
	let failedInvariant: InvariantName = null;
	if (record.failed_invariant !== null) {
		failedInvariant = assertEnumValue<NonNullInvariantName>(
			record.failed_invariant,
			INVARIANT_SET,
			"failed_invariant",
		);
	}

	const identityUnit = assertEnumValue<IdentityUnit>(record.identity_unit, IDENTITY_UNIT_SET, "identity_unit");
	if (identityUnit === "principals" && actorKey === "unknown") {
		throw new Error("identity_unit 'principals' requires a pseudonymous actor_key");
	}

	const evidenceId = assertCleanString(record.evidence_id, "evidence_id", 128);
	if (!OPAQUE_ID_RE.test(evidenceId)) {
		throw new Error("invalid evidence_id");
	}

	if (typeof record.sampled !== "boolean") {
		throw new Error("invalid sampled");
	}

	const consentPurpose = assertCleanString(record.consent_purpose, "consent_purpose", 64);
	const consentVersion = assertCleanString(record.consent_version, "consent_version", 32);
	const consentStatus = assertEnumValue<ConsentStatus>(record.consent_status, CONSENT_STATUS_SET, "consent_status");
	const capturePolicyVersion = assertCleanString(record.capture_policy_version, "capture_policy_version", 64);

	return Object.freeze({
		schema_version: DAILY_IMPROVEMENT_SCHEMA_VERSION,
		event_id: eventId,
		occurred_at: occurredAt,
		observed_at: observedAt,
		product: DAILY_IMPROVEMENT_PRODUCT,
		environment,
		build,
		actor_kind: actorKind,
		actor_key: actorKey,
		session_id: sessionId,
		trace_id: traceId,
		span_id: spanId,
		parent_span_id: parentSpanId,
		sequence,
		producer_sequence: producerSequence,
		action_id: actionId,
		causal_predecessors: Object.freeze(causalPredecessors),
		event_kind: eventKind,
		flow,
		step,
		operation,
		outcome,
		backend_effect: backendEffect,
		visible_outcome: visibleOutcome,
		error_code: errorCode,
		duration_ms: durationMs,
		dependency,
		boundary,
		frames: Object.freeze(frames),
		expected_rejection: record.expected_rejection,
		failed_invariant: failedInvariant,
		identity_unit: identityUnit,
		evidence_id: evidenceId,
		sampled: record.sampled,
		consent_purpose: consentPurpose,
		consent_version: consentVersion,
		consent_status: consentStatus,
		capture_policy_version: capturePolicyVersion,
	});
}

export interface TelemetryEmitterSink {
	writeBatch(events: readonly DailyImprovementEvent[]): Promise<void>;
}

export interface BoundedTelemetryEmitterOptions {
	readonly maxQueueSize: number;
	readonly isConsentGranted: () => boolean;
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly sink: TelemetryEmitterSink;
}

export interface TelemetryEmitterHealth {
	readonly queued: number;
	readonly emitted: number;
	readonly droppedQueueOverflow: number;
	readonly droppedConsentRevoked: number;
	readonly droppedValidationOrPrivacy: number;
	readonly sinkState: "healthy" | "unknown";
	readonly sinkErrorCode: string | null;
}

/**
 * Fail-open bounded telemetry emitter.
 *
 * Logging failures, queue overflows, validation errors, or revoked consent never throw into or
 * block agent tool execution. On sink errors (disk full, permission denied, network error),
 * health degrades cleanly to `"unknown"` rather than claiming clean delivery.
 */
export class BoundedTelemetryEmitter {
	readonly #maxQueueSize: number;
	readonly #isConsentGranted: () => boolean;
	readonly #env: Readonly<Record<string, string | undefined>> | undefined;
	readonly #sink: TelemetryEmitterSink;
	readonly #queue: DailyImprovementEvent[] = [];
	#emitted = 0;
	#droppedQueueOverflow = 0;
	#droppedConsentRevoked = 0;
	#droppedValidationOrPrivacy = 0;
	#sinkState: "healthy" | "unknown" = "healthy";
	#sinkErrorCode: string | null = null;

	constructor(options: BoundedTelemetryEmitterOptions) {
		this.#maxQueueSize = Math.max(1, Math.floor(options.maxQueueSize));
		this.#isConsentGranted = options.isConsentGranted;
		this.#env = options.env;
		this.#sink = options.sink;
	}

	/** Attempt to enqueue one event safely. Never throws. */
	emit(candidate: unknown): boolean {
		try {
			if (!this.#isConsentGranted()) {
				this.#droppedConsentRevoked += 1;
				return false;
			}
			const captureCheck = assertOtelContentCaptureDisabled(this.#env ?? process.env);
			if (!captureCheck.ok) {
				this.#droppedValidationOrPrivacy += 1;
				this.#sinkState = "unknown";
				this.#sinkErrorCode = "content_capture_enabled";
				return false;
			}
			if (this.#queue.length >= this.#maxQueueSize) {
				this.#droppedQueueOverflow += 1;
				this.#sinkState = "unknown";
				this.#sinkErrorCode = "queue_overflow";
				return false;
			}
			const event = validateEvent(candidate);
			if (event.consent_status !== "granted") {
				this.#droppedConsentRevoked += 1;
				return false;
			}
			this.#queue.push(event);
			return true;
		} catch {
			this.#droppedValidationOrPrivacy += 1;
			return false;
		}
	}

	/** Flush queued events to the sink. Never throws; sink failures record clean `"unknown"` health. */
	async flush(): Promise<TelemetryEmitterHealth> {
		if (!this.#isConsentGranted()) {
			this.#droppedConsentRevoked += this.#queue.length;
			this.#queue.length = 0;
			return this.health();
		}
		if (this.#queue.length === 0) {
			return this.health();
		}
		const batch = this.#queue.splice(0, this.#queue.length);
		try {
			await this.#sink.writeBatch(batch);
			this.#emitted += batch.length;
		} catch (error) {
			this.#sinkState = "unknown";
			this.#sinkErrorCode = classifySinkError(error);
		}
		return this.health();
	}

	health(): TelemetryEmitterHealth {
		return {
			queued: this.#queue.length,
			emitted: this.#emitted,
			droppedQueueOverflow: this.#droppedQueueOverflow,
			droppedConsentRevoked: this.#droppedConsentRevoked,
			droppedValidationOrPrivacy: this.#droppedValidationOrPrivacy,
			sinkState: this.#sinkState,
			sinkErrorCode: this.#sinkErrorCode,
		};
	}
}

function classifySinkError(error: unknown): string {
	if (error !== null && typeof error === "object" && "code" in error) {
		const code = (error as { code?: unknown }).code;
		if (typeof code === "string" && /^[A-Z0-9_]{2,32}$/.test(code)) {
			return code;
		}
	}
	return "sink_write_failed";
}
