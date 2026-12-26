import { describe, expect, it } from "bun:test";
import { sanitizeOpenAIResponsesHistoryItemsForReplay } from "@veyyon/ai/utils";

function replay(args: unknown): string {
	const call = { type: "function_call", call_id: "call_1", name: "read", arguments: args } as const;
	const output = { type: "function_call_output", call_id: "call_1", output: "ok" } as const;
	const items = sanitizeOpenAIResponsesHistoryItemsForReplay([{ ...call, id: "fc_1" }, output]);
	const first = items[0];
	if (first?.type !== "function_call") throw new Error("Missing replayed call");
	expect(items).toEqual([{ ...call, arguments: expect.any(String) }, output]);
	return first.arguments;
}

describe("OpenAI Responses function call replay", () => {
	it("keeps malformed and non-object JSON paired with its output and records the raw arguments", () => {
		for (const raw of ['{"a":', "invalid", "[]", "null", "true", "1", '"text"']) {
			expect(JSON.parse(replay(raw))).toEqual({ __parseError: expect.any(String), __rawJson: raw });
		}
	});

	it("records supplied non-string values as diagnostics", () => {
		for (const value of [null, {}, [], 1, false]) {
			expect(JSON.parse(replay(value))).toEqual({
				__parseError: expect.any(String),
				__rawJson: JSON.stringify(value),
			});
		}
	});

	it("keeps blank and absent arguments paired as empty objects", () => {
		for (const raw of ["", " ", undefined]) expect(replay(raw)).toBe("{}");
	});

	it("preserves JSON object strings byte for byte", () => {
		for (const raw of ["{}", '{"a":1}', ' { "a": 1 } ']) expect(replay(raw)).toBe(raw);
	});
});
