import { describe, expect, it } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { streamGoogle } from "@veyyon/ai/providers/google";
import { streamGoogleGeminiCli } from "@veyyon/ai/providers/google-gemini-cli";
import type { Context, Model, ProviderResponseMetadata } from "@veyyon/ai/types";
import { buildModel } from "@veyyon/catalog/build";

const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 1 }] };

const genaiModel: Model<"google-generative-ai"> = buildModel({
	id: "gemini-3-flash",
	name: "Gemini 3 Flash",
	api: "google-generative-ai",
	provider: "google",
	baseUrl: "",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 32_000,
});

const cliModel: Model<"google-gemini-cli"> = buildModel({
	...genaiModel,
	api: "google-gemini-cli",
	provider: "google-gemini-cli",
	baseUrl: "https://example.test",
});

function answer(text: string) {
	return { candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }] };
}

function streamResponse(payload: unknown, headers: Record<string, string>) {
	return new Response(`data: ${JSON.stringify(payload)}\n\n`, {
		headers: { "content-type": "text/event-stream", ...headers },
	});
}

describe("Google stream response observers", () => {
	it("awaits the CLI observer before reading both the empty response and its retry", async () => {
		const first = streamResponse({ response: answer("") }, { "x-goog-request-id": "first" });
		const retry = streamResponse({ response: answer("hello") }, { "request-id": "retry" });
		const seen: unknown[] = [];
		let current = first;
		const result = await streamGoogleGeminiCli(cliModel, context, {
			apiKey: JSON.stringify({ token: crypto.randomUUID(), projectId: "test" }),
			fetch: async () => {
				current = first.bodyUsed ? retry : first;
				return current;
			},
			onResponse: async (response, model) => {
				await setImmediate();
				seen.push([model?.provider, response.status, response.requestId, current.bodyUsed]);
			},
		}).result();

		expect(result.stopReason).toBe("stop");
		expect(result.content).toContainEqual(expect.objectContaining({ type: "text", text: "hello" }));
		expect(seen).toEqual([
			["google-gemini-cli", 200, "first", false],
			["google-gemini-cli", 200, "retry", false],
		]);
	});

	const cases: [Record<string, string>, string | null][] = [
		[{ "x-goog-request-id": "google", "x-request-id": "proxy", "request-id": "generic" }, "google"],
		[{ "x-request-id": "proxy", "request-id": "generic" }, "proxy"],
		[{ "request-id": "generic" }, "generic"],
		[{}, null],
	];
	for (const [headers, expected] of cases) {
		it(`reports request ID ${expected} with the original headers`, async () => {
			const seen: ProviderResponseMetadata[] = [];
			const result = await streamGoogle(genaiModel, context, {
				apiKey: crypto.randomUUID(),
				fetch: async () => streamResponse(answer("hello"), headers),
				onResponse: response => {
					seen.push(response);
				},
			}).result();
			expect(result.stopReason).toBe("stop");
			expect(seen).toEqual([
				{ status: 200, requestId: expected, headers: { "content-type": "text/event-stream", ...headers } },
			]);
		});
	}
});
