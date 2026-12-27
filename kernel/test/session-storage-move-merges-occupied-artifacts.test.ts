import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ArtifactManager, upgradeArtifactStore } from "../src/session/artifacts";
import { FileSessionStorage, MemorySessionStorage } from "../src/session/session-storage";

describe("session artifact relocation", () => {
	let root: string;
	let source: string;
	let target: string;
	const storage = new FileSessionStorage();
	const move = () => storage.moveSessionWithArtifacts(`${source}.jsonl`, `${target}.jsonl`);

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "artifact-move-"));
		source = path.join(root, "source");
		target = path.join(root, "target");
		fs.writeFileSync(`${source}.jsonl`, "transcript");
	});

	afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

	test("merges shared directories and removes the emptied source", async () => {
		for (const dir of [source, target]) fs.mkdirSync(path.join(dir, "shared"), { recursive: true });
		fs.writeFileSync(path.join(target, "shared", "old"), "old");
		fs.writeFileSync(path.join(source, "shared", "new"), "new");
		fs.mkdirSync(path.join(source, "extra"));
		fs.writeFileSync(path.join(source, "extra", "file"), "extra");
		await move();
		expect(fs.readFileSync(`${target}.jsonl`, "utf8")).toBe("transcript");
		expect(fs.existsSync(`${source}.jsonl`)).toBe(false);
		expect(fs.readFileSync(path.join(target, "shared", "old"), "utf8")).toBe("old");
		expect(fs.readFileSync(path.join(target, "shared", "new"), "utf8")).toBe("new");
		expect(fs.readFileSync(path.join(target, "extra", "file"), "utf8")).toBe("extra");
		expect(fs.existsSync(source)).toBe(false);
	});

	test("keeps both copies of a collision while moving siblings", async () => {
		for (const dir of [source, target]) {
			fs.mkdirSync(dir);
			fs.writeFileSync(path.join(dir, "same"), dir);
		}
		fs.writeFileSync(path.join(source, "other"), "other");
		await move();
		expect(fs.readFileSync(path.join(target, "same"), "utf8")).toBe(target);
		expect(fs.readFileSync(path.join(source, "same"), "utf8")).toBe(source);
		expect(fs.readFileSync(path.join(target, "other"), "utf8")).toBe("other");
		expect(fs.readdirSync(source)).toEqual(["same"]);
	});

	for (const nested of [false, true]) {
		test(`rejects a ${nested ? "nested" : "root"} destination symlink and restores the transcript`, async () => {
			const outside = path.join(root, "outside");
			fs.mkdirSync(outside);
			const subdir = nested ? "sub" : "";
			if (nested) fs.mkdirSync(target);
			fs.symlinkSync(outside, path.join(target, subdir), process.platform === "win32" ? "junction" : "dir");
			fs.mkdirSync(path.join(source, subdir), { recursive: true });
			fs.writeFileSync(path.join(source, subdir, "file"), "data");
			fs.writeFileSync(path.join(source, "a"), "sibling");
			await expect(move()).rejects.toThrow();
			expect(fs.readFileSync(path.join(source, "a"), "utf8")).toBe("sibling");
			expect(fs.existsSync(path.join(target, "a"))).toBe(false);
			expect(fs.readdirSync(outside)).toEqual([]);
			expect(fs.readFileSync(`${source}.jsonl`, "utf8")).toBe("transcript");
			expect(fs.existsSync(`${target}.jsonl`)).toBe(false);
			expect(fs.readFileSync(path.join(source, subdir, "file"), "utf8")).toBe("data");
		});
	}

	test("moves a directory alongside a sibling lock artifact", async () => {
		fs.mkdirSync(target);
		fs.writeFileSync(path.join(target, "old"), "old");
		fs.mkdirSync(path.join(source, "extra"), { recursive: true });
		fs.writeFileSync(path.join(source, "extra", "file"), "data");
		fs.writeFileSync(path.join(source, "extra.lock"), "artifact");
		await move();
		expect(fs.readFileSync(path.join(target, "extra", "file"), "utf8")).toBe("data");
		expect(fs.readFileSync(path.join(target, "extra.lock"), "utf8")).toBe("artifact");
		expect(fs.existsSync(source)).toBe(false);
	});

	test("restores files and whole directories after a late merge failure", async () => {
		for (const dir of [source, target]) fs.mkdirSync(path.join(dir, "shared"), { recursive: true });
		fs.writeFileSync(path.join(source, "shared", "file"), "data");
		fs.mkdirSync(path.join(source, "extra"));
		const rmdir = fsp.rmdir;
		const removal = spyOn(fsp, "rmdir").mockImplementation(async directory => {
			if (directory === source) throw new Error("late merge failure");
			await rmdir(directory);
		});
		try {
			await expect(move()).rejects.toThrow("late merge failure");
		} finally {
			removal.mockRestore();
		}
		expect(fs.readFileSync(path.join(source, "shared", "file"), "utf8")).toBe("data");
		expect(fs.readdirSync(path.join(source, "extra"))).toEqual([]);
		expect(fs.readdirSync(target)).toEqual(["shared"]);
		expect(fs.readdirSync(path.join(target, "shared"))).toEqual([]);
		expect(fs.readFileSync(`${source}.jsonl`, "utf8")).toBe("transcript");
		expect(fs.existsSync(`${target}.jsonl`)).toBe(false);
	});

	test("moves a transcript without artifacts", async () => {
		await move();
		expect(fs.readFileSync(`${target}.jsonl`, "utf8")).toBe("transcript");
		expect(fs.existsSync(target)).toBe(false);
	});

	test("merges two v2-gated artifact directories without losing unwritten reserved IDs on source", async () => {
		fs.mkdirSync(source, { recursive: true });
		fs.mkdirSync(target, { recursive: true });
		upgradeArtifactStore(source);
		upgradeArtifactStore(target);

		const sourceMgr = new ArtifactManager(source);
		const targetMgr = new ArtifactManager(target);
		expect(await targetMgr.save("target zero", "task")).toBe("0");
		expect(sourceMgr.allocateId()).toBe(0);
		expect(sourceMgr.allocateId()).toBe(1);
		expect(sourceMgr.allocateId()).toBe(2);
		expect(sourceMgr.allocateId()).toBe(3);
		expect(await sourceMgr.save("source four", "task")).toBe("4");
		// Reserve an unwritten ID 5 on source (no 5.*.log file on disk).
		expect(sourceMgr.allocateId()).toBe(5);

		await move();

		expect(fs.existsSync(source)).toBe(false);
		expect(fs.lstatSync(path.join(target, ".artifact-sequence")).isDirectory()).toBe(true);
		expect(JSON.parse(fs.readFileSync(path.join(target, ".artifact-sequence", "record.json"), "utf8"))).toEqual({
			version: 2,
			nextId: 6,
		});
		expect(fs.readFileSync(path.join(target, "0.task.log"), "utf8")).toBe("target zero");
		expect(fs.readFileSync(path.join(target, "4.task.log"), "utf8")).toBe("source four");
		expect(new ArtifactManager(target).allocateId()).toBe(6);
		expect(fs.existsSync(path.join(target, ".artifact-id-6"))).toBe(false);
	});

	test("promotes a legacy destination to v2 when merging from a gated source and preserves the higher nextId", async () => {
		fs.mkdirSync(source, { recursive: true });
		fs.mkdirSync(target, { recursive: true });

		// Destination is an ungated legacy store at nextId 2.
		const targetMgr = new ArtifactManager(target);
		expect(await targetMgr.save("legacy target 0", "task")).toBe("0");
		expect(await targetMgr.save("legacy target 1", "task")).toBe("1");
		expect(fs.lstatSync(path.join(target, ".artifact-sequence")).isFile()).toBe(true);
		expect(fs.readFileSync(path.join(target, ".artifact-sequence"), "utf8")).toBe("2");

		// Source is explicitly upgraded to v2 with an unwritten reserved ID at 4 (nextId 5).
		upgradeArtifactStore(source);
		const sourceMgr = new ArtifactManager(source);
		for (let i = 0; i < 4; i++) sourceMgr.allocateId();
		expect(sourceMgr.allocateId()).toBe(4);

		await move();

		expect(fs.existsSync(source)).toBe(false);
		expect(fs.lstatSync(path.join(target, ".artifact-sequence")).isDirectory()).toBe(true);
		expect(JSON.parse(fs.readFileSync(path.join(target, ".artifact-sequence", "record.json"), "utf8"))).toEqual({
			version: 2,
			nextId: 5,
		});
		// Pre-existing destination artifacts and historical markers survive untouched.
		expect(fs.readFileSync(path.join(target, "0.task.log"), "utf8")).toBe("legacy target 0");
		expect(fs.readFileSync(path.join(target, "1.task.log"), "utf8")).toBe("legacy target 1");
		expect(fs.lstatSync(path.join(target, ".artifact-id-0")).isDirectory()).toBe(true);
		expect(fs.lstatSync(path.join(target, ".artifact-id-1")).isDirectory()).toBe(true);
		// Next allocation continues at 5 without creating per-ID markers.
		expect(new ArtifactManager(target).allocateId()).toBe(5);
		expect(fs.existsSync(path.join(target, ".artifact-id-5"))).toBe(false);
	});

	test("preserves a gated destination when merging from a legacy source with a higher reserved ID", async () => {
		fs.mkdirSync(source, { recursive: true });
		fs.mkdirSync(target, { recursive: true });
		upgradeArtifactStore(target);
		expect(await new ArtifactManager(target).save("gated target 0", "task")).toBe("0");

		// Source is ungated legacy at nextId 7 (including unwritten marker 6).
		fs.writeFileSync(path.join(source, "5.task.log"), "legacy source 5");
		fs.mkdirSync(path.join(source, ".artifact-id-6"));
		fs.writeFileSync(path.join(source, ".artifact-sequence"), "7");

		await move();

		expect(fs.existsSync(source)).toBe(false);
		expect(fs.lstatSync(path.join(target, ".artifact-sequence")).isDirectory()).toBe(true);
		expect(JSON.parse(fs.readFileSync(path.join(target, ".artifact-sequence", "record.json"), "utf8"))).toEqual({
			version: 2,
			nextId: 7,
		});
		expect(fs.readFileSync(path.join(target, "5.task.log"), "utf8")).toBe("legacy source 5");
		expect(new ArtifactManager(target).allocateId()).toBe(7);
		expect(fs.existsSync(path.join(target, ".artifact-id-7"))).toBe(false);
	});
});

test("memory storage keeps both colliding entries and moves siblings", async () => {
	const storage = new MemorySessionStorage();
	await storage.writeText("/src.jsonl", "transcript");
	await storage.writeText("/src/sub/file", "source");
	await storage.writeText("/dst/sub/file", "destination");
	await storage.writeText("/src/other", "other");
	await storage.moveSessionWithArtifacts("/src.jsonl", "/dst.jsonl");
	expect(await storage.readText("/dst.jsonl")).toBe("transcript");
	expect(await storage.readText("/dst/sub/file")).toBe("destination");
	expect(await storage.readText("/src/sub/file")).toBe("source");
	expect(await storage.readText("/dst/other")).toBe("other");
	expect(storage.existsSync("/src/other")).toBe(false);
});
