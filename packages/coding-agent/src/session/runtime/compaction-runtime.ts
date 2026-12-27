/**
 * The compaction engine of a session: manual `/compact`, the automatic pass that the threshold,
 * overflow, incomplete and idle triggers run, the port of a server-side compaction another provider
 * minted, and the record a pass writes.
 *
 * This is a session collaborator. It holds the abort controllers `isCompacting` reads and the
 * threshold notice already announced, and reaches the session through {@link CompactionSession} and
 * {@link CompactionHost}. The summary request is `CompactionSummarizer`'s and what follows a pass
 * (the bar, the dead-end rescue tiers, the next turn) is `CompactionRecovery`'s. The checks that
 * trigger a pass, before a prompt, between provider calls and after a turn, are `TurnContextCheck`'s.
 */
import { type AgentMessage, resolveTelemetry } from "@veyyon/agent-core";
import {
	assertValidCompactionResult,
	CompactionCancelledError,
	type CompactionPreparation,
	type CompactionResult,
	type CompactionSettings,
	DEFAULT_COMPACTION_SETTINGS,
	DEFAULT_RESERVE_TOKENS,
	endsAtCompaction,
	formatCompactionThreshold,
	getRemoteCompactionPreserveData,
	prepareCompaction,
	remoteCompactionReplayableBy,
	renderTailElisionArtifact,
	renderTailElisionMarker,
	resolveThresholdTokens,
	resolveThresholdWithOrigin,
	rollbackTailElisions,
	stripRemoteCompactionPreserveData,
	summarizeRemoteCompactionWindow,
} from "@veyyon/agent-core/compaction";
import type { CodexCompactionContext, ToolResultMessage } from "@veyyon/ai";
import { resetOpenAICodexHistoryAfterCompaction } from "@veyyon/ai/providers/openai-codex/session-state";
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
import type { CompactionEntry, SessionEntry } from "@veyyon/kernel/session/session-entries";
import { errorMessage, isAbortError, isTimeoutError, logger, raceWithTimeout } from "@veyyon/utils";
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
	type AutoCompactionReason,
	CompactionRecovery,
	type CompactionRecoveryHost,
	type CompactionRecoverySession,
	compactionCheckOutcome,
} from "./compaction-recovery";
import {
	CompactionSummarizer,
	type CompactionSummarizerHost,
	type CompactionSummarizerSession,
} from "./compaction-summarizer";
import type { NonMessageBreakdown } from "./context-accounting";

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
	dedupeRedundantToolResults(): Promise<{ toolResultsDropped: number; tokensFreed: number; artifactId?: string }>;
	buildDisplaySessionContext(): SessionContext;
	abort(options?: { goalReason?: GoalAbortReason; reason?: string; preserveCompaction?: boolean }): Promise<void>;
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
	emitSessionEvent(event: AgentSessionEvent): Promise<void>;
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

const COMPACTION_PREPARATION_TIMEOUT_MS = 8 * 60_000;
/** Short fresh grace budget for persisting a dead-end warning stamp after a timed-out rescue. */
const DEAD_END_WARNING_REWRITE_TIMEOUT_MS = 10_000;

type CompactionMode = "manual" | "auto" | "remote_port";
type CompactionStageOutcome = "ok" | "cancelled" | "timeout" | "error" | "skipped";
export type PortRemoteCompactionOutcome = "ported" | "aborted" | "timeout" | "skipped";

interface CompactionStageMeta<T> {
	readonly mode: CompactionMode;
	readonly reason: string;
	readonly stage: string;
	readonly signal?: AbortSignal;
	readonly classifyOutcome?: (value: T) => CompactionStageOutcome;
}

interface AutoCompactionGuardState {
	readonly postCompactionSize: number;
	readonly resumeThreshold: number;
	readonly contextWindow: number;
	readonly modelKey: string;
	readonly sessionId: string | undefined;
	readonly branchLength: number;
	overflowRecoveryAttempted: boolean;
}

export class CompactionRuntime {
	readonly #session: CompactionSession;
	readonly #host: CompactionHost;
	/** The manual `/compact` in flight; `isCompacting` reads it. */
	#compactionAbortController: AbortController | undefined = undefined;
	/** The automatic pass in flight, including a provider-switch port. */
	#autoCompactionAbortController: AbortController | undefined = undefined;

	// Context window we last reported a surprising compaction threshold for — a
	// capped absolute amount, a value still coming from a retired key, or an
	// unparseable value. Warned once per distinct window (re-warns after a model
	// switch to a smaller window), so the operator's configured amount is never
	// silently reinterpreted. See #noticeCompactionThresholdClamp.
	#compactionClampNoticeWindow: number | undefined = undefined;
	/** Pauses maintenance after a pass leaves context at or above the threshold. */
	#autoCompactionGuard: AutoCompactionGuardState | undefined = undefined;
	readonly #summarizer: CompactionSummarizer;
	readonly #recovery: CompactionRecovery;

	constructor(session: CompactionSession, host: CompactionHost) {
		this.#session = session;
		this.#host = host;
		this.#summarizer = new CompactionSummarizer(session, host);
		this.#recovery = new CompactionRecovery(session, host);
	}

	/** Whether a manual or automatic compaction is running. */
	get isCompacting(): boolean {
		return this.#autoCompactionAbortController !== undefined || this.#compactionAbortController !== undefined;
	}

	/** Cancel the manual and the automatic compaction in flight. */
	abort(): void {
		this.#compactionAbortController?.abort();
		this.#autoCompactionAbortController?.abort();
	}

	/** Cancel only the automatic compaction in flight, leaving a starting manual one running. */
	abortAutomatic(): void {
		this.#autoCompactionAbortController?.abort();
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
			await this.#runStage(
				{
					...stageBase,
					stage: "abort_drain",
					classifyOutcome: () => (compactionAbortController.signal.aborted ? "cancelled" : "ok"),
				},
				() => this.#session.abort({ goalReason: "internal", preserveCompaction: true }),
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
			const prepared = await this.#runStage(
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

			const beforeCompact = await this.#runStage(
				{ ...stageBase, stage: "before_hook", classifyOutcome: value => (value?.cancel ? "cancelled" : "ok") },
				() =>
					this.#awaitPreparation(compactionAbortController, deadline, "before hook", () =>
						this.#emitBeforeCompact(prepared, pathEntries, customInstructions, compactionAbortController.signal),
					),
			);
			if (beforeCompact?.cancel) {
				throw new CompactionCancelledError();
			}
			const hookCompaction = beforeCompact?.compaction || undefined;
			const compactionPrep = await this.#runStage({ ...stageBase, stage: "hook_preparation" }, () =>
				this.#awaitPreparation(compactionAbortController, deadline, "hook preparation", () =>
					this.#summarizer.prepareCompactionFromHooks(prepared, hookCompaction, compactionAbortController.signal),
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
				const result = await this.#runStage({ ...stageBase, stage: "summary" }, () =>
					this.#awaitPreparation(compactionAbortController, deadline, "summary", () =>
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

			await this.#applyCompaction(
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
			this.#rollbackCompactionTailElisions(preparation);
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
		if (!model || this.isCompacting) return "skipped";
		const entry = getLatestCompactionEntry(this.#session.sessionManager.getBranch());
		const remote = entry ? getRemoteCompactionPreserveData(entry.preserveData) : undefined;
		if (!entry || !remote || remoteCompactionReplayableBy(entry.preserveData, model.provider)) return "skipped";
		const source = this.#session.modelRegistry.find(remote.provider, remote.model);
		const apiKey = source ? await this.#session.modelRegistry.getApiKey(source, this.#session.sessionId) : undefined;
		if (!source || !apiKey) {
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
		const stageBase = { mode: "remote_port" as const, reason: "provider_switch", signal: controller.signal };
		this.#autoCompactionAbortController = controller;
		this.#host.phaseChanged();
		try {
			await this.#host.emitSessionEvent({ type: "auto_compaction_start", reason: "provider_switch", action });
			const summary = await this.#runStage({ ...stageBase, stage: "remote_port" }, () =>
				this.#awaitPreparation(controller, deadline, "remote compaction port", () =>
					summarizeRemoteCompactionWindow(
						entry,
						source,
						compactionSettings.reserveTokens ?? DEFAULT_RESERVE_TOKENS,
						apiKey,
						controller.signal,
						{
							sessionSystemPrompt: this.#host.baseSystemPrompt(),
							metadata: this.#session.agent.metadataForProvider(source.provider),
							initiatorOverride: "agent",
							telemetry: resolveTelemetry(this.#session.agent.telemetry, this.#session.sessionId),
							thinkingLevel: this.#session.thinkingLevel,
							sessionId: this.#session.sessionId,
							obfuscateProviderText: text => this.#session.obfuscateProviderText(text),
							completeImpl: this.#session.sideComplete,
							serviceTier: this.#host.effectiveServiceTier(source),
						},
					),
				),
			);
			if (controller.signal.aborted) throw new CompactionCancelledError();
			const preserveData = stripRemoteCompactionPreserveData(entry.preserveData);
			await this.#runStage({ ...stageBase, stage: "journal_commit" }, async () => {
				this.#session.sessionManager.appendCompaction(
					summary,
					undefined,
					entry.firstKeptEntryId,
					entry.tokensBefore,
					entry.details,
					false,
					preserveData,
				);
				this.#session.sessionManager.coolCompactedHistory();
				this.#session.agent.replaceMessages(this.#session.buildDisplaySessionContext().messages);
				await this.#awaitPostCommit(controller.signal, deadline, "discovered tool pruning", () =>
					this.#pruneDiscoveredTools(this.#session.agent.state.messages),
				);
				this.#host.afterHistoryCompacted();
				this.#host.rebasePendingContextSnapshotAfterHistoryRewrite();
			});
			await this.#host.emitSessionEvent({
				type: "auto_compaction_end",
				action,
				result: {
					summary,
					firstKeptEntryId: entry.firstKeptEntryId,
					tokensBefore: entry.tokensBefore,
					details: entry.details,
					preserveData,
				},
				aborted: false,
				willRetry: false,
			});
			return "ported";
		} catch (error) {
			const timedOut =
				isTimeoutError(error) || (controller.signal.aborted && isTimeoutError(controller.signal.reason));
			const aborted = !timedOut && (controller.signal.aborted || error instanceof CompactionCancelledError);
			logger.warn("Porting a server-side compaction to the active provider failed", {
				sessionId: this.#session.sessionId,
				compactionId: entry.id,
				mintedBy: `${remote.provider}/${remote.model}`,
				activeProvider: model.provider,
				aborted,
				timedOut,
				error: errorMessage(error),
			});
			await this.#host.emitSessionEvent({
				type: "auto_compaction_end",
				action,
				result: undefined,
				aborted,
				willRetry: false,
				errorMessage: aborted
					? undefined
					: `Could not summarize the ${remote.provider} compaction for ${model.provider}: ${errorMessage(error)}`,
			});
			if (aborted) return "aborted";
			if (timedOut) return "timeout";
			return "skipped";
		} finally {
			if (this.#autoCompactionAbortController === controller) {
				this.#autoCompactionAbortController = undefined;
				this.#host.phaseChanged();
			}
		}
	}

	/**
	 * Report anything surprising about the resolved compaction threshold, once per
	 * distinct context window (so a switch to a smaller-window model re-warns).
	 *
	 * Three surprises are worth an operator's attention, and all three used to be
	 * invisible: an absolute amount capped for this model's window, a value still
	 * coming from one of the two retired keys rather than `compaction.threshold`,
	 * and a value that parsed as nothing and therefore fell back to auto.
	 */
	noticeCompactionThresholdClamp(contextWindow: number, compactionSettings: CompactionSettings): void {
		const resolved = resolveThresholdWithOrigin(contextWindow, compactionSettings);
		const surprising = resolved.clamped || resolved.legacyKey !== undefined || resolved.invalidRaw !== undefined;
		if (!surprising) return;
		if (this.#compactionClampNoticeWindow === contextWindow) return;
		this.#compactionClampNoticeWindow = contextWindow;

		if (resolved.invalidRaw !== undefined) {
			const setting =
				compactionSettings.modelThreshold === undefined ? "compaction.threshold" : "compaction.thresholdByModel";
			const hint =
				compactionSettings.modelThreshold === undefined
					? "Set a valid value in /settings -> Model -> Auto-Compaction Threshold."
					: "Set a valid value for this model in config.yml.";
			this.#session.emitNotice(
				"warning",
				`${setting} is set to "${resolved.invalidRaw}", which is not auto, a percent (85%), or a token amount (170000); compacting at ${formatCompactionThreshold(resolved, contextWindow)} instead. ${hint}`,
				"compaction",
			);
			return;
		}

		if (resolved.origin === "tokens" && resolved.clamped) {
			// Informational, not a warning: the amount is a legal model-independent
			// choice, and this model simply cannot reach it. Telling the operator to
			// "lower the amount" would be advice against a setting that is doing
			// exactly what its picker promises on every larger model.
			this.#session.emitNotice(
				"info",
				`The compaction threshold (${resolved.configured} tokens) is more than a ${contextWindow}-token model can reach, so this session compacts at ${formatCompactionThreshold(resolved, contextWindow)}. A model with a larger window uses the full amount.`,
				"compaction",
			);
			return;
		}

		if (resolved.legacyKey !== undefined) {
			this.#session.emitNotice(
				"info",
				`Compaction is triggering at ${formatCompactionThreshold(resolved, contextWindow)}, taken from the retired compaction.${resolved.legacyKey} setting. Re-pick it in /settings -> Model -> Auto-Compaction Threshold to move it to compaction.threshold.`,
				"compaction",
			);
		}
	}

	/**
	 * Persist a compaction's tail elisions. `prepareCompaction` replaces
	 * over-budget tool-result bulk in the kept tail with markers on the live
	 * branch; this offloads the originals to one recovery artifact, points the
	 * markers at it, and rewrites the session file so the bounded tail — not
	 * the pre-elision bulk — is what a resume rebuilds. If saving the recovery
	 * copy fails, compaction must abort before it records a successful boundary.
	 */
	async #persistCompactionTailElisions(
		preparation: CompactionPreparation,
		controller: AbortController,
		deadline: number,
		stageBase: { readonly mode: CompactionMode; readonly reason: string; readonly signal: AbortSignal },
	): Promise<void> {
		const elisions = preparation.tailElisions ?? [];
		if (elisions.length === 0) return;
		let artifactId: string | undefined;
		try {
			artifactId = await this.#runStage({ ...stageBase, stage: "tail_archive" }, () =>
				this.#awaitPreparation(controller, deadline, "tail archive", () =>
					this.#session.sessionManager.saveArtifact(renderTailElisionArtifact(elisions), "compaction-tail"),
				),
			);
		} catch (error) {
			controller.signal.throwIfAborted();
			logger.warn("Failed to persist compaction tail elision artifact", {
				sessionId: this.#session.sessionId,
				error: errorMessage(error),
				elisionCount: elisions.length,
			});
			artifactId = undefined;
		}
		// `prepareCompaction` has already replaced the live tail. Without a saved
		// artifact, persisting those markers would irreversibly discard the originals.
		// The caller catches this error and rolls all tail elisions back.
		if (!artifactId) {
			throw new Error("Cannot complete compaction: recovery artifact for the kept tail was not saved");
		}
		const updated: SessionEntry[] = [];
		for (const elision of elisions) {
			// `prepareCompaction` already replaced this entry's message, so it is
			// updated whether or not the pointer below lands.
			const entry = this.#session.sessionManager.getEntry(elision.entryId);
			if (!entry) continue;
			updated.push(entry);
			if (!artifactId || entry.type !== "message" || entry.message !== elision.message) continue;
			// A NEW message object, never an in-place content patch:
			// estimateTokens caches by message identity, so mutating the
			// marker would leave every later estimate at the pre-pointer
			// size (same replace-not-mutate rule the elision producer
			// follows).
			const pointed: ToolResultMessage = {
				...elision.message,
				content: [{ type: "text", text: renderTailElisionMarker(elision.toolName, elision.tokens, artifactId) }],
			};
			entry.message = pointed;
			elision.message = pointed;
		}
		// A timeout may stop staging, but racing the writer would let rollback
		// and the next turn run while it still owns the journal lock.
		await this.#runStage({ ...stageBase, stage: "journal_rewrite" }, () =>
			this.#withDeadlineAbort(controller, deadline, "journal rewrite", () =>
				this.#session.sessionManager.rewriteEntries(updated, controller.signal, () =>
					this.#rollbackCompactionTailElisions(preparation),
				),
			),
		);
	}

	/**
	 * Restore the originals a failed compaction elided from the kept tail.
	 * `prepareCompaction` swaps them for pointerless markers as a side effect
	 * of preparing, and until `#persistCompactionTailElisions` runs the
	 * preparation holds the only copy of the bytes — so every failure path
	 * between the two must put them back, or the branch keeps a dead marker
	 * (`prunedAt` blocks re-elision, the next summarizer sees marker text)
	 * and the next rewriteEntries persists it over the last copy of the
	 * output.
	 */
	#rollbackCompactionTailElisions(preparation: CompactionPreparation | undefined): void {
		const elisions = preparation?.tailElisions;
		if (!elisions || elisions.length === 0) return;
		rollbackTailElisions(this.#session.sessionManager.getBranch(), elisions);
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
		const activeGuard = this.isAutoCompactionSuppressed() ? this.#autoCompactionGuard : undefined;
		if (activeGuard) {
			// A provider rejection is stronger evidence than the maintenance estimate.
			// Spend one recovery attempt per pause, before yielding to any hooks.
			if (reason !== "overflow" || activeGuard.overflowRecoveryAttempted) {
				const action = resolveCompactionEngineAction(compactionSettings.strategy);
				await this.#emitEmptyAutoCompactionEnd(action, "skipped");
				return compactionCheckOutcome(false, reason === "overflow");
			}
			activeGuard.overflowRecoveryAttempted = true;
		}
		const generation = this.#host.promptGeneration();
		this.#summarizer.forgetPayloadGap();
		const suppressContinuation = options.suppressContinuation === true;
		const shouldAutoContinue =
			!suppressContinuation && options.autoContinue !== false && compactionSettings.autoContinue !== false;
		// Tier-0 lossless pass, ahead of every strategy. Before an LLM compaction
		// ever touches history under pressure, drop
		// tool-results that are byte-identical to a newer copy (a re-read of an
		// unchanged file, a re-run of the same command). This is recall-preserving
		// (the newest copy stays live; elided copies recover via the offload
		// artifact) and LLM-free, so it costs nothing to run first and shrinks
		// whatever the strategy dispatch below has to process. Skipped for `idle`,
		// which runs its own scheduling and is not a pressure trigger. When the
		// dedup alone brings a `threshold` trigger back under the bar, the whole
		// compaction is unnecessary — return early and keep the un-compacted
		// (merely deduped) history. `overflow`/`incomplete` are recovery paths the
		// caller needs fully resolved, so they always fall through to the body.
		if (reason !== "idle") {
			const deduped = await this.#session.dedupeRedundantToolResults();
			if (deduped.toolResultsDropped > 0) {
				if (this.#host.promptGeneration() !== generation) return COMPACTION_CHECK_NONE;
				if (reason === "threshold" && !this.#recovery.thresholdStillTrips(compactionSettings)) {
					return COMPACTION_CHECK_NONE;
				}
			}
		}
		const action = resolveCompactionEngineAction(compactionSettings.strategy);
		// Abort any older auto-compaction before installing this run's controller.
		this.#autoCompactionAbortController?.abort();
		const autoCompactionAbortController = new AbortController();
		this.#autoCompactionAbortController = autoCompactionAbortController;
		this.#host.phaseChanged();
		const autoCompactionSignal = autoCompactionAbortController.signal;
		const deadline = performance.now() + COMPACTION_PREPARATION_TIMEOUT_MS;
		const stageBase = { mode: "auto" as const, reason, signal: autoCompactionSignal };

		// Hoisted so failure paths can roll the preparation's tail elisions
		// back: prepareCompaction applies them to the live branch as a side
		// effect.
		let preparation: CompactionPreparation | undefined;

		try {
			// Emit start after the controller is installed so isCompacting is already true
			// for any listener and for input routed during this emit's event-loop yield.
			// A message typed as the compaction loader appears must land in the compaction
			// queue, not the core steering queue.
			await this.#host.emitSessionEvent({ type: "auto_compaction_start", reason, action });

			const availableModels = this.#session.model ? this.#session.modelRegistry.getAvailable() : [];
			if (!this.#session.model || availableModels.length === 0) {
				await this.#emitEmptyAutoCompactionEnd(action, "skipped");
				return COMPACTION_CHECK_NONE;
			}

			const pathEntries = this.#session.sessionManager.getBranch();

			const prepared = await this.#runStage(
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
				await this.#emitEmptyAutoCompactionEnd(action, "skipped");
				return this.#recovery.afterNothingToSummarize(reason, generation, suppressContinuation);
			}

			const beforeCompact = await this.#runStage(
				{ ...stageBase, stage: "before_hook", classifyOutcome: value => (value?.cancel ? "cancelled" : "ok") },
				() =>
					this.#awaitPreparation(autoCompactionAbortController, deadline, "before hook", () =>
						this.#emitBeforeCompact(prepared, pathEntries, undefined, autoCompactionSignal),
					),
			);
			if (beforeCompact?.cancel) {
				this.#rollbackCompactionTailElisions(preparation);
				await this.#emitEmptyAutoCompactionEnd(action, "aborted");
				return COMPACTION_CHECK_NONE;
			}
			const hookCompaction = beforeCompact?.compaction || undefined;
			const compactionPrep = await this.#runStage({ ...stageBase, stage: "hook_preparation" }, () =>
				this.#awaitPreparation(autoCompactionAbortController, deadline, "hook preparation", () =>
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
				const compacted = await this.#runStage({ ...stageBase, stage: "summary" }, () =>
					this.#awaitPreparation(autoCompactionAbortController, deadline, "summary", () =>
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
				this.#rollbackCompactionTailElisions(preparation);
				await this.#emitEmptyAutoCompactionEnd(action, "aborted");
				return COMPACTION_CHECK_NONE;
			}

			const savedCompactionEntry = await this.#applyCompaction(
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
				const recoveryDeadline = this.#createPostCommitDeadline(
					autoCompactionSignal,
					deadline,
					"post-compaction recovery",
				);
				try {
					progress = await this.#runStage(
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
				const warningDeadline = this.#createPostCommitDeadline(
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

			await this.#host.emitSessionEvent({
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
			this.#evaluateAutoCompactionGuard(activeGuard !== undefined && this.#autoCompactionGuard === activeGuard);
			return compactionCheckOutcome(continuationScheduled, progress.deadEnd);
		} catch (error) {
			this.#rollbackCompactionTailElisions(preparation);
			if (autoCompactionSignal.aborted && !isTimeoutError(autoCompactionSignal.reason)) {
				await this.#emitEmptyAutoCompactionEnd(action, "aborted");
				return COMPACTION_CHECK_NONE;
			}
			// Shadowing the `errorMessage` helper with a local also discarded what it
			// is for: a rejection that is not an `Error` (a string, a provider payload)
			// reported the literal "compaction failed" and stated no cause at all.
			const failure = errorMessage(error);
			await this.#host.emitSessionEvent({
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
			if (reason === "idle") {
				return COMPACTION_CHECK_NONE;
			}
			if (autoCompactionSignal.aborted) {
				const deliverQueued = this.#recovery.scheduleAfterCompaction(generation, {
					retry: false,
					autoContinue: false,
					deliverQueued: !suppressContinuation,
				});
				return compactionCheckOutcome(deliverQueued, true);
			}
			const recoveryDeadline = this.#createPostCommitDeadline(
				autoCompactionSignal,
				deadline,
				"failed compaction recovery",
			);
			try {
				if (recoveryDeadline.signal.aborted) {
					const deliverQueued = this.#recovery.scheduleAfterCompaction(generation, {
						retry: false,
						autoContinue: false,
						deliverQueued: !suppressContinuation,
					});
					this.#session.emitNotice("warning", compactionDeadEndWarning(), "compaction");
					return compactionCheckOutcome(deliverQueued, true);
				}
				return await this.#runStage(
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
			if (this.#autoCompactionAbortController === autoCompactionAbortController) {
				this.#autoCompactionAbortController = undefined;
				this.#host.phaseChanged();
			}
		}
	}

	#stageOutcome(error: unknown, signal?: AbortSignal): CompactionStageOutcome {
		if (isTimeoutError(error) || (signal?.aborted && isTimeoutError(signal.reason))) {
			return "timeout";
		}
		if (error instanceof CompactionCancelledError || isAbortError(error) || signal?.aborted) {
			return "cancelled";
		}
		return "error";
	}

	async #runStage<T>(meta: CompactionStageMeta<T>, run: () => T | Promise<T>): Promise<T> {
		const sessionId = this.#session.sessionId;
		const startedAt = performance.now();
		logger.info("Compaction stage started", {
			sessionId,
			mode: meta.mode,
			reason: meta.reason,
			stage: meta.stage,
		});
		try {
			const result = await run();
			logger.info("Compaction stage finished", {
				sessionId,
				mode: meta.mode,
				reason: meta.reason,
				stage: meta.stage,
				outcome: meta.classifyOutcome ? meta.classifyOutcome(result) : "ok",
				elapsedMs: Math.round(performance.now() - startedAt),
			});
			return result;
		} catch (error) {
			logger.info("Compaction stage finished", {
				sessionId,
				mode: meta.mode,
				reason: meta.reason,
				stage: meta.stage,
				outcome: this.#stageOutcome(error, meta.signal),
				elapsedMs: Math.round(performance.now() - startedAt),
				error: errorMessage(error),
			});
			throw error;
		}
	}

	#armDeadlineTimer(controller: AbortController, deadline: number, stage: string): () => void {
		const expire = () => controller.abort(new DOMException(`Compaction timed out during ${stage}`, "TimeoutError"));
		const remaining = deadline - performance.now();
		if (remaining <= 0) {
			expire();
			return () => {};
		}
		const timer = setTimeout(expire, remaining);
		return () => clearTimeout(timer);
	}

	async #withDeadlineAbort<T>(
		controller: AbortController,
		deadline: number,
		stage: string,
		run: () => Promise<T>,
	): Promise<T> {
		const disarm = this.#armDeadlineTimer(controller, deadline, stage);
		try {
			controller.signal.throwIfAborted();
			return await run();
		} finally {
			disarm();
		}
	}

	#createPostCommitDeadline(
		operatorSignal: AbortSignal,
		deadline: number,
		stage: string,
	): { readonly signal: AbortSignal; readonly timedOut: () => boolean; readonly disarm: () => void } {
		const timeoutController = new AbortController();
		const disarm = this.#armDeadlineTimer(timeoutController, deadline, stage);
		const signal = AbortSignal.any([operatorSignal, timeoutController.signal]);
		return {
			signal,
			timedOut: () => !operatorSignal.aborted && timeoutController.signal.aborted,
			disarm,
		};
	}

	/**
	 * Bound post-commit hooks/cleanup so a stall cannot pin `isCompacting` after publication.
	 *
	 * Takes only the operator abort `AbortSignal` so post-commit deadline expiry can never abort
	 * the compaction controller. When `alwaysDispatch` is set (for `session_compact`), `run` is
	 * always invoked for every committed compaction, bounding only how long compaction awaits it.
	 */
	async #awaitPostCommit(
		operatorSignal: AbortSignal,
		deadline: number,
		stage: string,
		run: () => Promise<void>,
		options: { readonly alwaysDispatch?: boolean } = {},
	): Promise<void> {
		const alwaysDispatch = options.alwaysDispatch === true;
		const remaining = deadline - performance.now();
		if (!alwaysDispatch) {
			if (operatorSignal.aborted) {
				logger.warn(`Skipping post-commit compaction ${stage}: compaction was aborted`, {
					sessionId: this.#session.sessionId,
				});
				return;
			}
			if (remaining <= 0) {
				logger.warn(`Skipping post-commit compaction ${stage}: compaction deadline elapsed`, {
					sessionId: this.#session.sessionId,
				});
				return;
			}
		}

		let waitEnded = false;
		let pending: Promise<void>;
		try {
			pending = Promise.resolve(run());
		} catch (error) {
			pending = Promise.reject(error);
		}
		// Always observe late rejections so abandoning the await on abort/timeout never leaks an
		// UnhandledPromiseRejection if the background hook/cleanup rejects afterwards.
		void pending.catch(error => {
			if (!waitEnded) return;
			logger.warn(`Post-commit compaction ${stage} failed after compaction released wait`, {
				sessionId: this.#session.sessionId,
				error: errorMessage(error),
			});
		});

		if (operatorSignal.aborted) {
			waitEnded = true;
			logger.warn(`Dispatched post-commit compaction ${stage} without waiting: compaction was aborted`, {
				sessionId: this.#session.sessionId,
			});
			return;
		}
		if (remaining <= 0) {
			waitEnded = true;
			logger.warn(`Dispatched post-commit compaction ${stage} without waiting: compaction deadline elapsed`, {
				sessionId: this.#session.sessionId,
			});
			return;
		}

		const makeTimeoutError = () => new DOMException(`Compaction timed out during ${stage}`, "TimeoutError");
		try {
			await raceWithTimeout(pending, remaining, makeTimeoutError, { signal: operatorSignal });
		} catch (error) {
			logger.warn(`Post-commit compaction ${stage} did not finish`, {
				sessionId: this.#session.sessionId,
				aborted: operatorSignal.aborted,
				timedOut: isTimeoutError(error),
				error: errorMessage(error),
			});
		} finally {
			waitEnded = true;
		}
	}

	/** Race preparation only. Do not release compaction state while a journal write is active. */
	async #awaitPreparation<T>(
		controller: AbortController,
		deadline: number,
		stage: string,
		run: () => Promise<T>,
	): Promise<T> {
		const { signal } = controller;
		signal.throwIfAborted();
		const makeTimeoutError = () => new DOMException(`Compaction timed out during ${stage}`, "TimeoutError");
		const remaining = deadline - performance.now();
		if (remaining <= 0) {
			controller.abort(makeTimeoutError());
			signal.throwIfAborted();
		}
		const pending = Promise.resolve().then(() => {
			signal.throwIfAborted();
			return run();
		});
		return raceWithTimeout(pending, remaining, makeTimeoutError, {
			signal,
			onTimeout: async () => controller.abort(makeTimeoutError()),
		});
	}

	/** End an automatic pass that wrote nothing: skipped before it began, or aborted. */
	#emitEmptyAutoCompactionEnd(action: CompactionEngineAction, outcome: "skipped" | "aborted"): Promise<void> {
		return this.#host.emitSessionEvent(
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
	 * Record a compaction and rebuild everything that read the history it replaced.
	 *
	 * Returns the written entry, which `session_compact` handlers receive and a dead-end warning is
	 * stamped on. It is looked up by the id the append returned: a server-side compaction records an
	 * empty summary, so matching on summary text found the session's first such entry instead.
	 */
	async #applyCompaction(
		preparation: CompactionPreparation,
		result: CompactionResult,
		fromExtension: boolean,
		codexCompaction: CodexCompactionContext | undefined,
		controller: AbortController,
		deadline: number,
		stageBase: { readonly mode: CompactionMode; readonly reason: string; readonly signal: AbortSignal },
	): Promise<CompactionEntry | undefined> {
		assertValidCompactionResult(preparation, result);
		// Archive-before-boundary: a missing tail artifact must not leave a newly
		// committed compaction entry in session history. The caller can restore
		// the original tail and report an unsuccessful compaction instead.
		await this.#persistCompactionTailElisions(preparation, controller, deadline, stageBase);
		return await this.#runStage({ ...stageBase, stage: "journal_commit" }, async () => {
			const entryId = this.#session.sessionManager.appendCompaction(
				result.summary,
				result.shortSummary,
				result.firstKeptEntryId,
				result.tokensBefore,
				result.details,
				fromExtension,
				result.preserveData,
			);
			this.#session.agent.compactionExperiment?.noteLegacyCompaction();
			this.#session.sessionManager.coolCompactedHistory();
			this.#session.agent.replaceMessages(this.#session.buildDisplaySessionContext().messages);
			await this.#awaitPostCommit(controller.signal, deadline, "discovered tool pruning", () =>
				this.#pruneDiscoveredTools(this.#session.agent.state.messages),
			);
			this.#host.afterHistoryCompacted();
			this.#host.rebasePendingContextSnapshotAfterHistoryRewrite();
			if (codexCompaction) {
				this.#resetCodexProviderAfterCompaction(codexCompaction);
			} else {
				this.#host.closeCodexProviderSessionsForHistoryRewrite();
			}

			const entry = this.#session.sessionManager.getEntry(entryId);
			const savedCompactionEntry = entry?.type === "compaction" ? entry : undefined;
			if (this.#session.extensionRunner && savedCompactionEntry) {
				await this.#awaitPostCommit(
					controller.signal,
					deadline,
					"session_compact hook",
					async () => {
						await this.#session.extensionRunner?.emit({
							type: "session_compact",
							compactionEntry: savedCompactionEntry,
							fromExtension,
						});
					},
					{ alwaysDispatch: true },
				);
			}
			return savedCompactionEntry;
		});
	}

	#resetCodexProviderAfterCompaction(compaction: CodexCompactionContext): void {
		resetOpenAICodexHistoryAfterCompaction({
			providerSessionState: this.#host.providerSessionState(),
			sessionId: this.#session.sessionId,
			compaction,
		});
	}

	/**
	 * Prune search-activated tools after history compaction that were not called in retained messages.
	 * Swallows errors so a pruning failure does not fail the compaction that already committed.
	 */
	async #pruneDiscoveredTools(messages: readonly AgentMessage[]): Promise<void> {
		try {
			await this.#session.pruneDiscoveredToolsAfterCompaction?.(messages);
		} catch (error) {
			logger.warn("Pruning discovered tools after compaction failed", { error: errorMessage(error) });
		}
	}

	/**
	 * Whether the auto-compaction guard is currently suppressing automatic compaction passes.
	 * True when an earlier auto-compaction pass left context >= threshold and total context has
	 * not yet grown by at least `keepRecentTokens` above the post-compaction size.
	 */
	isAutoCompactionSuppressed(): boolean {
		const guard = this.#autoCompactionGuard;
		if (!guard) return false;

		if (this.#shouldResetAutoCompactionGuard(guard)) {
			this.#autoCompactionGuard = undefined;
			return false;
		}

		const currentTokens = this.#estimateCurrentContextTokens(guard.contextWindow);
		if (currentTokens >= guard.resumeThreshold) {
			this.#autoCompactionGuard = undefined;
			return false;
		}

		return true;
	}

	/**
	 * Reset the auto-compaction guard. Called on manual compact, model change, session switch, or
	 * history resets so prior guard state never suppresses an unrelated session or model.
	 */
	resetAutoCompactionGuard(reason?: string): void {
		if (this.#autoCompactionGuard) {
			logger.debug("Auto-compaction guard reset", {
				reason,
				priorPostSize: this.#autoCompactionGuard.postCompactionSize,
			});
			this.#autoCompactionGuard = undefined;
		}
	}

	#shouldResetAutoCompactionGuard(guard: AutoCompactionGuardState): boolean {
		const currentSessionId = this.#session.sessionId;
		if (currentSessionId && guard.sessionId && currentSessionId !== guard.sessionId) {
			return true;
		}
		const model = this.#session.model;
		const currentModelKey = model ? `${model.provider}/${model.id}` : "";
		if (currentModelKey !== guard.modelKey) {
			return true;
		}
		const currentWindow = model?.contextWindow ?? 0;
		if (currentWindow !== guard.contextWindow) {
			return true;
		}
		const branchLength = this.#session.sessionManager.getBranch().length;
		if (branchLength < guard.branchLength) {
			return true;
		}
		return false;
	}

	#estimateCurrentContextTokens(contextWindow: number): number {
		const breakdown = this.#session.getContextBreakdown?.({ contextWindow });
		if (breakdown) {
			return breakdown.usedTokens;
		}
		const usage = this.#session.getContextUsage?.({ contextWindow });
		if (usage && usage.tokens > 0) {
			return usage.tokens;
		}
		const nonMessage = this.#host.nonMessageTokens?.() ?? 0;
		const stored = this.#host.estimateStoredContextTokens?.() ?? 0;
		return nonMessage + stored;
	}

	#getContextSplits(contextWindow: number): {
		totalTokens: number;
		systemPromptTokens: number;
		toolDefinitionsTokens: number;
		historyTokens: number;
	} {
		const breakdown = this.#session.getContextBreakdown?.({ contextWindow });
		if (breakdown) {
			const systemPromptTokens =
				breakdown.systemPromptTokens + (breakdown.systemContextTokens ?? 0) + (breakdown.skillsTokens ?? 0);
			const toolDefinitionsTokens = breakdown.systemToolsTokens;
			const historyTokens = breakdown.messagesTokens;
			const totalTokens = breakdown.usedTokens;
			return { totalTokens, systemPromptTokens, toolDefinitionsTokens, historyTokens };
		}
		const nonMessage = this.#host.nonMessageTokens?.() ?? 0;
		const stored = this.#host.estimateStoredContextTokens?.() ?? 0;
		const usage = this.#session.getContextUsage?.({ contextWindow });
		const totalTokens = usage?.tokens ?? nonMessage + stored;
		const nonMsg = this.#host.nonMessageBreakdown?.();
		const systemPromptTokens = nonMsg
			? nonMsg.systemPromptTokens + nonMsg.systemContextTokens + nonMsg.skillsTokens
			: Math.floor(nonMessage / 2);
		const toolDefinitionsTokens = nonMsg ? nonMsg.toolsTokens : Math.max(0, nonMessage - systemPromptTokens);
		const historyTokens = Math.max(0, totalTokens - nonMessage);
		return { totalTokens, systemPromptTokens, toolDefinitionsTokens, historyTokens };
	}

	#formatAutoCompactionGuardWarning(
		totalTokens: number,
		thresholdTokens: number,
		keepRecentTokens: number,
		splits: { systemPromptTokens: number; toolDefinitionsTokens: number; historyTokens: number },
	): string {
		const dominant =
			splits.systemPromptTokens >= splits.toolDefinitionsTokens && splits.systemPromptTokens >= splits.historyTokens
				? "system prompt"
				: splits.toolDefinitionsTokens >= splits.historyTokens
					? "tool definitions"
					: "history";
		return (
			`Automatic compaction is paused: context size after compaction (${totalTokens.toLocaleString()} tokens) ` +
			`remains at or above the compaction threshold (${thresholdTokens.toLocaleString()} tokens) with largest split ${dominant}. ` +
			`Context split: system prompt ~${splits.systemPromptTokens.toLocaleString()} tokens, ` +
			`tool definitions ~${splits.toolDefinitionsTokens.toLocaleString()} tokens, ` +
			`history ~${splits.historyTokens.toLocaleString()} tokens. ` +
			`Routine auto-compaction will resume after context grows by ${keepRecentTokens.toLocaleString()} tokens.`
		);
	}

	#evaluateAutoCompactionGuard(overflowRecoveryAttempted: boolean): void {
		const model = this.#session.model;
		const contextWindow = model?.contextWindow ?? 0;
		if (contextWindow <= 0) return;

		const compactionSettings = resolveModelCompactionSettings(this.#session.settings.getGroup("compaction"), model);
		const thresholdTokens = resolveThresholdTokens(contextWindow, compactionSettings);
		const splits = this.#getContextSplits(contextWindow);

		if (splits.totalTokens < thresholdTokens) {
			this.#autoCompactionGuard = undefined;
			return;
		}

		const keepRecentTokens = Math.max(
			1,
			compactionSettings.keepRecentTokens ?? DEFAULT_COMPACTION_SETTINGS.keepRecentTokens ?? 10000,
		);
		const resumeThreshold = splits.totalTokens + keepRecentTokens;
		const branchLength = this.#session.sessionManager.getBranch().length;
		const modelKey = model ? `${model.provider}/${model.id}` : "";

		this.#autoCompactionGuard = {
			postCompactionSize: splits.totalTokens,
			resumeThreshold,
			contextWindow,
			modelKey,
			sessionId: this.#session.sessionId,
			branchLength,
			overflowRecoveryAttempted,
		};

		const warning = this.#formatAutoCompactionGuardWarning(
			splits.totalTokens,
			thresholdTokens,
			keepRecentTokens,
			splits,
		);
		this.#session.emitNotice("warning", warning, "compaction");
	}
}
