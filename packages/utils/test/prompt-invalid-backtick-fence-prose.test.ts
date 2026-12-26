import { describe, expect, it } from "bun:test";
import { format } from "@veyyon/utils/prompt";

const options = { replaceAsciiSymbols: true, normalizeRfc2119: true };

describe("prompt fence boundaries", () => {
	it.each(["```foo```", "```ts`foo"])("formats prose after %s", line => {
		expect(format(`${line}\n\n\n**MUST** -> act`, options)).toBe(`${line}\nMUST → act`);
	});

	it.each([
		["tilde info with a backtick", "~~~ts`foo", "```", "~~~"],
		["shorter inner run", "````ts", "```", "````"],
		["trailing info text", "```ts", "```more", "`````  "],
	])("keeps code verbatim for %s", (_, opening, inner, ending) => {
		const block = [opening, inner, "", "", "**MUST** -> act", ending].join("\n");
		expect(format(`${block}\na -> b`, options)).toBe(`${block.trimEnd()}\na → b`);
	});
});
