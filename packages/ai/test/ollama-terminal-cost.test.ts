import { describe, expect, it } from "bun:test";
import { streamOllama } from "@veyyon/ai/providers/ollama";
import { buildModel } from "@veyyon/catalog/build";

async function terminalUsage(provider: "ollama" | "ollama-cloud", input: number, output: number) {
	const model = buildModel({
		id: "qwen3-coder",
		name: "Qwen3 Coder",
		api: "ollama-chat",
		provider,
		baseUrl: provider === "ollama" ? "http://localhost:11434" : "https://ollama.com",
		reasoning: false,
		input: ["text"],
		cost: { input, output, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 262_144,
		maxTokens: 8192,
	});
	const chunks = [
		{ message: { content: "Hello" }, done: false },
		{ done: true, done_reason: "stop", prompt_eval_count: 12_500, eval_count: 6250 },
	];
	const result = await streamOllama(
		model,
		{ messages: [{ role: "user", content: "Hi", timestamp: 0 }] },
		{
			apiKey: model.id,
			fetch: async () => new Response(`${chunks.map(chunk => JSON.stringify(chunk)).join("\n")}\n`),
		},
	).result();
	expect(result.stopReason).toBe("stop");
	expect(result.usage).toMatchObject({ input: 12_500, output: 6250, totalTokens: 18_750 });
	return result.usage.cost;
}

describe("Ollama terminal usage", () => {
	it("prices input and output tokens at the cloud model's per-million rates", async () => {
		expect(await terminalUsage("ollama-cloud", 5, 20)).toEqual({
			input: 0.0625,
			output: 0.125,
			cacheRead: 0,
			cacheWrite: 0,
			total: 0.1875,
		});
	});

	it("keeps local usage free when both rates are zero", async () => {
		expect(await terminalUsage("ollama", 0, 0)).toEqual({
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			total: 0,
		});
	});
});
