/**
 * Per-session runtime guards for external GitHub writes and stopped/stale callers.
 *
 * Two failure modes motivate this module (Refs #1101):
 *
 * 1. Empty-output external writes (retry before native readback):
 *    A GitHub write command or wrapper (`gh pr review`, `gh_app.py`, `gh api -X POST`, …)
 *    can succeed with exit code 0 and empty stdout/stderr. Treating that silence as
 *    "no write occurred" and retrying or submitting edited wording creates duplicate
 *    external reviews/comments. When an external write exits 0 with empty output, this
 *    guard records the target as requiring a native GitHub readback (`gh pr view`,
 *    `gh api` GET, … with non-empty exit-0 output) and refuses subsequent writes to any
 *    overlapping target until that native readback completes.
 *
 * 2. Stopped or stale child writes:
 *    A child lane that has been fenced for cancellation, aborted, placed in abort
 *    settlement, disposed, or displaced from its registry ownership slot must never
 *    execute further external writes (and a stopped/fenced session must never run
 *    further commands at all).
 */

import * as path from "node:path";
import type { ToolSession } from "..";
import { parseIssueUrl, parsePrUrl } from "../web/gh-url";
import { ToolAbortError, ToolError } from "./tool-errors";

export type ExternalWriteTargetKind = "pr" | "issue" | "api";

export interface ExternalWriteTarget {
	readonly kind: ExternalWriteTargetKind;
	readonly repo?: string;
	readonly number?: number;
	readonly endpoint?: string;
}

export interface PendingExternalWriteReadback {
	readonly target: ExternalWriteTarget;
	readonly command: string;
	readonly recordedAt: number;
}

/** Per-session state slot held on {@link ToolSession}. */
export interface ExternalWriteReadbackGuard {
	pending: PendingExternalWriteReadback[];
}

export interface ExternalCommandAction {
	readonly kind: "write" | "native-readback";
	readonly target: ExternalWriteTarget;
}

interface ExternalWriteReadbackGuardOwner {
	externalWriteReadbackGuard?: ExternalWriteReadbackGuard;
}

export const EMPTY_EXTERNAL_WRITE_NOTICE =
	"[External write exited 0 with empty output — outcome is inconclusive, not proof that no write occurred. " +
	"Perform a native GitHub readback (e.g. `gh pr view` or `gh api` GET) before any retry or edit.]";

const MUTATING_PR_SUBCMDS: ReadonlySet<string> = new Set([
	"review",
	"comment",
	"edit",
	"close",
	"reopen",
	"merge",
	"ready",
	"create",
]);

const READONLY_PR_SUBCMDS: ReadonlySet<string> = new Set(["view", "list", "diff", "checks", "status"]);

const MUTATING_ISSUE_SUBCMDS: ReadonlySet<string> = new Set([
	"comment",
	"edit",
	"close",
	"reopen",
	"create",
	"delete",
	"transfer",
]);

const READONLY_ISSUE_SUBCMDS: ReadonlySet<string> = new Set(["view", "list", "status"]);

const WRAPPER_DIRECT_WRITE_SUBCMDS: ReadonlySet<string> = new Set([
	"review",
	"post-review",
	"submit-review",
	"dismiss-review",
	"approve",
	"request-changes",
	"comment",
	"post-comment",
	"edit",
	"merge",
	"close",
	"reopen",
	"create",
	"write",
	"submit",
	"post",
	"dismiss",
]);

const WRAPPER_DIRECT_READ_SUBCMDS: ReadonlySet<string> = new Set([
	"view",
	"list",
	"get",
	"read",
	"status",
	"diff",
	"checks",
	"help",
	"version",
]);

const MUTATING_HTTP_METHODS: ReadonlySet<string> = new Set(["POST", "PUT", "PATCH", "DELETE"]);

const GH_API_BODY_FLAGS: ReadonlySet<string> = new Set(["-f", "--raw-field", "-F", "--field", "--input"]);

const GH_VALUE_FLAGS: ReadonlySet<string> = new Set([
	"-m",
	"--milestone",
	"-t",
	"--title",
	"-b",
	"--body",
	"-F",
	"--body-file",
	"-a",
	"--assignee",
	"--add-assignee",
	"--remove-assignee",
	"-l",
	"--label",
	"--add-label",
	"--remove-label",
	"-p",
	"--project",
	"--add-project",
	"--remove-project",
	"--add-reviewer",
	"--remove-reviewer",
	"-B",
	"--base",
	"-H",
	"--head",
	"-c",
	"--comment",
	"-r",
	"--reason",
	"--branch",
	"--subject",
	"--match-head-commit",
	"--author-email",
	"--event",
	"--commit-id",
	"--state",
	"--json",
	"--jq",
	"--template",
	"--limit",
]);

const SHELL_PREFIX_WRAPPERS: ReadonlySet<string> = new Set(["env", "command", "exec", "nohup"]);

const INTERPRETER_EXECUTABLES =
	/^(?:python(?:\d+(?:\.\d+)?)?|py|node|bun|deno|sh|bash|zsh|pwsh|powershell)(?:\.exe)?$/i;

const GH_WRAPPER_SCRIPT_BASENAME = /^gh[_-](?:app|review|write|comment|post)(?:\.[a-z0-9]+)?$/i;

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** Lazily create the per-session guard, mirroring `getNoopLoopGuard`. */
export function getExternalWriteReadbackGuard(session: ExternalWriteReadbackGuardOwner): ExternalWriteReadbackGuard {
	if (!session.externalWriteReadbackGuard) {
		session.externalWriteReadbackGuard = { pending: [] };
	}
	return session.externalWriteReadbackGuard;
}

function basenameLower(token: string): string {
	const normalized = token.replaceAll("\\", "/");
	return path.posix.basename(normalized).toLowerCase();
}

function normalizeRepo(repo: string | undefined): string | undefined {
	if (!repo) return undefined;
	const trimmed = repo
		.trim()
		.replace(/^https?:\/\/[^/]+\//i, "")
		.replace(/\.git$/i, "")
		.replace(/\/+$/, "");
	return trimmed.length > 0 ? trimmed.toLowerCase() : undefined;
}

function parsePositiveInt(value: string | undefined): number | undefined {
	if (!value || !/^\d+$/.test(value)) return undefined;
	const num = Number(value);
	return Number.isSafeInteger(num) && num > 0 ? num : undefined;
}

/**
 * Split a shell command into segments (`;`, `&&`, `||`, `|`, `&`, newlines, parens)
 * and unquoted word tokens. Conservative by design: keeps simple POSIX quoting and
 * backslash escapes without trying to evaluate arbitrary shell programs.
 */
function tokenizeShellSegments(command: string): string[][] {
	const segments: string[][] = [];
	let current: string[] = [];
	let buffer = "";
	let inSingle = false;
	let inDouble = false;

	const pushBuffer = () => {
		if (buffer.length > 0) {
			current.push(buffer);
			buffer = "";
		}
	};
	const pushSegment = () => {
		pushBuffer();
		if (current.length > 0) segments.push(current);
		current = [];
	};

	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		if (inSingle) {
			if (ch === "'") {
				inSingle = false;
				continue;
			}
			buffer += ch;
			continue;
		}
		if (inDouble) {
			if (ch === "\\" && i + 1 < command.length) {
				const next = command[i + 1];
				if (next === '"' || next === "\\" || next === "$" || next === "`") {
					buffer += next;
					i++;
					continue;
				}
			}
			if (ch === '"') {
				inDouble = false;
				continue;
			}
			buffer += ch;
			continue;
		}
		if (ch === "'") {
			inSingle = true;
			continue;
		}
		if (ch === '"') {
			inDouble = true;
			continue;
		}
		if (ch === "\\" && i + 1 < command.length) {
			buffer += command[i + 1];
			i++;
			continue;
		}
		if (ch === " " || ch === "\t" || ch === "\r") {
			pushBuffer();
			continue;
		}
		if (ch === "\n" || ch === ";" || ch === "&" || ch === "|" || ch === "(" || ch === ")") {
			pushSegment();
			continue;
		}
		buffer += ch;
	}
	pushSegment();
	return segments;
}

function stripLeadingShellWrappers(tokens: readonly string[]): string[] {
	let idx = 0;
	while (idx < tokens.length) {
		const token = tokens[idx]!;
		if (ENV_ASSIGNMENT_RE.test(token)) {
			idx++;
			continue;
		}
		const base = basenameLower(token);
		if (SHELL_PREFIX_WRAPPERS.has(base)) {
			idx++;
			// Skip short flags on `env` (e.g. `env -i FOO=1 cmd`) and `env -u VAR`
			while (idx < tokens.length) {
				const arg = tokens[idx]!;
				if (arg === "-u" || arg === "--unset" || arg === "-C" || arg === "--chdir") {
					idx += 2;
					continue;
				}
				if (arg.startsWith("-") || ENV_ASSIGNMENT_RE.test(arg)) {
					idx++;
					continue;
				}
				break;
			}
			continue;
		}
		if (base === "timeout" && idx + 1 < tokens.length) {
			idx++;
			while (idx < tokens.length && tokens[idx]!.startsWith("-")) idx++;
			if (idx < tokens.length) idx++; // skip duration
			continue;
		}
		break;
	}
	return tokens.slice(idx);
}

interface ResolvedCommand {
	readonly kind: "gh" | "wrapper";
	readonly args: readonly string[];
}

function resolveGhOrWrapper(rawTokens: readonly string[]): ResolvedCommand | undefined {
	const tokens = stripLeadingShellWrappers(rawTokens);
	if (tokens.length === 0) return undefined;
	const first = tokens[0]!;
	const firstBase = basenameLower(first);
	if (firstBase === "gh" || firstBase === "gh.exe") {
		return { kind: "gh", args: tokens.slice(1) };
	}
	if (GH_WRAPPER_SCRIPT_BASENAME.test(firstBase)) {
		return { kind: "wrapper", args: tokens.slice(1) };
	}
	// Handle `uv run [--...] [python] gh_app.py ...`
	let start = 0;
	if ((firstBase === "uv" || firstBase === "uv.exe") && tokens[1] === "run") {
		start = 2;
		while (start < tokens.length && tokens[start]!.startsWith("-")) {
			const flag = tokens[start]!;
			start += flag === "--with" || flag === "--python" || flag === "--project" || flag === "--directory" ? 2 : 1;
		}
	}
	const runner = tokens[start];
	if (!runner) return undefined;
	const runnerBase = basenameLower(runner);
	if (GH_WRAPPER_SCRIPT_BASENAME.test(runnerBase)) {
		return { kind: "wrapper", args: tokens.slice(start + 1) };
	}
	if (INTERPRETER_EXECUTABLES.test(runnerBase)) {
		let argIdx = start + 1;
		while (argIdx < tokens.length) {
			const arg = tokens[argIdx]!;
			if (arg === "-c" || arg === "-e" || arg === "--eval") return undefined;
			if (arg === "-m" || arg === "-X" || arg === "-W" || arg === "-File" || arg === "-f") {
				const target = tokens[argIdx + 1];
				if (target && GH_WRAPPER_SCRIPT_BASENAME.test(basenameLower(target))) {
					return { kind: "wrapper", args: tokens.slice(argIdx + 2) };
				}
				argIdx += 2;
				continue;
			}
			if (arg.startsWith("-")) {
				argIdx++;
				continue;
			}
			if (GH_WRAPPER_SCRIPT_BASENAME.test(basenameLower(arg))) {
				return { kind: "wrapper", args: tokens.slice(argIdx + 1) };
			}
			return undefined;
		}
	}
	return undefined;
}

function extractSubjectTarget(subject: "pr" | "issue", args: readonly string[]): { repo?: string; number?: number } {
	let repo: string | undefined;
	let number: number | undefined;
	for (let i = 0; i < args.length; i++) {
		const token = args[i]!;
		if (token === "-R" || token === "--repo" || token === "--repository") {
			repo = normalizeRepo(args[i + 1]);
			i++;
			continue;
		}
		if (token.startsWith("--repo=")) {
			repo = normalizeRepo(token.slice("--repo=".length));
			continue;
		}
		if (token.startsWith("--repository=")) {
			repo = normalizeRepo(token.slice("--repository=".length));
			continue;
		}
		if (token === "--pr" || token === "--pull" || token === "--issue" || token === "--number") {
			number ??= parsePositiveInt(args[i + 1]);
			i++;
			continue;
		}
		for (const prefix of ["--pr=", "--pull=", "--issue=", "--number="]) {
			if (token.startsWith(prefix)) {
				number ??= parsePositiveInt(token.slice(prefix.length));
			}
		}
	}

	if (number === undefined) {
		for (let i = 0; i < args.length; i++) {
			const token = args[i]!;
			if (
				token === "-R" ||
				token === "--repo" ||
				token === "--repository" ||
				token === "--pr" ||
				token === "--pull" ||
				token === "--issue" ||
				token === "--number" ||
				GH_VALUE_FLAGS.has(token)
			) {
				i++;
				continue;
			}
			if (token.startsWith("-")) continue;
			const direct = parsePositiveInt(token);
			if (direct !== undefined) {
				number = direct;
				break;
			}
			try {
				if (subject === "pr") {
					const parsed = parsePrUrl(token);
					if (parsed.prNumber !== undefined && parsed.prNumber > 0) {
						number = parsed.prNumber;
						if (parsed.repo) repo = normalizeRepo(parsed.repo);
						break;
					}
				} else {
					const parsed = parseIssueUrl(token);
					if (parsed.issueNumber !== undefined && parsed.issueNumber > 0) {
						number = parsed.issueNumber;
						if (parsed.repo) repo = normalizeRepo(parsed.repo);
						break;
					}
				}
			} catch {
				// Not a GitHub URL; keep scanning positional args.
			}
		}
	}
	return { ...(repo ? { repo } : {}), ...(number !== undefined ? { number } : {}) };
}

function classifyApiAction(args: readonly string[], isNativeGh: boolean): ExternalCommandAction | undefined {
	let method: string | undefined;
	let hasBodyFlag = false;
	let hasGraphqlMutation = false;
	let endpoint: string | undefined;
	let repoHint: string | undefined;

	for (let i = 0; i < args.length; i++) {
		const token = args[i]!;
		if (token === "-X" || token === "--method") {
			method = args[i + 1]?.toUpperCase();
			i++;
			continue;
		}
		if (token.startsWith("--method=")) {
			method = token.slice("--method=".length).toUpperCase();
			continue;
		}
		if (token === "-R" || token === "--repo" || token === "--repository") {
			repoHint = normalizeRepo(args[i + 1]);
			i++;
			continue;
		}
		if (token.startsWith("--repo=")) {
			repoHint = normalizeRepo(token.slice("--repo=".length));
			continue;
		}
		if (GH_API_BODY_FLAGS.has(token)) {
			hasBodyFlag = true;
			const val = args[i + 1] ?? "";
			if (/\bmutation\b/i.test(val)) hasGraphqlMutation = true;
			i++;
			continue;
		}
		if (
			token.startsWith("-f") ||
			token.startsWith("-F") ||
			token.startsWith("--field=") ||
			token.startsWith("--raw-field=") ||
			token.startsWith("--input=")
		) {
			hasBodyFlag = true;
			if (/\bmutation\b/i.test(token)) hasGraphqlMutation = true;
			continue;
		}
		if (
			token === "-H" ||
			token === "--header" ||
			token === "-q" ||
			token === "--jq" ||
			token === "-t" ||
			token === "--template" ||
			token === "--hostname" ||
			token === "--cache"
		) {
			i++;
			continue;
		}
		if (token.startsWith("-")) continue;
		if (!endpoint) {
			endpoint = token;
		}
	}

	const normalizedEndpoint = endpoint
		?.replace(/^https?:\/\/[^/]+/i, "")
		.replace(/^\/+/, "")
		.split(/[?#]/)[0];
	const isGraphql = normalizedEndpoint?.toLowerCase() === "graphql";
	const isWrite = isGraphql
		? hasGraphqlMutation || args.some(arg => arg === "--input" || arg.startsWith("--input="))
		: method !== undefined
			? MUTATING_HTTP_METHODS.has(method)
			: hasBodyFlag;

	if (!isWrite && !isNativeGh) return undefined;

	const target = targetFromApiEndpoint(normalizedEndpoint, repoHint);
	return { kind: isWrite ? "write" : "native-readback", target };
}

function targetFromApiEndpoint(endpoint: string | undefined, repoHint: string | undefined): ExternalWriteTarget {
	if (endpoint) {
		const prMatch = /^repos\/([^/]+\/[^/]+)\/pulls\/(\d+)(?:\/|$)/i.exec(endpoint);
		if (prMatch) {
			return { kind: "pr", repo: prMatch[1]!.toLowerCase(), number: Number(prMatch[2]) };
		}
		const issueMatch = /^repos\/([^/]+\/[^/]+)\/issues\/(\d+)(?:\/|$)/i.exec(endpoint);
		if (issueMatch) {
			return { kind: "issue", repo: issueMatch[1]!.toLowerCase(), number: Number(issueMatch[2]) };
		}
		const repoMatch = /^repos\/([^/]+\/[^/]+)(?:\/|$)/i.exec(endpoint);
		if (repoMatch) {
			return { kind: "api", repo: repoMatch[1]!.toLowerCase(), endpoint: endpoint.toLowerCase() };
		}
	}
	return {
		kind: "api",
		...(repoHint ? { repo: repoHint } : {}),
		...(endpoint ? { endpoint: endpoint.toLowerCase() } : {}),
	};
}

function classifySegment(rawTokens: readonly string[]): ExternalCommandAction | undefined {
	const resolved = resolveGhOrWrapper(rawTokens);
	if (!resolved) return undefined;
	const { kind, args } = resolved;
	const isNativeGh = kind === "gh";
	const first = args[0]?.toLowerCase();
	if (!first) return undefined;

	if (first === "api") {
		return classifyApiAction(args.slice(1), isNativeGh);
	}
	if (first === "pr") {
		const subcmd = args[1]?.toLowerCase();
		if (!subcmd) return undefined;
		const targetInfo = extractSubjectTarget("pr", args.slice(2));
		if (MUTATING_PR_SUBCMDS.has(subcmd)) {
			return { kind: "write", target: { kind: "pr", ...targetInfo } };
		}
		if (isNativeGh && READONLY_PR_SUBCMDS.has(subcmd)) {
			return { kind: "native-readback", target: { kind: "pr", ...targetInfo } };
		}
		return undefined;
	}
	if (first === "issue") {
		const subcmd = args[1]?.toLowerCase();
		if (!subcmd) return undefined;
		const targetInfo = extractSubjectTarget("issue", args.slice(2));
		if (MUTATING_ISSUE_SUBCMDS.has(subcmd)) {
			return { kind: "write", target: { kind: "issue", ...targetInfo } };
		}
		if (isNativeGh && READONLY_ISSUE_SUBCMDS.has(subcmd)) {
			return { kind: "native-readback", target: { kind: "issue", ...targetInfo } };
		}
		return undefined;
	}
	if (!isNativeGh) {
		if (WRAPPER_DIRECT_READ_SUBCMDS.has(first) || first === "--help" || first === "-h" || first === "--version") {
			return undefined;
		}
		if (WRAPPER_DIRECT_WRITE_SUBCMDS.has(first)) {
			const hasIssueFlag = args.some(arg => arg === "--issue" || arg.startsWith("--issue="));
			const subject: "pr" | "issue" = hasIssueFlag ? "issue" : "pr";
			const targetInfo = extractSubjectTarget(subject, args.slice(1));
			return { kind: "write", target: { kind: subject, ...targetInfo } };
		}
	}
	return undefined;
}

/** Classify every external GitHub write and native readback segment in a bash command. */
export function classifyExternalBashActions(command: string): ExternalCommandAction[] {
	const actions: ExternalCommandAction[] = [];
	for (const segment of tokenizeShellSegments(command)) {
		const action = classifySegment(segment);
		if (action) actions.push(action);
	}
	return actions;
}

/** True when any segment in `command` performs an external GitHub write. */
export function isExternalWriteBashCommand(command: string): boolean {
	return classifyExternalBashActions(command).some(action => action.kind === "write");
}

/** Whether two external targets may refer to the same GitHub resource. */
export function externalTargetsOverlap(a: ExternalWriteTarget, b: ExternalWriteTarget): boolean {
	if (a.repo && b.repo && a.repo !== b.repo) return false;
	if (a.kind === "api" || b.kind === "api") {
		if (a.endpoint && b.endpoint && a.endpoint !== b.endpoint) {
			return a.endpoint.startsWith(b.endpoint) || b.endpoint.startsWith(a.endpoint);
		}
		return true;
	}
	if (a.kind !== b.kind) {
		// GitHub pull requests and issues share a number namespace (PR comments use `/issues/<N>/comments`).
		if (a.number !== undefined && b.number !== undefined) {
			return a.number === b.number;
		}
		return false;
	}
	if (a.number !== undefined && b.number !== undefined) {
		return a.number === b.number;
	}
	return true;
}

function formatTargetSummary(target: ExternalWriteTarget): string {
	const repoPrefix = target.repo ? `${target.repo}` : "current repo";
	if (target.kind === "pr") {
		return target.number !== undefined ? `PR #${target.number} (${repoPrefix})` : `PR (${repoPrefix})`;
	}
	if (target.kind === "issue") {
		return target.number !== undefined ? `issue #${target.number} (${repoPrefix})` : `issue (${repoPrefix})`;
	}
	return target.endpoint ? `API ${target.endpoint}` : `API (${repoPrefix})`;
}

/**
 * Refuse a retry or follow-up external write while a prior empty-output external write
 * to an overlapping target has not been verified via native GitHub readback.
 */
export function checkExternalWriteBeforeExecution(
	session: ExternalWriteReadbackGuardOwner,
	command: string,
): string | undefined {
	const guard = session.externalWriteReadbackGuard;
	if (!guard || guard.pending.length === 0) return undefined;
	const actions = classifyExternalBashActions(command);
	for (const action of actions) {
		if (action.kind !== "write") continue;
		const blocker = guard.pending.find(entry => externalTargetsOverlap(entry.target, action.target));
		if (blocker) {
			return (
				`Refused: previous external write to ${formatTargetSummary(blocker.target)} exited 0 with empty output, ` +
				"which is inconclusive and does not prove no write occurred. Perform a native GitHub readback " +
				"(e.g. `gh pr view` or `gh api` GET) before any retry or edit."
			);
		}
	}
	return undefined;
}

/**
 * Record the completed outcome of a bash command:
 * - Exit 0 + empty output on an external write arms the pending native-readback requirement
 *   and returns a notice warning that empty output is inconclusive.
 * - Exit 0 + non-empty output on a native `gh` readback clears matching pending targets.
 */
export function recordExternalWriteOutcome(
	session: ExternalWriteReadbackGuardOwner,
	command: string,
	outcome: { exitCode: number | undefined; outputText: string },
): string | undefined {
	if (outcome.exitCode !== 0) return undefined;
	const actions = classifyExternalBashActions(command);
	if (actions.length === 0) return undefined;

	const hasOutput = outcome.outputText.trim().length > 0;
	const writes = actions.filter(action => action.kind === "write");
	const readbacks = actions.filter(action => action.kind === "native-readback");

	if (writes.length > 0 && !hasOutput) {
		const guard = getExternalWriteReadbackGuard(session);
		const now = Date.now();
		for (const write of writes) {
			const exists = guard.pending.some(
				entry =>
					entry.target.kind === write.target.kind &&
					entry.target.repo === write.target.repo &&
					entry.target.number === write.target.number &&
					entry.target.endpoint === write.target.endpoint,
			);
			if (!exists) {
				guard.pending.push({ target: write.target, command, recordedAt: now });
			}
		}
		return EMPTY_EXTERNAL_WRITE_NOTICE;
	}

	if (writes.length === 0 && readbacks.length > 0 && hasOutput) {
		const guard = session.externalWriteReadbackGuard;
		if (!guard || guard.pending.length === 0) return undefined;
		guard.pending = guard.pending.filter(
			entry => !readbacks.some(readback => externalTargetsOverlap(entry.target, readback.target)),
		);
	}
	return undefined;
}

/**
 * Enforce live caller ownership and stop state before executing a command or external write.
 *
 * - An already-aborted signal always fails with {@link ToolAbortError}.
 * - A session fenced for cancellation, an aborted registry actor, or an actor whose
 *   cancellation is settling is always refused before spawning.
 * - For external writes, disposed sessions, displaced owners (`ref.session !== owner`),
 *   parked sessions, and unregistered child sessions (`taskDepth > 0`) are also refused.
 */
export function assertCallerExecutionAllowed(
	session: ToolSession,
	signal: AbortSignal | undefined,
	options: { isExternalWrite: boolean },
): void {
	if (signal?.aborted) {
		throw new ToolAbortError();
	}
	const owner = session.getOwningAgentSession?.();
	if (owner?.isTurnsFencedForCancellation) {
		throw new ToolError("Refused: agent session has been stopped and cannot execute further commands.");
	}
	if (options.isExternalWrite && owner?.isDisposed) {
		throw new ToolError("Refused: agent session is disposed and cannot perform external writes.");
	}
	const registry = session.agentRegistry;
	const agentId = session.getAgentId?.();
	if (!owner || !registry || !agentId) return;

	const ref = registry.get(agentId);
	if (ref) {
		if (ref.status === "aborted") {
			throw new ToolError(`Refused: agent "${agentId}" is stopped (aborted) and cannot execute further commands.`);
		}
		if (ref.abortSettling) {
			throw new ToolError(
				`Refused: agent "${agentId}" cancellation is in progress and cannot execute further commands.`,
			);
		}
		if (options.isExternalWrite) {
			if (ref.session !== null && ref.session !== owner) {
				throw new ToolError(
					`Refused: ownership for agent "${agentId}" changed; stale session cannot perform external writes.`,
				);
			}
			if (ref.status === "parked" && ref.session === null) {
				throw new ToolError(
					`Refused: agent "${agentId}" is parked and no longer owns a live session for external writes.`,
				);
			}
		}
		return;
	}

	if (options.isExternalWrite && (session.taskDepth ?? 0) > 0) {
		throw new ToolError(
			`Refused: child agent "${agentId}" is no longer registered and cannot perform external writes.`,
		);
	}
}
