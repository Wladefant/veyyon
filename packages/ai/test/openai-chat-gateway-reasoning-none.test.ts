import { describe, expect, it } from "bun:test";
import { parseRequest } from "@veyyon/ai/providers/openai-chat-server";
import { Effort } from "@veyyon/catalog/effort";

describe("Chat Completions gateway reasoning effort", () => {
	const request = { model: "gpt-5", messages: [{ role: "user", content: "Hello" }] };

	it("disables reasoning for none without selecting an effort", () => {
		const { options } = parseRequest({ ...request, reasoning_effort: "none" });
		expect(options.disableReasoning).toBe(true);
		expect(options).not.toHaveProperty("reasoning");
	});

	it("preserves a requested effort", () => {
		const { options } = parseRequest({ ...request, reasoning_effort: "high" });
		expect(options.reasoning).toBe(Effort.High);
		expect(options).not.toHaveProperty("disableReasoning");
	});

	it("leaves reasoning defaults alone when effort is omitted", () => {
		const { options } = parseRequest(request);
		expect(options).not.toHaveProperty("reasoning");
		expect(options).not.toHaveProperty("disableReasoning");
	});

	it("rejects unknown efforts", () => {
		expect(() => parseRequest({ ...request, reasoning_effort: "invalid" })).toThrow(/reasoning_effort/);
	});
});
