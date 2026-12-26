import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
// The owner, not the barrel. These three functions and every type beside them are
// declared in `@veyyon/ai/types`, which reaches 5 modules; the barrel reaches 363,
// and a session-file parser has no use for the streaming engine behind it.
import {
	type AssistantMessage,
	coerceServiceTierByFamily,
	getPriorityPremiumRequests,
	resolveModelServiceTier,
	type ServiceTierByFamily,
	type ToolCall,
	type ToolResultMessage,
	type Usage,
} from "@veyyon/ai/types";
import { emptyCost } from "@veyyon/catalog/models";
import {
	clampLow,
	contentText,
	decodeJsonlLine,
	errorMessage,
	getSessionsDir,
	isEnoent,
	logger,
	readLines,
	tryParseJson,
	visitJsonlBytes,
} from "@veyyon/utils";
import { isAdvisorTranscriptName, isSessionFileName, ORPHAN_AGENT_TRANSCRIPT_PREFIX } from "@veyyon/utils/session-file";
import type {
	AgentType,
	MessageStats,
	SessionLogEntry,
	SessionMessageEntry,
	SessionServiceTierChangeEntry,
	ToolCallStats,
	ToolResultLink,
	UserMessageLink,
	UserMessageStats,
} from "./types";
import { computeUserMessageMetrics } from "./user-metrics";

/**
 * Classify which agent produced a transcript from its path within the sessions
 * directory. Layout: `<sessionsDir>/<project>/<file>.jsonl` is the `main`
 * agent; spawned agent and advisor transcripts live nested one level deeper inside
 * the session's artifacts dir (`<project>/<session>/<id>.jsonl`,
 * `<project>/<session>/__advisor.jsonl`). Any advisor transcript
 * (`__advisor.jsonl` or `__advisor.<slug>.jsonl`) — at any depth, including a
 * spawned agent's own advisor — counts as `advisor`; every other nested transcript
 * is a task spawn.
 */
export function classifyAgentType(sessionPath: string): AgentType {
	const base = path.basename(sessionPath);
	if (isAdvisorTranscriptName(base)) {
		return "advisor";
	}
	const rel = path.relative(getSessionsDir(), sessionPath);
	const segments = rel.split(path.sep);
	// Orphan subagent transcripts live under the sessions root as
	// `orphan-task-<id>.jsonl` or `orphan-task-<snowflake>/<id>.jsonl`.
	if (segments[0]?.startsWith(ORPHAN_AGENT_TRANSCRIPT_PREFIX)) {
		return "subagent";
	}
	// `<project>/<file>.jsonl` -> 2 segments. Deeper nesting is a spawned subagent.
	return segments.length <= 2 ? "main" : "subagent";
}

/**
 * Extract folder name from session filename.
 * Session files are named like: --work--veyyon/timestamp_uuid.jsonl
 * The folder part encodes each `/` of the original path as `--`, so there is
 * no trailing separator (a trailing `--` would decode to a stray trailing `/`).
 */
function extractFolderFromPath(sessionPath: string): string {
	const sessionsDir = getSessionsDir();
	const rel = path.relative(sessionsDir, sessionPath);
	const projectDir = rel.split(path.sep)[0];
	// Convert --work--veyyon to /work/veyyon
	return projectDir.replace(/^--/, "/").replace(/--/g, "/");
}

/**
 * Whether a session-log entry is an assistant message that can be linked to.
 *
 * TWO requirements, not one. Beyond the assistant role, the entry needs a non-empty `id`:
 * legacy sessions recorded message entries before id tracking, and those rows would
 * violate the `messages.entry_id NOT NULL` constraint downstream. Named for the linkable
 * part because that is the half a reader would otherwise miss; it was called
 * `isAssistantMessage`, as were three unrelated predicates elsewhere.
 */
function isLinkableAssistantEntry(entry: SessionLogEntry): entry is SessionMessageEntry {
	return isLinkableMessageOfRole(entry, "assistant");
}

/**
 * Check if an entry is a user message (non-toolResult).
 */
function isUserMessage(entry: SessionLogEntry): entry is SessionMessageEntry {
	return isLinkableMessageOfRole(entry, "user");
}

function isLinkableMessageOfRole(entry: SessionLogEntry, role: "assistant" | "user"): entry is SessionMessageEntry {
	if (entry.type !== "message") return false;
	const msgEntry = entry as SessionMessageEntry;
	// Legacy sessions (pre-id tracking) recorded message entries without an `id`.
	// They're not linkable and would violate the messages.entry_id NOT NULL
	// constraint, so skip them at the parser boundary.
	if (typeof msgEntry.id !== "string" || msgEntry.id.length === 0) return false;
	return msgEntry.message?.role === role;
}

/**
 * Check if an entry is a service-tier change.
 */
function isServiceTierChange(entry: SessionLogEntry): entry is SessionServiceTierChangeEntry {
	return entry.type === "service_tier_change";
}

/**
 * Check if an entry is a tool-result message.
 */
function isToolResultMessage(entry: SessionLogEntry): entry is SessionMessageEntry {
	if (entry.type !== "message") return false;
	return (entry as SessionMessageEntry).message?.role === "toolResult";
}

/**
 * The non-empty `parentId` of any entry, or null. Read defensively because the
 * `{ type: string }` catch-all in {@link SessionLogEntry} means a value that is not
 * a known entry shape still reaches here; a missing, empty, or non-string
 * `parentId` yields null so the caller stops walking the chain.
 */
function entryParentId(entry: SessionLogEntry): string | null {
	const parentId = (entry as { parentId?: unknown }).parentId;
	return typeof parentId === "string" && parentId.length > 0 ? parentId : null;
}

/**
 * Build user-message stats from an entry. Skip empty, synthetic and agent-attributed messages.
 */
function extractUserStats(entry: SessionMessageEntry, context: SessionParseContext): UserMessageStats | null {
	const msg = entry.message as { role: "user"; content?: unknown; synthetic?: boolean; attribution?: string };
	if (msg.role !== "user" || msg.synthetic || msg.attribution === "agent") return null;
	const text = contentText(msg.content, { separator: "" });
	if (!text.trim()) return null;
	const metrics = computeUserMessageMetrics(text);
	const ts = Date.parse(entry.timestamp);
	return {
		sessionFile: context.sessionFile,
		entryId: entry.id,
		folder: context.folder,
		timestamp: Number.isFinite(ts) ? ts : 0,
		model: null,
		provider: null,
		chars: metrics.chars,
		words: metrics.words,
		yelling: metrics.yelling,
		profanity: metrics.profanity,
		anguish: metrics.anguish,
		negation: metrics.negation,
		repetition: metrics.repetition,
		blame: metrics.blame,
	};
}

/**
 * Extract stats from an assistant message entry.
 *
 * Session JSONL on disk is not guaranteed to match the current
 * `AssistantMessage` shape: crash-truncated turns, sessions written by older
 * versions, and foreign producers all flow through this parser. Every field
 * returned here feeds a NOT NULL column in stats.db, so malformed entries are
 * coerced (missing `stopReason`, token counts, `timestamp`) or skipped
 * (missing `model`/`provider`/`api`/`usage`) instead of crashing the whole
 * sync with a constraint violation.
 */
function extractStats(entry: SessionMessageEntry, context: SessionParseContext): MessageStats | null {
	const msg = entry.message as AssistantMessage;
	if (msg?.role !== "assistant") return null;
	if (typeof msg.model !== "string" || typeof msg.provider !== "string" || typeof msg.api !== "string") return null;
	const rawUsage = msg.usage as Partial<Usage> | undefined;
	if (!rawUsage || typeof rawUsage !== "object") return null;

	return {
		sessionFile: context.sessionFile,
		entryId: entry.id,
		folder: context.folder,
		model: msg.model,
		provider: msg.provider,
		api: msg.api,
		timestamp: coerceEntryTimestamp(msg.timestamp, entry),
		duration: msg.duration ?? null,
		ttft: msg.ttft ?? null,
		// A message persisted without a terminal stop reason never completed
		// normally: classify by whether it carried an error.
		stopReason: msg.stopReason ?? (msg.errorMessage ? "error" : "aborted"),
		errorMessage: msg.errorMessage ?? null,
		usage: rowUsage(rawUsage, { provider: msg.provider, api: msg.api, id: msg.model }, context.serviceTier),
		agentType: context.agentType,
	};
}

function isFiniteCount(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function finiteTokenCount(value: unknown): number {
	return isFiniteCount(value) ? value : 0;
}

/**
 * `usage` as a `messages` row stores it: every token count finite, a missing cost as zero cost.
 *
 * Backfill: when the session recorded `priority` as the active service tier
 * at this point but the AI usage payload was captured before priority
 * requests were folded into `premiumRequests`, derive the count here so the
 * "Premium Reqs" stat aggregates priority traffic on re-sync. Trust any
 * non-zero value already in `usage.premiumRequests` (Copilot multipliers or
 * the new AI code path) and only synthesise when the field is missing/zero.
 */
export function rowUsage(
	rawUsage: Partial<Usage>,
	model: { provider: string; api: string; id: string },
	currentServiceTier: ServiceTierByFamily | undefined,
): Usage {
	const recorded = rawUsage.premiumRequests ?? 0;
	const derived =
		recorded > 0 ? recorded : getPriorityPremiumRequests(resolveModelServiceTier(currentServiceTier, model), model);
	const wellFormed =
		isFiniteCount(rawUsage.input) &&
		isFiniteCount(rawUsage.output) &&
		isFiniteCount(rawUsage.cacheRead) &&
		isFiniteCount(rawUsage.cacheWrite) &&
		isFiniteCount(rawUsage.totalTokens) &&
		rawUsage.cost !== undefined;
	if (wellFormed && derived === recorded) return rawUsage as Usage;
	const input = finiteTokenCount(rawUsage.input);
	const output = finiteTokenCount(rawUsage.output);
	const cacheRead = finiteTokenCount(rawUsage.cacheRead);
	const cacheWrite = finiteTokenCount(rawUsage.cacheWrite);
	return {
		...rawUsage,
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens: isFiniteCount(rawUsage.totalTokens) ? rawUsage.totalTokens : input + output + cacheRead + cacheWrite,
		cost: rawUsage.cost ?? emptyCost(),
		premiumRequests: derived,
	};
}

/** Message timestamp, falling back to the entry's ISO timestamp, then 0. */
function coerceEntryTimestamp(timestamp: number | undefined, entry: SessionMessageEntry): number {
	if (typeof timestamp === "number" && Number.isFinite(timestamp)) return timestamp;
	const ts = Date.parse(entry.timestamp);
	return Number.isFinite(ts) ? ts : 0;
}

/**
 * Extract one {@link ToolCallStats} per `toolCall` content block of an
 * assistant message. Returns an empty array for turns without tool calls.
 */
function extractToolCalls(entry: SessionMessageEntry, context: SessionParseContext): ToolCallStats[] {
	const msg = entry.message as AssistantMessage;
	if (msg?.role !== "assistant" || !Array.isArray(msg.content)) return [];
	// `tool_calls` columns are NOT NULL: skip turns that can't be attributed
	// (malformed persisted entries — see extractStats) and blocks missing ids.
	if (typeof msg.model !== "string" || typeof msg.provider !== "string") return [];

	const blocks = msg.content.filter(
		(block): block is ToolCall =>
			block.type === "toolCall" && typeof block.id === "string" && typeof block.name === "string",
	);
	if (blocks.length === 0) return [];

	return blocks.map(block => {
		let argsChars = 0;
		try {
			argsChars = JSON.stringify(block.arguments ?? {}).length;
		} catch {
			// Non-serializable arguments (shouldn't happen in persisted JSONL); size unknown.
		}
		return {
			sessionFile: context.sessionFile,
			entryId: entry.id,
			toolCallId: block.id,
			folder: context.folder,
			toolName: block.name,
			model: msg.model,
			provider: msg.provider,
			timestamp: coerceEntryTimestamp(msg.timestamp, entry),
			agentType: context.agentType,
			callsInTurn: blocks.length,
			argsChars,
		};
	});
}

// Mirror packages/agent/src/tool-result-never-ran.ts without pulling the agent runtime into stats.
function isToolResultNeverRan(details: unknown): boolean {
	if (details == null || typeof details !== "object") return false;
	const record = details as Record<string, unknown>;
	if (record.__skipped === true) return record.entered !== true;
	return record.__synthetic === true && record.executed === false;
}

/**
 * Build the result linkage for a `toolResult` entry: text characters fed back
 * into context plus the error flag, keyed to the originating call.
 */
function extractToolResultLink(sessionFile: string, entry: SessionMessageEntry): ToolResultLink | null {
	const msg = entry.message as ToolResultMessage;
	if (msg.role !== "toolResult" || typeof msg.toolCallId !== "string" || msg.toolCallId.length === 0) return null;
	const neverRan = isToolResultNeverRan(msg.details);
	let resultChars = 0;
	if (Array.isArray(msg.content)) {
		for (const block of msg.content) {
			if (block.type === "text" && typeof block.text === "string") resultChars += block.text.length;
		}
	}
	return {
		sessionFile,
		toolCallId: msg.toolCallId,
		resultChars,
		isError: msg.isError === true && !neverRan,
	};
}

/**
 * A session line is usable only if it decoded to an OBJECT.
 *
 * `visitJsonlBytes` treats any successfully parsed value as an item, which is right in general and
 * wrong here: a line holding `null`, a number or a string is valid JSON and is not a session entry,
 * and visiting it would push a non-entry into every downstream sum. Reporting it as a skip is the
 * truthful outcome, and it preserves the behaviour this parser had before the walk moved to
 * `@veyyon/utils`.
 */
function decodeSessionEntry(text: string): SessionLogEntry | undefined {
	const parsed = tryParseJson<SessionLogEntry>(text);
	return parsed !== null && typeof parsed === "object" ? parsed : undefined;
}

// Amortize positional reads during a full import. A short tail only allocates its own length.
const SESSION_READ_BYTES = 16 * 1024 * 1024;

// Read one open file up to its original size. Never combine a tail with the tier
// history of a replacement file. Only a single long line can grow the buffer.
async function* sessionChunks(file: fs.FileHandle, start: number, end: number) {
	if (start >= end) return;
	let buffer = Buffer.allocUnsafe(Math.min(SESSION_READ_BYTES, end - start));
	let filled = 0;
	let offset = start;
	while (offset < end) {
		const length = Math.min(buffer.length - filled, end - offset - filled);
		const { bytesRead } = await file.read(buffer, filled, length, offset + filled);
		if (bytesRead === 0) throw new Error("Session truncated during stats sync");
		filled += bytesRead;
		const bytes = buffer.subarray(0, filled);
		// Only the true end of the range may contain a valid unterminated record.
		const cut = offset + filled === end ? filled : bytes.lastIndexOf(10) + 1;
		if (cut > 0) {
			yield { bytes: bytes.subarray(0, cut), offset };
			offset += cut;
			buffer.copyWithin(0, cut, filled);
			filled -= cut;
		} else if (filled === buffer.length) {
			const larger = Buffer.allocUnsafe(Math.min(end - offset, filled * 2));
			larger.set(bytes);
			buffer = larger;
		}
	}
}

/** Longest list of skipped-line offsets reported, so one corrupt file cannot flood the log. */
const REPORTED_SKIPS_MAX = 20;

/**
 * Report the lines a session file lost, once per file rather than once per line.
 *
 * Every number the stats dashboard shows — token counts, cost, tool-call totals — is a sum over
 * the entries that parsed. A dropped line silently lowers all of them, and the result still looks
 * like a complete session, so nobody has a reason to doubt it. The count is the part that matters;
 * the offsets are there so the line can actually be found.
 */
function reportSkippedLines(sessionPath: string, skipped: number, offsets: number[]): void {
	if (skipped === 0) return;
	logger.warn("Session file has unparseable lines; their messages are missing from every statistic", {
		path: sessionPath,
		skipped,
		offsets,
		truncatedOffsets: skipped > offsets.length,
	});
}

// An ASCII JSON string can spell this value literally or with Unicode escapes.
// This is only a negative filter. Always decode candidates, including apparent
// matches inside nested objects, duplicate keys and damaged lines.
function mayChangeTier(bytes: Buffer): boolean {
	return bytes.includes("service_tier_change") || bytes.includes("\\u");
}

async function scanLastServiceTier(file: fs.FileHandle, end: number): Promise<ServiceTierByFamily | undefined> {
	let tier: ServiceTierByFamily | undefined;
	for await (const { bytes } of sessionChunks(file, 0, end)) {
		if (!mayChangeTier(bytes)) continue;
		let start = 0;
		while (start < bytes.length) {
			const lf = bytes.indexOf(10, start);
			const line = bytes.subarray(start, lf === -1 ? bytes.length : lf);
			start += line.length + 1;
			if (!mayChangeTier(line)) continue;
			const entry = decodeJsonlLine(line, { decode: decodeSessionEntry });
			if (entry && isServiceTierChange(entry)) tier = coerceServiceTierByFamily(entry.serviceTier);
		}
	}
	return tier;
}

export interface ParseSessionResult {
	stats: MessageStats[];
	userStats: UserMessageStats[];
	userLinks: UserMessageLink[];
	toolCalls: ToolCallStats[];
	toolResults: ToolResultLink[];
	newOffset: number;
}

/** What every row a session file produces shares, and the service tier in effect at the entry being read. */
interface SessionParseContext {
	readonly sessionFile: string;
	readonly folder: string;
	readonly agentType: AgentType;
	readonly nonMessageParents: Map<string, string | null>;
	serviceTier: ServiceTierByFamily | undefined;
}

/** Project the new records first. Only replies before the first tier change can inherit a prior tier. */
export async function parseSessionFile(sessionPath: string, fromOffset = 0): Promise<ParseSessionResult> {
	const result: ParseSessionResult = {
		stats: [],
		userStats: [],
		userLinks: [],
		toolCalls: [],
		toolResults: [],
		newOffset: fromOffset,
	};
	let file: fs.FileHandle;
	try {
		file = await fs.open(sessionPath, "r");
	} catch (err) {
		if (isEnoent(err)) return result;
		throw err;
	}
	try {
		const info = await file.stat();
		if (!info.isFile()) throw new Error("Expected a regular session file");
		const { size } = info;
		const start = clampLow(fromOffset, 0, size);
		const context: SessionParseContext = {
			sessionFile: sessionPath,
			folder: extractFolderFromPath(sessionPath),
			agentType: classifyAgentType(sessionPath),
			nonMessageParents: new Map(),
			serviceTier: undefined,
		};
		let inheritedCount: number | undefined;
		let skipped = 0;
		const offsets: number[] = [];
		result.newOffset = start;
		const byteStart = Math.trunc(start);
		for await (const { bytes, offset } of sessionChunks(file, byteStart, size)) {
			result.newOffset += visitJsonlBytes<SessionLogEntry>(
				new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
				entry => {
					// A reset to undefined is still an explicit boundary.
					if (isServiceTierChange(entry)) inheritedCount ??= result.stats.length;
					addEntryStats(entry, context, result);
				},
				{
					decode: decodeSessionEntry,
					onSkip: skip => {
						skipped++;
						if (offsets.length < REPORTED_SKIPS_MAX) offsets.push(start + (offset - byteStart) + skip.offset);
					},
				},
			);
		}
		reportSkippedLines(sessionPath, skipped, offsets);
		const count = inheritedCount ?? result.stats.length;
		if (start > 0 && count > 0) {
			const tier = await scanLastServiceTier(file, byteStart);
			if (tier) {
				for (let i = 0; i < count; i++) {
					const row = result.stats[i]!;
					row.usage = rowUsage(row.usage, { provider: row.provider, api: row.api, id: row.model }, tier);
				}
			}
		}
		return result;
	} finally {
		await file.close();
	}
}

/** Add the rows one session entry produces to `result`; a service-tier change updates `context` instead. */
function addEntryStats(entry: SessionLogEntry, context: SessionParseContext, result: ParseSessionResult): void {
	if (entry.type !== "message" && "id" in entry && typeof entry.id === "string" && entry.id.length > 0) {
		context.nonMessageParents.set(entry.id, entryParentId(entry));
	}
	if (isServiceTierChange(entry)) {
		context.serviceTier = coerceServiceTierByFamily(entry.serviceTier);
	} else if (isUserMessage(entry)) {
		const userStats = extractUserStats(entry, context);
		if (userStats) result.userStats.push(userStats);
	} else if (isToolResultMessage(entry)) {
		const link = extractToolResultLink(context.sessionFile, entry);
		if (link) result.toolResults.push(link);
	} else if (isLinkableAssistantEntry(entry)) {
		addAssistantStats(entry, context, result);
	}
}

/** Stop at a message or an ID from an earlier incremental pass. Cycles have no link target. */
function replyParentId(entry: SessionMessageEntry, parents: ReadonlyMap<string, string | null>): string | null {
	let id = entryParentId(entry);
	if (id === null || !parents.has(id)) return id;
	const visited = new Set<string>();
	while (id !== null && parents.has(id)) {
		if (visited.has(id)) return null;
		visited.add(id);
		id = parents.get(id) ?? null;
	}
	return id;
}

/** Add an assistant entry's message row, its tool-call rows, and the link from the user message it answered. */
function addAssistantStats(entry: SessionMessageEntry, context: SessionParseContext, result: ParseSessionResult): void {
	const stats = extractStats(entry, context);
	if (stats) result.stats.push(stats);
	for (const call of extractToolCalls(entry, context)) result.toolCalls.push(call);
	const msg = entry.message as AssistantMessage;
	// Emit unconditionally. The aggregator's UPDATE is guarded by
	// `model IS NULL` so this is idempotent: a no-op for already
	// linked rows, a fix-up for fresh inserts (which start NULL
	// because the user row is recorded before its reply lands) and
	// for cross-pass orphans whose parent was committed by an
	// earlier incremental sync.
	const parentId = replyParentId(entry, context.nonMessageParents);
	if (parentId && msg.model && msg.provider) {
		result.userLinks.push({
			sessionFile: context.sessionFile,
			entryId: parentId,
			model: msg.model,
			provider: msg.provider,
		});
	}
}

/**
 * List all session directories (folders).
 *
 * An absent sessions directory returns an empty list, because that is the truth: nothing has been
 * recorded yet. Any OTHER failure is reported. Both used to return the same empty list, and every
 * number the dashboard shows is a sum over the files under these folders, so a directory that
 * exists but cannot be read presented as a user who has never run a session, with the totals to
 * match and nothing to say otherwise.
 */
async function readSessionsRootEntries(): Promise<{ sessionsDir: string; entries: Dirent[] }> {
	const sessionsDir = getSessionsDir();
	try {
		const entries = await fs.readdir(sessionsDir, { withFileTypes: true });
		return { sessionsDir, entries };
	} catch (err) {
		if (isEnoent(err)) return { sessionsDir, entries: [] };
		logger.warn("Sessions directory could not be read; every statistic below is missing all of it", {
			path: sessionsDir,
			error: errorMessage(err),
		});
		return { sessionsDir, entries: [] };
	}
}

export async function listSessionFolders(): Promise<string[]> {
	const { sessionsDir, entries } = await readSessionsRootEntries();
	return entries.filter(e => e.isDirectory()).map(e => path.join(sessionsDir, e.name));
}

/**
 * List all session files in a folder.
 *
 * Same rule as {@link listSessionFolders}, applied per folder: a folder that has gone away between
 * the listing and the walk is not an anomaly and stays quiet, while a folder that is there and
 * unreadable drops every session inside it from every total, so it is reported and the sync
 * continues with the folders it could read.
 */
export async function listSessionFiles(folderPath: string): Promise<string[]> {
	try {
		const entries = await fs.readdir(folderPath, { recursive: true, withFileTypes: true });
		return entries
			.filter(e => {
				if (!e.isFile() || !isSessionFileName(e.name)) return false;
				const directory = path.relative(folderPath, e.parentPath);
				return !directory.split(path.sep).some(part => part.length > 0 && part.startsWith("."));
			})
			.map(e => path.join(e.parentPath, e.name));
	} catch (err) {
		if (isEnoent(err)) return [];
		logger.warn("Session folder could not be read; its sessions are missing from every statistic", {
			path: folderPath,
			error: errorMessage(err),
		});
		return [];
	}
}

/**
 * List all session files across all folders, plus top-level orphan subagent
 * transcripts written directly under the sessions root.
 */
export async function listAllSessionFiles(): Promise<string[]> {
	const { sessionsDir, entries } = await readSessionsRootEntries();
	const allFiles: string[] = [];

	for (const entry of entries) {
		if (entry.name.startsWith(".")) continue;
		const fullPath = path.join(sessionsDir, entry.name);
		if (entry.isDirectory()) {
			const files = await listSessionFiles(fullPath);
			for (let fi = 0; fi < files.length; fi++) allFiles.push(files[fi]!);
		} else if (
			entry.isFile() &&
			entry.name.startsWith(ORPHAN_AGENT_TRANSCRIPT_PREFIX) &&
			isSessionFileName(entry.name)
		) {
			allFiles.push(fullPath);
		}
	}

	return allFiles;
}

/**
 * The most turn entries `getSessionEntryWithContext` will walk back through. A
 * normal turn is at most a few hundred entries (two per tool round plus the
 * prompt), so this only bounds a corrupted or self-referential `parentId` chain;
 * it is a safety cap against unbounded work, not a product-visible limit.
 */
const MAX_CONTEXT_ENTRIES = 500;

/**
 * Return the entry with `entryId` from a session file together with its turn
 * context: the ancestor entries walked up the `parentId` chain, stopping at and
 * including the nearest user prompt. Entries come back oldest-first with the
 * requested entry last, so `context[context.length - 1]` is always that entry
 * and `context[0]` is the triggering user message (or the oldest reachable
 * ancestor when no user prompt is on the chain).
 *
 * This is what lets a request-detail view show the user prompt and the
 * intervening tool-call/result cycle, not just the isolated assistant reply.
 * Returns null when the id is absent or the file is missing.
 */
export async function getSessionEntryWithContext(
	sessionPath: string,
	entryId: string,
): Promise<{ entry: SessionMessageEntry; context: SessionLogEntry[] } | null> {
	const byId = await readEntriesById(sessionPath);
	const target = byId?.get(entryId);
	if (!byId || target?.type !== "message") return null;
	return { entry: target as SessionMessageEntry, context: turnContext(byId, target) };
}

/** Every entry of a session file that carries a non-empty id, by id; null when the file is missing. */
async function readEntriesById(sessionPath: string): Promise<Map<string, SessionLogEntry> | null> {
	const byId = new Map<string, SessionLogEntry>();
	try {
		for await (const line of readLines(Bun.file(sessionPath).stream())) {
			const entry = decodeJsonlLine<SessionLogEntry>(line, { decode: decodeSessionEntry });
			if (entry && "id" in entry && typeof entry.id === "string" && entry.id.length > 0) {
				byId.set(entry.id, entry);
			}
		}
	} catch (err) {
		if (isEnoent(err)) return null;
		throw err;
	}
	return byId;
}

/** `target` and its ancestors up to and including the nearest user prompt, oldest first. */
function turnContext(byId: ReadonlyMap<string, SessionLogEntry>, target: SessionLogEntry): SessionLogEntry[] {
	const chain: SessionLogEntry[] = [];
	const visited = new Set<string>();
	let cursor: SessionLogEntry | undefined = target;
	while (cursor && "id" in cursor && typeof cursor.id === "string") {
		if (visited.has(cursor.id)) break; // guard a self-referential parentId cycle
		visited.add(cursor.id);
		chain.push(cursor);
		if (isUserMessage(cursor)) break; // reached the triggering prompt for this turn
		if (chain.length >= MAX_CONTEXT_ENTRIES) break;
		const parentId = entryParentId(cursor);
		cursor = parentId ? byId.get(parentId) : undefined;
	}
	return chain.reverse(); // oldest-first, requested entry last
}
