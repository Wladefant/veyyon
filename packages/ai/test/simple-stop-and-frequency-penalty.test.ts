import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { buildModel } from "@veyyon/catalog/build";
import type { MessageCreateParamsStreaming } from "../src/providers/anthropic-wire";
import { clearGitLabDuoDirectAccessCache, getGitLabDuoModels, streamGitLabDuo } from "../src/providers/gitlab-duo";
import { streamOpenAIAnthropicShim } from "../src/providers/openai-anthropic-shim";
import { mapOptionsForApi } from "../src/stream";
import type { Context, FetchImpl, Model, ModelSpec } from "../src/types";

const CONTEXT: Context = { messages: [{ role: "user", content: "hi", timestamp: 0 }] };
const STOP = "stop after payload capture";
const STOP_SEQUENCES = ["END", "STOP"];

interface OpenAIPayload {
	stop?: string | string[];
	presence_penalty?: number;
	frequency_penalty?: number;
}

const directAccessFetch: FetchImpl = async input => {
	const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
	if (url.endsWith("/api/v4/ai/third_party_agents/direct_access")) {
		return new Response(
			JSON.stringify({
				token: "direct-token",
				headers: { "x-gitlab-test": "1" },
			}),
			{ status: 200, headers: { "content-type": "application/json" } },
		);
	}
	throw new Error(`Unexpected fetch URL: ${url}`);
};

function makeOpenAIModel(): Model<"openai-completions"> {
	return buildModel({
		id: "test-openai-model",
		name: "Test OpenAI Model",
		api: "openai-completions",
		provider: "openai",
		baseUrl: "https://openai.example.test/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 4096,
	} as ModelSpec<"openai-completions">);
}

function makeAnthropicModel(): Model<"anthropic-messages"> {
	return buildModel({
		id: "test-anthropic-model",
		name: "Test Anthropic Model",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://anthropic.example.test",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200000,
		maxTokens: 4096,
	} as ModelSpec<"anthropic-messages">);
}

function makeGoogleModel(): Model<"google-generative-ai"> {
	return buildModel({
		id: "test-google-model",
		name: "Test Google Model",
		api: "google-generative-ai",
		provider: "google",
		baseUrl: "https://generativelanguage.googleapis.com",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 4096,
	} as ModelSpec<"google-generative-ai">);
}

function requireGitLabModel(id: string): Model<"anthropic-messages" | "openai-completions" | "openai-responses"> {
	const model = getGitLabDuoModels().find(entry => entry.id === id);
	if (!model) throw new Error(`Missing GitLab Duo model: ${id}`);
	return model as Model<"anthropic-messages" | "openai-completions" | "openai-responses">;
}

describe("simple request options preserve stopSequences and frequencyPenalty", () => {
	beforeEach(() => {
		clearGitLabDuoDirectAccessCache();
	});

	afterEach(() => {
		clearGitLabDuoDirectAccessCache();
	});

	it("mapOptionsForApi forwards stopSequences and frequencyPenalty alongside presencePenalty", () => {
		const options = {
			presencePenalty: 0.4,
			frequencyPenalty: 0.7,
			stopSequences: STOP_SEQUENCES,
		};

		for (const model of [makeOpenAIModel(), makeAnthropicModel(), makeGoogleModel()]) {
			const mapped = mapOptionsForApi(model, options, "test-key");
			expect(mapped.presencePenalty).toBe(0.4);
			expect(mapped.frequencyPenalty).toBe(0.7);
			expect(mapped.stopSequences).toEqual(STOP_SEQUENCES);
		}
	});

	it("mapOptionsForApi leaves omitted stopSequences and frequencyPenalty undefined", () => {
		const mapped = mapOptionsForApi(makeOpenAIModel(), { presencePenalty: 0.25 }, "test-key");
		expect(mapped.presencePenalty).toBe(0.25);
		expect(mapped.frequencyPenalty).toBeUndefined();
		expect(mapped.stopSequences).toBeUndefined();
	});

	it("streamOpenAIAnthropicShim forwards stopSequences and frequencyPenalty on OpenAI format", async () => {
		let withFields: OpenAIPayload | undefined;
		const streamWith = streamOpenAIAnthropicShim(
			makeOpenAIModel(),
			CONTEXT,
			{
				apiKey: "test-key",
				presencePenalty: 0.3,
				frequencyPenalty: 0.6,
				stopSequences: STOP_SEQUENCES,
				onPayload: body => {
					withFields = body as OpenAIPayload;
					throw new Error(STOP);
				},
			},
			{ anthropicBaseUrl: "https://anthropic.example.test", defaultFormat: "openai" },
		);
		const resultWith = await streamWith.result();
		expect(resultWith.errorMessage).toContain(STOP);
		expect(withFields?.presence_penalty).toBe(0.3);
		expect(withFields?.frequency_penalty).toBe(0.6);
		expect(withFields?.stop).toEqual(STOP_SEQUENCES);

		let withoutFields: OpenAIPayload | undefined;
		const streamWithout = streamOpenAIAnthropicShim(
			makeOpenAIModel(),
			CONTEXT,
			{
				apiKey: "test-key",
				presencePenalty: 0.3,
				onPayload: body => {
					withoutFields = body as OpenAIPayload;
					throw new Error(STOP);
				},
			},
			{ anthropicBaseUrl: "https://anthropic.example.test", defaultFormat: "openai" },
		);
		const resultWithout = await streamWithout.result();
		expect(resultWithout.errorMessage).toContain(STOP);
		expect(withoutFields?.presence_penalty).toBe(0.3);
		expect(withoutFields?.frequency_penalty).toBeUndefined();
		expect(withoutFields?.stop).toBeUndefined();
	});

	it("streamOpenAIAnthropicShim forwards stopSequences on Anthropic format without adding omitted fields", async () => {
		let withStop: MessageCreateParamsStreaming | undefined;
		const streamWith = streamOpenAIAnthropicShim(
			makeOpenAIModel(),
			CONTEXT,
			{
				apiKey: "test-key",
				stopSequences: STOP_SEQUENCES,
				frequencyPenalty: 0.6,
				onPayload: body => {
					withStop = body as MessageCreateParamsStreaming;
					throw new Error(STOP);
				},
			},
			{ anthropicBaseUrl: "https://anthropic.example.test", defaultFormat: "anthropic" },
		);
		const resultWith = await streamWith.result();
		expect(resultWith.errorMessage).toContain(STOP);
		expect(withStop?.stop_sequences).toEqual(STOP_SEQUENCES);

		let withoutStop: MessageCreateParamsStreaming | undefined;
		const streamWithout = streamOpenAIAnthropicShim(
			makeOpenAIModel(),
			CONTEXT,
			{
				apiKey: "test-key",
				onPayload: body => {
					withoutStop = body as MessageCreateParamsStreaming;
					throw new Error(STOP);
				},
			},
			{ anthropicBaseUrl: "https://anthropic.example.test", defaultFormat: "anthropic" },
		);
		const resultWithout = await streamWithout.result();
		expect(resultWithout.errorMessage).toContain(STOP);
		expect(withoutStop?.stop_sequences).toBeUndefined();
	});

	it("streamGitLabDuo forwards stopSequences and frequencyPenalty on OpenAI chat models", async () => {
		const model = requireGitLabModel("duo-chat-gpt-5-2");

		let withFields: OpenAIPayload | undefined;
		const streamWith = streamGitLabDuo(model, CONTEXT, {
			apiKey: "gitlab-token",
			fetch: directAccessFetch,
			presencePenalty: 0.2,
			frequencyPenalty: 0.8,
			stopSequences: STOP_SEQUENCES,
			onPayload: body => {
				withFields = body as OpenAIPayload;
				throw new Error(STOP);
			},
		});
		const resultWith = await streamWith.result();
		expect(resultWith.errorMessage).toContain(STOP);
		expect(withFields?.presence_penalty).toBe(0.2);
		expect(withFields?.frequency_penalty).toBe(0.8);
		expect(withFields?.stop).toEqual(STOP_SEQUENCES);

		let withoutFields: OpenAIPayload | undefined;
		const streamWithout = streamGitLabDuo(model, CONTEXT, {
			apiKey: "gitlab-token",
			fetch: directAccessFetch,
			presencePenalty: 0.2,
			onPayload: body => {
				withoutFields = body as OpenAIPayload;
				throw new Error(STOP);
			},
		});
		const resultWithout = await streamWithout.result();
		expect(resultWithout.errorMessage).toContain(STOP);
		expect(withoutFields?.presence_penalty).toBe(0.2);
		expect(withoutFields?.frequency_penalty).toBeUndefined();
		expect(withoutFields?.stop).toBeUndefined();
	});

	it("streamGitLabDuo forwards stopSequences on Anthropic models without adding omitted fields", async () => {
		const model = requireGitLabModel("duo-chat-sonnet-4-6");

		let withStop: MessageCreateParamsStreaming | undefined;
		const streamWith = streamGitLabDuo(model, CONTEXT, {
			apiKey: "gitlab-token",
			fetch: directAccessFetch,
			stopSequences: STOP_SEQUENCES,
			frequencyPenalty: 0.8,
			onPayload: body => {
				withStop = body as MessageCreateParamsStreaming;
				throw new Error(STOP);
			},
		});
		const resultWith = await streamWith.result();
		expect(resultWith.errorMessage).toContain(STOP);
		expect(withStop?.stop_sequences).toEqual(STOP_SEQUENCES);

		let withoutStop: MessageCreateParamsStreaming | undefined;
		const streamWithout = streamGitLabDuo(model, CONTEXT, {
			apiKey: "gitlab-token",
			fetch: directAccessFetch,
			onPayload: body => {
				withoutStop = body as MessageCreateParamsStreaming;
				throw new Error(STOP);
			},
		});
		const resultWithout = await streamWithout.result();
		expect(resultWithout.errorMessage).toContain(STOP);
		expect(withoutStop?.stop_sequences).toBeUndefined();
	});
});
