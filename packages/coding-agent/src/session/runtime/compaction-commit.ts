/**
 * Journal commit, tail-elision persistence/rollback, and server-side compaction porting for
 * `CompactionRuntime`.
 *
 * This is a compaction collaborator. It owns the publication boundary that archives elided tail
 * bulk, writes the compaction entry, cools compacted history, prunes discovered tools, resets
 * Codex provider state, dispatches `session_compact`, and ports unreadable remote compactions.
 */
import { type Agent, type AgentMessage, resolveTelemetry, type ThinkingLevel } from "@veyyon/agent-core";
import {
	assertValidCompactionResult,
	CompactionCancelledError,
	type CompactionPreparation,
	type CompactionResult,
	DEFAULT_RESERVE_TOKENS,
	type RemoteCompactionPreserveData,
	renderTailElisionArtifact,
	renderTailElisionMarker,
	rollbackTailElisions,
	stripRemoteCompactionPreserveData,
	summarizeRemoteCompactionWindow,
} from "@veyyon/agent-core/compaction";
import type { CodexCompactionContext, Model, ProviderSessionState, ServiceTier, ToolResultMessage } from "@veyyon/ai";
import { resetOpenAICodexHistoryAfterCompaction } from "@veyyon/ai/providers/openai-codex/session-state";
import type { SessionContext } from "@veyyon/kernel/session/session-context";
import type { CompactionEntry, SessionEntry } from "@veyyon/kernel/session/session-entries";
import type { SessionManager } from "@veyyon/kernel/session/session-manager";
import type { SideCompleteImpl } from "@veyyon/kernel/session/side-complete";
import { errorMessage, isTimeoutError, logger } from "@veyyon/utils";
import type { CompactionEngineAction } from "../../config/compaction-strategy";
import type { Settings } from "../../config/settings";
import type { ExtensionRunner } from "../../extensibility/extensions";
import type { AgentSessionEvent } from "../agent-session-types";
import {
	awaitAutoCompactionStart,
	awaitCompactionPreparation,
	awaitPostCommitStage,
	type CompactionStageBase,
	runCompactionStage,
	withCompactionDeadlineAbort,
} from "./compaction-stages";

export type PortRemoteCompactionOutcome = "ported" | "aborted" | "timeout" | "skipped";

/** The fields a compaction entry records, taken from a hook's or a summarizer's result. */
export function compactionRecord(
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

/** What compaction commit and remote-port routines read from the session's public surface. */
export interface CompactionCommitSession {
	readonly agent: Agent;
	readonly sessionManager: SessionManager;
	readonly settings: Settings;
	readonly thinkingLevel: ThinkingLevel | undefined;
	readonly sessionId: string;
	readonly extensionRunner: ExtensionRunner | undefined;
	readonly sideComplete: SideCompleteImpl;
	obfuscateProviderText(text: string): string;
	buildDisplaySessionContext(): SessionContext;
	pruneDiscoveredToolsAfterCompaction?(messages: readonly AgentMessage[]): Promise<void>;
}

/** What compaction commit and remote-port routines need beyond the session's public surface. */
export interface CompactionCommitHost {
	emitSessionEvent(event: AgentSessionEvent, options?: { signal?: AbortSignal }): Promise<void>;
	providerSessionState(): Map<string, ProviderSessionState>;
	effectiveServiceTier(model: Model): ServiceTier | undefined;
	baseSystemPrompt(): string[];
	afterHistoryCompacted(): void;
	rebasePendingContextSnapshotAfterHistoryRewrite(): void;
	closeCodexProviderSessionsForHistoryRewrite(): void;
}

/**
 * Prune search-activated tools after history compaction that were not called in retained messages.
 * Swallows errors so a pruning failure does not fail the compaction that already committed.
 */
async function pruneDiscoveredTools(
	session: Pick<CompactionCommitSession, "pruneDiscoveredToolsAfterCompaction">,
	messages: readonly AgentMessage[],
): Promise<void> {
	try {
		await session.pruneDiscoveredToolsAfterCompaction?.(messages);
	} catch (error) {
		logger.warn("Pruning discovered tools after compaction failed", { error: errorMessage(error) });
	}
}

/**
 * Restore the originals a failed compaction elided from the kept tail.
 * `prepareCompaction` swaps them for pointerless markers as a side effect
 * of preparing, and until {@link persistCompactionTailElisions} runs the
 * preparation holds the only copy of the bytes — so every failure path
 * between the two must put them back, or the branch keeps a dead marker
 * (`prunedAt` blocks re-elision, the next summarizer sees marker text)
 * and the next rewriteEntries persists it over the last copy of the
 * output.
 */
export function rollbackCompactionTailElisions(
	session: Pick<CompactionCommitSession, "sessionManager">,
	preparation: CompactionPreparation | undefined,
): void {
	const elisions = preparation?.tailElisions;
	if (!elisions || elisions.length === 0) return;
	rollbackTailElisions(session.sessionManager.getBranch(), elisions);
}

/**
 * Persist a compaction's tail elisions. `prepareCompaction` replaces
 * over-budget tool-result bulk in the kept tail with markers on the live
 * branch; this offloads the originals to one recovery artifact, points the
 * markers at it, and rewrites the session file so the bounded tail — not
 * the pre-elision bulk — is what a resume rebuilds. If saving the recovery
 * copy fails, compaction must abort before it records a successful boundary.
 */
export async function persistCompactionTailElisions(
	session: Pick<CompactionCommitSession, "sessionManager" | "sessionId">,
	preparation: CompactionPreparation,
	controller: AbortController,
	deadline: number,
	stageBase: CompactionStageBase,
): Promise<void> {
	const elisions = preparation.tailElisions ?? [];
	if (elisions.length === 0) return;
	let artifactId: string | undefined;
	try {
		artifactId = await runCompactionStage(session.sessionId, { ...stageBase, stage: "tail_archive" }, () =>
			awaitCompactionPreparation(controller, deadline, "tail archive", () =>
				session.sessionManager.saveArtifact(renderTailElisionArtifact(elisions), "compaction-tail"),
			),
		);
	} catch (error) {
		controller.signal.throwIfAborted();
		logger.warn("Failed to persist compaction tail elision artifact", {
			sessionId: session.sessionId,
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
		const entry = session.sessionManager.getEntry(elision.entryId);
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
	await runCompactionStage(session.sessionId, { ...stageBase, stage: "journal_rewrite" }, () =>
		withCompactionDeadlineAbort(controller, deadline, "journal rewrite", () =>
			session.sessionManager.rewriteEntries(updated, controller.signal, () =>
				rollbackCompactionTailElisions(session, preparation),
			),
		),
	);
}

/**
 * Record a compaction and rebuild everything that read the history it replaced.
 *
 * Returns the written entry, which `session_compact` handlers receive and a dead-end warning is
 * stamped on. It is looked up by the id the append returned: a server-side compaction records an
 * empty summary, so matching on summary text found the session's first such entry instead.
 */
export async function applyCompactionCommit(
	session: CompactionCommitSession,
	host: CompactionCommitHost,
	preparation: CompactionPreparation,
	result: CompactionResult,
	fromExtension: boolean,
	codexCompaction: CodexCompactionContext | undefined,
	controller: AbortController,
	deadline: number,
	stageBase: CompactionStageBase,
): Promise<CompactionEntry | undefined> {
	assertValidCompactionResult(preparation, result);
	// Archive-before-boundary: a missing tail artifact must not leave a newly
	// committed compaction entry in session history. The caller can restore
	// the original tail and report an unsuccessful compaction instead.
	await persistCompactionTailElisions(session, preparation, controller, deadline, stageBase);
	return await runCompactionStage(session.sessionId, { ...stageBase, stage: "journal_commit" }, async () => {
		const entryId = session.sessionManager.appendCompaction(
			result.summary,
			result.shortSummary,
			result.firstKeptEntryId,
			result.tokensBefore,
			result.details,
			fromExtension,
			result.preserveData,
		);
		session.agent.compactionExperiment?.noteLegacyCompaction();
		session.sessionManager.coolCompactedHistory();
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		await awaitPostCommitStage(session.sessionId, controller.signal, deadline, "discovered tool pruning", () =>
			pruneDiscoveredTools(session, session.agent.state.messages),
		);
		host.afterHistoryCompacted();
		host.rebasePendingContextSnapshotAfterHistoryRewrite();
		if (codexCompaction) {
			resetOpenAICodexHistoryAfterCompaction({
				providerSessionState: host.providerSessionState(),
				sessionId: session.sessionId,
				compaction: codexCompaction,
			});
		} else {
			host.closeCodexProviderSessionsForHistoryRewrite();
		}

		const entry = session.sessionManager.getEntry(entryId);
		const savedCompactionEntry = entry?.type === "compaction" ? entry : undefined;
		if (session.extensionRunner && savedCompactionEntry) {
			await awaitPostCommitStage(
				session.sessionId,
				controller.signal,
				deadline,
				"session_compact hook",
				async () => {
					await session.extensionRunner?.emit({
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

/**
 * Execute a provider-switch port of a server-side compaction window: ask the provider that minted
 * `entry` for a readable summary, commit it to the session journal, and emit lifecycle events.
 */
export async function executeRemoteCompactionPort(
	session: CompactionCommitSession,
	host: CompactionCommitHost,
	params: {
		readonly entry: CompactionEntry;
		readonly source: Model;
		readonly apiKey: string;
		readonly remote: RemoteCompactionPreserveData;
		readonly activeProvider: string;
		readonly action: CompactionEngineAction;
		readonly reserveTokens: number | undefined;
		readonly controller: AbortController;
		readonly deadline: number;
		readonly emitAutoCompactionEnd: (
			event: Extract<AgentSessionEvent, { type: "auto_compaction_end" }>,
		) => Promise<void>;
	},
): Promise<PortRemoteCompactionOutcome> {
	const {
		entry,
		source,
		apiKey,
		remote,
		activeProvider,
		action,
		reserveTokens,
		controller,
		deadline,
		emitAutoCompactionEnd,
	} = params;
	const stageBase: CompactionStageBase = {
		mode: "remote_port",
		reason: "provider_switch",
		signal: controller.signal,
	};
	let startDispatched = false;
	try {
		await runCompactionStage(session.sessionId, { ...stageBase, stage: "auto_compaction_start" }, () =>
			awaitAutoCompactionStart(session.sessionId, controller, deadline, () => {
				startDispatched = true;
				return host.emitSessionEvent(
					{ type: "auto_compaction_start", reason: "provider_switch", action },
					{ signal: controller.signal },
				);
			}),
		);
		const summary = await runCompactionStage(session.sessionId, { ...stageBase, stage: "remote_port" }, () =>
			awaitCompactionPreparation(controller, deadline, "remote compaction port", () =>
				summarizeRemoteCompactionWindow(
					entry,
					source,
					reserveTokens ?? DEFAULT_RESERVE_TOKENS,
					apiKey,
					controller.signal,
					{
						sessionSystemPrompt: host.baseSystemPrompt(),
						metadata: session.agent.metadataForProvider(source.provider),
						initiatorOverride: "agent",
						telemetry: resolveTelemetry(session.agent.telemetry, session.sessionId),
						thinkingLevel: session.thinkingLevel,
						sessionId: session.sessionId,
						obfuscateProviderText: text => session.obfuscateProviderText(text),
						completeImpl: session.sideComplete,
						serviceTier: host.effectiveServiceTier(source),
					},
				),
			),
		);
		if (controller.signal.aborted) throw new CompactionCancelledError();
		const preserveData = stripRemoteCompactionPreserveData(entry.preserveData);
		await runCompactionStage(session.sessionId, { ...stageBase, stage: "journal_commit" }, async () => {
			session.sessionManager.appendCompaction(
				summary,
				undefined,
				entry.firstKeptEntryId,
				entry.tokensBefore,
				entry.details,
				false,
				preserveData,
			);
			session.sessionManager.coolCompactedHistory();
			session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
			await awaitPostCommitStage(session.sessionId, controller.signal, deadline, "discovered tool pruning", () =>
				pruneDiscoveredTools(session, session.agent.state.messages),
			);
			host.afterHistoryCompacted();
			host.rebasePendingContextSnapshotAfterHistoryRewrite();
		});
		await emitAutoCompactionEnd({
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
		const timedOut = isTimeoutError(error) || (controller.signal.aborted && isTimeoutError(controller.signal.reason));
		const aborted = !timedOut && (controller.signal.aborted || error instanceof CompactionCancelledError);
		logger.warn("Porting a server-side compaction to the active provider failed", {
			sessionId: session.sessionId,
			compactionId: entry.id,
			mintedBy: `${remote.provider}/${remote.model}`,
			activeProvider,
			aborted,
			timedOut,
			error: errorMessage(error),
		});
		if (startDispatched) {
			await emitAutoCompactionEnd({
				type: "auto_compaction_end",
				action,
				result: undefined,
				aborted,
				willRetry: false,
				errorMessage: aborted
					? undefined
					: `Could not summarize the ${remote.provider} compaction for ${activeProvider}: ${errorMessage(error)}`,
			});
		}
		if (aborted) return "aborted";
		if (timedOut) return "timeout";
		return "skipped";
	}
}
