import { afterEach, describe, expect, test, vi } from "bun:test";
import { buildModel } from "@veyyon/catalog/build";
import { fetchLiteLLMRichModels, litellmModelManagerOptions } from "@veyyon/catalog/provider-models/openai-compat";
import type { Api, FetchImpl, ModelSpec } from "@veyyon/catalog/types";

const ORIGINAL_LITELLM_BASE_URL = Bun.env.LITELLM_BASE_URL;
const MODELS_DEV_URL = "https://models.dev/api.json";
function makeLiteLLMSentinelPlaceholder(modelGroup: string) {
	return {
		model_group: modelGroup,
		model_name: null,
		providers: [],
		max_input_tokens: null,
		max_output_tokens: null,
		supports_vision: null,
		supports_reasoning: null,
		supports_function_calling: null,
		supported_openai_params: [],
		litellm_params: {
			model: null,
			model_name: null,
		},
		model_info: {
			max_input_tokens: null,
			max_output_tokens: null,
			supports_vision: null,
			supports_reasoning: null,
			supports_function_calling: null,
			supported_openai_params: [],
		},
	} as const;
}

const ALL_TEAM_MODELS_PLACEHOLDER = makeLiteLLMSentinelPlaceholder("all-team-models");

function restoreLiteLLMBaseUrl(): void {
	if (ORIGINAL_LITELLM_BASE_URL === undefined) {
		delete Bun.env.LITELLM_BASE_URL;
		return;
	}
	Bun.env.LITELLM_BASE_URL = ORIGINAL_LITELLM_BASE_URL;
}

function inputUrl(input: string | URL | Request): string {
	if (typeof input === "string") return input;
	if (input instanceof URL) return input.toString();
	return input.url;
}

function makeFetchMock(expectedModelUrl: string): FetchImpl {
	const managementBaseUrl = expectedModelUrl.replace(/\/v1\/models$/, "");
	return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
		const url = inputUrl(input);
		if (url === MODELS_DEV_URL) {
			return new Response("{}", { status: 500 });
		}

		expect(init?.method).toBe("GET");
		expect(init?.headers).toMatchObject({
			Accept: "application/json",
			Authorization: "Bearer sk-litellm-test",
		});
		if (url === `${managementBaseUrl}/model_group/info`) {
			return new Response("{}", { status: 404 });
		}
		if (url === `${managementBaseUrl}/v2/model/info`) {
			return new Response("{}", { status: 500 });
		}
		if (url === `${managementBaseUrl}/model/info` || url === `${managementBaseUrl}/v1/model/info`) {
			return new Response("{}", { status: 404 });
		}
		expect(url).toBe(expectedModelUrl);
		return new Response(JSON.stringify({ data: [{ id: "openai/gpt-5" }] }), {
			status: 200,
			headers: { "Content-Type": "application/json" },
		});
	}) as FetchImpl;
}

function makeCollisionFetchMock(): FetchImpl {
	return vi.fn(async (input: string | URL | Request) => {
		const url = inputUrl(input);
		if (url === MODELS_DEV_URL) {
			return Response.json({
				"ollama-cloud": {
					models: {
						"deepseek-v4-flash": {
							name: "DeepSeek V4 Flash",
							tool_call: true,
							limit: { context: 64_000, output: 8_000 },
							cost: { input: 1, output: 2 },
						},
					},
				},
			});
		}
		if (url === "http://primary:4000/model_group/info") {
			return new Response("{}", { status: 404 });
		}
		if (url === "http://primary:4000/v2/model/info") {
			return new Response("{}", { status: 500 });
		}
		if (url === "http://primary:4000/model/info" || url === "http://primary:4000/v1/model/info") {
			return new Response("{}", { status: 404 });
		}

		expect(url).toBe("http://primary:4000/v1/models");
		return Response.json({ data: [{ id: "deepseek-v4-flash" }] });
	}) as FetchImpl;
}

afterEach(() => {
	restoreLiteLLMBaseUrl();
	vi.restoreAllMocks();
});

describe("LiteLLM provider discovery", () => {
	test("uses LITELLM_BASE_URL when no explicit baseUrl is configured", async () => {
		Bun.env.LITELLM_BASE_URL = "http://litellm.example:4100/v1";
		const fetchMock = makeFetchMock("http://litellm.example:4100/v1/models");

		const options = litellmModelManagerOptions({
			apiKey: "sk-litellm-test",
			fetch: fetchMock,
		});
		const models = await options.fetchDynamicModels?.();

		expect(options.cacheProviderId).toBe(
			`litellm:rich-v4:${Bun.hash("http://litellm.example:4100/v1").toString(36)}`,
		);
		expect(fetchMock).toHaveBeenCalledTimes(6);
		expect(models).toHaveLength(1);
		expect(models?.[0]).toMatchObject({
			id: "openai/gpt-5",
			provider: "litellm",
			baseUrl: "http://litellm.example:4100/v1",
		});
	});

	test("keeps explicit baseUrl higher precedence than LITELLM_BASE_URL", async () => {
		Bun.env.LITELLM_BASE_URL = "http://litellm-env.example:4100/v1";
		const fetchMock = makeFetchMock("http://litellm-config.example:4200/v1/models");

		const options = litellmModelManagerOptions({
			apiKey: "sk-litellm-test",
			baseUrl: "http://litellm-config.example:4200/v1/",
			fetch: fetchMock,
		});
		const models = await options.fetchDynamicModels?.();

		expect(options.cacheProviderId).toBe(
			`litellm:rich-v4:${Bun.hash("http://litellm-config.example:4200/v1/").toString(36)}`,
		);
		expect(fetchMock).toHaveBeenCalledTimes(6);
		expect(models).toHaveLength(1);
		expect(models?.[0]?.baseUrl).toBe("http://litellm-config.example:4200/v1");
	});

	test("keeps LiteLLM transport when models.dev has a colliding provider model id", async () => {
		const fetchMock = makeCollisionFetchMock();

		const options = litellmModelManagerOptions({
			apiKey: "sk-litellm-test",
			baseUrl: "http://primary:4000/v1",
			fetch: fetchMock,
		});
		const models = await options.fetchDynamicModels?.();

		expect(models).toHaveLength(1);
		expect(models?.[0]).toMatchObject({
			id: "deepseek-v4-flash",
			name: "DeepSeek V4 Flash",
			api: "openai-completions",
			provider: "litellm",
			baseUrl: "http://primary:4000/v1",
			contextWindow: 64_000,
			maxTokens: 8_000,
			cost: {
				input: 1,
				output: 2,
			},
		});
	});

	test("does not inherit a colliding bundled model's provider-specific wire transport (#9938)", async () => {
		// The coding-agent discovery path resolves discovered aliases against the
		// *resolved* bundled reference index, so a custom endpoint exposing
		// `kimi-k3` (which collides with the bundled Fireworks `kimi-k3`) would
		// otherwise inherit Fireworks' resolved `wireModelIdMode: "fireworks"` and
		// POST `accounts/fireworks/models/kimi-k3` — an id the endpoint never
		// advertised, which the proxy rejects with HTTP 400. Only provider-
		// independent reasoning hints may cross the provider boundary; every
		// transport field must be re-derived from the discovered provider.
		const fetchMock = vi.fn(async (input: string | URL | Request) => {
			const url = inputUrl(input);
			if (url === "http://primary:4000/model_group/info") {
				return Response.json({
					data: [
						{
							model_group: "kimi-k3",
							model_info: {
								max_input_tokens: 200_000,
								max_output_tokens: 32_000,
								supports_function_calling: true,
							},
						},
					],
				});
			}
			return new Response("{}", { status: 404 });
		}) as FetchImpl;

		// Mimic getBundledModelReferenceIndex: a reference carrying fully-resolved,
		// provider-specific compat (wire-id transform, tool-schema flavor) plus
		// provider-independent reasoning metadata.
		const referenceResolver = (id: string): ModelSpec<Api> | undefined =>
			id === "kimi-k3"
				? ({
						id: "kimi-k3",
						name: "Kimi K3",
						api: "openai-completions",
						provider: "fireworks",
						baseUrl: "https://api.fireworks.ai/inference/v1",
						reasoning: true,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 1_048_576,
						maxTokens: 131_072,
						compat: {
							wireModelIdMode: "fireworks",
							toolSchemaFlavor: "moonshot-mfjs",
							supportsReasoningEffort: true,
							reasoningEffortMap: { max: "max" },
						},
					} as unknown as ModelSpec<Api>)
				: undefined;

		const specs = await fetchLiteLLMRichModels<Api>({
			api: "openai-completions",
			provider: "e-infra",
			baseUrl: "http://primary:4000/v1",
			fetch: fetchMock,
			referenceResolver,
		});

		expect(specs).toHaveLength(1);
		const spec = specs?.[0];
		if (!spec) throw new Error("expected exactly one discovered model");
		expect(spec.provider).toBe("e-infra");
		// Provider-specific transport must NOT cross the boundary.
		expect(spec.compat).not.toHaveProperty("wireModelIdMode");
		expect(spec.compat).not.toHaveProperty("toolSchemaFlavor");
		// Provider-independent reasoning hints still enrich the discovered model.
		expect(spec.compat).toMatchObject({
			supportsReasoningEffort: true,
			reasoningEffortMap: { max: "max" },
		});
		// buildModel re-derives the wire-id transform from the discovered
		// provider (`e-infra`, not Fireworks), so the alias serializes verbatim.
		expect(buildModel(spec as ModelSpec<"openai-completions">).compat.wireModelIdMode).toBe("raw");
	});

	test("preserves generic effort support when rich metadata and references omit it", async () => {
		const fetchMock = vi.fn(async (input: string | URL | Request) => {
			const url = inputUrl(input);
			if (url === "http://primary:4000/model_group/info") {
				return Response.json({
					data: [
						{
							model_group: "private-reasoner",
							supports_vision: false,
							supports_reasoning: true,
						},
					],
				});
			}
			return new Response("{}", { status: 404 });
		}) as FetchImpl;

		const specs = await fetchLiteLLMRichModels<"openai-completions">({
			api: "openai-completions",
			provider: "private-litellm",
			baseUrl: "http://primary:4000/v1",
			fetch: fetchMock,
		});

		expect(specs).toHaveLength(1);
		const spec = specs?.[0];
		if (!spec) throw new Error("expected exactly one discovered model");
		expect(spec.compat).not.toHaveProperty("supportsReasoningEffort");
		expect(buildModel(spec).compat.supportsReasoningEffort).toBe(true);
	});

	test("uses rich LiteLLM metadata before /v1/models", async () => {
		const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const url = inputUrl(input);
			if (url === MODELS_DEV_URL) {
				return Response.json({});
			}
			expect(init?.headers).toMatchObject({
				Accept: "application/json",
				Authorization: "Bearer sk-rich",
			});
			if (url === "http://primary:4000/model_group/info") {
				return Response.json({
					data: [
						{
							model_group: "gpt-big",
							model_name: "Gateway GPT Big",
							max_input_tokens: 262_144,
							max_output_tokens: 16_384,
							supports_vision: true,
							supports_reasoning: true,
							supports_function_calling: true,
							supported_openai_params: ["reasoning_effort"],
						},
					],
				});
			}
			if (url === "http://primary:4000/v1/models") {
				throw new Error("/v1/models should not be called when rich metadata succeeds");
			}
			throw new Error(`Unexpected URL: ${url}`);
		}) as FetchImpl;
		const options = litellmModelManagerOptions({
			apiKey: "sk-rich",
			baseUrl: "http://primary:4000/v1",
			fetch: fetchMock,
		});
		const models = await options.fetchDynamicModels?.();

		expect(models).toHaveLength(1);
		expect(models?.[0]).toMatchObject({
			id: "gpt-big",
			name: "Gateway GPT Big",
			provider: "litellm",
			baseUrl: "http://primary:4000/v1",
			contextWindow: 262_144,
			maxTokens: 16_384,
			input: ["text", "image"],
			reasoning: true,
			compat: {
				supportsStore: false,
				supportsDeveloperRole: false,
				supportsReasoningEffort: true,
			},
			supportsTools: true,
		});
	});

	test("enriches LiteLLM rich models missing from models.dev with bundled reasoning metadata", async () => {
		const fetchMock = vi.fn(async (input: string | URL | Request) => {
			const url = inputUrl(input);
			if (url === MODELS_DEV_URL) {
				return Response.json({});
			}
			if (url === "http://primary:4000/model_group/info") {
				return Response.json({
					data: [
						{
							model_group: "glm-5.2",
							model_name: "GLM-5.2",
						},
					],
				});
			}
			if (url === "http://primary:4000/v1/models") {
				throw new Error("/v1/models should not be called when model_group info has a real model");
			}
			throw new Error(`Unexpected URL: ${url}`);
		}) as FetchImpl;
		const options = litellmModelManagerOptions({
			apiKey: "sk-rich",
			baseUrl: "http://primary:4000/v1",
			fetch: fetchMock,
		});

		const models = await options.fetchDynamicModels?.();

		expect(models).toHaveLength(1);
		expect(models?.[0]).toMatchObject({
			id: "glm-5.2",
			name: "GLM-5.2",
			api: "openai-completions",
			provider: "litellm",
			baseUrl: "http://primary:4000/v1",
			reasoning: true,
			// The reference carries the models.dev-declared GLM-5.2 surface.
			thinking: {
				mode: "effort",
				efforts: ["high", "max"],
			},
		});
	});

	test("uses LiteLLM tool support metadata when rich endpoints succeed", async () => {
		const fetchMock = vi.fn(async (input: string | URL | Request) => {
			const url = inputUrl(input);
			if (url === MODELS_DEV_URL) {
				return Response.json({});
			}
			if (url === "http://primary:4000/model_group/info") {
				return Response.json({
					data: [
						{
							model_group: "no-tools",
							providers: ["openai"],
							supports_vision: false,
							supports_function_calling: false,
						},
						{ model_group: "params-tools", supports_vision: false, supported_openai_params: ["tools"] },
					],
				});
			}
			throw new Error(`Unexpected URL: ${url}`);
		}) as FetchImpl;
		const options = litellmModelManagerOptions({
			baseUrl: "http://primary:4000/v1",
			fetch: fetchMock,
		});

		const models = await options.fetchDynamicModels?.();

		expect(models?.find(model => model.id === "no-tools")?.supportsTools).toBe(false);
		expect(models?.find(model => model.id === "params-tools")?.supportsTools).toBe(true);
	});

	test.each([["all-team-models"], ["all-proxy-models"], ["no-default-models"]])(
		"falls back from %s placeholder to v2 model info",
		async sentinelModelId => {
			const calls: string[] = [];
			const fetchMock = vi.fn(async (input: string | URL | Request) => {
				const url = inputUrl(input);
				calls.push(url);
				if (url === MODELS_DEV_URL) {
					return Response.json({});
				}
				if (url === "http://primary:4000/model_group/info") {
					return Response.json({ data: [makeLiteLLMSentinelPlaceholder(sentinelModelId)] });
				}
				if (url === "http://primary:4000/v2/model/info") {
					return Response.json({
						data: [
							{
								model_name: "example-real-model",
								model_info: {
									max_input_tokens: 200_000,
									max_output_tokens: 12_000,
									supports_vision: false,
									supports_reasoning: true,
								},
							},
						],
					});
				}
				if (url === "http://primary:4000/v1/models") {
					throw new Error("/v1/models should not be called when v2 metadata succeeds");
				}
				throw new Error(`Unexpected URL: ${url}`);
			}) as FetchImpl;
			const options = litellmModelManagerOptions({
				apiKey: "sk-rich",
				baseUrl: "http://primary:4000/v1",
				fetch: fetchMock,
			});

			const models = await options.fetchDynamicModels?.();

			expect(calls).toContain("http://primary:4000/model_group/info");
			expect(calls).toContain("http://primary:4000/v2/model/info");
			expect(calls).not.toContain("http://primary:4000/v1/models");
			expect(models?.map(model => model.id)).toEqual(["example-real-model"]);
			expect(models?.[0]).toMatchObject({
				id: "example-real-model",
				contextWindow: 200_000,
				maxTokens: 12_000,
				input: ["text"],
				reasoning: true,
			});
		},
	);

	test("filters all-team-models placeholder from mixed model_group info", async () => {
		const calls: string[] = [];
		const fetchMock = vi.fn(async (input: string | URL | Request) => {
			const url = inputUrl(input);
			calls.push(url);
			if (url === MODELS_DEV_URL) {
				return Response.json({});
			}
			if (url === "http://primary:4000/model_group/info") {
				return Response.json({
					data: [
						ALL_TEAM_MODELS_PLACEHOLDER,
						{
							model_group: "example-real-model",
							model_name: "Example Real Model",
							max_input_tokens: 96_000,
							max_output_tokens: 8_000,
							supports_function_calling: true,
							supports_vision: false,
						},
					],
				});
			}
			if (url === "http://primary:4000/v2/model/info") {
				throw new Error("/v2/model/info should not be called when model_group info has a real model");
			}
			if (url === "http://primary:4000/v1/models") {
				throw new Error("/v1/models should not be called when model_group info has a real model");
			}
			throw new Error(`Unexpected URL: ${url}`);
		}) as FetchImpl;
		const options = litellmModelManagerOptions({
			apiKey: "sk-rich",
			baseUrl: "http://primary:4000/v1",
			fetch: fetchMock,
		});

		const models = await options.fetchDynamicModels?.();

		expect(calls).toContain("http://primary:4000/model_group/info");
		expect(calls).not.toContain("http://primary:4000/v2/model/info");
		expect(calls).not.toContain("http://primary:4000/v1/models");
		expect(models?.map(model => model.id)).toEqual(["example-real-model"]);
		expect(models?.[0]).toMatchObject({
			id: "example-real-model",
			name: "Example Real Model",
			contextWindow: 96_000,
			maxTokens: 8_000,
			supportsTools: true,
		});
	});

	test("falls back from missing model_group info to v2 model info", async () => {
		const calls: string[] = [];
		const fetchMock = vi.fn(async (input: string | URL | Request) => {
			const url = inputUrl(input);
			calls.push(url);
			if (url === MODELS_DEV_URL) {
				return Response.json({});
			}
			if (url === "http://primary:4000/model_group/info") {
				return new Response("{}", { status: 404 });
			}
			if (url === "http://primary:4000/v2/model/info") {
				return Response.json({
					data: [
						{
							model_name: "team-gpt",
							model_info: {
								max_input_tokens: 200_000,
								max_output_tokens: 12_000,
								supports_vision: false,
								supports_reasoning: true,
							},
						},
					],
				});
			}
			if (url === "http://primary:4000/v1/models") {
				throw new Error("/v1/models should not be called when v2 metadata succeeds");
			}
			throw new Error(`Unexpected URL: ${url}`);
		}) as FetchImpl;
		const options = litellmModelManagerOptions({
			apiKey: "sk-rich",
			baseUrl: "http://primary:4000/v1",
			fetch: fetchMock,
		});
		const models = await options.fetchDynamicModels?.();

		expect(calls).toContain("http://primary:4000/model_group/info");
		expect(calls).toContain("http://primary:4000/v2/model/info");
		expect(calls).not.toContain("http://primary:4000/v1/models");
		expect(models?.[0]).toMatchObject({
			id: "team-gpt",
			contextWindow: 200_000,
			maxTokens: 12_000,
			input: ["text"],
			reasoning: true,
		});
	});

	test("continues to LiteLLM model info when model_group omits vision metadata", async () => {
		const calls: string[] = [];
		const fetchMock = vi.fn(async (input: string | URL | Request) => {
			const url = inputUrl(input);
			calls.push(url);
			if (url === MODELS_DEV_URL) {
				return Response.json({});
			}
			if (url === "http://primary:4000/model_group/info") {
				return Response.json({
					data: [
						{
							model_group: "vision-proxy-model",
							model_name: "Vision Proxy Model",
							max_input_tokens: 64_000,
							max_output_tokens: 8_000,
						},
					],
				});
			}
			if (url === "http://primary:4000/v2/model/info") {
				return Response.json({
					data: [{ model_name: "unrelated-v2-model", model_info: { supports_vision: false } }],
				});
			}
			if (url === "http://primary:4000/model/info") {
				return Response.json({
					data: [
						{ model_name: "text-only-model", model_info: { supports_vision: false } },
						{
							model_name: "vision-proxy-model",
							model_info: {
								supports_vision: true,
							},
						},
					],
				});
			}
			if (url === "http://primary:4000/v1/models") {
				throw new Error("/v1/models should not be called when LiteLLM model info succeeds");
			}
			throw new Error(`Unexpected URL: ${url}`);
		}) as FetchImpl;
		const options = litellmModelManagerOptions({
			apiKey: "sk-rich",
			baseUrl: "http://primary:4000/v1",
			fetch: fetchMock,
		});

		const models = await options.fetchDynamicModels?.();

		expect(calls).toContain("http://primary:4000/model_group/info");
		expect(calls).toContain("http://primary:4000/v2/model/info");
		expect(calls).toContain("http://primary:4000/model/info");
		expect(calls).not.toContain("http://primary:4000/v1/models");
		expect(models).toHaveLength(1);
		expect(models?.find(model => model.id === "vision-proxy-model")).toMatchObject({
			id: "vision-proxy-model",
			name: "Vision Proxy Model",
			input: ["text", "image"],
			contextWindow: 64_000,
			maxTokens: 8_000,
		});
	});

	test("falls back from v2 model info to LiteLLM model info", async () => {
		const calls: string[] = [];
		const fetchMock = vi.fn(async (input: string | URL | Request) => {
			const url = inputUrl(input);
			calls.push(url);
			if (url === "http://primary:4000/model_group/info" || url === "http://primary:4000/v2/model/info") {
				return new Response("{}", { status: 404 });
			}
			if (url === "http://primary:4000/model/info") {
				return Response.json({
					data: [{ model_name: "legacy-gpt", model_info: { max_input_tokens: 96_000, supports_vision: false } }],
				});
			}
			throw new Error(`Unexpected URL: ${url}`);
		}) as FetchImpl;

		const models = await fetchLiteLLMRichModels({
			api: "openai-completions",
			provider: "litellm",
			baseUrl: "http://primary:4000/v1",
			fetch: fetchMock,
		});

		expect(calls).toEqual([
			"http://primary:4000/model_group/info",
			"http://primary:4000/v2/model/info",
			"http://primary:4000/model/info",
		]);
		expect(models?.[0]).toMatchObject({ id: "legacy-gpt", contextWindow: 96_000 });
	});

	test("drops reseller usage suffix from LiteLLM rich model names", async () => {
		const fetchMock = vi.fn(async (input: string | URL | Request) => {
			const url = inputUrl(input);
			if (url === MODELS_DEV_URL) {
				return Response.json({});
			}
			if (url === "http://primary:4000/model_group/info") {
				return Response.json({
					data: [
						{
							model_group: "minimax-m3",
							model_name: "MiniMax M3 (3x usage)",
						},
					],
				});
			}
			throw new Error(`Unexpected URL: ${url}`);
		}) as FetchImpl;
		const options = litellmModelManagerOptions({
			baseUrl: "http://primary:4000/v1",
			fetch: fetchMock,
		});

		const models = await options.fetchDynamicModels?.();

		expect(models?.[0]).toMatchObject({
			id: "minimax-m3",
			name: "MiniMax M3",
			provider: "litellm",
			baseUrl: "http://primary:4000/v1",
		});
	});

	test("falls back to OpenAI models list when rich endpoints are unavailable", async () => {
		const authByUrl = new Map<string, string | undefined>();
		const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const url = inputUrl(input);
			const headers = init?.headers as Record<string, string> | undefined;
			if (url !== MODELS_DEV_URL) {
				authByUrl.set(url, headers?.Authorization);
			}
			if (url === MODELS_DEV_URL) {
				return Response.json({
					"ollama-cloud": {
						models: {
							"deepseek-v4-flash": {
								name: "DeepSeek V4 Flash",
								tool_call: true,
								limit: { context: 64_000, output: 8_000 },
							},
							"minimax-m3": {
								name: "MiniMax M3 (3x usage)",
								tool_call: true,
								limit: { context: 262_144, output: 8_192 },
							},
						},
					},
				});
			}
			if (url === "http://primary:4000/model_group/info") {
				return new Response("{}", { status: 404 });
			}
			if (url === "http://primary:4000/v2/model/info") {
				return new Response("{}", { status: 500 });
			}
			if (url === "http://primary:4000/model/info" || url === "http://primary:4000/v1/model/info") {
				return new Response("{}", { status: 404 });
			}
			if (url === "http://primary:4000/v1/models") {
				return Response.json({ data: [{ id: "deepseek-v4-flash" }, { id: "minimax-m3" }] });
			}
			throw new Error(`Unexpected URL: ${url}`);
		}) as FetchImpl;
		const options = litellmModelManagerOptions({
			apiKey: "sk-fallback",
			baseUrl: "http://primary:4000/v1",
			fetch: fetchMock,
		});
		const models = await options.fetchDynamicModels?.();

		expect(authByUrl.get("http://primary:4000/model_group/info")).toBe("Bearer sk-fallback");
		expect(authByUrl.get("http://primary:4000/v2/model/info")).toBe("Bearer sk-fallback");
		expect(authByUrl.get("http://primary:4000/v1/models")).toBe("Bearer sk-fallback");
		expect(models?.[0]).toMatchObject({
			id: "deepseek-v4-flash",
			name: "DeepSeek V4 Flash",
			contextWindow: 64_000,
			maxTokens: 8_000,
		});
		expect(models?.find(model => model.id === "minimax-m3")).toMatchObject({
			id: "minimax-m3",
			name: "MiniMax M3",
			contextWindow: 262_144,
			maxTokens: 8_192,
		});
	});

	test("enriches LiteLLM /v1/models fallback entries missing from models.dev with bundled reasoning metadata", async () => {
		const calls: string[] = [];
		const fetchMock = vi.fn(async (input: string | URL | Request) => {
			const url = inputUrl(input);
			calls.push(url);
			if (url === MODELS_DEV_URL) {
				return Response.json({});
			}
			if (
				url === "http://primary:4000/model_group/info" ||
				url === "http://primary:4000/v2/model/info" ||
				url === "http://primary:4000/model/info" ||
				url === "http://primary:4000/v1/model/info"
			) {
				return new Response("{}", { status: 404 });
			}
			if (url === "http://primary:4000/v1/models") {
				return Response.json({ data: [{ id: "glm-5.2" }] });
			}
			throw new Error(`Unexpected URL: ${url}`);
		}) as FetchImpl;
		const options = litellmModelManagerOptions({
			apiKey: "sk-fallback",
			baseUrl: "http://primary:4000/v1",
			fetch: fetchMock,
		});

		const models = await options.fetchDynamicModels?.();

		expect(calls).toContain("http://primary:4000/v1/models");
		expect(models).toHaveLength(1);
		expect(models?.[0]).toMatchObject({
			id: "glm-5.2",
			// The bundled reference (models.dev) owns the display name here.
			name: "GLM 5.2",
			api: "openai-completions",
			provider: "litellm",
			baseUrl: "http://primary:4000/v1",
			reasoning: true,
			// The reference carries the models.dev-declared GLM-5.2 surface.
			thinking: {
				mode: "effort",
				efforts: ["high", "max"],
			},
		});
	});

	test("maps LiteLLM per-token input, output, and cache costs onto per-million pricing", async () => {
		const fetchMock: FetchImpl = async (input: string | URL | Request) => {
			const url = inputUrl(input);
			if (url === MODELS_DEV_URL) {
				return Response.json({});
			}
			if (url === "http://primary:4000/model_group/info") {
				return Response.json({
					data: [
						{
							model_group: "openrouter/acme/big",
							model_name: "Acme Big",
							max_input_tokens: 262_144,
							max_output_tokens: 16_384,
							input_cost_per_token: 0.000_005,
							output_cost_per_token: 0.000_03,
							cache_read_input_token_cost: 0.000_000_5,
							cache_creation_input_token_cost: 0.000_006_25,
							supports_vision: true,
						},
						{
							model_group: "openrouter/acme/nested",
							model_info: {
								max_input_tokens: 128_000,
								max_output_tokens: 8_192,
								input_cost_per_token: 0.000_000_29,
								output_cost_per_token: 0.000_001_15,
								cache_read_input_token_cost: "0.000000075",
								supports_vision: false,
							},
						},
					],
				});
			}
			if (url === "http://primary:4000/v1/models") {
				throw new Error("/v1/models should not be called when rich metadata succeeds");
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const options = litellmModelManagerOptions({
			apiKey: "sk-rich",
			baseUrl: "http://primary:4000/v1",
			fetch: fetchMock,
		});

		const models = await options.fetchDynamicModels?.();

		expect(models).toHaveLength(2);
		expect(models?.find(model => model.id === "openrouter/acme/big")).toMatchObject({
			id: "openrouter/acme/big",
			contextWindow: 262_144,
			cost: { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 6.25 },
		});
		expect(models?.find(model => model.id === "openrouter/acme/nested")).toMatchObject({
			id: "openrouter/acme/nested",
			contextWindow: 128_000,
			cost: { input: 0.29, output: 1.15, cacheRead: 0.075, cacheWrite: 0 },
		});
	});

	test("gives LiteLLM rich metadata cost precedence over bundled reference cost", async () => {
		const fetchMock: FetchImpl = async (input: string | URL | Request) => {
			const url = inputUrl(input);
			if (url === "http://primary:4000/model_group/info") {
				return Response.json({
					data: [
						{
							model_group: "proxied-model",
							model_info: {
								supports_vision: false,
								input_cost_per_token: 0.000_004,
								output_cost_per_token: 0.000_02,
								cache_read_input_token_cost: 0.000_000_4,
								cache_creation_input_token_cost: 0.000_005,
							},
						},
					],
				});
			}
			return new Response("{}", { status: 404 });
		};
		const referenceCost = { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 };
		const referenceResolver = (id: string): ModelSpec<"openai-completions"> | undefined =>
			id === "proxied-model"
				? {
						id: "proxied-model",
						name: "Proxied Model",
						api: "openai-completions",
						provider: "openai",
						baseUrl: "https://api.openai.com/v1",
						reasoning: false,
						input: ["text"],
						cost: referenceCost,
						contextWindow: 128_000,
						maxTokens: 16_384,
					}
				: undefined;

		const specs = await fetchLiteLLMRichModels<"openai-completions">({
			api: "openai-completions",
			provider: "litellm",
			baseUrl: "http://primary:4000/v1",
			fetch: fetchMock,
			referenceResolver,
		});

		expect(specs).toHaveLength(1);
		expect(specs?.[0]?.cost).toEqual({
			input: 4,
			output: 20,
			cacheRead: 0.4,
			cacheWrite: 5,
		});
	});

	test("falls back to reference or zero cost when LiteLLM cost fields are absent, zero, negative, or non-finite", async () => {
		const rawPayload = JSON.stringify({
			data: [
				{
					model_group: "known-absent",
					supports_vision: false,
				},
				{
					model_group: "unknown-absent",
					supports_vision: false,
				},
				{
					model_group: "known-zero",
					model_info: {
						supports_vision: false,
						input_cost_per_token: 0,
						output_cost_per_token: 0,
						cache_read_input_token_cost: 0,
						cache_creation_input_token_cost: 0,
					},
				},
				{
					model_group: "known-invalid",
					model_info: {
						supports_vision: false,
						input_cost_per_token: -0.000_005,
						output_cost_per_token: "NaN",
						cache_read_input_token_cost: "Infinity",
						cache_creation_input_token_cost: "not-a-number",
					},
				},
				{
					model_group: "unknown-invalid",
					model_info: {
						supports_vision: false,
						input_cost_per_token: -1,
						output_cost_per_token: "Infinity",
						cache_read_input_token_cost: -0.5,
						cache_creation_input_token_cost: "NaN",
					},
				},
				{
					model_group: "known-overflow",
					model_info: {
						supports_vision: false,
						input_cost_per_token: 1e308,
					},
				},
				{
					model_group: "known-cache-only",
					model_info: {
						supports_vision: false,
						cache_read_input_token_cost: 0.000_000_5,
					},
				},
				{
					model_group: "partial-sanitized",
					model_info: {
						supports_vision: false,
						input_cost_per_token: 0.000_003,
						output_cost_per_token: -0.000_001,
						cache_read_input_token_cost: "NaN",
						cache_creation_input_token_cost: "Infinity",
					},
				},
			],
		}).replace('"input_cost_per_token":-1', '"input_cost_per_token":1e400');

		const fetchMock: FetchImpl = async (input: string | URL | Request) => {
			const url = inputUrl(input);
			if (url === "http://primary:4000/model_group/info") {
				return new Response(rawPayload, {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			return new Response("{}", { status: 404 });
		};
		const referenceCost = { input: 1.5, output: 6, cacheRead: 0.15, cacheWrite: 1.875 };
		const referenceResolver = (id: string): ModelSpec<"openai-completions"> | undefined =>
			id.startsWith("known-")
				? {
						id,
						name: id,
						api: "openai-completions",
						provider: "openai",
						baseUrl: "https://api.openai.com/v1",
						reasoning: false,
						input: ["text"],
						cost: referenceCost,
						contextWindow: 128_000,
						maxTokens: 16_384,
					}
				: undefined;

		const specs = await fetchLiteLLMRichModels<"openai-completions">({
			api: "openai-completions",
			provider: "litellm",
			baseUrl: "http://primary:4000/v1",
			fetch: fetchMock,
			referenceResolver,
		});

		const byId = new Map(specs?.map(spec => [spec.id, spec.cost]));
		expect(byId.get("known-absent")).toEqual(referenceCost);
		expect(byId.get("unknown-absent")).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		expect(byId.get("known-zero")).toEqual(referenceCost);
		expect(byId.get("known-invalid")).toEqual(referenceCost);
		expect(byId.get("unknown-invalid")).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		expect(byId.get("known-overflow")).toEqual(referenceCost);
		expect(byId.get("known-cache-only")).toEqual(referenceCost);
		expect(byId.get("partial-sanitized")).toEqual({ input: 3, output: 0, cacheRead: 0, cacheWrite: 0 });
	});

	test("carries LiteLLM rich cost across multi-endpoint merges", async () => {
		const fetchMock: FetchImpl = async (input: string | URL | Request) => {
			const url = inputUrl(input);
			if (url === "http://primary:4000/model_group/info") {
				return Response.json({
					data: [
						{
							model_group: "cost-from-group",
							input_cost_per_token: 0.000_005,
							output_cost_per_token: 0.000_03,
						},
						{
							model_group: "cost-from-info",
							max_input_tokens: 64_000,
						},
					],
				});
			}
			if (url === "http://primary:4000/v2/model/info") {
				return new Response("{}", { status: 404 });
			}
			if (url === "http://primary:4000/model/info") {
				return Response.json({
					data: [
						{
							model_name: "cost-from-group",
							model_info: {
								supports_vision: true,
							},
						},
						{
							model_name: "cost-from-info",
							model_info: {
								supports_vision: false,
								input_cost_per_token: 0.000_002,
								output_cost_per_token: 0.000_008,
								cache_read_input_token_cost: 0.000_000_2,
								cache_creation_input_token_cost: 0.000_002_5,
							},
						},
					],
				});
			}
			return new Response("{}", { status: 404 });
		};

		const specs = await fetchLiteLLMRichModels<"openai-completions">({
			api: "openai-completions",
			provider: "litellm",
			baseUrl: "http://primary:4000/v1",
			fetch: fetchMock,
		});

		expect(specs).toHaveLength(2);
		expect(specs?.find(spec => spec.id === "cost-from-group")).toMatchObject({
			input: ["text", "image"],
			cost: { input: 5, output: 30, cacheRead: 0, cacheWrite: 0 },
		});
		expect(specs?.find(spec => spec.id === "cost-from-info")).toMatchObject({
			input: ["text"],
			cost: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 2.5 },
		});
	});

	test("rejects non-decimal numeric string cost formats (hex, binary, octal) and falls back cleanly", async () => {
		const fetchMock: FetchImpl = async (input: string | URL | Request) => {
			const url = inputUrl(input);
			if (url === "http://primary:4000/model_group/info") {
				return Response.json({
					data: [
						{
							model_group: "known-hex",
							model_info: {
								supports_vision: false,
								input_cost_per_token: "0x10",
								output_cost_per_token: "0x20",
								cache_read_input_token_cost: "0x1",
								cache_creation_input_token_cost: "0x2",
							},
						},
						{
							model_group: "known-binary",
							model_info: {
								supports_vision: false,
								input_cost_per_token: "0b10",
								output_cost_per_token: "0B11",
							},
						},
						{
							model_group: "known-octal",
							model_info: {
								supports_vision: false,
								input_cost_per_token: "0o10",
								output_cost_per_token: "0O17",
							},
						},
						{
							model_group: "unknown-non-decimal",
							model_info: {
								supports_vision: false,
								input_cost_per_token: "0x10",
								output_cost_per_token: "0b10",
								cache_read_input_token_cost: "0o10",
								cache_creation_input_token_cost: " 0x10 ",
							},
						},
						{
							model_group: "known-non-string-primitives",
							model_info: {
								supports_vision: false,
								input_cost_per_token: true,
								output_cost_per_token: null,
								cache_read_input_token_cost: "",
								cache_creation_input_token_cost: "   ",
							},
						},
						{
							model_group: "scientific-with-non-decimal",
							model_info: {
								supports_vision: false,
								input_cost_per_token: " 5e-6 ",
								output_cost_per_token: "0x10",
								cache_read_input_token_cost: "0b10",
								cache_creation_input_token_cost: "0o10",
							},
						},
						{
							model_group: "known-long-malformed",
							model_info: {
								supports_vision: false,
								input_cost_per_token: `${"1".repeat(8000)}x`,
							},
						},
					],
				});
			}
			return new Response("{}", { status: 404 });
		};
		const referenceCost = { input: 1.5, output: 6, cacheRead: 0.15, cacheWrite: 1.875 };
		const referenceResolver = (id: string): ModelSpec<"openai-completions"> | undefined =>
			id.startsWith("known-")
				? {
						id,
						name: id,
						api: "openai-completions",
						provider: "openai",
						baseUrl: "https://api.openai.com/v1",
						reasoning: false,
						input: ["text"],
						cost: referenceCost,
						contextWindow: 128_000,
						maxTokens: 16_384,
					}
				: undefined;

		const specs = await fetchLiteLLMRichModels<"openai-completions">({
			api: "openai-completions",
			provider: "litellm",
			baseUrl: "http://primary:4000/v1",
			fetch: fetchMock,
			referenceResolver,
		});

		const byId = new Map(specs?.map(spec => [spec.id, spec.cost]));
		expect(byId.get("known-hex")).toEqual(referenceCost);
		expect(byId.get("known-binary")).toEqual(referenceCost);
		expect(byId.get("known-octal")).toEqual(referenceCost);
		expect(byId.get("unknown-non-decimal")).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		expect(byId.get("known-non-string-primitives")).toEqual(referenceCost);
		expect(byId.get("scientific-with-non-decimal")).toEqual({ input: 5, output: 0, cacheRead: 0, cacheWrite: 0 });
		expect(byId.get("known-long-malformed")).toEqual(referenceCost);
	});
});
