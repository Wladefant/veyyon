import { describe, expect, it } from "bun:test";
import { encodeStream } from "@veyyon/ai/providers/openai-chat-server";
import type { AssistantMessage, ToolCall } from "@veyyon/ai/types";
import { emptyUsage } from "@veyyon/catalog/models";
import { AssistantMessageEventStream } from "../src/utils/event-stream";

async function chunksAfterStart(args: ToolCall["arguments"], deltas: string[] = [], name = "read"): Promise<unknown[]> {
	const start: ToolCall = { type: "toolCall", id: "call_A", name, arguments: {} };
	const partial: AssistantMessage = {
		role: "assistant",
		content: [start],
		api: "openai-completions",
		provider: "openai",
		model: "gpt-test",
		usage: emptyUsage(),
		stopReason: "toolUse",
		timestamp: 0,
	};
	const events = new AssistantMessageEventStream();
	events.push({ type: "toolcall_start", contentIndex: 0, partial });
	for (const delta of deltas) events.push({ type: "toolcall_delta", contentIndex: 0, delta, partial });
	const toolCall = { ...start, name: "read", arguments: args };
	const message = { ...partial, content: [toolCall] };
	events.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: message });
	events.push({ type: "done", reason: "toolUse", message });

	const body = await new Response(encodeStream(events, "gpt-test")).text();
	const calls = body.split("\n\n").flatMap(frame => {
		if (!frame || frame === "data: [DONE]") return [];
		const chunk: { choices: { delta: { tool_calls?: unknown[] } }[] } = JSON.parse(frame.slice(6));
		return chunk.choices[0].delta.tool_calls ?? [];
	});
	expect(calls[0]).toEqual({ index: 0, id: start.id, type: "function", function: { name, arguments: "" } });
	return calls.slice(1);
}

describe("OpenAI chat toolcall_end arguments", () => {
	const args = { path: "file.txt" };
	const serialized = JSON.stringify(args);

	it("sends arguments supplied only at the end", async () => {
		expect(await chunksAfterStart(args)).toEqual([{ index: 0, function: { arguments: serialized } }]);
	});

	it("combines a late name and arguments in one chunk", async () => {
		expect(await chunksAfterStart(args, [], "")).toEqual([
			{ index: 0, function: { name: "read", arguments: serialized } },
		]);
	});

	it("does not repeat streamed arguments", async () => {
		const deltas = [serialized.slice(0, 5), serialized.slice(5)];
		expect(await chunksAfterStart(args, deltas)).toEqual(
			deltas.map(delta => ({ index: 0, function: { arguments: delta } })),
		);
	});

	it("leaves an empty argument object alone", async () => {
		expect(await chunksAfterStart({})).toEqual([]);
	});

	it("still sends arguments after an empty delta", async () => {
		expect(await chunksAfterStart(args, [""])).toEqual([
			{ index: 0, function: { arguments: "" } },
			{ index: 0, function: { arguments: serialized } },
		]);
	});
});
