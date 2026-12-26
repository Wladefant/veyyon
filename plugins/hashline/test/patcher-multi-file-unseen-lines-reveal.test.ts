import { describe, expect, it } from "bun:test";
import { InMemoryFilesystem, InMemorySnapshotStore, Patch, Patcher } from "@veyyon/hashline";
import { unseenLinesMessage } from "../src/messages";

function fixture() {
	const fs = new InMemoryFilesystem([
		["a.ts", "first\na\n"],
		["b.ts", "first\nb\n"],
		["c.ts", "first\nc\n"],
	]);
	const snapshots = new InMemorySnapshotStore();
	const patcher = new Patcher({ fs, snapshots });
	function section(name: string, value = name) {
		const path = `${name}.ts`;
		const tag = snapshots.record(path, `first\n${value}\n`, [1]);
		return {
			edit: `[${path}#${tag}]\nSWAP 2.=2:\n+${name.toUpperCase()}`,
			message: unseenLinesMessage(path, [2], tag, { lines: [{ line: 2, text: value }], truncated: false }),
		};
	}
	return { fs, patcher, section };
}

describe("multi-file unseen lines", () => {
	it("reveals both files in order and accepts the identical patch on retry", async () => {
		const { fs, patcher, section } = fixture();
		const a = section("a");
		const b = section("b");
		const patch = Patch.parse(`${a.edit}\n${b.edit}`);
		await expect(patcher.apply(patch)).rejects.toMatchObject({ message: `${a.message}\n\n${b.message}` });
		expect(fs.get("a.ts")).toBe("first\na\n");
		expect(fs.get("b.ts")).toBe("first\nb\n");
		await patcher.apply(patch);
		expect(fs.get("a.ts")).toBe("first\nA\n");
		expect(fs.get("b.ts")).toBe("first\nB\n");
	});

	it("includes a stale second file and stops before revealing the third", async () => {
		const { fs, patcher, section } = fixture();
		const a = section("a");
		const b = section("b", "stale");
		const c = section("c");
		const patch = Patch.parse(`${a.edit}\n${b.edit}\n${c.edit}`);
		await expect(patcher.apply(patch)).rejects.toMatchObject({
			message: expect.stringContaining(
				`${a.message}\n\nEdit rejected for b.ts: file changed between read and edit.`,
			),
		});
		expect(fs.get("a.ts")).toBe("first\na\n");
		expect(fs.get("b.ts")).toBe("first\nb\n");
		expect(fs.get("c.ts")).toBe("first\nc\n");
		await expect(patcher.apply(Patch.parse(c.edit))).rejects.toMatchObject({ message: c.message });
	});

	it("preserves the single-file rejection verbatim", async () => {
		const { patcher, section } = fixture();
		const a = section("a");
		await expect(patcher.apply(Patch.parse(a.edit))).rejects.toMatchObject({ message: a.message });
	});
});
