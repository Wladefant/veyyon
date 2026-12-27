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

const SHELL_INTERPRETER_EXECUTABLES = /^(?:sh|bash|zsh|dash|ksh|pwsh|powershell)(?:\.exe)?$/i;

const SCRIPT_INTERPRETER_EXECUTABLES = /^(?:python(?:\d+(?:\.\d+)?)?|py|node|bun|deno)(?:\.exe)?$/i;

const GH_WRAPPER_SCRIPT_BASENAME = /^gh[_-](?:app|review|write|comment|post)(?:\.[a-z0-9]+)?$/i;

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

const REPO_ROOT_ENDPOINT_RE = /^repos\/[^/]+\/[^/]+$/i;

const MAX_INLINE_SCAN_DEPTH = 4;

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

type ResolvedCommand =
	| { readonly kind: "gh"; readonly args: readonly string[] }
	| { readonly kind: "wrapper"; readonly args: readonly string[] }
	| {
			readonly kind: "inline-script";
			readonly interpreter: "shell" | "script";
			readonly script: string;
	  };

function extractInlineScriptArg(
	tokens: readonly string[],
	argIdx: number,
	interpreter: "shell" | "script",
): string | undefined {
	const arg = tokens[argIdx]!;
	const lower = arg.toLowerCase();
	if (arg === "-c" || arg === "-e" || arg === "--eval" || lower === "-command" || lower === "--command") {
		const next = tokens[argIdx + 1];
		if (interpreter === "shell" && next === "--") {
			return tokens[argIdx + 2];
		}
		return next;
	}
	if (arg.startsWith("--eval=")) {
		return arg.slice("--eval=".length);
	}
	if (lower.startsWith("--command=")) {
		return arg.slice("--command=".length);
	}
	if (lower.startsWith("-command=")) {
		return arg.slice("-command=".length);
	}
	if (interpreter === "shell" && /^-[a-zA-Z]+c$/.test(arg)) {
		const next = tokens[argIdx + 1];
		if (next === "--") {
			return tokens[argIdx + 2];
		}
		return next;
	}
	if (interpreter === "script" && (arg.startsWith("-c") || arg.startsWith("-e")) && arg.length > 2) {
		return arg.slice(2);
	}
	return undefined;
}

function resolveGhOrWrapper(rawTokens: readonly string[]): ResolvedCommand | undefined {
	const tokens = stripLeadingShellWrappers(rawTokens);
	if (tokens.length === 0) return undefined;
	const first = tokens[0]!;
	const firstBase = basenameLower(first);
	if (firstBase === "eval" && tokens.length > 1) {
		return { kind: "inline-script", interpreter: "shell", script: tokens.slice(1).join(" ") };
	}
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
	const isShell = SHELL_INTERPRETER_EXECUTABLES.test(runnerBase);
	const isScript = !isShell && SCRIPT_INTERPRETER_EXECUTABLES.test(runnerBase);
	if (isShell || isScript) {
		const interpreter: "shell" | "script" = isShell ? "shell" : "script";
		let argIdx = start + 1;
		while (argIdx < tokens.length) {
			const arg = tokens[argIdx]!;
			const inlineScript = extractInlineScriptArg(tokens, argIdx, interpreter);
			if (inlineScript !== undefined) {
				return { kind: "inline-script", interpreter, script: inlineScript };
			}
			if (isScript && (runnerBase === "deno" || runnerBase === "deno.exe") && arg === "eval" && tokens[argIdx + 1]) {
				return { kind: "inline-script", interpreter: "script", script: tokens[argIdx + 1]! };
			}
			if (
				isShell &&
				(arg === "-o" || arg === "+o" || /^-[a-zA-Z]*o$/.test(arg) || arg.toLowerCase() === "-executionpolicy")
			) {
				argIdx += 2;
				continue;
			}
			if (arg === "-m" || arg === "-X" || arg === "-W" || arg === "-f" || arg.toLowerCase() === "-file") {
				const target = tokens[argIdx + 1];
				if (target && GH_WRAPPER_SCRIPT_BASENAME.test(basenameLower(target))) {
					return { kind: "wrapper", args: tokens.slice(argIdx + 2) };
				}
				argIdx += 2;
				continue;
			}
			if (arg.startsWith("-") || (isShell && arg.startsWith("+"))) {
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

interface SegmentClassification {
	readonly actions: readonly ExternalCommandAction[];
	readonly isPureNativeReadback: boolean;
}

interface ExternalCommandAnalysis {
	readonly actions: readonly ExternalCommandAction[];
	readonly hasNonReadbackSegment: boolean;
}

function isPotentialExternalCommandHead(token: string): boolean {
	const base = basenameLower(token);
	return (
		base === "gh" ||
		base === "gh.exe" ||
		base === "uv" ||
		base === "uv.exe" ||
		base === "eval" ||
		SHELL_PREFIX_WRAPPERS.has(base) ||
		base === "timeout" ||
		GH_WRAPPER_SCRIPT_BASENAME.test(base) ||
		SHELL_INTERPRETER_EXECUTABLES.test(base) ||
		SCRIPT_INTERPRETER_EXECUTABLES.test(base)
	);
}

function dedupeActions(actions: readonly ExternalCommandAction[]): ExternalCommandAction[] {
	const unique: ExternalCommandAction[] = [];
	for (const action of actions) {
		const exists = unique.some(
			existing =>
				existing.kind === action.kind &&
				existing.target.kind === action.target.kind &&
				existing.target.repo === action.target.repo &&
				existing.target.number === action.target.number &&
				existing.target.endpoint === action.target.endpoint,
		);
		if (!exists) unique.push(action);
	}
	return unique;
}

function extractScriptStatements(script: string): string[][] {
	const statements: string[][] = [];
	let current: string[] = [];
	let parenDepth = 0;
	let bracketDepth = 0;

	const pushStatement = () => {
		if (current.length > 0) {
			statements.push(current);
			current = [];
		}
	};

	for (let i = 0; i < script.length; i++) {
		const ch = script[i]!;
		if ((ch === '"' || ch === "'") && script[i + 1] === ch && script[i + 2] === ch) {
			const quote = ch;
			i += 3;
			let lit = "";
			while (i < script.length) {
				if (script[i] === "\\" && i + 1 < script.length) {
					lit += script[i + 1]!;
					i += 2;
					continue;
				}
				if (script[i] === quote && script[i + 1] === quote && script[i + 2] === quote) {
					i += 2;
					break;
				}
				lit += script[i]!;
				i++;
			}
			if (lit.length > 0) current.push(lit);
			continue;
		}
		if (ch === '"' || ch === "'" || ch === "`") {
			const quote = ch;
			i++;
			let lit = "";
			while (i < script.length && script[i] !== quote) {
				if (script[i] === "\\" && i + 1 < script.length) {
					lit += script[i + 1]!;
					i += 2;
					continue;
				}
				lit += script[i]!;
				i++;
			}
			if (lit.length > 0) current.push(lit);
			continue;
		}
		if (ch === "(") {
			parenDepth++;
			continue;
		}
		if (ch === ")") {
			if (parenDepth > 0) parenDepth--;
			continue;
		}
		if (ch === "[") {
			bracketDepth++;
			continue;
		}
		if (ch === "]") {
			if (bracketDepth > 0) bracketDepth--;
			continue;
		}
		if ((ch === ";" || ch === "\n") && parenDepth === 0 && bracketDepth === 0) {
			pushStatement();
		}
	}
	pushStatement();
	return statements;
}

function scanInlineScriptWrites(
	script: string,
	interpreter: "shell" | "script",
	depth: number,
): ExternalCommandAction[] {
	if (depth >= MAX_INLINE_SCAN_DEPTH || script.trim().length === 0) return [];
	const writes: ExternalCommandAction[] = [];
	const collectWrites = (actions: readonly ExternalCommandAction[]) => {
		for (const action of actions) {
			if (action.kind === "write") writes.push(action);
		}
	};

	if (interpreter === "shell") {
		for (const segment of tokenizeShellSegments(script)) {
			collectWrites(classifySegment(segment, depth + 1).actions);
		}
		return dedupeActions(writes);
	}

	// Scripting interpreter (python -c, node -e, bun -e, deno eval):
	// scan both string literals containing shell commands and argv-array string sequences.
	for (const literals of extractScriptStatements(script)) {
		for (const literal of literals) {
			if (/\s/.test(literal)) {
				for (const segment of tokenizeShellSegments(literal)) {
					collectWrites(classifySegment(segment, depth + 1).actions);
				}
			}
		}
		for (let i = 0; i < literals.length; i++) {
			if (!isPotentialExternalCommandHead(literals[i]!)) continue;
			collectWrites(classifySegment(literals.slice(i), depth + 1).actions);
		}
	}
	return dedupeActions(writes);
}

function classifyDirectCommand(kind: "gh" | "wrapper", args: readonly string[]): ExternalCommandAction | undefined {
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

function classifySegment(rawTokens: readonly string[], depth = 0): SegmentClassification {
	const resolved = resolveGhOrWrapper(rawTokens);
	if (!resolved) {
		return { actions: [], isPureNativeReadback: false };
	}
	if (resolved.kind === "inline-script") {
		return {
			actions: scanInlineScriptWrites(resolved.script, resolved.interpreter, depth),
			isPureNativeReadback: false,
		};
	}
	const action = classifyDirectCommand(resolved.kind, resolved.args);
	if (!action) {
		return { actions: [], isPureNativeReadback: false };
	}
	return {
		actions: [action],
		isPureNativeReadback: resolved.kind === "gh" && action.kind === "native-readback",
	};
}

function analyzeExternalBashCommand(command: string): ExternalCommandAnalysis {
	const segments = tokenizeShellSegments(command);
	const actions: ExternalCommandAction[] = [];
	let hasNonReadbackSegment = segments.length === 0;
	for (const segment of segments) {
		const classified = classifySegment(segment, 0);
		actions.push(...classified.actions);
		if (!classified.isPureNativeReadback) {
			hasNonReadbackSegment = true;
		}
	}
	return { actions, hasNonReadbackSegment };
}

/** Classify every external GitHub write and native readback segment in a bash command. */
export function classifyExternalBashActions(command: string): ExternalCommandAction[] {
	return [...analyzeExternalBashCommand(command).actions];
}

/** True when any segment in `command` performs an external GitHub write. */
export function isExternalWriteBashCommand(command: string): boolean {
	return analyzeExternalBashCommand(command).actions.some(action => action.kind === "write");
}

/**
 * Whether two external targets may refer to the same GitHub resource.
 * Conservative by design so ambiguous retries to a pending write remain blocked.
 */
export function externalTargetsOverlap(pending: ExternalWriteTarget, candidateWrite: ExternalWriteTarget): boolean {
	if (pending.repo && candidateWrite.repo && pending.repo !== candidateWrite.repo) return false;
	if (pending.kind === "api" || candidateWrite.kind === "api") {
		if (pending.endpoint && candidateWrite.endpoint && pending.endpoint !== candidateWrite.endpoint) {
			return (
				pending.endpoint.startsWith(candidateWrite.endpoint) || candidateWrite.endpoint.startsWith(pending.endpoint)
			);
		}
		return true;
	}
	if (pending.kind !== candidateWrite.kind) {
		// GitHub pull requests and issues share a number namespace (PR comments use `/issues/<N>/comments`).
		if (pending.number !== undefined && candidateWrite.number !== undefined) {
			return pending.number === candidateWrite.number;
		}
		return false;
	}
	if (pending.number !== undefined && candidateWrite.number !== undefined) {
		return pending.number === candidateWrite.number;
	}
	return true;
}

function isApiEndpointMatchForReadback(pendingEndpoint: string, readbackEndpoint: string): boolean {
	if (pendingEndpoint === readbackEndpoint) return true;
	if (readbackEndpoint.startsWith(`${pendingEndpoint}/`)) return true;
	if (pendingEndpoint.startsWith(`${readbackEndpoint}/`) && !REPO_ROOT_ENDPOINT_RE.test(readbackEndpoint)) {
		return true;
	}
	return false;
}

/**
 * Whether a completed native GitHub readback is specific enough to verify and clear
 * a pending empty-output external write latch.
 *
 * Unlike {@link externalTargetsOverlap} (which stays conservative to block ambiguous retries),
 * readback clearing is strict: unrelated API endpoints (`user`, `rate_limit`, `graphql`,
 * `repos/.../branches`), unnumbered list commands (`gh pr list`), and repo-less cross-repo
 * reads cannot clear a specific pending latch.
 */
export function canReadbackClearPending(pending: ExternalWriteTarget, readback: ExternalWriteTarget): boolean {
	if (pending.repo) {
		if (!readback.repo || readback.repo !== pending.repo) return false;
	}

	if (pending.kind === "pr" || pending.kind === "issue") {
		if (pending.number !== undefined) {
			if (readback.kind !== "pr" && readback.kind !== "issue") return false;
			return readback.number === pending.number;
		}
		if (readback.kind === pending.kind) return true;
		if (readback.kind === "api" && readback.endpoint) {
			const collection = pending.kind === "pr" ? "pulls" : "issues";
			if (pending.repo) {
				return readback.endpoint === `repos/${pending.repo}/${collection}`;
			}
			return new RegExp(`^repos/[^/]+/[^/]+/${collection}$`, "i").test(readback.endpoint);
		}
		return false;
	}

	if (readback.kind !== "api") return false;
	if (pending.endpoint) {
		if (!readback.endpoint) return false;
		return isApiEndpointMatchForReadback(pending.endpoint, readback.endpoint);
	}
	if (!readback.endpoint) return false;
	return readback.endpoint !== "user" && readback.endpoint !== "rate_limit" && readback.endpoint !== "graphql";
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
	const { actions, hasNonReadbackSegment } = analyzeExternalBashCommand(command);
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

	if (!hasNonReadbackSegment && writes.length === 0 && readbacks.length > 0 && hasOutput) {
		const guard = session.externalWriteReadbackGuard;
		if (!guard || guard.pending.length === 0) return undefined;
		guard.pending = guard.pending.filter(
			entry => !readbacks.every(readback => canReadbackClearPending(entry.target, readback.target)),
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
	options: { isExternalWrite: boolean; abortMessage?: string },
): void {
	if (signal?.aborted) {
		throw new ToolAbortError(options.abortMessage);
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
