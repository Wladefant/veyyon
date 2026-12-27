import { afterEach, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as compactionModule from "@veyyon/agent-core/compaction";
import { resolveThresholdTokens, shouldCompact } from "@veyyon/agent-core/compaction";
import type { AuthStorage } from "@veyyon/ai/auth-storage";
import { emptyUsage } from "@veyyon/catalog/models";
import type { ModelRegistry } from "@veyyon/coding-agent/config/model-registry";
import { ExtensionRunner } from "@veyyon/coding-agent/extensibility/extensions/runner";
import type { AgentSession } from "@veyyon/coding-agent/session/agent-session";
import type { CompactionEntry } from "@veyyon/kernel/session/session-entries";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import type { TempDir } from "@veyyon/utils";
import { createCompactionSession, highUsageAssistant } from "./helpers/compaction-session";

/**
 * Regression test for the auto-compaction thrash loop.
 *
 * When the most-recent kept turn alone exceeds the compaction threshold,
 * `prepareCompaction` keeps it verbatim (findCutPoint never cuts at tool
 * results), so a "successful" compaction leaves context still above threshold.
 * The summary strategy makes this visible: it projects over budget, falls
 * back to a context-full summary ("could not bring the context under the
 * limit"), and the success tail used to schedule the auto-continue regardless —
 * the next agent_end re-entered TurnContextCheck.check over the same oversized tail and
 * re-fired forever.
 *
 * The fix gates the auto-continue (and the overflow/incomplete retry) on a
 * post-maintenance headroom check; with no headroom it pauses and emits a single
 * warning notice instead of looping.
 */
describe("AgentSession auto-compaction progress guard", () => {
	let tempDir: TempDir;
	let session: AgentSession;
	let sessionManager: SessionManager;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;

	const NOTICE_SOURCE = "compaction";
	const NO_PROGRESS_FRAGMENT = "Compaction freed too little context to make progress";

	beforeEach(async () => {
		({ tempDir, session, sessionManager, authStorage, modelRegistry } = await createCompactionSession(
			"@pi-auto-compaction-progress-",
		));
	});

	afterEach(async () => {
		try {
			await session?.dispose();
		} finally {
			authStorage?.close();
			await tempDir?.remove();
			vi.restoreAllMocks();
		}
	});

	/** Build a context-overflow assistant turn (input exceeds the 200k window). */
	function overflowAssistant(content = [{ type: "text" as const, text: "" }]) {
		return {
			role: "assistant" as const,
			content,
			api: "anthropic-messages" as const,
			provider: "anthropic" as const,
			model: "claude-sonnet-4-5",
			stopReason: "error" as const,
			errorMessage: "prompt is too long: 250000 tokens > 200000 maximum",
			usage: { ...emptyUsage(), input: 250000, totalTokens: 250000 },
			timestamp: Date.now(),
		};
	}

	function contentfulOverflowAssistant() {
		return overflowAssistant([{ type: "text" as const, text: "prompt is too long" }]);
	}

	/**
	 * Notices, in emission order.
	 *
	 * The "no dead-end warning" assertions below compare the MESSAGE LIST against `[]` rather than a count
	 * against 0, because two different code paths emit a warning starting with the same fragment: the
	 * pre-pass site, when `prepareCompaction` returns nothing to compact, and the post-pass site, when the
	 * tiered rescue could not restore headroom. Their remedy wording differs. A count assertion reports only
	 * "expected 0, received 1" and leaves you unable to tell which path fired, which is exactly the
	 * information needed when one of these fails only under a full-suite run.
	 */
	function collectNotices() {
		const notices: { level: string; message: string; source?: string }[] = [];
		session.subscribe(event => {
			if (event.type === "notice") {
				notices.push({ level: event.level, message: event.message, source: event.source });
			}
		});
		return notices;
	}

	function countCompactionStarts() {
		let starts = 0;
		session.subscribe(event => {
			if (event.type === "auto_compaction_start") starts++;
		});
		return () => starts;
	}

	it("pauses (no continuation, single warning) when compaction creates no headroom", async () => {
		session.setTodoPhases([{ name: "Work", tasks: [{ content: "Finish task", status: "in_progress" }] }]);
		const todoReminders: unknown[] = [];
		session.subscribe(event => {
			if (event.type === "todo_reminder") todoReminders.push(event);
		});
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
		// Auto-continue runs through agent.prompt (#promptWithMessage), not
		// agent.continue — spy both so "no continuation" is actually proven.
		const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined as never);
		// Residual context stays above the recovery band after the rewrite: the most
		// recent turn alone is too large to reduce.
		vi.spyOn(session, "getContextUsage").mockReturnValue({ tokens: 190000, contextWindow: 200000, percent: 95 });

		const notices = collectNotices();
		const startCount = countCompactionStarts();

		const { promise: compactionDone, resolve: onCompactionDone } = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") onCompactionDone();
		});

		const assistantMsg = highUsageAssistant();
		session.agent.emitExternalEvent({ type: "message_end", message: assistantMsg });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMsg] });

		await compactionDone;
		await session.waitForIdle();

		// Compaction ran exactly once and did not schedule a continuation turn
		// (neither the auto-continue prompt nor a queued-message continue).
		expect(startCount()).toBe(1);
		expect(promptSpy).not.toHaveBeenCalled();
		expect(continueSpy).not.toHaveBeenCalled();
		expect(todoReminders.length).toBe(0);
		expect(session.isStreaming).toBe(false);

		const noProgress = notices.filter(n => n.source === NOTICE_SOURCE && n.message.includes(NO_PROGRESS_FRAGMENT));
		expect(noProgress.length).toBe(1);
		expect(noProgress[0].level).toBe("warning");
	});

	it("clamps a reserve exceeding the window for small-window threshold recovery bands", () => {
		const settings = {
			enabled: true,
			strategy: "summary" as const,
			thresholdTokens: -1,
			thresholdPercent: -1,
			reserveTokens: 16384,
			keepRecentTokens: 10000,
			autoContinue: true,
		};
		const threshold = resolveThresholdTokens(4096, settings);

		expect(threshold).toBe(3482);
		expect(Math.floor(threshold * 0.8)).toBe(2785);
		expect(shouldCompact(3600, 4096, settings)).toBe(true);
	});

	it("blocks todo continuations after no-headroom compaction when auto-continue is disabled", async () => {
		session.settings.set("compaction.autoContinue", false);
		session.setTodoPhases([{ name: "Work", tasks: [{ content: "Finish task", status: "in_progress" }] }]);
		const todoReminders: unknown[] = [];
		session.subscribe(event => {
			if (event.type === "todo_reminder") todoReminders.push(event);
		});
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
		const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined as never);
		vi.spyOn(session, "getContextUsage").mockReturnValue({ tokens: 190000, contextWindow: 200000, percent: 95 });

		const notices = collectNotices();

		const { promise: compactionDone, resolve: onCompactionDone } = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") onCompactionDone();
		});

		const assistantMsg = highUsageAssistant();
		session.agent.emitExternalEvent({ type: "message_end", message: assistantMsg });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMsg] });

		await compactionDone;
		await session.waitForIdle();

		expect(promptSpy).not.toHaveBeenCalled();
		expect(continueSpy).not.toHaveBeenCalled();
		expect(todoReminders.length).toBe(0);
		const noProgress = notices.filter(n => n.source === NOTICE_SOURCE && n.message.includes(NO_PROGRESS_FRAGMENT));
		expect(noProgress.length).toBe(1);
	});

	it("drains queued messages when no-headroom compaction pauses auto-continue", async () => {
		session.agent.followUp({
			role: "custom",
			customType: "test",
			content: [{ type: "text", text: "Queued while compacting" }],
			display: false,
			timestamp: Date.now(),
		});

		const continueSpy = vi.spyOn(session.agent, "continue").mockImplementation(async () => {
			session.agent.clearAllQueues();
		});
		const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined as never);
		vi.spyOn(session, "getContextUsage").mockReturnValue({ tokens: 190000, contextWindow: 200000, percent: 95 });

		const notices = collectNotices();

		const { promise: compactionDone, resolve: onCompactionDone } = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") onCompactionDone();
		});

		const assistantMsg = highUsageAssistant();
		session.agent.emitExternalEvent({ type: "message_end", message: assistantMsg });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMsg] });

		await compactionDone;
		await session.waitForIdle();

		expect(promptSpy).not.toHaveBeenCalled();
		expect(continueSpy).toHaveBeenCalledTimes(1);
		expect(session.agent.hasQueuedMessages()).toBe(false);
		const noProgress = notices.filter(n => n.source === NOTICE_SOURCE && n.message.includes(NO_PROGRESS_FRAGMENT));
		expect(noProgress.length).toBe(1);
	});

	it("blocks automatic maintenance when threshold compaction has nothing to summarize", async () => {
		session.setTodoPhases([{ name: "Work", tasks: [{ content: "Finish task", status: "in_progress" }] }]);
		const todoReminders: unknown[] = [];
		session.subscribe(event => {
			if (event.type === "todo_reminder") todoReminders.push(event);
		});
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
		const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined as never);
		vi.spyOn(compactionModule, "prepareCompaction").mockReturnValue(undefined);

		const notices = collectNotices();

		const { promise: compactionDone, resolve: onCompactionDone } = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") onCompactionDone();
		});

		const assistantMsg = highUsageAssistant();
		session.agent.emitExternalEvent({ type: "message_end", message: assistantMsg });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMsg] });

		await compactionDone;
		await session.waitForIdle();

		expect(promptSpy).not.toHaveBeenCalled();
		expect(continueSpy).not.toHaveBeenCalled();
		expect(todoReminders.length).toBe(0);
		const noProgress = notices.filter(n => n.source === NOTICE_SOURCE && n.message.includes(NO_PROGRESS_FRAGMENT));
		expect(noProgress.length).toBe(1);
	});

	it("drains queued messages when no-op threshold compaction pauses automatic maintenance", async () => {
		session.agent.followUp({
			role: "custom",
			customType: "test",
			content: [{ type: "text", text: "Queued while compacting" }],
			display: false,
			timestamp: Date.now(),
		});

		const continueSpy = vi.spyOn(session.agent, "continue").mockImplementation(async () => {
			session.agent.clearAllQueues();
		});
		const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined as never);
		vi.spyOn(compactionModule, "prepareCompaction").mockReturnValue(undefined);

		const notices = collectNotices();

		const { promise: compactionDone, resolve: onCompactionDone } = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") onCompactionDone();
		});

		const assistantMsg = highUsageAssistant();
		session.agent.emitExternalEvent({ type: "message_end", message: assistantMsg });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMsg] });

		await compactionDone;
		await session.waitForIdle();

		expect(promptSpy).not.toHaveBeenCalled();
		expect(continueSpy).toHaveBeenCalledTimes(1);
		expect(session.agent.hasQueuedMessages()).toBe(false);
		const noProgress = notices.filter(n => n.source === NOTICE_SOURCE && n.message.includes(NO_PROGRESS_FRAGMENT));
		expect(noProgress.length).toBe(1);
	});

	it("auto-continues (no warning) when compaction creates headroom", async () => {
		// The auto-continue path runs #scheduleAutoContinuePrompt → #promptWithMessage
		// → agent.prompt. Stub both prompt and continue so no real agent loop runs.
		//
		// THE SPY RESOLVES A DEFERRED, and the case awaits that rather than only awaiting idleness. The
		// continuation is SCHEDULED as a post-prompt task, and `waitForIdle` resolves as soon as nothing is
		// pending, so if the schedule has not landed yet when the wait runs there is nothing to wait for and
		// the spy has not been called. That passes on an idle machine and failed once under a full
		// 1,891-file run, which is a test waiting on the wrong signal rather than a product defect: a real
		// caller awaits `waitForIdle` after its own `prompt`, and the task is registered before that
		// resolves. Waiting for the submission is waiting for the thing this case is about.
		const { promise: submitted, resolve: onSubmitted } = Promise.withResolvers<void>();
		const promptSpy = vi.spyOn(session.agent, "prompt").mockImplementation(async () => {
			onSubmitted();
			return undefined as never;
		});
		vi.spyOn(session.agent, "continue").mockResolvedValue();
		// Residual context drops well under the threshold: real reduction happened.
		vi.spyOn(session, "getContextUsage").mockReturnValue({ tokens: 1000, contextWindow: 200000, percent: 0.5 });

		const notices = collectNotices();

		const { promise: compactionDone, resolve: onCompactionDone } = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") onCompactionDone();
		});

		const assistantMsg = highUsageAssistant();
		session.agent.emitExternalEvent({ type: "message_end", message: assistantMsg });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMsg] });

		await compactionDone;
		await session.waitForIdle();
		// A BOUND ON FAILURE, not a settle: a healthy run has already resolved `submitted` by here, and a
		// regression gives up after this and fails on the assertion below with a readable count rather than
		// on a test timeout with none.
		await Promise.race([submitted, Bun.sleep(5_000)]);

		// Headroom was created, so the guard scheduled the agent-authored
		// continuation prompt and stayed silent.
		expect(promptSpy).toHaveBeenCalledTimes(1);
		const noProgress = notices.filter(n => n.source === NOTICE_SOURCE && n.message.includes(NO_PROGRESS_FRAGMENT));
		expect(noProgress.map(n => n.message)).toEqual([]);
	});

	it("does not re-trip the threshold when the compaction entry lands in the same millisecond as the kept assistant", async () => {
		// The auto-continue re-enters the compaction check with the kept assistant, whose
		// `usage` still describes the pre-rewrite prompt. "Kept through a compaction" was
		// decided by `assistant.timestamp < compaction.timestamp`, so a compaction entry
		// written in the same millisecond read the assistant as new, its stale 190k
		// re-tripped the threshold on a history with nothing left to summarize, and the
		// dead-end warning fired on a compaction that had just worked. In-memory runs hit
		// that millisecond by chance about one time in twenty-five; a frozen clock hits it
		// every time.
		setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
		try {
			const { promise: submitted, resolve: onSubmitted } = Promise.withResolvers<void>();
			vi.spyOn(session.agent, "prompt").mockImplementation(async () => {
				onSubmitted();
				return undefined as never;
			});
			vi.spyOn(session.agent, "continue").mockResolvedValue();
			vi.spyOn(session, "getContextUsage").mockReturnValue({ tokens: 1000, contextWindow: 200000, percent: 0.5 });

			const notices = collectNotices();
			const startCount = countCompactionStarts();
			const { promise: compactionDone, resolve: onCompactionDone } = Promise.withResolvers<void>();
			session.subscribe(event => {
				if (event.type === "auto_compaction_end") onCompactionDone();
			});

			const assistantMsg = highUsageAssistant();
			session.agent.emitExternalEvent({ type: "message_end", message: assistantMsg });
			session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMsg] });

			await compactionDone;
			await session.waitForIdle();
			await Promise.race([submitted, Bun.sleep(5_000)]);

			// One compaction: the re-entered check reads the kept assistant as
			// pre-compaction and does not start a second, empty one.
			expect(startCount()).toBe(1);
			const noProgress = notices.filter(n => n.source === NOTICE_SOURCE && n.message.includes(NO_PROGRESS_FRAGMENT));
			expect(noProgress.map(n => n.message)).toEqual([]);
		} finally {
			setSystemTime();
		}
	});

	it("rebases the in-flight prompt snapshot so mid-run compaction is not misread as a dead-end", async () => {
		// Regression: the pending context snapshot is set once per prompt and
		// lives for the whole run. A fresh compaction entry hides every earlier
		// usage anchor from getContextBreakdown, which then fell back to the
		// stale run-start figure until the next provider response — a run
		// submitted above the recovery band (0.8 × 170k = 136k here) tripped the
		// "freed too little context" warning even though compaction had
		// genuinely shrunk the context (observed live: 312k → 86k real tokens,
		// warning still emitted).
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
		// Hold the initial prompt in flight so the pending snapshot stays alive
		// through the compaction, exactly like a live tool-loop run. The second
		// agent.prompt call is the scheduled auto-continue — the "headroom was
		// seen" signal the test awaits.
		const gate = Promise.withResolvers<void>();
		const firstPromptCall = Promise.withResolvers<void>();
		const secondPromptCall = Promise.withResolvers<void>();
		let promptCalls = 0;
		const promptSpy = vi.spyOn(session.agent, "prompt").mockImplementation(() => {
			promptCalls++;
			if (promptCalls === 1) firstPromptCall.resolve();
			if (promptCalls === 2) secondPromptCall.resolve();
			return gate.promise as never;
		});

		const notices = collectNotices();
		// The dead-end warning is the "no headroom was seen" signal: the headroom
		// tail runs AFTER auto_compaction_end is emitted, so the test awaits one
		// of the tail's two observable outcomes instead of the end event.
		const noProgressSeen = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "notice" && event.message.includes(NO_PROGRESS_FRAGMENT)) noProgressSeen.resolve();
		});

		// ~150k-token prompt: above the recovery band, below the 170k threshold,
		// so the pre-prompt maintenance pass stays quiet and the snapshot records
		// the run-start size. agent.prompt is mocked, so the text never reaches
		// the branch — it exists only in the in-flight snapshot.
		const inFlightPrompt = session.prompt("x".repeat(600_000));
		// The snapshot is written immediately before agent.prompt; awaiting the
		// first (gated) call guarantees it is in place before the threshold turn
		// lands — emitting earlier would race the submission pipeline and let
		// compaction run against an unset snapshot.
		await firstPromptCall.promise;

		// Mid-run, the billed context crosses the threshold and compaction fires;
		// the rewritten context (summary only) is tiny.
		const assistantMsg = highUsageAssistant();
		session.agent.emitExternalEvent({ type: "message_end", message: assistantMsg });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMsg] });
		// Wait for the headroom verdict while the prompt is still gated —
		// releasing the gate earlier would clear the snapshot and mask the
		// regression. Fixed behavior schedules the auto-continue (second prompt
		// call); the regression emits the dead-end warning instead.
		await Promise.race([secondPromptCall.promise, noProgressSeen.promise]);

		gate.resolve();
		await inFlightPrompt;
		await session.waitForIdle();

		// The stale 150k run-start snapshot must not be measured as residual
		// context: no dead-end warning, and the auto-continue prompt ran
		// (initial call + continuation).
		expect(promptSpy).toHaveBeenCalledTimes(2);
		expect(continueSpy).not.toHaveBeenCalled();
		const noProgress = notices.filter(n => n.source === NOTICE_SOURCE && n.message.includes(NO_PROGRESS_FRAGMENT));
		expect(noProgress.map(n => n.message)).toEqual([]);
	});
	/**
	 * Seed several large prior turns into the session branch so `prepareCompaction`
	 * returns a real preparation after the overflow recovery drops the failed
	 * assistant from active context. The drop only touches agent state, and a
	 * branch under `keepRecentTokens` (20k) has nothing to summarize, so each
	 * turn carries enough text (~10k tokens) to push older turns past the cut.
	 */
	function seedPriorTurns() {
		const bigText = "lorem ipsum ".repeat(4000); // ~10k tokens of summarizable text
		for (let i = 0; i < 4; i++) {
			sessionManager.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: bigText }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				stopReason: "stop",
				usage: { ...emptyUsage(), input: 1000, output: 50, totalTokens: 1050 },
				timestamp: Date.now(),
			});
			sessionManager.appendMessage({ role: "user", content: "next", timestamp: Date.now() });
		}
	}

	it("retries an overflow recovery that fits the window but stays inside the recovery band", async () => {
		// Regression for the band-vs-fit conflation (#3412 review): the overflow
		// retry only needs the rebuilt prompt to fit the window, NOT to drop under
		// `COMPACTION_RECOVERY_BAND × threshold`. Residual lands at 150k on a 200k
		// window — above the 0.8×170k≈136k recovery band, but comfortably under the
		// usable budget — so the retry MUST proceed instead of dead-ending.
		seedPriorTurns();
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
		vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined as never);
		vi.spyOn(session, "getContextUsage").mockReturnValue({ tokens: 150000, contextWindow: 200000, percent: 75 });

		const notices = collectNotices();

		const { promise: compactionDone, resolve: onCompactionDone } = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") onCompactionDone();
		});

		const assistantMsg = overflowAssistant();
		session.agent.emitExternalEvent({ type: "message_end", message: assistantMsg });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMsg] });

		await compactionDone;
		await session.waitForIdle();

		expect(continueSpy).toHaveBeenCalledTimes(1);
		const noProgress = notices.filter(n => n.source === NOTICE_SOURCE && n.message.includes(NO_PROGRESS_FRAGMENT));
		expect(noProgress.map(n => n.message)).toEqual([]);
	});

	it("removes the visible overflow error before retrying after compaction", async () => {
		seedPriorTurns();
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
		vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined as never);
		vi.spyOn(session, "getContextUsage").mockReturnValue({ tokens: 150000, contextWindow: 200000, percent: 75 });

		const { promise: compactionDone, resolve: onCompactionDone } = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") onCompactionDone();
		});

		const assistantMsg = overflowAssistant();
		session.agent.emitExternalEvent({ type: "message_end", message: assistantMsg });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMsg] });

		await compactionDone;
		await session.waitForIdle();

		expect(continueSpy).toHaveBeenCalledTimes(1);
		expect(sessionManager.getBranch()).not.toContainEqual(
			expect.objectContaining({
				type: "message",
				message: expect.objectContaining({
					role: "assistant",
					stopReason: "error",
					errorMessage: assistantMsg.errorMessage,
				}),
			}),
		);
	});

	it("drops a content-less overflow error when no recovery path is available", async () => {
		// Content-less provider rejection turns are live UI only: persisting them
		// writes an empty assistant turn that replays on reload and re-sends the
		// rejected context.
		session.settings.set("contextPromotion.enabled", false);
		session.settings.set("compaction.enabled", false);

		const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined as never);
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();

		const assistantMsg = overflowAssistant();
		session.agent.emitExternalEvent({ type: "message_end", message: assistantMsg });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMsg] });

		await session.waitForIdle();

		expect(promptSpy).not.toHaveBeenCalled();
		expect(continueSpy).not.toHaveBeenCalled();
		expect(sessionManager.getBranch()).not.toContainEqual(
			expect.objectContaining({
				type: "message",
				message: expect.objectContaining({
					role: "assistant",
					stopReason: "error",
					errorMessage: assistantMsg.errorMessage,
				}),
			}),
		);
	});

	it("restores the persisted overflow error when compaction skips without committing", async () => {
		// `#runAutoCompaction` returning COMPACTION_CHECK_NONE without writing a
		// compaction summary (no available model, hook cancel, compaction error)
		// MUST NOT erase the user-visible assistant error: the transcript would
		// otherwise lose the only explanation of why the turn stopped.
		seedPriorTurns();
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([]);
		const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined as never);
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();

		const { promise: compactionDone, resolve: onCompactionDone } = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") onCompactionDone();
		});

		const assistantMsg = contentfulOverflowAssistant();
		session.agent.emitExternalEvent({ type: "message_end", message: assistantMsg });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMsg] });

		await compactionDone;
		await session.waitForIdle();

		expect(promptSpy).not.toHaveBeenCalled();
		expect(continueSpy).not.toHaveBeenCalled();
		expect(sessionManager.getBranch()).toContainEqual(
			expect.objectContaining({
				type: "message",
				message: expect.objectContaining({
					role: "assistant",
					stopReason: "error",
					errorMessage: assistantMsg.errorMessage,
				}),
			}),
		);
	});

	it("does not restore a content-less overflow error when compaction skips without committing", async () => {
		seedPriorTurns();
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([]);
		const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined as never);
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();

		const { promise: compactionDone, resolve: onCompactionDone } = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") onCompactionDone();
		});

		const assistantMsg = overflowAssistant();
		session.agent.emitExternalEvent({ type: "message_end", message: assistantMsg });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMsg] });

		await compactionDone;
		await session.waitForIdle();

		expect(promptSpy).not.toHaveBeenCalled();
		expect(continueSpy).not.toHaveBeenCalled();
		expect(sessionManager.getBranch()).not.toContainEqual(
			expect.objectContaining({
				type: "message",
				message: expect.objectContaining({
					role: "assistant",
					stopReason: "error",
					errorMessage: assistantMsg.errorMessage,
				}),
			}),
		);
	});

	it("restores the persisted overflow error when no-op recovery blocks automatic continuation", async () => {
		// A no-preparation overflow recovery returns the blocked-continuation result
		// to prevent a no-op compaction loop, but it has not written a compaction
		// summary. The failed assistant must be restored so the transcript keeps the
		// error that explains why the turn stopped.
		vi.spyOn(compactionModule, "prepareCompaction").mockReturnValue(undefined);
		const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined as never);
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();

		const { promise: compactionDone, resolve: onCompactionDone } = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") onCompactionDone();
		});

		const assistantMsg = contentfulOverflowAssistant();
		session.agent.emitExternalEvent({ type: "message_end", message: assistantMsg });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMsg] });

		await compactionDone;
		await session.waitForIdle();

		expect(promptSpy).not.toHaveBeenCalled();
		expect(continueSpy).not.toHaveBeenCalled();
		expect(sessionManager.getBranch()).toContainEqual(
			expect.objectContaining({
				type: "message",
				message: expect.objectContaining({
					role: "assistant",
					stopReason: "error",
					errorMessage: assistantMsg.errorMessage,
				}),
			}),
		);
	});

	it("restores the persisted overflow error before draining queued no-op recovery", async () => {
		// A queued user turn still deserves a follow-up, but no-op recovery has not
		// written a compaction summary. Restore the failed assistant before the queue
		// drains so the transcript keeps the reason recovery stopped.
		session.agent.followUp({
			role: "custom",
			customType: "test",
			content: [{ type: "text", text: "Queued while recovering" }],
			display: false,
			timestamp: Date.now(),
		});
		vi.spyOn(compactionModule, "prepareCompaction").mockReturnValue(undefined);
		const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined as never);
		const continueSpy = vi.spyOn(session.agent, "continue").mockImplementation(async () => {
			expect(sessionManager.getBranch()).toContainEqual(
				expect.objectContaining({
					type: "message",
					message: expect.objectContaining({
						role: "assistant",
						stopReason: "error",
						errorMessage: assistantMsg.errorMessage,
					}),
				}),
			);
			expect(session.agent.state.messages.at(-1)).toMatchObject({
				role: "assistant",
				stopReason: "error",
				errorMessage: assistantMsg.errorMessage,
			});
			session.agent.clearAllQueues();
		});

		const { promise: compactionDone, resolve: onCompactionDone } = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") onCompactionDone();
		});

		const assistantMsg = contentfulOverflowAssistant();
		session.agent.emitExternalEvent({ type: "message_end", message: assistantMsg });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMsg] });

		await compactionDone;
		await session.waitForIdle();

		expect(promptSpy).not.toHaveBeenCalled();
		expect(continueSpy).toHaveBeenCalledTimes(1);
		expect(session.agent.hasQueuedMessages()).toBe(false);
		expect(sessionManager.getBranch()).toContainEqual(
			expect.objectContaining({
				type: "message",
				message: expect.objectContaining({
					role: "assistant",
					stopReason: "error",
					errorMessage: assistantMsg.errorMessage,
				}),
			}),
		);
	});

	/**
	 * A committed in-place summary owns incomplete-turn recovery, so the removed
	 * length-stopped assistant must not be restored before the retry continues.
	 */
	it("does not restore a length stop after summary recovery commits", async () => {
		session.settings.set("contextPromotion.enabled", false);
		seedPriorTurns();
		const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined as never);
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();

		const { promise: compactionDone, resolve: onCompactionDone } = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") onCompactionDone();
		});

		const assistantMsg = {
			role: "assistant" as const,
			content: [{ type: "text" as const, text: "unfinished" }],
			api: "anthropic-messages" as const,
			provider: "anthropic" as const,
			model: "claude-sonnet-4-5",
			stopReason: "length" as const,
			usage: { ...emptyUsage(), input: 10_000, output: 1_000, totalTokens: 11_000 },
			timestamp: Date.now(),
		};
		session.agent.emitExternalEvent({ type: "message_end", message: assistantMsg });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMsg] });

		await compactionDone;
		await session.waitForIdle();

		expect(promptSpy).not.toHaveBeenCalled();
		expect(continueSpy).toHaveBeenCalledTimes(1);
		expect(sessionManager.getBranch()).not.toContainEqual(
			expect.objectContaining({
				type: "message",
				message: expect.objectContaining({
					role: "assistant",
					stopReason: "length",
				}),
			}),
		);
	});

	it("retries a small-window overflow when the reserve exceeds the model window", async () => {
		// Bundled 4k/8k models can be smaller than the absolute reserve (16,384,
		// explicit or defaulted). Retry fit must clamp that reserve; otherwise the
		// budget goes negative and a prompt that fits the actual model window dead-ends.
		session.settings.set("compaction.keepRecentTokens", 100);
		const smallText = "lorem ipsum ".repeat(100);
		for (let i = 0; i < 4; i++) {
			sessionManager.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: smallText }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				stopReason: "stop",
				usage: { ...emptyUsage(), input: 100, output: 10, totalTokens: 110 },
				timestamp: Date.now(),
			});
			sessionManager.appendMessage({ role: "user", content: "next", timestamp: Date.now() });
		}
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		const currentModel = session.agent.state.model;
		session.agent.setModel({ ...currentModel, contextWindow: 4096, maxTokens: 1024 });
		session.settings.set("contextPromotion.enabled", false);
		session.settings.set("compaction.reserveTokens", 16384);
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
		vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined as never);
		vi.spyOn(session, "getContextUsage").mockReturnValue({ tokens: 1000, contextWindow: 4096, percent: 24.4 });

		const notices = collectNotices();

		const { promise: compactionDone, resolve: onCompactionDone } = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") onCompactionDone();
		});

		const assistantMsg = overflowAssistant();
		session.agent.emitExternalEvent({ type: "message_end", message: assistantMsg });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMsg] });

		await compactionDone;
		await session.waitForIdle();

		expect(continueSpy).toHaveBeenCalledTimes(1);
		const noProgress = notices.filter(n => n.source === NOTICE_SOURCE && n.message.includes(NO_PROGRESS_FRAGMENT));
		expect(noProgress.map(n => n.message)).toEqual([]);
	});

	it("retries a near-16k-window overflow when the default reserve leaves no usable budget", async () => {
		// GPT-3.5 variants ship with a 16,385-token context window; the default
		// absolute reserve is 16,384. Retry fit must treat that reserve as
		// effectively impossible for the window, otherwise any realistic compacted
		// prompt dead-ends behind a one-token budget.
		session.settings.set("compaction.keepRecentTokens", 100);
		const smallText = "lorem ipsum ".repeat(100);
		for (let i = 0; i < 4; i++) {
			sessionManager.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: smallText }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				stopReason: "stop",
				usage: { ...emptyUsage(), input: 100, output: 10, totalTokens: 110 },
				timestamp: Date.now(),
			});
			sessionManager.appendMessage({ role: "user", content: "next", timestamp: Date.now() });
		}
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		const currentModel = session.agent.state.model;
		session.agent.setModel({ ...currentModel, contextWindow: 16385, maxTokens: 1024 });
		session.settings.set("contextPromotion.enabled", false);
		// compaction.reserveTokens stays unset: the DEFAULTED reserve is the
		// scenario — an explicit 16384 would be honored and leave a 1-token
		// budget on purpose (see "pauses an overflow retry when it only fits
		// after ignoring a configured reserve" below for the explicit contract).
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
		vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined as never);
		vi.spyOn(session, "getContextUsage").mockReturnValue({ tokens: 10000, contextWindow: 16385, percent: 61 });

		const notices = collectNotices();

		const { promise: compactionDone, resolve: onCompactionDone } = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") onCompactionDone();
		});

		const assistantMsg = overflowAssistant();
		session.agent.emitExternalEvent({ type: "message_end", message: assistantMsg });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMsg] });

		await compactionDone;
		await session.waitForIdle();

		expect(continueSpy).toHaveBeenCalledTimes(1);
		const noProgress = notices.filter(n => n.source === NOTICE_SOURCE && n.message.includes(NO_PROGRESS_FRAGMENT));
		expect(noProgress.map(n => n.message)).toEqual([]);
	});

	it("pauses an overflow retry when it only fits after ignoring a configured reserve", async () => {
		// Retry fit may clamp an impossible reserve that exceeds the model window,
		// but must respect a valid user reserve above the 15% default. Otherwise a
		// prompt in the reserved headroom band can retry straight into overflow.
		seedPriorTurns();
		const currentModel = session.agent.state.model;
		session.agent.setModel({ ...currentModel, contextWindow: 20000, maxTokens: 1024 });
		session.settings.set("contextPromotion.enabled", false);
		session.settings.set("compaction.reserveTokens", 5000);
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
		vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined as never);
		vi.spyOn(session, "getContextUsage").mockReturnValue({ tokens: 16000, contextWindow: 20000, percent: 80 });

		const notices = collectNotices();

		const { promise: compactionDone, resolve: onCompactionDone } = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") onCompactionDone();
		});

		const assistantMsg = overflowAssistant();
		session.agent.emitExternalEvent({ type: "message_end", message: assistantMsg });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMsg] });

		await compactionDone;
		await session.waitForIdle();

		expect(continueSpy).not.toHaveBeenCalled();
		const noProgress = notices.filter(n => n.source === NOTICE_SOURCE && n.message.includes(NO_PROGRESS_FRAGMENT));
		expect(noProgress.length).toBe(1);
	});

	it("pauses an overflow retry when a large valid configured reserve leaves a small usable budget", async () => {
		// A 90k reserve on a 100k model is valid: the retry prompt must fit inside
		// the remaining ~10k usable budget. The proportional fallback is only for
		// default/impossible reserves, not explicit large reserves.
		seedPriorTurns();
		const currentModel = session.agent.state.model;
		session.agent.setModel({ ...currentModel, contextWindow: 100000, maxTokens: 1024 });
		session.settings.set("contextPromotion.enabled", false);
		session.settings.set("compaction.reserveTokens", 90000);
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
		vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined as never);
		vi.spyOn(session, "getContextUsage").mockReturnValue({ tokens: 15000, contextWindow: 100000, percent: 15 });

		const notices = collectNotices();

		const { promise: compactionDone, resolve: onCompactionDone } = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") onCompactionDone();
		});

		const assistantMsg = overflowAssistant();
		session.agent.emitExternalEvent({ type: "message_end", message: assistantMsg });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMsg] });

		await compactionDone;
		await session.waitForIdle();

		expect(continueSpy).not.toHaveBeenCalled();
		const noProgress = notices.filter(n => n.source === NOTICE_SOURCE && n.message.includes(NO_PROGRESS_FRAGMENT));
		expect(noProgress.length).toBe(1);
	});
	/**
	 * Seed a single large `useless` tool result (plus tiny follow-up turns that
	 * keep its suffix inside the cache-warm window) so the per-turn maintenance
	 * passes free ~40k tokens before compaction runs — the same shape as the
	 * #3174 pruning regression. This drives `postMaintenanceContextTokens` (the
	 * trigger handed to the headroom guard) well below the recovery band.
	 */
	function seedPrunableMaintenance(now: number) {
		sessionManager.appendMessage({ role: "user", content: "Investigate everything.", timestamp: now - 200 });
		const bigCallId = "call-big-useless";
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "toolCall", id: bigCallId, name: "search", arguments: { type: "text", input: "TODO" } }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			stopReason: "toolUse",
			usage: emptyUsage(),
			timestamp: now - 180,
		});
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: bigCallId,
			toolName: "search",
			content: [{ type: "text", text: "match line\n".repeat(20000) }], // ~40k+ tokens
			isError: false,
			useless: true,
			timestamp: now - 170,
		});
		for (let i = 0; i < 4; i++) {
			const smallId = `call-small-${i}`;
			const ts = now - 160 + i * 2;
			sessionManager.appendMessage({
				role: "assistant",
				content: [{ type: "toolCall", id: smallId, name: "read", arguments: { path: `note-${i}.md` } }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				stopReason: "toolUse",
				usage: emptyUsage(),
				timestamp: ts,
			});
			sessionManager.appendMessage({
				role: "toolResult",
				toolCallId: smallId,
				toolName: "read",
				content: [{ type: "text", text: `tiny note ${i}` }],
				isError: false,
				timestamp: ts + 1,
			});
		}
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
	}

	it("auto-continues when residual sits at the recovery band but the trigger was already sub-band", async () => {
		// Regression for the #3412 review: when stale/tool-output pruning already
		// dropped context under the recovery band BEFORE this pass, the trigger
		// (postMaintenanceContextTokens) is itself sub-band. The old guard returned
		// `residual < trigger`, so a residual that merely held the line at/under the
		// band — not strictly smaller than the already-safe trigger — was reported
		// as no-progress and the auto-continue was suppressed with a false warning,
		// even though the next turn could no longer re-trip threshold compaction.
		const now = Date.now();
		// Pin the threshold so the recovery band is exact: floor(76384 * 0.8) = 61107.
		session.settings.set("compaction.thresholdTokens", 76384);
		session.settings.set("compaction.thresholdPercent", -1);
		session.settings.override("compaction.strategy", "context-full" as never);
		session.settings.set("compaction.dropUseless", true);
		session.settings.set("compaction.supersedeReads", true);
		session.settings.set("compaction.keepRecentTokens", 10000);
		session.settings.set("compaction.reserveTokens", 16384);
		seedPrunableMaintenance(now);

		const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined as never);
		vi.spyOn(session.agent, "continue").mockResolvedValue();
		// Residual lands AT the band (61000 <= 61107). Maintenance pruning already
		// drove the trigger below this, so the old strict-less guard would have
		// suppressed; the band check proves headroom and continues.
		vi.spyOn(session, "getContextUsage").mockReturnValue({ tokens: 61000, contextWindow: 200000, percent: 30.5 });

		const notices = collectNotices();

		const { promise: compactionDone, resolve: onCompactionDone } = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") onCompactionDone();
		});

		// Final turn billed above the 76384 threshold so threshold compaction fires.
		const finalAssistant = {
			role: "assistant" as const,
			content: [{ type: "text" as const, text: "continuing." }],
			api: "anthropic-messages" as const,
			provider: "anthropic" as const,
			model: "claude-sonnet-4-5",
			stopReason: "stop" as const,
			usage: { ...emptyUsage(), input: 5000, output: 1000, cacheRead: 85000, totalTokens: 91000 },
			timestamp: now,
		};
		session.agent.emitExternalEvent({ type: "message_end", message: finalAssistant });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [finalAssistant] });

		await compactionDone;
		await session.waitForIdle();

		expect(promptSpy).toHaveBeenCalledTimes(1);
		const noProgress = notices.filter(n => n.source === NOTICE_SOURCE && n.message.includes(NO_PROGRESS_FRAGMENT));
		expect(noProgress.map(n => n.message)).toEqual([]);
	});

	it("pauses (single warning) when an overflow recovery still does not fit the window", async () => {
		// The genuine dead-end the retry guard must still catch: even after dropping
		// the failed turn the rebuilt prompt is over the window, so retrying would
		// hit the same overflow. Pause once instead of looping.
		seedPriorTurns();
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
		vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined as never);
		vi.spyOn(session, "getContextUsage").mockReturnValue({ tokens: 205000, contextWindow: 200000, percent: 102.5 });

		const notices = collectNotices();
		const startCount = countCompactionStarts();

		const { promise: compactionDone, resolve: onCompactionDone } = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") onCompactionDone();
		});

		const assistantMsg = overflowAssistant();
		session.agent.emitExternalEvent({ type: "message_end", message: assistantMsg });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMsg] });

		await compactionDone;
		await session.waitForIdle();

		expect(startCount()).toBe(1);
		expect(continueSpy).not.toHaveBeenCalled();
		expect(session.isStreaming).toBe(false);
		const noProgress = notices.filter(n => n.source === NOTICE_SOURCE && n.message.includes(NO_PROGRESS_FRAGMENT));
		expect(noProgress.length).toBe(1);
		expect(noProgress[0].level).toBe("warning");
	});

	it("auto-continues (no warning) when a shake rescue frees the oversized tail", async () => {
		// The escalation contract: compaction cut at the only turn boundary but the
		// kept tail (e.g. a huge tool result) still sits over the recovery band. The
		// guard now runs an elide shake INSIDE that tail; once it frees enough, the
		// auto-continue proceeds instead of pausing with the no-progress warning.
		const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined as never);
		vi.spyOn(session.agent, "continue").mockResolvedValue();
		// Residual is over the band until the rescue elides the tail, then drops.
		let shaken = false;
		vi.spyOn(session, "getContextUsage").mockImplementation(() =>
			shaken
				? { tokens: 1000, contextWindow: 200000, percent: 0.5 }
				: { tokens: 190000, contextWindow: 200000, percent: 95 },
		);
		const shakeSpy = vi.spyOn(session, "shake").mockImplementation(async () => {
			shaken = true;
			return { mode: "elide", toolResultsDropped: 1, blocksDropped: 0, tokensFreed: 160000, artifactId: "art-1" };
		});

		const notices = collectNotices();

		const { promise: compactionDone, resolve: onCompactionDone } = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") onCompactionDone();
		});

		const assistantMsg = highUsageAssistant();
		session.agent.emitExternalEvent({ type: "message_end", message: assistantMsg });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMsg] });

		await compactionDone;
		await session.waitForIdle();

		expect(shakeSpy).toHaveBeenCalledWith("elide", expect.anything());
		expect(promptSpy).toHaveBeenCalledTimes(1);
		const noProgress = notices.filter(n => n.source === NOTICE_SOURCE && n.message.includes(NO_PROGRESS_FRAGMENT));
		expect(noProgress.map(n => n.message)).toEqual([]);
		const recovery = notices.filter(n => n.source === NOTICE_SOURCE && n.message.includes("dead-end recovery"));
		expect(recovery.length).toBe(1);
		expect(recovery[0].level).toBe("info");
	});

	it("still warns when a shake rescue cannot free the irreducible tail", async () => {
		// When the oversized tail has nothing elide-eligible (image-only or plain
		// prose), the rescue frees nothing, the residual stays over the band, and
		// the guard MUST still pause with the single no-progress warning.
		const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined as never);
		vi.spyOn(session.agent, "continue").mockResolvedValue();
		vi.spyOn(session, "getContextUsage").mockReturnValue({ tokens: 190000, contextWindow: 200000, percent: 95 });
		// Nothing eligible: shake reports zero dropped, so residual is unchanged.
		const shakeSpy = vi
			.spyOn(session, "shake")
			.mockResolvedValue({ mode: "elide", toolResultsDropped: 0, blocksDropped: 0, tokensFreed: 0 });

		const notices = collectNotices();

		const { promise: compactionDone, resolve: onCompactionDone } = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") onCompactionDone();
		});

		const assistantMsg = highUsageAssistant();
		session.agent.emitExternalEvent({ type: "message_end", message: assistantMsg });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMsg] });

		await compactionDone;
		await session.waitForIdle();

		expect(shakeSpy).toHaveBeenCalledWith("elide", expect.anything());
		expect(promptSpy).not.toHaveBeenCalled();
		const noProgress = notices.filter(n => n.source === NOTICE_SOURCE && n.message.includes(NO_PROGRESS_FRAGMENT));
		expect(noProgress.length).toBe(1);
		expect(noProgress[0].level).toBe("warning");
		const recovery = notices.filter(n => n.source === NOTICE_SOURCE && n.message.includes("dead-end recovery"));
		expect(recovery.length).toBe(0);
		// The dead-end is also stamped on the compaction entry so the transcript
		// divider badges the pause and carries the warning across rebuilds/resume.
		const compactionEntry = sessionManager
			.getEntries()
			.filter((e): e is CompactionEntry => e.type === "compaction")
			.at(-1);
		expect(compactionEntry?.warning).toContain(NO_PROGRESS_FRAGMENT);
	});

	/**
	 * WHY. The entry a compaction pass wrote was found again by matching its summary text, so a
	 * session already holding a compaction with the same summary (every server-side compaction
	 * records an empty one) stamped the dead-end warning on, and handed `session_compact` handlers,
	 * that earlier entry. The automatic and the manual path share the write step, so both are
	 * driven here. Not covered: a handler that rewrites entries between the append and the lookup.
	 */
	describe("a pass acts on the compaction it wrote", () => {
		function seedEarlierCompaction(): string {
			const kept = sessionManager.getBranch()[0]?.id;
			if (!kept) throw new Error("Expected the seeded user message");
			const earlier = sessionManager.appendCompaction("compacted", undefined, kept, 1000);
			sessionManager.appendMessage({ role: "user", content: "again", timestamp: Date.now() });
			return earlier;
		}

		function latestCompaction(): CompactionEntry | undefined {
			return sessionManager
				.getEntries()
				.filter((e): e is CompactionEntry => e.type === "compaction")
				.at(-1);
		}

		function compactedEntryIds(emitSpy: { mock: { calls: unknown[][] } }): string[] {
			return emitSpy.mock.calls.flatMap(([event]) => {
				const emitted = event as { type: string; compactionEntry?: CompactionEntry };
				return emitted.type === "session_compact" && emitted.compactionEntry ? [emitted.compactionEntry.id] : [];
			});
		}

		it("stamps an automatic pass's dead-end warning on the entry it wrote", async () => {
			const earlier = seedEarlierCompaction();
			const emitSpy = vi.spyOn(ExtensionRunner.prototype, "emit");
			vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined as never);
			vi.spyOn(session.agent, "continue").mockResolvedValue();
			vi.spyOn(session, "getContextUsage").mockReturnValue({ tokens: 190000, contextWindow: 200000, percent: 95 });
			vi.spyOn(session, "shake").mockResolvedValue({
				mode: "elide",
				toolResultsDropped: 0,
				blocksDropped: 0,
				tokensFreed: 0,
			});
			const { promise: compactionDone, resolve: onCompactionDone } = Promise.withResolvers<void>();
			session.subscribe(event => {
				if (event.type === "auto_compaction_end") onCompactionDone();
			});

			const assistantMsg = highUsageAssistant();
			session.agent.emitExternalEvent({ type: "message_end", message: assistantMsg });
			session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMsg] });
			await compactionDone;
			await session.waitForIdle();

			const written = latestCompaction();
			expect(written?.id).not.toBe(earlier);
			expect(written?.warning).toContain(NO_PROGRESS_FRAGMENT);
			const earlierEntry = sessionManager.getEntry(earlier);
			expect(earlierEntry?.type).toBe("compaction");
			expect(earlierEntry?.type === "compaction" ? earlierEntry.warning : undefined).toBeUndefined();
			expect(compactedEntryIds(emitSpy)).toEqual([written?.id ?? "missing"]);
		});

		it("hands session_compact handlers the entry a manual compaction wrote", async () => {
			const earlier = seedEarlierCompaction();
			// A turn whose recorded usage fills most of the window, so the manual
			// pass has history to summarize past the earlier compaction.
			sessionManager.appendMessage(highUsageAssistant());
			sessionManager.appendMessage({ role: "user", content: "and again", timestamp: Date.now() });
			const emitSpy = vi.spyOn(ExtensionRunner.prototype, "emit");

			await session.compact();

			const written = latestCompaction();
			expect(written?.id).not.toBe(earlier);
			expect(compactedEntryIds(emitSpy)).toEqual([written?.id ?? "missing"]);
		});
	});

	it("auto-continues (no warning) when the image-drop tier frees an image-only tail", async () => {
		// Elide cannot touch image content (collectShakeRegions skips image-only
		// tool results and user-message images), so the rescue's second tier drops
		// attached images — the automated `/shake images` remedy — and re-tests
		// the recovery band before the guard is allowed to pause.
		const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined as never);
		vi.spyOn(session.agent, "continue").mockResolvedValue();
		let imagesDropped = false;
		vi.spyOn(session, "getContextUsage").mockImplementation(() =>
			imagesDropped
				? { tokens: 1000, contextWindow: 200000, percent: 0.5 }
				: { tokens: 190000, contextWindow: 200000, percent: 95 },
		);
		// Nothing elide-eligible in the oversized tail.
		vi.spyOn(session, "shake").mockResolvedValue({
			mode: "elide",
			toolResultsDropped: 0,
			blocksDropped: 0,
			tokensFreed: 0,
		});
		const dropSpy = vi.spyOn(session, "dropImages").mockImplementation(async () => {
			imagesDropped = true;
			return { removed: 2 };
		});

		const notices = collectNotices();

		const { promise: compactionDone, resolve: onCompactionDone } = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") onCompactionDone();
		});

		const assistantMsg = highUsageAssistant();
		session.agent.emitExternalEvent({ type: "message_end", message: assistantMsg });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMsg] });

		await compactionDone;
		await session.waitForIdle();

		expect(dropSpy).toHaveBeenCalledTimes(1);
		expect(promptSpy).toHaveBeenCalledTimes(1);
		const noProgress = notices.filter(n => n.source === NOTICE_SOURCE && n.message.includes(NO_PROGRESS_FRAGMENT));
		expect(noProgress.map(n => n.message)).toEqual([]);
		const recovery = notices.filter(
			n => n.source === NOTICE_SOURCE && n.message.includes("dropped 2 attached images"),
		);
		expect(recovery.length).toBe(1);
		expect(recovery[0].level).toBe("info");
		// A rescued pass must not stamp the dead-end warning on the entry.
		const compactionEntry = sessionManager
			.getEntries()
			.filter((e): e is CompactionEntry => e.type === "compaction")
			.at(-1);
		expect(compactionEntry?.warning).toBeUndefined();
	});

	describe("Tier-0 lossless dedup pass (runs ahead of every strategy)", () => {
		const DUP_SENTINEL = "DUPLICATE_RESULT_BODY_7f3a\n";

		// Seed a user → assistant(toolCall bash `ls`) → toolResult turn carrying
		// `text`. Two seeds with identical text produce byte-identical results the
		// redundancy pass collapses to the newest copy.
		function seedBashResult(text: string): void {
			const toolCallId = `call_bash_${sessionManager.getBranch().length}`;
			sessionManager.appendMessage({
				role: "user",
				content: [{ type: "text", text: "run it" }],
				timestamp: Date.now() - 3,
			});
			sessionManager.appendMessage({
				role: "assistant",
				content: [{ type: "toolCall", id: toolCallId, name: "bash", arguments: { command: "ls" } }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				stopReason: "toolUse",
				usage: { ...emptyUsage(), input: 100, output: 10, totalTokens: 110 },
				timestamp: Date.now() - 2,
			});
			sessionManager.appendMessage({
				role: "toolResult",
				toolCallId,
				toolName: "bash",
				content: [{ type: "text", text }],
				isError: false,
				timestamp: Date.now() - 1,
			});
		}

		// Live tool-result bodies still carrying the duplicate sentinel. An elided
		// copy's content becomes the `[shaken …]` placeholder, so it drops out of
		// this count — the newest (kept) copy stays.
		function liveDuplicateCount(): number {
			return sessionManager
				.getBranch()
				.filter(e => e.type === "message" && (e.message as { role?: string }).role === "toolResult")
				.map(e =>
					((e as { message: { content: { type: string; text?: string }[] } }).message.content ?? [])
						.filter(b => b.type === "text")
						.map(b => b.text ?? "")
						.join(""),
				)
				.filter(text => text.includes(DUP_SENTINEL)).length;
		}

		it("elides an identical earlier result and skips compaction when that alone clears the threshold", async () => {
			// Two byte-identical bash results plus a distinct one. The redundancy pass
			// drops the older duplicate losslessly; nothing else is touched.
			seedBashResult(DUP_SENTINEL.repeat(200));
			seedBashResult("UNIQUE_BODY_KEEP\n".repeat(50));
			seedBashResult(DUP_SENTINEL.repeat(200));

			// Context reads over-threshold while both duplicate copies are live and
			// falls under it the instant one is elided — the honest post-dedup state.
			vi.spyOn(session, "getContextUsage").mockImplementation(() => {
				const tokens = liveDuplicateCount() >= 2 ? 190000 : 1000;
				return { tokens, contextWindow: 200000, percent: tokens / 2000 };
			});
			const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined as never);
			const dedupeSpy = vi.spyOn(session, "dedupeRedundantToolResults");
			const notices = collectNotices();
			const startCount = countCompactionStarts();

			const assistantMsg = highUsageAssistant();
			session.agent.emitExternalEvent({ type: "message_end", message: assistantMsg });
			session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMsg] });
			await session.waitForIdle();

			// Dedup ran, dropped exactly the one older duplicate, and its lossless
			// result made compaction unnecessary: no compaction ever started.
			expect(dedupeSpy).toHaveBeenCalledTimes(1);
			expect(await dedupeSpy.mock.results[0]!.value).toMatchObject({ toolResultsDropped: 1 });
			expect(liveDuplicateCount()).toBe(1);
			expect(startCount()).toBe(0);
			expect(promptSpy).not.toHaveBeenCalled();
			// No dead-end warning: skipping compaction here is a resolution, not a stall.
			expect(notices.filter(n => n.message.includes(NO_PROGRESS_FRAGMENT)).length).toBe(0);
		});

		it("still runs the strategy compaction when dedup does not clear the pressure", async () => {
			seedBashResult(DUP_SENTINEL.repeat(200));
			seedBashResult(DUP_SENTINEL.repeat(200));

			// Context stays over threshold even after the duplicate is gone (the
			// surviving copy is itself large), so the Tier-0 pass must fall through
			// to the real compaction rather than swallow the trigger.
			vi.spyOn(session, "getContextUsage").mockReturnValue({ tokens: 190000, contextWindow: 200000, percent: 95 });
			vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined as never);
			const dedupeSpy = vi.spyOn(session, "dedupeRedundantToolResults");
			const startCount = countCompactionStarts();

			const { promise: compactionDone, resolve: onCompactionDone } = Promise.withResolvers<void>();
			session.subscribe(event => {
				if (event.type === "auto_compaction_end") onCompactionDone();
			});

			const assistantMsg = highUsageAssistant();
			session.agent.emitExternalEvent({ type: "message_end", message: assistantMsg });
			session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMsg] });
			await compactionDone;
			await session.waitForIdle();

			expect(dedupeSpy).toHaveBeenCalledTimes(1);
			expect(await dedupeSpy.mock.results[0]!.value).toMatchObject({ toolResultsDropped: 1 });
			expect(startCount()).toBe(1);
		});

		it("does not early-return on an overflow recovery even when dedup frees space", async () => {
			seedBashResult(DUP_SENTINEL.repeat(200));
			seedBashResult(DUP_SENTINEL.repeat(200));

			// Overflow is a recovery path: the prompt must be rebuilt to fit the window
			// regardless of how much dedup reclaimed, so compaction must run.
			vi.spyOn(session, "getContextUsage").mockImplementation(() => {
				const tokens = liveDuplicateCount() >= 2 ? 250000 : 1000;
				return { tokens, contextWindow: 200000, percent: tokens / 2500 };
			});
			vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined as never);
			const dedupeSpy = vi.spyOn(session, "dedupeRedundantToolResults");
			const startCount = countCompactionStarts();

			const { promise: compactionDone, resolve: onCompactionDone } = Promise.withResolvers<void>();
			session.subscribe(event => {
				if (event.type === "auto_compaction_end") onCompactionDone();
			});

			const overflowMsg = overflowAssistant();
			session.agent.emitExternalEvent({ type: "message_end", message: overflowMsg });
			session.agent.emitExternalEvent({ type: "agent_end", messages: [overflowMsg] });
			await compactionDone;
			await session.waitForIdle();

			expect(dedupeSpy).toHaveBeenCalledTimes(1);
			// Overflow recovery resolves regardless of the freed space: compaction ran.
			expect(startCount()).toBe(1);
		});
	});

	describe("post-commit deadline vs operator abort handling", () => {
		it("schedules the overflow retry and dispatches session_compact when the deadline passes during post-commit pruning", async () => {
			seedPriorTurns();
			let continueCalls = 0;
			let promptCalls = 0;
			vi.spyOn(session.agent, "continue").mockImplementation(async () => {
				continueCalls += 1;
			});
			vi.spyOn(session.agent, "prompt").mockImplementation(async () => {
				promptCalls += 1;
				return undefined as never;
			});
			vi.spyOn(session, "getContextUsage").mockReturnValue({ tokens: 150000, contextWindow: 200000, percent: 75 });

			const emitSpy = vi.spyOn(ExtensionRunner.prototype, "emit");

			let clockOffsetMs = 0;
			const realNow = performance.now.bind(performance);
			vi.spyOn(performance, "now").mockImplementation(() => realNow() + clockOffsetMs);
			vi.spyOn(session, "pruneDiscoveredToolsAfterCompaction").mockImplementation(async () => {
				// Advance 9 minutes during post-commit pruning, past the 8-minute compaction deadline.
				clockOffsetMs = 9 * 60_000;
			});

			const notices = collectNotices();
			const compactionDone = Promise.withResolvers<{ aborted: boolean; willRetry: boolean }>();
			session.subscribe(event => {
				if (event.type === "auto_compaction_end") {
					compactionDone.resolve({ aborted: event.aborted, willRetry: event.willRetry });
				}
			});

			const assistantMsg = overflowAssistant();
			session.agent.emitExternalEvent({ type: "message_end", message: assistantMsg });
			session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMsg] });

			const endEvent = await compactionDone.promise;
			await session.waitForIdle();

			const emittedEvents = emitSpy.mock.calls.map(([event]) => (event as { type: string }).type);
			expect(endEvent).toEqual({ aborted: false, willRetry: true });
			expect(continueCalls).toBe(1);
			expect(promptCalls).toBe(0);
			expect(emittedEvents).toContain("session_before_compact");
			expect(emittedEvents).toContain("session_compact");
			const noProgress = notices.filter(n => n.source === NOTICE_SOURCE && n.message.includes(NO_PROGRESS_FRAGMENT));
			expect(noProgress.map(n => n.message)).toEqual([]);
		});

		it("reports the dead end truthfully and blocks runaway continuations when a post-commit dead-end rescue times out", async () => {
			seedPriorTurns();
			session.setTodoPhases([{ name: "Work", tasks: [{ content: "Finish task", status: "in_progress" }] }]);
			const todoReminders: unknown[] = [];
			session.subscribe(event => {
				if (event.type === "todo_reminder") todoReminders.push(event);
			});
			let continueCalls = 0;
			let promptCalls = 0;
			vi.spyOn(session.agent, "continue").mockImplementation(async () => {
				continueCalls += 1;
			});
			vi.spyOn(session.agent, "prompt").mockImplementation(async () => {
				promptCalls += 1;
				return undefined as never;
			});
			vi.spyOn(session, "getContextUsage").mockReturnValue({ tokens: 190000, contextWindow: 200000, percent: 95 });

			const shakeEntered = Promise.withResolvers<void>();
			let shakeAbortName: string | undefined;
			vi.spyOn(session, "shake").mockImplementation(async (_mode, opts) => {
				// Flush the newly appended compaction entry to disk before timeout so the disk check
				// below proves `rewriteEntries` actually persisted the dead-end warning stamp.
				await sessionManager.flush();
				shakeEntered.resolve();
				const signal = opts?.signal;
				if (signal && !signal.aborted) {
					const aborted = Promise.withResolvers<void>();
					signal.addEventListener("abort", () => aborted.resolve(), { once: true });
					await aborted.promise;
				}
				const reason = signal?.reason;
				shakeAbortName = reason instanceof Error || reason instanceof DOMException ? reason.name : undefined;
				throw reason ?? new Error("Expected rescue deadline signal to abort");
			});

			const notices = collectNotices();
			const compactionDone = Promise.withResolvers<{ aborted: boolean; willRetry: boolean }>();
			session.subscribe(event => {
				if (event.type === "auto_compaction_end") {
					compactionDone.resolve({ aborted: event.aborted, willRetry: event.willRetry });
				}
			});

			let clockOffsetMs = 0;
			const realNow = performance.now.bind(performance);
			vi.spyOn(performance, "now").mockImplementation(() => realNow() + clockOffsetMs);

			vi.useFakeTimers();
			let endEvent: { aborted: boolean; willRetry: boolean };
			try {
				const assistantMsg = overflowAssistant();
				session.agent.emitExternalEvent({ type: "message_end", message: assistantMsg });
				session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMsg] });

				await shakeEntered.promise;
				const preWarningFile = sessionManager.getSessionFile();
				expect(preWarningFile).toBeTruthy();
				expect(await fs.readFile(preWarningFile!, "utf8")).not.toContain(NO_PROGRESS_FRAGMENT);
				// Ensure both performance.now() and timers are past the 8-minute deadline so the test
				// proves the dead-end warning stamp uses a fresh grace budget rather than the elapsed deadline.
				clockOffsetMs = 9 * 60_000;
				vi.advanceTimersByTime(8 * 60_000);
				endEvent = await compactionDone.promise;
			} finally {
				vi.useRealTimers();
			}
			await session.waitForIdle();

			expect(shakeAbortName).toBe("TimeoutError");
			expect(endEvent).toEqual({ aborted: false, willRetry: false });
			expect(continueCalls).toBe(0);
			expect(promptCalls).toBe(0);
			expect(todoReminders).toHaveLength(0);
			const noProgress = notices.filter(n => n.source === NOTICE_SOURCE && n.message.includes(NO_PROGRESS_FRAGMENT));
			expect(noProgress).toHaveLength(1);
			expect(noProgress[0]?.level).toBe("warning");
			const latestCompaction = sessionManager
				.getEntries()
				.filter((e): e is CompactionEntry => e.type === "compaction")
				.at(-1);
			expect(latestCompaction?.warning).toContain(NO_PROGRESS_FRAGMENT);

			const sessionFile = sessionManager.getSessionFile();
			expect(sessionFile).toBeTruthy();
			expect(await fs.readFile(sessionFile!, "utf8")).toContain(NO_PROGRESS_FRAGMENT);
			const reopened = await SessionManager.open(sessionFile!, undefined, undefined, {
				readOnly: true,
				suppressBreadcrumb: true,
			});
			try {
				const persistedCompaction = reopened
					.getEntries()
					.filter((e): e is CompactionEntry => e.type === "compaction")
					.at(-1);
				expect(persistedCompaction?.warning).toContain(NO_PROGRESS_FRAGMENT);
			} finally {
				await reopened.close();
			}
		});

		it("keeps completed rescue progress when a rescue step frees enough context right as the post-commit deadline fires", async () => {
			seedPriorTurns();
			let continueCalls = 0;
			let promptCalls = 0;
			vi.spyOn(session.agent, "continue").mockImplementation(async () => {
				continueCalls += 1;
			});
			vi.spyOn(session.agent, "prompt").mockImplementation(async () => {
				promptCalls += 1;
				return undefined as never;
			});
			let rescued = false;
			vi.spyOn(session, "getContextUsage").mockImplementation(() =>
				rescued
					? { tokens: 120000, contextWindow: 200000, percent: 60 }
					: { tokens: 190000, contextWindow: 200000, percent: 95 },
			);

			const shakeEntered = Promise.withResolvers<void>();
			const finishShake = Promise.withResolvers<void>();
			let signalAbortedWithTimeout = false;
			vi.spyOn(session, "shake").mockImplementation(async (_mode, opts) => {
				shakeEntered.resolve();
				await finishShake.promise;
				const reason = opts?.signal?.reason;
				signalAbortedWithTimeout =
					opts?.signal?.aborted === true &&
					(reason instanceof Error || reason instanceof DOMException) &&
					reason.name === "TimeoutError";
				rescued = true;
				return {
					mode: "elide",
					toolResultsDropped: 1,
					blocksDropped: 0,
					tokensFreed: 70000,
					artifactId: "artifact-rescue",
				};
			});

			const notices = collectNotices();
			const compactionDone = Promise.withResolvers<{ aborted: boolean; willRetry: boolean }>();
			session.subscribe(event => {
				if (event.type === "auto_compaction_end") {
					compactionDone.resolve({ aborted: event.aborted, willRetry: event.willRetry });
				}
			});

			vi.useFakeTimers();
			let endEvent: { aborted: boolean; willRetry: boolean };
			try {
				const assistantMsg = overflowAssistant();
				session.agent.emitExternalEvent({ type: "message_end", message: assistantMsg });
				session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMsg] });

				await shakeEntered.promise;
				vi.advanceTimersByTime(8 * 60_000);
				finishShake.resolve();
				endEvent = await compactionDone.promise;
			} finally {
				finishShake.resolve();
				vi.useRealTimers();
			}
			await session.waitForIdle();

			expect(signalAbortedWithTimeout).toBe(true);
			expect(endEvent).toEqual({ aborted: false, willRetry: true });
			expect(continueCalls).toBe(1);
			expect(promptCalls).toBe(0);
			const noProgress = notices.filter(n => n.source === NOTICE_SOURCE && n.message.includes(NO_PROGRESS_FRAGMENT));
			expect(noProgress.map(n => n.message)).toEqual([]);
			const recovery = notices.filter(
				n => n.source === NOTICE_SOURCE && n.message.includes("Compaction dead-end recovery:"),
			);
			expect(recovery).toHaveLength(1);
			const latestCompaction = sessionManager
				.getEntries()
				.filter((e): e is CompactionEntry => e.type === "compaction")
				.at(-1);
			expect(latestCompaction?.warning).toBeUndefined();
		});

		it("suppresses the overflow retry without a dead-end warning when the operator aborts after commit", async () => {
			seedPriorTurns();
			let continueCalls = 0;
			let promptCalls = 0;
			vi.spyOn(session.agent, "continue").mockImplementation(async () => {
				continueCalls += 1;
			});
			vi.spyOn(session.agent, "prompt").mockImplementation(async () => {
				promptCalls += 1;
				return undefined as never;
			});
			vi.spyOn(session, "getContextUsage").mockReturnValue({ tokens: 150000, contextWindow: 200000, percent: 75 });
			vi.spyOn(session, "pruneDiscoveredToolsAfterCompaction").mockImplementation(async () => {
				session.abortCompaction();
			});

			const notices = collectNotices();
			const compactionDone = Promise.withResolvers<{ aborted: boolean; willRetry: boolean }>();
			session.subscribe(event => {
				if (event.type === "auto_compaction_end") {
					compactionDone.resolve({ aborted: event.aborted, willRetry: event.willRetry });
				}
			});

			const assistantMsg = overflowAssistant();
			session.agent.emitExternalEvent({ type: "message_end", message: assistantMsg });
			session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMsg] });

			const endEvent = await compactionDone.promise;
			await session.waitForIdle();

			expect(endEvent).toEqual({ aborted: false, willRetry: false });
			expect(continueCalls).toBe(0);
			expect(promptCalls).toBe(0);
			const noProgress = notices.filter(n => n.source === NOTICE_SOURCE && n.message.includes(NO_PROGRESS_FRAGMENT));
			expect(noProgress.map(n => n.message)).toEqual([]);
		});
	});
});
