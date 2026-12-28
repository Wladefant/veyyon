import { describe, expect, it } from "bun:test";
import { convertAnthropicMessages } from "@veyyon/ai/providers/anthropic";
import type { AssistantMessage, Message, Model } from "@veyyon/ai/types";
import { buildModel } from "@veyyon/catalog/build";
import { emptyUsage } from "@veyyon/catalog/models";

const anthropicModel: Model<"anthropic-messages"> = buildModel({
	id: "claude-opus-4-7",
	name: "Claude Opus 4.7",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: true,
	input: ["text"],
	cost: { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
	contextWindow: 200_000,
	maxTokens: 32_000,
});

const SERVER_TOOL_USE_BLOCK = {
	type: "server_tool_use" as const,
	id: "srvtoolu_1",
	name: "web_search",
	input: { query: "weather" },
};

const WEB_SEARCH_RESULT_BLOCK = {
	type: "web_search_tool_result" as const,
	tool_use_id: "srvtoolu_1",
	content: [
		{
			type: "web_search_result",
			url: "https://example.com/weather",
			title: "Weather",
			encrypted_content: "encrypted-result",
		},
	],
};

describe("convertAnthropicMessages server-tool replay", () => {
	it("preserves server_tool_use, web_search_tool_result, and text blocks on same-provider Anthropic replay", () => {
		const assistant: AssistantMessage = {
			role: "assistant",
			content: [
				{ type: "anthropicServerTool", block: SERVER_TOOL_USE_BLOCK },
				{ type: "anthropicServerTool", block: WEB_SEARCH_RESULT_BLOCK },
				{ type: "text", text: "It is sunny today." },
			],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-opus-4-7",
			usage: emptyUsage(),
			stopReason: "stop",
			timestamp: 1,
		};
		const messages: Message[] = [
			{ role: "user", content: "What is the weather?", timestamp: 0 },
			assistant,
			{ role: "user", content: "Thanks!", timestamp: 2 },
		];

		const wire = convertAnthropicMessages(messages, anthropicModel, false);
		expect(wire[1]).toEqual({
			role: "assistant",
			content: [SERVER_TOOL_USE_BLOCK, WEB_SEARCH_RESULT_BLOCK, { type: "text", text: "It is sunny today." }],
		});
	});

	it("drops server-tool blocks when replaying from a different provider", () => {
		const assistant: AssistantMessage = {
			role: "assistant",
			content: [
				{ type: "anthropicServerTool", block: SERVER_TOOL_USE_BLOCK },
				{ type: "anthropicServerTool", block: WEB_SEARCH_RESULT_BLOCK },
				{ type: "text", text: "It is sunny today." },
			],
			api: "anthropic-messages",
			provider: "openrouter",
			model: "anthropic/claude-opus-4-7",
			usage: emptyUsage(),
			stopReason: "stop",
			timestamp: 1,
		};
		const messages: Message[] = [
			{ role: "user", content: "What is the weather?", timestamp: 0 },
			assistant,
			{ role: "user", content: "Thanks!", timestamp: 2 },
		];

		const wire = convertAnthropicMessages(messages, anthropicModel, false);
		expect(wire[1]).toEqual({
			role: "assistant",
			content: [{ type: "text", text: "It is sunny today." }],
		});
	});
});
