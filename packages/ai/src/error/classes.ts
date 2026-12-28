import type { CapturedHttpErrorResponse } from "../utils/http-inspector";
import { readProviderErrorBody } from "./error-body";

/** Prefix on errors raised when an Anthropic SSE stream envelope is malformed. */
export const STREAM_ENVELOPE_ERROR_PREFIX = "Anthropic stream envelope error:";

/**
 * The message a provider states when a turn ends on a finish reason that is a
 * failure rather than a completion.
 *
 * ONE OWNER FOR THE WORDING AND THE MATCHER. Each provider used to phrase this
 * itself and {@link PROVIDER_FINISH_ERROR_PATTERN} lived in the turn domain,
 * matching one of those phrasings. OpenAI Completions worded its message to
 * suit the regex on purpose and retried; Amazon Bedrock said "Generation failed
 * with stop reason: error" and both Google paths said "Generation failed with
 * finish reason: error", neither of which the regex matched, so the identical
 * failure retried on one provider and walled on three. Minting the string here,
 * beside the pattern that reads it, means a change to either is a change to
 * both. It sits beside the other wordings the classifier matches, in a module
 * that imports no classifier, so the turn domain reads it without an import cycle.
 */
export function providerFinishErrorMessage(reason: string | undefined): string {
	return `Provider finish_reason: ${reason || "unknown"}`;
}

/**
 * Matches the message {@link providerFinishErrorMessage} mints, and the three
 * legacy phrasings that reached persisted sessions before it existed. A resumed
 * transcript replays the wording of the version that wrote it, so dropping the
 * legacy alternatives would reclassify history.
 */
export const PROVIDER_FINISH_ERROR_PATTERN =
	/\bProvider (?:returned error finish_reason|finish_reason:\s*(?:error|insufficient_system_resource))\b|\bGeneration failed with (?:stop|finish) reason:\s*error\b/i;

/** Structured HTTP errors thrown by provider clients. */
export interface ProviderHttpErrorOptions {
	/** Response headers; enables `retry-after`/rate-limit extraction downstream. */
	headers?: Headers;
	/** Machine-readable error code from the response body (`error.code` / `error.type`). */
	code?: string;
	cause?: unknown;
}

/** Non-2xx HTTP response from a provider. */
export class ProviderHttpError extends Error {
	readonly status: number;
	readonly headers: Headers | undefined;
	readonly code: string | undefined;

	constructor(message: string, status: number, options?: ProviderHttpErrorOptions) {
		super(message, options?.cause === undefined ? undefined : { cause: options.cause });
		this.name = "ProviderHttpError";
		this.status = status;
		this.headers = options?.headers;
		this.code = options?.code;
	}
}

function nonEmptyString(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

/** Non-2xx response from an OpenAI-wire endpoint, with the decoded body attached. */
export class OpenAIHttpError extends ProviderHttpError {
	readonly captured: CapturedHttpErrorResponse;

	constructor(message: string, captured: CapturedHttpErrorResponse, code?: string, cause?: unknown) {
		super(message, captured.status, { headers: captured.headers, code, cause });
		this.name = "OpenAIHttpError";
		this.captured = captured;
	}

	/**
	 * Pull a human-readable message and machine code out of an OpenAI-style error
	 * envelope (`{ error: { message, code, type } }`), tolerating the flat shapes
	 * compat hosts return (`{ error: "..." }`, `{ message: "...", code: "..." }`)
	 * and falling back to the raw body text.
	 */
	static parseEnvelope(
		bodyJson: unknown,
		bodyText: string | undefined,
	): { detail: string | undefined; code: string | undefined } {
		if (typeof bodyJson === "object" && bodyJson !== null) {
			const envelope = bodyJson as { error?: unknown; message?: unknown; code?: unknown; type?: unknown };
			const topCode = nonEmptyString(envelope.code);
			const topType = nonEmptyString(envelope.type);
			const error = envelope.error;
			if (typeof error === "object" && error !== null) {
				const { message, code, type } = error as { message?: unknown; code?: unknown; type?: unknown };
				return {
					detail: typeof message === "string" && message.length > 0 ? message : bodyText,
					code: nonEmptyString(code) ?? topCode ?? nonEmptyString(type) ?? topType,
				};
			}
			const fallbackCode = topCode ?? topType;
			if (typeof error === "string" && error.length > 0) {
				return { detail: error, code: fallbackCode };
			}
			if (typeof envelope.message === "string" && envelope.message.length > 0) {
				return { detail: envelope.message, code: fallbackCode };
			}
			if (fallbackCode !== undefined) {
				return { detail: bodyText, code: fallbackCode };
			}
		}
		return { detail: bodyText, code: undefined };
	}
}

/** Non-2xx response from the Anthropic API. */
export class AnthropicApiError extends ProviderHttpError {
	declare readonly headers: Headers;
	readonly requestId: string | null;

	constructor(status: number, message: string, headers: Headers) {
		super(message, status, { headers });
		this.name = "AnthropicApiError";
		this.requestId = headers.get("request-id");
	}

	static async fromResponse(response: Response): Promise<AnthropicApiError> {
		// The STATUS is the failure being classified; the body is extra detail on it. A body that cannot be
		// read (already consumed, connection dropped) must not turn an HTTP error into a read error, and the
		// read itself is bounded because a 4xx from a proxy is not always a small envelope.
		const body = await readProviderErrorBody(response);
		// THIS SPELLING IS LOAD-BEARING, and it is not the generic empty-detail wording on purpose:
		// the overflow classifier matches `400`/`413` followed by `status code (no body)` to recognise
		// an overlong prompt that Anthropic rejects with no envelope at all, so changing these bytes
		// silently retires auto-compaction for that case.
		const detail = body.text.trim().length === 0 ? "status code (no body)" : body.detail;
		return new AnthropicApiError(response.status, `${response.status} ${detail}`, response.headers);
	}
}

/**
 * A request that received no response: the dial, the TLS handshake or the socket failed first.
 *
 * The message is the cause's own sentence, because that sentence is the only part that tells a port
 * nothing listens on from a name that does not resolve from a certificate that does not verify. The
 * registry reads transience from the cause, as it does for a fetch any other provider threw; a fixed
 * "Connection error." read as transient whatever failed, so a host that does not exist was redialed
 * by the provider ladder and then by the turn, and the operator was shown none of the reason.
 */
export class AnthropicConnectionError extends Error {
	constructor(cause: unknown) {
		super(cause instanceof Error && cause.message.length > 0 ? cause.message : "Connection error.", { cause });
		this.name = "AnthropicConnectionError";
	}
}

/** No response headers arrived within the configured request timeout. */
export class AnthropicConnectionTimeoutError extends Error {
	constructor() {
		super("Request timed out.");
		this.name = "AnthropicConnectionTimeoutError";
	}
}

/**
 * A malformed Anthropic SSE stream envelope — events arriving out of order
 * (before `message_start`) or otherwise violating the message-event grammar.
 * The message is prefixed with {@link STREAM_ENVELOPE_ERROR_PREFIX} so the
 * shared envelope predicates classify it.
 */
export class AnthropicStreamEnvelopeError extends Error {
	constructor(detail: string) {
		super(`${STREAM_ENVELOPE_ERROR_PREFIX} ${detail}`);
		this.name = "AnthropicStreamEnvelopeError";
	}
}

/** Non-2xx response (or in-stream exception event) from the Bedrock runtime API. */
export class BedrockApiError extends ProviderHttpError {
	override readonly name = "BedrockApiError";
}

/** Non-2xx response (or in-stream error chunk) from the Cloud Code Assist API. */
export class GeminiCliApiError extends ProviderHttpError {
	override readonly name = "GeminiCliApiError";
}

/** Non-2xx response (or in-stream error chunk) from the Google Generative Language / Vertex API. */
export class GoogleApiError extends ProviderHttpError {
	override readonly name = "GoogleApiError";
}

/** Non-2xx response from the Ollama `/api/chat` endpoint. */
export class OllamaApiError extends ProviderHttpError {
	override readonly name = "OllamaApiError";
}

/** Auth gateway HTTP failure. */
export class AuthGatewayError extends ProviderHttpError {
	constructor(message: string, status: number, headers?: Headers, code?: string) {
		super(message, status, { headers, code });
		this.name = "AuthGatewayError";
	}
}

/** Prefix on the message of every Codex websocket transport failure. */
export const CODEX_WEBSOCKET_TRANSPORT_ERROR_PREFIX = "Codex websocket transport error";

/**
 * Raised by the Codex websocket transport. It lives here, not beside the
 * transport, so `classify()` reaches it by identity instead of by name.
 */
export class CodexWebSocketTransportError extends Error {
	constructor(detail: string, options?: ErrorOptions) {
		super(`${CODEX_WEBSOCKET_TRANSPORT_ERROR_PREFIX}: ${detail}`, options);
		this.name = "CodexWebSocketTransportError";
	}
}

export class CodexWhitespaceToolCallLoopError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CodexWhitespaceToolCallLoopError";
	}
}

export class CodexProviderStreamError extends Error {
	readonly retryable: boolean;
	/** Provider error code (`error.code` / `error.type`) when the event carried one. */
	readonly code: string | undefined;

	constructor(message: string, options: { retryable: boolean; code?: string; cause?: unknown }) {
		super(message, { cause: options.cause });
		this.name = "CodexProviderStreamError";
		this.retryable = options.retryable;
		this.code = options.code;
	}
}

export class AuthBrokerError extends Error {
	readonly status: number | undefined;
	readonly body: string | undefined;
	constructor(message: string, opts: { status?: number; body?: string; cause?: unknown } = {}) {
		super(message, { cause: opts.cause });
		this.name = "AuthBrokerError";
		this.status = opts.status;
		this.body = opts.body;
	}
}

/**
 * A broker answered 404 to `GET /v1/snapshot/stream`: it predates the SSE
 * endpoint. `RemoteAuthCredentialStore` reads this as the signal to fall back
 * to long-polling for the rest of the process.
 */
export class AuthBrokerStreamUnsupportedError extends AuthBrokerError {
	constructor(message = "Auth broker does not support /v1/snapshot/stream") {
		super(message, { status: 404 });
		this.name = "AuthBrokerStreamUnsupportedError";
	}
}
