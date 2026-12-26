import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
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
			await expect(move()).rejects.toThrow();
			expect(fs.readdirSync(outside)).toEqual([]);
			expect(fs.readFileSync(`${source}.jsonl`, "utf8")).toBe("transcript");
			expect(fs.existsSync(`${target}.jsonl`)).toBe(false);
			expect(fs.readFileSync(path.join(source, subdir, "file"), "utf8")).toBe("data");
		});
	}

	test("moves a transcript without artifacts", async () => {
		await move();
		expect(fs.readFileSync(`${target}.jsonl`, "utf8")).toBe("transcript");
		expect(fs.existsSync(target)).toBe(false);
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
