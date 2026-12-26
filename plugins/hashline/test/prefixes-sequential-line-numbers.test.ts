import { describe, expect, it } from "bun:test";
import { stripHashlinePrefixes, stripNewLinePrefixes } from "../src/prefixes";

for (const strip of [stripHashlinePrefixes, stripNewLinePrefixes]) {
	describe(strip.name, () => {
		it("strips consecutive numbers and standalone lines", () => {
			expect(strip(["1:a", "2:b", "3:c"])).toEqual(["a", "b", "c"]);
			expect(strip(["42:foo"])).toEqual(["foo"]);
			expect(strip(["10:foo"])).toEqual(["foo"]);
		});

		it("restarts numbering at blank lines, truncation notices and file headers", () => {
			const notice = "[Showing lines 8-9 of 30] Use :L10 to continue";
			expect(strip(["1:a", "", "8:b", "9:c", notice, "20:d", "[file#abcd]", "1:e", "  ", "7:f"])).toEqual([
				"a",
				"",
				"b",
				"c",
				"d",
				"e",
				"  ",
				"f",
			]);
		});

		for (const lines of [
			["0010: ab", "0020: cd"],
			["80: http", "443: https"],
			["12:00", "12:05"],
			["1:a", "1:b"],
			["3:a", "2:b"],
			["[file#abcd]", "1:a", "2:b", "", "4:c", "6:d"],
			["+1:a", "+3:b"],
			["+1:a", "plain", "+3:b"],
		]) {
			it(`preserves ${lines.join(", ")}`, () => {
				expect(strip([...lines])).toEqual(lines);
			});
		}
	});
}
