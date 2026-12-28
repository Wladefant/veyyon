import { errorMessage, HOUR_MS, MINUTE_MS } from "@veyyon/utils";
import { buildModel } from "./build";
import type { DiscoveryFailure, DiscoveryHooks } from "./discovery/failure";
import { readModelCache, writeModelCache } from "./model-cache";
import { type GeneratedProvider, getBundledModels } from "./models";
import { defaultModelsDevFallback } from "./modelsdev-overlay";
import { type Api, type Model, type ModelSpec, modelKind, type Provider } from "./types";

/** Materialized discovery rows plus kind provenance captured before policy can supply a kind. */
interface DiscoveredModelSet<TApi extends Api> {
	models: Model<TApi>[];
	explicitKindModels: ReadonlySet<Model<TApi>>;
}

import { isRecord } from "./utils";
import { collapseBuiltModelVariants } from "./variant-collapse";

const DEFAULT_CACHE_TTL_MS = 2 * HOUR_MS;
const NON_AUTHORITATIVE_RETRY_MS = 5 * MINUTE_MS;

/**
 * Controls when dynamic endpoint models should be fetched.
 */
export type ModelRefreshStrategy = "online" | "offline" | "online-if-uncached";

/**
 * Hook for loading and mapping models.dev fallback data into canonical model objects.
 */
export interface ModelsDevFallback<TApi extends Api = Api, TPayload = unknown> {
	/**
	 * Fetches raw fallback payload (for example from models.dev).
	 *
	 * Takes the same hooks as a dynamic discovery fetcher, for the same reason:
	 * only the implementation can tell a network failure from a non-ok status
	 * from an unreadable body, and those three send an operator to three
	 * different places.
	 */
	fetch(hooks?: DiscoveryHooks): Promise<TPayload>;
	/** Maps payload into provider models. */
	map(payload: TPayload, providerId: Provider): readonly ModelSpec<TApi>[];
	/**
	 * When true, mapped rows may enrich models another source serves (static,
	 * cache, or live discovery) but never introduce an id of their own. Twin
	 * overlays for OAuth surfaces set this: the endpoint's listing is
	 * subscription-gated, so an additive overlay would offer models that fail
	 * at request time.
	 */
	enrichOnly?: boolean;
	/**
	 * When true, mapped rows may introduce model ids absent from the static
	 * catalog without replacing or overriding static model metadata — including
	 * across fresh matching caches and fallback cache reads written before
	 * additive mode was enabled.
	 */
	additiveOnly?: boolean;
}

/**
 * Configuration for provider model resolution.
 */
export interface ModelManagerOptions<TApi extends Api = Api, TModelsDevPayload = unknown> {
	/** Provider id used for static lookup and cache namespacing. */
	providerId: Provider;
	/** Optional static list override. When omitted, bundled models.json is used. */
	staticModels?: readonly ModelSpec<TApi>[];
	/** Optional override for the cache database path. Default: <agent-dir>/models.db. */
	cacheDbPath?: string;
	/** Optional provider id override for cache namespacing. Defaults to providerId. */
	cacheProviderId?: string;
	/** Maximum cache age in milliseconds before considered stale. Default: 2h (`DEFAULT_CACHE_TTL_MS`). */
	cacheTtlMs?: number;
	/** When true, a successful dynamic fetch is the complete provider catalog and prunes static-only models. */
	dynamicModelsAuthoritative?: boolean;
	/** Cached model ids to ignore when the cache was written against a different static catalog fingerprint. */
	dropCachedModelIdsOnStaticMismatch?: readonly string[];
	/**
	 * Optional dynamic endpoint fetcher.
	 *
	 * Receives {@link DiscoveryHooks} so the reason for a `null` reaches whoever configured this manager. A
	 * fetcher that ignores the hooks still works and still answers `null`; what changes is that the caller
	 * can distinguish "the endpoint refused the connection" from "the endpoint listed no models", which was
	 * the same answer before and is why a provider could disappear from a picker with nothing explaining it.
	 *
	 * The parameter is OPTIONAL so that a caller holding one of these fetchers can invoke it with no
	 * argument -- which is how the provider suites in this package drive discovery directly. The manager
	 * always passes hooks, so a reader reads `hooks?.onFailure` rather than assuming either way.
	 */
	fetchDynamicModels?: (hooks?: DiscoveryHooks) => Promise<readonly ModelSpec<TApi>[] | null>;
	/**
	 * Called with the reason whenever a dynamic fetch produces no list.
	 *
	 * The catalog logs from no source file, so this is how the loss leaves the package. It fires for a
	 * failure the reader reported through its hooks AND for a fetcher that threw, which reaches the same
	 * `null` and used to be even quieter.
	 */
	onDiscoveryFailure?: (failure: DiscoveryFailure) => void;
	/**
	 * Whether a failed dynamic fetch restarts the retry backoff. Default true: the failure rewrites the cache
	 * row stamped with the current time, and `online-if-uncached` probes again once the row is
	 * `NON_AUTHORITATIVE_RETRY_MS` old. A caller that probes on every refresh whatever the cache holds sets
	 * false; the failure then rewrites the row only when its content changes, so an endpoint that stays down
	 * costs no disk write per launch.
	 */
	failureRestartsBackoff?: boolean;
	/** Optional models.dev fallback hook. */
	modelsDev?: ModelsDevFallback<TApi, TModelsDevPayload>;
	/** Clock override for deterministic tests. */
	now?: () => number;
}

/**
 * Resolution result.
 *
 * `stale` is false when the resolved catalog is authoritative for the selected provider:
 * - a non-empty dynamic catalog was fetched in this call,
 * - a still-fresh authoritative cache was reused in `online-if-uncached` mode, or
 * - the provider has no dynamic fetcher configured.
 */
export interface ModelResolutionResult<TApi extends Api = Api> {
	models: Model<TApi>[];
	stale: boolean;
}

/**
 * Stateful facade over provider model resolution.
 */
export interface ModelManager<TApi extends Api = Api> {
	refresh(strategy?: ModelRefreshStrategy): Promise<ModelResolutionResult<TApi>>;
}

/**
 * Creates a reusable provider model manager.
 */
export function createModelManager<TApi extends Api = Api, TModelsDevPayload = unknown>(
	options: ModelManagerOptions<TApi, TModelsDevPayload>,
): ModelManager<TApi> {
	return {
		refresh(strategy: ModelRefreshStrategy = "online-if-uncached") {
			return resolveProviderModels(options, strategy);
		},
	};
}

/**
 * Cheap fast path for trusted spec sources (caller-provided literals, our own
 * cache rows). Skips per-field validation; only guards against
 * catastrophically corrupt rows. Builds each spec into a runtime model.
 */
function passModelList<TApi extends Api>(value: unknown): Model<TApi>[] {
	if (!Array.isArray(value)) {
		return [];
	}
	const out: Model<TApi>[] = [];
	for (const item of value) {
		if (item === null || typeof item !== "object" || typeof (item as { id: unknown }).id !== "string") {
			continue;
		}
		out.push(buildModel(item as ModelSpec<TApi>));
	}
	return out;
}

/**
 * Resolves provider models with source precedence:
 * static -> models.dev -> cache -> dynamic.
 *
 * Later sources override earlier ones by model id.
 */
export async function resolveProviderModels<TApi extends Api = Api, TModelsDevPayload = unknown>(
	options: ModelManagerOptions<TApi, TModelsDevPayload>,
	strategy: ModelRefreshStrategy = "online-if-uncached",
): Promise<ModelResolutionResult<TApi>> {
	const cacheProviderId = options.cacheProviderId ?? options.providerId;
	const now = options.now ?? Date.now;
	const ttlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
	const dbPath = options.cacheDbPath;
	const staticModels = options.staticModels
		? passModelList<TApi>(options.staticModels)
		: (getBundledModels(options.providerId as GeneratedProvider) as Model<TApi>[]);
	const cache = readModelCache<TApi>(cacheProviderId, ttlMs, now, dbPath);
	const dynamicModelsAuthoritative = options.dynamicModelsAuthoritative ?? false;
	const modelsDev = options.modelsDev ?? defaultModelsDevFallback<TApi>(options.providerId, options.cacheDbPath);
	const dynamicFetcher = options.fetchDynamicModels;
	const hasDynamicFetcher = typeof dynamicFetcher === "function";
	const additiveStaticModelIds =
		modelsDev?.additiveOnly && staticModels.length > 0 ? new Set(staticModels.map(model => model.id)) : undefined;
	// Both policies can prune ids even when discovery supplies the entire catalog.
	const policy = dynamicModelsAuthoritative ? "authoritative" : "merged";
	const overlay = modelsDev?.enrichOnly
		? modelsDev.additiveOnly
			? "enrich-additive"
			: "enrich"
		: modelsDev?.additiveOnly
			? "additive"
			: "add";
	const prefix = `${MODEL_CACHE_FINGERPRINT_VERSION}:${policy}:${overlay}:`;
	const staticHash = fingerprintStatic(staticModels);
	const staticFingerprint = prefix + staticHash;
	const cacheFingerprintMatches = cache?.staticFingerprint === staticFingerprint;
	const legacyOverlay = modelsDev?.enrichOnly ? "enrich" : "add";
	const legacyAdditiveFingerprintMatches =
		modelsDev?.additiveOnly === true &&
		!hasDynamicFetcher &&
		cache?.staticFingerprint === `${MODEL_CACHE_FINGERPRINT_VERSION}:${policy}:${legacyOverlay}:${staticHash}`;
	const hasUsableFreshCache =
		cache?.fresh === true &&
		(cacheFingerprintMatches ||
			legacyAdditiveFingerprintMatches ||
			(!dynamicModelsAuthoritative && cache.staticFingerprint.startsWith(prefix)));
	const hasAuthoritativeCache = ((cache?.authoritative ?? false) && hasUsableFreshCache) || !hasDynamicFetcher;
	const cacheAgeMs = cache ? now() - cache.updatedAt : Number.POSITIVE_INFINITY;
	const shouldFetchFromNetwork = shouldFetchRemoteSources(
		strategy,
		hasUsableFreshCache,
		hasAuthoritativeCache,
		cacheAgeMs,
	);

	// Cold-start fast path: when a fresh, authoritative cache exists, the network
	// fetch is skipped, AND the static catalog slice is byte-identical to what
	// was merged in last time, the cache row IS the authoritative merge result.
	// Re-running `mergeDynamicModels(static, cache)` would just rebuild the same
	// objects (~800ms in the steady-state cold-start profile for `veyyon -p hi`).
	// Overlay-only caches written before additive semantics were enabled still
	// strip same-id rows here; snapshots already written under `additiveOnly`
	// preserve any legitimate dynamic overrides of static ids.
	if (
		!shouldFetchFromNetwork &&
		cache?.fresh &&
		hasAuthoritativeCache &&
		(cacheFingerprintMatches || legacyAdditiveFingerprintMatches)
	) {
		const cachedModels = passModelList<TApi>(cache.models);
		const resolvedModels =
			additiveStaticModelIds && legacyAdditiveFingerprintMatches && !dynamicModelsAuthoritative
				? mergeDynamicModels(
						staticModels,
						cachedModels.filter(model => !additiveStaticModelIds.has(model.id)),
					)
				: cachedModels;
		return {
			models: collapseBuiltModelVariants(resolvedModels),
			stale: false,
		};
	}

	const [fetchedModelsDevModels, fetchedDynamicModels] = shouldFetchFromNetwork
		? await Promise.all([
				fetchModelsDev(options, modelsDev),
				dynamicFetcher ? fetchDynamicModels(dynamicFetcher, options.onDiscoveryFailure) : null,
			])
		: [null, null];
	const shouldUseFreshCacheAsAuthoritative =
		strategy === "online-if-uncached" && hasUsableFreshCache && hasAuthoritativeCache;
	const dynamicFetchSucceeded = fetchedDynamicModels !== null;
	const preparedCacheModels = dynamicFetchSucceeded
		? []
		: prepareCacheModelsForStaticMismatch(
				normalizeModelList<TApi>(cache?.models ?? []).models,
				staticModels,
				cacheFingerprintMatches,
				options.dropCachedModelIdsOnStaticMismatch,
			);
	// Additive shared-catalog rows may only introduce IDs. Strip static-id rows
	// from overlay-only caches or legacy caches written before additive mode was
	// enabled, while preserving legitimate dynamic overrides stored in additive
	// caches for providers with a dynamic fetcher.
	const cacheModels =
		additiveStaticModelIds && shouldSanitizeAdditiveCache(hasDynamicFetcher, cache?.staticFingerprint)
			? preparedCacheModels.filter(model => !additiveStaticModelIds.has(model.id))
			: preparedCacheModels;
	const dynamicModels = fetchedDynamicModels?.models ?? [];
	const dynamicResultAuthoritative = dynamicModels.length > 0;
	// `fetchModelsDev` already built these rows. A second `buildModel` would read
	// each row's resolved compat as its sparse override record.
	const modelsDevModelsAll = fetchedModelsDevModels?.models ?? [];
	// An enrich-only overlay (OAuth twin surfaces) fills declared surfaces on ids
	// some real source serves and never adds an id of its own: the endpoint's
	// listing is subscription-gated, so overlay-only ids would fail at request time.
	const enrichedModelsDevModels = modelsDev?.enrichOnly
		? modelsDevModelsAll.filter(model => {
				return (
					staticModels.some(served => served.id === model.id) ||
					cacheModels.some(served => served.id === model.id) ||
					dynamicModels.some(served => served.id === model.id)
				);
			})
		: modelsDevModelsAll;
	const modelsDevModels = additiveStaticModelIds
		? enrichedModelsDevModels.filter(model => !additiveStaticModelIds.has(model.id))
		: enrichedModelsDevModels;
	const mergedWithModelsDev = mergeDynamicModels(
		staticModels,
		modelsDevModels,
		fetchedModelsDevModels?.explicitKindModels,
	);
	const mergedWithCache = mergeDynamicModels(mergedWithModelsDev, cacheModels);
	const mergedModels = mergeDynamicModels(mergedWithCache, dynamicModels, fetchedDynamicModels?.explicitKindModels);
	const models = collapseBuiltModelVariants(
		dynamicModelsAuthoritative && dynamicFetchSucceeded ? retainModelIds(mergedModels, dynamicModels) : mergedModels,
	);
	const dynamicAuthoritative = !hasDynamicFetcher || dynamicResultAuthoritative || shouldUseFreshCacheAsAuthoritative;
	if (shouldFetchFromNetwork) {
		if (dynamicFetchSucceeded) {
			const mergedSnapshot = mergeDynamicModels(
				mergeDynamicModels(staticModels, modelsDevModels, fetchedModelsDevModels?.explicitKindModels),
				dynamicModels,
				fetchedDynamicModels?.explicitKindModels,
			);
			const snapshotModels = dynamicModelsAuthoritative
				? retainModelIds(mergedSnapshot, dynamicModels)
				: mergedSnapshot;
			writeModelCache(
				cacheProviderId,
				now(),
				collapseBuiltModelVariants(snapshotModels),
				dynamicResultAuthoritative,
				staticFingerprint,
				dbPath,
			);
		} else {
			// Remote fetch failed. Re-persist any prior catalog as a
			// non-authoritative snapshot so stale state stays visible while the
			// retry backoff applies. When there is no prior cache and nothing to
			// preserve (a discovery-only provider on its first failed fetch), leave
			// the row absent rather than writing an empty snapshot: an empty
			// non-authoritative row reads back as a fresh catalog and suppresses
			// refetch for NON_AUTHORITATIVE_RETRY_MS, hiding every discovery-only
			// model until it ages out. Writing nothing lets the next launch retry
			// immediately (Refs #107).
			const latestCache = readModelCache<TApi>(cacheProviderId, ttlMs, now, dbPath);
			const effectiveLatestCache = latestCache ?? cache;
			const latestCacheFingerprintMatches = effectiveLatestCache?.staticFingerprint === staticFingerprint;
			const preparedLatestCacheModels = prepareCacheModelsForStaticMismatch(
				normalizeModelList<TApi>(effectiveLatestCache?.models ?? []).models,
				staticModels,
				latestCacheFingerprintMatches,
				options.dropCachedModelIdsOnStaticMismatch,
			);
			const latestCacheModels =
				additiveStaticModelIds &&
				shouldSanitizeAdditiveCache(hasDynamicFetcher, effectiveLatestCache?.staticFingerprint)
					? preparedLatestCacheModels.filter(model => !additiveStaticModelIds.has(model.id))
					: preparedLatestCacheModels;
			const fallbackSnapshotModels = collapseBuiltModelVariants(
				mergeDynamicModels(
					mergeDynamicModels(staticModels, modelsDevModels, fetchedModelsDevModels?.explicitKindModels),
					latestCacheModels,
				),
			);
			if (fallbackSnapshotModels.length > 0 || latestCache !== null || cache !== null) {
				writeModelCache(cacheProviderId, now(), fallbackSnapshotModels, false, staticFingerprint, dbPath, {
					skipUnchanged: options.failureRestartsBackoff === false,
				});
			}
		}
	}
	return {
		models,
		stale: !dynamicAuthoritative,
	};
}

async function fetchModelsDev<TApi extends Api, TModelsDevPayload>(
	options: ModelManagerOptions<TApi, TModelsDevPayload>,
	modelsDev: ModelsDevFallback<TApi, TModelsDevPayload> | undefined,
): Promise<DiscoveredModelSet<TApi> | null> {
	// A provider without its own hook gets the shared models.dev overlay: one
	// cached catalog fetch, mapped through the provider's descriptor, so its
	// declared surfaces track upstream between releases (OpenCode's ModelsDev
	// discipline — the catalog comes from models.dev, never from local
	// derivation). Providers models.dev does not catalog get no overlay.
	// The caller resolves the fallback once so its enrichOnly flag steers the
	// merge, not just the fetch.
	if (!modelsDev) {
		return null;
	}

	const onFailure = options.onDiscoveryFailure;
	try {
		const payload = await modelsDev.fetch({ onFailure });
		const rejected: string[] = [];
		const { models, explicitKindModels } = normalizeModelList<TApi>(
			modelsDev.map(payload, options.providerId),
			rejection => {
				rejected.push(`${rejection.id} (${rejection.field})`);
			},
		);
		if (rejected.length > 0) {
			// Same reason as the dynamic path: one drifted field usually disqualifies the whole payload, so this
			// is reported once per fetch instead of once per model.
			onFailure?.({
				stage: "payload",
				url: "",
				detail: `${rejected.length} models.dev models rejected: ${rejected.slice(0, 5).join(", ")}${rejected.length > 5 ? ", ..." : ""}`,
			});
		}
		return { models, explicitKindModels };
	} catch (error) {
		// Null means this source produced no list, and the manager then falls through to the next source (cache,
		// then static models) rather than reporting an empty catalog. A fetch that THREW never reached its own
		// hooks, so the reason is reported here, as `unhandled` -- that stage says the fault is a bug on this
		// side rather than something the provider did.
		onFailure?.({ stage: "unhandled", url: "", detail: errorMessage(error) });
		return null;
	}
}

async function fetchDynamicModels<TApi extends Api>(
	fetcher: (hooks?: DiscoveryHooks) => Promise<readonly ModelSpec<TApi>[] | null>,
	onFailure: ((failure: DiscoveryFailure) => void) | undefined,
): Promise<DiscoveredModelSet<TApi> | null> {
	try {
		const models = await fetcher({ onFailure });
		if (models === null) {
			return null;
		}
		const rejected: string[] = [];
		const { models: normalized, explicitKindModels } = normalizeModelList<TApi>(models, rejection => {
			rejected.push(`${rejection.id} (${rejection.field})`);
		});
		if (rejected.length > 0) {
			// Reported per fetch rather than per spec: one drifted field usually disqualifies every model in the
			// payload, and a hundred identical lines would bury the one fact that matters.
			onFailure?.({
				stage: "payload",
				url: "",
				detail: `${rejected.length} of ${models.length} models rejected: ${rejected.slice(0, 5).join(", ")}${rejected.length > 5 ? ", ..." : ""}`,
			});
		}
		if (models.length > 0 && normalized.length === 0) {
			// The fetch itself worked, so returning `[]` would count as SUCCESS: the manager would write an
			// authoritative cache row from a wholly rejected list and hand the user an empty catalog. Null is the
			// truthful answer -- this source produced no usable models -- and it keeps the cache non-authoritative
			// so the next run retries instead of trusting the empty snapshot.
			return null;
		}
		return { models: normalized, explicitKindModels };
	} catch (error) {
		// Null means this source produced no list, and the manager then falls through to the next source
		// (cache, then static models) rather than reporting an empty catalog. A fetcher that THREW never got
		// to report through its hooks, so the reason is reported here instead -- and it is a bug rather than a
		// provider problem, which is what the `unhandled` stage says.
		onFailure?.({ stage: "unhandled", url: "", detail: errorMessage(error) });
		return null;
	}
}

function shouldFetchRemoteSources(
	strategy: ModelRefreshStrategy,
	hasFreshCache: boolean,
	hasAuthoritativeCache: boolean,
	cacheAgeMs: number,
): boolean {
	if (strategy === "offline") {
		return false;
	}
	if (strategy === "online") {
		return true;
	}
	// online-if-uncached: skip fetch if cache is fresh.
	// For non-authoritative caches (dynamic fetch failed or returned no models),
	// use a shorter retry interval instead of retrying every startup.
	if (!hasFreshCache) {
		return true;
	}
	if (!hasAuthoritativeCache) {
		return cacheAgeMs >= NON_AUTHORITATIVE_RETRY_MS;
	}
	return false;
}

function prepareCacheModelsForStaticMismatch<TApi extends Api>(
	models: readonly Model<TApi>[],
	staticModels: readonly Model<TApi>[],
	cacheFingerprintMatches: boolean,
	ids: readonly string[] | undefined,
): Model<TApi>[] {
	if (models.length === 0) {
		return [];
	}
	if (cacheFingerprintMatches) {
		return models.slice();
	}

	const droppedIds = ids && ids.length > 0 ? new Set(ids) : undefined;
	const staticIds = staticModels.length > 0 ? new Set(staticModels.map(model => model.id)) : undefined;
	const sanitizedModels: Model<TApi>[] = [];
	for (const model of models) {
		if (droppedIds?.has(model.id)) {
			continue;
		}
		sanitizedModels.push(staticIds?.has(model.id) ? { ...model, contextWindow: null, maxTokens: null } : model);
	}
	return sanitizedModels;
}

function isCacheWrittenAdditiveOnly(staticFingerprint: string | undefined): boolean {
	if (!staticFingerprint) {
		return false;
	}
	const overlay = staticFingerprint.split(":")[2];
	return overlay === "additive" || overlay === "enrich-additive";
}

function shouldSanitizeAdditiveCache(hasDynamicFetcher: boolean, cacheStaticFingerprint: string | undefined): boolean {
	return !hasDynamicFetcher || !isCacheWrittenAdditiveOnly(cacheStaticFingerprint);
}

function mergeDynamicModels<TApi extends Api>(
	baseModels: readonly Model<TApi>[],
	dynamicModels: readonly Model<TApi>[],
	explicitKindModels?: ReadonlySet<Model<TApi>>,
): Model<TApi>[] {
	// Empty-delta fast path: `mergeDynamicModels(base, [])` is the common shape
	// after we've already merged the first pair. When `baseModels` is empty we
	// still run the Map merge so duplicate ids in `dynamicModels` collapse
	// consistently with non-empty bases.
	if (dynamicModels.length === 0) return baseModels.length === 0 ? [] : baseModels.slice();
	const merged = new Map<string, Model<TApi>>(baseModels.map(model => [model.id, model]));
	for (const dynamicModel of dynamicModels) {
		if (!dynamicModel?.id) {
			continue;
		}
		const existingModel = merged.get(dynamicModel.id);
		if (!existingModel) {
			merged.set(dynamicModel.id, dynamicModel);
			continue;
		}
		// A policy-derived kind on a chat row is not permission to replace an
		// authored runner. Only a kind present before materialization can do so.
		if (modelKind(existingModel) !== "chat" && !explicitKindModels?.has(dynamicModel)) {
			continue;
		}
		merged.set(dynamicModel.id, mergeDynamicModel(existingModel, dynamicModel));
	}
	return Array.from(merged.values());
}

function retainModelIds<TApi extends Api>(
	models: readonly Model<TApi>[],
	retainedModels: readonly Model<TApi>[],
): Model<TApi>[] {
	if (models.length === 0) return [];
	const retainedIds = new Set(retainedModels.map(model => model.id));
	// A chat endpoint never lists a role-specific runner (an image model), so
	// authoritative discovery prunes chat rows only.
	return models.filter(model => modelKind(model) !== "chat" || retainedIds.has(model.id));
}

/**
 * Stable, low-collision fingerprint of a static catalog slice. Cached by
 * reference so repeat calls in the same process (e.g. multiple cold-start
 * arms calling `resolveProviderModels` with the same `staticModels` array)
 * skip the JSON+hash work after the first call.
 */
const MODEL_CACHE_FINGERPRINT_VERSION = "merge-v5";
const kStaticFingerprint = Symbol("model-manager.staticFingerprint");
type ModelArrayWithFingerprint = readonly Model<Api>[] & {
	[kStaticFingerprint]?: string;
};
function fingerprintStatic<TApi extends Api>(models: readonly Model<TApi>[]): string {
	if (models.length === 0) return "empty";
	const tagged = models as ModelArrayWithFingerprint;
	const cached = tagged[kStaticFingerprint];
	if (cached !== undefined) return cached;
	// `Bun.hash` returns a `bigint`; base36 keeps the string short for the
	// SQLite column without sacrificing distinguishability.
	const fingerprint = Bun.hash(JSON.stringify(models)).toString(36);
	tagged[kStaticFingerprint] = fingerprint;
	return fingerprint;
}

function mergeDynamicModel<TApi extends Api>(existingModel: Model<TApi>, dynamicModel: Model<TApi>): Model<TApi> {
	// When discovery resolves the same model id to a different endpoint (e.g.
	// a GitHub Copilot business/enterprise host), the bundled reference's
	// capabilities are pinned to another endpoint and no longer apply. Copilot
	// dynamic discovery also pre-applies the correct image fallback for omitted
	// `supports.vision`, so its explicit `false` must not be OR-upgraded by the
	// canonical bundled model.
	// DeepInfra tags govern modality authoritatively without requiring endpointChanged.
	const endpointChanged = existingModel.baseUrl !== dynamicModel.baseUrl;
	const dynamicInputAuthoritative =
		endpointChanged ||
		(existingModel.provider === "github-copilot" && dynamicModel.provider === "github-copilot") ||
		(existingModel.provider === "deepinfra" && dynamicModel.provider === "deepinfra");
	const supportsImage = dynamicInputAuthoritative
		? dynamicModel.input.includes("image")
		: existingModel.input.includes("image") || dynamicModel.input.includes("image");
	const supportsVideo = dynamicInputAuthoritative
		? dynamicModel.input.includes("video")
		: existingModel.input.includes("video") || dynamicModel.input.includes("video");
	const input: ("text" | "image" | "video")[] = ["text"];
	if (supportsImage) input.push("image");
	if (supportsVideo) input.push("video");
	const contextWindow = preferDiscoveryLimit(dynamicModel.contextWindow, existingModel.contextWindow);
	// Re-build from spec stage: sparse compat comes from `compatConfig` (the
	// verbatim override vocabulary), never the resolved `compat` record.
	return buildModel({
		...existingModel,
		...dynamicModel,
		// A collapsed row's effort routing is owned by its collapse table:
		// neither discovery nor the overlay may re-derive it (the same rule
		// resolveModelThinking implements). buildModel always emits the
		// `thinking` key, so an overlay row declaring no surface would
		// otherwise overwrite the routing with undefined.
		thinking:
			existingModel.thinking?.effortRouting !== undefined
				? existingModel.thinking
				: (dynamicModel.thinking ?? existingModel.thinking),
		name: preferDiscoveryName(dynamicModel.name, existingModel.name, dynamicModel.id),
		reasoning: existingModel.reasoning || dynamicModel.reasoning,
		input,
		cost: {
			input: preferDiscoveryCost(dynamicModel.cost.input, existingModel.cost.input),
			output: preferDiscoveryCost(dynamicModel.cost.output, existingModel.cost.output),
			cacheRead: preferDiscoveryCost(dynamicModel.cost.cacheRead, existingModel.cost.cacheRead),
			cacheWrite: preferDiscoveryCost(dynamicModel.cost.cacheWrite, existingModel.cost.cacheWrite),
		},
		contextWindow,
		maxTokens: preferDiscoveryLimit(dynamicModel.maxTokens, existingModel.maxTokens, contextWindow),
		headers: dynamicModel.headers ? { ...existingModel.headers, ...dynamicModel.headers } : existingModel.headers,
		compat: dynamicModel.compatConfig ?? existingModel.compatConfig,
		contextPromotionTarget: dynamicModel.contextPromotionTarget ?? existingModel.contextPromotionTarget,
	} as ModelSpec<TApi>);
}

function preferDiscoveryCost(discoveryCost: number, fallbackCost: number): number {
	if (Number.isFinite(discoveryCost) && discoveryCost > 0) {
		return discoveryCost;
	}
	return fallbackCost;
}

function preferDiscoveryName(discoveryName: string, fallbackName: string, modelId: string): string {
	const normalizedDiscoveryName = discoveryName.trim();
	if (normalizedDiscoveryName.length === 0) {
		return fallbackName;
	}
	if (normalizedDiscoveryName === modelId && fallbackName !== modelId) {
		return fallbackName;
	}
	return normalizedDiscoveryName;
}

function isPositiveLimit(limit: number | null): limit is number {
	return limit !== null && Number.isFinite(limit) && limit > 0;
}

function preferDiscoveryLimit(
	discoveryLimit: number | null,
	fallbackLimit: number | null,
	contextWindow: number | null = null,
): number | null {
	const placeholder = discoveryLimit === 4096 && fallbackLimit !== null && fallbackLimit > discoveryLimit;
	if (isPositiveLimit(discoveryLimit) && !placeholder) {
		return discoveryLimit;
	}
	if (isPositiveLimit(fallbackLimit) && isPositiveLimit(contextWindow)) {
		return Math.min(fallbackLimit, contextWindow);
	}
	return fallbackLimit;
}

/**
 * Build the models a spec list actually yields, naming every spec it had to drop.
 *
 * `onRejected` receives one call per dropped spec with the id it claimed (or `"<no id>"` when even that was
 * unusable) and the field that disqualified it. Dropping specs silently is how a provider payload drift
 * turns into an empty model picker with nothing anywhere saying why, so callers that have somewhere to
 * report pass the sink; the static and models.dev paths, whose input is generated in-repo rather than
 * fetched, do not.
 */
function normalizeModelList<TApi extends Api>(
	value: unknown,
	onRejected?: (rejection: { id: string; field: string }) => void,
): DiscoveredModelSet<TApi> {
	if (!Array.isArray(value)) {
		return { models: [], explicitKindModels: new Set() };
	}
	const models: Model<TApi>[] = [];
	const explicitKindModels = new Set<Model<TApi>>();
	for (const item of value) {
		const field = modelSpecRejection(item);
		if (field === null) {
			const spec = item as ModelSpec<TApi>;
			const model = buildModel(spec);
			models.push(model);
			if (spec.kind !== undefined) {
				explicitKindModels.add(model);
			}
			continue;
		}
		const id = isRecord(item) && typeof item.id === "string" && item.id.length > 0 ? item.id : "<no id>";
		onRejected?.({ id, field });
	}
	return { models, explicitKindModels };
}

/** Spec fields that must be non-empty strings, in the order a rejection reports them. */
const MODEL_SPEC_STRING_FIELDS = ["id", "name", "api", "provider", "baseUrl"] as const;

/** Spec limits that are `null` or a finite positive number, in the order a rejection reports them. */
const MODEL_SPEC_LIMIT_FIELDS = ["contextWindow", "maxTokens"] as const;

/** Cost fields that must be finite numbers, in the order a rejection reports them. */
const MODEL_COST_FIELDS = ["input", "output", "cacheRead", "cacheWrite"] as const;

/**
 * The first field that disqualifies `value` as a {@link ModelSpec}, as a dotted path, or `null` if it is one.
 *
 * The field name is the point. A provider that answers 200 with a real-looking model list whose `cost` has
 * no `cacheRead`, or whose `contextWindow` arrives as a string, produces an empty catalog; without the name
 * of the field that failed, an operator sees a model picker with nothing in it and has no way to tell a
 * payload drift from a provider outage.
 */
function modelSpecRejection(value: unknown): string | null {
	if (!isRecord(value)) {
		return "not an object";
	}
	const v = value as {
		id?: unknown;
		name?: unknown;
		api?: unknown;
		provider?: unknown;
		baseUrl?: unknown;
		reasoning?: unknown;
		input?: unknown;
		cost?: unknown;
		contextWindow?: unknown;
		maxTokens?: unknown;
	};
	for (const field of MODEL_SPEC_STRING_FIELDS) {
		const s = v[field];
		if (typeof s !== "string" || s.length === 0) {
			return field;
		}
	}
	if (typeof v.reasoning !== "boolean") {
		return "reasoning";
	}
	if (!isModelInputArray(v.input)) {
		return "input";
	}
	const costField = modelCostRejection(v.cost);
	if (costField !== null) {
		return costField;
	}
	for (const field of MODEL_SPEC_LIMIT_FIELDS) {
		// Finite positive: NaN > 0 is false, +Infinity < Infinity is false.
		const n = v[field];
		if (n !== null && (typeof n !== "number" || !(n > 0 && n < Infinity))) {
			return field;
		}
	}
	return null;
}

function isModelInputArray(value: unknown): value is ("text" | "image" | "video")[] {
	if (!Array.isArray(value) || value.length === 0) {
		return false;
	}
	for (let i = 0; i < value.length; i++) {
		const item = value[i];
		if (item !== "text" && item !== "image" && item !== "video") {
			return false;
		}
	}
	return true;
}

/** The first `cost` field that disqualifies a spec, as `cost.<field>`, or `null` when the cost is usable. */
function modelCostRejection(value: unknown): string | null {
	if (!isRecord(value)) {
		return "cost";
	}
	const c = value as {
		input?: unknown;
		output?: unknown;
		cacheRead?: unknown;
		cacheWrite?: unknown;
	};
	for (const field of MODEL_COST_FIELDS) {
		// Finite (NaN-safe): -Infinity < x < Infinity rejects NaN and both infinities.
		// Preserves original behavior: 0 and negatives remain valid.
		const n = c[field];
		if (typeof n !== "number" || !(n > -Infinity && n < Infinity)) {
			return `cost.${field}`;
		}
	}
	return null;
}
