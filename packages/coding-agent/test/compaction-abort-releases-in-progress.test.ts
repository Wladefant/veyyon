import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { Agent, type StreamFn } from "@veyyon/agent-core";
import * as compactionModule from "@veyyon/agent-core/compaction";
import {
	CompactionCancelledError,
	REMOTE_COMPACTION_PRESERVE_KEY,
	type RemoteCompactionPreserveData,
} from "@veyyon/agent-core/compaction";
import { AuthStorage } from "@veyyon/ai/auth-storage";
import { AssistantMessageEventStream } from "@veyyon/ai/utils/event-stream";
import { emptyUsage } from "@veyyon/catalog/models";
import { ModelRegistry } from "@veyyon/coding-agent/config/model-registry";
import { Settings } from "@veyyon/coding-agent/config/settings";
import type { ExtensionRunner } from "@veyyon/coding-agent/extensibility/extensions";
import { AgentSession } from "@veyyon/coding-agent/session/agent-session";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import { FileSessionStorage } from "@veyyon/kernel/session/session-storage";
import { logger, TempDir, untilAborted } from "@veyyon/utils";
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

	async function createCompactionFixture(
		extensionRunner?: ExtensionRunner,
		storage?: FileSessionStorage,
		streamFn?: StreamFn,
	) {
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
			...(streamFn ? { streamFn } : {}),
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
		return { session, sessionManager, modelRegistry };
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

	it.each(["abort", "timeout"] as const)(
		"exits promptly and clears isCompacting when manual compact abort_drain stalls on %s",
		async trigger => {
			const { session, sessionManager } = await createCompactionFixture();
			const stageLogs: Array<{ message: string; context: Record<string, unknown> }> = [];
			vi.spyOn(logger, "info").mockImplementation((message, context) => {
				if (message === "Compaction stage started" || message === "Compaction stage finished") {
					stageLogs.push({ message, context: context ? { ...context } : {} });
				}
			});
			const enteredAbort = Promise.withResolvers<void>();
			const releaseAbort = Promise.withResolvers<void>();
			pendingReleases.push(releaseAbort);
			vi.spyOn(session, "abort").mockImplementationOnce(async () => {
				enteredAbort.resolve();
				await releaseAbort.promise;
				throw new Error("late abort_drain rejection after wait released");
			});

			const unhandledRejections: unknown[] = [];
			const onUnhandledRejection = (reason: unknown): void => {
				unhandledRejections.push(reason);
			};
			process.on("unhandledRejection", onUnhandledRejection);
			if (trigger === "timeout") vi.useFakeTimers();
			try {
				const compactPromise = session.compact();
				await enteredAbort.promise;
				expect(session.isCompacting).toBe(true);

				if (trigger === "abort") {
					session.abortCompaction();
				} else {
					vi.advanceTimersByTime(8 * 60_000);
				}

				const rejection = await compactPromise.then(
					() => undefined,
					error => error,
				);
				if (trigger === "abort") {
					expect(rejection).toBeInstanceOf(CompactionCancelledError);
				} else {
					expect(rejection).toMatchObject({
						name: "TimeoutError",
						message: "Compaction timed out during abort drain",
					});
				}
				expect(session.isCompacting).toBe(false);
				expect(stageLogs.some(entry => entry.context.stage === "prepare")).toBe(false);
				expect(
					stageLogs.find(
						entry => entry.message === "Compaction stage finished" && entry.context.stage === "abort_drain",
					)?.context.outcome,
				).toBe(trigger === "abort" ? "cancelled" : "timeout");
				expect(sessionManager.getBranch().some(entry => entry.type === "compaction")).toBe(false);

				releaseAbort.resolve();
				const flushed = Promise.withResolvers<void>();
				queueMicrotask(() => flushed.resolve());
				await flushed.promise;
				expect(unhandledRejections).toEqual([]);
			} finally {
				if (trigger === "timeout") vi.useRealTimers();
				process.off("unhandledRejection", onUnhandledRejection);
				releaseAbort.resolve();
			}
		},
	);

	it.each(["abort", "timeout"] as const)(
		"releases #abortInProgress without AgentBusyError when real abort_drain waitForIdle stalls on %s",
		async trigger => {
			let repliedPrompts = 0;
			const streamFn: StreamFn = model => {
				repliedPrompts += 1;
				const stream = new AssistantMessageEventStream();
				const message = {
					role: "assistant" as const,
					content: [{ type: "text" as const, text: "FOLLOW_UP_OK" }],
					api: model.api,
					provider: model.provider,
					model: model.id,
					stopReason: "stop" as const,
					usage: USAGE,
					timestamp: Date.now(),
				};
				queueMicrotask(() => {
					stream.push({ type: "start", partial: message });
					stream.push({ type: "done", reason: "stop", message });
				});
				return stream;
			};
			const { session, sessionManager } = await createCompactionFixture(undefined, undefined, streamFn);
			const enteredWaitForIdle = Promise.withResolvers<void>();
			const releaseWaitForIdle = Promise.withResolvers<void>();
			pendingReleases.push(releaseWaitForIdle);
			vi.spyOn(session.agent, "waitForIdle").mockImplementationOnce(async () => {
				enteredWaitForIdle.resolve();
				await releaseWaitForIdle.promise;
			});

			if (trigger === "timeout") vi.useFakeTimers();
			try {
				const compactPromise = session.compact();
				await enteredWaitForIdle.promise;
				expect(session.isCompacting).toBe(true);

				if (trigger === "abort") {
					session.abortCompaction();
				} else {
					vi.advanceTimersByTime(8 * 60_000);
				}

				// Do NOT release waitForIdle before verifying compact rejection and subsequent prompt.
				const rejection = await compactPromise.then(
					() => undefined,
					error => error,
				);
				if (trigger === "abort") {
					expect(rejection).toBeInstanceOf(CompactionCancelledError);
				} else {
					expect(rejection).toMatchObject({
						name: "TimeoutError",
						message: "Compaction timed out during abort drain",
					});
				}
				expect(session.isCompacting).toBe(false);
				expect(sessionManager.getBranch().some(entry => entry.type === "compaction")).toBe(false);

				if (trigger === "timeout") vi.useRealTimers();
				const accepted = await within(
					session.prompt("follow-up after cancelled abort_drain"),
					"subsequent prompt after cancelled abort_drain",
				);
				expect(accepted).toBe(true);
				expect(repliedPrompts).toBe(1);
			} finally {
				if (trigger === "timeout") vi.useRealTimers();
				releaseWaitForIdle.resolve();
			}
		},
	);

	it.each(["abort", "timeout"] as const)(
		"forwards AbortSignal into Tier-0 dedupeRedundantToolResults and releases .jsonl.lock without manual unblock or unmatched events on %s",
		async trigger => {
			const storage = new FileSessionStorage();
			const { session, sessionManager } = await createCompactionFixture(undefined, storage);
			const duplicateBody = "DEDUP_REDUNDANT_LINE\n".repeat(400);
			for (let i = 0; i < 2; i++) {
				sessionManager.appendMessage({ role: "user", content: `run ${i}`, timestamp: Date.now() });
				sessionManager.appendMessage({
					role: "assistant",
					content: [
						{ type: "toolCall", id: `call-dup-${i}`, name: "bash", arguments: { command: "cat dup.log" } },
					],
					api: "anthropic-messages",
					provider: "anthropic",
					model: "claude-sonnet-4-5",
					stopReason: "toolUse",
					usage: USAGE,
					timestamp: Date.now(),
				});
				sessionManager.appendMessage({
					role: "toolResult",
					toolCallId: `call-dup-${i}`,
					toolName: "bash",
					content: [{ type: "text", text: duplicateBody }],
					isError: false,
					timestamp: Date.now(),
				});
			}
			sessionManager.appendMessage({ role: "user", content: "follow up", timestamp: Date.now() });
			await sessionManager.flush();
			const journal = sessionManager.getSessionFile()!;
			const before = await fsp.readFile(journal, "utf8");

			const stageLogs: Array<{ message: string; context: Record<string, unknown> }> = [];
			vi.spyOn(logger, "info").mockImplementation((message, context) => {
				if (message === "Compaction stage started" || message === "Compaction stage finished") {
					stageLogs.push({ message, context: context ? { ...context } : {} });
				}
			});

			let receivedSignal: AbortSignal | undefined;
			const realDedupe = session.dedupeRedundantToolResults.bind(session);
			vi.spyOn(session, "dedupeRedundantToolResults").mockImplementationOnce(signal => {
				receivedSignal = signal;
				return realDedupe(signal);
			});

			const enteredRewrite = Promise.withResolvers<void>();
			const releaseRewrite = Promise.withResolvers<void>();
			pendingReleases.push(releaseRewrite);
			const realRewrite = storage.rewriteTailAtomic.bind(storage);
			vi.spyOn(storage, "rewriteTailAtomic").mockImplementationOnce(
				async (fpath, headBytes, keepBytes, head, tail, options) => {
					enteredRewrite.resolve();
					// Respect only the real propagated stagingSignal — never manually release before cleanup checks.
					await untilAborted(options?.stagingSignal, () => releaseRewrite.promise);
					await realRewrite(fpath, headBytes, keepBytes, head, tail, options);
				},
			);

			const lifecycleEvents: string[] = [];
			session.subscribe(event => {
				if (event.type === "auto_compaction_start" || event.type === "auto_compaction_end") {
					lifecycleEvents.push(event.type);
				}
			});

			if (trigger === "timeout") vi.useFakeTimers();
			try {
				const highUsageAssistant = {
					role: "assistant" as const,
					content: [{ type: "text" as const, text: "high usage reply" }],
					api: "anthropic-messages" as const,
					provider: "anthropic" as const,
					model: "claude-sonnet-4-5",
					stopReason: "stop" as const,
					usage: { ...emptyUsage(), input: 190_000, output: 1_000, totalTokens: 191_000 },
					timestamp: Date.now(),
				};
				session.agent.emitExternalEvent({ type: "message_end", message: highUsageAssistant });
				session.agent.emitExternalEvent({ type: "agent_end", messages: [highUsageAssistant] });

				await enteredRewrite.promise;
				expect(receivedSignal).toBeInstanceOf(AbortSignal);
				expect(receivedSignal?.aborted).toBe(false);
				// Pre-entry dedupe does not mark isCompacting true before auto_compaction_start.
				expect(session.isCompacting).toBe(false);
				expect((await fsp.stat(`${journal}.lock`)).isDirectory()).toBe(true);

				if (trigger === "abort") {
					session.abortCompaction();
				} else {
					vi.advanceTimersByTime(8 * 60_000);
				}
				expect(receivedSignal?.aborted).toBe(true);

				await session.waitForIdle();
				expect(session.isCompacting).toBe(false);
				expect(lifecycleEvents).toEqual([]);
				expect(
					stageLogs.find(
						entry => entry.message === "Compaction stage finished" && entry.context.stage === "dedupe",
					)?.context.outcome,
				).toBe(trigger === "abort" ? "cancelled" : "timeout");
				expect(await fsp.stat(`${journal}.lock`).catch((error: NodeJS.ErrnoException) => error.code)).toBe(
					"ENOENT",
				);
				const after = await fsp.readFile(journal, "utf8");
				expect(after.startsWith(before)).toBe(true);
				expect(after).not.toContain("[shaken ");
				const liveDupes = sessionManager
					.getBranch()
					.filter(
						entry =>
							entry.type === "message" &&
							entry.message.role === "toolResult" &&
							entry.message.content.some(block => block.type === "text" && block.text === duplicateBody),
					);
				expect(liveDupes).toHaveLength(2);
			} finally {
				if (trigger === "timeout") vi.useRealTimers();
				releaseRewrite.resolve();
			}
		},
	);

	it("keeps isCompacting false and emits no unmatched lifecycle events when Tier-0 dedupe clears threshold", async () => {
		const { session, sessionManager } = await createCompactionFixture();
		const duplicateBody = "DEDUP_THRESHOLD_CLEAR\n".repeat(400);
		for (let i = 0; i < 2; i++) {
			sessionManager.appendMessage({ role: "user", content: `run ${i}`, timestamp: Date.now() });
			sessionManager.appendMessage({
				role: "assistant",
				content: [{ type: "toolCall", id: `call-clear-${i}`, name: "bash", arguments: { command: "cat dup.log" } }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				stopReason: "toolUse",
				usage: USAGE,
				timestamp: Date.now(),
			});
			sessionManager.appendMessage({
				role: "toolResult",
				toolCallId: `call-clear-${i}`,
				toolName: "bash",
				content: [{ type: "text", text: duplicateBody }],
				isError: false,
				timestamp: Date.now(),
			});
		}
		const liveDuplicateCount = () =>
			sessionManager
				.getBranch()
				.filter(
					entry =>
						entry.type === "message" &&
						entry.message.role === "toolResult" &&
						entry.message.content.some(block => block.type === "text" && block.text === duplicateBody),
				).length;
		vi.spyOn(session, "getContextUsage").mockImplementation(() => {
			const tokens = liveDuplicateCount() >= 2 ? 190_000 : 1_000;
			return { tokens, contextWindow: 200_000, percent: tokens / 2_000 };
		});

		const enteredDedupe = Promise.withResolvers<void>();
		const releaseDedupe = Promise.withResolvers<void>();
		pendingReleases.push(releaseDedupe);
		const realDedupe = session.dedupeRedundantToolResults.bind(session);
		let compactingDuringDedupe: boolean | undefined;
		vi.spyOn(session, "dedupeRedundantToolResults").mockImplementationOnce(async signal => {
			compactingDuringDedupe = session.isCompacting;
			enteredDedupe.resolve();
			await releaseDedupe.promise;
			return realDedupe(signal);
		});

		const lifecycleEvents: string[] = [];
		session.subscribe(event => {
			if (event.type === "auto_compaction_start" || event.type === "auto_compaction_end") {
				lifecycleEvents.push(event.type);
			}
		});

		const highUsageAssistant = {
			role: "assistant" as const,
			content: [{ type: "text" as const, text: "high usage reply" }],
			api: "anthropic-messages" as const,
			provider: "anthropic" as const,
			model: "claude-sonnet-4-5",
			stopReason: "stop" as const,
			usage: { ...emptyUsage(), input: 190_000, output: 1_000, totalTokens: 191_000 },
			timestamp: Date.now(),
		};
		session.agent.emitExternalEvent({ type: "message_end", message: highUsageAssistant });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [highUsageAssistant] });

		await within(enteredDedupe.promise, "dedupe entered");
		expect(compactingDuringDedupe).toBe(false);
		expect(session.isCompacting).toBe(false);
		releaseDedupe.resolve();

		await session.waitForIdle();
		expect(session.isCompacting).toBe(false);
		expect(liveDuplicateCount()).toBe(1);
		expect(lifecycleEvents).toEqual([]);
	});

	it.each(["abort", "timeout"] as const)(
		"exits promptly without pinning isCompacting or emitting unmatched events when remote-port getApiKey stalls on %s",
		async trigger => {
			const { session, sessionManager, modelRegistry } = await createCompactionFixture();
			const minting = requireBundledModel("openai", "gpt-5.1");
			const keptId = sessionManager.appendMessage({ role: "user", content: "kept turn", timestamp: Date.now() });
			const remoteWindow: RemoteCompactionPreserveData = {
				version: 1,
				provider: minting.provider,
				api: minting.api,
				model: minting.id,
				window: [{ id: "cmp_001", type: "compaction", encrypted_content: "gAAAAABp-stalled-key-fixture" }],
				compactedAt: "2025-01-01T00:02:00Z",
			};
			sessionManager.appendCompaction("", undefined, keptId, 100_000, undefined, false, {
				[REMOTE_COMPACTION_PRESERVE_KEY]: remoteWindow,
			});

			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<string | undefined>();
			pendingReleases.push({
				promise: release.promise.then(() => undefined),
				resolve: () => release.resolve(undefined),
				reject: release.reject,
			});
			vi.spyOn(modelRegistry, "getApiKey").mockImplementationOnce(async () => {
				entered.resolve();
				return await release.promise;
			});

			const lifecycleEvents: string[] = [];
			session.subscribe(event => {
				if (event.type === "auto_compaction_start" || event.type === "auto_compaction_end") {
					lifecycleEvents.push(event.type);
				}
			});

			if (trigger === "timeout") vi.useFakeTimers();
			try {
				const running = session.runIdleCompaction();
				await entered.promise;
				// Pre-entry credential lookup must not mark isCompacting true before auto_compaction_start.
				expect(session.isCompacting).toBe(false);
				expect(session.hasPostPromptWork).toBe(true);

				if (trigger === "abort") {
					session.abortCompaction();
				} else {
					vi.advanceTimersByTime(8 * 60_000);
				}

				await running;
				expect(session.isCompacting).toBe(false);
				expect(session.hasPostPromptWork).toBe(false);
				expect(lifecycleEvents).toEqual([]);
				expect(sessionManager.getBranch().filter(entry => entry.type === "compaction")).toHaveLength(1);

				release.resolve("late-api-key");
				const flushed = Promise.withResolvers<void>();
				queueMicrotask(() => flushed.resolve());
				await flushed.promise;
				expect(lifecycleEvents).toEqual([]);
				expect(sessionManager.getBranch().filter(entry => entry.type === "compaction")).toHaveLength(1);
			} finally {
				if (trigger === "timeout") vi.useRealTimers();
				release.resolve(undefined);
			}
		},
	);

	it.each([
		{ trigger: "abort" as const, lateOutcome: "resolve" as const },
		{ trigger: "abort" as const, lateOutcome: "reject" as const },
		{ trigger: "timeout" as const, lateOutcome: "resolve" as const },
		{ trigger: "timeout" as const, lateOutcome: "reject" as const },
	])(
		"preserves strict start -> end order and never delivers late start when auto_compaction_start stalls ($trigger, late $lateOutcome)",
		async ({ trigger, lateOutcome }) => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			pendingReleases.push(release);
			const extensionRunner = {
				hasHandlers: (eventType: string) => eventType === "auto_compaction_start",
				emit: async (event: { type: string }) => {
					if (event.type !== "auto_compaction_start") return undefined;
					entered.resolve();
					await release.promise;
					if (lateOutcome === "reject") {
						throw new Error("late auto_compaction_start rejection after wait released");
					}
					return undefined;
				},
			} as unknown as ExtensionRunner;

			const { session, sessionManager } = await createCompactionFixture(extensionRunner);
			const stageLogs: Array<{ message: string; context: Record<string, unknown> }> = [];
			vi.spyOn(logger, "info").mockImplementation((message, context) => {
				if (message === "Compaction stage started" || message === "Compaction stage finished") {
					stageLogs.push({ message, context: context ? { ...context } : {} });
				}
			});
			const lifecycleEvents: string[] = [];
			const autoEnded = Promise.withResolvers<{ aborted: boolean; errorMessage?: string }>();
			session.subscribe(event => {
				if (event.type === "auto_compaction_start") {
					lifecycleEvents.push(event.type);
				}
				if (event.type === "auto_compaction_end") {
					lifecycleEvents.push(event.type);
					autoEnded.resolve(event);
				}
			});

			const unhandledRejections: unknown[] = [];
			const onUnhandledRejection = (reason: unknown): void => {
				unhandledRejections.push(reason);
			};
			process.on("unhandledRejection", onUnhandledRejection);
			if (trigger === "timeout") vi.useFakeTimers();
			try {
				const running = session.runIdleCompaction();
				await entered.promise;
				expect(session.isCompacting).toBe(true);
				expect(lifecycleEvents).toEqual(["auto_compaction_start"]);

				if (trigger === "abort") {
					session.abortCompaction();
				} else {
					vi.advanceTimersByTime(8 * 60_000);
				}

				await running;
				expect(session.isCompacting).toBe(false);
				const endEvent = await autoEnded.promise;
				if (trigger === "abort") {
					expect(endEvent).toMatchObject({ aborted: true });
				} else {
					expect(endEvent).toMatchObject({
						aborted: false,
						errorMessage: "Auto-compaction failed: Compaction timed out during auto_compaction_start",
					});
				}
				expect(lifecycleEvents).toEqual(["auto_compaction_start", "auto_compaction_end"]);
				expect(stageLogs.some(entry => entry.context.stage === "prepare")).toBe(false);
				expect(sessionManager.getBranch().some(entry => entry.type === "compaction")).toBe(false);

				release.resolve();
				const flushed = Promise.withResolvers<void>();
				queueMicrotask(() => flushed.resolve());
				await flushed.promise;
				expect(lifecycleEvents).toEqual(["auto_compaction_start", "auto_compaction_end"]);
				expect(unhandledRejections).toEqual([]);
			} finally {
				if (trigger === "timeout") vi.useRealTimers();
				process.off("unhandledRejection", onUnhandledRejection);
				release.resolve();
			}
		},
	);

	it.each(["abort", "timeout"] as const)(
		"clears isCompacting before auto_compaction_end and bounds a stalled auto_compaction_end listener on %s",
		async trigger => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			pendingReleases.push(release);
			const extensionRunner = {
				hasHandlers: (eventType: string) => eventType === "auto_compaction_end",
				emit: async (event: { type: string }) => {
					if (event.type !== "auto_compaction_end") return undefined;
					entered.resolve();
					await release.promise;
					throw new Error("late auto_compaction_end rejection after wait released");
				},
			} as unknown as ExtensionRunner;

			const { session, sessionManager } = await createCompactionFixture(extensionRunner);
			vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
				summary: "COMMITTED_BEFORE_STALLED_END_LISTENER",
				shortSummary: undefined,
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				details: {},
			}));

			const lifecycleEvents: string[] = [];
			session.subscribe(event => {
				if (event.type === "auto_compaction_start" || event.type === "auto_compaction_end") {
					lifecycleEvents.push(event.type);
				}
			});

			const unhandledRejections: unknown[] = [];
			const onUnhandledRejection = (reason: unknown): void => {
				unhandledRejections.push(reason);
			};
			process.on("unhandledRejection", onUnhandledRejection);
			if (trigger === "timeout") vi.useFakeTimers();
			try {
				const running = session.runIdleCompaction();
				await entered.promise;
				// Even while the auto_compaction_end extension hook is stalled, isCompacting is already false.
				expect(session.isCompacting).toBe(false);
				expect(lifecycleEvents).toEqual(["auto_compaction_start"]);

				if (trigger === "abort") {
					session.abortCompaction();
				} else {
					vi.advanceTimersByTime(8 * 60_000);
				}

				await running;
				expect(session.isCompacting).toBe(false);
				expect(lifecycleEvents).toEqual(["auto_compaction_start", "auto_compaction_end"]);
				const compactions = sessionManager.getBranch().filter(entry => entry.type === "compaction");
				expect(compactions).toHaveLength(1);
				expect(compactions[0]?.summary).toBe("COMMITTED_BEFORE_STALLED_END_LISTENER");

				release.resolve();
				const flushed = Promise.withResolvers<void>();
				queueMicrotask(() => flushed.resolve());
				await flushed.promise;
				expect(lifecycleEvents).toEqual(["auto_compaction_start", "auto_compaction_end"]);
				expect(unhandledRejections).toEqual([]);
			} finally {
				if (trigger === "timeout") vi.useRealTimers();
				process.off("unhandledRejection", onUnhandledRejection);
				release.resolve();
			}
		},
	);
});
