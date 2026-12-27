import type * as AntigravityDiscovery from "../discovery/antigravity";
import type * as GeminiDiscovery from "../discovery/gemini";
import type { ModelManagerOptions } from "../model-manager";
import { CLOUD_CODE_ENDPOINT } from "../provider-endpoints";
import type { FetchImpl } from "../types";
import { GEMINI_CLI_VARIANT_COLLAPSE_TABLE } from "../variant-collapse";

// Load Google discovery readers on first use so `@veyyon/catalog/provider-models` stays off the
// discovery and wire-header graphs (`packages/ai/test/module-reach-stays-cut.test.ts`).
// Bare `require` is rewritten by Bun's bundler into an in-bundle lazy init, keeping compiled binaries working.
let geminiDiscovery: typeof GeminiDiscovery | undefined;
let antigravityDiscovery: typeof AntigravityDiscovery | undefined;

function loadGeminiDiscovery(): typeof GeminiDiscovery {
	geminiDiscovery ??= require("../discovery/gemini") as typeof GeminiDiscovery;
	return geminiDiscovery;
}

function loadAntigravityDiscovery(): typeof AntigravityDiscovery {
	antigravityDiscovery ??= require("../discovery/antigravity") as typeof AntigravityDiscovery;
	return antigravityDiscovery;
}

export interface GoogleModelManagerConfig {
	apiKey?: string;
	fetch?: FetchImpl;
}

export interface GoogleVertexModelManagerConfig {
	apiKey?: string;
	project?: string;
	location?: string;
	signal?: AbortSignal;
	fetch?: FetchImpl;
}

export interface GoogleAntigravityModelManagerConfig {
	oauthToken?: string;
	endpoint?: string;
	fetch?: FetchImpl;
}

export interface GoogleGeminiCliModelManagerConfig {
	oauthToken?: string;
	endpoint?: string;
	fetch?: FetchImpl;
}

export function googleModelManagerOptions(
	config?: GoogleModelManagerConfig,
): ModelManagerOptions<"google-generative-ai"> {
	const apiKey = config?.apiKey;
	return {
		providerId: "google",
		...(apiKey
			? {
					fetchDynamicModels: hooks =>
						loadGeminiDiscovery().fetchGeminiModels({
							apiKey,
							fetch: config?.fetch,
							onFailure: hooks?.onFailure,
						}),
				}
			: undefined),
	};
}

export function googleVertexModelManagerOptions(_config?: GoogleVertexModelManagerConfig): ModelManagerOptions {
	return { providerId: "google-vertex" };
}

export function googleAntigravityModelManagerOptions(
	config?: GoogleAntigravityModelManagerConfig,
): ModelManagerOptions<"google-gemini-cli"> {
	const token = config?.oauthToken;
	return {
		providerId: "google-antigravity",
		...(token
			? {
					fetchDynamicModels: hooks =>
						loadAntigravityDiscovery().fetchAntigravityDiscoveryModels({
							token,
							endpoint: config?.endpoint,
							fetcher: config?.fetch,
							onFailure: hooks?.onFailure,
						}),
				}
			: undefined),
	};
}

export function googleGeminiCliModelManagerOptions(
	config?: GoogleGeminiCliModelManagerConfig,
): ModelManagerOptions<"google-gemini-cli"> {
	const token = config?.oauthToken;
	const endpoint = config?.endpoint ?? CLOUD_CODE_ENDPOINT;
	return {
		providerId: "google-gemini-cli",
		...(token
			? {
					fetchDynamicModels: async hooks => {
						const models = await loadAntigravityDiscovery().fetchAntigravityDiscoveryModels({
							token,
							endpoint,
							fetcher: config?.fetch,
							collapseTable: GEMINI_CLI_VARIANT_COLLAPSE_TABLE,
							onFailure: hooks?.onFailure,
						});
						if (models === null) {
							return null;
						}
						return models.map(m => ({
							...m,
							provider: "google-gemini-cli" as const,
							baseUrl: endpoint,
						}));
					},
				}
			: undefined),
	};
}
