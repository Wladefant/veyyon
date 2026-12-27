/**
 * WHY: Callers that guard security-sensitive files (such as ownership markers and
 * native session journals) used to rely on a pre-write `lstat` check before
 * calling `atomicWriteFile`. Because `atomicWriteFile` followed symlinks via
 * `resolveWriteTarget` by default, swapping the destination to a symlink after
 * the caller's pre-check caused `atomicWriteFile` to stage and rename onto the
 * symlink's external target (a TOCTOU arbitrary-file-overwrite regression).
 *
 * Class closed: `followSymlinks: false` skips `resolveWriteTarget`, refuses
 * static, dangling, and mid-write raced symlinks with `ELOOP`, and stages/renames
 * strictly beside the un-followed target path so even a symlink swapped in at the
 * final rename boundary never modifies an external target file.
 *
 * Gap: cannot deterministically intercept the kernel between userland `rename(2)`
 * entry and VFS lookup; tests exercise both the pre-rename `lstat` guard and an
 * actual OS `rename` against a symlink swapped in immediately before `fsp.rename`.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { atomicWriteFile, atomicWriteFileSync, atomicWriteFileWith } from "../src/atomic-write";
import { type FsError, isFsError } from "../src/fs-error";
import { TempDir } from "../src/temp";

function fsErrorOf(thrown: unknown): FsError {
	if (!isFsError(thrown)) throw new Error(`Expected an fs error, got ${String(thrown)}`);
	return thrown;
}

function tempSiblings(target: string): string[] {
	const base = path.basename(target);
	return fs.readdirSync(path.dirname(target)).filter(name => name.startsWith(`.${base}.`) && name.endsWith(".tmp"));
}

describe("atomicWriteFile with followSymlinks: false", () => {
	let dir: TempDir;

	beforeEach(async () => {
		dir = await TempDir.create("@veyyon-atomic-nofollow-");
	});

	afterEach(async () => {
		await dir.remove();
	});

	it("refuses a static symlink without modifying its external target or staging temps", async () => {
		const outsideDir = path.join(dir.path(), "outside");
		const workDir = path.join(dir.path(), "work");
		await fsp.mkdir(outsideDir);
		await fsp.mkdir(workDir);
		const outside = path.join(outsideDir, "secret.txt");
		await fsp.writeFile(outside, "ORIGINAL_OUTSIDE");
		const link = path.join(workDir, "marker.json");
		await fsp.symlink(outside, link, "file");

		const thrown = fsErrorOf(
			await atomicWriteFile(link, "OVERWRITTEN", { followSymlinks: false, requireAtomicReplace: true }).then(
				() => undefined,
				(error: unknown) => error,
			),
		);

		expect(thrown.code).toBe("ELOOP");
		expect(thrown.message).toContain("symbolic link");
		expect(await fsp.readFile(outside, "utf8")).toBe("ORIGINAL_OUTSIDE");
		expect((await fsp.lstat(link)).isSymbolicLink()).toBe(true);
		expect(tempSiblings(link)).toEqual([]);
		expect(tempSiblings(outside)).toEqual([]);
	});

	it("refuses a dangling symlink without creating the target's missing parent directory", async () => {
		const missingDir = path.join(dir.path(), "missing-dir");
		const link = path.join(dir.path(), "dangling.json");
		await fsp.symlink(path.join(missingDir, "secret.txt"), link, "file");

		const thrown = fsErrorOf(
			await atomicWriteFile(link, "OVERWRITTEN", { followSymlinks: false, requireAtomicReplace: true }).then(
				() => undefined,
				(error: unknown) => error,
			),
		);

		expect(thrown.code).toBe("ELOOP");
		expect(thrown.message).toContain("symbolic link");
		expect(fs.existsSync(missingDir)).toBe(false);
		expect((await fsp.lstat(link)).isSymbolicLink()).toBe(true);
		expect(tempSiblings(link)).toEqual([]);
	});

	it("refuses a static symlink in atomicWriteFileSync without modifying its target", async () => {
		const outside = path.join(dir.path(), "outside-sync.txt");
		await fsp.writeFile(outside, "ORIGINAL_SYNC");
		const link = path.join(dir.path(), "sync-link.json");
		await fsp.symlink(outside, link, "file");

		let thrown: unknown;
		try {
			atomicWriteFileSync(link, "OVERWRITTEN", { followSymlinks: false, requireAtomicReplace: true });
		} catch (error) {
			thrown = error;
		}

		const error = fsErrorOf(thrown);
		expect(error.code).toBe("ELOOP");
		expect(error.message).toContain("symbolic link");
		expect(await fsp.readFile(outside, "utf8")).toBe("ORIGINAL_SYNC");
		expect((await fsp.lstat(link)).isSymbolicLink()).toBe(true);
		expect(tempSiblings(link)).toEqual([]);
		expect(tempSiblings(outside)).toEqual([]);
	});

	it("refuses a symlink swapped in after a caller's pre-check and leaves the outside file untouched", async () => {
		const outsideDir = path.join(dir.path(), "outside");
		const workDir = path.join(dir.path(), "work");
		await fsp.mkdir(outsideDir);
		await fsp.mkdir(workDir);
		const outside = path.join(outsideDir, "victim.txt");
		await fsp.writeFile(outside, "DO_NOT_TOUCH");
		const target = path.join(workDir, "journal.jsonl");
		await fsp.writeFile(target, "ORIGINAL_JOURNAL");

		// Caller pre-check passes while target is still a regular file.
		expect((await fsp.lstat(target)).isSymbolicLink()).toBe(false);

		// Concurrent actor swaps target to a symlink before atomicWriteFile starts.
		await fsp.rm(target);
		await fsp.symlink(outside, target, "file");

		const thrown = fsErrorOf(
			await atomicWriteFile(target, "ROTATED_PAYLOAD", { followSymlinks: false, requireAtomicReplace: true }).then(
				() => undefined,
				(error: unknown) => error,
			),
		);

		expect(thrown.code).toBe("ELOOP");
		expect(thrown.message).toContain("symbolic link");
		expect(await fsp.readFile(outside, "utf8")).toBe("DO_NOT_TOUCH");
		expect(tempSiblings(target)).toEqual([]);
		expect(tempSiblings(outside)).toEqual([]);
	});

	it("refuses a symlink swapped in mid-write before rename and cleans up the staged temp", async () => {
		const outsideDir = path.join(dir.path(), "outside");
		const workDir = path.join(dir.path(), "work");
		await fsp.mkdir(outsideDir);
		await fsp.mkdir(workDir);
		const outside = path.join(outsideDir, "victim-midwrite.txt");
		await fsp.writeFile(outside, "MIDWRITE_SAFE");
		const target = path.join(workDir, "marker.json");
		await fsp.writeFile(target, "ORIGINAL");

		const thrown = fsErrorOf(
			await atomicWriteFileWith(
				target,
				async tmpPath => {
					expect(path.dirname(tmpPath)).toBe(workDir);
					await fsp.rm(target);
					await fsp.symlink(outside, target, "file");
					await fsp.writeFile(tmpPath, "STAGED_NEW");
				},
				{ followSymlinks: false, requireAtomicReplace: true, fsync: false },
			).then(
				() => undefined,
				(error: unknown) => error,
			),
		);

		expect(thrown.code).toBe("ELOOP");
		expect(thrown.message).toContain("symbolic link");
		expect(await fsp.readFile(outside, "utf8")).toBe("MIDWRITE_SAFE");
		expect((await fsp.lstat(target)).isSymbolicLink()).toBe(true);
		expect(tempSiblings(target)).toEqual([]);
		expect(tempSiblings(outside)).toEqual([]);
	});

	it("never follows a symlink swapped in right before rename, leaving the outside file untouched", async () => {
		const outsideDir = path.join(dir.path(), "outside");
		const workDir = path.join(dir.path(), "work");
		await fsp.mkdir(outsideDir);
		await fsp.mkdir(workDir);
		const outside = path.join(outsideDir, "victim-rename-race.txt");
		await fsp.writeFile(outside, "RENAME_RACE_SAFE");
		const target = path.join(workDir, "marker.json");
		await fsp.writeFile(target, "ORIGINAL");

		const realRename = fsp.rename.bind(fsp);
		let observedSourceDir = "";
		let observedDest = "";
		let swapped = false;
		const renameSpy = spyOn(fsp, "rename").mockImplementation(async (oldPath, newPath) => {
			if (!swapped && String(newPath) === target) {
				swapped = true;
				observedSourceDir = path.dirname(String(oldPath));
				observedDest = String(newPath);
				await fsp.rm(target);
				await fsp.symlink(outside, target, "file");
			}
			return realRename(oldPath, newPath);
		});

		try {
			await atomicWriteFile(target, "ATOMIC_PAYLOAD", {
				followSymlinks: false,
				requireAtomicReplace: true,
				fsync: false,
			}).catch(() => undefined);
		} finally {
			renameSpy.mockRestore();
		}

		expect(swapped).toBe(true);
		expect(observedSourceDir).toBe(workDir);
		expect(observedDest).toBe(target);
		expect(await fsp.readFile(outside, "utf8")).toBe("RENAME_RACE_SAFE");
		expect(tempSiblings(target)).toEqual([]);
		expect(tempSiblings(outside)).toEqual([]);
	});

	it("writes new and existing regular files normally when followSymlinks is false", async () => {
		const target = path.join(dir.path(), "nested", "regular.json");
		await atomicWriteFile(target, "FIRST", { followSymlinks: false, requireAtomicReplace: true });
		expect(await fsp.readFile(target, "utf8")).toBe("FIRST");

		await atomicWriteFile(target, "SECOND", { followSymlinks: false, requireAtomicReplace: true });
		expect(await fsp.readFile(target, "utf8")).toBe("SECOND");
		expect(tempSiblings(target)).toEqual([]);
	});
});
