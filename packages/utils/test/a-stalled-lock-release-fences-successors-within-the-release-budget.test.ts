/**
 * WHY: concurrent subagent opens share a directory-wide relocation gate whose release stayed in
 * `phase=releasing` past the 15s in-process queue watchdog because the 2s busy budget was checked
 * only between outer retries, never bounded an in-flight filesystem call or transition restore,
 * and did not retry Windows sharing errors during transition removal or record release-step timing.
 *
 * Class closed: `handle.release()` settles within the 2s release budget, one deadline governs
 * retirement and transition work, in-process contenders (`acquireFileLock`, `tryWithFileLock`, and
 * sync liveness checks) stay fenced while shared lifecycle renames are unresolved, verified owner
 * releases detach into lease-scoped retirement slots so slow post-detach cleanup or read-only
 * claim probes cannot stall queued successors past the native gate wait or touch a successor's lease,
 * abandoned transitions from this process recover without waiting out the grace window, and
 * stall/failure diagnostics report per-step release timings across `RELEASE_STEPS`.
 * Gap: a lock held or actively mutated by another live OS process remains exclusive until that
 * process releases or exits.
 */
import { afterAll, afterEach, describe, expect, spyOn, test, vi } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { __internalsForTesting, acquireFileLock, type FileLockHandle, tryWithFileLock } from "../src/file-lock";
import * as logger from "../src/logger";
import { removeWithRetries } from "../src/temp";
import { driveFakeTime, installFakeTime } from "./helpers/fake-time";
import { restorePlatform, setPlatform } from "./helpers/platform-override";

const { getLockPath, getTransitionPath, isLockStaleSync, readLockInfo } = __internalsForTesting;

const ROOTS: string[] = [];
const PACE_CELL = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));

async function mkTarget(name: string): Promise<string> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "filelock-release-fence-"));
	ROOTS.push(root);
	return path.join(root, `${name}.json`);
}

async function seedDeadTransition(transitionPath: string): Promise<void> {
	await fs.mkdir(transitionPath);
	await fs.writeFile(
		path.join(transitionPath, "info"),
		JSON.stringify({
			version: 1,
			pid: 0x7fffffff,
			timestamp: 0,
			token: randomUUID(),
			processIdentity: null,
		}),
		{ mode: 0o600 },
	);
	vi.advanceTimersByTime(2_500);
}

function windowsSharingError(op: string, code: "EPERM" | "EACCES" | "EBUSY" = "EPERM"): Error {
	return Object.assign(new Error(`${code}: operation not permitted, ${op}`), { code });
}

async function advanceFakeTimeUntil(work: Promise<unknown>, maxFakeMs: number): Promise<boolean> {
	let settled = false;
	void work.then(
		() => {
			settled = true;
		},
		() => {
			settled = true;
		},
	);
	const maxSteps = Math.ceil(maxFakeMs / 10);
	for (let step = 0; step < maxSteps && !settled; step++) {
		Atomics.wait(PACE_CELL, 0, 0, 0.1);
		const turn = Promise.withResolvers<void>();
		setImmediate(turn.resolve);
		await turn.promise;
		if (!settled) vi.advanceTimersByTime(10);
	}
	return settled;
}

afterEach(() => {
	restorePlatform();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

afterAll(async () => {
	for (const root of ROOTS) await removeWithRetries(root).catch(() => {});
});

describe("bounded file-lock release and successor fencing", () => {
	test("settles handle.release() within 2s while fencing contenders until an in-flight rename finishes", async () => {
		installFakeTime();
		const target = await mkTarget("delayed-rename-fence");
		const lockPath = getLockPath(target);
		const transitionPath = getTransitionPath(lockPath);
		const renameEntered = Promise.withResolvers<void>();
		const renameBarrier = Promise.withResolvers<void>();
		const realRename = fs.rename;
		const realLstat = fs.lstat;
		let renameInFlight = false;
		let delayedOnce = false;
		let probesDuringRename = 0;

		const handle = await driveFakeTime(acquireFileLock(target));
		setPlatform("win32");
		spyOn(fs, "rename").mockImplementation(async (source, destination) => {
			if (!delayedOnce && String(source) === lockPath && String(destination) === transitionPath) {
				delayedOnce = true;
				renameInFlight = true;
				renameEntered.resolve();
				try {
					await renameBarrier.promise;
				} finally {
					renameInFlight = false;
				}
			}
			return realRename(source, destination);
		});
		const observeLstat = (...args: Parameters<typeof realLstat>) => {
			if (renameInFlight && String(args[0]) === transitionPath) probesDuringRename += 1;
			return realLstat(...args);
		};
		spyOn(fs, "lstat").mockImplementation(observeLstat as typeof realLstat);

		let releasePromise: Promise<void> | undefined;
		let successorPromise: Promise<FileLockHandle> | undefined;
		let successorEntered = false;
		try {
			releasePromise = handle.release();
			await driveFakeTime(renameEntered.promise);

			successorPromise = acquireFileLock(target, { queueWaitMs: 15_000 }).then(nextHandle => {
				successorEntered = true;
				return nextHandle;
			});

			const releaseSettled = await advanceFakeTimeUntil(releasePromise, 2_500);
			expect(releaseSettled).toBe(true);
			await driveFakeTime(releasePromise);

			vi.advanceTimersByTime(50);
			await fs.stat(target).catch(() => {});
			expect(successorEntered).toBe(false);
			expect(await driveFakeTime(tryWithFileLock(target, async () => "contender"))).toEqual({ acquired: false });
			expect(probesDuringRename).toBe(0);
			expect(isLockStaleSync(lockPath, 0)).toBe(false);

			renameBarrier.resolve();
			const successorHandle = await driveFakeTime(successorPromise);
			expect(successorEntered).toBe(true);
			await driveFakeTime(successorHandle.release());
			expect(fsSync.existsSync(lockPath)).toBe(false);
			expect(fsSync.existsSync(transitionPath)).toBe(false);
		} finally {
			renameBarrier.resolve();
			const pending: Promise<unknown>[] = [];
			if (releasePromise !== undefined) pending.push(releasePromise);
			if (successorPromise !== undefined) {
				pending.push(successorPromise.then(nextHandle => nextHandle.release()));
			}
			await driveFakeTime(Promise.allSettled(pending));
		}
	});

	test("retries transient Windows sharing errors across detach and removal within the 2s deadline", async () => {
		installFakeTime();
		const target = await mkTarget("transient-transition-removal");
		const lockPath = getLockPath(target);
		const transitionPath = getTransitionPath(lockPath);
		const retiredPrefix = `${lockPath}.retired-`;
		const warnings: Array<{ message: string; fields: Record<string, unknown> }> = [];
		vi.spyOn(logger, "warn").mockImplementation((message: string, fields?: Record<string, unknown>) => {
			warnings.push({ message, fields: fields ?? {} });
		});

		const handle = await driveFakeTime(acquireFileLock(target));
		setPlatform("win32");
		const realRename = fs.rename;
		const realUnlink = fs.unlink;
		const realRmdir = fs.rmdir;
		let detachAttempts = 0;
		let unlinkAttempts = 0;
		let rmdirAttempts = 0;
		spyOn(fs, "rename").mockImplementation(async (from, to) => {
			if (String(from) === transitionPath && String(to).startsWith(retiredPrefix)) {
				detachAttempts += 1;
				if (detachAttempts < 3) throw windowsSharingError("rename", "EACCES");
			}
			return realRename(from, to);
		});
		spyOn(fs, "unlink").mockImplementation(async filePath => {
			const file = String(filePath);
			if (file.startsWith(retiredPrefix) && path.basename(file) === "info") {
				unlinkAttempts += 1;
				if (unlinkAttempts < 3) throw windowsSharingError("unlink");
			}
			return realUnlink(filePath);
		});
		spyOn(fs, "rmdir").mockImplementation(async dirPath => {
			const dir = String(dirPath);
			if (dir.startsWith(retiredPrefix) && path.basename(dir) === "lease") {
				rmdirAttempts += 1;
				if (rmdirAttempts < 3) throw windowsSharingError("rmdir", "EBUSY");
			}
			return realRmdir(dirPath);
		});

		await driveFakeTime(handle.release());
		expect(detachAttempts).toBe(3);
		expect(unlinkAttempts).toBe(3);
		expect(rmdirAttempts).toBe(3);
		expect(warnings).toEqual([]);
		expect(fsSync.existsSync(lockPath)).toBe(false);
		expect(fsSync.existsSync(transitionPath)).toBe(false);
		expect(fsSync.readdirSync(path.dirname(lockPath)).filter(name => name.includes(".lock"))).toEqual([]);
	});

	test("enforces one 2s deadline across detach retries and recovers an abandoned transition", async () => {
		installFakeTime();
		const target = await mkTarget("abandoned-shared-transition");
		const lockPath = getLockPath(target);
		const transitionPath = getTransitionPath(lockPath);
		const retiredPrefix = `${lockPath}.retired-`;
		const warnings: Array<{ message: string; fields: Record<string, unknown> }> = [];
		vi.spyOn(logger, "warn").mockImplementation((message: string, fields?: Record<string, unknown>) => {
			warnings.push({ message, fields: fields ?? {} });
		});

		const handle = await driveFakeTime(acquireFileLock(target));
		setPlatform("win32");
		const realRename = fs.rename;
		const renameSpy = spyOn(fs, "rename").mockImplementation(async (from, to) => {
			if (String(from) === transitionPath && String(to).startsWith(retiredPrefix)) {
				throw windowsSharingError("rename");
			}
			return realRename(from, to);
		});

		const startedAt = Date.now();
		await driveFakeTime(handle.release());
		const elapsedMs = Date.now() - startedAt;
		expect(elapsedMs).toBeGreaterThan(500);
		expect(elapsedMs).toBeLessThanOrEqual(2_050);
		expect(fsSync.existsSync(transitionPath)).toBe(true);

		const failure = warnings.find(entry => entry.message.includes("could not remove the lock"));
		expect(failure).toBeDefined();
		expect(Number(failure?.fields.releaseAttempts)).toBeGreaterThan(1);
		expect(typeof failure?.fields.releaseAgeMs).toBe("number");
		expect(failure?.fields.releaseStepsMs).toBeDefined();

		renameSpy.mockRestore();
		const transitionStat = await fs.lstat(transitionPath);
		const dateSpy = vi.spyOn(Date, "now").mockReturnValue(Math.ceil(transitionStat.ctimeMs) + 100);
		try {
			const next = await driveFakeTime(acquireFileLock(target, { retries: 1, retryDelayMs: 0 }));
			await driveFakeTime(next.release());
		} finally {
			dateSpy.mockRestore();
		}
		expect(fsSync.existsSync(lockPath)).toBe(false);
		expect(fsSync.existsSync(transitionPath)).toBe(false);
	});

	test("keeps lock paths free when detached lease removal exhausts the 2s Windows retry budget", async () => {
		installFakeTime();
		const target = await mkTarget("failed-detached-removal");
		const lockPath = getLockPath(target);
		const transitionPath = getTransitionPath(lockPath);
		const retiredPrefix = `${lockPath}.retired-`;
		const warnings: Array<{ message: string; fields: Record<string, unknown> }> = [];
		vi.spyOn(logger, "warn").mockImplementation((message: string, fields?: Record<string, unknown>) => {
			warnings.push({ message, fields: fields ?? {} });
		});

		const handle = await driveFakeTime(acquireFileLock(target));
		setPlatform("win32");
		const realRmdir = fs.rmdir;
		let blockedLeasePath: string | undefined;
		const rmdirSpy = spyOn(fs, "rmdir").mockImplementation(async dirPath => {
			const dir = String(dirPath);
			if (
				(blockedLeasePath === undefined && dir.startsWith(retiredPrefix) && path.basename(dir) === "lease") ||
				dir === blockedLeasePath
			) {
				blockedLeasePath = dir;
				throw windowsSharingError("rmdir");
			}
			return realRmdir(dirPath);
		});

		const startedAt = Date.now();
		await driveFakeTime(handle.release());
		const elapsedMs = Date.now() - startedAt;
		expect(elapsedMs).toBeGreaterThan(500);
		expect(elapsedMs).toBeLessThanOrEqual(2_050);
		expect(fsSync.existsSync(lockPath)).toBe(false);
		expect(fsSync.existsSync(transitionPath)).toBe(false);
		expect(blockedLeasePath).toBeDefined();
		expect(fsSync.existsSync(blockedLeasePath!)).toBe(true);

		// Even while the old detached lease still rejects rmdir, a successor takes and releases its own lease cleanly.
		const next = await driveFakeTime(acquireFileLock(target, { retries: 1, retryDelayMs: 0 }));
		await driveFakeTime(next.release());
		expect(fsSync.existsSync(lockPath)).toBe(false);
		expect(fsSync.existsSync(transitionPath)).toBe(false);
		expect(warnings.some(entry => entry.message.includes("could not remove the lock"))).toBe(true);
		rmdirSpy.mockRestore();
	});

	test("clears a dead transition blocking release instead of spinning until the busy budget expires", async () => {
		installFakeTime();
		const target = await mkTarget("dead-transition-blocking-release");
		const lockPath = getLockPath(target);
		const transitionPath = getTransitionPath(lockPath);
		const warnings: Array<{ message: string; fields: Record<string, unknown> }> = [];
		vi.spyOn(logger, "warn").mockImplementation((message: string, fields?: Record<string, unknown>) => {
			warnings.push({ message, fields: fields ?? {} });
		});

		const handle = await driveFakeTime(acquireFileLock(target));
		await seedDeadTransition(transitionPath);

		const startedAt = Date.now();
		await driveFakeTime(handle.release());
		expect(Date.now() - startedAt).toBeLessThan(1_500);
		expect(warnings).toEqual([]);
		expect(fsSync.existsSync(lockPath)).toBe(false);
		expect(fsSync.existsSync(transitionPath)).toBe(false);
	});

	test("sweeps every registered release step and surfaces active step timing on a stalled shared rename", async () => {
		const releaseSteps = Reflect.get(__internalsForTesting, "RELEASE_STEPS") as readonly string[] | undefined;
		expect(Array.isArray(releaseSteps)).toBe(true);
		expect((releaseSteps ?? []).length).toBeGreaterThanOrEqual(7);

		installFakeTime();
		const target = await mkTarget("stalled-release-step-timing");
		const lockPath = getLockPath(target);
		const transitionPath = getTransitionPath(lockPath);
		const warnings: Array<{ message: string; fields: Record<string, unknown> }> = [];
		vi.spyOn(logger, "warn").mockImplementation((message: string, fields?: Record<string, unknown>) => {
			warnings.push({ message, fields: fields ?? {} });
		});

		const renameEntered = Promise.withResolvers<void>();
		const renameBarrier = Promise.withResolvers<void>();
		const realRename = fs.rename;
		let delayedOnce = false;
		spyOn(fs, "rename").mockImplementation(async (from, to) => {
			if (!delayedOnce && String(from) === lockPath && String(to) === transitionPath) {
				delayedOnce = true;
				renameEntered.resolve();
				await renameBarrier.promise;
			}
			return realRename(from, to);
		});

		const holder = await driveFakeTime(
			acquireFileLock(target, {
				queueContext: { owner: "native-transcript", site: "native-transcript-open" },
			}),
		);
		let releasePromise: Promise<void> | undefined;
		try {
			releasePromise = holder.release();
			await driveFakeTime(renameEntered.promise);

			const waiterOutcome = acquireFileLock(target, { queueWaitMs: 3_000 }).then(
				async acquired => {
					await acquired.release();
					return { ok: true as const, error: undefined };
				},
				(error: unknown) => ({ ok: false as const, error }),
			);

			await driveFakeTime(releasePromise);
			const settledWaiter = await driveFakeTime(waiterOutcome);
			expect(settledWaiter.ok).toBe(false);
			expect(String(settledWaiter.error)).toMatch(
				/in-process queue made no progress for 3000ms \(owner=native-transcript, site=native-transcript-open, ageMs=\d+, phase=releasing, releaseAgeMs=\d+, releaseAttempts=1, releaseStep=claim-transition, releaseStepMs=\d+; reap not attempted\)/,
			);

			const stallWarning = warnings.find(entry => entry.message.includes("in-process queue stalled"));
			expect(stallWarning).toBeDefined();
			expect(stallWarning?.fields.releaseStep).toBe("claim-transition");
			expect(stallWarning?.fields.releaseAttempts).toBe(1);
			expect(typeof stallWarning?.fields.releaseStepElapsedMs).toBe("number");
			const recordedSteps = stallWarning?.fields.releaseStepsMs as Record<string, number> | undefined;
			expect(recordedSteps).toBeDefined();
			expect(Object.keys(recordedSteps ?? {}).sort()).toEqual([...(releaseSteps ?? [])].sort());
			for (const step of releaseSteps ?? []) {
				expect(typeof recordedSteps?.[step]).toBe("number");
				expect(recordedSteps?.[step]).toBeGreaterThanOrEqual(0);
			}

			renameBarrier.resolve();
			const recovered = await driveFakeTime(
				acquireFileLock(target, { retries: 5, retryDelayMs: 10, queueWaitMs: 15_000 }),
			);
			await driveFakeTime(recovered.release());
			expect(fsSync.existsSync(lockPath)).toBe(false);
			expect(fsSync.existsSync(transitionPath)).toBe(false);
		} finally {
			renameBarrier.resolve();
			if (releasePromise !== undefined) await driveFakeTime(releasePromise.catch(() => {}));
		}
	});

	test("hands off to successors when detached rmdir stalls past 15s without touching successor lease", async () => {
		installFakeTime();
		const target = await mkTarget("detached-rmdir-past-15s");
		const lockPath = getLockPath(target);
		const transitionPath = getTransitionPath(lockPath);
		const retiredPrefix = `${lockPath}.retired-`;

		const rmdirEntered = Promise.withResolvers<void>();
		const rmdirBarrier = Promise.withResolvers<void>();
		const rmdirFinished = Promise.withResolvers<void>();
		const realRmdir = fs.rmdir;
		let stalledLeasePath: string | undefined;
		let stalledSlotPath: string | undefined;
		let rmdirCompleted = false;
		spyOn(fs, "rmdir").mockImplementation(async dirPath => {
			const dir = String(dirPath);
			if (stalledLeasePath === undefined && dir.startsWith(retiredPrefix) && path.basename(dir) === "lease") {
				stalledLeasePath = dir;
				stalledSlotPath = path.dirname(dir);
				rmdirEntered.resolve();
				await rmdirBarrier.promise;
				try {
					return await realRmdir(dirPath);
				} finally {
					rmdirCompleted = true;
					rmdirFinished.resolve();
				}
			}
			return realRmdir(dirPath);
		});

		const holder = await driveFakeTime(
			acquireFileLock(target, {
				queueContext: { owner: "native-transcript", site: "native-transcript-open" },
			}),
		);
		let releasePromise: Promise<void> | undefined;
		let successorHandle: FileLockHandle | undefined;
		try {
			releasePromise = holder.release();
			await driveFakeTime(rmdirEntered.promise);
			const startedAt = Date.now();

			const successorPromise = acquireFileLock(target, { queueWaitMs: 15_000 });
			await driveFakeTime(releasePromise);
			successorHandle = await driveFakeTime(successorPromise);
			expect(rmdirCompleted).toBe(false);

			// Hold the old detached rmdir pending across the 15s native queue wait while successor holds its live lease.
			const successorInfoBefore = await readLockInfo(lockPath);
			const successorStatBefore = await fs.lstat(lockPath);
			expect(successorInfoBefore).not.toBeNull();
			expect(await advanceFakeTimeUntil(new Promise<void>(() => {}), 15_500)).toBe(false);
			expect(Date.now() - startedAt).toBeGreaterThanOrEqual(15_500);
			expect(rmdirCompleted).toBe(false);

			// Now let the late retirement complete while successor still holds its live lock.
			rmdirBarrier.resolve();
			await driveFakeTime(rmdirFinished.promise);
			expect(rmdirCompleted).toBe(true);
			// Allow the old release's finally block to remove its empty private slot.
			await driveFakeTime(
				(async () => {
					for (let attempt = 0; attempt < 200; attempt++) {
						if (stalledSlotPath && !fsSync.existsSync(stalledSlotPath)) return;
						const turn = Promise.withResolvers<void>();
						setImmediate(turn.resolve);
						await turn.promise;
					}
				})(),
			);

			expect(stalledLeasePath && fsSync.existsSync(stalledLeasePath)).toBe(false);
			expect(stalledSlotPath && fsSync.existsSync(stalledSlotPath)).toBe(false);
			const successorInfoAfter = await readLockInfo(lockPath);
			const successorStatAfter = await fs.lstat(lockPath);
			expect(successorInfoAfter?.token).toBe(successorInfoBefore?.token);
			expect(successorStatAfter.ino).toBe(successorStatBefore.ino);

			await driveFakeTime(successorHandle.release());
			successorHandle = undefined;
			expect(fsSync.existsSync(lockPath)).toBe(false);
			expect(fsSync.existsSync(transitionPath)).toBe(false);
			expect(fsSync.readdirSync(path.dirname(lockPath)).filter(name => name.includes(".lock"))).toEqual([]);
		} finally {
			rmdirBarrier.resolve();
			if (successorHandle !== undefined) await driveFakeTime(successorHandle.release().catch(() => {}));
			if (releasePromise !== undefined) await driveFakeTime(releasePromise.catch(() => {}));
		}
	});

	test("abandons a pre-rename probe stalled past 15s without touching the successor lease", async () => {
		installFakeTime();
		const target = await mkTarget("stalled-pre-rename-probe");
		const lockPath = getLockPath(target);
		const transitionPath = getTransitionPath(lockPath);
		const warnings: Array<{ message: string; fields: Record<string, unknown> }> = [];
		vi.spyOn(logger, "warn").mockImplementation((message: string, fields?: Record<string, unknown>) => {
			warnings.push({ message, fields: fields ?? {} });
		});

		const holder = await driveFakeTime(
			acquireFileLock(target, {
				queueContext: { owner: "native-transcript", site: "native-transcript-open" },
			}),
		);

		const probeEntered = Promise.withResolvers<void>();
		const probeBarrier = Promise.withResolvers<void>();
		const probeFinished = Promise.withResolvers<void>();
		const realLstat = fs.lstat;
		let probeBlockedOnce = false;
		let probeCompleted = false;
		const observeLstat = async (...args: Parameters<typeof realLstat>) => {
			if (!probeBlockedOnce && String(args[0]) === lockPath) {
				probeBlockedOnce = true;
				probeEntered.resolve();
				await probeBarrier.promise;
				try {
					return await realLstat(...args);
				} finally {
					probeCompleted = true;
					probeFinished.resolve();
				}
			}
			return realLstat(...args);
		};
		spyOn(fs, "lstat").mockImplementation(observeLstat as typeof realLstat);

		let releasePromise: Promise<void> | undefined;
		let successorHandle: FileLockHandle | undefined;
		try {
			releasePromise = holder.release();
			await driveFakeTime(probeEntered.promise);
			const startedAt = Date.now();

			const successorPromise = acquireFileLock(target, { queueWaitMs: 15_000 });
			await driveFakeTime(releasePromise);
			successorHandle = await driveFakeTime(successorPromise);
			expect(probeCompleted).toBe(false);

			const successorInfoBefore = await readLockInfo(lockPath);
			const successorStatBefore = await realLstat(lockPath);
			expect(successorInfoBefore).not.toBeNull();

			expect(await advanceFakeTimeUntil(new Promise<void>(() => {}), 15_500)).toBe(false);
			expect(Date.now() - startedAt).toBeGreaterThanOrEqual(15_500);
			expect(probeCompleted).toBe(false);

			// Resume the old stalled probe while successor holds its own live lock.
			probeBarrier.resolve();
			await driveFakeTime(probeFinished.promise);
			// Flush microtasks so the late release returns cleanly without renaming lockPath.
			for (let step = 0; step < 20; step++) {
				const tick = Promise.withResolvers<void>();
				setImmediate(tick.resolve);
				await tick.promise;
			}

			const successorInfoAfter = await readLockInfo(lockPath);
			const successorStatAfter = await realLstat(lockPath);
			expect(successorInfoAfter?.token).toBe(successorInfoBefore?.token);
			expect(successorStatAfter.ino).toBe(successorStatBefore.ino);
			expect(warnings.filter(entry => entry.message.includes("taken by another process"))).toEqual([]);

			await driveFakeTime(successorHandle.release());
			successorHandle = undefined;
			expect(fsSync.existsSync(lockPath)).toBe(false);
			expect(fsSync.existsSync(transitionPath)).toBe(false);
			expect(fsSync.readdirSync(path.dirname(lockPath)).filter(name => name.includes(".lock"))).toEqual([]);
		} finally {
			probeBarrier.resolve();
			if (successorHandle !== undefined) await driveFakeTime(successorHandle.release().catch(() => {}));
			if (releasePromise !== undefined) await driveFakeTime(releasePromise.catch(() => {}));
		}
	});

	test.each([
		"post-claim verification",
		"pre-detach parent check",
		"detach retry read",
		"busy claim recovery read",
		"recovery read after unlink",
	])(
		"hands off a stalled %s without a late shared mutation",
		async probe => {
			installFakeTime();
			const target = await mkTarget("stalled-post-claim-probe");
			const lockPath = getLockPath(target);
			const transitionPath = getTransitionPath(lockPath);
			const holder = await driveFakeTime(acquireFileLock(target));
			setPlatform("win32");
			const probeEntered = Promise.withResolvers<void>();
			const probeBarrier = Promise.withResolvers<void>();
			const oldSlotRemoved = Promise.withResolvers<void>();
			const realRename = fs.rename;
			const realRmdir = fs.rmdir;
			let claimRenamed = false;
			let lateSharedMutation = false;
			let resumed = false;
			let rejectedRename = false;
			if (probe === "pre-detach parent check") {
				const realLstat = fs.lstat;
				const parentPath = path.dirname(lockPath);
				let postClaimParentReads = 0;
				const observeLstat = async (...args: Parameters<typeof realLstat>) => {
					const stat = await realLstat(...args);
					// The first parent read verifies the claim. The second precedes detach.
					if (claimRenamed && String(args[0]) === parentPath && ++postClaimParentReads === 2) {
						probeEntered.resolve();
						await probeBarrier.promise;
					}
					return stat;
				};
				spyOn(fs, "lstat").mockImplementation(observeLstat as typeof realLstat);
			} else if (probe === "recovery read after unlink") {
				await seedDeadTransition(transitionPath);
				const infoPath = path.join(transitionPath, "info");
				const realUnlink = fs.unlink;
				const realLstat = fs.lstat;
				let removedInfo = false;
				let stalled = false;
				spyOn(fs, "unlink").mockImplementation(async file => {
					await realUnlink(file);
					if (String(file) === infoPath) removedInfo = true;
				});
				const observeLstat = async (...args: Parameters<typeof realLstat>) => {
					if (removedInfo && !stalled && String(args[0]) === path.dirname(transitionPath)) {
						stalled = true;
						probeEntered.resolve();
						await probeBarrier.promise;
					}
					return realLstat(...args);
				};
				spyOn(fs, "lstat").mockImplementation(observeLstat as typeof realLstat);
			} else if (probe === "detach retry read" || probe === "busy claim recovery read") {
				const realLstat = fs.lstat;
				let stalled = false;
				const observeLstat = async (...args: Parameters<typeof realLstat>) => {
					if (rejectedRename && !stalled && String(args[0]) === transitionPath) {
						stalled = true;
						probeEntered.resolve();
						await probeBarrier.promise;
					}
					return realLstat(...args);
				};
				spyOn(fs, "lstat").mockImplementation(observeLstat as typeof realLstat);
			} else {
				const realOpen = fs.open;
				let stalled = false;
				spyOn(fs, "open").mockImplementation(async (...args) => {
					const file = await realOpen(...args);
					if (!stalled && String(args[0]) === path.join(transitionPath, "info")) {
						stalled = true;
						const close = file.close.bind(file);
						spyOn(file, "close").mockImplementation(async () => {
							// Keep the completed observation pending without holding a file open.
							await close();
							probeEntered.resolve();
							await probeBarrier.promise;
						});
					}
					return file;
				});
			}
			spyOn(fs, "rename").mockImplementation(async (from, to) => {
				if (resumed && (String(from) === transitionPath || String(from) === lockPath)) lateSharedMutation = true;
				if (!rejectedRename) {
					const busyClaim = probe === "busy claim recovery read" && String(from) === lockPath;
					const busyDetach = probe === "detach retry read" && String(from) === transitionPath;
					if (busyClaim || busyDetach) {
						rejectedRename = true;
						throw windowsSharingError("rename", "EACCES");
					}
				}
				await realRename(from, to);
				if (String(from) === lockPath && String(to) === transitionPath) claimRenamed = true;
			});
			spyOn(fs, "rmdir").mockImplementation(async dirPath => {
				if (resumed && String(dirPath) === transitionPath) lateSharedMutation = true;
				try {
					await realRmdir(dirPath);
				} finally {
					if (String(dirPath).startsWith(`${lockPath}.retired-`)) oldSlotRemoved.resolve();
				}
			});

			const release = holder.release();
			let successor: FileLockHandle | undefined;
			try {
				await driveFakeTime(probeEntered.promise);
				expect(fsSync.existsSync(lockPath)).toBe(
					probe === "busy claim recovery read" || probe === "recovery read after unlink",
				);
				expect(fsSync.existsSync(transitionPath)).toBe(probe !== "busy claim recovery read");

				const waiting = acquireFileLock(target, { queueWaitMs: 15_000 });
				await driveFakeTime(release);
				successor = await driveFakeTime(waiting);
				const successorInfo = await readLockInfo(lockPath);
				expect(successorInfo).not.toBeNull();
				vi.advanceTimersByTime(15_000);

				resumed = true;
				probeBarrier.resolve();
				await driveFakeTime(oldSlotRemoved.promise);
				expect(lateSharedMutation).toBe(false);
				expect(await readLockInfo(lockPath)).toEqual(successorInfo);
				expect(fsSync.existsSync(transitionPath)).toBe(false);
			} finally {
				probeBarrier.resolve();
				await driveFakeTime(oldSlotRemoved.promise);
				if (successor) await driveFakeTime(successor.release());
			}
		},
	);
});
