import { anthropicResetDelayMs, resetHeaderTargetMs } from "@veyyon/utils/fetch-retry";

export type HeadersLike = Headers | Record<string, string | undefined> | undefined | null;

const RETRY_AFTER_HINT = "retry-after-ms=";

export function formatErrorMessageWithRetryAfter(error: unknown, headers?: HeadersLike): string {
	return appendRetryAfterHint(errorText(error), error, headers);
}

/** `error`'s own text: its message when it is an `Error`, otherwise its JSON or string form. */
export function errorText(error: unknown): string {
	if (error instanceof Error) return error.message;
	try {
		return JSON.stringify(error) ?? String(error);
	} catch {
		try {
			return String(error);
		} catch {
			return "Unknown error";
		}
	}
}

/**
 * `message` with the server-directed wait appended as `retry-after-ms=<n>`, read from `headers` or
 * else from the headers `error` holds. A message that already states the hint is returned unchanged.
 */
export function appendRetryAfterHint(message: string, error: unknown, headers?: HeadersLike): string {
	if (message.includes(RETRY_AFTER_HINT)) {
		return message;
	}

	const retryAfterMs = getRetryAfterMsFromHeaders(headers ?? getHeadersFromError(error));
	if (retryAfterMs === undefined) {
		return message;
	}

	return `${message} ${RETRY_AFTER_HINT}${retryAfterMs}`;
}

export function getRetryAfterMsFromHeaders(headers: HeadersLike): number | undefined {
	if (!headers) return undefined;

	try {
		const retryAfterMs = parseRetryAfterMsHeader(getHeaderValue(headers, "retry-after-ms"));
		const retryAfter = parseRetryAfterHeader(getHeaderValue(headers, "retry-after"));
		const resetMs = parseResetHeader(getHeaderValue(headers, "x-ratelimit-reset-ms"), "ms");
		const resetSeconds = parseResetHeader(getHeaderValue(headers, "x-ratelimit-reset"), "s");

		const candidates = [retryAfterMs, retryAfter, resetMs, resetSeconds].filter(
			(value): value is number => value !== undefined,
		);
		if (candidates.length > 0) return Math.max(...candidates);
		// Anthropic omits `retry-after` on a meaningful share of its 429s while
		// still stating, per bucket, when the limit refills. Consulted only after
		// the generic headers because those are the provider's direct answer to
		// "how long should you wait"; the reset clocks are the fallback for when
		// it did not give one.
		if (!(headers instanceof Headers)) return undefined;
		return anthropicResetDelayMs(headers);
	} catch {
		// Header bags are provider-controlled and occasionally Proxy-backed. A
		// malformed bag must not replace the request error we are formatting.
		return undefined;
	}
}

const RATE_LIMIT_LIMIT_HEADER = "x-ratelimit-limit";
const RATE_LIMIT_LIMIT_HEADER_PREFIX = "x-ratelimit-limit-";

function isRateLimitLimitHeader(name: string): boolean {
	return name === RATE_LIMIT_LIMIT_HEADER || name.startsWith(RATE_LIMIT_LIMIT_HEADER_PREFIX);
}

/**
 * Name of the first `x-ratelimit-limit` or `x-ratelimit-limit-*` header that
 * reports a zero allowance (for example `x-ratelimit-limit: 0`, Mistral
 * `x-ratelimit-limit-req-minute: 0`, or OpenAI `x-ratelimit-limit-requests: 0`),
 * or `undefined` when none does.
 *
 * A zero limit means the plan grants no quota for the model at all, so a 429
 * carrying one never clears by waiting; `retryResponse` and
 * `captureOpenAIHttpError` use it to fail fast instead of replaying.
 */
export function getZeroRateLimitHeader(headers: HeadersLike): string | undefined {
	if (!headers) return undefined;
	try {
		if (headers instanceof Headers) {
			for (const [name, value] of headers) {
				if (isRateLimitLimitHeader(name) && value.trim() === "0") return name;
			}
			return undefined;
		}
		for (const [key, value] of Object.entries(headers)) {
			const name = key.toLowerCase();
			if (isRateLimitLimitHeader(name) && typeof value === "string" && value.trim() === "0") return name;
		}
	} catch {
		// Header bags are provider-controlled and occasionally Proxy-backed.
		return undefined;
	}
	return undefined;
}

export function getHeadersFromError(error: unknown): HeadersLike {
	const seen = new Set<object>();
	let current = error;
	while (current !== null && typeof current === "object") {
		if (seen.has(current)) return undefined;
		seen.add(current);
		try {
			const direct =
				("headers" in current ? extractHeaders(current.headers) : undefined) ?? responseHeaders(current);
			if (direct) return direct;
			current = "cause" in current ? current.cause : undefined;
		} catch {
			// Exotic errors can expose throwing getters or Proxy traps. Header
			// discovery is advisory and must never mask the original failure.
			return undefined;
		}
	}
	return undefined;
}

function responseHeaders(value: object): HeadersLike {
	if (!("response" in value)) return undefined;
	const response = value.response;
	if (response === null || typeof response !== "object" || !("headers" in response)) return undefined;
	return extractHeaders(response.headers);
}

function extractHeaders(value: unknown): HeadersLike {
	if (!value) return undefined;
	if (value instanceof Headers) return value;
	if (!isHeaderRecord(value)) return undefined;
	return value;
}

function isHeaderRecord(value: unknown): value is Record<string, string | undefined> {
	if (value === null || typeof value !== "object") return false;
	return Object.values(value).every(entry => entry === undefined || typeof entry === "string");
}

function getHeaderValue(headers: Headers | Record<string, string | undefined>, name: string): string | undefined {
	if (headers instanceof Headers) {
		const value = headers.get(name);
		return value ?? undefined;
	}

	const target = name.toLowerCase();
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === target && typeof value === "string") {
			return value;
		}
	}
	return undefined;
}

/** `retry-after-ms` (Anthropic-style): a plain millisecond delta. */
function parseRetryAfterMsHeader(value: string | undefined): number | undefined {
	if (!value) return undefined;
	const ms = Number(value.trim());
	if (!Number.isFinite(ms) || ms < 0) return undefined;
	return Math.ceil(ms);
}

function parseRetryAfterHeader(value: string | undefined): number | undefined {
	if (!value) return undefined;
	const trimmed = value.trim();
	if (!trimmed) return undefined;

	const numeric = Number(trimmed);
	if (Number.isFinite(numeric)) {
		if (numeric < 0) return undefined;
		return Math.ceil(numeric * 1000);
	}

	const dateMs = Date.parse(trimmed);
	if (!Number.isNaN(dateMs)) {
		return Math.max(0, Math.ceil(dateMs - Date.now()));
	}

	return undefined;
}

function parseResetHeader(value: string | undefined, unit: "ms" | "s"): number | undefined {
	if (!value) return undefined;
	const numeric = Number(value);
	if (!Number.isFinite(numeric) || numeric < 0) return undefined;

	const target = resetHeaderTargetMs(numeric);
	if ("delta" in target) {
		// Not a timestamp: the raw value is a wait in the header's own unit.
		return Math.ceil(unit === "ms" ? numeric : numeric * 1000);
	}
	return Math.max(0, Math.ceil(target.atMs - Date.now()));
}
