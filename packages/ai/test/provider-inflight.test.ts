import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { clearCustomApis } from "@veyyon/ai/api-registry";
import { configureProviderMaxInFlightRequests } from "@veyyon/ai/provider-inflight-limits";
import { createMockModel, registerMockApi } from "@veyyon/ai/providers/mock";
import { __providerInFlightForTesting, streamSimple } from "@veyyon/ai/stream";
import type { Context } from "@veyyon/ai/types";
import * as logger from "@veyyon/utils/logger";

function context(): Context {
	return {
		systemPrompt: [],
		messages: [{ role: "user", content: "hi", timestamp: 0 }],
	};
}

let limiterRoot: string | undefined;

afterEach(async () => {
	clearCustomApis();
	configureProviderMaxInFlightRequests(undefined);
	__providerInFlightForTesting.setTestHooks(undefined);
	__providerInFlightForTesting.setRoot(undefined);
	if (limiterRoot !== undefined) {
		await fs.rm(limiterRoot, { recursive: true, force: true });
		limiterRoot = undefined;
	}
});

async function useIsolatedLimiterRoot(): Promise<void> {
	limiterRoot = await fs.mkdtemp(path.join(os.tmpdir(), "veyyon-provider-inflight-test-"));
	__providerInFlightForTesting.setRoot(limiterRoot);
}

function limiterDir(provider: string): string {
	return __providerInFlightForTesting.providerDir(provider);
}

async function raceWithTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
	const timeout = Promise.withResolvers<never>();
	const timer = setTimeout(() => {
		timeout.reject(new Error(message));
	}, timeoutMs);
	try {
		return await Promise.race([promise, timeout.promise]);
	} finally {
		clearTimeout(timer);
	}
}

describe("provider in-flight request limits", () => {
	beforeEach(async () => {
		await useIsolatedLimiterRoot();
	});
	test("serializes concurrent streamSimple calls for the same provider", async () => {
		registerMockApi();
		const firstStarted = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		let active = 0;
		let maxActive = 0;
		let callIndex = 0;
		const mock = createMockModel({
			provider: "tests",
			handler: async () => {
				callIndex++;
				active++;
				maxActive = Math.max(maxActive, active);
				try {
					if (callIndex === 1) {
						firstStarted.resolve();
						await releaseFirst.promise;
					}
					return { content: [`reply ${callIndex}`] };
				} finally {
					active--;
				}
			},
		});

		const first = streamSimple(mock.model, context(), { maxInFlightRequests: { tests: 1 } });
		const firstResult = first.result();
		await firstStarted.promise;

		const second = streamSimple(mock.model, context(), { maxInFlightRequests: { tests: 1 } });
		await Bun.sleep(20);
		expect(mock.calls).toHaveLength(1);

		releaseFirst.resolve();
		const [firstMessage, secondMessage] = await Promise.all([firstResult, second.result()]);

		expect(firstMessage.content).toEqual([{ type: "text", text: "reply 1" }]);
		expect(secondMessage.content).toEqual([{ type: "text", text: "reply 2" }]);
		expect(maxActive).toBe(1);
		expect(mock.calls).toHaveLength(2);
	});

	test("releases its provider lease before emitting terminal done event or resolving result", async () => {
		registerMockApi();
		const mock = createMockModel({ provider: "tests", responses: [{ content: ["reply"] }] });

		const stream = streamSimple(mock.model, context(), { maxInFlightRequests: { tests: 1 } });
		let sawDone = false;
		let leaseDirsAtDone = -1;
		for await (const event of stream) {
			if (event.type === "done") {
				sawDone = true;
				const entries = await fs.readdir(limiterDir("tests"), { withFileTypes: true });
				leaseDirsAtDone = entries.filter(entry => entry.isDirectory()).length;
			}
		}

		const result = await stream.result();
		expect(sawDone).toBe(true);
		expect(leaseDirsAtDone).toBe(0);
		expect(result.content).toEqual([{ type: "text", text: "reply" }]);
		const entries = await fs.readdir(limiterDir("tests"), { withFileTypes: true });
		expect(entries.filter(entry => entry.isDirectory())).toHaveLength(0);
	});

	test("releases its provider lease before emitting terminal error event or resolving result", async () => {
		registerMockApi();
		const mock = createMockModel({ provider: "tests", responses: [{ throw: "upstream failure" }] });

		const stream = streamSimple(mock.model, context(), { maxInFlightRequests: { tests: 1 } });
		let sawError = false;
		let leaseDirsAtError = -1;
		for await (const event of stream) {
			if (event.type === "error") {
				sawError = true;
				const entries = await fs.readdir(limiterDir("tests"), { withFileTypes: true });
				leaseDirsAtError = entries.filter(entry => entry.isDirectory()).length;
			}
		}

		const result = await stream.result();
		expect(sawError).toBe(true);
		expect(leaseDirsAtError).toBe(0);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe("upstream failure");
		const entries = await fs.readdir(limiterDir("tests"), { withFileTypes: true });
		expect(entries.filter(entry => entry.isDirectory())).toHaveLength(0);
	});

	test("times out a stalled heartbeat flush and still removes the lease directory", async () => {
		const providerDir = limiterDir("tests");
		const leasePath = path.join(providerDir, "stalled-flush-lease");
		await fs.mkdir(leasePath, { recursive: true });
		await fs.writeFile(
			path.join(leasePath, "info.json"),
			JSON.stringify({ pid: process.pid, timestamp: Date.now(), token: "stalled-flush" }),
		);

		const stalledFlush = Promise.withResolvers<void>();
		const logs: Array<Record<string, unknown>> = [];
		await logger.withLogRedaction(
			line => {
				logs.push(JSON.parse(line) as Record<string, unknown>);
				return line;
			},
			() =>
				__providerInFlightForTesting.releaseLease(
					{ path: leasePath, flushHeartbeat: () => stalledFlush.promise },
					{ heartbeatFlushTimeoutMs: 25 },
				),
		);

		const entries = await fs.readdir(providerDir, { withFileTypes: true });
		expect(entries.filter(entry => entry.isDirectory())).toHaveLength(0);
		const wakeupStat = await fs.stat(path.join(providerDir, ".wakeup"));
		expect(wakeupStat.isFile()).toBe(true);
		expect(
			logs.some(
				entry =>
					entry.level === "warn" &&
					entry.message === "Provider in-flight heartbeat flush timed out; forcing lease cleanup" &&
					entry.path === leasePath,
			),
		).toBe(true);
	});

	test("does not recreate a released lease when a stalled heartbeat and queued beat settle after flush timeout", async () => {
		registerMockApi();
		const providerDir = limiterDir("tests");
		const firstStarted = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		const heartbeatStarted = Promise.withResolvers<void>();
		const releaseHeartbeat = Promise.withResolvers<void>();
		let callIndex = 0;
		let heartbeatWrites = 0;
		let stalledWriteFinished = false;
		let acquiredLease: { path: string; beat: () => Promise<void> } | undefined;

		__providerInFlightForTesting.setTestHooks({
			heartbeatFlushTimeoutMs: 25,
			onLeaseAcquired(lease) {
				if (acquiredLease === undefined) acquiredLease = lease;
			},
			async writeHeartbeatInfo(_dir, _token, defaultWrite) {
				heartbeatWrites++;
				if (heartbeatWrites === 1) {
					heartbeatStarted.resolve();
					await releaseHeartbeat.promise;
				}
				await defaultWrite();
				if (heartbeatWrites === 1) stalledWriteFinished = true;
			},
		});

		const mock = createMockModel({
			provider: "tests",
			handler: async () => {
				callIndex++;
				if (callIndex === 1) {
					firstStarted.resolve();
					await releaseFirst.promise;
				}
				return { content: [`reply ${callIndex}`] };
			},
		});

		const first = streamSimple(mock.model, context(), { maxInFlightRequests: { tests: 1 } });
		const firstResult = first.result();
		await firstStarted.promise;

		expect(acquiredLease).toBeDefined();
		const firstBeat = acquiredLease!.beat();
		await heartbeatStarted.promise;
		// Queue a second heartbeat behind the stalled one before release starts.
		const secondBeat = acquiredLease!.beat();

		releaseFirst.resolve();
		const firstMessage = await firstResult;
		expect(firstMessage.content).toEqual([{ type: "text", text: "reply 1" }]);

		// Flush timed out and release removed the lease directory before the request finished.
		const entriesAfterRelease = await fs.readdir(providerDir, { withFileTypes: true });
		expect(entriesAfterRelease.filter(entry => entry.isDirectory())).toHaveLength(0);

		// Now unblock the stalled heartbeat; its late atomic write recreates the directory
		// momentarily, post-write cleanup must remove it, and the queued second beat must not run.
		releaseHeartbeat.resolve();
		await Promise.all([firstBeat, secondBeat]);

		expect(stalledWriteFinished).toBe(true);
		expect(heartbeatWrites).toBe(1);
		const entriesAfterStalledBeat = await fs.readdir(providerDir, { withFileTypes: true });
		expect(entriesAfterStalledBeat.filter(entry => entry.isDirectory())).toHaveLength(0);

		// A subsequent request with limit 1 must acquire the permit immediately instead of
		// waiting 30s for a recreated lease to go stale.
		__providerInFlightForTesting.setTestHooks(undefined);
		const second = streamSimple(mock.model, context(), { maxInFlightRequests: { tests: 1 } });
		const secondMessage = await raceWithTimeout(
			second.result(),
			2_000,
			"Timed out waiting for subsequent request to acquire permit",
		);
		expect(secondMessage.content).toEqual([{ type: "text", text: "reply 2" }]);
		expect(mock.calls).toHaveLength(2);
	});

	test("cleans up a lease directory left behind when a stalled heartbeat fails after flush timeout", async () => {
		registerMockApi();
		const providerDir = limiterDir("tests");
		const firstStarted = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		const heartbeatStarted = Promise.withResolvers<void>();
		const releaseHeartbeat = Promise.withResolvers<void>();
		let callIndex = 0;
		let heartbeatWrites = 0;
		let acquiredLease: { path: string; beat: () => Promise<void> } | undefined;

		__providerInFlightForTesting.setTestHooks({
			heartbeatFlushTimeoutMs: 25,
			onLeaseAcquired(lease) {
				if (acquiredLease === undefined) acquiredLease = lease;
			},
			async writeHeartbeatInfo(dir) {
				heartbeatWrites++;
				if (heartbeatWrites === 1) {
					heartbeatStarted.resolve();
					await releaseHeartbeat.promise;
					await fs.mkdir(dir, { recursive: true });
					throw new Error("late heartbeat write failed after mkdir");
				}
			},
		});

		const mock = createMockModel({
			provider: "tests",
			handler: async () => {
				callIndex++;
				if (callIndex === 1) {
					firstStarted.resolve();
					await releaseFirst.promise;
				}
				return { content: [`reply ${callIndex}`] };
			},
		});

		const first = streamSimple(mock.model, context(), { maxInFlightRequests: { tests: 1 } });
		const firstResult = first.result();
		await firstStarted.promise;

		const firstBeat = acquiredLease!.beat();
		await heartbeatStarted.promise;
		const secondBeat = acquiredLease!.beat();

		releaseFirst.resolve();
		await firstResult;

		releaseHeartbeat.resolve();
		await Promise.all([firstBeat, secondBeat]);

		expect(heartbeatWrites).toBe(1);
		const entriesAfterFailure = await fs.readdir(providerDir, { withFileTypes: true });
		expect(entriesAfterFailure.filter(entry => entry.isDirectory())).toHaveLength(0);

		__providerInFlightForTesting.setTestHooks(undefined);
		const second = streamSimple(mock.model, context(), { maxInFlightRequests: { tests: 1 } });
		const secondMessage = await raceWithTimeout(
			second.result(),
			2_000,
			"Timed out waiting for subsequent request to acquire permit",
		);
		expect(secondMessage.content).toEqual([{ type: "text", text: "reply 2" }]);
		expect(mock.calls).toHaveLength(2);
	});

	test("times out a stalled lease removal, announces the leak, and still wakes waiters", async () => {
		const providerDir = limiterDir("tests");
		const leasePath = path.join(providerDir, "stalled-remove-lease");
		await fs.mkdir(leasePath, { recursive: true });
		await fs.writeFile(
			path.join(leasePath, "info.json"),
			JSON.stringify({ pid: process.pid, timestamp: Date.now(), token: "stalled-remove" }),
		);

		const stalledRemove = Promise.withResolvers<void>();
		const logs: Array<Record<string, unknown>> = [];
		await logger.withLogRedaction(
			line => {
				logs.push(JSON.parse(line) as Record<string, unknown>);
				return line;
			},
			() =>
				__providerInFlightForTesting.releaseLease(
					{ path: leasePath },
					{ releaseTimeoutMs: 25, removeLeaseDir: () => stalledRemove.promise },
				),
		);

		// A late rejection from the abandoned removal must not become an unhandled rejection.
		stalledRemove.reject(new Error("late removal failure"));
		await delay(0);

		const wakeupStat = await fs.stat(path.join(providerDir, ".wakeup"));
		expect(wakeupStat.isFile()).toBe(true);
		expect(
			logs.some(
				entry =>
					entry.level === "warn" &&
					entry.message ===
						"Provider in-flight lease could not be removed; it will hold a slot for this provider" &&
					entry.leasePath === leasePath &&
					entry.lease === "own lease" &&
					entry.error === "Provider in-flight lease cleanup timed out",
			),
		).toBe(true);
	});

	test("times out a stalled wakeup write so stream completion does not hang and late rejection is handled", async () => {
		registerMockApi();
		const providerDir = limiterDir("tests");
		const wakeupStarted = Promise.withResolvers<void>();
		const stalledWakeup = Promise.withResolvers<void>();
		let wakeupCalls = 0;
		const unhandledRejections: unknown[] = [];
		const onUnhandledRejection = (reason: unknown): void => {
			unhandledRejections.push(reason);
		};
		process.on("unhandledRejection", onUnhandledRejection);

		__providerInFlightForTesting.setTestHooks({
			releaseTimeoutMs: 25,
			async writeWakeup(_dir, defaultWrite) {
				wakeupCalls++;
				if (wakeupCalls === 1) {
					wakeupStarted.resolve();
					await stalledWakeup.promise;
					return;
				}
				await defaultWrite();
			},
		});

		try {
			const mock = createMockModel({ provider: "tests", responses: [{ content: ["reply"] }] });
			const logs: Array<Record<string, unknown>> = [];
			const result = await logger.withLogRedaction(
				line => {
					logs.push(JSON.parse(line) as Record<string, unknown>);
					return line;
				},
				async () => {
					const stream = streamSimple(mock.model, context(), { maxInFlightRequests: { tests: 1 } });
					const message = await raceWithTimeout(
						stream.result(),
						2_000,
						"Timed out waiting for stream completion when wakeup write stalled",
					);

					await raceWithTimeout(wakeupStarted.promise, 1_000, "Expected wakeup write hook to be invoked");
					expect(
						logs.some(
							entry =>
								entry.level === "warn" &&
								entry.message ===
									"Provider in-flight wakeup signal timed out; queued requests will wait for the fallback timer" &&
								entry.dir === providerDir,
						),
					).toBe(true);

					// A late rejection from the abandoned .wakeup write must be caught cleanly with zero unhandled rejections.
					stalledWakeup.reject(new Error("late wakeup write failure"));
					await delay(0);

					expect(
						logs.some(
							entry =>
								entry.level === "warn" &&
								entry.message ===
									"Provider in-flight wakeup could not be written; queued requests will wait for the fallback timer" &&
								entry.dir === providerDir &&
								entry.error === "late wakeup write failure",
						),
					).toBe(true);

					return message;
				},
			);

			expect(result.content).toEqual([{ type: "text", text: "reply" }]);
			expect(wakeupCalls).toBe(1);
			expect(unhandledRejections).toEqual([]);
			const entries = await fs.readdir(providerDir, { withFileTypes: true });
			expect(entries.filter(entry => entry.isDirectory())).toHaveLength(0);
			expect(entries.some(entry => entry.name === ".wakeup")).toBe(false);
		} finally {
			stalledWakeup.resolve();
			process.off("unhandledRejection", onUnhandledRejection);
			__providerInFlightForTesting.setTestHooks(undefined);
		}
	});

	test("removes an aborted queued request without dispatching it", async () => {
		registerMockApi();
		const firstStarted = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		let callIndex = 0;
		const mock = createMockModel({
			provider: "tests",
			handler: async () => {
				callIndex++;
				if (callIndex === 1) {
					firstStarted.resolve();
					await releaseFirst.promise;
				}
				return { content: [`reply ${callIndex}`] };
			},
		});

		const first = streamSimple(mock.model, context(), { maxInFlightRequests: { tests: 1 } });
		const firstResult = first.result();
		await firstStarted.promise;

		const controller = new AbortController();
		const second = streamSimple(mock.model, context(), {
			maxInFlightRequests: { tests: 1 },
			signal: controller.signal,
		});
		controller.abort(new Error("cancel queued request"));

		await expect(second.result()).rejects.toThrow("cancel queued request");
		expect(mock.calls).toHaveLength(1);

		releaseFirst.resolve();
		await firstResult;
		expect(mock.calls).toHaveLength(1);
	});

	test("shares limits with leases created by another process", async () => {
		registerMockApi();
		const providerDir = limiterDir("tests");
		const externalLease = path.join(providerDir, "external");
		await fs.mkdir(externalLease, { recursive: true });
		await Bun.write(
			path.join(externalLease, "info.json"),
			JSON.stringify({ pid: process.pid, timestamp: Date.now(), token: "external" }),
		);

		const controller = new AbortController();
		const mock = createMockModel({ provider: "tests", responses: [{ content: ["reply"] }] });
		const stream = streamSimple(mock.model, context(), {
			maxInFlightRequests: { tests: 1 },
			signal: controller.signal,
		});

		await Bun.sleep(150);
		expect(mock.calls).toHaveLength(0);

		await fs.rm(externalLease, { recursive: true, force: true });
		await Bun.write(path.join(providerDir, ".wakeup"), String(Date.now()));
		const result = await stream.result();
		expect(result.content).toEqual([{ type: "text", text: "reply" }]);
		expect(mock.calls).toHaveLength(1);
	});

	test("does not signal waiters when no slot was freed", async () => {
		registerMockApi();
		const providerDir = limiterDir("tests");
		const externalLease = path.join(providerDir, "external");
		await fs.mkdir(externalLease, { recursive: true });
		await Bun.write(
			path.join(externalLease, "info.json"),
			JSON.stringify({ pid: process.pid, timestamp: Date.now(), token: "external" }),
		);

		const controller = new AbortController();
		const mock = createMockModel({ provider: "tests", responses: [{ content: ["reply"] }] });
		const stream = streamSimple(mock.model, context(), {
			maxInFlightRequests: { tests: 1 },
			signal: controller.signal,
		});

		await Bun.sleep(50);
		expect(await Bun.file(path.join(providerDir, ".wakeup")).exists()).toBe(false);
		expect(mock.calls).toHaveLength(0);

		controller.abort(new Error("cancel saturated waiter"));
		await expect(stream.result()).rejects.toThrow("cancel saturated waiter");
	});

	test("does not signal waiters when acquiring a slot", async () => {
		registerMockApi();
		const providerDir = limiterDir("tests");
		const firstStarted = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		const mock = createMockModel({
			provider: "tests",
			handler: async () => {
				firstStarted.resolve();
				await releaseFirst.promise;
				return { content: ["reply"] };
			},
		});

		const stream = streamSimple(mock.model, context(), { maxInFlightRequests: { tests: 1 } });
		await firstStarted.promise;

		expect(await Bun.file(path.join(providerDir, ".wakeup")).exists()).toBe(false);

		releaseFirst.resolve();
		const result = await stream.result();
		expect(result.content).toEqual([{ type: "text", text: "reply" }]);
	});

	test("does not reap a live lock just because its timestamp is old", async () => {
		registerMockApi();
		const lockDir = __providerInFlightForTesting.lockDir("tests");
		await fs.mkdir(lockDir, { recursive: true });
		await Bun.write(
			path.join(lockDir, "info.json"),
			JSON.stringify({ pid: process.pid, timestamp: Date.now() - 60_000, token: "live-lock" }),
		);

		const controller = new AbortController();
		const mock = createMockModel({ provider: "tests", responses: [{ content: ["reply"] }] });
		const stream = streamSimple(mock.model, context(), {
			maxInFlightRequests: { tests: 1 },
			signal: controller.signal,
		});

		await Bun.sleep(150);
		expect(mock.calls).toHaveLength(0);

		controller.abort(new Error("cancel lock waiter"));
		await expect(stream.result()).rejects.toThrow("cancel lock waiter");
		expect(mock.calls).toHaveLength(0);
	});

	test("treats unreadable fresh lease info as active", async () => {
		registerMockApi();
		const providerDir = limiterDir("tests");
		const externalLease = path.join(providerDir, "partial-info");
		await fs.mkdir(externalLease, { recursive: true });
		const old = new Date(Date.now() - 60_000);
		await fs.utimes(externalLease, old, old);
		await Bun.write(path.join(externalLease, "info.json"), "{");

		const controller = new AbortController();
		const mock = createMockModel({ provider: "tests", responses: [{ content: ["reply"] }] });
		const stream = streamSimple(mock.model, context(), {
			maxInFlightRequests: { tests: 1 },
			signal: controller.signal,
		});

		await Bun.sleep(150);
		expect(mock.calls).toHaveLength(0);

		controller.abort(new Error("cancel partial-info waiter"));
		await expect(stream.result()).rejects.toThrow("cancel partial-info waiter");
		expect(mock.calls).toHaveLength(0);
	});

	test("does not delete a fresh lock after observing a stale lock", async () => {
		const lockDir = __providerInFlightForTesting.lockDir("tests");
		await fs.mkdir(lockDir, { recursive: true });
		await Bun.write(
			path.join(lockDir, "info.json"),
			JSON.stringify({ pid: 999999, timestamp: Date.now() - 60_000, token: "stale-lock" }),
		);
		const staleRelease = await __providerInFlightForTesting.captureStaleLockRelease("tests");
		expect(staleRelease).not.toBeNull();

		await fs.rm(lockDir, { recursive: true, force: true });
		await fs.mkdir(lockDir, { recursive: true });
		await Bun.write(
			path.join(lockDir, "info.json"),
			JSON.stringify({ pid: process.pid, timestamp: Date.now(), token: "fresh-lock" }),
		);

		await staleRelease?.();

		const remaining = JSON.parse(await Bun.file(path.join(lockDir, "info.json")).text()) as { token: string };
		expect(remaining.token).toBe("fresh-lock");
	});

	test("does not delete a fresh lock after a write-failure cleanup observes an old lock", async () => {
		const lockDir = __providerInFlightForTesting.lockDir("tests");
		await fs.mkdir(lockDir, { recursive: true });
		const staleCleanup = await __providerInFlightForTesting.captureLockDirRelease("tests");
		expect(staleCleanup).not.toBeNull();

		await fs.rm(lockDir, { recursive: true, force: true });
		await fs.mkdir(lockDir, { recursive: true });
		await Bun.write(
			path.join(lockDir, "info.json"),
			JSON.stringify({ pid: process.pid, timestamp: Date.now(), token: "fresh-lock" }),
		);

		await staleCleanup?.();

		const remaining = JSON.parse(await Bun.file(path.join(lockDir, "info.json")).text()) as { token: string };
		expect(remaining.token).toBe("fresh-lock");
	});

	test("does not dispatch when aborted immediately after slot acquisition", async () => {
		registerMockApi();
		const controller = new AbortController();
		const mock = createMockModel({ provider: "tests", responses: [{ content: ["reply"] }] });
		const stream = streamSimple(mock.model, context(), {
			maxInFlightRequests: { tests: 1 },
			signal: controller.signal,
		});

		controller.abort(new Error("cancel acquired request"));

		await expect(stream.result()).rejects.toThrow("cancel acquired request");
		expect(mock.calls).toHaveLength(0);
	});

	test("uses opaque path segments for provider ids", async () => {
		const dir = limiterDir("..");
		const relative = path.relative(limiterRoot!, dir);

		expect(relative).not.toBe("");
		expect(relative.startsWith("..")).toBe(false);
		expect(path.isAbsolute(relative)).toBe(false);
	});
});

/**
 * A request that fails AFTER acquiring an in-flight slot must give the slot
 * back. The happy-path tests above only prove the slot is released when a
 * request completes normally; they never exercise the `catch` arm of
 * `withProviderInFlightLimit`, which is the arm that runs when the provider
 * throws mid-dispatch (a dropped connection, a 5xx, a handler that rejects).
 *
 * If that arm ever stops releasing the slot, the failure is silent and
 * catastrophic: the lease dir stays on disk with a live heartbeat, so it never
 * ages into staleness (30s) and never gets reaped. With `maxInFlightRequests`
 * set to 1, the very next request to that provider blocks forever. These tests
 * make that regression a hard, fast failure instead of a production wedge.
 */
describe("provider in-flight slot release on failure", () => {
	beforeEach(async () => {
		await useIsolatedLimiterRoot();
	});

	test("releases the slot after a mid-dispatch failure so a queued request proceeds", async () => {
		registerMockApi();
		const firstStarted = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		let callIndex = 0;
		const mock = createMockModel({
			provider: "tests",
			handler: async () => {
				callIndex++;
				if (callIndex === 1) {
					firstStarted.resolve();
					await releaseFirst.promise;
					throw new Error("provider exploded mid-dispatch");
				}
				return { content: [`reply ${callIndex}`] };
			},
		});

		const first = streamSimple(mock.model, context(), { maxInFlightRequests: { tests: 1 } });
		const firstResult = first.result();
		await firstStarted.promise;

		// The second request queues behind the in-flight (soon-to-fail) first one;
		// with a limit of 1 it cannot dispatch until the slot is freed.
		const second = streamSimple(mock.model, context(), { maxInFlightRequests: { tests: 1 } });
		await Bun.sleep(20);
		expect(mock.calls).toHaveLength(1);

		// The first request now fails. Its slot MUST be released here, or the
		// second request never dispatches and this test hangs to timeout.
		releaseFirst.resolve();
		await expect(firstResult).rejects.toThrow("provider exploded mid-dispatch");

		const secondMessage = await second.result();
		expect(secondMessage.content).toEqual([{ type: "text", text: "reply 2" }]);
		expect(mock.calls).toHaveLength(2);
	});

	/**
	 * A timeout is an abort delivered while the provider is already streaming,
	 * which is a different exit from the mid-dispatch throw above: the failure
	 * arrives from OUTSIDE the dispatch, through the signal, rather than from the
	 * handler returning. It has to release the slot on the same path.
	 *
	 * The lease is a directory on disk, so a leak here does not merely stall this
	 * process: the slot stays taken for every future request against that provider
	 * until the stale reaper reclaims it, and the symptom is requests that hang
	 * with no error anywhere. A request-timeout is exactly the moment a user is
	 * most likely to retry, so the leak would compound.
	 */
	test("releases the slot when a request is aborted mid-stream, and the retry succeeds", async () => {
		registerMockApi();
		const providerDir = limiterDir("tests");
		const started = Promise.withResolvers<void>();
		const neverResolves = Promise.withResolvers<void>();
		let callIndex = 0;
		const mock = createMockModel({
			provider: "tests",
			handler: async (_ctx, options?: { signal?: AbortSignal }) => {
				callIndex++;
				if (callIndex === 1) {
					started.resolve();
					// Hang like a stalled upstream so the abort lands mid-request.
					await new Promise<void>((_resolve, reject) => {
						options?.signal?.addEventListener("abort", () => reject(options.signal?.reason));
						void neverResolves.promise;
					});
				}
				return { content: [`reply ${callIndex}`] };
			},
		});

		const controller = new AbortController();
		const stalled = streamSimple(mock.model, context(), {
			maxInFlightRequests: { tests: 1 },
			signal: controller.signal,
		});
		const stalledResult = stalled.result().catch((error: unknown) => error);
		await started.promise;

		controller.abort(new Error("request timed out"));
		await stalledResult;

		// No lease is left on disk for the reaper to clean up later. `lock*` and the
		// dot-prefixed waiter-wakeup file are limiter bookkeeping, not held slots.
		const entries = await fs.readdir(providerDir).catch(() => [] as string[]);
		expect(entries.filter(entry => !entry.startsWith("lock") && !entry.startsWith("."))).toEqual([]);

		// And the slot is genuinely free, not merely unreferenced: a fresh request
		// acquires it and completes.
		const retry = streamSimple(mock.model, context(), { maxInFlightRequests: { tests: 1 } });
		const message = await retry.result();
		expect(message.content).toEqual([{ type: "text", text: "reply 2" }]);
	});

	test("does not leak slots across repeated mid-dispatch failures", async () => {
		registerMockApi();
		const FAILURES = 4;
		let callIndex = 0;
		const mock = createMockModel({
			provider: "tests",
			handler: async () => {
				callIndex++;
				if (callIndex <= FAILURES) throw new Error(`boom ${callIndex}`);
				return { content: [`reply ${callIndex}`] };
			},
		});

		// Every failure must return its slot. A slow leak (one lease not released
		// per failure) would only surface after several failures, so drive a run
		// of them before proving a fresh request can still acquire the sole slot.
		for (let i = 1; i <= FAILURES; i++) {
			const failing = streamSimple(mock.model, context(), { maxInFlightRequests: { tests: 1 } });
			await expect(failing.result()).rejects.toThrow(`boom ${i}`);
		}

		const ok = streamSimple(mock.model, context(), { maxInFlightRequests: { tests: 1 } });
		const message = await ok.result();
		expect(message.content).toEqual([{ type: "text", text: `reply ${FAILURES + 1}` }]);
		expect(mock.calls).toHaveLength(FAILURES + 1);
	});

	test("signals waiters when releasing the slot after a failure", async () => {
		registerMockApi();
		const providerDir = limiterDir("tests");
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const mock = createMockModel({
			provider: "tests",
			handler: async () => {
				started.resolve();
				await release.promise;
				throw new Error("boom");
			},
		});

		const stream = streamSimple(mock.model, context(), { maxInFlightRequests: { tests: 1 } });
		const result = stream.result();
		await started.promise;

		// Acquiring an uncontended slot writes no wakeup (see the acquisition test
		// above), so the file must be absent while the request is still in flight.
		expect(await Bun.file(path.join(providerDir, ".wakeup")).exists()).toBe(false);

		release.resolve();
		await expect(result).rejects.toThrow("boom");

		// Releasing the slot on the error path must still wake any waiter, exactly
		// as the success path does. Prove the wakeup was written by the release,
		// not merely by a queued waiter's fallback timer (there is no waiter here).
		expect(await Bun.file(path.join(providerDir, ".wakeup")).exists()).toBe(true);
	});
});
