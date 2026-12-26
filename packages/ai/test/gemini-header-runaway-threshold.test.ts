import { describe, expect, test } from "bun:test";
import { GEMINI_HEADER_RUNAWAY_THRESHOLD, GeminiHeaderRunDetector } from "@veyyon/ai/utils/thinking-loop";

describe("Gemini reasoning header threshold", () => {
	test("allows 35 headers before interrupting reasoning", () => {
		expect(GEMINI_HEADER_RUNAWAY_THRESHOLD).toBe(36);
		const detector = new GeminiHeaderRunDetector();
		for (let i = 1; i <= 35; i++) {
			expect(detector.push(`## Hypothesis ${i}\n`)).toBe(false);
			if (i === 24) expect(detector.count).toBe(24);
		}
		expect(detector.count).toBe(35);
	});

	test("fires on header 36 only once per reasoning block", () => {
		const detector = new GeminiHeaderRunDetector();
		const headers = Array.from({ length: 35 }, (_, i) => `## Hypothesis ${i + 1}\n`).join("");
		for (let block = 0; block < 2; block++) {
			expect(detector.push(headers)).toBe(false);
			expect(detector.push("## Hypothesis 36\n")).toBe(true);
			expect(detector.push("## Hypothesis 37\n")).toBe(false);
			expect(detector.count).toBe(36);
			detector.reset();
			expect(detector.count).toBe(0);
		}
	});
});
