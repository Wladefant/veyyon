import { $flag } from "@veyyon/utils/env";
import type { FetchImpl } from "@veyyon/utils/tls-fetch";
import { errorMessage } from "@veyyon/utils/type-guards";
import { normalizeBaseUrl } from "@veyyon/utils/url";
import { canonicalizeEfforts, isEffort } from "../effort";
import { parseKnownModel, semverEqual } from "../identity/classify";
import {
	codexContextWindowFloor,
	codexCostPatch,
	codexLongContextCost,
	codexServiceTierCost,
	resolveCodexMaxContextWindow,
} from "../provider-models/codex-subscription";
import type { CyberAccessProgram, ModelAccountAccess, ModelReasoningOptions, ModelSpec } from "../types";
import { discoveryFetch, toArray, toBoolean, toFields, toFiniteNumber, toNonEmptyString } from "../utils";
import {
	CODEX_BASE_URL,
	codexWorkspaceHash,
	getCodexAccountId,
	OPENAI_HEADER_VALUES,
	OPENAI_HEADERS,
} from "../wire/codex";
import { getCodexClientVersion, refreshCodexClientVersion } from "../wire/codex-version";
import { type DiscoveryFailure, type DiscoveryHooks, readDiscoveryJson } from "./failure";

// On the official host /models is the ChatGPT web roster, not a Codex fallback.
const OFFICIAL_PATHS = ["/codex/models"];
const CUSTOM_PATHS = ["/codex/models", "/models"];
/**
 * Codex assumes a GPT-5-class pair, not the Claude-class one three sibling discovery modules assume. Prefixed
 * with the provider because these were declared as bare `DEFAULT_CONTEXT_WINDOW` / `DEFAULT_MAX_TOKENS`, the same
 * names those siblings used for 200_000 / 64_000, and one name meaning two values in one directory is how a
 * reader carries the wrong number across a file boundary.
 */
const CODEX_DEFAULT_CONTEXT_WINDOW = 272_000;
const CODEX_DEFAULT_MAX_TOKENS = 128_000;
/**
 * GPT-5.6 luna/sol/terra hard context capacity. OpenAI's Codex model registry
 * declares context_window = max_context_window = 372000 (#5705), but Codex
 * discovery under-reports it — omitting the field for some accounts and
 * actively returning 272000 for others (#6259). Applied as a floor for these
 * SKUs so the reported/absent value never regresses the real window.
 */
const GPT_5_6_CONTEXT_WINDOW = 372_000;

/**
 * The Codex model list, read field by field.
 *
 * There is no schema library here. The three schemas this file declared marked every field
 * `unknown` and then coerced it by hand anyway, so all they contributed was arktype's 362ms
 * module evaluation on a launch path that reaches this file through the provider descriptor
 * table. The field readers live in `../utils` and are shared with the four sibling readers.
 */
interface CodexModelEntry {
	slug?: unknown;
	id?: unknown;
	display_name?: unknown;
	context_window?: unknown;
	max_context_window?: unknown;
	default_reasoning_level?: unknown;
	supported_reasoning_levels?: unknown;
	model_messages?: unknown;
	input_modalities?: unknown;
	visibility?: unknown;
	priority?: unknown;
	prefer_websockets?: unknown;
	use_responses_lite?: unknown;
	supports_reasoning_effort_updates?: unknown;
	apply_patch_tool_type?: unknown;
	available_access_programs?: unknown;
}

interface NormalizedCodexModel {
	model: ModelSpec<"openai-codex-responses">;
	priority: number;
}

/**
 * Fetch options for OpenAI Codex model discovery.
 */
export interface CodexModelDiscoveryOptions {
	/** OAuth access token used for `Authorization: Bearer ...`. */
	accessToken: string;
	/**
	 * ChatGPT account id value used for `chatgpt-account-id` header. Without it the endpoint answers for the
	 * account the access token names.
	 */
	accountId?: string;
	/** Base URL for Codex backend. Defaults to `https://chatgpt.com/backend-api`. */
	baseUrl?: string;
	/** Optional client version attached as `client_version` query parameter. */
	clientVersion?: string;
	/** Optional endpoint path candidates. Defaults to `/codex/models`, then `/models` on custom hosts only. */
	paths?: readonly string[];
	/** Additional headers merged on top of required Codex headers. */
	headers?: Record<string, string>;
	/** Abort signal for network request cancellation. */
	signal?: AbortSignal;
	/** Optional fetch implementation override for tests. */
	fetchFn?: FetchImpl;
	/**
	 * Called with the reason each route attempt produced nothing.
	 *
	 * The same channel every reader in this package uses. This reader tries a LIST of routes (`/codex/models`
	 * then `/models`) and `continue`d past every failure, so an expired OAuth token and a backend that has
	 * retired both routes ended in the same bare `null`. Reporting per route is what makes them tellable
	 * apart: a 401 on both routes is a credential problem, a 404 on both is a protocol change.
	 * Never called on success, including a route that succeeds with no usable models.
	 */
	onFailure?: DiscoveryHooks["onFailure"];
}

/**
 * Normalized Codex discovery response.
 */
export interface CodexModelDiscoveryResult {
	models: ModelSpec<"openai-codex-responses">[];
	etag?: string;
}

/**
 * Fetches model metadata from Codex backend and normalizes it for pi model management.
 *
 * Returns `null` when no supported model-list route can be fetched/parsed.
 * Returns `{ models: [] }` when a route succeeds but yields no usable models.
 */
export async function fetchCodexModels(options: CodexModelDiscoveryOptions): Promise<CodexModelDiscoveryResult | null> {
	const fetchFn = discoveryFetch(options.fetchFn);
	const baseUrl = normalizeBaseUrl(options.baseUrl, CODEX_BASE_URL);
	const official = baseUrl === CODEX_BASE_URL;
	const paths = normalizePaths(options.paths, official ? OFFICIAL_PATHS : CUSTOM_PATHS);
	const clientVersion = normalizeClientVersion(options.clientVersion) ?? getCodexClientVersion();
	if (official && !options.clientVersion && !options.signal?.aborted) refreshCodexClientVersion();
	const headers = buildCodexHeaders(options, clientVersion);
	const listingAccountId = codexListingAccountId(options.accessToken, options.accountId);

	let sawSuccessfulResponse = false;
	for (const path of paths) {
		if (options.signal?.aborted) return null;
		const requestUrl = buildModelsUrl(baseUrl, path, clientVersion);
		const report = (stage: DiscoveryFailure["stage"], detail: string): void =>
			options.onFailure?.({ stage, url: requestUrl, detail });
		let response: Response;
		try {
			response = await fetchFn(requestUrl, {
				method: "GET",
				headers,
				signal: options.signal,
			});
		} catch (error) {
			// `continue` moves on to the next route, which is right; the attempt used to leave no trace at all.
			report("request", errorMessage(error));
			continue;
		}

		const payload = await readDiscoveryJson(response, report);
		if (payload === undefined) continue;

		const models = normalizeCodexModels(payload, baseUrl, listingAccountId);
		if (models === null) {
			report("payload", "response holds no model list this reader recognizes");
			continue;
		}
		if ($flag("VEYYON_CODEX_DIAGNOSTICS")) {
			process.stderr.write(
				`${JSON.stringify({
					event: "codex.discovery",
					version: headers.get(OPENAI_HEADERS.VERSION),
					clientVersion: new URL(requestUrl).searchParams.get("client_version"),
					workspaceHash: codexWorkspaceHash(listingAccountId),
					count: models.length,
					astra: models.some(model => model.id === "gpt-6.3-astra"),
				})}\n`,
			);
		}
		sawSuccessfulResponse = true;
		const etag = getResponseEtag(response.headers);
		return etag ? { models, etag } : { models };
	}
	return sawSuccessfulResponse ? { models: [] } : null;
}

/** The account a listing is for: the `chatgpt-account-id` header's, else the account the access token names. */
function codexListingAccountId(accessToken: string, accountId: string | undefined): string | undefined {
	return accountId?.trim() ? accountId : getCodexAccountId(accessToken);
}

/** One signed-in ChatGPT account Codex discovery lists. */
export interface CodexDiscoveryAccount {
	/** OAuth access token used for `Authorization: Bearer ...`. */
	accessToken: string;
	/** The `chatgpt-account-id` header. Without it the endpoint answers for the account the token names. */
	accountId?: string;
}

/** Options for listing several accounts: every per-account option except the credential. */
export interface CodexAccountsDiscoveryOptions extends Omit<CodexModelDiscoveryOptions, "accessToken" | "accountId"> {
	accounts: readonly CodexDiscoveryAccount[];
}

/**
 * Lists every account's models and merges the listings into one model list.
 *
 * Each account is listed the models its tier may use, so the result is the union of every listing, ordered
 * as one listing is. Every model records, for every account whose listing answered, whether that account
 * is listed it and the programs it is offered (see {@link Model.accountAccess}). The first listing that
 * includes a model supplies its other fields. An account listed twice is listed once.
 * A listing whose account is unknown adds its models with no entry.
 * Null when any listing fails, so an authoritative refresh cannot erase another account's models.
 */
export async function fetchCodexAccountModels(
	options: CodexAccountsDiscoveryOptions,
): Promise<ModelSpec<"openai-codex-responses">[] | null> {
	const listed: Record<string, true> = {};
	const accounts = options.accounts.filter(account => {
		const accountId = codexListingAccountId(account.accessToken, account.accountId);
		if (accountId === undefined) return true;
		if (listed[accountId]) return false;
		listed[accountId] = true;
		return true;
	});
	const listings = await Promise.all(
		accounts.map(async account => ({
			accountId: codexListingAccountId(account.accessToken, account.accountId),
			result: await fetchCodexModels({ ...options, accessToken: account.accessToken, accountId: account.accountId }),
		})),
	);
	if (listings.some(listing => listing.result === null)) return null;
	const answered = listings.filter(listing => listing.result !== null);
	if (answered.length === 0) return null;

	const enumerated = answered.flatMap(listing => (listing.accountId === undefined ? [] : [listing.accountId]));
	const merged = new Map<string, ModelSpec<"openai-codex-responses">>();
	const access = new Map<string, Record<string, ModelAccountAccess>>();
	for (const { result } of answered) {
		for (const model of result!.models) {
			if (!merged.has(model.id)) merged.set(model.id, model);
			if (model.accountAccess === undefined) continue;
			const entries = access.get(model.id) ?? {};
			Object.assign(entries, model.accountAccess);
			access.set(model.id, entries);
		}
	}

	const models: ModelSpec<"openai-codex-responses">[] = [];
	for (const [id, model] of merged) {
		if (enumerated.length === 0) {
			models.push(model);
			continue;
		}
		const entries = access.get(id) ?? {};
		const accountAccess: Record<string, ModelAccountAccess> = {};
		for (const accountId of enumerated) accountAccess[accountId] = entries[accountId] ?? { listed: false };
		models.push({ ...model, accountAccess });
	}
	return models;
}

function normalizePaths(paths: readonly string[] | undefined, defaults: string[]): string[] {
	if (!paths || paths.length === 0) {
		return defaults;
	}
	const normalized = paths
		.map(path => path.trim())
		.filter(path => path.length > 0)
		.map(path => (path.startsWith("/") ? path : `/${path}`));
	return normalized.length > 0 ? normalized : defaults;
}

function buildModelsUrl(baseUrl: string, path: string, clientVersion: string | undefined): string {
	const url = new URL(`${baseUrl}${path}`);
	if (clientVersion && clientVersion.trim().length > 0) {
		url.searchParams.set("client_version", clientVersion.trim());
	}
	return url.toString();
}

function buildCodexHeaders(options: CodexModelDiscoveryOptions, clientVersion: string): Headers {
	const headers = new Headers(options.headers);
	headers.set("Authorization", `Bearer ${options.accessToken}`);
	if (options.accountId && options.accountId.trim().length > 0) {
		headers.set(OPENAI_HEADERS.ACCOUNT_ID, options.accountId);
	}
	headers.set(OPENAI_HEADERS.BETA, OPENAI_HEADER_VALUES.BETA_RESPONSES);
	headers.set(OPENAI_HEADERS.ORIGINATOR, OPENAI_HEADER_VALUES.ORIGINATOR_CODEX);
	headers.set(OPENAI_HEADERS.VERSION, clientVersion);
	headers.set("accept", "application/json");
	return headers;
}

function normalizeClientVersion(value: unknown): string | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	const trimmed = value.trim();
	if (!/^\d+\.\d+\.\d+$/.test(trimmed)) {
		return undefined;
	}
	return trimmed;
}

function normalizeCodexModels(
	payload: unknown,
	baseUrl: string,
	listingAccountId: string | undefined,
): ModelSpec<"openai-codex-responses">[] | null {
	const fields = toFields(payload);
	if (!fields) {
		return null;
	}
	// A list field that is present and not an array is a response shape this reader does not
	// know, not an empty list: answering `[]` would report "the account has no models".
	if (fields.models !== undefined && !Array.isArray(fields.models)) {
		return null;
	}
	if (fields.data !== undefined && !Array.isArray(fields.data)) {
		return null;
	}

	const entries = toArray(fields.models) ?? toArray(fields.data) ?? [];
	const normalized: NormalizedCodexModel[] = [];
	for (const entry of entries) {
		const model = normalizeCodexModelEntry(entry, baseUrl, listingAccountId);
		if (model) {
			normalized.push(model);
		}
	}

	normalized.sort((left, right) => {
		if (left.priority !== right.priority) {
			return left.priority - right.priority;
		}
		return left.model.id.localeCompare(right.model.id);
	});

	return normalized.map(item => item.model);
}

function normalizeCodexModelEntry(
	entry: unknown,
	baseUrl: string,
	listingAccountId: string | undefined,
): NormalizedCodexModel | null {
	const payload: CodexModelEntry | undefined = toFields(entry);
	if (!payload) {
		return null;
	}

	const slug = toNonEmptyString(payload.slug) ?? toNonEmptyString(payload.id);
	if (!slug) {
		return null;
	}

	const visibility = toNonEmptyString(payload.visibility)?.toLowerCase();
	if (visibility === "hide" || visibility === "hidden") {
		return null;
	}

	const name = toNonEmptyString(payload.display_name) ?? slug;
	// GPT-5.6 luna/sol/terra have a 372000 hard window, but Codex discovery
	// under-reports it: for some accounts the field is omitted, for others it is
	// actively returned as 272000 (#6259). Treat GPT_5_6_CONTEXT_WINDOW as a
	// floor for these SKUs so neither the omission nor the active under-report
	// regresses the real capacity; other models honor the reported value with
	// the generic 272000 fallback.
	const parsed = parseKnownModel(slug);
	const isGpt56 = parsed.family === "openai" && semverEqual(parsed.version, "5.6");
	const reportedContextWindow = toPositiveInt(payload.context_window);
	// luna/sol/terra additionally floor at the 1M window OpenAI enabled for
	// subscription Codex (2026-08-16) while the registry still reports 272000.
	const familyWindow = isGpt56
		? Math.max(GPT_5_6_CONTEXT_WINDOW, reportedContextWindow ?? 0)
		: (reportedContextWindow ?? CODEX_DEFAULT_CONTEXT_WINDOW);
	const contextWindow = Math.max(familyWindow, codexContextWindowFloor(slug) ?? 0);
	const maxContextWindow = resolveCodexMaxContextWindow(slug, toPositiveInt(payload.max_context_window) ?? undefined);
	const longContextCost = codexLongContextCost(slug);
	const costPatch = codexCostPatch(slug);
	const maxTokens = Math.min(CODEX_DEFAULT_MAX_TOKENS, contextWindow);
	const levels = Array.isArray(payload.supported_reasoning_levels)
		? payload.supported_reasoning_levels.map(level =>
				toNonEmptyString(typeof level === "string" ? level : toFields(level)?.effort)?.toLowerCase(),
			)
		: undefined;
	const defaultLevel = toNonEmptyString(payload.default_reasoning_level)?.toLowerCase();
	const reasoning =
		(!!defaultLevel && defaultLevel !== "none") || !!levels?.some(level => !!level && level !== "none");
	const persistentTurnBudget = parsePersistentTurnBudget(payload.model_messages);
	const reasoningOptions = reasoning ? declaredReasoningOptions(levels) : undefined;

	const input = normalizeInputModalities(payload.input_modalities);
	const preferWebsockets = toBoolean(payload.prefer_websockets) === true;
	const supportsConfigurationUpdate = toBoolean(payload.supports_reasoning_effort_updates);
	const useResponsesLite = toBoolean(payload.use_responses_lite) === true;
	const applyPatchToolType = toNonEmptyString(payload.apply_patch_tool_type)?.toLowerCase();
	const priority = toFiniteNumber(payload.priority) ?? Number.MAX_SAFE_INTEGER;
	const accountAccess = readAccountAccess(payload.available_access_programs, listingAccountId);

	return {
		priority,
		model: {
			id: slug,
			name,
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl,
			reasoning,
			input,
			// This endpoint publishes no pricing, so the zeros mean "not told", not "free".
			cost: costPatch ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			...(costPatch === undefined ? { pricing: "unknown" as const } : {}),
			contextWindow,
			...(maxContextWindow !== undefined ? { maxContextWindow } : {}),
			serviceTierCost: codexServiceTierCost(slug),
			...(longContextCost !== undefined ? { longContextCost } : {}),
			maxTokens,
			...(preferWebsockets ? { preferWebsockets: true } : {}),
			...(useResponsesLite ? { useResponsesLite: true } : {}),
			...(levels !== undefined && { supportsPersistentThinking: levels.includes("persistent") }),
			...(persistentTurnBudget && { persistentTurnBudget }),
			...(supportsConfigurationUpdate !== undefined ? { compat: { supportsConfigurationUpdate } } : {}),
			...(reasoningOptions !== undefined ? { reasoningOptions } : {}),
			...(applyPatchToolType === "freeform" || applyPatchToolType === "function" ? { applyPatchToolType } : {}),
			...(priority !== Number.MAX_SAFE_INTEGER ? { priority } : {}),
			...(accountAccess !== undefined ? { accountAccess } : {}),
		},
	};
}

const CYBER_ACCESS_PROGRAMS: Record<CyberAccessProgram, true> = {
	standard: true,
	daybreak_blue: true,
	daybreak_red: true,
};

/**
 * The listing account's {@link ModelAccountAccess} entry for a model its listing includes, built from
 * `available_access_programs`. A `cyber` value that is not a list leaves `cyber` absent rather than
 * empty, because an empty list is a statement that the caller may select nothing. Program names this
 * reader does not know are dropped, as codex-rs drops them, so a new server program cannot hide the
 * ones it does know. Undefined when the listing account is unknown, because an entry is keyed by it.
 */
function readAccountAccess(
	value: unknown,
	listingAccountId: string | undefined,
): Record<string, ModelAccountAccess> | undefined {
	if (listingAccountId === undefined) return undefined;
	const listed = toArray(toFields(value)?.cyber);
	const cyber = listed?.filter(
		(program): program is CyberAccessProgram =>
			typeof program === "string" && Object.hasOwn(CYBER_ACCESS_PROGRAMS, program),
	);
	return { [listingAccountId]: { listed: true, ...(cyber !== undefined ? { cyber } : {}) } };
}

function isPositiveU32(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 0xffff_ffff;
}

function parsePersistentTurnBudget(messages: unknown): ModelSpec["persistentTurnBudget"] {
	const timing = toFields(toFields(messages)?.persistent_turn_budget);
	const budgetSeconds = timing?.budget_seconds;
	const refresh = timing?.refresh_interval_seconds;
	if (!isPositiveU32(budgetSeconds)) return undefined;
	return { budgetSeconds, ...(isPositiveU32(refresh) && { refreshIntervalSeconds: refresh }) };
}

/**
 * The effort ladder the endpoint declares through `supported_reasoning_levels`.
 * That list is the one authority on which efforts a Codex SKU accepts: GPT-5.5
 * stops at xhigh, GPT-6 Astra and GPT-Reserve go to max, and nothing about the
 * id says which. A level Veyyon has no name for (`ultra`) is dropped from a
 * mixed list the same way `mapModelsDevReasoningOptions` drops one, so the
 * declared surface survives until the tier is learned. A list with no known
 * level declares nothing, and the row falls back to the generator overlay.
 */
function declaredReasoningOptions(
	levels: readonly (string | undefined)[] | undefined,
): ModelReasoningOptions | undefined {
	const efforts = levels?.filter(isEffort);
	return efforts?.length ? { efforts: canonicalizeEfforts(efforts) } : undefined;
}

function normalizeInputModalities(inputModalities: unknown): ("text" | "image" | "video")[] {
	if (!Array.isArray(inputModalities)) {
		return ["text", "image"];
	}

	const set = new Set<"text" | "image" | "video">();
	for (const modality of inputModalities) {
		const normalized = toNonEmptyString(modality)?.toLowerCase();
		if (normalized === "text" || normalized === "image" || normalized === "video") {
			set.add(normalized);
		}
	}

	if (set.size === 0) {
		return ["text", "image"];
	}

	const canonical: ("text" | "image" | "video")[] = ["text", "image", "video"];
	return canonical.filter(modality => set.has(modality));
}

function getResponseEtag(headers: Headers): string | undefined {
	const etag = headers.get("etag");
	if (!etag) {
		return undefined;
	}
	const trimmed = etag.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function toPositiveInt(value: unknown): number | null {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		return null;
	}
	if (value <= 0) {
		return null;
	}
	return Math.trunc(value);
}
