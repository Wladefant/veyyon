import { describe, expect, it } from "bun:test";
import { agentLoop } from "@veyyon/agent-core/agent-loop";
import type { AgentTool } from "@veyyon/agent-core/types";
import { createMockModel } from "@veyyon/ai/providers/mock";
import { type } from "arktype";
import { createUserMessage, identityConverter } from "./helpers";

async function checkBatch(ids: string[], expected: string[]) {
	const parameters = type({ value: "string" });
	const executions: string[] = [];
	const tool: AgentTool<typeof parameters, { value: string }> = {
		name: "echo",
		label: "Echo",
		description: "Echo the input",
		parameters,
		concurrency: "shared",
		async execute(id, args) {
			executions.push(`${id}:${args.value}`);
			return { content: [{ type: "text", text: args.value }], details: args };
		},
	};
	const content = ids.map((id, index) => ({
		type: "toolCall" as const,
		name: tool.name,
		id,
		arguments: { value: String(index) },
	}));
	const mock = createMockModel({ responses: [{ content }, { content: ["Done"] }] });
	const stream = agentLoop(
		[createUserMessage("Echo each input")],
		{ systemPrompt: [""], messages: [], tools: [tool] },
		{ model: mock.model, convertToLlm: identityConverter },
		undefined,
		mock.stream,
	);
	const starts: string[] = [];
	const ends: string[] = [];
	const assistantIds: string[] = [];
	const results: string[] = [];
	for await (const event of stream) {
		if (event.type === "tool_execution_start") starts.push(event.toolCallId);
		if (event.type === "tool_execution_end") ends.push(event.toolCallId);
		if (event.type !== "message_end") continue;
		const message = event.message;
		if (message.role === "assistant") {
			for (const block of message.content) {
				if (block.type === "toolCall") assistantIds.push(block.id);
			}
		}
		if (message.role === "toolResult") {
			const first = message.content[0];
			if (first?.type === "text") results.push(`${message.toolCallId}:${first.text}`);
		}
	}
	const pairs = expected.map((id, index) => `${id}:${index}`).sort();
	expect(assistantIds).toEqual(expected);
	expect(starts.sort()).toEqual([...expected].sort());
	expect(ends.sort()).toEqual([...expected].sort());
	expect(executions.sort()).toEqual(pairs);
	expect(results.sort()).toEqual(pairs);
}

describe("parallel tool call IDs", () => {
	it("pairs duplicate calls with their own payloads", async () => {
		await checkBatch(["a", "a"], ["a", "a_dup1"]);
	});
	it("suffixes both composite segments within their individual budgets", async () => {
		await checkBatch(["call_a|fc_1", "call_a|fc_1"], ["call_a|fc_1", "call_a_dup1|fc_1_dup1"]);
		const id = `${"a".repeat(64)}|${"b".repeat(64)}`;
		await checkBatch([id, id], [id, `${"a".repeat(59)}_dup1|${"b".repeat(59)}_dup1`]);
	});
	it("mints deterministic IDs for empty and whitespace inputs", async () => {
		await checkBatch(["", "", "  ", "call_1"], ["call_2", "call_3", "call_4", "call_1"]);
	});
	it("skips generated and reserved suffixes", async () => {
		await checkBatch(["a", "a", "a", "a_dup1"], ["a", "a_dup2", "a_dup3", "a_dup1"]);
	});
	it("preserves unique IDs", async () => {
		await checkBatch(["x", "y|z"], ["x", "y|z"]);
	});
});
