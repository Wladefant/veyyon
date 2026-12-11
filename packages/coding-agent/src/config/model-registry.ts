import { createHash } from "node:crypto";
import * as path from "node:path";
import type { ApiKeyResolver, FetchImpl } from "@veyyon/ai";
import { registerCustomApi, unregisterCustomApis } from "@veyyon/ai/api-registry";
import type { AuthStorage, OAuthCredential } from "@veyyon/ai/auth-storage";
import {
	isNeonRoute,
	NEON_API,
	NEON_MODEL,
	NEON_NAME,
	NEON_PROVIDER,
	readNeonRegistration,
} from "@veyyon/ai/neon-registration";
import { registerOAuthProvider, unregisterOAuthProviders } from "@veyyon/ai/oauth";
import type { OAuthCredentials, OAuthLoginCallbacks } from "@veyyon/ai/oauth/types";
import type { Api, Context, Model, ModelSpec, SimpleStreamOptions, ThinkingConfig } from "@veyyon/ai/types";
import type { AssistantMessageEventStream } from "@veyyon/ai/utils/event-stream";
import { buildModel } from "@veyyon/catalog/build";
import { resolveSessionContextWindow } from "@veyyon/catalog/context-window";
import { isVertexExpressOpenAIUrl } from "@veyyon/catalog/hosts";
import { modelCacheStamp, readModelCache } from "@veyyon/catalog/model-cache";
import { createModelManager, type ModelManagerOptions, type ModelRefreshStrategy } from "@veyyon/catalog/model-manager";
import { bundledCatalogDigest, getBundledModels, getBundledProviders } from "@veyyon/catalog/models";
import {
	googleAntigravityModelManagerOptions,
	googleGeminiCliModelManagerOptions,
	type OpenAICodexAccount,
	openAICodexModelCacheProviderId,
	openaiCodexModelManagerOptions,
	PROVIDER_DESCRIPTORS,
} from "@veyyon/catalog/provider-models";
import { modelKind } from "@veyyon/catalog/types";
import { collapseBuiltModelVariants, resolveVariantAlias } from "@veyyon/catalog/variant-collapse";
import { CODEX_CLIENT_VERSION } from "@veyyon/catalog/wire/codex";
import {
	DAY_MS,
	errorMessage,
	getModelDbPath,
	HOUR_MS,
	isBunTestRuntime,
	logger,
	wrapFetchForExtraCa,
} from "@veyyon/utils";
import { redactUrlForLog } from "../mcp/json-rpc";
import { type ApiKeyResolverModel, type ApiKeyResolverOptions, createApiKeyResolver } from "./api-key-resolver";
import { isAuthenticated, kNoAuth } from "./auth-state";
import type { ConfigError, ConfigFile } from "./config-file";
import { describeConfigEnvReference, isConfigValueCommand } from "./config-value-resolution";
import { createLiveConfigHeaders, resolveConfigHeaders } from "./live-config-headers";
import {
	DISCOVERY_DEFAULT_MAX_TOKENS,
	type DiscoveryContext,
	type DiscoveryProviderConfig,
	discoverLlamaCppModelRuntimeMetadata,
	discoverModelsByProviderType,
	getImplicitOllamaBaseUrl,
	getOllamaContextLengthOverride,
	normalizeLiteLLMDiscoveryBaseUrl,
} from "./model-discovery";
import {
	applyModelOverride,
	applyModelOverrides,
	applyModelPatch,
	applyProviderCompat,
	buildCustomModelOverlay,
	type CustomModelDefinitionLike,
	type CustomModelOverlay,
	finalizeCustomModel,
	type ModelPatch,
	mergeCompat,
	resolveModelOverrideWithAliases,
} from "./model-patch";
import { parseModelString, resolveProviderModelReference, stripThinkingSelector } from "./model-resolver";
import { ModelsConfigFile, type ProviderValidationModel, validateProviderConfiguration } from "./models-config";
import type { ModelOverride, ModelsConfig, ProviderAuthMode } from "./models-config-schema";
import { resolveConfigValueSync } from "./resolve-config-value-sync";
import { REGISTRY_SNAPSHOT_VERSION, readStaticModelStage, writeStaticModelStage } from "./resolved-model-stage";
import { disabledProviderIds, settings } from "./settings-instance";

const SPECIAL_MODEL_MANAGER_PROVIDER_IDS: readonly string[] = [
	"google-antigravity",
	"google-gemini-cli",
	"openai-codex",
];

const STARTUP_MODEL_CACHE_PROVIDER_IDS: readonly string[] = [
	...PROVIDER_DESCRIPTORS.map(descriptor => descriptor.providerId),
	...SPECIAL_MODEL_MANAGER_PROVIDER_IDS,
];

// Sentinels for local-only OAuth tokens — declared inline to avoid loading
// provider modules at startup. Must match packages/ai/src/registry/llama-cpp.ts,
// packages/ai/src/registry/lm-studio.ts, and packages/ai/src/registry/vllm.ts.
const LOCAL_PROVIDER_PLACEHOLDERS = new Set<string>(["llama-cpp-local", "lm-studio-local", "vllm-local"]);

/**
 * Hard bound for extension-provided fetchDynamicModels to prevent indefinite hangs
 * during runtime provider discovery. Uses a cancellable manual timer (not AbortSignal.timeout)
 * so a successful fast path does not leave an armed timeout signal for concurrent GC.
 */
const RUNTIME_DYNAMIC_MODEL_FETCH_TIMEOUT_MS = 15_000;
// Built-in discovery preflight mirror of the catalog model-manager's private
// cache timings (model-manager.ts: DEFAULT_CACHE_TTL_MS / NON_AUTHORITATIVE_RETRY_MS).
// Built-in descriptors never override cacheTtlMs, so agreeing with these values
// makes the OAuth-refresh preflight fire exactly when the manager will fetch.
const BUILT_IN_DISCOVERY_CACHE_TTL_MS = 2 * HOUR_MS;
const BUILT_IN_DISCOVERY_NON_AUTHORITATIVE_RETRY_MS = 5 * 60 * 1000;
function isDiscoveryBearerApiKey(apiKey: string | undefined | null): apiKey is string {
	return isAuthenticated(apiKey) && !LOCAL_PROVIDER_PLACEHOLDERS.has(apiKey);
}

/**
 * The local runtimes veyyon probes without being told to, and how each one is spelled.
 *
 * ONE TABLE, because there used to be three near-identical `if` blocks and the discovery
 * severity split reads what they set. A fourth runtime added as a fourth block would get
 * the loopback-refusal treatment by accident rather than by decision, and no test could
 * see it: `a-provider-nobody-configured-does-not-warn.test.ts` sweeps this list, so a new
 * row is exercised the moment it lands and an unexercised row fails.
 *
 * `baseUrl` is a function because two of the three read the environment, and reading it at
 * module load would pin whatever the process started with.
 */
interface ImplicitLocalRuntime {
	readonly provider: string;
	readonly api: Api;
	readonly baseUrl: () => string;
	readonly discovery: "ollama" | "llama.cpp" | "lm-studio";
	/**
	 * `unless-authenticated` is llama.cpp's: it accepts a key, so a stored one means the
	 * endpoint is not keyless and the discovery probe has to send it.
	 */
	readonly keyless: "always" | "unless-authenticated";
}

const IMPLICIT_LOCAL_RUNTIMES: readonly ImplicitLocalRuntime[] = [
	{
		provider: "ollama",
		api: "openai-responses",
		baseUrl: getImplicitOllamaBaseUrl,
		discovery: "ollama",
		keyless: "always",
	},
	{
		provider: "llama.cpp",
		api: "openai-responses",
		baseUrl: () => Bun.env.LLAMA_CPP_BASE_URL || "http://127.0.0.1:8080",
		discovery: "llama.cpp",
		keyless: "unless-authenticated",
	},
	{
		provider: "lm-studio",
		api: "openai-completions",
		baseUrl: () => Bun.env.LM_STUDIO_BASE_URL || "http://127.0.0.1:1234/v1",
		discovery: "lm-studio",
		keyless: "always",
	},
];

/** Every implicit local runtime's id, for a sweep that has to cover all of them. */
export const IMPLICIT_LOCAL_RUNTIME_IDS: readonly string[] = IMPLICIT_LOCAL_RUNTIMES.map(runtime => runtime.provider);

/**
 * Whether a URL addresses this machine.
 *
 * The wildcard bind addresses count: a client URL of `http://0.0.0.0:8080` is how a local
 * server that binds every interface is reached, and it is this machine either way. A
 * hostname is matched whole rather than by prefix, because `127.example.com` is a legal
 * remote name and a prefix test silences a remote endpoint's failures.
 */
function isLoopbackUrl(url: string | undefined): boolean {
	if (!url) return false;
	let hostname: string;
	try {
		hostname = new URL(url).hostname.toLowerCase();
	} catch {
		return false;
	}
	// `URL.hostname` keeps the brackets on an IPv6 literal.
	if (hostname === "localhost" || hostname.endsWith(".localhost")) return true;
	if (hostname === "[::1]" || hostname === "[::]" || hostname === "::1" || hostname === "::") return true;
	if (hostname === "0.0.0.0") return true;
	return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname);
}

/**
 * Whether a discovery failure means nothing answered, as opposed to something answering badly.
 *
 * The distinction is the whole severity decision, and it has to be read out of text: by the
 * time a failure reaches the reporter it is a formatted message, with the provider's own
 * wording in it. Bun's fetch says "Unable to connect", node says `ECONNREFUSED`, and a
 * probe that gave up says it failed to connect.
 */
function isConnectionRefusalError(error: string): boolean {
	return /unable to connect|econnrefused|connection refused|ehostunreach|enetunreach|econnreset|failed to connect/i.test(
		error,
	);
}

/**
 * Wraps an extension-provided fetchDynamicModels call with a hard timeout.
 * Uses a cancellable manual timer (not AbortSignal.timeout) so that a fast
 * successful path does not leave an armed timeout signal for concurrent GC.
 * The inner fetcher does not receive a signal (extension contract has none).
 */
async function withRuntimeDynamicModelsTimeout<T>(timeoutMs: number, run: () => Promise<T>): Promise<T> {
	const { promise: timeoutPromise, reject: timeoutReject } = Promise.withResolvers<never>();
	const timer = setTimeout(() => {
		timeoutReject(new Error(`fetchDynamicModels timed out after ${timeoutMs}ms`));
	}, timeoutMs);
	try {
		return await Promise.race([run(), timeoutPromise]);
	} finally {
		clearTimeout(timer);
	}
}

/** Provider override config (baseUrl, headers, apiKey, compat, transport) without custom models */
interface ProviderOverride {
	baseUrl?: string;
	headers?: Record<string, string>;
	apiKey?: string;
	authHeader?: boolean;
	compat?: ModelSpec<Api>["compat"];
	transport?: Model<Api>["transport"];
}

/**
 * Merge a freshly discovered model with the matching bundled/configured entry
 * (or a runtime provider override when no bundled entry exists).
 *
 * `baseUrl` resolution priority:
 *   1. User-set `providerOverride.baseUrl` (explicit override in models.json)
 *   2. Discovered baseUrl (xiaomi `tp-` token-plan keys resolve to
 *      `token-plan-sgp.xiaomimimo.com` at discovery time)
 *   3. Existing bundled baseUrl (the host baked into `models.json`)
 *
 * `transport` resolution priority:
 *   1. `providerOverride.transport` (e.g. `pi-native` for auth-gateway users)
 *   2. `existing.transport` (carried over from boot-time override application)
 *   3. `model.transport` (rarely set — discovery defaults omit it)
 *
 * Without (1), the user's override would lose to discovery; without (2)
 * preferred over (3), the bundled `api.xiaomimimo.com` would shadow the
 * tp- token-plan host and produce 401s on the first stream call.
 * Without explicit transport propagation, an openrouter (or any) entry
 * marked `transport: pi-native` in models.yml silently reverts to the
 * default openai-completions transport after the background catalog
 * refresh — so the first `/model` switch after boot hits the raw OpenAI
 * chat-completions URL instead of the gateway's `/v1/pi/stream` (#2555).
 * See `xiaomi-tp-discovery-merge.test.ts` and the `refresh()` baseUrl-override
 * regression in `model-registry.test.ts`.
 */
export function mergeDiscoveredModel<TApi extends Api>(
	model: Model<TApi>,
	existing: Model<Api> | undefined,
	providerOverride?: Pick<ProviderOverride, "baseUrl" | "headers" | "transport">,
): Model<TApi> {
	if (existing) {
		const supportsTools = model.supportsTools ?? existing.supportsTools;
		return buildModel({
			...model,
			baseUrl: providerOverride?.baseUrl ?? model.baseUrl ?? existing.baseUrl,
			headers: existing.headers ? { ...existing.headers, ...model.headers } : model.headers,
			transport: providerOverride?.transport ?? existing.transport ?? model.transport,
			...(supportsTools !== undefined ? { supportsTools } : {}),
			compat: model.compatConfig,
		} as ModelSpec<TApi>);
	}
	if (providerOverride) {
		return buildModel({
			...model,
			baseUrl: providerOverride.baseUrl ?? model.baseUrl,
			headers: providerOverride.headers ? { ...model.headers, ...providerOverride.headers } : model.headers,
			...(providerOverride.transport !== undefined ? { transport: providerOverride.transport } : {}),
			compat: model.compatConfig,
		} as ModelSpec<TApi>);
	}
	return model;
}

const AUTHORITATIVE_RUNTIME_CATALOG_PROVIDERS = new Set<string>(
	PROVIDER_DESCRIPTORS.filter(descriptor => descriptor.dynamicModelsAuthoritative).map(
		descriptor => descriptor.providerId,
	),
);

function isAuthoritativeProjectCatalogModel(model: Model<Api>): boolean {
	return (
		model.provider === "google-vertex" &&
		model.api === "openai-completions" &&
		isVertexExpressOpenAIUrl(model.baseUrl)
	);
}

function providersWithAuthoritativeProjectCatalog(models: readonly Model<Api>[]): Set<string> {
	const providers = new Set<string>();
	for (const model of models) {
		if (isAuthoritativeProjectCatalogModel(model)) {
			providers.add(model.provider);
		}
	}
	return providers;
}

function dropProviderModels(models: readonly Model<Api>[], providers: ReadonlySet<string>): Model<Api>[] {
	return models.filter(model => !providers.has(model.provider));
}

/**
 * Merge `incoming` entries into a copy of `base`, keyed by `provider`+`id`.
 * Matches are replaced with `combine(existing, entry)`; new entries are
 * appended as `combine(undefined, entry)`.
 */
function mergeByModelKey<T extends { provider: string; id: string }>(
	base: readonly Model<Api>[],
	incoming: readonly T[],
	combine: (existing: Model<Api> | undefined, entry: T) => Model<Api>,
): Model<Api>[] {
	const merged = base.slice();
	const indexByKey = new Map<string, number>();
	for (let i = 0; i < merged.length; i += 1) {
		indexByKey.set(`${merged[i].provider}\u0000${merged[i].id}`, i);
	}
	for (const entry of incoming) {
		const key = `${entry.provider}\u0000${entry.id}`;
		const existingIndex = indexByKey.get(key);
		if (existingIndex !== undefined) {
			merged[existingIndex] = combine(merged[existingIndex], entry);
		} else {
			merged.push(combine(undefined, entry));
			indexByKey.set(key, merged.length - 1);
		}
	}
	return merged;
}

interface BuiltInDiscoveryResult {
	models: Model<Api>[];
	authoritativeProviders: Set<string>;
	hardFailure: boolean;
}

export type ProviderDiscoveryStatus = "idle" | "ok" | "empty" | "cached" | "unavailable" | "unauthenticated";

export interface ProviderDiscoveryState {
	provider: string;
	status: ProviderDiscoveryStatus;
	optional: boolean;
	stale: boolean;
	fetchedAt?: number;
	models: string[];
	error?: string;
}

/** Result of loading custom models config. */
interface CustomModelsResult {
	models?: CustomModelOverlay[];
	overrides?: Map<string, ProviderOverride>;
	modelOverrides?: Map<string, Map<string, ModelOverride>>;
	keylessProviders?: Set<string>;
	discoverableProviders?: DiscoveryProviderConfig[];
	configuredProviders?: Set<string>;
	error?: ConfigError;
	found: boolean;
}

interface CommandApiKeyResolution {
	configured: boolean;
	value?: string;
	fallback?: boolean;
}

function extractGoogleOAuthToken(value: string | undefined): string | undefined {
	if (!isAuthenticated(value)) return undefined;
	try {
		const parsed = JSON.parse(value) as { token?: unknown };
		if (Object.hasOwn(parsed, "token")) {
			if (typeof parsed.token !== "string") {
				return undefined;
			}
			const token = parsed.token.trim();
			return token.length > 0 ? token : undefined;
		}
	} catch {
		// OAuth values for Google providers are expected to be JSON, but custom setups may already provide raw token.
	}
	return value;
}

function getOAuthCredentialsForProvider(authStorage: AuthStorage, provider: string): OAuthCredential[] {
	const providerEntry = authStorage.getAll()[provider];
	if (!providerEntry) {
		return [];
	}
	const entries = Array.isArray(providerEntry) ? providerEntry : [providerEntry];
	return entries.filter((entry): entry is OAuthCredential => entry.type === "oauth");
}

/**
 * Resolves all Codex OAuth accounts, refreshing each once. Codex discovery
 * fetches per account and unions results. Returns null on refresh failure
 * to preserve previous/bundled models.
 */
async function resolveCodexDiscoveryAccounts(
	authStorage: AuthStorage,
	resolvedAccessToken: string,
): Promise<OpenAICodexAccount[] | null> {
	const accesses = await authStorage.getOAuthAccesses("openai-codex");
	const accounts: OpenAICodexAccount[] = [];
	for (const access of accesses) {
		if (!access.ok) return null;
		accounts.push({
			accessToken: access.accessToken,
			accountId: access.accountId,
		});
	}
	if (!accounts.some(account => account.accessToken === resolvedAccessToken)) {
		const matchingCredential = getOAuthCredentialsForProvider(authStorage, "openai-codex").find(
			credential => credential.access === resolvedAccessToken,
		);
		accounts.push({
			accessToken: resolvedAccessToken,
			accountId: matchingCredential?.accountId,
		});
	}
	return accounts;
}
function resolveCodexAccountFingerprint(authStorage: AuthStorage, fallbackKey?: string): string {
	const accounts = authStorage.listOAuthAccounts("openai-codex");
	const identifiers = accounts.map(a => a.accountId ?? a.email ?? a.credentialId ?? String(a.position)).sort();
	if (
		fallbackKey &&
		!getOAuthCredentialsForProvider(authStorage, "openai-codex").some(c => c.access === fallbackKey)
	) {
		identifiers.push(`bearer:${Bun.hash(fallbackKey).toString(36)}`);
	}
	return identifiers.length > 0 ? Bun.hash(identifiers.join("\u0000")).toString(36) : "empty";
}

/**
 * Project a built model back to spec shape for the model-manager/cache
 * boundary: sparse compat comes from `compatConfig`, never from the resolved
 * record.
 */
function toModelSpec<TApi extends Api>(model: Model<TApi>): ModelSpec<TApi> {
	return { ...model, compat: model.compatConfig } as ModelSpec<TApi>;
}

function normalizeSuppressedSelector(
	selector: string,
	hasLiveModel?: (provider: string, id: string) => boolean,
): string {
	const trimmed = selector.trim();
	if (!trimmed) return trimmed;
	const parsed = parseModelString(trimmed, {
		allowMaxSuffix: true,
		allowAutoAlias: true,
		isLiteralModelId: (provider, id) => hasLiveModel?.(provider, id) === true,
	});
	if (!parsed) return trimmed;
	// Retired effort-tier variant ids normalize to their collapsed logical id
	// so persisted suppressions keyed by raw member ids still bind.
	const aliasId = resolveVariantAlias(parsed.provider, parsed.id);
	return `${parsed.provider}/${aliasId ?? parsed.id}`;
}

/**
 * Whether extended context is enabled in the loaded settings.
 */
function isExtendedContextEnabled(): boolean {
	try {
		return settings.get("extendedContext");
	} catch {
		return false;
	}
}

interface ConfiguredProviderApiKey {
	readonly keyConfig: string;
	readonly fallback: boolean;
}
/**
 * Model registry - loads and manages models, resolves API keys via AuthStorage.
 */
export class ModelRegistry {
	#models?: Model<Api>[];
	#providerModels: Map<string, Model<Api>[]> = new Map();
	#cachedStandardByProvider: Map<string, Model<Api>[]> = new Map();
	#cachedDiscoveriesByProvider: Map<string, Model<Api>[]> = new Map();
	#cachedAuthoritativeProviders: Set<string> = new Set();
	#customProviderApiKeys: Map<string, ConfiguredProviderApiKey> = new Map();
	#keylessProviders: Set<string> = new Set();
	#discoverableProviders: DiscoveryProviderConfig[] = [];
	#customModelOverlays: CustomModelOverlay[] = [];
	#providerOverrides: Map<string, ProviderOverride> = new Map();
	#modelOverrides: Map<string, Map<string, ModelOverride>> = new Map();
	#configError: ConfigError | undefined = undefined;
	#modelsConfigFile: ConfigFile<ModelsConfig>;
	#lastStaticLoadMtime: number | null = null;
	#registeredProviderSources: Set<string> = new Set();
	#providerDiscoveryStates: Map<string, ProviderDiscoveryState> = new Map();
	#cacheDbPath?: string;
	#snapshotIo: boolean;
	#suppressedSelectors: Map<string, number> = new Map();
	#backgroundRefresh?: Promise<void>;
	#refreshQueue: Promise<void> = Promise.resolve();
	#lastSpawnPreflightAt = 0;
	#lastSpawnPreflightFailure: string | undefined;
	#spawnRefreshFlight?: {
		mode: "preflight" | "forced";
		key: string;
		promise: Promise<string | undefined>;
	};
	#forcedSpawnRefreshes = new Map<
		string,
		{ refreshedAt: number; failure: string | undefined; catalogStamp: string }
	>();
	#lastDiscoveryWarnings: Map<string, string> = new Map();
	// Runtime extension model overlays — persist across refresh() cycles so that
	// models registered by extensions survive the model selector's offline reload.
	#runtimeModelOverlays: CustomModelOverlay[] = [];
	// Context windows the provider itself reported, keyed `${provider}/${id}`.
	// Outrank catalog/discovery values, which are a guess for gateway models the
	// catalog predates. Survive refresh() for the same reason the overlays do.
	#providerReportedWindows: Map<string, number> = new Map();
	#runtimeProviderApiKeys: Map<string, ConfiguredProviderApiKey> = new Map();
	#runtimeProviderOverrides: Map<string, ProviderOverride> = new Map();
	#runtimeProvidersBySource: Map<string, Set<string>> = new Map();
	#runtimeProviderSourceByName: Map<string, string> = new Map();
	// Runtime model managers registered by extensions via fetchDynamicModels.
	// Keyed by provider name; use the same SQLite cache path as builtins.
	#runtimeModelManagers: Map<string, { options: ModelManagerOptions<Api>; sourceId: string }> = new Map();
	#fetch: FetchImpl;

	#resolveCommandBackedApiKey(provider: string): CommandApiKeyResolution {
		const config = this.#customProviderApiKeys.get(provider);
		if (!config || !isConfigValueCommand(config.keyConfig)) return { configured: false };
		const { keyConfig, fallback } = config;
		const value = resolveConfigValueSync(keyConfig, `API key for provider "${provider}"`);
		if (value) {
			this.authStorage.setConfigApiKey(provider, value, config);
			return { configured: true, value, fallback };
		}
		this.authStorage.removeConfigApiKey(provider);
		return { configured: true, fallback };
	}

	#installProviderApiKey(provider: string, config: ConfiguredProviderApiKey): void {
		const { keyConfig } = config;
		this.#customProviderApiKeys.set(provider, config);
		const resolved = resolveConfigValueSync(keyConfig, `API key for provider "${provider}"`);
		if (resolved) {
			this.authStorage.setConfigApiKey(provider, resolved, config);
		} else if (isConfigValueCommand(keyConfig) || describeConfigEnvReference(keyConfig)) {
			// The config names a source that produced nothing — a failing command or an
			// unset variable. Whatever was installed for this provider before is not what
			// the config says now, so it is dropped rather than kept and sent.
			this.authStorage.removeConfigApiKey(provider);
		}
	}

	/**
	 * @param authStorage - Auth storage for API key resolution
	 *
	 * Sync constructor — indexes static provider layers so lookups resolve on demand
	 * immediately. Production boot paths SHOULD prefer {@link ModelRegistry.create}
	 * so the YAML/JSONC migration step lands off the event loop's hot path before the
	 * first `tryLoad()` runs.
	 */
	constructor(
		readonly authStorage: AuthStorage,
		modelsPath?: string,
		options?: { fetch?: FetchImpl; snapshotIo?: boolean },
	) {
		this.#fetch =
			options?.fetch ??
			(isBunTestRuntime()
				? () => Promise.reject(new Error("network disabled in model-registry runtime test"))
				: wrapFetchForExtraCa(fetch));
		this.#snapshotIo = options?.snapshotIo ?? !isBunTestRuntime();
		this.#modelsConfigFile = ModelsConfigFile.relocate(modelsPath);
		this.#cacheDbPath = modelsPath ? path.join(path.dirname(modelsPath), "models.db") : undefined;
		// Set up fallback resolver for custom provider API keys
		this.authStorage.setFallbackResolver(provider => {
			const keyConfig = this.#customProviderApiKeys.get(provider)?.keyConfig;
			if (!keyConfig) return undefined;
			return resolveConfigValueSync(keyConfig, `API key for provider "${provider}"`);
		});
		// Each Codex account is listed the models its tier may use, so selection sorts an account its listing
		// left out after every account that may use the model.
		this.authStorage.setModelAccountAccessResolver(
			(provider, modelId) => this.find(provider, modelId)?.accountAccess,
		);
		// Load models synchronously in constructor.
		this.#loadModels();
		// This snapshot is current until the spawn freshness TTL elapses.
		this.#lastSpawnPreflightAt = Date.now();
	}

	/**
	 * Reload models from disk (built-in + custom config).
	 */
	async refresh(strategy: ModelRefreshStrategy = "online-if-uncached"): Promise<void> {
		await this.#withSerializedRefresh(async () => {
			this.#reloadStaticModels();
			this.#suppressedSelectors.clear();
			await this.#refreshRuntimeDiscoveries(strategy);
			this.#lastSpawnPreflightAt = Date.now();
			this.#lastSpawnPreflightFailure = undefined;
		});
	}

	async #withSerializedRefresh<T>(operation: () => Promise<T>): Promise<T> {
		const previous = this.#refreshQueue;
		const { promise, resolve } = Promise.withResolvers<void>();
		this.#refreshQueue = promise;
		await previous;
		try {
			return await operation();
		} finally {
			resolve();
		}
	}

	refreshInBackground(strategy: ModelRefreshStrategy = "online-if-uncached"): void {
		if (this.#backgroundRefresh) {
			return;
		}
		const refreshPromise = this.refresh(strategy)
			.catch(error => {
				logger.warn("background model refresh failed", {
					error: errorMessage(error),
				});
			})
			.finally(() => {
				if (this.#backgroundRefresh === refreshPromise) {
					this.#backgroundRefresh = undefined;
				}
			});
		this.#backgroundRefresh = refreshPromise;
	}

	async refreshProvider(providerId: string, strategy: ModelRefreshStrategy = "online"): Promise<void> {
		await this.#withSerializedRefresh(async () => {
			this.#reloadStaticModels();
			for (const selector of this.#suppressedSelectors.keys()) {
				if (selector.startsWith(`${providerId}/`)) {
					this.#suppressedSelectors.delete(selector);
				}
			}
			await this.#refreshRuntimeDiscoveries(strategy, new Set([providerId]));
		});
	}

	/**
	 * Refresh discovery state for long-lived child resolution without clearing
	 * active cooldowns. A short interval also bounds repeated absent-model probes.
	 */
	async refreshForSpawn(selectors: readonly string[], options?: { force?: boolean }): Promise<string | undefined> {
		const now = Date.now();
		for (const [selector, until] of this.#suppressedSelectors) {
			if (until <= now) this.#suppressedSelectors.delete(selector);
		}
		const ttl = 5 * 60 * 1000;
		for (const [key, result] of this.#forcedSpawnRefreshes) {
			if (now - result.refreshedAt >= ttl) this.#forcedSpawnRefreshes.delete(key);
		}
		const forced = options?.force === true;
		const key = [...new Set(selectors.map(stripThinkingSelector))].sort().join("\u0000");
		const flight = this.#spawnRefreshFlight;
		if (flight) {
			if (!forced || (flight.mode === "forced" && flight.key === key)) return flight.promise;
			await flight.promise;
			return this.refreshForSpawn(selectors, options);
		}
		if (forced) {
			const cached = this.#forcedSpawnRefreshes.get(key);
			if (cached) {
				const currentStamp = modelCacheStamp(this.#cacheDbPath ?? getModelDbPath(), { ttlMs: DAY_MS });
				if (currentStamp !== "unreadable" && currentStamp === cached.catalogStamp) return cached.failure;
				this.#forcedSpawnRefreshes.delete(key);
			}
		} else if (now - this.#lastSpawnPreflightAt < ttl) {
			return this.#lastSpawnPreflightFailure;
		}
		const mode = forced ? "forced" : "preflight";
		const refreshPromise = this.#refreshForSpawnNow(forced)
			.then(failure => {
				if (forced) {
					this.#forcedSpawnRefreshes.set(key, {
						refreshedAt: Date.now(),
						failure,
						catalogStamp: modelCacheStamp(this.#cacheDbPath ?? getModelDbPath(), { ttlMs: DAY_MS }),
					});
					if (failure === undefined) this.#lastSpawnPreflightFailure = undefined;
				} else {
					this.#lastSpawnPreflightAt = Date.now();
					this.#lastSpawnPreflightFailure = failure;
				}
				return failure;
			})
			.finally(() => {
				if (this.#spawnRefreshFlight?.promise === refreshPromise) this.#spawnRefreshFlight = undefined;
			});
		this.#spawnRefreshFlight = { mode, key, promise: refreshPromise };
		return refreshPromise;
	}

	async #refreshForSpawnNow(force: boolean): Promise<string | undefined> {
		return this.#withSerializedRefresh(async () => {
			const previousModels = this.#models;
			const previousProviderModels = new Map<string, Model<Api>[]>(
				[...this.#providerModels].map(([provider, models]) => [provider, [...models]]),
			);
			const previousStandard = new Map<string, Model<Api>[]>(
				[...this.#cachedStandardByProvider].map(([provider, models]) => [provider, [...models]]),
			);
			const previousDiscoveries = new Map<string, Model<Api>[]>(
				[...this.#cachedDiscoveriesByProvider].map(([provider, models]) => [provider, [...models]]),
			);
			try {
				this.#reloadStaticModels();
				const builtInFailure = await this.#refreshRuntimeDiscoveries(force ? "online" : "online-if-uncached");
				if (
					builtInFailure ||
					[...this.#providerDiscoveryStates.values()].some(
						state =>
							state.error !== undefined &&
							this.#shouldWarnOnDiscoveryFailure(state.provider, undefined, state.error),
					)
				) {
					return "Model discovery failed; cached catalog data was retained.";
				}
			} catch {
				this.#models = previousModels;
				this.#providerModels = previousProviderModels;
				this.#cachedStandardByProvider = previousStandard;
				this.#cachedDiscoveriesByProvider = previousDiscoveries;
				logger.warn("spawn model discovery refresh failed; keeping the previous catalog snapshot");
				return "Model discovery failed; the previous catalog snapshot was retained.";
			}
			return undefined;
		});
	}

	/**
	 * Refresh dynamic metadata that can appear only after a local model loads.
	 */
	async refreshSelectedModelMetadata(model: Model<Api>): Promise<Model<Api>> {
		const isLlamaCppDiscovery = this.#discoverableProviders.some(
			providerConfig => providerConfig.provider === model.provider && providerConfig.discovery.type === "llama.cpp",
		);
		if (!isLlamaCppDiscovery) {
			return model;
		}
		const runtimeMetadata = await discoverLlamaCppModelRuntimeMetadata(model, this.#nonResolvingDiscoveryContext());
		if (runtimeMetadata === undefined) {
			return this.find(model.provider, model.id) ?? model;
		}
		const { contextWindow, maxTokens, input } = runtimeMetadata;
		const current = this.find(model.provider, model.id) ?? model;
		const override = this.#resolveLiveModelOverride(current);
		const customModel = this.#resolveLiveCustomModelOverlay(current);
		const patch: ModelPatch = {};
		if (
			contextWindow !== undefined &&
			override?.contextWindow === undefined &&
			customModel?.contextWindow === undefined &&
			current.contextWindow !== contextWindow
		) {
			patch.contextWindow = contextWindow;
		}
		const effectiveContextWindow =
			override?.contextWindow ??
			customModel?.contextWindow ??
			patch.contextWindow ??
			current.contextWindow ??
			contextWindow;
		if (maxTokens !== undefined && effectiveContextWindow !== undefined) {
			const effectiveMaxTokens = Math.min(maxTokens, effectiveContextWindow);
			if (
				override?.maxTokens === undefined &&
				customModel?.maxTokens === undefined &&
				current.maxTokens !== effectiveMaxTokens
			) {
				patch.maxTokens = effectiveMaxTokens;
			}
		}
		if (
			input !== undefined &&
			override?.input === undefined &&
			customModel?.input === undefined &&
			(current.input.length !== input.length || current.input.some((value, index) => value !== input[index]))
		) {
			patch.input = input;
		}
		if (patch.contextWindow === undefined && patch.maxTokens === undefined && patch.input === undefined) {
			return current;
		}
		const patched = applyModelPatch(current, patch, "merge");
		if (this.#models !== undefined) {
			this.#models = this.#models.map(candidate =>
				candidate.provider === current.provider && candidate.id === current.id ? patched : candidate,
			);
			this.#reindexProviderModelsFromGlobal();
		} else {
			const provider = current.provider;
			const models = this.#getProviderModels(provider);
			this.#providerModels.set(
				provider,
				models.map(candidate =>
					candidate.provider === current.provider && candidate.id === current.id ? patched : candidate,
				),
			);
		}
		return patched;
	}

	/**
	 * Discover models for providers registered at runtime via `fetchDynamicModels`
	 * (extension providers). Merges the discovered catalog into the existing model
	 * set without reloading static models, so dynamically-discovered models from
	 * other providers are preserved. No-op when no runtime providers are registered.
	 *
	 * Drives the same SQLite model cache as built-in providers, so the default
	 * `online-if-uncached` strategy fetches at most once per cache TTL (24 h).
	 */
	async refreshRuntimeProviders(
		strategy: ModelRefreshStrategy = "online-if-uncached",
		providerId?: string,
	): Promise<void> {
		if (this.#runtimeModelManagers.size === 0) {
			return;
		}
		const providerIds = providerId
			? this.#runtimeModelManagers.has(providerId)
				? new Set([providerId])
				: new Set<string>()
			: new Set(this.#runtimeModelManagers.keys());
		if (providerIds.size === 0) return;
		await this.#withSerializedRefresh(async () => {
			await this.#refreshRuntimeDiscoveries(strategy, providerIds);
		});
	}

	#reloadStaticModels(): void {
		const currentMtime = this.#modelsConfigFile.getMtimeMs();
		if (currentMtime !== null && currentMtime === this.#lastStaticLoadMtime) {
			// Models config unchanged since last load; reloading would be redundant.
			return;
		}
		this.#modelsConfigFile.invalidate();
		this.#customProviderApiKeys.clear();
		this.#keylessProviders.clear();
		this.#discoverableProviders = [];
		// Drop config-sourced apiKeys from AuthStorage before reload; entries
		// removed from models.yml must actually disappear from the resolver, not
		// linger from the previous parse. The post-load setters below repopulate.
		this.authStorage.clearConfigApiKeys();
		// Restore runtime API keys before #loadModels — survives because
		// #loadModels only calls .set() on #customProviderApiKeys, never reassigns it.
		for (const [k, v] of this.#runtimeProviderApiKeys) {
			this.#installProviderApiKey(k, v);
		}
		this.#providerOverrides.clear();
		this.#modelOverrides.clear();
		this.#configError = undefined;
		this.#providerDiscoveryStates.clear();
		this.#loadModels();
	}

	/**
	 * Get any error from loading custom models config (undefined if no error).
	 */
	getError(): ConfigError | undefined {
		return this.#configError;
	}

	#loadModels() {
		// Load custom config first (to know which providers to override).
		const {
			models: customModels = [],
			overrides = new Map(),
			modelOverrides = new Map(),
			keylessProviders = new Set(),
			discoverableProviders = [],
			configuredProviders = new Set(),
			error: configError,
		} = this.#loadCustomModels();
		this.#configError = configError;
		this.#keylessProviders = keylessProviders;
		this.#discoverableProviders = discoverableProviders;
		this.#customModelOverlays = customModels;
		this.#providerOverrides = overrides;
		this.#modelOverrides = modelOverrides;

		this.#addImplicitDiscoverableProviders(configuredProviders);

		// Bundled records have one cache, in the catalog. Provider overrides are
		// applied on every load; only discovery-derived layers are stored here.
		// Custom-model reference lookup uses the same catalog registry rather than
		// restoring another copy of its records from this stage.
		const staticFingerprint = this.#staticModelStageFingerprint();
		const restored = this.#snapshotIo ? readStaticModelStage(this.#staticModelStagePath(), staticFingerprint) : null;
		let cachedStandardModels: Model<Api>[];
		let cachedDiscoveries: Model<Api>[];
		let authoritativeFreshProviders: Set<string>;
		if (restored) {
			cachedStandardModels = restored.cachedStandard.models;
			cachedDiscoveries = restored.cachedDiscoveries;
			authoritativeFreshProviders = restored.cachedStandard.authoritativeFreshProviders;
			for (const state of restored.discoveryStates) {
				this.#providerDiscoveryStates.set(state.provider, state);
			}
		} else {
			const cachedStandardResult = this.#loadCachedStandardProviderModels();
			cachedStandardModels = this.#applyHardcodedModelPolicies(cachedStandardResult.models);
			cachedDiscoveries = this.#applyHardcodedModelPolicies(this.#loadCachedDiscoverableModels());
			authoritativeFreshProviders = cachedStandardResult.authoritativeFreshProviders;
			if (this.#snapshotIo) {
				writeStaticModelStage(this.#staticModelStagePath(), staticFingerprint, {
					createdAt: Date.now(),
					cachedStandard: {
						models: cachedStandardModels,
						authoritativeFreshProviders: Array.from(authoritativeFreshProviders),
					},
					cachedDiscoveries,
					discoveryStates: Array.from(this.#providerDiscoveryStates.values()),
				});
			}
		}

		const cachedAuthoritativeProviders = new Set<string>();
		for (const provider of providersWithAuthoritativeProjectCatalog(cachedStandardModels)) {
			if (authoritativeFreshProviders.has(provider)) {
				cachedAuthoritativeProviders.add(provider);
			}
		}
		for (const provider of authoritativeFreshProviders) {
			if (AUTHORITATIVE_RUNTIME_CATALOG_PROVIDERS.has(provider)) {
				cachedAuthoritativeProviders.add(provider);
			}
		}
		this.#cachedAuthoritativeProviders = cachedAuthoritativeProviders;

		this.#cachedStandardByProvider.clear();
		for (const model of cachedStandardModels) {
			const list = this.#cachedStandardByProvider.get(model.provider);
			if (list) {
				list.push(model);
			} else {
				this.#cachedStandardByProvider.set(model.provider, [model]);
			}
		}

		this.#cachedDiscoveriesByProvider.clear();
		for (const model of cachedDiscoveries) {
			const list = this.#cachedDiscoveriesByProvider.get(model.provider);
			if (list) {
				list.push(model);
			} else {
				this.#cachedDiscoveriesByProvider.set(model.provider, [model]);
			}
		}

		this.#providerModels.clear();
		this.#models = undefined;
		this.#lastStaticLoadMtime = this.#modelsConfigFile.getMtimeMs();
	}

	/** Content digest of everything the static stage reads. */
	#staticModelStageFingerprint(): string {
		const dbPath = this.#cacheDbPath ?? getModelDbPath();
		// Content stamp, not file stamps: SQLite moves the -wal/-shm sidecars on
		// every connection, so mtime-based inputs missed on the launch after every
		// write. The ordered row-content digests move only when persisted model
		// content changes, and the stamp's freshness bits move when a row crosses
		// the 24 h TTL these layers read it under — the verdicts in the stage are
		// only true for as long as those bits hold.
		//
		// `models.yml`'s mtime is an input in its own right: a discovery row older
		// than the config file is treated as stale, so a rewrite with identical
		// content still changes what these layers conclude.
		const parts: Array<string | number> = [
			REGISTRY_SNAPSHOT_VERSION,
			bundledCatalogDigest(),
			modelCacheStamp(dbPath, { ttlMs: DAY_MS }),
			this.#modelsConfigFile.getMtimeMs() ?? 0,
			isExtendedContextEnabled() ? "extended" : "standard",
		];
		const customConfigDigest = createHash("sha256")
			.update(
				JSON.stringify({
					overlays: this.#customModelOverlays,
					overrides: Array.from(this.#providerOverrides),
					modelOverrides: Array.from(this.#modelOverrides, ([provider, perModel]) => [
						provider,
						Array.from(perModel),
					]),
					keyless: Array.from(this.#keylessProviders),
					discoverable: this.#discoverableProviders,
				}),
			)
			.digest("hex");
		parts.push(customConfigDigest);
		return parts.join(":");
	}

	#staticModelStagePath(): string {
		return path.join(path.dirname(this.#cacheDbPath ?? getModelDbPath()), "resolved-models.json");
	}

	/** Load built-in models, applying provider-level overrides only.
	 *  Per-model overrides are applied later by applyModelOverrides. */
	#loadBuiltInModelsForProvider(provider: string): Model<Api>[] {
		const models = getBundledModels(provider as Parameters<typeof getBundledModels>[0]) as Model<Api>[];
		const providerOverride = this.#providerOverrides.get(provider);
		if (!providerOverride) return models;

		return models.map(m => {
			const withTransportOverride = applyProviderTransportOverride(m, providerOverride);
			return buildModel({
				...withTransportOverride,
				compat: mergeCompat(m.compatConfig, providerOverride.compat),
			} as ModelSpec<Api>);
		});
	}

	#neonModel: Model<Api> | undefined;

	#getNeonModel(): Model<Api> | undefined {
		const registration = readNeonRegistration();
		if (!registration) return undefined;
		if (this.#neonModel?.baseUrl !== registration.inferenceUrl) {
			this.#neonModel = buildModel({
				api: NEON_API,
				provider: NEON_PROVIDER,
				id: NEON_MODEL,
				name: NEON_NAME,
				baseUrl: registration.inferenceUrl,
				isOAuth: true,
				reasoning: false,
				input: ["text"],
				contextWindow: 32_768,
				maxTokens: 4_096,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			});
		}
		return this.#neonModel;
	}

	#getProviderModels(provider: string): Model<Api>[] {
		if (provider === NEON_PROVIDER) return [];
		const cached = this.#providerModels.get(provider);
		if (cached !== undefined) return cached;
		if (this.#models !== undefined) return [];

		let builtInModels: Model<Api>[];
		if (this.#cachedAuthoritativeProviders.has(provider)) {
			builtInModels = [];
		} else {
			builtInModels = this.#applyHardcodedModelPolicies(this.#loadBuiltInModelsForProvider(provider));
		}

		const cachedStandard = this.#cachedStandardByProvider.get(provider) ?? [];
		const cachedDiscoveries = this.#cachedDiscoveriesByProvider.get(provider) ?? [];
		const resolvedDefaults = mergeResolvedModels(
			mergeResolvedModels(builtInModels, cachedStandard),
			cachedDiscoveries,
		);

		const customOverlays = this.#customModelOverlays.filter(m => m.provider === provider);
		const withConfigModels = mergeCustomModels(resolvedDefaults, customOverlays);

		const runtimeOverlays = this.#runtimeModelOverlays.filter(m => m.provider === provider);
		const combined = mergeCustomModels(withConfigModels, runtimeOverlays);

		const withModelOverrides = applyModelOverrides(collapseBuiltModelVariants(combined), this.#modelOverrides);
		// Runner models (image generation) ride in the catalog for their own tools; a
		// session picks, resolves and falls back among chat models only.
		const finalModels = this.#applyProviderReportedWindows(
			this.#applyRuntimeProviderOverrides(withModelOverrides),
		).filter(model => modelKind(model) === "chat" && !isNeonRoute(model));

		this.#providerModels.set(provider, finalModels);
		return finalModels;
	}

	#getKnownProviders(): Set<string> {
		// Variant collapsing groups by the provider's first appearance in the merged layers.
		const providers = new Set<string>();
		for (const provider of getBundledProviders()) {
			if (!this.#cachedAuthoritativeProviders.has(provider)) providers.add(provider);
		}
		for (const provider of this.#cachedStandardByProvider.keys()) providers.add(provider);
		for (const provider of this.#cachedDiscoveriesByProvider.keys()) providers.add(provider);
		for (const model of this.#customModelOverlays) providers.add(model.provider);
		for (const model of this.#runtimeModelOverlays) providers.add(model.provider);
		return providers;
	}

	#resolveStartupModelCacheProviderId(providerId: string): string {
		if (providerId === "openai-codex") {
			return openAICodexModelCacheProviderId(resolveCodexAccountFingerprint(this.authStorage));
		}
		const descriptor = PROVIDER_DESCRIPTORS.find(candidate => candidate.providerId === providerId);
		if (!descriptor?.resolveCacheProviderId) return providerId;
		const registry = this;
		return descriptor.resolveCacheProviderId({
			// Constant namespaces do not need to materialize any bundled model.
			get baseUrl() {
				return (
					registry.#runtimeProviderOverrides.get(providerId)?.baseUrl ??
					registry.#providerOverrides.get(providerId)?.baseUrl ??
					registry.getProviderBaseUrl(providerId)
				);
			},
		});
	}

	#loadCachedStandardProviderModels(): {
		models: Model<Api>[];
		authoritativeFreshProviders: Set<string>;
	} {
		const configuredDiscoveryProviders = new Set(this.#discoverableProviders.map(provider => provider.provider));
		const cachedModels: Model<Api>[] = [];
		const authoritativeFreshProviders = new Set<string>();
		for (const providerId of STARTUP_MODEL_CACHE_PROVIDER_IDS) {
			if (configuredDiscoveryProviders.has(providerId)) {
				continue;
			}
			const cacheProviderId = this.#resolveStartupModelCacheProviderId(providerId);
			const cache = readModelCache<Api>(cacheProviderId, DAY_MS, Date.now, this.#cacheDbPath);
			if (!cache) {
				continue;
			}
			if (cache.fresh && cache.authoritative) {
				authoritativeFreshProviders.add(providerId);
			}
			const models = cache.models.map(model =>
				model.provider === providerId ? model : { ...model, provider: providerId },
			);
			const providerOverride = this.#providerOverrides.get(providerId);
			const withTransport = providerOverride
				? models.map(model => applyProviderTransportOverride(model, providerOverride))
				: models;
			const withCompat = providerOverride?.compat
				? withTransport.map(model =>
						buildModel({
							...model,
							compat: mergeCompat(model.compat, providerOverride.compat),
						} as ModelSpec<Api>),
					)
				: withTransport.map(model => buildModel(model));
			const overrides = this.#applyProviderModelOverrides(providerId, withCompat);
			for (let oi = 0; oi < overrides.length; oi++) cachedModels.push(overrides[oi]!);
		}
		return { models: cachedModels, authoritativeFreshProviders };
	}

	#loadCachedDiscoverableModels(): Model<Api>[] {
		const cachedModels: Model<Api>[] = [];
		for (const providerConfig of this.#discoverableProviders) {
			const cache = readModelCache<Api>(
				configuredDiscoveryCacheProviderId(providerConfig),
				DAY_MS,
				Date.now,
				this.#cacheDbPath,
			);
			if (!cache) {
				this.#providerDiscoveryStates.set(providerConfig.provider, {
					provider: providerConfig.provider,
					status: "idle",
					optional: providerConfig.optional ?? false,
					stale: false,
					models: [],
				});
				continue;
			}
			const configStale = this.#isDiscoveryCacheOlderThanModelsConfig(cache.updatedAt);
			const models = this.#applyProviderModelOverrides(
				providerConfig.provider,
				normalizeDiscoverableModels(
					providerConfig,
					applyProviderCompat(
						providerConfig.compat,
						cache.models.map(model => buildModel(model)),
					),
				),
			);
			for (let mi = 0; mi < models.length; mi++) cachedModels.push(models[mi]!);
			const stale = reprobesEveryRefresh(providerConfig) || !cache.fresh || !cache.authoritative || configStale;
			this.#providerDiscoveryStates.set(providerConfig.provider, {
				provider: providerConfig.provider,
				status: "cached",
				optional: providerConfig.optional ?? false,
				stale,
				fetchedAt: cache.updatedAt,
				models: models.map(model => model.id),
			});
		}
		return cachedModels;
	}

	#addImplicitDiscoverableProviders(configuredProviders: Set<string>): void {
		const disabledProviders = disabledProviderIds();
		for (const runtime of IMPLICIT_LOCAL_RUNTIMES) {
			if (configuredProviders.has(runtime.provider) || disabledProviders.has(runtime.provider)) continue;
			this.#discoverableProviders.push({
				provider: runtime.provider,
				api: runtime.api,
				baseUrl: runtime.baseUrl(),
				discovery: { type: runtime.discovery },
				// Optional is what marks a provider nobody asked for, and the discovery-failure
				// severity split reads it: a failure from one of these is only reported at warn
				// when the endpoint answers, because the operator never said it would be there.
				optional: true,
			});
			if (runtime.keyless === "always" || !this.authStorage.hasAuth(runtime.provider)) {
				this.#keylessProviders.add(runtime.provider);
			}
		}
	}

	#loadCustomModels(): CustomModelsResult {
		const { value, error, status } = this.#modelsConfigFile.tryLoad();

		if (status === "error") {
			return {
				models: [],
				overrides: new Map(),
				modelOverrides: new Map(),
				keylessProviders: new Set(),
				discoverableProviders: [],
				configuredProviders: new Set(),
				error,
				found: true,
			};
		} else if (status === "not-found") {
			return {
				models: [],
				overrides: new Map(),
				modelOverrides: new Map(),
				keylessProviders: new Set(),
				discoverableProviders: [],
				configuredProviders: new Set(),
				found: false,
			};
		}

		const overrides = new Map<string, ProviderOverride>();
		const allModelOverrides = new Map<string, Map<string, ModelOverride>>();
		const keylessProviders = new Set<string>();
		const discoverableProviders: DiscoveryProviderConfig[] = [];
		const providerEntries = Object.entries(value.providers ?? {});
		const configuredProviders = new Set(Object.keys(value.providers ?? {}));
		for (const [providerName, providerConfig] of providerEntries) {
			const resolvedProviderHeaders = resolveConfigHeaders(providerConfig.headers);
			// Always set overrides when baseUrl/headers/apiKey/authHeader/compat/disableStrictTools/transport are present
			if (
				providerConfig.baseUrl ||
				resolvedProviderHeaders ||
				providerConfig.apiKey ||
				providerConfig.authHeader !== undefined ||
				providerConfig.compat ||
				providerConfig.disableStrictTools ||
				providerConfig.transport
			) {
				const disableStrictCompat = providerConfig.disableStrictTools ? { disableStrictTools: true } : undefined;
				overrides.set(providerName, {
					baseUrl:
						providerConfig.discovery?.type === "litellm"
							? normalizeLiteLLMDiscoveryBaseUrl(providerConfig.baseUrl)
							: providerConfig.baseUrl,
					headers: resolvedProviderHeaders,
					apiKey: providerConfig.apiKey,
					authHeader: providerConfig.authHeader,
					compat: mergeCompat(providerConfig.compat, disableStrictCompat),
					transport: providerConfig.transport,
				});
			}

			const authMode = (providerConfig.auth ?? "apiKey") as ProviderAuthMode;
			if (authMode === "none") {
				keylessProviders.add(providerName);
			}

			if (providerConfig.discovery && (providerConfig.api || providerConfig.discovery.type === "proxy")) {
				const disableStrictCompat = providerConfig.disableStrictTools ? { disableStrictTools: true } : undefined;
				discoverableProviders.push({
					provider: providerName,
					// Proxy discovery derives per-model api from /v1/models's
					// supported_endpoint_types; the provider-level api is only a
					// fallback for entries that don't advertise one.
					api: (providerConfig.api ?? "openai-completions") as Api,
					baseUrl: providerConfig.baseUrl,
					headers: resolvedProviderHeaders,
					compat: mergeCompat(providerConfig.compat, disableStrictCompat),
					discovery: providerConfig.discovery,
					optional: false,
				});
			}

			// Store API key for fallback resolver AND register as config override
			// so it wins over OAuth tokens from the broker — when the user pins a
			// bearer in models.yml (e.g. for an auth-gateway baseUrl), that bearer
			// must authenticate the outbound request.
			if (providerConfig.apiKey) {
				this.#installProviderApiKey(providerName, { keyConfig: providerConfig.apiKey, fallback: false });
			}

			// Parse per-model overrides
			if (providerConfig.modelOverrides) {
				const perModel = new Map<string, ModelOverride>();
				for (const [modelId, override] of Object.entries(providerConfig.modelOverrides)) {
					perModel.set(
						modelId,
						override.headers ? { ...override, headers: resolveConfigHeaders(override.headers) } : override,
					);
				}
				allModelOverrides.set(providerName, perModel);
			}
		}

		return {
			models: this.#parseModels(value),
			overrides,
			modelOverrides: allModelOverrides,
			keylessProviders,
			discoverableProviders,
			configuredProviders,
			found: true,
		};
	}

	async #refreshRuntimeDiscoveries(
		strategy: ModelRefreshStrategy,
		providerFilter?: ReadonlySet<string>,
	): Promise<boolean> {
		const disabledProviders = disabledProviderIds();
		const selectedDiscoverableProviders = (
			providerFilter
				? this.#discoverableProviders.filter(provider => providerFilter.has(provider.provider))
				: this.#discoverableProviders
		).filter(provider => !disabledProviders.has(provider.provider));
		const configuredDiscoveriesPromise =
			selectedDiscoverableProviders.length === 0
				? Promise.resolve<Model<Api>[]>([])
				: Promise.all(
						selectedDiscoverableProviders.map(provider => this.#discoverProviderModels(provider, strategy)),
					).then(results => results.flat());
		const [configuredDiscovered, builtInDiscovery] = await Promise.all([
			configuredDiscoveriesPromise,
			this.#discoverBuiltInProviderModels(strategy, providerFilter),
		]);
		const discovered = configuredDiscovered.concat(builtInDiscovery.models);
		if (discovered.length === 0 && builtInDiscovery.authoritativeProviders.size === 0) {
			return builtInDiscovery.hardFailure;
		}
		const discoveredModels = this.#applyHardcodedModelPolicies(
			discovered.map(model =>
				mergeDiscoveredModel(
					model,
					this.find(model.provider, model.id),
					this.#providerOverrides.get(model.provider),
				),
			),
		);
		const authoritativeProviders = providersWithAuthoritativeProjectCatalog(discoveredModels);
		for (const provider of builtInDiscovery.authoritativeProviders) {
			authoritativeProviders.add(provider);
		}
		if (this.#models !== undefined) {
			const baseModels =
				authoritativeProviders.size > 0 ? dropProviderModels(this.#models, authoritativeProviders) : this.#models;
			const resolved = mergeResolvedModels(baseModels, discoveredModels);
			const withConfigModels = mergeCustomModels(resolved, this.#customModelOverlays);
			const combined = mergeCustomModels(withConfigModels, this.#runtimeModelOverlays);
			const withOverrides = applyModelOverrides(collapseBuiltModelVariants(combined), this.#modelOverrides);
			this.#models = this.#applyProviderReportedWindows(this.#applyRuntimeProviderOverrides(withOverrides));
			this.#reindexProviderModelsFromGlobal();
			return builtInDiscovery.hardFailure;
		}
		for (const provider of authoritativeProviders) {
			this.#cachedAuthoritativeProviders.add(provider);
			this.#cachedStandardByProvider.delete(provider);
			this.#cachedDiscoveriesByProvider.delete(provider);
			this.#providerModels.delete(provider);
		}
		for (const model of discoveredModels) {
			const list = this.#cachedDiscoveriesByProvider.get(model.provider);
			if (list) {
				const idx = list.findIndex(m => m.id === model.id);
				if (idx >= 0) {
					list[idx] = model;
				} else {
					list.push(model);
				}
			} else {
				this.#cachedDiscoveriesByProvider.set(model.provider, [model]);
			}
			this.#providerModels.delete(model.provider);
		}
		this.#models = undefined;
		return builtInDiscovery.hardFailure;
	}

	#isDiscoveryCacheOlderThanModelsConfig(cacheUpdatedAt: number): boolean {
		const configMtime = this.#modelsConfigFile.getMtimeMs();
		return configMtime !== null && cacheUpdatedAt < Math.floor(configMtime);
	}

	async #discoverProviderModels(
		providerConfig: DiscoveryProviderConfig,
		strategy: ModelRefreshStrategy,
	): Promise<Model<Api>[]> {
		const cacheProviderId = configuredDiscoveryCacheProviderId(providerConfig);
		const cached = readModelCache<Api>(cacheProviderId, DAY_MS, Date.now, this.#cacheDbPath);
		const cacheOlderThanConfig = cached !== null && this.#isDiscoveryCacheOlderThanModelsConfig(cached.updatedAt);
		const reprobes = reprobesEveryRefresh(providerConfig);
		const bypassFreshCache = reprobes && strategy === "online-if-uncached";
		const effectiveStrategy =
			strategy === "online-if-uncached" && (cacheOlderThanConfig || bypassFreshCache) ? "online" : strategy;
		const requiresAuth = !this.#keylessProviders.has(providerConfig.provider);
		if (requiresAuth) {
			const apiKey = await this.#peekApiKeyForProvider(providerConfig.provider);
			if (!isAuthenticated(apiKey)) {
				this.#providerDiscoveryStates.set(providerConfig.provider, {
					provider: providerConfig.provider,
					status: "unauthenticated",
					optional: providerConfig.optional ?? false,
					stale: cached !== null,
					fetchedAt: cached?.updatedAt,
					models: cached?.models.map(model => model.id) ?? [],
				});
				this.#lastDiscoveryWarnings.delete(providerConfig.provider);
				return cached
					? normalizeDiscoverableModels(
							providerConfig,
							cached.models.map(model => buildModel(model)),
						)
					: [];
			}
		}

		const providerId = providerConfig.provider;
		let discoveryError: string | undefined;
		const fetchDynamicModels = async (): Promise<readonly ModelSpec<Api>[] | null> => {
			try {
				const models = this.#applyProviderModelOverrides(
					providerId,
					await discoverModelsByProviderType(providerConfig, this.#discoveryContext()),
				);
				this.#lastDiscoveryWarnings.delete(providerId);
				return models.map(toModelSpec);
			} catch (error) {
				discoveryError = errorMessage(error);
				return null;
			}
		};

		const manager = createModelManager<Api>({
			providerId,
			staticModels: [],
			cacheDbPath: this.#cacheDbPath,
			cacheProviderId,
			cacheTtlMs: DAY_MS,
			fetchDynamicModels,
			failureRestartsBackoff: !reprobes,
		});
		const result = await manager.refresh(effectiveStrategy);
		const status = discoveryError
			? result.models.length > 0
				? "cached"
				: "unavailable"
			: effectiveStrategy === "offline"
				? cached
					? "cached"
					: "idle"
				: result.models.length > 0
					? "ok"
					: "empty";
		this.#providerDiscoveryStates.set(providerId, {
			provider: providerId,
			status,
			optional: providerConfig.optional ?? false,
			stale: result.stale || status === "cached" || ((cacheOlderThanConfig || bypassFreshCache) && status !== "ok"),
			fetchedAt: discoveryError ? cached?.updatedAt : Date.now(),
			models: result.models.map(model => model.id),
			error: discoveryError,
		});
		if (discoveryError) {
			this.#warnProviderDiscoveryFailure(providerConfig.provider, providerConfig.baseUrl, discoveryError);
		}
		return this.#applyProviderModelOverrides(
			providerId,
			normalizeDiscoverableModels(providerConfig, applyProviderCompat(providerConfig.compat, result.models)),
		);
	}

	#discoveryContext(): DiscoveryContext {
		return {
			fetch: this.#fetch,
			getBearerApiKeyResolver: async provider => {
				const apiKey = await this.getApiKeyForProvider(provider);
				if (!isDiscoveryBearerApiKey(apiKey)) {
					return undefined;
				}
				return this.resolver(provider);
			},
		};
	}

	#nonResolvingDiscoveryContext(): DiscoveryContext {
		return {
			fetch: this.#fetch,
			getBearerApiKeyResolver: async () => undefined,
		};
	}

	/**
	 * Report that a provider's model discovery did not produce a catalog.
	 *
	 * The ONE owner of this message. It was written for discovery that THREW, and a discovery that merely
	 * returned no list -- a refused connection, a 401, an endpoint that is not OpenAI-compatible -- reached
	 * no reporter at all, so a provider whose models the user pays for disappeared from the picker with
	 * nothing anywhere explaining it. Both paths come through here now, and the built-in manager path used
	 * to log the same sentence again from its own catch, without this dedup.
	 *
	 * Deduplicated per provider on the exact reason: discovery re-runs on a timer and on demand, and the
	 * same unreachable endpoint must not fill the log. A CHANGED reason is reported, because that is news.
	 */
	#hasStoredCredential(provider: string): boolean {
		return (
			this.authStorage.hasAuth(provider) ||
			this.#customProviderApiKeys.has(provider) ||
			this.#runtimeProviderApiKeys.has(provider)
		);
	}

	/**
	 * Whether anything says this provider's endpoint is meant to be there.
	 *
	 * An explicit `baseUrl` in `models.yml`, a runtime override, a non-optional discovery
	 * row, or a model overlay naming a URL are all somebody saying where the provider is.
	 */
	#hasConfiguredEndpoint(provider: string): boolean {
		return (
			this.#providerOverrides.get(provider)?.baseUrl !== undefined ||
			this.#runtimeProviderOverrides.get(provider)?.baseUrl !== undefined ||
			this.#discoverableProviders.some(row => row.provider === provider && row.optional === false) ||
			this.#customModelOverlays.some(overlay => overlay.provider === provider && overlay.baseUrl !== undefined) ||
			this.#runtimeModelOverlays.some(overlay => overlay.provider === provider && overlay.baseUrl !== undefined)
		);
	}

	/**
	 * Whether a discovery failure is a fault, or software the operator never started.
	 *
	 * A configured provider is always a fault: a credential or an endpoint is a statement
	 * that it should work. Absent both, the failure is a fault only if something answered —
	 * a status, a malformed body — or if the endpoint is not on this machine, because a
	 * remote address is itself a configuration. What is left is a loopback port with nothing
	 * behind it, which is the ordinary state of a machine that does not run that runtime.
	 */
	#shouldWarnOnDiscoveryFailure(provider: string, url: string | undefined, error: string): boolean {
		if (this.#hasStoredCredential(provider) || this.#hasConfiguredEndpoint(provider)) {
			return true;
		}
		const effectiveUrl =
			url ??
			this.#runtimeProviderOverrides.get(provider)?.baseUrl ??
			this.#providerOverrides.get(provider)?.baseUrl ??
			this.#discoverableProviders.find(row => row.provider === provider)?.baseUrl ??
			this.getProviderBaseUrl(provider);
		if (!isLoopbackUrl(effectiveUrl)) {
			return true;
		}
		return !isConnectionRefusalError(error);
	}

	#warnProviderDiscoveryFailure(provider: string, url: string | undefined, error: string): void {
		const safeUrl = url ? redactUrlForLog(url) : undefined;
		const safeError = error.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, match => redactUrlForLog(match));
		const previous = this.#lastDiscoveryWarnings.get(provider);
		if (previous === safeError) {
			return;
		}
		this.#lastDiscoveryWarnings.set(provider, safeError);
		if (this.#shouldWarnOnDiscoveryFailure(provider, safeUrl, safeError)) {
			logger.warn("model discovery failed for provider", {
				provider,
				url: safeUrl,
				error: safeError,
			});
		} else {
			logger.debug("model discovery failed for provider", {
				provider,
				url: safeUrl,
				error: safeError,
			});
		}
	}

	async #discoverBuiltInProviderModels(
		strategy: ModelRefreshStrategy,
		providerFilter?: ReadonlySet<string>,
	): Promise<BuiltInDiscoveryResult> {
		// Skip providers already handled by configured discovery (e.g. user-configured ollama with discovery.type)
		const configuredDiscoveryProviders = new Set(this.#discoverableProviders.map(p => p.provider));
		const managerOptions = await this.#collectBuiltInModelManagerOptions(
			strategy,
			providerFilter,
			configuredDiscoveryProviders,
		);
		if (managerOptions.length === 0) {
			return { models: [], authoritativeProviders: new Set(), hardFailure: false };
		}
		const discoveries = await Promise.all(
			managerOptions.map(options => this.#discoverWithModelManager(options, strategy)),
		);
		const authoritativeProviders = new Set<string>();
		const models: Model<Api>[] = [];
		let hardFailure = false;
		for (const discovery of discoveries) {
			models.push(...discovery.models);
			hardFailure ||= discovery.hardFailure;
			for (const provider of discovery.authoritativeProviders) {
				authoritativeProviders.add(provider);
			}
		}
		return { models, authoritativeProviders, hardFailure };
	}

	/**
	 * The key discovery runs `providerId` with. `cacheProviderId` is read only for a provider that holds
	 * OAuth credentials and no usable key, so a launch builds no model list, base URL or manager options
	 * for a provider it holds no credential for.
	 */
	async #resolveBuiltInDiscoveryApiKey(
		providerId: string,
		strategy: ModelRefreshStrategy,
		cacheProviderId: () => string,
		authoritative = false,
	): Promise<string | undefined> {
		const peekedKey = await this.#peekApiKeyForProvider(providerId);
		if (isAuthenticated(peekedKey) || strategy === "offline") {
			return peekedKey;
		}
		const oauthCredentials = getOAuthCredentialsForProvider(this.authStorage, providerId);
		if (oauthCredentials.length === 0) {
			return peekedKey;
		}
		// Authoritative providers prune bundled models only when their manager is
		// actually constructed, which needs an authenticated key. A fresh cache does
		// not let us skip the refresh here: with an expired OAuth token peekedKey is
		// undefined, the manager is never added, and stale bundled models survive the
		// full cache TTL. So only take the no-refresh shortcut for non-authoritative
		// providers, whose bundled models stay visible regardless.
		if (strategy === "online-if-uncached" && !authoritative) {
			// Mirror shouldFetchRemoteSources: built-in managers use the catalog's
			// default TTL, so only refresh when the manager will actually fetch.
			const cache = readModelCache<Api>(
				cacheProviderId(),
				BUILT_IN_DISCOVERY_CACHE_TTL_MS,
				Date.now,
				this.#cacheDbPath,
			);
			const cacheAgeMs = cache ? Date.now() - cache.updatedAt : Number.POSITIVE_INFINITY;
			if (cache?.fresh && (cache.authoritative || cacheAgeMs < BUILT_IN_DISCOVERY_NON_AUTHORITATIVE_RETRY_MS)) {
				return peekedKey;
			}
		}
		try {
			return await this.getApiKeyForProvider(providerId);
		} catch (error) {
			logger.debug("OAuth refresh failed during model discovery preflight", {
				provider: providerId,
				error: errorMessage(error),
			});
			return peekedKey;
		}
	}

	/** The endpoint a built-in provider is discovered at: runtime override, then models.yml, then the catalog. */
	#builtInDiscoveryBaseUrl(providerId: string): string | undefined {
		return (
			this.#runtimeProviderOverrides.get(providerId)?.baseUrl ??
			this.#providerOverrides.get(providerId)?.baseUrl ??
			this.getProviderBaseUrl(providerId)
		);
	}

	async #collectBuiltInModelManagerOptions(
		strategy: ModelRefreshStrategy,
		providerFilter: ReadonlySet<string> | undefined,
		configuredDiscoveryProviders: ReadonlySet<string>,
	): Promise<ModelManagerOptions<Api>[]> {
		const specialProviderDescriptors: Array<{
			providerId: string;
			authoritative: boolean;
			resolveKey: (value: string | undefined) => string | undefined;
			createOptions: (key: string) => ModelManagerOptions<Api>;
			/** The model cache row discovery reads; the provider id when absent. */
			cacheProviderId?: () => string;
		}> = [
			{
				providerId: "google-antigravity",
				authoritative: false,
				resolveKey: extractGoogleOAuthToken,
				createOptions: oauthToken =>
					googleAntigravityModelManagerOptions({
						oauthToken,
						endpoint: this.getProviderBaseUrl("google-antigravity"),
						fetch: this.#fetch,
					}),
			},
			{
				providerId: "google-gemini-cli",
				authoritative: false,
				resolveKey: extractGoogleOAuthToken,
				createOptions: oauthToken =>
					googleGeminiCliModelManagerOptions({
						oauthToken,
						endpoint: this.getProviderBaseUrl("google-gemini-cli"),
						fetch: this.#fetch,
					}),
			},
			{
				providerId: "openai-codex",
				authoritative: true,
				resolveKey: value => value,
				createOptions: accessToken => {
					const accountFingerprint = resolveCodexAccountFingerprint(this.authStorage, accessToken);
					return openaiCodexModelManagerOptions({
						resolveAccounts: () => resolveCodexDiscoveryAccounts(this.authStorage, accessToken),
						clientVersion: CODEX_CLIENT_VERSION,
						fetch: this.#fetch,
						accountFingerprint,
					});
				},
			},
		];
		const disabledProviders = disabledProviderIds();
		const discovers = ({ providerId }: { providerId: string }): boolean =>
			!disabledProviders.has(providerId) &&
			!configuredDiscoveryProviders.has(providerId) &&
			(providerFilter ? providerFilter.has(providerId) : true);
		const standardProviderDescriptors = PROVIDER_DESCRIPTORS.filter(discovers);
		const enabledSpecialProviderDescriptors = specialProviderDescriptors.filter(discovers);
		const standardProviderKeys = await Promise.all(
			standardProviderDescriptors.map(descriptor =>
				this.#resolveBuiltInDiscoveryApiKey(
					descriptor.providerId,
					strategy,
					() =>
						descriptor.createModelManagerOptions({
							baseUrl: this.#builtInDiscoveryBaseUrl(descriptor.providerId),
							fetch: this.#fetch,
						}).cacheProviderId ?? descriptor.providerId,
					descriptor.dynamicModelsAuthoritative ?? false,
				),
			),
		);
		const specialKeys = await Promise.all(
			enabledSpecialProviderDescriptors.map(descriptor =>
				this.#resolveBuiltInDiscoveryApiKey(
					descriptor.providerId,
					strategy,
					() => descriptor.createOptions("").cacheProviderId ?? descriptor.providerId,
					descriptor.authoritative,
				),
			),
		);
		const options: ModelManagerOptions<Api>[] = [];
		for (let i = 0; i < standardProviderDescriptors.length; i++) {
			const descriptor = standardProviderDescriptors[i];
			const apiKey = standardProviderKeys[i];
			const hasExplicitVllmConfig =
				descriptor.providerId === "vllm" &&
				(this.#runtimeProviderOverrides.has(descriptor.providerId) ||
					this.#providerOverrides.has(descriptor.providerId) ||
					this.#keylessProviders.has(descriptor.providerId));
			if (isAuthenticated(apiKey) || descriptor.allowUnauthenticated || hasExplicitVllmConfig) {
				const discoveryBaseUrl = this.#builtInDiscoveryBaseUrl(descriptor.providerId);
				options.push(
					descriptor.createModelManagerOptions({
						apiKey: isDiscoveryBearerApiKey(apiKey) ? apiKey : undefined,
						baseUrl: discoveryBaseUrl,
						fetch: this.#fetch,
					}),
				);
			}
		}

		for (let i = 0; i < enabledSpecialProviderDescriptors.length; i++) {
			const descriptor = enabledSpecialProviderDescriptors[i];
			const key = descriptor.resolveKey(specialKeys[i]);
			if (!isAuthenticated(key)) {
				continue;
			}
			options.push(descriptor.createOptions(key));
		}
		// Append runtime model managers registered by extensions via fetchDynamicModels.
		for (const { options: managerOpts } of this.#runtimeModelManagers.values()) {
			if (
				!configuredDiscoveryProviders.has(managerOpts.providerId) &&
				(!providerFilter || providerFilter.has(managerOpts.providerId))
			) {
				options.push(managerOpts);
			}
		}
		return options;
	}

	async #discoverWithModelManager(
		options: ModelManagerOptions<Api>,
		strategy: ModelRefreshStrategy,
	): Promise<BuiltInDiscoveryResult> {
		let hardFailure = false;
		try {
			const manager = createModelManager({
				...options,
				cacheDbPath: this.#cacheDbPath,
				// A dynamic fetch that returns no list is why a model can vanish from the picker, and until now
				// it reached nothing: only a THROWN failure was reported. The stage is in the message because it
				// decides where the reader looks -- `request` at the network, `status` at credentials, `payload`
				// at whether the endpoint speaks the protocol at all.
				onDiscoveryFailure: failure => {
					const detail = `${failure.stage}: ${failure.detail}`;
					if (this.#shouldWarnOnDiscoveryFailure(options.providerId, failure.url || undefined, detail)) {
						hardFailure = true;
					}
					this.#warnProviderDiscoveryFailure(options.providerId, failure.url || undefined, detail);
				},
			});
			const result = await manager.refresh(strategy);
			const models = result.models.map(model =>
				model.provider === options.providerId ? model : { ...model, provider: options.providerId },
			);
			const authoritativeProviders = new Set<string>();
			if (options.dynamicModelsAuthoritative && !result.stale) {
				authoritativeProviders.add(options.providerId);
			}
			return { models, authoritativeProviders, hardFailure };
		} catch (error) {
			// Through the same owner as every other discovery failure, which also means this one is now
			// deduplicated per provider instead of repeating on every refresh.
			const message = errorMessage(error);
			hardFailure ||= this.#shouldWarnOnDiscoveryFailure(options.providerId, undefined, message);
			this.#warnProviderDiscoveryFailure(options.providerId, undefined, message);
			return { models: [], authoritativeProviders: new Set(), hardFailure };
		}
	}

	#applyProviderModelOverrides(provider: string, models: Model<Api>[]): Model<Api>[] {
		const overrides = this.#modelOverrides.get(provider);
		if (!overrides || overrides.size === 0) return models;
		let liveIds: Set<string> | null = null;
		const hasLiveModel = (_provider: string, id: string) => {
			liveIds ??= new Set(models.map(m => m.id));
			return liveIds.has(id);
		};
		return models.map(model => {
			const override = resolveModelOverrideWithAliases(overrides, model, hasLiveModel);
			if (!override) return model;
			return applyModelOverride(model, override);
		});
	}

	#applyRuntimeProviderOverrides(models: Model<Api>[]): Model<Api>[] {
		if (this.#runtimeProviderOverrides.size === 0) return models;
		return models.map(model => {
			const override = this.#runtimeProviderOverrides.get(model.provider);
			if (!override) return model;
			return applyProviderTransportOverride(model, override);
		});
	}
	#resolveLiveModelOverride(model: Model<Api>): ModelOverride | undefined {
		const providerOverrides = this.#modelOverrides.get(model.provider);
		if (!providerOverrides) return undefined;
		return resolveModelOverrideWithAliases(
			providerOverrides,
			model,
			(provider, id) => this.find(provider, id) !== undefined,
		);
	}

	#resolveLiveCustomModelOverlay(model: Model<Api>): CustomModelOverlay | undefined {
		return (
			this.#customModelOverlays.find(overlay => overlay.provider === model.provider && overlay.id === model.id) ??
			this.#runtimeModelOverlays.find(overlay => overlay.provider === model.provider && overlay.id === model.id)
		);
	}

	#applyHardcodedModelPolicies(models: Model<Api>[]): Model<Api>[] {
		const extendedContext = isExtendedContextEnabled();
		return models.map(model => {
			const window = resolveSessionContextWindow(model, extendedContext);
			if (window !== null && window !== model.contextWindow) {
				model = applyModelOverride(model, { contextWindow: window });
			}
			if (model.provider === "ollama-cloud" && model.omitMaxOutputTokens !== true) {
				model = applyModelOverride(model, { omitMaxOutputTokens: true });
			}
			if (model.id !== "gpt-5.4" || model.provider === "github-copilot") {
				return model;
			}
			const overrides = this.#modelOverrides.get(model.provider)?.get(model.id);
			if (!overrides) {
				return applyModelOverride(model, { contextWindow: 1_000_000 });
			}
			return applyModelOverride(model, {
				contextWindow: overrides.contextWindow ?? 1_000_000,
				...overrides,
			});
		});
	}

	#parseModels(config: ModelsConfig): CustomModelOverlay[] {
		const models: CustomModelOverlay[] = [];
		for (const [providerName, providerConfig] of Object.entries(config.providers ?? {})) {
			const modelDefs = providerConfig.models ?? [];
			if (modelDefs.length === 0) continue; // Override-only, no custom models
			const resolvedProviderHeaders = resolveConfigHeaders(providerConfig.headers);
			if (providerConfig.apiKey) {
				this.#installProviderApiKey(providerName, { keyConfig: providerConfig.apiKey, fallback: false });
			}
			for (const modelDef of modelDefs) {
				const providerCompat = providerConfig.disableStrictTools
					? mergeCompat(providerConfig.compat, { disableStrictTools: true })
					: providerConfig.compat;
				const model = buildCustomModelOverlay(
					providerName,
					providerConfig.baseUrl!,
					providerConfig.api as Api | undefined,
					resolvedProviderHeaders,
					providerConfig.apiKey,
					providerConfig.authHeader,
					providerCompat,
					(providerConfig.auth as ProviderAuthMode | undefined) ?? undefined,
					modelDef as CustomModelDefinitionLike,
				);
				if (!model) continue;
				models.push(model);
			}
		}
		return models;
	}

	/**
	 * Correct a model's context window from a value the provider reported on the
	 * wire, so every reader of `model.contextWindow` agrees.
	 *
	 * Discovery has to guess a window for a gateway model the catalog has never
	 * seen (`AGENT_GATEWAY_DEFAULT_CONTEXT_WINDOW`). When the provider then
	 * states the real one per turn, the guess is simply wrong, and it is wrong
	 * in the denominator of the context gauge and the compaction threshold at
	 * once: a conversation the gateway reports as one fifth used renders as
	 * empty and asks to compact on every turn. The correction is stored keyed by
	 * provider/model and reapplied after each reload so discovery cannot put the
	 * guess back.
	 *
	 * Returns true when this changed the registry.
	 */
	recordProviderReportedContextWindow(provider: string, id: string, contextWindow: number): boolean {
		if (!Number.isFinite(contextWindow) || contextWindow <= 0) return false;
		const key = `${provider}/${id}`;
		if (this.#providerReportedWindows.get(key) === contextWindow) return false;
		this.#providerReportedWindows.set(key, contextWindow);
		if (this.#models !== undefined) {
			this.#models = this.#applyProviderReportedWindows(this.#models);
			this.#reindexProviderModelsFromGlobal();
		} else {
			const existing = this.#providerModels.get(provider);
			if (existing) {
				this.#providerModels.set(provider, this.#applyProviderReportedWindows(existing));
			}
		}
		return true;
	}

	#applyProviderReportedWindows(models: Model<Api>[]): Model<Api>[] {
		if (this.#providerReportedWindows.size === 0) return models;
		return models.map(model => {
			const reported = this.#providerReportedWindows.get(`${model.provider}/${model.id}`);
			if (reported === undefined || model.contextWindow === reported) return model;
			return { ...model, contextWindow: reported };
		});
	}

	/** Index the complete view without restoring models removed by a provider callback. */
	#reindexProviderModelsFromGlobal(): void {
		if (this.#models === undefined) return;
		this.#models = this.#models.filter(model => !isNeonRoute(model));
		this.#providerModels.clear();
		for (const m of this.#models) {
			const list = this.#providerModels.get(m.provider);
			if (list) {
				list.push(m);
			} else {
				this.#providerModels.set(m.provider, [m]);
			}
		}
	}

	/**
	 * Get all models (built-in + custom).
	 * If custom config had errors, returns only built-in models.
	 */
	#getStandardModels(): Model<Api>[] {
		if (this.#models === undefined) {
			const models: Model<Api>[] = [];
			for (const provider of this.#getKnownProviders()) {
				for (const model of this.#getProviderModels(provider)) models.push(model);
			}
			this.#models = models;
		}
		return this.#models;
	}

	getAll(): Model<Api>[] {
		const models = this.#getStandardModels();
		const neon = this.#getNeonModel();
		return neon ? [...models, neon] : models;
	}

	/**
	 * The models of every provider whose name equals `provider` ignoring case,
	 * in {@link getAll} order. Builds those providers only, so a lookup that
	 * names its provider does not build the rest of the catalog.
	 */
	getProviderModels(provider: string): Model<Api>[] {
		const lower = provider.toLowerCase();
		if (lower === NEON_PROVIDER) {
			const neon = this.#getNeonModel();
			return neon ? [neon] : [];
		}
		if (this.#models !== undefined) return this.#models.filter(model => model.provider.toLowerCase() === lower);
		const models: Model<Api>[] = [];
		for (const known of this.#getKnownProviders()) {
			if (known.toLowerCase() !== lower) continue;
			for (const model of this.#getProviderModels(known)) models.push(model);
		}
		return models;
	}

	/**
	 * Every provider holding at least one model, in {@link getAll} order. Reads provider names
	 * only, so it does not build a catalog that is not built yet.
	 */
	getProviders(): string[] {
		const providers = this.#models === undefined
			? this.#getKnownProviders()
			: new Set(this.#models.map(model => model.provider));
		if (this.#getNeonModel()) providers.add(NEON_PROVIDER);
		else providers.delete(NEON_PROVIDER);
		return [...providers];
	}

	getAvailable(): Model<Api>[] {
		const isAvailable = this.#createAvailabilityCheck();
		const available: Model<Api>[] = this.#models?.filter(model => isAvailable(model.provider)) ?? [];
		if (this.#models === undefined) {
			for (const provider of this.#getKnownProviders()) {
				if (!isAvailable(provider)) continue;
				for (const model of this.#getProviderModels(provider)) available.push(model);
			}
		}
		if (isAvailable(NEON_PROVIDER)) {
			const neon = this.#getNeonModel();
			if (neon) available.push(neon);
		}
		return available;
	}

	/**
	 * Availability predicate with per-provider memoization. Auth lookups
	 * (`authStorage.hasAuth`) and the disabled-provider set are resolved once
	 * per provider instead of once per model, which matters when filtering the
	 * full bundled catalog (thousands of models, ~50 providers).
	 */
	#createAvailabilityCheck(): (provider: string) => boolean {
		const disabledProviders = disabledProviderIds();
		const byProvider = new Map<string, boolean>();
		return provider => {
			let available = byProvider.get(provider);
			if (available === undefined) {
				available =
					!disabledProviders.has(provider) &&
					((provider !== NEON_PROVIDER && this.#keylessProviders.has(provider)) || this.authStorage.hasAuth(provider));
				byProvider.set(provider, available);
			}
			return available;
		};
	}

	/**
	 * Check whether auth is configured for a model's provider.
	 *
	 * Mirrors the upstream `@mariozechner/pi-coding-agent` API surface so that
	 * external plugins/extensions and downstream wrappers (e.g. spawned agent launch
	 * paths that pre-flight auth before model resolution) can probe a model
	 * without resolving an API key. Returns true for keyless providers as well
	 * as providers with stored credentials. See issue #993.
	 *
	 * Side-effect-free and synchronous: a command-backed key (`!cmd`) counts as
	 * configured by its presence alone — the program is NOT executed — and OAuth
	 * tokens are NOT refreshed (`authStorage.hasAuth`). This is what keeps the
	 * model-switch pre-flight off the event loop's hot path; the real key
	 * (command execution + OAuth refresh) is resolved lazily per request via
	 * {@link ModelRegistry.resolver}.
	 */
	#isKeylessProvider(provider: string): boolean {
		if (this.#keylessProviders.has(provider)) return true;
		const stored = this.authStorage.listStoredCredentials(provider);
		return (
			stored.length > 0 &&
			stored.every(
				entry => entry.credential.type === "api_key" && LOCAL_PROVIDER_PLACEHOLDERS.has(entry.credential.key),
			)
		);
	}

	hasConfiguredAuth(model: Model<Api>): boolean {
		if (isNeonRoute(model)) {
			const neon = this.#getNeonModel();
			return (
				neon !== undefined &&
				model.api === neon.api &&
				model.provider === neon.provider &&
				model.id === neon.id &&
				model.baseUrl === neon.baseUrl &&
				this.authStorage.hasOAuth(NEON_PROVIDER)
			);
		}
		const keyConfig = this.#customProviderApiKeys.get(model.provider)?.keyConfig;
		return (
			isConfigValueCommand(keyConfig) ||
			this.#isKeylessProvider(model.provider) ||
			this.authStorage.hasAuth(model.provider)
		);
	}

	/** Prefer explicit credentials and local endpoints over ambient AWS/Vertex auth at startup. */
	hasConcreteAuth(provider: string): boolean {
		return (
			isConfigValueCommand(this.#customProviderApiKeys.get(provider)?.keyConfig) ||
			this.#isKeylessProvider(provider) ||
			this.authStorage.hasConcreteAuth(provider)
		);
	}

	/**
	 * True when a runtime key (`--api-key`), a `models.yml` key or a `models.yml` key command
	 * authenticates `provider` in place of its stored logins and environment token. A key command
	 * counts even when it produced no key, since {@link getApiKey} then sends none.
	 */
	hasApiKeyOverride(provider: string): boolean {
		return (
			isConfigValueCommand(this.#customProviderApiKeys.get(provider)?.keyConfig) ||
			this.authStorage.hasApiKeyOverride(provider)
		);
	}

	/** True when the provider is usable without stored credentials (ollama, lm-studio, …). */
	isKeylessProvider(provider: string): boolean {
		return this.#isKeylessProvider(provider);
	}

	getDiscoverableProviders(): string[] {
		const disabledProviders = disabledProviderIds();
		return this.#discoverableProviders
			.filter(provider => !disabledProviders.has(provider.provider))
			.map(provider => provider.provider);
	}

	getProviderDiscoveryState(provider: string): ProviderDiscoveryState | undefined {
		return this.#providerDiscoveryStates.get(provider);
	}

	/**
	 * Find a model by provider and ID.
	 */
	find(provider: string, modelId: string): Model<Api> | undefined {
		if (provider === NEON_PROVIDER) return modelId === NEON_MODEL ? this.#getNeonModel() : undefined;
		if (this.#models !== undefined) {
			const models = this.#providerModels.get(provider) ?? [];
			return resolveProviderModelReference(provider, modelId, models);
		}
		const models = this.#getProviderModels(provider);
		return resolveProviderModelReference(provider, modelId, models);
	}

	/**
	 * Get the base URL associated with a provider, if any model defines one.
	 */
	getProviderBaseUrl(provider: string): string | undefined {
		if (this.#models !== undefined) {
			const models = this.#providerModels.get(provider) ?? [];
			return models.find(m => m.provider === provider && m.baseUrl)?.baseUrl;
		}
		const models = this.#getProviderModels(provider);
		return models.find(m => m.provider === provider && m.baseUrl)?.baseUrl;
	}

	/** An explicit OAuth pin must not replace a key configured for a redirected provider. */
	pinOAuthAccountForRun(provider: string, position: number): boolean {
		const config = this.#customProviderApiKeys.get(provider);
		if (config && !config.fallback) return false;
		return this.authStorage.pinOAuthAccountForRun(provider, position);
	}

	/**
	 * Get API key for a model.
	 */
	async getApiKey(model: Model<Api>, sessionId?: string): Promise<string | undefined> {
		return this.getApiKeyForProvider(model.provider, sessionId, { baseUrl: model.baseUrl, modelId: model.id });
	}

	/**
	 * Get API key for a provider (e.g., "openai").
	 *
	 * `options.forceRefresh` powers step (b) of the auth-retry policy — it
	 * re-mints the session-sticky OAuth token even when the cached copy still
	 * looks valid. `options.signal` is threaded into any broker-bound refresh.
	 */
	async getApiKeyForProvider(
		provider: string,
		sessionId?: string,
		options?: {
			baseUrl?: string;
			modelId?: string;
			forceRefresh?: boolean;
			signal?: AbortSignal;
			onCredentialSelected?: (credentialId: string) => void;
		},
	): Promise<string | undefined> {
		if (provider === NEON_PROVIDER) return this.authStorage.getApiKey(provider);
		if (this.authStorage.hasRunOAuthPin(provider)) {
			const config = this.#customProviderApiKeys.get(provider);
			if (config && !config.fallback) return undefined;
			return this.authStorage.getApiKey(provider, sessionId, options);
		}
		const commandKey = this.#resolveCommandBackedApiKey(provider);
		if (commandKey.configured && !commandKey.fallback) return commandKey.value;
		const apiKey = await this.authStorage.getApiKey(provider, sessionId, {
			baseUrl: options?.baseUrl,
			modelId: options?.modelId,
			forceRefresh: options?.forceRefresh,
			signal: options?.signal,
			onCredentialSelected: options?.onCredentialSelected,
		});
		return apiKey === undefined && this.#isKeylessProvider(provider) ? kNoAuth : apiKey;
	}

	/**
	 * Build an {@link ApiKeyResolver} implementing the central a/b/c auth-retry
	 * policy. Accepts a provider id with options, or a model with an optional
	 * session id (`resolver(model, sessionId)`) which derives `baseUrl`/`modelId`
	 * from the model. Callers that need the initial key for a guard can call
	 * `resolveApiKeyOnce(resolver)`.
	 */
	resolver(provider: string, options?: ApiKeyResolverOptions): ApiKeyResolver;
	resolver(model: ApiKeyResolverModel, sessionId?: string): ApiKeyResolver;
	resolver(target: string | ApiKeyResolverModel, optionsOrSessionId?: ApiKeyResolverOptions | string): ApiKeyResolver {
		const options = typeof optionsOrSessionId === "string" ? { sessionId: optionsOrSessionId } : optionsOrSessionId;
		if (typeof target === "string") {
			return createApiKeyResolver(this, target, options);
		}
		return createApiKeyResolver(this, target.provider, {
			...options,
			baseUrl: target.baseUrl,
			modelId: target.id,
		});
	}

	async #peekApiKeyForProvider(provider: string): Promise<string | undefined> {
		if (provider === NEON_PROVIDER) return this.authStorage.peekApiKey(provider);
		const commandKey = this.#resolveCommandBackedApiKey(provider);
		if (commandKey.configured && !commandKey.fallback) return commandKey.value;
		if (this.#keylessProviders.has(provider) && !this.authStorage.hasAuth(provider)) {
			return kNoAuth;
		}
		return this.authStorage.peekApiKey(provider);
	}

	/**
	 * Check if a model is using OAuth credentials (subscription).
	 */
	isUsingOAuth(model: Model<Api>): boolean {
		return this.authStorage.hasOAuth(model.provider);
	}

	#clearRuntimeProviderState(providerName: string): void {
		this.#runtimeProviderApiKeys.delete(providerName);
		this.#runtimeProviderOverrides.delete(providerName);
		this.#runtimeModelOverlays = this.#runtimeModelOverlays.filter(overlay => overlay.provider !== providerName);
		this.#runtimeModelManagers.delete(providerName);
		this.authStorage.removeConfigApiKey(providerName);
	}

	/**
	 * Remove custom API/OAuth registrations for a specific extension source.
	 */
	clearSourceRegistrations(sourceId: string): void {
		unregisterCustomApis(sourceId);
		unregisterOAuthProviders(sourceId);
		const sourceProviders = this.#runtimeProvidersBySource.get(sourceId);
		if (!sourceProviders || sourceProviders.size === 0) {
			return;
		}
		this.#runtimeProvidersBySource.delete(sourceId);
		for (const providerName of sourceProviders) {
			if (this.#runtimeProviderSourceByName.get(providerName) !== sourceId) {
				continue;
			}
			this.#runtimeProviderSourceByName.delete(providerName);
			this.#clearRuntimeProviderState(providerName);
		}
		this.#lastStaticLoadMtime = null;
		this.#reloadStaticModels();
	}

	/**
	 * Remove registrations for extension sources that are no longer active.
	 */
	syncExtensionSources(activeSourceIds: string[]): void {
		const activeSources = new Set(activeSourceIds);
		for (const sourceId of this.#registeredProviderSources) {
			if (activeSources.has(sourceId)) {
				continue;
			}
			this.clearSourceRegistrations(sourceId);
			this.#registeredProviderSources.delete(sourceId);
		}
	}

	/**
	 * Make the loaded extensions the only extension providers: drop every source not in
	 * `activeSourceIds`, clear what each active source registered on an earlier load, then
	 * register the queue in order. `pending` is emptied in place, so a queue drained here is
	 * never registered twice.
	 */
	adoptExtensionProviders(
		activeSourceIds: string[],
		pending: Array<{
			name: string;
			config: ProviderConfigInput;
			sourceId: string;
		}>,
	): void {
		this.syncExtensionSources(activeSourceIds);
		for (const sourceId of new Set(activeSourceIds)) {
			this.clearSourceRegistrations(sourceId);
		}
		for (const { name, config, sourceId } of pending.splice(0)) {
			this.registerProvider(name, config, sourceId);
		}
	}

	/**
	 * Register a provider dynamically (from extensions).
	 *
	 * If provider has models: replaces all existing models for this provider.
	 * If provider has only baseUrl/headers: overrides existing models' URLs.
	 * If provider has streamSimple: registers a custom API streaming function.
	 * If provider has oauth: registers OAuth provider for /login support.
	 */
	registerProvider(providerName: string, config: ProviderConfigInput, sourceId?: string): void {
		if (providerName === NEON_PROVIDER || config.api === NEON_API) {
			throw new Error("Synthetic Neon is a reserved provider.");
		}
		if (config.streamSimple && !config.api) {
			throw new Error(`Provider ${providerName}: "api" is required when registering streamSimple.`);
		}

		validateProviderConfiguration(
			providerName,
			{
				baseUrl: config.baseUrl,
				headers: config.headers,
				apiKey: config.apiKey,
				api: config.api,
				oauthConfigured: Boolean(config.oauth),
				models: (config.models ?? []) as ProviderValidationModel[],
			},
			"runtime-register",
		);

		if (config.streamSimple && config.api) {
			const streamSimple = config.streamSimple;
			registerCustomApi(config.api, streamSimple, sourceId, (model, context, options) =>
				streamSimple(model, context, options as SimpleStreamOptions),
			);
		}

		if (config.oauth) {
			registerOAuthProvider({
				...config.oauth,
				id: providerName,
				sourceId,
			});
		}

		let sourceHandoff = false;
		if (sourceId) {
			this.#registeredProviderSources.add(sourceId);
			const previousSourceId = this.#runtimeProviderSourceByName.get(providerName);
			if (previousSourceId && previousSourceId !== sourceId) {
				const previousProviders = this.#runtimeProvidersBySource.get(previousSourceId);
				previousProviders?.delete(providerName);
				if (previousProviders && previousProviders.size === 0) {
					this.#runtimeProvidersBySource.delete(previousSourceId);
				}
				this.#clearRuntimeProviderState(providerName);
				sourceHandoff = true;
			}
			const sourceProviders = this.#runtimeProvidersBySource.get(sourceId) ?? new Set<string>();
			sourceProviders.add(providerName);
			this.#runtimeProvidersBySource.set(sourceId, sourceProviders);
			this.#runtimeProviderSourceByName.set(providerName, sourceId);
		}
		if (sourceHandoff) {
			this.#lastStaticLoadMtime = null;
			this.#reloadStaticModels();
		}

		if (config.apiKey) {
			const key = { keyConfig: config.apiKey, fallback: config.oauth !== undefined };
			this.#installProviderApiKey(providerName, key);
			// Persist runtime API keys so they survive #reloadStaticModels() cycles
			this.#runtimeProviderApiKeys.set(providerName, key);
		}

		if (config.models && config.models.length > 0) {
			// Build model overlays that persist across refresh() cycles
			const newOverlays: CustomModelOverlay[] = [];
			for (const modelDef of config.models) {
				const overlay = buildCustomModelOverlay(
					providerName,
					config.baseUrl!,
					config.api,
					config.headers,
					config.apiKey,
					config.authHeader,
					config.compat,
					undefined,
					modelDef as CustomModelDefinitionLike,
				);
				if (!overlay) {
					throw new Error(`Provider ${providerName}, model ${modelDef.id}: no "api" specified.`);
				}
				newOverlays.push(overlay);
			}
			// Store as runtime overlays so they survive #reloadStaticModels()
			this.#runtimeModelOverlays = this.#runtimeModelOverlays.filter(m => m.provider !== providerName);
			for (let oi = 0; oi < newOverlays.length; oi++) this.#runtimeModelOverlays.push(newOverlays[oi]!);

			const finalizedModels = newOverlays.map(overlay => finalizeCustomModel(overlay, { useDefaults: true }));
			const runtimeTransportOverride = this.#runtimeProviderOverrides.get(providerName);
			const withRuntimeTransportOverride = runtimeTransportOverride
				? finalizedModels.map(model => applyProviderTransportOverride(model, runtimeTransportOverride))
				: finalizedModels;

			const currentAll = this.#getStandardModels();
			const withoutReplaced = dropProviderModels(currentAll, new Set([providerName]));
			const fullWithRegistered = withoutReplaced.concat(withRuntimeTransportOverride);

			if (config.oauth?.modifyModels) {
				const credential = this.authStorage.getOAuthCredential(providerName);
				if (credential) {
					const modified = config.oauth.modifyModels(fullWithRegistered, credential);
					this.#models = modified;
					this.#reindexProviderModelsFromGlobal();
					return;
				}
			}

			this.#models = fullWithRegistered;
			this.#reindexProviderModelsFromGlobal();
			return;
		}

		if (config.fetchDynamicModels) {
			const fetcher = config.fetchDynamicModels;
			const providerBaseUrl = config.baseUrl ?? "";
			const providerApi = config.api;
			const providerHeaders = config.headers;
			const providerApiKey = config.apiKey;
			const providerAuthHeader = config.authHeader;
			const providerCompat = config.compat;
			const managerOptions: ModelManagerOptions<Api> = {
				providerId: providerName as Parameters<typeof createModelManager>[0]["providerId"],
				staticModels: [],
				cacheDbPath: this.#cacheDbPath,
				cacheTtlMs: DAY_MS,
				dynamicModelsAuthoritative: true,
				fetchDynamicModels: async () => {
					const apiKey = await this.#peekApiKeyForProvider(providerName);
					const resolvedKey = isAuthenticated(apiKey) ? apiKey : undefined;
					const modelDefs = await withRuntimeDynamicModelsTimeout(RUNTIME_DYNAMIC_MODEL_FETCH_TIMEOUT_MS, () =>
						fetcher(resolvedKey),
					);
					const results: Model<Api>[] = [];
					for (const modelDef of modelDefs) {
						const overlay = buildCustomModelOverlay(
							providerName,
							modelDef.baseUrl ?? providerBaseUrl,
							modelDef.api ?? providerApi,
							providerHeaders,
							providerApiKey,
							providerAuthHeader,
							providerCompat,
							undefined,
							modelDef as CustomModelDefinitionLike,
						);
						if (overlay) results.push(finalizeCustomModel(overlay, { useDefaults: true }));
					}
					return results.map(toModelSpec);
				},
			};
			this.#runtimeModelManagers.set(providerName, {
				options: managerOptions,
				sourceId: sourceId ?? "",
			});
			// Discovery is driven by refreshRuntimeProviders() after the drain — not
			// here, so registration has no network side effect and callers can await.
		}

		if (
			config.baseUrl ||
			config.headers ||
			config.apiKey ||
			config.authHeader !== undefined ||
			config.transport !== undefined
		) {
			const transportOverride = {
				baseUrl: config.baseUrl,
				headers: config.headers,
				apiKey: config.apiKey,
				authHeader: config.authHeader,
				transport: config.transport,
			};
			const nextRuntimeOverride = mergeProviderOverride(
				this.#runtimeProviderOverrides.get(providerName),
				transportOverride,
			);
			this.#runtimeProviderOverrides.set(providerName, nextRuntimeOverride);
			if (this.#models !== undefined) {
				this.#models = this.#models.map(model =>
					model.provider === providerName ? applyProviderTransportOverride(model, transportOverride) : model,
				);
				this.#reindexProviderModelsFromGlobal();
			} else {
				const models = this.#providerModels.get(providerName);
				if (models) {
					this.#providerModels.set(
						providerName,
						models.map(model => applyProviderTransportOverride(model, transportOverride)),
					);
				}
			}
		}
	}

	/** Normalize a model selector to the canonical cooldown key used for suppression. */
	normalizeSuppressedSelector(selector: string): string {
		return normalizeSuppressedSelector(selector, (provider, id) => this.find(provider, id) !== undefined);
	}

	/**
	 * Suppress a specific model selector (e.g., "provider/id") until a specific timestamp.
	 */
	suppressSelector(selector: string, untilMs: number): void {
		this.#suppressedSelectors.set(this.normalizeSuppressedSelector(selector), untilMs);
	}

	/**
	 * Check if a model selector is currently suppressed due to rate limits.
	 */
	isSelectorSuppressed(selector: string): boolean {
		const normalizedSelector = this.normalizeSuppressedSelector(selector);
		const suppressedUntil = this.#suppressedSelectors.get(normalizedSelector);
		if (!suppressedUntil) return false;
		if (suppressedUntil <= Date.now()) {
			this.#suppressedSelectors.delete(normalizedSelector);
			return false;
		}
		return true;
	}

	/**
	 * Clear the cooldown suppression for one selector after an explicit user selection.
	 */
	clearSuppressedSelector(selector: string): void {
		this.#suppressedSelectors.delete(this.normalizeSuppressedSelector(selector));
	}

	/**
	 * Clear all cooldown suppressions recorded via {@link suppressSelector}.
	 * Used to reset retry-fallback cooldown state without a full {@link refresh}.
	 */
	clearSuppressedSelectors(): void {
		this.#suppressedSelectors.clear();
	}
}

function mergeResolvedModels(baseModels: Model<Api>[], replacementModels: Model<Api>[]): Model<Api>[] {
	return mergeByModelKey(baseModels, replacementModels, (existing, replacementModel) => {
		if (!existing) return replacementModel;
		const supportsTools = replacementModel.supportsTools ?? existing.supportsTools;
		return {
			...replacementModel,
			contextWindow: replacementModel.contextWindow ?? existing.contextWindow,
			maxTokens: replacementModel.maxTokens ?? existing.maxTokens,
			omitMaxOutputTokens: replacementModel.omitMaxOutputTokens ?? existing.omitMaxOutputTokens,
			...(supportsTools !== undefined ? { supportsTools } : {}),
		};
	});
}

/** Merge custom models with built-in, replacing by provider+id match */
function mergeCustomModels(builtInModels: Model<Api>[], customModels: CustomModelOverlay[]): Model<Api>[] {
	return mergeByModelKey(builtInModels, customModels, (existingModel, customModel) => {
		if (!existingModel) return finalizeCustomModel(customModel, { useDefaults: true });
		// Same-id custom definitions replace bundled transport behavior, so the
		// patch is applied with the `replace` transport policy.
		return applyModelPatch(
			{
				...existingModel,
				id: customModel.id,
				provider: customModel.provider,
				api: customModel.api,
				baseUrl: customModel.baseUrl,
			},
			customModel,
			"replace",
		);
	});
}

function normalizeDiscoverableModels(providerConfig: DiscoveryProviderConfig, models: Model<Api>[]): Model<Api>[] {
	const withDecoderMetadata =
		providerConfig.discovery.type === "ollama" ||
		providerConfig.discovery.type === "llama.cpp" ||
		providerConfig.discovery.type === "lm-studio"
			? models.map(model =>
					buildModel({
						...model,
						imageInputDecoder: "stb",
						compat: model.compatConfig,
					} as ModelSpec<Api>),
				)
			: models;

	if (providerConfig.provider !== "ollama" || providerConfig.api !== "openai-responses") {
		return withDecoderMetadata;
	}

	const contextLengthOverride = getOllamaContextLengthOverride();
	return withDecoderMetadata.map(model => {
		const normalized =
			model.api === "openai-completions"
				? buildModel({
						...model,
						api: "openai-responses" as const,
						compat: model.compatConfig,
					} as ModelSpec<Api>)
				: model;
		if (contextLengthOverride === undefined) {
			return normalized;
		}
		return {
			...normalized,
			contextWindow: contextLengthOverride,
			maxTokens: Math.min(contextLengthOverride, DISCOVERY_DEFAULT_MAX_TOKENS),
		};
	});
}

/**
 * Whether discovery probes `providerConfig`'s endpoint on every refresh, fresh cache or not. A llama.cpp
 * server reports the context size it was started with, so a restart with a new `n_ctx` reaches the catalog
 * at the next launch instead of when the cached row expires.
 */
function reprobesEveryRefresh(providerConfig: DiscoveryProviderConfig): boolean {
	return providerConfig.discovery.type === "llama.cpp";
}

function configuredDiscoveryCacheProviderId(providerConfig: DiscoveryProviderConfig): string {
	if (providerConfig.discovery.type === "openai-models-list") {
		return `${providerConfig.provider}:openai-models-list-context-v2`;
	}
	if (providerConfig.discovery.type === "litellm") {
		// rich-v2 invalidates rows cached before reseller usage-suffix stripping
		// (stale display names like `MiniMax-M3 (3x usage)`); keep in lockstep
		// with the catalog package's `litellm:rich-vN` namespace.
		return `${providerConfig.provider}:litellm-rich-v2`;
	}
	return providerConfig.provider;
}

function mergeProviderOverride(
	baseOverride: ProviderOverride | undefined,
	override: ProviderOverride,
): ProviderOverride {
	return {
		baseUrl: override.baseUrl ?? baseOverride?.baseUrl,
		apiKey: override.apiKey ?? baseOverride?.apiKey,
		authHeader: override.authHeader ?? baseOverride?.authHeader,
		headers: override.headers
			? createLiveConfigHeaders([baseOverride?.headers, override.headers])
			: baseOverride?.headers,
		compat: override.compat ? mergeCompat(baseOverride?.compat, override.compat) : baseOverride?.compat,
		transport: override.transport ?? baseOverride?.transport,
	};
}

function applyProviderTransportOverride<T extends { baseUrl?: string; headers?: Record<string, string> }>(
	entry: T,
	override: Pick<ProviderOverride, "baseUrl" | "headers" | "authHeader" | "apiKey" | "transport">,
): T {
	const headers = createLiveConfigHeaders(override.headers ? [entry.headers, override.headers] : [entry.headers], {
		authHeader: override.authHeader,
		apiKeyConfig: override.apiKey,
	});
	return {
		...entry,
		baseUrl: override.baseUrl ?? entry.baseUrl,
		headers,
		// Preserve the model's existing transport when the override omits one;
		// providers without a `transport` field keep the default per-API dispatch.
		...(override.transport !== undefined ? { transport: override.transport } : {}),
	};
}

/** The OAuth login a registered provider offers to /login. */
export interface ProviderOAuthConfig {
	/** Display name in login UI. */
	name: string;
	/** Run the provider login flow and return credentials (or a plain API key) to persist. */
	login(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials | string>;
	/** Refresh expired credentials. Pass `signal` to the token request so an abandoned refresh stops. */
	refreshToken?(credentials: OAuthCredentials, signal?: AbortSignal): Promise<OAuthCredentials>;
	/** Convert credentials to an API key string for requests. */
	getApiKey?(credentials: OAuthCredentials): string;
	/** Optional model rewrite hook for credential-aware routing (e.g., enterprise URLs). */
	modifyModels?(models: Model<Api>[], credentials: OAuthCredentials): Model<Api>[];
}

/**
 * Input type for registerProvider API (from extensions).
 */
export interface ProviderConfigInput {
	baseUrl?: string;
	apiKey?: string;
	api?: Api;
	streamSimple?: (model: Model<Api>, context: Context, options?: SimpleStreamOptions) => AssistantMessageEventStream;
	headers?: Record<string, string>;
	compat?: ModelSpec<Api>["compat"];
	authHeader?: boolean;
	/** Streaming transport override — see {@link Model.transport}. */
	transport?: Model<Api>["transport"];
	oauth?: ProviderOAuthConfig;
	/**
	 * Async factory that fetches the live model list from the provider endpoint.
	 * When present, the result is run through the same SQLite model-cache as
	 * built-in providers (keyed by provider name, default 24 h TTL).
	 * The factory receives the resolved API key (undefined when unauthenticated).
	 */
	fetchDynamicModels?: (
		apiKey: string | undefined,
	) => Promise<readonly NonNullable<ProviderConfigInput["models"]>[number][]>;
	models?: Array<{
		id: string;
		name: string;
		api?: Api;
		baseUrl?: string;
		reasoning: boolean;
		thinking?: ThinkingConfig;
		input: ("text" | "image")[];
		supportsTools?: boolean;
		cost: {
			input: number;
			output: number;
			cacheRead: number;
			cacheWrite: number;
		};
		contextWindow: number;
		maxTokens: number;
		headers?: Record<string, string>;
		compat?: ModelSpec<Api>["compat"];
		contextPromotionTarget?: string;
		compactionModel?: string;
		premiumMultiplier?: number;
	}>;
}
