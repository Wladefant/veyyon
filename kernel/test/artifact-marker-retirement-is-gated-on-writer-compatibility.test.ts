import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { removeWithRetries } from "@veyyon/utils";
import { atomicWriteFileSync } from "@veyyon/utils/atomic-write";
import { withFileLockSync } from "@veyyon/utils/file-lock";
import { isEnoent } from "@veyyon/utils/fs-error";
import * as sleepUtils from "@veyyon/utils/sleep";
import {
	ArtifactManager,
	type ArtifactMarkerRetirementReport,
	ArtifactStoreCompatibilityError,
	removeArtifactStoreSequenceMetadata,
	retireLegacyArtifactMarkers,
	upgradeArtifactStore,
	writeArtifactAtomically,
} from "../src/session/artifacts";

/**
 * WHY THIS SUITE EXISTS.
 * Per-ID `.artifact-id-<id>` directories leaked without bound (#1057), and retiring them while
 * older writers can still allocate in the store allows ID reuse and silent artifact overwrite
 * (#1384). Release 1 (PR #1387) introduced `.artifact-sequence` as a regular file under
 * `.artifact-sequence.lock` while keeping markers.
 *
 * CLASS THIS CLOSES.
 * Upgrading a store to the v2 markerless write gate is an explicit per-store step
 * (`upgradeArtifactStore` or `retireLegacyArtifactMarkers(..., { dryRun: false, upgradeIfNeeded: true })`):
 * - Ungated stores continue emitting `.artifact-id-<id>` markers and updating plain-text
 *   `.artifact-sequence`, so pre-Release-1 (`<= v1.12.5`) writers cannot collide with or overwrite
 *   Release 2 artifacts.
 * - Explicitly upgraded stores turn `.artifact-sequence` into a directory write gate holding one
 *   durable v2 record (`.artifact-sequence/record.json`), stop creating per-ID markers on new
 *   reservations (including when a payload write fails), reject Release 1 (`v1.12.6`-`v1.12.8`)
 *   writers (both live pre-upgrade managers and rolled-back binaries) with `EISDIR` before any
 *   marker or payload mutation, fail closed on unknown/future store versions or tampered records,
 *   clean up stray `.record.json.*.tmp` files inside an installed gate, recover crash-interrupted
 *   upgrades without losing the highest reserved ID, retry transient Windows `EPERM`/`EBUSY`/
 *   `EACCES` rename denials within a strict bound, and retire historical markers under
 *   `.artifact-sequence.lock` safety so concurrent allocations never race or fail.
 *
 * GAP THIS DOES NOT COVER.
 * Pre-Release-1 (`<= v1.12.5`) binaries never inspect `.artifact-sequence` and only execute
 * `mkdir(".artifact-id-<id>")` inside the shared writable artifacts directory. Because OS
 * filesystem semantics do not allow a directory entry inside a writable directory to block
 * same-UID `mkdir` calls, ensuring pre-Release-1 processes and rollbacks are no longer active
 * remains an operational prerequisite before explicitly upgrading a store to markerless v2 writes
 * or retiring its historical markers.
 */

const SEQUENCE_FILE = ".artifact-sequence";
const RESERVATION_PREFIX = ".artifact-id-";
const RESERVED_ID = /^\.artifact-id-(\d+)$/;
const PUBLISHED_ID = /^(\d+)\..*\.log$/;

/**
 * Faithful reproduction of the pre-Release-1 (`<= v1.12.5`) allocator protocol:
 * ignores `.artifact-sequence` completely and only executes `mkdir(".artifact-id-<id>")`.
 */
class PreRelease1ArtifactWriter {
	#nextId = 0;
	readonly #dir: string;
	#dirCreated = false;
	#idsInitialized = false;

	constructor(dir: string) {
		this.#dir = dir;
	}

	#ensureDirSync(): void {
		if (!this.#dirCreated) {
			fsSync.mkdirSync(this.#dir, { recursive: true });
			this.#dirCreated = true;
		}
		if (!this.#idsInitialized) {
			let maxId = -1;
			for (const file of fsSync.readdirSync(this.#dir)) {
				const match = PUBLISHED_ID.exec(file) ?? RESERVED_ID.exec(file);
				if (match) maxId = Math.max(maxId, Number(match[1]));
			}
			this.#nextId = Math.max(this.#nextId, maxId + 1);
			this.#idsInitialized = true;
		}
	}

	allocateId(): number {
		this.#ensureDirSync();
		let id = this.#nextId;
		for (; Number.isSafeInteger(id + 1); id++) {
			try {
				fsSync.mkdirSync(path.join(this.#dir, `${RESERVATION_PREFIX}${id}`));
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
				throw error;
			}
			this.#nextId = id + 1;
			return id;
		}
		throw new Error("Artifact sequence exhausted");
	}

	saveSync(content: string, toolType: string): string {
		const id = String(this.allocateId());
		atomicWriteFileSync(path.join(this.#dir, `${id}.${toolType}.log`), content);
		return id;
	}
}

/**
 * Faithful reproduction of the Release 1 (`v1.12.6`-`v1.12.8`, PR #1387) allocator protocol so
 * mixed-version and rollback tests exercise the exact syscalls a prior release executes.
 */
class Release1ArtifactWriter {
	#nextId = 0;
	readonly #dir: string;
	#dirCreated = false;
	#idsInitialized = false;

	constructor(dir: string) {
		this.#dir = dir;
	}

	#ensureDirSync(): void {
		if (!this.#dirCreated) {
			fsSync.mkdirSync(this.#dir, { recursive: true });
			this.#dirCreated = true;
		}
		if (!this.#idsInitialized) {
			let maxId = -1;
			for (const file of fsSync.readdirSync(this.#dir)) {
				const match = PUBLISHED_ID.exec(file) ?? RESERVED_ID.exec(file);
				if (match) maxId = Math.max(maxId, Number(match[1]));
			}
			this.#nextId = Math.max(this.#nextId, maxId + 1);
			this.#idsInitialized = true;
		}
	}

	#readSequence(sequencePath: string): number {
		let text: string;
		try {
			text = fsSync.readFileSync(sequencePath, "utf8");
		} catch (error) {
			if (isEnoent(error)) return 0;
			throw error;
		}
		if (!/^\d+$/.test(text)) return 0;
		const id = Number(text);
		return Number.isSafeInteger(id) ? id : 0;
	}

	allocateId(): number {
		this.#ensureDirSync();
		const sequencePath = path.join(this.#dir, SEQUENCE_FILE);
		return withFileLockSync(sequencePath, () => {
			let id = Math.max(this.#nextId, this.#readSequence(sequencePath));
			for (; Number.isSafeInteger(id + 1); id++) {
				try {
					fsSync.mkdirSync(path.join(this.#dir, `${RESERVATION_PREFIX}${id}`));
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
					throw error;
				}
				atomicWriteFileSync(sequencePath, String(id + 1), { requireAtomicReplace: true });
				this.#nextId = id + 1;
				return id;
			}
			throw new Error("Artifact sequence exhausted");
		});
	}

	saveSync(content: string, toolType: string): string {
		const id = String(this.allocateId());
		atomicWriteFileSync(path.join(this.#dir, `${id}.${toolType}.log`), content);
		return id;
	}
}

function withSimulatedWin32Sync<T>(fn: () => T): T {
	if (process.platform === "win32") return fn();
	const original = Object.getOwnPropertyDescriptor(process, "platform");
	Object.defineProperty(process, "platform", { value: "win32", configurable: true });
	try {
		return fn();
	} finally {
		if (original) {
			Object.defineProperty(process, "platform", original);
		}
	}
}

describe("artifact marker retirement is gated on writer compatibility", () => {
	const dirs: string[] = [];

	async function freshDir(): Promise<string> {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "veyyon-artifact-gate-"));
		dirs.push(dir);
		return dir;
	}

	async function readRecord(dir: string): Promise<{ version: number; nextId: number }> {
		const text = await fs.readFile(path.join(dir, SEQUENCE_FILE, "record.json"), "utf8");
		return JSON.parse(text) as { version: number; nextId: number };
	}

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const dir of dirs.splice(0)) await removeWithRetries(dir);
	});

	it("keeps legacy markers on ungated stores so pre-Release-1 (v1.12.5) writers never collide, until explicitly upgraded", async () => {
		const dir = await freshDir();

		// 1. Live pre-Release-1 (<= v1.12.5) writer starts before Release 2 arrives and holds cursor 0.
		const livePreRelease1 = new PreRelease1ArtifactWriter(dir);
		expect(livePreRelease1.saveSync("v1.12.5 payload 0", "task")).toBe("0");

		// 2. Ordinary Release 2 allocation on an ungated store does NOT auto-upgrade:
		// it emits `.artifact-id-1` and keeps plain-text `.artifact-sequence`.
		const current = new ArtifactManager(dir);
		expect(await current.save("release-2 payload 1", "task")).toBe("1");
		expect((await fs.lstat(path.join(dir, SEQUENCE_FILE))).isFile()).toBe(true);
		expect(await fs.readFile(path.join(dir, SEQUENCE_FILE), "utf8")).toBe("2");
		expect((await fs.stat(path.join(dir, ".artifact-id-1"))).isDirectory()).toBe(true);

		// 3. Both the live v1.12.5 writer (cursor 1) and a rolled-back v1.12.5 binary see `.artifact-id-1`,
		// skip ID 1, and allocate ID 2 without overwriting Release 2's artifact.
		expect(livePreRelease1.saveSync("v1.12.5 payload 2", "task")).toBe("2");
		expect(await current.save("release-2 payload 3", "task")).toBe("3");
		expect(await fs.readFile(path.join(dir, "0.task.log"), "utf8")).toBe("v1.12.5 payload 0");
		expect(await fs.readFile(path.join(dir, "1.task.log"), "utf8")).toBe("release-2 payload 1");
		expect(await fs.readFile(path.join(dir, "2.task.log"), "utf8")).toBe("v1.12.5 payload 2");
		expect(await fs.readFile(path.join(dir, "3.task.log"), "utf8")).toBe("release-2 payload 3");

		// 4. Explicit per-store upgrade installs the v2 directory write gate:
		// subsequent Release 2 allocations stop emitting markers, and Release 1 writers fail with EISDIR.
		expect(upgradeArtifactStore(dir)).toEqual({ version: 2, nextId: 4, alreadyUpgraded: false });
		expect(await current.save("release-2 gated payload 4", "task")).toBe("4");
		await expect(fs.stat(path.join(dir, ".artifact-id-4"))).rejects.toMatchObject({ code: "ENOENT" });
		expect(await readRecord(dir)).toEqual({ version: 2, nextId: 5 });
		expect(() => new Release1ArtifactWriter(dir).saveSync("release-1 blocked", "task")).toThrow(/EISDIR/);
	});

	it("rejects both live pre-upgrade and rolled-back Release 1 writers without mutating an explicitly upgraded store", async () => {
		const dir = await freshDir();

		// 1. Live Release 1 writer creates the store before upgrade and retains an in-memory cursor.
		const liveLegacy = new Release1ArtifactWriter(dir);
		const legacyId = liveLegacy.saveSync("legacy payload 0", "task");
		expect(legacyId).toBe("0");

		// 2. Operator explicitly upgrades the store, then Release 2 allocates without creating a new marker.
		expect(upgradeArtifactStore(dir)).toEqual({ version: 2, nextId: 1, alreadyUpgraded: false });
		const current = new ArtifactManager(dir);
		const v2Id = await current.save("v2 payload 1", "task");
		expect(v2Id).toBe("1");
		const entriesBefore = (await fs.readdir(dir)).sort();
		expect(entriesBefore).toEqual([".artifact-id-0", ".artifact-sequence", "0.task.log", "1.task.log"]);
		const recordBefore = await readRecord(dir);
		expect(recordBefore).toEqual({ version: 2, nextId: 2 });

		// 3. The live pre-upgrade Release 1 writer must fail with EISDIR and leave disk unchanged.
		expect(() => liveLegacy.allocateId()).toThrow(/EISDIR/);
		expect(() => liveLegacy.saveSync("clobber live", "task")).toThrow(/EISDIR/);

		// 4. A fresh rolled-back Release 1 binary opening the upgraded store must also fail with EISDIR.
		const rollbackLegacy = new Release1ArtifactWriter(dir);
		expect(() => rollbackLegacy.allocateId()).toThrow(/EISDIR/);
		expect(() => rollbackLegacy.saveSync("clobber rollback", "task")).toThrow(/EISDIR/);

		expect((await fs.readdir(dir)).sort()).toEqual(entriesBefore);
		expect(await readRecord(dir)).toEqual(recordBefore);
		expect(await fs.readFile(path.join(dir, "0.task.log"), "utf8")).toBe("legacy payload 0");
		expect(await fs.readFile(path.join(dir, "1.task.log"), "utf8")).toBe("v2 payload 1");
	});

	it("rejects live and rolled-back Release 1 writers after legacy markers are retired", async () => {
		const dir = await freshDir();
		const liveLegacy = new Release1ArtifactWriter(dir);
		expect(liveLegacy.saveSync("artifact zero", "task")).toBe("0");
		expect(liveLegacy.saveSync("artifact one", "task")).toBe("1");

		const upgraded = upgradeArtifactStore(dir);
		expect(upgraded).toEqual({ version: 2, nextId: 2, alreadyUpgraded: false });

		const report = await retireLegacyArtifactMarkers(dir, { dryRun: false });
		expect(report).toMatchObject({
			dryRun: false,
			writeGateActive: true,
			upgraded: false,
			nextId: 2,
			totalMarkers: 2,
			eligible: 2,
			retired: 2,
			remaining: 0,
			skippedNonEmpty: 0,
			skippedUnsafe: 0,
			skippedAboveSequence: 0,
		});
		expect((await fs.readdir(dir)).sort()).toEqual([".artifact-sequence", "0.task.log", "1.task.log"]);

		// Neither the live Release 1 instance nor a rolled-back Release 1 binary can recreate ID 0.
		expect(() => liveLegacy.saveSync("stale overwrite", "task")).toThrow(/EISDIR/);
		expect(() => new Release1ArtifactWriter(dir).saveSync("rollback overwrite", "task")).toThrow(/EISDIR/);
		expect((await fs.readdir(dir)).sort()).toEqual([".artifact-sequence", "0.task.log", "1.task.log"]);
		expect(await fs.readFile(path.join(dir, "0.task.log"), "utf8")).toBe("artifact zero");
		expect(await fs.readFile(path.join(dir, "1.task.log"), "utf8")).toBe("artifact one");
	});

	it("creates no per-ID markers on new reservations in an upgraded store and preserves reserved IDs after failed or abandoned writes", async () => {
		const dir = await freshDir();
		expect(upgradeArtifactStore(dir)).toEqual({ version: 2, nextId: 0, alreadyUpgraded: false });
		const manager = new ArtifactManager(dir);

		// Reserved via allocateId() with no payload ever written.
		expect(manager.allocateId()).toBe(0);

		// Reserved via allocatePath() whose payload publication fails via portable node:fs/promises fault injection.
		const failedTarget = await manager.allocatePath("task");
		expect(failedTarget.id).toBe("1");
		const realRename = fs.rename.bind(fs);
		const renameSpy = vi.spyOn(fs, "rename").mockImplementation(async (oldPath, newPath) => {
			if (String(newPath) === failedTarget.path) {
				const err = new Error("synthetic payload publication failure") as NodeJS.ErrnoException;
				err.code = "EIO";
				throw err;
			}
			return realRename(oldPath, newPath);
		});
		try {
			await expect(writeArtifactAtomically(failedTarget.path, "full payload")).rejects.toThrow(
				/synthetic payload publication failure/,
			);
		} finally {
			renameSpy.mockRestore();
		}

		// Reserved via allocatePathSync() with no payload written.
		const syncReserved = manager.allocatePathSync("bash");
		expect(syncReserved.id).toBe("2");

		// No per-ID marker directory exists anywhere, yet restarting picks ID 3.
		expect(await fs.readdir(dir)).toEqual([".artifact-sequence"]);
		expect(await readRecord(dir)).toEqual({ version: 2, nextId: 3 });

		const restarted = new ArtifactManager(dir);
		const publishedId = await restarted.save("survived restart", "task");
		expect(publishedId).toBe("3");
		expect((await fs.readdir(dir)).sort()).toEqual([".artifact-sequence", "3.task.log"]);
		expect(await fs.readFile(path.join(dir, "3.task.log"), "utf8")).toBe("survived restart");
		expect(await readRecord(dir)).toEqual({ version: 2, nextId: 4 });
	});

	it("recovers from a crash after staging and unlinking the legacy sequence file without reusing IDs", async () => {
		const dir = await freshDir();
		await fs.writeFile(path.join(dir, "7.task.log"), "preserved artifact 7");
		await fs.mkdir(path.join(dir, ".artifact-id-10"));
		// Simulate crash right after unlink(.artifact-sequence) and before rename(.artifact-sequence.upgrade -> .artifact-sequence),
		// where the legacy sequence had already advanced to 15 and the interrupted explicit upgrade staged nextId 16.
		const stageDir = path.join(dir, ".artifact-sequence.upgrade");
		await fs.mkdir(stageDir);
		await fs.writeFile(path.join(stageDir, "record.json"), `${JSON.stringify({ version: 2, nextId: 16 })}\n`);
		await fs.writeFile(path.join(stageDir, ".record.json.99999.1.tmp"), "interrupted temp");

		const restarted = new ArtifactManager(dir);
		const nextId = await restarted.save("after crash recovery", "task");
		expect(nextId).toBe("16");
		expect(await readRecord(dir)).toEqual({ version: 2, nextId: 17 });
		await expect(fs.stat(stageDir)).rejects.toMatchObject({ code: "ENOENT" });
		expect(await fs.readdir(path.join(dir, SEQUENCE_FILE))).toEqual(["record.json"]);
		expect(await fs.readFile(path.join(dir, "7.task.log"), "utf8")).toBe("preserved artifact 7");
		expect(await fs.readFile(path.join(dir, "16.task.log"), "utf8")).toBe("after crash recovery");
		// Historical marker untouched, no new marker created.
		expect((await fs.stat(path.join(dir, ".artifact-id-10"))).isDirectory()).toBe(true);
		await expect(fs.stat(path.join(dir, ".artifact-id-16"))).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("recovers from a crash during upgrade staging before the legacy sequence file was unlinked", async () => {
		const dir = await freshDir();
		await fs.writeFile(path.join(dir, "4.task.log"), "artifact 4");
		await fs.mkdir(path.join(dir, ".artifact-id-4"));
		await fs.writeFile(path.join(dir, SEQUENCE_FILE), "12");
		// Interrupted staging created the upgrade dir and a partial temp file, without record.json.
		const stageDir = path.join(dir, ".artifact-sequence.upgrade");
		await fs.mkdir(stageDir);
		await fs.writeFile(path.join(stageDir, ".record.json.4242.1.tmp"), '{"version":2');

		const upgraded = upgradeArtifactStore(dir);
		expect(upgraded).toEqual({ version: 2, nextId: 12, alreadyUpgraded: false });
		await expect(fs.stat(stageDir)).rejects.toMatchObject({ code: "ENOENT" });
		expect(await fs.readdir(path.join(dir, SEQUENCE_FILE))).toEqual(["record.json"]);
		expect(await readRecord(dir)).toEqual({ version: 2, nextId: 12 });
		expect(new ArtifactManager(dir).allocateId()).toBe(12);
	});

	it("cleans up stray .record.json.*.tmp files inside an installed gate on upgrade and allocation recovery", async () => {
		const dir = await freshDir();
		upgradeArtifactStore(dir);
		const gateDir = path.join(dir, SEQUENCE_FILE);
		await fs.writeFile(path.join(gateDir, ".record.json.4242.1.tmp"), "stale temp 1");

		expect(upgradeArtifactStore(dir)).toEqual({ version: 2, nextId: 0, alreadyUpgraded: true });
		expect(await fs.readdir(gateDir)).toEqual(["record.json"]);

		await fs.writeFile(path.join(gateDir, ".record.json.4243.2.tmp"), "stale temp 2");
		expect(new ArtifactManager(dir).allocateId()).toBe(0);
		expect(await fs.readdir(gateDir)).toEqual(["record.json"]);
		expect(await readRecord(dir)).toEqual({ version: 2, nextId: 1 });
	});

	it("retires markers cleanly alongside concurrent allocateId() calls with zero compatibility or EPERM errors", async () => {
		const dir = await freshDir();
		const markerCount = 140;
		for (let i = 0; i < markerCount; i++) {
			await fs.mkdir(path.join(dir, `.artifact-id-${i}`));
		}
		await fs.writeFile(path.join(dir, SEQUENCE_FILE), String(markerCount));
		expect(upgradeArtifactStore(dir)).toEqual({ version: 2, nextId: markerCount, alreadyUpgraded: false });

		const manager = new ArtifactManager(dir);
		const allocatedIds: number[] = [];
		const realRmdir = fs.rmdir.bind(fs);

		// Interleave live allocateId() mutations concurrently with dryRun inspection.
		let dryRunning = true;
		const [dryReport] = await Promise.all([
			retireLegacyArtifactMarkers(dir, { dryRun: true }).finally(() => {
				dryRunning = false;
			}),
			(async () => {
				for (let i = 0; i < 20 && dryRunning; i++) {
					allocatedIds.push(manager.allocateId());
					await delay(0);
				}
			})(),
		]);

		expect(dryReport.dryRun).toBe(true);
		expect(dryReport.writeGateActive).toBe(true);
		expect(dryReport.eligible).toBe(markerCount);

		const rmdirSpy = vi.spyOn(fs, "rmdir").mockImplementation(async target => {
			// Allocate concurrently right before and right after each marker removal so
			// record.json is continuously replaced while retirement runs across checkpoints.
			allocatedIds.push(manager.allocateId());
			const result = await realRmdir(target);
			allocatedIds.push(manager.allocateId());
			return result;
		});

		let report: ArtifactMarkerRetirementReport;
		try {
			report = await retireLegacyArtifactMarkers(dir, { dryRun: false });
		} finally {
			rmdirSpy.mockRestore();
		}

		expect(report.dryRun).toBe(false);
		expect(report.writeGateActive).toBe(true);
		expect(report.retired).toBe(markerCount);
		expect(report.remaining).toBe(0);
		expect(allocatedIds.length).toBeGreaterThanOrEqual(markerCount * 2);
		expect(new Set(allocatedIds).size).toBe(allocatedIds.length);
		const expectedFloor = markerCount + allocatedIds.length;
		expect(await readRecord(dir)).toEqual({ version: 2, nextId: expectedFloor });
		expect(await fs.readdir(dir)).toEqual([SEQUENCE_FILE]);
		expect(new ArtifactManager(dir).allocateId()).toBe(expectedFloor);
	});

	it("retries transient Windows EPERM/EBUSY/EACCES rename denials on upgrade and record updates within strict bounds", async () => {
		const dir = await freshDir();
		await fs.writeFile(path.join(dir, SEQUENCE_FILE), "3");

		const sleepDelays: number[] = [];
		const sleepSpy = vi.spyOn(sleepUtils, "sleepSync").mockImplementation(ms => {
			sleepDelays.push(ms);
		});

		const realRenameSync = fsSync.renameSync.bind(fsSync);
		const upgradeCodes = ["EPERM", "EBUSY", "EACCES"] as const;
		let upgradeFaults = 0;
		const upgradeRenameSpy = vi.spyOn(fsSync, "renameSync").mockImplementation((from, to) => {
			if (String(to) === path.join(dir, SEQUENCE_FILE) && upgradeFaults < upgradeCodes.length) {
				const err = new Error(`synthetic windows upgrade ${upgradeCodes[upgradeFaults]}`) as NodeJS.ErrnoException;
				err.code = upgradeCodes[upgradeFaults];
				upgradeFaults++;
				throw err;
			}
			return realRenameSync(from, to);
		});

		try {
			const upgraded = withSimulatedWin32Sync(() => upgradeArtifactStore(dir));
			expect(upgraded).toEqual({ version: 2, nextId: 3, alreadyUpgraded: false });
			expect(upgradeFaults).toBe(3);
			expect(sleepDelays).toEqual([5, 10, 20]);
		} finally {
			upgradeRenameSpy.mockRestore();
		}

		// Transient EBUSY/EPERM on record.json update recovers cleanly.
		sleepDelays.length = 0;
		const manager = new ArtifactManager(dir);
		const recordPath = path.join(dir, SEQUENCE_FILE, "record.json");
		let recordFaults = 0;
		const recordRenameSpy = vi.spyOn(fsSync, "renameSync").mockImplementation((from, to) => {
			if (String(to) === recordPath && recordFaults < 2) {
				const code = recordFaults === 0 ? "EPERM" : "EBUSY";
				recordFaults++;
				const err = new Error(`synthetic windows record ${code}`) as NodeJS.ErrnoException;
				err.code = code;
				throw err;
			}
			return realRenameSync(from, to);
		});
		try {
			const allocated = withSimulatedWin32Sync(() => manager.allocateId());
			expect(allocated).toBe(3);
			expect(recordFaults).toBe(2);
			expect(sleepDelays).toEqual([5, 10]);
			expect(await readRecord(dir)).toEqual({ version: 2, nextId: 4 });
		} finally {
			recordRenameSpy.mockRestore();
		}

		// Persistent EPERM terminates within the retry bound and surfaces the original error.
		sleepDelays.length = 0;
		let persistentAttempts = 0;
		const persistentRenameSpy = vi.spyOn(fsSync, "renameSync").mockImplementation((from, to) => {
			if (String(to) === recordPath) {
				persistentAttempts++;
				const err = new Error("persistent windows EPERM") as NodeJS.ErrnoException;
				err.code = "EPERM";
				throw err;
			}
			return realRenameSync(from, to);
		});
		try {
			expect(() => withSimulatedWin32Sync(() => manager.allocateId())).toThrow(/persistent windows EPERM/);
			expect(persistentAttempts).toBeGreaterThanOrEqual(2);
			expect(persistentAttempts).toBeLessThanOrEqual(25);
			expect(sleepDelays.length).toBe(persistentAttempts - 1);
			// Record remains intact at previous value and no stray temp files survive.
			expect(await readRecord(dir)).toEqual({ version: 2, nextId: 4 });
			expect(await fs.readdir(path.join(dir, SEQUENCE_FILE))).toEqual(["record.json"]);
		} finally {
			persistentRenameSpy.mockRestore();
			sleepSpy.mockRestore();
		}
	});

	it("survives an interrupted marker retirement without reusing retired IDs or overwriting payloads", async () => {
		const dir = await freshDir();
		// Seed published logs 0..3 and markers 0..5 (so 4 and 5 are abandoned failed writes with no .log files).
		for (let i = 0; i <= 3; i++) {
			await fs.writeFile(path.join(dir, `${i}.task.log`), `payload-${i}`);
		}
		for (let i = 0; i <= 5; i++) {
			await fs.mkdir(path.join(dir, `.artifact-id-${i}`));
		}
		await fs.writeFile(path.join(dir, SEQUENCE_FILE), "6");

		upgradeArtifactStore(dir);

		// Interrupt retirement on the 3rd rmdir call (after 2 markers were already deleted).
		const realRmdir = fs.rmdir.bind(fs);
		let calls = 0;
		const rmdirSpy = vi.spyOn(fs, "rmdir").mockImplementation(async target => {
			calls++;
			if (calls === 3) {
				const err = new Error("synthetic crash mid-retirement") as NodeJS.ErrnoException;
				err.code = "EIO";
				throw err;
			}
			return realRmdir(target);
		});
		try {
			await expect(retireLegacyArtifactMarkers(dir, { dryRun: false })).rejects.toThrow(
				/synthetic crash mid-retirement/,
			);
		} finally {
			rmdirSpy.mockRestore();
		}

		// Two markers were removed and four remain; a restarted writer must allocate 6 (never 0, 1, 4, or 5).
		const postCrashId = await new ArtifactManager(dir).save("post-interruption", "task");
		expect(postCrashId).toBe("6");
		for (let i = 0; i <= 3; i++) {
			expect(await fs.readFile(path.join(dir, `${i}.task.log`), "utf8")).toBe(`payload-${i}`);
		}
		expect(await fs.readFile(path.join(dir, "6.task.log"), "utf8")).toBe("post-interruption");

		// Resuming retirement removes the remaining 4 legacy markers cleanly.
		const resumed = await retireLegacyArtifactMarkers(dir, { dryRun: false });
		expect(resumed).toMatchObject({
			dryRun: false,
			writeGateActive: true,
			upgraded: false,
			nextId: 7,
			totalMarkers: 4,
			eligible: 4,
			retired: 4,
			remaining: 0,
		});
		expect((await fs.readdir(dir)).sort()).toEqual([
			".artifact-sequence",
			"0.task.log",
			"1.task.log",
			"2.task.log",
			"3.task.log",
			"6.task.log",
		]);
	});

	it("defaults marker retirement to read-only dry-run and refuses live retirement without a write gate", async () => {
		const dir = await freshDir();
		await fs.writeFile(path.join(dir, "0.task.log"), "keep me");
		await fs.mkdir(path.join(dir, ".artifact-id-0"));
		await fs.mkdir(path.join(dir, ".artifact-id-1"));
		await fs.mkdir(path.join(dir, ".artifact-id-2"));
		await fs.writeFile(path.join(dir, ".artifact-id-2", "non-empty.txt"), "do not delete");
		const symlinkTarget = path.join(dir, "target-dir");
		await fs.mkdir(symlinkTarget);
		await fs.symlink(
			symlinkTarget,
			path.join(dir, ".artifact-id-3"),
			process.platform === "win32" ? "junction" : "dir",
		);
		await fs.writeFile(path.join(dir, SEQUENCE_FILE), "4");

		const beforeEntries = (await fs.readdir(dir)).sort();

		// Default call is dry-run: reports counts accurately and mutates nothing on disk.
		const dryReport = await retireLegacyArtifactMarkers(dir);
		expect(dryReport).toEqual({
			dir,
			dryRun: true,
			writeGateActive: false,
			upgraded: false,
			nextId: 4,
			totalMarkers: 4,
			eligible: 2,
			retired: 0,
			remaining: 4,
			skippedNonEmpty: 1,
			skippedUnsafe: 1,
			skippedAboveSequence: 0,
		});
		expect((await fs.readdir(dir)).sort()).toEqual(beforeEntries);
		expect((await fs.lstat(path.join(dir, SEQUENCE_FILE))).isFile()).toBe(true);

		// Live retirement without upgradeIfNeeded fails closed before removing anything.
		await expect(retireLegacyArtifactMarkers(dir, { dryRun: false })).rejects.toBeInstanceOf(
			ArtifactStoreCompatibilityError,
		);
		expect((await fs.readdir(dir)).sort()).toEqual(beforeEntries);

		// Explicit upgradeIfNeeded installs the write gate first, retires only safe empty markers,
		// and preserves non-empty directories and symlinks.
		const liveReport = await retireLegacyArtifactMarkers(dir, { dryRun: false, upgradeIfNeeded: true });
		expect(liveReport).toEqual({
			dir,
			dryRun: false,
			writeGateActive: true,
			upgraded: true,
			nextId: 4,
			totalMarkers: 4,
			eligible: 2,
			retired: 2,
			remaining: 2,
			skippedNonEmpty: 1,
			skippedUnsafe: 1,
			skippedAboveSequence: 0,
		});
		expect((await fs.lstat(path.join(dir, SEQUENCE_FILE))).isDirectory()).toBe(true);
		expect(await fs.readFile(path.join(dir, ".artifact-id-2", "non-empty.txt"), "utf8")).toBe("do not delete");
		expect((await fs.lstat(path.join(dir, ".artifact-id-3"))).isSymbolicLink()).toBe(true);
		expect((await fs.stat(symlinkTarget)).isDirectory()).toBe(true);
	});

	it("raises a stale v2 record above leftover markers before retiring them", async () => {
		const dir = await freshDir();
		await fs.mkdir(path.join(dir, SEQUENCE_FILE));
		await fs.writeFile(
			path.join(dir, SEQUENCE_FILE, "record.json"),
			`${JSON.stringify({ version: 2, nextId: 3 })}\n`,
		);
		await fs.mkdir(path.join(dir, ".artifact-id-8"));

		const report = await retireLegacyArtifactMarkers(dir, { dryRun: false });
		expect(report).toMatchObject({
			dryRun: false,
			writeGateActive: true,
			nextId: 9,
			retired: 1,
			remaining: 0,
		});
		expect(await readRecord(dir)).toEqual({ version: 2, nextId: 9 });
		expect(new ArtifactManager(dir).allocateId()).toBe(9);
	});

	it.each([
		["future store version", `${JSON.stringify({ version: 3, nextId: 10 })}\n`],
		["downgraded store version", `${JSON.stringify({ version: 1, nextId: 10 })}\n`],
		["extra schema field", `${JSON.stringify({ version: 2, nextId: 10, extra: true })}\n`],
		["negative nextId", `${JSON.stringify({ version: 2, nextId: -1 })}\n`],
		["corrupt JSON", "{not json"],
		["missing record", null],
	])("fails closed on incompatible or malformed v2 write gate (%s)", async (_label, content) => {
		const dir = await freshDir();
		const gateDir = path.join(dir, SEQUENCE_FILE);
		await fs.mkdir(gateDir);
		if (content !== null) {
			await fs.writeFile(path.join(gateDir, "record.json"), content);
		}
		await fs.mkdir(path.join(dir, ".artifact-id-0"));

		const manager = new ArtifactManager(dir);
		expect(() => manager.allocateId()).toThrow(ArtifactStoreCompatibilityError);
		await expect(manager.save("must fail", "task")).rejects.toBeInstanceOf(ArtifactStoreCompatibilityError);
		expect(() => upgradeArtifactStore(dir)).toThrow(ArtifactStoreCompatibilityError);
		await expect(retireLegacyArtifactMarkers(dir)).rejects.toBeInstanceOf(ArtifactStoreCompatibilityError);
		await expect(retireLegacyArtifactMarkers(dir, { dryRun: false, upgradeIfNeeded: true })).rejects.toBeInstanceOf(
			ArtifactStoreCompatibilityError,
		);
		// Store was not modified on rejection.
		expect((await fs.stat(path.join(dir, ".artifact-id-0"))).isDirectory()).toBe(true);
		if (content !== null) {
			expect(await fs.readFile(path.join(gateDir, "record.json"), "utf8")).toBe(content);
		}
	});

	it("restores record.json when removing a v2 write gate directory fails after unlinking the record", async () => {
		const dir = await freshDir();
		upgradeArtifactStore(dir);
		const manager = new ArtifactManager(dir);
		expect(manager.allocateId()).toBe(0);
		expect(manager.allocateId()).toBe(1);
		expect(await readRecord(dir)).toEqual({ version: 2, nextId: 2 });

		const gateDir = path.join(dir, SEQUENCE_FILE);
		const realRmdirSync = fsSync.rmdirSync.bind(fsSync);
		let recordMissingAtRmdir = false;
		const rmdirSpy = vi.spyOn(fsSync, "rmdirSync").mockImplementation(target => {
			if (path.resolve(String(target)) === path.resolve(gateDir)) {
				recordMissingAtRmdir = !fsSync.existsSync(path.join(gateDir, "record.json"));
				const err = new Error("simulated gate rmdir failure") as NodeJS.ErrnoException;
				err.code = "EIO";
				throw err;
			}
			realRmdirSync(target);
		});
		try {
			expect(() => removeArtifactStoreSequenceMetadata(dir)).toThrow("simulated gate rmdir failure");
		} finally {
			rmdirSpy.mockRestore();
		}

		expect(recordMissingAtRmdir).toBe(true);
		expect(await readRecord(dir)).toEqual({ version: 2, nextId: 2 });
		expect(new ArtifactManager(dir).allocateId()).toBe(2);
		expect(await readRecord(dir)).toEqual({ version: 2, nextId: 3 });
	});
});
