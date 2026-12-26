import { describe, expect, it } from "bun:test";
import { getOpenAIStreamFirstEventTimeoutMs } from "@veyyon/ai/utils/idle-iterator";

const openAIKey = "VEYYON_OPENAI_STREAM_FIRST_EVENT_TIMEOUT_MS";
const genericKey = "VEYYON_STREAM_FIRST_EVENT_TIMEOUT_MS";

function setEnv(key: string, value: string | undefined): void {
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
}

function firstEventTimeout(openAI: string | undefined, generic: string | undefined): number | undefined {
	const previousOpenAI = process.env[openAIKey];
	const previousGeneric = process.env[genericKey];
	try {
		setEnv(openAIKey, openAI);
		setEnv(genericKey, generic);
		return getOpenAIStreamFirstEventTimeoutMs(1500, 1000);
	} finally {
		setEnv(openAIKey, previousOpenAI);
		setEnv(genericKey, previousGeneric);
	}
}

describe("OpenAI first-event watchdog", () => {
	it("preserves zero from either override despite a positive idle budget", () => {
		expect(firstEventTimeout("0", "2000")).toBe(0);
		expect(firstEventTimeout(undefined, "0")).toBe(0);
	});

	it("applies the idle floor only to generic positive budgets", () => {
		expect(firstEventTimeout("42", "0")).toBe(42);
		expect(firstEventTimeout(undefined, "42")).toBe(1500);
		expect(firstEventTimeout(undefined, "2000")).toBe(2000);
	});

	it("uses the fallback for invalid input and treats negative budgets as disabled", () => {
		expect(firstEventTimeout("invalid", "2000")).toBe(1000);
		expect(firstEventTimeout(undefined, "invalid")).toBe(1500);
		expect(firstEventTimeout("-1", undefined)).toBe(0);
		expect(firstEventTimeout(undefined, "-1")).toBe(0);
	});
});
