import { afterEach, describe, expect, it, vi } from "bun:test";
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { removeWithRetries } from "@veyyon/utils";
import { ArtifactManager, writeArtifactAtomically } from "../src/session/artifacts";

/**
 * WHY THIS EXISTS. An artifact is resolved by SCANNING the artifacts directory for
 * `${id}.`, and nothing compares the file against what was meant to be written. Artifact
 * bytes used to go straight to that path with `Bun.write`, so a write that stopped short
 * left a truncated file that resolved as a complete result, and a rewrite of an existing
 * path destroyed the previous bytes before it knew whether the new ones would land. The
 * class this closes is "an artifact path never holds a partial payload", not one
 * reported short write: every writer routes through {@link writeArtifactAtomically}, and
 * these cases pin the publication contract rather than the byte counts of one input.
 *
 * GAP THIS DOES NOT COVER. The Windows replace-existing recovery lives in
 * `@veyyon/utils/atomic-write` and is gated on `process.platform === "win32"`, which this
 * suite cannot reach from the Linux sandbox, so a rename that reports `EPERM`/`EEXIST`
 * on Windows is not exercised here — only the staging contract around it. A partial
 * payload that the filesystem reports as the FULL byte count (silent corruption, not a
 * short write) is also undetectable by construction.
 */

describe("artifact publication is whole-or-nothing", () => {
	const dirs: string[] = [];

	async function freshDir(): Promise<string> {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "veyyon-artifact-whole-"));
		dirs.push(dir);
		return dir;
	}

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const dir of dirs.splice(0)) await removeWithRetries(dir);
	});

	/** Ignore the expected reservation records, but not any stray staging files. */
	async function listPublished(dir: string, reservedIds: (string | number)[] = []): Promise<string[]> {
		const expectedReservations = new Set(reservedIds.map(id => `.artifact-id-${id}`));
		return (await fs.readdir(dir)).filter(name => name !== ".artifact-sequence" && !expectedReservations.has(name));
	}

	/** Model a short write faithfully: partial bytes land, and the count reports short. */
	function shortWrite(keep: number): void {
		const realOpen = fs.open.bind(fs);
		vi.spyOn(fs, "open").mockImplementation(async (file, flags, mode) => {
			const handle = await realOpen(file, flags, mode);
			if (flags === "w") {
				const realWrite = handle.write.bind(handle);
				let truncated = false;
				Object.defineProperty(handle, "write", {
					configurable: true,
					value: async (
						buffer: Uint8Array,
						offset?: number | null,
						length?: number | null,
						position?: number | null,
					) => {
						if (truncated) return { bytesWritten: 0, buffer };
						truncated = true;
						const start = offset ?? 0;
						const available = length ?? buffer.byteLength - start;
						return realWrite(buffer, start, Math.min(available, keep), position ?? null);
					},
				});
			}
			return handle;
		});
	}

	it("publishes nothing when the staged write falls short", async () => {
		const dir = await freshDir();
		const manager = new ArtifactManager(dir);
		const { id, path: artifactPath } = await manager.allocatePath("task");
		shortWrite(3);

		await expect(writeArtifactAtomically(artifactPath, "full report body")).rejects.toThrow(
			"Artifact write incomplete: wrote 3 of 16 bytes",
		);

		// Neither the artifact nor a leftover staging sibling may survive, or the
		// directory scan resolves a truncated payload as a finished result.
		// The reservation survives, but no payload or staging file does.
		expect((await fs.readdir(dir)).sort()).toEqual([`.artifact-id-${id}`, ".artifact-sequence"].sort());
		expect(await listPublished(dir, [id])).toEqual([]);
		expect(await manager.getPath(id)).toBeNull();
		expect(await manager.exists(id)).toBe(false);
	});

	it("keeps the previous bytes when a later write to the same path falls short", async () => {
		const dir = await freshDir();
		const artifactPath = path.join(dir, "0.task.log");
		await writeArtifactAtomically(artifactPath, "original valid report");
		shortWrite(2);

		await expect(writeArtifactAtomically(artifactPath, "replacement report")).rejects.toThrow(
			"Artifact write incomplete",
		);

		expect(await Bun.file(artifactPath).text()).toBe("original valid report");
		// One file: the staging sibling was removed, and the backup a Windows
		// replacement would own is not left behind either.
		expect(await fs.readdir(dir)).toEqual(["0.task.log"]);
		expect(await listPublished(dir)).toEqual(["0.task.log"]);
	});

	it("resolves the exact bytes a completed save wrote", async () => {
		const dir = await freshDir();
		const manager = new ArtifactManager(dir);
		const body = "line one\nline two\n";

		const id = await manager.save(body, "task");

		expect(await manager.exists(id)).toBe(true);
		const resolved = await manager.getPath(id);
		expect(resolved).not.toBeNull();
		expect(await Bun.file(resolved as string).text()).toBe(body);
		expect((await fs.readdir(dir)).sort()).toEqual(
			[`.artifact-id-${id}`, ".artifact-sequence", path.basename(resolved as string)].sort(),
		);
		expect(await listPublished(dir, [id])).toEqual([path.basename(resolved as string)]);
	});

	it.each([undefined, "invalid", "2"])("reseeds a missing, invalid, or rolled-back sequence (%s)", async sequence => {
		const dir = await freshDir();
		const sequencePath = path.join(dir, ".artifact-sequence");
		await fs.writeFile(path.join(dir, "7.task.log"), "earlier artifact");
		await fs.mkdir(path.join(dir, ".artifact-id-10"));
		if (sequence !== undefined) await fs.writeFile(sequencePath, sequence);

		expect(new ArtifactManager(dir).allocateId()).toBe(11);
		expect(await fs.readFile(sequencePath, "utf8")).toBe("12");
		expect(await fs.readFile(path.join(dir, "7.task.log"), "utf8")).toBe("earlier artifact");
		expect((await fs.stat(path.join(dir, ".artifact-id-10"))).isDirectory()).toBe(true);
	});

	it("keeps the legacy mkdir fence when writers allocate in either order", async () => {
		const dir = await freshDir();
		const manager = new ArtifactManager(dir);
		const pending = await manager.allocatePath("task");
		const marker = (id: number) => path.join(dir, `.artifact-id-${id}`);

		// A legacy writer already pointed at this number can only claim it with mkdir.
		await expect(fs.mkdir(marker(Number(pending.id)))).rejects.toMatchObject({ code: "EEXIST" });
		const legacyId = Number(pending.id) + 1;
		await fs.mkdir(marker(legacyId));
		await fs.writeFile(path.join(dir, `${legacyId}.task.log`), "legacy payload");

		const currentId = await manager.save("current payload", "task");
		expect(currentId).toBe(String(legacyId + 1));
		expect(await fs.readFile(path.join(dir, `${legacyId}.task.log`), "utf8")).toBe("legacy payload");
		expect(await fs.readFile(path.join(dir, `${currentId}.task.log`), "utf8")).toBe("current payload");
		expect(await fs.readFile(path.join(dir, ".artifact-sequence"), "utf8")).toBe(String(legacyId + 2));
	});

	it("assigns the next id past whatever the directory already holds", async () => {
		const dir = await freshDir();
		await writeArtifactAtomically(path.join(dir, "7.task.log"), "earlier artifact");
		const manager = new ArtifactManager(dir);

		const id = await manager.save("fresh", "task");

		expect(id).toBe("8");
		expect((await manager.listFiles()).sort()).toEqual(["7.task.log", "8.task.log"]);
		expect((await fs.readdir(dir)).sort()).toEqual(
			[`.artifact-id-${id}`, ".artifact-sequence", "7.task.log", "8.task.log"].sort(),
		);
		expect((await listPublished(dir, [id])).sort()).toEqual(["7.task.log", "8.task.log"]);
	});

	it.skipIf(process.platform === "win32")(
		"refuses async artifact publication when the session directory entry cannot be flushed",
		async () => {
			const parent = await freshDir();
			const artifactsDir = path.join(parent, "session-artifacts");
			const manager = new ArtifactManager(artifactsDir);
			const realOpen = fs.open.bind(fs);
			const openSpy = vi.spyOn(fs, "open").mockImplementation(async (file, flags, mode) => {
				const handle = await realOpen(file, flags, mode);
				if (String(file) === parent) {
					Object.defineProperty(handle, "sync", {
						configurable: true,
						value: async () => {
							const error = new Error("synthetic session-directory fsync failure") as NodeJS.ErrnoException;
							error.code = "EIO";
							throw error;
						},
					});
				}
				return handle;
			});
			try {
				await expect(manager.save("SYNTHETIC FIRST ARTIFACT", "task")).rejects.toThrow(
					/synthetic session-directory fsync failure/,
				);
			} finally {
				openSpy.mockRestore();
			}

			// The sidecar directory may exist in this process, but no ID reservation
			// or artifact file may be published after the parent flush failed.
			expect(await fs.readdir(artifactsDir)).toEqual([]);
			expect(await manager.getPath("0")).toBeNull();

			// The failed first-use attempt must remain retryable after the I/O fault clears.
			const id = await manager.save("SYNTHETIC RETRY ARTIFACT", "task");
			expect(id).toBe("0");
			expect(await fs.readFile(path.join(artifactsDir, "0.task.log"), "utf8")).toBe("SYNTHETIC RETRY ARTIFACT");
		},
	);

	it.skipIf(process.platform === "win32")(
		"refuses synchronous artifact ID allocation when the session directory entry cannot be flushed",
		async () => {
			const parent = await freshDir();
			const artifactsDir = path.join(parent, "session-artifacts");
			const manager = new ArtifactManager(artifactsDir);
			const parentStat = nodeFs.statSync(parent);
			const realFsync = nodeFs.fsyncSync.bind(nodeFs);
			const fsyncSpy = vi.spyOn(nodeFs, "fsyncSync").mockImplementation(fd => {
				const opened = nodeFs.fstatSync(fd);
				if (opened.dev === parentStat.dev && opened.ino === parentStat.ino) {
					const error = new Error("synthetic session-directory fsync failure") as NodeJS.ErrnoException;
					error.code = "EIO";
					throw error;
				}
				return realFsync(fd);
			});
			try {
				expect(() => manager.allocateId()).toThrow(/synthetic session-directory fsync failure/);
			} finally {
				fsyncSpy.mockRestore();
			}

			expect(await fs.readdir(artifactsDir)).toEqual([]);
			expect(manager.allocateId()).toBe(0);
			expect((await fs.readdir(artifactsDir)).sort()).toEqual([".artifact-id-0", ".artifact-sequence"]);
		},
	);

	it.skipIf(process.platform === "win32")(
		"refuses synchronous artifact save when the session directory entry cannot be flushed",
		async () => {
			const parent = await freshDir();
			const artifactsDir = path.join(parent, "session-artifacts");
			const manager = new ArtifactManager(artifactsDir);
			const parentStat = nodeFs.statSync(parent);
			const realFsync = nodeFs.fsyncSync.bind(nodeFs);
			const fsyncSpy = vi.spyOn(nodeFs, "fsyncSync").mockImplementation(fd => {
				const opened = nodeFs.fstatSync(fd);
				if (opened.dev === parentStat.dev && opened.ino === parentStat.ino) {
					const error = new Error("synthetic session-directory fsync failure") as NodeJS.ErrnoException;
					error.code = "EIO";
					throw error;
				}
				return realFsync(fd);
			});
			try {
				expect(() => manager.saveSync("SYNTHETIC FIRST ARTIFACT", "task")).toThrow(
					/synthetic session-directory fsync failure/,
				);
			} finally {
				fsyncSpy.mockRestore();
			}

			// The public sync path must fail before reserving an ID or publishing a file.
			expect(await fs.readdir(artifactsDir)).toEqual([]);
			expect(await manager.getPath("0")).toBeNull();

			// Clearing the synthetic fault leaves first use retryable with exact bytes.
			const id = manager.saveSync("SYNTHETIC RETRY ARTIFACT", "task");
			expect(id).toBe("0");
			expect(await fs.readFile(path.join(artifactsDir, "0.task.log"), "utf8")).toBe("SYNTHETIC RETRY ARTIFACT");
			expect((await fs.readdir(artifactsDir)).sort()).toEqual([
				".artifact-id-0",
				".artifact-sequence",
				"0.task.log",
			]);
		},
	);
});
