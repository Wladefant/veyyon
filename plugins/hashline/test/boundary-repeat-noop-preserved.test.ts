import { describe, expect, it } from "bun:test";
import { applyEdits, parsePatch } from "@veyyon/hashline";

function replaceMiddle(payload: string[], above = "alpha", below = "omega") {
	const patch = ["SWAP 2.=3:", ...payload.map(line => `+${line}`)].join("\n");
	return applyEdits([above, "beta", "gamma", below].join("\n"), parsePatch(patch).edits);
}

describe("boundary repeats in replacements", () => {
	for (const payload of [
		["alpha", "beta", "gamma"],
		["beta", "gamma", "omega"],
		["alpha", "beta", "gamma", "omega"],
	]) {
		it(`keeps the literal repeat in ${payload.join(" ")}`, () => {
			const result = replaceMiddle(payload);
			expect(result.text).toBe(["alpha", ...payload, "omega"].join("\n"));
			expect(result.warnings ?? []).toEqual([]);
		});
	}

	it("keeps a repeated opener even when it changes delimiter balance", () => {
		const result = replaceMiddle(["function f() {", "beta", "gamma"], "function f() {", "}");
		expect(result.text).toBe("function f() {\nfunction f() {\nbeta\ngamma\n}");
		expect(result.warnings ?? []).toEqual([]);
	});

	it("drops a trailing echo when the last range line changes", () => {
		const result = replaceMiddle(["beta", "changed", "omega"]);
		expect(result.text).toBe("alpha\nbeta\nchanged\nomega");
		expect(result.warnings?.join("\n")).toContain("boundary echo");
	});

	it("drops both echoes when indentation changes", () => {
		const result = replaceMiddle(["alpha", "  beta", "gamma", "omega"]);
		expect(result.text).toBe("alpha\n  beta\ngamma\nomega");
		expect(result.warnings?.join("\n")).toContain("boundary echo");
	});
});
