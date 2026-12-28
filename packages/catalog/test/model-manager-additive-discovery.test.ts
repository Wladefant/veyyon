import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { removeWithRetries } from "@veyyon/utils";
// Relative imports so tests in a git worktree always exercise this checkout's source.
import { readModelCache } from "../src/model-cache";
import { type ModelsDevFallback, resolveProviderModels } from "../src/model-manager";
import type { ModelSpec } from "../src/types";

type TestSpec = ModelSpec<"openai-completions">;

const PROVIDER_ID = "additive-discovery-test";

function makeSpec(id: string, overrides: Partial<TestSpec> = {}): TestSpec {
	return {
		id,
		name: `Model ${id}`,
		api: "openai-completions",
		provider: PROVIDER_ID,
		baseUrl: "https://example.invalid/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 },
		contextWindow: 128_000,
		maxTokens: 16_384,
		...overrides,
	};
}

const tempDirs: string[] = [];

async function makeTempDbPath(prefix: string): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return path.join(dir, "models.db");
}

afterEach(async () => {
	for (const dir of tempDirs.splice(0)) {
		await removeWithRetries(dir);
	}
});

describe("ModelManager additiveOnly runtime discovery invariants", () => {
	test("online additiveOnly overlay introduces new ids without overriding static metadata or duplicating ids", async () => {
		const cacheDbPath = await makeTempDbPath("veyyon-additive-online-");
		const staticPrimary = makeSpec("static-primary", {
			name: "Curated Static Primary",
			contextWindow: 200_000,
			maxTokens: 32_768,
			headers: { "X-Static": "keep" },
		});
		const staticSecondary = makeSpec("static-secondary", {
			name: "Curated Static Secondary",
		});
		const overlayCollision = makeSpec("static-primary", {
			name: "Untrusted Overlay Override",
			contextWindow: 1,
			maxTokens: 1,
			cost: { input: 999, output: 999, cacheRead: 0, cacheWrite: 0 },
		});
		const overlayAdded = makeSpec("overlay-added", {
			name: "Overlay Added Model",
			contextWindow: 64_000,
			maxTokens: 8_192,
		});

		const result = await resolveProviderModels(
			{
				providerId: PROVIDER_ID,
				cacheDbPath,
				staticModels: [staticPrimary, staticSecondary],
				modelsDev: {
					additiveOnly: true,
					fetch: async () => [overlayCollision, overlayAdded],
					map: payload => payload,
				},
			},
			"online",
		);

		const ids = result.models.map(model => model.id);
		expect(ids).toEqual(["static-primary", "static-secondary", "overlay-added"]);
		expect(new Set(ids).size).toBe(ids.length);
		expect(result.models.find(model => model.id === "static-primary")).toMatchObject({
			name: "Curated Static Primary",
			contextWindow: 200_000,
			maxTokens: 32_768,
			cost: staticPrimary.cost,
			headers: { "X-Static": "keep" },
		});
		expect(result.models.find(model => model.id === "overlay-added")).toMatchObject({
			name: "Overlay Added Model",
			contextWindow: 64_000,
			maxTokens: 8_192,
		});
	});

	test("merges live dynamic discovery subset with static and additive overlay models without pruning static models", async () => {
		const cacheDbPath = await makeTempDbPath("veyyon-additive-dynamic-subset-");
		const staticKept = makeSpec("static-kept", { name: "Static Kept", contextWindow: 100_000 });
		const staticUpdatedByDynamic = makeSpec("static-updated", {
			name: "Static Original",
			contextWindow: 100_000,
		});
		const overlayCollision = makeSpec("static-kept", {
			name: "Overlay Must Not Override Static",
			contextWindow: 1,
		});
		const overlayShared = makeSpec("shared-overlay-dynamic", {
			name: "Overlay Version",
			contextWindow: 64_000,
		});
		const overlayOnly = makeSpec("overlay-only", {
			name: "Overlay Only",
		});
		const dynamicUpdateForStatic = makeSpec("static-updated", {
			name: "Dynamic Live Update",
			contextWindow: 256_000,
		});
		const dynamicWinsOverOverlay = makeSpec("shared-overlay-dynamic", {
			name: "Dynamic Version",
			contextWindow: 512_000,
		});
		const dynamicOnly = makeSpec("dynamic-only", {
			name: "Dynamic Only",
		});

		const result = await resolveProviderModels(
			{
				providerId: PROVIDER_ID,
				cacheDbPath,
				staticModels: [staticKept, staticUpdatedByDynamic],
				modelsDev: {
					additiveOnly: true,
					fetch: async () => [overlayCollision, overlayShared, overlayOnly],
					map: payload => payload,
				},
				fetchDynamicModels: async () => [dynamicUpdateForStatic, dynamicWinsOverOverlay, dynamicOnly],
			},
			"online",
		);

		const ids = result.models.map(model => model.id);
		expect(new Set(ids).size).toBe(ids.length);
		expect(ids.slice().sort()).toEqual([
			"dynamic-only",
			"overlay-only",
			"shared-overlay-dynamic",
			"static-kept",
			"static-updated",
		]);
		expect(result.stale).toBe(false);
		expect(result.models.find(model => model.id === "static-kept")).toMatchObject({
			name: "Static Kept",
			contextWindow: 100_000,
		});
		expect(result.models.find(model => model.id === "static-updated")).toMatchObject({
			name: "Dynamic Live Update",
			contextWindow: 256_000,
		});
		expect(result.models.find(model => model.id === "shared-overlay-dynamic")).toMatchObject({
			name: "Dynamic Version",
			contextWindow: 512_000,
		});
	});

	test("sanitizes a fresh matching cache in the cold-start fast path when additiveOnly is enabled", async () => {
		const cacheDbPath = await makeTempDbPath("veyyon-additive-fresh-cache-");
		const staticModel = makeSpec("bundled-model", {
			name: "Bundled Model",
			contextWindow: 200_000,
			maxTokens: 32_768,
		});
		const cachedOverride = makeSpec("bundled-model", {
			name: "Untrusted Cached Override",
			contextWindow: 1,
			maxTokens: 1,
		});
		const cachedExtra = makeSpec("cached-additive-model", {
			name: "Cached Additive Model",
		});
		const legacyModelsDev: ModelsDevFallback<"openai-completions", TestSpec[]> = {
			fetch: async () => [cachedOverride, cachedExtra],
			map: payload => payload,
		};

		const seeded = await resolveProviderModels(
			{
				providerId: PROVIDER_ID,
				cacheDbPath,
				staticModels: [staticModel],
				modelsDev: legacyModelsDev,
			},
			"online",
		);
		expect(seeded.models.find(model => model.id === "bundled-model")).toMatchObject({
			name: "Untrusted Cached Override",
			contextWindow: 1,
			maxTokens: 1,
		});

		let additiveFetches = 0;
		const resolved = await resolveProviderModels(
			{
				providerId: PROVIDER_ID,
				cacheDbPath,
				staticModels: [staticModel],
				modelsDev: {
					...legacyModelsDev,
					additiveOnly: true,
					fetch: async () => {
						additiveFetches++;
						return [];
					},
				},
			},
			"online-if-uncached",
		);

		expect(additiveFetches).toBe(0);
		expect(resolved.stale).toBe(false);
		expect(resolved.models.map(model => model.id)).toEqual(["bundled-model", "cached-additive-model"]);
		expect(resolved.models.find(model => model.id === "bundled-model")).toMatchObject({
			name: "Bundled Model",
			contextWindow: 200_000,
			maxTokens: 32_768,
		});
		expect(resolved.models.find(model => model.id === "cached-additive-model")).toMatchObject({
			name: "Cached Additive Model",
		});
	});

	test("sanitizes static-mismatch cache fallbacks across offline and failed-online refreshes while honoring dropCachedModelIdsOnStaticMismatch", async () => {
		const cacheDbPath = await makeTempDbPath("veyyon-additive-static-mismatch-");
		const staticV1 = makeSpec("bundled-model", {
			name: "Bundled v1",
			contextWindow: 128_000,
			maxTokens: 16_384,
		});
		const cachedOverride = makeSpec("bundled-model", {
			name: "Untrusted Legacy Cache",
			contextWindow: 1,
			maxTokens: 1,
		});
		const cachedExtra = makeSpec("cached-extra", { name: "Cached Extra" });
		const cachedToDrop = makeSpec("retired-cached", { name: "Retired Cached" });

		await resolveProviderModels(
			{
				providerId: PROVIDER_ID,
				cacheDbPath,
				staticModels: [staticV1],
				modelsDev: {
					fetch: async () => [cachedOverride, cachedExtra, cachedToDrop],
					map: payload => payload,
				},
			},
			"online",
		);

		const staticV2 = makeSpec("bundled-model", {
			name: "Bundled v2",
			contextWindow: 1_000_000,
			maxTokens: 131_072,
		});
		const offlineUpgraded = await resolveProviderModels(
			{
				providerId: PROVIDER_ID,
				cacheDbPath,
				staticModels: [staticV2],
				dropCachedModelIdsOnStaticMismatch: ["retired-cached"],
				modelsDev: {
					additiveOnly: true,
					fetch: async () => {
						throw new Error("offline");
					},
					map: payload => payload as readonly TestSpec[],
				},
			},
			"offline",
		);

		expect(offlineUpgraded.models.map(model => model.id)).toEqual(["bundled-model", "cached-extra"]);
		expect(offlineUpgraded.models.find(model => model.id === "bundled-model")).toMatchObject({
			name: "Bundled v2",
			contextWindow: 1_000_000,
			maxTokens: 131_072,
		});

		const failedOnline = await resolveProviderModels(
			{
				providerId: PROVIDER_ID,
				cacheDbPath,
				staticModels: [staticV2],
				dropCachedModelIdsOnStaticMismatch: ["retired-cached"],
				modelsDev: {
					additiveOnly: true,
					fetch: async () => {
						throw new Error("overlay unreachable");
					},
					map: payload => payload as readonly TestSpec[],
				},
				fetchDynamicModels: async () => null,
			},
			"online",
		);

		expect(failedOnline.stale).toBe(true);
		expect(failedOnline.models.map(model => model.id)).toEqual(["bundled-model", "cached-extra"]);
		expect(failedOnline.models.find(model => model.id === "bundled-model")).toMatchObject({
			name: "Bundled v2",
			contextWindow: 1_000_000,
			maxTokens: 131_072,
		});

		const persisted = readModelCache<"openai-completions">(PROVIDER_ID, 60_000, Date.now, cacheDbPath);
		expect(persisted?.models.map(model => model.id)).toEqual(["bundled-model", "cached-extra"]);
		expect(persisted?.models.find(model => model.id === "bundled-model")).toMatchObject({
			name: "Bundled v2",
			contextWindow: 1_000_000,
			maxTokens: 131_072,
		});
	});

	test("dynamicModelsAuthoritative does not leak static-only models into authoritative cache snapshots or cold-start reads when additiveOnly is set", async () => {
		const cacheDbPath = await makeTempDbPath("veyyon-additive-authoritative-");
		const staticPruned = makeSpec("static-pruned", { name: "Static Pruned" });
		const staticServed = makeSpec("static-served", { name: "Static Served", contextWindow: 100_000 });
		const overlayCollision = makeSpec("static-served", { name: "Overlay Override", contextWindow: 1 });
		const overlayUnserved = makeSpec("overlay-unserved", { name: "Overlay Unserved" });
		const dynamicServed = makeSpec("static-served", { name: "Live Authoritative", contextWindow: 300_000 });

		let dynamicCalls = 0;
		const options = {
			providerId: PROVIDER_ID,
			cacheDbPath,
			staticModels: [staticPruned, staticServed],
			dynamicModelsAuthoritative: true,
			modelsDev: {
				additiveOnly: true,
				fetch: async () => [overlayCollision, overlayUnserved],
				map: (payload: TestSpec[]) => payload,
			},
			fetchDynamicModels: async () => {
				dynamicCalls++;
				return [dynamicServed];
			},
		};

		const live = await resolveProviderModels(options, "online");
		expect(live.stale).toBe(false);
		expect(live.models.map(model => model.id)).toEqual(["static-served"]);
		expect(live.models[0]).toMatchObject({
			name: "Live Authoritative",
			contextWindow: 300_000,
		});

		const persisted = readModelCache<"openai-completions">(PROVIDER_ID, 60_000, Date.now, cacheDbPath);
		expect(persisted?.authoritative).toBe(true);
		expect(persisted?.models.map(model => model.id)).toEqual(["static-served"]);

		const cached = await resolveProviderModels(options, "online-if-uncached");
		expect(dynamicCalls).toBe(1);
		expect(cached.stale).toBe(false);
		expect(cached.models.map(model => model.id)).toEqual(["static-served"]);
		expect(cached.models[0]).toMatchObject({
			name: "Live Authoritative",
			contextWindow: 300_000,
		});
	});

	test("preserves existing enrichOnly behavior unchanged when additiveOnly is unset", async () => {
		const cacheDbPath = await makeTempDbPath("veyyon-enrich-only-unchanged-");
		const staticServed = makeSpec("static-served", {
			name: "Static Served",
			contextWindow: 100_000,
			maxTokens: 8_192,
		});
		const overlayEnrich = makeSpec("static-served", {
			name: "Enriched Name",
			contextWindow: 256_000,
			maxTokens: 32_768,
		});
		const overlayUnserved = makeSpec("overlay-unserved", {
			name: "Must Not Appear",
		});

		const result = await resolveProviderModels(
			{
				providerId: PROVIDER_ID,
				cacheDbPath,
				staticModels: [staticServed],
				modelsDev: {
					enrichOnly: true,
					fetch: async () => [overlayEnrich, overlayUnserved],
					map: payload => payload,
				},
			},
			"online",
		);

		expect(result.models.map(model => model.id)).toEqual(["static-served"]);
		expect(result.models[0]).toMatchObject({
			name: "Enriched Name",
			contextWindow: 256_000,
			maxTokens: 32_768,
		});
	});

	test("preserves live dynamic overrides of static models across online-if-uncached and failed-fetch fallbacks when additiveOnly is enabled", async () => {
		const cacheDbPath = await makeTempDbPath("veyyon-additive-dynamic-cache-");
		const staticKept = makeSpec("static-kept", {
			name: "Static Kept",
			contextWindow: 100_000,
		});
		const staticUpdated = makeSpec("static-updated", {
			name: "Static Original",
			contextWindow: 100_000,
		});
		const overlayCollision = makeSpec("static-kept", {
			name: "Overlay Must Not Override Static",
			contextWindow: 1,
		});
		const overlayOnly = makeSpec("overlay-only", {
			name: "Overlay Only",
		});
		const dynamicUpdated = makeSpec("static-updated", {
			name: "Dynamic Live Update",
			contextWindow: 256_000,
		});

		let dynamicCalls = 0;
		const options = {
			providerId: PROVIDER_ID,
			cacheDbPath,
			staticModels: [staticKept, staticUpdated],
			modelsDev: {
				additiveOnly: true,
				fetch: async () => [overlayCollision, overlayOnly],
				map: (payload: TestSpec[]) => payload,
			},
			fetchDynamicModels: async () => {
				dynamicCalls++;
				return [dynamicUpdated];
			},
		};

		const live = await resolveProviderModels(options, "online");
		expect(live.stale).toBe(false);
		expect(live.models.find(model => model.id === "static-kept")).toMatchObject({
			name: "Static Kept",
			contextWindow: 100_000,
		});
		expect(live.models.find(model => model.id === "static-updated")).toMatchObject({
			name: "Dynamic Live Update",
			contextWindow: 256_000,
		});

		const cached = await resolveProviderModels(options, "online-if-uncached");
		expect(dynamicCalls).toBe(1);
		expect(cached.stale).toBe(false);
		expect(cached.models.find(model => model.id === "static-kept")).toMatchObject({
			name: "Static Kept",
			contextWindow: 100_000,
		});
		expect(cached.models.find(model => model.id === "static-updated")).toMatchObject({
			name: "Dynamic Live Update",
			contextWindow: 256_000,
		});

		const failedOptions = {
			...options,
			fetchDynamicModels: async () => null,
		};
		const firstFallback = await resolveProviderModels(failedOptions, "online");
		expect(firstFallback.stale).toBe(true);
		expect(firstFallback.models.find(model => model.id === "static-updated")).toMatchObject({
			name: "Dynamic Live Update",
			contextWindow: 256_000,
		});

		const secondFallback = await resolveProviderModels(failedOptions, "online");
		expect(secondFallback.stale).toBe(true);
		expect(secondFallback.models.find(model => model.id === "static-updated")).toMatchObject({
			name: "Dynamic Live Update",
			contextWindow: 256_000,
		});
	});

	test("deduplicates duplicate overlay model ids even when staticModels is empty", async () => {
		const cacheDbPath = await makeTempDbPath("veyyon-additive-empty-static-dup-");
		const first = makeSpec("duplicate-model", {
			name: "Duplicate First",
			contextWindow: 64_000,
			maxTokens: 8_192,
		});
		const second = makeSpec("duplicate-model", {
			name: "Duplicate Second",
			contextWindow: 128_000,
			maxTokens: 16_384,
		});

		const result = await resolveProviderModels(
			{
				providerId: PROVIDER_ID,
				cacheDbPath,
				staticModels: [],
				modelsDev: {
					additiveOnly: true,
					fetch: async () => [first, second],
					map: payload => payload,
				},
			},
			"online",
		);

		expect(result.models.map(model => model.id)).toEqual(["duplicate-model"]);
		expect(result.models[0]).toMatchObject({
			name: "Duplicate Second",
			contextWindow: 128_000,
			maxTokens: 16_384,
		});
	});

	test("sanitizes cached overlay metadata when a newly static model is introduced while preserving same-fingerprint dynamic overrides", async () => {
		const cacheDbPath = await makeTempDbPath("veyyon-additive-newly-static-");
		const overlayModel = makeSpec("static-updated", {
			name: "Overlay",
			contextWindow: 1,
			maxTokens: 1,
		});
		const dynamicOther = makeSpec("other", {
			name: "Other Dynamic",
			contextWindow: 64_000,
		});

		const seeded = await resolveProviderModels(
			{
				providerId: PROVIDER_ID,
				cacheDbPath,
				staticModels: [],
				modelsDev: {
					additiveOnly: true,
					fetch: async () => [overlayModel],
					map: payload => payload,
				},
				fetchDynamicModels: async () => [dynamicOther],
			},
			"online",
		);
		expect(seeded.models.find(model => model.id === "static-updated")).toMatchObject({
			name: "Overlay",
			contextWindow: 1,
		});

		const curatedStatic = makeSpec("static-updated", {
			name: "Curated",
			contextWindow: 100_000,
			maxTokens: 16_384,
		});

		const offlineRead = await resolveProviderModels(
			{
				providerId: PROVIDER_ID,
				cacheDbPath,
				staticModels: [curatedStatic],
				modelsDev: {
					additiveOnly: true,
					fetch: async () => [overlayModel],
					map: payload => payload,
				},
				fetchDynamicModels: async () => [dynamicOther],
			},
			"offline",
		);
		expect(offlineRead.models.map(model => model.id)).toEqual(["static-updated", "other"]);
		expect(offlineRead.models.find(model => model.id === "static-updated")).toMatchObject({
			name: "Curated",
			contextWindow: 100_000,
			maxTokens: 16_384,
		});

		const failedOnlineRead = await resolveProviderModels(
			{
				providerId: PROVIDER_ID,
				cacheDbPath,
				staticModels: [curatedStatic],
				modelsDev: {
					additiveOnly: true,
					fetch: async () => [overlayModel],
					map: payload => payload,
				},
				fetchDynamicModels: async () => null,
			},
			"online",
		);
		expect(failedOnlineRead.stale).toBe(true);
		expect(failedOnlineRead.models.map(model => model.id)).toEqual(["static-updated", "other"]);
		expect(failedOnlineRead.models.find(model => model.id === "static-updated")).toMatchObject({
			name: "Curated",
			contextWindow: 100_000,
			maxTokens: 16_384,
		});

		const persistedAfterFailure = readModelCache<"openai-completions">(PROVIDER_ID, 60_000, Date.now, cacheDbPath);
		expect(persistedAfterFailure?.models.find(model => model.id === "static-updated")).toMatchObject({
			name: "Curated",
			contextWindow: 100_000,
			maxTokens: 16_384,
		});

		const dynamicOverride = makeSpec("static-updated", {
			name: "Dynamic Live Update",
			contextWindow: 256_000,
			maxTokens: 32_768,
		});
		let dynamicCalls = 0;
		const liveOptions = {
			providerId: PROVIDER_ID,
			cacheDbPath,
			staticModels: [curatedStatic],
			modelsDev: {
				additiveOnly: true,
				fetch: async () => [overlayModel],
				map: (payload: TestSpec[]) => payload,
			},
			fetchDynamicModels: async () => {
				dynamicCalls++;
				return [dynamicOverride, dynamicOther];
			},
		};

		const liveRead = await resolveProviderModels(liveOptions, "online");
		expect(liveRead.stale).toBe(false);
		expect(liveRead.models.find(model => model.id === "static-updated")).toMatchObject({
			name: "Dynamic Live Update",
			contextWindow: 256_000,
			maxTokens: 32_768,
		});

		const cachedRead = await resolveProviderModels(liveOptions, "online-if-uncached");
		expect(dynamicCalls).toBe(1);
		expect(cachedRead.stale).toBe(false);
		expect(cachedRead.models.find(model => model.id === "static-updated")).toMatchObject({
			name: "Dynamic Live Update",
			contextWindow: 256_000,
			maxTokens: 32_768,
		});

		const failingSameFingerprintOptions = {
			...liveOptions,
			fetchDynamicModels: async () => null,
		};
		const firstFailedSameFingerprint = await resolveProviderModels(failingSameFingerprintOptions, "online");
		expect(firstFailedSameFingerprint.stale).toBe(true);
		expect(firstFailedSameFingerprint.models.find(model => model.id === "static-updated")).toMatchObject({
			name: "Dynamic Live Update",
			contextWindow: 256_000,
			maxTokens: 32_768,
		});

		const secondFailedSameFingerprint = await resolveProviderModels(failingSameFingerprintOptions, "online");
		expect(secondFailedSameFingerprint.stale).toBe(true);
		expect(secondFailedSameFingerprint.models.find(model => model.id === "static-updated")).toMatchObject({
			name: "Dynamic Live Update",
			contextWindow: 256_000,
			maxTokens: 32_768,
		});
	});

	test("sanitizes legacy authoritative overlay caches on online-if-uncached when no dynamic fetcher is configured", async () => {
		const cacheDbPath = await makeTempDbPath("veyyon-additive-auth-no-fetcher-");
		const staticModel = makeSpec("static-model", {
			name: "Static Curated",
			contextWindow: 100_000,
			maxTokens: 16_384,
		});
		const legacyOverlayOverride = makeSpec("static-model", {
			name: "Legacy Overlay Override",
			contextWindow: 500,
			maxTokens: 256,
		});
		const overlayExtra = makeSpec("overlay-extra", {
			name: "Overlay Extra",
		});

		const seeded = await resolveProviderModels(
			{
				providerId: PROVIDER_ID,
				cacheDbPath,
				staticModels: [staticModel],
				dynamicModelsAuthoritative: true,
				modelsDev: {
					fetch: async () => [legacyOverlayOverride, overlayExtra],
					map: payload => payload,
				},
			},
			"online",
		);
		expect(seeded.models.find(model => model.id === "static-model")).toMatchObject({
			name: "Legacy Overlay Override",
			contextWindow: 500,
		});

		let additiveOverlayFetches = 0;
		const resolved = await resolveProviderModels(
			{
				providerId: PROVIDER_ID,
				cacheDbPath,
				staticModels: [staticModel],
				dynamicModelsAuthoritative: true,
				modelsDev: {
					additiveOnly: true,
					fetch: async () => {
						additiveOverlayFetches++;
						return [];
					},
					map: payload => payload,
				},
			},
			"online-if-uncached",
		);

		expect(additiveOverlayFetches).toBe(0);
		expect(resolved.stale).toBe(false);
		expect(resolved.models.map(model => model.id)).toEqual(["static-model", "overlay-extra"]);
		expect(resolved.models.find(model => model.id === "static-model")).toMatchObject({
			name: "Static Curated",
			contextWindow: 100_000,
			maxTokens: 16_384,
		});
		expect(resolved.models.find(model => model.id === "overlay-extra")).toMatchObject({
			name: "Overlay Extra",
		});
	});
});
