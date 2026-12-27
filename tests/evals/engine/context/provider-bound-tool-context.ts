/**
 * Provider-bound tool context capture and measurement engine (Refs #696).
 *
 * Captures the exact serialized HTTP request payload produced by `@veyyon/ai`
 * for real `@veyyon/coding-agent` tool sets, settings, agent rosters, and MCP
 * configurations — without sending any network request or reading/writing user
 * home state. Counts characters, UTF-8 bytes, and named `@veyyon/natives`
 * tokenizer tokens per tool at the provider boundary while keeping system text,
 * descriptions, schemas, model lists, and returned data in separate totals.
 *
 * Selection of a tool description for trimming stays gated on the frozen
 * 100-case `#695` tool-failure corpus (`tool-failure-corpus.ts`) and never
 * invents cases, tunes on an incomplete split, or claims target percentages.
 */

import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { brotliDecompressSync, gunzipSync, inflateSync, zstdDecompressSync } from "node:zlib";
import type { AgentTool } from "@veyyon/agent-core";
import { normalizeTools } from "@veyyon/agent-core/tool-normalization";
import type { Tool as AiTool, Api, Context, FetchImpl, Message, Model, TSchema } from "@veyyon/ai";
import { streamSimple } from "@veyyon/ai/stream";
import { getBundledModel, getBundledProviders } from "@veyyon/catalog/models";
import { CODEX_CLIENT_VERSION } from "@veyyon/catalog/wire/codex";
import { resolveDialect } from "@veyyon/coding-agent/config/dialect-format";
import { shouldInlineToolDescriptors } from "@veyyon/coding-agent/config/inline-tool-descriptors-mode";
import { type SettingPath, Settings } from "@veyyon/coding-agent/config/settings";
import { resolveEffectiveToolDiscoveryMode } from "@veyyon/coding-agent/discovery/mode";
import {
	type DiscoverableTool,
	formatDiscoverableToolServerSummary,
	isMCPToolName,
	summarizeDiscoverableTools,
} from "@veyyon/coding-agent/discovery/tool-index";
import { buildSessionSystemPrompt, buildSystemPromptToolMetadata } from "@veyyon/coding-agent/system-prompt";
import {
	agentsEnabled,
	type DelegationStrength,
	delegationStrength,
	enabledAgentNames,
	resolveDelegation,
} from "@veyyon/coding-agent/task/agent-settings";
import { loadBundledAgents } from "@veyyon/coding-agent/task/agents";
import { type Tool as CodingAgentTool, createTools, type ToolSession } from "@veyyon/coding-agent/tools";
import { EDIT_MODES, type EditMode, normalizeEditMode } from "@veyyon/coding-agent/utils/edit-mode";
import { countTokens, Encoding } from "@veyyon/natives";
import { getGpuCachePath, isRecord } from "@veyyon/utils";
import {
	type FrozenToolFailureCorpus,
	freezeToolFailureCorpus,
	type ToolFailureCollectionReport,
	validateToolFailureCollectionReport,
} from "../corpus/tool-failure-corpus";
import { compareCodeUnits } from "../task-splits";

export const PROVIDER_BOUND_CONTEXT_STATUS = "provider-bound context measurement, not an eval result";
export const PROVIDER_BOUND_CONTEXT_SCHEMA_VERSION = 1;
export const NAMED_TOKENIZER_ENCODINGS = ["o200k_base", "cl100k_base"] as const;
export type NamedTokenizerEncoding = (typeof NAMED_TOKENIZER_ENCODINGS)[number];

export const DEFAULT_CAPTURE_MODEL = "anthropic/claude-sonnet-4-6";
export const DEFAULT_CAPTURE_ENCODING: NamedTokenizerEncoding = "o200k_base";

const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/;
const INTENT_FIELD_NAME = "i";
const DEFAULT_MODEL_LIST_TOOL_NAMES = new Set<string>([
	"list_models",
	"models",
	"get_models",
	"orchestrator_capabilities",
]);

const MODEL_LIST_XML_PATTERN = /<(models|available-models)\b[^>]*>[\s\S]*?<\/\1>/gi;
const MODEL_LIST_HEADING_PATTERN = /(?:^|\n)#{1,3}\s+Available Models\b[\s\S]*?(?=\n#{1,3}\s|\n<[a-z]|$)/gi;
const FENCE_LINE_PATTERN = /^ {0,3}(`{3,}|~{3,})/;
const BANNER_UNDERLINE_PATTERN = /^={4,}\r?$/;
const TOP_LEVEL_HEADING_PATTERN = /^ {0,3}#( |\t)/;
const EXAMPLES_OPEN_PATTERN = /<examples\b[^>]*>/gi;
const EXAMPLES_CLOSE_PATTERN = /<\/examples>/gi;
const WORKSTATION_BLOCK_PATTERN = /<workstation>[\s\S]*?<\/workstation>/;
const AGENT_CONFIG_BLOCK_PATTERN = /<agent-configuration>[\s\S]*?<\/agent-configuration>/;

const ISOLATED_WORKER_ENV_KEY = "VEYYON_CAPTURE_ISOLATED_WORKER";
const ISOLATED_WORKER_CONFIG_DIR_KEY = "VEYYON_CAPTURE_TEMP_CONFIG_DIR";
const ISOLATED_WORKER_WORKSPACE_DIR_KEY = "VEYYON_CAPTURE_TEMP_WORKSPACE_DIR";
const WORKER_RESPONSE_MARKER = "__VEYYON_PROVIDER_BOUND_CAPTURE_JSON__";

const CANONICAL_WORKSTATION_LINES: readonly string[] = [
	"- OS: linux 6.8.0",
	"- Distro: Linux",
	"- Kernel: #1 SMP",
	"- Arch: x64",
	"- CPU: Canonical Capture CPU",
];

export type SupportedCaptureApi =
	| "anthropic-messages"
	| "openai-responses"
	| "azure-openai-responses"
	| "openai-codex-responses"
	| "openai-completions"
	| "openrouter"
	| "google-generative-ai";

export const SUPPORTED_CAPTURE_APIS: ReadonlySet<Api> = new Set<Api>([
	"anthropic-messages",
	"openai-responses",
	"azure-openai-responses",
	"openai-codex-responses",
	"openai-completions",
	"openrouter",
	"google-generative-ai",
]);

const UNSUPPORTED_CAPTURE_PROVIDER_REASONS: Readonly<Record<string, string>> = {
	"gitlab-duo": "requires live /api/v4/ai/third_party_agents/direct_access token exchange before model dispatch",
	"gitlab-duo-agent": "uses live GitLab Duo Workflow pre-exchange and WebSocket transport",
	"google-vertex": "requires live Google Vertex ADC token exchange before model dispatch",
	"amazon-bedrock": "uses AWS SDK Converse stream transport instead of direct HTTP fetch",
	cursor: "uses node:http2 transport that bypasses injected fetch",
	devin: "uses live Devin session transport instead of direct HTTP fetch",
	"google-gemini-cli": "uses Cloud Code Assist transport instead of direct HTTP fetch",
	"google-antigravity": "uses Cloud Code Assist transport instead of direct HTTP fetch",
	"ollama-cloud": "uses ollama-chat transport not in the provider-bound capture allow-list",
	local: "uses local-inference transport not in the provider-bound capture allow-list",
	web: "uses web-search transport not in the provider-bound capture allow-list",
};

export interface TextMeasurement {
	readonly chars: number;
	readonly utf8Bytes: number;
	readonly tokens: number;
}

export interface ProviderToolMeasurement {
	readonly wireName: string;
	readonly wireKind: "function" | "custom" | "function_declaration";
	readonly isMcpTool: boolean;
	readonly total: TextMeasurement;
	readonly description: TextMeasurement;
	readonly inlinedDescription: TextMeasurement;
	readonly inlinedInventory: TextMeasurement;
	readonly schema: TextMeasurement;
	readonly overhead: TextMeasurement;
	readonly wireSha256: string;
	readonly descriptionSha256: string;
	readonly schemaSha256: string;
	readonly inlinedInventorySha256: string;
}

export interface ProviderContextTotals {
	readonly systemText: TextMeasurement;
	readonly descriptions: TextMeasurement;
	readonly schemas: TextMeasurement;
	readonly modelLists: TextMeasurement;
	readonly returnedData: TextMeasurement;
	readonly inlinedToolInventory: TextMeasurement;
	readonly conversationMessages: TextMeasurement;
	readonly wirePayloadTotal: TextMeasurement;
}

export interface ProviderCaptureProviderMetadata {
	readonly provider: string;
	readonly api: Api;
	readonly modelId: string;
	readonly wireModelId: string;
	readonly endpointUrl: string | null;
}

export interface ProviderCaptureTokenizerMetadata {
	readonly name: NamedTokenizerEncoding;
	readonly backend: "@veyyon/natives";
}

export interface ProviderCaptureToolSetMetadata {
	readonly requestedTools: readonly string[] | null;
	readonly activeToolNames: readonly string[];
	readonly wireToolNames: readonly string[];
	readonly count: number;
}

export interface ProviderCaptureAgentOverride {
	readonly enabled?: boolean;
	readonly model?: string | readonly string[];
	readonly thinkingLevel?: string;
}

export interface ProviderCaptureRosterState {
	readonly enabledAgents: readonly string[];
	readonly disabledAgents: readonly string[];
	readonly defaultAgent: string | null;
	readonly agentOverrides: Readonly<Record<string, ProviderCaptureAgentOverride>>;
}

export interface ProviderCaptureSettingsSnapshot {
	readonly editMode: EditMode;
	readonly taskBatch: boolean;
	readonly agentEnabled: boolean;
	readonly agentDelegation: DelegationStrength;
	readonly asyncEnabled: boolean;
	readonly inlineToolDescriptorsSetting: "auto" | "on" | "off";
	readonly inlineToolDescriptorsEffective: boolean;
	readonly intentTracing: boolean;
	readonly includeModelInPrompt: boolean;
	readonly toolsFormat: string;
	readonly nativeTools: boolean;
	readonly overrides: Readonly<Record<string, unknown>>;
}

export interface ProviderCaptureMcpState {
	readonly discoveryMode: string;
	readonly discoveryEnabled: boolean;
	readonly configuredServers: readonly string[];
	readonly connectedServers: readonly string[];
	readonly activeMcpTools: readonly string[];
	readonly discoverableMcpTools: readonly string[];
	readonly discoverableServerSummaries: readonly string[];
	readonly serverInstructionsPresent: boolean;
}

export interface ProviderBoundContextCapture {
	readonly schemaVersion: typeof PROVIDER_BOUND_CONTEXT_SCHEMA_VERSION;
	readonly status: typeof PROVIDER_BOUND_CONTEXT_STATUS;
	readonly variantId: string;
	readonly commit: string;
	readonly dirty: boolean | null;
	readonly provider: ProviderCaptureProviderMetadata;
	readonly tokenizer: ProviderCaptureTokenizerMetadata;
	readonly toolSet: ProviderCaptureToolSetMetadata;
	readonly settings: ProviderCaptureSettingsSnapshot;
	readonly roster: ProviderCaptureRosterState;
	readonly mcpState: ProviderCaptureMcpState;
	readonly totals: ProviderContextTotals;
	readonly tools: readonly ProviderToolMeasurement[];
	readonly wirePayloadSha256: string;
	readonly wirePayload?: unknown;
}

export interface SimulatedMcpTool {
	/** Wire name, e.g. `mcp__docs__search`. */
	readonly name: string;
	readonly serverName: string;
	readonly mcpToolName: string;
	readonly description: string;
	readonly summary?: string;
	readonly parameters: Record<string, unknown>;
	/** When true, advertised only through `search_tool_bm25` rather than sent as an active wire tool. */
	readonly discoverableOnly?: boolean;
}

export interface ProviderBoundCaptureOptions {
	readonly variantId?: string;
	readonly model: Model<Api> | string;
	readonly encoding?: NamedTokenizerEncoding;
	readonly commit?: string;
	readonly dirty?: boolean | null;
	readonly settingsOverrides?: Readonly<Partial<Record<SettingPath, unknown>>>;
	readonly toolNames?: readonly string[];
	readonly mcpTools?: readonly SimulatedMcpTool[];
	readonly mcpServerInstructions?: Readonly<Record<string, string>>;
	readonly messages?: readonly Message[];
	readonly appendSystemPrompt?: string;
	readonly fallbacks?: ReadonlyArray<{ readonly model: string }>;
	readonly modelListToolNames?: readonly string[];
	readonly includeRawPayload?: boolean;
	readonly cwd?: string;
	readonly isolated?: boolean;
}

export interface ProviderBoundPayloadMeasurement {
	readonly api: Api;
	readonly wireModelId: string;
	readonly totals: ProviderContextTotals;
	readonly tools: readonly ProviderToolMeasurement[];
	readonly wirePayloadSha256: string;
}

export interface MeasureProviderBoundPayloadInput {
	readonly api: Api;
	readonly wireBodyJson: string;
	readonly encoding?: NamedTokenizerEncoding;
	readonly modelListToolNames?: readonly string[];
	readonly fallbackModelId?: string;
}

export interface TextMeasurementDelta {
	readonly chars: number;
	readonly utf8Bytes: number;
	readonly tokens: number;
}

export interface ProviderToolMeasurementDelta {
	readonly wireName: string;
	readonly status: "unchanged" | "changed" | "added" | "removed";
	readonly before: ProviderToolMeasurement | null;
	readonly after: ProviderToolMeasurement | null;
	readonly totalDelta: TextMeasurementDelta;
	readonly descriptionDelta: TextMeasurementDelta;
	readonly schemaDelta: TextMeasurementDelta;
}

export interface ProviderBoundCaptureDiff {
	readonly beforeVariantId: string;
	readonly afterVariantId: string;
	readonly tokenizer: NamedTokenizerEncoding;
	readonly beforePayloadSha256: string;
	readonly afterPayloadSha256: string;
	readonly payloadChanged: boolean;
	readonly totalsDelta: {
		readonly systemText: TextMeasurementDelta;
		readonly descriptions: TextMeasurementDelta;
		readonly schemas: TextMeasurementDelta;
		readonly modelLists: TextMeasurementDelta;
		readonly returnedData: TextMeasurementDelta;
		readonly inlinedToolInventory: TextMeasurementDelta;
		readonly conversationMessages: TextMeasurementDelta;
		readonly wirePayloadTotal: TextMeasurementDelta;
	};
	readonly tools: readonly ProviderToolMeasurementDelta[];
}

export interface ToolDescriptionCandidateRank {
	readonly wireName: string;
	readonly verifiedFeedbackFailures: number;
	readonly incidentFamilies: readonly string[];
	readonly description: TextMeasurement;
	readonly inlinedDescription: TextMeasurement;
	readonly schema: TextMeasurement;
	readonly total: TextMeasurement;
}

export interface ToolDescriptionSelectionPlan {
	readonly corpusHash: string;
	readonly splitSeed: string;
	readonly feedbackCaseCount: number;
	readonly captureVariantId: string;
	readonly captureCommit: string;
	readonly candidates: readonly ToolDescriptionCandidateRank[];
}

export interface SelectToolDescriptionCandidatesInput {
	readonly capture: ProviderBoundContextCapture;
	readonly cases: readonly unknown[];
	readonly report: ToolFailureCollectionReport;
	readonly seed: string;
}

class PayloadCaptureInterceptError extends Error {
	readonly url: string;
	readonly bodyJson: string;

	constructor(url: string, bodyJson: string) {
		super("Provider-bound payload captured before transport dispatch.");
		this.name = "PayloadCaptureInterceptError";
		this.url = url;
		this.bodyJson = bodyJson;
	}
}

export class UnexpectedNetworkEgressError extends Error {
	readonly url: string;

	constructor(url: string) {
		super(`Blocked unexpected global network egress during offline provider-bound capture: ${url}`);
		this.name = "UnexpectedNetworkEgressError";
		this.url = url;
	}
}

function sha256Hex(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

const EMPTY_STRING_SHA256 = sha256Hex("");

export function zeroTextMeasurement(): TextMeasurement {
	return { chars: 0, utf8Bytes: 0, tokens: 0 };
}

/**
 * Strictly verify that a model routes through a direct HTTP JSON serialization
 * path honoring injected `fetch` with no live token pre-exchange or non-fetch
 * transport (e.g. `http2.connect`, AWS SDK, `/direct_access`).
 */
export function assertSupportedCaptureModel(model: Model<Api>): void {
	if (model.transport === "pi-native") {
		throw new Error(
			`Unsupported model "${model.provider}/${model.id}": pi-native transport is not supported for offline HTTP wire capture.`,
		);
	}
	const providerReason = UNSUPPORTED_CAPTURE_PROVIDER_REASONS[model.provider];
	if (providerReason !== undefined) {
		throw new Error(`Unsupported provider "${model.provider}" for offline wire capture: ${providerReason}.`);
	}
	if (!SUPPORTED_CAPTURE_APIS.has(model.api)) {
		throw new Error(
			`Unsupported provider wire API "${model.api}" for "${model.provider}/${model.id}". Supported APIs: ${Array.from(SUPPORTED_CAPTURE_APIS).sort(compareCodeUnits).join(", ")}.`,
		);
	}
	if (model.api === "azure-openai-responses" && (!model.baseUrl || model.baseUrl.trim().length === 0)) {
		throw new Error(
			`Unsupported model "${model.provider}/${model.id}": azure-openai-responses requires a non-empty baseUrl.`,
		);
	}
}

/**
 * Replace `globalThis.fetch` with a fail-closed blocker for the duration of
 * `fn` so no stray ambient network request (such as npm registry refreshes or
 * token exchanges) can ever leave the process.
 */
export async function withBlockedGlobalFetch<T>(fn: () => Promise<T>): Promise<T> {
	const originalFetch = globalThis.fetch;
	const blocker = async (input: string | URL | Request): Promise<Response> => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		throw new UnexpectedNetworkEgressError(url);
	};
	const blockedFetch = Object.assign(
		blocker,
		originalFetch && "preconnect" in originalFetch
			? {
					preconnect: (url: string | URL) => {
						throw new UnexpectedNetworkEgressError(typeof url === "string" ? url : url.toString());
					},
				}
			: {},
	) as typeof fetch;
	globalThis.fetch = blockedFetch;
	try {
		return await fn();
	} finally {
		globalThis.fetch = originalFetch;
	}
}

function toNativeEncoding(encoding: NamedTokenizerEncoding): Encoding {
	return encoding === "cl100k_base" ? Encoding.Cl100kBase : Encoding.O200kBase;
}

export function measureText(
	text: string,
	encoding: NamedTokenizerEncoding = DEFAULT_CAPTURE_ENCODING,
): TextMeasurement {
	if (text.length === 0) return zeroTextMeasurement();
	return {
		chars: text.length,
		utf8Bytes: Buffer.byteLength(text, "utf8"),
		tokens: countTokens(text, toNativeEncoding(encoding)),
	};
}

export function measureTextParts(
	parts: readonly string[],
	encoding: NamedTokenizerEncoding = DEFAULT_CAPTURE_ENCODING,
): TextMeasurement {
	const nonEmpty = parts.filter(part => part.length > 0);
	if (nonEmpty.length === 0) return zeroTextMeasurement();
	let chars = 0;
	let utf8Bytes = 0;
	for (const part of nonEmpty) {
		chars += part.length;
		utf8Bytes += Buffer.byteLength(part, "utf8");
	}
	return {
		chars,
		utf8Bytes,
		tokens: countTokens(nonEmpty, toNativeEncoding(encoding)),
	};
}

export function sumTextMeasurements(measurements: readonly TextMeasurement[]): TextMeasurement {
	let chars = 0;
	let utf8Bytes = 0;
	let tokens = 0;
	for (const item of measurements) {
		chars += item.chars;
		utf8Bytes += item.utf8Bytes;
		tokens += item.tokens;
	}
	return { chars, utf8Bytes, tokens };
}

function diffMeasurement(before: TextMeasurement, after: TextMeasurement): TextMeasurementDelta {
	return {
		chars: after.chars - before.chars,
		utf8Bytes: after.utf8Bytes - before.utf8Bytes,
		tokens: after.tokens - before.tokens,
	};
}

export function resolveGitCommitMetadata(repoRoot: string): { commit: string; dirty: boolean } {
	const commit = execFileSync("git", ["rev-parse", "HEAD"], {
		cwd: repoRoot,
		encoding: "utf8",
	}).trim();
	if (!COMMIT_SHA_PATTERN.test(commit)) {
		throw new Error(`Expected 40-character lowercase git commit SHA, got "${commit}".`);
	}
	const status = execFileSync("git", ["status", "--porcelain"], {
		cwd: repoRoot,
		encoding: "utf8",
	}).trim();
	return { commit, dirty: status.length > 0 };
}

export function resolveBundledModelSpec(spec: Model<Api> | string): Model<Api> {
	if (typeof spec !== "string") return spec;
	const trimmed = spec.trim();
	const slashIndex = trimmed.indexOf("/");
	if (slashIndex <= 0 || slashIndex === trimmed.length - 1) {
		throw new Error(`Model must be "<provider>/<model-id>", got "${spec}".`);
	}
	const provider = trimmed.slice(0, slashIndex);
	const modelId = trimmed.slice(slashIndex + 1);
	const providers = getBundledProviders();
	if (!providers.includes(provider)) {
		throw new Error(
			`Unknown bundled provider "${provider}". Available: ${providers.sort(compareCodeUnits).join(", ")}`,
		);
	}
	const model = getBundledModel(provider, modelId);
	if (!model) {
		throw new Error(`Unknown bundled model "${modelId}" for provider "${provider}".`);
	}
	return model;
}

function extractModelListSegmentsFromText(text: string): { remainder: string; modelLists: string[] } {
	if (text.length === 0) return { remainder: "", modelLists: [] };
	const modelLists: string[] = [];
	const collect = (input: string, pattern: RegExp): string => {
		pattern.lastIndex = 0;
		return input.replace(pattern, match => {
			const trimmed = match.trim();
			if (trimmed.length > 0) modelLists.push(trimmed);
			return "";
		});
	};
	let remainder = collect(text, MODEL_LIST_XML_PATTERN);
	remainder = collect(remainder, MODEL_LIST_HEADING_PATTERN);
	return { remainder, modelLists };
}

interface InlinedToolBlock {
	readonly toolName: string;
	readonly fullBlock: string;
	readonly descriptionText: string;
	readonly parametersText: string;
	readonly examplesText: string;
}

function countTagMatches(line: string, pattern: RegExp): number {
	pattern.lastIndex = 0;
	let count = 0;
	while (pattern.exec(line) !== null) {
		count += 1;
	}
	return count;
}

function parseInlinedToolBlock(lines: readonly string[]): InlinedToolBlock {
	const fullBlock = lines.join("\n").trim();
	const header = lines[0] ?? "";
	const toolName = header.startsWith("# Tool:") ? header.slice("# Tool:".length).trim() : "";
	let fenceChar: string | null = null;
	let examplesDepth = 0;
	let paramsStartIndex = -1;
	let examplesStartIndex = -1;

	for (let index = 1; index < lines.length; index += 1) {
		const line = lines[index] ?? "";
		const fenceMatch = FENCE_LINE_PATTERN.exec(line);
		if (fenceMatch) {
			const marker = fenceMatch[1][0] ?? null;
			fenceChar = fenceChar === null ? marker : fenceChar === marker ? null : fenceChar;
			continue;
		}
		if (fenceChar !== null) continue;

		const openExamples = countTagMatches(line, EXAMPLES_OPEN_PATTERN);
		const closeExamples = countTagMatches(line, EXAMPLES_CLOSE_PATTERN);
		if (examplesDepth === 0 && openExamples > 0 && examplesStartIndex === -1) {
			examplesStartIndex = index;
		}
		if (examplesDepth === 0 && paramsStartIndex === -1 && line.startsWith("Parameters:")) {
			paramsStartIndex = index;
		}
		examplesDepth = Math.max(0, examplesDepth + openExamples - closeExamples);
	}

	const descEnd =
		paramsStartIndex !== -1 ? paramsStartIndex : examplesStartIndex !== -1 ? examplesStartIndex : lines.length;
	const descriptionText = lines.slice(1, descEnd).join("\n").trim();
	const paramsEnd = examplesStartIndex !== -1 ? examplesStartIndex : lines.length;
	const parametersText = paramsStartIndex !== -1 ? lines.slice(paramsStartIndex, paramsEnd).join("\n").trim() : "";
	const examplesText = examplesStartIndex !== -1 ? lines.slice(examplesStartIndex).join("\n").trim() : "";

	return {
		toolName,
		fullBlock,
		descriptionText,
		parametersText,
		examplesText,
	};
}

/**
 * Extract `# Tool: <name>` inlined tool inventory blocks from system prompt
 * text while respecting both fenced code blocks and `<examples>...</examples>`
 * sections (whose captions start with `# `). Returns the extracted blocks AND
 * the system-text remainder with those lines removed so `systemText` and
 * `inlinedToolInventory` never overlap or double-count.
 */
function extractInlinedToolInventoryFromText(text: string): {
	readonly remainder: string;
	readonly blocks: readonly InlinedToolBlock[];
} {
	if (!text.includes("# Tool:")) return { remainder: text, blocks: [] };
	const lines = text.split("\n");
	const blocks: InlinedToolBlock[] = [];
	const remainderLines: string[] = [];
	let active: string[] | null = null;
	let fenceChar: string | null = null;
	let examplesDepth = 0;

	const flush = (): void => {
		if (!active) return;
		const parsed = parseInlinedToolBlock(active);
		if (parsed.fullBlock.length > 0) blocks.push(parsed);
		active = null;
	};

	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index] ?? "";
		const fenceMatch = FENCE_LINE_PATTERN.exec(line);
		if (fenceMatch) {
			const marker = fenceMatch[1][0] ?? null;
			fenceChar = fenceChar === null ? marker : fenceChar === marker ? null : fenceChar;
			if (active) active.push(line);
			else remainderLines.push(line);
			continue;
		}
		if (fenceChar !== null) {
			if (active) active.push(line);
			else remainderLines.push(line);
			continue;
		}

		const openExamples = countTagMatches(line, EXAMPLES_OPEN_PATTERN);
		const closeExamples = countTagMatches(line, EXAMPLES_CLOSE_PATTERN);
		if (active && (examplesDepth > 0 || openExamples > 0)) {
			active.push(line);
			examplesDepth = Math.max(0, examplesDepth + openExamples - closeExamples);
			continue;
		}

		const nextLine = lines[index + 1];
		const isBannerStart = line.trim().length > 0 && nextLine !== undefined && BANNER_UNDERLINE_PATTERN.test(nextLine);
		if (isBannerStart) {
			flush();
			remainderLines.push(line);
			continue;
		}

		if (line.startsWith("# Tool:")) {
			flush();
			active = [line];
			continue;
		}

		if (active && TOP_LEVEL_HEADING_PATTERN.test(line)) {
			flush();
			remainderLines.push(line);
			continue;
		}

		if (active) {
			active.push(line);
		} else {
			remainderLines.push(line);
		}
	}
	flush();
	const remainder = remainderLines
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	return { remainder, blocks };
}

function normalizeWireNameForMcpCheck(wireName: string): boolean {
	if (isMCPToolName(wireName)) return true;
	return wireName.startsWith("_") && isMCPToolName(wireName.slice(1));
}

function stringifyJsonFragment(value: unknown): string {
	if (value === undefined) return "";
	return JSON.stringify(value);
}

function measureWireTool(
	rawTool: Record<string, unknown>,
	wireName: string,
	wireKind: ProviderToolMeasurement["wireKind"],
	descriptionText: string,
	schemaValue: unknown,
	envelopeWithoutDescAndSchema: Record<string, unknown>,
	encoding: NamedTokenizerEncoding,
): ProviderToolMeasurement {
	const rawToolJson = JSON.stringify(rawTool);
	const schemaJson = stringifyJsonFragment(schemaValue);
	const envelopeJson = JSON.stringify(envelopeWithoutDescAndSchema);
	return {
		wireName,
		wireKind,
		isMcpTool: normalizeWireNameForMcpCheck(wireName),
		total: measureText(rawToolJson, encoding),
		description: measureText(descriptionText, encoding),
		inlinedDescription: zeroTextMeasurement(),
		inlinedInventory: zeroTextMeasurement(),
		schema: measureText(schemaJson, encoding),
		overhead: measureText(envelopeJson, encoding),
		wireSha256: sha256Hex(rawToolJson),
		descriptionSha256: sha256Hex(descriptionText),
		schemaSha256: sha256Hex(schemaJson),
		inlinedInventorySha256: EMPTY_STRING_SHA256,
	};
}

function collectTextFromContent(content: unknown): string[] {
	if (typeof content === "string") return content.length > 0 ? [content] : [];
	if (!Array.isArray(content)) return [];
	const out: string[] = [];
	for (const block of content) {
		if (typeof block === "string") {
			if (block.length > 0) out.push(block);
			continue;
		}
		if (!isRecord(block)) continue;
		if (typeof block.text === "string" && block.text.length > 0) {
			out.push(block.text);
		}
	}
	return out;
}

function collectWireToolResultPayload(content: unknown): string {
	if (typeof content === "string") return content;
	if (content === undefined || content === null) return "";
	if (Array.isArray(content)) {
		const textParts: string[] = [];
		let allPlainText = true;
		for (const item of content) {
			if (isRecord(item) && item.type === "text" && typeof item.text === "string") {
				textParts.push(item.text);
			} else {
				allPlainText = false;
				break;
			}
		}
		if (allPlainText) return textParts.join("\n");
	}
	return JSON.stringify(content);
}

interface ExtractedWireBuckets {
	readonly wireModelId: string;
	readonly rawSystemSegments: string[];
	readonly rawModelListSegments: string[];
	readonly returnedDataSegments: string[];
	readonly conversationMessageSegments: string[];
	readonly tools: ProviderToolMeasurement[];
}

function extractAnthropicWire(
	payload: Record<string, unknown>,
	encoding: NamedTokenizerEncoding,
	modelListToolNames: ReadonlySet<string>,
	fallbackModelId: string,
): ExtractedWireBuckets {
	const wireModelId = typeof payload.model === "string" ? payload.model : fallbackModelId;
	const rawSystemSegments: string[] = [];
	const rawModelListSegments: string[] = [];
	const returnedDataSegments: string[] = [];
	const conversationMessageSegments: string[] = [];
	const tools: ProviderToolMeasurement[] = [];

	if (typeof payload.system === "string") {
		rawSystemSegments.push(payload.system);
	} else if (Array.isArray(payload.system)) {
		for (const block of payload.system) {
			if (isRecord(block) && typeof block.text === "string") {
				rawSystemSegments.push(block.text);
			}
		}
	}

	if (Array.isArray(payload.fallbacks) && payload.fallbacks.length > 0) {
		rawModelListSegments.push(JSON.stringify(payload.fallbacks));
	}

	if (Array.isArray(payload.tools)) {
		for (const entry of payload.tools) {
			if (!isRecord(entry)) continue;
			const wireName = typeof entry.name === "string" ? entry.name : "(unnamed)";
			const descriptionText = typeof entry.description === "string" ? entry.description : "";
			const { description: _desc, input_schema: inputSchema, ...envelope } = entry;
			tools.push(measureWireTool(entry, wireName, "function", descriptionText, inputSchema, envelope, encoding));
		}
	}

	const toolNameByCallId = new Map<string, string>();
	if (Array.isArray(payload.messages)) {
		for (const message of payload.messages) {
			if (!isRecord(message)) continue;
			if (typeof message.content === "string") {
				if (message.content.length > 0) conversationMessageSegments.push(message.content);
				continue;
			}
			if (!Array.isArray(message.content)) continue;
			for (const block of message.content) {
				if (!isRecord(block)) continue;
				if (block.type === "tool_use") {
					if (typeof block.id === "string" && typeof block.name === "string") {
						toolNameByCallId.set(block.id, block.name);
					}
					conversationMessageSegments.push(JSON.stringify(block));
				} else if (block.type === "tool_result") {
					const callId = typeof block.tool_use_id === "string" ? block.tool_use_id : "";
					const toolName = toolNameByCallId.get(callId) ?? "";
					const resultText = collectWireToolResultPayload(block.content);
					if (resultText.length > 0) {
						if (modelListToolNames.has(toolName)) {
							rawModelListSegments.push(resultText);
						} else {
							returnedDataSegments.push(resultText);
						}
					}
				} else {
					const texts = collectTextFromContent([block]);
					if (texts.length > 0) conversationMessageSegments.push(...texts);
					else conversationMessageSegments.push(JSON.stringify(block));
				}
			}
		}
	}

	return {
		wireModelId,
		rawSystemSegments,
		rawModelListSegments,
		returnedDataSegments,
		conversationMessageSegments,
		tools,
	};
}

function extractOpenAIResponsesToolEntry(
	entry: Record<string, unknown>,
	encoding: NamedTokenizerEncoding,
): ProviderToolMeasurement {
	const wireName = typeof entry.name === "string" ? entry.name : "(unnamed)";
	const descriptionText = typeof entry.description === "string" ? entry.description : "";
	if (entry.type === "custom") {
		const { description: _desc, format, ...envelope } = entry;
		return measureWireTool(entry, wireName, "custom", descriptionText, format, envelope, encoding);
	}
	const { description: _desc, parameters, ...envelope } = entry;
	return measureWireTool(entry, wireName, "function", descriptionText, parameters, envelope, encoding);
}

function extractOpenAIResponsesWire(
	payload: Record<string, unknown>,
	encoding: NamedTokenizerEncoding,
	modelListToolNames: ReadonlySet<string>,
	fallbackModelId: string,
): ExtractedWireBuckets {
	const wireModelId = typeof payload.model === "string" ? payload.model : fallbackModelId;
	const rawSystemSegments: string[] = [];
	const rawModelListSegments: string[] = [];
	const returnedDataSegments: string[] = [];
	const conversationMessageSegments: string[] = [];
	const tools: ProviderToolMeasurement[] = [];

	if (typeof payload.instructions === "string" && payload.instructions.length > 0) {
		rawSystemSegments.push(payload.instructions);
	}
	if (Array.isArray(payload.models) && payload.models.length > 0) {
		rawModelListSegments.push(JSON.stringify(payload.models));
	}

	if (Array.isArray(payload.tools)) {
		for (const entry of payload.tools) {
			if (!isRecord(entry)) continue;
			tools.push(extractOpenAIResponsesToolEntry(entry, encoding));
		}
	}

	const toolNameByCallId = new Map<string, string>();
	if (Array.isArray(payload.input)) {
		for (const item of payload.input) {
			if (!isRecord(item)) continue;
			// Codex Responses Lite relocates tools into an `additional_tools` developer
			// input item (`applyCodexResponsesLiteShape`), so handle it BEFORE generic
			// `role === "developer"` text extraction.
			if (item.type === "additional_tools") {
				if (Array.isArray(item.tools)) {
					for (const entry of item.tools) {
						if (!isRecord(entry)) continue;
						tools.push(extractOpenAIResponsesToolEntry(entry, encoding));
					}
				}
				continue;
			}
			if (item.role === "developer" || item.role === "system") {
				rawSystemSegments.push(...collectTextFromContent(item.content));
				continue;
			}
			if (item.type === "function_call" || item.type === "custom_tool_call") {
				if (typeof item.call_id === "string" && typeof item.name === "string") {
					toolNameByCallId.set(item.call_id, item.name);
				}
				conversationMessageSegments.push(JSON.stringify(item));
				continue;
			}
			if (item.type === "function_call_output" || item.type === "custom_tool_call_output") {
				const callId = typeof item.call_id === "string" ? item.call_id : "";
				const toolName = toolNameByCallId.get(callId) ?? "";
				const outputText = collectWireToolResultPayload(item.output);
				if (outputText.length > 0) {
					if (modelListToolNames.has(toolName)) {
						rawModelListSegments.push(outputText);
					} else {
						returnedDataSegments.push(outputText);
					}
				}
				continue;
			}
			const texts = collectTextFromContent(item.content);
			if (texts.length > 0) conversationMessageSegments.push(...texts);
			else conversationMessageSegments.push(JSON.stringify(item));
		}
	}

	return {
		wireModelId,
		rawSystemSegments,
		rawModelListSegments,
		returnedDataSegments,
		conversationMessageSegments,
		tools,
	};
}

function extractOpenAICompletionsWire(
	payload: Record<string, unknown>,
	encoding: NamedTokenizerEncoding,
	modelListToolNames: ReadonlySet<string>,
	fallbackModelId: string,
): ExtractedWireBuckets {
	const wireModelId = typeof payload.model === "string" ? payload.model : fallbackModelId;
	const rawSystemSegments: string[] = [];
	const rawModelListSegments: string[] = [];
	const returnedDataSegments: string[] = [];
	const conversationMessageSegments: string[] = [];
	const tools: ProviderToolMeasurement[] = [];

	if (Array.isArray(payload.models) && payload.models.length > 0) {
		rawModelListSegments.push(JSON.stringify(payload.models));
	}

	if (Array.isArray(payload.tools)) {
		for (const entry of payload.tools) {
			if (!isRecord(entry)) continue;
			const fn = isRecord(entry.function) ? entry.function : undefined;
			const wireName = fn && typeof fn.name === "string" ? fn.name : "(unnamed)";
			const descriptionText = fn && typeof fn.description === "string" ? fn.description : "";
			const parameters = fn?.parameters;
			const fnEnvelope: Record<string, unknown> = {};
			if (fn) {
				for (const [key, value] of Object.entries(fn)) {
					if (key === "description" || key === "parameters") continue;
					fnEnvelope[key] = value;
				}
			}
			const envelope: Record<string, unknown> = { ...entry, function: fnEnvelope };
			tools.push(measureWireTool(entry, wireName, "function", descriptionText, parameters, envelope, encoding));
		}
	}

	const toolNameByCallId = new Map<string, string>();
	if (Array.isArray(payload.messages)) {
		for (const message of payload.messages) {
			if (!isRecord(message)) continue;
			if (message.role === "system" || message.role === "developer") {
				rawSystemSegments.push(...collectTextFromContent(message.content));
				continue;
			}
			if (message.role === "assistant" && Array.isArray(message.tool_calls)) {
				for (const toolCall of message.tool_calls) {
					if (
						isRecord(toolCall) &&
						typeof toolCall.id === "string" &&
						isRecord(toolCall.function) &&
						typeof toolCall.function.name === "string"
					) {
						toolNameByCallId.set(toolCall.id, toolCall.function.name);
					}
				}
				conversationMessageSegments.push(JSON.stringify(message));
				continue;
			}
			if (message.role === "tool") {
				const callId = typeof message.tool_call_id === "string" ? message.tool_call_id : "";
				const toolName = toolNameByCallId.get(callId) ?? "";
				const resultText = collectWireToolResultPayload(message.content);
				if (resultText.length > 0) {
					if (modelListToolNames.has(toolName)) {
						rawModelListSegments.push(resultText);
					} else {
						returnedDataSegments.push(resultText);
					}
				}
				continue;
			}
			const texts = collectTextFromContent(message.content);
			if (texts.length > 0) conversationMessageSegments.push(...texts);
			else conversationMessageSegments.push(JSON.stringify(message));
		}
	}

	return {
		wireModelId,
		rawSystemSegments,
		rawModelListSegments,
		returnedDataSegments,
		conversationMessageSegments,
		tools,
	};
}

function extractGoogleWire(
	payload: Record<string, unknown>,
	encoding: NamedTokenizerEncoding,
	modelListToolNames: ReadonlySet<string>,
	fallbackModelId: string,
): ExtractedWireBuckets {
	const wireModelId = typeof payload.model === "string" ? payload.model : fallbackModelId;
	const rawSystemSegments: string[] = [];
	const rawModelListSegments: string[] = [];
	const returnedDataSegments: string[] = [];
	const conversationMessageSegments: string[] = [];
	const tools: ProviderToolMeasurement[] = [];

	const systemInstruction = isRecord(payload.systemInstruction) ? payload.systemInstruction : undefined;
	if (systemInstruction && Array.isArray(systemInstruction.parts)) {
		rawSystemSegments.push(...collectTextFromContent(systemInstruction.parts));
	}

	if (Array.isArray(payload.tools)) {
		for (const container of payload.tools) {
			if (!isRecord(container) || !Array.isArray(container.functionDeclarations)) continue;
			for (const decl of container.functionDeclarations) {
				if (!isRecord(decl)) continue;
				const wireName = typeof decl.name === "string" ? decl.name : "(unnamed)";
				const descriptionText = typeof decl.description === "string" ? decl.description : "";
				const schemaValue = decl.parametersJsonSchema !== undefined ? decl.parametersJsonSchema : decl.parameters;
				const { description: _desc, parameters: _params, parametersJsonSchema: _paramsJson, ...envelope } = decl;
				tools.push(
					measureWireTool(
						decl,
						wireName,
						"function_declaration",
						descriptionText,
						schemaValue,
						envelope,
						encoding,
					),
				);
			}
		}
	}

	if (Array.isArray(payload.contents)) {
		for (const content of payload.contents) {
			if (!isRecord(content) || !Array.isArray(content.parts)) continue;
			for (const part of content.parts) {
				if (!isRecord(part)) continue;
				if (isRecord(part.functionResponse)) {
					const toolName = typeof part.functionResponse.name === "string" ? part.functionResponse.name : "";
					const responsePayload =
						part.functionResponse.response !== undefined ? JSON.stringify(part.functionResponse.response) : "";
					if (responsePayload.length > 0) {
						if (modelListToolNames.has(toolName)) {
							rawModelListSegments.push(responsePayload);
						} else {
							returnedDataSegments.push(responsePayload);
						}
					}
				} else if (typeof part.text === "string" && part.text.length > 0) {
					conversationMessageSegments.push(part.text);
				} else {
					conversationMessageSegments.push(JSON.stringify(part));
				}
			}
		}
	}

	return {
		wireModelId,
		rawSystemSegments,
		rawModelListSegments,
		returnedDataSegments,
		conversationMessageSegments,
		tools,
	};
}

function dispatchWireExtractor(
	api: Api,
	payload: Record<string, unknown>,
	encoding: NamedTokenizerEncoding,
	modelListToolNames: ReadonlySet<string>,
	fallbackModelId: string,
): ExtractedWireBuckets {
	switch (api) {
		case "anthropic-messages":
			return extractAnthropicWire(payload, encoding, modelListToolNames, fallbackModelId);
		case "openai-responses":
		case "azure-openai-responses":
		case "openai-codex-responses":
			return extractOpenAIResponsesWire(payload, encoding, modelListToolNames, fallbackModelId);
		case "openai-completions":
			return extractOpenAICompletionsWire(payload, encoding, modelListToolNames, fallbackModelId);
		case "openrouter":
			return Array.isArray(payload.input)
				? extractOpenAIResponsesWire(payload, encoding, modelListToolNames, fallbackModelId)
				: extractOpenAICompletionsWire(payload, encoding, modelListToolNames, fallbackModelId);
		case "google-generative-ai":
			return extractGoogleWire(payload, encoding, modelListToolNames, fallbackModelId);
		default:
			throw new Error(`Unsupported provider wire API for provider-bound context measurement: "${api}".`);
	}
}

/**
 * Measure an exact serialized provider-bound wire JSON body.
 * Pure over the wire JSON string and API; runs no network or session setup.
 */
export function measureProviderBoundPayload(input: MeasureProviderBoundPayloadInput): ProviderBoundPayloadMeasurement {
	const encoding = input.encoding ?? DEFAULT_CAPTURE_ENCODING;
	let parsed: unknown;
	try {
		parsed = JSON.parse(input.wireBodyJson);
	} catch (error) {
		throw new Error(
			`Provider-bound wire body is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (!isRecord(parsed)) {
		throw new Error("Provider-bound wire body must deserialize to a JSON object.");
	}

	const modelListToolNames = new Set<string>(DEFAULT_MODEL_LIST_TOOL_NAMES);
	if (input.modelListToolNames) {
		for (const name of input.modelListToolNames) {
			const trimmed = name.trim();
			if (trimmed.length > 0) modelListToolNames.add(trimmed);
		}
	}

	const extracted = dispatchWireExtractor(
		input.api,
		parsed,
		encoding,
		modelListToolNames,
		input.fallbackModelId ?? "",
	);

	const cleanSystemSegments: string[] = [];
	const allModelListSegments: string[] = [...extracted.rawModelListSegments];
	const inlinedBlocks: InlinedToolBlock[] = [];
	for (const rawBlock of extracted.rawSystemSegments) {
		const modelSplit = extractModelListSegmentsFromText(rawBlock);
		if (modelSplit.remainder.length > 0) {
			const inventorySplit = extractInlinedToolInventoryFromText(modelSplit.remainder);
			if (inventorySplit.remainder.length > 0) {
				cleanSystemSegments.push(inventorySplit.remainder);
			}
			inlinedBlocks.push(...inventorySplit.blocks);
		}
		allModelListSegments.push(...modelSplit.modelLists);
	}

	const inlinedByToolName = new Map<string, InlinedToolBlock>();
	for (const block of inlinedBlocks) {
		if (block.toolName.length > 0) {
			inlinedByToolName.set(block.toolName, block);
		}
	}
	const enrichedTools: ProviderToolMeasurement[] = extracted.tools.map(tool => {
		const block = inlinedByToolName.get(tool.wireName);
		if (!block) return tool;
		return {
			...tool,
			inlinedDescription: measureText(block.descriptionText, encoding),
			inlinedInventory: measureText(block.fullBlock, encoding),
			inlinedInventorySha256: sha256Hex(block.fullBlock),
		};
	});

	const totals: ProviderContextTotals = {
		systemText: measureTextParts(cleanSystemSegments, encoding),
		descriptions: sumTextMeasurements(enrichedTools.map(tool => tool.description)),
		schemas: sumTextMeasurements(enrichedTools.map(tool => tool.schema)),
		modelLists: measureTextParts(allModelListSegments, encoding),
		returnedData: measureTextParts(extracted.returnedDataSegments, encoding),
		inlinedToolInventory: measureTextParts(
			inlinedBlocks.map(block => block.fullBlock),
			encoding,
		),
		conversationMessages: measureTextParts(extracted.conversationMessageSegments, encoding),
		wirePayloadTotal: measureText(input.wireBodyJson, encoding),
	};

	const wirePayloadSha256 = sha256Hex(input.wireBodyJson);
	return {
		api: input.api,
		wireModelId: extracted.wireModelId,
		totals,
		tools: enrichedTools,
		wirePayloadSha256,
	};
}

function materializeToolWireFields(tool: CodingAgentTool): AgentTool {
	const candidate = tool as unknown as {
		customFormat?: AiTool["customFormat"];
		customWireName?: AiTool["customWireName"];
		examples?: AiTool["examples"];
		strict?: boolean;
		intent?: AgentTool["intent"];
	};
	const customFormat = candidate.customFormat;
	const customWireName = candidate.customWireName;
	const examples = candidate.examples;
	if (customFormat === undefined && customWireName === undefined && examples === undefined) {
		return tool as unknown as AgentTool;
	}
	const adapted: Record<string, unknown> = {
		name: tool.name,
		label: tool.label,
		execute: tool.execute.bind(tool),
		...(candidate.strict !== undefined ? { strict: candidate.strict } : {}),
		...(candidate.intent !== undefined ? { intent: candidate.intent } : {}),
		...(customFormat !== undefined ? { customFormat } : {}),
		...(customWireName !== undefined ? { customWireName } : {}),
		...(examples !== undefined ? { examples } : {}),
	};
	Object.defineProperties(adapted, {
		description: {
			enumerable: true,
			configurable: true,
			get: () => tool.description,
		},
		parameters: {
			enumerable: true,
			configurable: true,
			get: () => tool.parameters,
		},
		wireParameters: {
			enumerable: true,
			configurable: true,
			get: () => tool.wireParameters,
		},
	});
	return adapted as unknown as AgentTool;
}

function createSimulatedMcpAgentTool(spec: SimulatedMcpTool): CodingAgentTool {
	return {
		name: spec.name,
		label: spec.name,
		description: spec.description,
		summary: spec.summary ?? spec.description.slice(0, 120),
		parameters: spec.parameters as unknown as TSchema,
		wireParameters: spec.parameters,
		approval: "read",
		execute: async () => ({
			content: [{ type: "text", text: "capture-only" }],
			details: {},
		}),
	} as unknown as CodingAgentTool;
}

function toDiscoverableMcpTool(spec: SimulatedMcpTool): DiscoverableTool {
	const props = isRecord(spec.parameters.properties)
		? Object.keys(spec.parameters.properties).sort(compareCodeUnits)
		: [];
	return {
		name: spec.name,
		label: spec.name,
		summary: spec.summary ?? spec.description.slice(0, 120),
		description: spec.description,
		source: "mcp",
		serverName: spec.serverName,
		mcpToolName: spec.mcpToolName,
		schemaKeys: props,
	};
}

function extractRosterOverrides(settings: Settings): Record<string, ProviderCaptureAgentOverride> {
	const raw = settings.get("agent.agents");
	const out: Record<string, ProviderCaptureAgentOverride> = {};
	if (!isRecord(raw)) return out;
	for (const name of Object.keys(raw).sort(compareCodeUnits)) {
		const lane = raw[name];
		if (!isRecord(lane)) continue;
		const override: { enabled?: boolean; model?: string | readonly string[]; thinkingLevel?: string } = {};
		if (typeof lane.enabled === "boolean") override.enabled = lane.enabled;
		if (typeof lane.model === "string") override.model = lane.model;
		else if (Array.isArray(lane.model) && lane.model.every((item): item is string => typeof item === "string")) {
			override.model = [...lane.model];
		}
		if (typeof lane.thinkingLevel === "string") override.thinkingLevel = lane.thinkingLevel;
		out[name] = override;
	}
	return out;
}

function formatMcpServerInstructions(instructions: Readonly<Record<string, string>> | undefined): string | undefined {
	if (!instructions) return undefined;
	const entries = Object.entries(instructions)
		.filter(([, text]) => text.trim().length > 0)
		.sort(([left], [right]) => compareCodeUnits(left, right));
	if (entries.length === 0) return undefined;
	return entries
		.map(
			([server, text]) => `<mcp-server-instructions server="${server}">\n${text.trim()}\n</mcp-server-instructions>`,
		)
		.join("\n\n");
}

const CAPTURE_CODEX_ACCOUNT_ID = "capture-only-account";

function decodeWireRequestBody(body: RequestInit["body"], headersInit: RequestInit["headers"]): string {
	if (typeof body === "string") return body;
	let rawBytes: Uint8Array | null = null;
	if (body instanceof Uint8Array) {
		rawBytes = body;
	} else if (body instanceof ArrayBuffer) {
		rawBytes = new Uint8Array(body);
	}
	if (rawBytes === null || rawBytes.byteLength === 0) return "";

	const contentEncoding = new Headers(headersInit).get("content-encoding")?.trim().toLowerCase() ?? "";
	const isZstdMagic =
		rawBytes.byteLength >= 4 &&
		rawBytes[0] === 0x28 &&
		rawBytes[1] === 0xb5 &&
		rawBytes[2] === 0x2f &&
		rawBytes[3] === 0xfd;
	const isGzipMagic = rawBytes.byteLength >= 2 && rawBytes[0] === 0x1f && rawBytes[1] === 0x8b;

	let decodedBytes: Uint8Array = rawBytes;
	if (contentEncoding === "zstd" || isZstdMagic) {
		decodedBytes = zstdDecompressSync(rawBytes);
	} else if (contentEncoding === "gzip" || isGzipMagic) {
		decodedBytes = gunzipSync(rawBytes);
	} else if (contentEncoding === "deflate") {
		decodedBytes = inflateSync(rawBytes);
	} else if (contentEncoding === "br") {
		decodedBytes = brotliDecompressSync(rawBytes);
	}
	return new TextDecoder().decode(decodedBytes);
}

function createCaptureOnlyCodexJwt(): string {
	const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" }), "utf8").toString("base64url");
	const payload = Buffer.from(
		JSON.stringify({
			"https://api.openai.com/auth": { chatgpt_account_id: CAPTURE_CODEX_ACCOUNT_ID },
			exp: 4_102_444_800,
		}),
		"utf8",
	).toString("base64url");
	return `${header}.${payload}.capture`;
}

async function resolveIsolatedScratchParent(): Promise<string> {
	const explicit = process.env.VEYYON_CAPTURE_SCRATCH_ROOT?.trim();
	if (explicit) {
		const resolved = path.resolve(explicit);
		await fs.mkdir(resolved, { recursive: true });
		return resolved;
	}
	return os.tmpdir();
}

function buildIsolatedWorkerEnv(scratchBase: string): NodeJS.ProcessEnv {
	const guestHome = path.join(scratchBase, "home");
	const guestConfig = path.join(scratchBase, "config");
	const guestAgentDir = path.join(guestConfig, "profiles", "default", "agent");
	const guestCache = path.join(scratchBase, "cache");
	const guestState = path.join(scratchBase, "state");
	const guestData = path.join(scratchBase, "data");
	const guestTmp = path.join(scratchBase, "tmp");
	const guestWorkspace = path.join(scratchBase, "workspace");
	const guestBunCache = path.join(scratchBase, "bun-cache");
	const guestAppData = path.join(scratchBase, "appdata", "roaming");
	const guestLocalAppData = path.join(scratchBase, "appdata", "local");

	const env: NodeJS.ProcessEnv = {};
	const passthroughKeys = [
		"PATH",
		"PATHEXT",
		"SystemRoot",
		"SystemDrive",
		"windir",
		"ComSpec",
		"ProgramData",
		"PROCESSOR_ARCHITECTURE",
		"NUMBER_OF_PROCESSORS",
		"NODE_OPTIONS",
		"VEYYON_NATIVE_VARIANT",
		"VEYYON_TEST_SANDBOX",
		"VEYYON_TEST_HOST_HOME",
		"VEYYON_TEST_HOST_SENTINEL",
		"BUN_INSTALL_CACHE_DIR",
	];
	for (const key of passthroughKeys) {
		const val = process.env[key];
		if (val !== undefined) env[key] = val;
	}
	if (env.BUN_INSTALL_CACHE_DIR === undefined) {
		env.BUN_INSTALL_CACHE_DIR = guestBunCache;
	}
	env.HOME = guestHome;
	env.USERPROFILE = guestHome;
	env.APPDATA = guestAppData;
	env.LOCALAPPDATA = guestLocalAppData;
	env.XDG_CONFIG_HOME = guestConfig;
	env.XDG_CACHE_HOME = guestCache;
	env.XDG_STATE_HOME = guestState;
	env.XDG_DATA_HOME = guestData;
	env.VEYYON_CONFIG_DIR = guestConfig;
	env.VEYYON_CODING_AGENT_DIR = guestAgentDir;
	env.TMPDIR = guestTmp;
	env.TEMP = guestTmp;
	env.TMP = guestTmp;
	env.VEYYON_AI_CODEX_CLIENT_VERSION = CODEX_CLIENT_VERSION;
	env.VEYYON_CODEX_WEBSOCKET = "0";
	env[ISOLATED_WORKER_ENV_KEY] = "1";
	env[ISOLATED_WORKER_CONFIG_DIR_KEY] = guestConfig;
	env[ISOLATED_WORKER_WORKSPACE_DIR_KEY] = guestWorkspace;
	return env;
}

/**
 * Normalize volatile host/scratch lines in the isolated system prompt so two
 * separate processes (different PIDs, terminals, or machines) emit byte-identical
 * provider-bound wire payloads and SHA-256 digests.
 */
function canonicalizeIsolatedSystemPromptBlock(block: string, tempConfigDir: string): string {
	const nativePrefix = tempConfigDir.replace(/[\\/]+$/, "");
	const posixPrefix = nativePrefix.replaceAll("\\", "/");
	let normalized = block;
	if (nativePrefix.length > 0) {
		normalized = normalized.replaceAll(nativePrefix, "/veyyon-capture/config");
	}
	if (posixPrefix.length > 0 && posixPrefix !== nativePrefix) {
		normalized = normalized.replaceAll(posixPrefix, "/veyyon-capture/config");
	}
	normalized = normalized.replace(AGENT_CONFIG_BLOCK_PATTERN, section => section.replaceAll("\\", "/"));
	normalized = normalized.replace(WORKSTATION_BLOCK_PATTERN, section => {
		const modelLines = section
			.split("\n")
			.map(line => line.trimEnd())
			.filter(line => line.startsWith("- Model:"));
		const rows = [...CANONICAL_WORKSTATION_LINES, ...modelLines];
		return `<workstation>\n${rows.join("\n")}\n</workstation>`;
	});
	return normalized;
}

function canonicalizeIsolatedSystemPrompt(systemPrompt: readonly string[], tempConfigDir: string): string[] {
	return systemPrompt.map(block => canonicalizeIsolatedSystemPromptBlock(block, tempConfigDir));
}

/**
 * Verify 1-to-1 parity between the normalized tool list handed to `@veyyon/ai`
 * and the wire tools extracted from the captured provider request payload so
 * silent tool drops (such as Codex Responses Lite or token pre-exchange paths)
 * always fail loudly.
 */
export function assertWireToolParity(
	expectedTools: readonly AiTool[],
	measured: ProviderBoundPayloadMeasurement,
	nativeTools: boolean,
): void {
	if (!nativeTools) {
		if (measured.tools.length !== 0) {
			throw new Error(
				`Expected 0 native wire tools when nativeTools=false, but captured ${measured.tools.length}: ${measured.tools.map(tool => tool.wireName).join(", ")}.`,
			);
		}
		if (expectedTools.length > 0 && measured.totals.inlinedToolInventory.tokens === 0) {
			throw new Error(
				`Expected non-empty inlined tool inventory for ${expectedTools.length} tool(s) when nativeTools=false, but captured 0 tokens.`,
			);
		}
		return;
	}

	const expectedWireNames = expectedTools.map(tool => tool.customWireName ?? tool.name);
	const actualWireNames = measured.tools.map(tool => tool.wireName);
	if (actualWireNames.length !== expectedTools.length) {
		throw new Error(
			`Wire tool count mismatch: expected ${expectedTools.length} tool(s) [${expectedWireNames.join(", ")}] but captured ${actualWireNames.length} [${actualWireNames.join(", ")}].`,
		);
	}

	const unmatched = expectedTools.map((tool, index) => ({
		index,
		candidates: new Set<string>([tool.name, ...(tool.customWireName ? [tool.customWireName] : []), `_${tool.name}`]),
	}));
	for (const wireName of actualWireNames) {
		const matchIdx = unmatched.findIndex(entry => entry.candidates.has(wireName));
		if (matchIdx === -1) {
			throw new Error(
				`Captured unexpected wire tool "${wireName}" not present in normalized tools [${expectedWireNames.join(", ")}].`,
			);
		}
		unmatched.splice(matchIdx, 1);
	}
}

interface ResolvedCaptureInputs {
	readonly model: Model<Api>;
	readonly encoding: NamedTokenizerEncoding;
	readonly variantId: string;
	readonly commit: string;
	readonly dirty: boolean | null;
	readonly isolated: boolean;
}

function resolveAndValidateCaptureInputs(
	options: ProviderBoundCaptureOptions,
	repoRoot: string,
): ResolvedCaptureInputs {
	const model = resolveBundledModelSpec(options.model);
	assertSupportedCaptureModel(model);
	const encoding = options.encoding ?? DEFAULT_CAPTURE_ENCODING;
	const variantId = options.variantId?.trim() || `${model.provider}/${model.id}`;
	const isolated = options.isolated !== false;

	let commit: string;
	let dirty: boolean | null;
	if (options.commit !== undefined) {
		if (!COMMIT_SHA_PATTERN.test(options.commit)) {
			throw new Error(`Invalid commit SHA "${options.commit}". Expected 40 lowercase hex characters.`);
		}
		commit = options.commit;
		dirty = options.dirty ?? null;
	} else {
		const gitMeta = resolveGitCommitMetadata(repoRoot);
		commit = gitMeta.commit;
		dirty = options.dirty ?? gitMeta.dirty;
	}

	return { model, encoding, variantId, commit, dirty, isolated };
}

async function seedDeterministicGpuCache(): Promise<void> {
	const gpuCachePath = getGpuCachePath();
	await fs.mkdir(path.dirname(gpuCachePath), { recursive: true });
	await fs.writeFile(gpuCachePath, JSON.stringify({ gpu: null }), "utf8");
}

async function runSingleCaptureInProcess(
	options: ProviderBoundCaptureOptions,
	resolved: ResolvedCaptureInputs,
	tempConfigDir: string,
	tempWorkspaceDir: string,
): Promise<ProviderBoundContextCapture> {
	const { model, encoding, variantId, commit, dirty, isolated } = resolved;
	const agentDir = path.join(tempConfigDir, "profiles", "default", "agent");
	const workDir = options.cwd ? path.resolve(options.cwd) : tempWorkspaceDir;
	const promptCwd = options.cwd ? path.resolve(options.cwd) : "/repo";

	const prevCodexVersion = process.env.VEYYON_AI_CODEX_CLIENT_VERSION;
	const prevCodexWs = process.env.VEYYON_CODEX_WEBSOCKET;
	process.env.VEYYON_AI_CODEX_CLIENT_VERSION = CODEX_CLIENT_VERSION;
	process.env.VEYYON_CODEX_WEBSOCKET = "0";

	try {
		return await withBlockedGlobalFetch(async () => {
			await fs.mkdir(agentDir, { recursive: true });
			if (!options.cwd) await fs.mkdir(workDir, { recursive: true });
			if (isolated) {
				await seedDeterministicGpuCache();
			}

			const overridesRecord: Record<string, unknown> = { ...(options.settingsOverrides ?? {}) };
			const settings = Settings.isolated(overridesRecord as Partial<Record<SettingPath, unknown>>);

			const mcpToolSpecs = options.mcpTools ?? [];
			const discoverableMcpSpecs = mcpToolSpecs.filter(spec => spec.discoverableOnly === true);
			const activeMcpSpecs = mcpToolSpecs.filter(spec => spec.discoverableOnly !== true);
			const discoverableTools: DiscoverableTool[] = discoverableMcpSpecs.map(toDiscoverableMcpTool);
			const discoverableSummary = summarizeDiscoverableTools(discoverableTools);
			const discoverableServerSummaries = discoverableSummary.servers.map(formatDiscoverableToolServerSummary);

			const effectiveDiscoveryMode = resolveEffectiveToolDiscoveryMode(settings, mcpToolSpecs.length);
			const discoveryEnabled = effectiveDiscoveryMode !== "off" || discoverableTools.length > 0;

			const toolSession: ToolSession = {
				cwd: workDir,
				hasUI: false,
				skipPythonPreflight: true,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				getModelString: () => `${model.provider}/${model.id}`,
				getActiveModelString: () => `${model.provider}/${model.id}`,
				getDiscoverableTools: () => discoverableTools,
				settings,
			} as ToolSession;

			const requestedToolNames = options.toolNames ? [...options.toolNames] : undefined;
			const builtinTools = await createTools(toolSession, requestedToolNames);
			const activeMcpAgentTools = activeMcpSpecs.map(createSimulatedMcpAgentTool);
			const combinedTools: CodingAgentTool[] = [...builtinTools, ...activeMcpAgentTools];
			const toolMap = new Map<string, CodingAgentTool>(combinedTools.map(tool => [tool.name, tool]));
			const activeToolNames = combinedTools.map(tool => tool.name);

			const taskTool = toolMap.get("task") as AgentTool | undefined;
			const resolvedEnabledAgents = enabledAgentNames(taskTool);
			const bundledAgentNames = loadBundledAgents().map(agent => agent.name);
			const enabledAgentSet = new Set<string>(resolvedEnabledAgents);
			const disabledAgents = bundledAgentNames.filter(name => !enabledAgentSet.has(name)).sort(compareCodeUnits);
			const defaultAgent = resolvedEnabledAgents[0] ?? null;
			const delegation = resolveDelegation(settings, resolvedEnabledAgents);

			const inlineSetting = settings.get("inlineToolDescriptors");
			const inlineEffective = shouldInlineToolDescriptors(inlineSetting, model.id);
			const dialect = resolveDialect(settings.get("tools.format"), model);
			const nativeTools = dialect === undefined;
			const intentTracing = settings.get("tools.intentTracing");
			const intentField = intentTracing ? INTENT_FIELD_NAME : undefined;

			const serverInstructionsText = formatMcpServerInstructions(options.mcpServerInstructions);
			const appendParts = [serverInstructionsText, options.appendSystemPrompt].filter(
				(part): part is string => typeof part === "string" && part.trim().length > 0,
			);
			const resolvedAppendSystemPrompt = appendParts.length > 0 ? appendParts.join("\n\n") : undefined;

			const promptTools = buildSystemPromptToolMetadata(toolMap as Map<string, AgentTool>);
			const promptResult = await buildSessionSystemPrompt({
				cwd: promptCwd,
				agentDir,
				tools: promptTools,
				toolNames: activeToolNames,
				contextFiles: [],
				skills: [],
				workspaceTree: {
					rootPath: promptCwd,
					rendered: "",
					agentsMdFiles: [],
					truncated: false,
					totalLines: 0,
				},
				activeRepoContext: null,
				nonProjectCwd: null,
				personality: settings.get("personality"),
				renderMermaid: settings.get("tui.renderMermaid"),
				taskBatch: settings.get("agent.batch"),
				taskMaxConcurrency: settings.get("agent.maxConcurrency"),
				taskIrcEnabled: delegation.possible && toolMap.has("irc"),
				eagerTasks: delegation.preferred,
				eagerTasksAlways: delegation.required,
				agentNames: resolvedEnabledAgents,
				includeModelInPrompt: settings.get("includeModelInPrompt"),
				includeWorkspaceTree: false,
				inlineToolDescriptors: inlineEffective,
				nativeTools,
				intentField,
				mcpDiscoveryMode: discoveryEnabled && discoverableTools.length > 0,
				mcpDiscoveryServerSummaries: discoverableServerSummaries,
				resolvedAppendSystemPrompt,
				model: `${model.provider}/${model.id}`,
			});

			const systemPrompt = isolated
				? canonicalizeIsolatedSystemPrompt(promptResult.systemPrompt, tempConfigDir)
				: promptResult.systemPrompt;

			const normalizedAiTools: AiTool[] = normalizeTools(
				combinedTools.map(materializeToolWireFields),
				intentTracing,
				dialect,
				inlineEffective,
			);

			const messages: Message[] =
				options.messages && options.messages.length > 0
					? [...options.messages]
					: [{ role: "user", content: "Inspect the repository state.", timestamp: 1 }];

			const context: Context = {
				systemPrompt,
				messages,
				tools: normalizedAiTools,
			};

			const controller = new AbortController();
			const captured: { url: string | null; bodyJson: string | null; unexpectedError: Error | null } = {
				url: null,
				bodyJson: null,
				unexpectedError: null,
			};
			const captureFetch: FetchImpl = async (input, init) => {
				const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
				if (captured.bodyJson !== null) {
					const extraError = new UnexpectedNetworkEgressError(rawUrl);
					captured.unexpectedError = extraError;
					throw extraError;
				}
				let sanitizedUrl = rawUrl;
				try {
					const parsedUrl = new URL(rawUrl);
					if (parsedUrl.searchParams.has("key")) {
						parsedUrl.searchParams.delete("key");
						sanitizedUrl = parsedUrl.toString();
					}
				} catch {
					sanitizedUrl = rawUrl;
				}
				const bodyJson = decodeWireRequestBody(init?.body, init?.headers);
				captured.url = sanitizedUrl;
				captured.bodyJson = bodyJson;
				const intercepted = new PayloadCaptureInterceptError(sanitizedUrl, bodyJson);
				controller.abort(intercepted);
				throw intercepted;
			};

			const captureApiKey = model.api === "openai-codex-responses" ? createCaptureOnlyCodexJwt() : "capture-only";
			const captureModel: Model<Api> =
				model.api === "openai-codex-responses"
					? {
							...model,
							accountAccess: {
								...(model.accountAccess ?? {}),
								[CAPTURE_CODEX_ACCOUNT_ID]: { listed: true },
							},
						}
					: model;
			const eventStream = streamSimple(captureModel, context, {
				apiKey: captureApiKey,
				maxInFlightRequests: {},
				maxRetryDelayMs: 0,
				preferWebsockets: false,
				signal: controller.signal,
				fetch: captureFetch,
				...(options.fallbacks && options.fallbacks.length > 0
					? { fallbacks: options.fallbacks.map(entry => ({ model: entry.model })) }
					: {}),
			});
			const streamOutcome = await eventStream.result().catch((error: unknown) => error);
			if (captured.unexpectedError !== null) {
				throw captured.unexpectedError;
			}
			if (streamOutcome instanceof UnexpectedNetworkEgressError) {
				throw streamOutcome;
			}

			if (captured.bodyJson === null || captured.bodyJson.length === 0) {
				const detail =
					streamOutcome instanceof Error
						? streamOutcome.message
						: isRecord(streamOutcome) && typeof streamOutcome.errorMessage === "string"
							? streamOutcome.errorMessage
							: "";
				throw new Error(
					`Provider-bound capture intercepted no HTTP request body for ${model.provider}/${model.id} (${model.api})${detail ? `: ${detail}` : ""}.`,
				);
			}

			const measured = measureProviderBoundPayload({
				api: model.api,
				wireBodyJson: captured.bodyJson,
				encoding,
				modelListToolNames: options.modelListToolNames,
				fallbackModelId: model.id,
			});

			assertWireToolParity(normalizedAiTools, measured, nativeTools);

			const configuredServers = Array.from(
				new Set([
					...mcpToolSpecs.map(spec => spec.serverName),
					...Object.keys(options.mcpServerInstructions ?? {}),
				]),
			).sort(compareCodeUnits);

			const rawEditMode = normalizeEditMode(settings.get("edit.mode")) ?? "hashline";
			return {
				schemaVersion: PROVIDER_BOUND_CONTEXT_SCHEMA_VERSION,
				status: PROVIDER_BOUND_CONTEXT_STATUS,
				variantId,
				commit,
				dirty,
				provider: {
					provider: model.provider,
					api: model.api,
					modelId: model.id,
					wireModelId: measured.wireModelId,
					endpointUrl: captured.url,
				},
				tokenizer: {
					name: encoding,
					backend: "@veyyon/natives",
				},
				toolSet: {
					requestedTools: requestedToolNames ? [...requestedToolNames] : null,
					activeToolNames,
					wireToolNames: measured.tools.map(tool => tool.wireName),
					count: measured.tools.length,
				},
				settings: {
					editMode: rawEditMode,
					taskBatch: settings.get("agent.batch"),
					agentEnabled: agentsEnabled(settings),
					agentDelegation: delegationStrength(settings),
					asyncEnabled: settings.get("async.enabled"),
					inlineToolDescriptorsSetting: inlineSetting,
					inlineToolDescriptorsEffective: inlineEffective,
					intentTracing,
					includeModelInPrompt: settings.get("includeModelInPrompt"),
					toolsFormat: settings.get("tools.format"),
					nativeTools,
					overrides: overridesRecord,
				},
				roster: {
					enabledAgents: resolvedEnabledAgents,
					disabledAgents,
					defaultAgent,
					agentOverrides: extractRosterOverrides(settings),
				},
				mcpState: {
					discoveryMode: effectiveDiscoveryMode,
					discoveryEnabled,
					configuredServers,
					connectedServers: configuredServers,
					activeMcpTools: activeMcpSpecs.map(spec => spec.name).sort(compareCodeUnits),
					discoverableMcpTools: discoverableMcpSpecs.map(spec => spec.name).sort(compareCodeUnits),
					discoverableServerSummaries,
					serverInstructionsPresent: serverInstructionsText !== undefined,
				},
				totals: measured.totals,
				tools: measured.tools,
				wirePayloadSha256: measured.wirePayloadSha256,
				...(options.includeRawPayload ? { wirePayload: JSON.parse(captured.bodyJson) } : {}),
			};
		});
	} finally {
		if (prevCodexVersion === undefined) delete process.env.VEYYON_AI_CODEX_CLIENT_VERSION;
		else process.env.VEYYON_AI_CODEX_CLIENT_VERSION = prevCodexVersion;
		if (prevCodexWs === undefined) delete process.env.VEYYON_CODEX_WEBSOCKET;
		else process.env.VEYYON_CODEX_WEBSOCKET = prevCodexWs;
	}
}

interface IsolatedWorkerPayload {
	readonly variants: readonly ProviderBoundCaptureOptions[];
}

interface IsolatedWorkerResult {
	readonly ok: boolean;
	readonly captures?: readonly ProviderBoundContextCapture[];
	readonly error?: string;
}

async function runIsolatedCaptureBatchInWorker(
	variants: readonly ProviderBoundCaptureOptions[],
	repoRoot: string,
): Promise<ProviderBoundContextCapture[]> {
	const scratchParent = await resolveIsolatedScratchParent();
	const scratchBase = await fs.mkdtemp(path.join(scratchParent, "veyyon-provider-ctx-"));
	try {
		const subdirs = [
			"home",
			"config",
			path.join("config", "profiles", "default", "agent"),
			"cache",
			"state",
			"data",
			"tmp",
			"workspace",
			"bun-cache",
			path.join("appdata", "roaming"),
			path.join("appdata", "local"),
		];
		for (const dir of subdirs) {
			await fs.mkdir(path.join(scratchBase, dir), { recursive: true });
		}

		const workerEnv = buildIsolatedWorkerEnv(scratchBase);
		const evalCode =
			"import { runIsolatedCaptureWorkerFromStdin } from './tests/evals/engine/context/provider-bound-tool-context.ts'; await runIsolatedCaptureWorkerFromStdin();";

		const deferred = Promise.withResolvers<{ code: number | null; stdout: string; stderr: string }>();
		const child = spawn(process.execPath, ["-e", evalCode], {
			cwd: repoRoot,
			env: workerEnv,
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		});
		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];
		child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
		child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
		child.on("error", error => deferred.reject(error));
		child.on("close", code => {
			deferred.resolve({
				code,
				stdout: Buffer.concat(stdoutChunks).toString("utf8"),
				stderr: Buffer.concat(stderrChunks).toString("utf8"),
			});
		});

		const requestPayload: IsolatedWorkerPayload = { variants };
		child.stdin.end(JSON.stringify(requestPayload), "utf8");
		const { code, stdout, stderr } = await deferred.promise;

		const markerIndex = stdout.lastIndexOf(WORKER_RESPONSE_MARKER);
		if (markerIndex !== -1) {
			const jsonText = stdout.slice(markerIndex + WORKER_RESPONSE_MARKER.length).trim();
			const parsed = JSON.parse(jsonText) as IsolatedWorkerResult;
			if (parsed.ok && Array.isArray(parsed.captures)) {
				return [...parsed.captures];
			}
			throw new Error(parsed.error || `Isolated capture worker failed with exit code ${String(code)}.`);
		}
		throw new Error(
			`Isolated capture worker produced no response (exit=${String(code)}): ${stderr.trim() || stdout.trim() || "no output"}`,
		);
	} finally {
		await fs.rm(scratchBase, { recursive: true, force: true });
	}
}

/**
 * Worker entrypoint invoked by `captureProviderBoundToolContext` /
 * `captureToolContextMatrix` inside a clean subprocess whose `HOME`,
 * `USERPROFILE`, `VEYYON_CONFIG_DIR`, and `XDG_*` variables were configured
 * before `@veyyon/utils/dirs` froze its directory resolver at module load.
 */
export async function runIsolatedCaptureWorkerFromStdin(): Promise<void> {
	const chunks: Buffer[] = [];
	const deferred = Promise.withResolvers<string>();
	process.stdin.on("data", (chunk: Buffer) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
	process.stdin.on("end", () => deferred.resolve(Buffer.concat(chunks).toString("utf8")));
	process.stdin.on("error", error => deferred.reject(error));

	try {
		const raw = await deferred.promise;
		const payload = JSON.parse(raw) as IsolatedWorkerPayload;
		if (!isRecord(payload) || !Array.isArray(payload.variants)) {
			throw new Error("Isolated capture worker expected a JSON object with a variants array.");
		}
		const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..", "..");
		const tempConfigDir = process.env[ISOLATED_WORKER_CONFIG_DIR_KEY] ?? path.join(os.tmpdir(), "config");
		const tempWorkspaceDir = process.env[ISOLATED_WORKER_WORKSPACE_DIR_KEY] ?? path.join(os.tmpdir(), "workspace");
		const captures: ProviderBoundContextCapture[] = [];
		for (const variant of payload.variants) {
			const resolved = resolveAndValidateCaptureInputs(variant, repoRoot);
			captures.push(await runSingleCaptureInProcess(variant, resolved, tempConfigDir, tempWorkspaceDir));
		}
		const response: IsolatedWorkerResult = { ok: true, captures };
		const flushed = Promise.withResolvers<void>();
		process.stdout.write(`${WORKER_RESPONSE_MARKER}${JSON.stringify(response)}\n`, () => flushed.resolve());
		await flushed.promise;
		process.exit(0);
	} catch (error) {
		const response: IsolatedWorkerResult = {
			ok: false,
			error: error instanceof Error ? error.message : String(error),
		};
		const flushed = Promise.withResolvers<void>();
		process.stdout.write(`${WORKER_RESPONSE_MARKER}${JSON.stringify(response)}\n`, () => flushed.resolve());
		await flushed.promise;
		process.exit(1);
	}
}

/**
 * Assemble real coding-agent tools, system prompt, tool normalization, and
 * provider request serialization, intercepting the exact wire body at the
 * `fetch` boundary before any network call can occur.
 *
 * When `isolated !== false` (the default), executes inside a dedicated clean
 * subprocess whose `HOME`/`USERPROFILE`/`VEYYON_CONFIG_DIR`/`XDG_*` variables
 * are redirected before `@veyyon/utils` freezes its directory resolver at
 * module import time, guaranteeing zero writes to `~/.veyyon` and deterministic
 * cross-process SHA-256 hashes.
 */
export async function captureProviderBoundToolContext(
	options: ProviderBoundCaptureOptions,
): Promise<ProviderBoundContextCapture> {
	const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..", "..");
	const resolved = resolveAndValidateCaptureInputs(options, repoRoot);

	if (resolved.isolated && process.env[ISOLATED_WORKER_ENV_KEY] !== "1") {
		const normalizedOption: ProviderBoundCaptureOptions = {
			...options,
			commit: resolved.commit,
			dirty: resolved.dirty,
		};
		const [capture] = await runIsolatedCaptureBatchInWorker([normalizedOption], repoRoot);
		if (!capture) {
			throw new Error("Isolated capture worker returned no capture result.");
		}
		return capture;
	}

	const tempConfigDir = process.env[ISOLATED_WORKER_CONFIG_DIR_KEY] ?? path.join(os.tmpdir(), "veyyon-ctx-config");
	const tempWorkspaceDir =
		process.env[ISOLATED_WORKER_WORKSPACE_DIR_KEY] ?? path.join(os.tmpdir(), "veyyon-ctx-workspace");
	return await runSingleCaptureInProcess(options, resolved, tempConfigDir, tempWorkspaceDir);
}

export interface DefaultMatrixOptions {
	readonly model?: Model<Api> | string;
	readonly encoding?: NamedTokenizerEncoding;
	readonly commit?: string;
	readonly dirty?: boolean | null;
	readonly includeRawPayload?: boolean;
}

const SAMPLE_MCP_TOOLS: readonly SimulatedMcpTool[] = [
	{
		name: "mcp__docs__lookup",
		serverName: "docs",
		mcpToolName: "lookup",
		description: "Look up indexed engineering documentation pages by topic slug.",
		summary: "Look up engineering docs by topic",
		parameters: {
			type: "object",
			properties: {
				topic: { type: "string", description: "Topic slug to fetch" },
				maxSections: { type: "integer", description: "Maximum sections to return" },
			},
			required: ["topic"],
			additionalProperties: false,
		},
	},
	{
		name: "mcp__tracker__search_issues",
		serverName: "tracker",
		mcpToolName: "search_issues",
		description: "Search tracked engineering issues by status and label.",
		summary: "Search tracked issues by status and label",
		parameters: {
			type: "object",
			properties: {
				query: { type: "string", description: "Search query text" },
				state: { type: "string", enum: ["open", "closed", "all"] },
			},
			required: ["query"],
			additionalProperties: false,
		},
		discoverableOnly: true,
	},
];

/**
 * Standard variant matrix covering every `#696` runtime axis:
 * task batch vs flat mode, enabled-roster changes, edit modes, and MCP state.
 */
export function buildDefaultToolContextMatrix(options: DefaultMatrixOptions = {}): ProviderBoundCaptureOptions[] {
	const model = options.model ?? DEFAULT_CAPTURE_MODEL;
	const shared: Pick<ProviderBoundCaptureOptions, "model" | "encoding" | "commit" | "dirty" | "includeRawPayload"> = {
		model,
		encoding: options.encoding ?? DEFAULT_CAPTURE_ENCODING,
		commit: options.commit,
		dirty: options.dirty,
		includeRawPayload: options.includeRawPayload,
	};

	const variants: ProviderBoundCaptureOptions[] = [
		{
			...shared,
			variantId: "baseline-task-batch-hashline",
			settingsOverrides: {
				"agent.batch": true,
				"edit.mode": "hashline",
			},
		},
		{
			...shared,
			variantId: "task-flat-mode",
			settingsOverrides: {
				"agent.batch": false,
				"edit.mode": "hashline",
			},
		},
		{
			...shared,
			variantId: "roster-expanded",
			settingsOverrides: {
				"agent.batch": true,
				"edit.mode": "hashline",
				"agent.agents": {
					deep: { enabled: true },
					scout: { enabled: true },
					reviewer: { enabled: true },
					librarian: { enabled: true },
				},
			},
		},
		{
			...shared,
			variantId: "roster-disabled",
			settingsOverrides: {
				"agent.batch": true,
				"edit.mode": "hashline",
				"agent.agents": {
					deep: { enabled: false },
				},
			},
		},
	];

	for (const editMode of EDIT_MODES) {
		if (editMode === "hashline") continue;
		variants.push({
			...shared,
			variantId: `edit-mode-${editMode}`,
			settingsOverrides: {
				"agent.batch": true,
				"edit.mode": editMode,
			},
		});
	}

	variants.push({
		...shared,
		variantId: "mcp-active-and-discovery",
		settingsOverrides: {
			"agent.batch": true,
			"edit.mode": "hashline",
			"mcp.discoveryMode": true,
		},
		mcpTools: SAMPLE_MCP_TOOLS,
		mcpServerInstructions: {
			docs: "Use mcp__docs__lookup for internal architecture specifications.",
		},
	});

	return variants;
}

export async function captureToolContextMatrix(
	variants: readonly ProviderBoundCaptureOptions[],
): Promise<ProviderBoundContextCapture[]> {
	if (variants.length === 0) return [];
	const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..", "..");
	const resolvedList = variants.map(variant => resolveAndValidateCaptureInputs(variant, repoRoot));

	const inWorker = process.env[ISOLATED_WORKER_ENV_KEY] === "1";
	const isolatedIndices: number[] = [];
	const isolatedVariants: ProviderBoundCaptureOptions[] = [];
	for (let index = 0; index < variants.length; index += 1) {
		const variant = variants[index];
		const resolved = resolvedList[index];
		if (!variant || !resolved) continue;
		if (resolved.isolated && !inWorker) {
			isolatedIndices.push(index);
			isolatedVariants.push({
				...variant,
				commit: resolved.commit,
				dirty: resolved.dirty,
			});
		}
	}

	const results: Array<ProviderBoundContextCapture | undefined> = new Array(variants.length);
	if (isolatedVariants.length > 0) {
		const workerCaptures = await runIsolatedCaptureBatchInWorker(isolatedVariants, repoRoot);
		for (let i = 0; i < isolatedIndices.length; i += 1) {
			const targetIndex = isolatedIndices[i];
			if (targetIndex !== undefined) {
				results[targetIndex] = workerCaptures[i];
			}
		}
	}

	for (let index = 0; index < variants.length; index += 1) {
		if (results[index] !== undefined) continue;
		const variant = variants[index];
		if (!variant) continue;
		results[index] = await captureProviderBoundToolContext(variant);
	}

	return results.filter((entry): entry is ProviderBoundContextCapture => entry !== undefined);
}

/**
 * Compute exact before/after wire deltas across totals and individual wire tools.
 * Refuses captures measured with different tokenizers so deltas stay apples-to-apples.
 * Compares content SHA-256 hashes (not only counts) so same-length edits report "changed".
 */
export function diffProviderBoundCaptures(
	before: ProviderBoundContextCapture,
	after: ProviderBoundContextCapture,
): ProviderBoundCaptureDiff {
	if (before.tokenizer.name !== after.tokenizer.name) {
		throw new Error(
			`Cannot diff captures with mismatched tokenizers: "${before.tokenizer.name}" vs "${after.tokenizer.name}".`,
		);
	}
	const beforeByName = new Map<string, ProviderToolMeasurement>(before.tools.map(tool => [tool.wireName, tool]));
	const afterByName = new Map<string, ProviderToolMeasurement>(after.tools.map(tool => [tool.wireName, tool]));
	const allNames = Array.from(new Set([...beforeByName.keys(), ...afterByName.keys()])).sort(compareCodeUnits);

	const tools: ProviderToolMeasurementDelta[] = allNames.map(wireName => {
		const prev = beforeByName.get(wireName) ?? null;
		const next = afterByName.get(wireName) ?? null;
		const prevTotal = prev?.total ?? zeroTextMeasurement();
		const nextTotal = next?.total ?? zeroTextMeasurement();
		const prevDesc = prev?.description ?? zeroTextMeasurement();
		const nextDesc = next?.description ?? zeroTextMeasurement();
		const prevSchema = prev?.schema ?? zeroTextMeasurement();
		const nextSchema = next?.schema ?? zeroTextMeasurement();
		const totalDelta = diffMeasurement(prevTotal, nextTotal);
		const descriptionDelta = diffMeasurement(prevDesc, nextDesc);
		const schemaDelta = diffMeasurement(prevSchema, nextSchema);
		const sameContent =
			prev !== null &&
			next !== null &&
			prev.wireSha256 === next.wireSha256 &&
			prev.inlinedInventorySha256 === next.inlinedInventorySha256;
		const status: ProviderToolMeasurementDelta["status"] =
			prev === null ? "added" : next === null ? "removed" : sameContent ? "unchanged" : "changed";
		return {
			wireName,
			status,
			before: prev,
			after: next,
			totalDelta,
			descriptionDelta,
			schemaDelta,
		};
	});

	return {
		beforeVariantId: before.variantId,
		afterVariantId: after.variantId,
		tokenizer: before.tokenizer.name,
		beforePayloadSha256: before.wirePayloadSha256,
		afterPayloadSha256: after.wirePayloadSha256,
		payloadChanged: before.wirePayloadSha256 !== after.wirePayloadSha256,
		totalsDelta: {
			systemText: diffMeasurement(before.totals.systemText, after.totals.systemText),
			descriptions: diffMeasurement(before.totals.descriptions, after.totals.descriptions),
			schemas: diffMeasurement(before.totals.schemas, after.totals.schemas),
			modelLists: diffMeasurement(before.totals.modelLists, after.totals.modelLists),
			returnedData: diffMeasurement(before.totals.returnedData, after.totals.returnedData),
			inlinedToolInventory: diffMeasurement(before.totals.inlinedToolInventory, after.totals.inlinedToolInventory),
			conversationMessages: diffMeasurement(before.totals.conversationMessages, after.totals.conversationMessages),
			wirePayloadTotal: diffMeasurement(before.totals.wirePayloadTotal, after.totals.wirePayloadTotal),
		},
		tools,
	};
}

function corpusToolNamesForWireTool(wireName: string, allWireNames: ReadonlySet<string>): readonly string[] {
	const names: string[] = [wireName];
	if (wireName === "apply_patch" && !allWireNames.has("edit")) {
		names.push("edit");
	} else if (wireName === "edit" && !allWireNames.has("apply_patch")) {
		names.push("apply_patch");
	}
	return names;
}

/**
 * Select candidate tool descriptions for trimming using verified failure
 * frequency from the `#695` feedback partition AND measured provider-bound
 * context — never length alone, and never from an unfrozen corpus.
 *
 * Maps canonical `edit` corpus entries to wire name `apply_patch` when running
 * in `apply_patch` edit mode (and vice versa) so failure counts are preserved
 * across edit wire aliases. Fails closed until `#695` freezes exactly 100 unique
 * verified cases across all four categories with whole-family 20/20/60 isolation.
 */
export function selectFailureBackedToolCandidates(
	input: SelectToolDescriptionCandidatesInput,
): ToolDescriptionSelectionPlan {
	const validated = validateToolFailureCollectionReport(input.cases, input.report);
	if (!input.report.partitioned || input.report.splitSeed === null) {
		throw new Error(
			"Cannot select a tool description for trimming: #695 collection report is still unpartitioned/unfrozen.",
		);
	}
	if (input.report.splitSeed !== input.seed) {
		throw new Error(
			`Selection seed "${input.seed}" does not match collection report splitSeed "${input.report.splitSeed}".`,
		);
	}

	const frozen: FrozenToolFailureCorpus = freezeToolFailureCorpus(validated.cases, input.seed);
	if (
		input.report.corpusHash !== undefined &&
		input.report.corpusHash !== null &&
		input.report.corpusHash !== frozen.corpusHash
	) {
		throw new Error(
			`Collection report corpusHash "${input.report.corpusHash}" does not match computed hash "${frozen.corpusHash}".`,
		);
	}

	const feedbackIds = new Set<string>(frozen.splits.feedback.map(task => task.id));
	const failuresByTool = new Map<string, { count: number; families: Set<string> }>();
	for (const entry of validated.cases) {
		if (!feedbackIds.has(entry.id)) continue;
		if (entry.category === "ordinary-work") continue;
		const toolName = entry.input.call.tool;
		let bucket = failuresByTool.get(toolName);
		if (!bucket) {
			bucket = { count: 0, families: new Set<string>() };
			failuresByTool.set(toolName, bucket);
		}
		bucket.count += 1;
		bucket.families.add(entry.incidentFamily);
	}

	const allWireNames = new Set<string>(input.capture.tools.map(tool => tool.wireName));
	const candidates: ToolDescriptionCandidateRank[] = [];
	for (const tool of input.capture.tools) {
		let totalCount = 0;
		const families = new Set<string>();
		for (const lookupName of corpusToolNamesForWireTool(tool.wireName, allWireNames)) {
			const bucket = failuresByTool.get(lookupName);
			if (!bucket) continue;
			totalCount += bucket.count;
			for (const family of bucket.families) families.add(family);
		}
		if (totalCount === 0) continue;
		candidates.push({
			wireName: tool.wireName,
			verifiedFeedbackFailures: totalCount,
			incidentFamilies: Array.from(families).sort(compareCodeUnits),
			description: tool.description,
			inlinedDescription: tool.inlinedDescription,
			schema: tool.schema,
			total: tool.total,
		});
	}

	candidates.sort(
		(left, right) =>
			right.verifiedFeedbackFailures - left.verifiedFeedbackFailures ||
			right.description.tokens +
				right.inlinedDescription.tokens -
				(left.description.tokens + left.inlinedDescription.tokens) ||
			right.total.tokens - left.total.tokens ||
			compareCodeUnits(left.wireName, right.wireName),
	);

	return {
		corpusHash: frozen.corpusHash,
		splitSeed: frozen.seed,
		feedbackCaseCount: frozen.splits.feedback.length,
		captureVariantId: input.capture.variantId,
		captureCommit: input.capture.commit,
		candidates,
	};
}

function formatMeasurementRow(label: string, m: TextMeasurement, labelWidth: number): string {
	return (
		`  ${label.padEnd(labelWidth)}  ${String(m.tokens).padStart(7)} tok  ` +
		`${String(m.utf8Bytes).padStart(8)} B  ${String(m.chars).padStart(8)} chars`
	);
}

export function renderProviderBoundContextReport(captures: readonly ProviderBoundContextCapture[]): string {
	const lines: string[] = [];
	for (const capture of captures) {
		if (lines.length > 0) lines.push("");
		lines.push(
			`=== ${capture.variantId} (${capture.provider.provider}/${capture.provider.modelId}, api=${capture.provider.api}, tokenizer=${capture.tokenizer.name}) ===`,
		);
		lines.push(
			`commit=${capture.commit}${capture.dirty ? " (dirty)" : ""} sha256=${capture.wirePayloadSha256.slice(0, 12)} ` +
				`edit=${capture.settings.editMode} taskBatch=${capture.settings.taskBatch} ` +
				`roster=[${capture.roster.enabledAgents.join(",")}] ` +
				`mcpActive=${capture.mcpState.activeMcpTools.length} mcpDiscoverable=${capture.mcpState.discoverableMcpTools.length}`,
		);
		lines.push("Totals (disjoint buckets; systemText excludes modelLists and inlinedToolInventory):");
		const bucketWidth = 22;
		lines.push(formatMeasurementRow("systemText", capture.totals.systemText, bucketWidth));
		lines.push(formatMeasurementRow("descriptions", capture.totals.descriptions, bucketWidth));
		lines.push(formatMeasurementRow("schemas", capture.totals.schemas, bucketWidth));
		lines.push(formatMeasurementRow("modelLists", capture.totals.modelLists, bucketWidth));
		lines.push(formatMeasurementRow("returnedData", capture.totals.returnedData, bucketWidth));
		lines.push(formatMeasurementRow("inlinedToolInventory", capture.totals.inlinedToolInventory, bucketWidth));
		lines.push(formatMeasurementRow("conversationMessages", capture.totals.conversationMessages, bucketWidth));
		lines.push(formatMeasurementRow("wirePayloadTotal", capture.totals.wirePayloadTotal, bucketWidth));

		const hasInlined = capture.tools.some(tool => tool.inlinedInventory.tokens > 0);
		const sortedTools = [...capture.tools].sort(
			(left, right) =>
				right.total.tokens + right.inlinedInventory.tokens - (left.total.tokens + left.inlinedInventory.tokens) ||
				compareCodeUnits(left.wireName, right.wireName),
		);
		const nameWidth = Math.max("tool".length, ...sortedTools.map(tool => tool.wireName.length));
		lines.push("");
		if (hasInlined) {
			lines.push(
				`  ${"tool".padEnd(nameWidth)}  ${"kind".padEnd(10)}  ${"descTok".padStart(7)}  ${"inlTok".padStart(7)}  ${"schTok".padStart(7)}  ${"totTok".padStart(7)}  ${"totBytes".padStart(8)}  ${"totChars".padStart(8)}`,
			);
			for (const tool of sortedTools) {
				lines.push(
					`  ${tool.wireName.padEnd(nameWidth)}  ${tool.wireKind.slice(0, 10).padEnd(10)}  ` +
						`${String(tool.description.tokens).padStart(7)}  ${String(tool.inlinedInventory.tokens).padStart(7)}  ` +
						`${String(tool.schema.tokens).padStart(7)}  ${String(tool.total.tokens).padStart(7)}  ` +
						`${String(tool.total.utf8Bytes).padStart(8)}  ${String(tool.total.chars).padStart(8)}`,
				);
			}
		} else {
			lines.push(
				`  ${"tool".padEnd(nameWidth)}  ${"kind".padEnd(10)}  ${"descTok".padStart(7)}  ${"schTok".padStart(7)}  ${"totTok".padStart(7)}  ${"totBytes".padStart(8)}  ${"totChars".padStart(8)}`,
			);
			for (const tool of sortedTools) {
				lines.push(
					`  ${tool.wireName.padEnd(nameWidth)}  ${tool.wireKind.slice(0, 10).padEnd(10)}  ` +
						`${String(tool.description.tokens).padStart(7)}  ${String(tool.schema.tokens).padStart(7)}  ` +
						`${String(tool.total.tokens).padStart(7)}  ${String(tool.total.utf8Bytes).padStart(8)}  ` +
						`${String(tool.total.chars).padStart(8)}`,
				);
			}
		}
	}
	return `${lines.join("\n")}\n`;
}
