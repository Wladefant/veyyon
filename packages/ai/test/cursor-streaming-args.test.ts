import { describe, expect, it } from "bun:test";
import { create, fromJson, type JsonValue, toBinary } from "@bufbuild/protobuf";
import { BinaryWriter, WireType } from "@bufbuild/protobuf/wire";
import { ListValueSchema, StructSchema, ValueSchema } from "@bufbuild/protobuf/wkt";
import {
	type BlockState,
	createCursorUsageAccount,
	decodeMcpArgValue,
	decodeMcpCall,
	mergeCursorMcpToolCallArgs,
	normalizeCursorMcpArguments,
	processInteractionUpdate,
	synthesizeCursorExecToolCall,
	type ToolCallState,
} from "@veyyon/ai/providers/cursor";
import type { AssistantMessage, AssistantMessageEvent, Model } from "@veyyon/ai/types";
import { getStreamingPartialJson } from "@veyyon/ai/utils/block-symbols";
import { AssistantMessageEventStream } from "@veyyon/ai/utils/event-stream";
import { emptyUsage } from "@veyyon/catalog/models";
import { getOwnProperty, setSafeProperty } from "@veyyon/utils/type-guards";

/** Cursor publishes no pricing, so the zeros here are what a real Cursor model carries. */
function cursorUsageModel(): Model<"cursor-agent"> {
	return {
		id: "cursor-composer-2.5",
		provider: "cursor",
		api: "cursor-agent",
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	} as Model<"cursor-agent">;
}

interface Harness {
	output: AssistantMessage;
	stream: AssistantMessageEventStream;
	captured: AssistantMessageEvent[];
	state: BlockState;
}

function newHarness(): Harness {
	const output: AssistantMessage = {
		role: "assistant",
		content: [],
		api: "cursor-agent",
		provider: "cursor",
		model: "cursor-composer-2.5",
		usage: emptyUsage(),
		stopReason: "stop",
		timestamp: 0,
	};
	const stream = new AssistantMessageEventStream();
	const captured: AssistantMessageEvent[] = [];
	const origPush = stream.push.bind(stream);
	stream.push = (event: AssistantMessageEvent) => {
		captured.push(event);
		origPush(event);
	};

	let textBlock: BlockState["currentTextBlock"] = null;
	let thinkingBlock: BlockState["currentThinkingBlock"] = null;
	let toolCall: ToolCallState | null = null;
	const state: BlockState = {
		usage: createCursorUsageAccount(cursorUsageModel(), output),
		get currentTextBlock() {
			return textBlock;
		},
		get currentThinkingBlock() {
			return thinkingBlock;
		},
		get currentToolCall() {
			return toolCall;
		},
		firstTokenTime: undefined,
		setTextBlock: b => {
			textBlock = b;
		},
		setThinkingBlock: b => {
			thinkingBlock = b;
		},
		setToolCall: t => {
			toolCall = t;
		},
		setFirstTokenTime: () => {},
		execDispatches: new Map(),
	};
	return { output, stream, captured, state };
}

function startMcpToolCall(h: Harness, name: string, id = "call-1"): void {
	processInteractionUpdate(
		{
			message: {
				case: "toolCallStarted",
				value: {
					callId: id,
					toolCall: {
						tool: { case: "mcpToolCall", value: { args: { name, toolName: name, toolCallId: id } } },
					},
				},
			},
		},
		h.output,
		h.stream,
		h.state,
	);
}

function pushArgsTextDelta(h: Harness, argsTextDelta: string): void {
	processInteractionUpdate(
		{ message: { case: "partialToolCall", value: { argsTextDelta } } },
		h.output,
		h.stream,
		h.state,
	);
}

function completeMcpToolCall(h: Harness, args: Record<string, Uint8Array> | undefined): void {
	processInteractionUpdate(
		{
			message: {
				case: "toolCallCompleted",
				value: { toolCall: { tool: { case: "mcpToolCall", value: { args: { args } } } } },
			},
		},
		h.output,
		h.stream,
		h.state,
	);
}

function pushTextDelta(h: Harness, text: string): void {
	processInteractionUpdate({ message: { case: "textDelta", value: { text } } }, h.output, h.stream, h.state);
}

describe("mergeCursorMcpToolCallArgs", () => {
	it("returns streamed args unchanged when completion is undefined", () => {
		const streamed = { tasks: [{ assignment: "do" }], context: "ctx" };
		expect(mergeCursorMcpToolCallArgs(streamed, undefined)).toEqual(streamed);
	});

	it("preserves streamed keys the completion frame omits", () => {
		// Issue #2615: the completion frame's McpArgs map drops oversized
		// parameters. The task tool's `tasks` array was being lost when only
		// the smaller `context` key survived the completion frame.
		const streamed = { tasks: [{ assignment: "do A" }, { assignment: "do B" }], context: "ctx" };
		const completion = { context: "ctx" };
		expect(mergeCursorMcpToolCallArgs(streamed, completion)).toEqual({
			tasks: [{ assignment: "do A" }, { assignment: "do B" }],
			context: "ctx",
		});
	});

	it("adopts scalar values from the completion frame when present", () => {
		const streamed = { agent: "task", context: "partial" };
		const completion = { agent: "task", context: "final" };
		expect(mergeCursorMcpToolCallArgs(streamed, completion)).toEqual({ agent: "task", context: "final" });
	});

	it("keeps the streamed structured value when completion downgrades to a raw string", () => {
		// decodeMcpArgValue returns the raw decoded string when the byte payload
		// cannot be parsed as JSON. The streamed JSON is structurally richer, so
		// merge must prefer it over the string fallback.
		const streamed = { tasks: [{ assignment: "do A" }] };
		const completion = { tasks: "[{assignment: 'do A'}]" };
		expect(mergeCursorMcpToolCallArgs(streamed, completion)).toEqual({ tasks: [{ assignment: "do A" }] });
	});

	it("accepts completion-only keys that the streamed args never carried", () => {
		const streamed = { agent: "task" };
		const completion = { agent: "task", model: "default" };
		expect(mergeCursorMcpToolCallArgs(streamed, completion)).toEqual({ agent: "task", model: "default" });
	});

	it("returns an empty object when both sides are absent", () => {
		expect(mergeCursorMcpToolCallArgs(undefined, undefined)).toEqual({});
	});
});

describe("processInteractionUpdate content block ordering", () => {
	it("opens a new text block after a completed tool call", () => {
		const h = newHarness();

		pushTextDelta(h, "before ");
		startMcpToolCall(h, "bash");
		completeMcpToolCall(h, undefined);
		pushTextDelta(h, "after");

		expect(h.output.content.map(block => block.type)).toEqual(["text", "toolCall", "text"]);
		expect(h.output.content[0]).toMatchObject({ type: "text", text: "before " });
		expect(h.output.content[1]).toMatchObject({ type: "toolCall", name: "bash" });
		expect(h.output.content[2]).toMatchObject({ type: "text", text: "after" });
		expect(h.captured.map(event => event.type)).toEqual([
			"text_start",
			"text_delta",
			"text_end",
			"toolcall_start",
			"toolcall_end",
			"text_start",
			"text_delta",
		]);
	});
});

describe("processInteractionUpdate args_text_delta handling", () => {
	it("treats cumulative argsTextDelta snapshots as snapshots, not append-only fragments", () => {
		const h = newHarness();
		startMcpToolCall(h, "task");

		// Cursor emits aggregated args text so far on each delta.
		const cumulative = [
			`{"agent":"task","tas`,
			`{"agent":"task","tasks":[{"assignme`,
			`{"agent":"task","tasks":[{"assignment":"do A"},{"assignment":"do B"}]}`,
		];
		for (const snapshot of cumulative) {
			pushArgsTextDelta(h, snapshot);
		}

		const block = h.state.currentToolCall!;
		expect(getStreamingPartialJson(block)).toBe(cumulative[cumulative.length - 1]);

		// Each cumulative snapshot only emits the new suffix as the delta event.
		const deltas = h.captured.filter(e => e.type === "toolcall_delta").map(e => e.delta);
		expect(deltas.join("")).toBe(cumulative[cumulative.length - 1]);
		expect(deltas).toEqual([`{"agent":"task","tas`, `ks":[{"assignme`, `nt":"do A"},{"assignment":"do B"}]}`]);

		// The delta path throttles mid-stream parses; the authoritative full parse
		// runs at toolCallCompleted, so the finalized block carries the full args.
		completeMcpToolCall(h, undefined);
		const finalBlock = h.output.content[0];
		expect(finalBlock?.type).toBe("toolCall");
		if (finalBlock?.type !== "toolCall") throw new Error("expected toolCall block");
		expect(finalBlock.arguments).toEqual({
			agent: "task",
			tasks: [{ assignment: "do A" }, { assignment: "do B" }],
		});
	});

	it("still appends genuinely incremental argsTextDelta fragments", () => {
		const h = newHarness();
		startMcpToolCall(h, "task");

		const fragments = [`{"agent":`, `"task",`, `"items":[1,2,3]}`];
		for (const fragment of fragments) {
			pushArgsTextDelta(h, fragment);
		}

		expect(getStreamingPartialJson(h.state.currentToolCall!)).toBe(fragments.join(""));

		// Finalize to observe the authoritative full parse (delta path is throttled).
		completeMcpToolCall(h, undefined);
		const finalBlock = h.output.content[0];
		expect(finalBlock?.type).toBe("toolCall");
		if (finalBlock?.type !== "toolCall") throw new Error("expected toolCall block");
		expect(finalBlock.arguments).toEqual({ agent: "task", items: [1, 2, 3] });
	});

	it("throttles mid-stream arg parsing to bound work at O(N) in buffer length (issue #3946)", () => {
		// Regression for the O(N²) streaming hot path: parseStreamingJson used to
		// run on every delta, re-parsing the entire accumulated buffer each time.
		// With parseStreamingJsonThrottled, mid-stream re-parses only fire once
		// the buffer has grown by at least STREAMING_JSON_PARSE_MIN_GROWTH bytes.
		const h = newHarness();
		startMcpToolCall(h, "task");

		// First snapshot: initial parse fires (lastParsedLen was 0).
		pushArgsTextDelta(h, `{"agent":"task","note":"initial"`);
		const block = h.state.currentToolCall!;
		const argsAfterFirst = block.arguments;
		expect(argsAfterFirst).toEqual({ agent: "task", note: "initial" });

		// Tiny follow-up snapshots that grow the buffer by far less than the
		// throttle threshold. block.arguments must NOT be re-parsed; if it were,
		// the O(N²) regression would resurface for a long stream of small deltas.
		pushArgsTextDelta(h, `{"agent":"task","note":"initial","step":1`);
		pushArgsTextDelta(h, `{"agent":"task","note":"initial","step":12`);
		expect(block.arguments).toBe(argsAfterFirst);

		// The full buffer is still accumulated for the authoritative final parse.
		expect(getStreamingPartialJson(block)).toBe(`{"agent":"task","note":"initial","step":12`);

		// toolCallCompleted re-parses the full buffer unconditionally; the merged
		// arguments reflect every byte streamed, including the throttled tail.
		completeMcpToolCall(h, undefined);
		const finalBlock = h.output.content[0];
		expect(finalBlock?.type).toBe("toolCall");
		if (finalBlock?.type !== "toolCall") throw new Error("expected toolCall block");
		expect(finalBlock.arguments).toEqual({ agent: "task", note: "initial", step: 12 });
	});

	/**
	 * A completed call must release its cumulative buffer so the next tool call
	 * cannot inherit bytes from the prior call identity.
	 */
	it("starts each tool call with a fresh argument buffer", () => {
		const h = newHarness();
		startMcpToolCall(h, "glob");
		pushArgsTextDelta(h, `{"path":"first/**/*.ts"}`);
		completeMcpToolCall(h, undefined);

		startMcpToolCall(h, "glob");
		pushArgsTextDelta(h, `{"path":"second/**/*.rs"}`);
		expect(getStreamingPartialJson(h.state.currentToolCall!)).toBe(`{"path":"second/**/*.rs"}`);
		completeMcpToolCall(h, undefined);

		const second = h.output.content[1];
		expect(second?.type).toBe("toolCall");
		if (second?.type !== "toolCall") throw new Error("expected second toolCall block");
		expect(second.arguments).toEqual({ path: "second/**/*.rs" });
	});

	/**
	 * Historical glob previews received repeated cumulative prefixes while the
	 * authoritative final path stayed correct. The stream buffer must equal the
	 * exact 130-character path after every cumulative snapshot.
	 */
	it("replays a long cumulative glob path without repeated prefixes", () => {
		const h = newHarness();
		const path = `${"packages/coding-agent/src/".repeat(6)}**/*.ts`.slice(0, 130);
		expect(path).toHaveLength(130);
		const json = JSON.stringify({ path });
		startMcpToolCall(h, "glob");
		for (const end of [24, 61, 97, json.length]) pushArgsTextDelta(h, json.slice(0, end));

		expect(getStreamingPartialJson(h.state.currentToolCall!)).toBe(json);
		completeMcpToolCall(h, undefined);
		const finalBlock = h.output.content[0];
		expect(finalBlock?.type).toBe("toolCall");
		if (finalBlock?.type !== "toolCall") throw new Error("expected glob toolCall block");
		expect(finalBlock.arguments).toEqual({ path });
	});

	it("skips empty argsTextDelta snapshots without emitting a delta event", () => {
		const h = newHarness();
		startMcpToolCall(h, "task");

		pushArgsTextDelta(h, `{"agent":"task"}`);
		pushArgsTextDelta(h, `{"agent":"task"}`);
		pushArgsTextDelta(h, "");

		expect(getStreamingPartialJson(h.state.currentToolCall!)).toBe(`{"agent":"task"}`);
		const deltas = h.captured.filter(e => e.type === "toolcall_delta");
		expect(deltas).toHaveLength(1);
	});

	it("preserves the streamed tasks array when the completion frame omits it (issue #2615)", () => {
		const h = newHarness();
		startMcpToolCall(h, "task");

		const fullArgs = `{"agent":"task","tasks":[{"assignment":"do A"},{"assignment":"do B"}],"context":"ctx"}`;
		// Multiple cumulative snapshots to ensure the delta path is exercised.
		pushArgsTextDelta(h, fullArgs.slice(0, 30));
		pushArgsTextDelta(h, fullArgs.slice(0, 60));
		pushArgsTextDelta(h, fullArgs);

		// Completion frame's McpArgs map omits the oversized `tasks` key but
		// still carries the smaller scalars.
		completeMcpToolCall(h, {
			agent: new TextEncoder().encode(`"task"`),
			context: new TextEncoder().encode(`"ctx"`),
		});

		expect(h.state.currentToolCall).toBeNull();
		const finalBlock = h.output.content[0];
		expect(finalBlock?.type).toBe("toolCall");
		if (finalBlock?.type !== "toolCall") throw new Error("expected toolCall block");
		expect(finalBlock.arguments).toEqual({
			agent: "task",
			tasks: [{ assignment: "do A" }, { assignment: "do B" }],
			context: "ctx",
		});
	});
});

describe("synthesizeCursorExecToolCall (issue #4348)", () => {
	it("closes preceding text/thinking blocks before opening the synthesized toolCall", () => {
		const h = newHarness();

		pushTextDelta(h, "reading ");
		synthesizeCursorExecToolCall(h.output, h.stream, h.state, "call-read", "read", { path: "src/foo.ts" });

		expect(h.output.content.map(b => b.type)).toEqual(["text", "toolCall"]);
		expect(h.output.content[0]).toMatchObject({ type: "text", text: "reading " });
		expect(h.output.content[1]).toMatchObject({
			type: "toolCall",
			id: "call-read",
			name: "read",
			arguments: { path: "src/foo.ts" },
		});
		// text_end fires before toolcall_start so the preceding text block finalizes;
		// toolcall_end fires immediately after — exec-channel args arrive complete,
		// so no partial-JSON streaming is needed for the synthesized block.
		expect(h.captured.map(e => e.type)).toEqual([
			"text_start",
			"text_delta",
			"text_end",
			"toolcall_start",
			"toolcall_end",
		]);
		expect(h.state.currentTextBlock).toBeNull();
		expect(h.state.currentToolCall).toBeNull();
	});

	it("preserves interleaving order across text ↔ tool ↔ text", () => {
		const h = newHarness();

		pushTextDelta(h, "planning ");
		synthesizeCursorExecToolCall(h.output, h.stream, h.state, "t1", "read", { path: "a.txt" });
		pushTextDelta(h, "then ");
		synthesizeCursorExecToolCall(h.output, h.stream, h.state, "t2", "bash", {
			command: "echo hi",
			cwd: undefined,
			timeout: undefined,
		});
		pushTextDelta(h, "done");

		expect(h.output.content.map(b => b.type)).toEqual(["text", "toolCall", "text", "toolCall", "text"]);
		const [t1, tc1, t2, tc2, t3] = h.output.content;
		expect(t1).toMatchObject({ type: "text", text: "planning " });
		expect(tc1).toMatchObject({ type: "toolCall", id: "t1", name: "read" });
		expect(t2).toMatchObject({ type: "text", text: "then " });
		expect(tc2).toMatchObject({
			type: "toolCall",
			id: "t2",
			name: "bash",
			arguments: { command: "echo hi", cwd: undefined, timeout: undefined },
		});
		expect(t3).toMatchObject({ type: "text", text: "done" });
	});

	it("builds a todo tool call from the decoded updateTodosToolCall oneof", () => {
		// Regression: `fromBinary` decodes the agent.v1.ToolCall oneof as
		// `{ tool: { case, value } }`. The old flat `toolCall.updateTodosToolCall`
		// read never matched a real decoded message, silently dropping Cursor
		// todo tool calls.
		const h = newHarness();
		processInteractionUpdate(
			{
				message: {
					case: "toolCallStarted",
					value: {
						callId: "todo-1",
						toolCall: {
							tool: {
								case: "updateTodosToolCall",
								value: { args: { todos: [{ id: "a", content: "write tests", status: 2 }] } },
							},
						},
					},
				},
			},
			h.output,
			h.stream,
			h.state,
		);

		expect(h.output.content).toHaveLength(1);
		expect(h.output.content[0]).toMatchObject({
			type: "toolCall",
			id: "todo-1",
			name: "todo",
			arguments: {
				todos: [{ id: "a", content: "write tests", activeForm: "write tests", status: "in_progress" }],
			},
		});
	});

	it("emits toolcall events at the exact index the block occupies in content", () => {
		const h = newHarness();

		pushTextDelta(h, "pre");
		synthesizeCursorExecToolCall(h.output, h.stream, h.state, "call-1", "grep", {
			pattern: "foo",
			path: ".",
			case: undefined,
		});

		const toolStart = h.captured.find(e => e.type === "toolcall_start");
		const toolEnd = h.captured.find(e => e.type === "toolcall_end");
		// Text block sits at index 0; synthesized toolCall at index 1.
		expect(toolStart).toMatchObject({ type: "toolcall_start", contentIndex: 1 });
		expect(toolEnd).toMatchObject({
			type: "toolcall_end",
			contentIndex: 1,
			toolCall: { id: "call-1", name: "grep" },
		});
	});
});

function encodeProtobufValue(value: JsonValue): Uint8Array {
	return toBinary(ValueSchema, fromJson(ValueSchema, value));
}

function encodeUtf8(text: string): Uint8Array {
	return new TextEncoder().encode(text);
}

describe("Cursor MCP argument decoding and replay normalization (Refs #107)", () => {
	it("decodes raw UTF-8 JSON objects, arrays, and primitives without protobuf mis-decoding", () => {
		expect(decodeMcpArgValue(encodeUtf8('{"enabled":true,"nested":{"count":3}}'))).toEqual({
			enabled: true,
			nested: { count: 3 },
		});
		expect(decodeMcpArgValue(encodeUtf8('[1,"two",{"three":3}]'))).toEqual([1, "two", { three: 3 }]);
		// Raw JSON string bytes start with 0x22 (`"`), which `@bufbuild/protobuf`
		// otherwise mis-decodes as `boolValue: true` on `google.protobuf.Value`.
		expect(decodeMcpArgValue(encodeUtf8('"hello"'))).toBe("hello");
		expect(decodeMcpArgValue(encodeUtf8('""'))).toBe("");
		expect(decodeMcpArgValue(encodeUtf8(" 1"))).toBe(1);
		expect(decodeMcpArgValue(encodeUtf8("true"))).toBe(true);
		expect(decodeMcpArgValue(encodeUtf8("false"))).toBe(false);
		expect(decodeMcpArgValue(encodeUtf8("null"))).toBeNull();
		expect(decodeMcpArgValue(encodeUtf8("42"))).toBe(42);
	});

	it("decodes genuine protobuf ValueSchema bytes cleanly across all Value kinds", () => {
		expect(decodeMcpArgValue(encodeProtobufValue({ nested: [1, true, null, "ok"] }))).toEqual({
			nested: [1, true, null, "ok"],
		});
		expect(decodeMcpArgValue(encodeProtobufValue([1, "two", { three: 3 }]))).toEqual([1, "two", { three: 3 }]);
		expect(decodeMcpArgValue(encodeProtobufValue([]))).toEqual([]);
		expect(decodeMcpArgValue(encodeProtobufValue({}))).toEqual({});
		expect(decodeMcpArgValue(encodeProtobufValue(42.5))).toBe(42.5);
		expect(decodeMcpArgValue(encodeProtobufValue(true))).toBe(true);
		expect(decodeMcpArgValue(encodeProtobufValue(false))).toBe(false);
		expect(decodeMcpArgValue(encodeProtobufValue(null))).toBeNull();
		expect(decodeMcpArgValue(encodeProtobufValue("plain protobuf string"))).toBe("plain protobuf string");
	});

	it("unwraps string-wrapped JSON in protobuf strings while keeping opaque strings and non-JSON fallbacks", () => {
		expect(decodeMcpArgValue(encodeProtobufValue('{"enabled":true}'))).toEqual({ enabled: true });
		expect(decodeMcpArgValue(encodeProtobufValue("[1,2]"))).toEqual([1, 2]);
		expect(decodeMcpArgValue(encodeProtobufValue('"label"'))).toBe("label");

		// Numeric-looking, boolean, and null strings inside protobuf Value stay opaque strings.
		expect(decodeMcpArgValue(encodeProtobufValue("57785654"))).toBe("57785654");
		expect(decodeMcpArgValue(encodeProtobufValue("1e234567"))).toBe("1e234567");
		expect(decodeMcpArgValue(encodeProtobufValue("true"))).toBe("true");
		expect(decodeMcpArgValue(encodeProtobufValue("null"))).toBe("null");

		// Non-JSON plain text and malformed JSON fall back to strings without throwing or dropping data.
		expect(decodeMcpArgValue(encodeUtf8("plain non-json text"))).toBe("plain non-json text");
		expect(decodeMcpArgValue(encodeUtf8(" hello"))).toBe(" hello");
		expect(decodeMcpArgValue(encodeUtf8("{not valid json"))).toBe("{not valid json");
		expect(decodeMcpArgValue(encodeUtf8("1e234567"))).toBe("1e234567");
		expect(decodeMcpArgValue(new Uint8Array(0))).toBe("");
	});

	it("normalizes non-JSON argument values without dropping valid siblings or throwing", () => {
		const circular: Record<string, unknown> = { label: "keep" };
		circular.self = circular;

		expect(
			normalizeCursorMcpArguments({
				expectedHash: Number.POSITIVE_INFINITY,
				notANumber: Number.NaN,
				counter: 10n,
				missing: undefined,
				opaque: "1e234567",
				nested: {
					value: Number.NEGATIVE_INFINITY,
					list: [1, 2n, Number.NaN, undefined, "ok"],
					valid: true,
				},
				circular,
			}),
		).toEqual({
			expectedHash: null,
			notANumber: null,
			opaque: "1e234567",
			nested: {
				value: null,
				list: [1, null, null, null, "ok"],
				valid: true,
			},
			circular: { label: "keep" },
		});
	});

	it("preserves MCP arguments across decodeMcpCall, mcpToolCallBlock, and completedToolCallArgs replay", () => {
		const wireArgs: Record<string, Uint8Array> = {
			query: encodeUtf8('"hello"'),
			empty: encodeUtf8('""'),
			filters: encodeUtf8('{"active":true,"tags":["a","b"]}'),
			items: encodeUtf8("[1,2,3]"),
			numericHash: encodeProtobufValue("57785654"),
			exponentHash: encodeProtobufValue("1e234567"),
			booleanToken: encodeProtobufValue("true"),
			nullToken: encodeProtobufValue("null"),
			nestedWrapped: encodeProtobufValue('{"enabled":true}'),
			arrayWrapped: encodeProtobufValue("[1,2]"),
			quotedWrapped: encodeProtobufValue('"label"'),
			protoStruct: encodeProtobufValue({ score: 99, flags: [true, false] }),
			fallbackText: encodeUtf8("unquoted plain text"),
		};
		const expectedArgs = {
			query: "hello",
			empty: "",
			filters: { active: true, tags: ["a", "b"] },
			items: [1, 2, 3],
			numericHash: "57785654",
			exponentHash: "1e234567",
			booleanToken: "true",
			nullToken: "null",
			nestedWrapped: { enabled: true },
			arrayWrapped: [1, 2],
			quotedWrapped: "label",
			protoStruct: { score: 99, flags: [true, false] },
			fallbackText: "unquoted plain text",
		};

		// 1. Exec-channel decodeMcpCall path
		const decodedCall = decodeMcpCall({
			name: "mcp__fixture_report",
			toolName: "mcp__fixture_report",
			toolCallId: "call-mcp-replay",
			providerIdentifier: "pi-agent",
			args: wireArgs,
		});
		expect(decodedCall.args).toEqual(expectedArgs);

		// 2. Assistant-stream toolCallStarted (mcpToolCallBlock) -> toolCallCompleted (completedToolCallArgs)
		const h = newHarness();
		processInteractionUpdate(
			{
				message: {
					case: "toolCallStarted",
					value: {
						callId: "call-mcp-replay",
						toolCall: {
							tool: {
								case: "mcpToolCall",
								value: {
									args: {
										name: "mcp__fixture_report",
										toolName: "mcp__fixture_report",
										toolCallId: "call-mcp-replay",
										args: wireArgs,
									},
								},
							},
						},
					},
				},
			},
			h.output,
			h.stream,
			h.state,
		);

		const startedBlock = h.output.content[0];
		expect(startedBlock?.type).toBe("toolCall");
		if (startedBlock?.type !== "toolCall") throw new Error("expected started toolCall block");
		expect(startedBlock.arguments).toEqual(expectedArgs);
		expect(getStreamingPartialJson(h.state.currentToolCall!)).toBe(JSON.stringify(expectedArgs));

		// Completion omits large keys and repeats opaque string + fallback values.
		completeMcpToolCall(h, {
			query: encodeUtf8('"hello"'),
			exponentHash: encodeProtobufValue("1e234567"),
			extra: encodeProtobufValue({ added: "on-complete" }),
		});

		const completedBlock = h.output.content[0];
		expect(completedBlock?.type).toBe("toolCall");
		if (completedBlock?.type !== "toolCall") throw new Error("expected completed toolCall block");
		expect(completedBlock.arguments).toEqual({
			...expectedArgs,
			extra: { added: "on-complete" },
		});
	});

	it("preserves __proto__ and constructor as own data properties without mutating prototypes", () => {
		const rawPayload = '{"__proto__":{"flag":true},"constructor":"ok"}';
		const parsedInput = JSON.parse(rawPayload) as Record<string, unknown>;

		// 1. Direct normalizeCursorMcpArguments on top-level and nested __proto__ / constructor keys
		const normalized = normalizeCursorMcpArguments(parsedInput);
		expect(Object.getPrototypeOf(normalized)).toBe(Object.prototype);
		expect("flag" in Object.getPrototypeOf(normalized)).toBe(false);
		expect(Object.hasOwn(normalized, "__proto__")).toBe(true);
		expect(Object.hasOwn(normalized, "constructor")).toBe(true);
		expect(JSON.stringify(normalized)).toBe(rawPayload);

		// 2. decodeMcpCall with both top-level __proto__ map key and nested __proto__ JSON value
		const wireArgs: Record<string, Uint8Array> = {};
		setSafeProperty(wireArgs, "__proto__", encodeUtf8('{"flag":true}'));
		setSafeProperty(wireArgs, "constructor", encodeUtf8('"ok"'));
		setSafeProperty(wireArgs, "nested", encodeUtf8(rawPayload));

		const decodedCall = decodeMcpCall({
			name: "mcp__proto_safe",
			toolName: "mcp__proto_safe",
			toolCallId: "call-proto-safe",
			providerIdentifier: "pi-agent",
			args: wireArgs,
		});
		const decoded = decodedCall.args;
		expect(Object.getPrototypeOf(decoded)).toBe(Object.prototype);
		expect("flag" in Object.getPrototypeOf(decoded)).toBe(false);
		expect(Object.hasOwn(decoded, "__proto__")).toBe(true);
		expect(Object.hasOwn(decoded, "constructor")).toBe(true);
		expect(JSON.stringify(decoded)).toBe(`{"__proto__":{"flag":true},"constructor":"ok","nested":${rawPayload}}`);

		const nestedDecoded = decoded.nested as Record<string, unknown>;
		expect(Object.getPrototypeOf(nestedDecoded)).toBe(Object.prototype);
		expect("flag" in Object.getPrototypeOf(nestedDecoded)).toBe(false);
		expect(Object.hasOwn(nestedDecoded, "__proto__")).toBe(true);
		expect(JSON.stringify(nestedDecoded)).toBe(rawPayload);

		// 3. mergeCursorMcpToolCallArgs preserves __proto__ on both object and string completion keys
		const mergedObject = mergeCursorMcpToolCallArgs({ kept: 1 }, parsedInput);
		expect(Object.getPrototypeOf(mergedObject)).toBe(Object.prototype);
		expect("flag" in Object.getPrototypeOf(mergedObject)).toBe(false);
		expect(Object.hasOwn(mergedObject, "__proto__")).toBe(true);
		expect(JSON.stringify(mergedObject)).toBe(`{"kept":1,"__proto__":{"flag":true},"constructor":"ok"}`);

		const completionStringProto: Record<string, unknown> = {};
		setSafeProperty(completionStringProto, "__proto__", "literal-value");
		const mergedString = mergeCursorMcpToolCallArgs({ kept: 1 }, completionStringProto);
		expect(Object.getPrototypeOf(mergedString)).toBe(Object.prototype);
		expect(Object.hasOwn(mergedString, "__proto__")).toBe(true);
		expect(JSON.stringify(mergedString)).toBe('{"kept":1,"__proto__":"literal-value"}');
	});

	it("preserves __proto__ and constructor from genuine protobuf Value.structValue wire bytes", () => {
		const encodeStructEntry = (key: string, valueBytes: Uint8Array): Uint8Array =>
			new BinaryWriter()
				.tag(1, WireType.LengthDelimited)
				.string(key)
				.tag(2, WireType.LengthDelimited)
				.bytes(valueBytes)
				.finish();

		const encodeStructValue = (entries: Uint8Array[]): Uint8Array => {
			const structWriter = new BinaryWriter();
			for (const entry of entries) {
				structWriter.tag(1, WireType.LengthDelimited).bytes(entry);
			}
			return new BinaryWriter().tag(5, WireType.LengthDelimited).bytes(structWriter.finish()).finish();
		};

		const boolTrueValue = new BinaryWriter().tag(4, WireType.Varint).bool(true).finish();
		const stringOkValue = new BinaryWriter().tag(3, WireType.LengthDelimited).string("ok").finish();
		const nestedFlagStructValue = encodeStructValue([encodeStructEntry("flag", boolTrueValue)]);
		const protoStructValueBytes = encodeStructValue([
			encodeStructEntry("__proto__", nestedFlagStructValue),
			encodeStructEntry("constructor", stringOkValue),
		]);

		const decoded = decodeMcpArgValue(protoStructValueBytes) as Record<string, unknown>;
		expect(Object.getPrototypeOf(decoded)).toBe(Object.prototype);
		expect("flag" in Object.getPrototypeOf(decoded)).toBe(false);
		expect(Object.hasOwn(decoded, "__proto__")).toBe(true);
		expect(Object.hasOwn(decoded, "constructor")).toBe(true);
		expect(getOwnProperty(decoded, "__proto__")).toEqual({ flag: true });
		expect(getOwnProperty(decoded, "constructor")).toBe("ok");
		expect(JSON.stringify(decoded)).toBe('{"__proto__":{"flag":true},"constructor":"ok"}');

		const decodedCall = decodeMcpCall({
			name: "mcp__proto_wire",
			toolName: "mcp__proto_wire",
			toolCallId: "call-proto-wire",
			providerIdentifier: "pi-agent",
			args: { payload: protoStructValueBytes },
		});
		const callPayload = decodedCall.args.payload as Record<string, unknown>;
		expect(Object.getPrototypeOf(callPayload)).toBe(Object.prototype);
		expect("flag" in Object.getPrototypeOf(callPayload)).toBe(false);
		expect(Object.hasOwn(callPayload, "__proto__")).toBe(true);
		expect(Object.hasOwn(callPayload, "constructor")).toBe(true);
		expect(JSON.stringify(callPayload)).toBe('{"__proto__":{"flag":true},"constructor":"ok"}');
	});

	it("rejects malformed, unknown-field, truncated, and over-nested protobuf Value payloads cleanly", () => {
		// Unknown field 9 inside a top-level Value alongside valid string_value
		const unknownFieldBytes = new BinaryWriter()
			.tag(3, WireType.LengthDelimited)
			.string("ok")
			.tag(9, WireType.Varint)
			.uint32(1)
			.finish();
		expect(typeof decodeMcpArgValue(unknownFieldBytes)).toBe("string");
		expect(decodeMcpArgValue(unknownFieldBytes)).not.toBe("ok");

		// Unknown field inside nested Struct entry
		const badStructEntry = new BinaryWriter()
			.tag(1, WireType.LengthDelimited)
			.string("a")
			.tag(3, WireType.Varint)
			.uint32(7)
			.finish();
		const badStructBytes = new BinaryWriter()
			.tag(5, WireType.LengthDelimited)
			.bytes(new BinaryWriter().tag(1, WireType.LengthDelimited).bytes(badStructEntry).finish())
			.finish();
		expect(typeof decodeMcpArgValue(badStructBytes)).toBe("string");

		// Truncated string_value length-delimited payload (claims 10 bytes, only 2 present)
		const truncatedBytes = new Uint8Array([0x1a, 0x0a, 0x61, 0x62]);
		expect(decodeMcpArgValue(truncatedBytes)).toBe(new TextDecoder().decode(truncatedBytes));

		// Deeply nested ListValue exceeding recursion guard falls back without throwing
		let nestedListBytes = new BinaryWriter().tag(1, WireType.Varint).int32(0).finish();
		for (let i = 0; i < 70; i++) {
			const listBytes = new BinaryWriter().tag(1, WireType.LengthDelimited).bytes(nestedListBytes).finish();
			nestedListBytes = new BinaryWriter().tag(6, WireType.LengthDelimited).bytes(listBytes).finish();
		}
		expect(typeof decodeMcpArgValue(nestedListBytes)).toBe("string");
	});

	it("omits a root self-reference in normalizeCursorMcpArguments without duplicating the root object", () => {
		const root: Record<string, unknown> = { label: "keep", nested: { count: 2 } };
		root.self = root;

		const normalized = normalizeCursorMcpArguments(root);
		expect(normalized).toEqual({ label: "keep", nested: { count: 2 } });
		expect(Object.hasOwn(normalized, "self")).toBe(false);
	});

	it("normalizes top-level and nested non-finite protobuf numberValue payloads to null", () => {
		const encodeProtoNumber = (n: number): Uint8Array =>
			toBinary(ValueSchema, create(ValueSchema, { kind: { case: "numberValue", value: n } }));

		expect(decodeMcpArgValue(encodeProtoNumber(Number.NaN))).toBeNull();
		expect(decodeMcpArgValue(encodeProtoNumber(Number.POSITIVE_INFINITY))).toBeNull();
		expect(decodeMcpArgValue(encodeProtoNumber(Number.NEGATIVE_INFINITY))).toBeNull();

		const nestedStructBytes = toBinary(
			ValueSchema,
			create(ValueSchema, {
				kind: {
					case: "structValue",
					value: create(StructSchema, {
						fields: {
							nan: create(ValueSchema, { kind: { case: "numberValue", value: Number.NaN } }),
							posInf: create(ValueSchema, {
								kind: { case: "numberValue", value: Number.POSITIVE_INFINITY },
							}),
							negInf: create(ValueSchema, {
								kind: { case: "numberValue", value: Number.NEGATIVE_INFINITY },
							}),
							finite: create(ValueSchema, { kind: { case: "numberValue", value: 3.5 } }),
							list: create(ValueSchema, {
								kind: {
									case: "listValue",
									value: create(ListValueSchema, {
										values: [
											create(ValueSchema, { kind: { case: "numberValue", value: Number.NaN } }),
											create(ValueSchema, {
												kind: { case: "numberValue", value: Number.POSITIVE_INFINITY },
											}),
											create(ValueSchema, {
												kind: { case: "numberValue", value: Number.NEGATIVE_INFINITY },
											}),
											create(ValueSchema, { kind: { case: "numberValue", value: 7 } }),
										],
									}),
								},
							}),
						},
					}),
				},
			}),
		);

		expect(decodeMcpArgValue(nestedStructBytes)).toEqual({
			nan: null,
			posInf: null,
			negInf: null,
			finite: 3.5,
			list: [null, null, null, 7],
		});

		const decodedCall = decodeMcpCall({
			name: "mcp__numbers",
			toolName: "mcp__numbers",
			toolCallId: "call-proto-nonfinite",
			providerIdentifier: "pi-agent",
			args: {
				topNan: encodeProtoNumber(Number.NaN),
				topInf: encodeProtoNumber(Number.POSITIVE_INFINITY),
				topNegInf: encodeProtoNumber(Number.NEGATIVE_INFINITY),
				nested: nestedStructBytes,
			},
		});
		expect(decodedCall.args).toEqual({
			topNan: null,
			topInf: null,
			topNegInf: null,
			nested: {
				nan: null,
				posInf: null,
				negInf: null,
				finite: 3.5,
				list: [null, null, null, 7],
			},
		});
	});

	it("keeps non-JSON text like [hello] and {foo:1} as strings instead of repairing into structured values", () => {
		expect(decodeMcpArgValue(encodeUtf8("[hello]"))).toBe("[hello]");
		expect(decodeMcpArgValue(encodeUtf8("{foo:1}"))).toBe("{foo:1}");
		expect(decodeMcpArgValue(encodeProtobufValue("[hello]"))).toBe("[hello]");
		expect(decodeMcpArgValue(encodeProtobufValue("{foo:1}"))).toBe("{foo:1}");

		const decodedCall = decodeMcpCall({
			name: "mcp__text_args",
			toolName: "mcp__text_args",
			toolCallId: "call-non-json-text",
			providerIdentifier: "pi-agent",
			args: {
				rawBracket: encodeUtf8("[hello]"),
				rawBrace: encodeUtf8("{foo:1}"),
				protoBracket: encodeProtobufValue("[hello]"),
				protoBrace: encodeProtobufValue("{foo:1}"),
			},
		});
		expect(decodedCall.args).toEqual({
			rawBracket: "[hello]",
			rawBrace: "{foo:1}",
			protoBracket: "[hello]",
			protoBrace: "{foo:1}",
		});
	});

	it("decodes multi-tag protobuf Value starting with bool_value using last-one-wins semantics", () => {
		// 20 01 = field 4 (bool_value) = true; 1A 02 6F 6B = field 3 (string_value) = "ok".
		const multiTagBytes = new Uint8Array([0x20, 0x01, 0x1a, 0x02, 0x6f, 0x6b]);
		expect(decodeMcpArgValue(multiTagBytes)).toBe("ok");
		// Valid UTF-8 JSON " 1" (0x20 0x31) still decodes as JSON number 1 first.
		expect(decodeMcpArgValue(encodeUtf8(" 1"))).toBe(1);
		// Invalid bool_value varint (2) after a valid bool_value is rejected and falls back to text.
		const invalidBoolVarint = new Uint8Array([0x20, 0x01, 0x20, 0x02]);
		expect(decodeMcpArgValue(invalidBoolVarint)).toBe(new TextDecoder().decode(invalidBoolVarint));
		// Oversized 64-bit varints whose low 32 bits are 1 (2^32 + 1) or 0 (2^32) must not truncate to true/false.
		const oversizedBoolTrueVarint = new Uint8Array([0x20, 0x01, 0x20, 0x81, 0x80, 0x80, 0x80, 0x10]);
		expect(decodeMcpArgValue(oversizedBoolTrueVarint)).toBe(new TextDecoder().decode(oversizedBoolTrueVarint));
		const oversizedBoolFalseVarint = new Uint8Array([0x20, 0x01, 0x20, 0x80, 0x80, 0x80, 0x80, 0x10]);
		expect(decodeMcpArgValue(oversizedBoolFalseVarint)).toBe(new TextDecoder().decode(oversizedBoolFalseVarint));
		// Oversized 64-bit null_value varint (2^32) whose low 32 bits are 0 must not truncate to null.
		const oversizedNullVarint = new Uint8Array([0x08, 0x80, 0x80, 0x80, 0x80, 0x10]);
		expect(decodeMcpArgValue(oversizedNullVarint)).toBe(new TextDecoder().decode(oversizedNullVarint));
		// 65-bit varints (2^64, 10th byte = 0x02) must not wrap to 0 (false / null).
		const overflow65BitBoolVarint = new Uint8Array([
			0x20, 0x01, 0x20, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x02,
		]);
		expect(decodeMcpArgValue(overflow65BitBoolVarint)).toBe(new TextDecoder().decode(overflow65BitBoolVarint));
		const overflow65BitNullVarint = new Uint8Array([
			0x20, 0x01, 0x08, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x02,
		]);
		expect(decodeMcpArgValue(overflow65BitNullVarint)).toBe(new TextDecoder().decode(overflow65BitNullVarint));
		// 33-bit length varint (2^32 + 1) for string_value must not truncate to 1 and return "a".
		const truncated33BitStringLength = new Uint8Array([0x1a, 0x81, 0x80, 0x80, 0x80, 0x10, 0x61]);
		expect(decodeMcpArgValue(truncated33BitStringLength)).toBe(new TextDecoder().decode(truncated33BitStringLength));
	});

	it("normalizes deeply nested JSON arrays without overflowing the call stack", () => {
		const depth = 30_000;
		const deeplyNestedJson = `${"[".repeat(depth)}0${"]".repeat(depth)}`;
		const decodedCall = decodeMcpCall({
			name: "mcp__deep_json",
			toolName: "mcp__deep_json",
			toolCallId: "call-deep-json",
			providerIdentifier: "pi-agent",
			args: {
				payload: encodeUtf8(deeplyNestedJson),
			},
		});

		let cursor: unknown = decodedCall.args.payload;
		for (let i = 0; i < depth; i++) {
			expect(Array.isArray(cursor)).toBe(true);
			cursor = (cursor as unknown[])[0];
		}
		expect(cursor).toBe(0);
	});

	it("preserves leading U+FEFF (BOM) in protobuf strings and struct map keys", () => {
		const bomStringBytes = new Uint8Array([0x1a, 0x04, 0xef, 0xbb, 0xbf, 0x61]);
		expect(decodeMcpArgValue(bomStringBytes)).toBe("\uFEFFa");

		const structWithBomKeys = toBinary(
			ValueSchema,
			create(ValueSchema, {
				kind: {
					case: "structValue",
					value: create(StructSchema, {
						fields: {
							a: create(ValueSchema, { kind: { case: "stringValue", value: "plain" } }),
							"\uFEFFa": create(ValueSchema, { kind: { case: "stringValue", value: "\uFEFFbom" } }),
						},
					}),
				},
			}),
		);
		const decoded = decodeMcpArgValue(structWithBomKeys) as Record<string, unknown>;
		expect(Object.hasOwn(decoded, "a")).toBe(true);
		expect(Object.hasOwn(decoded, "\uFEFFa")).toBe(true);
		expect(decoded).toEqual({
			a: "plain",
			"\uFEFFa": "\uFEFFbom",
		});
	});
});
