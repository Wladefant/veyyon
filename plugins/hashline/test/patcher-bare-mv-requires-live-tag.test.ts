import { describe, expect, it } from "bun:test";
import {
	computeFileHash,
	formatHashlineHeader,
	InMemoryFilesystem,
	InMemorySnapshotStore,
	MismatchError,
	Patch,
	Patcher,
} from "@veyyon/hashline";

const original = "first\nsecond\n";
const drifted = "first\nsecond\nexternal edit\n";

function setup(content: string) {
	const fs = new InMemoryFilesystem([
		["from.ts", content],
		["other.ts", "unchanged\n"],
	]);
	const snapshots = new InMemorySnapshotStore();
	const tag = snapshots.record("from.ts", original);
	const move = `${formatHashlineHeader("from.ts", tag)}\nMV to.ts`;
	return { fs, snapshots, move, patcher: new Patcher({ fs, snapshots }) };
}

describe("bare MV requires a live content tag", () => {
	it("leaves a drifted source in place even when the tag is recognized", async () => {
		const { fs, move, patcher } = setup(drifted);
		await expect(patcher.apply(Patch.parse(move))).rejects.toThrow(MismatchError);
		expect(fs.get("from.ts")).toBe(drifted);
		expect(fs.get("to.ts")).toBeUndefined();
	});

	it("rejects an unrecognized tag", async () => {
		const { fs, patcher } = setup(original);
		const header = formatHashlineHeader("from.ts", computeFileHash("never recorded"));
		await expect(patcher.apply(Patch.parse(`${header}\nMV to.ts`))).rejects.toThrow(MismatchError);
		expect(fs.get("from.ts")).toBe(original);
		expect(fs.get("to.ts")).toBeUndefined();
	});

	it("moves the source when the tag matches", async () => {
		const { fs, move, patcher } = setup(original);
		await patcher.apply(Patch.parse(move));
		expect(fs.get("from.ts")).toBeUndefined();
		expect(fs.get("to.ts")).toBe(original);
	});

	it("aborts an earlier sibling edit when the move is stale", async () => {
		const { fs, snapshots, move, patcher } = setup(drifted);
		const header = formatHashlineHeader("other.ts", snapshots.record("other.ts", "unchanged\n"));
		const patch = Patch.parse(`${header}\nSWAP 1.=1:\n+edited\n${move}`);
		await expect(patcher.apply(patch)).rejects.toThrow(MismatchError);
		expect(fs.get("other.ts")).toBe("unchanged\n");
		expect(fs.get("from.ts")).toBe(drifted);
		expect(fs.get("to.ts")).toBeUndefined();
	});

	it("applies an anchored SWAP while moving a live source", async () => {
		const { fs, move, patcher } = setup(original);
		await patcher.apply(Patch.parse(`${move}\nSWAP 1.=1:\n+edited`));
		expect(fs.get("from.ts")).toBeUndefined();
		expect(fs.get("to.ts")).toBe("edited\nsecond\n");
	});
});
