import * as os from "node:os";
import { scheduler } from "node:timers/promises";
import {
	CHATGPT_WEB_PROVIDER_ID,
	describeChatGptWebFailure,
	isChatGptWebLoopbackUrl,
} from "@veyyon/catalog/discovery/chatgpt-web";
import { calculateCost, discardAttemptUsage, emptyUsage, scaleUsageCost } from "@veyyon/catalog/models";
import { toFields, toStringValue } from "@veyyon/catalog/utils";
import {
	CODEX_BASE_URL,
	type CodexRoutedBody,
	codexRoutingHint,
	codexWorkspaceHash,
	getCodexAccountId,
	OPENAI_HEADER_VALUES,
	OPENAI_HEADERS,
} from "@veyyon/catalog/wire/codex";
import { getCodexClientVersion } from "@veyyon/catalog/wire/codex-version";
import { isTimeoutError, untilAborted } from "@veyyon/utils/abortable";
import { getInstallId } from "@veyyon/utils/dirs";
import { $env, $flag } from "@veyyon/utils/env";
import { structuredCloneJSON } from "@veyyon/utils/json";
import { parseStreamingJson } from "@veyyon/utils/json-parse";
import * as logger from "@veyyon/utils/logger";
import { scopedTimeoutSignal } from "@veyyon/utils/scoped-timeout";
import { readSseJson } from "@veyyon/utils/stream";
import { asRecord, errorMessage } from "@veyyon/utils/type-guards";
import { trimTrailingSlashes } from "@veyyon/utils/url";
import packageJson from "../../package.json" with { type: "json" };
import {
	beginCacheTrackedRequest,
	type CacheEnforcement,
	CacheRejectedError,
	type CacheTrackedRequest,
	type CacheTrackerState,
	createCacheTrackerState,
	describeCacheVerdict,
	recordCacheOutcome,
	resolveCacheEnforcement,
	takePendingCacheFailure,
} from "../cache";
import * as AIError from "../error";
import {
	CodexProviderStreamError,
	CodexWebSocketTransportError,
	CodexWhitespaceToolCallLoopError,
} from "../error/classes";
import { getEnvApiKey, isOfficialCodexApiUrl } from "../stream";
import type {
	Api,
	AssistantMessage,
	CodexCompactionRequestContext,
	CodexForkRequestContext,
	Context,
	FetchImpl,
	ImageContent,
	Model,
	ProviderSessionState,
	RawSseEvent,
	ServiceTier,
	StreamFunction,
	StreamOptions,
	TextContent,
	ThinkingContent,
	Tool,
	ToolCall,
	ToolChoice,
	Usage,
	VideoContent,
} from "../types";
import {
	createOpenAIResponsesHistoryPayload,
	getOpenAIResponsesHistoryItems,
	getOpenAIResponsesHistoryPayload,
	normalizeResponsesToolCallId,
	normalizeSystemPrompts,
	resolveCacheRetention,
	sanitizeOpenAIResponsesAssistantFallbackItemsForReplay,
	sanitizeOpenAIResponsesAssistantHistoryItemsForReplay,
} from "../utils";
import { clearStreamingPartialJson, kStreamingLastParseLen, kStreamingPartialJson } from "../utils/block-symbols";
import { hasVisibleAssistantContent, withEmptyCompletionRetry } from "../utils/empty-completion-retry";
import { AssistantMessageEventStream } from "../utils/event-stream";
import {
	type FirstEventBudget,
	isPreResponseStall,
	openStallLadderBudget,
	PRE_RESPONSE_STALL_ATTEMPTS,
} from "../utils/first-event-budget";
import { escapeHarmonyControlTokens, isHarmonyDialectModel } from "../utils/harmony-leak";
import { eventStreamBody, materializeDumpBody, type RawHttpRequestDump } from "../utils/http-inspector";
import {
	armPreResponseTimeout,
	getOpenAIStreamFirstEventTimeoutMs,
	getOpenAIStreamIdleTimeoutMs,
	iterateWithIdleTimeout,
} from "../utils/idle-iterator";
import type { OpenAIStreamHandle } from "../utils/openai-http";
import { fetchProviderWithRetry } from "../utils/provider-fetch";
import { notifyProviderResponse } from "../utils/provider-response";
import {
	createRequestDebugSession,
	isRequestDebugEnabled,
	type RequestDebugResponseLog,
	redactDiagnosticHeaders,
} from "../utils/request-debug";
import { adaptSchemaForStrict, NO_STRICT, sanitizeSchemaForOpenAIResponses, toolWireSchema } from "../utils/schema";
import { notifyRawSseEvent } from "../utils/sse-debug";
import { compactGrammarDefinition } from "./grammar";
import { createInitialResponsesAssistantMessage } from "./initial-message";
import { type CodexAccessPrograms, resolveCodexAccessPrograms } from "./openai-codex/access-programs";
import { applyChatGptWebTurnContract } from "./openai-codex/chatgpt-web-trusted-context";
import { CodexCompactionV2Accumulator } from "./openai-codex/compaction-v2";
import {
	type CodexLiteShapedBody,
	type CodexReasoningContext,
	type CodexRequestOptions,
	type InputItem,
	type RequestBody,
	resolveCodexResponsesLite,
	transformRequestBody,
} from "./openai-codex/request-transformer";
import { CodexApiError } from "./openai-codex/response-handler";
import {
	CODEX_PROVIDER_SESSION_STATE_KEY,
	getCodexWebSocketEnvValue,
	isCodexProviderSessionState,
	resetCodexWebSocketAppendState,
} from "./openai-codex/session-state";
import {
	accumulateCustomToolCallInputDelta,
	accumulateToolCallArgumentsDelta,
	appendMessageContentPart,
	appendMessageTextDelta,
	appendReasoningSummaryPart,
	appendReasoningSummaryPartDone,
	appendReasoningSummaryTextDelta,
	applyReasoningSummaryDone,
	createSequentialCutoffSummaryState,
	finalizeCustomToolCallInputDone,
	finalizeMessageText,
	finalizePendingResponsesToolCalls,
	finalizeReasoningThinking,
	finalizeToolCallArgumentsDone,
	mapOpenAIResponsesStopReason,
	promoteResponsesToolUseStopReason,
	resolveResponsesToolCallDeltaShape,
	type SequentialCutoffSummaryState,
	type ToolCallArgumentsDeltaShape,
} from "./openai-responses-stream";
import type {
	ResponseCustomToolCall,
	ResponseFunctionToolCall,
	ResponseInput,
	ResponseInputContent,
	ResponseOutputItem,
	ResponseOutputMessage,
	ResponseReasoningItem,
	ResponseStatus,
} from "./openai-responses-wire";
import {
	appendResponsesImageResult,
	appendResponsesToolResultMessages,
	applyOpenAIServiceTier,
	buildResponsesDeltaInput,
	convertResponsesAssistantMessage,
	convertResponsesInputContent,
	encodeResponsesToolCallId,
	encodeTextSignatureV1,
	escapeReplayedClientText,
	getOpenAIPromptCacheKey,
	hoistInterleavedResponsesToolBatchMessages,
	isOpenAIResponsesProgressEvent,
	populateResponsesUsageFromResponse,
	repairResponsesToolPairs,
} from "./openai-shared";
import { normalizeOpenAIPromptCacheKey } from "./openai-stable-ids";
import {
	redactJsonFunctionCallArguments,
	redactSensitiveCredentials,
	redactSensitiveInObject,
	transformMessages,
} from "./transform-messages";

export interface OpenAICodexResponsesOptions extends StreamOptions {
	reasoning?: CodexRequestOptions["reasoningEffort"];
	reasoningSummary?: "auto" | "concise" | "detailed" | null;
	/** `reasoning.context` replay scope; defaults to `all_turns` when unset. The `all_turns` value is gated to gpt-5.4+ Codex models — older ids reject it, so it is suppressed and `context` omitted. */
	reasoningContext?: CodexReasoningContext;
	textVerbosity?: "low" | "medium" | "high";
	include?: string[];
	codexMode?: boolean;
	toolChoice?: ToolChoice;
	preferWebsockets?: boolean;
	serviceTier?: ServiceTier;
	/**
	 * Responses Lite transport override; defaults to the model's catalog
	 * `useResponsesLite` flag (codex-rs `use_responses_lite`). Sends
	 * `x-openai-internal-codex-responses-lite: true` on HTTP requests and on the
	 * WebSocket upgrade (the marker is connection-scoped there, so lite and
	 * non-lite turns never share a pooled socket), moves instructions/tools
	 * into input items, strips image detail, and disables parallel tool
	 * calling — mirroring codex-rs.
	 */
	responsesLite?: boolean;
	/**
	 * Additional fields embedded in the canonical
	 * `client_metadata["x-codex-turn-metadata"]` JSON blob. Reserved identity
	 * keys are ignored; extras are never emitted as top-level metadata fields.
	 */
	clientMetadata?: Record<string, string>;
	/**
	 * Turn id of the initiating (parent) Codex turn for nested requests such as
	 * subagent spawns (codex-rs `parent_turn_id`, #35835). Emitted both as the
	 * flat `client_metadata.parent_turn_id` key and inside the
	 * `x-codex-turn-metadata` JSON blob; blank values are ignored. The key is
	 * reserved: `clientMetadata` extras cannot supply it.
	 */
	parentTurnId?: string;
	/**
	 * Invoked when the server streams a `response.metadata` event carrying
	 * ChatGPT moderation metadata (`metadata.openai_chatgpt_moderation_metadata`)
	 * for first-party presentation parity. Diagnostic observer: failures are
	 * swallowed and must not alter the stream.
	 */
	onModerationMetadata?: (metadata: unknown) => void;
}

/** Inputs for synthesizing Codex request identity outside the normal stream path. */
export interface OpenAICodexCompatibilityMetadataOptions {
	sessionId?: string;
	providerSessionState?: Map<string, ProviderSessionState>;
	requestKind: OpenAICodexRequestKind;
	compaction?: CodexCompactionRequestContext;
	startNewTurn?: boolean;
	turnStartedAtUnixMs?: number;
	clientMetadata?: Readonly<Record<string, string>>;
	/** Parent Codex turn id for nested requests; see {@link OpenAICodexResponsesOptions.parentTurnId}. */
	parentTurnId?: string;
	/** Add the direct installation header a non-turn codex call requires. */
	includeInstallationHeader?: boolean;
}

/** Canonical Codex body metadata and compatibility headers for one request. */
export interface OpenAICodexCompatibilityMetadata {
	clientMetadata: Record<string, string>;
	headers: Record<string, string>;
}

const CODEX_DEBUG = $flag("VEYYON_CODEX_DEBUG");
const CODEX_MAX_RETRIES = 5;
const CODEX_RETRY_DELAY_MS = 500;
const CODEX_WEBSOCKET_CONNECT_TIMEOUT_MS = 10000;
const CODEX_WEBSOCKET_PING_INTERVAL_MS = Number($env.VEYYON_CODEX_WEBSOCKET_PING_INTERVAL_MS || 10_000);
const CODEX_WEBSOCKET_PONG_TIMEOUT_MS = Number($env.VEYYON_CODEX_WEBSOCKET_PONG_TIMEOUT_MS || 60_000);
const CODEX_WEBSOCKET_MESSAGE_QUEUE_CAPACITY = Number($env.VEYYON_CODEX_WEBSOCKET_MESSAGE_QUEUE_CAPACITY || 4096);
/**
 * Maximum quiet period (no inbound frames AND no observed pong) we'll trust a
 * reused WebSocket for before forcing a fresh handshake. Codex backends and
 * intermediaries occasionally evict idle sockets server-side without sending a
 * FIN, leaving the local `readyState` as OPEN while the next `send()` becomes a
 * write into a half-open buffer. Reusing such a socket parks the next request
 * at `#nextMessage` until the first-event/idle timeout fires (issue #1450). The
 * heartbeat below also catches dead sockets, but only after `pongTimeoutMs`
 * (default 60s) and only while a request is active — this gate closes the door
 * earlier and even when the gap between requests is purely client-side (tool
 * execution, user typing, etc.). Set `VEYYON_CODEX_WEBSOCKET_MAX_IDLE_REUSE_MS=0`
 * to disable.
 */
const CODEX_WEBSOCKET_MAX_IDLE_REUSE_MS = Number($env.VEYYON_CODEX_WEBSOCKET_MAX_IDLE_REUSE_MS || 30_000);
/**
 * Steady-state liveness ceiling for the Codex WebSocket transport. Distinct from
 * the Veyyon-wide stream watchdog removed in #1392: a WebSocket can stay TCP-open
 * indefinitely without exchanging frames (server crash after upgrade, half-open
 * network path), so we still need a transport-internal cap to detect those
 * states and trigger the WS→SSE fallback. Only applies AFTER the first event
 * has arrived — slow first-token paths wait as long as the caller permits.
 */
const CODEX_WEBSOCKET_IDLE_TIMEOUT_MS = Number($env.VEYYON_CODEX_WEBSOCKET_IDLE_TIMEOUT_MS || 300_000);
/**
 * Maximum wait for the first WebSocket event before falling back to SSE.
 * Unlike a stream watchdog, this triggers a transport switch (not a request
 * failure) — the outer retry loop catches the timeout error and re-runs on
 * SSE. Generous default so legitimately slow first-token providers still get
 * a chance on the WS transport before falling through.
 */
const CODEX_WEBSOCKET_FIRST_EVENT_TIMEOUT_MS = Number($env.VEYYON_CODEX_WEBSOCKET_FIRST_EVENT_TIMEOUT_MS || 300_000);
const CODEX_WEBSOCKET_RETRY_BUDGET = Number($env.VEYYON_CODEX_WEBSOCKET_RETRY_BUDGET || CODEX_MAX_RETRIES);
const CODEX_WEBSOCKET_RETRY_DELAY_MS = Number($env.VEYYON_CODEX_WEBSOCKET_RETRY_DELAY_MS || CODEX_RETRY_DELAY_MS);
// The codes Codex sends for a failure a replay can survive. A code is this provider's own vocabulary;
// the SENTENCE beside it is not, and the second half of this decision used to be a private regex that
// restated the shared transient wording almost exactly — "overloaded", "service unavailable",
// "internal error", "server error" — and drifted from it by two phrasings. Those two moved into
// TRANSIENT_TRANSPORT_PATTERN, where every provider reads them.
const CODEX_RETRYABLE_EVENT_CODES = new Set(["model_error", "server_error", "internal_error"]);
const X_CODEX_TURN_STATE_HEADER = "x-codex-turn-state";
const X_MODELS_ETAG_HEADER = "x-models-etag";
/** WebSocket frames cannot carry per-request HTTP headers; codex-rs mirrors the lite marker into `client_metadata` under this key. */
const CODEX_WS_RESPONSES_LITE_CLIENT_METADATA_KEY = "ws_request_header_x_openai_internal_codex_responses_lite";
/** `response.metadata` payload key carrying ChatGPT moderation metadata. */
const CODEX_MODERATION_METADATA_KEY = "openai_chatgpt_moderation_metadata";
/** Connection-level websocket failures that should immediately fall back to SSE without retrying. */
const CODEX_WEBSOCKET_FATAL_PATTERNS = ["websocket error:", "websocket closed before open", "connection timeout"];
/** Max total time to spend retrying 429s with server-provided delays (5 minutes). */
const CODEX_RATE_LIMIT_BUDGET_MS = 5 * 60 * 1000;
const CODEX_ADDITIONAL_PROGRESS_EVENT_TYPES = new Set(["response.done", "response.incomplete"]);
// Provider/model failure mode: Codex can keep a response alive by streaming
// whitespace-only function-call argument deltas forever. Those frames count as
// transport activity, so idle timers never fire; cap the run before raw debug
// buffers and partial JSON grow without semantic progress.
const CODEX_WHITESPACE_TOOL_CALL_ARGUMENT_DELTA_EVENT_LIMIT = 256;
const CODEX_WHITESPACE_TOOL_CALL_ARGUMENT_DELTA_CHAR_LIMIT = 16 * 1024;
const CODEX_WHITESPACE_LOOP_RETRY_LIMIT = 2;
const CODEX_WHITESPACE_LOOP_RETRY_DELAY_MS = 250;

function isCodexStreamProgressEvent(event: unknown): boolean {
	if (isOpenAIResponsesProgressEvent(event)) return true;
	if (!event || typeof event !== "object") return false;
	const type = (event as { type?: unknown }).type;
	return typeof type === "string" && CODEX_ADDITIONAL_PROGRESS_EVENT_TYPES.has(type);
}

function extractCodexFrameResponseId(frame: Record<string, unknown>): string | undefined {
	const response = (frame as { response?: { id?: unknown } }).response;
	const id = response?.id;
	return typeof id === "string" && id.length > 0 ? id : undefined;
}

/** A wire index or sequence number as an integer, or `undefined` when the field is absent or not a finite number. */
function wireInteger(raw: unknown): number | undefined {
	return typeof raw === "number" && Number.isFinite(raw) ? Math.trunc(raw) : undefined;
}

type CodexWebSocketTimeoutDetails = {
	lastEventAt: number;
	lastEventType?: string;
	lastProgressAt: number;
	lastProgressEventType?: string;
};

function createCodexWebSocketTimeoutMessage(reason: string, details: CodexWebSocketTimeoutDetails): string {
	const now = Date.now();
	const lastEvent = details.lastEventType
		? `${details.lastEventType} ${Math.max(0, now - details.lastEventAt)}ms ago`
		: "none";
	const lastProgress = details.lastProgressEventType
		? `${details.lastProgressEventType} ${Math.max(0, now - details.lastProgressAt)}ms ago`
		: "none";
	return `${reason} (last event: ${lastEvent}; last progress: ${lastProgress})`;
}

export type CodexTransport = "sse" | "websocket";
type CodexEventItem =
	| ResponseReasoningItem
	| ResponseOutputMessage
	| ResponseFunctionToolCall
	| ResponseCustomToolCall
	| ResponseOutputItem.ImageGenerationCall;
type CodexOutputBlock =
	| ThinkingContent
	| TextContent
	| (ToolCall & { [kStreamingPartialJson]: string; [kStreamingLastParseLen]?: number });

interface CodexResponseUsage {
	input_tokens?: number;
	output_tokens?: number;
	total_tokens?: number;
	prompt_cache_hit_tokens?: number;
	input_tokens_details?: {
		cached_tokens?: number;
		cache_write_tokens?: number;
		orchestration_input_tokens?: number;
		orchestration_input_cached_tokens?: number;
	};
	output_tokens_details?: {
		reasoning_tokens?: number;
		orchestration_output_tokens?: number;
	};
}

/** Shape of the Codex request sent on the latest provider turn. */
export interface OpenAICodexTurnRequestDiagnostics {
	transport: "sse" | "websocket";
	previousResponseIdPresent: boolean;
	inputItemCount: number;
	inputItemTypes: string[];
	firstInputItemType?: string;
	inputJsonBytes: number;
	promptCacheKey?: string;
	toolsHash?: string;
	optionsHash: string;
	canAppendBeforeRequest: boolean;
}

/** Raw provider usage plus the normalized buckets Veyyon displays for the latest Codex turn. */
export interface OpenAICodexTurnUsageDiagnostics {
	rawInputTokens: number;
	rawCachedTokens: number;
	rawUncachedTokens: number;
	rawOutputTokens: number;
	rawTotalTokens?: number;
	rawOrchestrationInputTokens?: number;
	rawOrchestrationCachedTokens?: number;
	rawOrchestrationOutputTokens?: number;
	displayedInputTokens: number;
	displayedOutputTokens: number;
	displayedCacheReadTokens: number;
	displayedCacheWriteTokens: number;
	displayedTotalTokens: number;
	displayedOrchestrationInputTokens: number;
	displayedOrchestrationCacheReadTokens: number;
	displayedOrchestrationOutputTokens: number;
}

/** Latest Codex turn request/usage diagnostics exposed to debug UIs and tests. */
export interface OpenAICodexTurnDiagnostics {
	request: OpenAICodexTurnRequestDiagnostics;
	usage?: OpenAICodexTurnUsageDiagnostics;
}

/**
 * Per-session request-shape counters and latest turn diagnostics. Despite the
 * name, these cover both transports.
 */
export interface OpenAICodexWebSocketDebugStats {
	fullContextRequests: number;
	deltaRequests: number;
	lastInputItems: number;
	lastDeltaInputItems?: number;
	lastPreviousResponseId?: string;
	lastTurn?: OpenAICodexTurnDiagnostics;
}

/**
 * Per-session transport state shared by BOTH transports: websocket turn
 * chaining (`previous_response_id` baseline), turn-state/models-etag headers,
 * websocket connection pooling, and debug stats. The name is historical — SSE-only
 * sessions use it too.
 */
export type CodexWebSocketSessionState = {
	disableWebsocket: boolean;
	lastRequest?: RequestBody;
	/** Last completed response; an in-progress response cannot replace the retry baseline. */
	lastResponseId?: string;
	lastResponseItems?: InputItem[];
	canAppend: boolean;
	modelsEtag?: string;
	connection?: CodexWebSocketConnection;
	lastTransport?: CodexTransport;
	fallbackCount: number;
	lastFallbackAt?: number;
	prewarmed: boolean;
	stats: OpenAICodexWebSocketDebugStats;
};

interface CodexTurnStateCell {
	value?: string;
}

export interface CodexProviderSessionState extends ProviderSessionState {
	webSocketSessions: Map<string, CodexWebSocketSessionState>;
	webSocketPublicToPrivate: Map<string, string>;
	metadataSessions: Map<string, CodexMetadataSessionState>;
	/**
	 * Prompt-cache observations, per cache identity.
	 *
	 * Codex carries the bulk of this repo's recorded prompt-cache loss and had no
	 * observer at all: the checker was wired into `providers/anthropic.ts` and
	 * nowhere else, so on this surface the enforcement level resolved and then
	 * governed nothing.
	 */
	cacheTracker: CacheTrackerState;
}

/** Request classification encoded in Codex turn metadata. */
export type OpenAICodexRequestKind = "turn" | "prewarm" | "compaction";

interface CodexMetadataSessionState {
	sessionId: string;
	threadId: string;
	windowId: string;
	turnId?: string;
	turnStartedAtUnixMs?: number;
	compactionOperationId?: string;
	reuseTurnForNextRequest?: boolean;
	turnStates: Map<string, CodexTurnStateCell>;
}

/** Fork identity serialized into the turn envelope of an ephemeral fork. */
interface CodexForkMetadata {
	threadSource: string;
	forkedFromThreadId?: string;
}

interface CodexCompatibilityIdentity {
	installationId: string;
	sessionId: string;
	threadId: string;
	windowId: string;
	turnMetadataJson?: string;
}

interface CodexRequestMetadata extends CodexCompatibilityIdentity {
	turnId: string;
	turnMetadataJson: string;
	clientMetadata: Record<string, string>;
}

const CODEX_RESERVED_METADATA_KEYS: Record<string, true> = {
	installation_id: true,
	[OPENAI_HEADERS.INSTALLATION_ID]: true,
	session_id: true,
	thread_id: true,
	turn_id: true,
	window_id: true,
	[OPENAI_HEADERS.WINDOW_ID]: true,
	[OPENAI_HEADERS.TURN_METADATA]: true,
	[OPENAI_HEADERS.PARENT_THREAD_ID]: true,
	[OPENAI_HEADERS.SUBAGENT]: true,
	request_kind: true,
	compaction: true,
	turn_started_at_unix_ms: true,
	forked_from_thread_id: true,
	parent_thread_id: true,
	parent_turn_id: true,
	// Codex protocol metadata key; spelled as codex-rs spells it.
	subagent_kind: true,
	thread_source: true,
	sandbox: true,
	workspaces: true,
};

function createCodexMetadataSessionState(sessionId: string): CodexMetadataSessionState {
	return {
		sessionId,
		threadId: crypto.randomUUID(),
		windowId: crypto.randomUUID(),
		turnStates: new Map(),
	};
}

function getOrCreateCodexTurnState(
	session: CodexMetadataSessionState,
	compatibilityKey: string | undefined,
): CodexTurnStateCell {
	if (!compatibilityKey) return {};
	const existing = session.turnStates.get(compatibilityKey);
	if (existing) return existing;
	const created: CodexTurnStateCell = {};
	session.turnStates.set(compatibilityKey, created);
	return created;
}

/**
 * Drop every compatibility-scoped sticky-routing token when a fresh logical
 * turn begins, mirroring codex-rs's per-turn `OnceLock`. Standalone compaction
 * owns a throwaway cell, so it never disturbs the live turn's tokens. Runs on
 * every entry path that opens a turn — the normal stream (`createCodexRequestContext`)
 * and the raw compaction routes (`createOpenAICodexCompatibilityMetadata`).
 */
function clearCodexTurnStatesForNewTurn(
	session: CodexMetadataSessionState,
	startNewTurn: boolean,
	compaction: CodexCompactionRequestContext | undefined,
): void {
	if (startNewTurn && compaction?.phase !== "standalone_turn") session.turnStates.clear();
}

function getOrCreateCodexMetadataSessionState(
	sessionId: string,
	providerState: CodexProviderSessionState | undefined,
): CodexMetadataSessionState {
	if (!providerState) return createCodexMetadataSessionState(sessionId);
	const existing = providerState.metadataSessions.get(sessionId);
	if (existing) return existing;
	const created = createCodexMetadataSessionState(sessionId);
	providerState.metadataSessions.set(sessionId, created);
	return created;
}

function createCodexCompatibilityIdentity(session: CodexMetadataSessionState): CodexCompatibilityIdentity {
	return {
		installationId: getInstallId(),
		sessionId: session.sessionId,
		threadId: session.threadId,
		windowId: session.windowId,
	};
}

function resolveCodexStartNewTurn(
	session: CodexMetadataSessionState,
	requestKind: OpenAICodexRequestKind,
	compaction: CodexCompactionRequestContext | undefined,
	override: boolean | undefined,
): boolean {
	if (requestKind !== "compaction") {
		if (requestKind === "turn") {
			const reuseCompactionTurn = session.reuseTurnForNextRequest === true;
			session.reuseTurnForNextRequest = false;
			session.compactionOperationId = undefined;
			if (reuseCompactionTurn) return false;
		}
		return override ?? requestKind === "turn";
	}
	if (!compaction) return override ?? false;
	const startsNewOperation = session.compactionOperationId !== compaction.operationId;
	if (startsNewOperation) session.reuseTurnForNextRequest = false;
	session.compactionOperationId = compaction.operationId;
	return override ?? (compaction.phase !== "mid_turn" && startsNewOperation);
}

function toAsciiJsonString(value: Record<string, unknown>): string {
	return JSON.stringify(value).replace(
		/[\x7f-\uffff]/g,
		char => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);
}

function createCodexRequestMetadata(
	session: CodexMetadataSessionState,
	requestKind: OpenAICodexRequestKind,
	options: {
		startNewTurn: boolean;
		turnStartedAtUnixMs?: number;
		clientMetadata?: Readonly<Record<string, string>>;
		parentTurnId?: string;
		compaction?: CodexCompactionRequestContext;
		fork?: CodexForkMetadata;
	},
): CodexRequestMetadata {
	if (options.startNewTurn || !session.turnId) {
		session.turnId = crypto.randomUUID();
		session.turnStartedAtUnixMs = options.turnStartedAtUnixMs;
	}
	const identity = createCodexCompatibilityIdentity(session);
	// codex-rs `set_parent_turn_id` ignores blank values; keep the original
	// spelling when non-blank.
	const parentTurnId = options.parentTurnId?.trim() ? options.parentTurnId : undefined;
	const extra: Record<string, string> = {};
	const callerMetadata = options.clientMetadata;
	if (callerMetadata) {
		for (const key in callerMetadata) {
			// Own-property test, not `CODEX_RESERVED_METADATA_KEYS[key]`: a plain index
			// read resolves Object.prototype members, so a caller metadata key literally
			// named `toString`/`valueOf`/`constructor`/`hasOwnProperty` would read the
			// inherited method (truthy), be treated as reserved, and be silently dropped
			// from the outgoing turn metadata. Object.hasOwn only matches the real
			// reserved names.
			if (!Object.hasOwn(CODEX_RESERVED_METADATA_KEYS, key)) extra[key] = callerMetadata[key];
		}
	}
	const turnMetadata: Record<string, unknown> = {
		installation_id: identity.installationId,
		session_id: identity.sessionId,
		thread_id: identity.threadId,
		turn_id: session.turnId,
		window_id: identity.windowId,
		request_kind: requestKind,
	};
	if (parentTurnId) turnMetadata.parent_turn_id = parentTurnId;
	if (options.compaction) {
		turnMetadata.compaction = {
			trigger: options.compaction.trigger,
			reason: options.compaction.reason,
			implementation: options.compaction.implementation,
			phase: options.compaction.phase,
			strategy: options.compaction.strategy,
		};
	}
	if (options.fork) {
		if (options.fork.forkedFromThreadId) turnMetadata.forked_from_thread_id = options.fork.forkedFromThreadId;
		turnMetadata.thread_source = options.fork.threadSource;
	}
	if (session.turnStartedAtUnixMs !== undefined) {
		turnMetadata.turn_started_at_unix_ms = session.turnStartedAtUnixMs;
	}
	for (const key in extra) turnMetadata[key] = extra[key];
	const turnMetadataJson = toAsciiJsonString(turnMetadata);
	return {
		...identity,
		turnId: session.turnId,
		turnMetadataJson,
		clientMetadata: (() => {
			const clientMetadata: Record<string, string> = {
				[OPENAI_HEADERS.INSTALLATION_ID]: identity.installationId,
				session_id: identity.sessionId,
				thread_id: identity.threadId,
				[OPENAI_HEADERS.WINDOW_ID]: identity.windowId,
				turn_id: session.turnId,
			};
			// Both projections, mirroring codex-rs `CodexResponsesMetadata::to_client_metadata`:
			// the flat key above/below AND the field inside the turn-metadata JSON.
			if (parentTurnId) clientMetadata.parent_turn_id = parentTurnId;
			clientMetadata[OPENAI_HEADERS.TURN_METADATA] = turnMetadataJson;
			return clientMetadata;
		})(),
	};
}

function applyCodexCompatibilityHeaders(headers: Headers, metadata: CodexCompatibilityIdentity): void {
	headers.set(OPENAI_HEADERS.SCOPED_SESSION_ID, metadata.sessionId);
	headers.set(OPENAI_HEADERS.THREAD_ID, metadata.threadId);
	headers.set(OPENAI_HEADERS.WINDOW_ID, metadata.windowId);
	if (metadata.turnMetadataJson) {
		headers.set(OPENAI_HEADERS.TURN_METADATA, metadata.turnMetadataJson);
	} else {
		headers.delete(OPENAI_HEADERS.TURN_METADATA);
	}
}

/**
 * Synthesize Codex request identity for raw provider routes such as remote
 * compaction while reusing the live session's thread, window, and turn.
 */
export function createOpenAICodexCompatibilityMetadata(
	options: OpenAICodexCompatibilityMetadataOptions,
): OpenAICodexCompatibilityMetadata {
	const providerState = getCodexProviderSessionState(options.providerSessionState);
	const normalizedSessionId = normalizeOpenAIPromptCacheKey(options.sessionId);
	// A compaction rides an existing conversation: it must reuse that session's
	// thread, window and turn, and `resetOpenAICodexHistoryAfterCompaction`
	// looks the state back up by the same id. Minting a random one here would
	// open a second lineage on a fresh cache key, and the post-compaction reset
	// would silently find nothing. Refuse instead; the caller falls back to
	// local compaction and says so.
	if (options.requestKind === "compaction" && !normalizedSessionId) {
		throw new Error("Codex server-side compaction requires the live session id; refusing to start a new session.");
	}
	const sessionId = normalizedSessionId ?? crypto.randomUUID();
	const session = getOrCreateCodexMetadataSessionState(sessionId, providerState);
	const startNewTurn = resolveCodexStartNewTurn(
		session,
		options.requestKind,
		options.compaction,
		options.startNewTurn,
	);
	clearCodexTurnStatesForNewTurn(session, startNewTurn, options.compaction);
	const metadata = createCodexRequestMetadata(session, options.requestKind, {
		startNewTurn,
		turnStartedAtUnixMs: options.turnStartedAtUnixMs ?? (startNewTurn || !session.turnId ? Date.now() : undefined),
		clientMetadata: options.clientMetadata,
		parentTurnId: options.parentTurnId,
		compaction: options.compaction,
	});
	const headers = new Headers();
	applyCodexCompatibilityHeaders(headers, metadata);
	if (options.includeInstallationHeader) {
		headers.set(OPENAI_HEADERS.INSTALLATION_ID, metadata.installationId);
	}
	return {
		clientMetadata: { ...metadata.clientMetadata },
		headers: Object.fromEntries(headers.entries()),
	};
}

/**
 * URL, credential headers, and canonical client metadata for a direct Codex
 * HTTP call made outside the turn path — today the server-side compaction
 * route `POST {base}/codex/responses`, which codex-rs drives with the same
 * identity, and the same event stream, a turn carries.
 *
 * The turn path builds these inside `buildCodexRequestContext`, which also
 * opens websockets, resolves tools, and mutates transport state. A compaction
 * call needs the credential and identity halves only, so they are assembled
 * here rather than reached by faking a turn — and, being here, the codex wire
 * truth (host path, beta header, originator, client version, installation id)
 * stays owned by this module instead of copied into the compaction transport.
 */
export function createOpenAICodexDirectRequest(options: {
	model: Model<"openai-codex-responses">;
	/** Resolved ChatGPT OAuth access token. */
	accessToken: string;
	requestKind: OpenAICodexRequestKind;
	sessionId?: string;
	/**
	 * The session's prompt cache key, when it differs from the session id. It
	 * travels in the request body as `prompt_cache_key`, exactly as a turn sends
	 * it; the conversation headers below stay keyed to the session id. A
	 * compaction that omitted it, or sent a different one, would miss the
	 * session's cached prefix and the next turn would re-pay full uncached input.
	 */
	promptCacheKey?: string;
	providerSessionState?: Map<string, ProviderSessionState>;
	compaction?: CodexCompactionRequestContext;
	responsesLite?: boolean;
}): { url: string; headers: Record<string, string>; clientMetadata: Record<string, string>; promptCacheKey?: string } {
	const baseUrl = options.model.baseUrl || CODEX_BASE_URL;
	const identity = createOpenAICodexCompatibilityMetadata({
		sessionId: options.sessionId,
		providerSessionState: options.providerSessionState,
		requestKind: options.requestKind,
		compaction: options.compaction,
		includeInstallationHeader: true,
	});
	const responsesLite = resolveCodexResponsesLite(options.model, options.responsesLite);
	const headers = createCodexHeaders(
		options.model.headers,
		getCodexAccountId(options.accessToken),
		options.accessToken,
		getCodexClientVersion(),
		normalizeOpenAIPromptCacheKey(options.sessionId),
		"sse",
		undefined,
		undefined,
		responsesLite,
	);
	for (const [name, value] of Object.entries(identity.headers)) headers.set(name, value);
	// The route is streaming-only; it rejects a non-streaming compact request
	// with 400 `{"detail":"Stream must be set to true"}`.
	headers.set("accept", "text/event-stream");
	headers.set("content-type", "application/json");
	return {
		url: resolveCodexResponsesUrl(baseUrl),
		headers: Object.fromEntries(headers.entries()),
		clientMetadata: identity.clientMetadata,
		// The body field a turn sends. Resolved here so the compaction body and
		// the turn body cannot drift apart on how the key is derived.
		promptCacheKey: normalizeOpenAIPromptCacheKey(options.promptCacheKey ?? options.sessionId),
	};
}
interface CodexRequestContext {
	apiKey: string;
	accountId?: string;
	baseUrl: string;
	url: string;
	requestHeaders: Record<string, string>;
	codexClientVersion: string;
	transportSessionId?: string;
	providerSessionState?: CodexProviderSessionState;
	isolatedTransportState?: CodexProviderSessionState;
	websocketState?: CodexWebSocketSessionState;
	turnState: CodexTurnStateCell;
	compactionMetadata?: CodexCompactionMetadata;
	responsesLite: boolean;
	requestMetadata?: CodexRequestMetadata;
	transformedBody: RequestBody;
	rawRequestDump: RawHttpRequestDump;
	/**
	 * Exact bytes of the last sent request body. The dump retains these instead
	 * of the parsed object, which pinned a full context-sized graph for the
	 * whole stream; `materializeDumpBody` parses them back when a 400/413 dump
	 * is actually being built.
	 */
	wireBodyJson?: string;
}

interface CodexRequestSetup {
	requestSignal: AbortSignal;
	wrapCodexSseStream: (source: AsyncGenerator<Record<string, unknown>>) => AsyncGenerator<Record<string, unknown>>;
	requestAbortController: AbortController;
	firstEventTimeoutMs: number | undefined;
	/**
	 * The declared first-event budget for this whole turn, shared by every
	 * transport attempt and every reopen. Per-attempt fences cannot see each
	 * other, so without this the SSE retry ladder spent the caller's budget
	 * once per attempt.
	 */
	firstEventBudget: FirstEventBudget;
	websocketIdleTimeoutMs: number | undefined;
	websocketFirstEventTimeoutMs: number | undefined;
}

interface CodexOpenItem {
	item: CodexEventItem;
	block: CodexOutputBlock | null;
	/** Index of {@link block} in `output.content`; `-1` when no block was created for this item. */
	contentIndex: number;
	itemId?: string;
	outputIndex?: number;
}

class CodexStreamRuntime {
	eventStream: AsyncGenerator<Record<string, unknown>>;
	/**
	 * The body this attempt sent. A websocket attempt holds a private deep copy,
	 * taken when the frame is built and never mutated, that becomes the chain
	 * baseline on completion. An SSE attempt never chains and holds the wire body
	 * itself; it is read only for `stream_options` and `service_tier`.
	 */
	requestBodyForState: RequestBody;
	transport: CodexTransport;
	websocketState?: CodexWebSocketSessionState;
	/**
	 * Items open on the wire keyed by `item.id`. `response.output_item.added`
	 * registers here; `output_item.done` removes. A keyed event whose `item_id`
	 * is not present is dropped rather than appended to a sibling.
	 */
	openItems = new Map<string, CodexOpenItem>();
	/**
	 * Items open on the wire keyed by `output_index` for streams whose function
	 * call items omit `id`; these still carry `output_index` on deltas/done.
	 */
	openItemsByOutputIndex = new Map<number, CodexOpenItem>();
	/**
	 * Most recently added open item for events that omit both `item_id` and
	 * `output_index`. Always tracks the latest `output_item.added`, including
	 * fully keyless items that never make it into the keyed maps; cleared when
	 * its item closes.
	 */
	currentEntry: CodexOpenItem | null = null;
	/** Convenience mirrors of {@link currentEntry} for legacy singleton handlers. */
	currentItem: CodexEventItem | null = null;
	currentBlock: CodexOutputBlock | null = null;
	nativeOutputItems: Array<Record<string, unknown>> = [];
	/** Sequential-cutoff summary sections/emitted text, global to the response (indices span reasoning items). */
	cutoffSummaries: SequentialCutoffSummaryState = createSequentialCutoffSummaryState();
	/** Summary deltas buffered while waiting to see whether atomic `.done` events arrive. */
	pendingSummaryDeltas = new Map<CodexOpenItem, string[]>();
	websocketStreamRetries = 0;
	/** Websocket retries spent on a stall alone; bounded by {@link PRE_RESPONSE_STALL_ATTEMPTS}. */
	websocketStallRetries = 0;
	providerRetryAttempt = 0;
	sawTerminalEvent = false;
	canSafelyReplayWebsocketOverSse = true;
	whitespaceToolCallArgumentsDelta?: CodexWhitespaceToolCallArgumentsDeltaState;
	whitespaceLoopRetries = 0;

	constructor(initial: {
		eventStream: AsyncGenerator<Record<string, unknown>>;
		requestBodyForState: RequestBody;
		transport: CodexTransport;
		websocketState?: CodexWebSocketSessionState;
	}) {
		this.eventStream = initial.eventStream;
		this.requestBodyForState = initial.requestBodyForState;
		this.transport = initial.transport;
		this.websocketState = initial.websocketState;
	}

	/**
	 * Wipe per-attempt accumulator state before a recovery path replays the turn.
	 * Keeps {@link openItems} and the legacy singleton-current pointers in lockstep
	 * with {@link nativeOutputItems} so a stale delta from the failed attempt can't
	 * bind to a sibling on the retry.
	 */
	resetAccumulators(): void {
		this.openItems.clear();
		this.openItemsByOutputIndex.clear();
		this.currentEntry = null;
		this.currentItem = null;
		this.currentBlock = null;
		this.nativeOutputItems.length = 0;
		this.pendingSummaryDeltas.clear();
		this.cutoffSummaries = createSequentialCutoffSummaryState();
	}

	/**
	 * Look up the open item a Codex stream event targets. `item_id` wins because it
	 * uniquely identifies a response item; `output_index` covers idless function
	 * call items. A keyed event whose target is already closed is dropped instead
	 * of being routed to a sibling. Only streams that omit both keys fall back to
	 * {@link currentEntry} — the most recently added item, including fully keyless
	 * ones that never reached the keyed maps.
	 */
	openItemForEvent(rawEvent: Record<string, unknown>): CodexOpenItem | null {
		const itemId = typeof rawEvent.item_id === "string" ? rawEvent.item_id : "";
		if (itemId) return this.openItems.get(itemId) ?? null;
		const outputIndex = wireInteger(rawEvent.output_index);
		if (outputIndex !== undefined) return this.openItemsByOutputIndex.get(outputIndex) ?? null;
		return this.currentEntry;
	}
	queueSummaryDelta(entry: CodexOpenItem | null | undefined, delta: string): void {
		if (entry?.block?.type !== "thinking" || delta.length === 0) return;
		const pending = this.pendingSummaryDeltas.get(entry) ?? [];
		pending.push(delta);
		this.pendingSummaryDeltas.set(entry, pending);
	}

	takeSummaryDeltas(entry: CodexOpenItem | null | undefined): string[] {
		if (!entry) return [];
		const pending = this.pendingSummaryDeltas.get(entry) ?? [];
		this.pendingSummaryDeltas.delete(entry);
		return pending;
	}

	closeOpenItem(entry: CodexOpenItem | null | undefined): void {
		if (!entry) return;
		if (entry.itemId) this.openItems.delete(entry.itemId);
		if (entry.outputIndex !== undefined) this.openItemsByOutputIndex.delete(entry.outputIndex);
		if (this.currentEntry === entry) {
			this.currentEntry = null;
			this.currentItem = null;
			this.currentBlock = null;
		}
	}

	observeWhitespaceToolCallArgumentsDelta(
		rawEvent: Record<string, unknown>,
		delta: string,
	): CodexWhitespaceToolCallArgumentsDeltaInterruption | undefined {
		if (!isJsonWhitespaceOnly(delta)) {
			this.whitespaceToolCallArgumentsDelta = undefined;
			return undefined;
		}

		const itemId =
			typeof rawEvent.item_id === "string" && rawEvent.item_id.length > 0
				? rawEvent.item_id
				: (this.currentItem?.id ?? "");
		const outputIndex = wireInteger(rawEvent.output_index);
		const sequenceNumber = wireInteger(rawEvent.sequence_number);
		let state = this.whitespaceToolCallArgumentsDelta;
		if (!state || state.itemId !== itemId || state.outputIndex !== outputIndex) {
			state = {
				itemId,
				outputIndex,
				consecutiveEvents: 0,
				consecutiveChars: 0,
				firstSequenceNumber: sequenceNumber,
			};
			this.whitespaceToolCallArgumentsDelta = state;
		}

		state.consecutiveEvents += 1;
		state.consecutiveChars += delta.length;
		state.lastSequenceNumber = sequenceNumber;
		if (
			state.consecutiveEvents < CODEX_WHITESPACE_TOOL_CALL_ARGUMENT_DELTA_EVENT_LIMIT &&
			state.consecutiveChars < CODEX_WHITESPACE_TOOL_CALL_ARGUMENT_DELTA_CHAR_LIMIT
		) {
			return undefined;
		}

		const itemLabel = itemId ? ` for item ${itemId}` : "";
		const sequenceLabel =
			state.firstSequenceNumber === undefined || state.lastSequenceNumber === undefined
				? ""
				: `, sequence ${state.firstSequenceNumber}..${state.lastSequenceNumber}`;
		return {
			message: `Interrupted OpenAI Codex response after ${state.consecutiveEvents} consecutive whitespace-only tool-call argument delta events (${state.consecutiveChars} chars${sequenceLabel})${itemLabel}.`,
		};
	}

	handleToolCallArgumentsDelta(
		rawEvent: Record<string, unknown>,
		stream: AssistantMessageEventStream,
		output: AssistantMessage,
		shape?: ToolCallArgumentsDeltaShape,
	): CodexWhitespaceToolCallArgumentsDeltaInterruption | undefined {
		const delta = (rawEvent as { delta?: string }).delta || "";
		// Observe BEFORE the item/block guard: degenerate whitespace frames can keep
		// arriving after the item closed (entry detached) and still count as
		// progress for the idle watchdogs — dropping them unobserved would reopen
		// the infinite-loop hole the breaker exists for.
		const interruption = this.observeWhitespaceToolCallArgumentsDelta(rawEvent, delta);
		if (interruption) return interruption;
		// Route to the entry the event keys to; a delta whose item already closed
		// is dropped instead of leaking into a sibling tool call (#2619).
		const entry = this.openItemForEvent(rawEvent);
		if (!entry) return undefined;
		if (entry.item.type !== "function_call" || entry.block?.type !== "toolCall") return undefined;
		accumulateToolCallArgumentsDelta(
			entry.block,
			delta,
			stream,
			output,
			entry.contentIndex,
			shape ?? resolveResponsesToolCallDeltaShape("openai-codex", "openai-codex-responses"),
		);
		return undefined;
	}

	handleToolCallArgumentsDone(rawEvent: Record<string, unknown>): void {
		const entry = this.openItemForEvent(rawEvent);
		if (entry?.item.type !== "function_call" || entry.block?.type !== "toolCall") return;
		const args = (rawEvent as { arguments?: string }).arguments;
		if (typeof args === "string") finalizeToolCallArgumentsDone(entry.block, args);
	}

	handleCustomToolCallInputDelta(
		rawEvent: Record<string, unknown>,
		stream: AssistantMessageEventStream,
		output: AssistantMessage,
	): CodexWhitespaceToolCallArgumentsDeltaInterruption | undefined {
		const delta = (rawEvent as { delta?: string }).delta || "";
		// Observe BEFORE the item/block guard — see handleToolCallArgumentsDelta.
		const interruption = this.observeWhitespaceToolCallArgumentsDelta(rawEvent, delta);
		if (interruption) return interruption;
		const entry = this.openItemForEvent(rawEvent);
		if (!entry) return undefined;
		if (entry.item.type !== "custom_tool_call" || entry.block?.type !== "toolCall") return undefined;
		accumulateCustomToolCallInputDelta(entry.block, delta, stream, output, entry.contentIndex);
		return undefined;
	}

	handleCustomToolCallInputDone(rawEvent: Record<string, unknown>): void {
		const entry = this.openItemForEvent(rawEvent);
		if (entry?.item.type !== "custom_tool_call" || entry.block?.type !== "toolCall") return;
		const input = (rawEvent as { input?: string }).input;
		if (typeof input === "string") finalizeCustomToolCallInputDone(entry.block, input);
	}
}

interface CodexWhitespaceToolCallArgumentsDeltaState {
	itemId: string;
	outputIndex?: number;
	consecutiveEvents: number;
	consecutiveChars: number;
	firstSequenceNumber?: number;
	lastSequenceNumber?: number;
}

interface CodexWhitespaceToolCallArgumentsDeltaInterruption {
	message: string;
}

interface CodexStreamFailureContext {
	model: Model<"openai-codex-responses">;
	output: AssistantMessage;
	options: OpenAICodexResponsesOptions | undefined;
	requestContext: CodexRequestContext;
	runtime?: CodexStreamRuntime;
	startTime: number;
	firstTokenTime?: number;
}

interface CodexStreamCompletion {
	firstTokenTime?: number;
}

function createCodexProviderSessionState(): CodexProviderSessionState {
	const state: CodexProviderSessionState = {
		webSocketSessions: new Map(),
		webSocketPublicToPrivate: new Map(),
		metadataSessions: new Map(),
		cacheTracker: createCacheTrackerState(),
		close: () => {
			for (const session of state.webSocketSessions.values()) {
				session.connection?.close("session_disposed");
			}
			state.webSocketSessions.clear();
			state.webSocketPublicToPrivate.clear();
			state.metadataSessions.clear();
			state.cacheTracker = createCacheTrackerState();
		},
	};
	return state;
}

function getCodexProviderSessionState(
	providerSessionState: Map<string, ProviderSessionState> | undefined,
): CodexProviderSessionState | undefined {
	if (!providerSessionState) return undefined;
	const existing = providerSessionState.get(CODEX_PROVIDER_SESSION_STATE_KEY);
	if (isCodexProviderSessionState(existing)) return existing;
	const created = createCodexProviderSessionState();
	providerSessionState.set(CODEX_PROVIDER_SESSION_STATE_KEY, created);
	return created;
}

function isCodexWebSocketRetryableStreamError(error: unknown): boolean {
	if (!(error instanceof CodexWebSocketTransportError)) return false;
	const message = error.message.toLowerCase();
	return (
		message.includes("websocket closed (") ||
		message.includes("websocket closed before response completion") ||
		message.includes("websocket connection is unavailable") ||
		message.includes("websocket send failed") ||
		message.includes("websocket ping failed") ||
		message.includes("websocket pong timeout") ||
		message.includes("websocket message queue exceeded") ||
		message.includes("websocket request already in progress") ||
		message.includes("idle timeout waiting for websocket") ||
		message.includes("timeout waiting for first websocket event") ||
		message.includes("syntaxerror") ||
		message.includes("json")
	);
}

/** The two websocket watchdog messages: the server took the request and then sent no progress. */
function isCodexWebSocketStallError(error: Error): boolean {
	const message = error.message.toLowerCase();
	return (
		message.includes("idle timeout waiting for websocket") ||
		message.includes("timeout waiting for first websocket event")
	);
}
function toCodexHeaderRecord(value: unknown): Record<string, string> | null {
	if (!value || typeof value !== "object") return null;
	const headers: Record<string, string> = {};
	for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
		if (typeof entry === "string") {
			headers[key] = entry;
		} else if (Array.isArray(entry) && entry.every(item => typeof item === "string")) {
			headers[key] = entry.join(",");
		} else if (typeof entry === "number" || typeof entry === "boolean") {
			headers[key] = String(entry);
		}
	}
	return Object.keys(headers).length > 0 ? headers : null;
}

function toCodexHeaders(value: unknown): Headers | undefined {
	if (!value) return undefined;
	if (value instanceof Headers) return value;
	if (Array.isArray(value)) {
		try {
			return new Headers(value as Array<[string, string]>);
		} catch {
			// Header pairs a Headers object refuses (an invalid name, a value with a newline) are not headers
			// we may send, so undefined means "no headers from this value" and the request goes out with its
			// defaults. Sending a partially-built set would be worse than sending none.
			return undefined;
		}
	}
	const record = toCodexHeaderRecord(value);
	if (!record) return undefined;
	return new Headers(record);
}

function updateCodexSessionMetadataFromHeaders(
	turnState: CodexTurnStateCell | undefined,
	state: Pick<CodexWebSocketSessionState, "modelsEtag"> | undefined,
	headers: Headers | Record<string, string> | null | undefined,
): void {
	if ((!turnState && !state) || !headers) return;
	const resolvedHeaders = headers instanceof Headers ? headers : new Headers(headers);
	const responseTurnState = resolvedHeaders.get(X_CODEX_TURN_STATE_HEADER);
	if (turnState && turnState.value === undefined && responseTurnState && responseTurnState.length > 0) {
		turnState.value = responseTurnState;
	}
	const modelsEtag = resolvedHeaders.get(X_MODELS_ETAG_HEADER);
	if (state && modelsEtag && modelsEtag.length > 0) {
		state.modelsEtag = modelsEtag;
	}
}

function extractCodexWebSocketHandshakeHeaders(socket: Bun.WebSocket, openEvent?: Event): Headers | undefined {
	const eventRecord = openEvent as Record<string, unknown> | undefined;
	const eventResponse = eventRecord?.response as Record<string, unknown> | undefined;
	const socketRecord = socket as unknown as Record<string, unknown>;
	const socketResponse = socketRecord.response as Record<string, unknown> | undefined;
	const socketHandshake = socketRecord.handshake as Record<string, unknown> | undefined;
	return (
		toCodexHeaders(eventRecord?.responseHeaders) ??
		toCodexHeaders(eventRecord?.headers) ??
		toCodexHeaders(eventResponse?.headers) ??
		toCodexHeaders(socketRecord.responseHeaders) ??
		toCodexHeaders(socketRecord.handshakeHeaders) ??
		toCodexHeaders(socketResponse?.headers) ??
		toCodexHeaders(socketHandshake?.headers)
	);
}

// Synthesizes a `RawSseEvent` for a Codex WebSocket frame so the same debug
// pipeline used for HTTP SSE (`onSseEvent` → `RawSseDebugBuffer.recordEvent`)
// also captures WebSocket traffic. The `raw` array mirrors SSE wire format
// (one line per field) so the existing TUI viewer renders it identically:
//   : ws ← <type>
//   event: <type>
//   data: <json>
// Outbound (client → server) uses `: ws → <type>`. The viewer pretty-prints
// `data:` JSON lines, so we keep the wire JSON single-line here and let the
// renderer expand it.
function notifyCodexWebSocketInbound(
	observer: ((event: RawSseEvent) => void) | undefined,
	parsed: Record<string, unknown>,
	text: string,
): void {
	const type = typeof parsed.type === "string" ? parsed.type : null;
	const raw: string[] = [`: ws ← ${type ?? "(untyped)"}`];
	if (type) raw.push(`event: ${type}`);
	raw.push(`data: ${text}`);
	notifyRawSseEvent(observer, { event: type, data: text, raw });
}

function notifyCodexWebSocketOutbound(
	observer: ((event: RawSseEvent) => void) | undefined,
	request: Record<string, unknown>,
	payload: string,
): void {
	const type = typeof request.type === "string" ? request.type : null;
	const raw: string[] = [`: ws → ${type ?? "(untyped)"}`];
	if (type) raw.push(`event: ${type}`);
	raw.push(`data: ${payload}`);
	notifyRawSseEvent(observer, { event: type, data: payload, raw });
}

function notifyCodexWebSocketMalformed(
	observer: ((event: RawSseEvent) => void) | undefined,
	data: unknown,
	error: unknown,
): void {
	const text = typeof data === "string" ? data : "";
	const reason = errorMessage(error);
	const raw: string[] = [`: ws ← (parse-error: ${reason})`];
	if (text) raw.push(`data: ${text}`);
	notifyRawSseEvent(observer, { event: "parse_error", data: text, raw });
}

/** @internal Exported for tests. */
export function normalizeCodexToolChoice(
	choice: ToolChoice | undefined,
	tools: Tool[] = [],
	model?: Model<"openai-codex-responses">,
): string | Record<string, unknown> | undefined {
	if (!choice) return undefined;
	if (typeof choice === "string") return choice;
	const allowFreeform = model ? model.applyPatchToolType === "freeform" : false;
	const mapName = (name: string): Record<string, string> | undefined => {
		const directTool = tools.find(tool => tool.name === name);
		const customTool = allowFreeform
			? tools.find(tool => tool.customFormat && (tool.name === name || tool.customWireName === name))
			: undefined;
		const offeredTool = customTool ?? directTool;
		if (!offeredTool) return undefined;
		return customTool
			? { type: "custom", name: customTool.customWireName ?? customTool.name }
			: { type: "function", name: offeredTool.name };
	};
	if (choice.type === "function") {
		if ("function" in choice && choice.function?.name) {
			return mapName(choice.function.name);
		}
		if ("name" in choice && choice.name) {
			return mapName(choice.name);
		}
	}
	if (choice.type === "tool" && choice.name) {
		return mapName(choice.name);
	}
	return undefined;
}

/**
 * Bill multiplier for a service tier. The model's own `serviceTierCost` wins;
 * a model without one keeps the historical rates (flex halves, priority doubles,
 * gpt-5.5 priority is 2.5x).
 */
export function getCodexServiceTierCostMultiplier(
	model: Pick<Model<"openai-codex-responses">, "id" | "serviceTierCost">,
	serviceTier: ServiceTier | "default" | undefined,
): number {
	switch (serviceTier) {
		case "flex":
			return model.serviceTierCost?.flex ?? 0.5;
		case "priority":
			return model.serviceTierCost?.priority ?? (model.id === "gpt-5.5" ? 2.5 : 2);
		default:
			return 1;
	}
}

function resolveCodexCostServiceTier(res: unknown, req?: unknown): ServiceTier | "default" | undefined {
	switch (res) {
		case "flex":
			return "flex";
		case "priority":
			return "priority";
		default:
			if (req === "flex" || req === "priority") {
				return req;
			}
			return "default";
	}
}

function applyCodexServiceTierPricing(
	model: Pick<Model<"openai-codex-responses">, "id" | "serviceTierCost">,
	usage: AssistantMessage["usage"],
	resTier: unknown,
	reqTier: unknown,
): void {
	const resolvedTier = resolveCodexCostServiceTier(resTier, reqTier);
	const multiplier = getCodexServiceTierCostMultiplier(model, resolvedTier);
	scaleUsageCost(usage, multiplier);
}

function resetOutputState(model: Model<"openai-codex-responses">, output: AssistantMessage): void {
	output.content.length = 0;
	// The attempt's text is gone but the tokens it billed are not: carry them.
	output.usage = discardAttemptUsage(model, output.usage, emptyUsage());
	output.stopReason = "stop";
	output.stopDetails = undefined;
}

function createRequestSetup(options: OpenAICodexResponsesOptions | undefined): CodexRequestSetup {
	const requestAbortController = new AbortController();
	const requestSignal = options?.signal
		? AbortSignal.any([options.signal, requestAbortController.signal])
		: requestAbortController.signal;
	const idleTimeoutMs = options?.streamIdleTimeoutMs ?? getOpenAIStreamIdleTimeoutMs();
	const websocketIdleTimeoutMs = options?.streamIdleTimeoutMs ?? CODEX_WEBSOCKET_IDLE_TIMEOUT_MS;
	const firstEventTimeoutMs = options?.streamFirstEventTimeoutMs ?? getOpenAIStreamFirstEventTimeoutMs(idleTimeoutMs);
	const websocketFirstEventTimeoutMs = options?.streamFirstEventTimeoutMs ?? CODEX_WEBSOCKET_FIRST_EVENT_TIMEOUT_MS;
	const wrapCodexSseStream = (
		source: AsyncGenerator<Record<string, unknown>>,
	): AsyncGenerator<Record<string, unknown>> =>
		iterateWithIdleTimeout(source, {
			idleTimeoutMs,
			firstItemTimeoutMs: firstEventTimeoutMs,
			firstItemErrorMessage: "OpenAI Codex SSE stream timed out while waiting for the first event",
			errorMessage: "OpenAI Codex SSE stream stalled while waiting for the next event",
			onIdle: () => requestAbortController.abort(),
			onFirstItemTimeout: () => requestAbortController.abort(),
			abortSignal: options?.signal,
			isProgressItem: isCodexStreamProgressEvent,
		});
	return {
		requestAbortController,
		requestSignal,
		wrapCodexSseStream,
		firstEventTimeoutMs,
		firstEventBudget: openStallLadderBudget(firstEventTimeoutMs),
		websocketIdleTimeoutMs,
		websocketFirstEventTimeoutMs,
	};
}

async function awaitCodexSetup<T>(
	stage: string,
	timeoutMs: number | undefined,
	signal: AbortSignal | undefined,
	run: () => Promise<T>,
): Promise<T> {
	const budgetMs = timeoutMs && timeoutMs > 0 ? timeoutMs : 300_000;
	const deadline = scopedTimeoutSignal(budgetMs, signal);
	try {
		return await untilAborted(deadline.signal, run);
	} catch (error) {
		if (!signal?.aborted && deadline.signal.aborted) {
			throw new DOMException(`OpenAI Codex timed out after ${budgetMs} ms during ${stage}`, "TimeoutError");
		}
		throw error;
	} finally {
		deadline.cancel();
	}
}

function createCodexRequestContext(
	model: Model<"openai-codex-responses">,
	transformedBody: RequestBody,
	options: OpenAICodexResponsesOptions | undefined,
	contextOptions: {
		isolateCompactionTransport: boolean;
		startNewTurn?: boolean;
		turnStartedAtUnixMs?: number;
	},
): CodexRequestContext {
	const apiKey = options?.apiKey || getEnvApiKey(model.provider) || "";
	if (!apiKey) {
		throw new AIError.MissingApiKeyError(model.provider);
	}

	const accountId = getCodexAccountId(apiKey);
	const baseUrl = model.baseUrl || CODEX_BASE_URL;
	const url = resolveCodexResponsesUrl(baseUrl);
	const transportSessionId = normalizeOpenAIPromptCacheKey(options?.sessionId);
	const codexClientVersion = getCodexClientVersion();

	const requestHeaders = { ...(model.headers ?? {}), ...(options?.headers ?? {}) };
	const rawRequestDump: RawHttpRequestDump = {
		provider: model.provider,
		api: model.api,
		model: model.id,
		method: "POST",
		url,
	};

	const providerSessionState = getCodexProviderSessionState(options?.providerSessionState);
	const isolatedTransportState =
		contextOptions.isolateCompactionTransport && options?.codexCompaction
			? createCodexProviderSessionState()
			: undefined;
	const transportProviderSessionState = isolatedTransportState ?? providerSessionState;
	const responsesLite = resolveCodexResponsesLite(model, options?.responsesLite);
	const sessionKey = getCodexWebSocketSessionKey(transportSessionId, model, accountId, apiKey, baseUrl, responsesLite);
	const publicSessionKey = transportSessionId ? `${baseUrl}:${model.id}:${transportSessionId}` : undefined;
	if (sessionKey && publicSessionKey) {
		transportProviderSessionState?.webSocketPublicToPrivate.set(publicSessionKey, sessionKey);
	}
	const sharedWebsocketState =
		sessionKey && providerSessionState
			? isolatedTransportState
				? providerSessionState.webSocketSessions.get(sessionKey)
				: getCodexWebSocketSessionState(sessionKey, providerSessionState)
			: undefined;
	const websocketState =
		sessionKey && isolatedTransportState
			? getCodexWebSocketSessionState(sessionKey, isolatedTransportState)
			: sharedWebsocketState;
	if (isolatedTransportState && websocketState && sharedWebsocketState) {
		websocketState.disableWebsocket = sharedWebsocketState.disableWebsocket;
		websocketState.modelsEtag = sharedWebsocketState.modelsEtag;
	}
	const metadataSessionId = transportSessionId ?? crypto.randomUUID();
	const metadataSession = getOrCreateCodexMetadataSessionState(metadataSessionId, providerSessionState);
	const compaction = options?.codexCompaction;
	const requestKind: OpenAICodexRequestKind = compaction ? "compaction" : "turn";
	const startNewTurn = resolveCodexStartNewTurn(metadataSession, requestKind, compaction, contextOptions.startNewTurn);
	clearCodexTurnStatesForNewTurn(metadataSession, startNewTurn, compaction);
	const standaloneCompaction = compaction?.phase === "standalone_turn";
	// Standalone compaction owns a throwaway turn. Every live cell is isolated by
	// the same credential/backend/model/Lite key as its transport session.
	const turnState = standaloneCompaction ? {} : getOrCreateCodexTurnState(metadataSession, sessionKey);
	const requestMetadata = createCodexRequestMetadata(metadataSession, requestKind, {
		startNewTurn,
		turnStartedAtUnixMs: compaction
			? startNewTurn || !metadataSession.turnId
				? Date.now()
				: undefined
			: contextOptions.turnStartedAtUnixMs,
		clientMetadata: transformedBody.client_metadata,
		parentTurnId: options?.parentTurnId,
		compaction,
		fork: resolveCodexForkMetadata(options?.codexFork, providerSessionState),
	});
	transformedBody.client_metadata = requestMetadata.clientMetadata;
	// The last place every half of the bridge's turn contract is final and still
	// on one object: the turn id was minted two statements ago, the input array
	// has been through `transformRequestBody`, and every transport below (SSE,
	// the websocket `response.create` frame, and both reopen paths) reads this
	// same `transformedBody`. Applying it earlier would miss the turn id;
	// applying it per transport would need it in four places. `options.cwd` is
	// the host's own session directory (the agent re-reads it per call from its
	// session manager), which is the only trustworthy source for the daemon's
	// trusted-environment envelope.
	//
	// Both clauses are load-bearing. `chatgpt-web` is the only provider whose
	// catalog comes from the daemon, so it can never be the official Codex
	// provider; and a `chatgpt-web` row pointed anywhere but loopback is not the
	// daemon (it binds 127.0.0.1 only, and discovery refuses to hand it the
	// ChatGPT bearer off loopback), so it must not receive daemon-specific
	// fields either. Every other Codex-family request — OpenAI's host, and any
	// other Codex-compatible server on loopback — goes out byte-identical.
	if (model.provider === CHATGPT_WEB_PROVIDER_ID && isChatGptWebLoopbackUrl(baseUrl)) {
		const outcome = applyChatGptWebTurnContract(transformedBody, requestMetadata.turnId, options?.cwd);
		if (outcome !== "sent") {
			// Not cosmetic and not rate-limited: a Full-mode daemon refuses EVERY
			// turn in this state, so the operator needs the missing prerequisite
			// named on the request that fails rather than a generic
			// `response.failed` carrying the daemon's error.
			logger.warn("chatgpt-web bridge turn is missing its trusted Codex context", {
				outcome,
				model: model.id,
				hasCwd: typeof options?.cwd === "string" && options.cwd.length > 0,
			});
		}
	}
	return {
		apiKey,
		accountId,
		baseUrl,
		url,
		requestHeaders,
		transportSessionId,
		providerSessionState,
		isolatedTransportState,
		websocketState,
		turnState,
		responsesLite,
		requestMetadata,
		codexClientVersion,
		transformedBody,
		rawRequestDump,
	};
}

/**
 * Resolve a fork request to the parent's Codex thread id. The parent has a thread id only once one of its turns has
 * gone out; a fork of a session that never reached Codex still carries its `thread_source`.
 */
function resolveCodexForkMetadata(
	fork: CodexForkRequestContext | undefined,
	providerSessionState: CodexProviderSessionState | undefined,
): CodexForkMetadata | undefined {
	if (!fork) return undefined;
	const parentSessionId = normalizeOpenAIPromptCacheKey(fork.parentSessionId);
	const parent = parentSessionId ? providerSessionState?.metadataSessions.get(parentSessionId) : undefined;
	return { threadSource: fork.threadSource, forkedFromThreadId: parent?.threadId };
}

async function buildCodexRequestContext(
	model: Model<"openai-codex-responses">,
	context: Context,
	options: OpenAICodexResponsesOptions | undefined,
): Promise<CodexRequestContext> {
	const apiKey = options?.apiKey || getEnvApiKey(model.provider) || "";
	if (!apiKey) throw new AIError.MissingApiKeyError(model.provider);
	const accessPrograms = await resolveCodexAccessPrograms(model, apiKey, {
		accountId: getCodexAccountId(apiKey),
		fetch: options?.fetch,
		signal: options?.signal,
		waitMs:
			options?.streamFirstEventTimeoutMs ??
			getOpenAIStreamFirstEventTimeoutMs(options?.streamIdleTimeoutMs ?? getOpenAIStreamIdleTimeoutMs()),
	});
	const transformedBody = await buildTransformedCodexRequestBody(model, context, options, {
		promptCacheKey: getOpenAIPromptCacheKey(options),
		accessPrograms,
	});
	return createCodexRequestContext(model, transformedBody, options, {
		isolateCompactionTransport: true,
		startNewTurn: options?.codexCompaction ? undefined : !isCodexWithinTurnContinuation(context),
		turnStartedAtUnixMs: options?.codexCompaction ? undefined : getCodexTurnStartedAtUnixMs(context),
	});
}

/** Maximum number of raw frames buffered during a WebSocket compaction attempt. */
export const CODEX_COMPACTION_WS_MAX_BUFFERED_EVENTS = 1024;

/**
 * Maximum cumulative payload bytes buffered during a WebSocket compaction attempt.
 * Retained JSON strings in V8 use up to 2 bytes per code unit (UTF-16), so this
 * conservative limit caps heap consumption at ~32 MiB under pathological framing.
 */
export const CODEX_COMPACTION_WS_MAX_BUFFERED_BYTES = 16 * 1024 * 1024; // 16 MiB

function estimateEventJsonBytes(event: Record<string, unknown>): number {
	try {
		const json = JSON.stringify(event);
		return typeof Buffer !== "undefined" ? Buffer.byteLength(json, "utf8") : json.length * 2;
	} catch {
		return 64;
	}
}

/** Raw V2 compaction body accepted by the Codex transport selector. */
export interface OpenAICodexCompactionBody extends CodexLiteShapedBody {
	model: string;
	[key: string]: unknown;
}

/** Transport controls for a provider-native Codex V2 compaction stream. */
export interface OpenAICodexCompactionStreamOptions extends OpenAICodexResponsesOptions {
	apiKey: string;
}

function toCodexRequestBody(body: OpenAICodexCompactionBody): RequestBody {
	const request: RequestBody = { model: body.model };
	for (const key in body) {
		if (key !== "model") request[key] = body[key];
	}
	return request;
}

/**
 * Stage compaction metadata until the validated stream finishes. Abandonment
 * discards these private cells instead of restoring stale shared metadata.
 */
class CodexCompactionMetadata {
	readonly turnState: CodexTurnStateCell;
	#modelsEtag: string | undefined;
	#receivedModelsEtag = false;

	constructor(
		private readonly liveTurnState: CodexTurnStateCell,
		private readonly liveState: CodexWebSocketSessionState | undefined,
	) {
		this.turnState = { value: liveTurnState.value };
		this.#modelsEtag = liveState?.modelsEtag;
	}

	get modelsEtag(): string | undefined {
		return this.#modelsEtag;
	}

	set modelsEtag(value: string | undefined) {
		this.#modelsEtag = value;
		this.#receivedModelsEtag = true;
	}

	commit(): void {
		// Turn state is a first-value latch. Only a successful request publishes
		// its own refreshes; abandoning another request never rewinds them.
		if (this.liveTurnState.value === undefined) this.liveTurnState.value = this.turnState.value;
		if (this.liveState && this.#receivedModelsEtag) this.liveState.modelsEtag = this.#modelsEtag;
	}
}

export async function openCodexCompactionEventStream(
	model: Model<"openai-codex-responses">,
	body: OpenAICodexCompactionBody,
	options: OpenAICodexCompactionStreamOptions,
): Promise<AsyncGenerator<Record<string, unknown>>> {
	const requestSetup = createRequestSetup(options);
	let requestContext: CodexRequestContext | undefined;
	let initial: {
		eventStream: AsyncGenerator<Record<string, unknown>>;
		requestBodyForState: RequestBody;
		transport: CodexTransport;
		cleanup?: () => Promise<void>;
	};
	try {
		requestContext = createCodexRequestContext(model, toCodexRequestBody(body), options, {
			isolateCompactionTransport: false,
			startNewTurn: false,
		});
		requestContext.compactionMetadata = new CodexCompactionMetadata(
			requestContext.turnState,
			requestContext.websocketState,
		);
		requestContext.turnState = requestContext.compactionMetadata.turnState;
		initial = await openInitialCodexEventStream(model, options, requestSetup, requestContext);
	} catch (error) {
		requestSetup.requestAbortController.abort();
		throw error;
	}
	if (!requestContext) {
		throw new Error("Codex compaction context was not initialized");
	}

	if (requestContext.websocketState) {
		requestContext.websocketState.lastTransport = initial.transport;
		// The compaction request may use the existing append baseline, but the
		// replacement history makes that baseline stale for the next normal turn.
		resetCodexWebSocketAppendState(requestContext.websocketState);
	}
	const innerGenerator = streamCodexCompactionEvents(model, options, requestSetup, requestContext, initial);

	let hasStarted = false;
	let cleanedUp = false;
	const runCleanup = async (cleanupReason?: unknown): Promise<void> => {
		if (cleanedUp) return;
		cleanedUp = true;
		try {
			requestSetup.requestAbortController.abort(cleanupReason);
		} catch {}
		try {
			const closeSource = async () => {
				try {
					await initial?.cleanup?.();
				} catch {}
				try {
					await initial?.eventStream.return?.(undefined);
				} catch {}
			};
			const { promise: timeoutPromise, resolve: timeoutResolve } = Promise.withResolvers<void>();
			const timer = setTimeout(timeoutResolve, 500);
			try {
				await Promise.race([closeSource(), timeoutPromise]);
			} finally {
				clearTimeout(timer);
			}
		} catch {}
	};

	let isCompleted = false;

	const wrappedGenerator: AsyncGenerator<Record<string, unknown>> = {
		async next(...args) {
			hasStarted = true;
			try {
				const result = await innerGenerator.next(...args);
				if (result.done) {
					isCompleted = true;
				}
				return result;
			} catch (err) {
				await runCleanup(err);
				throw err;
			}
		},
		async return(value) {
			if (!hasStarted || !isCompleted) {
				await runCleanup();
			}
			return await innerGenerator.return(value);
		},
		async throw(err) {
			if (!hasStarted || !isCompleted) {
				await runCleanup(err);
			}
			return await innerGenerator.throw(err);
		},
		[Symbol.asyncIterator]() {
			return this;
		},
		async [Symbol.asyncDispose]() {
			await this.return(undefined);
		},
	};

	return wrappedGenerator;
}

function checkCodexCompactionSignal(
	options?: OpenAICodexCompactionStreamOptions,
	requestSetup?: CodexRequestSetup,
): void {
	if (options?.signal?.aborted || requestSetup?.requestSignal?.aborted) {
		throw options?.signal?.reason ?? requestSetup?.requestSignal?.reason ?? new Error("Aborted");
	}
}

async function* streamCodexCompactionEvents(
	model: Model<"openai-codex-responses">,
	options: OpenAICodexCompactionStreamOptions,
	requestSetup: CodexRequestSetup,
	requestContext: CodexRequestContext,
	initial: {
		eventStream: AsyncGenerator<Record<string, unknown>>;
		requestBodyForState: RequestBody;
		transport: CodexTransport;
		cleanup?: () => Promise<void>;
	},
): AsyncGenerator<Record<string, unknown>> {
	let completed = false;
	let activeCleanup: (() => Promise<void>) | undefined = initial.cleanup;
	try {
		if (initial.transport === "websocket") {
			// Do not expose a WebSocket attempt until it finishes: an SSE replay
			// must replace, not extend, any partial compaction output.
			const bufferedEvents: Array<Record<string, unknown>> = [];
			let bufferedBytes = 0;
			try {
				for await (const event of initial.eventStream) {
					checkCodexCompactionSignal(options, requestSetup);
					const eventBytes = estimateEventJsonBytes(event);
					if (
						bufferedEvents.length + 1 > CODEX_COMPACTION_WS_MAX_BUFFERED_EVENTS ||
						bufferedBytes + eventBytes > CODEX_COMPACTION_WS_MAX_BUFFERED_BYTES
					) {
						await initial.eventStream.return?.(undefined);
						throw new CodexWebSocketTransportError(
							`WebSocket compaction attempt exceeded buffer limits (${bufferedEvents.length + 1} frames, ${bufferedBytes + eventBytes} bytes)`,
						);
					}
					bufferedEvents.push(event);
					bufferedBytes += eventBytes;
				}
			} catch (error) {
				if (
					options.signal?.aborted ||
					requestSetup.requestSignal?.aborted ||
					(error instanceof Error && error.message.includes("aborted")) ||
					!(error instanceof CodexWebSocketTransportError)
				) {
					throw error;
				}
				const state = requestContext.websocketState;
				if (state) recordCodexWebSocketFailure(state, true);
				const fallback = await openCodexSseTransport(model, requestContext, requestSetup, options, state);
				activeCleanup = fallback.cleanup;
				if (state) state.lastTransport = fallback.transport;
				yield* drainCodexCompactionEvents(fallback.eventStream, requestContext, options, requestSetup);
				checkCodexCompactionSignal(options, requestSetup);
				requestContext.compactionMetadata?.commit();
				completed = true;
				return;
			}
			checkCodexCompactionSignal(options, requestSetup);

			// Semantic validation of the full WebSocket attempt before state commit or yielding.
			const validator = new CodexCompactionV2Accumulator({ deferProviderFailures: true });
			for (const event of bufferedEvents) {
				validator.observe(event);
			}

			if (validator.hasProviderFailure) {
				// Replay the buffered events to the consumer so the collector sees the
				// provider failure and sanitizes any sensitive error details.
				// Do not commit metadata, and reject if consumer ignores the failure.
				for (const event of bufferedEvents) {
					checkCodexCompactionSignal(options, requestSetup);
					yield event;
				}
				checkCodexCompactionSignal(options, requestSetup);
				validator.finish();
			} else {
				validator.finish();
				for (const event of bufferedEvents) {
					checkCodexCompactionSignal(options, requestSetup);
					applyCodexCompactionResponseMetadata(requestContext.turnState, requestContext.compactionMetadata, event);
					yield event;
				}
				checkCodexCompactionSignal(options, requestSetup);
			}
		} else {
			yield* drainCodexCompactionEvents(initial.eventStream, requestContext, options, requestSetup);
		}
		checkCodexCompactionSignal(options, requestSetup);
		requestContext.compactionMetadata?.commit();
		completed = true;
	} finally {
		if (!completed) {
			requestSetup.requestAbortController.abort();
			try {
				await activeCleanup?.();
			} catch {}
		}
	}
}

/**
 * Capture `x-codex-turn-state`/`x-models-etag` refreshes carried by a
 * `response.metadata` frame so a mid-turn compaction leaves the live session on
 * the latest turn state, matching the normal Codex stream processor.
 */
function applyCodexCompactionResponseMetadata(
	turnState: CodexTurnStateCell | undefined,
	state: Pick<CodexWebSocketSessionState, "modelsEtag"> | undefined,
	event: Record<string, unknown>,
): void {
	if ((!turnState && !state) || event.type !== "response.metadata") return;
	updateCodexSessionMetadataFromHeaders(turnState, state, toCodexHeaders(event.headers));
}

async function* drainCodexCompactionEvents(
	events: AsyncGenerator<Record<string, unknown>>,
	requestContext: CodexRequestContext,
	options?: OpenAICodexCompactionStreamOptions,
	requestSetup?: CodexRequestSetup,
): AsyncGenerator<Record<string, unknown>> {
	const validator = new CodexCompactionV2Accumulator({ deferProviderFailures: true });
	for await (const event of events) {
		checkCodexCompactionSignal(options, requestSetup);
		validator.observe(event);
		if (!validator.hasProviderFailure) {
			applyCodexCompactionResponseMetadata(requestContext.turnState, requestContext.compactionMetadata, event);
		}
		yield event;
	}
	checkCodexCompactionSignal(options, requestSetup);
	validator.finish();
}

/** @internal Exported for tests. */
export async function buildTransformedCodexRequestBody(
	model: Model<"openai-codex-responses">,
	context: Context,
	options: OpenAICodexResponsesOptions | undefined,
	request: { promptCacheKey?: string; accessPrograms?: CodexAccessPrograms } = {},
): Promise<RequestBody> {
	const params: RequestBody = {
		model: model.requestModelId ?? model.id,
		input: convertCodexResponsesMessages(model, context),
		stream: true,
		prompt_cache_key: request.promptCacheKey ?? getOpenAIPromptCacheKey(options),
	};

	// `maxTokens` is intentionally not forwarded: transformRequestBody strips
	// `max_output_tokens`/`max_completion_tokens` (the Codex backend rejects
	// caller-supplied output caps). Sampling controls (`temperature`, `top_p`,
	// `top_k`, `min_p`, `presence_penalty`, `repetition_penalty`,
	// `frequency_penalty`, `stop`) are likewise refused with
	// `{"detail":"Unsupported parameter: temperature"}` etc., so we drop
	// everything from `StreamOptions` rather than forwarding any of them.
	// (#3117 — codex-rs sends none of these either.)
	applyOpenAIServiceTier(params, options?.serviceTier, model);
	if (context.tools && context.tools.length > 0) {
		params.tools = convertOpenAICodexResponsesTools(context.tools, model);
		if (options?.toolChoice) {
			const toolChoice = normalizeCodexToolChoice(options.toolChoice, context.tools, model);
			if (toolChoice) {
				params.tool_choice = toolChoice;
			}
		}
	}

	const systemPrompts = normalizeSystemPrompts(context.systemPrompt);
	if (systemPrompts.length > 0) {
		params.instructions = systemPrompts[0];
	}
	const developerMessages = systemPrompts.slice(1);
	if (options?.clientMetadata && Object.keys(options.clientMetadata).length > 0) {
		params.client_metadata = { ...options.clientMetadata };
	}
	const codexOptions: CodexRequestOptions = {
		reasoningEffort: options?.reasoning,
		reasoningSummary: options?.reasoningSummary === undefined ? "auto" : options.reasoningSummary,
		reasoningContext: options?.reasoningContext,
		textVerbosity: options?.textVerbosity,
		include: options?.include,
		responsesLite: options?.responsesLite,
		accessPrograms: request.accessPrograms,
	};

	return transformRequestBody(params, model, codexOptions, { developerMessages });
}

async function openInitialCodexEventStream(
	model: Model<"openai-codex-responses">,
	options: OpenAICodexResponsesOptions | undefined,
	requestSetup: CodexRequestSetup,
	requestContext: CodexRequestContext,
): Promise<{
	eventStream: AsyncGenerator<Record<string, unknown>>;
	requestBodyForState: RequestBody;
	transport: CodexTransport;
	cleanup?: () => Promise<void>;
}> {
	const { transformedBody, websocketState } = requestContext;
	if (websocketState && shouldUseCodexWebSocket(model, websocketState, options?.preferWebsockets)) {
		const websocketRetryBudget = CODEX_WEBSOCKET_RETRY_BUDGET;
		let websocketRetries = 0;
		while (true) {
			try {
				return await openCodexWebSocketTransport(
					model,
					options,
					requestContext,
					requestSetup,
					websocketState,
					websocketRetries,
					options ? event => options.onSseEvent?.(event, model) : undefined,
				);
			} catch (error) {
				if (!(error instanceof CodexWebSocketTransportError)) throw error;
				const fatalWebSocketMessage = error.message.toLowerCase();
				const isFatal = CODEX_WEBSOCKET_FATAL_PATTERNS.some(pattern =>
					fatalWebSocketMessage.includes(pattern.toLowerCase()),
				);
				const activateFallback = isFatal || websocketRetries >= websocketRetryBudget;
				recordCodexWebSocketFailure(websocketState, activateFallback, {
					cause: isFatal ? "fatal-websocket-error" : "retry-budget-exhausted",
					error: error.message,
				});
				CODEX_DEBUG &&
					logger.debug("[codex] codex websocket fallback", {
						error: error.message,
						retry: websocketRetries,
						retryBudget: websocketRetryBudget,
						activated: activateFallback,
						fatal: isFatal,
					});
				if (!activateFallback) {
					websocketRetries += 1;
					await scheduler.wait(CODEX_WEBSOCKET_RETRY_DELAY_MS * Math.max(1, websocketRetries), {
						signal: requestSetup.requestSignal,
					});
					continue;
				}
				break;
			}
		}
	}
	return openCodexSseTransport(model, requestContext, requestSetup, options, websocketState, transformedBody);
}
async function openCodexWebSocketTransport(
	model: Model<"openai-codex-responses">,
	options: OpenAICodexResponsesOptions | undefined,
	requestContext: CodexRequestContext,
	requestSetup: CodexRequestSetup,
	websocketState: CodexWebSocketSessionState,
	retry: number,
	onSseEvent?: (event: RawSseEvent) => void,
): Promise<{
	eventStream: AsyncGenerator<Record<string, unknown>>;
	requestBodyForState: RequestBody;
	transport: CodexTransport;
	cleanup?: () => Promise<void>;
}> {
	const canAppendBeforeRequest = websocketState.canAppend === true;
	const chainedBody = buildCodexChainedRequestBody(requestContext.transformedBody, websocketState);
	// WebSocket frames cannot carry per-request HTTP headers. Canonical Codex
	// request identity is already in `client_metadata`; connection-scoped
	// compatibility values that can change after the upgrade ride alongside it
	// on every `response.create`.
	const websocketClientMetadata = { ...(chainedBody.client_metadata ?? {}) };
	if (requestContext.responsesLite) {
		websocketClientMetadata[CODEX_WS_RESPONSES_LITE_CLIENT_METADATA_KEY] = "true";
	}
	if (requestContext.turnState.value) {
		websocketClientMetadata[X_CODEX_TURN_STATE_HEADER] = requestContext.turnState.value;
	}
	let websocketRequest = {
		type: "response.create",
		...chainedBody,
		client_metadata: websocketClientMetadata,
	};
	const onPayload = options?.onPayload;
	const replacementWebsocketRequest = onPayload
		? await awaitCodexSetup(
				"WebSocket payload preparation",
				requestSetup.websocketFirstEventTimeoutMs,
				requestSetup.requestSignal,
				async () => onPayload(websocketRequest, model),
			)
		: undefined;
	if (replacementWebsocketRequest !== undefined) {
		websocketRequest = replacementWebsocketRequest as typeof websocketRequest;
	}
	const websocketHeaders = createCodexHeaders(
		requestContext.requestHeaders,
		requestContext.accountId,
		requestContext.apiKey,
		requestContext.codexClientVersion,
		requestContext.transportSessionId,
		"websocket",
		websocketState,
		requestContext.turnState,
		requestContext.responsesLite,
		requestContext.requestMetadata,
	);
	// The upgrade is the one place a websocket carries headers, so the hint states the model of the
	// frame as `onPayload` left it.
	setCodexRoutingHint(websocketHeaders, websocketRequest);
	const requestBodyForState = structuredCloneJSON(requestContext.transformedBody);
	// `onPayload` may rewrite the outgoing frame (e.g. drop `stream_options`);
	// recorded state must reflect what was actually sent — the sequential-cutoff
	// summary decoder keys off it.
	if (websocketRequest.stream_options === undefined) {
		delete requestBodyForState.stream_options;
	} else {
		requestBodyForState.stream_options = websocketRequest.stream_options;
	}
	const websocketRequestJson = JSON.stringify(websocketRequest);
	requestContext.wireBodyJson = websocketRequestJson;
	recordCodexTurnRequestDiagnostics(
		websocketState,
		websocketRequest,
		websocketRequestJson,
		"websocket",
		canAppendBeforeRequest,
	);
	CODEX_DEBUG &&
		logger.debug("[codex] codex websocket request", {
			url: toWebSocketUrl(requestContext.url),
			model: requestContext.transformedBody.model,
			reasoningEffort: requestContext.transformedBody.reasoning?.effort ?? null,
			headers: redactHeaders(websocketHeaders),
			requestType: websocketRequest.type,
			retry,
			retryBudget: CODEX_WEBSOCKET_RETRY_BUDGET,
		});
	const websocketConnection = await getOrCreateCodexWebSocketConnection(
		websocketState,
		requestContext.turnState,
		toWebSocketUrl(requestContext.url),
		websocketHeaders,
		requestSetup.requestSignal,
		requestContext.compactionMetadata,
	);
	const eventStream = websocketConnection.streamRequest(
		websocketRequest,
		websocketRequestJson,
		{
			idleTimeoutMs: requestSetup.websocketIdleTimeoutMs,
			firstEventTimeoutMs: requestSetup.websocketFirstEventTimeoutMs,
		},
		requestSetup.requestSignal,
		onSseEvent,
	);
	const cleanup = async (): Promise<void> => {
		// The session owns the socket. This request's signal cancels only its
		// active reader; a cold iterator must not close another request's socket.
		try {
			await eventStream.return?.(undefined);
		} catch {}
	};
	return {
		eventStream,
		requestBodyForState,
		transport: "websocket",
		cleanup,
	};
}

function getCodexTurnStartedAtUnixMs(context: Context): number {
	for (let i = context.messages.length - 1; i >= 0; i--) {
		const message = context.messages[i];
		if (message?.role === "user" && Number.isFinite(message.timestamp)) {
			return Math.trunc(message.timestamp);
		}
	}
	return Date.now();
}

/**
 * True when the request continues the current turn (everything after the
 * last assistant message is tool results), false when a new user turn starts.
 * Mirrors codex-rs, which scopes `x-codex-turn-state` to a single turn and
 * clears it when the next one begins.
 */
function isCodexWithinTurnContinuation(context: Context): boolean {
	for (let i = context.messages.length - 1; i >= 0; i--) {
		const role = context.messages[i]?.role;
		if (role === "toolResult") continue;
		return role === "assistant";
	}
	return false;
}

async function openCodexSseTransport(
	model: Model<"openai-codex-responses">,
	requestContext: CodexRequestContext,
	requestSetup: CodexRequestSetup,
	options: OpenAICodexResponsesOptions | undefined,
	state: CodexWebSocketSessionState | undefined,
	body = requestContext.transformedBody,
): Promise<{
	eventStream: AsyncGenerator<Record<string, unknown>>;
	requestBodyForState: RequestBody;
	transport: CodexTransport;
	cleanup?: () => Promise<void>;
}> {
	const canAppendBeforeRequest = state?.canAppend === true;
	let wireBody = body;
	let wireJson: string | undefined;
	const prepareBody = async (signal?: AbortSignal): Promise<CodexSseAttempt> => {
		// Serialize once. The hook, when present, gets an isolated parse of
		// exactly those bytes; when no extension handles the event the wire
		// object is the untouched original and the recorded bytes are reused.
		// structuredCloneJSON + stringify measured 82ms on a 32MiB context where
		// serialize-once costs 9ms — paid on every attempt before the first byte.
		const bodyJson = JSON.stringify(body);
		let wireParams = body;
		const onPayload = options?.onPayload;
		if (onPayload) {
			const attemptBody = JSON.parse(bodyJson) as RequestBody;
			const replacementWireBody = await awaitCodexSetup(
				"SSE payload preparation",
				requestSetup.firstEventTimeoutMs,
				signal,
				async () => onPayload(attemptBody, model),
			);
			wireParams =
				replacementWireBody !== undefined && replacementWireBody !== attemptBody
					? (replacementWireBody as RequestBody)
					: attemptBody;
		}
		wireBody = wireParams;
		// Keep the 400 dump honest: record the body actually sent on this attempt.
		wireJson = wireParams === body ? bodyJson : JSON.stringify(wireParams);
		requestContext.wireBodyJson = wireJson;
		return { json: wireJson, body: wireParams };
	};
	// Preserve payload capture for callers that intentionally use an
	// already-aborted signal without issuing a physical request.
	if (requestSetup.requestSignal.aborted) await prepareBody();
	const handle = await openCodexSseEventStream(
		requestContext.url,
		requestContext.requestHeaders,
		requestContext.accountId,
		requestContext.apiKey,
		requestContext.transportSessionId,
		body,
		state,
		requestContext.turnState,
		requestContext.responsesLite,
		requestContext.codexClientVersion,
		requestContext.requestMetadata,
		requestSetup.requestSignal,
		requestSetup.firstEventTimeoutMs,
		requestSetup.firstEventBudget,
		options?.maxRetryDelayMs,
		event => options?.onSseEvent?.(event, model),
		options?.fetch,
		prepareBody,
		requestContext.compactionMetadata,
	);
	if (options?.onResponse) {
		try {
			await awaitCodexSetup("SSE response hook", requestSetup.firstEventTimeoutMs, requestSetup.requestSignal, () =>
				notifyProviderResponse(options, handle.response, model, handle.requestId),
			);
		} catch (error) {
			requestSetup.requestAbortController.abort(error);
			// No iterator has started. Cancel the unread body without letting
			// a stalled transport's cleanup own the terminal outcome.
			void handle.response.body?.cancel(error).catch(() => {});
			throw error;
		}
	}
	// A response means `prepareBody` serialized the attempt that received it.
	recordCodexTurnRequestDiagnostics(state, wireBody, wireJson!, "sse", canAppendBeforeRequest);
	const cleanup = async (): Promise<void> => {
		try {
			if (handle.response.body && !handle.response.body.locked) {
				await handle.response.body.cancel();
			}
		} catch {}
		try {
			await handle.events.return?.(undefined);
		} catch {}
	};
	const originalEvents = handle.events;
	const eventsWithBodyCancel: AsyncGenerator<Record<string, unknown>> = {
		next: originalEvents.next.bind(originalEvents),
		async return(val) {
			try {
				if (handle.response.body && !handle.response.body.locked) {
					await handle.response.body.cancel();
				}
			} catch {}
			return originalEvents.return ? await originalEvents.return(val) : { done: true, value: val };
		},
		throw: originalEvents.throw ? originalEvents.throw.bind(originalEvents) : undefined,
		[Symbol.asyncIterator]() {
			return this;
		},
	} as AsyncGenerator<Record<string, unknown>>;

	return {
		eventStream: requestSetup.wrapCodexSseStream(eventsWithBodyCancel),
		// SSE never records a chain baseline (see `#handleResponseCompleted`), so
		// the wire body is held as sent. A deep copy here cost a full clone of the
		// transcript before the first event was read.
		requestBodyForState: wireBody,
		transport: "sse",
		cleanup,
	};
}

function isJsonWhitespaceOnly(value: string): boolean {
	for (let index = 0; index < value.length; index += 1) {
		const code = value.charCodeAt(index);
		if (code !== 0x09 && code !== 0x0a && code !== 0x0d && code !== 0x20) {
			return false;
		}
	}
	return true;
}

function createOutputBlockForItem(item: CodexEventItem): CodexOutputBlock | null {
	if (item.type === "reasoning") {
		return { type: "thinking", thinking: "" };
	}
	if (item.type === "message") {
		const phase = item.phase === "commentary" || item.phase === "final_answer" ? item.phase : undefined;
		return { type: "text", text: "", textSignature: encodeTextSignatureV1(item.id, phase) };
	}
	if (item.type === "function_call") {
		return {
			type: "toolCall",
			id: encodeResponsesToolCallId(item.call_id, item.id),
			name: item.name,
			arguments: {},
			[kStreamingPartialJson]: item.arguments || "",
		};
	}
	if (item.type === "custom_tool_call") {
		// Wire name flows through unchanged; the agent-loop dispatcher also
		// matches `Tool.customWireName`. Reuse `partialJson` as the
		// accumulation buffer for the raw input string.
		return {
			type: "toolCall",
			id: encodeResponsesToolCallId(item.call_id, item.id),
			name: item.name,
			arguments: { input: item.input ?? "" },
			customWireName: item.name,
			[kStreamingPartialJson]: item.input ?? "",
		};
	}
	return null;
}

function getOutputBlockStartEventType(block: CodexOutputBlock): "thinking_start" | "text_start" | "toolcall_start" {
	if (block.type === "thinking") return "thinking_start";
	if (block.type === "text") return "text_start";
	return "toolcall_start";
}

const CODEX_STALE_PREVIOUS_RESPONSE_CODES: Record<string, true> = {
	// OpenAI-standard code for an expired/missing `previous_response_id` chain.
	previous_response_not_found: true,
	// Proxy-specific: upstream response anchor expired. Same recovery class —
	// retry the turn with full context and no `previous_response_id`.
	codex_previous_response_stale: true,
};

function isCodexStalePreviousResponseError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	if (
		"code" in error &&
		typeof error.code === "string" &&
		Object.hasOwn(CODEX_STALE_PREVIOUS_RESPONSE_CODES, error.code)
	) {
		return true;
	}
	// Message-based fallback for providers/proxies that report the condition
	// without a canonical code. Also covers "unsupported": the backend
	// intermittently rejects the parameter outright with
	// `{"detail":"Unsupported parameter: previous_response_id"}` (no
	// `error.code`); treat it like a stale chain so the turn replays with full
	// context instead of surfacing the 400.
	return (
		/previous[ _]?response/i.test(error.message) &&
		/not[ _]?found|invalid|expired|stale|unsupported/i.test(error.message)
	);
}

const CODEX_APPEND_PRESERVING_REJECTION_CODES: Record<string, true> = {
	rate_limit_exceeded: true,
	turn_rate_limit_exceeded: true,
	slow_down: true,
};

function shouldPreserveCodexWebSocketAppendState(context: CodexStreamFailureContext, error: unknown): boolean {
	if (!(error instanceof CodexProviderStreamError) || !error.code) return false;
	const state = context.requestContext.websocketState;
	return (
		Object.hasOwn(CODEX_APPEND_PRESERVING_REJECTION_CODES, error.code.toLowerCase()) &&
		context.runtime?.transport === "websocket" &&
		state?.canAppend === true &&
		state.lastRequest !== undefined &&
		state.lastResponseId !== undefined &&
		state.lastResponseItems !== undefined
	);
}
async function handleCodexStreamFailure(context: CodexStreamFailureContext, error: unknown): Promise<AssistantMessage> {
	const { output } = context;
	if (context.requestContext.websocketState) {
		if (shouldPreserveCodexWebSocketAppendState(context, error)) {
			context.requestContext.websocketState.connection = undefined;
		} else {
			resetCodexWebSocketChain(context.requestContext.websocketState);
		}
	}
	const result = await AIError.finalize(error, {
		api: context.model.api,
		signal: context.options?.signal,
		rawRequestDump: materializeDumpBody(context.requestContext.rawRequestDump, context.requestContext.wireBodyJson),
	});
	AIError.applyFinalizeResult(output, result);
	output.duration = performance.now() - context.startTime;
	if (context.firstTokenTime) {
		output.ttft = context.firstTokenTime - context.startTime;
	}
	return output;
}

/**
 * Owns one `streamOpenAICodexResponses` call: the request scaffolding
 * (model/output/stream/options/request context) plus the per-attempt
 * {@link CodexStreamRuntime}. Drives the event loop in {@link process}, applies
 * the transport-fallback / retry recovery ladder, and emits the final message
 * in {@link finalize}. The runtime object is mutated in place across retries
 * (event stream and accumulators are swapped/reset), never reassigned.
 */
class CodexStreamProcessor {
	runtime: CodexStreamRuntime;
	model: Model<"openai-codex-responses">;
	output: AssistantMessage;
	stream: AssistantMessageEventStream;
	options: OpenAICodexResponsesOptions | undefined;
	requestSetup: CodexRequestSetup;
	requestContext: CodexRequestContext;
	startTime: number;
	firstTokenTime?: number;
	/**
	 * When the current attempt produced its first token. Starts over on every recovered attempt,
	 * so a replayed turn reports its own first token and never the failed attempt's.
	 */
	#attemptFirstTokenTime: number | undefined;

	constructor(init: {
		runtime: CodexStreamRuntime;
		model: Model<"openai-codex-responses">;
		output: AssistantMessage;
		stream: AssistantMessageEventStream;
		options: OpenAICodexResponsesOptions | undefined;
		requestSetup: CodexRequestSetup;
		requestContext: CodexRequestContext;
		startTime: number;
	}) {
		this.runtime = init.runtime;
		this.model = init.model;
		this.output = init.output;
		this.stream = init.stream;
		this.options = init.options;
		this.requestSetup = init.requestSetup;
		this.requestContext = init.requestContext;
		this.startTime = init.startTime;
	}

	/**
	 * Whether the request actually sent (post-`onPayload`) opted into
	 * sequential-cutoff summary delivery. Atomic `.done` events are preferred;
	 * incremental deltas remain buffered as a compatibility fallback when a
	 * transport emits them instead.
	 */
	get #sequentialCutoffSummaries(): boolean {
		return this.runtime.requestBodyForState.stream_options?.reasoning_summary_delivery === "sequential_cutoff";
	}

	async process(): Promise<CodexStreamCompletion> {
		const { output, stream } = this;
		stream.push({ type: "start", partial: output });
		let sawProgress = false;

		while (true) {
			this.#attemptFirstTokenTime = this.firstTokenTime;
			try {
				for await (const rawEvent of this.runtime.eventStream) {
					if (!sawProgress && isCodexStreamProgressEvent(rawEvent)) {
						sawProgress = true;
						logger.debug("Codex first stream progress", {
							sessionId: this.options?.sessionId,
							requestStartedAt: this.startTime,
							transport: this.runtime.transport,
						});
					}
					this.#handleStreamEvent(rawEvent);
					if (this.runtime.sawTerminalEvent) break;
				}
				if (!this.runtime.sawTerminalEvent) {
					CODEX_DEBUG &&
						logger.debug("[codex] codex stream ended unexpectedly", {
							transport: this.runtime.transport,
							terminalEventSeen: false,
							unexpectedStreamEnd: true,
							sentTurnStateHeader: Boolean(this.requestContext.turnState.value),
							sentModelsEtagHeader: Boolean(this.requestContext.websocketState?.modelsEtag),
						});
					throw new CodexProviderStreamError("Codex stream ended before terminal completion event", {
						retryable: true,
					});
				}
				return { firstTokenTime: this.#attemptFirstTokenTime };
			} catch (error) {
				const recovered = await this.#recoverStreamError(error);
				if (!recovered) {
					throw error;
				}
				stream.push({ type: "start", partial: output });
			}
		}
	}

	#handleStreamEvent(rawEvent: Record<string, unknown>): void {
		const { runtime } = this;
		switch (rawEvent.type) {
			case "response.output_item.added":
				this.#startItem(rawEvent);
				return;
			case "response.reasoning_summary_part.added":
				this.#addSummaryPart(rawEvent);
				return;
			case "response.reasoning_summary_text.delta":
				this.#applySummaryTextDelta(rawEvent);
				return;
			case "response.reasoning_summary_text.done":
				this.#applySummaryTextDone(rawEvent);
				return;
			case "response.reasoning_text.delta":
				this.#applyReasoningTextDelta(rawEvent);
				return;
			case "response.reasoning_summary_part.done":
				this.#finishSummaryPart(rawEvent);
				return;
			case "response.content_part.added":
				if (runtime.currentItem?.type === "message") {
					appendMessageContentPart(
						runtime.currentItem,
						(rawEvent as { part?: ResponseOutputMessage["content"][number] }).part,
					);
				}
				return;
			case "response.output_text.delta":
				this.#applyMessageTextDelta(rawEvent, "output_text");
				return;
			case "response.refusal.delta":
				this.#applyMessageTextDelta(rawEvent, "refusal");
				return;
			case "response.function_call_arguments.delta":
				this.#interruptDegenerateToolCall(
					runtime.handleToolCallArgumentsDelta(
						rawEvent,
						this.stream,
						this.output,
						resolveResponsesToolCallDeltaShape(this.model),
					),
				);
				return;
			case "response.custom_tool_call_input.delta":
				this.#interruptDegenerateToolCall(
					runtime.handleCustomToolCallInputDelta(rawEvent, this.stream, this.output),
				);
				return;
			case "response.function_call_arguments.done":
				runtime.whitespaceToolCallArgumentsDelta = undefined;
				runtime.handleToolCallArgumentsDone(rawEvent);
				return;
			case "response.custom_tool_call_input.done":
				runtime.whitespaceToolCallArgumentsDelta = undefined;
				runtime.handleCustomToolCallInputDone(rawEvent);
				return;
			case "response.output_item.done":
				runtime.whitespaceToolCallArgumentsDelta = undefined;
				this.#handleOutputItemDone(rawEvent);
				return;
			case "response.created":
				return;
			case "response.completed":
			case "response.done":
			case "response.incomplete":
				this.#handleResponseCompleted(rawEvent);
				return;
			case "response.metadata":
				// The WebSocket transport has no per-response HTTP headers; codex-rs
				// mirrors them into this event's `headers` and reads
				// `x-codex-turn-state` from there (ResponsesStreamEvent::turn_state).
				// Pick up the refresh so same-turn follow-ups echo the latest turn
				// state on either transport.
				updateCodexSessionMetadataFromHeaders(
					this.requestContext.turnState,
					this.requestContext.websocketState,
					toCodexHeaders(rawEvent.headers),
				);
				this.#reportModerationMetadata(rawEvent);
				return;
			case "error":
			case "response.failed":
				throw createCodexProviderStreamError(rawEvent);
		}
	}

	/** Opens a block for a new output item and indexes the item by every stable key the wire gives. */
	#startItem(rawEvent: Record<string, unknown>): void {
		const { runtime, output } = this;
		runtime.whitespaceToolCallArgumentsDelta = undefined;
		this.#attemptFirstTokenTime ??= performance.now();
		const item = rawEvent.item as CodexEventItem;
		const block = createOutputBlockForItem(item);
		runtime.currentItem = item;
		runtime.currentBlock = block;
		let contentIndex = -1;
		if (block) {
			output.content.push(block);
			contentIndex = output.content.length - 1;
		}
		// `item.id` is the best key; `output_index` preserves idless function/custom tool calls and
		// keeps their final args authoritative when only `output_item.done` carries the full payload.
		const itemId = typeof (item as { id?: string }).id === "string" ? (item as { id: string }).id : undefined;
		const outputIndex = wireInteger(rawEvent.output_index);
		const entry: CodexOpenItem = { item, block, contentIndex, itemId, outputIndex };
		runtime.currentEntry = entry;
		if (itemId) runtime.openItems.set(itemId, entry);
		if (outputIndex !== undefined) runtime.openItemsByOutputIndex.set(outputIndex, entry);
		if (block) this.stream.push({ type: getOutputBlockStartEventType(block), contentIndex, partial: output });
	}

	#addSummaryPart(rawEvent: Record<string, unknown>): void {
		if (this.#sequentialCutoffSummaries) return;
		const item = this.runtime.currentItem;
		if (item?.type === "reasoning") {
			appendReasoningSummaryPart(item, (rawEvent as { part: ResponseReasoningItem["summary"][number] }).part);
		}
	}

	#applySummaryTextDelta(rawEvent: Record<string, unknown>): void {
		const entry = this.runtime.openItemForEvent(rawEvent);
		const delta = typeof rawEvent.delta === "string" ? rawEvent.delta : "";
		if (this.#sequentialCutoffSummaries) {
			// Some Codex transports still emit incremental summary deltas after opting into
			// sequential-cutoff delivery. Buffer them until output_item.done so atomic `.done` events
			// can supersede them without duplicate UI output.
			this.runtime.queueSummaryDelta(entry, delta);
			return;
		}
		if (entry?.item.type === "reasoning" && entry.block?.type === "thinking") {
			appendReasoningSummaryTextDelta(entry.item, entry.block, delta, this.stream, this.output, entry.contentIndex);
		}
	}

	#applySummaryTextDone(rawEvent: Record<string, unknown>): void {
		// Outside the cutoff contract the text already streamed via `.delta`.
		if (!this.#sequentialCutoffSummaries) return;
		const entry = this.runtime.openItemForEvent(rawEvent);
		if (entry?.item.type !== "reasoning" || entry.block?.type !== "thinking") return;
		this.runtime.takeSummaryDeltas(entry);
		this.#attemptFirstTokenTime ??= performance.now();
		applyReasoningSummaryDone(
			this.runtime.cutoffSummaries,
			entry.block,
			typeof rawEvent.text === "string" ? rawEvent.text : "",
			wireInteger(rawEvent.summary_index) ?? 0,
			this.stream,
			this.output,
			entry.contentIndex,
		);
	}

	#applyReasoningTextDelta(rawEvent: Record<string, unknown>): void {
		const entry = this.runtime.openItemForEvent(rawEvent);
		if (entry?.item.type !== "reasoning" || entry.block?.type !== "thinking") return;
		const delta = typeof rawEvent.delta === "string" ? rawEvent.delta : "";
		entry.block.thinking += delta;
		this.stream.push({ type: "thinking_delta", contentIndex: entry.contentIndex, delta, partial: this.output });
	}

	#finishSummaryPart(rawEvent: Record<string, unknown>): void {
		const entry = this.runtime.openItemForEvent(rawEvent);
		if (this.#sequentialCutoffSummaries) {
			if (entry && this.runtime.pendingSummaryDeltas.has(entry)) this.runtime.queueSummaryDelta(entry, "\n\n");
			return;
		}
		if (entry?.item.type === "reasoning" && entry.block?.type === "thinking") {
			appendReasoningSummaryPartDone(entry.item, entry.block, this.stream, this.output, entry.contentIndex);
		}
	}

	#applyMessageTextDelta(rawEvent: Record<string, unknown>, part: "output_text" | "refusal"): void {
		const { currentItem, currentBlock } = this.runtime;
		if (currentItem?.type !== "message" || currentBlock?.type !== "text") return;
		appendMessageTextDelta(
			currentItem,
			currentBlock,
			(rawEvent as { delta?: string }).delta || "",
			this.stream,
			this.output,
			this.output.content.length - 1,
			part,
		);
	}

	/** Ends the turn on a tool call whose arguments stream nothing but whitespace. */
	#interruptDegenerateToolCall(interruption: CodexWhitespaceToolCallArgumentsDeltaInterruption | undefined): void {
		if (!interruption) return;
		this.runtime.websocketState?.connection?.close("degenerate-tool-call");
		throw new CodexWhitespaceToolCallLoopError(interruption.message);
	}

	#reportModerationMetadata(rawEvent: Record<string, unknown>): void {
		updateCodexSessionMetadataFromHeaders(
			this.requestContext.turnState,
			this.requestContext.websocketState,
			toCodexHeaders(rawEvent.headers),
		);
		const moderation = asRecord(rawEvent.metadata)?.[CODEX_MODERATION_METADATA_KEY];
		if (moderation === undefined) return;
		try {
			this.options?.onModerationMetadata?.(moderation);
		} catch {
			// Diagnostic observer: failures must not disturb the stream.
		}
	}

	#flushSummaryDeltas(entry: CodexOpenItem | null): void {
		if (entry?.block?.type !== "thinking") return;
		for (const delta of this.runtime.takeSummaryDeltas(entry)) {
			entry.block.thinking += delta;
			this.stream.push({
				type: "thinking_delta",
				contentIndex: entry.contentIndex,
				delta,
				partial: this.output,
			});
		}
	}
	#handleOutputItemDone(rawEvent: Record<string, unknown>): void {
		const { runtime, output, stream } = this;
		const rawItem = rawEvent.item;
		if (!rawItem || typeof rawItem !== "object") return;
		const item = structuredCloneJSON(rawItem) as CodexEventItem;
		if (item.type === "image_generation_call" && item.result) item.status = "completed";
		runtime.nativeOutputItems.push(item as unknown as Record<string, unknown>);

		// Match the finalization to the OPEN ITEM that started this block, not the
		// singleton current — interleaved items can finish out of order, so the
		// most-recently-added block may belong to a sibling (#2619). Some Codex
		// function/custom tool items omit `id`; in that case `output_index` still
		// routes `output_item.done` to the block that received `output_item.added`.
		const itemId = "id" in item && typeof item.id === "string" ? item.id : "";
		const entry = (itemId ? runtime.openItems.get(itemId) : null) ?? runtime.openItemForEvent(rawEvent);
		const block = entry?.block ?? null;
		const contentIndex = entry?.contentIndex ?? output.content.length - 1;

		if (item.type === "image_generation_call" && item.result) {
			appendResponsesImageResult(output, stream, item.result);
			runtime.closeOpenItem(entry);
			return;
		}

		if (item.type === "reasoning" && block?.type === "thinking") {
			this.#flushSummaryDeltas(entry);
			block.thinking = finalizeReasoningThinking(
				item,
				block.thinking,
				this.#sequentialCutoffSummaries ? this.runtime.cutoffSummaries : undefined,
			);
			block.thinkingSignature = JSON.stringify(item);
			stream.push({
				type: "thinking_end",
				contentIndex,
				content: block.thinking,
				partial: output,
			});
			runtime.closeOpenItem(entry);
			return;
		}

		if (item.type === "message" && block?.type === "text") {
			block.text = finalizeMessageText(item, block.text);
			const phase = item.phase === "commentary" || item.phase === "final_answer" ? item.phase : undefined;
			block.textSignature = encodeTextSignatureV1(item.id, phase);
			stream.push({
				type: "text_end",
				contentIndex,
				content: block.text,
				partial: output,
			});
			runtime.closeOpenItem(entry);
			return;
		}

		if (item.type === "function_call") {
			const toolCall: ToolCall = {
				type: "toolCall",
				id: encodeResponsesToolCallId(item.call_id, item.id),
				name: item.name,
				arguments: parseStreamingJson(item.arguments || "{}"),
			};
			if (block?.type === "toolCall") {
				// Persist the authoritative final args on the stored block; the throttled
				// delta parser may have left block.arguments stale (often `{}`).
				block.arguments = toolCall.arguments;
				clearStreamingPartialJson(block);
			}
			// Detach so a late/duplicate arguments.delta cannot append to the
			// finished block or trip the whitespace-loop guard against it.
			runtime.closeOpenItem(entry);
			runtime.canSafelyReplayWebsocketOverSse = false;
			stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: output });
			return;
		}

		if (item.type === "custom_tool_call") {
			const partial = block?.type === "toolCall" ? block[kStreamingPartialJson] : undefined;
			const rawInput = partial && partial.length > 0 ? partial : (item.input ?? "");
			const toolCall: ToolCall = {
				type: "toolCall",
				id: encodeResponsesToolCallId(item.call_id, item.id),
				name: item.name,
				arguments: { input: rawInput },
				customWireName: item.name,
			};
			if (block?.type === "toolCall") {
				block.arguments = { input: rawInput };
				clearStreamingPartialJson(block);
			}
			runtime.closeOpenItem(entry);
			runtime.canSafelyReplayWebsocketOverSse = false;
			stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: output });
			return;
		}
	}

	#handleResponseCompleted(rawEvent: Record<string, unknown>): void {
		const { runtime, model, output } = this;
		runtime.sawTerminalEvent = true;
		const rawResponse = rawEvent.response;
		const response = rawResponse && typeof rawResponse === "object" ? rawResponse : undefined;
		const responseId = response && "id" in response && typeof response.id === "string" ? response.id : undefined;
		const usage = response && "usage" in response ? parseCodexResponseUsage(response.usage) : undefined;
		const serviceTier =
			response && "service_tier" in response ? parseCodexServiceTier(response.service_tier) : undefined;
		const status = response && "status" in response ? parseCodexResponseStatus(response.status) : undefined;
		const endTurn = response && "end_turn" in response ? response.end_turn : undefined;

		populateResponsesUsageFromResponse(output, usage);
		output.usage.transport = runtime.transport === "websocket" ? "websocket" : "http";
		const reportedModel =
			response && "model" in response && typeof response.model === "string" ? response.model : null;
		if ($flag("VEYYON_CODEX_DIAGNOSTICS")) {
			process.stderr.write(
				`${JSON.stringify({
					event: "codex.response",
					transport: runtime.transport,
					model: reportedModel,
					status: status ?? null,
				})}\n`,
			);
		}
		output.usage.model = reportedModel ?? output.model;
		recordCodexTurnUsageDiagnostics(runtime.websocketState, usage, output.usage);
		if (responseId) {
			output.responseId = responseId;
		}

		const state = runtime.websocketState;
		if (state) {
			if (runtime.transport !== "websocket") {
				// SSE turns never chain (previous_response_id is websocket-only on this
				// endpoint); a completed SSE turn also invalidates any websocket append
				// baseline, which no longer matches the transcript.
				resetCodexWebSocketAppendState(state);
			} else {
				// `requestBodyForState` is the private copy the websocket transport
				// took for this attempt and nothing mutates it; a retry replaces it
				// with a fresh one. Adopting it saves a second full clone per turn.
				state.lastRequest = runtime.requestBodyForState;
				const replayableResponseItems = sanitizeOpenAIResponsesAssistantHistoryItemsForReplay(
					structuredCloneJSON(runtime.nativeOutputItems),
				);
				if (responseId && replayableResponseItems) {
					state.lastResponseId = responseId;
					state.lastResponseItems = replayableResponseItems;
					state.canAppend = rawEvent.type === "response.done" || rawEvent.type === "response.completed";
				} else {
					// Without both a response id and replayable output, the append baseline cannot be trusted.
					state.canAppend = false;
				}
			}
		}

		finalizePendingResponsesToolCalls(output);

		calculateCost(model, output.usage);
		applyCodexServiceTierPricing(model, output.usage, serviceTier, runtime.requestBodyForState.service_tier);
		output.stopReason = mapOpenAIResponsesStopReason(status);
		promoteResponsesToolUseStopReason(output, endTurn === true ? true : endTurn === false ? false : undefined);
	}

	async #recoverStreamError(error: unknown): Promise<boolean> {
		if (await this.#tryRecoverWhitespaceToolCallLoop(error)) {
			return true;
		}
		if (await this.#tryReconnectWebSocketOnConnectionLimit(error)) {
			return true;
		}
		if (await this.#tryRecoverPreviousResponseNotFound(error)) {
			return true;
		}
		if (await this.#tryReplayWebsocketFailureOverSse(error)) {
			return true;
		}
		if (await this.#tryRetryProviderError(error)) {
			return true;
		}
		return false;
	}

	/**
	 * Recover from the degenerate whitespace-only tool-call argument loop
	 * ({@link CodexWhitespaceToolCallLoopError}). The interrupted function call has
	 * no usable arguments, so drop the partial turn and replay the request from
	 * scratch — bounded by {@link CODEX_WHITESPACE_LOOP_RETRY_LIMIT}. Sampling
	 * nondeterminism usually breaks the loop on a fresh attempt; once the budget is
	 * exhausted the original error is surfaced (now without the junk tool call
	 * polluting the message). Replay is refused once any visible content was already
	 * delivered to the consumer — a finished tool call (`canSafelyReplayWebsocketOverSse`),
	 * or any streamed text/commentary block still in `output.content` after the degenerate
	 * tool call is dropped — because replaying re-emits already-streamed deltas.
	 */
	async #tryRecoverWhitespaceToolCallLoop(error: unknown): Promise<boolean> {
		if (!(error instanceof CodexWhitespaceToolCallLoopError)) {
			return false;
		}
		// Drop the half-built degenerate tool call whether or not we retry, so it
		// never reaches the caller's message.
		this.#dropTrailingDegenerateToolCall();
		if (
			this.runtime.whitespaceLoopRetries >= CODEX_WHITESPACE_LOOP_RETRY_LIMIT ||
			!this.runtime.canSafelyReplayWebsocketOverSse ||
			this.output.content.some(block => block.type !== "thinking") ||
			this.options?.signal?.aborted
		) {
			return false;
		}

		this.runtime.whitespaceLoopRetries += 1;
		const websocketState = this.requestContext.websocketState;
		if (websocketState) {
			resetCodexWebSocketChain(websocketState);
		}

		CODEX_DEBUG &&
			logger.debug("[codex] retrying codex turn after whitespace-only tool-call argument loop", {
				retry: this.runtime.whitespaceLoopRetries,
				retryBudget: CODEX_WHITESPACE_LOOP_RETRY_LIMIT,
				transport: this.runtime.transport,
			});

		this.#restartTurn();
		this.runtime.whitespaceToolCallArgumentsDelta = undefined;
		return this.#reopenAfterDelay(
			CODEX_WHITESPACE_LOOP_RETRY_DELAY_MS * this.runtime.whitespaceLoopRetries,
			websocketState,
		);
	}

	/**
	 * Pop the half-built degenerate tool-call block (the one whose arguments were
	 * nothing but whitespace) off the output accumulator so it never surfaces in the
	 * caller's message. Any legitimate content produced before it is preserved.
	 */
	#dropTrailingDegenerateToolCall(): void {
		const { runtime, output } = this;
		const block = runtime.currentBlock;
		if (block && block.type === "toolCall" && output.content[output.content.length - 1] === block) {
			output.content.pop();
		}
		runtime.closeOpenItem(runtime.currentEntry);
	}

	/**
	 * Handles `websocket_connection_limit_reached` errors by closing the stale connection
	 * and opening a fresh websocket. If content has already been emitted to the caller,
	 * falls back to SSE replay (same as other WS failures) since we cannot safely
	 * continue a partial response on a new connection. If a tool call was already
	 * delivered (`canSafelyReplayWebsocketOverSse` is false), the error surfaces
	 * instead — replaying would re-emit the same tool calls.
	 */
	async #tryReconnectWebSocketOnConnectionLimit(error: unknown): Promise<boolean> {
		if (!(error instanceof CodexProviderStreamError) || error.code !== "websocket_connection_limit_reached") {
			return false;
		}
		const websocketState = this.requestContext.websocketState;
		if (!websocketState || this.runtime.transport !== "websocket" || this.options?.signal?.aborted) {
			return false;
		}

		// Close the stale connection so getOrCreateCodexWebSocketConnection creates a fresh one.
		websocketState.connection?.close("connection_limit");
		websocketState.connection = undefined;
		resetCodexWebSocketAppendState(websocketState);

		if (this.output.content.length > 0 && !this.runtime.canSafelyReplayWebsocketOverSse) {
			// A toolcall_end already reached the consumer; a full replay would emit
			// the same tool calls a second time. Let the error surface instead.
			return false;
		}

		CODEX_DEBUG &&
			logger.debug("[codex] codex websocket connection limit reached, reconnecting", {
				hadContent: this.output.content.length > 0,
				retry: this.runtime.websocketStreamRetries,
			});

		if (this.output.content.length > 0) {
			// Content already emitted to the caller — cannot safely continue on a new WS.
			// Reset and replay the full request over SSE.
			this.runtime.resetAccumulators();
			resetOutputState(this.model, this.output);
			this.firstTokenTime = undefined;
			recordCodexWebSocketFailure(websocketState, true, { cause: "connection-limit-after-partial-output" });
			await this.#reopenSseStream(websocketState);
			return true;
		}

		// No content emitted yet — clear accumulator state from the failed attempt
		// (blockless native items can exist even with empty content) and reconnect
		// over websocket, bounded by the shared retry budget: an account-scoped
		// limit can reject every fresh connection, and an unbounded loop would
		// hammer the endpoint with zero backoff.
		this.runtime.resetAccumulators();
		this.firstTokenTime = undefined;
		if (this.runtime.websocketStreamRetries >= CODEX_WEBSOCKET_RETRY_BUDGET) {
			recordCodexWebSocketFailure(websocketState, true, { cause: "connection-limit-retry-budget-exhausted" });
			await this.#reopenSseStream(websocketState);
			return true;
		}
		this.runtime.websocketStreamRetries += 1;
		await scheduler.wait(CODEX_WEBSOCKET_RETRY_DELAY_MS * Math.max(1, this.runtime.websocketStreamRetries), {
			signal: this.requestSetup.requestSignal,
		});
		await this.#reopenWebSocketStream(websocketState);
		return true;
	}

	async #tryRecoverPreviousResponseNotFound(error: unknown): Promise<boolean> {
		const websocketState = this.requestContext.websocketState;
		if (
			!isCodexStalePreviousResponseError(error) ||
			!websocketState ||
			this.output.content.length > 0 ||
			this.options?.signal?.aborted ||
			this.runtime.providerRetryAttempt >= CODEX_MAX_RETRIES
		) {
			return false;
		}
		if (this.runtime.transport !== "websocket") {
			// SSE never sends previous_response_id; let other recovery handle it.
			return false;
		}

		this.runtime.providerRetryAttempt += 1;
		resetCodexWebSocketChain(websocketState);
		this.#restartTurn();

		CODEX_DEBUG &&
			logger.debug("[codex] codex previous_response_id expired; retrying with full context", {
				retry: this.runtime.providerRetryAttempt,
			});
		await this.#reopenWebSocketStream(websocketState);
		return true;
	}

	async #tryReplayWebsocketFailureOverSse(error: unknown): Promise<boolean> {
		const websocketState = this.requestContext.websocketState;
		const canReplay =
			this.runtime.transport === "websocket" &&
			websocketState &&
			isCodexWebSocketRetryableStreamError(error) &&
			this.runtime.canSafelyReplayWebsocketOverSse &&
			!this.runtime.sawTerminalEvent &&
			!this.options?.signal?.aborted;
		if (!canReplay) return false;
		if (this.#hasCommittedOutput()) return false;

		const state = websocketState;
		const streamError = error instanceof Error ? error : new Error(String(error));
		const fatalWebSocketMessage = streamError.message.toLowerCase();
		const isFatal = CODEX_WEBSOCKET_FATAL_PATTERNS.some(pattern =>
			fatalWebSocketMessage.includes(pattern.toLowerCase()),
		);
		// A stall is the socket's own watchdog firing: the server took the request
		// and then sent no progress for the whole idle (or first-event) window. A
		// dead socket is worth a fresh one; a server that accepted the request and
		// went silent is not made to answer by re-sending the same context, and
		// each re-send costs the full window again. So a stall rides the same
		// two-attempt ladder the pre-response budget states: the attempt that
		// stalled and one retry, after which the turn moves to SSE. Measured
		// 2026-09-09: five stalled websocket retries at the default idle window
		// held one compaction summary for thirty minutes per attempt.
		const isStall = isCodexWebSocketStallError(streamError);
		const stallLadderExhausted = isStall && this.runtime.websocketStallRetries >= PRE_RESPONSE_STALL_ATTEMPTS - 1;
		const activateFallback =
			isFatal || stallLadderExhausted || this.runtime.websocketStreamRetries >= CODEX_WEBSOCKET_RETRY_BUDGET;
		recordCodexWebSocketFailure(state, activateFallback, {
			cause: isFatal
				? "fatal-stream-error"
				: stallLadderExhausted
					? "stall-ladder-exhausted"
					: "stream-retry-budget-exhausted",
			error: streamError.message,
		});
		CODEX_DEBUG &&
			logger.debug("[codex] codex websocket stream fallback", {
				error: streamError.message,
				retry: this.runtime.websocketStreamRetries,
				retryBudget: CODEX_WEBSOCKET_RETRY_BUDGET,
				activated: activateFallback,
				fatal: isFatal,
			});

		if (!activateFallback) {
			this.#closeOpenBlocksForReplay();
			this.runtime.websocketStreamRetries += 1;
			if (isStall) this.runtime.websocketStallRetries += 1;
			this.runtime.resetAccumulators();
			this.runtime.sawTerminalEvent = false;
			resetOutputState(this.model, this.output);
			this.firstTokenTime = undefined;
			await scheduler.wait(CODEX_WEBSOCKET_RETRY_DELAY_MS * Math.max(1, this.runtime.websocketStreamRetries), {
				signal: this.requestSetup.requestSignal,
			});
			await this.#reopenWebSocketStream(state);
			return true;
		}

		this.#closeOpenBlocksForReplay();
		this.runtime.resetAccumulators();
		resetOutputState(this.model, this.output);
		this.firstTokenTime = undefined;

		await this.#reopenSseStream(state);
		return true;
	}

	/**
	 * Emit balancing `*_end` events for every block that opened (pushed a
	 * `*_start`) but never committed visible content, so a retry that resets
	 * `output` and replays cannot leave the consumer with an orphaned
	 * `text_start`/`thinking_start` from the abandoned attempt. Only reachable
	 * blocks are empty text/reasoning ones — a committed tool/text block blocks
	 * the retry upstream.
	 */
	#closeOpenBlocksForReplay(): void {
		const { runtime, output, stream } = this;
		const open = new Set<CodexOpenItem>(runtime.openItems.values());
		for (const entry of runtime.openItemsByOutputIndex.values()) open.add(entry);
		if (runtime.currentEntry) open.add(runtime.currentEntry);
		for (const entry of open) {
			const block = entry.block;
			if (block?.type === "thinking") {
				stream.push({
					type: "thinking_end",
					contentIndex: entry.contentIndex,
					content: block.thinking,
					partial: output,
				});
			} else if (block?.type === "text") {
				stream.push({ type: "text_end", contentIndex: entry.contentIndex, content: block.text, partial: output });
			}
		}
	}

	#hasCommittedOutput(): boolean {
		return (
			hasVisibleAssistantContent(this.output) ||
			this.output.content.some(
				block =>
					(block.type === "text" && block.text.length > 0) ||
					(block.type === "thinking" && block.thinking.length > 0),
			)
		);
	}

	async #tryRetryProviderError(error: unknown): Promise<boolean> {
		// A stall that has already used the turn's declared first-event budget is
		// not retried: nothing streamed, the endpoint said nothing, and another
		// attempt can only push the caller further past the number it declared.
		const stallOutlivedBudget = isPreResponseStall(error) && this.requestSetup.firstEventBudget.spent();
		if (
			!(error instanceof CodexProviderStreamError && error.retryable) ||
			this.#hasCommittedOutput() ||
			!this.runtime.canSafelyReplayWebsocketOverSse ||
			this.runtime.providerRetryAttempt >= CODEX_MAX_RETRIES ||
			stallOutlivedBudget ||
			this.options?.signal?.aborted
		) {
			return false;
		}

		// A leading `output_item.added` already pushed a `*_start` for the (empty)
		// open block; balance it with the matching end before the reset+replay so
		// consumers never see an orphaned start from the abandoned attempt.
		this.#closeOpenBlocksForReplay();

		this.runtime.providerRetryAttempt += 1;
		const websocketState = this.requestContext.websocketState;
		if (websocketState) {
			resetCodexWebSocketChain(websocketState);
		}

		CODEX_DEBUG &&
			logger.debug("[codex] retrying codex provider stream error", {
				error: errorMessage(error),
				retry: this.runtime.providerRetryAttempt,
				retryBudget: CODEX_MAX_RETRIES,
				transport: this.runtime.transport,
			});

		this.#restartTurn();
		return this.#reopenAfterDelay(CODEX_RETRY_DELAY_MS * this.runtime.providerRetryAttempt, websocketState);
	}

	/** Clears every accumulator of the failed attempt so the replayed request starts from an empty message. */
	#restartTurn(): void {
		this.runtime.resetAccumulators();
		this.runtime.sawTerminalEvent = false;
		resetOutputState(this.model, this.output);
		this.firstTokenTime = undefined;
	}

	/** Waits `delayMs`, then replays over the websocket when that is the live transport and over SSE otherwise. */
	async #reopenAfterDelay(delayMs: number, websocketState: CodexWebSocketSessionState | undefined): Promise<true> {
		await scheduler.wait(delayMs, { signal: this.requestSetup.requestSignal });
		if (this.runtime.transport === "websocket" && websocketState) {
			await this.#reopenWebSocketStream(websocketState);
		} else {
			await this.#reopenSseStream(websocketState);
		}
		return true;
	}

	async #reopenWebSocketStream(state: CodexWebSocketSessionState): Promise<void> {
		try {
			const next = await openCodexWebSocketTransport(
				this.model,
				this.options,
				this.requestContext,
				this.requestSetup,
				state,
				this.runtime.websocketStreamRetries,
				this.options ? event => this.options?.onSseEvent?.(event, this.model) : undefined,
			);
			this.runtime.eventStream = next.eventStream;
			this.runtime.requestBodyForState = next.requestBodyForState;
			this.runtime.transport = next.transport;
			state.lastTransport = next.transport;
		} catch (error) {
			if (!(error instanceof CodexWebSocketTransportError)) throw error;
			// Reopen failed at the websocket layer (handshake refused, connect timeout, etc.).
			// Activate fallback so subsequent turns use SSE, and replay this turn over SSE
			// instead of surfacing a raw transport error to the caller.
			recordCodexWebSocketFailure(state, true, { cause: "reopen-failed", error: error.message });
			CODEX_DEBUG &&
				logger.debug("[codex] codex websocket reopen failed, falling back to SSE", {
					error: error.message,
					retry: this.runtime.websocketStreamRetries,
				});
			await this.#reopenSseStream(state);
		}
	}

	async #reopenSseStream(state: CodexWebSocketSessionState | undefined): Promise<void> {
		const next = await openCodexSseTransport(this.model, this.requestContext, this.requestSetup, this.options, state);
		this.runtime.eventStream = next.eventStream;
		this.runtime.requestBodyForState = next.requestBodyForState;
		this.runtime.transport = next.transport;
		if (state) {
			state.lastTransport = next.transport;
		}
	}

	finalize(completion: CodexStreamCompletion): AssistantMessage {
		const { output } = this;
		if (this.options?.signal?.aborted) {
			throw new AIError.RequestAbortError();
		}
		if (!this.runtime.sawTerminalEvent) {
			if (this.requestContext.websocketState) {
				resetCodexWebSocketChain(this.requestContext.websocketState);
			}
			CODEX_DEBUG &&
				logger.debug("[codex] codex stream ended unexpectedly", {
					transport: this.runtime.transport,
					terminalEventSeen: this.runtime.sawTerminalEvent,
					unexpectedStreamEnd: true,
					sentTurnStateHeader: Boolean(this.requestContext.turnState.value),
					sentModelsEtagHeader: Boolean(this.requestContext.websocketState?.modelsEtag),
				});
			throw new CodexProviderStreamError("Codex stream ended before terminal completion event", {
				retryable: false,
			});
		}
		if (output.stopReason === "aborted" || output.stopReason === "error") {
			throw new CodexProviderStreamError("Codex response failed", { retryable: false });
		}

		output.providerPayload = createOpenAIResponsesHistoryPayload(this.model.provider, this.runtime.nativeOutputItems);
		output.duration = performance.now() - this.startTime;
		if (completion.firstTokenTime) {
			output.ttft = completion.firstTokenTime - this.startTime;
		}
		return output;
	}
}

const streamOpenAICodexResponsesOnce = (
	model: Model<"openai-codex-responses">,
	context: Context,
	options?: OpenAICodexResponsesOptions,
): AssistantMessageEventStream => {
	const stream = new AssistantMessageEventStream();

	(async () => {
		const startTime = performance.now();
		const output: AssistantMessage = createInitialResponsesAssistantMessage(
			"openai-codex-responses" as Api,
			model.provider,
			model.id,
		);
		const requestSetup = createRequestSetup(options);
		let processingContext: CodexStreamProcessor | undefined;
		const cacheEnforcement: CacheEnforcement = resolveCacheEnforcement(options?.cacheEnforcement);
		const cacheTracker: CacheTrackerState | undefined =
			cacheEnforcement === "off"
				? undefined
				: getCodexProviderSessionState(options?.providerSessionState)?.cacheTracker;
		const cacheKey = normalizeOpenAIPromptCacheKey(options?.promptCacheKey ?? options?.sessionId);
		let cacheTracked: CacheTrackedRequest | undefined;
		let requestContext: CodexRequestContext | undefined;

		try {
			requestContext = await buildCodexRequestContext(model, context, options);
			// Anchors are read off the SERIALIZED body, not off the options, for the
			// same reason the Anthropic path counts markers after placement: an intent
			// to cache that never reached the wire is exactly the defect class this
			// module exists to catch. On this surface the only anchor is
			// `prompt_cache_key`; Codex rejects `prompt_cache_breakpoint` outright
			// (see `resolveOpenAIPromptCachePolicy`), so one key means one anchor.
			//
			// The latched failure from a previous turn is raised here, after the body
			// is built but before the request is opened, so nothing is paid for twice.
			if (cacheTracker) {
				const pending = takePendingCacheFailure(cacheTracker, cacheKey);
				if (pending) throw new CacheRejectedError(pending, model.provider, model.id);
				cacheTracked = beginCacheTrackedRequest(cacheTracker, {
					anchors: typeof requestContext.transformedBody.prompt_cache_key === "string" ? 1 : 0,
					retention: resolveCacheRetention(options?.cacheRetention),
					// The Responses family reports `cached_tokens` and nothing about
					// writes, so a cold first turn is indistinguishable from an ignored
					// key unless this identity has read before.
					reportsCacheWrites: false,
					...(cacheKey === undefined ? {} : { cacheKey }),
				});
			}
			const initialTransport = await openInitialCodexEventStream(model, options, requestSetup, requestContext);
			logger.debug("Codex stream opened", {
				sessionId: options?.sessionId,
				requestStartedAt: startTime,
				transport: initialTransport.transport,
				firstEventTimeoutMs:
					initialTransport.transport === "sse"
						? requestSetup.firstEventTimeoutMs
						: requestSetup.websocketFirstEventTimeoutMs,
			});
			const runtime = new CodexStreamRuntime({
				...initialTransport,
				websocketState: requestContext.websocketState,
			});
			if (requestContext.websocketState) {
				requestContext.websocketState.lastTransport = initialTransport.transport;
			}
			processingContext = new CodexStreamProcessor({
				runtime,
				model,
				output,
				stream,
				options,
				requestSetup,
				requestContext,
				startTime,
			});

			const completion = await processingContext.process();
			processingContext.firstTokenTime = completion.firstTokenTime;
			const message = processingContext.finalize(completion);
			// Judged only on a completed, finalized turn: `finalize` is where usage
			// becomes final, and judging a truncated stream would report a cache
			// defect for a dropped connection.
			if (cacheTracker && cacheTracked) {
				const { verdict, decision } = recordCacheOutcome(
					cacheTracker,
					cacheTracked,
					message.usage,
					cacheEnforcement,
				);
				if (decision.report) {
					logger.warn(`${model.provider}: ${describeCacheVerdict(verdict)}`, {
						model: model.id,
						provider: model.provider,
						verdict: verdict.kind,
						anchors: cacheTracked.expectation.anchors,
						willFailNextRequest: decision.failNext,
					});
				}
			}
			logger.debug("Codex stream settled", {
				sessionId: options?.sessionId,
				requestStartedAt: startTime,
				outcome: message.stopReason,
			});
			stream.push({ type: "done", reason: message.stopReason as "stop" | "length" | "toolUse", message });
			stream.end();
		} catch (error) {
			logger.debug("Codex stream failed", {
				sessionId: options?.sessionId,
				requestStartedAt: startTime,
				stage: requestContext === undefined ? "context" : processingContext ? "stream" : "setup",
			});
			const failureContext =
				processingContext ??
				({
					model,
					output,
					options,
					requestContext: requestContext ?? {
						apiKey: "",
						accountId: "",
						baseUrl: model.baseUrl || CODEX_BASE_URL,
						url: "",
						requestHeaders: {},
						codexClientVersion: getCodexClientVersion(),
						turnState: {},
						responsesLite: options?.responsesLite === true,
						transformedBody: { model: model.id },
						rawRequestDump: {
							provider: model.provider,
							api: output.api,
							model: model.id,
							method: "POST",
							url: "",
							body: { model: model.id },
						},
					},
					startTime,
				} satisfies CodexStreamFailureContext);
			try {
				const failure = await handleCodexStreamFailure(failureContext, error);
				const abortReason: unknown = options?.signal?.reason;
				if (model.provider === CHATGPT_WEB_PROVIDER_ID && !options?.signal?.aborted) {
					failure.errorMessage = describeChatGptWebFailure(failure.errorMessage ?? error);
				} else if (model.provider === CHATGPT_WEB_PROVIDER_ID && isTimeoutError(abortReason)) {
					failure.errorMessage = describeChatGptWebFailure(abortReason);
					failure.stopReason = "error";
				}
				stream.push({ type: "error", reason: failure.stopReason as "error" | "aborted", error: failure });
			} catch (failureError) {
				// Last resort — the failure handler itself threw (exotic error object or
				// request-dump formatting). Never leave the stream un-ended.
				logger.error("Codex stream failure handler threw", {
					error: errorMessage(failureError),
				});
				output.stopReason = "error";
				output.errorMessage ??= errorMessage(error);
				stream.push({ type: "error", reason: "error", error: output });
			}
			stream.end();
		} finally {
			requestContext?.isolatedTransportState?.close();
		}
	})();

	return stream;
};

/**
 * Retries Codex terminal completions that contain no visible assistant output.
 */
export const streamOpenAICodexResponses: StreamFunction<"openai-codex-responses"> = (model, context, options) => {
	if (model.provider !== CHATGPT_WEB_PROVIDER_ID) {
		return withEmptyCompletionRetry(model, context, options, streamOpenAICodexResponsesOnce, {
			providerRetriesStalls: true,
		});
	}
	// One deadline covers connection, streaming and all retries, including a daemon
	// which keeps sending heartbeats without ever completing its browser turn.
	const deadline = scopedTimeoutSignal(300_000, options?.signal);
	const stream = withEmptyCompletionRetry(
		model,
		context,
		{ ...options, signal: deadline.signal, preferWebsockets: false },
		streamOpenAICodexResponsesOnce,
		{ providerRetriesStalls: true },
	);
	void stream.result().finally(() => deadline.cancel());
	return stream;
};

/**
 * Opens the session's Codex websocket before its first request. The turn that follows reuses the socket, so the
 * upgrade carries the routing hint that turn's body derives: the wire model and `serviceTier`.
 */
export async function prewarmOpenAICodexResponses(
	model: Model<"openai-codex-responses">,
	options?: Pick<
		OpenAICodexResponsesOptions,
		| "apiKey"
		| "headers"
		| "sessionId"
		| "signal"
		| "preferWebsockets"
		| "providerSessionState"
		| "responsesLite"
		| "serviceTier"
	>,
): Promise<void> {
	const apiKey = options?.apiKey || getEnvApiKey(model.provider) || "";
	if (!apiKey) return;
	const accountId = getCodexAccountId(apiKey);
	const baseUrl = model.baseUrl || CODEX_BASE_URL;
	const url = resolveCodexResponsesUrl(baseUrl);
	const transportSessionId = normalizeOpenAIPromptCacheKey(options?.sessionId);
	const promptCacheKey = transportSessionId;
	const providerSessionState = getCodexProviderSessionState(options?.providerSessionState);
	const responsesLite = resolveCodexResponsesLite(model, options?.responsesLite);
	const sessionKey = getCodexWebSocketSessionKey(transportSessionId, model, accountId, apiKey, baseUrl, responsesLite);
	const publicSessionKey = transportSessionId ? `${baseUrl}:${model.id}:${transportSessionId}` : undefined;
	if (publicSessionKey && sessionKey) {
		providerSessionState?.webSocketPublicToPrivate.set(publicSessionKey, sessionKey);
	}
	if (!sessionKey || !providerSessionState) return;
	const state = getCodexWebSocketSessionState(sessionKey, providerSessionState);
	if (!shouldUseCodexWebSocket(model, state, options?.preferWebsockets)) return;
	const metadataSession = getOrCreateCodexMetadataSessionState(
		transportSessionId ?? crypto.randomUUID(),
		providerSessionState,
	);
	const turnState = getOrCreateCodexTurnState(metadataSession, sessionKey);
	const codexClientVersion = getCodexClientVersion();
	const requestIdentity = createCodexCompatibilityIdentity(metadataSession);
	const headers = logger.time(
		"prewarmCodex:createHeaders",
		createCodexHeaders,
		{ ...(model.headers ?? {}), ...(options?.headers ?? {}) },
		accountId,
		apiKey,
		codexClientVersion,
		promptCacheKey,
		"websocket",
		state,
		turnState,
		responsesLite,
		requestIdentity,
	);
	const routedBody: { model: string; service_tier?: ServiceTier | null } = { model: model.requestModelId ?? model.id };
	applyOpenAIServiceTier(routedBody, options?.serviceTier, model);
	setCodexRoutingHint(headers, routedBody);
	await logger.time(
		"prewarmCodex:establishWs",
		getOrCreateCodexWebSocketConnection,
		state,
		turnState,
		toWebSocketUrl(url),
		headers,
		options?.signal,
	);
	state.prewarmed = true;
}

function getCodexWebSocketSessionKey(
	normalizedSessionId: string | undefined,
	model: Model<"openai-codex-responses">,
	accountId: string | undefined,
	apiKey: string,
	baseUrl: string,
	responsesLite: boolean,
): string | undefined {
	if (!normalizedSessionId) return undefined;
	const credentialKey = accountId ? `account:${accountId}` : `token:${Bun.hash(apiKey).toString(36)}`;
	// Responses Lite is connection-scoped on the WebSocket upgrade, so lite and
	// non-lite turns must never share a pooled socket or append state.
	const liteSuffix = responsesLite ? ":lite" : "";
	return `${credentialKey}:${baseUrl}:${model.id}:${normalizedSessionId}${liteSuffix}`;
}

function getCodexWebSocketSessionState(
	sessionKey: string,
	providerSessionState: CodexProviderSessionState,
): CodexWebSocketSessionState {
	const existing = providerSessionState.webSocketSessions.get(sessionKey);
	if (existing) return existing;
	const created: CodexWebSocketSessionState = {
		disableWebsocket: false,
		canAppend: false,
		fallbackCount: 0,
		prewarmed: false,
		stats: {
			fullContextRequests: 0,
			deltaRequests: 0,
			lastInputItems: 0,
		},
	};
	providerSessionState.webSocketSessions.set(sessionKey, created);
	return created;
}

/** Drops the append baseline and the turn-state and models-etag headers, so the next request replays in full. */
function resetCodexWebSocketChain(state: CodexWebSocketSessionState): void {
	resetCodexWebSocketAppendState(state);
	state.modelsEtag = undefined;
}

/**
 * Record a codex websocket failure, and tear the socket down.
 *
 * `activateFallback` is the permanent decision: once it is taken, every
 * remaining turn in this session runs over SSE instead of the websocket
 * transport. That is a real degrade, not a neutral choice, and it used to
 * happen with no output at all: the three call sites logged it through
 * `CODEX_DEBUG && logger.debug(...)`, so on a default install the transport
 * changed underneath the user and nothing anywhere said so. Someone watching
 * their turns get slower had nothing to look at.
 *
 * The report lives here rather than at the call sites because this is the one
 * place the `disableWebsocket` flag flips, so it is announced exactly once per
 * session however the fallback was reached, and the retries that do NOT
 * activate it stay quiet.
 */
export function recordCodexWebSocketFailure(
	state: CodexWebSocketSessionState,
	activateFallback: boolean,
	reason?: { error?: string; cause?: string },
): void {
	resetCodexWebSocketAppendState(state);
	// Never tear down a CONNECTING socket: it belongs to a concurrent caller's
	// in-flight handshake (prewarm/request race); closing it would reject that
	// caller with a fatal "websocket closed before open" and disable websockets
	// for the whole session.
	if (state.connection && !state.connection.isConnecting()) {
		state.connection.close("fallback");
		state.connection = undefined;
	}
	state.lastFallbackAt = Date.now();
	if (activateFallback && !state.disableWebsocket) {
		state.disableWebsocket = true;
		state.fallbackCount += 1;
		logger.warn(
			"[codex] the websocket transport failed and has been disabled, so the rest of this session runs over SSE and turns may be slower",
			{ cause: reason?.cause ?? "unknown", error: reason?.error, fallbackCount: state.fallbackCount },
		);
	}
}

function shouldUseCodexWebSocket(
	model: Model<"openai-codex-responses">,
	state: CodexWebSocketSessionState | undefined,
	preferWebsockets?: boolean,
): boolean {
	// Explicitly disabled by the model or session state.
	if (model.preferWebsockets === false) return false;
	// Explicitly disabled by the session state.
	if (!state || state.disableWebsocket) return false;
	// Env val > Preference
	const envVal = getCodexWebSocketEnvValue();
	if (envVal !== undefined) return envVal;
	// Negative preference overrides model preference; otherwise use the model's preference.
	if (preferWebsockets === false) return false;
	return true;
}

/**
 * UTF-8 byte length of `request.input` as JSON, read off `requestJson`, the request as serialized,
 * instead of serializing the input a second time. Serialization composes: the request with
 * `input: []` serializes to the same text with the input's JSON replaced by `[]`.
 */
function inputJsonByteLength(request: Record<string, unknown>, requestJson: string): number {
	if (!Array.isArray(request.input)) return 2;
	return Buffer.byteLength(requestJson) - Buffer.byteLength(JSON.stringify({ ...request, input: [] })) + 2;
}

function hashJson(value: unknown): string {
	const json = JSON.stringify(value);
	return String(Bun.hash(json === undefined ? "undefined" : json));
}

function parseCodexServiceTier(value: unknown): ServiceTier | undefined {
	switch (value) {
		case "auto":
		case "default":
		case "flex":
		case "scale":
		case "priority":
			return value;
		default:
			return undefined;
	}
}

function parseCodexResponseStatus(value: unknown): ResponseStatus | undefined {
	switch (value) {
		case "completed":
		case "failed":
		case "in_progress":
		case "cancelled":
		case "queued":
		case "incomplete":
			return value;
		default:
			return undefined;
	}
}

/** Copies each named key whose value is a number; undefined when none is present. */
function pickNumberFields<T extends Record<string, number | undefined>>(
	value: unknown,
	keys: ReadonlyArray<keyof T & string>,
): T | undefined {
	if (!value || typeof value !== "object") return undefined;
	const source = value as Record<string, unknown>;
	let picked: Record<string, number> | undefined;
	for (const key of keys) {
		const field = source[key];
		if (typeof field !== "number") continue;
		picked ??= {};
		picked[key] = field;
	}
	return picked as T | undefined;
}

function parseCodexResponseUsage(value: unknown): CodexResponseUsage | undefined {
	if (!value || typeof value !== "object") return undefined;
	const usage: CodexResponseUsage =
		pickNumberFields<Omit<CodexResponseUsage, "input_tokens_details" | "output_tokens_details">>(value, [
			"input_tokens",
			"output_tokens",
			"total_tokens",
			"prompt_cache_hit_tokens",
		]) ?? {};
	const source = value as Record<string, unknown>;
	const inputDetails = pickNumberFields<NonNullable<CodexResponseUsage["input_tokens_details"]>>(
		source.input_tokens_details,
		["cached_tokens", "cache_write_tokens", "orchestration_input_tokens", "orchestration_input_cached_tokens"],
	);
	if (inputDetails) usage.input_tokens_details = inputDetails;
	const outputDetails = pickNumberFields<NonNullable<CodexResponseUsage["output_tokens_details"]>>(
		source.output_tokens_details,
		["reasoning_tokens", "orchestration_output_tokens"],
	);
	if (outputDetails) usage.output_tokens_details = outputDetails;
	return Object.keys(usage).length > 0 ? usage : undefined;
}

function describeCodexInputItemType(item: unknown): string {
	if (item && typeof item === "object") {
		if ("type" in item && typeof item.type === "string") return item.type;
		if ("role" in item && typeof item.role === "string") return item.role;
	}
	return typeof item;
}

function createCodexOptionsHash(request: Record<string, unknown>): string {
	const options: Record<string, unknown> = {};
	for (const key in request) {
		if (key === "input" || key === "previous_response_id" || key === "type" || key === "client_metadata") {
			continue;
		}
		options[key] = request[key];
	}
	return hashJson(options);
}

function buildCodexTurnRequestDiagnostics(
	request: Record<string, unknown>,
	requestJson: string,
	transport: CodexTransport,
	canAppendBeforeRequest: boolean,
): OpenAICodexTurnRequestDiagnostics {
	const input = request.input;
	const inputItems = Array.isArray(input) ? input : [];
	const inputItemTypes = inputItems.map(describeCodexInputItemType);
	const promptCacheKey = typeof request.prompt_cache_key === "string" ? request.prompt_cache_key : undefined;
	const toolsHash = request.tools === undefined ? undefined : hashJson(request.tools);
	return {
		transport,
		previousResponseIdPresent:
			typeof request.previous_response_id === "string" && request.previous_response_id.length > 0,
		inputItemCount: inputItems.length,
		inputItemTypes,
		...(inputItemTypes[0] ? { firstInputItemType: inputItemTypes[0] } : {}),
		inputJsonBytes: inputJsonByteLength(request, requestJson),
		...(promptCacheKey !== undefined ? { promptCacheKey } : {}),
		...(toolsHash !== undefined ? { toolsHash } : {}),
		optionsHash: createCodexOptionsHash(request),
		canAppendBeforeRequest,
	};
}

function recordCodexTurnRequestDiagnostics(
	state: CodexWebSocketSessionState | undefined,
	request: Record<string, unknown>,
	/** `request` serialized: the bytes sent. */
	requestJson: string,
	transport: CodexTransport,
	canAppendBeforeRequest: boolean,
): void {
	if (!state) return;
	const input = request.input;
	state.stats.lastInputItems = Array.isArray(input) ? input.length : 0;
	const previousResponseId =
		typeof request.previous_response_id === "string" ? request.previous_response_id : undefined;
	if (previousResponseId && previousResponseId.length > 0) {
		state.stats.deltaRequests += 1;
		state.stats.lastDeltaInputItems = state.stats.lastInputItems;
		state.stats.lastPreviousResponseId = previousResponseId;
	} else {
		state.stats.fullContextRequests += 1;
		state.stats.lastDeltaInputItems = undefined;
		state.stats.lastPreviousResponseId = undefined;
	}
	state.stats.lastTurn = {
		request: buildCodexTurnRequestDiagnostics(request, requestJson, transport, canAppendBeforeRequest),
	};
	CODEX_DEBUG && logger.debug("[codex] codex turn request diagnostics", { diagnostics: state.stats.lastTurn.request });
}

function recordCodexTurnUsageDiagnostics(
	state: CodexWebSocketSessionState | undefined,
	rawUsage: CodexResponseUsage | undefined,
	displayedUsage: Usage,
): void {
	if (!state?.stats.lastTurn || !rawUsage) return;
	const details = rawUsage.input_tokens_details;
	const outputDetails = rawUsage.output_tokens_details;
	const rawInputTokens = rawUsage.input_tokens ?? 0;
	const rawCachedTokens = details?.cached_tokens ?? rawUsage.prompt_cache_hit_tokens ?? 0;
	const usageDiagnostics: OpenAICodexTurnUsageDiagnostics = {
		rawInputTokens,
		rawCachedTokens,
		rawUncachedTokens: Math.max(0, rawInputTokens - rawCachedTokens),
		rawOutputTokens: rawUsage.output_tokens ?? 0,
		...(typeof rawUsage.total_tokens === "number" ? { rawTotalTokens: rawUsage.total_tokens } : {}),
		...(typeof details?.orchestration_input_tokens === "number"
			? { rawOrchestrationInputTokens: details.orchestration_input_tokens }
			: {}),
		...(typeof details?.orchestration_input_cached_tokens === "number"
			? { rawOrchestrationCachedTokens: details.orchestration_input_cached_tokens }
			: {}),
		...(typeof outputDetails?.orchestration_output_tokens === "number"
			? { rawOrchestrationOutputTokens: outputDetails.orchestration_output_tokens }
			: {}),
		displayedInputTokens: displayedUsage.input,
		displayedOutputTokens: displayedUsage.output,
		displayedCacheReadTokens: displayedUsage.cacheRead,
		displayedCacheWriteTokens: displayedUsage.cacheWrite,
		displayedTotalTokens: displayedUsage.totalTokens,
		displayedOrchestrationInputTokens: displayedUsage.orchestration?.input ?? 0,
		displayedOrchestrationCacheReadTokens: displayedUsage.orchestration?.cacheRead ?? 0,
		displayedOrchestrationOutputTokens: displayedUsage.orchestration?.output ?? 0,
	};
	state.stats.lastTurn = {
		...state.stats.lastTurn,
		usage: usageDiagnostics,
	};
	CODEX_DEBUG && logger.debug("[codex] codex turn diagnostics", { diagnostics: state.stats.lastTurn });
}

/**
 * Shape the next websocket turn's request body: when the session's append
 * baseline is intact (same options, strict history prefix), chain via
 * `previous_response_id` + delta-only `input`; otherwise break the chain and
 * replay the full transcript. SSE requests never chain — the HTTP endpoint's
 * request schema has no `previous_response_id` (codex-rs carries it only on
 * websocket `response.create` frames) and strict gateway validators 400 it
 * with `{"detail":"Unsupported parameter: previous_response_id"}`.
 */
function buildCodexChainedRequestBody(
	requestBody: RequestBody,
	state: CodexWebSocketSessionState | undefined,
): RequestBody {
	const chainable = state?.canAppend === true;
	const appendInput = chainable
		? buildResponsesDeltaInput(state.lastRequest, state.lastResponseItems, requestBody)
		: null;
	if (appendInput && appendInput.length > 0 && state?.lastResponseId) {
		return { ...requestBody, previous_response_id: state.lastResponseId, input: appendInput };
	}
	if (chainable && state) {
		// Chaining was eligible but the prefix/options check failed: history
		// mutated or options changed — break the chain.
		CODEX_DEBUG &&
			logger.debug("[codex] codex append reset", {
				hadModelsEtagHeader: Boolean(state.modelsEtag),
			});
		resetCodexWebSocketChain(state);
	}
	return requestBody;
}

function toWebSocketUrl(url: string): string {
	const parsed = new URL(url);
	if (parsed.protocol === "https:") {
		parsed.protocol = "wss:";
	} else if (parsed.protocol === "http:") {
		parsed.protocol = "ws:";
	}
	return parsed.toString();
}

function headersToRecord(headers: Headers): Record<string, string> {
	const result: Record<string, string> = {};
	for (const [key, value] of headers.entries()) {
		result[key] = value;
	}
	return result;
}

interface CodexWebSocketRequestTimeouts {
	idleTimeoutMs?: number;
	firstEventTimeoutMs?: number;
}

interface CodexWebSocketConnectionOptions {
	onHandshakeHeaders?: (headers: Headers) => void;
}

class CodexWebSocketConnection {
	#url: string;
	#headers: Record<string, string>;
	#onHandshakeHeaders?: (headers: Headers) => void;
	#socket: Bun.WebSocket | null = null;
	#queue: Array<Record<string, unknown> | Error | null> = [];
	#waiters: Array<() => void> = [];
	#connectPromise?: Promise<void>;
	#activeRequest = false;
	#streamObserver?: (event: RawSseEvent) => void;
	#heartbeatInterval: NodeJS.Timeout | undefined;
	#removePongListener?: () => void;
	#handshakeHeaders?: Headers;
	#debugResponseLog?: RequestDebugResponseLog;
	/**
	 * Wall-clock of the most recent inbound activity on this socket — any
	 * decoded message, any pong, or the moment the handshake completed. Used
	 * by {@link isHealthyForReuse} so we don't write a continuation frame into
	 * a TCP-open-but-server-evicted socket whose `readyState` still says OPEN.
	 */
	#lastInboundAt = 0;
	/** Wall-clock of the last heartbeat ping we issued; 0 if none yet. */
	#lastPingAt = 0;
	/**
	 * Most recent `response.id` accepted on this socket, retained across
	 * requests. Lets the next request drop a trailing/duplicate frame from the
	 * previous (cleanly-completed) response that outlived the queue drain.
	 */
	#lastSeenResponseId?: string;

	constructor(url: string, headers: Record<string, string>, options: CodexWebSocketConnectionOptions) {
		this.#url = url;
		this.#headers = headers;
		this.#onHandshakeHeaders = options.onHandshakeHeaders;
	}

	isOpen(): boolean {
		return this.#socket?.readyState === WebSocket.OPEN;
	}

	/** True while a handshake (possibly started by another caller) is still in flight. */
	isConnecting(): boolean {
		return this.#connectPromise !== undefined;
	}

	/**
	 * Stricter variant of {@link isOpen} for the connection-pool reuse gate.
	 * Refuses sockets that have been silent past {@link CODEX_WEBSOCKET_MAX_IDLE_REUSE_MS}.
	 *
	 * Bun's `WebSocket` does not always surface server-side eviction (no
	 * `onclose`, no `onerror`), so a socket can sit in readyState OPEN long
	 * after the upstream has dropped it. Reusing such a socket sends the next
	 * `response.create` into a half-open write buffer and parks the reader
	 * until the first-event / idle timeout fires (issue #1450). Forcing a
	 * reconnect on any suspect socket trades a sub-second handshake for a
	 * 60–300 s stall.
	 */
	isHealthyForReuse(): boolean {
		if (!this.isOpen()) return false;
		const maxIdleMs = CODEX_WEBSOCKET_MAX_IDLE_REUSE_MS;
		if (maxIdleMs <= 0) return true;
		// Initial connect sets #lastInboundAt; any later message or pong refreshes
		// it. A zero value means the field was never initialized, which itself is
		// a desync — treat as unhealthy.
		if (this.#lastInboundAt === 0) return false;
		return Date.now() - this.#lastInboundAt <= maxIdleMs;
	}

	matchesAuth(headers: Record<string, string>): boolean {
		return this.#headers.authorization === headers.authorization;
	}

	close(reason = "done"): void {
		const socket = this.#socket;
		this.#socket = null;
		this.#stopHeartbeat();
		if (!socket || (socket.readyState !== WebSocket.OPEN && socket.readyState !== WebSocket.CONNECTING)) return;
		try {
			socket.close(1000, reason);
		} catch (error) {
			CODEX_DEBUG &&
				logger.debug("[codex] codex websocket close failed", {
					error: errorMessage(error),
					reason,
				});
		}
	}

	async connect(signal?: AbortSignal): Promise<void> {
		if (this.isOpen()) return;
		if (this.#connectPromise) {
			logger.time("codexWs:awaitSharedHandshake");
			await this.#connectPromise;
			return;
		}
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		this.#connectPromise = promise;
		const socket = new (WebSocket as unknown as new (url: string, opts: Bun.WebSocketOptions) => Bun.WebSocket)(
			this.#url,
			{ headers: this.#headers },
		);
		socket.binaryType = "nodebuffer";
		this.#socket = socket;
		let settled = false;
		let timeout: NodeJS.Timeout | undefined;
		const clearPending = () => {
			if (timeout !== undefined) {
				clearTimeout(timeout);
				timeout = undefined;
			}
			if (signal) signal.removeEventListener("abort", onAbort);
		};
		const onAbort = () => {
			if (!settled) {
				settled = true;
				clearPending();
				reject(new CodexWebSocketTransportError(`request was aborted`, { cause: signal?.reason }));
			}
			this.close("aborted");
		};
		if (signal) {
			if (signal.aborted) {
				onAbort();
			} else {
				signal.addEventListener("abort", onAbort, { once: true });
			}
		}
		if (!settled) {
			timeout = setTimeout(() => {
				this.close("connect-timeout");
				if (!settled) {
					settled = true;
					clearPending();
					reject(new CodexWebSocketTransportError(`connection timeout`));
				}
			}, CODEX_WEBSOCKET_CONNECT_TIMEOUT_MS);
		}

		socket.onopen = event => {
			if (!settled) {
				settled = true;
				clearPending();
				this.#lastInboundAt = Date.now();
				this.#captureHandshakeHeaders(socket, event);
				this.#startHeartbeat(socket);
				resolve();
			}
		};
		socket.onerror = event => {
			const eventRecord = event as unknown as Record<string, unknown>;
			const detail =
				(typeof eventRecord.message === "string" && eventRecord.message) ||
				(eventRecord.error instanceof Error && eventRecord.error.message) ||
				String(event.type);
			const error = new CodexWebSocketTransportError(`websocket error: ${detail}`);
			if (!settled) {
				settled = true;
				clearPending();
				reject(error);
				return;
			}
			this.#push(error);
		};
		socket.onclose = event => {
			this.#socket = null;
			this.#stopHeartbeat();
			if (!settled) {
				settled = true;
				clearPending();
				reject(new CodexWebSocketTransportError(`websocket closed before open (${event.code})`));
				return;
			}
			this.#push(new CodexWebSocketTransportError(`websocket closed (${event.code})`));
			this.#push(null);
		};
		socket.onmessage = event => {
			// Stamp inbound activity before parsing so even malformed frames refresh
			// the liveness clock — what matters for reuse health is that the upstream
			// is still talking to us, not that every frame is well-formed.
			this.#lastInboundAt = Date.now();
			this.#writeDebugWebSocketFrame(event.data);
			try {
				const text = typeof event.data === "string" ? event.data : Buffer.from(event.data).toString("utf-8");
				if (!text) return;
				const parsed = JSON.parse(text) as Record<string, unknown>;
				if (parsed.type === "error" && typeof parsed.error === "object" && parsed.error) {
					const inner = parsed.error as Record<string, unknown>;
					if (typeof parsed.code !== "string" && typeof inner.code === "string") {
						parsed.code = inner.code;
					}
					if (typeof parsed.message !== "string" && typeof inner.message === "string") {
						parsed.message = inner.message;
					}
				}
				notifyCodexWebSocketInbound(this.#streamObserver, parsed, text);
				this.#push(parsed);
			} catch (error) {
				notifyCodexWebSocketMalformed(this.#streamObserver, event.data, error);
				this.#push(new CodexWebSocketTransportError(`${String(error)}`));
			}
		};

		logger.time("codexWs:awaitTcpHandshake");
		try {
			await promise;
		} finally {
			this.#connectPromise = undefined;
		}
	}

	async *streamRequest(
		request: Record<string, unknown>,
		/** `request` serialized: the frame sent. */
		requestPayload: string,
		timeouts: CodexWebSocketRequestTimeouts,
		signal?: AbortSignal,
		onSseEvent?: (event: RawSseEvent) => void,
	): AsyncGenerator<Record<string, unknown>> {
		if (!this.#socket || this.#socket.readyState !== WebSocket.OPEN) {
			throw new CodexWebSocketTransportError(`websocket connection is unavailable`);
		}
		if (this.#activeRequest) {
			throw new CodexWebSocketTransportError(`websocket request already in progress`);
		}
		if (signal?.aborted) {
			throw new CodexWebSocketTransportError(`request was aborted`, { cause: signal.reason });
		}
		this.#activeRequest = true;
		this.#streamObserver = onSseEvent;
		// Drain any non-error frames left over from a prior request before sending.
		// `CodexStreamProcessor.process` breaks its `for-await` on the terminal event,
		// which interrupts our generator at `yield next` (the post-yield `break`
		// never runs). Any frame that landed between the consumer's break and the
		// generator's `finally` lingers in `#queue` and would otherwise become the
		// first frame of THIS request — a stale `response.completed` would end the
		// turn immediately with empty output, and a stale non-progress frame would
		// flip `sawFirstEvent` and silently downgrade the first-event timeout to
		// the longer idle timeout. Transport errors are preserved so we surface
		// the death signal instead of writing into a dead socket.
		this.#dropStaleFrames();
		const onAbort = () => {
			this.#push(new CodexWebSocketTransportError(`request was aborted`, { cause: signal?.reason }));
			this.close("aborted");
		};
		if (signal) signal.addEventListener("abort", onAbort, { once: true });

		try {
			const debugSession = isRequestDebugEnabled()
				? await createRequestDebugSession({
						protocol: "websocket",
						method: "POST",
						url: this.#url,
						headers: this.#headers,
						body: request,
					})
				: undefined;
			this.#debugResponseLog = debugSession
				? await debugSession.openResponseLog("WebSocket 101 Switching Protocols", this.#handshakeHeaders)
				: undefined;

			notifyCodexWebSocketOutbound(onSseEvent, request, requestPayload);
			// Re-check liveness: the debug-session await above can outlive the socket.
			const socket = this.#socket;
			if (!socket || socket.readyState !== WebSocket.OPEN) {
				if (signal?.aborted) {
					throw new CodexWebSocketTransportError(`websocket connection is unavailable`, {
						cause: signal.reason,
					});
				}
				throw new CodexWebSocketTransportError(`websocket connection is unavailable`);
			}
			try {
				socket.send(requestPayload);
				if ($flag("VEYYON_CODEX_DIAGNOSTICS"))
					reportCodexRequest("websocket", new Headers(this.#headers), request.model);
			} catch (error) {
				throw new CodexWebSocketTransportError(`websocket send failed: ${errorMessage(error)}`);
			}
			let sawFirstEvent = false;
			const { idleTimeoutMs, firstEventTimeoutMs } = timeouts;
			let lastProgressAt = Date.now();
			let lastProgressEventType: string | undefined;
			let lastEventAt = lastProgressAt;
			let lastEventType: string | undefined;
			// Cross-request frame guard: lock onto this response's id and reject
			// frames belonging to another response interleaved on the reused socket.
			let activeResponseId: string | undefined;
			let lastSequence: number | undefined;
			const priorResponseId = this.#lastSeenResponseId;
			while (true) {
				let timeoutMs: number | undefined;
				const timeoutReason = (): string =>
					createCodexWebSocketTimeoutMessage(
						sawFirstEvent ? "idle timeout waiting for websocket" : "timeout waiting for first websocket event",
						{ lastEventAt, lastEventType, lastProgressAt, lastProgressEventType },
					);
				if (sawFirstEvent) {
					if (idleTimeoutMs !== undefined && idleTimeoutMs > 0) {
						timeoutMs = idleTimeoutMs - (Date.now() - lastProgressAt);
						if (timeoutMs <= 0) {
							CODEX_DEBUG &&
								logger.debug("[codex] codex websocket idle timeout", {
									lastEventType,
									lastProgressEventType,
									msSinceLastEvent: Date.now() - lastEventAt,
									msSinceLastProgress: Date.now() - lastProgressAt,
								});
							throw new CodexWebSocketTransportError(timeoutReason());
						}
					}
				} else if (firstEventTimeoutMs !== undefined && firstEventTimeoutMs > 0) {
					timeoutMs = firstEventTimeoutMs;
				}
				const next = await this.#nextMessage(timeoutMs, timeoutReason);
				if (next instanceof Error) {
					throw next;
				}
				if (next === null) {
					throw new CodexWebSocketTransportError(`websocket closed before response completion`);
				}
				const eventType = typeof next.type === "string" ? next.type : "";
				// Cross-request frame guard. The socket is reused across turns. Upstream
				// codex-rs leans on the protocol guarantee that nothing follows a
				// response's terminal event, but our queue can still surface a trailing
				// or duplicate frame from a cleanly-completed prior response after
				// #dropStaleFrames() drained the queue at send time. Attaching such a
				// frame to THIS turn misattributes an earlier turn's output (a stale
				// `response.completed` ends the turn early; a stale item makes the model
				// see an unrelated call). Only lifecycle events (created/completed/
				// failed/incomplete) carry a `response.id` — exactly the harmful ones —
				// so key the guard on it and let idless frames (deltas, the rate-limit/
				// metadata preamble, created-less streams) pass through, matching
				// upstream rather than gating on `response.created`.
				const frameResponseId = extractCodexFrameResponseId(next);
				const frameSequence = wireInteger(next.sequence_number);
				if (frameResponseId !== undefined) {
					if (activeResponseId === undefined) {
						if (priorResponseId !== undefined && frameResponseId === priorResponseId) {
							// Trailing/duplicate frame of the previous response that
							// outlived the drain. Drop without locking or advancing the
							// first-event clocks so our own response can still start.
							continue;
						}
						activeResponseId = frameResponseId;
					} else if (frameResponseId !== activeResponseId) {
						// A different response is interleaving on the socket; the idless
						// deltas that follow are indistinguishable, so fail closed
						// (retryable) instead of risking misattribution.
						this.close("stale-frame");
						throw new CodexWebSocketTransportError(
							`websocket frame for response ${frameResponseId} interleaved into active response ${activeResponseId}`,
						);
					}
					this.#lastSeenResponseId = frameResponseId;
				}
				if (frameSequence !== undefined) {
					if (activeResponseId !== undefined && lastSequence !== undefined && frameSequence < lastSequence) {
						this.close("stale-frame");
						throw new CodexWebSocketTransportError(
							`websocket sequence_number ${frameSequence} regressed below ${lastSequence} within response ${activeResponseId}`,
						);
					}
					lastSequence = frameSequence;
				}
				sawFirstEvent = true;
				lastEventAt = Date.now();
				lastEventType = eventType || undefined;
				if (isCodexStreamProgressEvent(next)) {
					lastProgressAt = lastEventAt;
					lastProgressEventType = lastEventType;
				}
				yield next;
				if (
					eventType === "response.completed" ||
					eventType === "response.done" ||
					eventType === "response.incomplete" ||
					eventType === "response.failed" ||
					eventType === "error"
				) {
					break;
				}
			}
		} finally {
			this.#activeRequest = false;
			this.#streamObserver = undefined;
			if (signal) {
				signal.removeEventListener("abort", onAbort);
			}
			const debugResponseLog = this.#debugResponseLog;
			this.#debugResponseLog = undefined;
			await debugResponseLog?.close();
		}
	}

	#captureHandshakeHeaders(socket: Bun.WebSocket, openEvent?: Event): void {
		const headers = extractCodexWebSocketHandshakeHeaders(socket, openEvent);
		if (!headers) return;
		this.#handshakeHeaders = headers;
		this.#onHandshakeHeaders?.(headers);
	}

	#writeDebugWebSocketFrame(data: unknown): void {
		const log = this.#debugResponseLog;
		if (!log) return;
		if (typeof data === "string") {
			log.write(data);
			return;
		}
		if (data instanceof Uint8Array) {
			log.write(data);
			return;
		}
		if (data instanceof ArrayBuffer) {
			log.write(new Uint8Array(data));
			return;
		}
		log.write(String(data));
	}

	#startHeartbeat(socket: Bun.WebSocket): void {
		this.#stopHeartbeat();
		const intervalMs = CODEX_WEBSOCKET_PING_INTERVAL_MS;
		if (intervalMs <= 0) return;

		this.#lastPingAt = 0;
		const socketEventTarget = socket as EventTarget;
		const onPong = () => {
			// Pongs are inbound activity — refresh the reuse-health clock so a quiet
			// but ping-responsive socket stays trustworthy across requests.
			this.#lastInboundAt = Date.now();
		};
		if (
			typeof socketEventTarget.addEventListener === "function" &&
			typeof socketEventTarget.removeEventListener === "function"
		) {
			socketEventTarget.addEventListener("pong", onPong);
			this.#removePongListener = () => socketEventTarget.removeEventListener("pong", onPong);
		}

		this.#heartbeatInterval = setInterval(() => {
			if (this.#socket !== socket || socket.readyState !== WebSocket.OPEN) {
				this.#stopHeartbeat();
				return;
			}
			// Fail-closed on missing pongs even when no pong has ever been observed.
			// The previous `#observedPong &&` guard disabled the timeout entirely on
			// runtimes where Bun does not surface a `pong` event for our outgoing
			// pings (issue #1450) — letting truly dead sockets sail through the
			// pool until the per-request first-event / idle timeout (60–300 s)
			// finally fired. Instead, trigger on inbound silence: if we sent a
			// ping at least `pongTimeoutMs` ago and have received no traffic of
			// any kind (data frame or pong) since, the socket is unhealthy.
			const pongTimeoutMs = CODEX_WEBSOCKET_PONG_TIMEOUT_MS;
			if (
				pongTimeoutMs > 0 &&
				this.#lastPingAt > 0 &&
				this.#lastPingAt > this.#lastInboundAt &&
				Date.now() - this.#lastPingAt > pongTimeoutMs
			) {
				this.#failQueue(new CodexWebSocketTransportError(`websocket pong timeout`), "pong-timeout");
				return;
			}
			if (typeof socket.ping !== "function") {
				this.#stopHeartbeat();
				return;
			}
			try {
				socket.ping();
				this.#lastPingAt = Date.now();
			} catch (error) {
				this.#failQueue(
					new CodexWebSocketTransportError(`websocket ping failed: ${errorMessage(error)}`),
					"ping-failed",
				);
			}
		}, intervalMs);
		this.#heartbeatInterval.unref();
	}

	#stopHeartbeat(): void {
		if (this.#heartbeatInterval) {
			clearInterval(this.#heartbeatInterval);
			this.#heartbeatInterval = undefined;
		}
		if (this.#removePongListener) {
			this.#removePongListener();
			this.#removePongListener = undefined;
		}
		this.#lastPingAt = 0;
	}

	#failQueue(error: Error, closeReason: string): void {
		CODEX_DEBUG && logger.debug("[codex] codex websocket transport failure", { error: error.message, closeReason });
		this.#queue.length = 0;
		this.#queue.push(error);
		this.close(closeReason);
		this.#wakeWaiters();
	}

	/**
	 * Discard data frames from a previous request that remained in `#queue`
	 * after the consumer broke out on the terminal event. Preserves any queued
	 * transport error (from `onerror` / `onclose` / `#failQueue`) so the next
	 * `#nextMessage` surfaces the death signal instead of waiting it out.
	 *
	 * Returns the number of frames dropped (test/debug visibility only).
	 */
	#dropStaleFrames(): number {
		if (this.#queue.length === 0) return 0;
		const surviving = this.#queue.filter(item => item instanceof Error);
		const dropped = this.#queue.length - surviving.length;
		if (dropped === 0) return 0;
		this.#queue.length = 0;
		for (const item of surviving) this.#queue.push(item);
		CODEX_DEBUG && logger.debug("[codex] codex websocket dropped stale frames before request", { dropped });
		return dropped;
	}

	#wakeWaiters(): void {
		for (;;) {
			const waiter = this.#waiters.shift();
			if (!waiter) break;
			waiter();
		}
	}

	#push(item: Record<string, unknown> | Error | null): void {
		if (item instanceof Error) {
			// Append after frames already received instead of wiping them: a queued
			// terminal event (e.g. `response.completed` followed by an eager server
			// close) must still reach the consumer rather than morph into a spurious
			// transport failure. `#dropStaleFrames` keeps errors across requests, so
			// the death signal still surfaces if the data frames go unconsumed.
			this.#queue.push(item);
			this.#wakeWaiters();
			return;
		}
		if (item !== null && this.#queue.length >= CODEX_WEBSOCKET_MESSAGE_QUEUE_CAPACITY) {
			this.#failQueue(
				new CodexWebSocketTransportError(
					`websocket message queue exceeded ${CODEX_WEBSOCKET_MESSAGE_QUEUE_CAPACITY} items`,
				),
				"queue-overflow",
			);
			return;
		}
		this.#queue.push(item);
		const waiter = this.#waiters.shift();
		if (waiter) waiter();
	}

	async #nextMessage(
		timeoutMs: number | undefined,
		// Built when the deadline fires, not when the wait starts: the message
		// reports how long ago the last progress was, and a value computed before
		// a 300 s wait reported "31087ms ago" for a stall of five minutes.
		timeoutReason: () => string,
	): Promise<Record<string, unknown> | Error | null> {
		while (this.#queue.length === 0) {
			const { promise, resolve } = Promise.withResolvers<void>();
			this.#waiters.push(resolve);
			let timedOut = false;
			let timeout: NodeJS.Timeout | undefined;
			if (timeoutMs !== undefined && timeoutMs > 0) {
				timeout = setTimeout(() => {
					timedOut = true;
					const waiterIndex = this.#waiters.indexOf(resolve);
					if (waiterIndex >= 0) {
						this.#waiters.splice(waiterIndex, 1);
					}
					resolve();
				}, timeoutMs);
			}
			await promise;
			if (timeout) clearTimeout(timeout);
			if (timedOut && this.#queue.length === 0) {
				return new CodexWebSocketTransportError(timeoutReason());
			}
		}
		return this.#queue.shift() ?? null;
	}
}

async function getOrCreateCodexWebSocketConnection(
	state: CodexWebSocketSessionState,
	turnState: CodexTurnStateCell,
	url: string,
	headers: Headers,
	signal?: AbortSignal,
	metadataState: Pick<CodexWebSocketSessionState, "modelsEtag"> = state,
): Promise<CodexWebSocketConnection> {
	const headerRecord = headersToRecord(headers);
	// Join an in-flight handshake instead of tearing it down: closing a
	// CONNECTING socket rejects the concurrent caller (prewarm racing the first
	// request) with a fatal "websocket closed before open", which would disable
	// websockets for the entire session.
	// Bounded re-join: a fresh handshake may have been started by yet another
	// caller while we awaited the previous one.
	for (let joinAttempt = 0; joinAttempt < 3; joinAttempt += 1) {
		const pending = state.connection;
		if (!pending || pending.isOpen() || !pending.isConnecting()) break;
		try {
			await pending.connect(signal);
		} catch {
			// The handshake owner surfaces its own failure; re-evaluate below
			// (state.connection may have been replaced or cleared).
		}
	}
	if (state.connection?.isOpen()) {
		if (!state.connection.matchesAuth(headerRecord)) {
			state.connection.close("token-refresh");
			resetCodexWebSocketAppendState(state);
		} else if (state.connection.isHealthyForReuse()) {
			logger.time("codexWs:reuseOpenSocket");
			return state.connection;
		} else {
			// Open in readyState but no inbound traffic recently — likely server-
			// evicted (issue #1450). Force a fresh handshake instead of writing
			// `response.create` into a half-open buffer and waiting out the
			// first-event timeout. Drop append state because the new socket
			// won't carry the prior `previous_response_id` context.
			CODEX_DEBUG && logger.debug("[codex] codex websocket reuse rejected by health check", {});
			state.connection.close("stale-reuse");
			resetCodexWebSocketAppendState(state);
		}
	}
	state.connection?.close("reconnect");
	resetCodexWebSocketAppendState(state);
	logger.time("codexWs:newSocket");
	state.connection = new CodexWebSocketConnection(url, headerRecord, {
		onHandshakeHeaders: handshakeHeaders => {
			updateCodexSessionMetadataFromHeaders(turnState, metadataState, handshakeHeaders);
		},
	});
	await state.connection.connect(signal);
	return state.connection;
}

/**
 * Compress an SSE request body with zstd. Returns `undefined` when
 * compression is disabled or fails, in which case the caller sends the
 * plain JSON string without a `content-encoding` header.
 */
function compressCodexRequestBody(bodyJson: string, baseUrl: string): Uint8Array | undefined {
	if (!isOfficialCodexApiUrl(baseUrl) || !$flag("PI_CODEX_ZSTD", true)) return undefined;
	try {
		return Bun.zstdCompressSync(bodyJson, { level: 3 });
	} catch (error) {
		CODEX_DEBUG &&
			logger.debug("[codex] codex request body compression failed", {
				error: errorMessage(error),
			});
		return undefined;
	}
}

async function openCodexSseEventStream(
	url: string,
	requestHeaders: Record<string, string> | undefined,
	accountId: string | undefined,
	apiKey: string,
	sessionId: string | undefined,
	body: RequestBody,
	state: CodexWebSocketSessionState | undefined,
	turnState: CodexTurnStateCell,
	responsesLite: boolean,
	codexClientVersion: string,
	requestMetadata: CodexRequestMetadata | undefined,
	signal: AbortSignal | undefined,
	firstEventTimeoutMs: number | undefined,
	firstEventBudget: FirstEventBudget,
	/** The longest single retry wait the caller will tolerate, if it declared one. */
	maxRetryDelayMs: number | undefined,
	onSseEvent?: OpenAICodexResponsesOptions["onSseEvent"],
	fetchOverride?: FetchImpl,
	/** The body one attempt sends and its serialization, prepared before each attempt. */
	prepareAttempt: (signal?: AbortSignal) => CodexSseAttempt | Promise<CodexSseAttempt> = () => ({
		json: JSON.stringify(body),
		body,
	}),
	metadataState: Pick<CodexWebSocketSessionState, "modelsEtag"> | undefined = state,
): Promise<OpenAIStreamHandle<Record<string, unknown>>> {
	const headers = createCodexHeaders(
		requestHeaders,
		accountId,
		apiKey,
		codexClientVersion,
		sessionId,
		"sse",
		state,
		turnState,
		responsesLite,
		requestMetadata,
	);

	CODEX_DEBUG &&
		logger.debug("[codex] codex request", {
			url,
			model: body.model,
			headers: redactHeaders(headers),
			sentTurnStateHeader: headers.has(X_CODEX_TURN_STATE_HEADER),
			sentModelsEtagHeader: headers.has(X_MODELS_ETAG_HEADER),
		});
	// `wrapCodexSseStream` arms the iterator-level idle watchdog only after this
	// fetch resolves. Each transport attempt needs its own pre-response timer:
	// the retry loop's base signal remains reserved for caller cancellation, so
	// an internal timeout stays retryable while an explicit abort fails fast.
	//
	// Retryable is not unbounded. A per-attempt fence knows nothing about the
	// attempts before it, so a silent endpoint used to cost the caller's whole
	// first-event budget once per attempt, plus the ladder's backoff between
	// them. `firstEventBudget` is the turn's single clock: once it is spent, a
	// stall stops being retryable and the failure surfaces.
	let clearPreResponseTimeout: (() => void) | undefined;
	const fetchAttempt: FetchImpl = async (input, init) => {
		let response: Response | undefined;
		try {
			response = await (fetchOverride ?? fetch)(input, init);
			return response;
		} finally {
			if (!response || response.ok) {
				clearPreResponseTimeout?.();
				clearPreResponseTimeout = undefined;
			}
		}
	};
	let lastSentBody: string | Uint8Array | undefined;
	const send = (allowCompression: boolean): Promise<Response> =>
		fetchProviderWithRetry(url, {
			method: "POST",
			headers,
			signal,
			prepareInit: async () => {
				clearPreResponseTimeout?.();
				const attempt = await prepareAttempt(signal);
				signal?.throwIfAborted();
				const compressedBody = allowCompression ? compressCodexRequestBody(attempt.json, url) : undefined;
				if (compressedBody !== undefined) {
					headers.set("content-encoding", "zstd");
				} else {
					headers.delete("content-encoding");
				}
				lastSentBody = compressedBody ?? attempt.json;
				if ($flag("VEYYON_CODEX_DIAGNOSTICS")) reportCodexRequest("sse", headers, attempt.body.model);
				const routingHint = codexRoutingHint(attempt.body);
				if (routingHint) headers.set(OPENAI_HEADERS.ROUTING_HINT, routingHint);
				else headers.delete(OPENAI_HEADERS.ROUTING_HINT);
				const watchdog = armPreResponseTimeout(signal, firstEventTimeoutMs);
				clearPreResponseTimeout = watchdog.clear;
				return { body: lastSentBody, signal: watchdog.signal };
			},
			maxAttempts: CODEX_MAX_RETRIES + 1,
			defaultDelayMs: attempt => CODEX_RETRY_DELAY_MS * (attempt + 1),
			maxDelayMs: maxRetryDelayMs ?? CODEX_RATE_LIMIT_BUDGET_MS,
			shouldRetryError: error => !(isPreResponseStall(error) && firstEventBudget.spent()),
			fetch: fetchAttempt,
			timeout: false,
		});
	let response: Response;
	try {
		response = await send(true);
		if (lastSentBody instanceof Uint8Array && (response.status === 400 || response.status === 415)) {
			const rejectedStatus = response.status;
			await response.body?.cancel();
			headers.delete("content-encoding");
			CODEX_DEBUG &&
				logger.debug("[codex] retrying request without zstd after encoding rejection", {
					url,
					status: rejectedStatus,
				});
			response = await send(false);
		}
	} catch (error) {
		clearPreResponseTimeout?.();
		throw error;
	}
	CODEX_DEBUG &&
		logger.debug("[codex] codex response", {
			url: response.url,
			status: response.status,
			statusText: response.statusText,
			contentType: response.headers.get("content-type") || null,
			cfRay: response.headers.get("cf-ray") || null,
		});
	if (!response.ok) {
		try {
			throw await CodexApiError.fromResponse(response);
		} finally {
			clearPreResponseTimeout?.();
		}
	}
	updateCodexSessionMetadataFromHeaders(turnState, metadataState, response.headers);
	if (!response.body) {
		throw new CodexProviderStreamError("No response body", { retryable: false });
	}
	const events = readSseJson<Record<string, unknown>>(eventStreamBody(response, response.body, url), signal, event =>
		notifyRawSseEvent(onSseEvent, { event: event.event, data: event.data, raw: event.raw.slice() }),
	);
	return { events, response, requestId: response.headers.get("x-request-id") };
}

/** Report only the wire identity. Never serialize headers or payloads into diagnostics. */
function reportCodexRequest(transport: "sse" | "websocket", headers: Headers, model: unknown): void {
	const account = headers.get(OPENAI_HEADERS.ACCOUNT_ID);
	process.stderr.write(
		`${JSON.stringify({
			event: "codex.request",
			transport,
			version: headers.get(OPENAI_HEADERS.VERSION),
			model: typeof model === "string" ? model : null,
			workspaceHash: codexWorkspaceHash(account),
		})}\n`,
	);
}

function createCodexHeaders(
	initHeaders: Record<string, string> | undefined,
	accountId: string | undefined,
	accessToken: string,
	codexClientVersion: string,
	sessionId?: string,
	transport: CodexTransport = "sse",
	state?: CodexWebSocketSessionState,
	turnState?: CodexTurnStateCell,
	responsesLite = false,
	requestMetadata?: CodexCompatibilityIdentity,
): Headers {
	const headers = new Headers(initHeaders ?? {});
	headers.delete("x-api-key");
	headers.set("Authorization", `Bearer ${accessToken}`);
	if (accountId) headers.set(OPENAI_HEADERS.ACCOUNT_ID, accountId);
	const betaHeader =
		transport === "websocket"
			? OPENAI_HEADER_VALUES.BETA_RESPONSES_WEBSOCKETS_V2
			: OPENAI_HEADER_VALUES.BETA_RESPONSES;
	headers.delete(OPENAI_HEADERS.BETA);
	headers.delete("openai-beta");
	headers.set(OPENAI_HEADERS.BETA, betaHeader);
	headers.set(OPENAI_HEADERS.ORIGINATOR, OPENAI_HEADER_VALUES.ORIGINATOR_CODEX);
	headers.set(OPENAI_HEADERS.VERSION, codexClientVersion);
	headers.set("User-Agent", `pi/${packageJson.version} (${os.platform()} ${os.release()}; ${os.arch()})`);
	if (sessionId) {
		headers.set(OPENAI_HEADERS.CONVERSATION_ID, sessionId);
		headers.set(OPENAI_HEADERS.SESSION_ID, sessionId);
		headers.set("x-client-request-id", sessionId);
	} else {
		headers.delete(OPENAI_HEADERS.CONVERSATION_ID);
		headers.delete(OPENAI_HEADERS.SESSION_ID);
		headers.delete("x-client-request-id");
	}
	headers.delete(OPENAI_HEADERS.INSTALLATION_ID);
	// Derived from the body each request sends; a caller's value would state a model the body may not.
	headers.delete(OPENAI_HEADERS.ROUTING_HINT);
	if (requestMetadata) {
		applyCodexCompatibilityHeaders(headers, requestMetadata);
	} else {
		headers.delete(OPENAI_HEADERS.SCOPED_SESSION_ID);
		headers.delete(OPENAI_HEADERS.THREAD_ID);
		headers.delete(OPENAI_HEADERS.WINDOW_ID);
		headers.delete(OPENAI_HEADERS.TURN_METADATA);
	}
	if (turnState?.value) {
		headers.set(X_CODEX_TURN_STATE_HEADER, turnState.value);
	} else {
		headers.delete(X_CODEX_TURN_STATE_HEADER);
	}
	if (state?.modelsEtag) {
		headers.set(X_MODELS_ETAG_HEADER, state.modelsEtag);
	} else {
		headers.delete(X_MODELS_ETAG_HEADER);
	}
	if (responsesLite) {
		headers.set(OPENAI_HEADERS.RESPONSES_LITE, "true");
	} else {
		headers.delete(OPENAI_HEADERS.RESPONSES_LITE);
	}
	if (transport === "sse") {
		headers.set("accept", "text/event-stream");
		headers.set("content-type", "application/json");
	} else {
		headers.delete("accept");
		headers.delete("content-type");
	}
	return headers;
}

/** One SSE attempt: the body it sends and that body's serialization. */
interface CodexSseAttempt {
	json: string;
	body: RequestBody;
}

/** Sets the `x-codex-routing-hint` `body` derives on headers {@link createCodexHeaders} built. */
function setCodexRoutingHint(headers: Headers, body: CodexRoutedBody): void {
	const routingHint = codexRoutingHint(body);
	if (routingHint) headers.set(OPENAI_HEADERS.ROUTING_HINT, routingHint);
}

/**
 * Codex diagnostics redact two disjoint things. `redactDiagnosticHeaders` owns the
 * credential half for every provider, so a spelling this file never heard of
 * (`x-api-key`, `proxy-authorization`, `x-goog-api-key`) is covered without an entry
 * here. What is left is the Codex identity set: an account, conversation or turn id
 * is not a credential, and no other provider sends one.
 */
function isCodexIdentityHeader(lower: string): boolean {
	return (
		lower.includes("account") ||
		lower.includes("session") ||
		lower.includes("conversation") ||
		lower.includes("thread") ||
		lower.includes("window") ||
		lower.includes("installation") ||
		lower.startsWith("x-codex-turn") ||
		lower === "x-client-request-id"
	);
}

function redactHeaders(headers: Headers): Record<string, string> {
	return redactDiagnosticHeaders(headers.entries(), isCodexIdentityHeader);
}

/**
 * Resolve the Responses route from a Codex base URL.
 *
 * OpenAI serves it at `{base}/codex/responses`, so a base that names neither
 * segment gets both appended. Two other shapes exist and must be left alone:
 * a base that already ends in the full route, and one that ends at `/codex`.
 *
 * The `/responses` case is the general form of the first: a local Codex-
 * compatible bridge serves `POST {base}/responses` with no `/codex` segment
 * (the `codex-chatgpt-web` daemon installs itself into a Codex config as
 * `openai_base_url = "http://127.0.0.1:17841/v1"` and answers `/v1/responses`),
 * so a base URL that already names the route is final wherever it came from.
 * Appending `/codex/responses` to it would 404 the whole session.
 */
function resolveCodexResponsesUrl(baseUrl: string | undefined): string {
	const raw = baseUrl && baseUrl.trim().length > 0 ? baseUrl : CODEX_BASE_URL;
	const normalized = trimTrailingSlashes(raw);
	if (normalized.endsWith("/responses")) return normalized;
	if (normalized.endsWith("/codex")) return `${normalized}/responses`;
	return `${normalized}/codex/responses`;
}

/**
 * An assistant `message` item's array content is typed per shape: a native output
 * message carries `output_text` / `refusal` parts, an easy input message carries
 * `input_*` parts. Only a part of the first kind holds model text to redact, so
 * the guard selects the item by whether its content holds one.
 */
function isOutputMessageWithRedactableParts(item: ResponseInput[number]): item is ResponseOutputMessage {
	return (
		item.type === "message" &&
		Array.isArray(item.content) &&
		item.content.some(part => part.type === "output_text" || part.type === "refusal")
	);
}

function sanitizeReplayedAssistantNativeItem(item: ResponseInput[number]): ResponseInput[number] {
	if (item.type === "reasoning") return item;
	if (item.type === "function_call" && "arguments" in item && typeof item.arguments === "string") {
		const { result, changed } = redactJsonFunctionCallArguments(item.arguments);
		return changed ? { ...item, arguments: result } : item;
	}
	if (item.type === "custom_tool_call" && "input" in item && typeof item.input === "string") {
		const { result, changed } = redactJsonFunctionCallArguments(item.input);
		return changed ? { ...item, input: result } : item;
	}
	if (item.type === "message" && item.role === "assistant") {
		if (typeof item.content === "string") {
			const redacted = redactSensitiveCredentials(item.content);
			return redacted !== item.content ? { ...item, content: redacted } : item;
		}
		if (isOutputMessageWithRedactableParts(item)) {
			let changed = false;
			const content = item.content.map(part => {
				if (part.type === "output_text" && typeof part.text === "string") {
					const redacted = redactSensitiveCredentials(part.text);
					if (redacted !== part.text) {
						changed = true;
						return { ...part, text: redacted };
					}
				}
				if (part.type === "refusal" && typeof part.refusal === "string") {
					const redacted = redactSensitiveCredentials(part.refusal);
					if (redacted !== part.refusal) {
						changed = true;
						return { ...part, refusal: redacted };
					}
				}
				return part;
			});
			return changed ? { ...item, content } : item;
		}
	}
	return item;
}

function rememberReplayedToolItems(
	items: ReadonlyArray<ResponseInput[number]>,
	knownCallIds: Set<string>,
	customCallIds: Set<string>,
	answeredCallIds: Set<string>,
): void {
	for (const item of items) {
		const call = item as { type?: string; call_id?: string };
		if (typeof call.call_id !== "string") continue;
		if (call.type === "function_call" || call.type === "custom_tool_call") {
			knownCallIds.add(call.call_id);
			if (call.type === "custom_tool_call") customCallIds.add(call.call_id);
		} else if (
			(call.type === "function_call_output" || call.type === "custom_tool_call_output") &&
			knownCallIds.has(call.call_id)
		) {
			answeredCallIds.add(call.call_id);
		}
	}
}

export function convertCodexResponsesMessages(model: Model<"openai-codex-responses">, context: Context): ResponseInput {
	const messages: ResponseInput = [];

	const normalizeToolCallId = (id: string): string => {
		if (!id.includes("|")) return id;
		const [callId, itemId] = id.split("|");
		const sanitizedCallId = callId.replace(/[^a-zA-Z0-9_-]/g, "_");
		let sanitizedItemId = itemId.replace(/[^a-zA-Z0-9_-]/g, "_");
		if (!sanitizedItemId.startsWith("fc")) {
			sanitizedItemId = `fc_${sanitizedItemId}`;
		}
		let normalizedCallId = sanitizedCallId.length > 64 ? sanitizedCallId.slice(0, 64) : sanitizedCallId;
		let normalizedItemId = sanitizedItemId.length > 64 ? sanitizedItemId.slice(0, 64) : sanitizedItemId;
		normalizedCallId = normalizedCallId.replace(/_+$/, "");
		normalizedItemId = normalizedItemId.replace(/_+$/, "");
		return `${normalizedCallId}|${normalizedItemId}`;
	};

	const transformedMessages = transformMessages(context.messages, model, normalizeToolCallId);
	let msgIndex = 0;
	// Track call_ids that originated as custom tool calls so paired tool-result
	// messages can be replayed as `custom_tool_call_output` rather than
	// `function_call_output` (OpenAI rejects mismatched pairs).
	const customCallIds = new Set<string>();
	const knownCallIds = new Set<string>();
	const answeredCallIds = new Set<string>();
	let hasNativeHistory = false;

	for (const msg of transformedMessages) {
		if (msg.role === "user" || msg.role === "developer") {
			const providerPayload = (msg as { providerPayload?: AssistantMessage["providerPayload"] }).providerPayload;
			const historyItems = getOpenAIResponsesHistoryItems(providerPayload, model.provider) as
				| Array<ResponseInput[number]>
				| undefined;
			if (historyItems) {
				const redactedHistoryItems = redactSensitiveInObject(historyItems.map(sanitizeReplayedAssistantNativeItem))
					.result as Array<ResponseInput[number]>;
				hasNativeHistory = true;
				rememberReplayedToolItems(redactedHistoryItems, knownCallIds, customCallIds, answeredCallIds);
				const replayItems = isHarmonyDialectModel(model)
					? escapeReplayedClientText(redactedHistoryItems)
					: redactedHistoryItems;
				for (let hi = 0; hi < replayItems.length; hi++) messages.push(replayItems[hi]!);
				msgIndex += 1;
				continue;
			}

			if (
				msg.role === "developer" &&
				Array.isArray(msg.content) &&
				msg.content.some(item => item.type === "image")
			) {
				const textContent = normalizeInputMessageContent(
					model,
					msg.content.filter((item): item is TextContent => item.type === "text"),
				);
				const imageContent = normalizeInputMessageContent(
					model,
					msg.content.filter(item => item.type === "image"),
				);
				if (textContent.length > 0) messages.push({ role: "developer", content: textContent });
				if (imageContent.length > 0) messages.push({ role: "user", content: imageContent });
				msgIndex += 1;
				continue;
			}
			const normalizedContent = normalizeInputMessageContent(model, msg.content);
			if (normalizedContent.length === 0) continue;
			messages.push({ role: msg.role, content: normalizedContent });
			msgIndex += 1;
			continue;
		}

		if (msg.role === "assistant") {
			const assistantMsg = msg as AssistantMessage;
			// Native items are model-bound (reasoning carries encrypted content
			// minted by the producing model); after a mid-session model switch fall
			// back to block re-encode, which strips foreign signatures.
			const providerPayload =
				assistantMsg.api === model.api && assistantMsg.model === model.id
					? getOpenAIResponsesHistoryPayload(assistantMsg.providerPayload, model.provider, assistantMsg.provider)
					: undefined;
			const historyItems = providerPayload?.items as Array<Record<string, unknown>> | undefined;
			let suppressHiddenEmptyFallback = false;
			if (historyItems) {
				hasNativeHistory = true;
				const sanitizedHistoryItems = sanitizeOpenAIResponsesAssistantHistoryItemsForReplay(historyItems)?.map(
					sanitizeReplayedAssistantNativeItem,
				);
				if (sanitizedHistoryItems) {
					if (providerPayload?.dt) {
						for (let hi = 0; hi < sanitizedHistoryItems.length; hi++) messages.push(sanitizedHistoryItems[hi]!);
					} else {
						messages.splice(0, messages.length, ...sanitizedHistoryItems);
						knownCallIds.clear();
						customCallIds.clear();
						answeredCallIds.clear();
					}
					rememberReplayedToolItems(sanitizedHistoryItems, knownCallIds, customCallIds, answeredCallIds);
					msgIndex += 1;
					continue;
				}
				suppressHiddenEmptyFallback = true;
			}

			const convertedOutputItems = convertResponsesAssistantMessage(
				msg as AssistantMessage,
				model,
				msgIndex,
				knownCallIds,
				!suppressHiddenEmptyFallback,
				customCallIds,
			);
			const outputItems = suppressHiddenEmptyFallback
				? sanitizeOpenAIResponsesAssistantFallbackItemsForReplay(convertedOutputItems)
				: convertedOutputItems;
			if (outputItems.length > 0) {
				for (let oi = 0; oi < outputItems.length; oi++) messages.push(outputItems[oi]!);
			}
			msgIndex += 1;
			continue;
		}

		if (msg.role === "toolResult") {
			const normalizedCallId = normalizeResponsesToolCallId(msg.toolCallId).callId;
			// Older stored results can carry a bare provider ID. Keep it only
			// when it names a call already present in the replay.
			const bareNativeId =
				normalizedCallId !== msg.toolCallId && !msg.toolCallId.includes("|") && knownCallIds.has(msg.toolCallId);
			const callId = bareNativeId ? msg.toolCallId : normalizedCallId;
			if (answeredCallIds.has(callId)) {
				msgIndex += 1;
				continue;
			}
			appendResponsesToolResultMessages(
				messages,
				bareNativeId ? { ...msg, toolCallId: encodeResponsesToolCallId(callId, undefined) } : msg,
				model,
				true,
				model.compat.supportsImageDetailOriginal,
				knownCallIds,
				customCallIds,
			);
			answeredCallIds.add(callId);
		}

		msgIndex += 1;
	}

	if (!hasNativeHistory) return messages;
	return hoistInterleavedResponsesToolBatchMessages(repairResponsesToolPairs(messages));
}

function normalizeInputMessageContent(
	model: Model<"openai-codex-responses">,
	content: string | Array<TextContent | ImageContent | VideoContent>,
): ResponseInputContent[] {
	// gpt-5.x codex rejects reserved Harmony control-token spellings in input
	// data; escape the transport copy of untrusted user text so ordinary docs or
	// grep results cannot poison the session (#6913). History is left untouched.
	const escapeControlTokens = isHarmonyDialectModel(model);
	if (typeof content === "string") {
		if (!content || content.trim() === "") return [];
		const text = content.toWellFormed();
		return [{ type: "input_text", text: escapeControlTokens ? escapeHarmonyControlTokens(text) : text }];
	}

	return (
		convertResponsesInputContent(
			content,
			model.input.includes("image"),
			model.compat.supportsImageDetailOriginal,
			escapeControlTokens,
		) ?? []
	);
}

type CodexToolPayload =
	| {
			type: "function";
			name: string;
			description: string;
			parameters: Record<string, unknown>;
			strict?: boolean;
	  }
	| {
			type: "custom";
			name: string;
			description: string;
			format: { type: "grammar"; syntax: "lark" | "regex"; definition: string };
	  };

/** @internal Exported for tests. */
export function convertOpenAICodexResponsesTools(
	tools: Tool[],
	model: Model<"openai-codex-responses">,
): CodexToolPayload[] {
	const allowFreeform = model.applyPatchToolType === "freeform";
	return tools.map((tool): CodexToolPayload => {
		if (allowFreeform && tool.customFormat) {
			return {
				type: "custom",
				name: tool.customWireName ?? tool.name,
				description: tool.description || "",
				format: {
					type: "grammar",
					syntax: tool.customFormat.syntax,
					definition: compactGrammarDefinition(tool.customFormat.syntax, tool.customFormat.definition),
				},
			};
		}
		const strict = !!(!NO_STRICT && tool.strict);
		const baseParameters = sanitizeSchemaForOpenAIResponses(toolWireSchema(tool));
		const { schema: parameters, strict: effectiveStrict } = adaptSchemaForStrict(baseParameters, strict);
		return {
			type: "function",
			name: tool.name,
			description: tool.description || "",
			parameters,
			// See openai-responses.ts::convertTools — explicit `strict: false` is
			// preserved on the wire because some backends distinguish it from
			// omitted (#4336). `strict: true` still requires enforcement success,
			// and the `VEYYON_NO_STRICT` global bypass MUST suppress the flag entirely
			// so Codex proxies that reject the `strict` key stay silent.
			...(effectiveStrict ? { strict: true } : !NO_STRICT && tool.strict === false ? { strict: false } : {}),
		};
	});
}

/**
 * The fields a Codex failure event carries, wherever it nests them.
 *
 * Read field by field. The five schemas this replaced typed every field `unknown` and piped it
 * through a `typeof` check, so the schema library contributed nothing but its 362ms of module
 * evaluation, paid by every launch that loads a provider. The outer schema also could not fail --
 * it fell back to an all-`undefined` event -- so the three `instanceof type.errors` branches
 * below it were unreachable.
 */
interface CodexErrorDetail {
	code?: string | undefined;
	type?: string | undefined;
	message?: string | undefined;
}

interface CodexFailureResponse {
	error?: CodexErrorDetail | undefined;
	message?: string | undefined;
	status?: string | undefined;
}

interface CodexFailureEvent {
	type?: string | undefined;
	code?: string | undefined;
	message?: string | undefined;
	status?: string | undefined;
	error?: CodexErrorDetail | undefined;
	response?: CodexFailureResponse | undefined;
}

function readCodexErrorDetail(value: unknown): CodexErrorDetail | undefined {
	const fields = toFields(value);
	if (!fields) {
		return undefined;
	}
	return {
		code: toStringValue(fields.code),
		type: toStringValue(fields.type),
		message: toStringValue(fields.message),
	};
}

/**
 * Always answers: an event this reader understands nothing of reads as an event with no fields,
 * which is what the callers below already treated as "not retryable, no message of its own".
 */
function readCodexFailureEvent(rawEvent: Record<string, unknown>): CodexFailureEvent {
	const response = toFields(rawEvent.response);
	return {
		type: toStringValue(rawEvent.type),
		code: toStringValue(rawEvent.code),
		message: toStringValue(rawEvent.message),
		status: toStringValue(rawEvent.status),
		error: readCodexErrorDetail(rawEvent.error),
		response: response
			? {
					error: readCodexErrorDetail(response.error),
					message: toStringValue(response.message),
					status: toStringValue(response.status),
				}
			: undefined,
	};
}

export function isRetryableCodexFailureEvent(rawEvent: Record<string, unknown>): boolean {
	const event = readCodexFailureEvent(rawEvent);
	const error = event.error ?? event.response?.error;
	const code = error?.code ?? error?.type ?? event.code;
	if (code && CODEX_RETRYABLE_EVENT_CODES.has(code.toLowerCase())) {
		return true;
	}
	const message = error?.message ?? event.message ?? event.response?.message;
	return !!message && AIError.isTransientErrorText(message);
}

export function createCodexProviderStreamError(rawEvent: Record<string, unknown>): CodexProviderStreamError {
	const event = readCodexFailureEvent(rawEvent);
	const nestedError = event.error ?? event.response?.error;
	const code = nestedError?.code ?? nestedError?.type ?? event.code ?? "";
	const message = event.message ?? "";
	const formattedMessage =
		event.type === "error"
			? formatCodexErrorEvent(rawEvent, code, message)
			: (formatCodexFailure(rawEvent) ?? "Codex response failed");
	return new CodexProviderStreamError(formattedMessage, {
		retryable: isRetryableCodexFailureEvent(rawEvent),
		code: code || undefined,
	});
}

function formatCodexFailure(rawEvent: Record<string, unknown>): string | null {
	const event = readCodexFailureEvent(rawEvent);
	const error = event.error ?? event.response?.error;
	const message = error?.message ?? event.message ?? event.response?.message;
	const code = error?.code ?? error?.type ?? event.code;
	const status = event.response?.status ?? event.status;

	const meta: string[] = [];
	if (code) meta.push(`code=${code}`);
	if (status) meta.push(`status=${status}`);

	if (message) {
		const metaText = meta.length ? ` (${meta.join(", ")})` : "";
		return `Codex response failed: ${message}${metaText}`;
	}
	if (meta.length) {
		return `Codex response failed (${meta.join(", ")})`;
	}
	try {
		const rawEventJson = JSON.stringify(rawEvent);
		const truncatedRawEventJson =
			rawEventJson.length <= 800
				? rawEventJson
				: `${rawEventJson.slice(0, 800)}…[truncated ${rawEventJson.length - 800}]`;
		return `Codex response failed: ${truncatedRawEventJson}`;
	} catch {
		return "Codex response failed";
	}
}

function formatCodexErrorEvent(rawEvent: Record<string, unknown>, code: string, message: string): string {
	const detail = formatCodexFailure(rawEvent);
	if (detail) {
		return detail.replace("response failed", "error event");
	}
	const meta: string[] = [];
	if (code) meta.push(`code=${code}`);
	if (message) meta.push(`message=${message}`);
	if (meta.length > 0) {
		return `Codex error event (${meta.join(", ")})`;
	}
	try {
		const rawEventJson = JSON.stringify(rawEvent);
		const truncatedRawEventJson =
			rawEventJson.length <= 800
				? rawEventJson
				: `${rawEventJson.slice(0, 800)}…[truncated ${rawEventJson.length - 800}]`;
		return `Codex error event: ${truncatedRawEventJson}`;
	} catch {
		return "Codex error event";
	}
}
