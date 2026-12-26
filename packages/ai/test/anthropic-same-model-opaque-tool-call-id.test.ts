import { describe, expect, it } from "bun:test";
import { transformMessages } from "@veyyon/ai/providers/transform-messages";
import type { Model } from "@veyyon/ai/types";
import { buildModel } from "@veyyon/catalog/build";
import { emptyUsage } from "@veyyon/catalog/models";

function target(baseUrl: string): Model<"anthropic-messages"> {
	return buildModel({
		api: "anthropic-messages",
		provider: "anthropic",
		id: "claude-sonnet-4-5",
		name: "Claude Sonnet 4.5",
		baseUrl,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		maxTokens: 8192,
		contextWindow: 200000,
		reasoning: true,
	});
}

const proxy = target("https://proxy.example.com");
const official = target("https://api.anthropic.com");

function expectReplay(model: Model<"anthropic-messages">, id: string, expected: string, sourceModel = model.id) {
	const messages = transformMessages(
		[
			{
				role: "assistant",
				api: model.api,
				provider: model.provider,
				model: sourceModel,
				content: [{ type: "toolCall", id, name: "read", arguments: {} }],
				usage: emptyUsage(),
				stopReason: "toolUse",
				timestamp: 1,
			},
			{
				role: "toolResult",
				toolCallId: id,
				toolName: "read",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: 2,
			},
		],
		model,
	);
	expect(messages).toMatchObject([
		{ role: "assistant", content: [{ type: "toolCall", id: expected }] },
		{ role: "toolResult", toolCallId: expected },
	]);
}

describe("Anthropic tool-call ID replay", () => {
	for (const [id, normalized] of [
		["proxy:call/abc.123", "proxy_call_abc_123"],
		["x".repeat(80), "x".repeat(64)],
	] as const) {
		it(`preserves the proxy's own ID ${id}`, () => {
			expect(proxy.compat.officialEndpoint).toBe(false);
			expectReplay(proxy, id, id);
		});

		it(`normalizes same-model ID ${id} on official Anthropic`, () => {
			expect(official.compat.officialEndpoint).toBe(true);
			expectReplay(official, id, normalized);
		});

		it(`normalizes foreign ID ${id} on the proxy`, () => {
			expectReplay(proxy, id, normalized, "other-model");
		});
	}
});
