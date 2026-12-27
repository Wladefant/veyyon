/**
 * Journal ledger for failed assistant turns awaiting retry recovery.
 *
 * This is a retry collaborator of `RetryRuntime`. It records each failed turn before a retry
 * attempt runs (retracting an interrupted socket-reset draft in both display and journal when
 * requested) and stamps `retryRecovery` metadata onto the superseded branch entries once a retry
 * lands.
 */
import type { AssistantMessage, AssistantRetryRecovery } from "@veyyon/ai";
import * as AIError from "@veyyon/ai/error";
import type { SessionEntry } from "@veyyon/kernel/session/session-entries";
import type { SessionManager } from "@veyyon/kernel/session/session-manager";
import type { RecoveredRetryError } from "../../extensibility/shared-events";
import { isSameAssistantMessage } from "../agent-session-message-shapes";
import type { PendingRecoveredRetryError } from "../agent-session-types";
import { retryRecoveryKind, retryRecoveryNote } from "../failed-turn";
import { sameMessageContent, sessionMessagePersistenceKey } from "../turn-persistence";

/** What {@link RetryRecoveryLedger} reads from the session's public surface. */
export interface RetryRecoveryLedgerSession {
	readonly sessionManager: SessionManager;
}

/** What {@link RetryRecoveryLedger} needs beyond the session's public surface. */
export interface RetryRecoveryLedgerHost {
	promptGeneration(): number;
	abortIsDeliberate(message: AssistantMessage): boolean;
	tryRetractRetryDraft(persistenceKey: string): boolean;
	persistLifecycleErrorMessage(message: AssistantMessage): Promise<void>;
}

export class RetryRecoveryLedger {
	readonly #session: RetryRecoveryLedgerSession;
	readonly #host: RetryRecoveryLedgerHost;
	#pending: PendingRecoveredRetryError[] = [];

	constructor(session: RetryRecoveryLedgerSession, host: RetryRecoveryLedgerHost) {
		this.#session = session;
		this.#host = host;
	}

	/** Drop all pending recovered-error records once a retry cycle ends or resets. */
	clear(): void {
		this.#pending = [];
	}

	/**
	 * Persist `message` as a lifecycle error, retract its interrupted draft when `draftGeneration`
	 * is set, and queue the branch entry so {@link markRecovered} can annotate it if retry succeeds.
	 */
	async recordPending(
		message: AssistantMessage,
		id: number,
		attempt: number,
		options: { switchedCredential: boolean; switchedModel: boolean; delayMs: number },
		draftGeneration: number | undefined,
	): Promise<boolean> {
		await this.#host.persistLifecycleErrorMessage(message);
		const persistenceKey = sessionMessagePersistenceKey(message);
		if (!persistenceKey) return draftGeneration === undefined;
		let branchEntry: SessionEntry | undefined;
		for (const entry of this.#session.sessionManager.getBranch().slice().reverse()) {
			if (entry.type !== "message" || entry.message.role !== "assistant") continue;
			if (sessionMessagePersistenceKey(entry.message) !== persistenceKey) continue;
			if (!sameMessageContent(entry.message, message) && !isSameAssistantMessage(entry.message, message)) {
				continue;
			}
			branchEntry = entry;
			break;
		}
		if (draftGeneration !== undefined) {
			// A check without retraction would race terminal rendering during
			// the journal write. Refuse before changing the journal or context.
			if (
				this.#host.promptGeneration() !== draftGeneration ||
				this.#host.abortIsDeliberate(message) ||
				!this.#host.tryRetractRetryDraft(persistenceKey)
			) {
				return false;
			}
		}
		if (branchEntry?.type !== "message" || branchEntry.message.role !== "assistant") return true;
		if (draftGeneration !== undefined) {
			// Keep the diagnostic, not the draft. On reload the transcript must
			// show the same replacement as the live display.
			const previous = branchEntry.message;
			branchEntry.message = { ...previous, content: [] };
			try {
				await this.#session.sessionManager.rewriteEntries([branchEntry]);
			} catch (error) {
				branchEntry.message = previous;
				throw error;
			}
		}
		if (this.#pending.some(error => error.entryId === branchEntry.id)) return true;
		const rateLimited = AIError.is(id, AIError.Flag.UsageLimit);
		const recovery = retryRecoveryKind(id, options.switchedCredential, options.switchedModel, options.delayMs);
		const note = retryRecoveryNote(recovery, rateLimited);
		this.#pending.push({
			entryId: branchEntry.id,
			persistenceKey,
			recovery,
			attempt,
			note,
		});
		return true;
	}

	/** Stamp all pending failed branch entries as recovered by `supersedingMessage` and rewrite them. */
	async markRecovered(supersedingMessage: AssistantMessage): Promise<RecoveredRetryError[]> {
		if (this.#pending.length === 0) return [];
		const sessionManager = this.#session.sessionManager;
		const branch = sessionManager.getBranch();
		const branchById = new Map<string, SessionEntry>();
		for (const entry of branch) {
			branchById.set(entry.id, entry);
		}
		const recoveredAt = new Date().toISOString();
		const supersededBy: AssistantRetryRecovery["supersededBy"] = {
			timestamp: supersedingMessage.timestamp,
			provider: supersedingMessage.provider,
			model: supersedingMessage.model,
		};
		if (supersedingMessage.responseId) {
			supersededBy.responseId = supersedingMessage.responseId;
		}
		const recoveredErrors: RecoveredRetryError[] = [];
		const updated: SessionEntry[] = [];
		for (const pending of this.#pending) {
			let entry = branchById.get(pending.entryId);
			if (entry?.type !== "message" || entry.message.role !== "assistant") {
				entry = branch
					.slice()
					.reverse()
					.find(
						candidate =>
							candidate.type === "message" &&
							candidate.message.role === "assistant" &&
							sessionMessagePersistenceKey(candidate.message) === pending.persistenceKey,
					);
			}
			if (entry?.type !== "message" || entry.message.role !== "assistant") continue;
			const retryRecovery: AssistantRetryRecovery = {
				kind: "auto-retry",
				status: "recovered",
				attempt: pending.attempt,
				recoveredAt,
				recovery: pending.recovery,
				note: pending.note,
				supersededBy,
			};
			entry.message.retryRecovery = retryRecovery;
			updated.push(entry);
			recoveredErrors.push({
				entryId: entry.id,
				persistenceKey: pending.persistenceKey,
				note: retryRecovery.note,
				retryRecovery,
			});
		}
		if (updated.length > 0) {
			await sessionManager.rewriteEntries(updated);
		}
		return recoveredErrors;
	}
}
