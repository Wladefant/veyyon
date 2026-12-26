import { describe, expect, it } from "bun:test";
import { convertMessages, orderFunctionResponsesByCall } from "@veyyon/ai/providers/google-shared";
import type { Message } from "@veyyon/ai/types";
import { buildModel } from "@veyyon/catalog/build";
import { emptyUsage } from "@veyyon/catalog/models";
import type { Part } from "../src/providers/google-types";

function parallelTurn(...ids: string[]): Message[] {
	return [
		{
			role: "assistant",
			provider: "google",
			api: "google-generative-ai",
			model: "gemini-3.5-flash",
			content: ids.map(id => ({ type: "toolCall" as const, id, name: "lookup", arguments: { id } })),
			usage: emptyUsage(),
			stopReason: "toolUse",
			timestamp: 1,
		},
		...ids.reverse().map(
			(toolCallId): Message => ({
				role: "toolResult",
				toolCallId,
				toolName: "lookup",
				isError: false,
				content: [{ type: "text", text: toolCallId }],
				timestamp: 2,
			}),
		),
	];
}

function responseTurns(messages: Message[], id = "gemini-3.5-flash") {
	const model = buildModel({
		id,
		name: id,
		api: "google-generative-ai",
		provider: "google",
		baseUrl: "https://example.com",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200000,
		maxTokens: 8192,
	});
	return convertMessages(model, { messages })
		.filter(turn => turn.role === "user")
		.map(turn =>
			turn.parts?.map(({ functionResponse }) => [functionResponse?.id, functionResponse?.response?.output]),
		);
}

describe("Gemini parallel function responses", () => {
	it("keeps response IDs and payloads together in call order", () => {
		expect(responseTurns(parallelTurn("z", "a"))).toEqual([
			[
				["z", "z"],
				["a", "a"],
			],
		]);
	});

	it("leaves text, images and unmatched responses in their slots", () => {
		const first: Part = { functionResponse: { response: {}, name: "first" } };
		const second: Part = { functionResponse: { response: {}, name: "second" } };
		const unmatched: Part = { functionResponse: { response: {}, name: "unknown" } };
		const text = { text: "note" };
		const image = { inlineData: { mimeType: "image/png", data: "AA==" } };
		const parts = [second, text, unmatched, image, first];
		orderFunctionResponsesByCall(
			[{ role: "user", parts }],
			new WeakMap([
				[first, 0],
				[second, 1],
			]),
		);
		expect(parts).toEqual([first, text, unmatched, image, second]);
	});

	it("orders each turn independently when the wire omits IDs", () => {
		expect(responseTurns([...parallelTurn("a", "b"), ...parallelTurn("b", "a")], "gemini-2.5-flash")).toEqual([
			[
				[undefined, "a"],
				[undefined, "b"],
			],
			[
				[undefined, "b"],
				[undefined, "a"],
			],
		]);
	});
});
