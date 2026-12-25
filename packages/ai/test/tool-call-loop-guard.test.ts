import { describe, expect, test } from "bun:test";
import { emptyUsage } from "@veyyon/catalog/models";
import { INTENT_FIELD } from "@veyyon/wire";
import type { AssistantMessage } from "../src/types";
import { ToolCallLoopGuard } from "../src/utils/tool-call-loop-guard";

const zeroUsage = emptyUsage() satisfies AssistantMessage["usage"];

describe("ToolCallLoopGuard", () => {
	test("detects the fifth consecutive identical tool call", () => {
		const guard = new ToolCallLoopGuard({ threshold: 5, exemptTools: ["job", "irc"] });
		let detection = null;
		for (let index = 0; index < 5; index++) {
			const toolCallId = `call-${index}`;
			detection = guard.recordTurn({
				message: {
					role: "assistant",
					content: [
						{ type: "toolCall", id: toolCallId, name: "bash", arguments: { command: "pytest -q", timeout: 120 } },
					],
					api: "openai-responses",
					provider: "openai",
					model: "test-model",
					usage: zeroUsage,
					stopReason: "toolUse",
					timestamp: Date.now(),
				},
				toolResults: [
					{
						role: "toolResult",
						toolCallId,
						toolName: "bash",
						content: [{ type: "text", text: "1263 passed, 4 skipped" }],
						isError: false,
						timestamp: Date.now(),
					},
				],
			});
		}

		expect(detection).toEqual({
			kind: "repeated_tool_call",
			toolName: "bash",
			count: 5,
			resultSummary: "1263 passed, 4 skipped",
			argumentsSummary: '{"command":"pytest -q","timeout":120}',
		});
	});

	test("canonicalizes argument key order and ignores harness intent fields", () => {
		const guard = new ToolCallLoopGuard({ threshold: 2, exemptTools: [] });
		expect(
			guard.recordTurn({
				message: {
					role: "assistant",
					content: [
						{ type: "toolCall", id: "first", name: "read", arguments: { path: "a.ts", [INTENT_FIELD]: "first" } },
					],
					api: "openai-responses",
					provider: "openai",
					model: "test-model",
					usage: zeroUsage,
					stopReason: "toolUse",
					timestamp: Date.now(),
				},
				toolResults: [
					{
						role: "toolResult",
						toolCallId: "first",
						toolName: "read",
						content: [{ type: "text", text: "1263 passed, 4 skipped" }],
						isError: false,
						timestamp: Date.now(),
					},
				],
			}),
		).toBeNull();
		expect(
			guard.recordTurn({
				message: {
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "second",
							name: "read",
							arguments: { [INTENT_FIELD]: "second", path: "a.ts" },
						},
					],
					api: "openai-responses",
					provider: "openai",
					model: "test-model",
					usage: zeroUsage,
					stopReason: "toolUse",
					timestamp: Date.now(),
				},
				toolResults: [
					{
						role: "toolResult",
						toolCallId: "second",
						toolName: "read",
						content: [{ type: "text", text: "1263 passed, 4 skipped" }],
						isError: false,
						timestamp: Date.now(),
					},
				],
			}),
		).toMatchObject({ toolName: "read", count: 2 });
	});

	test("resets the consecutive count on a different call", () => {
		const guard = new ToolCallLoopGuard({ threshold: 3, exemptTools: [] });
		expect(
			guard.recordTurn({
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "first", name: "bash", arguments: { command: "pytest -q" } }],
					api: "openai-responses",
					provider: "openai",
					model: "test-model",
					usage: zeroUsage,
					stopReason: "toolUse",
					timestamp: Date.now(),
				},
				toolResults: [
					{
						role: "toolResult",
						toolCallId: "first",
						toolName: "bash",
						content: [{ type: "text", text: "1263 passed, 4 skipped" }],
						isError: false,
						timestamp: Date.now(),
					},
				],
			}),
		).toBeNull();
		expect(
			guard.recordTurn({
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "second", name: "read", arguments: { path: "src/index.ts" } }],
					api: "openai-responses",
					provider: "openai",
					model: "test-model",
					usage: zeroUsage,
					stopReason: "toolUse",
					timestamp: Date.now(),
				},
				toolResults: [
					{
						role: "toolResult",
						toolCallId: "second",
						toolName: "read",
						content: [{ type: "text", text: "1263 passed, 4 skipped" }],
						isError: false,
						timestamp: Date.now(),
					},
				],
			}),
		).toBeNull();
		expect(
			guard.recordTurn({
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "third", name: "bash", arguments: { command: "pytest -q" } }],
					api: "openai-responses",
					provider: "openai",
					model: "test-model",
					usage: zeroUsage,
					stopReason: "toolUse",
					timestamp: Date.now(),
				},
				toolResults: [
					{
						role: "toolResult",
						toolCallId: "third",
						toolName: "bash",
						content: [{ type: "text", text: "1263 passed, 4 skipped" }],
						isError: false,
						timestamp: Date.now(),
					},
				],
			}),
		).toBeNull();
	});

	// A model-supplied `__proto__` argument key used to be dropped by the
	// canonicalizer's bare `output[key] = value`, so every distinct `__proto__`
	// argument set collapsed to the same empty canonical form and hash. That is
	// two bugs at once: unrelated calls collide (false loop detection) and the
	// argument summary loses the key. These pin the prototype-safe canonicalization.
	// Build args with a REAL own, enumerable `__proto__` data property, exactly as
	// the dialect parsers now produce (via setSafeProperty). An object LITERAL
	// `{ __proto__: v }` would instead use the prototype-setter syntax and create no
	// such own key, so it cannot stand in for parsed model output here.
	function argsWithProto(value: unknown): Record<string, unknown> {
		const args: Record<string, unknown> = {};
		Object.defineProperty(args, "__proto__", { value, writable: true, enumerable: true, configurable: true });
		return args;
	}

	function turn(id: string, args: Record<string, unknown>) {
		return {
			message: {
				role: "assistant" as const,
				content: [{ type: "toolCall" as const, id, name: "read", arguments: args }],
				api: "openai-responses",
				provider: "openai",
				model: "test-model",
				usage: zeroUsage,
				stopReason: "toolUse" as const,
				timestamp: Date.now(),
			},
			toolResults: [
				{
					role: "toolResult" as const,
					toolCallId: id,
					toolName: "read",
					content: [{ type: "text" as const, text: "done" }],
					isError: false,
					timestamp: Date.now(),
				},
			],
		};
	}

	test("does not collide two distinct __proto__ argument sets into a false repeat", () => {
		const guard = new ToolCallLoopGuard({ threshold: 2, exemptTools: [] });
		// Both calls carry ONLY a `__proto__` key with different values. Pre-fix both
		// canonicalized to `{}` and the second would falsely trip the threshold.
		expect(guard.recordTurn(turn("a", argsWithProto("x")))).toBeNull();
		expect(guard.recordTurn(turn("b", argsWithProto("y")))).toBeNull();
		// A __proto__-only call must also not collide with a genuinely empty-args call.
		expect(guard.recordTurn(turn("c", {}))).toBeNull();
	});

	test("detects a real __proto__-keyed repeat and keeps the key in the argument summary", () => {
		const guard = new ToolCallLoopGuard({ threshold: 2, exemptTools: [] });
		expect(guard.recordTurn(turn("a", argsWithProto("x")))).toBeNull();
		const detection = guard.recordTurn(turn("b", argsWithProto("x")));
		// Pre-fix the summary would be "{}" because the key was dropped.
		expect(detection).toMatchObject({
			toolName: "read",
			count: 2,
			argumentsSummary: '{"__proto__":"x"}',
		});
	});

	test("ignores exempt polling tools", () => {
		const guard = new ToolCallLoopGuard({ threshold: 2, exemptTools: ["job"] });
		expect(
			guard.recordTurn({
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "first", name: "job", arguments: { poll: ["abc"] } }],
					api: "openai-responses",
					provider: "openai",
					model: "test-model",
					usage: zeroUsage,
					stopReason: "toolUse",
					timestamp: Date.now(),
				},
				toolResults: [
					{
						role: "toolResult",
						toolCallId: "first",
						toolName: "job",
						content: [{ type: "text", text: "1263 passed, 4 skipped" }],
						isError: false,
						timestamp: Date.now(),
					},
				],
			}),
		).toBeNull();
		expect(
			guard.recordTurn({
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "second", name: "job", arguments: { poll: ["abc"] } }],
					api: "openai-responses",
					provider: "openai",
					model: "test-model",
					usage: zeroUsage,
					stopReason: "toolUse",
					timestamp: Date.now(),
				},
				toolResults: [
					{
						role: "toolResult",
						toolCallId: "second",
						toolName: "job",
						content: [{ type: "text", text: "1263 passed, 4 skipped" }],
						isError: false,
						timestamp: Date.now(),
					},
				],
			}),
		).toBeNull();
	});

	test("detects exact repeat of identical ranged read via generic argument hash detector", () => {
		const guard = new ToolCallLoopGuard({ threshold: 2, exemptTools: [] });

		// 1. Initial ranged read of lines 50-200
		expect(
			guard.recordTurn({
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "r1", name: "read", arguments: { path: "src/foo.ts:50-200" } }],
					api: "openai-responses",
					provider: "openai",
					model: "test-model",
					usage: zeroUsage,
					stopReason: "toolUse",
					timestamp: Date.now(),
				},
				toolResults: [
					{
						role: "toolResult",
						toolCallId: "r1",
						toolName: "read",
						content: [{ type: "text", text: "[src/foo.ts#1A2B]\n50: line 50\n200: line 200\n" }],
						isError: false,
						timestamp: Date.now(),
					},
				],
			}),
		).toBeNull();

		// 2. Exact same ranged read in the next turn -> caught by generic argument hash detector
		const detection = guard.recordTurn({
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "r2", name: "read", arguments: { path: "src/foo.ts:50-200" } }],
				api: "openai-responses",
				provider: "openai",
				model: "test-model",
				usage: zeroUsage,
				stopReason: "toolUse",
				timestamp: Date.now(),
			},
			toolResults: [
				{
					role: "toolResult",
					toolCallId: "r2",
					toolName: "read",
					content: [{ type: "text", text: "[src/foo.ts#1A2B]\n50: line 50\n200: line 200\n" }],
					isError: false,
					timestamp: Date.now(),
				},
			],
		});

		expect(detection).not.toBeNull();
		expect(detection).toEqual({
			kind: "repeated_tool_call",
			toolName: "read",
			count: 2,
			resultSummary: "[src/foo.ts#1A2B] 50: line 50 200: line 200",
			argumentsSummary: '{"path":"src/foo.ts:50-200"}',
		});
	});

	function batchTurn(
		calls: ReadonlyArray<{ id: string; name: string; arguments: Record<string, unknown>; resultText?: string }>,
	) {
		return {
			message: {
				role: "assistant" as const,
				content: calls.map(call => ({
					type: "toolCall" as const,
					id: call.id,
					name: call.name,
					arguments: call.arguments,
				})),
				api: "openai-responses",
				provider: "openai",
				model: "test-model",
				usage: zeroUsage,
				stopReason: "toolUse" as const,
				timestamp: Date.now(),
			},
			toolResults: calls.map(call => ({
				role: "toolResult" as const,
				toolCallId: call.id,
				toolName: call.name,
				content: [{ type: "text" as const, text: call.resultText ?? "ok" }],
				isError: false,
				timestamp: Date.now(),
			})),
		};
	}

	test("detects consecutive identical multi-call batches at the threshold", () => {
		const guard = new ToolCallLoopGuard({ threshold: 3, exemptTools: [] });
		const makeBatch = (step: number) =>
			batchTurn([
				{ id: `b-${step}-1`, name: "bash", arguments: { command: "echo a" }, resultText: "a" },
				{ id: `b-${step}-2`, name: "read", arguments: { path: "a.ts" }, resultText: "file" },
			]);

		expect(guard.recordTurn(makeBatch(1))).toBeNull();
		expect(guard.recordTurn(makeBatch(2))).toBeNull();
		expect(guard.recordTurn(makeBatch(3))).toEqual({
			kind: "repeated_tool_call",
			toolName: "bash",
			count: 3,
			resultSummary: "a",
			argumentsSummary: '{"command":"echo a"}',
		});
		expect(guard.recordTurn(makeBatch(4))).toBeNull();
	});

	test("resets multi-call count on a turn with no tool calls", () => {
		const guard = new ToolCallLoopGuard({ threshold: 2, exemptTools: [] });
		const makeBatch = (step: number) =>
			batchTurn([
				{ id: `b-${step}-1`, name: "bash", arguments: { command: "echo a" } },
				{ id: `b-${step}-2`, name: "read", arguments: { path: "a.ts" } },
			]);

		expect(guard.recordTurn(makeBatch(1))).toBeNull();
		expect(
			guard.recordTurn({
				message: {
					role: "assistant",
					content: [{ type: "text", text: "making progress" }],
					api: "openai-responses",
					provider: "openai",
					model: "test-model",
					usage: zeroUsage,
					stopReason: "stop",
					timestamp: Date.now(),
				},
				toolResults: [],
			}),
		).toBeNull();
		expect(guard.recordTurn(makeBatch(2))).toBeNull();
	});

	test("resets when every call in a multi-call batch is exempt", () => {
		const guard = new ToolCallLoopGuard({ threshold: 2, exemptTools: ["read"] });
		const makeMixed = (step: number) =>
			batchTurn([
				{ id: `m-${step}-1`, name: "read", arguments: { path: "a.ts" } },
				{ id: `m-${step}-2`, name: "bash", arguments: { command: "echo a" } },
			]);

		expect(guard.recordTurn(makeMixed(1))).toBeNull();
		expect(
			guard.recordTurn(
				batchTurn([
					{ id: "e-1", name: "read", arguments: { path: "x.ts" } },
					{ id: "e-2", name: "read", arguments: { path: "y.ts" } },
				]),
			),
		).toBeNull();
		expect(guard.recordTurn(makeMixed(2))).toBeNull();
	});

	test("counts a mixed batch and reports the first non-exempt call", () => {
		const guard = new ToolCallLoopGuard({ threshold: 2, exemptTools: ["read"] });
		const makeMixed = (step: number) =>
			batchTurn([
				{ id: `m-${step}-1`, name: "read", arguments: { path: "a.ts" }, resultText: "ignored" },
				{ id: `m-${step}-2`, name: "bash", arguments: { command: "echo a" }, resultText: "bash-out" },
			]);

		expect(guard.recordTurn(makeMixed(1))).toBeNull();
		expect(guard.recordTurn(makeMixed(2))).toEqual({
			kind: "repeated_tool_call",
			toolName: "bash",
			count: 2,
			resultSummary: "bash-out",
			argumentsSummary: '{"command":"echo a"}',
		});
	});

	test("does not trigger on alternating or reordered multi-call batches", () => {
		const guard = new ToolCallLoopGuard({ threshold: 2, exemptTools: [] });
		const batchAB = (step: number) =>
			batchTurn([
				{ id: `ab-${step}-1`, name: "bash", arguments: { command: "echo a" } },
				{ id: `ab-${step}-2`, name: "read", arguments: { path: "a.ts" } },
			]);
		const batchBA = (step: number) =>
			batchTurn([
				{ id: `ba-${step}-1`, name: "read", arguments: { path: "a.ts" } },
				{ id: `ba-${step}-2`, name: "bash", arguments: { command: "echo a" } },
			]);
		const batchSingle = (step: number) =>
			batchTurn([{ id: `s-${step}-1`, name: "bash", arguments: { command: "echo b" } }]);

		expect(guard.recordTurn(batchAB(1))).toBeNull();
		expect(guard.recordTurn(batchSingle(1))).toBeNull();
		expect(guard.recordTurn(batchAB(2))).toBeNull();
		expect(guard.recordTurn(batchBA(1))).toBeNull();
	});

	test("canonicalizes argument key order and ignores intent fields across a multi-call batch", () => {
		const guard = new ToolCallLoopGuard({ threshold: 2, exemptTools: [] });
		expect(
			guard.recordTurn(
				batchTurn([
					{ id: "c-1-1", name: "write", arguments: { path: "x.ts", content: "hi", [INTENT_FIELD]: "first" } },
					{ id: "c-1-2", name: "bash", arguments: { command: "echo 1", timeout: 10 } },
				]),
			),
		).toBeNull();
		expect(
			guard.recordTurn(
				batchTurn([
					{ id: "c-2-1", name: "write", arguments: { [INTENT_FIELD]: "second", content: "hi", path: "x.ts" } },
					{ id: "c-2-2", name: "bash", arguments: { timeout: 10, command: "echo 1" } },
				]),
			),
		).toMatchObject({
			kind: "repeated_tool_call",
			toolName: "write",
			count: 2,
			argumentsSummary: '{"content":"hi","path":"x.ts"}',
		});
	});
});
