import { describe, expect, it } from "bun:test";
import { InMemoryFilesystem, InMemorySnapshotStore, Patch, Patcher } from "@veyyon/hashline";

const file = "x.ts";

function fixture(seen: number[], clipped = false) {
	const middle = clipped ? "x".repeat(1024) : "  b();";
	const text = ["before();", "if (ok) {", "  a();", middle, "  c();", "}", "after();", ""].join("\n");
	const fs = new InMemoryFilesystem([[file, text]]);
	const snapshots = new InMemorySnapshotStore();
	const tag = snapshots.record(file, text, seen);
	if (clipped) snapshots.recordClippedLines(file, tag, [4]);
	const patcher = new Patcher({ fs, snapshots, blockResolver: () => ({ start: 2, end: 6 }) });
	return {
		apply: (edit: string) => patcher.apply(Patch.parse(`[${file}#${tag}]\n${edit}`)),
		fs,
		text,
	};
}

describe("seen lines for resolved block edits", () => {
	for (const [edit, replacement] of [
		["SWAP.BLK 2:\n+newCall();", "newCall();\n"],
		["DEL.BLK 2", ""],
	] as const) {
		it(`${edit} rejects unseen lines through the end of the block`, async () => {
			const { apply, fs, text } = fixture([2]);
			await expect(apply(edit)).rejects.toThrow("lines 3-6 of x.ts");
			expect(fs.get(file)).toBe(text);
		});

		it(`${edit} accepts a fully displayed block`, async () => {
			const { apply, fs } = fixture([2, 3, 4, 5, 6]);
			await apply(edit);
			expect(fs.get(file)).toBe(`before();\n${replacement}after();\n`);
		});
	}

	it("INS.BLK.POST requires both the opener and the landing line", async () => {
		const edit = "INS.BLK.POST 2:\n+newCall();";
		await expect(fixture([2]).apply(edit)).rejects.toThrow("lines 6 of x.ts");
		await expect(fixture([6]).apply(edit)).rejects.toThrow("lines 2 of x.ts");
		const { apply, fs, text } = fixture([2, 6]);
		await apply(edit);
		expect(fs.get(file)).toBe(text.replace("after();", "newCall();\nafter();"));
	});

	it("SWAP.BLK requires a raw read for a clipped interior line", async () => {
		const { apply, fs, text } = fixture([2, 3, 5, 6], true);
		await expect(apply("SWAP.BLK 2:\n+newCall();")).rejects.toThrow("x.ts:4:raw");
		expect(fs.get(file)).toBe(text);
	});
});
