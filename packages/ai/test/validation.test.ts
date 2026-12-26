import { describe, expect, it } from "bun:test";
import type { Tool } from "@veyyon/ai/types";
import { validateToolArguments } from "@veyyon/ai/utils/validation";

describe("optional placeholders in strict object unions", () => {
	const branch = { type: "object", required: ["kind"], additionalProperties: false };
	const tool = {
		name: "choose",
		description: "",
		parameters: {
			anyOf: [
				{ ...branch, properties: { kind: { const: "a" }, opt: { type: "string" } } },
				{ ...branch, properties: { kind: { const: "b" }, count: { type: "number" } } },
			],
		},
	} as Tool;

	it.each([
		{ kind: "a", opt: null },
		{ kind: "b", count: null },
	])("omits a declared null placeholder for $kind", args => {
		expect(validateToolArguments(tool, { type: "toolCall", id: "c", name: tool.name, arguments: args })).toEqual({
			kind: args.kind,
		});
	});

	it("rejects a placeholder declared only by the other branch", () => {
		const args = { kind: "a", count: null };
		expect(() =>
			validateToolArguments(tool, { type: "toolCall", id: "c", name: tool.name, arguments: args }),
		).toThrow(/count:/);
	});
});
