/**
 * History rewrites: the passes that shrink the recorded conversation in place.
 *
 * This is a session collaborator. It reaches the session log, the live context and the caches keyed
 * on message identity only through {@link HistoryRewritesHost}, and holds no state of its own.
 *
 * - **Stale results** ({@link HistoryRewrites.pruneStale}): every turn, older `read` results a newer
 *   read of the same file superseded, and results their tool flagged useless.
 * - **Overflow** ({@link HistoryRewrites.pruneOverflow}): at the threshold check, the oldest tool
 *   results outside the protected recent window.
 * - **Images** ({@link HistoryRewrites.dropImages}): every image block on the branch.
 * - **Shake** ({@link HistoryRewrites.shake}) and **duplicates**
 *   ({@link HistoryRewrites.dedupeRedundantToolResults}): heavy and repeated content, saved to one
 *   `artifact://` recovery file through {@link HistoryRewrites.offloadAndApply}.
 *
 * The prune, shake and dedup passes skip entries the compaction in effect summarized away and the
 * tools the plan protects. The image pass strips the whole branch, and `offloadAndApply` elides the
 * regions its caller selected. Every pass that changes an entry ends in the same epilogue: the
 * changed entries are persisted, the agent's context is rebuilt from them, and every cache keyed on
 * the old messages is dropped.
 */
import type { AgentMessage } from "@veyyon/agent-core";
import {
	AGGRESSIVE_SHAKE_CONFIG,
	applyShakeRegions,
	collectRedundantToolResultRegions,
	collectShakeRegions,
	estimateTokens,
	type ShakeConfig,
	type ShakeRegion,
} from "@veyyon/agent-core/compaction";
import { resolveCompactionBoundaryIndex } from "@veyyon/agent-core/compaction/entries";
import {
	DEFAULT_PRUNE_CONFIG,
	pruneSupersededToolResults,
	pruneToolOutputs,
	readToolSupersedeKey,
	USELESS_NOTICE,
} from "@veyyon/agent-core/compaction/pruning";
import type { ProtectedToolMatcher } from "@veyyon/agent-core/compaction/tool-protection";
import { countTokens } from "@veyyon/agent-core/tokenizer";
import type { Model } from "@veyyon/ai";
import { getOpenAIResponsesHistoryPayload } from "@veyyon/ai/utils";
import {
	PRUNE_CACHE_WARM_SUFFIX_TOKENS,
	PRUNE_IDLE_FLUSH_MS,
} from "@veyyon/kernel/session/agent-session-compaction-policy";
import type { SessionEntry } from "@veyyon/kernel/session/session-entries";
import type { ShakeMode, ShakeResult } from "@veyyon/kernel/session/shake-types";
import { untilAborted } from "@veyyon/utils";
import type { Settings } from "../../config/settings";
import { stripImagesFromMessage } from "../messages";

/** What a prune pass reports: how many results it blanked and the tokens that freed. */
export interface PruneOutcome {
	prunedCount: number;
	tokensSaved: number;
}

/** What an elision reports, with the artifact the elided content was saved to. */
export interface ElisionOutcome {
	toolResultsDropped: number;
	blocksDropped: number;
	tokensFreed: number;
	artifactId: string | undefined;
}

/** The session log slice a rewrite reads and persists. `SessionManager` satisfies this. */
export interface HistoryRewritesStore {
	getBranch(): SessionEntry[];
	rewriteEntries(updated?: Iterable<SessionEntry>, stagingSignal?: AbortSignal, rollback?: () => void): Promise<void>;
	saveArtifact(content: string, toolType: string): Promise<string | undefined>;
}

/** What {@link HistoryRewrites} needs from the session that holds it. */
export interface HistoryRewritesHost {
	readonly sessionStore: HistoryRewritesStore;
	readonly agent: { replaceMessages(messages: AgentMessage[]): void };
	/** Read at every pass, so a settings change applies to the next one. */
	readonly settings: Pick<Settings, "getGroup">;
	/** Adds the plan the session is working from to a pass's protected tools. */
	withPlanProtection<T extends { protectedTools: ProtectedToolMatcher[] }>(config: T): T;
	model(): Model | undefined;
	/** The first entry the compaction the prompt is built from kept, if one applies to `branch`. */
	keepBoundaryId(branch: readonly SessionEntry[]): string | undefined;
	/** The context rebuilt from the session log, as the agent is primed with it. */
	rebuiltMessages(): AgentMessage[];
	resetAdvisorRuntimes(): void;
	/** Close the provider sessions that cache message identity. */
	closeCodexSessions(): void;
	/**
	 * Stop the context report reading provider usage measured before the rewrite, and re-measure the
	 * prompt snapshot of a run in flight.
	 */
	markHistoryRewritten(): void;
	/** Re-read the todo board from the branch, whose tool results a prune may have blanked. */
	syncTodos(): void;
}

export class HistoryRewrites {
	readonly #host: HistoryRewritesHost;
	/** Do not keep writing recovery artifacts for unchanged results that cannot shrink the context. */
	readonly #unprofitableRecoveryCandidates = new WeakMap<SessionEntry, string>();

	constructor(host: HistoryRewritesHost) {
		this.#host = host;
	}

	/**
	 * Blank the oldest tool results outside the protect-recent window, plus any result its tool
	 * flagged useless. The threshold check runs this before comparing, so a turn this alone brings
	 * back under the trigger never pays for a summarization request.
	 */
	async pruneOverflow(): Promise<PruneOutcome | undefined> {
		const host = this.#host;
		const branchEntries = host.sessionStore.getBranch();
		const keepBoundaryId = host.keepBoundaryId(branchEntries);
		const staged = this.#stageToolResults(branchEntries, keepBoundaryId);
		const result = pruneToolOutputs(
			staged,
			host.withPlanProtection({
				...DEFAULT_PRUNE_CONFIG,
				pruneUseless: host.settings.getGroup("compaction").dropUseless,
				// Cache-stable boundary: never rewrite the warm, already-sent prefix or entries a
				// compaction summarized away. A preserved-thinking model binds each thinking block to
				// the bytes before it, so a rewrite anywhere in the sent region also costs the
				// reasoning chain behind it: the window is held to entries whose suffix is empty.
				keepBoundaryId,
				cacheWarmSuffixTokens: host.model()?.thinking?.prefixBinding === true ? 0 : PRUNE_CACHE_WARM_SUFFIX_TOKENS,
			}),
		);
		if (result.prunedCount === 0) return undefined;
		const committed = await this.#archiveAndCommit(branchEntries, result.prunedEntries, "prune-overflow");
		if (committed.changedCount === 0) return undefined;
		host.syncTodos();
		return { prunedCount: committed.changedCount, tokensSaved: Math.max(0, committed.tokensSaved) };
	}

	/**
	 * Prune older `read` results a newer read of the same file made stale, plus results their tool
	 * flagged useless, as `compaction.supersedeReads` and `compaction.dropUseless` allow. Cheap
	 * enough for every turn: it fires only when the suffix after a candidate is small or the session
	 * has idled past the provider prompt cache.
	 *
	 * The rewrite is persisted like every other: a session file that differs from the live context
	 * makes `/fork`, `/tan` and resume rebuild a divergent prefix and miss the provider cache.
	 */
	async pruneStale(): Promise<PruneOutcome | undefined> {
		const host = this.#host;
		const { supersedeReads, dropUseless } = host.settings.getGroup("compaction");
		if (!supersedeReads && !dropUseless) return undefined;
		const branchEntries = host.sessionStore.getBranch();
		const keepBoundaryId = host.keepBoundaryId(branchEntries);
		const staged = this.#stageToolResults(branchEntries, keepBoundaryId);
		const result = pruneSupersededToolResults(
			staged,
			host.withPlanProtection({
				supersedeKey: supersedeReads ? readToolSupersedeKey : undefined,
				pruneUseless: dropUseless,
				protectedTools: [...DEFAULT_PRUNE_CONFIG.protectedTools],
				// The whole sent region is flushed only once the cache is cold (idle past the 1h TTL).
				keepBoundaryId,
				idleFlushMs: PRUNE_IDLE_FLUSH_MS,
				// As in `pruneOverflow`: a prefix-bound model pays for an in-place rewrite with the
				// thinking blocks recorded after it, which the cache math cannot price, so eligibility
				// is capped instead of the tail.
				...(host.model()?.thinking?.prefixBinding === true ? { cacheWarmSuffixTokens: 0 } : {}),
			}),
		);
		if (result.prunedCount === 0) return undefined;
		const committed = await this.#archiveAndCommit(branchEntries, result.prunedEntries, "prune-stale");
		if (committed.changedCount === 0) return undefined;
		host.syncTodos();
		return { prunedCount: committed.changedCount, tokensSaved: Math.max(0, committed.tokensSaved) };
	}

	/**
	 * Strip image blocks from every message and custom message on the branch. A custom message left
	 * with no content reads `[image removed]`. Returns `{ removed: 0 }` without a rewrite when the
	 * branch holds no image.
	 */
	async dropImages(opts: { signal?: AbortSignal } = {}): Promise<{ removed: number }> {
		opts.signal?.throwIfAborted();
		const branchEntries = this.#host.sessionStore.getBranch();
		let removed = 0;
		const updated: SessionEntry[] = [];
		for (const entry of branchEntries) {
			if (entry.type === "message") {
				const message = this.#stageImageMessage(entry.message);
				if (!message) continue;
				const stripped = stripImagesFromMessage(message);
				if (stripped > 0) {
					removed += stripped;
					updated.push({ ...entry, message });
				}
				continue;
			}
			if (entry.type === "custom_message" && typeof entry.content !== "string") {
				const kept: typeof entry.content = [];
				let dropped = 0;
				for (const part of entry.content) {
					if (part.type === "image") dropped++;
					else kept.push(part);
				}
				if (dropped > 0) {
					if (kept.length === 0) kept.push({ type: "text", text: "[image removed]" });
					removed += dropped;
					updated.push({ ...entry, content: kept });
				}
			}
		}
		if (removed === 0) return { removed: 0 };
		await this.#archiveAndCommit(branchEntries, updated, "drop-images", opts.signal);
		return { removed };
	}

	/** Copy exactly the containers the existing image stripper mutates. */
	#stageImageMessage(message: AgentMessage): AgentMessage | undefined {
		switch (message.role) {
			case "user":
			case "developer":
			case "custom":
			case "hookMessage": {
				if (typeof message.content === "string" || !message.content.some(part => part.type === "image")) {
					return undefined;
				}
				if (
					(message.role === "user" || message.role === "developer") &&
					getOpenAIResponsesHistoryPayload(message.providerPayload, message.providerPayload?.provider ?? "")
				) {
					throw new Error("Cannot remove images: native OpenAI Responses history cannot be rewritten safely");
				}
				return { ...message };
			}
			case "toolResult": {
				const details = message.details as { images?: unknown } | null | undefined;
				const hasDetailImages =
					Array.isArray(details?.images) &&
					details.images.some(
						(part: unknown) => !!part && typeof part === "object" && "type" in part && part.type === "image",
					);
				if (!hasDetailImages && !message.content.some(part => part.type === "image")) return undefined;
				if (hasDetailImages && message.details && typeof message.details === "object") {
					return {
						...message,
						details: Array.isArray(message.details) ? [...message.details] : { ...message.details },
					};
				}
				return { ...message };
			}
			case "fileMention":
				if (!message.files.some(file => file.image)) return undefined;
				return { ...message, files: message.files.map(file => (file.image ? { ...file } : file)) };
			default:
				return undefined;
		}
	}

	/**
	 * Reduce context by dropping heavy content. `images` drops images; `elide` replaces large tool
	 * results, large fenced or XML blocks, and tool results byte-identical to a newer one with
	 * placeholders that link the saved original. Zero counts when nothing is eligible.
	 */
	async shake(mode: ShakeMode, opts: { config?: ShakeConfig; signal?: AbortSignal } = {}): Promise<ShakeResult> {
		opts.signal?.throwIfAborted();
		if (mode === "images") {
			const { removed } = await this.dropImages({ signal: opts.signal });
			return { mode, toolResultsDropped: 0, blocksDropped: 0, imagesDropped: removed, tokensFreed: 0 };
		}
		const host = this.#host;
		const branchEntries = host.sessionStore.getBranch();
		const config = host.withPlanProtection({
			...(opts.config ?? AGGRESSIVE_SHAKE_CONFIG),
			keepBoundaryId: host.keepBoundaryId(branchEntries),
		});
		// The heavy pass takes large results and blocks under the size, recency and savings limits.
		// The redundancy pass takes any earlier result byte-identical to a newer one however recent,
		// since a duplicate holds nothing unique. They overlap only on a whole tool result, which the
		// heavy pass already elides.
		const heavyRegions = collectShakeRegions(branchEntries, config);
		const heavyToolResults = new Set<ShakeRegion["entry"]>();
		for (const region of heavyRegions) if (region.kind === "toolResult") heavyToolResults.add(region.entry);
		const regions = heavyRegions.concat(
			collectRedundantToolResultRegions(branchEntries, config).filter(region => !heavyToolResults.has(region.entry)),
		);
		if (regions.length === 0) return { mode, toolResultsDropped: 0, blocksDropped: 0, tokensFreed: 0 };
		const applied = await this.offloadAndApply(regions, opts.signal);
		return {
			mode,
			toolResultsDropped: applied.toolResultsDropped,
			blocksDropped: applied.blocksDropped,
			tokensFreed: applied.tokensFreed,
			artifactId: applied.artifactId,
		};
	}

	/**
	 * Elide earlier tool results byte-identical to a newer one. Lossless and model-free: the newest
	 * copy stays live and every elided copy is recoverable from the artifact, so any compaction
	 * strategy may run it. Zero counts when nothing is redundant.
	 */
	async dedupeRedundantToolResults(signal?: AbortSignal): Promise<{
		toolResultsDropped: number;
		tokensFreed: number;
		artifactId?: string;
	}> {
		signal?.throwIfAborted();
		const host = this.#host;
		const branchEntries = host.sessionStore.getBranch();
		const config = host.withPlanProtection({
			...AGGRESSIVE_SHAKE_CONFIG,
			keepBoundaryId: host.keepBoundaryId(branchEntries),
		});
		const regions = collectRedundantToolResultRegions(branchEntries, config);
		if (regions.length === 0) return { toolResultsDropped: 0, tokensFreed: 0 };
		const applied = await this.offloadAndApply(regions, signal);
		return {
			toolResultsDropped: applied.toolResultsDropped,
			tokensFreed: applied.tokensFreed,
			artifactId: applied.artifactId,
		};
	}

	/**
	 * Save `regions` to one recovery artifact, splice their placeholders in place, and commit the
	 * rewrite. `regions` is non-empty.
	 */
	async offloadAndApply(regions: ShakeRegion[], signal?: AbortSignal): Promise<ElisionOutcome> {
		signal?.throwIfAborted();
		// A shake region was selected against this branch. An async artifact write must not
		// let a newer tool result be elided using a recovery file containing older bytes.
		const branch = this.#host.sessionStore.getBranch();
		const branchEntries = new Set(branch);
		const selected = new Map<SessionEntry, string>();
		for (const region of regions) {
			if (!branchEntries.has(region.entry)) {
				throw new Error("Cannot elide history: selected entry is no longer on the branch");
			}
			selected.set(region.entry, JSON.stringify(region.entry));
		}
		const leaf = branch.at(-1);
		const artifactId = await this.#saveArtifact(regions, signal);
		signal?.throwIfAborted();
		// Never mutate or persist elided messages without an addressable copy of
		// their exact originals. Keeping the bytes in context is preferable to an
		// apparently successful reduction that cannot be recovered after restart.
		if (!artifactId) {
			throw new Error("Cannot elide session history: recovery artifact was not saved");
		}
		const currentBranch = this.#host.sessionStore.getBranch();
		const currentEntries = new Set(currentBranch);
		if (
			currentBranch.at(-1) !== leaf ||
			[...selected].some(([entry, original]) => !currentEntries.has(entry) || JSON.stringify(entry) !== original)
		) {
			throw new Error("History changed while saving shake artifact; retry the rewrite");
		}
		let toolResultsDropped = 0;
		let blocksDropped = 0;
		let originalTokens = 0;
		let replacementTokens = 0;
		const items = regions.map((region, index) => {
			if (region.kind === "toolResult") toolResultsDropped++;
			else blocksDropped++;
			originalTokens += region.tokens;
			const replacement = shakeElidePlaceholder(region, index, artifactId);
			if (replacement.length > 0) replacementTokens += countTokens(replacement);
			return { region, replacement };
		});
		// A rejected transcript write must not strand live placeholders whose originals remain on disk.
		// Revert only our unchanged publication; a concurrent edit belongs to its other writer.
		const originals = [...selected.keys()].map(entry => ({ entry, before: structuredClone(entry) }));
		applyShakeRegions(items);
		const applied = new Map(originals.map(({ entry }) => [entry, JSON.stringify(entry)]));
		const rollback = (): void => {
			for (const { entry, before } of originals) {
				if (JSON.stringify(entry) === applied.get(entry)) Object.assign(entry, before);
			}
		};
		try {
			const updated = regions.map(region => region.entry);
			if (signal) {
				await this.#host.sessionStore.rewriteEntries(updated, signal, rollback);
			} else {
				await this.#host.sessionStore.rewriteEntries(updated);
			}
		} catch (error) {
			rollback();
			throw error;
		}
		this.#refreshContext();
		return {
			toolResultsDropped,
			blocksDropped,
			tokensFreed: Math.max(0, originalTokens - replacementTokens),
			artifactId,
		};
	}

	/**
	 * Pruning mutates message containers, so run its selector on copies. Leave the cold prefix
	 * untouched: even reading a cooled entry's message would rehydrate historical payloads.
	 */
	#stageToolResults(branch: SessionEntry[], keepBoundaryId: string | undefined): SessionEntry[] {
		const first = resolveCompactionBoundaryIndex(branch, keepBoundaryId);
		return branch.map((entry, index) =>
			index >= first && entry.type === "message" && entry.message.role === "toolResult"
				? { ...entry, message: { ...entry.message } }
				: entry,
		);
	}

	/**
	 * Save the selected original entries before publishing staged replacements. A concurrent append
	 * or rewrite invalidates the selection; a rejected file rewrite restores the live originals.
	 * The archive is intentionally retained after a failed publish, since it is valid evidence.
	 */
	async #archiveAndCommit(
		branch: SessionEntry[],
		updated: SessionEntry[],
		operation: string,
		signal?: AbortSignal,
	): Promise<{ changedCount: number; tokensSaved: number }> {
		signal?.throwIfAborted();
		const byId = new Map(branch.map(entry => [entry.id, entry]));
		const changes = updated
			.map(replacement => {
				const original = byId.get(replacement.id);
				if (!original || original === replacement) throw new Error("History rewrite requires staged replacements");
				return {
					original,
					replacement,
					previous: { ...original },
					serialized: JSON.stringify(original),
					appliedSerialized: "",
				};
			})
			.filter(
				change =>
					operation === "drop-images" ||
					this.#unprofitableRecoveryCandidates.get(change.original) !== change.serialized,
			);
		// This memo is a pruning cost decision, not an image-removal permission.
		// An unchanged image-bearing result must still be archived and stripped.
		if (changes.length === 0) return { changedCount: 0, tokensSaved: 0 };
		const archive = JSON.stringify({
			version: 1,
			operation,
			branchLeafId: branch.at(-1)?.id ?? null,
			entries: changes.map(change => change.original),
		});
		let artifactId: string | undefined;
		try {
			artifactId = await untilAborted(signal, () => this.#host.sessionStore.saveArtifact(archive, operation));
		} catch (error) {
			signal?.throwIfAborted();
			throw error;
		}
		signal?.throwIfAborted();
		if (!artifactId) throw new Error("Cannot rewrite history: recovery artifact was not saved");
		const currentBranch = this.#host.sessionStore.getBranch();
		const currentEntries = new Set(currentBranch);
		if (
			currentBranch.at(-1) !== branch.at(-1) ||
			changes.some(
				change => !currentEntries.has(change.original) || JSON.stringify(change.original) !== change.serialized,
			)
		) {
			throw new Error("History changed while preserving original entries; retry the rewrite");
		}
		let tokensSaved = 0;
		const committed = changes.filter(({ original, replacement, serialized }) => {
			const notice =
				replacement.type === "message" && replacement.message.role === "toolResult"
					? replacement.message.content[0]
					: undefined;
			const useless = operation !== "drop-images" && notice?.type === "text" && notice.text === USELESS_NOTICE;
			const reference = `\n[recover: artifact://${artifactId} (entry ${original.id})]`;
			this.#appendRecoveryReference(original, replacement, reference);
			if (operation !== "drop-images" && original.type === "message" && replacement.type === "message") {
				const savings = estimateTokens(original.message) - estimateTokens(replacement.message);
				// A useless result has no correctness reason to grow the prompt. Price its complete
				// referenced replacement, not just the notice used by the upstream selector.
				if (useless && savings <= 0) {
					this.#unprofitableRecoveryCandidates.set(original, serialized);
					return false;
				}
				tokensSaved += savings;
			}
			return true;
		});
		if (committed.length === 0) return { changedCount: 0, tokensSaved: 0 };
		for (const change of committed) {
			const { original, replacement } = change;
			Object.assign(original, replacement);
			change.appliedSerialized = JSON.stringify(original);
		}
		const rollback = (): void => {
			for (const { original, previous, replacement, appliedSerialized } of committed) {
				// Never roll back a record another owner changed during persistence.
				if (JSON.stringify(original) !== appliedSerialized) continue;
				if (
					original.type === "message" &&
					replacement.type === "message" &&
					original.message === replacement.message
				) {
					Object.assign(original, previous);
				}
				if (
					original.type === "custom_message" &&
					replacement.type === "custom_message" &&
					original.content === replacement.content
				) {
					Object.assign(original, previous);
				}
			}
		};
		try {
			const entries = committed.map(change => change.original);
			if (signal) {
				await this.#host.sessionStore.rewriteEntries(entries, signal, rollback);
			} else {
				await this.#host.sessionStore.rewriteEntries(entries);
			}
		} catch (error) {
			rollback();
			throw error;
		}
		this.#refreshContext();
		return { changedCount: committed.length, tokensSaved };
	}

	#appendRecoveryReference(original: SessionEntry, replacement: SessionEntry, reference: string): void {
		if (replacement.type === "custom_message") {
			replacement.content =
				typeof replacement.content === "string"
					? replacement.content + reference
					: [...replacement.content, { type: "text", text: reference }];
			return;
		}
		if (replacement.type !== "message") return;
		const message = replacement.message;
		switch (message.role) {
			case "toolResult":
				message.content = [...message.content, { type: "text", text: reference }];
				return;
			case "user":
			case "developer":
			case "custom":
			case "hookMessage": {
				const content =
					typeof message.content === "string"
						? message.content + reference
						: [...message.content, { type: "text" as const, text: reference }];
				// These roles share this content shape; the cast mirrors stripImagesFromMessage.
				(message as { content: typeof content }).content = content;
				return;
			}
			case "fileMention": {
				if (original.type !== "message" || original.message.role !== "fileMention") return;
				for (let index = 0; index < message.files.length; index++) {
					if (original.message.files[index]?.image) {
						message.files[index].content += reference;
					}
				}
				return;
			}
			default:
				return;
		}
	}

	/** Rebuild cached context and provider sessions only after the transcript commit succeeds. */
	#refreshContext(): void {
		const host = this.#host;
		host.agent.replaceMessages(host.rebuiltMessages());
		host.resetAdvisorRuntimes();
		host.closeCodexSessions();
		host.markHistoryRewritten();
	}

	/**
	 * Concatenate the regions' original contents into one session artifact, readable as
	 * `artifact://<id>`. `undefined` when the session is not persisted or the write fails; the
	 * callers must refuse to replace the originals when no artifact id is returned.
	 */
	async #saveArtifact(regions: ShakeRegion[], signal?: AbortSignal): Promise<string | undefined> {
		signal?.throwIfAborted();
		const parts: string[] = [];
		for (let i = 0; i < regions.length; i++) {
			const region = regions[i];
			parts.push(`### region ${i + 1} (${region.label}, ~${region.tokens} tok)`, "", region.originalText, "");
		}
		try {
			return await untilAborted(signal, () => this.#host.sessionStore.saveArtifact(parts.join("\n"), "shake"));
		} catch (error) {
			if (signal?.aborted) {
				signal.throwIfAborted();
				throw error;
			}
			return undefined;
		}
	}
}

/**
 * The marker that replaces one region's content. A truncation region is the middle of a text whose
 * head and tail survive, so its marker states the text continues; every other region's content is
 * replaced entirely.
 */
function shakeElidePlaceholder(region: ShakeRegion, index: number, artifactId: string | undefined): string {
	const truncated = region.kind === "block" && region.truncation === true;
	const verb = truncated ? "truncated" : "shaken";
	const marker = artifactId
		? `[${verb} ~${region.tokens} tokens; recover: artifact://${artifactId} (region ${index + 1})]`
		: `[${verb} ~${region.tokens} tokens]`;
	return truncated ? `\n${marker}\n` : marker;
}
