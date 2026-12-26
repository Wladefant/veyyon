import { describe, expect, it } from "bun:test";
import { buildOpenAICompat } from "@veyyon/catalog/compat/openai";
import type { ModelSpec } from "@veyyon/catalog/types";

const spec: ModelSpec<"openai-completions"> = {
	id: "test-model",
	name: "Test Model",
	api: "openai-completions",
	provider: "lm-studio",
	baseUrl: "https://example.com/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 8_192,
};

describe("named tool choice for OpenAI-compatible providers", () => {
	it("defaults LM Studio to string tool choice", () => {
		expect(buildOpenAICompat(spec).supportsNamedToolChoice).toBe(false);
	});

	it("honors an explicit LM Studio opt-in", () => {
		const compat = buildOpenAICompat({ ...spec, compat: { supportsNamedToolChoice: true } });
		expect(compat.supportsNamedToolChoice).toBe(true);
	});

	it("keeps llama.cpp on string tool choice", () => {
		expect(buildOpenAICompat({ ...spec, provider: "llama.cpp" }).supportsNamedToolChoice).toBe(false);
	});

	for (const provider of ["openai", "custom"]) {
		it(`keeps named tool choice enabled for ${provider}`, () => {
			expect(buildOpenAICompat({ ...spec, provider }).supportsNamedToolChoice).toBe(true);
		});
	}
});
