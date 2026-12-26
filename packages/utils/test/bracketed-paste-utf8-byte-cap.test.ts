import { describe, expect, it } from "bun:test";
import { BracketedPasteHandler, PASTE_END, PASTE_START } from "@veyyon/utils/bracketed-paste";

describe("bracketed paste UTF-8 byte limit", () => {
	for (const [text, bytes] of [
		["漢", 3],
		["😀", 4],
	] as const) {
		it(`aborts when a second ${text} exceeds the limit by one byte`, () => {
			const handler = new BracketedPasteHandler({ byteLimit: 2 * bytes - 1 });
			expect(handler.process(PASTE_START + text)).toEqual({ handled: true, remaining: "" });
			expect(handler.process(text)).toEqual({ handled: true, pasteContent: text + text, remaining: "" });
			expect(handler.process("k")).toEqual({ handled: false });
			expect(handler.process(PASTE_START + text)).toEqual({ handled: true, remaining: "" });
			expect(handler.process(PASTE_END)).toEqual({ handled: true, pasteContent: text, remaining: "" });
		});
	}

	it("accepts consecutive pastes at the exact limit and preserves trailing input", () => {
		const handler = new BracketedPasteHandler({ byteLimit: 7 });
		for (const text of ["漢😀", "😀漢"]) {
			expect(handler.process(PASTE_START + text)).toEqual({ handled: true, remaining: "" });
			expect(handler.process(`${PASTE_END}k`)).toEqual({ handled: true, pasteContent: text, remaining: "k" });
		}
	});

	it("discards buffered bytes on reset and on a replacement start marker", () => {
		const handler = new BracketedPasteHandler({ byteLimit: 4 });
		handler.process(`${PASTE_START}漢`);
		handler.reset();
		expect(handler.process("k")).toEqual({ handled: false });
		expect(handler.process(`${PASTE_START}漢`)).toEqual({ handled: true, remaining: "" });
		expect(handler.process(`${PASTE_START}😀`)).toEqual({ handled: true, remaining: "" });
		expect(handler.process(PASTE_END)).toEqual({ handled: true, pasteContent: "😀", remaining: "" });
	});
});
