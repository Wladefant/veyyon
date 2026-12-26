import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { FileSessionStorage } from "../src/session/session-storage";

class CrossDeviceStorage extends FileSessionStorage {
	copies = 0;
	failAt = Infinity;
	failPublish = false;

	override async renameEntry(from: string, to: string): Promise<void> {
		if (path.dirname(from) !== path.dirname(to))
			throw Object.assign(new Error("cross-device rename"), { code: "EXDEV" });
		if (this.failPublish) throw new Error("publish failed");
		await super.renameEntry(from, to);
	}

	override async linkEntry(): Promise<void> {
		throw Object.assign(new Error("cross-device link"), { code: "EXDEV" });
	}

	override async copyEntry(from: string, to: string): Promise<void> {
		if (++this.copies === this.failAt) throw new Error("copy failed");
		await super.copyEntry(from, to);
	}
}

describe("cross-device session relocation", () => {
	let root: string;
	let source: string;
	let target: string;
	let storage: CrossDeviceStorage;
	const move = () => storage.moveSessionWithArtifacts(`${source}.jsonl`, `${target}.jsonl`);

	beforeEach(() => {
		storage = new CrossDeviceStorage();
		root = fs.mkdtempSync(path.join(os.tmpdir(), "session-exdev-"));
		source = path.join(root, "session");
		target = path.join(root, "custom", "session");
		fs.mkdirSync(path.join(source, "nested", "empty"), { recursive: true });
		fs.writeFileSync(`${source}.jsonl`, "transcript");
		fs.writeFileSync(path.join(source, "nested", "one"), "first");
		fs.writeFileSync(path.join(source, "nested", "two"), "second");
	});

	afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

	test("renames a standalone transcript across devices", async () => {
		fs.mkdirSync(path.dirname(target));
		await storage.rename(`${source}.jsonl`, `${target}.jsonl`);
		expect(fs.existsSync(`${source}.jsonl`)).toBe(false);
		expect(fs.readFileSync(`${target}.jsonl`, "utf8")).toBe("transcript");
		expect(fs.readdirSync(path.dirname(target))).toEqual(["session.jsonl"]);
	});

	test("publishes the transcript and nested artifacts including empty directories", async () => {
		await move();
		expect(fs.readFileSync(`${target}.jsonl`, "utf8")).toBe("transcript");
		expect(fs.readFileSync(path.join(target, "nested", "one"), "utf8")).toBe("first");
		expect(fs.readFileSync(path.join(target, "nested", "two"), "utf8")).toBe("second");
		expect(fs.readdirSync(path.join(target, "nested", "empty"))).toEqual([]);
		expect(fs.readdirSync(root)).toEqual(["custom"]);
	});

	test("preserves both copies of a collision", async () => {
		fs.mkdirSync(path.join(target, "nested"), { recursive: true });
		fs.writeFileSync(path.join(target, "nested", "one"), "existing");
		await move();
		expect(fs.readFileSync(path.join(target, "nested", "one"), "utf8")).toBe("existing");
		expect(fs.readFileSync(path.join(source, "nested", "one"), "utf8")).toBe("first");
		expect(fs.readdirSync(path.join(source, "nested"))).toEqual(["one"]);
		expect(fs.readFileSync(path.join(target, "nested", "two"), "utf8")).toBe("second");
	});

	for (const occupied of [false, true]) {
		test(`rolls back a second artifact copy failure with occupied=${occupied}`, async () => {
			if (occupied) {
				fs.mkdirSync(target, { recursive: true });
				fs.writeFileSync(path.join(target, "prior"), "existing");
			}
			storage.failAt = 3;
			await expect(move()).rejects.toThrow("copy failed");
			expect(fs.readFileSync(`${source}.jsonl`, "utf8")).toBe("transcript");
			expect(fs.readFileSync(path.join(source, "nested", "one"), "utf8")).toBe("first");
			expect(fs.readFileSync(path.join(source, "nested", "two"), "utf8")).toBe("second");
			expect(fs.readdirSync(path.join(source, "nested", "empty"))).toEqual([]);
			expect(fs.readdirSync(path.dirname(target))).toEqual(occupied ? ["session"] : []);
			if (occupied) expect(fs.readdirSync(target)).toEqual(["prior"]);
		});
	}

	for (const side of ["source", "destination"]) {
		test(`rejects a nested ${side} symlink`, async () => {
			const outside = path.join(root, "outside");
			fs.mkdirSync(outside);
			const dir = side === "source" ? source : target;
			fs.mkdirSync(dir, { recursive: true });
			fs.symlinkSync(outside, path.join(dir, "link"), process.platform === "win32" ? "junction" : "dir");
			if (side === "destination") fs.mkdirSync(path.join(source, "link"));
			await expect(move()).rejects.toThrow(/symlink/);
			expect(fs.readdirSync(outside)).toEqual([]);
			expect(fs.existsSync(`${target}.jsonl`)).toBe(false);
			expect(fs.readFileSync(`${source}.jsonl`, "utf8")).toBe("transcript");
		});
	}

	test("removes the transcript staging file when publication fails", async () => {
		fs.mkdirSync(path.dirname(target));
		storage.failPublish = true;
		await expect(storage.rename(`${source}.jsonl`, `${target}.jsonl`)).rejects.toThrow("publish failed");
		expect(fs.readdirSync(path.dirname(target))).toEqual([]);
		expect(fs.readFileSync(`${source}.jsonl`, "utf8")).toBe("transcript");
	});
});
