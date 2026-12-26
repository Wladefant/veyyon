import { describe, expect, it } from "bun:test";
import { type JsonlSkip, parseJsonlLenient } from "@veyyon/utils/stream";

function parse(input: string) {
	const skips: JsonlSkip[] = [];
	const values = parseJsonlLenient(input, { onSkip: skip => skips.push(skip) });
	return { values, skips };
}

describe("parseJsonlLenient cursor offsets", () => {
	for (const [position, input, offset] of [
		["start", "{bad}\n1\n2", 0],
		["middle", "1\n{bad}\n2", 2],
		["end", "1\n2\n{bad}", 4],
	] as const) {
		it(`reports one malformed record at the ${position} without a trailing newline`, () => {
			expect(parse(input)).toEqual({ values: [1, 2], skips: [{ offset, snippet: "{bad}" }] });
		});
	}

	it("counts UTF-16 code units across consecutive skips and bounds each snippet", () => {
		const long = "x".repeat(220);
		expect(parse(`"😀"\n{é}\n${long}\n3\n{bad}`)).toEqual({
			values: ["😀", 3],
			skips: [
				{ offset: 5, snippet: "{é}" },
				{ offset: 9, snippet: long.slice(0, 200) },
				{ offset: 232, snippet: "{bad}" },
			],
		});
	});

	it("keeps every good record across thousands of skips in a multi-megabyte input", () => {
		const record = "a".repeat(512);
		const block = `"${record}"\n{bad}\n`;
		const count = 8192;
		const { values, skips } = parse(block.repeat(count));
		expect(values.length).toBe(count);
		expect(values.every(value => value === record)).toBe(true);
		expect(skips.length).toBe(count);
		expect(skips.every((skip, i) => skip.offset === (i + 1) * block.length - 6)).toBe(true);
	}, 5000);
});
