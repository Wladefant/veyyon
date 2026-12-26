import { describe, expect, it } from "bun:test";
import { buildModel } from "@veyyon/catalog/build";
import { createInitialResponsesAssistantMessage } from "../src/providers/initial-message";
import type { ChatCompletionChunk } from "../src/providers/openai-chat-wire";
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

function createTurn() {
	const output = createInitialResponsesAssistantMessage(model.api, model.provider, model.id);
	const policy = resolveOpenAICompatPolicy(model, { endpoint: "chat-completions" });
	const turn = new OpenAICompletionsTurn(
		output,
		new AssistantMessageEventStream(),
		{ ...policy.stream, markupHealingPattern: "kimi" },
		() => output.usage,
	);
	function send(delta: ChatCompletionChunk["choices"][number]["delta"]) {
		turn.applyChunk({
			id: "completion",
			object: "chat.completion.chunk",
			created: 1,
			model: model.id,
			choices: [{ index: 0, delta, finish_reason: null }],
		});
	}
	function call(args: string, id?: string, name?: string) {
		send({ tool_calls: [{ index: 0, ...(id === undefined ? {} : { id }), function: { name, arguments: args } }] });
	}
	function finish() {
		turn.flush();
		return output.content;
	}
	return { send, call, finish };
}

describe("OpenAI Chat Completions reused tool call index", () => {
	it("matches interleaved fragments by ID when two calls share index zero", () => {
		const { call, finish } = createTurn();
		call('{"path":"', "a", "read");
		call('{"query":"', "b", "search");
		call('file"}', "a");
		call('term"}', "b");
		expect(finish()).toMatchObject([
			{ type: "toolCall", id: "a", name: "read", arguments: { path: "file" } },
			{ type: "toolCall", id: "b", name: "search", arguments: { query: "term" } },
		]);
	});

	it("routes omitted and empty IDs to the latest owner even when the older call is current", () => {
		const { call, finish } = createTurn();
		call('{"n":', "a", "first");
		call('{"n":', "b", "second");
		call("1}", "a");
		call("2");
		call("3}", "");
		expect(finish()).toMatchObject([
			{ id: "a", arguments: { n: 1 } },
			{ id: "b", arguments: { n: 23 } },
		]);
	});

	it("keeps the newer index mapping when a healed call ends the older block", () => {
		const { send, call, finish } = createTurn();
		call('{"n":', "a", "first");
		call('{"n":', "b", "second");
		call("1}", "a");
		// Healing an inline call finishes the current block while the other call remains pending.
		send({
			content:
				"<|tool_calls_section_begin|><|tool_call_begin|>functions.read:0<|tool_call_argument_begin|>{}<|tool_call_end|><|tool_calls_section_end|>",
		});
		call("2}");
		expect(finish()).toMatchObject([
			{ id: "a", arguments: { n: 1 } },
			{ id: "b", arguments: { n: 2 } },
			{ name: "read" },
		]);
	});
});
