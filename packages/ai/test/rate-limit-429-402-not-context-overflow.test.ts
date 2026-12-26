import { describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@veyyon/ai";
import { classifyMessage, Flag, is, isContextOverflow } from "@veyyon/ai/error";
import { emptyUsage } from "@veyyon/catalog/models";

function failure(
	errorMessage: string,
	fields: Pick<AssistantMessage, "errorStatus" | "errorId"> = {},
): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: emptyUsage(),
		stopReason: "error",
		errorMessage,
		timestamp: 0,
		...fields,
	};
}

describe("context overflow and HTTP status", () => {
	for (const code of [429, 402]) {
		const text = "Too many tokens per minute";
		for (const [source, message] of [
			["errorStatus", failure(text, { errorStatus: code })],
			["errorId", failure(text, { errorId: code })],
			["prose", failure(`${code} ${text}`)],
		] as const) {
			it(`ignores overflow wording for HTTP ${code} from ${source}`, () => {
				expect(isContextOverflow(message)).toBe(false);
				expect(is(classifyMessage({ ...message }), Flag.ContextOverflow)).toBe(false);
			});
		}
	}

	for (const code of [400, 413, undefined]) {
		it(`recognizes overflow wording with status ${code ?? "absent"}`, () => {
			const message = failure("Too many tokens", { errorStatus: code });
			expect(isContextOverflow(message)).toBe(true);
			expect(is(classifyMessage(message), Flag.ContextOverflow)).toBe(true);
		});
	}

	it("still detects measured input above the window on HTTP 429", () => {
		const message = failure("Too many tokens per minute", { errorStatus: 429 });
		message.usage.input = 101;
		expect(isContextOverflow(message, 100)).toBe(true);
	});
});
