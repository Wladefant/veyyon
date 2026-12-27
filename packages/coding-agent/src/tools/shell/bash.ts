import * as fs from "node:fs";
import * as os from "node:os";
import { join } from "node:path";
import type {
	AgentTool,
	AgentToolContext,
	AgentToolResult,
	AgentToolUpdateCallback,
	ToolApprovalDecision,
} from "@veyyon/agent-core";
import { type } from "@veyyon/ai/utils/schema/arktype";
import { toolSchema } from "@veyyon/ai/utils/schema/tool-schema";
import type {
	ClientBridgeTerminalExitStatus,
	ClientBridgeTerminalHandle,
	ClientBridgeTerminalOutput,
} from "@veyyon/kernel/session/client-bridge";
import { errorMessage, isEnoent, logger, normalizePathForComparison, prompt, settleWithin } from "@veyyon/utils";
import { getGlobalConfigRootDir } from "@veyyon/utils/config-root";
import { SIGNAL_EXIT_BASE, signalNumber } from "@veyyon/utils/signal-exit";
import { resolveAutoBackgroundWaitMs } from "../../async/auto-background";
import type { AsyncJobManager } from "../../async/job-manager";

import { type BashResult, executeBash } from "../../exec/bash-executor";
import { appendNotice, formatExitCodeNotice } from "../../exec/exit-notice";
import { buildNonInteractiveEnv } from "../../exec/non-interactive-env";
import type { ExtensionTerminalCapability } from "../../extensibility/terminal-capability";
import { InternalUrlRouter } from "../../internal-urls";
import { toolsPrompts } from "../../prompts/tools/rows";
import { BLOCKED_OUTPUT_RECORD, ProducerOutputGuard } from "../../secrets/producer-output";
import { type SessionCpuLimit, sessionBudgetLimits, sessionCpuLimit } from "../../session/cpu-limit";
import {
	artifactFooter,
	DEFAULT_MAX_BYTES,
	enforceInlineByteCap,
	type OutputSummary,
	streamTailUpdates,
	TailBuffer,
} from "../../session/streaming-output";
import { statementById } from "../../system-prompt-builder/statement-registry";
// The owner, not the local `../tui` barrel, which re-exports `./file-list` and through it the theme engine.
import type { ToolSession } from "..";
import { truncateForPrompt } from "../core/approval";
import {
	assertCallerExecutionAllowed,
	checkExternalWriteBeforeExecution,
	isExternalWriteBashCommand,
	recordExternalWriteOutcome,
} from "../core/external-write-readback-guard";
import { invalidateGithubCacheForBashCommand } from "../core/gh-cache-invalidation";
import { inlineBudgetFor, inlineOutputPricing, saveOutputArtifact } from "../core/output-artifact";
import { foldToolOutputBookkeeping } from "../core/output-fold";
import { formatArtifactErrorNotice, type OutputMeta, resolveOutputSinkArtifactMaxBytes } from "../core/output-meta";
import { resolveToCwd } from "../core/path-utils";
import { checkPolysimMainDenial } from "../core/polysim-main-guard";
import { DEFAULT_TERMINAL_PREVIEW_LINES, shortenPath } from "../core/render-utils";
import { ToolAbortError, ToolError } from "../core/tool-errors";
import { toolResult } from "../core/tool-result";
import { clampTimeout, describeTimeoutParam, formatTimeoutClampNotice } from "../core/tool-timeouts";
import { bashApprovalPattern } from "./bash-approval-pattern";
import { RESERVED_CALLER_ENV_KEYS, resolveBashCallerEnv } from "./bash-caller-attestation";
import { registerForegroundBashWait } from "./bash-foreground-registry";
import {
	bashCredentialTargets,
	findBroadProcessStopDenial,
	findBuildSlotDenial,
	findCriticalBashRisk,
	findFlaggedBashPattern,
	findRecursiveShellDeleteDenial,
	hostReachableCommand,
	isHomedirUnsafePackageCommand,
} from "./bash-guard";
import { type BashInteractiveResult, runInteractiveBashPty } from "./bash-interactive";
import { checkBashInterception } from "./bash-interceptor";
import { canUseInteractiveBashPty } from "./bash-pty-selection";
import { expandInternalUrls, type InternalUrlExpansionOptions } from "./bash-skill-urls";
import { bashToolView } from "./bash-view";
import { resolveEvalBackends } from "./eval-backends";
import { type BackgroundReason, formatBackgroundNotice } from "./execution-messages";

export { type BackgroundReason, formatBackgroundNotice } from "./execution-messages";

export const BASH_DEFAULT_PREVIEW_LINES = DEFAULT_TERMINAL_PREVIEW_LINES;

const BASH_ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** How often a client-bridge terminal's output is pushed while its command runs. */
const BRIDGE_POLL_INTERVAL_MS = 250;

/**
 * Shape a shell command line for an ACP-conformant `terminal/create` request.
 *
 * ACP's `command` field is documented as the executable and `args` as its
 * argv tail (see https://agentclientprotocol.com/protocol/v1/terminals), so a
 * spec-conformant client `spawn(command, args)`s them directly — no implicit
 * shell. A raw `bash` tool line ("git status && echo x | head") therefore has
 * to be wrapped in an explicit shell invocation, otherwise the client tries
 * to spawn the whole line as argv[0] and fails with `ENOENT` for anything
 * containing a space, pipe, `&&`, redirect, or `$(...)`.
 *
 * The wrap reuses the same shell binary + args the local `bash-executor` would
 * pick via `settings.getShellConfig()` — Git Bash / `bash.exe` on Windows,
 * `$SHELL` (bash/zsh) with the `sh` fallback on POSIX — so the ACP path
 * preserves `bash` tool semantics (`$VAR`, `$(...)`, `source`, POSIX quoting,
 * `-l`) instead of dropping to `cmd.exe` on Windows. The agent host's shell
 * path is used as a proxy for the client's, matching the near-universal
 * ACP deployment shape of an editor spawning veyyon as a co-hosted subprocess.
 *
 * The command runs in a brace group whose stdin is `/dev/null`. ACP `terminal/create` has no
 * stdin control, so the client's open pipe would otherwise reach the command, and a `read`,
 * `cat` or stdin-reading child would wait forever. A pipe, a heredoc or a `< file` inside the
 * command overrides the group's stdin, so explicit input still arrives. The newline before the
 * closing brace ends a trailing `# comment`. A separating blank line prevents a final
 * backslash continuation from swallowing that closing brace.
 */
export function wrapShellLineForClientTerminal(
	line: string,
	shellConfig: { shell: string; args: string[]; prefix?: string | undefined },
): { command: string; args: string[] } {
	const prefixed = shellConfig.prefix ? `${shellConfig.prefix} ${line}` : line;
	const finalLine = `{\n${prefixed}\n\n} </dev/null`;
	return { command: shellConfig.shell, args: shellConfig.args.concat([finalLine]) };
}

export { FLAGGED_BASH_PATTERNS } from "./bash-guard";

/**
 * The environment a bash call will actually run with: the process environment
 * with the call's own `env` argument spread over it, which is exactly what
 * `buildNonInteractiveEnv` hands the child.
 *
 * Guard checks that read variables use this environment. Judging against `process.env`
 * alone let a caller hand the guard one value and the shell another, so
 * `bash({command:"rm -rf $LANG", env:{LANG:"/"}})` was approved and deleted the
 * root. Only string values are taken; anything else is not something the child
 * would receive either.
 */
function bashJudgementEnv(args: unknown): NodeJS.ProcessEnv {
	const rawEnv = (args as Partial<BashToolInput>).env;
	const merged: NodeJS.ProcessEnv = { ...process.env };
	if (rawEnv && typeof rawEnv === "object") {
		for (const [name, value] of Object.entries(rawEnv as Record<string, unknown>)) {
			if (typeof value === "string") merged[name] = value;
		}
	}
	return merged;
}

/**
 * Extract leading `cd <path> && ...` into cwd when no explicit `cwd` was supplied.
 * Constrained to a single line so a `&&` that sits on a later line of a multiline
 * script cannot pull the entire script into the "cwd" capture. Skips extraction when
 * the path needs shell expansion ($VAR, $(...), backticks).
 */
export function extractEffectiveBashCommand(rawCommand: string, rawCwd?: string): { command: string; cwd?: string } {
	let command = rawCommand;
	let cwd = rawCwd;
	if (!cwd) {
		const cdMatch = command.match(/^cd[ \t]+((?:[^&\\\n\r]|\\.)+?)[ \t]*&&[ \t]*/);
		// Skip extraction when the path needs shell expansion ($VAR, $(...),
		// backticks) — resolveToCwd only expands `~`, so routing those through
		// cwd would reject commands the shell itself handles fine.
		if (cdMatch) {
			const target = cdMatch[1].trim().replace(/^["']|["']$/g, "");
			// `cd -` is $OLDPWD, not a directory named "-". Extracting it resolved
			// to `<cwd>/-`, so the existence check below rejected `cd - && ...`
			// with a path the operator never typed, before the shell ever ran.
			if (target !== "-" && !/[$`(]/.test(cdMatch[1])) {
				cwd = target;
				command = command.slice(cdMatch[0].length);
			}
		}
	}
	return { command, cwd };
}

/**
 * How the bash tool classifies one call.
 *
 * A named function rather than an inline class field so it can be exercised
 * without constructing a session. `BashTool.approval` is an instance field, so
 * a test reaching for `BashTool.prototype.approval` silently gets `undefined`
 * and measures the default tier instead of the guard: the suite passes while
 * proving nothing, which is the worst kind of green.
 *
 * The decisions are `critical` rather than `override`, because these are the
 * calls that must still stop in yolo, which is the mode every published
 * home-directory wipe happened in.
 */
export function bashApprovalDecision(
	args: unknown,
	extraProtectedPaths: readonly string[] = [],
	sessionCwd = "",
): ToolApprovalDecision {
	const rawCommand = (args as Partial<BashToolInput>).command;
	const initialCommand = typeof rawCommand === "string" ? rawCommand : "";
	const argCwd = (args as Partial<BashToolInput>).cwd;
	const initialCwd = typeof argCwd === "string" ? argCwd : undefined;
	const { command, cwd: effectiveCwd } = extractEffectiveBashCommand(initialCommand, initialCwd);
	// A relative delete resolves against the directory the command will run in:
	// the call's own `cwd` (including one extracted from a leading `cd`) when it
	// names one, else the session's. Without it `rm -rf ../../../../../..` was
	// judged as "relative, therefore fine" and reached the root from any depth
	// of six or less.
	let cwd = sessionCwd;
	if (effectiveCwd) {
		try {
			cwd = resolveToCwd(effectiveCwd, sessionCwd);
		} catch {
			cwd = sessionCwd;
		}
	}
	const judgementEnv = bashJudgementEnv(args);
	const polysimDenial = checkPolysimMainDenial(command, cwd, judgementEnv);
	if (polysimDenial) {
		return { tier: "exec", deny: true, reason: polysimDenial.reason };
	}
	const processStopDenial = findBroadProcessStopDenial(command, judgementEnv);
	if (processStopDenial) return { tier: "exec", deny: true, reason: processStopDenial };
	const deleteDenial = findRecursiveShellDeleteDenial(command, judgementEnv);
	if (deleteDenial) return { tier: "exec", deny: true, reason: deleteDenial };
	const risk =
		command === "" ? undefined : findCriticalBashRisk(command, undefined, extraProtectedPaths, judgementEnv, cwd);
	// Same split as the flagged patterns below: `critical` is the floor yolo
	// keeps; `override` is a prompt every rung below yolo raises. For requests
	// not already denied above, the risk classifier distinguishes a known
	// destructive target from one that depends on an unproven expansion. A
	// `dangerous` risk must never shadow a `destroys` flagged pattern on the
	// same line (for example `mkfs.ext4 /dev/sdb1 && echo $(chown -R me "$D")`).
	if (risk?.severity === "destroys") {
		return { tier: "exec", critical: true, reason: risk.reason };
	}
	// The patterns are about TEXT, so they are matched against the part of the
	// line that can reach this host. A `curl … | sh` inside a throwaway container
	// with no volume, privilege, device or host namespace is the container's
	// business; the same pipeline outside one is still flagged.
	const hostText = command === "" ? "" : hostReachableCommand(command, undefined, judgementEnv);
	const flagged = findFlaggedBashPattern(hostText);
	if (flagged?.severity === "destroys") {
		// `critical` is the floor yolo keeps; `override` is a prompt every rung
		// below yolo raises and yolo does not. Splitting them is what stops yolo
		// from asking about an install the operator typed: see `BashRiskSeverity`.
		return { tier: "exec", critical: true, reason: flagged.reason };
	}
	if (risk) {
		return { tier: "exec", override: true, reason: risk.reason };
	}
	if (flagged) {
		return { tier: "exec", override: true, reason: flagged.reason };
	}
	// A session grant covers the pattern alone, so a call that also sets its own
	// environment or working directory reports none: `ls` with `LD_PRELOAD`, or
	// `ls` run from `/etc`, is not the `ls` the grant was made for.
	const rawEnv = (args as Partial<BashToolInput>).env;
	const setsEnv = rawEnv !== undefined && rawEnv !== null && Object.keys(rawEnv).length > 0;
	const pattern = setsEnv || effectiveCwd !== undefined ? undefined : bashApprovalPattern(command);
	return pattern === undefined ? "exec" : { tier: "exec", pattern };
}

function saveBashOriginalArtifact(session: ToolSession, originalText: string): Promise<string | undefined> {
	return saveOutputArtifact(session, "bash-original", originalText);
}

const BASH_TIMEOUT_DESCRIPTION = describeTimeoutParam("bash", { zeroDisablesNoun: "command deadline" });
const bashCwdStatement = statementById("tool-policy/bash-cwd");
if (!bashCwdStatement) throw new Error("Missing required tool-policy/bash-cwd prompt statement");
const BASH_CWD_DESCRIPTION = bashCwdStatement.text.trim();

const bashSchemaBase = toolSchema("bash", () =>
	type({
		command: type("string").describe("command to execute"),
		"env?": type({ "[string]": "string" }).describe("extra env vars"),
		"timeout?": type("number").describe(BASH_TIMEOUT_DESCRIPTION),
		"cwd?": type("string").describe(BASH_CWD_DESCRIPTION),
		"pty?": type("boolean").describe("run in pty mode"),
		"backgroundAfter?": type("number").describe(
			"seconds this command may hold the foreground before it moves to a background job; 0 backgrounds it immediately. Overrides the auto-background setting for this one call, and applies even when that setting is off.",
		),
	}),
);

const bashSchemaWithAsync = toolSchema("bash:async", () =>
	type({
		command: "string",
		"env?": { "[string]": "string" },
		"timeout?": type("number").describe(BASH_TIMEOUT_DESCRIPTION),
		"cwd?": type("string").describe(BASH_CWD_DESCRIPTION),
		"pty?": "boolean",
		"async?": type("boolean").describe("run in background"),
		"backgroundAfter?": type("number").describe(
			"seconds this command may hold the foreground before it moves to a background job; 0 backgrounds it immediately. Overrides the auto-background setting for this one call, and applies even when that setting is off.",
		),
	}),
);

type BashToolSchema = typeof bashSchemaBase.value | typeof bashSchemaWithAsync.value;

export interface BashToolInput {
	command: string;
	env?: Record<string, string>;
	timeout?: number;
	cwd?: string;

	async?: boolean;
	pty?: boolean;
	backgroundAfter?: number;
}

export interface BashToolDetails {
	meta?: OutputMeta;
	timeoutSeconds?: number;
	requestedTimeoutSeconds?: number;
	timeoutDisabled?: boolean;
	wallTimeMs?: number;
	/** Exit code of a command that ran to completion but failed (non-zero). */
	exitCode?: number;
	/**
	 * The signal that killed the command, when it died from one.
	 *
	 * Present only for a real signalled death, never for a program that exited
	 * with `128 + n` itself. Those two produce the same `exitCode`, and the
	 * difference decides whether a retry can possibly help.
	 */
	signal?: number;
	terminalId?: string;
	async?: {
		state: "running" | "completed" | "failed";
		jobId: string;
		type: "bash";
		/**
		 * Why a still-running call was backgrounded: `threshold` (wall-clock
		 * auto-background), `stall` (no output for the stall window, possibly
		 * stuck), or `manual` (the operator pressed the background key). Drives
		 * the operator notice; absent for non-background states.
		 */
		reason?: BackgroundReason;
	};
}

export interface BashToolOptions {
	/** Host-supplied helper path; tests can select an isolated installation. */
	buildSlotPath?: string;
}

type ManagedBashJobCompletion =
	| {
			kind: "completed";
			result: AgentToolResult<BashToolDetails>;
	  }
	| {
			kind: "failed";
			error: unknown;
	  };

interface ManagedBashJobHandle {
	jobId: string;
	completion: Promise<ManagedBashJobCompletion>;
	getLatestText: () => string;
	/** `performance.now()` timestamp of the most recent output chunk (job start if none yet). */
	getLastOutputAt: () => number;
	stopUpdates: () => void;
}

/** One bash call after its command, working directory, environment and timeout are resolved and the spawn budget admitted it. */
interface PreparedBashCall {
	command: string;
	commandCwd: string;
	resolvedEnv: Record<string, string> | undefined;
	requestedTimeoutSec: number | undefined;
	timeoutSec: number | undefined;
	timeoutMs: number | undefined;
	/** The notices the result carries; a run appends the ones it produces. */
	notices: string[];
	cpuLimit: SessionCpuLimit | undefined;
}

/**
 * The output text for a bash result, with runner and build bookkeeping folded out.
 *
 * The fold lives HERE, in the one function every model-facing bash path reads its text
 * through, rather than at each return. It used to sit on the completed-command path only, so
 * a run that was cancelled, timed out, or came back with no exit status carried its
 * bookkeeping into context in full — and a `go test ./...` that had to be killed at the
 * timeout is exactly the kind of result worth folding. A no-op unless the output holds a real
 * run's worth of bookkeeping, and failures are never folded.
 */
function normalizeResultOutput(result: BashResult | BashInteractiveResult): string {
	return foldToolOutputBookkeeping(result.output || "").text;
}

function isInteractiveResult(result: BashResult | BashInteractiveResult): result is BashInteractiveResult {
	return "timedOut" in result;
}

/**
 * Turn an ACP `terminal/output` reply into the size summary the rest of the bash
 * tool reads.
 *
 * TWO THINGS THIS OWNS, both of which were previously written out by hand at
 * each of the bridge's two exits and were wrong in the same way at both.
 *
 * First, byte counts. `text.length` is UTF-16 code units, not bytes, so any
 * non-ASCII output under-reported its own size (a screen of box-drawing
 * characters reported a third of what it actually cost).
 *
 * Second, and this is the one that misleads the agent: the ACP response carries
 * `{output, truncated}` and NO pre-truncation size, so when the client has
 * truncated there is no total to report. Copying the kept length into
 * `totalBytes` made every consumer compute an elision of zero and print
 * "Showing lines 1-N of N" over output that was demonstrably incomplete. The
 * totals are therefore left equal to the kept size deliberately, and
 * `truncationFromSummary` recognises that shape and says the elided amount is
 * unknown rather than deriving a range from it.
 */
function summarizeBridgeOutput<T extends { exitCode: number | undefined; cancelled: boolean; timedOut?: boolean }>(
	output: ClientBridgeTerminalOutput,
	rest: T,
): T & OutputSummary {
	const text = output.output;
	const lines = text.length > 0 ? text.split("\n").length : 0;
	return {
		...rest,
		output: text,
		truncated: output.truncated,
		totalLines: lines,
		totalBytes: Buffer.byteLength(text, "utf-8"),
		outputLines: lines,
		outputBytes: Buffer.byteLength(text, "utf-8"),
	};
}

/**
 * The exit code and signal of a client terminal's exit status. A null exitCode with a signal is a
 * signalled death, so it reports the shell's 128+N for that specific signal and carries the raw
 * number alongside it. This used to hardcode 137 for every signal, which reported an ordinary
 * SIGTERM (143) as a SIGKILL.
 */
function clientTerminalExit(status: ClientBridgeTerminalExitStatus): {
	exitCode: number | undefined;
	signal: number | undefined;
} {
	const signal = status.signal ? signalNumber(status.signal) : undefined;
	if (status.signal && signal === undefined) {
		// Guessing a number here would put a fabricated exit code in front of the
		// agent. Refuse instead: an unresolvable status is a missing status, and
		// the caller already treats that as an error rather than as success.
		throw new Error(
			`Terminal reported termination by signal "${status.signal}", which is not a signal this platform knows. No exit status can be derived from it.`,
		);
	}
	if (status.exitCode != null) return { exitCode: status.exitCode, signal };
	return { exitCode: signal !== undefined ? SIGNAL_EXIT_BASE + signal : undefined, signal };
}

function normalizeBashEnv(env: Record<string, string> | undefined): Record<string, string> | undefined {
	if (!env || Object.keys(env).length === 0) return undefined;
	const normalized: Record<string, string> = {};
	for (const [key, value] of Object.entries(env)) {
		if (!BASH_ENV_NAME_PATTERN.test(key)) {
			throw new ToolError(`Invalid bash env name: ${key}`);
		}
		if (Object.hasOwn(RESERVED_CALLER_ENV_KEYS, key.toUpperCase())) {
			throw new ToolError(`Bash env override refused: ${key} is reserved for host caller attestation.`);
		}
		normalized[key] = value;
	}
	return normalized;
}

/**
 * Reported when a bash call uses `skill://` but the session never resolved its skill list, so
 * the resolution ran against the process-wide active set rather than this session's scope.
 * Exported for the regression test that locks out the old silent `?? []`.
 */
export const SKILL_SCOPE_UNRESOLVED_NOTICE =
	"(skill:// resolved against the process-wide skill set: this session never resolved its own skills, so a skill:// that did not resolve was left as a literal path)";

/**
 * Whether this bash call actually asks for a `skill://` URL, in the command, the extracted
 * cwd, or any env value. Used to keep the unresolved-skill-scope notice off the 99% of calls
 * that never touch the protocol: a session with genuinely zero skills is legitimate and must
 * stay quiet, only an unresolvable REQUEST is worth reporting.
 */
function referencesSkillUrl(
	command: string,
	cwd: string | undefined,
	env: Record<string, string> | undefined,
): boolean {
	if (command.includes("skill://")) return true;
	if (cwd?.includes("skill://")) return true;
	if (env) {
		for (const value of Object.values(env)) if (value.includes("skill://")) return true;
	}
	return false;
}

/**
 * The command text a stream rule should be matched against.
 *
 * A tool without this hook has its rules matched against the RAW streamed argument
 * JSON, which for bash is the wrong text in both directions. `{"command":"grep -rn foo
 * src"}` never satisfies a rule anchored at the start of a command, because the command
 * begins mid-string after `"command":"`; and the `&&` inside a quoted remote command
 * (`ssh box "ls x && grep y"`) reads as a shell operator to a rule that has no idea it is
 * looking at JSON. Both were live: the search nudge fired on remote searches it cannot
 * replace and stayed silent on the plain local search it exists for.
 *
 * Heredoc bodies are dropped because they are DATA the command writes, not commands it
 * runs: a script generated with `cat <<'EOF'` mentions whatever it mentions, and a rule
 * firing on that text is advising the model about a file it is authoring. An unterminated
 * heredoc (the normal state mid-stream) drops everything after the opener for the same
 * reason.
 */
export function bashMatcherDigest(args: unknown): string {
	const command = (args as Partial<BashToolInput> | undefined)?.command;
	// Never `undefined`: that would hand the raw argument JSON back to the matcher, which
	// is exactly the wire form no bash rule is written against.
	if (typeof command !== "string") return "";
	return stripHeredocBodies(command);
}

/**
 * `<<MARK`, `<<-MARK`, `<<'MARK'`, `<<"MARK"` — but never the `<<<` herestring. Both guards
 * are needed: without the trailing one `<<<yes` matches from the first angle bracket, and
 * without the leading one it matches from the second, taking `yes` for a marker whose
 * terminator never comes and swallowing every later command as its body.
 */
const HEREDOC_OPENER = /(?<!<)<<(?!<)(-?)\s*(["']?)([A-Za-z_][A-Za-z0-9_]*)\2/g;

function stripHeredocBodies(command: string): string {
	HEREDOC_OPENER.lastIndex = 0;
	let result = "";
	let copiedTo = 0;
	for (let opener = HEREDOC_OPENER.exec(command); opener; opener = HEREDOC_OPENER.exec(command)) {
		const bodyStart = command.indexOf("\n", HEREDOC_OPENER.lastIndex);
		if (bodyStart === -1) break;
		const marker = opener[3] as string;
		// `<<-` lets the terminator be indented with tabs; a plain `<<` requires column zero.
		const terminator = new RegExp(`^${opener[1] === "-" ? "\\t*" : ""}${marker}[ \\t]*$`, "m");
		terminator.lastIndex = 0;
		const rest = command.slice(bodyStart + 1);
		const hit = terminator.exec(rest);
		result += command.slice(copiedTo, bodyStart);
		if (!hit) {
			// Unterminated: the rest of the text is body, so nothing after it is a command.
			copiedTo = command.length;
			break;
		}
		copiedTo = bodyStart + 1 + hit.index + hit[0].length;
		HEREDOC_OPENER.lastIndex = copiedTo;
	}
	return result + command.slice(copiedTo);
}

/**
 * Bash tool implementation.
 *
 * Executes bash commands with optional timeout and working directory.
 */
export class BashTool
	implements AgentTool<typeof bashSchemaBase.value | typeof bashSchemaWithAsync.value, BashToolDetails>
{
	readonly name = "bash";
	readonly view = bashToolView;
	// An arrow rather than the bare function so `this.session` is read at CALL
	// time: the operator's `tools.protectedPaths` additions are settings, and a
	// field initializer cannot be relied on to see the constructor's parameter
	// property. `bashApprovalDecision` stays exported and takes the paths
	// explicitly, so the rule is testable without constructing a session.
	readonly approval = (args: unknown): ToolApprovalDecision =>
		bashApprovalDecision(args, this.session.settings.get("tools.protectedPaths"), this.session.cwd);
	readonly formatApprovalDetails = (args: unknown): string[] => {
		const rawCommand = (args as Partial<BashToolInput>).command;
		const command = typeof rawCommand === "string" ? rawCommand : "(missing)";
		return [`Command: ${truncateForPrompt(command)}`];
	};
	// The cwd/secret boundary only sees tools that declare filesystem targets, so
	// without this `bash cat ~/.ssh/id_rsa` ran unasked at every rung where
	// `read` of the same path prompts. Credential paths only; see
	// `bashCredentialTargets` for why this is not the whole command's path set.
	readonly filesystemTargets = (args: unknown): string[] =>
		bashCredentialTargets(String((args as Partial<BashToolInput>).command ?? ""), bashJudgementEnv(args));
	// A shell command runs a process, so the paths above are a credential HINT and
	// never the call's effect set: `echo x > /repo/protected` touches a file this
	// list does not mention. The refusal fence reads the declaration below, not
	// the presence of the method, and fences every bash call while a path or
	// command refusal stands (https://github.com/Wladefant/veyyon/issues/37).
	readonly label = "Bash";
	readonly loadMode = "essential";
	get description(): string {
		const evalBackends = resolveEvalBackends(this.session);
		const isToolActive = (name: string, fallback: boolean): boolean => this.session.isToolActive?.(name) ?? fallback;
		return prompt.render(toolsPrompts["tools/bash"].text, {
			asyncEnabled: this.#asyncEnabled,
			autoBackgroundEnabled: this.#autoBackgroundEnabled,
			autoBackgroundSeconds: Math.max(0, Math.floor(this.#autoBackgroundThresholdMs / 1000)),
			stallDetectionEnabled: this.#stallDetectionEnabled,
			stallSeconds: Math.max(0, Math.floor(this.#stallMs / 1000)),
			hasSearch: isToolActive("search", true),
			hasRead: isToolActive("read", true),
			hasLaunch: isToolActive("launch", this.session.settings.get("launch.enabled")),
			hasEval: isToolActive(
				"eval",
				evalBackends.python || evalBackends.js || evalBackends.ruby || evalBackends.julia,
			),
		});
	}
	get parameters(): BashToolSchema {
		return (this.#asyncEnabled ? bashSchemaWithAsync : bashSchemaBase).value;
	}
	get wireParameters(): Record<string, unknown> {
		return (this.#asyncEnabled ? bashSchemaWithAsync : bashSchemaBase).wire;
	}
	// Non-pty calls run alongside each other (the executor isolates overlapping
	// runs on the same shell session); pty takes over the terminal UI and must
	// run alone.
	readonly concurrency = (args: Partial<BashToolInput>): "shared" | "exclusive" =>
		args.pty === true ? "exclusive" : "shared";
	readonly strict = true;
	// Stream rules match the COMMAND, never the argument JSON carrying it; see
	// `bashMatcherDigest` for the two ways the wire form got the answer wrong.
	readonly matcherDigest = (args: unknown): string => bashMatcherDigest(args);
	readonly #asyncEnabled: boolean;
	readonly #autoBackgroundEnabled: boolean;
	readonly #autoBackgroundThresholdMs: number;
	readonly #stallDetectionEnabled: boolean;
	readonly #stallMs: number;
	readonly #buildSlotPath: string | undefined;

	constructor(
		private readonly session: ToolSession,
		options: BashToolOptions = {},
	) {
		this.#buildSlotPath =
			options.buildSlotPath ??
			(process.platform === "win32" ? join(getGlobalConfigRootDir(), "workflows", "build_slot.py") : undefined);
		this.#asyncEnabled = this.session.settings.get("async.enabled");
		this.#autoBackgroundEnabled = this.session.settings.get("bash.autoBackground.enabled");
		this.#autoBackgroundThresholdMs = Math.max(
			0,
			Math.floor(this.session.settings.get("bash.autoBackground.thresholdMs")),
		);
		this.#stallDetectionEnabled = this.session.settings.get("bash.stallDetection.enabled");
		this.#stallMs = Math.max(0, Math.floor(this.session.settings.get("bash.stallDetection.stallMs")));
	}

	/**
	 * Bound a bash output body through the SAME artifact-spill path the
	 * completed-command path uses ({@link enforceInlineByteCap}). A no-op when the
	 * text already fits the inline budget; otherwise it keeps a head/tail window
	 * and offloads the full text to a `bash-original` artifact with a recoverable
	 * `[raw output: artifact://<id>]` footer. Without this, the abort/timeout/
	 * missing-status error paths returned the full untruncated output (a >50KB
	 * killed command carried the whole buffer for every later turn), while a
	 * completed command of the same size was capped.
	 *
	 * When the executor sink already spilled (`existingArtifactId`), reuse that
	 * handle instead of re-saving a possibly middle-elided body as a second
	 * artifact — the sink's file holds the full pre-truncation stream.
	 */
	async #boundBashOutput(text: string, result: BashResult | BashInteractiveResult): Promise<string> {
		const { artifactId, artifactError } = result;
		const incomplete = "outputIncomplete" in result && result.outputIncomplete === true;
		const capped = await enforceInlineByteCap(text, {
			...inlineOutputPricing(this.session),
			saveArtifact:
				artifactError || incomplete || (result.wideRecord && !artifactId)
					? undefined
					: full => artifactId ?? saveBashOriginalArtifact(this.session, full),
		});
		// enforceInlineByteCap only appends a footer when it itself truncated. If
		// the sink already truncated into the budget (and wrote the full stream
		// to its artifact), still advertise the recoverable handle.
		if (artifactId && !artifactError && !incomplete && !capped.includes(`artifact://${artifactId}`)) {
			const sep = capped.length === 0 || capped.endsWith("\n") ? "" : "\n";
			return `${capped}${sep}${artifactFooter(artifactId)}`;
		}
		return capped;
	}

	/**
	 * Throw for outcomes that are *not* a completed command: user/timeout
	 * aborts and a missing exit status. The foreground and bridge callers plus
	 * the async job manager rely on these throwing so cancellations surface as
	 * aborts and jobs are recorded as failed. A definite non-zero exit is a
	 * completed command that failed; #buildCompletedResult surfaces it as an
	 * error *result* (carrying execution details) rather than a throw.
	 *
	 * Every branch caps the output body first: a killed command can never return
	 * more than the inline budget, matching the completed path.
	 */
	async #throwIfUnfinished(
		result: BashResult | BashInteractiveResult,
		timeoutSec: number | undefined,
		outputText: string,
	): Promise<void> {
		const captureNotice = result.artifactError ? `\n\n[${formatArtifactErrorNotice(result.artifactError)}]` : "";
		if (result.cancelled) {
			// executeBash output already carries a `[Command cancelled]` notice from
			// the sink; PTY/bridge interactive output does not, so annotate it here.
			// The annotation is appended AFTER the cap so it is never elided.
			const out = await this.#boundBashOutput(normalizeResultOutput(result), result);
			const annotated = isInteractiveResult(result) && out ? `${out}\n\n[Command aborted]` : out;
			throw new ToolError(`${annotated || "Command aborted"}${captureNotice}`);
		}
		if (isInteractiveResult(result) && result.timedOut) {
			const out = await this.#boundBashOutput(normalizeResultOutput(result), result);
			const message =
				timeoutSec === undefined ? "Command timed out" : `Command timed out after ${timeoutSec} seconds`;
			throw new ToolError(`${out ? `${out}\n\n[${message}]` : message}${captureNotice}`);
		}
		if (result.exitCode === undefined) {
			const out = await this.#boundBashOutput(outputText, result);
			throw new ToolError(`${out}\n\nCommand failed: missing exit status${captureNotice}`);
		}
	}

	async #buildCompletedResult(
		result: BashResult | BashInteractiveResult,
		timeoutSec: number | undefined,
		options: {
			command?: string;
			requestedTimeoutSec?: number;
			notices?: readonly string[];
			terminalId?: string;
			wallTimeMs?: number;
		} = {},
	): Promise<AgentToolResult<BashToolDetails>> {
		const exitCode = result.exitCode;
		const signal = "signal" in result ? result.signal : undefined;
		const failedExit = exitCode !== undefined && exitCode !== 0;

		const body = formatResultOutput(result);
		const notices: string[] = [];
		if (options.notices) {
			for (const notice of options.notices) {
				if (notice) notices.push(notice);
			}
		}
		const withNotices = (text: string): string => {
			let annotated = text;
			if (notices.length > 0) annotated = appendNotice(annotated, notices.join("\n"));
			if (failedExit) annotated = appendNotice(annotated, formatExitCodeNotice(exitCode, signal));
			return annotated;
		};

		// Aborts / timeouts / missing-status still propagate as thrown errors.
		await this.#throwIfUnfinished(result, timeoutSec, withNotices(body));

		if (options.command) {
			const readbackNotice = recordExternalWriteOutcome(this.session, options.command, {
				exitCode,
				outputText: normalizeResultOutput(result),
			});
			if (readbackNotice) notices.push(readbackNotice);
		}

		const details: BashToolDetails = {};
		if (timeoutSec === undefined) {
			details.timeoutDisabled = true;
		} else {
			details.timeoutSeconds = timeoutSec;
		}
		if (options.requestedTimeoutSec !== undefined && options.requestedTimeoutSec !== timeoutSec) {
			details.requestedTimeoutSeconds = options.requestedTimeoutSec;
		}
		if (options.terminalId !== undefined) {
			details.terminalId = options.terminalId;
		}
		if (options.wallTimeMs !== undefined) {
			details.wallTimeMs = options.wallTimeMs;
		}
		if (failedExit) {
			details.exitCode = exitCode;
			if (signal !== undefined) details.signal = signal;
		}
		// Final defense at the tool-result boundary: no bash path (client bridge,
		// minimizer miss) may emit more than the inline budget, scaled by how long
		// this result will sit in context. The body is capped before the notices and
		// the exit code are appended, so they are never elided, and a body the sink
		// already held to the budget is not cut again for the bytes a notice adds. A
		// sink that spilled saved the full stream already, so a cut here points at that
		// artifact rather than saving the sink's window as a second one.
		const incomplete = "outputIncomplete" in result && result.outputIncomplete === true;
		const unavailable = result.wideRecord && !result.artifactId && !result.artifactError;
		const cappedBody = await enforceInlineByteCap(body, {
			...inlineOutputPricing(this.session),
			saveArtifact:
				result.artifactError || incomplete || unavailable
					? undefined
					: full => result.artifactId ?? saveBashOriginalArtifact(this.session, full),
		});

		let output = cappedBody;
		if (unavailable && !incomplete) {
			output = appendNotice(output, "[Full output was not saved (artifact storage is unavailable)]");
		} else if (result.wideRecord && result.artifactId && !result.artifactElidedBytes && !incomplete) {
			const footer = artifactFooter(result.artifactId);
			if (!cappedBody.includes(footer)) output = appendNotice(output, footer);
		}
		const resultBuilder = toolResult(details).text(withNotices(output));
		// The summary describes the sink's window. A body cut again here carries its own
		// elision marker and artifact footer, which a summary notice would contradict.
		if (cappedBody === body) resultBuilder.truncationFromSummary(result, { direction: "tail" });
		else if (result.artifactError) details.meta = { artifactError: result.artifactError };
		if (failedExit) resultBuilder.error();
		return resultBuilder.done();
	}

	#startManagedBashJob(options: {
		command: string;
		commandCwd: string;
		timeoutMs: number | undefined;
		timeoutSec: number | undefined;
		requestedTimeoutSec?: number;
		notices?: readonly string[];

		resolvedEnv?: Record<string, string>;
		onUpdate?: AgentToolUpdateCallback<BashToolDetails>;
		reportWatchdogDeadline?: AgentToolContext["reportWatchdogDeadline"];
		forwardUpdates: boolean;
	}): ManagedBashJobHandle {
		const manager = this.session.asyncJobManager;
		if (!manager) {
			throw new ToolError("Background job manager unavailable for this session.");
		}

		const label = options.command.length > 120 ? `${options.command.slice(0, 117)}...` : options.command;
		let latestText = "";
		// Stall detection measures idle time as (now - lastOutputAt). Start the
		// clock at registration so a command that never emits still counts as
		// quiet from the moment it begins.
		let lastOutputAt = performance.now();
		let forwardUpdates = options.forwardUpdates;
		const completion = Promise.withResolvers<ManagedBashJobCompletion>();

		const jobId = manager.register(
			"bash",
			label,
			async ({ jobId, signal: runSignal, reportProgress }) => {
				const { path: artifactPath, id: artifactId } = (await this.session.allocateOutputArtifact?.("bash")) ?? {};
				const tailBuffer = new TailBuffer(DEFAULT_MAX_BYTES);
				const wallTimeStart = performance.now();
				let latestProgressDetails: BashToolDetails | undefined;
				let latestResult: BashResult | undefined;
				try {
					const result = await executeBash(options.command, {
						cwd: options.commandCwd,
						// The shell session key is per JOB so a background command gets its
						// own brush session, but the budget is per SESSION: without the
						// explicit id the executor would look the limiter up under
						// `<id>:async:<jobId>`, find nothing, and run the job uncapped.
						cpuSessionId: this.session.getSessionId?.() ?? undefined,
						sessionKey: `${this.session.getSessionId?.() ?? ""}:async:${jobId}`,
						timeout: options.timeoutMs ?? 0,
						signal: runSignal,
						reportWatchdogDeadline: options.reportWatchdogDeadline,
						env: options.resolvedEnv,
						redactOutput: this.session.obfuscateProviderText,
						artifactPath,
						artifactId,
						spillThreshold: inlineBudgetFor(this.session),
						artifactMaxBytes: this.#resolveArtifactMaxBytes(),
						onChunk: chunk => {
							lastOutputAt = performance.now();
							tailBuffer.append(chunk);
							latestText = tailBuffer.text();
							void reportProgress(latestText, { async: { state: "running", jobId, type: "bash" } });
						},
						onMinimizedSave: originalText => saveBashOriginalArtifact(this.session, originalText),
					});
					latestResult = result;
					const wallTimeMs = performance.now() - wallTimeStart;
					const finalResult = await this.#buildCompletedResult(result, options.timeoutSec, {
						command: options.command,
						requestedTimeoutSec: options.requestedTimeoutSec,
						notices: options.notices ?? [],
						wallTimeMs,
					});
					const finalText = extractTextResult(finalResult);
					latestText = finalText;
					latestProgressDetails = {
						...finalResult.details,
						...(result.artifactError
							? {
									meta: {
										...finalResult.details?.meta,
										artifactError: result.artifactError,
									},
								}
							: {}),
					};
					// Hand the detailed result to the foreground auto-background
					// waiter (which renders it, footer included) before deciding
					// the job's terminal state.
					completion.resolve({ kind: "completed", result: finalResult });
					if (finalResult.isError === true) {
						// A non-zero exit is a completed command that failed. Re-enter
						// the failure path so the job manager records it as failed and
						// delivers the error text, matching prior throw-based behavior.
						throw new ToolError(finalText);
					}
					await reportProgress(finalText, {
						...latestProgressDetails,
						async: { state: "completed", jobId, type: "bash" },
					});
					return finalText;
				} catch (error) {
					if (latestResult?.artifactError) {
						latestProgressDetails = {
							...latestProgressDetails,
							meta: {
								...latestProgressDetails?.meta,
								artifactError: latestResult.artifactError,
							},
						};
					}
					const message = errorMessage(error);
					latestText = message;
					completion.resolve({ kind: "failed", error });
					await reportProgress(message, {
						...latestProgressDetails,
						async: { state: "failed", jobId, type: "bash" },
					});
					throw error;
				}
			},
			{
				ownerId: this.session.getAgentId?.() ?? undefined,
				endsOnItsOwn: options.timeoutSec !== undefined,
				onProgress: async (text, details) => {
					latestText = text;
					if (!forwardUpdates) return;
					const updateDetails: BashToolDetails =
						details && typeof details === "object" ? (details as BashToolDetails) : {};
					await options.onUpdate?.({
						content: [{ type: "text", text }],
						details: updateDetails,
					});
				},
			},
		);

		return {
			jobId,
			completion: completion.promise,
			getLatestText: () => latestText,
			getLastOutputAt: () => lastOutputAt,
			stopUpdates: () => {
				forwardUpdates = false;
			},
		};
	}

	/**
	 * Foreground-wait on a managed job until one of: it completes/fails, the
	 * wall-clock threshold elapses (auto-background), the output goes quiet for
	 * the stall window (stall detection), or the caller aborts.
	 *
	 * A `thresholdMs` of `0` disables the wall-clock timer and a `stallMs` of `0`
	 * disables stall detection. Both may be `0`: with neither lever on, this still
	 * races completion against the operator's manual key, which is the whole
	 * reason the key works on a stock install. The `background` result carries the
	 * reason so the operator notice can name it.
	 */
	async #waitForManagedBashJob(
		job: ManagedBashJobHandle,
		opts: { thresholdMs: number; stallMs: number; signal?: AbortSignal },
	): Promise<ManagedBashJobCompletion | { kind: "background"; reason: BackgroundReason } | { kind: "aborted" }> {
		const { thresholdMs, stallMs, signal } = opts;
		if (signal?.aborted) {
			return { kind: "aborted" };
		}

		// Cancels the stall watcher once the race settles so its poll loop does
		// not spin after a winner is chosen.
		const internal = new AbortController();
		const waiters: Array<
			Promise<ManagedBashJobCompletion | { kind: "background"; reason: BackgroundReason } | { kind: "aborted" }>
		> = [job.completion];

		if (stallMs > 0) {
			waiters.push(watchStall(job, stallMs, internal.signal));
		}
		// The operator's manual "background this now" key: the TUI resolves this
		// waiter through the foreground-wait registry. Registered for exactly the
		// duration of the race (the finally below), so the composer hint only
		// advertises the key while it can actually win.
		const manual = Promise.withResolvers<{ kind: "background"; reason: BackgroundReason }>();
		const unregisterManual = registerForegroundBashWait(() =>
			manual.resolve({ kind: "background", reason: "manual" }),
		);
		waiters.push(manual.promise);

		let onAbort: (() => void) | undefined;
		if (signal) {
			const { promise: abortedPromise, resolve: resolveAborted } = Promise.withResolvers<{ kind: "aborted" }>();
			onAbort = () => resolveAborted({ kind: "aborted" });
			signal.addEventListener("abort", onAbort, { once: true });
			waiters.push(abortedPromise);
		}

		try {
			const raced = Promise.race(waiters);
			if (thresholdMs <= 0) return await raced;
			return await settleWithin(raced, thresholdMs, { kind: "background" as const, reason: "threshold" as const });
		} finally {
			internal.abort();
			unregisterManual();
			if (signal && onAbort) {
				signal.removeEventListener("abort", onAbort);
			}
		}
	}

	#resolveStallWaitMs(timeoutMs: number | undefined): number {
		return resolveWaitMs(this.#stallMs, timeoutMs);
	}

	async execute(
		_toolCallId: string,
		input: BashToolInput,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<BashToolDetails>,
		ctx?: AgentToolContext,
	): Promise<AgentToolResult<BashToolDetails>> {
		const pty = input.pty ?? false;
		assertCallerExecutionAllowed(this.session, signal, {
			isExternalWrite: isExternalWriteBashCommand(input.command),
			abortMessage: "Command aborted",
		});
		const call = await this.#prepareCall(input, ctx, signal);
		assertCallerExecutionAllowed(this.session, signal, {
			isExternalWrite: isExternalWriteBashCommand(call.command),
			abortMessage: "Command aborted",
		});
		if (input.async) return this.#startAsyncCall(call, onUpdate);

		// The client-bridge terminal provides a live terminal card in the editor;
		// when available it wins over auto-backgrounding (both are opt-in, and
		// auto-background would otherwise silently disable the terminal route).
		// Skip it when pty=true (PTY needs the local terminal UI).
		const clientBridge = this.session.getClientBridge?.();
		const bridgeTerminalAvailable = Boolean(
			clientBridge?.capabilities.terminal && clientBridge.createTerminal && !pty,
		);
		// EVERY non-PTY, non-bridge call routes through the managed-job machinery,
		// not only one with a timer armed. That registration is what gives the
		// operator's manual background key something to win: the foreground wait
		// publishes a resolver for its duration, and that same registration raises
		// the `ctrl+b background` chip. Gating this on the two auto levers meant
		// that with both off, which was the default, the key was dead and the chip
		// never appeared, so a documented shortcut did nothing on a stock install.
		// At the running-job cap, fall through to direct foreground execution
		// instead of failing every bash call until a slot frees up.
		const manager = this.session.asyncJobManager;
		if (!pty && !bridgeTerminalAvailable && manager && !manager.atCapacity) {
			return this.#runManagedForeground(
				call,
				manager,
				input.backgroundAfter,
				signal,
				onUpdate,
				ctx?.reportWatchdogDeadline,
			);
		}
		if (clientBridge?.capabilities.terminal && clientBridge.createTerminal && !pty) {
			const wallTimeStart = performance.now();
			const shellSpawn = wrapShellLineForClientTerminal(call.command, this.session.settings.getShellConfig());
			const handle = await createClientTerminalWhileActive(
				() =>
					clientBridge.createTerminal!({
						command: shellSpawn.command,
						args: shellSpawn.args,
						cwd: call.commandCwd,
						env: Object.entries(buildNonInteractiveEnv(call.resolvedEnv)).map(([name, value]) => ({
							name,
							value,
						})),
						outputByteLimit: DEFAULT_MAX_BYTES,
					}),
				signal,
				call.timeoutMs,
				call.timeoutSec,
			);
			// The timer for terminal/create is not the authority on whether its
			// deadline elapsed: a response may win the Promise race after the
			// monotonic deadline but before the timer callback runs. Never give an
			// already expired handle a fresh one-millisecond execution budget.
			const elapsedMs = performance.now() - wallTimeStart;
			if (call.timeoutMs !== undefined && call.timeoutMs > 0 && elapsedMs >= call.timeoutMs) {
				// The helper handed off this handle, so this path is its sole owner.
				// Bound both best-effort cleanup RPCs and retain the timeout outcome.
				try {
					const kill = await settleWithin(
						Promise.resolve().then(() => handle.kill()),
						1_000,
						"timed-out" as const,
					);
					if (kill === "timed-out") logger.warn("ACP terminal kill unconfirmed after creation deadline");
				} catch {
					logger.warn("ACP terminal kill failed after creation deadline");
				}
				try {
					const release = await settleWithin(
						Promise.resolve().then(() => handle.release()),
						1_000,
						"timed-out" as const,
					);
					if (release === "timed-out") logger.warn("ACP terminal release unconfirmed after creation deadline");
				} catch {
					logger.warn("ACP terminal release failed after creation deadline");
				}
				throw new ToolError(
					call.timeoutSec === undefined
						? "Command timed out"
						: `Command timed out after ${call.timeoutSec} seconds`,
				);
			}
			// The command deadline spans the remote terminal/create phase as well
			// as its execution; a slow create cannot reset the full budget.
			const remainingMs =
				call.timeoutMs !== undefined && call.timeoutMs > 0
					? Math.max(1, call.timeoutMs - elapsedMs)
					: call.timeoutMs;
			return this.#runOnClientTerminal({ ...call, timeoutMs: remainingMs }, handle, wallTimeStart, signal, onUpdate);
		}
		return this.#runLocal(call, pty, signal, onUpdate, ctx);
	}

	/**
	 * Resolve the command, working directory, environment and timeout of one call, refusing it
	 * before anything spawns when an interceptor rule blocks it, its directory is missing, or the
	 * session's budget group is saturated.
	 */
	async #prepareCall(
		input: BashToolInput,
		ctx: AgentToolContext | undefined,
		signal?: AbortSignal,
	): Promise<PreparedBashCall> {
		const rawCommand = input.command;
		const extracted = extractEffectiveBashCommand(rawCommand, input.cwd);
		const env = normalizeBashEnv(input.env);
		if (input.async && !this.#asyncEnabled) {
			throw new ToolError("Async bash execution is disabled. Enable async.enabled to use async mode.");
		}
		const effectiveCwd = extracted.cwd ? resolveToCwd(extracted.cwd, this.session.cwd) : this.session.cwd;
		const polysimDenial = checkPolysimMainDenial(extracted.command, effectiveCwd, env);
		if (polysimDenial) {
			throw new ToolError(polysimDenial.reason);
		}
		this.#checkInterception(rawCommand, extracted.command, ctx);

		// `skills: this.session.skills ?? []` used to sit here, and the `?? []` is a lie about
		// scope: `[]` asserts this session HAS no skills, which `skill-protocol.ts` honors
		// (`context?.skills ?? getActiveSkills()`). So an unresolved parent suppressed the
		// process-wide snapshot, every `skill://` resolved to "Unknown skill: X / Available:
		// none", and `expandInternalUrls` swallowed that and left the URL as a literal path,
		// which bash then reported as a missing file. Pass the absence through, and when the
		// command actually asked for a `skill://`, name the gap in the notices this tool
		// already returns instead of letting the model debug a phantom path.
		const skillScopeUnresolved =
			this.session.skills === undefined && referencesSkillUrl(rawCommand, extracted.cwd, env);
		if (skillScopeUnresolved) {
			logger.warn("bash: session skills are unresolved, skill:// URLs resolve against the process-wide set", {
				cwd: this.session.cwd,
			});
		}
		const expanded = await this.#expandInternalUrls(extracted.command, env, extracted.cwd);
		const processStopDenial = findBroadProcessStopDenial(expanded.command, bashJudgementEnv(input));
		if (processStopDenial) throw new ToolError(processStopDenial);
		if (this.#buildSlotPath) {
			const slotDenial = findBuildSlotDenial(
				stripHeredocBodies(expanded.command),
				this.#buildSlotPath,
				bashJudgementEnv({ env: expanded.env }),
				expanded.env,
			);
			if (slotDenial) throw new ToolError(slotDenial);
		}
		const deleteDenial = findRecursiveShellDeleteDenial(expanded.command, { ...process.env, ...expanded.env });
		if (deleteDenial) throw new ToolError(deleteDenial);
		const isExternalWrite = isExternalWriteBashCommand(expanded.command);
		assertCallerExecutionAllowed(this.session, signal, { isExternalWrite, abortMessage: "Command aborted" });
		const readbackDenial = checkExternalWriteBeforeExecution(this.session, expanded.command);
		if (readbackDenial) throw new ToolError(readbackDenial);

		// Best-effort cache invalidation: drop github-cache rows for any issue/PR
		// number touched by a mutating `gh` subcommand inside this bash call so
		// subsequent issue:// / pr:// reads pick up the post-mutation state
		// instead of the cached pre-mutation snapshot.
		invalidateGithubCacheForBashCommand(expanded.command);
		const commandCwd = await this.#resolveCommandCwd(expanded.cwd);
		// Homedir package-manager guard (Refs #98): refuse package-manager commands
		// whose cwd resolves to the user's home directory, where they would
		// create stray package.json / node_modules that leak into every child project.
		if (
			normalizePathForComparison(commandCwd) === normalizePathForComparison(os.homedir()) &&
			isHomedirUnsafePackageCommand(expanded.command)
		) {
			throw new ToolError(
				`Refused: package-manager command would run in the home directory (${shortenPath(commandCwd)}). ` +
					`Set an explicit cwd to a project directory instead.`,
			);
		}

		// A timeout of 0 is an explicit long-running-command contract: the user
		// must still cancel the call or job, but veyyon does not impose a deadline.
		const requestedTimeoutSec = input.timeout;
		const timeoutSec =
			requestedTimeoutSec === 0
				? undefined
				: clampTimeout("bash", requestedTimeoutSec, this.session.settings.get("tools.maxTimeout"));
		const cpuLimit = await this.#admitSpawn();
		const notices: string[] = [];
		if (timeoutSec !== undefined) {
			const timeoutClampNotice = formatTimeoutClampNotice("bash", requestedTimeoutSec, timeoutSec);
			if (timeoutClampNotice) notices.push(timeoutClampNotice);
		}
		if (skillScopeUnresolved) notices.push(SKILL_SCOPE_UNRESOLVED_NOTICE);
		const resolvedEnv = {
			...expanded.env,
			...resolveBashCallerEnv(this.session),
		};
		return {
			command: expanded.command,
			commandCwd,
			resolvedEnv,
			requestedTimeoutSec,
			timeoutSec,
			timeoutMs: timeoutSec === undefined ? undefined : timeoutSec * 1000,
			notices,
			cpuLimit,
		};
	}

	/**
	 * Check both the original command and the cwd-normalized command so leading `cd ... &&`
	 * wrappers do not hide either shell-navigation rules or the dedicated-tool command that
	 * follows the directory change.
	 */
	#checkInterception(rawCommand: string, command: string, ctx: AgentToolContext | undefined): void {
		if (!this.session.settings.get("bashInterceptor.enabled")) return;
		const rules = this.session.settings.getBashInterceptorRules();
		const commandsToCheck = rawCommand === command ? [command] : [rawCommand, command];
		for (const commandToCheck of commandsToCheck) {
			const interception = checkBashInterception(commandToCheck, ctx?.toolNames ?? [], rules);
			if (interception.block) {
				throw new ToolError(interception.message ?? "Command blocked");
			}
		}
	}

	/** Expand protocol URLs (skill://, agent://, local:/ ...) in the command, each env value, and the extracted cwd. */
	async #expandInternalUrls(
		command: string,
		env: Record<string, string> | undefined,
		cwd: string | undefined,
	): Promise<{ command: string; env: Record<string, string> | undefined; cwd: string | undefined }> {
		const internalUrlOptions: InternalUrlExpansionOptions = {
			skills: this.session.skills,
			internalRouter: InternalUrlRouter.instance(),
			cwd: this.session.cwd,
			localOptions: {
				getArtifactsDir: this.session.getArtifactsDir,
				getSessionId: this.session.getSessionId,
			},
		};
		const expandedCommand = await expandInternalUrls(command, { ...internalUrlOptions, ensureLocalParentDirs: true });
		const expandedEnv = env
			? Object.fromEntries(
					await Promise.all(
						Object.entries(env).map(async ([key, value]) => [
							key,
							await expandInternalUrls(value, {
								...internalUrlOptions,
								ensureLocalParentDirs: true,
								noEscape: true,
							}),
						]),
					),
				)
			: undefined;
		const expandedCwd =
			cwd?.includes("://") || cwd?.includes("local:/")
				? await expandInternalUrls(cwd, { ...internalUrlOptions, noEscape: true })
				: cwd;
		return { command: expandedCommand, env: expandedEnv, cwd: expandedCwd };
	}

	/** The absolute directory the command runs in, refused when it does not exist or is not a directory. */
	async #resolveCommandCwd(cwd: string | undefined): Promise<string> {
		const commandCwd = cwd ? resolveToCwd(cwd, this.session.cwd) : this.session.cwd;
		let cwdStat: fs.Stats;
		try {
			cwdStat = await fs.promises.stat(commandCwd);
		} catch (err) {
			if (isEnoent(err)) {
				throw new ToolError(`Working directory does not exist: ${shortenPath(commandCwd)}`);
			}
			throw err;
		}
		if (!cwdStat.isDirectory()) {
			throw new ToolError(`Working directory is not a directory: ${shortenPath(commandCwd)}`);
		}
		return commandCwd;
	}

	/**
	 * The session tree's budget group: pick up live settings for every limit, then refuse while
	 * any of them says so (CPU saturated, write budget spent, process cap reached, or a memory cap
	 * that cannot be enforced here). Every spawn path (PTY, executor, bridge) is gated by this one
	 * check.
	 */
	async #admitSpawn(): Promise<SessionCpuLimit | undefined> {
		const cpuLimit = sessionCpuLimit(this.session.getSessionId?.() ?? null);
		if (!cpuLimit) return undefined;
		await cpuLimit.update(
			this.session.settings.get("session.cpuLimitCores"),
			this.session.settings.get("session.cpuLimitKill"),
			sessionBudgetLimits(this.session.settings),
		);
		await cpuLimit.gateSpawn("a bash command");
		return cpuLimit;
	}

	#startAsyncCall(
		call: PreparedBashCall,
		onUpdate: AgentToolUpdateCallback<BashToolDetails> | undefined,
	): AgentToolResult<BashToolDetails> {
		if (!this.session.asyncJobManager) {
			throw new ToolError("Async job manager unavailable for this session.");
		}
		const job = this.#startManagedBashJob({ ...call, onUpdate, forwardUpdates: false });
		return buildBackgroundStartResult(job.jobId, "", call.timeoutSec, {
			requestedTimeoutSec: call.requestedTimeoutSec,
			notices: call.notices,
		});
	}

	/**
	 * Run the call as a managed job and wait on it in the foreground until it finishes, the
	 * auto-background or stall timer moves it to the background, the operator backgrounds it, or
	 * the caller aborts.
	 */
	async #runManagedForeground(
		call: PreparedBashCall,
		manager: AsyncJobManager,
		backgroundAfterSec: number | undefined,
		signal: AbortSignal | undefined,
		onUpdate: AgentToolUpdateCallback<BashToolDetails> | undefined,
		reportWatchdogDeadline: AgentToolContext["reportWatchdogDeadline"],
	): Promise<AgentToolResult<BashToolDetails>> {
		const { timeoutMs, timeoutSec } = call;
		// A per-call `backgroundAfter` is the model's own deadline. It overrides the
		// configured threshold and arms the wall-clock timer even when the setting
		// is off, because asking for it IS the opt-in.
		const requestedBackgroundAfterMs =
			backgroundAfterSec === undefined ? undefined : Math.max(0, Math.floor(backgroundAfterSec * 1000));
		const autoBackgroundActive = requestedBackgroundAfterMs !== undefined || this.#autoBackgroundEnabled;
		const configuredThresholdMs = requestedBackgroundAfterMs ?? this.#autoBackgroundThresholdMs;
		// Wall-clock timer only when auto-background is on, stall timer only
		// when stall detection is on. With neither, the race still runs so the
		// manual key and the completion path stay live, just without a timer.
		const wallThresholdMs = autoBackgroundActive ? resolveWaitMs(configuredThresholdMs, timeoutMs) : 0;
		const stallMs = this.#stallDetectionEnabled ? this.#resolveStallWaitMs(timeoutMs) : 0;
		// "Immediately" is a CONFIGURED zero, never a clamped one. `resolveWaitMs`
		// collapses the timer to 0 when the command's own timeout would fire
		// first, and reading that as "background now" would shunt every
		// short-timeout command straight to a background job the moment
		// auto-background became the default.
		const startBackgrounded = autoBackgroundActive && configuredThresholdMs === 0;
		const job = this.#startManagedBashJob({
			...call,
			onUpdate,
			forwardUpdates: !startBackgrounded,
			reportWatchdogDeadline: startBackgrounded ? undefined : reportWatchdogDeadline,
		});
		const backgroundOptions = { requestedTimeoutSec: call.requestedTimeoutSec, notices: call.notices };
		if (startBackgrounded) {
			return buildBackgroundStartResult(job.jobId, "", timeoutSec, {
				...backgroundOptions,
				reason: "threshold",
			});
		}
		// Suppress the completion delivery up front so a job finishing while we
		// foreground-wait cannot also be injected by the delivery loop. Lifted
		// via resumeDeliveries() if we end up backgrounding after all.
		manager.acknowledgeDeliveries([job.jobId]);
		const waitResult = await this.#waitForManagedBashJob(job, { thresholdMs: wallThresholdMs, stallMs, signal });
		switch (waitResult.kind) {
			case "completed":
				manager.release(job.jobId);
				return waitResult.result;
			case "failed":
				manager.release(job.jobId);
				throw waitResult.error;
			case "aborted":
				manager.cancel(job.jobId);
				manager.resumeDeliveries([job.jobId]);
				throw new ToolAbortError(job.getLatestText() || "Command aborted");
		}
		job.stopUpdates();
		manager.resumeDeliveries([job.jobId]);
		return buildBackgroundStartResult(job.jobId, job.getLatestText(), timeoutSec, {
			...backgroundOptions,
			reason: waitResult.reason,
		});
	}

	/** Run the call on the client's terminal, releasing the terminal however the run ends. */
	async #runOnClientTerminal(
		call: PreparedBashCall,
		handle: ClientBridgeTerminalHandle,
		wallTimeStart: number,
		signal: AbortSignal | undefined,
		onUpdate: AgentToolUpdateCallback<BashToolDetails> | undefined,
	): Promise<AgentToolResult<BashToolDetails>> {
		const resultOptions = { requestedTimeoutSec: call.requestedTimeoutSec, terminalId: handle.terminalId };
		// The successful-exit final output fetch must consume the same terminal
		// execution budget, not restart a deadline after waitForExit resolves.
		const executionDeadline =
			call.timeoutMs !== undefined && call.timeoutMs > 0 ? performance.now() + call.timeoutMs : undefined;
		try {
			// Emit partial update so the editor can embed the live terminal card.
			onUpdate?.({ content: [], details: { terminalId: handle.terminalId } });
			const exitStatus = await waitForClientTerminal(handle, call.timeoutMs, signal, onUpdate);
			if (exitStatus === "timeout") {
				let current = { output: "", truncated: false };
				try {
					// The command already timed out. Give buffered output only a
					// short best-effort read; an unresponsive editor must not hold
					// the timeout result or terminal cleanup indefinitely.
					const read = Promise.resolve()
						.then(() => handle.currentOutput())
						.then(output => ({ kind: "output" as const, output }));
					const finalRead = await settleWithin(read, 250, { kind: "expired" as const });
					if (finalRead.kind === "output") current = finalRead.output;
					else logger.warn("ACP terminal final output read unconfirmed after timeout");
				} catch {
					logger.warn("ACP terminal final output read failed after timeout");
				}
				const timedOutResult: BashInteractiveResult = summarizeBridgeOutput(
					guardClientTerminalOutput(current, true),
					{
						exitCode: undefined,
						cancelled: false,
						timedOut: true,
					},
				);
				return this.#buildCompletedResult(timedOutResult, call.timeoutSec, {
					...resultOptions,
					notices: call.notices,
					wallTimeMs: performance.now() - wallTimeStart,
				});
			}

			// Keep the final read bounded and sanitize its cumulative snapshot.
			const finalOutput = guardClientTerminalOutput(
				await readFinalClientTerminalOutput(handle, signal, executionDeadline, call.timeoutSec),
				true,
			);
			const { exitCode, signal: exitSignal } = clientTerminalExit(exitStatus);
			const bridgeResult: BashResult = {
				...summarizeBridgeOutput(finalOutput, { exitCode, cancelled: false }),
				signal: exitSignal,
			};
			const bridgeNotices: string[] = [];
			if (finalOutput.truncated) bridgeNotices.push("(output truncated)");
			for (const notice of call.notices) bridgeNotices.push(notice);
			return this.#buildCompletedResult(bridgeResult, call.timeoutSec, {
				...resultOptions,
				command: call.command,
				notices: bridgeNotices,
				wallTimeMs: performance.now() - wallTimeStart,
			});
		} finally {
			try {
				// Release is an external client RPC; a dead editor cannot
				// keep a completed or cancelled local tool waiting forever.
				const released = await settleWithin(
					Promise.resolve()
						.then(() => handle.release())
						.then(() => true),
					1_000,
					false,
				);
				if (!released) logger.warn("ACP terminal release unconfirmed after deadline");
			} catch {
				logger.warn("ACP terminal release failed");
			}
		}
	}

	/** Run the call in this process: on the operator's terminal when a PTY was asked for and is available, else through the executor. */
	async #runLocal(
		call: PreparedBashCall,
		pty: boolean,
		signal: AbortSignal | undefined,
		onUpdate: AgentToolUpdateCallback<BashToolDetails> | undefined,
		ctx: AgentToolContext | undefined,
	): Promise<AgentToolResult<BashToolDetails>> {
		const { timeoutSec, notices, cpuLimit } = call;
		const interactiveUi = canUseInteractiveBashPty(pty, ctx) ? ctx?.ui?.terminal : undefined;
		if (pty && !interactiveUi) {
			notices.push("pty requested but unavailable in this environment; ran without a terminal");
		}
		const { result, wallTimeMs } = await this.#spawnLocal(
			call,
			interactiveUi,
			signal,
			onUpdate,
			ctx?.reportWatchdogDeadline,
		);
		// A SIGTERM'd command might be the CPU budget's kill, not a crash: when
		// the watcher fired one, say so on the result.
		if (("signal" in result ? result.signal : undefined) === 15) {
			const killReport = cpuLimit?.consumeKillReport();
			if (killReport) notices.push(killReport);
		}
		const captureNotice =
			"artifactError" in result && result.artifactError
				? `\n\n[${formatArtifactErrorNotice(result.artifactError)}]`
				: "";
		if (result.cancelled) {
			// PTY output carries no cancel/timeout notice of its own; annotate so
			// the model can tell an abort from a plain failure. Cap first so a
			// killed command's output cannot exceed the inline budget.
			const out = await this.#boundBashOutput(normalizeResultOutput(result), result);
			const message =
				isInteractiveResult(result) && out ? appendNotice(out, "[Command aborted]") : out || "Command aborted";
			if (signal?.aborted) {
				throw new ToolAbortError(`${message}${captureNotice}`);
			}
			throw new ToolError(`${message}${captureNotice}`);
		}
		if (isInteractiveResult(result) && result.timedOut) {
			const out = await this.#boundBashOutput(normalizeResultOutput(result), result);
			const message =
				timeoutSec === undefined ? "Command timed out" : `Command timed out after ${timeoutSec} seconds`;
			throw new ToolError(`${out ? `${out}\n\n[${message}]` : message}${captureNotice}`);
		}
		return this.#buildCompletedResult(result, timeoutSec, {
			command: call.command,
			requestedTimeoutSec: call.requestedTimeoutSec,
			notices,
			wallTimeMs,
		});
	}

	#resolveArtifactMaxBytes(): number | undefined {
		const cap = this.session.settings?.get?.("tools.artifactMaxBytes");
		return cap !== undefined ? resolveOutputSinkArtifactMaxBytes(this.session.settings) : undefined;
	}

	/** Spawn the command on the operator's terminal when `interactiveUi` is set, else through the executor streaming its tail. */
	async #spawnLocal(
		{ command, commandCwd, resolvedEnv, timeoutMs, cpuLimit }: PreparedBashCall,
		interactiveUi: ExtensionTerminalCapability | undefined,
		signal: AbortSignal | undefined,
		onUpdate: AgentToolUpdateCallback<BashToolDetails> | undefined,
		reportWatchdogDeadline: AgentToolContext["reportWatchdogDeadline"],
	): Promise<{ result: BashResult | BashInteractiveResult; wallTimeMs: number }> {
		// Track output for streaming updates (tail only)
		const tailBuffer = new TailBuffer(DEFAULT_MAX_BYTES);
		// Allocate artifact for truncated output storage
		const { path: artifactPath, id: artifactId } = (await this.session.allocateOutputArtifact?.("bash")) ?? {};
		const wallTimeStart = performance.now();
		const cpuBudgetId = cpuLimit && (await cpuLimit.ensureGroup()) ? cpuLimit.budgetName : undefined;
		const result: BashResult | BashInteractiveResult = interactiveUi
			? await runInteractiveBashPty(interactiveUi, {
					command,
					cwd: commandCwd,
					timeoutMs,
					signal,
					env: resolvedEnv,
					artifactPath,
					artifactId,
					spillThreshold: inlineBudgetFor(this.session),
					artifactMaxBytes: this.#resolveArtifactMaxBytes(),
					...(cpuBudgetId ? { cpuBudgetId } : {}),
				})
			: await executeBash(command, {
					cwd: commandCwd,
					sessionKey: this.session.getSessionId?.() ?? undefined,
					timeout: timeoutMs ?? 0,
					signal,
					reportWatchdogDeadline,
					env: resolvedEnv,
					redactOutput: this.session.obfuscateProviderText,
					artifactPath,
					artifactId,
					spillThreshold: inlineBudgetFor(this.session),
					artifactMaxBytes: this.#resolveArtifactMaxBytes(),
					onChunk: streamTailUpdates(tailBuffer, onUpdate),
					onMinimizedSave: originalText => saveBashOriginalArtifact(this.session, originalText),
				});
		return { result, wallTimeMs: performance.now() - wallTimeStart };
	}
}

function formatResultOutput(result: BashResult | BashInteractiveResult): string {
	return normalizeResultOutput(result) || "(no output)";
}

function buildBackgroundStartResult(
	jobId: string,
	previewText: string,
	timeoutSec: number | undefined,
	options: { requestedTimeoutSec?: number; notices?: readonly string[]; reason?: BackgroundReason } = {},
): AgentToolResult<BashToolDetails> {
	const reason: BackgroundReason = options.reason ?? "threshold";
	const details: BashToolDetails = {
		async: { state: "running", jobId, type: "bash", reason },
	};
	if (timeoutSec === undefined) {
		details.timeoutDisabled = true;
	} else {
		details.timeoutSeconds = timeoutSec;
	}
	if (options.requestedTimeoutSec !== undefined && options.requestedTimeoutSec !== timeoutSec) {
		details.requestedTimeoutSeconds = options.requestedTimeoutSec;
	}
	const lines: string[] = [];
	const trimmedPreview = previewText.trimEnd();
	if (trimmedPreview.length > 0) {
		lines.push(trimmedPreview, "");
	}
	if (options.notices?.length) {
		lines.push(...options.notices, "");
	}
	lines.push(formatBackgroundNotice(jobId, reason));
	return {
		content: [{ type: "text", text: lines.join("\n") }],
		details,
	};
}

function extractTextResult(result: AgentToolResult<BashToolDetails>): string {
	return result.content.find(block => block.type === "text")?.text ?? "";
}

/**
 * Resolve to a `stall` background result once the job has produced no new
 * output for `stallMs`. Every output chunk pushes `getLastOutputAt()`
 * forward, resetting the idle window, so a command that keeps printing never
 * stalls. The poll is capped so the loop exits promptly after `signal`
 * fires (the race already having a winner).
 */
async function watchStall(
	job: ManagedBashJobHandle,
	stallMs: number,
	signal: AbortSignal,
): Promise<{ kind: "background"; reason: BackgroundReason }> {
	const POLL_CAP_MS = 500;
	while (!signal.aborted) {
		const idleMs = performance.now() - job.getLastOutputAt();
		const remainingMs = stallMs - idleMs;
		if (remainingMs <= 0) {
			return { kind: "background", reason: "stall" };
		}
		await Bun.sleep(Math.min(remainingMs, POLL_CAP_MS));
	}
	// The race is already settled; never resolve so this loser is discarded.
	return await new Promise<never>(() => {});
}

/**
 * The foreground wait for a `baseMs` timer, capped just under the hard
 * timeout: there is no point backgrounding (or flagging a stall) a second
 * before the command would time out anyway. `baseMs <= 0` disables the
 * timer (returns `0`). Shared by the auto-background and stall timers so the
 * clamp lives in ONE place.
 */
function resolveWaitMs(baseMs: number, timeoutMs: number | undefined): number {
	return resolveAutoBackgroundWaitMs(baseMs, timeoutMs);
}

/**
 * Bind ACP terminal creation to the command's abort/deadline. The editor RPC
 * has no cancellation handle, so a late result is killed and released rather
 * than handed to an already cancelled tool. Local settlement is prompt even
 * when the remote terminal/create reply never arrives.
 *
 * This does not promise to stop a remote command whose client never returns
 * its terminal identity: only the client can make that guarantee.
 */
async function createClientTerminalWhileActive(
	create: () => Promise<ClientBridgeTerminalHandle>,
	signal: AbortSignal | undefined,
	timeoutMs: number | undefined,
	timeoutSec: number | undefined,
): Promise<ClientBridgeTerminalHandle> {
	if (signal?.aborted) throw new ToolAbortError("Command aborted");
	let abandoned = false;
	let handedOff = false;
	let createdHandle: ClientBridgeTerminalHandle | undefined;
	let cleanupStarted = false;
	const cleanupLate = (handle: ClientBridgeTerminalHandle): void => {
		if (cleanupStarted) return;
		cleanupStarted = true;
		// The caller has already settled on abort/deadline. Observe every
		// asynchronous cleanup failure without withholding its cancellation.
		void (async () => {
			try {
				// The client may stop answering RPCs after cancellation. Wait
				// briefly for kill, then attempt release even if kill is stuck.
				const kill = Promise.resolve().then(() => handle.kill());
				const outcome = await settleWithin(kill, 1_000, "timed-out" as const);
				if (outcome === "timed-out") {
					logger.warn("ACP late terminal kill unconfirmed after cancellation");
				}
			} catch {
				logger.warn("ACP late terminal kill failed after command cancellation");
			}
			try {
				const release = Promise.resolve().then(() => handle.release());
				const outcome = await settleWithin(release, 1_000, "timed-out" as const);
				if (outcome === "timed-out") {
					logger.warn("ACP late terminal release unconfirmed after command cancellation");
				}
			} catch {
				logger.warn("ACP late terminal release failed after command cancellation");
			}
		})();
	};
	const interrupted = Promise.withResolvers<never>();
	const onAbort = (): void => {
		if (abandoned) return;
		abandoned = true;
		interrupted.reject(new ToolAbortError("Command aborted"));
		if (createdHandle && !handedOff) cleanupLate(createdHandle);
	};
	signal?.addEventListener("abort", onAbort, { once: true });
	const timer =
		timeoutMs !== undefined && timeoutMs > 0
			? setTimeout(() => {
					if (abandoned) return;
					abandoned = true;
					const message =
						timeoutSec === undefined ? "Command timed out" : `Command timed out after ${timeoutSec} seconds`;
					interrupted.reject(new ToolError(message));
					if (createdHandle && !handedOff) cleanupLate(createdHandle);
				}, timeoutMs)
			: undefined;
	const pending = Promise.resolve().then(() => {
		// If a synchronous abort occurred after adding the listener, do not
		// start a remote command merely because creation was queued.
		if (abandoned || signal?.aborted) throw new ToolAbortError("Command aborted");
		return create();
	});
	const guarded = pending.then(handle => {
		createdHandle = handle;
		if (abandoned || signal?.aborted) {
			cleanupLate(handle);
			throw new ToolAbortError("Command aborted");
		}
		return handle;
	});
	// When abort wins the race, the remote RPC can still resolve/reject later.
	// Its observation and cleanup must outlive the returned tool promise.
	void guarded.catch(() => undefined);
	try {
		if (signal?.aborted) onAbort();
		const handle = await Promise.race([guarded, interrupted.promise]);
		if (abandoned || signal?.aborted) {
			cleanupLate(handle);
			throw new ToolAbortError("Command aborted");
		}
		handedOff = true;
		return handle;
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
	}
}

/**
 * ACP returns cumulative snapshots, not chunks. Classify each snapshot from its start,
 * holding incomplete records and assignment prefixes until the command's final read.
 * A truncated snapshot has lost its start at an arbitrary character, and that lost prefix
 * can hold the assignment name, table header or earlier rows that classify the rest, so it
 * is withheld whole rather than classified from a suffix.
 */
function guardClientTerminalOutput(output: ClientBridgeTerminalOutput, completed = false): ClientBridgeTerminalOutput {
	if (output.truncated) return { ...output, output: BLOCKED_OUTPUT_RECORD };
	const guard = new ProducerOutputGuard();
	const filtered = guard.push(output.output);
	return { ...output, output: filtered + (completed ? guard.finish() : "") };
}

/**
 * A completed ACP terminal still needs one final output RPC, but the editor
 * may stop answering after waitForExit resolved. Keep the output read within
 * the same command deadline and honor session/cancel even after process exit.
 * A late remote reply is observed by Promise.race but is not returned as success.
 */
async function readFinalClientTerminalOutput(
	handle: ClientBridgeTerminalHandle,
	signal: AbortSignal | undefined,
	deadlineAt: number | undefined,
	timeoutSec: number | undefined,
): Promise<ClientBridgeTerminalOutput> {
	if (signal?.aborted) throw new ToolAbortError("Command aborted");
	const timeoutError = (): ToolError =>
		new ToolError(timeoutSec === undefined ? "Command timed out" : `Command timed out after ${timeoutSec} seconds`);
	const remainingMs = deadlineAt === undefined ? undefined : Math.max(0, deadlineAt - performance.now());
	if (remainingMs !== undefined && remainingMs <= 0) throw timeoutError();
	const aborted = Promise.withResolvers<never>();
	const onAbort = (): void => aborted.reject(new ToolAbortError("Command aborted"));
	signal?.addEventListener("abort", onAbort, { once: true });
	let timer: NodeJS.Timeout | undefined;
	let expired: Promise<never> | undefined;
	if (remainingMs !== undefined) {
		const pending = Promise.withResolvers<never>();
		expired = pending.promise;
		timer = setTimeout(() => pending.reject(timeoutError()), remainingMs);
	}
	try {
		if (signal?.aborted) onAbort();
		const output = Promise.resolve().then(() => {
			if (signal?.aborted) throw new ToolAbortError("Command aborted");
			return handle.currentOutput();
		});
		const finalOutput = await Promise.race([output, aborted.promise, ...(expired ? [expired] : [])]);
		// An abort/expiry can arrive in the same microtask turn as an output
		// response. Do not promote a late reply to a successful tool result.
		if (signal?.aborted) throw new ToolAbortError("Command aborted");
		if (deadlineAt !== undefined && performance.now() >= deadlineAt) throw timeoutError();
		return finalOutput;
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
	}
}

/**
 * Poll the client's terminal until the process exits, the timeout elapses, or the caller
 * aborts, pushing its output on every tick. A timeout kills the command before returning, so
 * a slow `terminal/output` RPC cannot let it keep running past the enforced deadline; the
 * handle stays valid post-kill, so the buffered output is still readable. An abort kills and
 * throws.
 */
async function waitForClientTerminal(
	handle: ClientBridgeTerminalHandle,
	timeoutMs: number | undefined,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<BashToolDetails> | undefined,
): Promise<ClientBridgeTerminalExitStatus | "timeout"> {
	const exitPromise = handle.waitForExit();
	type BridgeRaceResult =
		| { kind: "exit"; status: ClientBridgeTerminalExitStatus }
		| { kind: "poll" }
		| { kind: "timeout" }
		| { kind: "aborted" }
		| { kind: "output"; output: ClientBridgeTerminalOutput };

	// Set up abort listener before entering the poll loop. The listener
	// kicks off `handle.kill()` synchronously so a `session/cancel`
	// arriving mid-poll terminates the remote command immediately,
	// instead of waiting for the next `currentOutput()` to return.
	const { promise: abortedP, resolve: resolveAborted } = Promise.withResolvers<void>();
	let killInFlight: Promise<void> | undefined;
	const fireKill = (): Promise<void> => {
		if (killInFlight) return killInFlight;
		killInFlight = (async () => {
			try {
				// A blocked remote kill RPC must not defeat cancellation or
				// prevent bounded best-effort terminal release.
				const killed = await settleWithin(
					Promise.resolve()
						.then(() => handle.kill())
						.then(() => true),
					1_000,
					false,
				);
				if (!killed) logger.warn("ACP terminal kill unconfirmed after cancellation");
			} catch {
				logger.warn("ACP terminal kill failed after cancellation");
			}
		})();
		return killInFlight;
	};
	const onAbortSignal = () => {
		resolveAborted();
		void fireKill();
	};
	signal?.addEventListener("abort", onAbortSignal, { once: true });

	// The deadline spans every poll tick, so it is one timer cleared on every exit path rather
	// than a sleep that stays armed for the full timeout after the command finishes.
	let deadlineTimer: NodeJS.Timeout | undefined;
	let timeoutPromise: Promise<{ kind: "timeout" }> | undefined;
	try {
		if (signal?.aborted) {
			await fireKill();
			throw new ToolAbortError("Command aborted");
		}
		if (timeoutMs) {
			const { promise, resolve } = Promise.withResolvers<{ kind: "timeout" }>();
			deadlineTimer = setTimeout(() => resolve({ kind: "timeout" }), timeoutMs);
			timeoutPromise = promise;
		}
		for (;;) {
			const racers: Array<Promise<BridgeRaceResult>> = [
				exitPromise.then(s => ({ kind: "exit" as const, status: s })),
			];
			if (timeoutPromise) racers.push(timeoutPromise);
			if (signal) {
				racers.push(abortedP.then(() => ({ kind: "aborted" as const })));
			}
			const raced = await settleWithin(Promise.race(racers), BRIDGE_POLL_INTERVAL_MS, { kind: "poll" as const });
			if (raced.kind === "aborted" || signal?.aborted) {
				await fireKill();
				throw new ToolAbortError("Command aborted");
			}
			if (raced.kind === "timeout") {
				await fireKill();
				return "timeout";
			}
			if (raced.kind === "exit") return raced.status;

			// A slow terminal/output RPC must race the same timeout as the
			// exit poll. The previous read omitted timeoutPromise and could
			// strand a command even after its kill deadline fired.
			const pollRacers: Array<Promise<BridgeRaceResult>> = [
				Promise.resolve()
					.then(() => handle.currentOutput())
					.then(output => ({ kind: "output" as const, output })),
				abortedP.then(() => ({ kind: "aborted" as const })),
			];
			if (timeoutPromise) pollRacers.push(timeoutPromise);
			const polled = await Promise.race(pollRacers);
			if (polled.kind === "aborted" || signal?.aborted) {
				await fireKill();
				throw new ToolAbortError("Command aborted");
			}
			if (polled.kind === "timeout") {
				await fireKill();
				return "timeout";
			}
			if (polled.kind !== "output") continue;
			onUpdate?.({
				content: [{ type: "text", text: guardClientTerminalOutput(polled.output).output }],
				details: { terminalId: handle.terminalId },
			});
		}
	} finally {
		clearTimeout(deadlineTimer);
		signal?.removeEventListener("abort", onAbortSignal);
	}
}
