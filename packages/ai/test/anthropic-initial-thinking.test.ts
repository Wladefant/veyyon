import { describe, expect, it } from "bun:test";
import { streamAnthropic } from "@veyyon/ai/providers/anthropic";
import { buildModel } from "@veyyon/catalog/build";

const model = buildModel({
	id: "claude-sonnet-4-5",
	name: "Claude Sonnet 4.5",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://example.invalid",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 8_192,
});

describe("Anthropic thinking blocks", () => {
	for (const { name, initial, expected } of [
		{ name: "non-empty", initial: { thinking: "First " }, expected: "First and last" },
		{ name: "empty", initial: { thinking: "" }, expected: "and last" },
		{ name: "omitted", initial: {}, expected: "and last" },
	]) {
		it(`appends deltas and retains the signature with ${name} initial thinking`, async () => {
			const events = [
				{ type: "message_start", message: { id: "msg_1", usage: { input_tokens: 1, output_tokens: 0 } } },
				{ type: "content_block_start", index: 0, content_block: { type: "thinking", ...initial } },
				{ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "and " } },
				{ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "last" } },
				{ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "part1" } },
				{ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "part2" } },
				{ type: "content_block_stop", index: 0 },
				{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } },
				{ type: "message_stop" },
			];
			const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
			const stream = streamAnthropic(
				model,
				{
					messages: [{ role: "user", content: "Hello", timestamp: 0 }],
				},
				{
					apiKey: crypto.randomUUID(),
					fetch: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
				},
			);
			const result = await stream.result();
			expect(result.stopReason).toBe("stop");
			expect(result.content).toMatchObject([
				{ type: "thinking", thinking: expected, thinkingSignature: "part1part2" },
			]);
		});
	}
});
