import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import type { AgentMessage } from "@veyyon/agent-core";
import type { SessionEntry } from "@veyyon/kernel/session/session-entries";
import { collapseWhitespace, isRecord } from "@veyyon/utils";
import { contentText } from "@veyyon/utils/content-text";

export const DISPATCH_RECEIPT_ENTRY_TYPE = "continuity:dispatch-receipt";

const MAX_DISPATCH_RECEIPTS = 16;
const MAX_PARENT_AMENDMENTS = 4;
const MAX_ACTION_LENGTH = 240;
const MAX_RECEIPT_LENGTH = 320;
const MAX_AMENDMENT_LENGTH = 600;

const GITHUB_ACTIONS_RUN_URL = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/actions\/runs\/\d+/;
const GITHUB_PR_URL = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+/;
const DISPATCH_COMMAND_PATTERN =
	/\b(?:gh\s+workflow\s+run|workflow_dispatch|dispatch[_-]workflow)\b|\/actions\/workflows\/[^/\s]+\/dispatches\b/i;
const PUBLISH_COMMAND_PATTERN = /\b(?:git\s+push|gh\s+pr\s+create)\b/i;
const READ_ONLY_CI_PATTERN =
	/\b(?:gh\s+run\s+(?:list|view|watch)|github_ci_read\.py|git\s+(?:status|log|diff|show))\b/i;

export interface DispatchReceipt {
	/** Deterministic key identifying the external action target. */
	key: string;
	/** Tool that executed the external action. */
	toolName: string;
	/** Tool call ID from the persisted session entry. */
	toolCallId: string;
	/** Bounded summary of the executed command or action. */
	action: string;
	/** Concrete receipt returned by the external system (run URL, PR URL, push ref). */
	receipt: string;
	/** Agent ID that performed the action, when known. */
	agentId?: string;
	/** Timestamp when the receipt was recorded. */
	timestamp: number;
}

export interface ParentAmendment {
	/** Verified IRC message / phase ID. */
	id: string;
	/** Verified direct parent agent ID. */
	from: string;
	/** Bounded operational amendment text. */
	body: string;
	/** Timestamp when the parent sent the amendment. */
	sentAt: number;
}

export interface LaneContinuitySnapshot {
	dispatchReceipts: DispatchReceipt[];
	parentAmendments: ParentAmendment[];
}

function boundedText(value: string, maxLength: number): string {
	const normalized = collapseWhitespace(value.trim());
	return normalized.length <= maxLength ? normalized : `${normalized.slice(0, maxLength - 1)}…`;
}

function normalizeCommandString(args: unknown): string | undefined {
	if (!isRecord(args)) return undefined;
	const command = args.command;
	if (typeof command !== "string") return undefined;
	const collapsed = collapseWhitespace(command.trim());
	return collapsed.length > 0 ? collapsed : undefined;
}

/**
 * Deterministic key for an external dispatch or publication tool call.
 * Returns undefined for ordinary non-dispatch calls.
 */
export function normalizeDispatchKey(
	toolName: string,
	args: unknown,
): { key: string; action: string; kind: "dispatch" | "publish" } | undefined {
	if (toolName !== "bash") return undefined;
	const command = normalizeCommandString(args);
	if (!command) return undefined;
	if (READ_ONLY_CI_PATTERN.test(command) && !DISPATCH_COMMAND_PATTERN.test(command)) return undefined;
	if (DISPATCH_COMMAND_PATTERN.test(command)) {
		return {
			key: `bash:dispatch:${createHash("sha256").update(command).digest("hex").slice(0, 24)}`,
			action: boundedText(command, MAX_ACTION_LENGTH),
			kind: "dispatch",
		};
	}
	if (PUBLISH_COMMAND_PATTERN.test(command)) {
		return {
			key: `bash:publish:${createHash("sha256").update(command).digest("hex").slice(0, 24)}`,
			action: boundedText(command, MAX_ACTION_LENGTH),
			kind: "publish",
		};
	}
	return undefined;
}

/**
 * Extract a dispatch receipt from a completed, non-error tool call and its output text.
 * Matches both known dispatch/publish commands and commands whose output returns a
 * GitHub Actions run URL or PR URL (excluding read-only inspection commands).
 */
export function extractDispatchReceiptFromCall(
	toolName: string,
	args: unknown,
	resultText: string,
	toolCallId: string,
	timestamp: number,
	agentId?: string,
): DispatchReceipt | undefined {
	if (toolName !== "bash") return undefined;
	const command = normalizeCommandString(args);
	if (!command) return undefined;
	const known = normalizeDispatchKey(toolName, args);
	const runUrl = GITHUB_ACTIONS_RUN_URL.exec(resultText)?.[0];
	const prUrl = GITHUB_PR_URL.exec(resultText)?.[0];

	if (!known) {
		// Custom wrapper scripts (e.g. python workflow dispatchers) may not contain literal
		// `gh workflow run`, so recognize non-read-only commands that return a concrete run URL.
		if (!runUrl || READ_ONLY_CI_PATTERN.test(command)) return undefined;
		return {
			key: `bash:dispatch:${createHash("sha256").update(command).digest("hex").slice(0, 24)}`,
			toolName,
			toolCallId,
			action: boundedText(command, MAX_ACTION_LENGTH),
			receipt: runUrl,
			...(agentId ? { agentId } : {}),
			timestamp,
		};
	}

	const firstLine = resultText
		.split(/\r?\n/)
		.map(line => line.trim())
		.find(line => line.length > 0);
	const receipt = runUrl ?? prUrl ?? (firstLine ? boundedText(firstLine, MAX_RECEIPT_LENGTH) : "completed");
	return {
		key: known.key,
		toolName,
		toolCallId,
		action: known.action,
		receipt,
		...(agentId ? { agentId } : {}),
		timestamp,
	};
}

function isDispatchReceipt(value: unknown): value is DispatchReceipt {
	if (!isRecord(value)) return false;
	return (
		typeof value.key === "string" &&
		value.key.length > 0 &&
		typeof value.toolName === "string" &&
		typeof value.toolCallId === "string" &&
		typeof value.action === "string" &&
		typeof value.receipt === "string" &&
		typeof value.timestamp === "number" &&
		(value.agentId === undefined || typeof value.agentId === "string")
	);
}

/** Merge dispatch receipts, keeping the newest receipt per key and bounding the total. */
export function mergeDispatchReceipts(
	existing: readonly DispatchReceipt[],
	added: readonly DispatchReceipt[],
): DispatchReceipt[] {
	const byKey = new Map<string, DispatchReceipt>();
	for (const receipt of [...existing, ...added]) {
		byKey.set(receipt.key, receipt);
	}
	const merged = [...byKey.values()];
	return merged.length <= MAX_DISPATCH_RECEIPTS ? merged : merged.slice(-MAX_DISPATCH_RECEIPTS);
}

/** Merge verified-parent amendments, deduplicating by ID and keeping the most recent ones. */
export function mergeParentAmendments(
	existing: readonly ParentAmendment[],
	added: readonly ParentAmendment[],
): ParentAmendment[] {
	const byId = new Map<string, ParentAmendment>();
	for (const amendment of [...existing, ...added]) {
		byId.set(amendment.id, amendment);
	}
	const merged = [...byId.values()].sort((left, right) => left.sentAt - right.sentAt);
	return merged.length <= MAX_PARENT_AMENDMENTS ? merged : merged.slice(-MAX_PARENT_AMENDMENTS);
}

/** Extract completed external dispatch/publication receipts from persisted session entries. */
export function extractDispatchReceipts(entries: readonly SessionEntry[], agentId?: string): DispatchReceipt[] {
	const calls = new Map<string, { toolName: string; args: unknown }>();
	const receipts: DispatchReceipt[] = [];
	for (const entry of entries) {
		if (
			entry.type === "custom" &&
			entry.customType === DISPATCH_RECEIPT_ENTRY_TYPE &&
			isDispatchReceipt(entry.data)
		) {
			receipts.push(entry.data);
			continue;
		}
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role === "assistant" && Array.isArray(message.content)) {
			for (const block of message.content) {
				if (block.type === "toolCall") {
					calls.set(block.id, { toolName: block.name, args: block.arguments });
				}
			}
			continue;
		}
		if (message.role !== "toolResult" || message.isError) continue;
		const call = calls.get(message.toolCallId);
		if (!call) continue;
		const resultText = contentText(message.content, { separator: "\n" });
		const receipt = extractDispatchReceiptFromCall(
			call.toolName,
			call.args,
			resultText,
			message.toolCallId,
			typeof message.timestamp === "number" ? message.timestamp : Date.parse(entry.timestamp) || 0,
			agentId,
		);
		if (receipt) receipts.push(receipt);
	}
	return mergeDispatchReceipts([], receipts);
}

/** Extract recent verified direct-parent IRC amendments from persisted session entries. */
export function extractParentAmendments(entries: readonly SessionEntry[]): ParentAmendment[] {
	const amendments: ParentAmendment[] = [];
	for (const entry of entries) {
		if (entry.type !== "custom_message" || entry.customType !== "irc:incoming") continue;
		const details = entry.details;
		if (!isRecord(details) || details.relation !== "parent") continue;
		const id = details.id;
		const from = details.from;
		const body = details.message;
		if (typeof id !== "string" || typeof from !== "string" || typeof body !== "string" || !body.trim()) continue;
		const sentAt =
			typeof details.sentAt === "number"
				? details.sentAt
				: typeof entry.timestamp === "string"
					? Date.parse(entry.timestamp) || 0
					: 0;
		amendments.push({
			id,
			from,
			body: boundedText(body, MAX_AMENDMENT_LENGTH),
			sentAt,
		});
	}
	return mergeParentAmendments([], amendments);
}

/** Read dispatch receipts and verified-parent amendments from a persisted JSONL session file. */
export async function readContinuityFromSessionFile(
	sessionFile: string,
	agentId?: string,
): Promise<LaneContinuitySnapshot> {
	let raw: string;
	try {
		raw = await fs.readFile(sessionFile, "utf8");
	} catch {
		return { dispatchReceipts: [], parentAmendments: [] };
	}
	const entries: SessionEntry[] = [];
	for (const line of raw.split(/\r?\n/)) {
		if (!line.trim()) continue;
		try {
			const parsed: unknown = JSON.parse(line);
			if (isRecord(parsed) && typeof parsed.type === "string") {
				entries.push(parsed as unknown as SessionEntry);
			}
		} catch {
			// Ignore truncated trailing lines from an interrupted write.
		}
	}
	return {
		dispatchReceipts: extractDispatchReceipts(entries, agentId),
		parentAmendments: extractParentAmendments(entries),
	};
}

/** Find an existing completed dispatch receipt matching an attempted tool call. */
export function findMatchingDispatchReceipt(
	receipts: readonly DispatchReceipt[],
	toolName: string,
	args: unknown,
): DispatchReceipt | undefined {
	if (receipts.length === 0) return undefined;
	const candidate = normalizeDispatchKey(toolName, args);
	if (candidate) {
		const exact = receipts.find(item => item.key === candidate.key);
		if (exact) return exact;
	}
	// Also match custom wrapper scripts whose command hash matches a previously recorded dispatch receipt.
	if (toolName === "bash") {
		const command = normalizeCommandString(args);
		if (command) {
			const wrapperKey = `bash:dispatch:${createHash("sha256").update(command).digest("hex").slice(0, 24)}`;
			return receipts.find(item => item.key === wrapperKey);
		}
	}
	return undefined;
}

/** Check whether a dispatch receipt is still visible in the live model context. */
export function hasDispatchReceiptInMessages(messages: readonly AgentMessage[], receipt: DispatchReceipt): boolean {
	for (const message of messages) {
		if (message.role === "toolResult" && !message.isError && message.toolCallId === receipt.toolCallId) {
			return true;
		}
		if (message.role === "custom" && message.customType === "lane-continuity-state") {
			const text = typeof message.content === "string" ? message.content : contentText(message.content);
			if (text.includes(receipt.receipt) && text.includes(receipt.key)) return true;
		}
	}
	return false;
}

/** Check whether a verified-parent amendment is still visible in the live model context. */
export function hasParentAmendmentInMessages(messages: readonly AgentMessage[], amendment: ParentAmendment): boolean {
	for (const message of messages) {
		if (message.role === "custom" && message.customType === "irc:incoming") {
			if (
				isRecord(message.details) &&
				message.details.id === amendment.id &&
				message.details.relation === "parent"
			) {
				return true;
			}
		}
		if (message.role === "custom" && message.customType === "lane-continuity-state") {
			const text = typeof message.content === "string" ? message.content : contentText(message.content);
			if (text.includes(amendment.id)) return true;
		}
	}
	return false;
}
