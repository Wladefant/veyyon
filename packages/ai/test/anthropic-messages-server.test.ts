import { describe, expect, it } from "bun:test";
import { encodeResponse, encodeStream, parseRequest } from "@veyyon/ai/providers/anthropic-messages-server";
import type { AssistantMessage, AssistantMessageEvent } from "@veyyon/ai/types";
import { AssistantMessageEventStream } from "@veyyon/ai/utils/event-stream";
import { emptyUsage } from "@veyyon/catalog/models";

interface SseEvent {
	event: string;
	data: Record<string, unknown>;
}

function makeStream(events: AssistantMessageEvent[]): AssistantMessageEventStream {
	const s = new AssistantMessageEventStream();
	queueMicrotask(() => {
		for (const ev of events) s.push(ev);
		s.end();
	});
	return s;
}

async function collectSse(stream: ReadableStream<Uint8Array>): Promise<SseEvent[]> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let buf = "";
	const out: SseEvent[] = [];
	while (true) {
		const { value, done } = await reader.read();
		if (done) break;
		buf += decoder.decode(value, { stream: true });
	}
	buf += decoder.decode();
	for (const chunk of buf.split("\n\n")) {
		if (!chunk.trim()) continue;
		let event = "";
		let dataLine = "";
		for (const line of chunk.split("\n")) {
			if (line.startsWith("event: ")) event = line.slice(7);
			else if (line.startsWith("data: ")) dataLine = line.slice(6);
		}
		out.push({ event, data: JSON.parse(dataLine) as Record<string, unknown> });
	}
	return out;
}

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

function makeAssistantMessage(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-opus-4-7",
		usage: emptyUsage(),
		stopReason,
		timestamp: 0,
	};
}

describe("anthropic-messages-server server-tool blocks", () => {
	describe("encodeResponse", () => {
		it("emits server-tool blocks in order before and between thinking, text, and tool_use blocks", () => {
			const message = makeAssistantMessage(
				[
					{ type: "anthropicServerTool", block: SERVER_TOOL_USE_BLOCK },
					{ type: "anthropicServerTool", block: WEB_SEARCH_RESULT_BLOCK },
					{ type: "thinking", thinking: "analyzing results", thinkingSignature: "SIG" },
					{ type: "text", text: "forecast ready" },
					{ type: "toolCall", id: "toolu_1", name: "save_note", arguments: { note: "sunny" } },
				],
				"toolUse",
			);

			const encoded = encodeResponse(message, "claude-opus-4-7");
			expect(encoded.stop_reason).toBe("tool_use");
			expect(encoded.content).toEqual([
				SERVER_TOOL_USE_BLOCK,
				WEB_SEARCH_RESULT_BLOCK,
				{ type: "thinking", thinking: "analyzing results", signature: "SIG" },
				{ type: "text", text: "forecast ready" },
				{ type: "tool_use", id: "toolu_1", name: "save_note", input: { note: "sunny" } },
			]);
		});

		it("leaves messages without server-tool blocks unchanged", () => {
			const message = makeAssistantMessage([
				{ type: "thinking", thinking: "plain thinking", thinkingSignature: "sig-1" },
				{ type: "text", text: "plain text" },
				{ type: "toolCall", id: "toolu_2", name: "lookup", arguments: { q: "x" } },
			]);

			const encoded = encodeResponse(message, "claude-opus-4-7");
			expect(encoded.content).toEqual([
				{ type: "thinking", thinking: "plain thinking", signature: "sig-1" },
				{ type: "text", text: "plain text" },
				{ type: "tool_use", id: "toolu_2", name: "lookup", input: { q: "x" } },
			]);
		});
	});

	describe("encodeStream", () => {
		it("emits persisted server-tool blocks between thinking and text with monotonic indices", async () => {
			const finalMessage = makeAssistantMessage([
				{ type: "thinking", thinking: "search first", thinkingSignature: "SIG" },
				{ type: "anthropicServerTool", block: SERVER_TOOL_USE_BLOCK },
				{ type: "anthropicServerTool", block: WEB_SEARCH_RESULT_BLOCK },
				{ type: "text", text: "forecast ready" },
			]);
			const events: AssistantMessageEvent[] = [
				{ type: "start", partial: finalMessage },
				{ type: "thinking_start", contentIndex: 0, partial: finalMessage },
				{ type: "thinking_delta", contentIndex: 0, delta: "search first", partial: finalMessage },
				{ type: "thinking_end", contentIndex: 0, content: "search first", partial: finalMessage },
				{ type: "text_start", contentIndex: 3, partial: finalMessage },
				{ type: "text_delta", contentIndex: 3, delta: "forecast ready", partial: finalMessage },
				{ type: "text_end", contentIndex: 3, content: "forecast ready", partial: finalMessage },
				{ type: "done", reason: "stop", message: finalMessage },
			];

			const sse = await collectSse(encodeStream(makeStream(events), "claude-opus-4-7"));
			expect(sse.filter(event => event.event === "content_block_start").map(event => event.data)).toEqual([
				{ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
				{ type: "content_block_start", index: 1, content_block: SERVER_TOOL_USE_BLOCK },
				{ type: "content_block_start", index: 2, content_block: WEB_SEARCH_RESULT_BLOCK },
				{ type: "content_block_start", index: 3, content_block: { type: "text", text: "" } },
			]);
			expect(sse.filter(event => event.event === "content_block_stop").map(event => event.data.index)).toEqual([
				0, 1, 2, 3,
			]);
		});

		it("emits leading server-tool blocks before thinking_start", async () => {
			const finalMessage = makeAssistantMessage([
				{ type: "anthropicServerTool", block: SERVER_TOOL_USE_BLOCK },
				{ type: "anthropicServerTool", block: WEB_SEARCH_RESULT_BLOCK },
				{ type: "thinking", thinking: "evaluating results", thinkingSignature: "SIG" },
				{ type: "text", text: "sunny" },
			]);
			const events: AssistantMessageEvent[] = [
				{ type: "thinking_start", contentIndex: 2, partial: finalMessage },
				{ type: "thinking_delta", contentIndex: 2, delta: "evaluating results", partial: finalMessage },
				{ type: "thinking_end", contentIndex: 2, content: "evaluating results", partial: finalMessage },
				{ type: "text_start", contentIndex: 3, partial: finalMessage },
				{ type: "text_delta", contentIndex: 3, delta: "sunny", partial: finalMessage },
				{ type: "text_end", contentIndex: 3, content: "sunny", partial: finalMessage },
				{ type: "done", reason: "stop", message: finalMessage },
			];

			const sse = await collectSse(encodeStream(makeStream(events), "claude-opus-4-7"));
			expect(sse[0]?.event).toBe("message_start");
			expect(sse.filter(event => event.event === "content_block_start").map(event => event.data)).toEqual([
				{ type: "content_block_start", index: 0, content_block: SERVER_TOOL_USE_BLOCK },
				{ type: "content_block_start", index: 1, content_block: WEB_SEARCH_RESULT_BLOCK },
				{ type: "content_block_start", index: 2, content_block: { type: "thinking", thinking: "" } },
				{ type: "content_block_start", index: 3, content_block: { type: "text", text: "" } },
			]);
			expect(sse.filter(event => event.event === "content_block_stop").map(event => event.data.index)).toEqual([
				0, 1, 2, 3,
			]);
		});

		it("emits leading server-tool blocks before tool_use and trailing server-tool blocks on done", async () => {
			const trailingResult = {
				type: "web_search_tool_result" as const,
				tool_use_id: "srvtoolu_2",
				content: [],
			};
			const finalMessage = makeAssistantMessage(
				[
					{ type: "anthropicServerTool", block: SERVER_TOOL_USE_BLOCK },
					{ type: "anthropicServerTool", block: WEB_SEARCH_RESULT_BLOCK },
					{ type: "toolCall", id: "toolu_1", name: "lookup", arguments: { q: "rain" } },
					{ type: "anthropicServerTool", block: trailingResult },
				],
				"toolUse",
			);
			const events: AssistantMessageEvent[] = [
				{ type: "toolcall_start", contentIndex: 2, partial: finalMessage },
				{ type: "toolcall_delta", contentIndex: 2, delta: '{"q":"rain"}', partial: finalMessage },
				{
					type: "toolcall_end",
					contentIndex: 2,
					toolCall: { type: "toolCall", id: "toolu_1", name: "lookup", arguments: { q: "rain" } },
					partial: finalMessage,
				},
				{ type: "done", reason: "toolUse", message: finalMessage },
			];

			const sse = await collectSse(encodeStream(makeStream(events), "claude-opus-4-7"));
			expect(sse[0]?.event).toBe("message_start");
			expect(sse.filter(event => event.event === "content_block_start").map(event => event.data)).toEqual([
				{ type: "content_block_start", index: 0, content_block: SERVER_TOOL_USE_BLOCK },
				{ type: "content_block_start", index: 1, content_block: WEB_SEARCH_RESULT_BLOCK },
				{
					type: "content_block_start",
					index: 2,
					content_block: { type: "tool_use", id: "toolu_1", name: "lookup", input: {} },
				},
				{ type: "content_block_start", index: 3, content_block: trailingResult },
			]);
			expect(sse.filter(event => event.event === "content_block_stop").map(event => event.data.index)).toEqual([
				0, 1, 2, 3,
			]);
			expect(sse.at(-2)?.event).toBe("message_delta");
			expect(sse.at(-1)?.event).toBe("message_stop");
		});

		it("emits server-tool blocks when a stream ends without an explicit done event", async () => {
			const partial = makeAssistantMessage([
				{ type: "text", text: "partial" },
				{ type: "anthropicServerTool", block: SERVER_TOOL_USE_BLOCK },
			]);
			const events: AssistantMessageEvent[] = [
				{ type: "start", partial },
				{ type: "text_start", contentIndex: 0, partial },
				{ type: "text_delta", contentIndex: 0, delta: "partial", partial },
			];

			const sse = await collectSse(encodeStream(makeStream(events), "claude-opus-4-7"));
			expect(sse.filter(event => event.event === "content_block_start").map(event => event.data)).toEqual([
				{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
				{ type: "content_block_start", index: 1, content_block: SERVER_TOOL_USE_BLOCK },
			]);
			expect(sse.filter(event => event.event === "content_block_stop").map(event => event.data.index)).toEqual([
				0, 1,
			]);
			expect(sse.at(-1)?.event).toBe("message_stop");
		});

		it("leaves streams without server-tool blocks unchanged", async () => {
			const finalMessage = makeAssistantMessage([
				{ type: "text", text: "hello" },
				{ type: "toolCall", id: "toolu_9", name: "ping", arguments: {} },
			]);
			const events: AssistantMessageEvent[] = [
				{ type: "start", partial: finalMessage },
				{ type: "text_start", contentIndex: 0, partial: finalMessage },
				{ type: "text_delta", contentIndex: 0, delta: "hello", partial: finalMessage },
				{ type: "text_end", contentIndex: 0, content: "hello", partial: finalMessage },
				{ type: "toolcall_start", contentIndex: 1, partial: finalMessage },
				{
					type: "toolcall_end",
					contentIndex: 1,
					toolCall: { type: "toolCall", id: "toolu_9", name: "ping", arguments: {} },
					partial: finalMessage,
				},
				{ type: "done", reason: "toolUse", message: finalMessage },
			];

			const sse = await collectSse(encodeStream(makeStream(events), "claude-opus-4-7"));
			expect(sse.map(event => event.event)).toEqual([
				"message_start",
				"content_block_start",
				"content_block_delta",
				"content_block_stop",
				"content_block_start",
				"content_block_stop",
				"message_delta",
				"message_stop",
			]);
			expect(sse.filter(event => event.event === "content_block_stop").map(event => event.data.index)).toEqual([
				0, 1,
			]);
		});
	});

	describe("parseRequest", () => {
		it("preserves assistant server_tool_use and web_search_tool_result blocks alongside existing block types", () => {
			const parsed = parseRequest({
				model: "claude-opus-4-7",
				max_tokens: 512,
				messages: [
					{ role: "user", content: "What is the weather?" },
					{
						role: "assistant",
						content: [
							{ type: "thinking", thinking: "let me search", signature: "SIG" },
							SERVER_TOOL_USE_BLOCK,
							WEB_SEARCH_RESULT_BLOCK,
							{ type: "text", text: "It is sunny." },
							{ type: "tool_use", id: "toolu_1", name: "log", input: { ok: true } },
						],
					},
				],
			});

			const assistant = parsed.context.messages[1];
			expect(assistant?.role).toBe("assistant");
			if (assistant?.role !== "assistant") throw new Error("expected assistant message");
			expect(assistant.content).toEqual([
				{ type: "thinking", thinking: "let me search", thinkingSignature: "SIG" },
				{ type: "anthropicServerTool", block: SERVER_TOOL_USE_BLOCK },
				{ type: "anthropicServerTool", block: WEB_SEARCH_RESULT_BLOCK },
				{ type: "text", text: "It is sunny." },
				{ type: "toolCall", id: "toolu_1", name: "log", arguments: { ok: true } },
			]);

			const roundTripped = encodeResponse(assistant, "claude-opus-4-7");
			expect(roundTripped.content).toEqual([
				{ type: "thinking", thinking: "let me search", signature: "SIG" },
				SERVER_TOOL_USE_BLOCK,
				WEB_SEARCH_RESULT_BLOCK,
				{ type: "text", text: "It is sunny." },
				{ type: "tool_use", id: "toolu_1", name: "log", input: { ok: true } },
			]);
		});

		it("flattens malformed server-tool blocks without corrupting sibling blocks", () => {
			const parsed = parseRequest({
				model: "claude-opus-4-7",
				max_tokens: 512,
				messages: [
					{ role: "user", content: "hi" },
					{
						role: "assistant",
						content: [
							{ type: "server_tool_use", id: "", name: "web_search" },
							{ type: "text", text: "still intact" },
						],
					},
				],
			});

			const assistant = parsed.context.messages[1];
			expect(assistant?.role).toBe("assistant");
			if (assistant?.role !== "assistant") throw new Error("expected assistant message");
			expect(assistant.content).toHaveLength(2);
			expect(assistant.content[0]).toMatchObject({ type: "text" });
			expect(assistant.content[1]).toEqual({ type: "text", text: "still intact" });
		});

		it("rejects malformed web_search_tool_result content primitives and inherited prototype properties", () => {
			const inheritedContentBlock = Object.assign(Object.create({ content: [] }), {
				type: "web_search_tool_result",
				tool_use_id: "srv_2",
			});
			const validErrorResult = {
				type: "web_search_tool_result" as const,
				tool_use_id: "srv_3",
				content: { type: "web_search_tool_result_error", error_code: "too_many_requests" },
			};
			const parsed = parseRequest({
				model: "claude-opus-4-7",
				max_tokens: 512,
				messages: [
					{ role: "user", content: "hi" },
					{
						role: "assistant",
						content: [
							{ type: "web_search_tool_result", tool_use_id: "srv_1", content: 42 },
							inheritedContentBlock,
							validErrorResult,
							{ type: "text", text: "sibling intact" },
						],
					},
				],
			});

			const assistant = parsed.context.messages[1];
			expect(assistant?.role).toBe("assistant");
			if (assistant?.role !== "assistant") throw new Error("expected assistant message");
			expect(assistant.content).toHaveLength(4);
			expect(assistant.content[0]).toMatchObject({ type: "text" });
			expect(assistant.content[1]).toMatchObject({ type: "text" });
			expect(assistant.content[2]).toEqual({ type: "anthropicServerTool", block: validErrorResult });
			expect(assistant.content[3]).toEqual({ type: "text", text: "sibling intact" });
		});
	});
});
