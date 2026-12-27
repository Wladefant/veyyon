import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { Agent } from "@veyyon/agent-core";
import * as compactionModule from "@veyyon/agent-core/compaction";
import { CompactionCancelledError } from "@veyyon/agent-core/compaction";
import { AuthStorage } from "@veyyon/ai/auth-storage";
import { emptyUsage } from "@veyyon/catalog/models";
import { ModelRegistry } from "@veyyon/coding-agent/config/model-registry";
import { Settings } from "@veyyon/coding-agent/config/settings";
import type { ExtensionRunner } from "@veyyon/coding-agent/extensibility/extensions";
import { AgentSession } from "@veyyon/coding-agent/session/agent-session";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import { FileSessionStorage } from "@veyyon/kernel/session/session-storage";
import { logger, TempDir } from "@veyyon/utils";
import { requireBundledModel } from "../../agent/test/helpers";

const BOUNDED_WAIT_MS = 2_000;

const USAGE = { ...emptyUsage(), input: 1_000, output: 100, totalTokens: 1_100 };

// Bounded-wait failure deadline (cleared immediately when the awaited promise settles).
async function within<T>(operation: Promise<T>, label: string, ms = BOUNDED_WAIT_MS): Promise<T> {
	const deadline = Promise.withResolvers<never>();
	const timer = setTimeout(
		() => deadline.reject(new Error(`Fixture phase "${label}" did not finish within ${ms}ms`)),
		ms,
	);
	try {
		return await Promise.race([operation, deadline.promise]);
	} finally {
		clearTimeout(timer);
	}
}

describe("manual compact cancellation releases in-progress state", () => {
	const activeSessions: AgentSession[] = [];
	const authStores: AuthStorage[] = [];
	const tempDirs: TempDir[] = [];
	const pendingReleases: Array<PromiseWithResolvers<void>> = [];

	afterEach(async () => {
		for (const release of pendingReleases.splice(0)) {
			release.resolve();
		}
		vi.restoreAllMocks();
		await Promise.all(activeSessions.splice(0).map(session => session.dispose()));
		for (const store of authStores.splice(0)) {
			store.close();
		}
		for (const dir of tempDirs.splice(0)) {
			await dir.remove();
		}
	});

	async function createCompactionFixture(extensionRunner?: ExtensionRunner, storage?: FileSessionStorage) {
		const tempDir = TempDir.createSync("@pi-compaction-abort-");
		tempDirs.push(tempDir);
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStores.push(authStorage);
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(authStorage);
		const sessionManager = SessionManager.create(tempDir.path(), tempDir.path(), storage);

		const bundled = requireBundledModel("anthropic", "claude-sonnet-4-5");
		const model = { ...bundled, contextWindow: 200_000, maxTokens: 64_000 };

		for (let i = 0; i < 4; i++) {
			sessionManager.appendMessage({ role: "user", content: `question ${i}`, timestamp: Date.now() });
			sessionManager.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: `answer ${i}` }],
				api: model.api,
				provider: "anthropic",
				model: model.id,
				stopReason: "stop",
				usage: USAGE,
				timestamp: Date.now(),
			});
		}

		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
		});
		const session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.keepRecentTokens": 1,
				"compaction.remote": false,
				"retry.enabled": false,
			}),
			modelRegistry,
			extensionRunner,
		});
		activeSessions.push(session);
		return { session, sessionManager };
	}

	it("rejects promptly, clears isCompacting, ignores late completion, and allows retry when provider compact ignores AbortSignal", async () => {
		const { session, sessionManager } = await createCompactionFixture();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		pendingReleases.push(release);

		let attempt = 0;
		vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => {
			attempt += 1;
			if (attempt === 1) {
				entered.resolve();
				await release.promise;
				return {
					summary: "LATE_PROVIDER_SUMMARY",
					shortSummary: undefined,
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: preparation.tokensBefore,
					details: {},
				};
			}
			return {
				summary: "HEALTHY_RETRY_SUMMARY",
				shortSummary: undefined,
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				details: {},
			};
		});

		const compactPromise = session.compact();
		await within(entered.promise, "provider compact entered");
		expect(session.isCompacting).toBe(true);

		session.abortCompaction();

		const rejection = await within(
			compactPromise.then(
				() => undefined,
				error => error,
			),
			"manual compact rejection after abortCompaction",
		);
		expect(rejection).toBeInstanceOf(CompactionCancelledError);
		expect(session.isCompacting).toBe(false);

		release.resolve();
		const flushed = Promise.withResolvers<void>();
		queueMicrotask(() => flushed.resolve());
		await flushed.promise;
		expect(sessionManager.getBranch().filter(entry => entry.type === "compaction")).toHaveLength(0);

		const retryResult = await within(session.compact(), "healthy manual compact retry");
		expect(retryResult.summary).toBe("HEALTHY_RETRY_SUMMARY");
		expect(session.isCompacting).toBe(false);
		expect(attempt).toBe(2);
		const compactions = sessionManager.getBranch().filter(entry => entry.type === "compaction");
		expect(compactions).toHaveLength(1);
		expect(compactions[0]?.summary).toBe("HEALTHY_RETRY_SUMMARY");
	});

	it("rejects promptly, clears isCompacting, ignores late completion, and allows retry when session_before_compact ignores AbortSignal", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		pendingReleases.push(release);

		let attempt = 0;
		const extensionRunner = {
			hasHandlers: (eventType: string) => eventType === "session_before_compact",
			emit: async (event: { type: string; preparation?: { firstKeptEntryId: string; tokensBefore: number } }) => {
				if (event.type !== "session_before_compact" || !event.preparation) return undefined;
				attempt += 1;
				if (attempt === 1) {
					entered.resolve();
					await release.promise;
					return {
						compaction: {
							summary: "LATE_HOOK_SUMMARY",
							shortSummary: undefined,
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							details: {},
						},
					};
				}
				return {
					compaction: {
						summary: "HEALTHY_HOOK_RETRY",
						shortSummary: undefined,
						firstKeptEntryId: event.preparation.firstKeptEntryId,
						tokensBefore: event.preparation.tokensBefore,
						details: {},
					},
				};
			},
		} as unknown as ExtensionRunner;

		const { session, sessionManager } = await createCompactionFixture(extensionRunner);

		const compactPromise = session.compact();
		await within(entered.promise, "session_before_compact entered");
		expect(session.isCompacting).toBe(true);

		session.abortCompaction();

		const rejection = await within(
			compactPromise.then(
				() => undefined,
				error => error,
			),
			"manual compact rejection after hook abortCompaction",
		);
		expect(rejection).toBeInstanceOf(CompactionCancelledError);
		expect(session.isCompacting).toBe(false);

		release.resolve();
		const flushed = Promise.withResolvers<void>();
		queueMicrotask(() => flushed.resolve());
		await flushed.promise;
		expect(sessionManager.getBranch().filter(entry => entry.type === "compaction")).toHaveLength(0);

		const retryResult = await within(session.compact(), "healthy manual compact retry after hook abort");
		expect(retryResult.summary).toBe("HEALTHY_HOOK_RETRY");
		expect(session.isCompacting).toBe(false);
		expect(attempt).toBe(2);
		const compactions = sessionManager.getBranch().filter(entry => entry.type === "compaction");
		expect(compactions).toHaveLength(1);
		expect(compactions[0]?.summary).toBe("HEALTHY_HOOK_RETRY");
	});

	it.each(["manual", "idle"] as const)(
		"times out a stalled %s compaction and leaves the journal unchanged",
		async mode => {
			const entered = Promise.withResolvers<AbortSignal>();
			const release = Promise.withResolvers<void>();
			pendingReleases.push(release);
			const extensionRunner = {
				hasHandlers: (eventType: string) => eventType === "session_before_compact",
				emit: async (event: { type: string; signal: AbortSignal }) => {
					if (event.type !== "session_before_compact") return;
					entered.resolve(event.signal);
					await release.promise;
				},
			} as unknown as ExtensionRunner;
			const { session, sessionManager } = await createCompactionFixture(extensionRunner);
			const autoEnded = Promise.withResolvers<{ aborted: boolean; errorMessage?: string }>();
			session.subscribe(event => {
				if (event.type === "auto_compaction_end") autoEnded.resolve(event);
			});
			vi.useFakeTimers();
			try {
				const compacting =
					mode === "manual" ? session.compact().catch((error: unknown) => error) : session.runIdleCompaction();
				const signal = await entered.promise;
				expect(signal.aborted).toBe(false);
				vi.advanceTimersByTime(8 * 60_000);
				const result = await compacting;
				if (mode === "manual") {
					expect(result).toMatchObject({
						name: "TimeoutError",
						message: "Compaction timed out during before hook",
					});
				} else {
					expect(await autoEnded.promise).toMatchObject({
						aborted: false,
						errorMessage: "Auto-compaction failed: Compaction timed out during before hook",
					});
				}
				expect(signal.aborted).toBe(true);
				expect(session.isCompacting).toBe(false);
				expect(sessionManager.getBranch().some(entry => entry.type === "compaction")).toBe(false);
			} finally {
				vi.useRealTimers();
				release.resolve();
			}
		},
	);

	it("logs session-scoped stage start, finish, and elapsedMs across manual compaction", async () => {
		const { session } = await createCompactionFixture();
		const stageLogs: Array<{ message: string; context: Record<string, unknown> }> = [];
		vi.spyOn(logger, "info").mockImplementation((message, context) => {
			if (message === "Compaction stage started" || message === "Compaction stage finished") {
				stageLogs.push({ message, context: context ? { ...context } : {} });
			}
		});
		vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "SECRET_SUMMARY_BODY_DO_NOT_LOG",
			shortSummary: undefined,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));

		const result = await within(session.compact(), "logged manual compact");
		expect(result.summary).toBe("SECRET_SUMMARY_BODY_DO_NOT_LOG");
		expect(JSON.stringify(stageLogs)).not.toContain("SECRET_SUMMARY_BODY_DO_NOT_LOG");

		const expectedStages = ["abort_drain", "prepare", "before_hook", "hook_preparation", "summary", "journal_commit"];
		const started = stageLogs.filter(entry => entry.message === "Compaction stage started");
		const finished = stageLogs.filter(entry => entry.message === "Compaction stage finished");
		expect(started.map(entry => entry.context.stage)).toEqual(expectedStages);
		expect(finished.map(entry => entry.context.stage)).toEqual(expectedStages);
		for (const entry of finished) {
			expect(entry.context.sessionId).toBe(session.sessionId);
			expect(entry.context.mode).toBe("manual");
			expect(entry.context.reason).toBe("user_requested");
			expect(entry.context.outcome).toBe("ok");
			expect(typeof entry.context.elapsedMs).toBe("number");
			expect(Number(entry.context.elapsedMs)).toBeGreaterThanOrEqual(0);
		}
	});

	it("rejects with CompactionCancelledError when cancelled during abort_drain without entering prepare", async () => {
		const { session } = await createCompactionFixture();
		const stageLogs: Array<{ message: string; context: Record<string, unknown> }> = [];
		vi.spyOn(logger, "info").mockImplementation((message, context) => {
			if (message === "Compaction stage started" || message === "Compaction stage finished") {
				stageLogs.push({ message, context: context ? { ...context } : {} });
			}
		});
		const enteredAbort = Promise.withResolvers<void>();
		const releaseAbort = Promise.withResolvers<void>();
		pendingReleases.push(releaseAbort);
		const realAbort = session.abort.bind(session);
		vi.spyOn(session, "abort").mockImplementationOnce(async options => {
			enteredAbort.resolve();
			await releaseAbort.promise;
			await realAbort(options);
		});

		const compactPromise = session.compact();
		await within(enteredAbort.promise, "abort_drain entered");
		expect(session.isCompacting).toBe(true);
		session.abortCompaction();
		releaseAbort.resolve();

		const rejection = await within(
			compactPromise.then(
				() => undefined,
				error => error,
			),
			"manual compact rejected after abort_drain cancel",
		);
		expect(rejection).toBeInstanceOf(CompactionCancelledError);
		expect(session.isCompacting).toBe(false);
		expect(stageLogs.some(entry => entry.context.stage === "prepare")).toBe(false);
		expect(
			stageLogs.find(entry => entry.message === "Compaction stage finished" && entry.context.stage === "abort_drain")
				?.context.outcome,
		).toBe("cancelled");
	});

	it.each(["abort", "timeout"] as const)(
		"clears isCompacting and keeps the committed compaction when session_compact stalls on %s",
		async trigger => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			pendingReleases.push(release);
			let emitCount = 0;
			const extensionRunner = {
				hasHandlers: (eventType: string) => eventType === "session_compact",
				emit: async (event: { type: string }) => {
					if (event.type !== "session_compact") return undefined;
					emitCount += 1;
					if (emitCount === 1) {
						entered.resolve();
						await release.promise;
					}
					return undefined;
				},
			} as unknown as ExtensionRunner;

			const { session, sessionManager } = await createCompactionFixture(extensionRunner);
			vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
				summary: "COMMITTED_BEFORE_STALLED_HOOK",
				shortSummary: undefined,
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				details: {},
			}));

			if (trigger === "timeout") vi.useFakeTimers();
			try {
				const compactPromise = session.compact();
				await entered.promise;
				expect(session.isCompacting).toBe(true);
				if (trigger === "abort") {
					session.abortCompaction();
				} else {
					vi.advanceTimersByTime(8 * 60_000);
				}
				const result = await compactPromise;
				expect(result.summary).toBe("COMMITTED_BEFORE_STALLED_HOOK");
				expect(session.isCompacting).toBe(false);
				const compactions = sessionManager.getBranch().filter(entry => entry.type === "compaction");
				expect(compactions).toHaveLength(1);
				expect(compactions[0]?.summary).toBe("COMMITTED_BEFORE_STALLED_HOOK");
			} finally {
				if (trigger === "timeout") vi.useRealTimers();
				release.resolve();
			}
		},
	);

	it("forwards AbortSignal to shake rescue rewrites, releases .jsonl.lock, and restores originals on cancel", async () => {
		const storage = new FileSessionStorage();
		const { session, sessionManager } = await createCompactionFixture(undefined, storage);
		const huge = "shake-original-output-".repeat(2_000);
		sessionManager.appendMessage({ role: "user", content: "inspect output", timestamp: Date.now() });
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "toolCall", id: "call-big", name: "bash", arguments: { command: "cat big.log" } }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			stopReason: "toolUse",
			usage: USAGE,
			timestamp: Date.now(),
		});
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "call-big",
			toolName: "bash",
			content: [{ type: "text", text: huge }],
			isError: false,
			timestamp: Date.now(),
		});
		sessionManager.appendMessage({ role: "user", content: "follow up", timestamp: Date.now() });
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "done" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			stopReason: "stop",
			usage: USAGE,
			timestamp: Date.now(),
		});
		await sessionManager.flush();
		const journal = sessionManager.getSessionFile()!;
		const before = await fsp.readFile(journal, "utf8");

		const entered = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		pendingReleases.push(resume);
		const realRewrite = storage.rewriteTailAtomic.bind(storage);
		vi.spyOn(storage, "rewriteTailAtomic").mockImplementationOnce(async (...args) => {
			entered.resolve();
			await resume.promise;
			await realRewrite(...args);
		});

		const controller = new AbortController();
		const shaking = session.shake("elide", { signal: controller.signal });
		await within(entered.promise, "shake tail rewrite entered under lock");
		expect((await fsp.stat(`${journal}.lock`)).isDirectory()).toBe(true);

		controller.abort(new DOMException("Compaction timed out during post-compaction recovery", "TimeoutError"));
		resume.resolve();
		const rejection = await within(
			shaking.then(
				() => undefined,
				error => error,
			),
			"shake rejection on cancel",
		);
		expect(rejection).toMatchObject({ name: "TimeoutError" });
		expect(await fsp.stat(`${journal}.lock`).catch((error: NodeJS.ErrnoException) => error.code)).toBe("ENOENT");
		expect(JSON.stringify(sessionManager.getBranch())).toContain(huge);
		expect(await fsp.readFile(journal, "utf8")).toBe(before);
	});

	it("dispatches session_compact even when aborted during post-commit pruning and finishes within the wait bound if the hook hangs", async () => {
		const pruneEntered = Promise.withResolvers<void>();
		const pruneRelease = Promise.withResolvers<void>();
		const hookEntered = Promise.withResolvers<void>();
		const hookRelease = Promise.withResolvers<void>();
		pendingReleases.push(pruneRelease, hookRelease);

		const emittedEvents: string[] = [];
		let compactEntryId: string | undefined;
		const extensionRunner = {
			hasHandlers: (eventType: string) => eventType === "session_before_compact" || eventType === "session_compact",
			emit: async (event: { type: string; compactionEntry?: { id: string } }) => {
				emittedEvents.push(event.type);
				if (event.type === "session_compact") {
					compactEntryId = event.compactionEntry?.id;
					hookEntered.resolve();
					await hookRelease.promise;
					throw new Error("late session_compact rejection after wait released");
				}
				return undefined;
			},
		} as unknown as ExtensionRunner;

		const { session, sessionManager } = await createCompactionFixture(extensionRunner);
		vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "COMMITTED_BEFORE_PRUNE_ABORT",
			shortSummary: undefined,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));
		vi.spyOn(session, "pruneDiscoveredToolsAfterCompaction").mockImplementation(async () => {
			pruneEntered.resolve();
			await pruneRelease.promise;
		});

		const unhandledRejections: unknown[] = [];
		const onUnhandledRejection = (reason: unknown): void => {
			unhandledRejections.push(reason);
		};
		process.on("unhandledRejection", onUnhandledRejection);
		try {
			const compactPromise = session.compact();
			await within(pruneEntered.promise, "post-commit pruning entered");
			expect(session.isCompacting).toBe(true);

			session.abortCompaction();

			const result = await within(compactPromise, "manual compact finishes despite hanging session_compact");
			expect(result.summary).toBe("COMMITTED_BEFORE_PRUNE_ABORT");
			expect(session.isCompacting).toBe(false);
			const compactions = sessionManager.getBranch().filter(entry => entry.type === "compaction");
			expect(compactions).toHaveLength(1);
			expect(compactions[0]?.summary).toBe("COMMITTED_BEFORE_PRUNE_ABORT");

			await within(hookEntered.promise, "session_compact hook dispatched");
			expect(emittedEvents).toEqual(["session_before_compact", "session_compact"]);
			expect(compactEntryId).toBe(compactions[0]?.id);

			pruneRelease.resolve();
			hookRelease.resolve();
			const flushed = Promise.withResolvers<void>();
			setTimeout(() => flushed.resolve(), 10);
			await flushed.promise;
			expect(unhandledRejections).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandledRejection);
			pruneRelease.resolve();
			hookRelease.resolve();
		}
	});
});
