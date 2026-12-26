import { describe, expect, it } from "bun:test";
import { buildOpenAICompat } from "@veyyon/catalog/compat/openai";
import { isVertexMistralRawPredictUrl } from "@veyyon/catalog/hosts";

const root = "https://us-central1-aiplatform.googleapis.com/v1/projects/p/locations/us-central1";
const model = "/publishers/mistralai/models/mistral-large-2411";

function compat(baseUrl: string) {
	return buildOpenAICompat({
		api: "openai-completions",
		provider: "custom",
		id: "mistral-large-2411",
		name: "Mistral Large",
		baseUrl,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8192,
		reasoning: false,
	});
}

describe("Vertex Mistral OpenAI compatibility", () => {
	for (const verb of ["rawPredict", "streamRawPredict"]) {
		it(`uses Mistral settings for regional ${verb}`, () => {
			expect(compat(`${root}${model}:${verb}`)).toMatchObject({
				maxTokensField: "max_tokens",
				requiresToolResultName: true,
				requiresAssistantAfterToolResult: true,
				requiresThinkingAsText: true,
				requiresMistralToolIds: true,
				supportsStore: false,
				supportsDeveloperRole: false,
			});
		});
	}

	it("accepts mixed case on the global host and its subdomains", () => {
		for (const host of ["aiplatform.googleapis.com", "us.aiplatform.googleapis.com"]) {
			expect(isVertexMistralRawPredictUrl(`https://${host}${model.toUpperCase()}:RAWPREDICT?alt=json`)).toBe(true);
		}
	});

	it("leaves other publishers and OpenAI endpoints unchanged", () => {
		for (const path of ["/publishers/anthropic/models/claude:streamRawPredict", "/endpoints/openapi", model]) {
			expect(compat(root + path).requiresMistralToolIds).toBe(false);
		}
	});

	it("rejects lookalike hosts, invalid URLs and verbs in query strings", () => {
		for (const host of ["evil-aiplatform.googleapis.com", "aiplatform.googleapis.com.evil.test"]) {
			expect(isVertexMistralRawPredictUrl(`https://${host}${model}:rawPredict`)).toBe(false);
		}
		expect(isVertexMistralRawPredictUrl(`${root}${model}?verb=:rawPredict`)).toBe(false);
		expect(isVertexMistralRawPredictUrl(`${model}:rawPredict`)).toBe(false);
		expect(isVertexMistralRawPredictUrl()).toBe(false);
	});
});
