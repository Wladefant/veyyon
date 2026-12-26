import { describe, expect, it } from "bun:test";
import { sanitizeOpenAIResponsesHistoryItemsForReplay } from "@veyyon/ai/utils";

function call<T>(args: T) {
	return { type: "function_call", call_id: "call_1", name: "read", arguments: args } as const;
}

describe("OpenAI Responses function call replay", () => {
	it("drops truncated, invalid and non-object JSON", () => {
		for (const raw of ['{"a":', "invalid", " ", "[]", "null", "true", "1", '"text"']) {
			expect(sanitizeOpenAIResponsesHistoryItemsForReplay([call(raw)])).toEqual([]);
		}
	});

	it("drops missing and non-string arguments", () => {
		for (const value of [undefined, null, {}, [], 1, false]) {
			expect(sanitizeOpenAIResponsesHistoryItemsForReplay([call(value)])).toEqual([]);
		}
	});

	it("preserves JSON object strings byte for byte and strips provider ids", () => {
		for (const raw of ["{}", '{"a":1}', ' { "a": 1 } ']) {
			expect(sanitizeOpenAIResponsesHistoryItemsForReplay([{ ...call(raw), id: "fc_1" }])).toEqual([call(raw)]);
		}
	});

	it("keeps surrounding items in order", () => {
		const message = { type: "message", role: "user", content: "hello" } as const;
		const output = { type: "function_call_output", call_id: "call_1", output: "ok" } as const;
		const items = [message, { ...call("{"), call_id: "call_bad" }, call("{}"), output];
		expect(sanitizeOpenAIResponsesHistoryItemsForReplay(items)).toEqual([message, call("{}"), output]);
	});
});
