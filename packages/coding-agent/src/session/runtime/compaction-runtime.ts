/**
 * The compaction engine of a session: manual `/compact`, the automatic pass that the threshold,
 * overflow, incomplete and idle triggers run, the port of a server-side compaction another provider
 * minted, and the record a pass writes.
 *
 * This is a session collaborator. It holds the abort controllers `isCompacting` reads and reaches
 * the session through {@link CompactionSession} and {@link CompactionHost}. The summary request is
 * `CompactionSummarizer`'s, what follows a pass (the bar, the dead-end rescue tiers, the next turn)
 * is `CompactionRecovery`'s, the auto-compaction suppression guard and clamp notices are
 * `AutoCompactionGuard`'s, stage logging and deadline helpers are `compaction-stages`'s, and journal
 * commits, tail-elision persistence, and remote compaction porting are `compaction-commit`'s. The
 * checks that trigger a pass, before a prompt, between provider calls and after a turn, are
 * `TurnContextCheck`'s.
 */
import type { AgentMessage } from "@veyyon/agent-core";
import {
	CompactionCancelledError,
	type CompactionPreparation,
	type CompactionResult,
	type CompactionSettings,
	endsAtCompaction,
	getRemoteCompactionPreserveData,
	prepareCompaction,
	remoteCompactionReplayableBy,
} from "@veyyon/agent-core/compaction";
import type { CodexCompactionContext } from "@veyyon/ai";
import {
	COMPACTION_CHECK_NONE,
	type CompactionCheckResult,
	compactionDeadEndWarning,
	createCodexCompactionContext,
	declaredContextWindow,
	mergeLlmCompactionPreserveData,
} from "@veyyon/kernel/session/agent-session-compaction-policy";
import { type CompactModeDef, findCompactMode } from "@veyyon/kernel/session/compact-modes";
import { getLatestCompactionEntry, type SessionContext } from "@veyyon/kernel/session/session-context";
import type { SessionEntry } from "@veyyon/kernel/session/session-entries";
import { errorMessage, isAbortError, isTimeoutError, logger } from "@veyyon/utils";
import {
	type CompactionEngineAction,
	resolveCompactionEngineAction,
	resolveModelCompactionSettings,
	toAgentCompactionSettings,
} from "../../config/compaction-strategy";
import type { SessionBeforeCompactResult } from "../../extensibility/extensions";
import type { CompactOptions } from "../../extensibility/extensions/types";
import type { GoalAbortReason } from "../../goals/state";
import { compactionModelCandidates } from "../agent-session-model-targets";
import type { AgentSessionEvent, ContextUsageBreakdown } from "../agent-session-types";
import { LANE_CONTINUITY_STATE_MESSAGE_TYPE, SESSION_STATE_MESSAGE_TYPE } from "../nudges";
import {
	applyCompactionCommit,
	executeRemoteCompactionPort,
	type PortRemoteCompactionOutcome,
	rollbackCompactionTailElisions,
} from "./compaction-commit";
import { AutoCompactionGuard } from "./compaction-guard";
import {
	type AutoCompactionReason,
	CompactionRecovery,
	type CompactionRecoveryHost,
	type CompactionRecoverySession,
	compactionCheckOutcome,
} from "./compaction-recovery";
import {
	awaitAutoCompactionStart,
	awaitCompactionPreparation,
	awaitPostCommitStage,
	COMPACTION_PREPARATION_TIMEOUT_MS,
	createPostCommitDeadline,
	DEAD_END_WARNING_REWRITE_TIMEOUT_MS,
	runCompactionStage,
	withCompactionDeadlineAbort,
} from "./compaction-stages";
import {
	CompactionSummarizer,
	type CompactionSummarizerHost,
	type CompactionSummarizerSession,
} from "./compaction-summarizer";
import type { NonMessageBreakdown } from "./context-accounting";

export type { PortRemoteCompactionOutcome };

/**
 * Hidden blocks the session restates on its own after a compaction drops them, so they are never sent
 * to the summary model: the session-state block goes back into the context as the compaction is applied
 * (`afterHistoryCompacted`). A history span holding nothing else is not a history, and summarizing it
 * is a model request that produces nothing.
 */
const RESTATED_BLOCK_TYPES: ReadonlySet<string> = new Set([
	SESSION_STATE_MESSAGE_TYPE,
	LANE_CONTINUITY_STATE_MESSAGE_TYPE,
]);

/** What {@link CompactionRuntime} reads from the session's public surface. */
export interface CompactionSession extends CompactionSummarizerSession, CompactionRecoverySession {
	dedupeRedundantToolResults(
		signal?: AbortSignal,
	): Promise<{ toolResultsDropped: number; tokensFreed: number; artifactId?: string }>;
	buildDisplaySessionContext(): SessionContext;
	abort(options?: {
		goalReason?: GoalAbortReason;
		reason?: string;
		preserveCompaction?: boolean;
		signal?: AbortSignal;
	}): Promise<void>;
	/** Prune search-activated tools after history compaction that were not called in `messages`. */
	pruneDiscoveredToolsAfterCompaction?(messages: readonly AgentMessage[]): Promise<void>;
	/** Current context usage by category from context accounting. */
	getContextBreakdown?(options?: {
		contextWindow?: number;
		pendingMessages?: AgentMessage[];
	}): ContextUsageBreakdown | undefined;
}

/** What {@link CompactionRuntime} needs from the session beyond its public surface. */
export interface CompactionHost extends CompactionSummarizerHost, CompactionRecoveryHost {
	emitSessionEvent(event: AgentSessionEvent, options?: { signal?: AbortSignal }): Promise<void>;
	/** Forward `auto_compaction_end` to extension hooks separately so wait bounding still delivers to subscribers once. */
	forwardCompactionEndToExtensions?(event: Extract<AgentSessionEvent, { type: "auto_compaction_end" }>): Promise<void>;
	/** Deliver `auto_compaction_end` to session subscribers after bounded extension-hook forwarding completes. */
	emitCompactionEndToSubscribers?(event: Extract<AgentSessionEvent, { type: "auto_compaction_end" }>): void;
	/** The prompt cycle now running; an abort advances it. */
	promptGeneration(): number;
	/** Tokens the system prompt and the tool catalog add to every request. */
	nonMessageTokens(): number;
	/** Where the fixed tokens go: system prompt, tool definitions, skills, system context. */
	nonMessageBreakdown?(): NonMessageBreakdown;
	resetAllAdvisorRuntimes(): void;
	/** Rebuild what was read from the replaced history: the plan reference, the advisors and the todo list. */
	afterHistoryCompacted(): void;
	closeCodexProviderSessionsForHistoryRewrite(): void;
	/** Run `run` with agent events detached from the session, reattaching them when it settles. */
	whileDisconnectedFromAgent<T>(run: () => Promise<T>): Promise<T>;
	/** A compaction phase began or ended; the process heartbeat names the phase it was in at a silent death. */
	phaseChanged(): void;
}

/** The fields a compaction entry records, taken from a hook's or a summarizer's result. */
function compactionRecord(
	source: Pick<CompactionResult, "summary" | "shortSummary" | "firstKeptEntryId" | "tokensBefore" | "details">,
	preserveData: Record<string, unknown> | undefined,
): CompactionResult {
	return {
		summary: source.summary,
		shortSummary: source.shortSummary,
		firstKeptEntryId: source.firstKeptEntryId,
		tokensBefore: source.tokensBefore,
		details: source.details,
		preserveData,
	};
}

export class CompactionRuntime {
	readonly #session: CompactionSession;
	readonly #host: CompactionHost;
	/** The manual `/compact` in flight; `isCompacting` reads it. */
	#compactionAbortController: AbortController | undefined = undefined;
	/** Pre-entry auto/remote preparation (`dedupe`, `credential_lookup`), abortable without setting `isCompacting`. */
	#preCompactionAbortController: AbortController | undefined = undefined;
	/** The automatic pass in flight, including a provider-switch port. */
	#autoCompactionAbortController: AbortController | undefined = undefined;
	/** Controllers whose `auto_compaction_end` hook wait is still draining after `isCompacting` cleared. */
	readonly #drainingAbortControllers = new Set<AbortController>();
	readonly #guard: AutoCompactionGuard;
	readonly #summarizer: CompactionSummarizer;
	readonly #recovery: CompactionRecovery;

	constructor(session: CompactionSession, host: CompactionHost) {
		this.#session = session;
		this.#host = host;
		this.#guard = new AutoCompactionGuard(session, host);
		this.#summarizer = new CompactionSummarizer(session, host);
		this.#recovery = new CompactionRecovery(session, host);
	}

	/** Whether a manual or automatic compaction is running. */
	get isCompacting(): boolean {
		return this.#autoCompactionAbortController !== undefined || this.#compactionAbortController !== undefined;
	}

	/** Whether pre-compaction entry work (`dedupe` or remote credential lookup) is running. */
	get isPreparing(): boolean {
		return this.#preCompactionAbortController !== undefined;
	}

	/** Cancel the manual and the automatic compaction in flight. */
	abort(): void {
		this.#compactionAbortController?.abort();
		this.#preCompactionAbortController?.abort();
		this.#autoCompactionAbortController?.abort();
		for (const controller of this.#drainingAbortControllers) {
			controller.abort();
		}
	}

	/** Cancel only the automatic compaction in flight, leaving a starting manual one running. */
	abortAutomatic(): void {
		this.#preCompactionAbortController?.abort();
		this.#autoCompactionAbortController?.abort();
		for (const controller of this.#drainingAbortControllers) {
			controller.abort();
		}
	}

	/**
	 * Manually compact the session context.
	 * Aborts current agent operation first.
	 * @param customInstructions Optional instructions for the compaction summary
	 * @param options Optional callbacks for completion/error handling
	 */
	async compact(customInstructions?: string, options?: CompactOptions): Promise<CompactionResult> {
		if (this.#compactionAbortController) {
			throw new Error("Compaction already in progress");
		}
		this.resetAutoCompactionGuard("manual_compact");
		// Resolve the `/compact <mode>` subcommand up front so input validation
		// runs before we disconnect/abort the active agent operation below.
		const compactMode = options?.mode ? findCompactMode(options.mode) : undefined;
		const compactionAbortController = new AbortController();
		this.#compactionAbortController = compactionAbortController;
		this.#host.phaseChanged();
		return this.#host.whileDisconnectedFromAgent(() =>
			this.#compactDetached(customInstructions, options, compactMode, compactionAbortController),
		);
	}

	async #compactDetached(
		customInstructions: string | undefined,
		options: CompactOptions | undefined,
		compactMode: CompactModeDef | undefined,
		compactionAbortController: AbortController,
	): Promise<CompactionResult> {
		const deadline = performance.now() + COMPACTION_PREPARATION_TIMEOUT_MS;
		// Hoisted so the catch can roll the preparation's tail elisions back:
		// prepareCompaction applies them to the live branch as a side effect.
		let preparation: CompactionPreparation | undefined;

		const stageBase = { mode: "manual" as const, reason: "user_requested", signal: compactionAbortController.signal };

		try {
			await runCompactionStage(
				this.#session.sessionId,
				{
					...stageBase,
					stage: "abort_drain",
					classifyOutcome: () =>
						compactionAbortController.signal.aborted
							? isTimeoutError(compactionAbortController.signal.reason)
								? "timeout"
								: "cancelled"
							: "ok",
				},
				() =>
					awaitCompactionPreparation(compactionAbortController, deadline, "abort drain", () =>
						this.#session.abort({
							goalReason: "internal",
							preserveCompaction: true,
							signal: compactionAbortController.signal,
						}),
					),
			);
			if (compactionAbortController.signal.aborted) {
				throw new CompactionCancelledError();
			}
			if (!this.#session.model) {
				throw new Error(
					"No model selected, so compaction has nothing to summarize with. Fix: in an interactive veyyon session run /model to choose one; from a terminal pass `--model <provider>/<id>`, or set `compaction.model` so compaction uses its own model regardless of the session's.",
				);
			}

			const compactionSettings = resolveModelCompactionSettings(
				this.#session.settings.getGroup("compaction"),
				this.#session.model,
			);
			// The optional `/compact summary` token resolves before this point and
			// pins the sole strategy for this invocation.
			const effectiveSettings = compactMode
				? { ...compactionSettings, ...compactMode.overrides }
				: compactionSettings;
			const availableModels = this.#session.modelRegistry.getAvailable();
			const compactionCandidates = compactionModelCandidates(
				this.#session.settings,
				this.#session.model,
				availableModels,
			);
			const pathEntries = this.#session.sessionManager.getBranch();
			const prepared = await runCompactionStage(
				this.#session.sessionId,
				{ ...stageBase, stage: "prepare", classifyOutcome: value => (value ? "ok" : "skipped") },
				() =>
					prepareCompaction(pathEntries, toAgentCompactionSettings(effectiveSettings), {
						excludedCustomMessageTypes: RESTATED_BLOCK_TYPES,
						nonMessageTokens: this.#host.nonMessageTokens(),
						contextWindow: declaredContextWindow(this.#session.model),
					}),
			);
			preparation = prepared;
			if (!prepared) {
				// Check why we can't compact
				if (endsAtCompaction(pathEntries, RESTATED_BLOCK_TYPES)) {
					throw new Error("Already compacted");
				}
				// The window being full and this returning nothing were once the
				// same state, and the sentence below was a lie in it. The cut-point
				// budget is now capped by what the window can hold, so a full
				// window always produces a cut and only a genuinely small session
				// reaches here. Do not restore a second message for the other case
				// without first restoring a way to get into it.
				throw new Error("Nothing to compact (session too small)");
			}

			const beforeCompact = await runCompactionStage(
				this.#session.sessionId,
				{ ...stageBase, stage: "before_hook", classifyOutcome: value => (value?.cancel ? "cancelled" : "ok") },
				() =>
					awaitCompactionPreparation(compactionAbortController, deadline, "before hook", () =>
						this.#emitBeforeCompact(prepared, pathEntries, customInstructions, compactionAbortController.signal),
					),
			);
			if (beforeCompact?.cancel) {
				throw new CompactionCancelledError();
			}
			const hookCompaction = beforeCompact?.compaction || undefined;
			const compactionPrep = await runCompactionStage(
				this.#session.sessionId,
				{ ...stageBase, stage: "hook_preparation" },
				() =>
					awaitCompactionPreparation(compactionAbortController, deadline, "hook preparation", () =>
						this.#summarizer.prepareCompactionFromHooks(
							prepared,
							hookCompaction,
							compactionAbortController.signal,
						),
					),
			);

			let compactionResult: CompactionResult;
			let codexCompaction: CodexCompactionContext | undefined;

			if (compactionPrep.kind === "fromHook") {
				compactionResult = compactionRecord(compactionPrep, compactionPrep.preserveData);
			} else {
				const context = createCodexCompactionContext({
					trigger: "manual",
					reason: "user_requested",
					phase: "standalone_turn",
				});
				codexCompaction = context;
				const result = await runCompactionStage(this.#session.sessionId, { ...stageBase, stage: "summary" }, () =>
					awaitCompactionPreparation(compactionAbortController, deadline, "summary", () =>
						this.#summarizer.summarizeManual(
							prepared,
							options?.internalGuidance ?? customInstructions,
							compactionPrep,
							context,
							compactionCandidates,
							compactionAbortController.signal,
						),
					),
				);
				compactionResult = compactionRecord(
					result,
					mergeLlmCompactionPreserveData(compactionPrep.preserveData, result.preserveData),
				);
			}

			if (compactionAbortController.signal.aborted) {
				throw new CompactionCancelledError();
			}

			await applyCompactionCommit(
				this.#session,
				this.#host,
				prepared,
				compactionResult,
				hookCompaction !== undefined,
				codexCompaction,
				compactionAbortController,
				deadline,
				stageBase,
			);
			options?.onComplete?.(compactionResult);
			return compactionResult;
		} catch (error) {
			rollbackCompactionTailElisions(this.#session, preparation);
			const err =
				compactionAbortController.signal.aborted && isAbortError(error) ? new CompactionCancelledError() : error;
			options?.onError?.(err instanceof Error ? err : new Error(errorMessage(err)));
			throw err;
		} finally {
			if (this.#compactionAbortController === compactionAbortController) {
				this.#compactionAbortController = undefined;
			}
			this.#host.phaseChanged();
		}
	}

	/**
	 * Replace a server-side compaction the active provider cannot read with a
	 * summary it can, before the next prompt is built on it.
	 *
	 * The newest compaction on the branch can hold a window only another provider
	 * can decrypt: the session switched providers, resumed onto a different one, or
	 * a compaction started on the old model landed after the switch. The rebuild
	 * then falls back to the newest readable compaction and re-expands everything
	 * since it, which on a long session is more than any context window holds. The
	 * provider that minted the window can still read it, so one request to that
	 * provider turns the window into summary text, appended as a local compaction
	 * with the same keep marker. When that provider is unavailable the fallback
	 * stands, and the next compaction on the active provider summarizes the span.
	 */
	async portUnreadableRemoteCompaction(): Promise<PortRemoteCompactionOutcome> {
		const model = this.#session.model;
		if (!model || this.isCompacting || this.#preCompactionAbortController) return "skipped";
		const entry = getLatestCompactionEntry(this.#session.sessionManager.getBranch());
		const remote = entry ? getRemoteCompactionPreserveData(entry.preserveData) : undefined;
		if (!entry || !remote || remoteCompactionReplayableBy(entry.preserveData, model.provider)) return "skipped";
		const source = this.#session.modelRegistry.find(remote.provider, remote.model);
		if (!source) {
			logger.warn("Server-side compaction cannot be ported: the model that minted it is unavailable", {
				compactionId: entry.id,
				mintedBy: `${remote.provider}/${remote.model}`,
				activeProvider: model.provider,
			});
			return "skipped";
		}

		const compactionSettings = this.#session.settings.getGroup("compaction");
		const action = resolveCompactionEngineAction(compactionSettings.strategy);
		const controller = new AbortController();
		const deadline = performance.now() + COMPACTION_PREPARATION_TIMEOUT_MS;
		// Track credential lookup separately from #autoCompactionAbortController so
		// abortCompaction() and the deadline cancel a stalled getApiKey without setting
		// isCompacting = true before auto_compaction_start is emitted (avoiding stranded
		// terminal compaction queues when credentials are absent or lookup cancels).
		this.#preCompactionAbortController = controller;
		let apiKey: string | undefined;
		try {
			apiKey = await runCompactionStage(
				this.#session.sessionId,
				{
					mode: "remote_port",
					reason: "provider_switch",
					stage: "credential_lookup",
					signal: controller.signal,
					classifyOutcome: value => (value ? "ok" : "skipped"),
				},
				() =>
					awaitCompactionPreparation(controller, deadline, "remote compaction credential lookup", () =>
						this.#session.modelRegistry.getApiKey(source, this.#session.sessionId),
					),
			);
		} catch (error) {
			const timedOut =
				isTimeoutError(error) || (controller.signal.aborted && isTimeoutError(controller.signal.reason));
			const aborted = !timedOut && (controller.signal.aborted || error instanceof CompactionCancelledError);
			if (aborted || timedOut) {
				logger.warn("Server-side compaction credential lookup did not finish", {
					sessionId: this.#session.sessionId,
					compactionId: entry.id,
					mintedBy: `${remote.provider}/${remote.model}`,
					activeProvider: model.provider,
					aborted,
					timedOut,
					error: errorMessage(error),
				});
				return aborted ? "aborted" : "timeout";
			}
			throw error;
		} finally {
			if (this.#preCompactionAbortController === controller) {
				this.#preCompactionAbortController = undefined;
			}
		}
		if (controller.signal.aborted) {
			return isTimeoutError(controller.signal.reason) ? "timeout" : "aborted";
		}
		if (deadline <= performance.now()) {
			return "timeout";
		}
		if (!apiKey) {
			logger.warn("Server-side compaction cannot be ported: the model that minted it is unavailable", {
				compactionId: entry.id,
				mintedBy: `${remote.provider}/${remote.model}`,
				activeProvider: model.provider,
			});
			return "skipped";
		}
		if (this.isCompacting) return "skipped";

		this.#autoCompactionAbortController = controller;
		this.#host.phaseChanged();
		try {
			return await executeRemoteCompactionPort(this.#session, this.#host, {
				entry,
				source,
				apiKey,
				remote,
				activeProvider: model.provider,
				action,
				reserveTokens: compactionSettings.reserveTokens,
				controller,
				deadline,
				emitAutoCompactionEnd: event => this.#emitAutoCompactionEnd(controller, deadline, event),
			});
		} finally {
			this.#releaseAutoCompaction(controller);
		}
	}

	/**
	 * Report anything surprising about the resolved compaction threshold, once per
	 * distinct context window (so a switch to a smaller-window model re-warns).
	 */
	noticeCompactionThresholdClamp(contextWindow: number, compactionSettings: CompactionSettings): void {
		this.#guard.noticeThresholdClamp(contextWindow, compactionSettings);
	}

	/**
	 * Internal: run automatic in-place compaction with lifecycle events.
	 *
	 * @returns whether auto-compaction scheduled a follow-up turn.
	 */
	async runAutoCompaction(
		reason: AutoCompactionReason,
		willRetry: boolean,
		options: {
			autoContinue?: boolean;
			triggerContextTokens?: number;
			suppressContinuation?: boolean;
			phase?: CodexCompactionContext["phase"];
		} = {},
	): Promise<CompactionCheckResult> {
		const compactionSettings = resolveModelCompactionSettings(
			this.#session.settings.getGroup("compaction"),
			this.#session.model,
		);
		// Idle compaction has its own gate; `compaction.enabled` governs the rest.
		if (reason !== "idle" && !compactionSettings.enabled) return COMPACTION_CHECK_NONE;
		const admission = this.#guard.checkAdmission(reason);
		if (admission.suppressed) {
			const action = resolveCompactionEngineAction(compactionSettings.strategy);
			await this.#host.emitSessionEvent({
				type: "auto_compaction_end",
				action,
				result: undefined,
				aborted: false,
				willRetry: false,
				skipped: true,
			});
			return compactionCheckOutcome(false, reason === "overflow");
		}
		const activeGuard = admission.activeGuard;
		const generation = this.#host.promptGeneration();
		this.#summarizer.forgetPayloadGap();
		const suppressContinuation = options.suppressContinuation === true;
		const shouldAutoContinue =
			!suppressContinuation && options.autoContinue !== false && compactionSettings.autoContinue !== false;
		const action = resolveCompactionEngineAction(compactionSettings.strategy);
		// Abort any older auto-compaction (or pre-compaction entry) before starting this run.
		this.#preCompactionAbortController?.abort();
		this.#autoCompactionAbortController?.abort();
		const autoCompactionAbortController = new AbortController();
		const autoCompactionSignal = autoCompactionAbortController.signal;
		const deadline = performance.now() + COMPACTION_PREPARATION_TIMEOUT_MS;
		const stageBase = { mode: "auto" as const, reason, signal: autoCompactionSignal };

		// Tier-0 lossless pass, ahead of every strategy. Before an LLM compaction
		// ever touches history under pressure, drop tool-results that are byte-identical
		// to a newer copy (a re-read of an unchanged file, a re-run of the same command).
		// This is recall-preserving (the newest copy stays live; elided copies recover
		// via the offload artifact) and LLM-free, so it costs nothing to run first and
		// shrinks whatever the strategy dispatch below has to process. Skipped for `idle`,
		// which runs its own scheduling and is not a pressure trigger. Tracked in
		// #preCompactionAbortController (NOT #autoCompactionAbortController) so aborting
		// or skipping dedupe never sets isCompacting = true before auto_compaction_start,
		// preventing stranded terminal compaction queues and unmatched auto_compaction_end.
		if (reason !== "idle") {
			this.#preCompactionAbortController = autoCompactionAbortController;
			try {
				const deduped = await runCompactionStage(
					this.#session.sessionId,
					{
						...stageBase,
						stage: "dedupe",
						classifyOutcome: value =>
							autoCompactionSignal.aborted
								? isTimeoutError(autoCompactionSignal.reason)
									? "timeout"
									: "cancelled"
								: value.toolResultsDropped > 0
									? "ok"
									: "skipped",
					},
					() =>
						withCompactionDeadlineAbort(autoCompactionAbortController, deadline, "dedupe", () =>
							this.#session.dedupeRedundantToolResults(autoCompactionSignal),
						),
				);
				autoCompactionSignal.throwIfAborted();
				if (deduped.toolResultsDropped > 0) {
					if (this.#host.promptGeneration() !== generation) return COMPACTION_CHECK_NONE;
					if (reason === "threshold" && !this.#recovery.thresholdStillTrips(compactionSettings)) {
						return COMPACTION_CHECK_NONE;
					}
				}
			} catch (error) {
				const timedOut =
					isTimeoutError(error) || (autoCompactionSignal.aborted && isTimeoutError(autoCompactionSignal.reason));
				const aborted = !timedOut && autoCompactionSignal.aborted;
				if (aborted) {
					return COMPACTION_CHECK_NONE;
				}
				logger.warn("Tier-0 compaction dedupe did not finish", {
					sessionId: this.#session.sessionId,
					reason,
					timedOut,
					error: errorMessage(error),
				});
				return this.#queuedOnlyOutcome(generation, suppressContinuation);
			} finally {
				if (this.#preCompactionAbortController === autoCompactionAbortController) {
					this.#preCompactionAbortController = undefined;
				}
			}
		}

		if (this.isCompacting) return COMPACTION_CHECK_NONE;
		if (autoCompactionSignal.aborted) {
			return isTimeoutError(autoCompactionSignal.reason) && reason !== "idle"
				? this.#queuedOnlyOutcome(generation, suppressContinuation)
				: COMPACTION_CHECK_NONE;
		}
		if (deadline <= performance.now()) {
			return reason === "idle" ? COMPACTION_CHECK_NONE : this.#queuedOnlyOutcome(generation, suppressContinuation);
		}

		// Hoisted so failure paths can roll the preparation's tail elisions
		// back: prepareCompaction applies them to the live branch as a side
		// effect.
		let preparation: CompactionPreparation | undefined;
		let startDispatched = false;

		this.#autoCompactionAbortController = autoCompactionAbortController;
		this.#host.phaseChanged();
		try {
			// Emit start immediately after the controller is installed so isCompacting is
			// already true for any listener and subscribers receive start synchronously before
			// extension hooks can yield or stall.
			await runCompactionStage(this.#session.sessionId, { ...stageBase, stage: "auto_compaction_start" }, () =>
				awaitAutoCompactionStart(this.#session.sessionId, autoCompactionAbortController, deadline, () => {
					startDispatched = true;
					return this.#host.emitSessionEvent(
						{ type: "auto_compaction_start", reason, action },
						{ signal: autoCompactionSignal },
					);
				}),
			);

			const availableModels = this.#session.model ? this.#session.modelRegistry.getAvailable() : [];
			if (!this.#session.model || availableModels.length === 0) {
				await this.#emitEmptyAutoCompactionEnd(autoCompactionAbortController, deadline, action, "skipped");
				return COMPACTION_CHECK_NONE;
			}

			const pathEntries = this.#session.sessionManager.getBranch();

			const prepared = await runCompactionStage(
				this.#session.sessionId,
				{ ...stageBase, stage: "prepare", classifyOutcome: value => (value ? "ok" : "skipped") },
				() =>
					prepareCompaction(pathEntries, toAgentCompactionSettings(compactionSettings), {
						excludedCustomMessageTypes: RESTATED_BLOCK_TYPES,
						nonMessageTokens: this.#host.nonMessageTokens(),
						contextWindow: declaredContextWindow(this.#session.model),
					}),
			);
			preparation = prepared;
			if (!prepared) {
				await this.#emitEmptyAutoCompactionEnd(autoCompactionAbortController, deadline, action, "skipped");
				return this.#recovery.afterNothingToSummarize(reason, generation, suppressContinuation);
			}

			const beforeCompact = await runCompactionStage(
				this.#session.sessionId,
				{ ...stageBase, stage: "before_hook", classifyOutcome: value => (value?.cancel ? "cancelled" : "ok") },
				() =>
					awaitCompactionPreparation(autoCompactionAbortController, deadline, "before hook", () =>
						this.#emitBeforeCompact(prepared, pathEntries, undefined, autoCompactionSignal),
					),
			);
			if (beforeCompact?.cancel) {
				rollbackCompactionTailElisions(this.#session, preparation);
				await this.#emitEmptyAutoCompactionEnd(autoCompactionAbortController, deadline, action, "aborted");
				return COMPACTION_CHECK_NONE;
			}
			const hookCompaction = beforeCompact?.compaction || undefined;
			const compactionPrep = await runCompactionStage(
				this.#session.sessionId,
				{ ...stageBase, stage: "hook_preparation" },
				() =>
					awaitCompactionPreparation(autoCompactionAbortController, deadline, "hook preparation", () =>
						this.#summarizer.prepareCompactionFromHooks(prepared, hookCompaction, autoCompactionSignal),
					),
			);

			let result: CompactionResult;
			let codexCompaction: CodexCompactionContext | undefined;
			if (compactionPrep.kind === "fromHook") {
				result = compactionRecord(compactionPrep, compactionPrep.preserveData);
			} else {
				const context = createCodexCompactionContext({
					trigger: "auto",
					reason: "context_limit",
					phase:
						options.phase ??
						(reason === "threshold" ? "pre_turn" : reason === "idle" ? "standalone_turn" : "mid_turn"),
				});
				codexCompaction = context;
				const compacted = await runCompactionStage(
					this.#session.sessionId,
					{ ...stageBase, stage: "summary" },
					() =>
						awaitCompactionPreparation(autoCompactionAbortController, deadline, "summary", () =>
							this.#summarizer.summarizeForAutoCompaction(
								prepared,
								compactionPrep,
								context,
								availableModels,
								autoCompactionSignal,
							),
						),
				);
				result = compactionRecord(
					compacted,
					mergeLlmCompactionPreserveData(compactionPrep.preserveData, compacted.preserveData),
				);
			}

			if (autoCompactionSignal.aborted) {
				rollbackCompactionTailElisions(this.#session, preparation);
				await this.#emitEmptyAutoCompactionEnd(autoCompactionAbortController, deadline, action, "aborted");
				return COMPACTION_CHECK_NONE;
			}

			const savedCompactionEntry = await applyCompactionCommit(
				this.#session,
				this.#host,
				prepared,
				result,
				hookCompaction !== undefined,
				codexCompaction,
				autoCompactionAbortController,
				deadline,
				stageBase,
			);
			// Evaluated BEFORE emitting auto_compaction_end so the TUI rebuild
			// triggered by that event already reflects any rescue rewrite (elide /
			// image-drop) and the dead-end warning stamped on the compaction entry.
			// Publication won the race. Only an explicit operator abort suppresses
			// retries without turning an interrupted rescue into a permanent dead-end
			// warning; post-commit deadline expiry uses a separate timeout signal so
			// retries still run when compacted context fits and timed-out rescues
			// still report the dead end truthfully.
			let progress = { retryFits: false, hasHeadroom: false, deadEnd: false };
			if (!autoCompactionSignal.aborted) {
				const recoveryDeadline = createPostCommitDeadline(
					autoCompactionSignal,
					deadline,
					"post-compaction recovery",
				);
				try {
					progress = await runCompactionStage(
						this.#session.sessionId,
						{
							...stageBase,
							stage: "post_recovery",
							signal: recoveryDeadline.signal,
							classifyOutcome: value =>
								autoCompactionSignal.aborted
									? "cancelled"
									: value.deadEnd && recoveryDeadline.timedOut()
										? "timeout"
										: "ok",
						},
						() => this.#recovery.autoCompactionProgress(reason, willRetry, recoveryDeadline.signal),
					);
				} finally {
					recoveryDeadline.disarm();
				}
				if (autoCompactionSignal.aborted) {
					progress = { retryFits: false, hasHeadroom: false, deadEnd: false };
				}
			}
			const deadEndWarning = progress.deadEnd ? compactionDeadEndWarning() : undefined;
			if (deadEndWarning && savedCompactionEntry) {
				// Stamp the divider: the compaction bar badges the dead-end and
				// carries the full warning in its ctrl+o detail, so the pause
				// stays explained even after the notice row scrolls away.
				// Use a fresh short grace budget instead of the already-elapsed
				// compaction deadline so a timed-out dead-end rescue still persists
				// the warning to disk unless the operator explicitly aborted.
				savedCompactionEntry.warning = deadEndWarning;
				const warningDeadline = createPostCommitDeadline(
					autoCompactionSignal,
					performance.now() + DEAD_END_WARNING_REWRITE_TIMEOUT_MS,
					"dead-end warning rewrite",
				);
				try {
					warningDeadline.signal.throwIfAborted();
					await this.#session.sessionManager.rewriteEntries([savedCompactionEntry], warningDeadline.signal);
				} catch (error) {
					if (warningDeadline.signal.aborted || isTimeoutError(error)) {
						logger.warn("Skipping dead-end warning rewrite after compaction abort or timeout", {
							sessionId: this.#session.sessionId,
							aborted: autoCompactionSignal.aborted,
							timedOut: warningDeadline.timedOut() || isTimeoutError(error),
							error: errorMessage(error),
						});
					} else {
						throw error;
					}
				} finally {
					warningDeadline.disarm();
				}
			}

			await this.#emitAutoCompactionEnd(autoCompactionAbortController, deadline, {
				type: "auto_compaction_end",
				action,
				result,
				aborted: false,
				willRetry: progress.retryFits,
			});

			const continuationScheduled = this.#recovery.scheduleAfterCompaction(generation, {
				retry: progress.retryFits,
				autoContinue: progress.hasHeadroom && shouldAutoContinue,
				deliverQueued: !suppressContinuation,
			});
			if (deadEndWarning) {
				this.#session.emitNotice("warning", deadEndWarning, "compaction");
			}
			this.#guard.evaluateAfterPass(activeGuard);
			return compactionCheckOutcome(continuationScheduled, progress.deadEnd);
		} catch (error) {
			rollbackCompactionTailElisions(this.#session, preparation);
			if (autoCompactionSignal.aborted && !isTimeoutError(autoCompactionSignal.reason)) {
				if (startDispatched) {
					await this.#emitEmptyAutoCompactionEnd(autoCompactionAbortController, deadline, action, "aborted");
				}
				return COMPACTION_CHECK_NONE;
			}
			// Shadowing the `errorMessage` helper with a local also discarded what it
			// is for: a rejection that is not an `Error` (a string, a provider payload)
			// reported the literal "compaction failed" and stated no cause at all.
			const failure = errorMessage(error);
			if (startDispatched) {
				await this.#emitAutoCompactionEnd(autoCompactionAbortController, deadline, {
					type: "auto_compaction_end",
					action,
					result: undefined,
					aborted: false,
					willRetry: false,
					errorMessage:
						reason === "overflow"
							? `Context overflow recovery failed: ${failure}`
							: reason === "incomplete"
								? `Incomplete response recovery failed: ${failure}`
								: `Auto-compaction failed: ${failure}`,
				});
			}
			if (reason === "idle") {
				return COMPACTION_CHECK_NONE;
			}
			if (autoCompactionSignal.aborted) {
				return this.#queuedOnlyOutcome(generation, suppressContinuation);
			}
			const recoveryDeadline = createPostCommitDeadline(
				autoCompactionSignal,
				deadline,
				"failed compaction recovery",
			);
			try {
				if (recoveryDeadline.signal.aborted) {
					const outcome = this.#queuedOnlyOutcome(generation, suppressContinuation);
					this.#session.emitNotice("warning", compactionDeadEndWarning(), "compaction");
					return outcome;
				}
				return await runCompactionStage(
					this.#session.sessionId,
					{
						...stageBase,
						stage: "failed_recovery",
						signal: recoveryDeadline.signal,
						classifyOutcome: () =>
							autoCompactionSignal.aborted ? "cancelled" : recoveryDeadline.timedOut() ? "timeout" : "ok",
					},
					() =>
						this.#recovery.afterFailedCompaction(reason, willRetry, recoveryDeadline.signal, generation, {
							suppressContinuation,
							shouldAutoContinue,
							payloadGapTokens: this.#summarizer.payloadGapTokens,
						}),
				);
			} finally {
				recoveryDeadline.disarm();
			}
		} finally {
			this.#releaseAutoCompaction(autoCompactionAbortController);
		}
	}

	/** Deliver any queued follow-ups after a failed/timed-out pass and park automatic continuation. */
	#queuedOnlyOutcome(generation: number, suppressContinuation: boolean): CompactionCheckResult {
		const deliverQueued = this.#recovery.scheduleAfterCompaction(generation, {
			retry: false,
			autoContinue: false,
			deliverQueued: !suppressContinuation,
		});
		return compactionCheckOutcome(deliverQueued, true);
	}

	/** Release `isCompacting` for `controller` if it is still the active automatic pass. */
	#releaseAutoCompaction(controller: AbortController): void {
		if (this.#autoCompactionAbortController === controller) {
			this.#autoCompactionAbortController = undefined;
			this.#host.phaseChanged();
		}
	}

	/**
	 * Clear `isCompacting` first, then dispatch `auto_compaction_end` with a bounded post-commit
	 * wait so a stalling `auto_compaction_end` extension hook can never keep `isCompacting` true
	 * or hang session teardown indefinitely.
	 */
	async #emitAutoCompactionEnd(
		controller: AbortController,
		deadline: number,
		event: Extract<AgentSessionEvent, { type: "auto_compaction_end" }>,
	): Promise<void> {
		this.#releaseAutoCompaction(controller);
		this.#drainingAbortControllers.add(controller);
		try {
			const forward = this.#host.forwardCompactionEndToExtensions;
			if (forward) {
				await awaitPostCommitStage(
					this.#session.sessionId,
					controller.signal,
					deadline,
					"auto_compaction_end",
					() => forward(event),
					{ alwaysDispatch: true },
				);
				this.#host.emitCompactionEndToSubscribers?.(event);
			} else {
				await awaitPostCommitStage(
					this.#session.sessionId,
					controller.signal,
					deadline,
					"auto_compaction_end",
					() => this.#host.emitSessionEvent(event),
					{ alwaysDispatch: true },
				);
			}
		} finally {
			this.#drainingAbortControllers.delete(controller);
		}
	}

	/** End an automatic pass that wrote nothing: skipped before it began, or aborted. */
	#emitEmptyAutoCompactionEnd(
		controller: AbortController,
		deadline: number,
		action: CompactionEngineAction,
		outcome: "skipped" | "aborted",
	): Promise<void> {
		return this.#emitAutoCompactionEnd(
			controller,
			deadline,
			outcome === "skipped"
				? {
						type: "auto_compaction_end",
						action,
						result: undefined,
						aborted: false,
						willRetry: false,
						skipped: true,
					}
				: { type: "auto_compaction_end", action, result: undefined, aborted: true, willRetry: false },
		);
	}

	/** Offer a compaction to `session_before_compact` handlers, which may cancel it or supply its summary. */
	async #emitBeforeCompact(
		preparation: CompactionPreparation,
		branchEntries: SessionEntry[],
		customInstructions: string | undefined,
		signal: AbortSignal,
	): Promise<SessionBeforeCompactResult | undefined> {
		if (!this.#session.extensionRunner?.hasHandlers("session_before_compact")) return undefined;
		return (await this.#session.extensionRunner.emit({
			type: "session_before_compact",
			preparation,
			branchEntries,
			customInstructions,
			signal,
		})) as SessionBeforeCompactResult | undefined;
	}

	/**
	 * Whether the auto-compaction guard is currently suppressing automatic compaction passes.
	 * True when an earlier auto-compaction pass left context >= threshold and total context has
	 * not yet grown by at least `keepRecentTokens` above the post-compaction size.
	 */
	isAutoCompactionSuppressed(): boolean {
		return this.#guard.isSuppressed();
	}

	/**
	 * Reset the auto-compaction guard. Called on manual compact, model change, session switch, or
	 * history resets so prior guard state never suppresses an unrelated session or model.
	 */
	resetAutoCompactionGuard(reason?: string): void {
		this.#guard.reset(reason);
	}
}
