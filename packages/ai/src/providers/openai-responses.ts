import { scheduler } from "node:timers/promises";
import { hostMatchesUrl } from "@veyyon/catalog/hosts";
import { $flag } from "@veyyon/utils/env";
import { structuredCloneJSON } from "@veyyon/utils/json";
import * as logger from "@veyyon/utils/logger";
import { errorMessage } from "@veyyon/utils/type-guards";
import { trimTrailingSlashes } from "@veyyon/utils/url";
import { getEnvApiKey } from "../env-api-key";
import * as AIError from "../error";
import type {
	AssistantMessage,
	CacheRetention,
	Context,
	Model,
	OpenAICompat,
	ProviderSessionState,
	RawSseEvent,
	ServiceTier,
	StopReason,
	StreamFunction,
	StreamOptions,
	Tool,
	ToolChoice,
} from "../types";
import {
	createOpenAIResponsesHistoryPayload,
	normalizeSystemPrompts,
	resolveCacheRetention,
	sanitizeOpenAIResponsesAssistantHistoryItemsForReplay,
} from "../utils";
import { type AbortSourceTracker, createAbortSourceTracker } from "../utils/abort";
import { withEmptyCompletionRetry } from "../utils/empty-completion-retry";
import { AssistantMessageEventStream } from "../utils/event-stream";
import { materializeDumpBody, type RawHttpRequestDump } from "../utils/http-inspector";
import {
	getOpenAIStreamFirstEventTimeoutMs,
	getOpenAIStreamIdleTimeoutMs,
	iterateWithIdleTimeout,
} from "../utils/idle-iterator";
import { OpenAIHttpError, type OpenAIStreamHandle, postOpenAIStream } from "../utils/openai-http";
import { conversationIdForOpenCode } from "../utils/opencode-headers";
import { notifyProviderResponse } from "../utils/provider-response";
import { callWithCopilotModelRetry } from "../utils/retry";
import {
	adaptSchemaForStrict,
	findStrictToolSchemaViolation,
	NO_STRICT,
	sanitizeSchemaForOpenAIResponses,
	toolWireSchema,
} from "../utils/schema";
import { notifyRawSseEvent, resolveOpenAiSseEventName } from "../utils/sse-debug";
import {
	carryRequiredToolCall,
	isForcedToolChoice,
	mapToOpenAIResponsesToolChoice,
	type OpenAIResponsesToolChoice,
	openAIToolCallForce,
} from "../utils/tool-choice";
import type { CacheControlEphemeral } from "./anthropic-wire";
import { compactGrammarDefinition } from "./grammar";
import { createInitialResponsesAssistantMessage } from "./initial-message";
import {
	getOpenAIEffortControlState,
	type OpenAIEffortControlState,
	planStableOpenAIEffort,
} from "./openai-configuration-update";
import {
	formatOpenAIInputText,
	isOfficialOpenAIResponsesEndpoint,
	type OpenAIPromptCachePolicy,
	resolveOpenAIPromptCachePolicy,
} from "./openai-prompt-cache";
import {
	applyOpenAIReasoningEffortFallback,
	clearOpenAIReasoningEffortFallbackState,
	createOpenAIReasoningEffortFallbackKey,
	createOpenAIReasoningEffortFallbackState,
	getOpenAIReasoningEffortFallback,
	type OpenAIReasoningEffortFallback,
	type OpenAIReasoningEffortFallbackState,
	rememberOpenAIReasoningEffortFallback,
	resolveOpenAIReasoningEffortFallback,
} from "./openai-reasoning-fallback";
import { processResponsesStream } from "./openai-responses-stream";
import type {
	Tool as OpenAITool,
	ReasoningEffort,
	ResponseCreateParamsStreaming,
	ResponseInput,
	ResponseStreamEvent,
} from "./openai-responses-wire";
import {
	applyCommonResponsesSamplingParams,
	applyOpenAIExtraBody,
	applyOpenAIGatewayRouting,
	applyResponsesCompatPolicy,
	applyWireModelIdTransform,
	buildResponsesDeltaInput,
	buildResponsesInput,
	clearOpenAIStrictToolsState,
	clearOpenAIToolChoiceState,
	createOpenAIStrictToolsState,
	createOpenAIToolChoiceState,
	disableStrictToolsForScope,
	getOpenAIPromptCacheKey,
	getOpenAIResponsesRoutingSessionId,
	getOpenAIStrictToolsScope,
	getOpenRouterResponsesSessionId,
	isCompiledGrammarTooLargeStrictError,
	isOpenAIResponsesProgressEvent,
	isOpenAIResponsesRefusedEncryptedReasoningError,
	isOpenRouterAnthropicModel,
	isStrictToolsDisabledForScope,
	isToolChoiceRejectedForScope,
	isToolChoiceRejection,
	type OpenAIStrictToolsScope,
	type OpenAIStrictToolsState,
	type OpenAIToolChoiceState,
	rejectToolChoiceForScope,
	replaysEncryptedReasoning,
	resolveOpenAICompatPolicy,
	resolveOpenAIOutputTokenParam,
	resolveOpenAIRequestSetup,
	resolveOpenAIResponsesOutputClamp,
	shouldRetryWithoutStrictTools,
	supportsFreeformApplyPatch,
} from "./openai-shared";

export { supportsFreeformApplyPatch } from "./openai-shared";

// OpenAI Responses-specific options
export interface OpenAIResponsesOptions extends StreamOptions {
	reasoning?: "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
	reasoningSummary?: "auto" | "detailed" | "concise" | null;
	serviceTier?: ServiceTier;
	textVerbosity?: "low" | "medium" | "high";
	toolChoice?: ToolChoice;
	openrouterVariant?: string;
	maxTokensExplicit?: boolean;
	disableReasoning?: boolean;
	/**
	 * Stateful turns: chain via `previous_response_id` + delta input instead of
	 * replaying the full transcript. Forces `store: true` (the platform only
	 * resolves stored responses). Defaults ON against the official OpenAI API
	 * and OFF for other Responses endpoints; `VEYYON_OPENAI_STATEFUL` overrides the
	 * default, and `false` here vetoes everything. Requires `sessionId` +
	 * `providerSessionState`. Falls back to a full replay whenever history
	 * mutates or the server reports a stale id.
	 */
	statefulResponses?: boolean;
	/**
	 * Override catalog compat for strict tool call/result pairing when building
	 * Responses API inputs. Default behavior is catalog compat; this is only for
	 * debugging/adapter wrappers.
	 */
	strictResponsesPairing?: boolean;
	/**
	 * Override catalog compat for `include: ["reasoning.encrypted_content"]`.
	 * Default behavior is catalog compat; this is only for debugging/adapter wrappers.
	 */
	includeEncryptedReasoning?: boolean;
	/**
	 * Override catalog compat for stripping `type: "reasoning"` items from
	 * replayed conversation history before request encoding. Default behavior is
	 * catalog compat; this is only for debugging/adapter wrappers.
	 */
	filterReasoningHistory?: boolean;
	/**
	 * Override catalog compat for suppressing the `reasoning.effort` wire param.
	 * Default behavior is catalog compat; this is only for debugging/adapter wrappers.
	 */
	omitReasoningEffort?: boolean;
	/**
	 * Extra request headers merged onto the model/copilot defaults. Used by
	 * adapter wrappers to inject provider-specific
	 * routing or cache hints.
	 */
	headers?: Record<string, string>;
	/**
	 * Extra body fields merged into the Responses request payload. Used by
	 * adapter wrappers to inject provider-specific body keys (e.g.,
	 * prompt_cache_key for prompt-cache routing).
	 */
	extraBody?: Record<string, unknown>;
}

const OPENAI_RESPONSES_PROVIDER_SESSION_STATE_PREFIX = "openai-responses:";
const OPENAI_RESPONSES_FIRST_EVENT_TIMEOUT_MESSAGE =
	"OpenAI responses stream timed out while waiting for the first event";
/** Consecutive stale-previous-response failures before chaining is disabled for the session. */
const OPENAI_RESPONSES_CHAIN_STALE_FAILURE_LIMIT = 3;
const OPENAI_RESPONSES_MAX_TRANSIENT_STREAM_RETRIES = 1;
const OPENAI_RESPONSES_TRANSIENT_STREAM_RETRY_DELAY_MS = 500;

function isOpenAIResponsesReplayUnsafeEvent(event: ResponseStreamEvent): boolean {
	const t = event.type;
	if (t === "response.reasoning_summary_part.done" || t === "response.output_item.done") return true;
	return (
		(t === "response.output_text.delta" ||
			t === "response.refusal.delta" ||
			t === "response.reasoning_summary_text.delta" ||
			t === "response.reasoning_text.delta" ||
			t === "response.function_call_arguments.delta" ||
			t === "response.custom_tool_call_input.delta") &&
		typeof event.delta === "string" &&
		event.delta.length > 0
	);
}

function isRetryableOpenAIResponsesStreamFailure(error: unknown): boolean {
	return (
		AIError.isTransientStreamParseError(error) ||
		(error instanceof AIError.ProviderResponseError && error.kind === "incomplete-stream")
	);
}

interface OpenAIResponsesProviderSessionState
	extends ProviderSessionState,
		OpenAIStrictToolsState,
		OpenAIReasoningEffortFallbackState,
		OpenAIToolChoiceState {
	nativeHistoryReplayWarmed: boolean;
	/** Stateful `previous_response_id` chain baselines, keyed by baseUrl/model/session. */
	chains: Map<string, OpenAIResponsesChainState>;
	effortControls: Map<string, OpenAIEffortControlState<ResponsesStableEffort>>;
}

type ResponsesStableEffort = Exclude<ReasoningEffort, "none" | null>;

interface OpenAIResponsesChainState {
	/**
	 * Wire params of the last successful turn; never carries
	 * `previous_response_id`.
	 */
	lastParams?: OpenAIResponsesSamplingParams;
	lastResponseId?: string;
	/** Output items of the last response, in replay-sanitized form (matches next-turn input). */
	lastResponseItems?: ResponseInput;
	canAppend: boolean;
	/** Consecutive stale-previous-response failures; reset on a successful chained completion. */
	staleFailures: number;
	/** Set once chaining is judged unsupported for this session (circuit breaker). */
	disabled: boolean;
}

function createOpenAIResponsesProviderSessionState(): OpenAIResponsesProviderSessionState {
	const strictToolsState = createOpenAIStrictToolsState();
	const reasoningEffortFallbackState = createOpenAIReasoningEffortFallbackState();
	const toolChoiceState = createOpenAIToolChoiceState();
	const state: OpenAIResponsesProviderSessionState = {
		...strictToolsState,
		...reasoningEffortFallbackState,
		...toolChoiceState,
		nativeHistoryReplayWarmed: false,
		chains: new Map(),
		effortControls: new Map(),
		close: () => {
			state.nativeHistoryReplayWarmed = false;
			state.chains.clear();
			state.effortControls.clear();
			clearOpenAIStrictToolsState(state);
			clearOpenAIReasoningEffortFallbackState(state);
			clearOpenAIToolChoiceState(state);
		},
	};
	return state;
}

function getOpenAIResponsesProviderSessionState(
	model: Model<"openai-responses">,
	providerSessionState: Map<string, ProviderSessionState> | undefined,
): OpenAIResponsesProviderSessionState | undefined {
	if (!providerSessionState) return undefined;
	const key = `${OPENAI_RESPONSES_PROVIDER_SESSION_STATE_PREFIX}${model.provider}`;
	const existing = providerSessionState.get(key) as OpenAIResponsesProviderSessionState | undefined;
	if (existing) return existing;
	const created = createOpenAIResponsesProviderSessionState();
	providerSessionState.set(key, created);
	return created;
}

function isOpenAIResponsesStatefulEnabled(
	options: OpenAIResponsesOptions | undefined,
	baseUrl: string | undefined,
): boolean {
	if (options?.statefulResponses === false) return false;
	if (options?.statefulResponses === true) return true;
	// Default ON only against the official OpenAI API: chaining forces
	// `store: true`, and third-party /v1/responses proxies routinely ignore or
	// reject `previous_response_id`. An unset baseUrl means the default
	// endpoint (api.openai.com).
	return $flag("VEYYON_OPENAI_STATEFUL", !baseUrl || hostMatchesUrl(baseUrl, "openai"));
}

function getOpenAIResponsesChainState(
	providerSessionState: OpenAIResponsesProviderSessionState,
	model: Model<"openai-responses">,
	resolvedBaseUrl: string | undefined,
	sessionId: string,
): OpenAIResponsesChainState {
	const key = `${resolvedBaseUrl ?? model.baseUrl ?? ""}\u0000${model.id}\u0000${sessionId}`;
	const existing = providerSessionState.chains.get(key);
	if (existing) return existing;
	const created: OpenAIResponsesChainState = { canAppend: false, staleFailures: 0, disabled: false };
	providerSessionState.chains.set(key, created);
	return created;
}

function resetOpenAIResponsesChainState(state: OpenAIResponsesChainState): void {
	state.canAppend = false;
	state.lastParams = undefined;
	state.lastResponseId = undefined;
	state.lastResponseItems = undefined;
}

interface OpenAIResponsesChainedParams {
	params: OpenAIResponsesSamplingParams;
	/** Set iff the params carry previous_response_id (delta request). */
	previousResponseId?: string;
}

/**
 * Shape the next turn's request: when the session's append baseline is intact
 * (same options, strict history prefix), chain via `previous_response_id` +
 * delta-only `input`; otherwise break the chain and replay the full transcript.
 *
 * The prefix check runs on the wire form of the conversation arguments, so
 * history mutations or option changes force a full replay.
 */
function buildOpenAIResponsesChainedParams(
	params: OpenAIResponsesSamplingParams,
	chain: OpenAIResponsesChainState,
): OpenAIResponsesChainedParams {
	const deltaInput = chain.canAppend
		? buildResponsesDeltaInput(chain.lastParams, chain.lastResponseItems, params)
		: null;
	if (deltaInput && deltaInput.length > 0 && chain.lastResponseId) {
		return {
			params: { ...params, previous_response_id: chain.lastResponseId, input: deltaInput },
			previousResponseId: chain.lastResponseId,
		};
	}
	if (chain.canAppend) {
		// History mutated or options changed — break the chain and replay in full.
		resetOpenAIResponsesChainState(chain);
	}
	return { params };
}

const STALE_PREVIOUS_RESPONSE_CODES = new Set(["previous_response_not_found", "codex_previous_response_stale"]);

const STALE_PREVIOUS_RESPONSE_GENERIC_CODES = new Set([
	"invalid_request_error",
	"invalid_request",
	"invalid_value",
	"unsupported_parameter",
	"unknown_parameter",
	"not_found",
	"not_found_error",
	"bad_request",
	"bad_request_error",
]);

const STALE_PREVIOUS_RESPONSE_PARAM_CODES = new Set([
	"invalid_value",
	"unsupported_parameter",
	"unknown_parameter",
	"not_found",
	"not_found_error",
]);

const STALE_PREVIOUS_RESPONSE_AFTER_PATTERN =
	/(?<!\b(?:in|from)\s+)(?<!\b(?:in|from)\s+the\s+)\bprevious[ _]?response(?:_id|\s+id)?\b['"`]?(?:[\s,]+(?:anchor|parameter|param|value|field|argument|with|id|provided|supplied|given|specified|passed|sent|referenced|requested|you|that|which|is|was|were|has|have|been|may|might|could|cannot|no|longer|be|or|['"`][^\s'"]+['"`]|resp_[a-z0-9_-]+))*[\s:'"`]*\b(?:not[ _]?found|not\s+be\s+found|not\s+supported|unsupported|invalid|expired|stale|no\s+longer\s+valid|not\s+valid|does\s+not\s+exist)\b/i;

const STALE_PREVIOUS_RESPONSE_BEFORE_PATTERN =
	/\b(?:not[ _]?found|not\s+find|not\s+supported|unsupported|invalid|expired|stale)\b(?:\s+(?:the|a|an|provided|supplied|given|specified|passed|sent|referenced|requested|parameter|param|value|field|argument|id|for|of|with))*[\s:'"`]*\bprevious[ _]?response(?:_id|\s+id)?\b/i;

function extractStructuredOpenAIResponsesErrorParam(error: Error): string | undefined {
	if (error instanceof AIError.ProviderResponseError) {
		const providerParam = normalizeErrorCode(error.param);
		if (providerParam) return providerParam;
	}
	const direct = normalizeErrorCode((error as { param?: unknown }).param);
	if (direct) return direct;
	const nested = normalizeErrorCode((error as { error?: { param?: unknown } | null }).error?.param);
	if (nested) return nested;
	if (error instanceof OpenAIHttpError) {
		const bodyJson = error.captured.bodyJson;
		if (typeof bodyJson === "object" && bodyJson !== null) {
			const envelope = bodyJson as { param?: unknown; error?: { param?: unknown } | null };
			return normalizeErrorCode(envelope.error?.param) ?? normalizeErrorCode(envelope.param);
		}
	}
	return undefined;
}

function extractOpenAIResponsesErrorDetail(error: Error, structuredCode: string | undefined): string {
	if (error instanceof OpenAIHttpError) {
		const { detail } = OpenAIHttpError.parseEnvelope(error.captured.bodyJson, error.captured.bodyText);
		if (detail !== undefined && detail.trim().length > 0) {
			return detail;
		}
	}
	const message = error.message;
	const withoutErrorCodePrefix = message.replace(/^Error\s+Code\s+[^\s:]+\s*:\s*/i, "");
	if (withoutErrorCodePrefix !== message) {
		return withoutErrorCodePrefix;
	}
	if (structuredCode !== undefined && message.slice(0, structuredCode.length).toLowerCase() === structuredCode) {
		const rest = message.slice(structuredCode.length);
		if (/^\s*:\s*/.test(rest)) {
			return rest.replace(/^\s*:\s*/, "");
		}
	}
	return message.replace(/^(?:\d{3}\s+|unknown\s*:\s*)/i, "");
}

function isOpenAIResponsesStalePreviousResponseError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const structuredCode = extractStructuredOpenAIResponsesErrorCode(error)?.toLowerCase();
	if (structuredCode !== undefined) {
		if (STALE_PREVIOUS_RESPONSE_CODES.has(structuredCode)) return true;
		if (!STALE_PREVIOUS_RESPONSE_GENERIC_CODES.has(structuredCode)) return false;
	}
	const structuredParam = extractStructuredOpenAIResponsesErrorParam(error)?.toLowerCase();
	if (structuredParam !== undefined) {
		if (structuredParam !== "previous_response_id") return false;
		if (structuredCode !== undefined && STALE_PREVIOUS_RESPONSE_PARAM_CODES.has(structuredCode)) {
			return true;
		}
	}
	// Message-based fallback for generic or unstructured errors (e.g.
	// "Previous response with id '...' not found", "Invalid 'previous_response_id'",
	// or "Unsupported parameter: previous_response_id"). Strip transport/code
	// prefixes first so an unrelated code like `invalid_value` cannot match as
	// message text.
	const detail = extractOpenAIResponsesErrorDetail(error, structuredCode);
	return STALE_PREVIOUS_RESPONSE_AFTER_PATTERN.test(detail) || STALE_PREVIOUS_RESPONSE_BEFORE_PATTERN.test(detail);
}

const INVALID_PROMPT_MESSAGE_CODE_PATTERN =
	/(?:^\s*(?:\d{3}\s+)?(?:error\s+code\s+)?invalid_prompt\s*:|(?:^|[\s,{([])["']?code["']?\s*[:=]\s*["']?invalid_prompt["']?(?=$|[\s,})\];]))/i;

function normalizeErrorCode(code: unknown): string | undefined {
	if (typeof code !== "string") return undefined;
	const trimmed = code.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function extractStructuredOpenAIResponsesErrorCode(error: Error): string | undefined {
	const direct = normalizeErrorCode((error as { code?: unknown }).code);
	if (direct) return direct;
	const nested = normalizeErrorCode((error as { error?: { code?: unknown } | null }).error?.code);
	if (nested) return nested;
	if (error instanceof OpenAIHttpError) {
		return normalizeErrorCode(OpenAIHttpError.parseEnvelope(error.captured.bodyJson, undefined).code);
	}
	return undefined;
}

function isOpenAIResponsesInvalidPromptError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const structuredCode = extractStructuredOpenAIResponsesErrorCode(error);
	if (structuredCode !== undefined) {
		return structuredCode.toLowerCase() === "invalid_prompt";
	}
	return INVALID_PROMPT_MESSAGE_CODE_PATTERN.test(error.message);
}

function registerOpenAIResponsesChainStaleFailure(chain: OpenAIResponsesChainState, error: unknown): void {
	resetOpenAIResponsesChainState(chain);
	chain.staleFailures += 1;
	if (chain.staleFailures >= OPENAI_RESPONSES_CHAIN_STALE_FAILURE_LIMIT) {
		chain.disabled = true;
	}
	logger.debug("OpenAI responses previous_response_id rejected; falling back to full context", {
		error: errorMessage(error),
		consecutiveFailures: chain.staleFailures,
		disabled: chain.disabled,
	});
}

/**
 * One-shot ZDR signal: the org will never resolve a stored response, so skip
 * the staleFailures counter and disable chaining immediately for this session.
 */
function markOpenAIResponsesChainZeroDataRetention(chain: OpenAIResponsesChainState, error: unknown): void {
	resetOpenAIResponsesChainState(chain);
	chain.disabled = true;
	chain.staleFailures = OPENAI_RESPONSES_CHAIN_STALE_FAILURE_LIMIT;
	logger.debug("OpenAI responses chaining disabled (Zero Data Retention)", {
		error: errorMessage(error),
	});
}

type OpenAIResponsesSamplingParams = ResponseCreateParamsStreaming & {
	top_p?: number;
	top_k?: number;
	min_p?: number;
	presence_penalty?: number;
	repetition_penalty?: number;
	session_id?: string;
	stream_options?: { include_obfuscation?: boolean };
	provider?: OpenAICompat["openRouterRouting"];
	reasoning?: { effort?: string } | { enabled: false };
	cache_control?: CacheControlEphemeral;
};

function buildDeveloperSystemInput(
	systemPrompts: readonly string[],
	cachePolicy: OpenAIPromptCachePolicy,
): ResponseInput[number][] {
	return systemPrompts.map((systemPrompt, index) => {
		const content =
			index === 0 && cachePolicy.stablePrefixBreakpoint
				? [formatOpenAIInputText(systemPrompt, cachePolicy)]
				: systemPrompt;
		return { role: "developer", content } as ResponseInput[number];
	});
}

function maybeAddOpenRouterAnthropicCacheControl(
	params: OpenAIResponsesSamplingParams,
	model: Model<"openai-responses">,
	cacheRetention: CacheRetention,
): void {
	if (cacheRetention === "none" || !isOpenRouterAnthropicModel(model)) return;
	if (params.cache_control != null) return;
	params.cache_control = cacheRetention === "long" ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" };
}

/** A reasoning-effort downgrade this call retried with, remembered for the session once a stream opens. */
interface PendingReasoningEffortFallback {
	key: string;
	fallback: OpenAIReasoningEffortFallback;
}

/**
 * Reasoning-effort downgrades for one call: the fallback each wire model fell back to, which
 * retries already ran, and the wire params of the last prepared attempt a rejection resolves against.
 */
class ResponsesReasoningEffortFallbacks {
	readonly #forRequest = new Map<string, OpenAIReasoningEffortFallback>();
	readonly #attempted = new Set<string>();
	#pending: PendingReasoningEffortFallback | undefined;
	#sentKey: string | undefined;
	#sentParams: OpenAIResponsesSamplingParams | undefined;

	constructor(
		readonly model: Model<"openai-responses">,
		readonly baseUrl: string,
		readonly sessionState: OpenAIResponsesProviderSessionState | undefined,
	) {}

	/** Apply the fallback this call or the session holds for the params' wire model; true when one applied. */
	apply(requestParams: OpenAIResponsesSamplingParams): boolean {
		const key = this.#keyOf(requestParams);
		const fallback = this.#forRequest.has(key)
			? this.#forRequest.get(key)
			: getOpenAIReasoningEffortFallback(this.sessionState, key);
		if (fallback === undefined) return false;
		applyOpenAIReasoningEffortFallback(requestParams, fallback);
		return true;
	}

	/** Record the wire params an attempt sends, so a rejection of it resolves against them. */
	sent(wireParams: OpenAIResponsesSamplingParams): void {
		this.#sentKey = this.#keyOf(wireParams);
		this.#sentParams = wireParams;
	}

	/**
	 * The fallback a rejection of the last sent attempt asks for, recorded for this call's retry;
	 * undefined when the rejection is not about reasoning effort. Rethrows `error` when that
	 * fallback already ran, so no retry repeats.
	 */
	retryFallback(error: unknown, explicitDisable: boolean): OpenAIReasoningEffortFallback | undefined {
		const key = this.#sentKey;
		if (!key || !this.#sentParams) return undefined;
		const captured = error instanceof OpenAIHttpError ? error.captured : undefined;
		const fallback = resolveOpenAIReasoningEffortFallback(error, captured, this.#sentParams, { explicitDisable });
		if (fallback === undefined) return undefined;
		const retryMarker = `${key}:${String(fallback)}`;
		if (this.#attempted.has(retryMarker)) throw error;
		this.#attempted.add(retryMarker);
		this.#forRequest.set(key, fallback);
		this.#pending = { key, fallback };
		return fallback;
	}

	/** Remember the fallback that let the stream open, so the session's next call starts from it. */
	commit(): void {
		const pending = this.#pending;
		if (!pending) return;
		rememberOpenAIReasoningEffortFallback(this.sessionState, pending.key, pending.fallback);
		this.#pending = undefined;
	}

	#keyOf(requestParams: OpenAIResponsesSamplingParams): string {
		const wireModelId = typeof requestParams.model === "string" ? requestParams.model : this.model.id;
		return createOpenAIReasoningEffortFallbackKey("responses", this.baseUrl, wireModelId);
	}
}

/** Shared mutable state across outer empty-completion retries for one caller turn. */
interface OpenAIResponsesAttemptState {
	/** Set once the server refused replayed encrypted reasoning; later attempts build without it. */
	dropEncryptedReasoning: boolean;
}

/** What one attempt sends. */
interface OpenAIResponsesAttempt {
	/** Full-transcript params; the chain baseline records these when the attempt succeeds. */
	params: OpenAIResponsesSamplingParams;
	/** The params on the wire: `params`, or a delta onto the last response when the chain is live. */
	chained: OpenAIResponsesChainedParams;
	strictToolsApplied: boolean;
}

/** Request facts fixed before the first attempt. */
interface OpenAIResponsesRequestPlan {
	headers: Record<string, string>;
	sessionState: OpenAIResponsesProviderSessionState | undefined;
	strictToolsScope: OpenAIStrictToolsScope;
	/** The session's rejected `tool_choice` forms, or this call's own when there is no session. */
	toolChoiceState: OpenAIToolChoiceState;
	requestUrl: string;
	idleTimeoutMs: number | undefined;
	firstEventTimeoutMs: number | undefined;
	/** First-event watchdog armed around each POST; undefined when disabled. */
	requestTimeoutMs: number | undefined;
	effortFallbacks: ResponsesReasoningEffortFallbacks;
	firstAttempt: OpenAIResponsesAttempt;
}

/** A cleanly ended response: the reason it is delivered with and the native output items it produced. */
interface OpenAIResponsesConsumed {
	reason: Extract<StopReason, "stop" | "length" | "toolUse">;
	nativeOutputItems: Array<Record<string, unknown>>;
}

/**
 * One `streamOpenAIResponsesOnce` call: plan the request, open it through the retry ladder,
 * consume the stream, and record what the next turn chains onto.
 */
class OpenAIResponsesStreamRun {
	readonly #startTime = performance.now();
	readonly #output: AssistantMessage;
	readonly #abortTracker: AbortSourceTracker;
	readonly #firstEventTimeoutAbortError = new AIError.StreamTimeoutError(OPENAI_RESPONSES_FIRST_EVENT_TIMEOUT_MESSAGE);
	readonly #rawSseObserver: ((event: RawSseEvent) => void) | undefined;
	#firstTokenTime: number | undefined;
	#rawRequestDump: RawHttpRequestDump | undefined;
	/** Exact bytes of the last sent request body; materialized into a dump only on the 400/413 path. */
	#wireBodyJson: string | undefined;
	#wireModelId: string | undefined;
	#chainState: OpenAIResponsesChainState | undefined;
	#sentPreviousResponseId: string | undefined;
	/** Set once a rejection dropped strict tools; every later rebuild of this call keeps them off. */
	#strictToolsDisabled = false;
	#encryptedReasoningRetryAvailable = true;
	#chainReplayAvailable = true;
	readonly #attemptState: OpenAIResponsesAttemptState;
	readonly #preparedRequests = new WeakMap<
		OpenAIResponsesSamplingParams,
		{ wireParams: OpenAIResponsesSamplingParams; wireBodyJson?: string }
	>();

	constructor(
		readonly model: Model<"openai-responses">,
		readonly context: Context,
		readonly options: OpenAIResponsesOptions | undefined,
		readonly stream: AssistantMessageEventStream,
		attemptState: OpenAIResponsesAttemptState,
	) {
		this.#attemptState = attemptState;
		this.#output = createInitialResponsesAssistantMessage(model.api, model.provider, model.id);
		this.#abortTracker = createAbortSourceTracker(options?.signal);
		const onSseEvent = options?.onSseEvent;
		const modelSseObserver = onSseEvent ? (event: RawSseEvent) => onSseEvent(event, model) : undefined;
		this.#rawSseObserver = modelSseObserver
			? (event: RawSseEvent) => {
					resolveOpenAiSseEventName(event);
					notifyRawSseEvent(modelSseObserver, event);
				}
			: undefined;
	}

	async run(): Promise<void> {
		const output = this.#output;
		try {
			const plan = this.#plan();
			const { reason, nativeOutputItems, attempt } = await this.#consume(plan);
			this.#recordChainBaseline(plan.sessionState, attempt.params, nativeOutputItems);
			this.#stampTiming();
			this.stream.push({ type: "done", reason, message: output });
		} catch (error) {
			await this.#fail(error);
		}
		this.stream.end();
	}

	#plan(): OpenAIResponsesRequestPlan {
		const { model, context, options } = this;
		// Keep request routing on `sessionId` while allowing callers to pin a
		// stable prompt-cache key independently. Side-channel calls use this to
		// avoid perturbing provider conversation state without cold-starting the cache.
		const routingSessionId = getOpenAIResponsesRoutingSessionId(options);
		const promptCacheSessionId = getOpenAIPromptCacheKey(options);
		const apiKey = options?.apiKey || getEnvApiKey(model.provider) || "";
		const { headers, baseUrl } = resolveOpenAIRequestSetup(model, {
			apiKey,
			extraHeaders: options?.headers,
			initiatorOverride: options?.initiatorOverride,
			messages: context.messages,
			conversationId: conversationIdForOpenCode(options),
			openAISessionId: routingSessionId,
			promptCacheSessionId,
		});
		const sessionState = getOpenAIResponsesProviderSessionState(model, options?.providerSessionState);
		const strictToolsScope = getOpenAIStrictToolsScope(model, baseUrl);
		const toolChoiceState = sessionState ?? createOpenAIToolChoiceState();
		const built = buildParams(
			model,
			context,
			options,
			sessionState,
			strictToolsScope,
			false,
			toolChoiceState,
			this.#attemptState.dropEncryptedReasoning,
		);
		const resolvedBaseUrl = trimTrailingSlashes(baseUrl ?? "https://api.openai.com/v1");
		const effortFallbacks = new ResponsesReasoningEffortFallbacks(model, resolvedBaseUrl, sessionState);
		if (isOpenAIResponsesStatefulEnabled(options, baseUrl) && routingSessionId && sessionState) {
			this.#chainState = getOpenAIResponsesChainState(sessionState, model, baseUrl, routingSessionId);
		}
		effortFallbacks.apply(built.params);
		const firstAttempt = this.#chainAttempt(built.params, built.strictToolsApplied);
		const idleTimeoutMs =
			options?.streamIdleTimeoutMs ?? getOpenAIStreamIdleTimeoutMs(model.compat.streamIdleTimeoutMs);
		const firstEventTimeoutMs =
			options?.streamFirstEventTimeoutMs ?? getOpenAIStreamFirstEventTimeoutMs(idleTimeoutMs);
		const requestUrl = `${resolvedBaseUrl}/responses`;
		this.#rawRequestDump = {
			provider: model.provider,
			api: this.#output.api,
			model: model.id,
			method: "POST",
			url: requestUrl,
		};
		return {
			headers,
			sessionState,
			strictToolsScope,
			toolChoiceState,
			requestUrl,
			idleTimeoutMs,
			firstEventTimeoutMs,
			requestTimeoutMs:
				firstEventTimeoutMs !== undefined && firstEventTimeoutMs > 0 ? firstEventTimeoutMs : undefined,
			effortFallbacks,
			firstAttempt,
		};
	}

	/** An attempt from freshly built params, stored and chained onto the last response while the chain is live. */
	#chainAttempt(params: OpenAIResponsesSamplingParams, strictToolsApplied: boolean): OpenAIResponsesAttempt {
		const chain = this.#chainState;
		let chained: OpenAIResponsesChainedParams = { params };
		if (chain && !chain.disabled) {
			// Platform `previous_response_id` chaining only resolves stored responses.
			params.store = true;
			chained = buildOpenAIResponsesChainedParams(params, chain);
		}
		this.#sentPreviousResponseId = chained.previousResponseId;
		return { params, chained, strictToolsApplied };
	}

	/**
	 * POST the request, retrying on the rung a rejection allows: a reasoning-effort fallback, then
	 * dropping rejected `tool_choice`, then stripping refused encrypted reasoning blobs, then
	 * dropping strict tools, then a full-transcript replay when the chain baseline was rejected.
	 * Each rung runs at most once per cause, so the loop ends.
	 */
	async #open(
		plan: OpenAIResponsesRequestPlan,
		initialAttempt: OpenAIResponsesAttempt = plan.firstAttempt,
	): Promise<{ handle: OpenAIStreamHandle<ResponseStreamEvent>; attempt: OpenAIResponsesAttempt }> {
		let attempt = initialAttempt;
		// Copilot retry policy rejects a latched abort before invoking its
		// callback, so preserve the payload-inspection contract outside it.
		if (this.#abortTracker.requestSignal.aborted) {
			await this.#prepareRequest(plan, attempt.chained.params);
			throw new AIError.RequestAbortError();
		}
		while (true) {
			try {
				const handle = await this.#post(plan, attempt.chained.params);
				plan.effortFallbacks.commit();
				return { handle, attempt };
			} catch (error) {
				attempt = this.#retryAttempt(plan, attempt, error);
			}
		}
	}

	/**
	 * The server refused a replayed encrypted reasoning blob (key rotation,
	 * another credential): resending fails the same way, so rebuild the full
	 * transcript once without any earlier blob. Text, tool calls and results stay.
	 */
	#retryWithoutEncryptedReasoning(
		plan: OpenAIResponsesRequestPlan,
		attempt: OpenAIResponsesAttempt,
		error: unknown,
	): OpenAIResponsesAttempt | undefined {
		if (
			!this.#encryptedReasoningRetryAvailable ||
			this.#abortTracker.requestSignal.aborted ||
			!isOpenAIResponsesRefusedEncryptedReasoningError(error) ||
			!replaysEncryptedReasoning(attempt.params.input)
		) {
			return undefined;
		}
		this.#encryptedReasoningRetryAvailable = false;
		this.#attemptState.dropEncryptedReasoning = true;
		if (this.#chainState) resetOpenAIResponsesChainState(this.#chainState);
		const built = buildParams(
			this.model,
			this.context,
			this.options,
			plan.sessionState,
			plan.strictToolsScope,
			this.#strictToolsDisabled,
			plan.toolChoiceState,
			true,
		);
		plan.effortFallbacks.apply(built.params);
		logger.debug("OpenAI responses replayed encrypted reasoning refused; retrying without it", {
			provider: this.model.provider,
			model: this.model.id,
			error: errorMessage(error),
		});
		return this.#chainAttempt(built.params, built.strictToolsApplied);
	}

	/** The attempt that answers `error`; rethrows it when no rung of the ladder does. */
	#retryAttempt(
		plan: OpenAIResponsesRequestPlan,
		attempt: OpenAIResponsesAttempt,
		error: unknown,
	): OpenAIResponsesAttempt {
		const { model, context, options } = this;
		const aborted = this.#abortTracker.requestSignal.aborted;
		const effortFallback = aborted
			? undefined
			: plan.effortFallbacks.retryFallback(
					error,
					options?.disableReasoning === true && options.reasoning === undefined,
				);
		if (effortFallback !== undefined) {
			applyOpenAIReasoningEffortFallback(attempt.chained.params, effortFallback);
			applyOpenAIReasoningEffortFallback(attempt.params, effortFallback);
			return attempt;
		}
		const captured = error instanceof OpenAIHttpError ? error.captured : undefined;
		const sentToolChoice = attempt.chained.params.tool_choice;
		if (!aborted && isToolChoiceRejection(error, captured, sentToolChoice)) {
			// The endpoint rejected the `tool_choice` form, not the request. The rebuilt request
			// leaves that form out, so this rung cannot answer its own retry.
			rejectToolChoiceForScope(plan.toolChoiceState, plan.strictToolsScope, sentToolChoice);
			const built = buildParams(
				model,
				context,
				options,
				plan.sessionState,
				plan.strictToolsScope,
				this.#strictToolsDisabled,
				plan.toolChoiceState,
				this.#attemptState.dropEncryptedReasoning,
			);
			plan.effortFallbacks.apply(built.params);
			return this.#chainAttempt(built.params, built.strictToolsApplied);
		}
		const encryptedReasoningRetry = this.#retryWithoutEncryptedReasoning(plan, attempt, error);
		if (encryptedReasoningRetry) return encryptedReasoningRetry;
		const compiledGrammarTooLarge =
			isOpenRouterAnthropicModel(model) && isCompiledGrammarTooLargeStrictError(error, captured);
		if (
			!this.#strictToolsDisabled &&
			!aborted &&
			(compiledGrammarTooLarge ||
				shouldRetryWithoutStrictTools(error, captured, attempt.strictToolsApplied, context.tools))
		) {
			this.#strictToolsDisabled = true;
			disableStrictToolsForScope(plan.sessionState, plan.strictToolsScope);
			const built = buildParams(
				model,
				context,
				options,
				plan.sessionState,
				plan.strictToolsScope,
				true,
				plan.toolChoiceState,
				this.#attemptState.dropEncryptedReasoning,
			);
			return this.#chainAttempt(built.params, built.strictToolsApplied);
		}
		const replayAttempt = this.#tryReplayAttempt(plan, error);
		if (replayAttempt) return replayAttempt;
		throw error;
	}

	/**
	 * The server rejected a chained request (stale `previous_response_id`, Zero Data Retention,
	 * or a blocked stateful `invalid_prompt`): reset the chain baseline and replay the full
	 * transcript once without `previous_response_id`. Returns undefined for any other rejection
	 * or once the single replay has already been used.
	 */
	#tryReplayAttempt(plan: OpenAIResponsesRequestPlan, error: unknown): OpenAIResponsesAttempt | undefined {
		const chain = this.#chainState;
		if (
			!this.#chainReplayAvailable ||
			!chain ||
			!this.#sentPreviousResponseId ||
			this.#abortTracker.requestSignal.aborted
		) {
			return undefined;
		}
		const zdrRejection =
			error instanceof Error &&
			/previous[ _]?response/i.test(error.message) &&
			/zero[ _-]?data[ _-]?retention/i.test(error.message);
		if (zdrRejection) {
			markOpenAIResponsesChainZeroDataRetention(chain, error);
		} else if (isOpenAIResponsesStalePreviousResponseError(error)) {
			registerOpenAIResponsesChainStaleFailure(chain, error);
		} else if (isOpenAIResponsesInvalidPromptError(error)) {
			resetOpenAIResponsesChainState(chain);
			logger.debug("OpenAI responses stateful prompt blocked (invalid_prompt); retrying with full transcript", {
				provider: this.model.provider,
				model: this.model.id,
				error: errorMessage(error),
			});
		} else {
			return undefined;
		}
		this.#chainReplayAvailable = false;
		this.#sentPreviousResponseId = undefined;
		const { params, strictToolsApplied } = buildParams(
			this.model,
			this.context,
			this.options,
			plan.sessionState,
			plan.strictToolsScope,
			this.#strictToolsDisabled,
			plan.toolChoiceState,
			this.#attemptState.dropEncryptedReasoning,
		);
		// Only ZDR forces `store: false` (the org never persists responses). A
		// non-ZDR stale baseline or blocked stateful prompt is turn-specific, so
		// keep storing: the full-context retry must be chainable next turn, and
		// the consecutive stale-failure breaker only trips when each retry stores
		// and the next turn re-chains.
		params.store = !zdrRejection;
		return { params, chained: { params }, strictToolsApplied };
	}

	/** One POST through the Copilot model retry, with the first-event watchdog armed until headers arrive. */
	#post(
		plan: OpenAIResponsesRequestPlan,
		requestParams: OpenAIResponsesSamplingParams,
	): Promise<OpenAIStreamHandle<ResponseStreamEvent>> {
		const { model, options } = this;
		const abortTracker = this.#abortTracker;
		const { requestTimeoutMs } = plan;
		return callWithCopilotModelRetry(
			async () => {
				const requestTimeout =
					requestTimeoutMs === undefined
						? undefined
						: setTimeout(() => abortTracker.abortLocally(this.#firstEventTimeoutAbortError), requestTimeoutMs);
				try {
					const headers = { ...plan.headers };
					if (requestTimeoutMs !== undefined) {
						headers["X-Stainless-Timeout"] = Math.floor(requestTimeoutMs / 1000).toString();
					}
					// Transient 408/429/5xx get Retry-After-aware transport retries; the
					// first-event watchdog aborts `requestSignal`, so retries cannot extend
					// the caller's deadline.
					return await postOpenAIStream<ResponseStreamEvent>({
						url: plan.requestUrl,
						headers,
						body: undefined,
						signal: abortTracker.requestSignal,
						fetch: options?.fetch,
						prepareInit: () => this.#prepareRequest(plan, requestParams),
						maxRetryDelayMs: options?.maxRetryDelayMs,
						onSseEvent: this.#rawSseObserver,
					});
				} finally {
					clearTimeout(requestTimeout);
				}
			},
			{ provider: model.provider, signal: abortTracker.requestSignal },
		);
	}

	/**
	 * Serialize the attempt once. The `onPayload` hook gets an isolated parse of exactly those
	 * bytes, and when no extension replaces the payload those bytes are sent as they are; a
	 * reasoning-effort fallback applied afterwards forces a second serialization.
	 */
	async #prepareRequest(
		plan: OpenAIResponsesRequestPlan,
		requestParams: OpenAIResponsesSamplingParams,
	): Promise<RequestInit> {
		let cached = this.#preparedRequests.get(requestParams);
		if (!cached) {
			const bodyJson = JSON.stringify(requestParams);
			let wireParams = requestParams;
			const onPayload = this.options?.onPayload;
			if (onPayload) {
				const hookView = JSON.parse(bodyJson) as OpenAIResponsesSamplingParams;
				const replacementPayload = await onPayload(hookView, this.model);
				wireParams =
					replacementPayload !== undefined && replacementPayload !== hookView
						? (replacementPayload as OpenAIResponsesSamplingParams)
						: hookView;
			}
			cached = { wireParams };
			this.#preparedRequests.set(requestParams, cached);
		}
		const fallbackApplied = plan.effortFallbacks.apply(cached.wireParams);
		const wireBodyJson =
			fallbackApplied || cached.wireBodyJson === undefined ? JSON.stringify(cached.wireParams) : cached.wireBodyJson;
		cached.wireBodyJson = wireBodyJson;
		plan.effortFallbacks.sent(cached.wireParams);
		this.#wireBodyJson = wireBodyJson;
		this.#wireModelId = cached.wireParams.model;
		return { body: wireBodyJson };
	}

	#resetOutputForRetry(): void {
		const o = this.#output;
		const initial = createInitialResponsesAssistantMessage(this.model.api, this.model.provider, this.model.id);
		o.content.length = 0;
		o.responseId =
			o.upstreamProvider =
			o.errorMessage =
			o.errorStatus =
			o.errorId =
			o.stopDetails =
			o.providerPayload =
			o.duration =
			o.ttft =
				undefined;
		o.usage = initial.usage;
		o.stopReason = "stop";
		this.#firstTokenTime = undefined;
	}

	/** Stream the response into the message; retries once before replay-unsafe output on transient stream failure. */
	async #consume(
		plan: OpenAIResponsesRequestPlan,
	): Promise<OpenAIResponsesConsumed & { attempt: OpenAIResponsesAttempt }> {
		const { model, options, stream } = this;
		const output = this.#output;
		const abortTracker = this.#abortTracker;
		stream.push({ type: "start", partial: output });

		let retryAttempt = 0;
		let { handle, attempt } = await this.#open(plan);
		while (true) {
			let sawReplayUnsafe = false;
			const attemptStream = new AssistantMessageEventStream();
			let forwardLive = false;
			const forwardEvents = () => {
				for (const event of attemptStream.queue) stream.push(event);
				attemptStream.queue.length = 0;
			};
			try {
				const res = await this.#consumeAttempt(
					plan,
					handle,
					attemptStream,
					() => {
						sawReplayUnsafe = true;
						if (!forwardLive) {
							forwardEvents();
							forwardLive = true;
						}
					},
					() => {
						if (forwardLive) forwardEvents();
					},
				);
				forwardEvents();
				return { ...res, attempt };
			} catch (error) {
				const failure = abortTracker.getLocalAbortReason() ?? error;
				const replaySafe =
					!sawReplayUnsafe && !abortTracker.requestSignal.aborted && !abortTracker.wasCallerAbort();
				// An in-stream refusal of replayed encrypted reasoning or a rejected
				// chained request (e.g. `invalid_prompt`), before any replay-unsafe output.
				const immediateRetryAttempt = replaySafe
					? (this.#retryWithoutEncryptedReasoning(plan, attempt, failure) ?? this.#tryReplayAttempt(plan, failure))
					: undefined;
				const canRetryTransient =
					replaySafe &&
					retryAttempt < OPENAI_RESPONSES_MAX_TRANSIENT_STREAM_RETRIES &&
					isRetryableOpenAIResponsesStreamFailure(failure);
				if (!immediateRetryAttempt && !canRetryTransient) {
					forwardEvents();
					throw failure;
				}
				this.#resetOutputForRetry();
				if (immediateRetryAttempt) {
					if (abortTracker.wasCallerAbort()) throw new AIError.RequestAbortError();
					const reopened = await this.#open(plan, immediateRetryAttempt);
					handle = reopened.handle;
					attempt = reopened.attempt;
					continue;
				}
				retryAttempt++;
				logger.debug("OpenAI responses stream ended before replay-unsafe output; retrying", {
					provider: model.provider,
					model: model.id,
					attempt: retryAttempt,
					error: errorMessage(failure),
				});
				if (options?.providerRetryWait) {
					await options.providerRetryWait(OPENAI_RESPONSES_TRANSIENT_STREAM_RETRY_DELAY_MS, options.signal);
				} else {
					await scheduler.wait(OPENAI_RESPONSES_TRANSIENT_STREAM_RETRY_DELAY_MS, { signal: options?.signal });
				}
				if (abortTracker.wasCallerAbort()) throw new AIError.RequestAbortError();
				const reopened = await this.#open(plan, attempt);
				handle = reopened.handle;
				attempt = reopened.attempt;
			}
		}
	}

	async #consumeAttempt(
		plan: OpenAIResponsesRequestPlan,
		handle: OpenAIStreamHandle<ResponseStreamEvent>,
		stream: AssistantMessageEventStream,
		onReplayUnsafe: () => void,
		onEventYielded: () => void,
	): Promise<OpenAIResponsesConsumed> {
		const { model, options } = this;
		const output = this.#output;
		const abortTracker = this.#abortTracker;
		await notifyProviderResponse(options, handle.response, model, handle.requestId);
		const nativeOutputItems: Array<Record<string, unknown>> = [];
		let sawTerminalResponseEvent = false;
		const events = iterateWithIdleTimeout(handle.events, {
			idleTimeoutMs: plan.idleTimeoutMs,
			firstItemTimeoutMs: plan.firstEventTimeoutMs,
			firstItemErrorMessage: OPENAI_RESPONSES_FIRST_EVENT_TIMEOUT_MESSAGE,
			errorMessage: "OpenAI responses stream stalled while waiting for the next event",
			onFirstItemTimeout: () => abortTracker.abortLocally(this.#firstEventTimeoutAbortError),
			onIdle: () => abortTracker.requestAbortController.abort(),
			abortSignal: options?.signal,
			isProgressItem: isOpenAIResponsesProgressEvent,
		});
		const observedEvents = (async function* (): AsyncGenerator<ResponseStreamEvent> {
			for await (const event of events) {
				if (isOpenAIResponsesReplayUnsafeEvent(event)) onReplayUnsafe();
				yield event;
				onEventYielded();
			}
		})();
		await processResponsesStream(observedEvents, output, stream, model, {
			onFirstToken: () => {
				if (!this.#firstTokenTime) this.#firstTokenTime = performance.now();
			},
			onOutputItemDone: item => {
				nativeOutputItems.push(item as unknown as Record<string, unknown>);
			},
			onCompleted: () => {
				sawTerminalResponseEvent = true;
			},
			requestServiceTier: options?.serviceTier,
			// Compatibility gateways and Azure deployments can report an unrelated alias.
			requestModelId: model.provider === "openai" ? this.#wireModelId : undefined,
		});
		const localAbortReason = abortTracker.getLocalAbortReason();
		if (localAbortReason) throw localAbortReason;
		if (abortTracker.wasCallerAbort()) throw new AIError.RequestAbortError();
		if (!sawTerminalResponseEvent) {
			throw new AIError.ProviderResponseError(
				"OpenAI responses stream closed before a terminal response event was received",
				{ provider: model.provider, kind: "incomplete-stream" },
			);
		}
		if (output.stopReason === "aborted" || output.stopReason === "error") {
			throw new AIError.ProviderResponseError(output.errorMessage ?? "An unknown error occurred", {
				provider: model.provider,
				kind: "runtime",
			});
		}
		const historyPayload = createOpenAIResponsesHistoryPayload(model.provider, nativeOutputItems);
		// Persisted with the turn so later requests, even after a restart, omit the refused blobs.
		if (this.#attemptState.dropEncryptedReasoning) historyPayload.encryptedReasoningFloor = true;
		output.providerPayload = historyPayload;
		return { reason: output.stopReason, nativeOutputItems };
	}

	/**
	 * Record what the next turn chains onto: this turn's full-transcript params and, when the
	 * response has an id and replayable output, that output as the append baseline.
	 */
	#recordChainBaseline(
		sessionState: OpenAIResponsesProviderSessionState | undefined,
		params: OpenAIResponsesSamplingParams,
		nativeOutputItems: Array<Record<string, unknown>>,
	): void {
		const replayableResponseItems = sanitizeOpenAIResponsesAssistantHistoryItemsForReplay(
			structuredCloneJSON(nativeOutputItems),
		);
		const chain = this.#chainState;
		if (!replayableResponseItems) {
			// Hidden-empty / fully sanitized successes cannot be used as an append
			// baseline, but `lastParams` still records the successful wire controls
			// without re-enabling `previous_response_id` chaining.
			if (chain) {
				chain.canAppend = false;
				chain.lastParams = structuredCloneJSON(params);
				chain.lastResponseId = undefined;
				chain.lastResponseItems = undefined;
			}
			return;
		}
		if (sessionState) sessionState.nativeHistoryReplayWarmed = true;
		if (!chain) return;
		chain.lastParams = structuredCloneJSON(params);
		const responseId = this.#output.responseId;
		if (!responseId) {
			// Without a response id the append baseline cannot be trusted.
			chain.canAppend = false;
			return;
		}
		chain.lastResponseId = responseId;
		chain.lastResponseItems = replayableResponseItems;
		chain.canAppend = true;
		// Only a successful CHAINED completion clears the stale counter — a
		// full-context success must not mask categorical rejection.
		if (this.#sentPreviousResponseId) chain.staleFailures = 0;
	}

	async #fail(error: unknown): Promise<void> {
		const { model } = this;
		const output = this.#output;
		if (this.#chainState) resetOpenAIResponsesChainState(this.#chainState);
		const result = await AIError.finalize(error, {
			api: model.api,
			provider: model.provider,
			abortTracker: this.#abortTracker,
			rawRequestDump: materializeDumpBody(this.#rawRequestDump, this.#wireBodyJson),
			capturedErrorResponse: error instanceof OpenAIHttpError ? error.captured : undefined,
		});
		AIError.applyFinalizeResult(output, result);
		// Some providers via OpenRouter include extra details here.
		const rawMetadata = (error as { error?: { metadata?: { raw?: string } } })?.error?.metadata?.raw;
		if (rawMetadata) output.errorMessage += `\n${rawMetadata}`;
		this.#stampTiming();
		this.stream.push({ type: "error", reason: output.stopReason, error: output });
	}

	#stampTiming(): void {
		this.#output.duration = performance.now() - this.#startTime;
		if (this.#firstTokenTime) this.#output.ttft = this.#firstTokenTime - this.#startTime;
	}
}

/** Generate function for OpenAI Responses API: one attempt, retried on empty completions by the public entry. */
const streamOpenAIResponsesOnce = (
	model: Model<"openai-responses">,
	context: Context,
	options: OpenAIResponsesOptions | undefined,
	attemptState: OpenAIResponsesAttemptState,
): AssistantMessageEventStream => {
	const stream = new AssistantMessageEventStream();
	void new OpenAIResponsesStreamRun(model, context, options, stream, attemptState).run();
	return stream;
};

/**
 * Public entry: wrap the single-attempt Responses streamer with bounded
 * empty-completion retries — a `response.completed` carrying no content/usage
 * would otherwise stall the agent loop. Shared with the OpenAI-completions and
 * Anthropic providers via `withEmptyCompletionRetry`.
 */
export const streamOpenAIResponses: StreamFunction<"openai-responses"> = (model, context, options) => {
	const attemptState: OpenAIResponsesAttemptState = { dropEncryptedReasoning: false };
	return withEmptyCompletionRetry(model, context, options, (m, c, o) =>
		streamOpenAIResponsesOnce(m, c, o, attemptState),
	);
};

export function buildParams(
	model: Model<"openai-responses">,
	context: Context,
	options: OpenAIResponsesOptions | undefined,
	providerSessionState: OpenAIResponsesProviderSessionState | undefined,
	strictToolsScope?: OpenAIStrictToolsScope,
	disableStrictToolsOverride = false,
	toolChoiceState: OpenAIToolChoiceState | undefined = providerSessionState,
	dropEncryptedReasoning = false,
): { params: OpenAIResponsesSamplingParams; strictToolsApplied: boolean } {
	const policy = resolveOpenAICompatPolicy(model, {
		endpoint: "responses",
		reasoning: options?.reasoning,
		disableReasoning: options?.disableReasoning,
		toolChoice: options?.toolChoice,
		strictResponsesPairing: options?.strictResponsesPairing,
		includeEncryptedReasoning: options?.includeEncryptedReasoning,
		filterReasoningHistory: options?.filterReasoningHistory,
		omitReasoningEffort: options?.omitReasoningEffort,
	});
	const strictResponsesPairing = policy.tools.strictResponsesPairing;
	const shouldReplayNativeHistory = providerSessionState?.nativeHistoryReplayWarmed ?? true;
	const toolPlan = context.tools
		? planResponsesTools(
				model,
				context.tools,
				options?.toolChoice,
				disableStrictToolsOverride || isStrictToolsDisabledForScope(providerSessionState, strictToolsScope),
				toolChoiceState,
				strictToolsScope,
			)
		: undefined;
	const messages = buildResponsesInput({
		model,
		context: carryRequiredToolCall(context, options?.toolChoice, openAIToolCallForce(toolPlan?.toolChoice), {
			tools: toolPlan?.offeredTools,
		}),
		strictResponsesPairing,
		supportsImageDetailOriginal: model.compat.supportsImageDetailOriginal,
		supportsCustomToolCalls: supportsFreeformApplyPatch(model),
		supportsDeveloperRole: policy.messages.supportsDeveloperRole,
		nativeHistory: {
			replay: shouldReplayNativeHistory,
			filterReasoning: policy.reasoning.filterReasoningHistory,
		},
		includeThinkingSignatures: shouldReplayNativeHistory && !policy.reasoning.filterReasoningHistory,
		requiresReasoningReplayForAllTurns:
			policy.reasoning.enabled &&
			policy.reasoning.requiresReasoningContentForAllAssistantTurns &&
			(!policy.reasoning.filterReasoningHistory || policy.reasoning.allowsSyntheticReasoningContentForToolCalls),
		requiresReasoningReplayForToolCalls:
			policy.reasoning.enabled &&
			policy.reasoning.requiresReasoningContentForToolCalls &&
			(!policy.reasoning.filterReasoningHistory || policy.reasoning.allowsSyntheticReasoningContentForToolCalls),
		repairOrphanOutputs: true,
		dropEncryptedReasoning,
	});

	const cacheRetention = resolveCacheRetention(options?.cacheRetention);
	const promptCacheKey = getOpenAIPromptCacheKey(options);
	const cachePolicy = resolveOpenAIPromptCachePolicy({
		model,
		promptCacheKey,
		cacheRetention,
	});
	const systemPrompts = normalizeSystemPrompts(context.systemPrompt);
	let systemInstructions: string | undefined;
	if (systemPrompts.length > 0) {
		const needsDeveloperRole = policy.messages.systemRole === "developer";
		if (needsDeveloperRole) {
			// Reasoning models on known OpenAI-compatible endpoints require the
			// `developer` role. The OpenAI cache boundary decides whether the
			// stable first block can carry a generation-specific breakpoint.
			messages.unshift(...buildDeveloperSystemInput(systemPrompts, cachePolicy));
		} else {
			// All other endpoints (including third-party /v1/responses proxies) use
			// the canonical top-level `instructions` field so that proxies that
			// reject `input[{role:"system"}]` work out of the box.
			systemInstructions = systemPrompts.join("\n\n");
		}
	}

	const modelId = applyWireModelIdTransform(
		model.requestModelId ?? model.id,
		model.compat.wireModelIdMode,
		options?.openrouterVariant,
	);
	const params: OpenAIResponsesSamplingParams = {
		model: modelId,
		input: messages,
		instructions: systemInstructions,
		stream: true,
		prompt_cache_key: promptCacheKey,
		prompt_cache_retention: cachePolicy.promptCacheRetention,
		// Gateway routing: OpenRouter-only Responses wire field for sticky upstream
		// routing + observability grouping; no equivalent on direct OpenAI.
		session_id: model.compat.isOpenRouterHost ? getOpenRouterResponsesSessionId(options) : undefined,
		store: false,
		stream_options: model.compat.supportsObfuscationOptOut ? { include_obfuscation: false } : undefined,
	};
	maybeAddOpenRouterAnthropicCacheControl(params, model, cacheRetention);
	const outputToken = resolveOpenAIOutputTokenParam({
		field: "max_output_tokens",
		maxTokens: options?.maxTokens,
		maxTokensExplicit: options?.maxTokensExplicit ?? options?.maxTokens !== undefined,
		modelMaxTokens: model.maxTokens,
		omitMaxOutputTokens: model.omitMaxOutputTokens ?? false,
		routedUpstreamSelfCaps: model.compat.routedUpstreamSelfCaps,
		alwaysSendMaxTokens: model.compat.alwaysSendMaxTokens,
		providerOutputClamp: resolveOpenAIResponsesOutputClamp(model),
	});

	applyCommonResponsesSamplingParams(params, { ...options, maxTokens: outputToken?.value }, model);
	if (options?.textVerbosity && isOfficialOpenAIResponsesEndpoint(model)) {
		params.text = { ...params.text, verbosity: options.textVerbosity };
	}
	// TODO: openai responses has no top-level `stop`/`stop_sequences`; surface via reasoning.stop?
	// `StreamOptions.stopSequences` is intentionally dropped for this provider.
	// TODO: openai responses has no top-level `frequency_penalty` field as of the current SDK;
	// `StreamOptions.frequencyPenalty` is intentionally dropped for this provider.

	const strictToolsApplied = toolPlan?.strictToolsApplied ?? false;
	if (toolPlan) {
		params.tools = toolPlan.tools;
		if (toolPlan.toolChoice !== undefined) {
			params.tool_choice = toolPlan.toolChoice;
		}
	}

	const reasoningPolicy = resolveOpenAICompatPolicy(model, {
		endpoint: "responses",
		reasoning: options?.reasoning,
		disableReasoning: options?.disableReasoning,
		toolChoice: params.tool_choice,
		strictResponsesPairing: options?.strictResponsesPairing,
		includeEncryptedReasoning: options?.includeEncryptedReasoning,
		filterReasoningHistory: options?.filterReasoningHistory,
		omitReasoningEffort: options?.omitReasoningEffort,
	});
	const reasoningSummary =
		model.provider === "xai-oauth"
			? options?.reasoning === undefined
				? undefined
				: null
			: options?.reasoningSummary !== undefined
				? options.reasoningSummary
				: model.provider === "github-copilot" && modelId === "gpt-6.2-sol"
					? "detailed"
					: undefined;
	applyResponsesCompatPolicy(params, reasoningPolicy, {
		reasoningSummary,
		mapEffort: effort =>
			model.compat.reasoningEffortMap?.[effort as NonNullable<OpenAIResponsesOptions["reasoning"]>] ??
			model.thinking?.effortMap?.[effort as NonNullable<OpenAIResponsesOptions["reasoning"]>] ??
			effort,
	});
	// Catalog pro aliases (`gpt-5.6-*-pro`): merge AFTER the compat policy so the
	// mode survives every policy branch (disabled/omitted effort included) while
	// keeping whatever effort/summary the policy produced — mode and effort are
	// independent wire fields.
	if (model.reasoningMode) {
		params.reasoning = { ...params.reasoning, mode: model.reasoningMode };
	}
	applyResponsesStableEffort(model, params, messages, options, providerSessionState);

	applyOpenAIGatewayRouting(params, model.compat);

	applyOpenAIExtraBody(params, options?.extraBody);

	return { params, strictToolsApplied };
}

/** Pin request effort and replay subsequent effort changes inside the conversation. */
function applyResponsesStableEffort(
	model: Model<"openai-responses">,
	params: OpenAIResponsesSamplingParams,
	input: ResponseInput,
	options: OpenAIResponsesOptions | undefined,
	providerSessionState: OpenAIResponsesProviderSessionState | undefined,
): void {
	if (!model.compat.supportsConfigurationUpdate || !providerSessionState) return;
	const reasoning = params.reasoning;
	if (!reasoning || !("effort" in reasoning)) return;
	const effort = reasoning.effort;
	if (effort === undefined || effort === null || effort === "none") return;
	const sessionId = getOpenAIResponsesRoutingSessionId(options);
	if (!sessionId) return;
	const state = getOpenAIEffortControlState(
		providerSessionState.effortControls,
		`${model.baseUrl ?? ""}\u0000${model.id}\u0000${sessionId}`,
	);
	params.reasoning = { ...reasoning, effort: planStableOpenAIEffort(state, input, effort) };
}
/** The tools a Responses request offers and the `tool_choice` it sends with them. */
interface ResponsesToolPlan {
	tools: OpenAITool[];
	/** The caller's tools that survived quarantine into `tools`. */
	offeredTools: Tool[];
	toolChoice: OpenAIResponsesToolChoice;
	strictToolsApplied: boolean;
}

function planResponsesTools(
	model: Model<"openai-responses">,
	contextTools: Tool[],
	choice: ToolChoice | undefined,
	disableStrictTools: boolean,
	toolChoiceState: OpenAIToolChoiceState | undefined,
	strictToolsScope: OpenAIStrictToolsScope | undefined,
): ResponsesToolPlan {
	const strictMode = !disableStrictTools && model.compat.supportsStrictMode !== false;
	const tools = convertTools(contextTools, strictMode, model);
	const strictToolsApplied = tools.some(t => "strict" in t && t.strict === true);
	// Map tool_choice against the tools that survived quarantine, not the
	// original list: a forced choice for a dropped tool — or "required" when
	// every tool was dropped — would otherwise send a tool_choice with no
	// matching tool, which the provider rejects just like the bad schema did (#2652).
	let offeredTools = contextTools;
	if (tools.length !== contextTools.length) {
		const emittedNames = new Set(tools.flatMap(t => ("name" in t && typeof t.name === "string" ? [t.name] : [])));
		offeredTools = contextTools.filter(t => emittedNames.has(t.customWireName ?? t.name));
	}
	let toolChoice: OpenAIResponsesToolChoice;
	if (choice && tools.length > 0) {
		toolChoice = mapOpenAIResponsesToolChoiceForTools(choice, offeredTools, model);
	}
	if (
		toolChoiceState &&
		strictToolsScope &&
		isToolChoiceRejectedForScope(toolChoiceState, strictToolsScope, toolChoice)
	) {
		// This model rejected this form of `tool_choice` earlier in the session. Leaving the
		// field out is `auto`, and the reasoning policy reads the choice actually sent.
		toolChoice = undefined;
	}
	return { tools, offeredTools, toolChoice, strictToolsApplied };
}

/** @internal Exported for tests. */
export function mapOpenAIResponsesToolChoiceForTools(
	choice: ToolChoice | undefined,
	tools: Tool[],
	model: Model<"openai-responses">,
): OpenAIResponsesToolChoice {
	if (!model.compat.supportsToolChoice) return undefined;
	if (isForcedToolChoice(choice) && !model.compat.supportsForcedToolChoice) {
		return "auto";
	}
	const mapped = mapToOpenAIResponsesToolChoice(choice);
	if (!mapped || typeof mapped === "string" || mapped.type !== "function") {
		return mapped;
	}

	const directTool = tools.find(tool => tool.name === mapped.name);
	const customTool = supportsFreeformApplyPatch(model)
		? tools.find(tool => tool.customFormat && (tool.name === mapped.name || tool.customWireName === mapped.name))
		: undefined;
	const offeredTool = customTool ?? directTool;
	if (!offeredTool) {
		return undefined;
	}
	return customTool ? { type: "custom", name: customTool.customWireName ?? customTool.name } : mapped;
}

/** @internal Exported for tests. */
export function convertTools(
	tools: Tool[],
	strictMode: boolean,
	model: Model<"openai-responses" | "azure-openai-responses" | "openai-codex-responses">,
	onQuarantine: (toolName: string, schemaPath: string) => void = (toolName, schemaPath) =>
		logger.warn(
			`Tool "${toolName}" omitted from the openai-responses request: its parameter schema is invalid for this provider at ${schemaPath} (an enum/const value cannot match its declared type). Other tools are unaffected.`,
		),
): OpenAITool[] {
	const allowFreeform = supportsFreeformApplyPatch(model);
	const out: OpenAITool[] = [];
	for (const tool of tools) {
		if (allowFreeform && tool.customFormat) {
			out.push({
				type: "custom",
				// Tool advertises its wire-level name (e.g. `apply_patch`) — the
				// agent-loop dispatcher will match incoming calls by either the
				// internal `name` or `customWireName`.
				name: tool.customWireName ?? tool.name,
				description: tool.description || "",
				format: {
					type: "grammar",
					syntax: tool.customFormat.syntax,
					definition: compactGrammarDefinition(tool.customFormat.syntax, tool.customFormat.definition),
				},
			} as unknown as OpenAITool);
			continue;
		}
		const strict = !NO_STRICT && strictMode && tool.strict !== false;
		const baseParameters = toolWireSchema(tool);
		const responseParameters = sanitizeSchemaForOpenAIResponses(baseParameters);
		const { schema: parameters, strict: effectiveStrict } = adaptSchemaForStrict(responseParameters, strict);
		// Quarantine a tool whose emitted schema carries a provider-rejecting
		// enum/const-vs-type contradiction: dropping just that tool keeps the rest
		// of the request valid instead of letting one bad MCP schema 400 the whole
		// turn (#2652). Other tools and built-ins are unaffected.
		const violation = findStrictToolSchemaViolation(parameters);
		if (violation) {
			onQuarantine(tool.name, violation);
			continue;
		}
		out.push({
			type: "function",
			name: tool.name,
			description: tool.description || "",
			parameters,
			// `strict: false` and an omitted `strict` are NOT equivalent for every
			// OpenAI-compat backend — some over-fill optional args when the flag is
			// absent (#4336). Preserve the author's explicit `false` unless the
			// provider is explicitly known not to understand the field
			// (`supportsStrictMode: false`) or the strict-schema fallback is
			// active — both paths rely on a uniformly absent wire flag. Mirrors the
			// `supportsStrictMode !== false` gate used by openai-completions
			// (#4527).
			...(effectiveStrict
				? { strict: true }
				: !NO_STRICT && strictMode && tool.strict === false
					? { strict: false }
					: {}),
		} as OpenAITool);
	}
	return out;
}
