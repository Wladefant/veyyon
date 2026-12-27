import { $env } from "@veyyon/utils/env";
import { isRecord } from "@veyyon/utils/type-guards";
import type { ResponseInput, ResponseInputItem } from "./providers/openai-responses-wire";
import type { CacheRetention, OpenAIResponsesHistoryPayload, ProviderPayload } from "./types";

type OpenAIResponsesReplayItem = ResponseInput[number];
const NON_WHITESPACE_RE = /\S/;

export { isRecord } from "@veyyon/utils/type-guards";
export function normalizeSystemPrompts(systemPrompt: readonly string[] | string | undefined | null): string[] {
	if (systemPrompt === undefined || systemPrompt === null) return [];
	const prompts = Array.isArray(systemPrompt) ? systemPrompt : typeof systemPrompt === "string" ? [systemPrompt] : [];
	return prompts
		.map(prompt => redactSensitiveCredentials(prompt.toWellFormed()))
		.filter(prompt => prompt.trim().length > 0);
}

export function normalizeToolCallId(id: string): string {
	const sanitized = id.replace(/[^a-zA-Z0-9_-]/g, "_");
	return sanitized.length > 64 ? sanitized.slice(0, 64) : sanitized;
}

type ResponsesToolItemIdPrefix = "fc" | "ctc";

export function normalizeResponsesToolCallId(
	id: string,
	itemPrefix: ResponsesToolItemIdPrefix = "fc",
): { callId: string; itemId: string } {
	// `callId|itemId`; text after a second `|` belongs to neither id.
	const separator = id.indexOf("|");
	if (separator > 0) {
		const itemEnd = id.indexOf("|", separator + 1);
		const itemId = itemEnd === -1 ? id.slice(separator + 1) : id.slice(separator + 1, itemEnd);
		if (itemId.length > 0) {
			return {
				callId: truncateCallId(id.slice(0, separator)),
				itemId: normalizeResponsesItemId(itemId, itemPrefix),
			};
		}
	}
	const hash = Bun.hash(id).toString(36);
	const normalizedCallId = id.startsWith("call_") ? truncateResponseItemId(id, "call") : `call_${hash}`;
	return { callId: normalizedCallId, itemId: `${itemPrefix}_${hash}` };
}

/** Truncate a call id to 64 characters, keeping its own `prefix_` when it has one and `call_` otherwise. */
function truncateCallId(id: string): string {
	return id.length <= 64 ? id : truncateResponseItemId(id, idPrefix(id) ?? "call");
}

/** The `prefix` of an id shaped `prefix_rest`, where the prefix is a letter followed by letters and digits. */
function idPrefix(id: string): string | undefined {
	const end = id.indexOf("_");
	if (end <= 0 || !isAsciiLetter(id.charCodeAt(0))) return undefined;
	for (let index = 1; index < end; index++) {
		const code = id.charCodeAt(index);
		if (!isAsciiLetter(code) && (code < 48 || code > 57)) return undefined;
	}
	return id.slice(0, end);
}

function isAsciiLetter(code: number): boolean {
	return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function normalizeResponsesItemId(itemId: string, fallbackPrefix: ResponsesToolItemIdPrefix): string {
	// The prefix ends at the first `_`, so a `ctc_`, `fc_` or `fcr_` start is the whole allowed-prefix test.
	const prefix =
		fallbackPrefix === "ctc"
			? itemId.startsWith("ctc_")
				? "ctc"
				: undefined
			: itemId.startsWith("fc_")
				? "fc"
				: itemId.startsWith("fcr_")
					? "fcr"
					: undefined;
	if (!prefix) return `${fallbackPrefix}_${Bun.hash(itemId).toString(36)}`;
	return truncateResponseItemId(itemId, prefix);
}

/**
 * Truncate an OpenAI Responses API item ID to 64 characters.
 * IDs exceeding the limit are replaced with a hash-based ID using the given prefix.
 */
export function truncateResponseItemId(id: string, prefix: string): string {
	if (id.length <= 64) return id;
	return `${prefix}_${Bun.hash(id).toString(36)}`;
}

interface OpenAIResponsesReplaySanitizeOptions {
	supportsImageDetailOriginal?: boolean;
}

/**
 * Clamp `detail: "original"` only where Responses input_image parts live —
 * top-level items and `message.content[]`. Avoids a deep tree walk/clone of
 * every history node on providers that reject native-resolution images.
 */
function clampReplayItemImageDetail(
	item: Record<string, unknown>,
	supportsImageDetailOriginal: boolean,
): Record<string, unknown> {
	if (supportsImageDetailOriginal) return item;

	if (item.type === "input_image" && item.detail === "original") {
		return { ...item, detail: "auto" };
	}

	if (item.type !== "message" || !Array.isArray(item.content)) return item;

	let changed = false;
	const content = item.content.map(part => {
		if (!isRecord(part)) return part;
		const record = part as Record<string, unknown>;
		if (record.type !== "input_image" || record.detail !== "original") return part;
		changed = true;
		return { ...record, detail: "auto" };
	});
	return changed ? { ...item, content } : item;
}

export function sanitizeOpenAIResponsesHistoryItemsForReplay(
	items: Array<Record<string, unknown>>,
	options: OpenAIResponsesReplaySanitizeOptions = {},
): ResponseInput {
	const normalizedCallIds = new Map<string, string>();
	const supportsImageDetailOriginal = options.supportsImageDetailOriginal !== false;
	return items.flatMap(item => {
		const sanitized = sanitizeOpenAIResponsesHistoryItemForReplay(
			item,
			normalizedCallIds,
			supportsImageDetailOriginal,
		);
		return sanitized ? [sanitized] : [];
	});
}

/**
 * Sanitize assistant-native Responses history for replay.
 *
 * Returns `undefined` for hidden-empty turns that only contain reasoning and an
 * empty assistant message, allowing callers to rebuild visible transcript
 * history instead of replaying stale native state.
 */
export function sanitizeOpenAIResponsesAssistantHistoryItemsForReplay(
	items: Array<Record<string, unknown>>,
	options: OpenAIResponsesReplaySanitizeOptions = {},
): ResponseInput | undefined {
	const sanitized = sanitizeOpenAIResponsesHistoryItemsForReplay(items, options);
	let hasReplayableAssistantOutput = false;

	for (const item of sanitized) {
		if (item.type === "reasoning") continue;
		if (item.type !== "message" || item.role !== "assistant") {
			hasReplayableAssistantOutput = true;
			break;
		}
		if (typeof item.content === "string") {
			if (NON_WHITESPACE_RE.test(item.content)) {
				hasReplayableAssistantOutput = true;
				break;
			}
			continue;
		}
		for (const part of item.content) {
			if (part.type === "output_text" && NON_WHITESPACE_RE.test(part.text)) {
				hasReplayableAssistantOutput = true;
				break;
			}
			if (part.type === "refusal" && NON_WHITESPACE_RE.test(part.refusal)) {
				hasReplayableAssistantOutput = true;
				break;
			}
		}
		if (hasReplayableAssistantOutput) break;
	}

	return hasReplayableAssistantOutput ? sanitized : undefined;
}

/**
 * Drop hidden-only fallback assistant replay after a native Responses snapshot is rejected.
 */
export function sanitizeOpenAIResponsesAssistantFallbackItemsForReplay(items: ResponseInput): ResponseInput {
	const sanitized: ResponseInput = [];

	for (const item of items) {
		if (item.type === "reasoning") continue;
		if (item.type !== "message" || item.role !== "assistant") {
			sanitized.push(item);
			continue;
		}

		let hasVisibleText = false;
		if (typeof item.content === "string") {
			hasVisibleText = NON_WHITESPACE_RE.test(item.content);
		} else {
			for (const part of item.content) {
				if (part.type === "output_text" && NON_WHITESPACE_RE.test(part.text)) {
					hasVisibleText = true;
					break;
				}
				if (part.type === "refusal" && NON_WHITESPACE_RE.test(part.refusal)) {
					hasVisibleText = true;
					break;
				}
			}
		}

		if (hasVisibleText) sanitized.push(item);
	}

	return sanitized;
}

function sanitizeOpenAIResponsesHistoryItemForReplay(
	item: Record<string, unknown>,
	normalizedCallIds: Map<string, string>,
	supportsImageDetailOriginal: boolean,
): OpenAIResponsesReplayItem | undefined {
	if (item.type === "item_reference") return undefined;
	if (item.type === "image_generation_call") return sanitizeOpenAIResponsesImageGenerationCallForReplay(item);
	if (item.type === "reasoning") return sanitizeOpenAIResponsesReasoningItemForReplay(item);

	// providerPayload stores raw output items; replay strips item ids and keeps only normalized call_id.
	const { id: _id, ...sanitizedItem } = item;
	if (typeof item.call_id === "string") {
		sanitizedItem.call_id = normalizeReplayedResponsesHistoryCallId(item.call_id, normalizedCallIds);
	}
	if (item.type === "function_call") sanitizedItem.arguments = replayFunctionCallArguments(item);

	return clampReplayItemImageDetail(
		sanitizedItem,
		supportsImageDetailOriginal,
	) as unknown as OpenAIResponsesReplayItem;
}

/** Cap on the unparsable text a replayed diagnostic echoes, the same cap the stream paths apply. */
const MAX_REPLAY_RAW_JSON_LENGTH = 512;

/**
 * Replay history is immutable and re-sanitized on every request, so each item remembers the replay
 * `arguments` derived from its stored value instead of re-parsing large write/edit payloads per request.
 */
const replayArgumentsCache = new WeakMap<object, { raw: unknown; replay: string }>();

/**
 * `arguments` to replay for a native `function_call`: the stored string when it encodes an object, `{}` when it is
 * absent or blank, else the `{__parseError, __rawJson}` diagnostic the stream paths already record.
 *
 * Unparsable text (a stream cut off mid-JSON) 400s the whole request, and dropping the call instead
 * orphans its recorded tool result.
 */
function replayFunctionCallArguments(item: Record<string, unknown>): string {
	const raw = item.arguments;
	const cached = replayArgumentsCache.get(item);
	if (cached && cached.raw === raw) return cached.replay;
	let replay = "{}";
	if (raw !== undefined && (typeof raw !== "string" || raw.trim().length > 0)) {
		let text = "";
		try {
			if (typeof raw !== "string") {
				text = JSON.stringify(raw) ?? String(raw);
				throw new TypeError("Expected a JSON object string");
			}
			text = raw;
			const parsed: unknown = JSON.parse(raw);
			if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
				throw new TypeError("Expected a JSON object");
			}
			replay = raw;
		} catch (error) {
			const rawJson =
				text.length <= MAX_REPLAY_RAW_JSON_LENGTH
					? text
					: `${text.slice(0, MAX_REPLAY_RAW_JSON_LENGTH)}… [truncated ${text.length - MAX_REPLAY_RAW_JSON_LENGTH} chars]`;
			replay = JSON.stringify({
				__parseError: error instanceof Error ? error.message : String(error),
				__rawJson: rawJson,
			});
		}
	}
	replayArgumentsCache.set(item, { raw, replay });
	return replay;
}

function sanitizeOpenAIResponsesReasoningItemForReplay(item: Record<string, unknown>): OpenAIResponsesReplayItem {
	const sanitizedItem: Record<string, unknown> = { type: "reasoning" };
	if (Array.isArray(item.summary)) sanitizedItem.summary = item.summary;
	if (Array.isArray(item.content)) sanitizedItem.content = item.content;
	if (typeof item.encrypted_content === "string" || item.encrypted_content === null) {
		sanitizedItem.encrypted_content = item.encrypted_content;
	}
	if (item.status === "in_progress" || item.status === "completed" || item.status === "incomplete") {
		sanitizedItem.status = item.status;
	}
	return sanitizedItem as unknown as OpenAIResponsesReplayItem;
}

function sanitizeOpenAIResponsesImageGenerationCallForReplay(
	item: Record<string, unknown>,
): ResponseInputItem.ImageGenerationCall | undefined {
	if (typeof item.id !== "string" || typeof item.result !== "string" || item.result.length === 0) {
		return undefined;
	}
	return {
		id: truncateResponseItemId(item.id, "ig"),
		type: "image_generation_call",
		status: "completed",
		result: item.result,
	};
}

function normalizeReplayedResponsesHistoryCallId(value: string, normalizedValues: Map<string, string>): string {
	const normalized = normalizedValues.get(value);
	if (normalized) return normalized;
	const next = truncateCallId(value);
	normalizedValues.set(value, next);
	return next;
}

export function createOpenAIResponsesHistoryPayload(
	provider: string,
	items: Array<Record<string, unknown>>,
	incremental = true,
): OpenAIResponsesHistoryPayload {
	return {
		type: "openaiResponsesHistory",
		provider,
		...(incremental ? { dt: true } : {}),
		items,
	};
}

export function getOpenAIResponsesHistoryPayload(
	providerPayload: ProviderPayload | undefined,
	currentProvider: string,
	fallbackProvider?: string,
): OpenAIResponsesHistoryPayload | undefined {
	if (providerPayload?.type !== "openaiResponsesHistory" || !Array.isArray(providerPayload.items)) {
		return undefined;
	}
	const payloadProvider = providerPayload.provider ?? fallbackProvider;
	if (!payloadProvider || payloadProvider !== currentProvider) {
		return undefined;
	}
	return { ...providerPayload, provider: payloadProvider };
}

export function getOpenAIResponsesHistoryItems(
	providerPayload: ProviderPayload | undefined,
	currentProvider: string,
	fallbackProvider?: string,
): Array<Record<string, unknown>> | undefined {
	return getOpenAIResponsesHistoryPayload(providerPayload, currentProvider, fallbackProvider)?.items;
}

/**
 * Resolve cache retention preference.
 * Defaults to "short" and honors VEYYON_CACHE_RETENTION or PI_CACHE_RETENTION.
 */
export function resolveCacheRetention(
	cacheRetention?: CacheRetention,
	fallback: CacheRetention = "short",
): CacheRetention {
	if (cacheRetention) return cacheRetention;
	const env = $env.VEYYON_CACHE_RETENTION ?? $env.PI_CACHE_RETENTION;
	if (env === "long" || env === "short" || env === "none") return env;
	return fallback;
}

/**
 * Maximum tool-call id length the strictest replay provider accepts.
 *
 * Anthropic requires `^[a-zA-Z0-9_-]+$` with a 64-char cap; Google and Codex
 * `normalizeToolCallId` implementations cap individual id segments to the same
 * 64-char ceiling. Replacement ids minted here flow back through
 * `convertAnthropicMessages` (and friends) unchanged, so the `_dupN` suffix
 * MUST not push a normalized id past this bound.
 */
export const MAX_TOOL_CALL_ID_LENGTH = 64;

export function appendDuplicateSuffix(originalId: string, suffix: string, maxLength: number): string {
	// Responses-family ids are composites (`callId|itemId`): the wire call_id is
	// the FIRST segment (normalizeResponsesToolCallId splits on `|`), so the
	// suffix must land on every segment or the duplicate collapses back onto the
	// original call_id at encode time. The length budget applies per segment,
	// matching the per-segment caps of the provider normalizers.
	if (originalId.includes("|")) {
		return originalId
			.split("|")
			.map(segment => appendSegmentDuplicateSuffix(segment, suffix, maxLength))
			.join("|");
	}
	return appendSegmentDuplicateSuffix(originalId, suffix, maxLength);
}

function appendSegmentDuplicateSuffix(segment: string, suffix: string, maxLength: number): string {
	if (segment.length + suffix.length <= maxLength) return `${segment}${suffix}`;
	const prefixBudget = Math.max(0, maxLength - suffix.length);
	return `${segment.slice(0, prefixBudget)}${suffix}`;
}

const SENSITIVE_TOKEN_RE =
	/(?<![a-zA-Z0-9_*-])(gh[opusr]_[a-zA-Z0-9_*]{36,}|github_pat_[a-zA-Z0-9_*]{36,}|glpat-[a-zA-Z0-9_*-]{20,}|sk-proj-[a-zA-Z0-9_*-]{36,}|sk-ant-[a-zA-Z0-9_*-]{36,}|sk-[a-zA-Z0-9_*-]{48,})(?![a-zA-Z0-9_*-])/gi;

function hasPlausibleCredentialEntropy(token: string): boolean {
	const lower = token.toLowerCase();
	const prefixLen = lower.startsWith("github_pat_")
		? 11
		: lower.startsWith("glpat-")
			? 6
			: lower.startsWith("sk-proj-")
				? 8
				: lower.startsWith("sk-ant-")
					? 7
					: lower.startsWith("gh")
						? 4
						: 3;
	const secret = token.slice(prefixLen);
	return /^\*+$/.test(secret) || [/[a-z]/, /[A-Z]/, /\d/, /[_-]/].filter(p => p.test(secret)).length >= 2;
}

export function redactSensitiveCredentials(text: string): string {
	return text.replace(SENSITIVE_TOKEN_RE, match => {
		if (!hasPlausibleCredentialEntropy(match)) return match;
		const lower = match.toLowerCase();
		const tag =
			lower.startsWith("gh") || lower.startsWith("github_pat_")
				? "github"
				: lower.startsWith("glpat-")
					? "gitlab"
					: lower.startsWith("sk-ant-")
						? "anthropic"
						: "openai";
		return `[${tag}_token_redacted]`;
	});
}
