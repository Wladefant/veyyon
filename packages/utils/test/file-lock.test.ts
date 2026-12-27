import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay, scheduler } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
	__internalsForTesting,
	acquireFileLock,
	tryWithFileLock,
	withFileLock,
	withFileLockSync,
} from "../src/file-lock";
import { getProcessStartIdentity } from "../src/process-liveness";
import * as sleepHelpers from "../src/sleep";
import { removeWithRetries } from "../src/temp";

const {
	tryAcquireLock,
	releaseLock,
	readLockInfo,
	isLockStale,
	getLockPath,
	tryAcquireLockSync,
	releaseLockSync,
	readLockInfoSync,
	isLockStaleSync,
} = __internalsForTesting;

const ROOTS: string[] = [];

async function mkRoot(): Promise<string> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "filelock-test-"));
	ROOTS.push(root);
	return root;
}

function ownerInfo(
	overrides: Partial<{
		pid: number;
		timestamp: number;
		token: string;
		processIdentity: string | null;
	}> = {},
) {
	return {
		version: 1 as const,
		pid: process.pid,
		timestamp: Date.now(),
		token: randomUUID(),
		processIdentity: getProcessStartIdentity(process.pid),
		...overrides,
	};
}

afterAll(async () => {
	for (const root of ROOTS) {
		await removeWithRetries(root).catch(() => {});
	}
});

test("waits within the contention deadline for a live lock in another process", async () => {
	const root = await mkRoot();
	const target = path.join(root, "remote-owner.json");
	const moduleUrl = pathToFileURL(path.join(import.meta.dirname, "../src/file-lock.ts")).href;
	const holder = Bun.spawn(
		[
			process.execPath,
			"--eval",
			`import { withFileLock } from ${JSON.stringify(moduleUrl)};
			await withFileLock(${JSON.stringify(target)}, async () => {
				process.stdout.write("held\\n");
				await Bun.stdin.text();
			});`,
		],
		{ stdin: "pipe", stdout: "pipe", stderr: "inherit" },
	);
	const ready = holder.stdout.getReader();
	let contender: Promise<unknown> | undefined;
	let holderInputClosed = false;
	try {
		const { value } = await ready.read();
		expect(new TextDecoder().decode(value)).toBe("held\n");

		const started = performance.now();
		await expect(
			withFileLock(target, async () => "unexpected acquisition", { retries: 1, contentionTimeoutMs: 100 }),
		).rejects.toThrow("within 100 ms under filesystem contention");
		expect(performance.now() - started).toBeGreaterThanOrEqual(90);
		expect(performance.now() - started).toBeLessThan(3_000);
		expect((await readLockInfo(getLockPath(target)))?.pid).toBe(holder.pid);

		contender = withFileLock(target, async () => "acquired after release", {
			retries: 1,
			retryDelayMs: 10,
			contentionTimeoutMs: 3_000,
		}).catch(error => error);
		await delay(100);
		holder.stdin.end();
		holderInputClosed = true;
		expect(await contender).toBe("acquired after release");
	} finally {
		ready.releaseLock();
		if (!holderInputClosed) holder.stdin.end();
		await holder.exited;
		await contender;
	}
}, 8_000);

describe("file-lock token ownership (F1)", () => {
	test("releaseLock with the wrong token leaves the lock intact", async () => {
		const root = await mkRoot();
		const target = path.join(root, "data.json");
		const lockPath = getLockPath(target);

		const lease = await tryAcquireLock(lockPath);
		expect(lease).not.toBeNull();
		if (lease === null) throw new Error("lock acquisition unexpectedly failed");

		// A contender that lost a race calling release with a guessed token must
		// not remove the rightful owner's pinned directory and owner record.
		await releaseLock(lockPath, randomUUID());
		expect((await readLockInfo(lockPath))?.token).toBe(lease.token);

		await releaseLock(lockPath, lease);
		expect(await readLockInfo(lockPath)).toBeNull();
	});

	test("isLockStale does NOT declare a freshly-created empty dir stale", async () => {
		const root = await mkRoot();
		const target = path.join(root, "race.json");
		const lockPath = getLockPath(target);

		// Simulate the precise window: mkdir succeeded for the winner but the
		// info file has not been written yet.
		await fs.mkdir(lockPath);

		const stale = await isLockStale(lockPath, 10_000);
		expect(stale).toBe(false);

		await removeWithRetries(lockPath);
	});

	test("recovers an ownerless lock even when timestamp expiry is disabled", async () => {
		const root = await mkRoot();
		const target = path.join(root, "orphaned.json");
		const lockPath = getLockPath(target);
		await fs.mkdir(lockPath);
		await fs.utimes(lockPath, 0, 0);

		const result = await withFileLock(target, async () => "recovered", {
			staleMs: Number.POSITIVE_INFINITY,
			retries: 3,
			retryDelayMs: 1,
		});

		expect(result).toBe("recovered");
		expect(await readLockInfo(lockPath)).toBeNull();
	});

	test("writes a readable validated owner record", async () => {
		const root = await mkRoot();
		const target = path.join(root, "published.json");
		const lockPath = getLockPath(target);
		const lease = await tryAcquireLock(lockPath);
		if (lease === null) throw new Error("lock acquisition unexpectedly failed");

		expect(readLockInfo(lockPath)).resolves.toMatchObject({ pid: process.pid, token: lease.token, version: 1 });
		await releaseLock(lockPath, lease);
	});

	test("withFileLock serializes N concurrent writers without lost updates", async () => {
		const root = await mkRoot();
		const target = path.join(root, "counter.json");
		await fs.writeFile(target, JSON.stringify({ counter: 0 }));

		const N = 30;
		await Promise.all(
			Array.from({ length: N }, () =>
				withFileLock(
					target,
					async () => {
						const text = await fs.readFile(target, "utf-8");
						const data = JSON.parse(text) as { counter: number };
						data.counter += 1;
						// Widen the critical-section window so any concurrency leak
						// surfaces as a lost update.
						await Bun.sleep(2);
						await fs.writeFile(target, JSON.stringify(data));
					},
					{ retries: 500, retryDelayMs: 5 },
				),
			),
		);

		const text = await fs.readFile(target, "utf-8");
		const final = JSON.parse(text) as { counter: number };
		expect(final.counter).toBe(N);
	}, 30_000);
});

describe("file-lock sync twin", () => {
	test("tryAcquireLockSync writes a readable owner token then releaseLockSync clears it", async () => {
		const root = await mkRoot();
		const target = path.join(root, "sync-owner.json");
		const lockPath = getLockPath(target);

		const lease = tryAcquireLockSync(lockPath);
		expect(lease).not.toBeNull();
		if (lease === null) throw new Error("sync lock acquisition unexpectedly failed");

		expect(tryAcquireLockSync(lockPath)).toBeNull();
		expect(readLockInfoSync(lockPath)?.token).toBe(lease.token);
		expect(readLockInfoSync(lockPath)?.pid).toBe(process.pid);

		releaseLockSync(lockPath, randomUUID());
		expect(readLockInfoSync(lockPath)?.token).toBe(lease.token);
		releaseLockSync(lockPath, lease);
		expect(readLockInfoSync(lockPath)).toBeNull();
	});

	test("isLockStaleSync does NOT declare a freshly-created empty dir stale", async () => {
		const root = await mkRoot();
		const target = path.join(root, "sync-race.json");
		const lockPath = getLockPath(target);

		await fs.mkdir(lockPath);
		expect(isLockStaleSync(lockPath, 10_000)).toBe(false);
		await removeWithRetries(lockPath);
	});

	test("sync acquisition recovers an ownerless lock with infinite staleMs", async () => {
		const root = await mkRoot();
		const target = path.join(root, "sync-orphaned.json");
		const lockPath = getLockPath(target);
		await fs.mkdir(lockPath);
		fsSync.utimesSync(lockPath, 0, 0);

		expect(
			withFileLockSync(target, () => "recovered", {
				staleMs: Number.POSITIVE_INFINITY,
				retries: 3,
				retryDelayMs: 1,
			}),
		).toBe("recovered");
		expect(readLockInfoSync(lockPath)).toBeNull();
	});

	test("withFileLockSync returns the function result and releases the lock", async () => {
		const root = await mkRoot();
		const target = path.join(root, "sync-result.json");
		const lockPath = getLockPath(target);

		const result = withFileLockSync(target, () => 42);
		expect(result).toBe(42);
		// The lock directory is gone after the critical section.
		expect(readLockInfoSync(lockPath)).toBeNull();
	});

	test("withFileLockSync releases the lock even when fn throws", async () => {
		const root = await mkRoot();
		const target = path.join(root, "sync-throw.json");
		const lockPath = getLockPath(target);

		expect(() =>
			withFileLockSync(target, () => {
				throw new Error("boom");
			}),
		).toThrow("boom");
		expect(readLockInfoSync(lockPath)).toBeNull();
	});
});

/**
 * A lock abandoned by a SIGKILLed process was reaped at the END of an acquire
 * attempt and only claimed by the NEXT one, so recovery cost a whole retry
 * interval and a single-attempt acquire threw outright even though the pathname
 * was already free the moment the reap returned "removed". Every global-config
 * write on a machine that had just been killed paid that latency for nothing.
 */
describe("file-lock recovers a lock abandoned by a dead process within one attempt", () => {
	/** A published lock whose owner pid cannot be running: proven dead, not merely old. */
	function seedDeadOwner(lockPath: string): void {
		fsSync.mkdirSync(lockPath, { mode: 0o700 });
		// 0x7fffffff is the highest pid the owner record accepts and is never a live
		// process, so liveness PROVES abandonment rather than inferring it from age.
		fsSync.writeFileSync(
			path.join(lockPath, "info"),
			JSON.stringify(ownerInfo({ pid: 0x7fffffff, processIdentity: "dead-owner-boot:1" })),
		);
	}

	test("one sync attempt reaps the dead owner and takes the lock", async () => {
		const root = await mkRoot();
		const target = path.join(root, "sync-dead-owner.json");
		const lockPath = getLockPath(target);
		seedDeadOwner(lockPath);

		// retries:1 is the whole point: a single attempt, with no later retry to hide
		// the reap-then-sleep behind. This threw "after 1 attempts" before.
		expect(withFileLockSync(target, () => "recovered", { retries: 1, retryDelayMs: 0 })).toBe("recovered");
		expect(readLockInfoSync(lockPath)).toBeNull();
	});

	test("one async attempt reaps the dead owner and takes the lock", async () => {
		const root = await mkRoot();
		const target = path.join(root, "async-dead-owner.json");
		const lockPath = getLockPath(target);
		seedDeadOwner(lockPath);

		expect(await withFileLock(target, async () => "recovered", { retries: 1, retryDelayMs: 0 })).toBe("recovered");
		expect(await readLockInfo(lockPath)).toBeNull();
	});

	test("a lock held by a LIVE owner is still refused, so exclusion did not weaken", async () => {
		const root = await mkRoot();
		const target = path.join(root, "sync-live-owner.json");
		const lockPath = getLockPath(target);

		const lease = tryAcquireLockSync(lockPath);
		if (lease === null) throw new Error("sync lock acquisition unexpectedly failed");
		try {
			expect(() => withFileLockSync(target, () => "stolen", { retries: 1, retryDelayMs: 0 })).toThrow(
				"Failed to acquire lock",
			);
			// The live owner's record is untouched: nothing was retired underneath it.
			expect(readLockInfoSync(lockPath)?.token).toBe(lease.token);
		} finally {
			releaseLockSync(lockPath, lease);
		}
	});
});

// The sync and async locks share one on-disk layout, so they mutually exclude
// on `${path}.lock`. Live blocking contention (one waits while the other holds)
// only works ACROSS processes: a sync waiter's sleepSync freezes its own event
// loop, so within a single thread it cannot wait for an async holder to
// release. The tryAcquire probes below assert the disk-level exclusion without
// triggering that same-thread deadlock.
describe("file-lock sync/async mutual exclusion", () => {
	test("a held async lock blocks a sync acquire on the same path", async () => {
		const root = await mkRoot();
		const target = path.join(root, "cross.json");
		const lockPath = getLockPath(target);

		// Hold the async lock, then prove a sync acquire cannot take it.
		const asyncToken = await tryAcquireLock(lockPath);
		expect(asyncToken).not.toBeNull();

		expect(tryAcquireLockSync(lockPath)).toBeNull();

		await releaseLock(lockPath, asyncToken!);

		// Once released, the sync path can take it.
		const syncToken = tryAcquireLockSync(lockPath);
		expect(syncToken).not.toBeNull();
		releaseLockSync(lockPath, syncToken!);
	});

	test("a held sync lock blocks an async acquire on the same path", async () => {
		const root = await mkRoot();
		const target = path.join(root, "cross2.json");
		const lockPath = getLockPath(target);

		const syncToken = tryAcquireLockSync(lockPath);
		expect(syncToken).not.toBeNull();

		expect(await tryAcquireLock(lockPath)).toBeNull();

		releaseLockSync(lockPath, syncToken!);
	});

	test("N concurrent sync writers do not lose updates", () => {
		// Same-thread sync writers never overlap (each blocks to completion), but
		// this proves the sync lock's read-modify-write is a correct critical
		// section: every writer sees the prior writer's committed value.
		const root = fsSync.mkdtempSync(path.join(os.tmpdir(), "filelock-sync-"));
		ROOTS.push(root);
		const target = path.join(root, "sync-counter.json");
		fsSync.writeFileSync(target, JSON.stringify({ counter: 0 }));

		const N = 25;
		for (let i = 0; i < N; i++) {
			withFileLockSync(target, () => {
				const data = JSON.parse(fsSync.readFileSync(target, "utf-8")) as { counter: number };
				data.counter += 1;
				fsSync.writeFileSync(target, JSON.stringify(data));
			});
		}

		const final = JSON.parse(fsSync.readFileSync(target, "utf-8")) as { counter: number };
		expect(final.counter).toBe(N);
	});
});

describe("tryWithFileLock", () => {
	test("runs fn and returns its value when the lock is free", async () => {
		const root = await mkRoot();
		const target = path.join(root, "free.json");

		const result = await tryWithFileLock(target, async () => 42);

		expect(result).toEqual({ acquired: true, value: 42 });
	});

	test("does not run fn while another holder has the lock", async () => {
		// The property that makes this usable for background work: a second
		// process gets out of the way instead of duplicating the work. Launching
		// the same program in three terminals must not run one-time startup work
		// three times.
		const root = await mkRoot();
		const target = path.join(root, "held.json");
		let ran = 0;

		const result = await withFileLock(target, async () =>
			tryWithFileLock(target, async () => {
				ran += 1;
				return "inner";
			}),
		);

		expect(result).toEqual({ acquired: false });
		expect(ran).toBe(0);
	});

	/** Keeps the first winner alive until every concurrent nonblocking contender has settled. */
	test("exactly one of many concurrent callers runs fn", async () => {
		const root = await mkRoot();
		const target = path.join(root, "concurrent.json");
		const winnerStarted = Promise.withResolvers<void>();
		const releaseWinner = Promise.withResolvers<void>();
		let ran = 0;

		const winner = tryWithFileLock(target, async () => {
			ran += 1;
			winnerStarted.resolve();
			await releaseWinner.promise;
			return ran;
		});
		await winnerStarted.promise;

		const contenders = await Promise.all(
			Array.from({ length: 7 }, () =>
				tryWithFileLock(target, async () => {
					ran += 1;
					return ran;
				}),
			),
		);
		releaseWinner.resolve();
		const results = [await winner, ...contenders];

		expect(ran).toBe(1);
		expect(results.filter(r => r.acquired)).toHaveLength(1);
	});

	test("releases the lock so a later caller can acquire it", async () => {
		const root = await mkRoot();
		const target = path.join(root, "sequential.json");

		expect((await tryWithFileLock(target, async () => "first")).acquired).toBe(true);
		expect(await tryWithFileLock(target, async () => "second")).toEqual({ acquired: true, value: "second" });
	});

	test("releases the lock when fn throws", async () => {
		// A crash inside the critical section must not wedge the lock for the
		// staleMs window, which for long-running work is deliberately minutes.
		const root = await mkRoot();
		const target = path.join(root, "throws.json");

		await expect(
			tryWithFileLock(target, async () => {
				throw new Error("boom");
			}),
		).rejects.toThrow("boom");

		expect((await tryWithFileLock(target, async () => "after")).acquired).toBe(true);
	});

	test("reaps a lock held by a dead process and then takes it", async () => {
		const root = await mkRoot();
		const target = path.join(root, "dead-owner.json");
		const lockPath = getLockPath(target);
		await fs.mkdir(lockPath);
		// pid 1 is alive, so use a pid that cannot be: liveness is what decides.
		await Bun.write(`${lockPath}/info`, JSON.stringify(ownerInfo({ pid: 0x7fffffff, processIdentity: null })));

		const result = await tryWithFileLock(target, async () => "reaped");

		expect(result).toEqual({ acquired: true, value: "reaped" });
	});

	test("a delayed stale reaper cannot delete the lock that replaced its observation", async () => {
		const root = await mkRoot();
		const target = path.join(root, "delayed-reaper.json");
		const lockPath = getLockPath(target);
		await fs.mkdir(lockPath);
		const deadOwner = ownerInfo({ pid: 0x7fffffff, processIdentity: null });
		await fs.writeFile(path.join(lockPath, "info"), JSON.stringify(deadOwner));

		// Both contenders observe the same dead owner. A reaps it and acquires;
		// B then resumes from its stale observation. Reaping with no/guessed
		// ownership token would erase A's live lock here.
		expect(await isLockStale(lockPath, Number.POSITIVE_INFINITY)).toBe(true);
		expect(await isLockStale(lockPath, Number.POSITIVE_INFINITY)).toBe(true);
		const staleObservation = await __internalsForTesting.inspectLockDirectory(lockPath);
		if (staleObservation === null) throw new Error("stale lock observation unexpectedly absent");
		await __internalsForTesting.retireObservedLock(lockPath, staleObservation, {
			kind: "stale",
			staleMs: Number.POSITIVE_INFINITY,
		});
		const freshLease = await tryAcquireLock(lockPath);
		if (freshLease === null) throw new Error("fresh lock acquisition unexpectedly failed");

		// Resume the second reaper with the exact old inode observation. It must
		// refuse the replacement owner rather than applying pathname-only rm.
		await __internalsForTesting.retireObservedLock(lockPath, staleObservation, {
			kind: "stale",
			staleMs: Number.POSITIVE_INFINITY,
		});
		expect((await readLockInfo(lockPath))?.token).toBe(freshLease.token);
		await releaseLock(lockPath, freshLease);
	});

	/** Regression: wall age must never let an async contender steal from the same live process incarnation. */
	test("does not reap a live async holder even when its timestamp exceeds staleMs", async () => {
		const root = await mkRoot();
		const target = path.join(root, "aged-live-async.json");
		const lockPath = getLockPath(target);
		let contenderRan = false;

		await withFileLock(target, async () => {
			const infoPath = path.join(lockPath, "info");
			const info = JSON.parse(await fs.readFile(infoPath, "utf8")) as Record<string, unknown>;
			await fs.writeFile(infoPath, JSON.stringify({ ...info, timestamp: 0 }));
			expect(
				await tryWithFileLock(
					target,
					async () => {
						contenderRan = true;
					},
					{ staleMs: 0 },
				),
			).toEqual({ acquired: false });
		});
		expect(contenderRan).toBe(false);
	});

	/** The synchronous twin must preserve a long-running live holder even at the zero timeout boundary. */
	test("does not reap a live sync holder even when its timestamp exceeds staleMs", async () => {
		const root = await mkRoot();
		const target = path.join(root, "aged-live-sync.json");
		const lockPath = getLockPath(target);
		let contenderRan = false;

		expect(
			withFileLockSync(target, () => {
				const infoPath = path.join(lockPath, "info");
				const info = JSON.parse(fsSync.readFileSync(infoPath, "utf8")) as Record<string, unknown>;
				fsSync.writeFileSync(infoPath, JSON.stringify({ ...info, timestamp: 0 }));
				expect(() =>
					withFileLockSync(
						target,
						() => {
							contenderRan = true;
						},
						{ staleMs: 0, retries: 1, retryDelayMs: 0 },
					),
				).toThrow("Failed to acquire lock");
				return "holder-finished";
			}),
		).toBe("holder-finished");
		expect(contenderRan).toBe(false);
	});

	/** Proven dead and reused owners remain positively recoverable by the synchronous lifecycle. */
	test("sync acquisition reaps dead and PID-reused infinite-lease owners", async () => {
		for (const [name, info] of [
			["dead", ownerInfo({ pid: 0x7fffffff, processIdentity: null })],
			["reused", ownerInfo({ processIdentity: "linux:00000000-0000-0000-0000-000000000000:1" })],
		] as const) {
			const root = await mkRoot();
			const target = path.join(root, `${name}-sync.json`);
			const lockPath = getLockPath(target);
			fsSync.mkdirSync(lockPath);
			fsSync.writeFileSync(path.join(lockPath, "info"), JSON.stringify(info));
			expect(
				withFileLockSync(target, () => `${name}-recovered`, {
					staleMs: Number.POSITIVE_INFINITY,
					retries: 2,
					retryDelayMs: 0,
				}),
			).toBe(`${name}-recovered`);
		}
	});
});

describe("acquireFileLock lease handle (F5)", () => {
	test("acquires an exclusive lease and releases it cleanly", async () => {
		const root = await mkRoot();
		const target = path.join(root, "lease-target.json");
		const handle = await acquireFileLock(target);
		await expect(acquireFileLock(target, { retries: 1, retryDelayMs: 0 })).rejects.toThrow("Failed to acquire lock");
		await handle.release();
		const secondHandle = await acquireFileLock(target, { retries: 1, retryDelayMs: 0 });
		await secondHandle.release();
	});

	test("release is idempotent across sequential and concurrent calls", async () => {
		const root = await mkRoot();
		const target = path.join(root, "lease-idempotent.json");
		const handle = await acquireFileLock(target);
		await Promise.all([handle.release(), handle.release(), handle.release()]);
		await handle.release();
		const secondHandle = await acquireFileLock(target, { retries: 1, retryDelayMs: 0 });
		await secondHandle.release();
	});

	test("acquisition fails when max retries are exhausted", async () => {
		const root = await mkRoot();
		const target = path.join(root, "lease-exhausted.json");
		const handle = await acquireFileLock(target);
		await expect(acquireFileLock(target, { retries: 2, retryDelayMs: 0 })).rejects.toThrow(
			"Failed to acquire lock for",
		);
		await handle.release();
	});

	test("cancels an in-flight async retry wait when options.signal aborts", async () => {
		const root = await mkRoot();
		const target = path.join(root, "abort-during-retry.json");
		const lockPath = getLockPath(target);
		const lease = await tryAcquireLock(lockPath);
		if (lease === null) throw new Error("lock acquisition unexpectedly failed");
		const controller = new AbortController();
		const reason = new Error("cancelled-lock-retry");
		let bodyRuns = 0;
		const realWait = scheduler.wait.bind(scheduler);
		const wait = spyOn(scheduler, "wait").mockImplementation((ms, options) => {
			const waiting = realWait(ms, options);
			queueMicrotask(() => controller.abort(reason));
			return waiting;
		});
		try {
			const started = performance.now();
			await expect(
				withFileLock(
					target,
					async () => {
						bodyRuns += 1;
					},
					{ retries: 5, retryDelayMs: 3_000, signal: controller.signal },
				),
			).rejects.toBe(reason);
			expect(performance.now() - started).toBeLessThan(2_000);
			expect(bodyRuns).toBe(0);
			expect((await readLockInfo(lockPath))?.token).toBe(lease.token);
		} finally {
			wait.mockRestore();
			await releaseLock(lockPath, lease);
		}
	});

	test("cancels an in-flight async contention deadline wait when options.signal aborts", async () => {
		const root = await mkRoot();
		const target = path.join(root, "abort-during-deadline.json");
		const lockPath = getLockPath(target);
		const lease = await tryAcquireLock(lockPath);
		if (lease === null) throw new Error("lock acquisition unexpectedly failed");
		const controller = new AbortController();
		const reason = new Error("cancelled-lock-deadline");
		let bodyRuns = 0;
		const waitDelays: number[] = [];
		const realWait = scheduler.wait.bind(scheduler);
		const wait = spyOn(scheduler, "wait").mockImplementation((ms, options) => {
			waitDelays.push(Number(ms));
			const waiting = realWait(ms, options);
			queueMicrotask(() => controller.abort(reason));
			return waiting;
		});
		try {
			const started = performance.now();
			await expect(
				withFileLock(
					target,
					async () => {
						bodyRuns += 1;
					},
					{ retries: 1, retryDelayMs: 4_000, contentionTimeoutMs: 3_000, signal: controller.signal },
				),
			).rejects.toBe(reason);
			expect(performance.now() - started).toBeLessThan(2_000);
			expect(waitDelays).toHaveLength(1);
			expect(waitDelays[0]).toBeGreaterThan(0);
			expect(waitDelays[0]).toBeLessThanOrEqual(3_000);
			expect(bodyRuns).toBe(0);
			expect((await readLockInfo(lockPath))?.token).toBe(lease.token);
			expect(await fs.readdir(root)).toEqual([path.basename(lockPath)]);
		} finally {
			wait.mockRestore();
			await releaseLock(lockPath, lease);
		}
		expect(await fs.readdir(root)).toEqual([]);
		expect(await withFileLock(target, async () => "acquired-after-abort", { retries: 1, retryDelayMs: 0 })).toBe(
			"acquired-after-abort",
		);
		expect(await fs.readdir(root)).toEqual([]);
	});
});

// Public acquisition calls must treat platform contention codes as bounded retries
// only when a competing lock exists. These tests leave the winning lock in place:
// retries must observe it rather than inventing repeated rename attempts.
describe("file-lock candidate publication errors", () => {
	test.each(["EPERM", "EACCES", "EBUSY"] as const)(
		"retries public async acquisition after %s only when a competing owner exists",
		async code => {
			const root = await mkRoot();
			const target = path.join(root, `async-${code}.json`);
			const lockPath = getLockPath(target);
			const competingToken = randomUUID();
			const error = Object.assign(new Error("rename denied"), { code });
			let renameAttempts = 0;
			let bodyRuns = 0;
			const rename = spyOn(fs, "rename").mockImplementation(async (_source, destination) => {
				renameAttempts += 1;
				await fs.mkdir(destination);
				await fs.writeFile(
					path.join(String(destination), "info"),
					JSON.stringify(ownerInfo({ token: competingToken })),
				);
				throw error;
			});
			const delays: number[] = [];
			const sleep = spyOn(scheduler, "wait").mockImplementation(async ms => {
				delays.push(Number(ms));
			});
			try {
				await expect(
					withFileLock(
						target,
						async () => {
							bodyRuns += 1;
						},
						{ retries: 3, retryDelayMs: 7 },
					),
				).rejects.toThrow(/after 3 attempts/);
				expect((await readLockInfo(lockPath))?.token).toBe(competingToken);
				expect(renameAttempts).toBe(1);
				expect(bodyRuns).toBe(0);
				expect(delays).toEqual([7, 7]);
				expect((await fs.readdir(root)).filter(name => name.includes(".candidate-"))).toEqual([]);
			} finally {
				sleep.mockRestore();
				rename.mockRestore();
			}
		},
	);

	test.each(["EPERM", "EACCES", "EBUSY"] as const)(
		"retries public sync acquisition after %s only when a competing owner exists",
		async code => {
			const root = await mkRoot();
			const target = path.join(root, `sync-${code}.json`);
			const lockPath = getLockPath(target);
			const competingToken = randomUUID();
			const error = Object.assign(new Error("rename denied"), { code });
			let renameAttempts = 0;
			let bodyRuns = 0;
			const rename = spyOn(fsSync, "renameSync").mockImplementation((_source, destination) => {
				renameAttempts += 1;
				fsSync.mkdirSync(destination);
				fsSync.writeFileSync(
					path.join(String(destination), "info"),
					JSON.stringify(ownerInfo({ token: competingToken })),
				);
				throw error;
			});
			const delays: number[] = [];
			const sleep = spyOn(sleepHelpers, "sleepSync").mockImplementation(ms => {
				delays.push(ms);
			});
			try {
				expect(() =>
					withFileLockSync(
						target,
						() => {
							bodyRuns += 1;
						},
						{ retries: 3, retryDelayMs: 7 },
					),
				).toThrow(/after 3 attempts/);
				expect(readLockInfoSync(lockPath)?.token).toBe(competingToken);
				expect(renameAttempts).toBe(1);
				expect(bodyRuns).toBe(0);
				expect(delays).toEqual([7, 7]);
				expect(fsSync.readdirSync(root).filter(name => name.includes(".candidate-"))).toEqual([]);
			} finally {
				sleep.mockRestore();
				rename.mockRestore();
			}
		},
	);

	test.each(["EPERM", "EACCES", "EBUSY"] as const)(
		"preserves public async %s when no competing owner exists",
		async code => {
			const root = await mkRoot();
			const target = path.join(root, `async-no-winner-${code}.json`);
			const error = Object.assign(new Error("rename denied"), { code });
			let renameAttempts = 0;
			const rename = spyOn(fs, "rename").mockImplementation(async () => {
				renameAttempts += 1;
				throw error;
			});
			try {
				await expect(withFileLock(target, async () => undefined, { retries: 3, retryDelayMs: 0 })).rejects.toBe(
					error,
				);
				expect(renameAttempts).toBe(1);
				expect(await fs.readdir(root)).toEqual([]);
			} finally {
				rename.mockRestore();
			}
		},
	);

	test.each(["EPERM", "EACCES", "EBUSY"] as const)(
		"preserves public sync %s when no competing owner exists",
		async code => {
			const root = await mkRoot();
			const target = path.join(root, `sync-no-winner-${code}.json`);
			const error = Object.assign(new Error("rename denied"), { code });
			let renameAttempts = 0;
			const rename = spyOn(fsSync, "renameSync").mockImplementation(() => {
				renameAttempts += 1;
				throw error;
			});
			try {
				expect(() => withFileLockSync(target, () => undefined, { retries: 3, retryDelayMs: 0 })).toThrow(error);
				expect(renameAttempts).toBe(1);
				expect(fsSync.readdirSync(root)).toEqual([]);
			} finally {
				rename.mockRestore();
			}
		},
	);
});
