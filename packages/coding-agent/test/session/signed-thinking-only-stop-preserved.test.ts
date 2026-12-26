import { describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@veyyon/ai";
import { isEmptyAssistantStop } from "../../src/session/agent-session-message-shapes";

function empty(content: AssistantMessage["content"], stopReason: "stop" | "toolUse" = "stop"): boolean {
	return isEmptyAssistantStop({ role: "assistant", content, stopReason, timestamp: 0 } as AssistantMessage);
}

describe("thinking-only assistant stops", () => {
	const signed = { type: "thinking", thinking: "", thinkingSignature: "signature" } as const;
	const redacted = { type: "redactedThinking", data: "opaque" } as const;

	it("preserves signed thinking even without visible reasoning", () => {
		expect(empty([signed])).toBe(false);
	});

	it("preserves redacted thinking with data", () => {
		expect(empty([redacted])).toBe(false);
	});

	it("retries unsigned thinking and blank provider state", () => {
		expect(empty([{ type: "thinking", thinking: "reasoning" }])).toBe(true);
		for (const blank of ["", " \t"]) {
			expect(empty([{ ...signed, thinking: "reasoning", thinkingSignature: blank }])).toBe(true);
			expect(empty([{ ...redacted, data: blank }])).toBe(true);
			expect(empty([{ type: "text", text: blank }])).toBe(true);
		}
	});

	it("requires a tool call for a toolUse stop", () => {
		expect(empty([signed], "toolUse")).toBe(true);
		expect(empty([redacted], "toolUse")).toBe(true);
		expect(empty([{ type: "text", text: "working" }], "toolUse")).toBe(true);
		expect(empty([signed, { type: "toolCall", id: "call", name: "read", arguments: {} }], "toolUse")).toBe(false);
	});
});
