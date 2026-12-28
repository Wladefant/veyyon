import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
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
import type { ExtensionFactory, ExtensionRunner } from "@veyyon/coding-agent/extensibility/extensions";
import { ExtensionRuntime, loadExtensionFromFactory } from "@veyyon/coding-agent/extensibility/extensions/loader";
import { ExtensionRunner as RealExtensionRunner } from "@veyyon/coding-agent/extensibility/extensions/runner";
import {
	ComposerEscape,
	type ComposerEscapeContext,
} from "@veyyon/coding-agent/modes/terminal/controllers/composer-escape";
import type { QueuedSubmissions } from "@veyyon/coding-agent/modes/terminal/controllers/queued-submissions";
import { AgentSession } from "@veyyon/coding-agent/session/agent-session";
import { EventBus } from "@veyyon/coding-agent/utils/event-bus";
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
		extensionFactories?: readonly ExtensionFactory[],
		settingsOverrides?: Record<string, unknown>,
	) {
		const tempDir = TempDir.createSync("@pi-compaction-abort-");
		tempDirs.push(tempDir);
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStores.push(authStorage);
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(authStorage);
		const sessionManager = SessionManager.create(tempDir.path(), tempDir.path(), storage);

		let resolvedRunner = extensionRunner;
		const inFlightExtensionDispatches: Promise<unknown>[] = [];
		if (!resolvedRunner && extensionFactories && extensionFactories.length > 0) {
			const runtime = new ExtensionRuntime();
			const eventBus = new EventBus();
			const loaded = await Promise.all(
				extensionFactories.map((factory, index) =>
					loadExtensionFromFactory(factory, tempDir.path(), eventBus, runtime, `test-ext-${index + 1}`),
				),
			);
			const runner = new RealExtensionRunner(loaded, runtime, tempDir.path(), sessionManager, modelRegistry);
			const realEmit = runner.emit.bind(runner);
			vi.spyOn(runner, "emit").mockImplementation((event, signal) => {
				const pending = realEmit(event, signal);
				inFlightExtensionDispatches.push(pending.catch(() => undefined));
				return pending;
			});
			resolvedRunner = runner;
		}
		const waitForExtensionDispatches = async (): Promise<void> => {
			while (inFlightExtensionDispatches.length > 0) {
				await within(Promise.all(inFlightExtensionDispatches.splice(0)), "in-flight extension dispatches settle");
			}
			await delay(0);
		};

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
				...settingsOverrides,
			}),
			modelRegistry,
			extensionRunner: resolvedRunner,
		});
		activeSessions.push(session);
		return { session, sessionManager, modelRegistry, waitForExtensionDispatches };
	}

	function createComposerEscape(session: AgentSession): {
		escape: ComposerEscape;
		counters: { treeOpens: number; userMessageOpens: number; draftDiscards: number };
	} {
		const counters = { treeOpens: 0, userMessageOpens: 0, draftDiscards: 0 };
		const ctx: ComposerEscapeContext = {
			cancelPendingSubmission: () => false,
			collabGuest: undefined,
			editor: {
				getText: () => "",
				setText: () => {},
				discardDraft: () => {
					counters.draftDiscards += 1;
				},
			} as unknown as ComposerEscapeContext["editor"],
			focusedAgentId: undefined,
			handleBtwEscape: () => false,
			handleOmfgEscape: () => false,
			hasActiveBtw: () => false,
			hasActiveOmfg: () => false,
			isBashMode: false,
			isPythonMode: false,
			lastEscapeTime: 0,
			loadingAnimation: undefined,
			loopModeEnabled: false,
			pauseLoop: () => {},
			session,
			showTreeSelector: () => {
				counters.treeOpens += 1;
			},
			showUserMessageSelector: () => {
				counters.userMessageOpens += 1;
			},
			ui: {
				requestRender: () => {},
				resetDisplay: () => {},
				holdFrameForInput: () => {},
			} as unknown as ComposerEscapeContext["ui"],
			unfocusSession: async () => {},
			updateEditorBorderColor: () => {},
			viewSession: session,
		};
		const queue = { restoreToEditor: () => {} } as unknown as QueuedSubmissions;
		return { escape: new ComposerEscape(ctx, queue), counters };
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
				// Subscribers already received auto_compaction_end synchronously before isCompacting cleared,
				// while hasAbortableCompaction stays true until the draining extension hook wait finishes or aborts.
				expect(session.isCompacting).toBe(false);
				expect(session.hasAbortableCompaction).toBe(true);
				expect(lifecycleEvents).toEqual(["auto_compaction_start", "auto_compaction_end"]);

				if (trigger === "abort") {
					session.abortCompaction();
				} else {
					vi.advanceTimersByTime(8 * 60_000);
				}

				await running;
				expect(session.isCompacting).toBe(false);
				expect(session.hasAbortableCompaction).toBe(false);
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

	it.each(["abort", "timeout"] as const)(
		"never delivers late auto_compaction_start to a subsequent extension after %s",
		async trigger => {
			const ext1Entered = Promise.withResolvers<void>();
			const ext1Release = Promise.withResolvers<void>();
			pendingReleases.push(ext1Release);
			const ext2Events: string[] = [];

			const { session, waitForExtensionDispatches } = await createCompactionFixture(
				undefined,
				undefined,
				undefined,
				[
					pi => {
						pi.on("auto_compaction_start", async () => {
							ext1Entered.resolve();
							await ext1Release.promise;
						});
					},
					pi => {
						pi.on("auto_compaction_start", async () => {
							ext2Events.push("auto_compaction_start");
						});
						pi.on("auto_compaction_end", async () => {
							ext2Events.push("auto_compaction_end");
						});
					},
				],
			);

			const subscriberEvents: string[] = [];
			session.subscribe(event => {
				if (event.type === "auto_compaction_start" || event.type === "auto_compaction_end") {
					subscriberEvents.push(event.type);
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
				await ext1Entered.promise;
				expect(session.isCompacting).toBe(true);
				expect(subscriberEvents).toEqual(["auto_compaction_start"]);

				if (trigger === "abort") {
					session.abortCompaction();
				} else {
					vi.advanceTimersByTime(8 * 60_000);
				}

				await running;
				expect(session.isCompacting).toBe(false);
				expect(subscriberEvents).toEqual(["auto_compaction_start", "auto_compaction_end"]);

				// Resolve extension 1 after abort/timeout: extension 2 must NEVER observe late start after end.
				if (trigger === "timeout") vi.useRealTimers();
				ext1Release.resolve();
				await waitForExtensionDispatches();

				expect(ext2Events).toEqual(["auto_compaction_end"]);
				expect(subscriberEvents).toEqual(["auto_compaction_start", "auto_compaction_end"]);
				expect(unhandledRejections).toEqual([]);
			} finally {
				if (trigger === "timeout") vi.useRealTimers();
				process.off("unhandledRejection", onUnhandledRejection);
				ext1Release.resolve();
			}
		},
	);

	it("preserves strict start -> end -> start -> end and cancels stale end hooks when a second idle pass starts during a stalled end hook", async () => {
		const pass1EndEntered = Promise.withResolvers<void>();
		const pass1EndRelease = Promise.withResolvers<void>();
		pendingReleases.push(pass1EndRelease);

		let ext1EndCalls = 0;
		const ext2EndSummaries: Array<string | undefined> = [];

		const { session, sessionManager, waitForExtensionDispatches } = await createCompactionFixture(
			undefined,
			undefined,
			undefined,
			[
				pi => {
					pi.on("auto_compaction_end", async () => {
						ext1EndCalls += 1;
						if (ext1EndCalls === 1) {
							pass1EndEntered.resolve();
							await pass1EndRelease.promise;
						}
					});
				},
				pi => {
					pi.on("auto_compaction_end", async event => {
						ext2EndSummaries.push(event.result?.summary);
					});
				},
			],
		);

		let summaryIndex = 0;
		vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => {
			summaryIndex += 1;
			return {
				summary: `SUMMARY_${summaryIndex}`,
				shortSummary: undefined,
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				details: {},
			};
		});

		const subscriberEvents: string[] = [];
		session.subscribe(event => {
			if (event.type === "auto_compaction_start" || event.type === "auto_compaction_end") {
				subscriberEvents.push(event.type);
			}
		});

		const unhandledRejections: unknown[] = [];
		const onUnhandledRejection = (reason: unknown): void => {
			unhandledRejections.push(reason);
		};
		process.on("unhandledRejection", onUnhandledRejection);
		try {
			const pass1 = session.runIdleCompaction();
			await within(pass1EndEntered.promise, "pass 1 auto_compaction_end entered");

			// Subscribers already saw pass 1's end atomically before isCompacting cleared.
			expect(session.isCompacting).toBe(false);
			expect(session.hasAbortableCompaction).toBe(true);
			expect(subscriberEvents).toEqual(["auto_compaction_start", "auto_compaction_end"]);

			// Add fresh turns so pass 2 has new work to compact, then launch pass 2 while pass 1's end hook is stalled.
			for (let i = 0; i < 2; i++) {
				sessionManager.appendMessage({ role: "user", content: `second pass q${i}`, timestamp: Date.now() });
				sessionManager.appendMessage({
					role: "assistant",
					content: [{ type: "text", text: `second pass a${i}` }],
					api: "anthropic-messages",
					provider: "anthropic",
					model: "claude-sonnet-4-5",
					stopReason: "stop",
					usage: USAGE,
					timestamp: Date.now(),
				});
			}

			const pass2 = session.runIdleCompaction();
			await within(Promise.all([pass1, pass2]), "both idle passes finish without waiting on pass 1 hook");

			expect(subscriberEvents).toEqual([
				"auto_compaction_start",
				"auto_compaction_end",
				"auto_compaction_start",
				"auto_compaction_end",
			]);
			expect(session.isCompacting).toBe(false);
			expect(session.hasAbortableCompaction).toBe(false);

			// Resolving pass 1's stalled extension 1 must NOT deliver pass 1's stale end to extension 2.
			pass1EndRelease.resolve();
			await waitForExtensionDispatches();

			expect(ext2EndSummaries).toEqual(["SUMMARY_2"]);
			expect(subscriberEvents).toEqual([
				"auto_compaction_start",
				"auto_compaction_end",
				"auto_compaction_start",
				"auto_compaction_end",
			]);
			expect(unhandledRejections).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandledRejection);
			pass1EndRelease.resolve();
		}
	});

	it("cancels pre-entry preparation (isPreparing) and draining end hooks via ComposerEscape", async () => {
		// Part 1: Escape cancels pre-entry remote-port credential lookup while isCompacting is false.
		const { session: prepSession, sessionManager: prepManager, modelRegistry } = await createCompactionFixture();
		const minting = requireBundledModel("openai", "gpt-5.1");
		const keptId = prepManager.appendMessage({ role: "user", content: "kept turn", timestamp: Date.now() });
		const remoteWindow: RemoteCompactionPreserveData = {
			version: 1,
			provider: minting.provider,
			api: minting.api,
			model: minting.id,
			window: [{ id: "cmp_esc_001", type: "compaction", encrypted_content: "gAAAAABp-escape-prep" }],
			compactedAt: "2025-01-01T00:02:00Z",
		};
		prepManager.appendCompaction("", undefined, keptId, 100_000, undefined, false, {
			[REMOTE_COMPACTION_PRESERVE_KEY]: remoteWindow,
		});

		const keyEntered = Promise.withResolvers<void>();
		const keyRelease = Promise.withResolvers<string | undefined>();
		pendingReleases.push({
			promise: keyRelease.promise.then(() => undefined),
			resolve: () => keyRelease.resolve(undefined),
			reject: keyRelease.reject,
		});
		vi.spyOn(modelRegistry, "getApiKey").mockImplementationOnce(async () => {
			keyEntered.resolve();
			return await keyRelease.promise;
		});

		const { escape: prepEscape, counters: prepCounters } = createComposerEscape(prepSession);
		const prepRun = prepSession.runIdleCompaction();
		await within(keyEntered.promise, "remote-port getApiKey entered");
		expect(prepSession.isCompacting).toBe(false);
		expect(prepSession.hasAbortableCompaction).toBe(true);

		prepEscape.handleEscape();
		await within(prepRun, "idle compaction exits after Escape cancels isPreparing");
		expect(prepSession.hasAbortableCompaction).toBe(false);
		expect(prepCounters).toEqual({ treeOpens: 0, userMessageOpens: 0, draftDiscards: 0 });
		keyRelease.resolve(undefined);

		// Part 2: Escape cancels a draining auto_compaction_end hook while isCompacting is already false.
		const endEntered = Promise.withResolvers<void>();
		const endRelease = Promise.withResolvers<void>();
		pendingReleases.push(endRelease);
		let ext2EndCount = 0;
		const { session: drainSession, waitForExtensionDispatches } = await createCompactionFixture(
			undefined,
			undefined,
			undefined,
			[
				pi => {
					pi.on("auto_compaction_end", async () => {
						endEntered.resolve();
						await endRelease.promise;
					});
				},
				pi => {
					pi.on("auto_compaction_end", async () => {
						ext2EndCount += 1;
					});
				},
			],
		);
		vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "ESCAPE_DRAIN_SUMMARY",
			shortSummary: undefined,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));

		const { escape: drainEscape, counters: drainCounters } = createComposerEscape(drainSession);
		const drainRun = drainSession.runIdleCompaction();
		await within(endEntered.promise, "draining auto_compaction_end entered");
		expect(drainSession.isCompacting).toBe(false);
		expect(drainSession.hasAbortableCompaction).toBe(true);

		drainEscape.handleEscape();
		await within(drainRun, "idle compaction exits after Escape cancels draining end hook");
		expect(drainSession.hasAbortableCompaction).toBe(false);
		expect(drainCounters).toEqual({ treeOpens: 0, userMessageOpens: 0, draftDiscards: 0 });

		endRelease.resolve();
		await waitForExtensionDispatches();
		expect(ext2EndCount).toBe(0);
	});

	it("emits balanced start -> end and bounds cancellation on guard-suppressed auto-compaction", async () => {
		const startEntered = Promise.withResolvers<void>();
		const startRelease = Promise.withResolvers<void>();
		const endEntered = Promise.withResolvers<void>();
		const endRelease = Promise.withResolvers<void>();
		pendingReleases.push(startRelease, endRelease);

		let pass = 0;
		const ext2Events: string[] = [];

		const { session, waitForExtensionDispatches } = await createCompactionFixture(
			undefined,
			undefined,
			undefined,
			[
				pi => {
					pi.on("auto_compaction_start", async () => {
						if (pass === 2) {
							startEntered.resolve();
							await startRelease.promise;
						}
					});
					pi.on("auto_compaction_end", async () => {
						if (pass === 3) {
							endEntered.resolve();
							await endRelease.promise;
						}
					});
				},
				pi => {
					pi.on("auto_compaction_start", async () => {
						if (pass >= 2) ext2Events.push(`p${pass}:start`);
					});
					pi.on("auto_compaction_end", async event => {
						if (pass >= 2)
							ext2Events.push(`p${pass}:end:${event.aborted ? "aborted" : event.skipped ? "skipped" : "ok"}`);
					});
				},
			],
			{ "compaction.enabled": true, "compaction.threshold": "100000", "compaction.keepRecentTokens": 10_000 },
		);

		vi.spyOn(session, "getContextUsage").mockReturnValue({
			tokens: 150_000,
			contextWindow: 200_000,
			percent: 75,
		});
		vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "GUARD_ARM_SUMMARY",
			shortSummary: undefined,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));

		// Pass 1: completes with context still >= threshold, arming the auto-compaction loop guard.
		pass = 1;
		await within(session.runIdleCompaction(), "pass 1 arms auto-compaction loop guard");

		const subscriberEvents: Array<{ type: string; skipped?: boolean; aborted?: boolean }> = [];
		session.subscribe(event => {
			if (event.type === "auto_compaction_start") {
				subscriberEvents.push({ type: event.type });
			} else if (event.type === "auto_compaction_end") {
				subscriberEvents.push({ type: event.type, skipped: event.skipped, aborted: event.aborted });
			}
		});

		// Pass 2: guard-suppressed pass whose auto_compaction_start hook stalls; Escape cancels cleanly.
		pass = 2;
		const { escape: guardEscape } = createComposerEscape(session);
		const pass2 = session.runIdleCompaction();
		await within(startEntered.promise, "guard-suppressed auto_compaction_start entered");
		expect(session.isCompacting).toBe(true);
		guardEscape.handleEscape();
		await within(pass2, "guard-suppressed pass 2 exits after Escape");
		expect(session.isCompacting).toBe(false);
		expect(session.hasAbortableCompaction).toBe(false);
		startRelease.resolve();
		await waitForExtensionDispatches();
		expect(subscriberEvents).toEqual([
			{ type: "auto_compaction_start" },
			{ type: "auto_compaction_end", skipped: undefined, aborted: true },
		]);
		expect(ext2Events).toEqual(["p2:end:aborted"]);

		// Pass 3: guard-suppressed pass whose auto_compaction_end hook stalls; Escape cancels cleanly.
		subscriberEvents.length = 0;
		ext2Events.length = 0;
		pass = 3;
		const pass3 = session.runIdleCompaction();
		await within(endEntered.promise, "guard-suppressed auto_compaction_end entered");
		expect(session.isCompacting).toBe(false);
		expect(session.hasAbortableCompaction).toBe(true);
		expect(subscriberEvents).toEqual([
			{ type: "auto_compaction_start" },
			{ type: "auto_compaction_end", skipped: true, aborted: false },
		]);
		guardEscape.handleEscape();
		await within(pass3, "guard-suppressed pass 3 exits after Escape");
		expect(session.hasAbortableCompaction).toBe(false);
		endRelease.resolve();
		await waitForExtensionDispatches();
		expect(ext2Events).toEqual(["p3:start"]);
	});

	it("does not schedule an overflow retry when a failed overflow pass is cancelled during its draining auto_compaction_end hook", async () => {
		const endEntered = Promise.withResolvers<void>();
		const endRelease = Promise.withResolvers<void>();
		pendingReleases.push(endRelease);
		let ext2EndCount = 0;

		const { session, waitForExtensionDispatches } = await createCompactionFixture(
			undefined,
			undefined,
			undefined,
			[
				pi => {
					pi.on("auto_compaction_end", async () => {
						endEntered.resolve();
						await endRelease.promise;
					});
				},
				pi => {
					pi.on("auto_compaction_end", async () => {
						ext2EndCount += 1;
					});
				},
			],
			{ "compaction.enabled": true, "compaction.autoContinue": true, "contextPromotion.enabled": false },
		);

		vi.spyOn(compactionModule, "compact").mockRejectedValueOnce(new Error("overflow summary failed"));
		// Context fits the overflow retry bar so without cancellation propagation, failed recovery would schedule a retry.
		vi.spyOn(session, "getContextUsage").mockReturnValue({
			tokens: 100_000,
			contextWindow: 200_000,
			percent: 50,
		});
		let continueCalls = 0;
		let promptCalls = 0;
		vi.spyOn(session.agent, "continue").mockImplementation(async () => {
			continueCalls += 1;
		});
		vi.spyOn(session.agent, "prompt").mockImplementation(async () => {
			promptCalls += 1;
		});

		const endEvents: Array<{ aborted: boolean; willRetry: boolean; errorMessage?: string }> = [];
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") {
				endEvents.push({
					aborted: event.aborted,
					willRetry: event.willRetry,
					errorMessage: event.errorMessage,
				});
			}
		});

		const overflowAssistant = {
			role: "assistant" as const,
			content: [{ type: "text" as const, text: "" }],
			api: "anthropic-messages" as const,
			provider: "anthropic" as const,
			model: "claude-sonnet-4-5",
			stopReason: "error" as const,
			errorMessage: "prompt is too long: 250000 tokens > 200000 maximum",
			usage: { ...emptyUsage(), input: 250_000, totalTokens: 250_000 },
			timestamp: Date.now(),
		};
		session.agent.emitExternalEvent({ type: "message_end", message: overflowAssistant });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [overflowAssistant] });

		await within(endEntered.promise, "failed overflow auto_compaction_end entered");
		expect(session.isCompacting).toBe(false);
		expect(session.hasAbortableCompaction).toBe(true);

		session.abortCompaction();
		await within(session.waitForIdle(), "failed overflow pass settles after cancel");
		expect(session.hasAbortableCompaction).toBe(false);

		// Wait past the 100ms overflow retry scheduling timer to prove no retry fires.
		await delay(150);
		endRelease.resolve();
		await waitForExtensionDispatches();

		expect(continueCalls).toBe(0);
		expect(promptCalls).toBe(0);
		expect(ext2EndCount).toBe(0);
		expect(endEvents).toEqual([
			{
				aborted: false,
				willRetry: false,
				errorMessage: "Context overflow recovery failed: anthropic/claude-sonnet-4-5: overflow summary failed",
			},
		]);
	});

	it("does not run threshold elision or auto-continuation when a failed threshold pass is cancelled during its draining auto_compaction_end hook", async () => {
		const endEntered = Promise.withResolvers<void>();
		const endRelease = Promise.withResolvers<void>();
		pendingReleases.push(endRelease);
		let ext2EndCount = 0;

		const { session, waitForExtensionDispatches } = await createCompactionFixture(
			undefined,
			undefined,
			undefined,
			[
				pi => {
					pi.on("auto_compaction_end", async () => {
						endEntered.resolve();
						await endRelease.promise;
					});
				},
				pi => {
					pi.on("auto_compaction_end", async () => {
						ext2EndCount += 1;
					});
				},
			],
			{
				"compaction.enabled": true,
				"compaction.autoContinue": true,
				"compaction.threshold": "100000",
				"contextPromotion.enabled": false,
			},
		);

		vi.spyOn(compactionModule, "compact").mockRejectedValueOnce(new Error("threshold summary failed"));
		let shakeCalls = 0;
		let dropImagesCalls = 0;
		let promptCalls = 0;
		let continueCalls = 0;
		vi.spyOn(session, "shake").mockImplementation(async () => {
			shakeCalls += 1;
			return { toolResultsDropped: 1, blocksDropped: 0, tokensFreed: 120_000, artifactId: undefined };
		});
		vi.spyOn(session, "dropImages").mockImplementation(async () => {
			dropImagesCalls += 1;
			return { removed: 0 };
		});
		vi.spyOn(session.agent, "prompt").mockImplementation(async () => {
			promptCalls += 1;
		});
		vi.spyOn(session.agent, "continue").mockImplementation(async () => {
			continueCalls += 1;
		});
		// Stay above the 80k recovery band before shake so without cancellation propagation, failed recovery
		// would run shake("elide") to restore headroom and then schedule the auto-continue prompt.
		vi.spyOn(session, "getContextUsage").mockImplementation(() => ({
			tokens: shakeCalls > 0 ? 50_000 : 190_000,
			contextWindow: 200_000,
			percent: shakeCalls > 0 ? 25 : 95,
		}));

		const endEvents: Array<{ aborted: boolean; willRetry: boolean; errorMessage?: string }> = [];
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") {
				endEvents.push({
					aborted: event.aborted,
					willRetry: event.willRetry,
					errorMessage: event.errorMessage,
				});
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

		await within(endEntered.promise, "failed threshold auto_compaction_end entered");
		expect(session.isCompacting).toBe(false);
		expect(session.hasAbortableCompaction).toBe(true);

		session.abortCompaction();
		await within(session.waitForIdle(), "failed threshold pass settles after cancel");
		expect(session.hasAbortableCompaction).toBe(false);

		// Wait past any continuation scheduling timer to prove neither elision nor auto-continuation runs.
		await delay(150);
		endRelease.resolve();
		await waitForExtensionDispatches();

		expect(shakeCalls).toBe(0);
		expect(dropImagesCalls).toBe(0);
		expect(promptCalls).toBe(0);
		expect(continueCalls).toBe(0);
		expect(ext2EndCount).toBe(0);
		expect(endEvents).toEqual([
			{
				aborted: false,
				willRetry: false,
				errorMessage: "Auto-compaction failed: anthropic/claude-sonnet-4-5: threshold summary failed",
			},
		]);
	});
});
