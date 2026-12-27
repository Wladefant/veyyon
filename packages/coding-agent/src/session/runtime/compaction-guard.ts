/**
 * Auto-compaction suppression guard and threshold-clamp notice tracking.
 *
 * This is a compaction collaborator of `CompactionRuntime`. It holds the pause state installed
 * when an automatic pass leaves context at or above threshold (until context grows by at least
 * `keepRecentTokens`, the session/model/branch resets, or a single overflow recovery attempt runs)
 * and the per-window threshold-clamp notice memo.
 */
import type { AgentMessage } from "@veyyon/agent-core";
import {
	type CompactionSettings,
	DEFAULT_COMPACTION_SETTINGS,
	formatCompactionThreshold,
	resolveThresholdTokens,
	resolveThresholdWithOrigin,
} from "@veyyon/agent-core/compaction";
import type { Model } from "@veyyon/ai";
import type { SessionManager } from "@veyyon/kernel/session/session-manager";
import { logger } from "@veyyon/utils";
import { resolveModelCompactionSettings } from "../../config/compaction-strategy";
import type { Settings } from "../../config/settings";
import type { ContextUsage } from "../../extensibility/extensions/types";
import type { ContextUsageBreakdown } from "../agent-session-types";
import type { AutoCompactionReason } from "./compaction-recovery";
import type { NonMessageBreakdown } from "./context-accounting";

/** What {@link AutoCompactionGuard} reads from the session's public surface. */
export interface CompactionGuardSession {
	readonly sessionManager: SessionManager;
	readonly settings: Settings;
	readonly model: Model | undefined;
	readonly sessionId: string;
	emitNotice(level: "info" | "warning" | "error", message: string, source?: string): void;
	getContextUsage(options?: { contextWindow?: number }): ContextUsage | undefined;
	getContextBreakdown?(options?: {
		contextWindow?: number;
		pendingMessages?: AgentMessage[];
	}): ContextUsageBreakdown | undefined;
}

/** What {@link AutoCompactionGuard} needs from the session beyond its public surface. */
export interface CompactionGuardHost {
	nonMessageTokens(): number;
	nonMessageBreakdown?(): NonMessageBreakdown;
	estimateStoredContextTokens(): number;
}

export interface AutoCompactionGuardState {
	readonly postCompactionSize: number;
	readonly resumeThreshold: number;
	readonly contextWindow: number;
	readonly modelKey: string;
	readonly sessionId: string | undefined;
	readonly branchLength: number;
	overflowRecoveryAttempted: boolean;
}

export interface AutoCompactionAdmission {
	readonly suppressed: boolean;
	readonly activeGuard: AutoCompactionGuardState | undefined;
}

export class AutoCompactionGuard {
	readonly #session: CompactionGuardSession;
	readonly #host: CompactionGuardHost;
	// Context window we last reported a surprising compaction threshold for — a
	// capped absolute amount, a value still coming from a retired key, or an
	// unparseable value. Warned once per distinct window (re-warns after a model
	// switch to a smaller window), so the operator's configured amount is never
	// silently reinterpreted. See noticeThresholdClamp.
	#clampNoticeWindow: number | undefined = undefined;
	/** Pauses maintenance after a pass leaves context at or above the threshold. */
	#guard: AutoCompactionGuardState | undefined = undefined;

	constructor(session: CompactionGuardSession, host: CompactionGuardHost) {
		this.#session = session;
		this.#host = host;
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
	noticeThresholdClamp(contextWindow: number, compactionSettings: CompactionSettings): void {
		const resolved = resolveThresholdWithOrigin(contextWindow, compactionSettings);
		const surprising = resolved.clamped || resolved.legacyKey !== undefined || resolved.invalidRaw !== undefined;
		if (!surprising) return;
		if (this.#clampNoticeWindow === contextWindow) return;
		this.#clampNoticeWindow = contextWindow;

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
	 * Whether the auto-compaction guard is currently suppressing automatic compaction passes.
	 * True when an earlier auto-compaction pass left context >= threshold and total context has
	 * not yet grown by at least `keepRecentTokens` above the post-compaction size.
	 */
	isSuppressed(): boolean {
		const guard = this.#guard;
		if (!guard) return false;

		if (this.#shouldReset(guard)) {
			this.#guard = undefined;
			return false;
		}

		const currentTokens = this.#estimateCurrentContextTokens(guard.contextWindow);
		if (currentTokens >= guard.resumeThreshold) {
			this.#guard = undefined;
			return false;
		}

		return true;
	}

	/**
	 * Check whether an automatic pass is admitted under the current guard. A provider overflow
	 * spends one recovery attempt per pause before yielding to hooks.
	 */
	checkAdmission(reason: AutoCompactionReason): AutoCompactionAdmission {
		const activeGuard = this.isSuppressed() ? this.#guard : undefined;
		if (!activeGuard) {
			return { suppressed: false, activeGuard: undefined };
		}
		// A provider rejection is stronger evidence than the maintenance estimate.
		// Spend one recovery attempt per pause, before yielding to any hooks.
		if (reason !== "overflow" || activeGuard.overflowRecoveryAttempted) {
			return { suppressed: true, activeGuard };
		}
		activeGuard.overflowRecoveryAttempted = true;
		return { suppressed: false, activeGuard };
	}

	/**
	 * Reset the auto-compaction guard. Called on manual compact, model change, session switch, or
	 * history resets so prior guard state never suppresses an unrelated session or model.
	 */
	reset(reason?: string): void {
		if (this.#guard) {
			logger.debug("Auto-compaction guard reset", {
				reason,
				priorPostSize: this.#guard.postCompactionSize,
			});
			this.#guard = undefined;
		}
	}

	/** Re-evaluate the guard after an automatic pass settles, preserving spent-overflow identity. */
	evaluateAfterPass(previousGuard: AutoCompactionGuardState | undefined): void {
		this.#evaluate(previousGuard !== undefined && this.#guard === previousGuard);
	}

	#shouldReset(guard: AutoCompactionGuardState): boolean {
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

	#formatWarning(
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

	#evaluate(overflowRecoveryAttempted: boolean): void {
		const model = this.#session.model;
		const contextWindow = model?.contextWindow ?? 0;
		if (contextWindow <= 0) return;

		const compactionSettings = resolveModelCompactionSettings(this.#session.settings.getGroup("compaction"), model);
		const thresholdTokens = resolveThresholdTokens(contextWindow, compactionSettings);
		const splits = this.#getContextSplits(contextWindow);

		if (splits.totalTokens < thresholdTokens) {
			this.#guard = undefined;
			return;
		}

		const keepRecentTokens = Math.max(
			1,
			compactionSettings.keepRecentTokens ?? DEFAULT_COMPACTION_SETTINGS.keepRecentTokens ?? 10000,
		);
		const resumeThreshold = splits.totalTokens + keepRecentTokens;
		const branchLength = this.#session.sessionManager.getBranch().length;
		const modelKey = model ? `${model.provider}/${model.id}` : "";

		this.#guard = {
			postCompactionSize: splits.totalTokens,
			resumeThreshold,
			contextWindow,
			modelKey,
			sessionId: this.#session.sessionId,
			branchLength,
			overflowRecoveryAttempted,
		};

		const warning = this.#formatWarning(splits.totalTokens, thresholdTokens, keepRecentTokens, splits);
		this.#session.emitNotice("warning", warning, "compaction");
	}
}
