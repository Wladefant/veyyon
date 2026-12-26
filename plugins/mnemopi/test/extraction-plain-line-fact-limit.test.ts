import { describe, expect, it } from "bun:test";
import { parseExtractedFactCategories, parseFacts } from "@veyyon/mnemopi/core/extraction";

describe("extracted fact limits", () => {
	const facts = Array.from({ length: 25 }, (_, index) => `The user owns project ${index + 1}`);

	it("retains twenty plain-line facts in order", () => {
		const twenty = facts.slice(0, 20);
		expect(parseExtractedFactCategories(twenty.join("\n")).facts).toEqual(twenty);
	});

	it("keeps the first twenty of twenty-five plain-line facts", () => {
		const raw = facts.join("\n");
		expect(parseExtractedFactCategories(raw).facts).toEqual(facts.slice(0, 20));
		expect(parseFacts(raw)).toEqual(facts.slice(0, 5));
	});

	it("keeps five entries per structured category and five total in the flat list", () => {
		const raw = JSON.stringify({ facts, instructions: facts, preferences: facts, timelines: facts });
		const categories = parseExtractedFactCategories(raw);
		for (const key of ["facts", "instructions", "preferences", "timelines"] as const) {
			expect(categories[key]).toEqual(facts.slice(0, 5));
		}
		expect(parseFacts(raw)).toEqual(facts.slice(0, 5));
	});
});
