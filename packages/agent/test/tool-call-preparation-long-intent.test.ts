import { describe, expect, it } from "bun:test";
import type { AgentTool } from "@veyyon/agent-core/types";
import { type } from "arktype";
import { prepareToolCall } from "../src/tool-call-preparation";

const parameters = type({ value: "string" });
const tool: AgentTool<typeof parameters> = {
	name: "echo",
	label: "Echo",
	description: "Echo tool",
	parameters,
	async execute(_id, params) {
		return { content: [{ type: "text", text: params.value }] };
	},
};
const call = { type: "toolCall" as const, id: "1", name: tool.name };

describe("prepareToolCall with long intent labels", () => {
	it.each([201, 1000])("keeps a %i-character intent out of execution arguments", length => {
		const intent = "x".repeat(length);
		const result = prepareToolCall(tool, { ...call, arguments: { value: "ok", i: intent } }, { intentTracing: true });
		expect(result.ok).toBe(true);
		expect(result.intent).toBe(intent);
		if (result.ok) expect(result.execution).toEqual({ value: "ok" });
	});

	it("extracts a long intent supplied by argument repair", () => {
		const intent = "x".repeat(201);
		const result = prepareToolCall(
			tool,
			{ ...call, arguments: { __parseError: "Unexpected token" } },
			{
				intentTracing: true,
				repairToolCallArguments: () => ({ status: "repaired", arguments: { value: "ok", i: intent }, hints: [] }),
			},
		);
		expect(result.ok).toBe(true);
		expect(result.intent).toBe(intent);
		if (result.ok) expect(result.execution).toEqual({ value: "ok" });
	});

	it("still rejects a missing required value", () => {
		const result = prepareToolCall(tool, { ...call, arguments: { i: "x".repeat(201) } }, { intentTracing: true });
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error).toContain("value");
	});
});
