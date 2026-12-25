import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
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
const PUBLISH_COMMAND_PATTERN = /\bgh\s+pr\s+(?:create|merge|review)\b/i;
const GIT_PUSH_COMMAND_PATTERN =
	/\bgit\b(?:\s+(?:-[Cc]\s+(?:"[^"]*"|'[^']*'|\S+)|--git-dir(?:=\S+|\s+\S+)|--work-tree(?:=\S+|\s+\S+)|--no-pager|--literal-pathspecs))*\s+push\b/i;
const GIT_HEAD_MUTATION_PATTERN =
	/\bgit\b(?:\s+(?:-[Cc]\s+(?:"[^"]*"|'[^']*'|\S+)|--git-dir(?:=\S+|\s+\S+)|--work-tree(?:=\S+|\s+\S+)|--no-pager|--literal-pathspecs))*\s+(?:commit|rebase|cherry-pick|merge|reset|am|revert|pull)\b/i;
const READ_ONLY_CI_PATTERN =
	/\b(?:gh\s+run\s+(?:list|view|watch)|github_ci_read\.py|git\s+(?:status|log|diff|show))\b/i;
const GIT_SHA_PATTERN = /^[0-9a-f]{40}$/i;
const ENV_ASSIGNMENT_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*=/;

const GH_VALUE_FLAGS = new Set([
	"-f",
	"-F",
	"--raw-field",
	"--field",
	"--ref",
	"-R",
	"--repo",
	"-t",
	"--title",
	"-b",
	"--body",
	"--body-file",
	"-B",
	"--base",
	"-H",
	"--head",
	"-l",
	"--label",
	"-a",
	"--assignee",
	"-r",
	"--reviewer",
	"--milestone",
	"--project",
	"--input",
	"-X",
	"--method",
	"--jq",
	"--template",
	"-q",
	"--match-head-commit",
	"--subject",
	"--author-email",
	"--json",
]);

const GIT_VALUE_FLAGS = new Set([
	"-C",
	"-c",
	"--git-dir",
	"--work-tree",
	"--repo",
	"--receive-pack",
	"--exec",
	"-o",
	"--push-option",
]);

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
	/** Resolved git HEAD SHA for HEAD-keyed git push receipts. */
	headSha?: string;
	/** Timestamp when the receipt was recorded. */
	timestamp: number;
}

export interface DispatchKeyOptions {
	/** Resolved 40-character git HEAD SHA for keying `git push` dispatches. */
	headSha?: string;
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

function compareCodeUnits(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

function stripOuterQuotes(value: string): string {
	if (
		value.length >= 2 &&
		((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
	) {
		return value.slice(1, -1);
	}
	return value;
}

function splitShellSegments(command: string): Array<{ tokens: string[]; operator?: string }> {
	const segments: Array<{ tokens: string[]; operator?: string }> = [];
	let currentTokens: string[] = [];
	let current = "";
	let quote: "'" | '"' | null = null;

	const flushToken = () => {
		if (current.length > 0) {
			currentTokens.push(current);
			current = "";
		}
	};

	for (let index = 0; index < command.length; index++) {
		const ch = command[index]!;
		if (quote !== null) {
			current += ch;
			if (ch === "\\" && quote === '"' && index + 1 < command.length) {
				current += command[++index]!;
			} else if (ch === quote) {
				quote = null;
			}
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			current += ch;
			continue;
		}
		if (ch === "\\" && index + 1 < command.length) {
			current += ch + command[++index]!;
			continue;
		}
		if (/\s/.test(ch)) {
			flushToken();
			continue;
		}
		if (ch === ";" || ch === "|" || ch === "&") {
			const next = command[index + 1];
			if ((ch === "|" && next === "|") || (ch === "&" && next === "&")) {
				flushToken();
				segments.push({ tokens: currentTokens, operator: `${ch}${next}` });
				currentTokens = [];
				index++;
				continue;
			}
			if (ch === ";" || ch === "|") {
				flushToken();
				segments.push({ tokens: currentTokens, operator: ch });
				currentTokens = [];
				continue;
			}
		}
		current += ch;
	}
	flushToken();
	if (currentTokens.length > 0 || segments.length === 0) {
		segments.push({ tokens: currentTokens });
	}
	return segments;
}

function canonicalizeSegment(tokens: readonly string[]): string {
	if (tokens.length === 0) return "";
	const envAssignments: string[] = [];
	let cursor = 0;
	while (cursor < tokens.length && ENV_ASSIGNMENT_PATTERN.test(tokens[cursor]!)) {
		envAssignments.push(tokens[cursor]!);
		cursor++;
	}
	const cmdToken = tokens[cursor];
	if (!cmdToken) return envAssignments.sort(compareCodeUnits).join(" ");
	const executable = path.basename(stripOuterQuotes(cmdToken)).toLowerCase();
	const valueFlags =
		executable === "gh" || executable === "gh.exe"
			? GH_VALUE_FLAGS
			: executable === "git" || executable === "git.exe"
				? GIT_VALUE_FLAGS
				: undefined;
	if (!valueFlags) {
		return [...envAssignments.sort(compareCodeUnits), ...tokens.slice(cursor)].join(" ");
	}
	const positionals: string[] = [cmdToken];
	const flags: string[] = [];
	for (let index = cursor + 1; index < tokens.length; index++) {
		const token = tokens[index]!;
		if (token === "--") {
			positionals.push(...tokens.slice(index));
			break;
		}
		if (token.startsWith("-") && token.length > 1) {
			if (token.includes("=")) {
				flags.push(token);
			} else if (valueFlags.has(token) && index + 1 < tokens.length) {
				const value = tokens[++index]!;
				flags.push(token.startsWith("--") ? `${token}=${value}` : `${token} ${value}`);
			} else {
				flags.push(token);
			}
		} else {
			positionals.push(token);
		}
	}
	envAssignments.sort(compareCodeUnits);
	flags.sort(compareCodeUnits);
	return [...envAssignments, ...positionals, ...flags].join(" ");
}

/**
 * Canonicalize a shell command for deterministic dispatch keying so reordered flags
 * on `gh` and `git` commands produce the same key.
 */
export function canonicalizeShellCommand(command: string): string {
	const segments = splitShellSegments(command);
	const parts: string[] = [];
	for (const segment of segments) {
		const normalized = canonicalizeSegment(segment.tokens);
		if (normalized) parts.push(normalized);
		if (segment.operator) parts.push(segment.operator);
	}
	return parts.join(" ");
}

/** Whether a bash command invokes `git push`. */
export function isGitPushCommand(command: string): boolean {
	return GIT_PUSH_COMMAND_PATTERN.test(command);
}

/** Whether a compound command mutates git HEAD before pushing (e.g. `git commit ... && git push`). */
export function mutatesGitHeadBeforePush(command: string): boolean {
	return GIT_HEAD_MUTATION_PATTERN.test(command);
}

function extractGitCommandDir(command: string, defaultCwd: string): string {
	const gitDashC = /\bgit\s+-C\s+("[^"]+"|'[^']+'|\S+)/i.exec(command)?.[1];
	const cdTarget = gitDashC ?? /(?:^|[;&|]\s*)(?:cd|Set-Location)\s+("[^"]+"|'[^']+'|[^;&|\s]+)/i.exec(command)?.[1];
	if (!cdTarget) return defaultCwd;
	const unquoted = stripOuterQuotes(cdTarget).trim();
	if (!unquoted || unquoted.includes("$") || unquoted.includes("%")) return defaultCwd;
	return path.resolve(defaultCwd, unquoted);
}

async function findGitDir(startDir: string): Promise<{ gitDir: string; commonDir: string } | undefined> {
	let current = path.resolve(startDir);
	while (true) {
		const candidate = path.join(current, ".git");
		try {
			const stat = await fs.stat(candidate);
			if (stat.isDirectory()) {
				return { gitDir: candidate, commonDir: candidate };
			}
			if (stat.isFile()) {
				const content = await fs.readFile(candidate, "utf8");
				const match = /^gitdir:\s*(.+)$/m.exec(content);
				if (!match?.[1]) return undefined;
				const gitDir = path.resolve(current, match[1].trim());
				let commonDir = gitDir;
				try {
					const commonRaw = (await fs.readFile(path.join(gitDir, "commondir"), "utf8")).trim();
					if (commonRaw) commonDir = path.resolve(gitDir, commonRaw);
				} catch {
					// Not a linked worktree; commonDir equals gitDir.
				}
				return { gitDir, commonDir };
			}
		} catch {
			// Walk up to parent directory.
		}
		const parent = path.dirname(current);
		if (parent === current) return undefined;
		current = parent;
	}
}

async function readRefSha(gitDir: string, commonDir: string, refName: string): Promise<string | undefined> {
	const normalizedRef = refName.replace(/\\/g, "/");
	if (normalizedRef.startsWith("/") || normalizedRef.split("/").includes("..")) return undefined;
	for (const base of gitDir === commonDir ? [gitDir] : [gitDir, commonDir]) {
		try {
			const raw = (await fs.readFile(path.join(base, normalizedRef), "utf8")).trim();
			if (GIT_SHA_PATTERN.test(raw)) return raw.toLowerCase();
		} catch {
			// Fall through to commonDir or packed-refs.
		}
	}
	for (const base of gitDir === commonDir ? [gitDir] : [commonDir, gitDir]) {
		try {
			const packed = await fs.readFile(path.join(base, "packed-refs"), "utf8");
			for (const line of packed.split(/\r?\n/)) {
				if (!line || line.startsWith("#") || line.startsWith("^")) continue;
				const space = line.indexOf(" ");
				if (space <= 0) continue;
				const sha = line.slice(0, space).trim();
				const ref = line.slice(space + 1).trim();
				if (ref === normalizedRef && GIT_SHA_PATTERN.test(sha)) {
					return sha.toLowerCase();
				}
			}
		} catch {
			// No packed-refs file.
		}
	}
	return undefined;
}

/** Resolve the 40-character git HEAD SHA for a `git push` command, or undefined if unavailable. */
export async function resolveGitPushHeadSha(command: string, cwd: string): Promise<string | undefined> {
	const targetDir = extractGitCommandDir(command, cwd);
	const repo = await findGitDir(targetDir);
	if (!repo) return undefined;
	try {
		const headRaw = (await fs.readFile(path.join(repo.gitDir, "HEAD"), "utf8")).trim();
		if (GIT_SHA_PATTERN.test(headRaw)) return headRaw.toLowerCase();
		if (headRaw.startsWith("ref:")) {
			const refName = headRaw.slice("ref:".length).trim();
			if (!refName) return undefined;
			return await readRefSha(repo.gitDir, repo.commonDir, refName);
		}
		return undefined;
	} catch {
		return undefined;
	}
}

function normalizeHeadSha(headSha: string | undefined): string | undefined {
	if (typeof headSha !== "string") return undefined;
	const trimmed = headSha.trim();
	return GIT_SHA_PATTERN.test(trimmed) ? trimmed.toLowerCase() : undefined;
}

/**
 * Deterministic key for an external dispatch or publication tool call.
 * Returns undefined for ordinary non-dispatch calls and for `git push` calls
 * without a resolved HEAD SHA (so legitimate repeat pushes after new commits are never permanently blocked).
 */
export function normalizeDispatchKey(
	toolName: string,
	args: unknown,
	options?: DispatchKeyOptions,
): { key: string; action: string; kind: "dispatch" | "publish"; headSha?: string } | undefined {
	if (toolName !== "bash") return undefined;
	const command = normalizeCommandString(args);
	if (!command) return undefined;
	if (READ_ONLY_CI_PATTERN.test(command) && !DISPATCH_COMMAND_PATTERN.test(command)) return undefined;
	const canonical = canonicalizeShellCommand(command);
	if (DISPATCH_COMMAND_PATTERN.test(command)) {
		return {
			key: `bash:dispatch:${createHash("sha256").update(canonical).digest("hex").slice(0, 24)}`,
			action: boundedText(command, MAX_ACTION_LENGTH),
			kind: "dispatch",
		};
	}
	if (PUBLISH_COMMAND_PATTERN.test(command)) {
		return {
			key: `bash:publish:${createHash("sha256").update(canonical).digest("hex").slice(0, 24)}`,
			action: boundedText(command, MAX_ACTION_LENGTH),
			kind: "publish",
		};
	}
	if (GIT_PUSH_COMMAND_PATTERN.test(command)) {
		const headSha = normalizeHeadSha(options?.headSha);
		if (!headSha) return undefined;
		return {
			key: `bash:push:${createHash("sha256").update(`${canonical}@${headSha}`).digest("hex").slice(0, 24)}`,
			action: boundedText(command, MAX_ACTION_LENGTH),
			kind: "publish",
			headSha,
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
	options?: DispatchKeyOptions,
): DispatchReceipt | undefined {
	if (toolName !== "bash") return undefined;
	const command = normalizeCommandString(args);
	if (!command) return undefined;
	const known = normalizeDispatchKey(toolName, args, options);
	const runUrl = GITHUB_ACTIONS_RUN_URL.exec(resultText)?.[0];
	const prUrl = GITHUB_PR_URL.exec(resultText)?.[0];

	if (!known) {
		// Custom wrapper scripts (e.g. python workflow dispatchers) may not contain literal
		// `gh workflow run`, so recognize non-read-only commands that return a concrete run URL.
		if (!runUrl || READ_ONLY_CI_PATTERN.test(command) || GIT_PUSH_COMMAND_PATTERN.test(command)) return undefined;
		const canonical = canonicalizeShellCommand(command);
		return {
			key: `bash:dispatch:${createHash("sha256").update(canonical).digest("hex").slice(0, 24)}`,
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
	const fallbackReceipt = known.headSha ? `pushed ${known.headSha.slice(0, 12)}` : "completed";
	const receipt = runUrl ?? prUrl ?? (firstLine ? boundedText(firstLine, MAX_RECEIPT_LENGTH) : fallbackReceipt);
	return {
		key: known.key,
		toolName,
		toolCallId,
		action: known.action,
		receipt,
		...(agentId ? { agentId } : {}),
		...(known.headSha ? { headSha: known.headSha } : {}),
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
		(value.agentId === undefined || typeof value.agentId === "string") &&
		(value.headSha === undefined || typeof value.headSha === "string")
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
		if (!isRecord(entry)) continue;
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
		if (!isRecord(message) || typeof message.role !== "string") continue;
		if (message.role === "assistant" && Array.isArray(message.content)) {
			for (const block of message.content) {
				if (
					isRecord(block) &&
					block.type === "toolCall" &&
					typeof block.id === "string" &&
					typeof block.name === "string"
				) {
					calls.set(block.id, { toolName: block.name, args: block.arguments });
				}
			}
			continue;
		}
		if (message.role !== "toolResult" || message.isError === true) continue;
		if (typeof message.toolCallId !== "string") continue;
		const call = calls.get(message.toolCallId);
		if (!call) continue;
		const resultText = contentText(message.content, { separator: "\n" });
		const timestamp =
			typeof message.timestamp === "number"
				? message.timestamp
				: typeof entry.timestamp === "string"
					? Date.parse(entry.timestamp) || 0
					: 0;
		const receipt = extractDispatchReceiptFromCall(
			call.toolName,
			call.args,
			resultText,
			message.toolCallId,
			timestamp,
			agentId,
		);
		if (receipt) receipts.push(receipt);
	}
	return mergeDispatchReceipts([], receipts);
}

function parseParentAmendmentDetails(
	details: unknown,
	fallbackId: string | undefined,
	fallbackTimestamp: number,
): ParentAmendment | undefined {
	if (!isRecord(details) || details.relation !== "parent") return undefined;
	const id = typeof details.id === "string" ? details.id : fallbackId;
	const from = details.from;
	const body = details.message;
	if (typeof id !== "string" || typeof from !== "string" || typeof body !== "string" || !body.trim()) {
		return undefined;
	}
	const sentAt = typeof details.sentAt === "number" ? details.sentAt : fallbackTimestamp;
	return {
		id,
		from,
		body: boundedText(body, MAX_AMENDMENT_LENGTH),
		sentAt,
	};
}

/** Extract recent verified direct-parent IRC amendments from persisted session entries. */
export function extractParentAmendments(entries: readonly SessionEntry[]): ParentAmendment[] {
	const cancelledPhases = new Set<string>();
	for (const entry of entries) {
		if (
			isRecord(entry) &&
			entry.type === "custom" &&
			entry.customType === "irc:continuation-cancelled" &&
			typeof entry.data === "string"
		) {
			cancelledPhases.add(entry.data);
		}
	}

	const amendments: ParentAmendment[] = [];
	for (const entry of entries) {
		if (!isRecord(entry)) continue;
		const entryTimestamp = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) || 0 : 0;
		if (entry.type === "custom_message" && entry.customType === "irc:incoming") {
			const amendment = parseParentAmendmentDetails(entry.details, undefined, entryTimestamp);
			if (amendment && !cancelledPhases.has(amendment.id)) {
				amendments.push(amendment);
			}
			continue;
		}
		if (entry.type === "custom" && entry.customType === "irc:continuation-phase" && isRecord(entry.data)) {
			const phaseId = typeof entry.data.phaseId === "string" ? entry.data.phaseId : undefined;
			if (phaseId && cancelledPhases.has(phaseId)) continue;
			const record = entry.data.record;
			if (!isRecord(record) || record.customType !== "irc:incoming") continue;
			const recordTimestamp = typeof record.timestamp === "number" ? record.timestamp : entryTimestamp;
			const amendment = parseParentAmendmentDetails(record.details, phaseId, recordTimestamp);
			if (amendment && !cancelledPhases.has(amendment.id)) {
				amendments.push(amendment);
			}
		}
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
	options?: DispatchKeyOptions,
): DispatchReceipt | undefined {
	if (receipts.length === 0 || toolName !== "bash") return undefined;
	const candidate = normalizeDispatchKey(toolName, args, options);
	if (candidate) {
		const exact = receipts.find(item => item.key === candidate.key);
		if (exact) return exact;
	}
	// Also match custom wrapper scripts whose canonical command hash matches a previously recorded dispatch receipt.
	const command = normalizeCommandString(args);
	if (command && !GIT_PUSH_COMMAND_PATTERN.test(command)) {
		const canonical = canonicalizeShellCommand(command);
		const wrapperKey = `bash:dispatch:${createHash("sha256").update(canonical).digest("hex").slice(0, 24)}`;
		return receipts.find(item => item.key === wrapperKey);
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
