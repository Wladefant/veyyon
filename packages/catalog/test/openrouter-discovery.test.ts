import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createModelManager } from "../src/model-manager";
import { openrouterModelManagerOptions, resolveOpenrouterCacheProviderId } from "../src/provider-models/openai-compat";

function openrouterModelsResponse(modelIds: readonly string[]): Response {
	return new Response(
		JSON.stringify({
			data: modelIds.map(id => ({
				id,
				name: id,
				supported_parameters: ["tools"],
				architecture: { modality: "text" },
				context_length: 128_000,
			})),
		}),
		{ status: 200, headers: { "content-type": "application/json" } },
	);
}

describe("resolveOpenrouterCacheProviderId", () => {
	it("isolates keyless, distinct API keys, and custom base URLs without leaking secrets", () => {
		const keyA = "sk-or-v1-restricted-alpha-99887766";
		const keyB = "sk-or-v1-wider-beta-11223344";
		const customBaseUrl = "https://openrouter-proxy.example.test/api/v1";

		const keylessDefault = resolveOpenrouterCacheProviderId();
		const keylessEmptyObj = resolveOpenrouterCacheProviderId({});
		const keylessEmptyStr = resolveOpenrouterCacheProviderId({ apiKey: "" });
		const keylessWhitespace = resolveOpenrouterCacheProviderId({ apiKey: "   " });
		const keylessTrailingSlash = resolveOpenrouterCacheProviderId({
			baseUrl: "  https://openrouter.ai/api/v1///  ",
		});
		const keylessSlashOnly = resolveOpenrouterCacheProviderId({ baseUrl: "///" });
		const keylessWhitespaceSlash = resolveOpenrouterCacheProviderId({ baseUrl: " / " });
		const keylessSpaceBeforeSlash = resolveOpenrouterCacheProviderId({
			baseUrl: "https://openrouter.ai/api/v1 /",
		});
		const keylessMixedCase = resolveOpenrouterCacheProviderId({
			baseUrl: "HTTPS://OpenRouter.AI/api/v1",
		});
		const keylessDefaultPort = resolveOpenrouterCacheProviderId({
			baseUrl: "https://openrouter.ai:443/api/v1",
		});
		const keylessMixedCasePortSpaceSlash = resolveOpenrouterCacheProviderId({
			baseUrl: "HTTPS://OpenRouter.AI:443/api/v1 /",
		});

		const keyADefault = resolveOpenrouterCacheProviderId({ apiKey: keyA });
		const keyBDefault = resolveOpenrouterCacheProviderId({ apiKey: keyB });
		const keylessCustom = resolveOpenrouterCacheProviderId({ baseUrl: customBaseUrl });
		const keyACustom = resolveOpenrouterCacheProviderId({ apiKey: keyA, baseUrl: customBaseUrl });
		const keyACustomTrailingSlash = resolveOpenrouterCacheProviderId({
			apiKey: keyA,
			baseUrl: `${customBaseUrl}/`,
		});
		const proxyUser1 = resolveOpenrouterCacheProviderId({
			baseUrl: "https://user1:secret@proxy.example.test/api/v1",
		});
		const proxyUser2 = resolveOpenrouterCacheProviderId({
			baseUrl: "https://user2:secret@proxy.example.test/api/v1",
		});
		const proxyNoUser = resolveOpenrouterCacheProviderId({
			baseUrl: "https://proxy.example.test/api/v1",
		});

		expect(keylessEmptyObj).toBe(keylessDefault);
		expect(keylessEmptyStr).toBe(keylessDefault);
		expect(keylessWhitespace).toBe(keylessDefault);
		expect(keylessTrailingSlash).toBe(keylessDefault);
		expect(keylessSlashOnly).toBe(keylessDefault);
		expect(keylessWhitespaceSlash).toBe(keylessDefault);
		expect(keylessSpaceBeforeSlash).toBe(keylessDefault);
		expect(keylessMixedCase).toBe(keylessDefault);
		expect(keylessDefaultPort).toBe(keylessDefault);
		expect(keylessMixedCasePortSpaceSlash).toBe(keylessDefault);
		expect(keyACustomTrailingSlash).toBe(keyACustom);

		const distinctNamespaces = new Set([
			keylessDefault,
			keyADefault,
			keyBDefault,
			keylessCustom,
			keyACustom,
			proxyUser1,
			proxyUser2,
			proxyNoUser,
		]);
		expect(distinctNamespaces.size).toBe(8);

		for (const cacheId of distinctNamespaces) {
			expect(cacheId.startsWith("openrouter:pseudo-api:")).toBe(true);
			expect(cacheId).not.toContain(keyA);
			expect(cacheId).not.toContain(keyB);
			expect(cacheId).not.toContain("restricted-alpha");
			expect(cacheId).not.toContain("wider-beta");
			expect(cacheId).not.toContain("secret");
			expect(cacheId).not.toContain("user1");
			expect(cacheId).not.toContain("user2");
		}
	});

	it("wires the same scoped cacheProviderId into openrouterModelManagerOptions", () => {
		const configs = [
			undefined,
			{ apiKey: "sk-or-v1-restricted-alpha" },
			{ apiKey: "sk-or-v1-wider-beta" },
			{ apiKey: "sk-or-v1-restricted-alpha", baseUrl: "https://gateway.example.test/v1/" },
		];
		for (const config of configs) {
			const options = openrouterModelManagerOptions(config);
			expect(options.cacheProviderId).toBe(resolveOpenrouterCacheProviderId(config));
		}
	});
});

describe("OpenRouter model cache isolation", () => {
	it("prevents keyless or wider-key rosters from being served to a restricted key or custom endpoint", async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), "openrouter-cache-"));
		try {
			const cacheDbPath = path.join(directory, "models.db");
			let requests = 0;

			const discover = async (config: { apiKey?: string; baseUrl?: string }, modelIds: readonly string[]) => {
				const manager = createModelManager({
					...openrouterModelManagerOptions({
						...config,
						fetch: async () => {
							requests++;
							return openrouterModelsResponse(modelIds);
						},
					}),
					staticModels: [],
					cacheDbPath,
				});
				return (await manager.refresh("online-if-uncached")).models.map(model => model.id);
			};

			const keylessModels = await discover({}, ["vendor/guardrailed-model", "vendor/allowed-model"]);
			expect(requests).toBe(1);
			expect(keylessModels).toContain("vendor/guardrailed-model");
			expect(keylessModels).toContain("vendor/allowed-model");

			const restrictedModels = await discover({ apiKey: "sk-or-v1-restricted-key" }, ["vendor/allowed-model"]);
			expect(requests).toBe(2);
			expect(restrictedModels).toEqual(["vendor/allowed-model"]);

			const restrictedCached = await discover({ apiKey: "sk-or-v1-restricted-key" }, ["vendor/should-not-fetch"]);
			expect(requests).toBe(2);
			expect(restrictedCached).toEqual(["vendor/allowed-model"]);

			const widerModels = await discover({ apiKey: "sk-or-v1-wider-key" }, [
				"vendor/guardrailed-model",
				"vendor/allowed-model",
			]);
			expect(requests).toBe(3);
			expect(widerModels).toContain("vendor/guardrailed-model");

			const customBaseModels = await discover(
				{ apiKey: "sk-or-v1-restricted-key", baseUrl: "https://proxy.example.test/api/v1" },
				["vendor/proxy-only-model"],
			);
			expect(requests).toBe(4);
			expect(customBaseModels).toEqual(["vendor/proxy-only-model"]);
		} finally {
			await fs.rm(directory, { recursive: true, force: true });
		}
	});
});
