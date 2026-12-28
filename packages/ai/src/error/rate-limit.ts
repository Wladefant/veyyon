/**
 * Rate limit reason classification and backoff calculation utilities.
 * Ported from opencode-antigravity-auth plugin for consistency.
 */

export type RateLimitReason =
	| "QUOTA_EXHAUSTED"
	| "RATE_LIMIT_EXCEEDED"
	| "MODEL_CAPACITY_EXHAUSTED"
	| "SERVER_ERROR"
	| "UNKNOWN";

const QUOTA_EXHAUSTED_BACKOFF_MS = 30 * 60 * 1000; // 30 min
const RATE_LIMIT_EXCEEDED_BACKOFF_MS = 30 * 1000; // 30s
const MODEL_CAPACITY_BASE_MS = 45 * 1000; // 45s base
const MODEL_CAPACITY_JITTER_MS = 30 * 1000; // ±15s
const SERVER_ERROR_BACKOFF_MS = 20 * 1000; // 20s

/**
 * What a rate-limit backoff is spent on. The context sets the cost of an `UNKNOWN` reason; every
 * readable reason costs the same in both.
 *
 * - `"credential-park"`: auth storage parks the failing credential until the window passes, and the
 *   next request rotates to a sibling credential. An unreadable failure is parked as long as a spent
 *   quota, since a credential whose allowance is gone fails again on every retry inside the window.
 * - `"selector-suppression"`: the retry fallback chain skips the failing model selector until the
 *   window passes and retries the next selector. An unreadable failure suppresses the selector for
 *   five minutes, so a failure the rules cannot read does not remove a model from the chain for the
 *   whole quota window.
 */
export const RATE_LIMIT_BACKOFF_CONTEXTS = ["credential-park", "selector-suppression"] as const;
export type RateLimitBackoffContext = (typeof RATE_LIMIT_BACKOFF_CONTEXTS)[number];

/** Cost of an `UNKNOWN` reason, per {@link RateLimitBackoffContext}. */
const UNREADABLE_FAILURE_BACKOFF_MS: Record<RateLimitBackoffContext, number> = {
	"credential-park": QUOTA_EXHAUSTED_BACKOFF_MS,
	"selector-suppression": 5 * 60 * 1000,
};

const ACCOUNT_RATE_LIMIT_PATTERN =
	/\baccount(?:'s)?\b[^\n]{0,80}\brate.?limit\b|\brate.?limit\b[^\n]{0,80}\baccount\b/i;
// Restrict cap qualifiers to account usage so 每分钟请求上限 stays transient.
const CN_QUOTA_EXHAUSTED_PATTERN =
	/(?:额度|配额|余额|点数|积分)(?:已)?(?:不足|耗尽|用完|用尽)|达到(?:(?:今日|当日|每日|本月|当月|每月|账号|账户)(?:免费|订阅|套餐)?(?:调用|使用|请求|额度|配额)?|(?:免费|订阅|套餐)(?:调用|使用|请求|额度|配额)?|调用|使用|额度|配额)(?:次数|量)?上限/;

const INSUFFICIENT_BALANCE_PATTERN = /insufficient.?balance/i;
const SPEND_LIMIT_PATTERN = /spend(?:ing)?[\s_-]?(?:limit|cap(?![a-z]))/i;
// Kimi Code returns HTTP 403 with `type: "access_terminated_error"` when a
// subscription's monthly usage pool is exhausted. Keep text matching restricted
// to structured error-code/type positions (JSON fields, formatted stream/API error
// headers, explicit `code=`/`type=` annotations, or bare/leading tokens) and
// defer to any conflicting non-empty structured error code so prose like
// `Invalid value for model: 'access_terminated_error'` cannot trigger rotation.
const ACCESS_TERMINATED_ERROR_CODE = "access_terminated_error";
const JSON_ERROR_FIELD_PATTERN = /\\?"(code|type)\\?"\s*:\s*\\?"([^"\\]*)\\?"/gi;
const HEADER_PREFIX_WORD_PATTERN = /^[\w./-]+$/;
const PAREN_ERROR_TYPE_PATTERN = /\b(?:(?:stream|api)[ \t]+)?error[ \t]*\([ \t]*([^\s)]+)[ \t]*\)[ \t]*:/gi;
const EXPLICIT_ERROR_CODE_PATTERN =
	/(?:^|[\s(,;])(?:error\s+code\s+|(?:error[._-])?(?:code|type)\s*=\s*)(["']?)([^"'\s,;)\]}:]+)\1/gi;
const LEADING_API_ERROR_PREFIX_PATTERN = /^(?:[\w.-]+\s+){0,6}api\s+error$/;
const TRAILING_HTTP_STATUS_PATTERN = /\(\s*\d{3}\s*\)$|(?:^|\s)\d{3}$/;
const HTTP_STATUS_DIGITS_PATTERN = /^\d{3}$/;

/** Normalize a machine-readable provider error code, returning `undefined` when absent or blank. */
export function normalizeErrorCode(code: string | undefined): string | undefined {
	const normalized = code?.trim().toLowerCase();
	return normalized && normalized.length > 0 ? normalized : undefined;
}

interface ParsedJsonErrorEnvelope {
	readonly code: string | undefined;
	readonly type: string | undefined;
	readonly message: string | undefined;
}

function tryParseJsonErrorEnvelope(text: string): ParsedJsonErrorEnvelope | undefined {
	const braceIndex = text.indexOf("{");
	if (braceIndex === -1) return undefined;
	const candidate = text.slice(braceIndex).trim();
	if (!candidate.endsWith("}")) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(candidate);
	} catch {
		return undefined;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
	const record = parsed as Record<string, unknown>;
	const nested = record.error;
	const source =
		typeof nested === "object" && nested !== null && !Array.isArray(nested)
			? (nested as Record<string, unknown>)
			: record;
	const code = typeof source.code === "string" ? normalizeErrorCode(source.code) : undefined;
	const type = typeof source.type === "string" ? normalizeErrorCode(source.type) : undefined;
	const message =
		typeof source.message === "string"
			? source.message
			: typeof record.message === "string"
				? record.message
				: undefined;
	return { code, type, message };
}

function scanJsonErrorFields(text: string): boolean | undefined {
	let firstCode: string | undefined;
	let firstType: string | undefined;
	JSON_ERROR_FIELD_PATTERN.lastIndex = 0;
	for (let match = JSON_ERROR_FIELD_PATTERN.exec(text); match !== null; match = JSON_ERROR_FIELD_PATTERN.exec(text)) {
		const field = match[1].toLowerCase();
		const value = normalizeErrorCode(match[2]);
		if (value === undefined) continue;
		if (field === "code") {
			if (HTTP_STATUS_DIGITS_PATTERN.test(value)) continue;
			firstCode ??= value;
		} else {
			if (value === "error") continue;
			firstType ??= value;
		}
	}
	if (firstCode !== undefined) return firstCode === ACCESS_TERMINATED_ERROR_CODE;
	if (firstType !== undefined) return firstType === ACCESS_TERMINATED_ERROR_CODE;
	return undefined;
}

/**
 * Extract the error type from an authoritative leading error header such as
 * `Anthropic stream error (invalid_request_error): ...` or `API error (access_terminated_error): ...`.
 * Uses linear string scanning (no overlapping regex quantifiers) and ignores 3-digit HTTP status
 * codes like `(403)` / `(429)` so callers fall through to the response body.
 */
function extractLeadingErrorHeaderType(text: string): string | undefined {
	const trimmed = text.trimStart();
	const openParen = trimmed.indexOf("(");
	if (openParen <= 0) return undefined;

	const rawPrefix = trimmed.slice(0, openParen);
	if (rawPrefix.includes("\n") || rawPrefix.includes("\r")) return undefined;

	const prefix = rawPrefix.trimEnd();
	if (prefix.length === 0 || prefix.length > 160) return undefined;
	const words = prefix.split(/\s+/);
	if (words.length === 0 || words.length > 8) return undefined;
	if (words[words.length - 1].toLowerCase() !== "error") return undefined;
	for (const word of words) {
		if (!HEADER_PREFIX_WORD_PATTERN.test(word)) return undefined;
	}

	const closeParen = trimmed.indexOf(")", openParen + 1);
	if (closeParen === -1) return undefined;

	let cursor = closeParen + 1;
	while (cursor < trimmed.length && (trimmed[cursor] === " " || trimmed[cursor] === "\t")) {
		cursor += 1;
	}
	if (trimmed[cursor] !== ":") return undefined;

	const token = normalizeErrorCode(trimmed.slice(openParen + 1, closeParen));
	if (token === undefined || /\s/.test(token) || HTTP_STATUS_DIGITS_PATTERN.test(token)) {
		return undefined;
	}
	return token;
}

function matchesLeadingAccessTerminated(trimmed: string): boolean {
	const lower = trimmed.toLowerCase();
	const idx = lower.indexOf(ACCESS_TERMINATED_ERROR_CODE);
	if (idx === -1) return false;

	const after = lower.slice(idx + ACCESS_TERMINATED_ERROR_CODE.length).trimStart();
	if (after.length > 0 && !after.startsWith(":")) return false;

	if (idx === 0) return true;

	const rawPrefix = lower.slice(0, idx);
	const lastChar = rawPrefix[rawPrefix.length - 1];
	if (lastChar !== ":" && lastChar !== "-" && lastChar !== "–" && !/\s/.test(lastChar)) {
		return false;
	}

	const withoutSeparator = rawPrefix
		.trimEnd()
		.replace(/[:\-–]$/, "")
		.trimEnd();
	if (withoutSeparator.length === 0) return true;

	const withoutStatus = withoutSeparator.replace(TRAILING_HTTP_STATUS_PATTERN, "").trimEnd();
	if (withoutStatus.length === 0 || withoutStatus === "http" || withoutStatus === "error") {
		return true;
	}
	return LEADING_API_ERROR_PREFIX_PATTERN.test(withoutStatus);
}

function matchesUnstructuredAccessTerminated(text: string): boolean {
	const trimmed = text.trim();
	if (trimmed.length === 0) return false;

	const leadingHeaderType = extractLeadingErrorHeaderType(trimmed);
	if (leadingHeaderType !== undefined) {
		return leadingHeaderType === ACCESS_TERMINATED_ERROR_CODE;
	}

	if (trimmed.includes("(") && trimmed.includes(")") && trimmed.includes(":")) {
		PAREN_ERROR_TYPE_PATTERN.lastIndex = 0;
		for (
			let parenMatch = PAREN_ERROR_TYPE_PATTERN.exec(trimmed);
			parenMatch !== null;
			parenMatch = PAREN_ERROR_TYPE_PATTERN.exec(trimmed)
		) {
			const token = normalizeErrorCode(parenMatch[1]);
			if (token === undefined || HTTP_STATUS_DIGITS_PATTERN.test(token)) continue;
			return token === ACCESS_TERMINATED_ERROR_CODE;
		}
	}

	let firstExplicitCode: string | undefined;
	EXPLICIT_ERROR_CODE_PATTERN.lastIndex = 0;
	for (
		let match = EXPLICIT_ERROR_CODE_PATTERN.exec(trimmed);
		match !== null;
		match = EXPLICIT_ERROR_CODE_PATTERN.exec(trimmed)
	) {
		const value = normalizeErrorCode(match[2]);
		if (value === undefined || value === "error" || HTTP_STATUS_DIGITS_PATTERN.test(value)) continue;
		firstExplicitCode = value;
		break;
	}
	if (firstExplicitCode !== undefined) {
		return firstExplicitCode === ACCESS_TERMINATED_ERROR_CODE;
	}

	return matchesLeadingAccessTerminated(trimmed);
}

/**
 * Whether an error identifies Kimi's `access_terminated_error` quota termination.
 * A conflicting non-empty structured error code/type (passed in `structuredCode`,
 * carried in an authoritative leading stream/API error header, or present in a JSON
 * error envelope) always wins and returns `false`.
 */
function matchesAccessTerminatedError(errorMessage: string, structuredCode?: string): boolean {
	const normalizedCode = normalizeErrorCode(structuredCode);
	if (normalizedCode !== undefined) {
		return normalizedCode === ACCESS_TERMINATED_ERROR_CODE;
	}

	const leadingHeaderType = extractLeadingErrorHeaderType(errorMessage);
	if (leadingHeaderType !== undefined) {
		return leadingHeaderType === ACCESS_TERMINATED_ERROR_CODE;
	}

	const envelope = tryParseJsonErrorEnvelope(errorMessage);
	if (envelope !== undefined) {
		const effectiveCode =
			envelope.code !== undefined && !HTTP_STATUS_DIGITS_PATTERN.test(envelope.code) ? envelope.code : undefined;
		const effectiveType = envelope.type !== undefined && envelope.type !== "error" ? envelope.type : undefined;
		if (effectiveCode !== undefined) return effectiveCode === ACCESS_TERMINATED_ERROR_CODE;
		if (effectiveType !== undefined) return effectiveType === ACCESS_TERMINATED_ERROR_CODE;
		return envelope.message !== undefined && matchesUnstructuredAccessTerminated(envelope.message);
	}

	const jsonFieldVerdict = scanJsonErrorFields(errorMessage);
	if (jsonFieldVerdict !== undefined) return jsonFieldVerdict;

	return matchesUnstructuredAccessTerminated(errorMessage);
}
// A 429 whose `x-ratelimit-limit` or `x-ratelimit-limit-*` header reports 0
// (e.g. Mistral `x-ratelimit-limit-req-minute: 0` for a model the plan does not
// cover) is an entitlement wall, not a window: no wait or replay can succeed.
// Headers do not survive into persisted turns, so transports append
// {@link formatZeroAllowanceNotice} to the message and the text classifiers
// below key on it.
const ZERO_ALLOWANCE_PATTERN = /\bx-ratelimit-limit(?:-[a-z0-9-]+)?:\s*0(?![\d.])/i;

/**
 * Actionable suffix for a 429 whose `header` (`x-ratelimit-limit` or an
 * `x-ratelimit-limit-*` name) reported a zero allowance. Recognized by
 * {@link matchesUsageLimitText} and {@link parseRateLimitReason}.
 */
export function formatZeroAllowanceNotice(header: string): string {
	return `(${header}: 0 — this plan grants no allowance for the model; switch models or upgrade the plan)`;
}
// Google's generic rate limiter, on every Gemini surface (Cloud Code Assist, Gemini CLI, Vertex):
// `"message": "Resource has been exhausted (e.g. check quota).", "status": "RESOURCE_EXHAUSTED"`
// with no ErrorInfo detail and no retry hint. It is the per-minute throttle, and the same body
// is served while the account's daily quota is full, so it says nothing about the day. The
// daily wall on Antigravity is a different sentence, "You have exhausted your capacity on this
// model. Your quota will reset after …", matched first below. Read as a daily wall, this body
// cost a 30-minute backoff, which exceeds `retry.maxDelayMs` and ended the turn on an error
// that a 45-second retry clears.
const GOOGLE_GENERIC_LIMITER_PATTERN = /resource has been exhausted \(e\.g\.,? check quota\)/i;
// gRPC/Connect end-streams carry the status as its name (`resource_exhausted`) and HTTP bodies
// as the phrase ("resource exhausted"). The token is stripped before the text rules run, so a
// body that also states a quota or a rate limit keeps that classification, and a body that
// states nothing else is transient model capacity.
const RESOURCE_EXHAUSTED_STATUS_PATTERN = /resource.?exhausted/gi;
// A status code named in prose is a whole number. `lower.includes("503")` also
// fired inside `5030 credits remaining` and inside a request id, which routed an
// exhausted balance to a 45-second capacity backoff instead of rotating the
// credential. Digit boundaries, not substrings. A bare `500ms` latency figure
// still reads as a status, which no report has produced and which a unit suffix
// would have to be enumerated to exclude.
const CAPACITY_STATUS_PATTERN = /(?<!\d)(?:503|529)(?!\d)/;
// 502 and 504 are the same claim 500 makes — an upstream broke or timed out, and the next attempt
// reaches a peer that may not have. They were missing, so a bare `HTTP 502 Bad Gateway` matched no
// branch, returned UNKNOWN, and the fallback selector was suppressed for five minutes over a
// gateway blip that a twenty-second wait clears. Same digit-boundary guard as above: `5040` is a
// token count, not a status.
const SERVER_ERROR_STATUS_PATTERN = /(?<!\d)(?:500|502|504)(?!\d)/;

/**
 * Classify a rate-limit error message into a reason category.
 * Priority order: QUOTA (Antigravity "quota will reset") > Google's generic limiter body >
 * MODEL_CAPACITY > QUOTA (account) > RATE_LIMIT > QUOTA (generic) > SERVER_ERROR > bare
 * resource-exhausted status > UNKNOWN.
 *
 * A bare "resource exhausted" / "resource_exhausted" status, and Google's "Resource has been
 * exhausted (e.g. check quota)" body, map to MODEL_CAPACITY (transient, short wait).
 * "quota exceeded" / "quota will reset" map to QUOTA_EXHAUSTED (long wait, switch account).
 */
export function parseRateLimitReason(errorMessage: string, structuredCode?: string): RateLimitReason {
	const lowerWithStatus = errorMessage.toLowerCase();
	const lower = lowerWithStatus.replace(RESOURCE_EXHAUSTED_STATUS_PATTERN, "");
	const hasResourceExhaustedStatus = lower !== lowerWithStatus;

	// Antigravity / Cloud Code Assist surface multi-hour daily-quota exhaustion as
	// "You have exhausted your capacity on this model. Your quota will reset after …".
	// The literal "capacity" used to pre-empt the QUOTA branch even though "quota
	// will reset" is the long-wait signal — short-circuit here before the
	// MODEL_CAPACITY fallthrough so credential rotation (not 60s backoff) kicks in.
	// A zero-allowance notice is the same quota state, though its "Rate limit
	// exceeded" body would otherwise land in RATE_LIMIT_EXCEEDED below.
	if (
		lower.includes("quota will reset") ||
		lower.includes("exhausted your capacity") ||
		ZERO_ALLOWANCE_PATTERN.test(errorMessage) ||
		SPEND_LIMIT_PATTERN.test(errorMessage) ||
		matchesAccessTerminatedError(errorMessage, structuredCode)
	) {
		return "QUOTA_EXHAUSTED";
	}

	if (GOOGLE_GENERIC_LIMITER_PATTERN.test(errorMessage)) {
		return "MODEL_CAPACITY_EXHAUSTED";
	}

	if (lower.includes("capacity") || lower.includes("overloaded") || CAPACITY_STATUS_PATTERN.test(lower)) {
		return "MODEL_CAPACITY_EXHAUSTED";
	}

	if (ACCOUNT_RATE_LIMIT_PATTERN.test(errorMessage)) {
		return "QUOTA_EXHAUSTED";
	}

	if (
		lower.includes("per minute") ||
		lower.includes("rate limit") ||
		lower.includes("too many requests") ||
		lower.includes("presque")
	) {
		return "RATE_LIMIT_EXCEEDED";
	}

	if (
		lower.includes("exhausted") ||
		lower.includes("quota") ||
		lower.includes("usage limit") ||
		// Cursor: `resource_exhausted: … You're out of usage. Switch to Auto … (ERROR_RATE_LIMITED)`. The
		// plan's allowance for the model is spent; with the status token stripped nothing else here
		// matched, so the body read as transient capacity and was retried every minute.
		lower.includes("out of usage") ||
		// xAI SuperGrok: HTTP 403 "run out of credits" / spending-limit is an
		// account-local cap — rotate, don't treat as auth failure.
		lower.includes("run out of credits") ||
		lower.includes("out of credits") ||
		CN_QUOTA_EXHAUSTED_PATTERN.test(errorMessage) ||
		INSUFFICIENT_BALANCE_PATTERN.test(errorMessage)
	) {
		return "QUOTA_EXHAUSTED";
	}

	if (
		SERVER_ERROR_STATUS_PATTERN.test(lower) ||
		lower.includes("internal error") ||
		lower.includes("internal server error")
	) {
		return "SERVER_ERROR";
	}

	if (hasResourceExhaustedStatus) {
		return "MODEL_CAPACITY_EXHAUSTED";
	}

	return "UNKNOWN";
}

/**
 * Backoff delay in ms for a rate limit `reason`, spent on `context`.
 * MODEL_CAPACITY gets jitter to prevent thundering herd. `UNKNOWN` costs what
 * {@link RateLimitBackoffContext} states for the caller's context.
 */
export function calculateRateLimitBackoffMs(reason: RateLimitReason, context: RateLimitBackoffContext): number {
	switch (reason) {
		case "QUOTA_EXHAUSTED":
			return QUOTA_EXHAUSTED_BACKOFF_MS;
		case "RATE_LIMIT_EXCEEDED":
			return RATE_LIMIT_EXCEEDED_BACKOFF_MS;
		case "MODEL_CAPACITY_EXHAUSTED":
			return MODEL_CAPACITY_BASE_MS + Math.random() * MODEL_CAPACITY_JITTER_MS;
		case "SERVER_ERROR":
			return SERVER_ERROR_BACKOFF_MS;
		case "UNKNOWN":
			return UNREADABLE_FAILURE_BACKOFF_MS[context];
	}
}

/** Detect usage/quota limit errors in error messages (persistent, requires credential switch). */
const USAGE_LIMIT_PATTERN =
	/usage.?limit|usage_limit_reached|usage_not_included|limit_reached|quota.?(?:exceeded|reached|insufficient)|resource.?exhausted|exhausted your capacity|quota will reset|insufficient.?(?:balance|quota)|run out of credits|out of credits|out of usage|personal-team-blocked|\bpayment[\s_-]+required\b/i;

// `isUsageLimitStatus` and `isUsageLimitOutcome` are gone. They were the quota decision tree written
// a second time, outside the registry: `isUsageLimit(error) || isUsageLimitOutcome(status, message)`
// appeared at six call sites, because each half missed a case the other caught. The rules now live
// once, in the `quota` family in `domains/account.ts`, and the question has one accessor,
// `isUsageLimit` in `flags.ts`. The parts that family reads — `matchesUsageLimitText`,
// `isOpaqueStatusBody`, `parseRateLimitReason` — stay here.

/**
 * A 429 body is opaque when it carries no signal beyond the status itself —
 * empty, whitespace-only, the status digits with HTTP/JSON framing, or
 * generic punctuation. Anything else (retry hints, capacity wording, error
 * descriptions) is informative enough to defer to the classifier.
 */
export function isOpaqueStatusBody(message: string): boolean {
	const cleaned = message
		.replace(/\b429\b/g, "")
		.replace(/\b(?:http|https|status|error|code|response|message)\b/gi, "");
	return !/[a-z\d]{3,}/i.test(cleaned);
}

/**
 * Internal text matcher for usage/quota-limit phrasing. NOT part of the public
 * API — callers classify through {@link import("./flags").isUsageLimit} (the
 * flag accessor). `flags.ts` consumes this to populate `Flag.UsageLimit`, and
 * {@link isUsageLimitOutcome} uses it for the account-rotation decision.
 */
export function matchesUsageLimitText(errorMessage: string, structuredCode?: string): boolean {
	return (
		CN_QUOTA_EXHAUSTED_PATTERN.test(errorMessage) ||
		USAGE_LIMIT_PATTERN.test(errorMessage) ||
		SPEND_LIMIT_PATTERN.test(errorMessage) ||
		ACCOUNT_RATE_LIMIT_PATTERN.test(errorMessage) ||
		ZERO_ALLOWANCE_PATTERN.test(errorMessage) ||
		matchesAccessTerminatedError(errorMessage, structuredCode)
	);
}
