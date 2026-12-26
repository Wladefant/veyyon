import { describe, expect, it } from "bun:test";
import { buildModel } from "@veyyon/catalog/build";
import { createInitialResponsesAssistantMessage } from "../src/providers/initial-message";
import type { ChatCompletionChunk } from "../src/providers/openai-chat-wire";
import { streamOpenAICompletions } from "../src/providers/openai-completions";
import { OpenAICompletionsTurn } from "../src/providers/openai-completions-stream";
import { resolveOpenAICompatPolicy } from "../src/providers/openai-shared";
import type { Model } from "../src/types";
import { AssistantMessageEventStream } from "../src/utils/event-stream";

const model = buildModel({
	id: "gpt-4o-mini",
	name: "GPT-4o mini",
	api: "openai-completions",
	provider: "openai",
	baseUrl: "https://example.invalid/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 4096,
}) as Model<"openai-completions">;

function createTurn(): OpenAICompletionsTurn {
	const output = createInitialResponsesAssistantMessage(model.api, model.provider, model.id);
	const policy = resolveOpenAICompatPolicy(model, { endpoint: "chat-completions" });
	return new OpenAICompletionsTurn(output, new AssistantMessageEventStream(), policy.stream, () => output.usage);
}

function chunk(
	delta: ChatCompletionChunk["choices"][number]["delta"] & { reasoning_content?: string },
	finish_reason: "tool_calls" | null = null,
): ChatCompletionChunk {
	return {
		id: "completion",
		object: "chat.completion.chunk",
		created: 1,
		model: model.id,
		choices: [{ index: 0, delta, finish_reason }],
	};
}

const call = chunk({
	tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "lookup", arguments: "" } }],
});
const args = chunk({ tool_calls: [{ index: 0, function: { arguments: "{}" } }] });

describe("OpenAI completions time to first token", () => {
	it("reports TTFT for a tool-only response", async () => {
		const body = [call, args, chunk({}, "tool_calls")].map(c => `data: ${JSON.stringify(c)}\n\n`).join("");
		const stream = streamOpenAICompletions(
			model,
			{
				messages: [{ role: "user", content: "Look it up", timestamp: 0 }],
			},
			{
				apiKey: crypto.randomUUID(),
				fetch: async () =>
					new Response(`${body}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } }),
			},
		);
		const output = await stream.result();
		expect(output.stopReason).toBe("toolUse");
		expect(output.ttft).toBeGreaterThanOrEqual(0);
	});

	it("keeps the first tool-call timestamp when arguments arrive", () => {
		const turn = createTurn();
		turn.applyChunk(call);
		const first = turn.firstTokenTime;
		expect(first).toBeDefined();
		turn.applyChunk(args);
		expect(turn.firstTokenTime).toBe(first);
	});

	it("ignores an empty tool-call list", () => {
		const turn = createTurn();
		turn.applyChunk(chunk({ tool_calls: [] }));
		expect(turn.firstTokenTime).toBeUndefined();
	});

	it("waits for content after an index-only placeholder", () => {
		const turn = createTurn();
		turn.applyChunk(chunk({ tool_calls: [{ index: 0 }] }));
		expect(turn.firstTokenTime).toBeUndefined();
		turn.applyChunk(args);
		expect(turn.firstTokenTime).toBeDefined();
	});

	for (const delta of [{ content: "Looking" }, { reasoning_content: "Thinking" }]) {
		it(`keeps the earlier ${Object.keys(delta)[0]} timestamp`, () => {
			const turn = createTurn();
			turn.applyChunk(chunk(delta));
			const first = turn.firstTokenTime;
			expect(first).toBeDefined();
			turn.applyChunk(call);
			expect(turn.firstTokenTime).toBe(first);
		});
	}
});
