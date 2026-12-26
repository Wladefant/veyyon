/**
 * WHY: on Windows, a short host stall (8,051 ms observed in #1183) exceeded the old 5-second
 * in-process lane admission queue budget and failed queued native lane spawns while the active
 * holder was still live. After the shared lane ledger was replaced by per-process capacity plus
 * the native transcript relocation gate (`NATIVE_OPEN_GATE_OPTIONS`, `queueWaitMs: 15_000`),
 * cross-platform and Windows fixtures still need to prove that a queued lane survives a stall
 * longer than the old 5-second budget and that a hard timeout reports owner and phase without
 * clearing the live holder's on-disk lock.
 *
 * Class closed: a native transcript open queued behind a live holder survives a host stall longer
 * than the old 5-second budget and starts cleanly once the holder finishes; a hard queue timeout
 * raises `FileLockQueueTimeoutError` and logs a warning naming the holder's `owner` and `phase`
 * with `reap not attempted` while leaving the live holder's on-disk lock inode and owner record
 * untouched.
 * Gap: on non-Windows runners the real-clock NTFS `Atomics.wait` case skips and coverage relies on
 * the deterministic fake-clock cases exercising the same relocation-gate queue and on-disk lock
 * invariants.
 */
import { afterEach, describe, expect, it, spyOn, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import { logger, TempDir } from "@veyyon/utils";
import { acquireFileLock, FileLockQueueTimeoutError } from "@veyyon/utils/file-lock";
import { driveFakeTime, installFakeTime } from "../../../utils/test/helpers/fake-time";

interface OwnerRecord {
	version: number;
	pid: number;
	timestamp: number;
	token: string;
	processIdentity: string | null;
}

const PACE_CELL = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));

async function readOwnerRecord(lockPath: string): Promise<OwnerRecord> {
	return JSON.parse(await fs.readFile(path.join(lockPath, "info"), "utf8")) as OwnerRecord;
}

async function waitForRealIoCondition(predicate: () => boolean, maxTurns = 5_000): Promise<boolean> {
	for (let step = 0; step < maxTurns; step++) {
		if (predicate()) return true;
		Atomics.wait(PACE_CELL, 0, 0, 1);
		const turn = Promise.withResolvers<void>();
		setImmediate(turn.resolve);
		await turn.promise;
	}
	return predicate();
}

async function flushRealIoUntilSettled<T>(work: Promise<T>, maxTurns = 5_000): Promise<T> {
	let settled = false;
	const outcome = work.then(
		value => ({ ok: true as const, value }),
		(error: unknown) => ({ ok: false as const, error }),
	);
	void outcome.then(() => {
		settled = true;
	});
	const done = await waitForRealIoCondition(() => settled, maxTurns);
	if (!done) {
		throw new Error(`work did not settle within ${maxTurns} real I/O turns`);
	}
	const result = await outcome;
	if (!result.ok) throw result.error;
	return result.value;
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe("native lane admission survives short host stalls", () => {
	it("admits a queued native lane after a live holder stalls past the old 5-second budget", async () => {
		const dir = TempDir.createSync("native-lane-host-stall-recover-");
		const artifactsDir = dir.join("artifacts");
		await fs.mkdir(artifactsDir, { recursive: true });
		const canonicalDir = await fs.realpath(artifactsDir);
		const ownerDir = `${canonicalDir}.native-owners`;
		const gateLockPath = `${canonicalDir}.native-relocation.lock`;
		const firstOwnerLock = path.join(ownerDir, "child-1.jsonl.lock");

		const holdEntered = Promise.withResolvers<void>();
		const holdBarrier = Promise.withResolvers<void>();
		const realRename = fs.rename;
		let pausedFirstOwner = false;
		const openedManagers: SessionManager[] = [];
		const pendingOpens: Promise<unknown>[] = [];

		const openLane = (name: string) => {
			const opening = SessionManager.open(path.join(canonicalDir, name), undefined, undefined, {
				initialCwd: dir.path(),
				suppressBreadcrumb: true,
				exclusiveOwner: true,
				requireNew: true,
			}).then(manager => {
				openedManagers.push(manager);
				return manager;
			});
			pendingOpens.push(opening.catch(() => undefined));
			return opening;
		};

		try {
			installFakeTime();
			spyOn(fs, "rename").mockImplementation(async (from, to) => {
				if (!pausedFirstOwner && String(to) === firstOwnerLock) {
					pausedFirstOwner = true;
					holdEntered.resolve();
					await holdBarrier.promise;
				}
				return realRename(from, to);
			});

			const lane1Open = openLane("child-1.jsonl");
			await flushRealIoUntilSettled(holdEntered.promise);
			expect(vi.getTimerCount()).toBe(0);
			const gateInfoBefore = await readOwnerRecord(gateLockPath);
			expect(gateInfoBefore.pid).toBe(process.pid);

			let lane2Settled = false;
			const lane2Open = openLane("child-2.jsonl");
			void lane2Open.then(
				() => {
					lane2Settled = true;
				},
				() => {
					lane2Settled = true;
				},
			);

			expect(await waitForRealIoCondition(() => vi.getTimerCount() > 0)).toBe(true);

			// Stall for 8,051 ms (the reported Windows event-loop stall, past the old 5s budget).
			vi.advanceTimersByTime(8_051);
			for (let turn = 0; turn < 5; turn++) {
				const tick = Promise.withResolvers<void>();
				setImmediate(tick.resolve);
				await tick.promise;
			}
			expect(lane2Settled).toBe(false);
			expect(vi.getTimerCount()).toBe(1);
			expect(await readOwnerRecord(gateLockPath)).toEqual(gateInfoBefore);

			holdBarrier.resolve();
			const [lane1, lane2] = await flushRealIoUntilSettled(Promise.all([lane1Open, lane2Open]));
			await flushRealIoUntilSettled(Promise.all([lane1.ensureOnDisk(), lane2.ensureOnDisk()]));

			expect(await fs.readFile(path.join(canonicalDir, "child-1.jsonl"), "utf8")).toContain('"type":"session"');
			expect(await fs.readFile(path.join(canonicalDir, "child-2.jsonl"), "utf8")).toContain('"type":"session"');
			expect((await fs.readdir(ownerDir)).filter(name => name.endsWith(".lock")).sort()).toEqual([
				"child-1.jsonl.lock",
				"child-2.jsonl.lock",
			]);
			await expect(fs.lstat(gateLockPath)).rejects.toMatchObject({ code: "ENOENT" });

			vi.restoreAllMocks();
			vi.useRealTimers();
			await Promise.all(openedManagers.splice(0).map(manager => manager.close()));
			expect((await fs.readdir(ownerDir)).filter(name => name.endsWith(".lock"))).toEqual([]);
		} finally {
			holdBarrier.resolve();
			vi.restoreAllMocks();
			vi.useRealTimers();
			await Promise.allSettled(pendingOpens);
			await Promise.allSettled(openedManagers.map(manager => manager.close()));
			dir.removeSync();
		}
	}, 20_000);

	it("reports owner and phase on a hard timeout without clearing the live holder's lock", async () => {
		const dir = TempDir.createSync("native-lane-host-stall-timeout-");
		const artifactsDir = dir.join("artifacts");
		await fs.mkdir(artifactsDir, { recursive: true });
		const canonicalDir = await fs.realpath(artifactsDir);
		const ownerDir = `${canonicalDir}.native-owners`;
		const gateLockPath = `${canonicalDir}.native-relocation.lock`;
		const firstOwnerLock = path.join(ownerDir, "child-1.jsonl.lock");

		const warnings: Array<{ message: string; fields: Record<string, unknown> }> = [];
		const holdEntered = Promise.withResolvers<void>();
		const holdBarrier = Promise.withResolvers<void>();
		const realRename = fs.rename;
		let pausedFirstOwner = false;
		const openedManagers: SessionManager[] = [];
		const pendingOpens: Promise<unknown>[] = [];

		const openLane = (name: string) => {
			const opening = SessionManager.open(path.join(canonicalDir, name), undefined, undefined, {
				initialCwd: dir.path(),
				suppressBreadcrumb: true,
				exclusiveOwner: true,
				requireNew: true,
			}).then(manager => {
				openedManagers.push(manager);
				return manager;
			});
			pendingOpens.push(opening.catch(() => undefined));
			return opening;
		};

		try {
			installFakeTime();
			vi.spyOn(logger, "warn").mockImplementation((message: string, fields?: Record<string, unknown>) => {
				warnings.push({ message, fields: fields ?? {} });
			});
			spyOn(fs, "rename").mockImplementation(async (from, to) => {
				if (!pausedFirstOwner && String(to) === firstOwnerLock) {
					pausedFirstOwner = true;
					holdEntered.resolve();
					await holdBarrier.promise;
				}
				return realRename(from, to);
			});

			const lane1Open = openLane("child-1.jsonl");
			await flushRealIoUntilSettled(holdEntered.promise);
			const gateStatBefore = await fs.lstat(gateLockPath);
			const gateInfoBefore = await readOwnerRecord(gateLockPath);
			expect(gateInfoBefore.pid).toBe(process.pid);

			const lane2Outcome = openLane("child-2.jsonl").then(
				manager => ({ ok: true as const, manager }),
				(error: unknown) => ({ ok: false as const, error }),
			);

			expect(await waitForRealIoCondition(() => vi.getTimerCount() > 0)).toBe(true);

			// Exhaust the 15s NATIVE_OPEN_GATE_OPTIONS in-process queue budget.
			vi.advanceTimersByTime(15_000);
			const lane2Result = await flushRealIoUntilSettled(lane2Outcome);
			expect(lane2Result.ok).toBe(false);
			if (lane2Result.ok) throw new Error("Expected queued lane to time out");
			expect(lane2Result.error).toBeInstanceOf(FileLockQueueTimeoutError);
			expect(String(lane2Result.error)).toMatch(
				/in-process queue made no progress for 15000ms \(owner=native-transcript, site=native-transcript-open, ageMs=\d+, phase=holding; reap not attempted\)/,
			);

			const stallWarning = warnings.find(entry => entry.message.includes("in-process queue stalled"));
			expect(stallWarning).toBeDefined();
			expect(stallWarning?.fields).toMatchObject({
				owner: "native-transcript",
				site: "native-transcript-open",
				phase: "holding",
				budgetMs: 15_000,
				reapDecision: "not_attempted_live_turn",
			});

			// The live holder's on-disk relocation-gate lock must stay intact.
			const gateStatAfter = await fs.lstat(gateLockPath);
			const gateInfoAfter = await readOwnerRecord(gateLockPath);
			expect(gateStatAfter.dev).toBe(gateStatBefore.dev);
			expect(gateStatAfter.ino).toBe(gateStatBefore.ino);
			expect(gateInfoAfter).toEqual(gateInfoBefore);

			// Once the live holder finishes, its lock cleans up and a later lane opens cleanly.
			holdBarrier.resolve();
			const lane1 = await driveFakeTime(lane1Open);
			await flushRealIoUntilSettled(lane1.ensureOnDisk());
			await expect(fs.lstat(gateLockPath)).rejects.toMatchObject({ code: "ENOENT" });

			const lane3 = await driveFakeTime(openLane("child-3.jsonl"));
			await flushRealIoUntilSettled(lane3.ensureOnDisk());
			expect(await fs.readFile(path.join(canonicalDir, "child-1.jsonl"), "utf8")).toContain('"type":"session"');
			expect(await fs.readFile(path.join(canonicalDir, "child-3.jsonl"), "utf8")).toContain('"type":"session"');
			await expect(fs.stat(path.join(canonicalDir, "child-2.jsonl"))).rejects.toMatchObject({ code: "ENOENT" });

			vi.restoreAllMocks();
			vi.useRealTimers();
			await Promise.all(openedManagers.splice(0).map(manager => manager.close()));
		} finally {
			holdBarrier.resolve();
			vi.restoreAllMocks();
			vi.useRealTimers();
			await Promise.allSettled(pendingOpens);
			await Promise.allSettled(openedManagers.map(manager => manager.close()));
			dir.removeSync();
		}
	}, 20_000);

	test.if(process.platform === "win32")(
		"survives a real >5s Windows host stall on NTFS and preserves a live lock across hard timeout",
		async () => {
			const dir = TempDir.createSync("native-lane-win-stall-");
			const artifactsDir = dir.join("artifacts");
			await fs.mkdir(artifactsDir, { recursive: true });
			const canonicalDir = await fs.realpath(artifactsDir);
			const ownerDir = `${canonicalDir}.native-owners`;
			const gateLockPath = `${canonicalDir}.native-relocation.lock`;
			const firstOwnerLock = path.join(ownerDir, "win-child-1.jsonl.lock");
			const secondCandidatePrefix = "win-child-2.jsonl.lock.candidate-";

			const holdEntered = Promise.withResolvers<void>();
			const holdBarrier = Promise.withResolvers<void>();
			const secondStaged = Promise.withResolvers<void>();
			const realRename = fs.rename;
			const realOpen = fs.open;
			let pausedFirstOwner = false;
			let secondInfoOpens = 0;
			const openedManagers: SessionManager[] = [];
			const pendingOpens: Promise<unknown>[] = [];

			const openLane = (name: string) => {
				const opening = SessionManager.open(path.join(canonicalDir, name), undefined, undefined, {
					initialCwd: dir.path(),
					suppressBreadcrumb: true,
					exclusiveOwner: true,
					requireNew: true,
				}).then(manager => {
					openedManagers.push(manager);
					return manager;
				});
				pendingOpens.push(opening.catch(() => undefined));
				return opening;
			};

			try {
				spyOn(fs, "rename").mockImplementation(async (from, to) => {
					if (!pausedFirstOwner && String(to) === firstOwnerLock) {
						pausedFirstOwner = true;
						holdEntered.resolve();
						await holdBarrier.promise;
					}
					return realRename(from, to);
				});
				spyOn(fs, "open").mockImplementation(async (...args) => {
					const handle = await realOpen(...args);
					const file = String(args[0]);
					if (
						path.basename(file) === "info" &&
						path.basename(path.dirname(file)).startsWith(secondCandidatePrefix)
					) {
						secondInfoOpens += 1;
						if (secondInfoOpens === 2) {
							const close = handle.close.bind(handle);
							handle.close = async () => {
								await close();
								secondStaged.resolve();
							};
						}
					}
					return handle;
				});

				const lane1Open = openLane("win-child-1.jsonl");
				await holdEntered.promise;
				const lane2Open = openLane("win-child-2.jsonl");
				await secondStaged.promise;
				await delay(50);

				// Block the Windows event loop past the old 5-second queue budget.
				const stallCell = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
				const stallStartedAt = performance.now();
				Atomics.wait(stallCell, 0, 0, 5_500);
				expect(performance.now() - stallStartedAt).toBeGreaterThanOrEqual(5_400);

				holdBarrier.resolve();
				const [lane1, lane2] = await Promise.all([lane1Open, lane2Open]);
				await Promise.all([lane1.ensureOnDisk(), lane2.ensureOnDisk()]);
				expect(await fs.readFile(path.join(canonicalDir, "win-child-1.jsonl"), "utf8")).toContain(
					'"type":"session"',
				);
				expect(await fs.readFile(path.join(canonicalDir, "win-child-2.jsonl"), "utf8")).toContain(
					'"type":"session"',
				);
				await expect(fs.lstat(gateLockPath)).rejects.toMatchObject({ code: "ENOENT" });

				// Real-clock NTFS hard timeout must identify owner and phase without clearing a live lock.
				vi.restoreAllMocks();
				const hardTarget = path.join(canonicalDir, "hard-timeout.json");
				const hardLockPath = `${hardTarget}.lock`;
				const held = await acquireFileLock(hardTarget, {
					queueContext: { owner: "native-transcript", site: "native-transcript-open" },
				});
				try {
					const statBefore = await fs.lstat(hardLockPath);
					const infoBefore = await readOwnerRecord(hardLockPath);
					const outcome = await acquireFileLock(hardTarget, {
						queueWaitMs: 250,
						retries: 1,
						retryDelayMs: 10,
					}).then(
						async handle => {
							await handle.release();
							return { ok: true as const };
						},
						(error: unknown) => ({ ok: false as const, error }),
					);
					expect(outcome.ok).toBe(false);
					if (outcome.ok) throw new Error("Expected real-clock NTFS hard timeout");
					expect(outcome.error).toBeInstanceOf(FileLockQueueTimeoutError);
					expect(String(outcome.error)).toMatch(
						/in-process queue made no progress for 250ms \(owner=native-transcript, site=native-transcript-open, ageMs=\d+, phase=holding; reap not attempted\)/,
					);
					const statAfter = await fs.lstat(hardLockPath);
					const infoAfter = await readOwnerRecord(hardLockPath);
					expect(statAfter.dev).toBe(statBefore.dev);
					expect(statAfter.ino).toBe(statBefore.ino);
					expect(infoAfter).toEqual(infoBefore);
				} finally {
					await held.release();
				}
				await expect(fs.lstat(hardLockPath)).rejects.toMatchObject({ code: "ENOENT" });
				const recovered = await acquireFileLock(hardTarget, { retries: 1, retryDelayMs: 0 });
				await recovered.release();
			} finally {
				holdBarrier.resolve();
				vi.restoreAllMocks();
				await Promise.allSettled(pendingOpens);
				await Promise.allSettled(openedManagers.map(manager => manager.close()));
				dir.removeSync();
			}
		},
		25_000,
	);
});
