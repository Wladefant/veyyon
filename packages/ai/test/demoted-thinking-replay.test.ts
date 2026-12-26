import { describe, expect, it } from "bun:test";
import { renderDemotedThinking } from "@veyyon/ai/dialect";
import {
	convertResponsesAssistantMessage,
	SYNTHETIC_REASONING_REPLAY_PLACEHOLDER,
} from "@veyyon/ai/providers/openai-shared";
import { transformMessages } from "@veyyon/ai/providers/transform-messages";
import type { AssistantMessage } from "@veyyon/ai/types";
import { buildModel } from "@veyyon/catalog/build";
import { emptyUsage } from "@veyyon/catalog/models";

const target = buildModel({
	id: "deepseek-v4-flash",
	name: "DeepSeek",
	api: "openai-responses",
	provider: "opencode-go",
	baseUrl: "",
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	maxTokens: 8192,
	contextWindow: 128000,
	reasoning: true,
});

function replay(thoughts: string[], required = true, answer = "Done.") {
	const source: AssistantMessage = {
		role: "assistant",
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude",
		stopReason: "stop",
		usage: emptyUsage(),
		timestamp: 1,
		content: thoughts.map(thinking => ({ type: "thinking", thinking })),
	};
	if (answer) source.content.push({ type: "text", text: answer });
	const [message] = transformMessages([source], target);
	if (message?.role !== "assistant") throw new Error("Missing assistant turn");
	expect(message.content.every(block => block.type === "text")).toBe(true);
	return convertResponsesAssistantMessage(
		message,
		target,
		0,
		new Set(),
		true,
		undefined,
		false,
		true,
		undefined,
		required,
	);
}

describe("cross-model Responses reasoning replay", () => {
	it("restores unwrapped thoughts in order exactly once", () => {
		const items = replay(["Inspect.", "  Compare.  "]);
		expect(items).toHaveLength(2);
		expect(items[0]).toMatchObject({
			type: "reasoning",
			content: [{ type: "reasoning_text", text: "Inspect.\n  Compare.  " }],
		});
		expect(items[1]).toMatchObject({ type: "message", content: [{ text: "Done." }] });
	});

	it("retains a thinking-only turn", () => {
		expect(replay(["Inspect."], true, "")).toMatchObject([{ type: "reasoning", content: [{ text: "Inspect." }] }]);
	});

	it("keeps the dialect wrapper when reasoning is optional", () => {
		const items = replay(["Inspect."], false);
		expect(items[0]).toMatchObject({
			type: "message",
			content: [{ text: renderDemotedThinking(target.id, "Inspect.") }],
		});
	});

	it("uses the placeholder for empty or absent thinking and never parses ordinary text", () => {
		const text = renderDemotedThinking(target.id, "Quoted.");
		for (const thoughts of [[], [""], ["  "]]) {
			const items = replay(thoughts, true, text);
			expect(items[0]).toMatchObject({
				type: "reasoning",
				content: [{ text: SYNTHETIC_REASONING_REPLAY_PLACEHOLDER }],
			});
			expect(items[1]).toMatchObject({ type: "message", content: [{ text }] });
		}
	});
});
