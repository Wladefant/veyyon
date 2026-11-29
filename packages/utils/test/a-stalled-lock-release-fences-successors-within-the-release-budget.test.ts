/**
 * WHY: concurrent subagent opens share a directory-wide relocation gate whose release stayed in
 * `phase=releasing` past the 15s in-process queue watchdog because the 2s busy budget was checked
 * only between outer retries, never bounded an in-flight filesystem call or transition restore,
 * and did not retry Windows sharing errors during transition removal or record release-step timing.
 *
 * Class closed: `handle.release()` settles within the 2s release budget, one deadline governs
 * retirement and transition work, in-process contenders (`acquireFileLock`, `tryWithFileLock`, and
 * sync liveness checks) stay fenced until any in-flight filesystem mutation settles and disk state
 * is verified, abandoned transitions from this process recover without waiting out the grace window,
 * and stall/failure diagnostics report per-step release timings across `RELEASE_STEPS`.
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

const { getLockPath, getTransitionPath, isLockStaleSync } = __internalsForTesting;

const ROOTS: string[] = [];
const PACE_CELL = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));

async function mkTarget(name: string): Promise<string> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "filelock-release-fence-"));
	ROOTS.push(root);
	return path.join(root, `${name}.json`);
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

	test("retries transient Windows EPERM during transition removal within the single 2s deadline", async () => {
		installFakeTime();
		const target = await mkTarget("transient-transition-removal");
		const lockPath = getLockPath(target);
		const transitionPath = getTransitionPath(lockPath);
		const transitionInfoPath = path.join(transitionPath, "info");
		const warnings: Array<{ message: string; fields: Record<string, unknown> }> = [];
		vi.spyOn(logger, "warn").mockImplementation((message: string, fields?: Record<string, unknown>) => {
			warnings.push({ message, fields: fields ?? {} });
		});

		const handle = await driveFakeTime(acquireFileLock(target));
		setPlatform("win32");
		const realUnlink = fs.unlink;
		const realRmdir = fs.rmdir;
		let unlinkAttempts = 0;
		let rmdirAttempts = 0;
		spyOn(fs, "unlink").mockImplementation(async filePath => {
			if (String(filePath) === transitionInfoPath) {
				unlinkAttempts += 1;
				if (unlinkAttempts < 3) throw windowsSharingError("unlink");
			}
			return realUnlink(filePath);
		});
		spyOn(fs, "rmdir").mockImplementation(async dirPath => {
			if (String(dirPath) === transitionPath) {
				rmdirAttempts += 1;
				if (rmdirAttempts < 3) throw windowsSharingError("rmdir", "EBUSY");
			}
			return realRmdir(dirPath);
		});

		await driveFakeTime(handle.release());
		expect(unlinkAttempts).toBe(3);
		expect(rmdirAttempts).toBe(3);
		expect(warnings).toEqual([]);
		expect(fsSync.existsSync(lockPath)).toBe(false);
		expect(fsSync.existsSync(transitionPath)).toBe(false);
	});

	test("enforces one 2s deadline across transition removal retries and recovers an abandoned transition", async () => {
		installFakeTime();
		const target = await mkTarget("abandoned-ownerless-transition");
		const lockPath = getLockPath(target);
		const transitionPath = getTransitionPath(lockPath);
		const warnings: Array<{ message: string; fields: Record<string, unknown> }> = [];
		vi.spyOn(logger, "warn").mockImplementation((message: string, fields?: Record<string, unknown>) => {
			warnings.push({ message, fields: fields ?? {} });
		});

		const handle = await driveFakeTime(acquireFileLock(target));
		setPlatform("win32");
		const realRmdir = fs.rmdir;
		const rmdirSpy = spyOn(fs, "rmdir").mockImplementation(async dirPath => {
			if (String(dirPath) === transitionPath) throw windowsSharingError("rmdir");
			return realRmdir(dirPath);
		});

		const startedAt = Date.now();
		await driveFakeTime(handle.release());
		const elapsedMs = Date.now() - startedAt;
		expect(elapsedMs).toBeGreaterThan(500);
		expect(elapsedMs).toBeLessThanOrEqual(2_050);
		expect(fsSync.existsSync(transitionPath)).toBe(true);
		expect(fsSync.existsSync(path.join(transitionPath, "info"))).toBe(false);

		const failure = warnings.find(entry => entry.message.includes("could not remove the lock"));
		expect(failure).toBeDefined();
		expect(Number(failure?.fields.releaseAttempts)).toBeGreaterThan(1);
		expect(typeof failure?.fields.releaseAgeMs).toBe("number");
		expect(failure?.fields.releaseStepsMs).toBeDefined();

		rmdirSpy.mockRestore();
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

		const startedAt = Date.now();
		await driveFakeTime(handle.release());
		expect(Date.now() - startedAt).toBeLessThan(1_500);
		expect(warnings).toEqual([]);
		expect(fsSync.existsSync(lockPath)).toBe(false);
		expect(fsSync.existsSync(transitionPath)).toBe(false);
	});

	test("sweeps every registered release step and surfaces active step timing on a stalled queue", async () => {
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

		const rmdirEntered = Promise.withResolvers<void>();
		const rmdirBarrier = Promise.withResolvers<void>();
		const realRmdir = fs.rmdir;
		let delayedOnce = false;
		spyOn(fs, "rmdir").mockImplementation(async dirPath => {
			if (!delayedOnce && String(dirPath) === transitionPath) {
				delayedOnce = true;
				rmdirEntered.resolve();
				await rmdirBarrier.promise;
			}
			return realRmdir(dirPath);
		});

		const holder = await driveFakeTime(
			acquireFileLock(target, {
				queueContext: { owner: "native-transcript", site: "native-transcript-open" },
			}),
		);
		let releasePromise: Promise<void> | undefined;
		try {
			releasePromise = holder.release();
			await driveFakeTime(rmdirEntered.promise);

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
				/in-process queue made no progress for 3000ms \(owner=native-transcript, site=native-transcript-open, ageMs=\d+, phase=releasing, releaseAgeMs=\d+, releaseAttempts=1, releaseStep=remove-transition, releaseStepMs=\d+; reap not attempted\)/,
			);

			const stallWarning = warnings.find(entry => entry.message.includes("in-process queue stalled"));
			expect(stallWarning).toBeDefined();
			expect(stallWarning?.fields.releaseStep).toBe("remove-transition");
			expect(stallWarning?.fields.releaseAttempts).toBe(1);
			expect(typeof stallWarning?.fields.releaseStepElapsedMs).toBe("number");
			const recordedSteps = stallWarning?.fields.releaseStepsMs as Record<string, number> | undefined;
			expect(recordedSteps).toBeDefined();
			expect(Object.keys(recordedSteps ?? {}).sort()).toEqual([...(releaseSteps ?? [])].sort());
			for (const step of releaseSteps ?? []) {
				expect(typeof recordedSteps?.[step]).toBe("number");
				expect(recordedSteps?.[step]).toBeGreaterThanOrEqual(0);
			}

			rmdirBarrier.resolve();
			const recovered = await driveFakeTime(
				acquireFileLock(target, { retries: 5, retryDelayMs: 10, queueWaitMs: 15_000 }),
			);
			await driveFakeTime(recovered.release());
			expect(fsSync.existsSync(lockPath)).toBe(false);
			expect(fsSync.existsSync(transitionPath)).toBe(false);
		} finally {
			rmdirBarrier.resolve();
			if (releasePromise !== undefined) await driveFakeTime(releasePromise.catch(() => {}));
		}
	});
});
