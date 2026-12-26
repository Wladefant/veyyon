import { expect, it } from "bun:test";
import { agentLoop } from "@veyyon/agent-core/agent-loop";
import type { AgentTool } from "@veyyon/agent-core/types";
import { createMockModel } from "@veyyon/ai/providers/mock";
import { type } from "arktype";
import { createUserMessage, identityConverter } from "./helpers";

const parameters = type({});

async function checkCall(name: string, expected: string, stopReason: "toolUse" | "length", isError: boolean) {
	let executions = 0;
	let batchNames: string[] = [];
	const edit: AgentTool<typeof parameters> = {
		name: "edit",
		customWireName: "apply_patch",
		label: "Edit",
		description: "Edit a file",
		parameters,
		async execute() {
			executions++;
			return { content: [{ type: "text", text: "ok" }], details: {} };
		},
	};
	const mock = createMockModel({
		responses: [
			{ content: [{ type: "toolCall", id: "call", name, arguments: {} }], stopReason },
			{ content: ["done"] },
		],
	});
	const stream = agentLoop(
		[createUserMessage("edit")],
		{ systemPrompt: [""], messages: [], tools: [edit] },
		{
			model: mock.model,
			convertToLlm: identityConverter,
			getToolContext(context) {
				batchNames = context?.toolCalls.map(call => call.name) ?? [];
				return undefined;
			},
		},
		undefined,
		mock.stream,
	);
	const events: string[] = [];
	for await (const event of stream) {
		if (event.type === "tool_execution_start" || event.type === "tool_execution_end") {
			events.push(event.type);
			expect(event.toolName).toBe(expected);
			if (event.type === "tool_execution_end") expect(event.isError).toBe(isError);
		}
	}
	expect(events).toEqual(["tool_execution_start", "tool_execution_end"]);
	const messages = await stream.result();
	expect(messages.find(message => message.role === "toolResult")).toMatchObject({ toolName: expected, isError });
	const assistant = messages.find(message => message.role === "assistant");
	expect(assistant?.content.find(block => block.type === "toolCall")?.name).toBe(name);
	if (!isError) expect(batchNames).toEqual([expected]);
	expect(executions).toBe(isError ? 0 : 1);
}

it("records the canonical tool name while preserving the wire name for replay", async () => {
	await checkCall("apply_patch", "edit", "toolUse", false);
});

it("records the canonical name when truncation skips execution", async () => {
	await checkCall("apply_patch", "edit", "length", true);
});

it("keeps the original name for an unknown tool", async () => {
	await checkCall("unknown", "unknown", "toolUse", true);
});
