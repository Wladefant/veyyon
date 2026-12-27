/**
 * The one owner of "is this bash command critical".
 *
 * WHY THIS IS NOT A REGEX. `FLAGGED_BASH_PATTERNS` matches the command as
 * TEXT, and every published home-directory wipe happened at EXPANSION time,
 * after such a check passes. The pattern for recursive deletion is
 * `/\brm\s+-[a-z]*[rRfF][a-z]*\s+\//i`, which anchors the slash immediately
 * after the flags. That makes it a first-ARGUMENT check presented as a command
 * check, so it flags `rm -rf /` and misses all of these:
 *
 *     rm -rf ~/                          the shell expands the tilde, the regex does not
 *     rm -rf ~
 *     rm -rf $HOME
 *     rm -rf "$HOME"/
 *     rm -rf ${HOME}/.config
 *     rm -rf tests/patches/plan/ ~/      December 2025, a real home directory
 *     rm -rf tests/ /                    literal root, just not the first target
 *     rm -rf "$dir"/*                    July 2026, `dir` expanded to nothing
 *     find ~ -delete                     not `rm` at all
 *
 * So this module does the small amount of shell the question needs: split the
 * line into segments, split each segment into words the way a shell would,
 * expand the parts of a word whose value we can know, and then ask whether any
 * resulting target is a path no agent should be recursively deleting.
 *
 * IT FAILS CLOSED ON WHAT THE WORD CAN BECOME. A word we cannot expand is
 * instantiated with the values that make a path dangerous — empty, the root,
 * the home directory — and every concrete result is judged by the same
 * classifier a literal path goes through. `rm -rf "$dir"/*` has no safe
 * reading, because an empty `dir` starts the delete at the root, and nothing in
 * the text says whether it is. `rm -rf "$dir/facet"` has one: its worst reading
 * is `/facet`, which is an ordinary path in the literal spelling too. Refusing
 * both is what a blanket rule did, and the cost of that is not one prompt but a
 * floor an operator switches off. See judgeDeleteTarget for the residual this
 * accepts.
 *
 * WHAT IT IS NOT. This is not containment. A shell function, an `eval`, or a
 * script invoked by name defeats any parser, and the layer that does not
 * depend on being right is the kernel refusing the write. See
 * `FINDING-A-BLOCKED-COMMAND-IS-A-GUESS-UNTIL-THE-KERNEL-REFUSES-THE-WRITE`.
 */

import * as os from "node:os";

/**
 * Whether a flagged bash shape survives the yolo rung.
 *
 * `destroys` is irreversible loss of data or of this host: a formatted disk, an
 * overwritten device, a system account file, a delete running as root. This is
 * the floor the yolo rung and the `/yolo` bypass keep, and it is the only thing
 * the rung's own copy has ever promised still asks: "only blatantly destructive
 * commands (rm -rf / and its expansions)".
 *
 * `dangerous` runs code nobody read, restarts the host, or wires a shell to a
 * socket. Every rung below yolo stops on it exactly as it stops on `destroys`,
 * because both force a prompt at a tier that would otherwise run. Yolo does
 * not, and that is the point: an operator who typed `curl … | sh` themselves,
 * in the rung whose entire purpose is to stop asking, was being asked with the
 * reason "Critical pattern detected". A floor that catches an install is not a
 * floor, it is the `auto` rung wearing yolo's label.
 */
export type BashRiskSeverity = "destroys" | "dangerous";

/** One flagged bash shape: what to match, how bad it is, and what to tell the operator. */
export interface FlaggedBashPattern {
	readonly pattern: RegExp;
	readonly severity: BashRiskSeverity;
	/** Why this call stopped, shown verbatim as the approval dialog's reason. */
	readonly reason: string;
}

/**
 * Bash shapes flagged for approval policy.
 *
 * These are the shapes that are about TEXT rather than about a path: a fork
 * bomb, `mkfs`, `curl | sh`, writing to a raw device. There is nothing to
 * expand in any of them, so a pattern is the right tool and they stay here
 * beside the expansion-aware rules rather than in a second file.
 *
 * The recursive-deletion pattern that used to lead this list is gone, replaced
 * by [`findCriticalBashRisk`]. It could not be fixed by tightening: it read the
 * command as text, and the damage happens after expansion.
 *
 * Kept intentionally tight. The cost of a false negative is data loss or a
 * compromised host, while false positives remain actionable through user policy
 * control. New patterns should target shapes that are virtually never
 * legitimate in automation, and MUST pick a severity by the test above: a
 * `destroys` entry is one an operator would want stopped even after saying
 * "stop asking me".
 *
 * Every entry carries its own reason. The single "Critical pattern detected"
 * they used to share named the mechanism rather than the risk, so the dialog
 * told the operator that something in a list matched, and nothing about what.
 */
export const FLAGGED_BASH_PATTERNS: readonly FlaggedBashPattern[] = [
	{ pattern: /\bsudo\s+rm\b/i, severity: "destroys", reason: "Deletes files as root" },
	// `chmod -R 777 /`, then `chmod -R u+x /` and `chmod -R u+rwx,o+w /etc` (symbolic mode, root target).
	{ pattern: /\bchmod\s+-R\s+[0-7]+\s+\//i, severity: "destroys", reason: "Rewrites permissions from a system root" },
	{
		pattern: /\bchmod\s+-R\s+[ugoa+\-=rwxXst,]+\s+\//,
		severity: "destroys",
		reason: "Rewrites permissions from a system root",
	},
	{ pattern: /\bchown\s+-R\s+\S+\s+\//i, severity: "destroys", reason: "Rewrites ownership from a system root" },

	// Fork bomb (a few common spacings). Not data loss, but the host is gone
	// until it is power-cycled, and nobody types one on purpose.
	{ pattern: /:\(\)\s*\{\s*:\s*\|\s*:/i, severity: "destroys", reason: "Fork bomb: takes this host down" },

	// Disk / filesystem destruction.
	{ pattern: />\s*\/dev\/sd[a-z]/i, severity: "destroys", reason: "Writes over a raw disk device" },
	{ pattern: /\bmkfs(\.|\b)/i, severity: "destroys", reason: "Formats a filesystem" },
	{ pattern: /\bdd\s+if=.+of=\/dev\//i, severity: "destroys", reason: "Writes a raw image over a device" },
	{ pattern: /\bshred\s+\/dev\//i, severity: "destroys", reason: "Shreds a raw device" },
	{ pattern: /\bcryptsetup\b/i, severity: "destroys", reason: "Reconfigures disk encryption" },

	// System-config destruction.
	{
		pattern: />\s*\/etc\/(?:passwd|shadow|sudoers)\b/i,
		severity: "destroys",
		reason: "Overwrites a system account file",
	},
	// `tee /etc/passwd`, `tee -a /etc/sudoers`.
	{
		pattern: /\btee\s+(?:-a\s+)?\/etc\/(?:passwd|shadow|sudoers)\b/i,
		severity: "destroys",
		reason: "Overwrites a system account file",
	},

	// Remote-fetch-then-execute (curl/wget piped to a shell or process-subbed).
	{
		pattern: /\b(?:curl|wget|fetch)\b[^|]*\|\s*(?:bash|sh|zsh|fish)\b/i,
		severity: "dangerous",
		reason: "Runs a script fetched from the network",
	},
	// Process-sub variants — `bash <(curl …)`, `source <(curl …)`, `. <(curl …)`. `.` and `source` are
	// anchored to a command boundary so `find . -name` and similar don't false-positive.
	{
		pattern: /(?:^|[\s;&|(])(?:bash|sh|zsh|source|\.)\s+<\(\s*(?:curl|wget|fetch)\b/i,
		severity: "dangerous",
		reason: "Runs a script fetched from the network",
	},
	// `eval "$(curl …)"` / `eval $(curl …)` / `eval \`curl …\``.
	{
		pattern: /\beval\s+["'`]?\$\(\s*(?:curl|wget|fetch)\b|\beval\s+`\s*(?:curl|wget|fetch)\b/i,
		severity: "dangerous",
		reason: "Runs a script fetched from the network",
	},

	// Process/host control.
	{ pattern: /\bkill\s+-9\s+1\b/, severity: "dangerous", reason: "Kills process 1" },
	// Must sit at command position so `npm run reboot-tests` or
	// `echo 'shutdown the queue'` don't false-positive.
	{
		pattern: /(?:^|[\s;&|(])(?:shutdown|poweroff|reboot|halt)(?:\s|$|[;|&])/i,
		severity: "dangerous",
		reason: "Shuts down or reboots this host",
	},
	{
		pattern: /(?:^|[\s;&|(])init\s+0\b/i,
		severity: "dangerous",
		reason: "Shuts down or reboots this host",
	},

	// Network-shell exfil: `nc -e` / `nc -c`.
	{
		pattern: /\bnc\b[^|;]*\s-[a-zA-Z]*[ec][a-zA-Z]*\s/i,
		severity: "dangerous",
		reason: "Wires a shell to a network socket",
	},
];

/**
 * The first flagged shape in `hostText`, or `undefined`.
 *
 * Order in the table decides which reason an operator sees when a line trips
 * two entries, and the destructive entries lead deliberately: a line that both
 * formats a disk and fetches a script is a disk being formatted.
 */
export function findFlaggedBashPattern(hostText: string): FlaggedBashPattern | undefined {
	if (hostText === "") return undefined;
	return FLAGGED_BASH_PATTERNS.find(entry => entry.pattern.test(hostText));
}

/**
 * Absolute paths a recursive delete may never target.
 *
 * The home directory itself is added at check time from the caller's
 * environment, because it is the one protected root whose value is not a
 * constant. Ancestors of the home directory are protected implicitly: deleting
 * `/home` takes the home directory with it.
 */
export const PROTECTED_ROOTS = [
	"/",
	"/bin",
	"/boot",
	"/dev",
	"/etc",
	"/lib",
	"/opt",
	"/proc",
	"/root",
	"/sbin",
	"/srv",
	"/sys",
	"/usr",
	"/var",
	"/Applications",
	"/Library",
	"/System",
	"/Users",
	"/Volumes",
] as const;

/**
 * Home directories whose ENTIRE SUBTREE is refused, down to a single file.
 *
 * A private key or a credentials file is not recoverable by reinstalling
 * anything and is not regenerable from a lockfile, so `rm -rf ~/.aws/credentials`
 * is refused exactly as `rm -rf ~/.aws` is. The list is short on purpose: every
 * entry costs an approval prompt on any cleanup that reaches inside it.
 */
export const SECRET_HOME_DIRECTORIES = [".ssh", ".aws", ".gnupg", ".config/gcloud"] as const;

/**
 * Home directories protected AS DIRECTORIES: deleting one of these, or anything
 * that contains it, is refused, while deleting something INSIDE it is ordinary
 * work.
 *
 * `rm -rf ~/.config` takes every application's settings with it and is
 * virtually never what was meant. `rm -rf ~/.config/some-app` is a normal
 * cleanup, and refusing it would earn the guard a reputation for crying wolf,
 * which is how a guard ends up switched off.
 */
export const PROTECTED_HOME_DIRECTORIES = [
	".config",
	".kube",
	".docker",
	".veyyon",
	".claude",
	".local",
	".cache",
] as const;

/** Commands that remove a tree when given the right flags. */
const RECURSIVE_DELETE_COMMANDS = new Set(["rm", "rmdir", "shred", "srm"]);

/** Commands that rewrite a tree in place and are as destructive as a delete. */
const RECURSIVE_REWRITE_COMMANDS = new Set(["chmod", "chown", "chgrp"]);

/**
 * A command line that creates a temporary directory and then deletes exactly
 * that directory destroys nothing it did not create, so it is not critical.
 *
 * This is the `TMP=$(mktemp -d) && … && rm -rf "$TMP"` shape, which is the
 * single most common cleanup an agent writes. The guard used to refuse it, and
 * it was right to on the evidence it had: `$(mktemp -d)` is a command
 * substitution, which is one opaque word, so by the time it reached
 * `rm -rf "$TMP"` the variable was unresolvable and an unresolvable word in a
 * recursive delete fails closed. The refusal was sound and the answer was
 * still wrong, because the command text says where that value came from.
 *
 * WHAT CROSSES A SEGMENT BOUNDARY IS PROVENANCE, NOT A VALUE. Carrying the
 * value would reopen `cd / && rm -rf $PWD`, where an earlier segment rewrites
 * the very variable about to be judged. A name in this set carries no value,
 * so it cannot resolve any other expansion; it unlocks one shape and widens
 * nothing else.
 *
 * Three conditions, all required, and each one is a hole if dropped:
 *
 *   1. the value is a bare `mktemp` substitution, so the path is one this
 *      command line created rather than one it was handed;
 *   2. the name is not reassigned between the creation and the delete;
 *   3. the delete target is the WHOLE word `$VAR`, with no suffix and no glob.
 *
 * The third is the one that matters. `rm -rf "$TMP"/*` stays critical forever:
 * if `mktemp` failed then `TMP` is empty and that command is `rm -rf /*`, which
 * is the July 2026 incident in this module's header, and no exemption reaches
 * it. A suffix like `rm -rf "$TMP"/sub` is not exempted here either; it is
 * allowed one layer down, because judgeDeleteTarget reads its worst instantiation
 * as `/sub` and an ordinary top-level path is not the floor's business. Keeping
 * the gate narrow is what makes that a decision about the PATH rather than a
 * widening of provenance.
 */
function isMktempCreation(value: string): boolean {
	const body = /^\$\(([\s\S]*)\)$/.exec(value)?.[1] ?? /^`([\s\S]*)`$/.exec(value)?.[1];
	if (body === undefined) return false;
	// The substitution must be ONE `mktemp` call, so its output is the path
	// mktemp made. A chained or redirected body can print anything at all.
	if (/[;&|\n<>`]|\$\(/.test(body)) return false;
	const parts = body.trim().split(/\s+/);
	const name = parts[0];
	if (name === undefined || basename(name) !== "mktemp") return false;
	for (const arg of parts.slice(1)) {
		// `-u` asks for a name WITHOUT creating it, so the path is one this
		// command did not make and something else may hold by the time rm runs.
		if (arg === "--dry-run" || arg === "-u") return false;
		if (arg.startsWith("-") && !arg.startsWith("--") && arg.includes("u")) return false;
	}
	// Where mktemp is told to put the directory does not matter: `-p /etc` still
	// creates one fresh entry and the delete still removes only that entry.
	return true;
}

/** True when this word is the whole, unquoted name of a self-created temp path. */
function namesSelfCreatedTemp(raw: { text: string; literal: boolean }, created: ReadonlySet<string>): boolean {
	// `'$TMP'` is a request to delete a directory actually named `$TMP`, which
	// is not the one we created, so it is judged normally.
	if (raw.literal) return false;
	const name =
		/^\$([A-Za-z_][A-Za-z0-9_]*)$/.exec(raw.text)?.[1] ?? /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(raw.text)?.[1];
	return name !== undefined && created.has(name);
}

/** Commands that can run shell text this scan never sees. */
const RUNS_UNSEEN_SHELL = new Set(["eval", "source", ".", "bash", "sh", "zsh", "dash", "ksh", "ash"]);

/**
 * Withdraw the mktemp exemption from every name this segment could rebind.
 *
 * The exemption is keyed on a NAME, and a name can be written again, so the
 * rule that keeps it honest is "not reassigned since". There is nothing
 * unrebindable to key on instead: the guard sees command text, the delete
 * target is spelled `$T`, and `$T` is a name by definition. So the key stays a
 * name and this is what makes it sound.
 *
 * It is an ALLOWLIST on how the name is spelled, not a list of the builtins
 * that write one. Reading a name spells it as an expansion, `$T` or `${T}`.
 * Writing one spells it BARE, and every shell form does: `T=`, `export T=`,
 * `declare T=`, `read T`, `for T in`, `printf -v T`, `getopts o T`, `let T=1`,
 * `((T=1))`. So any bare occurrence withdraws, and a construct nobody here has
 * heard of is covered as long as it names its target, which it must.
 *
 * Naming the builtins was the first attempt and it was a blocklist: `export`,
 * `declare`, `readonly`, `local`, `read` and `eval` were six holes, each
 * leaving `rm -rf /` exempt, and the seventh is whatever the next shell ships.
 *
 * The residue is a command that writes a name without spelling it here, which
 * means a script this scan cannot read. Those withdraw everything. Withdrawal
 * only ever removes an exemption, so reading a word too broadly costs one
 * question and reading it too narrowly costs a directory.
 *
 * Returns the names rather than acting on them, because there are now TWO
 * things keyed on a name that a rebinding invalidates: the mktemp exemption and
 * the value an earlier segment assigned. One scan, both withdrawals.
 */
function reboundNames(words: readonly { text: string }[], watched: ReadonlySet<string>): string[] {
	if (watched.size === 0) return [];
	if (RUNS_UNSEEN_SHELL.has(basename(words[0]?.text ?? ""))) return Array.from(watched);
	const rebound: string[] = [];
	for (const word of words) {
		const bare = /^([A-Za-z_][A-Za-z0-9_]*)(?:$|=|\[)/.exec(word.text)?.[1];
		if (bare !== undefined && watched.has(bare)) rebound.push(bare);
	}
	return rebound;
}

/**
 * Words that put an assignment behind them: `export DST=/srv`, `local d=…`.
 *
 * Not a blocklist of everything that can write a name — {@link reboundNames} is
 * what covers the rest, by withdrawing whatever it cannot read. This list only
 * decides whether the scan keeps LOOKING for assignments after the word, and
 * being wrong about a member costs a resolved value, never a missed delete.
 */
export const DECLARATION_BUILTINS: ReadonlySet<string> = new Set(["export", "declare", "typeset", "readonly", "local"]);

/**
 * The value a name carries into the REST of the command line, or `undefined`
 * when the line does not settle it.
 *
 * Two things make a value unusable, and both are answered the same way, because
 * an unresolved name in a recursive delete is already critical:
 *
 *   - the value itself holds an expansion this module cannot resolve, so the
 *     text says no more than `$OTHER` did;
 *   - the AMBIENT environment holds a different value for the same name. The
 *     scan reads a line's segments unconditionally, but the shell does not run
 *     them all: `[ -z "$DST" ] && DST=/srv; rm -rf "$DST"` reaches the delete
 *     with the ambient value when `DST` was already set, so believing the
 *     assignment would judge a path the command may never touch and wave past
 *     the one it will.
 *
 * The first of those is belt and braces rather than the only defence: a value
 * this module cannot resolve always still holds a `$`, a backtick or a `~`, and
 * `isQuietlySubstitutable` refuses to paste any of those in later. No command
 * distinguishes the two, so the branch is stated here for its meaning — unknown
 * stays unknown — and not because a test can watch it work.
 */
function carriedValue(
	literal: boolean,
	value: string,
	home: string,
	enteringEnv: NodeJS.ProcessEnv,
	ambient: NodeJS.ProcessEnv,
	name: string,
): string | undefined {
	const expanded = expandWord({ text: value, literal }, home, enteringEnv);
	if (expanded.unknown) return undefined;
	const outer = ambient[name];
	if (outer !== undefined && outer !== expanded.text) return undefined;
	return expanded.text;
}

/** What a word turned out to be once the parts we can expand were expanded. */
export interface ExpandedWord {
	/** The word with quotes removed and known expansions substituted. */
	readonly text: string;
	/** True when the word still holds an expansion whose value we cannot know. */
	readonly unknown: boolean;
	/**
	 * True when an expansion collapsed the word to nothing, or would have.
	 *
	 * Together with `unknown` it marks the one word with no reading to judge: a
	 * `~` or `$HOME` on a host where this process cannot locate the home
	 * directory. On a resolved word it records that the shell will produce this
	 * exact collapsed text, which the judge then reads as the path it is.
	 */
	readonly emptied: boolean;
	/**
	 * True when the word is unknown because a value EXISTS and this scan refuses
	 * to model it, rather than because nothing set it.
	 *
	 * The two are not the same evidence, and the severity of the verdict turns on
	 * which one it is. A variable nobody set is EMPTY when the command runs, so
	 * reading it as `/` is an assumption about a value that does not exist. But
	 * `V="/*"`, `${VAR:-/}`, a shell-maintained `$PWD` after `cd /`, and another
	 * account's `~user` are all words this scan can see are going to become a
	 * real path, and refused to paste only because pasting them would be wrong
	 * (word-splitting, globbing, an unmodelled operator, a passwd lookup). That
	 * is positive evidence of danger, so those keep the `destroys` floor while a
	 * merely-unset variable does not. Absent means "nothing set it".
	 */
	readonly unmodelled?: boolean;
}

/** Why a command was judged a risk, in words an operator can act on. */
export interface CriticalBashRisk {
	/** The command word that does the damage, e.g. `rm`. */
	readonly command: string;
	/** The argument that made it a risk, as written. */
	readonly argument: string;
	/** The path that argument resolves to, when it resolves to one. */
	readonly target?: string;
	/** One sentence naming the rule that fired. */
	readonly reason: string;
	/**
	 * Whether this survives the yolo rung. See {@link BashRiskSeverity}.
	 *
	 * Every risk here was `critical` once, which put "the variable might hold
	 * `/`" on the same floor as `rm -rf /` itself. A floor that stops
	 * `rm -rf "$BUILD_DIR"` is a floor an operator switches off, so a verdict
	 * that depends on ASSUMING a value now carries `dangerous` and yolo lets it
	 * through. See judgeUnsettledDeleteTarget for which readings are which.
	 */
	readonly severity: BashRiskSeverity;
}

/** The verdict on one delete target: why it is refused, and how badly. */
export interface DeleteVerdict {
	/** The reason, as it will read inside the sentence the caller builds. */
	readonly reason: string;
	readonly severity: BashRiskSeverity;
}

/** Characters that end one command and begin another, outside quotes. */
const SEGMENT_BREAKS = new Set([";", "&", "|", "\n", "(", ")"]);

type ShellSyntax = "posix" | "powershell" | "cmd";

function isShellEscape(character: string, quote: string | undefined, syntax: ShellSyntax): boolean {
	if (syntax === "powershell") return character === "`" && quote !== "'";
	if (syntax === "cmd") return character === "^" && !quote;
	return character === "\\" && quote !== "'";
}

/**
 * Split a command line into the individual commands it runs.
 *
 * Quoting is respected, so `echo "a; b"` is one segment and `a; b` is two.
 * This is deliberately coarser than a shell: redirections and here-documents
 * are left inside their segment, because nothing downstream reads them.
 *
 * A COMMAND SUBSTITUTION IS ONE OPAQUE WORD, not a segment break. `rm -rf
 * $(cat target.txt)` splits on the parentheses if you let it, and what is left
 * of the first segment is `rm -rf $`, whose target expands to nothing alarming.
 * That is a hole big enough to drive the whole guard through, so `$(` runs to
 * its matching `)` inside the current segment and reaches the expander as the
 * unresolvable word it is. A bare `(` still breaks, because a subshell really
 * does start a new command and its contents deserve judging.
 */
export function splitCommandSegments(line: string): string[] {
	return splitCommandSpans(line).map(span => span.text);
}

/** One command in a command line, with the bounds it occupies in that line. */
export interface CommandSpan {
	/** The command, trimmed, exactly as [`splitCommandSegments`] reports it. */
	readonly text: string;
	/** Index of the first character of the span in the line. */
	readonly start: number;
	/** Index just past the last character of the span. */
	readonly end: number;
}

interface ExtractedSubstitution {
	readonly text: string;
	readonly unclosed: boolean;
	readonly ownerSpanIndex: number;
	readonly start?: number;
}

interface SubstitutionScanBudget {
	chars: number;
	readonly limit: number;
	exceeded: boolean;
	readonly seen: Map<string, number>;
}

interface QuotedHeredocBody {
	readonly body: string;
	readonly bodyStart: number;
	readonly bodyEnd: number;
	readonly proseSink: boolean;
	readonly substitutions?: readonly ExtractedSubstitution[];
}

interface HeredocBudget {
	openers: number;
	exceeded: boolean;
}

interface CommandSpanState {
	unclosed?: boolean;
	unclosedQuoteIndex?: number;
	sawHeredoc?: boolean;
	sawNonProseHeredoc?: boolean;
	heredocLimitExceeded?: boolean;
	heredocRestartOffsets?: number[];
	quotedHeredocBodies?: QuotedHeredocBody[];
	keepQuotedHeredocSpans?: boolean;
	topLevelSpans?: CommandSpan[];
	extractedSubstitutions?: ExtractedSubstitution[];
	substitutionSpanIndices?: number[];
	continuePastUnclosed?: boolean;
	visitedFreshLineStarts?: Set<number>;
	visitedFreshWithEquals?: Set<number>;
	absoluteOffset?: number;
	stopAtVisitedFresh?: boolean;
	useEqualsVisitedFresh?: boolean;
	charsScanned?: number;
	heredocBudget?: HeredocBudget;
}

interface ArithmeticDoubleParenResult {
	readonly end: number;
	readonly innerStart: number;
	readonly innerEnd: number;
	readonly substitutions: readonly string[];
	readonly unclosed: boolean;
}

interface LegacyArithmeticResult {
	readonly end: number;
	readonly substitutions: readonly string[];
	readonly unclosed: boolean;
}

interface ScanCache {
	readonly arith: Map<number, ArithmeticDoubleParenResult | null>;
	readonly legacyArithPlain: Map<number, LegacyArithmeticResult>;
	readonly legacyArithQuoted: Map<number, LegacyArithmeticResult>;
	readonly cmdSub: Map<number, number>;
	readonly lastCloseParen: number;
	readonly lastCloseBracket: number;
	readonly heredocRestartOffsets: number[];
	readonly heredocBudget: HeredocBudget;
	sawHeredoc: boolean;
	sawNonProseHeredoc: boolean;
	heredocLimitExceeded: boolean;
	depthExceeded: boolean;
}

const MAX_ARITH_SCAN_DEPTH = 128;
const MAX_HEREDOC_BODY_DEPTH = 8;
const MAX_HEREDOC_OPENERS = 48;
const MAX_FLAT_HEREDOC_RESTARTS = 48;
const MAX_SUBSTITUTION_DEPTH = 16;
const MAX_UNCLOSED_SUBSTITUTION_DEPTH = 2;

function maxFlatScanChars(commandLength: number): number {
	return Math.max(commandLength * 4, 32_768);
}

function createSubstitutionScanBudget(commandLength: number): SubstitutionScanBudget {
	return {
		chars: 0,
		limit: Math.max(commandLength * 4, 32_768),
		exceeded: false,
		seen: new Map(),
	};
}

function createScanCache(line: string, heredocBudget: HeredocBudget = { openers: 0, exceeded: false }): ScanCache {
	return {
		arith: new Map(),
		legacyArithPlain: new Map(),
		legacyArithQuoted: new Map(),
		cmdSub: new Map(),
		lastCloseParen: line.lastIndexOf(")"),
		lastCloseBracket: line.lastIndexOf("]"),
		heredocRestartOffsets: [],
		heredocBudget,
		sawHeredoc: false,
		sawNonProseHeredoc: false,
		heredocLimitExceeded: false,
		depthExceeded: false,
	};
}

interface PendingHeredoc {
	readonly delimiter: string;
	readonly stripTabs: boolean;
	readonly quoted: boolean;
	readonly openerLineStart: number;
	readonly segmentStart: number;
	segmentEnd?: number;
}

interface PendingSubstitutionHeredoc {
	readonly delimiter: string;
	readonly stripTabs: boolean;
	readonly quoted: boolean;
	readonly openerIndex: number;
	readonly frameStart: number;
	readonly inCmdSub: boolean;
}

const POSIX_REDIRECT_WORD = /^(?:\d+|\{[A-Za-z_][A-Za-z0-9_]*\})?(?:<<<|<<-|<<|>>|<>|<&|>&|>\||&>>|&>|<|>)(.*)$/;

function ansiCQuoteEnd(line: string, start: number): number {
	for (let pos = start; pos < line.length; pos += 1) {
		const ch = line[pos]!;
		if (ch === "\\" && pos + 1 < line.length) {
			pos += 1;
			continue;
		}
		if (ch === "'") return pos + 1;
	}
	return -1;
}

function decodeAnsiCQuote(line: string, start: number): { value: string; end: number } | undefined {
	let value = "";
	for (let pos = start; pos < line.length; pos += 1) {
		const ch = line[pos]!;
		if (ch === "'") return { value, end: pos + 1 };
		if (ch !== "\\" || pos + 1 >= line.length) {
			value += ch;
			continue;
		}
		const esc = line[pos + 1]!;
		pos += 1;
		switch (esc) {
			case "\\":
			case "'":
			case '"':
			case "?":
				value += esc;
				break;
			case "a":
				value += "\x07";
				break;
			case "b":
				value += "\b";
				break;
			case "e":
			case "E":
				value += "\x1b";
				break;
			case "f":
				value += "\f";
				break;
			case "n":
				value += "\n";
				break;
			case "r":
				value += "\r";
				break;
			case "t":
				value += "\t";
				break;
			case "v":
				value += "\v";
				break;
			case "x": {
				const hex = /^[0-9a-fA-F]{1,2}/.exec(line.slice(pos + 1))?.[0];
				if (hex) {
					value += String.fromCharCode(Number.parseInt(hex, 16));
					pos += hex.length;
				} else {
					value += "\\x";
				}
				break;
			}
			case "u": {
				const hex = /^[0-9a-fA-F]{1,4}/.exec(line.slice(pos + 1))?.[0];
				if (hex) {
					value += String.fromCodePoint(Number.parseInt(hex, 16));
					pos += hex.length;
				} else {
					value += "\\u";
				}
				break;
			}
			case "U": {
				const hex = /^[0-9a-fA-F]{1,8}/.exec(line.slice(pos + 1))?.[0];
				if (hex) {
					const codePoint = Number.parseInt(hex, 16);
					if (codePoint <= 0x10ffff) value += String.fromCodePoint(codePoint);
					pos += hex.length;
				} else {
					value += "\\U";
				}
				break;
			}
			case "c": {
				if (pos + 1 < line.length) {
					value += String.fromCharCode(line.charCodeAt(pos + 1) & 0x1f);
					pos += 1;
				} else {
					value += "\\c";
				}
				break;
			}
			default: {
				if (esc >= "0" && esc <= "7") {
					const oct = /^[0-7]{1,3}/.exec(line.slice(pos))?.[0] ?? esc;
					value += String.fromCharCode(Number.parseInt(oct, 8) & 0xff);
					pos += oct.length - 1;
				} else {
					value += `\\${esc}`;
				}
				break;
			}
		}
	}
	return undefined;
}

function skipPosixLineContinuations(line: string, pos: number): number {
	let cursor = pos;
	while (line[cursor] === "\\" && line[cursor + 1] === "\n") {
		cursor += 2;
	}
	return cursor;
}

function isPosixBlankOrNewline(line: string, pos: number): boolean {
	const ch = line[pos];
	return ch === " " || ch === "\t" || ch === "\n" || (ch === "\r" && line[pos + 1] === "\n");
}

function isPosixTokenBreak(line: string, pos: number): boolean {
	const ch = line[pos];
	return (
		isPosixBlankOrNewline(line, pos) ||
		ch === ";" ||
		ch === "&" ||
		ch === "|" ||
		ch === "(" ||
		ch === ")" ||
		ch === "<" ||
		ch === ">"
	);
}

function endsWithOddBackslashes(text: string): boolean {
	let count = 0;
	for (let i = text.length - 1; i >= 0 && text[i] === "\\"; i -= 1) {
		count += 1;
	}
	return count % 2 === 1;
}

function legacyArithmeticEnd(
	line: string,
	openBracket: number,
	inDoubleQuote = false,
	substitutions?: string[],
	state?: CommandSpanState,
	heredocs = true,
	cache: ScanCache = createScanCache(line),
	arithDepth = 0,
): number {
	const bucket = inDoubleQuote ? cache.legacyArithQuoted : cache.legacyArithPlain;
	const cached = bucket.get(openBracket);
	if (cached !== undefined) {
		if (substitutions !== undefined && cached.substitutions.length > 0) {
			substitutions.push(...cached.substitutions);
		}
		if (state && cached.unclosed) state.unclosed = true;
		return cached.end;
	}
	if (cache.depthExceeded) {
		if (state) state.unclosed = true;
		return -1;
	}
	if (openBracket >= cache.lastCloseBracket) {
		if (state) state.unclosed = true;
		bucket.set(openBracket, { end: -1, substitutions: [], unclosed: true });
		return -1;
	}
	if (arithDepth >= MAX_ARITH_SCAN_DEPTH) {
		cache.depthExceeded = true;
		if (state) state.unclosed = true;
		bucket.set(openBracket, { end: -1, substitutions: [], unclosed: true });
		return -1;
	}
	const localSubs: string[] = [];
	const localState: CommandSpanState = {};
	const finish = (end: number): number => {
		const unclosed = localState.unclosed === true || cache.depthExceeded;
		const emitted = end === -1 ? [] : localSubs;
		bucket.set(openBracket, { end, substitutions: emitted, unclosed });
		if (substitutions !== undefined && emitted.length > 0) {
			substitutions.push(...emitted);
		}
		if (state && unclosed) state.unclosed = true;
		return end;
	};
	let depth = 1;
	let braceDepth = 0;
	let quote: '"' | "'" | undefined;
	for (let pos = openBracket + 1; pos < line.length; pos += 1) {
		const ch = line[pos]!;
		if (quote !== "'" && ch === "\\" && pos + 1 < line.length) {
			pos += 1;
			continue;
		}
		if (ch === "$") {
			const afterDollar = skipPosixLineContinuations(line, pos + 1);
			const nextChar = line[afterDollar];
			if (nextChar === "$") {
				pos = afterDollar;
				continue;
			}
			if (!inDoubleQuote && !quote && nextChar === "'") {
				const found = ansiCQuoteEnd(line, afterDollar + 1);
				if (found === -1) {
					localState.unclosed = true;
					return finish(-1);
				}
				pos = found - 1;
				continue;
			}
			if (nextChar === "(") {
				const afterOpen = skipPosixLineContinuations(line, afterDollar + 1);
				if (line[afterOpen] === "(") {
					const arith = arithmeticDoubleParenEnd(
						line,
						afterDollar,
						localSubs,
						localState,
						heredocs,
						cache,
						arithDepth + 1,
					);
					if (arith !== undefined) {
						pos = arith.end - 1;
						continue;
					}
				}
				const found = commandSubstitutionEnd(line, afterDollar, "posix", heredocs, cache, arithDepth + 1);
				if (found === -1) {
					localState.unclosed = true;
					localSubs.push(line.slice(afterDollar + 1));
					return finish(-1);
				}
				localSubs.push(line.slice(afterDollar + 1, found - 1));
				pos = found - 1;
				continue;
			}
			if (nextChar === "[") {
				const found = legacyArithmeticEnd(
					line,
					afterDollar,
					inDoubleQuote || quote === '"',
					localSubs,
					localState,
					heredocs,
					cache,
					arithDepth + 1,
				);
				if (found === -1) return finish(-1);
				pos = found - 1;
				continue;
			}
			if (!quote && nextChar === "{") {
				braceDepth += 1;
				pos = afterDollar;
				continue;
			}
		}
		if (ch === "`") {
			const end = backtickEnd(line, pos + 1);
			if (end === -1) {
				localState.unclosed = true;
				localSubs.push(line.slice(pos + 1).replace(/\\([$\\`])/g, "$1"));
				return finish(-1);
			}
			localSubs.push(line.slice(pos + 1, end).replace(/\\([$\\`])/g, "$1"));
			pos = end;
			continue;
		}
		if (quote) {
			if (ch === quote) quote = undefined;
			continue;
		}
		if (ch === '"') {
			if (inDoubleQuote) {
				localState.unclosed = true;
				return finish(-1);
			}
			quote = '"';
			continue;
		}
		if (ch === "'") {
			quote = "'";
			continue;
		}
		if (braceDepth > 0) {
			if (ch === "}") braceDepth -= 1;
			continue;
		}
		if (ch === "[") {
			depth += 1;
			continue;
		}
		if (ch === "]") {
			depth -= 1;
			if (depth === 0) return finish(pos + 1);
		}
	}
	localState.unclosed = true;
	return finish(-1);
}

function arithmeticDoubleParenEnd(
	line: string,
	firstOpen: number,
	substitutions?: string[],
	state?: CommandSpanState,
	heredocs = true,
	cache: ScanCache = createScanCache(line),
	arithDepth = 0,
): { end: number; innerStart: number; innerEnd: number } | undefined {
	const cached = cache.arith.get(firstOpen);
	if (cached !== undefined) {
		if (cached === null) return undefined;
		if (substitutions !== undefined && cached.substitutions.length > 0) {
			substitutions.push(...cached.substitutions);
		}
		if (state && cached.unclosed) state.unclosed = true;
		return { end: cached.end, innerStart: cached.innerStart, innerEnd: cached.innerEnd };
	}
	if (cache.depthExceeded) {
		if (state) state.unclosed = true;
		return undefined;
	}
	const secondOpen = skipPosixLineContinuations(line, firstOpen + 1);
	if (line[secondOpen] !== "(") return undefined;
	if (secondOpen >= cache.lastCloseParen) {
		cache.arith.set(firstOpen, null);
		return undefined;
	}
	if (arithDepth >= MAX_ARITH_SCAN_DEPTH) {
		cache.depthExceeded = true;
		if (state) state.unclosed = true;
		cache.arith.set(firstOpen, null);
		return undefined;
	}
	const fail = (): undefined => {
		cache.arith.set(firstOpen, null);
		return undefined;
	};
	const localSubs: string[] = [];
	const localState: CommandSpanState = {};
	let parenDepth = 0;
	const braceQuotes: ('"' | "'" | undefined)[] = [];
	let quote: '"' | "'" | undefined;
	for (let pos = secondOpen + 1; pos < line.length; pos += 1) {
		const ch = line[pos]!;
		if (quote !== "'" && ch === "\\" && pos + 1 < line.length) {
			// Parentheses inside `${...}` can make bash fall back from `$((...))`
			// to command substitution, so fail closed and let command-sub parsing read it.
			if (braceQuotes.length > 0 && (line[pos + 1] === "(" || line[pos + 1] === ")")) {
				return fail();
			}
			pos += 1;
			continue;
		}
		if (ch === "$") {
			const afterDollar = skipPosixLineContinuations(line, pos + 1);
			const nextChar = line[afterDollar];
			if (nextChar === "$") {
				pos = afterDollar;
				continue;
			}
			if (!quote && nextChar === "'") {
				const found = ansiCQuoteEnd(line, afterDollar + 1);
				if (found === -1) return fail();
				pos = found - 1;
				continue;
			}
			if (nextChar === "(") {
				const afterInnerOpen = skipPosixLineContinuations(line, afterDollar + 1);
				if (line[afterInnerOpen] === "(") {
					const innerArith = arithmeticDoubleParenEnd(
						line,
						afterDollar,
						localSubs,
						localState,
						heredocs,
						cache,
						arithDepth + 1,
					);
					if (innerArith !== undefined) {
						pos = innerArith.end - 1;
						continue;
					}
				}
				const found = commandSubstitutionEnd(line, afterDollar, "posix", heredocs, cache, arithDepth + 1);
				if (found === -1) return fail();
				const subBody = line.slice(afterDollar + 1, found - 1);
				// Bash's arithmetic pre-scanner does not skip heredoc bodies inside `$(...)`,
				// so a parenthesis inside a heredoc can trigger command-substitution fallback.
				if (subBody.includes("<<") && (subBody.includes("(") || subBody.includes(")"))) {
					return fail();
				}
				localSubs.push(subBody);
				pos = found - 1;
				continue;
			}
			if (nextChar === "[") {
				const found = legacyArithmeticEnd(
					line,
					afterDollar,
					quote === '"',
					localSubs,
					localState,
					heredocs,
					cache,
					arithDepth + 1,
				);
				if (found === -1) return fail();
				const legacyBody = line.slice(afterDollar + 1, found - 1);
				// Parentheses inside `$[...]` (e.g. inside backticks or `${...}`) can
				// make bash fall back from `$((...))` to command substitution.
				if (legacyBody.includes("(") || legacyBody.includes(")")) return fail();
				pos = found - 1;
				continue;
			}
			if (quote !== "'" && nextChar === "{") {
				braceQuotes.push(quote);
				quote = undefined;
				pos = afterDollar;
				continue;
			}
		}
		if (ch === "`") {
			const end = backtickEnd(line, pos + 1);
			if (end === -1) return fail();
			const backtickBody = line.slice(pos + 1, end);
			// Parentheses inside backticks can make bash abandon `$((...))`
			// arithmetic disambiguation and execute as command substitution.
			if (backtickBody.includes("(") || backtickBody.includes(")")) return fail();
			localSubs.push(backtickBody.replace(/\\([$\\`])/g, "$1"));
			pos = end;
			continue;
		}
		// Inside `${...}`, any parenthesis can make bash abandon arithmetic
		// disambiguation and execute a command substitution instead.
		if (braceQuotes.length > 0 && (ch === "(" || ch === ")")) {
			return fail();
		}
		if (quote) {
			if (ch === quote) quote = undefined;
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			continue;
		}
		if (braceQuotes.length > 0) {
			if (ch === "}") quote = braceQuotes.pop();
			continue;
		}
		if (ch === "(") {
			parenDepth += 1;
			continue;
		}
		if (ch === ")") {
			if (parenDepth > 0) {
				parenDepth -= 1;
				continue;
			}
			const secondClose = skipPosixLineContinuations(line, pos + 1);
			if (line[secondClose] !== ")") return fail();
			const result: ArithmeticDoubleParenResult = {
				end: secondClose + 1,
				innerStart: secondOpen + 1,
				innerEnd: pos,
				substitutions: localSubs,
				unclosed: localState.unclosed === true,
			};
			if (!cache.depthExceeded) cache.arith.set(firstOpen, result);
			if (substitutions !== undefined && localSubs.length > 0) {
				substitutions.push(...localSubs);
			}
			if (state && result.unclosed) state.unclosed = true;
			return { end: result.end, innerStart: result.innerStart, innerEnd: result.innerEnd };
		}
	}
	return fail();
}

function parseHeredocOpener(
	line: string,
	start: number,
): { delimiter: string; quoted: boolean; stripTabs: boolean; end: number } | undefined {
	const secondLt = skipPosixLineContinuations(line, start + 1);
	if (line[secondLt] !== "<") return undefined;
	let pos = skipPosixLineContinuations(line, secondLt + 1);
	const stripTabs = line[pos] === "-";
	if (stripTabs) pos = skipPosixLineContinuations(line, pos + 1);
	while (pos < line.length && (line[pos] === " " || line[pos] === "\t")) {
		pos = skipPosixLineContinuations(line, pos + 1);
	}
	const tokenStart = pos;
	let delimiter = "";
	let quoted = false;
	let hasToken = false;
	let q: '"' | "'" | undefined;
	while (pos < line.length) {
		const ch = line[pos]!;
		if (q) {
			if (q === '"' && ch === "\\" && pos + 1 < line.length) {
				const next = line[pos + 1]!;
				if (next === "\n") {
					pos += 2;
					continue;
				}
				if (next === '"' || next === "\\" || next === "$" || next === "`") {
					delimiter += next;
				} else {
					delimiter += `\\${next}`;
				}
				pos += 2;
				continue;
			}
			if (ch === q) {
				q = undefined;
				pos += 1;
				continue;
			}
			delimiter += ch;
			pos += 1;
			continue;
		}
		if (ch === "$") {
			const afterDollar = skipPosixLineContinuations(line, pos + 1);
			const next = line[afterDollar];
			if (next === "$") {
				hasToken = true;
				delimiter += "$$";
				pos = afterDollar + 1;
				continue;
			}
			if (next === "'") {
				const decoded = decodeAnsiCQuote(line, afterDollar + 1);
				if (!decoded) return undefined;
				quoted = true;
				hasToken = true;
				delimiter += decoded.value;
				pos = decoded.end;
				continue;
			}
			if (next === '"') {
				quoted = true;
				hasToken = true;
				q = '"';
				pos = afterDollar + 1;
				continue;
			}
		}
		if (ch === "\\" && pos + 1 < line.length) {
			if (line[pos + 1] === "\n") {
				pos += 2;
				continue;
			}
			quoted = true;
			hasToken = true;
			delimiter += line[pos + 1]!;
			pos += 2;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quoted = true;
			hasToken = true;
			q = ch;
			pos += 1;
			continue;
		}
		if (isPosixTokenBreak(line, pos)) break;
		hasToken = true;
		delimiter += ch;
		pos += 1;
	}
	if (q !== undefined || !hasToken || pos === tokenStart) return undefined;
	return { delimiter, quoted, stripTabs, end: pos };
}

function consumeHeredocBody(
	line: string,
	start: number,
	heredoc: Pick<PendingHeredoc, "delimiter" | "stripTabs" | "quoted">,
	allowCrlfTerminator = false,
): { bodyStart: number; bodyEnd: number; nextPos: number; terminated: boolean } {
	const delimLen = heredoc.delimiter.length;
	let pos = start;
	while (pos <= line.length) {
		const lineStart = pos;
		let nextNewline = line.indexOf("\n", pos);
		const lineEnd = nextNewline === -1 ? line.length : nextNewline;
		pos = nextNewline === -1 ? line.length : nextNewline + 1;
		// Fast path: avoid per-line string allocation when no `\<newline>` continuation is possible.
		const mayContinue = !heredoc.quoted && nextNewline !== -1 && lineEnd > lineStart && line[lineEnd - 1] === "\\";
		if (!mayContinue) {
			let contentStart = lineStart;
			if (heredoc.stripTabs) {
				while (contentStart < lineEnd && line[contentStart] === "\t") contentStart += 1;
			}
			const rawLen = lineEnd - contentStart;
			if (
				(rawLen === delimLen && line.startsWith(heredoc.delimiter, contentStart)) ||
				(allowCrlfTerminator &&
					rawLen === delimLen + 1 &&
					line[lineEnd - 1] === "\r" &&
					line.startsWith(heredoc.delimiter, contentStart))
			) {
				return { bodyStart: start, bodyEnd: lineStart, nextPos: pos, terminated: true };
			}
			if (nextNewline === -1) break;
			continue;
		}
		// Unquoted heredocs process POSIX `\<newline>` continuations across logical lines,
		// including a continued terminator like `EO\<newline>F`.
		let logicalLine = line.slice(lineStart, lineEnd);
		while (nextNewline !== -1 && endsWithOddBackslashes(logicalLine)) {
			logicalLine = logicalLine.slice(0, -1);
			nextNewline = line.indexOf("\n", pos);
			const continuation = nextNewline === -1 ? line.slice(pos) : line.slice(pos, nextNewline);
			pos = nextNewline === -1 ? line.length : nextNewline + 1;
			logicalLine += continuation;
		}
		const candidate = heredoc.stripTabs ? logicalLine.replace(/^\t+/, "") : logicalLine;
		const withoutCr = allowCrlfTerminator && candidate.endsWith("\r") ? candidate.slice(0, -1) : candidate;
		if (candidate === heredoc.delimiter || withoutCr === heredoc.delimiter) {
			return { bodyStart: start, bodyEnd: lineStart, nextPos: pos, terminated: true };
		}
		if (nextNewline === -1) break;
	}
	return { bodyStart: start, bodyEnd: line.length, nextPos: line.length, terminated: false };
}

function extractUnquotedHeredocSubstitutions(
	body: string,
	substitutions?: string[],
	state?: CommandSpanState,
	heredocBudget?: HeredocBudget,
	extracted?: ExtractedSubstitution[],
): void {
	const cache = createScanCache(body, heredocBudget);
	const pushSub = (text: string, unclosed: boolean): void => {
		substitutions?.push(text);
		extracted?.push({ text, unclosed, ownerSpanIndex: -1 });
	};
	const collectClosed = <T>(run: (target: string[] | undefined) => T): T => {
		if (substitutions === undefined && extracted === undefined) return run(undefined);
		const target: string[] = [];
		const result = run(target);
		for (const item of target) pushSub(item, false);
		return result;
	};
	for (let i = 0; i < body.length; i += 1) {
		if (cache.heredocBudget.exceeded) break;
		const ch = body[i]!;
		if (ch === "\\" && i + 1 < body.length) {
			const next = body[i + 1]!;
			if (next === "$" || next === "`" || next === "\\" || next === "\n") {
				i += 1;
				continue;
			}
		}
		if (ch === "$") {
			const afterDollar = skipPosixLineContinuations(body, i + 1);
			const next = body[afterDollar];
			if (next === "$") {
				i = afterDollar;
				continue;
			}
			if (next === "(") {
				const afterOpen = skipPosixLineContinuations(body, afterDollar + 1);
				if (body[afterOpen] === "(") {
					const arith = collectClosed(target =>
						arithmeticDoubleParenEnd(body, afterDollar, target, state, true, cache),
					);
					if (arith !== undefined) {
						i = arith.end - 1;
						continue;
					}
				}
				const found = commandSubstitutionEnd(body, afterDollar, "posix", true, cache);
				if (found === -1 && state) state.unclosed = true;
				const stop = found === -1 ? body.length : found;
				pushSub(body.slice(afterDollar + 1, found === -1 ? stop : stop - 1), found === -1);
				i = stop - 1;
				continue;
			}
			if (next === "[") {
				const found = collectClosed(target =>
					legacyArithmeticEnd(body, afterDollar, false, target, state, true, cache),
				);
				if (found !== -1) {
					i = found - 1;
					continue;
				}
			}
		}
		if (ch === "`") {
			const end = backtickEnd(body, i + 1);
			if (end === -1 && state) state.unclosed = true;
			const stop = end === -1 ? body.length : end + 1;
			pushSub(body.slice(i + 1, end === -1 ? body.length : end).replace(/\\([$\\`])/g, "$1"), end === -1);
			i = stop - 1;
		}
	}
	if (state && (cache.depthExceeded || cache.heredocLimitExceeded || cache.heredocBudget.exceeded)) {
		state.unclosed = true;
		if (cache.heredocLimitExceeded || cache.heredocBudget.exceeded) {
			state.heredocLimitExceeded = true;
		}
	}
}

const PROSE_SINK_CAT_COMMANDS = new Set(["cat", "/bin/cat", "/usr/bin/cat"]);
const PROSE_SINK_TEE_COMMANDS = new Set(["tee", "/bin/tee", "/usr/bin/tee"]);
const PROSE_SINK_TEE_FLAGS = new Set(["-a", "-i", "--append", "--ignore-interrupts"]);
const PROSE_SINK_FILE_REDIRECT = /^(?:[12])?(?:>>|>\||>)(.*)$/;
const PROSE_SINK_HEREDOC_REDIRECT = /^<<-?(.*)$/;
const PROSE_SINK_ALLOWED_EXTENSIONS = /\.(?:md|txt|markdown|rst|adoc|csv|log)$/;

function isProseSinkPathSafe(target: string): boolean {
	if (target === "" || /[$`()[\]{}|;&<>]/.test(target)) return false;
	const lower = target.replaceAll("\\", "/").toLowerCase();
	return !lower.startsWith("/dev/fd/") && !lower.startsWith("/proc/");
}

function isSensitiveProsePath(normalizedLower: string): boolean {
	const base = normalizedLower.slice(normalizedLower.lastIndexOf("/") + 1);
	if (
		normalizedLower === ".git" ||
		normalizedLower.startsWith(".git/") ||
		normalizedLower.includes("/.git/") ||
		normalizedLower.endsWith("/.git") ||
		normalizedLower === ".husky" ||
		normalizedLower.startsWith(".husky/") ||
		normalizedLower.includes("/.husky/") ||
		normalizedLower.endsWith("/.husky") ||
		normalizedLower === ".cargo" ||
		normalizedLower.startsWith(".cargo/") ||
		normalizedLower.includes("/.cargo/") ||
		normalizedLower.endsWith("/.cargo") ||
		normalizedLower === ".ssh" ||
		normalizedLower.startsWith(".ssh/") ||
		normalizedLower.includes("/.ssh/") ||
		normalizedLower.endsWith("/.ssh") ||
		normalizedLower.startsWith(".config/git/") ||
		normalizedLower.includes("/.config/git/")
	) {
		return true;
	}
	return base === ".gitconfig";
}

function isProseSinkWriteTargetSafe(target: string): boolean {
	if (!isProseSinkPathSafe(target)) return false;
	const normalized = normalizeProsePath(target);
	if (normalized === "") return false;
	if (normalized === "/dev/null") return true;
	if (isSensitiveProsePath(normalized)) return false;
	const base = normalized.slice(normalized.lastIndexOf("/") + 1);
	return PROSE_SINK_ALLOWED_EXTENSIONS.test(base);
}

function isProseSinkHeredocSegment(segmentText: string): boolean {
	if (segmentText === "") return false;
	if (/[\r\n\v\f\u00A0|;&()[\]{}`#]/.test(segmentText)) return false;
	if (/\$\(|\$\[|\$\{|\$'/.test(segmentText)) return false;
	const words = splitCommandWords(segmentText, "posix");
	let sinkKind: "cat" | "tee" | undefined;
	let positionalCount = 0;
	for (let i = 0; i < words.length; i += 1) {
		const word = words[i]!;
		if (!word.quotedStart && !word.hasEscape && POSIX_REDIRECT_WORD.test(word.text)) {
			const heredocMatch = PROSE_SINK_HEREDOC_REDIRECT.exec(word.text);
			if (heredocMatch) {
				if (!heredocMatch[1]) i += 1;
				continue;
			}
			const fileRedirect = PROSE_SINK_FILE_REDIRECT.exec(word.text);
			if (!fileRedirect) return false;
			const targetWord = fileRedirect[1] ? word : words[++i];
			if (!targetWord || targetWord.hasEscape) return false;
			const target = fileRedirect[1] || targetWord.text;
			if (!isProseSinkWriteTargetSafe(target)) return false;
			continue;
		}
		if (word.hasEscape) return false;
		if (sinkKind === undefined) {
			if (
				word.quotedStart ||
				word.literal ||
				word.hasCommandSubstitution ||
				word.unquotedExpansion ||
				/[$`=]/.test(word.text)
			) {
				return false;
			}
			if (PROSE_SINK_CAT_COMMANDS.has(word.text)) {
				sinkKind = "cat";
				continue;
			}
			if (PROSE_SINK_TEE_COMMANDS.has(word.text)) {
				sinkKind = "tee";
				continue;
			}
			return false;
		}
		if (word.hasCommandSubstitution || word.unquotedExpansion) return false;
		if (sinkKind === "cat") {
			// A `cat` prose sink accepts at most a single `-` stdin operand, never
			// arbitrary positional operands (e.g. `cat 5 bash <<'EOF'`).
			if (word.text === "-" && positionalCount === 0) {
				positionalCount += 1;
				continue;
			}
			return false;
		}
		if (PROSE_SINK_TEE_FLAGS.has(word.text)) continue;
		if (word.text.startsWith("-") || positionalCount >= 1 || !isProseSinkWriteTargetSafe(word.text)) return false;
		positionalCount += 1;
	}
	return sinkKind !== undefined;
}

function isProseSinkHeredoc(
	line: string,
	openerLineStart: number,
	segmentStart: number,
	segmentEnd: number,
	newlineIndex: number,
): boolean {
	const lineEnd = newlineIndex > openerLineStart && line[newlineIndex - 1] === "\r" ? newlineIndex - 1 : newlineIndex;
	const clampedSegEnd = Math.min(segmentEnd, lineEnd);
	if (segmentStart > openerLineStart) {
		const prevChar = line[segmentStart - 1];
		if (prevChar === "(" || prevChar === "{") return false;
		const before = line.slice(openerLineStart, segmentStart).trimEnd();
		if (before.endsWith("|") && !before.endsWith("||")) return false;
	}
	if (clampedSegEnd < lineEnd) {
		const after = line.slice(clampedSegEnd, lineEnd);
		if (/[)}]/.test(after)) return false;
		// Reject any single pipe (`|` or `|&`) while permitting `||`.
		if (/(^|[^|])\|([^|]|$)/.test(after)) return false;
	}
	return isProseSinkHeredocSegment(line.slice(segmentStart, clampedSegEnd).trim());
}

function recordHeredocOpenerOffsets(line: string, openerIndex: number, cache: ScanCache): void {
	const lineStart = line.lastIndexOf("\n", openerIndex) + 1;
	cache.heredocRestartOffsets.push(lineStart);
	const nextNewline = line.indexOf("\n", openerIndex);
	if (nextNewline !== -1 && nextNewline + 1 < line.length) {
		cache.heredocRestartOffsets.push(nextNewline + 1);
	}
}

const MAX_COND_SCAN_DEPTH = 48;

interface CondMaskBudget {
	chars: number;
	readonly limit: number;
	exceeded: boolean;
}

type CondScanFrame =
	| { kind: "cmdsub"; outerQuote: '"' | "'" | undefined }
	| { kind: "group" }
	| { kind: "wordparen" }
	| { kind: "case"; phase: "word" | "in" | "pattern" | "body"; started: boolean; extglob: number };

function scanCondClose(
	line: string,
	secondOpenBracket: number,
	budget: CondMaskBudget,
	cache: ScanCache,
	depth = 0,
): { end: number; hashes: number[] } | undefined {
	if (depth >= MAX_COND_SCAN_DEPTH) {
		budget.exceeded = true;
		return undefined;
	}
	const afterOpen = skipPosixLineContinuations(line, secondOpenBracket + 1);
	if (afterOpen < line.length && !isPosixBlankOrNewline(line, afterOpen)) return undefined;
	const parenStack: ("group" | "regex" | "extglob")[] = [];
	let regexDepth = 0;
	let extglobDepth = 0;
	let quote: '"' | "'" | undefined;
	let braceDepth = 0;
	let wordStart = true;
	let prevCloseParen = false;
	let prevExtglobPrefix = false;
	let afterRegexOp = false;
	let inRegexWord = false;
	let currentWord = "";
	let termWords = 0;
	const hashes: number[] = [];
	const markWordChar = (extglobPrefix = false): void => {
		if (afterRegexOp) {
			inRegexWord = true;
			afterRegexOp = false;
		}
		wordStart = false;
		prevCloseParen = false;
		prevExtglobPrefix = extglobPrefix;
		currentWord = "";
	};
	for (let pos = afterOpen; pos < line.length; pos += 1) {
		budget.chars += 1;
		if (budget.chars > budget.limit) {
			budget.exceeded = true;
			return undefined;
		}
		const ch = line[pos]!;
		if (quote !== "'" && ch === "\\" && pos + 1 < line.length) {
			if (line[pos + 1] === "\n") {
				pos += 1;
				continue;
			}
			if (!quote && braceDepth === 0) markWordChar();
			pos += 1;
			continue;
		}
		if (quote !== "'" && ch === "$") {
			const afterDollar = skipPosixLineContinuations(line, pos + 1);
			const nextChar = line[afterDollar];
			if (nextChar === "$") {
				if (!quote && braceDepth === 0) markWordChar();
				pos = afterDollar;
				continue;
			}
			if (!quote && braceDepth === 0 && nextChar === "'") {
				const end = ansiCQuoteEnd(line, afterDollar + 1);
				if (end === -1) return undefined;
				markWordChar();
				pos = end - 1;
				continue;
			}
			if (nextChar === "(") {
				const afterInnerOpen = skipPosixLineContinuations(line, afterDollar + 1);
				if (line[afterInnerOpen] === "(") {
					const arith = arithmeticDoubleParenEnd(line, afterDollar, undefined, undefined, false, cache);
					if (arith !== undefined) {
						if (!quote && braceDepth === 0) markWordChar();
						pos = arith.end - 1;
						continue;
					}
				}
				const innerHashes = new Set<number>();
				const end = collectConditionalHashOffsets(
					line,
					false,
					budget,
					innerHashes,
					afterDollar + 1,
					true,
					cache,
					depth + 1,
				);
				if (budget.exceeded || end === -1) return undefined;
				for (const h of innerHashes) hashes.push(h);
				if (!quote && braceDepth === 0) markWordChar();
				pos = end - 1;
				continue;
			}
			if (nextChar === "[") {
				const end = legacyArithmeticEnd(line, afterDollar, quote === '"', undefined, undefined, false, cache);
				if (end === -1) return undefined;
				if (!quote && braceDepth === 0) markWordChar();
				pos = end - 1;
				continue;
			}
			if (!quote && nextChar === "{") {
				braceDepth += 1;
				markWordChar();
				pos = afterDollar;
				continue;
			}
		}
		if (quote !== "'" && ch === "`") {
			const end = backtickEnd(line, pos + 1);
			if (end === -1) return undefined;
			if (!quote && braceDepth === 0) markWordChar();
			pos = end;
			continue;
		}
		if (quote) {
			if (ch === quote) quote = undefined;
			continue;
		}
		if (braceDepth > 0) {
			if (ch === "}") braceDepth -= 1;
			else if (ch === "'" || ch === '"') quote = ch;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			markWordChar();
			continue;
		}
		const inPattern = inRegexWord || regexDepth > 0 || extglobDepth > 0;
		if (ch === "#") {
			if (!inPattern && wordStart) {
				const nl = line.indexOf("\n", pos);
				if (nl === -1) return undefined;
				pos = nl - 1;
				continue;
			}
			hashes.push(pos);
			markWordChar();
			continue;
		}
		if (ch === ";" && !inPattern) {
			return undefined;
		}
		if (ch === "(") {
			if (afterRegexOp || inRegexWord || regexDepth > 0) {
				parenStack.push("regex");
				regexDepth += 1;
				inRegexWord = true;
				afterRegexOp = false;
			} else if (extglobDepth > 0 || (!wordStart && prevExtglobPrefix)) {
				parenStack.push("extglob");
				extglobDepth += 1;
			} else {
				parenStack.push("group");
				termWords = 0;
				afterRegexOp = false;
			}
			wordStart = true;
			prevCloseParen = false;
			prevExtglobPrefix = false;
			currentWord = "";
			continue;
		}
		if (ch === ")") {
			const kind = parenStack.pop();
			if (kind === undefined) return undefined;
			if (kind === "regex") {
				regexDepth -= 1;
				prevCloseParen = false;
			} else if (kind === "extglob") {
				extglobDepth -= 1;
				prevCloseParen = false;
			} else {
				inRegexWord = false;
				afterRegexOp = false;
				termWords = 0;
				prevCloseParen = parenStack.length === 0;
			}
			wordStart = false;
			prevExtglobPrefix = false;
			currentWord = "";
			continue;
		}
		if (regexDepth === 0 && extglobDepth === 0 && ch === "&" && line[pos + 1] === "&") {
			inRegexWord = false;
			afterRegexOp = false;
			termWords = 0;
			currentWord = "";
			wordStart = true;
			prevCloseParen = false;
			prevExtglobPrefix = false;
			pos += 1;
			continue;
		}
		if (!inPattern && !afterRegexOp && ch === "|" && line[pos + 1] === "|") {
			afterRegexOp = false;
			termWords = 0;
			currentWord = "";
			wordStart = true;
			prevCloseParen = false;
			prevExtglobPrefix = false;
			pos += 1;
			continue;
		}
		if (ch === " " || ch === "\t" || ch === "\n" || (ch === "\r" && line[pos + 1] === "\n")) {
			if (regexDepth === 0 && extglobDepth === 0) {
				if (!wordStart) {
					if (currentWord === "=~") {
						afterRegexOp = true;
						termWords += 1;
					} else if (currentWord === "!" && termWords === 0) {
						afterRegexOp = false;
					} else {
						afterRegexOp = false;
						termWords += 1;
						if (termWords > 3) return undefined;
					}
				}
				inRegexWord = false;
			}
			currentWord = "";
			wordStart = true;
			prevCloseParen = false;
			prevExtglobPrefix = false;
			continue;
		}
		if (parenStack.length === 0 && !inRegexWord && !afterRegexOp && (wordStart || prevCloseParen) && ch === "]") {
			const secondClose = skipPosixLineContinuations(line, pos + 1);
			if (line[secondClose] === "]") {
				const afterClose = skipPosixLineContinuations(line, secondClose + 1);
				if (afterClose >= line.length || isPosixTokenBreak(line, afterClose)) {
					return { end: secondClose + 1, hashes };
				}
			}
		}
		if (afterRegexOp) {
			inRegexWord = true;
			afterRegexOp = false;
		}
		if (regexDepth === 0 && extglobDepth === 0 && !inRegexWord && currentWord.length < 3) {
			currentWord += ch;
		} else {
			currentWord = "";
		}
		prevExtglobPrefix =
			ch === "?" || ch === "*" || ch === "+" || ch === "@" || (ch === "!" && (termWords > 0 || !wordStart));
		wordStart = false;
		prevCloseParen = false;
	}
	return undefined;
}

function prevNonLineContinuationChar(line: string, index: number): string {
	let j = index - 1;
	while (j >= 1 && line[j] === "\n" && line[j - 1] === "\\") {
		j -= 2;
	}
	return j >= 0 ? line[j]! : "";
}

function collectConditionalHashOffsets(
	line: string,
	skipHeredocs: boolean,
	budget: CondMaskBudget,
	hashSet: Set<number>,
	startIndex = 0,
	stopAtCmdSubClose = false,
	sharedCache?: ScanCache,
	depth = 0,
): number {
	if (depth >= MAX_COND_SCAN_DEPTH) {
		budget.exceeded = true;
		return -1;
	}
	const cache = sharedCache ?? createScanCache(line);
	let quote: '"' | "'" | undefined;
	const frameStack: CondScanFrame[] = [];
	let braceDepth = 0;
	let cmdPos = true;
	let wordStart = true;
	let afterWordParen = false;
	let prefixMod: "time" | "coproc" | "function" | undefined;
	const pendingHeredocs: Pick<PendingHeredoc, "delimiter" | "stripTabs" | "quoted">[] = [];
	let heredocOpeners = 0;
	const activeCase = (): Extract<CondScanFrame, { kind: "case" }> | undefined => {
		const top = frameStack.at(-1);
		return top?.kind === "case" ? top : undefined;
	};
	const markCaseStarted = (): void => {
		const topCase = activeCase();
		if (topCase && (topCase.phase === "word" || topCase.phase === "pattern")) {
			topCase.started = true;
		}
	};
	for (let i = startIndex; i < line.length; i += 1) {
		budget.chars += 1;
		if (budget.chars > budget.limit) {
			budget.exceeded = true;
			return -1;
		}
		const ch = line[i]!;
		if (quote !== "'" && ch === "\\" && i + 1 < line.length) {
			if (line[i + 1] === "\n") {
				i += 1;
				continue;
			}
			if (!quote && braceDepth === 0) {
				markCaseStarted();
				cmdPos = false;
				wordStart = false;
				afterWordParen = false;
				prefixMod = undefined;
			}
			i += 1;
			continue;
		}
		if (quote !== "'" && ch === "$") {
			const afterDollar = skipPosixLineContinuations(line, i + 1);
			const next = line[afterDollar];
			if (next === "$") {
				if (!quote && braceDepth === 0) {
					markCaseStarted();
					cmdPos = false;
					wordStart = false;
					afterWordParen = false;
					prefixMod = undefined;
				}
				i = afterDollar;
				continue;
			}
			if (!quote && braceDepth === 0 && next === "'") {
				const end = ansiCQuoteEnd(line, afterDollar + 1);
				if (end === -1) break;
				markCaseStarted();
				cmdPos = false;
				wordStart = false;
				afterWordParen = false;
				prefixMod = undefined;
				i = end - 1;
				continue;
			}
			if (next === "(") {
				const afterOpen = skipPosixLineContinuations(line, afterDollar + 1);
				if (line[afterOpen] === "(") {
					const arith = arithmeticDoubleParenEnd(line, afterDollar, undefined, undefined, false, cache);
					if (arith !== undefined) {
						if (!quote && braceDepth === 0) {
							markCaseStarted();
							cmdPos = false;
							wordStart = false;
							afterWordParen = false;
							prefixMod = undefined;
						}
						i = arith.end - 1;
						continue;
					}
				}
				if (!quote && braceDepth === 0) markCaseStarted();
				frameStack.push({ kind: "cmdsub", outerQuote: quote });
				quote = undefined;
				cmdPos = true;
				wordStart = true;
				afterWordParen = false;
				prefixMod = undefined;
				i = afterDollar;
				continue;
			}
			if (next === "[") {
				const end = legacyArithmeticEnd(line, afterDollar, quote === '"', undefined, undefined, false, cache);
				if (end === -1) break;
				if (!quote && braceDepth === 0) {
					markCaseStarted();
					cmdPos = false;
					wordStart = false;
					afterWordParen = false;
					prefixMod = undefined;
				}
				i = end - 1;
				continue;
			}
			if (!quote && next === "{") {
				markCaseStarted();
				braceDepth += 1;
				cmdPos = false;
				wordStart = false;
				afterWordParen = false;
				prefixMod = undefined;
				i = afterDollar;
				continue;
			}
		}
		if (quote !== "'" && ch === "`") {
			const end = backtickEnd(line, i + 1);
			if (end === -1) break;
			if (!quote && braceDepth === 0) {
				markCaseStarted();
				cmdPos = false;
				wordStart = false;
				afterWordParen = false;
				prefixMod = undefined;
			}
			i = end;
			continue;
		}
		if (quote) {
			if (ch === quote) quote = undefined;
			continue;
		}
		if (braceDepth > 0) {
			if (ch === "}") braceDepth -= 1;
			else if (ch === "'" || ch === '"') quote = ch;
			continue;
		}
		if (ch === "#") {
			if (afterWordParen) {
				hashSet.add(i);
				afterWordParen = false;
				cmdPos = false;
				wordStart = false;
				prefixMod = undefined;
				continue;
			}
			if (wordStart) {
				const nl = line.indexOf("\n", i);
				if (nl === -1) break;
				i = nl - 1;
				continue;
			}
		}
		if (ch === "\r" && line[i + 1] === "\n") continue;
		afterWordParen = false;
		if (ch === "'" || ch === '"') {
			markCaseStarted();
			quote = ch;
			cmdPos = false;
			wordStart = false;
			prefixMod = undefined;
			continue;
		}
		const topCase = activeCase();
		if (ch === "\n") {
			if (skipHeredocs && pendingHeredocs.length > 0) {
				const crlfOpener = i > 0 && line[i - 1] === "\r";
				let bodyPos = i + 1;
				for (const heredoc of pendingHeredocs) {
					const consumed = consumeHeredocBody(line, bodyPos, heredoc, crlfOpener);
					bodyPos = consumed.nextPos;
				}
				pendingHeredocs.length = 0;
				i = bodyPos - 1;
			}
			if (topCase) {
				if (topCase.phase === "word" && topCase.started) {
					topCase.phase = "in";
					topCase.started = false;
				}
				cmdPos = topCase.phase === "body";
			} else {
				cmdPos = true;
			}
			wordStart = true;
			prefixMod = undefined;
			continue;
		}
		if (ch === " " || ch === "\t") {
			if (topCase?.phase === "word" && topCase.started) {
				topCase.phase = "in";
				topCase.started = false;
			}
			wordStart = true;
			continue;
		}
		if (ch === "(") {
			if (topCase?.phase === "pattern") {
				if (!topCase.started) {
					topCase.started = true;
					wordStart = true;
				} else {
					topCase.extglob += 1;
					wordStart = false;
				}
				continue;
			}
			const prevCh = prevNonLineContinuationChar(line, i);
			const isWordParen = prevCh === "=" || prevCh === "<" || prevCh === ">";
			if (!isWordParen) {
				const afterOpen = skipPosixLineContinuations(line, i + 1);
				if (line[afterOpen] === "(") {
					const arith = arithmeticDoubleParenEnd(line, i, undefined, undefined, false, cache);
					if (arith !== undefined) {
						markCaseStarted();
						cmdPos = false;
						wordStart = false;
						prefixMod = undefined;
						i = arith.end - 1;
						continue;
					}
				}
			}
			markCaseStarted();
			frameStack.push(isWordParen ? { kind: "wordparen" } : { kind: "group" });
			cmdPos = true;
			wordStart = true;
			prefixMod = undefined;
			continue;
		}
		if (ch === ")") {
			if (topCase?.phase === "pattern") {
				if (topCase.extglob > 0) {
					topCase.extglob -= 1;
					wordStart = false;
				} else {
					topCase.phase = "body";
					cmdPos = true;
					wordStart = true;
					prefixMod = undefined;
				}
				continue;
			}
			if (frameStack.length === 0 && stopAtCmdSubClose) {
				return i + 1;
			}
			if (topCase) {
				cmdPos = false;
				wordStart = false;
				prefixMod = undefined;
				continue;
			}
			const frame = frameStack.pop();
			if (frame?.kind === "cmdsub") {
				quote = frame.outerQuote;
				if (!quote) {
					cmdPos = false;
					wordStart = false;
					afterWordParen = true;
					prefixMod = undefined;
				}
			} else if (frame?.kind === "wordparen") {
				cmdPos = false;
				wordStart = false;
				afterWordParen = true;
				prefixMod = undefined;
			} else {
				cmdPos = true;
				wordStart = true;
				prefixMod = undefined;
			}
			continue;
		}
		if (ch === ";" || ch === "|" || ch === "&") {
			if (topCase?.phase === "pattern") {
				if (ch === "|") topCase.started = true;
				cmdPos = false;
				wordStart = true;
				continue;
			}
			if (topCase?.phase === "body" && ch === ";") {
				if (line[i + 1] === ";") {
					i += line[i + 2] === "&" ? 2 : 1;
					topCase.phase = "pattern";
					topCase.started = false;
					topCase.extglob = 0;
					cmdPos = false;
					wordStart = true;
					prefixMod = undefined;
					continue;
				}
				if (line[i + 1] === "&") {
					i += 1;
					topCase.phase = "pattern";
					topCase.started = false;
					topCase.extglob = 0;
					cmdPos = false;
					wordStart = true;
					prefixMod = undefined;
					continue;
				}
			}
			cmdPos = true;
			wordStart = true;
			prefixMod = undefined;
			continue;
		}
		if (skipHeredocs && ch === "<") {
			const afterLt1 = skipPosixLineContinuations(line, i + 1);
			if (line[afterLt1] === "<") {
				const afterLt2 = skipPosixLineContinuations(line, afterLt1 + 1);
				if (line[afterLt2] === "<") {
					cmdPos = false;
					wordStart = false;
					prefixMod = undefined;
					i = afterLt2;
					continue;
				}
				const opener = parseHeredocOpener(line, i);
				if (opener && heredocOpeners < MAX_HEREDOC_OPENERS) {
					heredocOpeners += 1;
					pendingHeredocs.push({
						delimiter: opener.delimiter,
						stripTabs: opener.stripTabs,
						quoted: opener.quoted,
					});
					cmdPos = false;
					wordStart = false;
					prefixMod = undefined;
					i = opener.end - 1;
					continue;
				}
			}
		}
		if (cmdPos && wordStart && ch === "[") {
			const second = skipPosixLineContinuations(line, i + 1);
			if (line[second] === "[") {
				const closed = scanCondClose(line, second, budget, cache, depth + 1);
				if (budget.exceeded) return -1;
				if (closed !== undefined) {
					for (const hashPos of closed.hashes) hashSet.add(hashPos);
					cmdPos = false;
					wordStart = false;
					prefixMod = undefined;
					i = closed.end - 1;
					continue;
				}
				cmdPos = false;
				wordStart = false;
				prefixMod = undefined;
				i = second;
				continue;
			}
		}
		if (wordStart && (cmdPos || topCase !== undefined)) {
			let end = i;
			let word = "";
			while (end < line.length) {
				const wch = line[end]!;
				if (wch === "\\" && line[end + 1] === "\n") {
					end += 2;
					continue;
				}
				if (isPosixBlankOrNewline(line, end) || /[();|&<>'"\\$`#]/.test(wch)) break;
				word += wch;
				end += 1;
			}
			if (end > i) {
				const next = line[end] ?? "";
				const wordBoundary = end >= line.length || isPosixBlankOrNewline(line, end) || /[);|&<>]/.test(next);
				if (topCase?.phase === "word") {
					topCase.started = true;
					wordStart = false;
					i = end - 1;
					continue;
				}
				if (topCase?.phase === "in") {
					if (word === "in" && wordBoundary) {
						topCase.phase = "pattern";
						topCase.started = false;
						topCase.extglob = 0;
					}
					cmdPos = false;
					wordStart = false;
					i = end - 1;
					continue;
				}
				if (topCase?.phase === "pattern") {
					if (!topCase.started && word === "esac" && wordBoundary) {
						frameStack.pop();
						cmdPos = false;
						wordStart = false;
						prefixMod = undefined;
						i = end - 1;
						continue;
					}
					topCase.started = true;
					wordStart = false;
					i = end - 1;
					continue;
				}
				if (cmdPos) {
					if (topCase?.phase === "body" && word === "esac" && wordBoundary) {
						frameStack.pop();
						cmdPos = false;
						wordStart = false;
						prefixMod = undefined;
						i = end - 1;
						continue;
					}
					if (word === "case" && isPosixBlankOrNewline(line, end)) {
						frameStack.push({ kind: "case", phase: "word", started: false, extglob: 0 });
						cmdPos = false;
						wordStart = false;
						prefixMod = undefined;
						i = end - 1;
						continue;
					}
					if (wordBoundary) {
						if (COMMAND_POSITION_KEYWORDS.has(word)) {
							wordStart = false;
							prefixMod = undefined;
							i = end - 1;
							continue;
						}
						if (word === "time") {
							wordStart = false;
							prefixMod = "time";
							i = end - 1;
							continue;
						}
						if (prefixMod === "time" && (word === "-p" || word === "--")) {
							wordStart = false;
							i = end - 1;
							continue;
						}
						if (word === "coproc") {
							wordStart = false;
							prefixMod = "coproc";
							i = end - 1;
							continue;
						}
						if (prefixMod === "coproc" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(word)) {
							wordStart = false;
							prefixMod = undefined;
							i = end - 1;
							continue;
						}
						if (word === "function") {
							wordStart = false;
							prefixMod = "function";
							i = end - 1;
							continue;
						}
						if (prefixMod === "function" && word !== "") {
							let look = end;
							while (look < line.length && (line[look] === " " || line[look] === "\t")) look += 1;
							if (line[look] === "(") {
								let close = look + 1;
								while (close < line.length && (line[close] === " " || line[close] === "\t")) close += 1;
								if (line[close] === ")") {
									wordStart = true;
									prefixMod = undefined;
									i = close;
									continue;
								}
							}
							wordStart = false;
							prefixMod = undefined;
							i = end - 1;
							continue;
						}
					}
					// POSIX function header `f()` / `f ()` keeps the body in command position.
					if (word !== "") {
						let look = end;
						while (look < line.length && (line[look] === " " || line[look] === "\t")) look += 1;
						if (line[look] === "(") {
							let close = look + 1;
							while (close < line.length && (line[close] === " " || line[close] === "\t")) close += 1;
							if (line[close] === ")") {
								wordStart = true;
								prefixMod = undefined;
								i = close;
								continue;
							}
						}
					}
				}
				cmdPos = false;
				wordStart = false;
				prefixMod = undefined;
				i = end - 1;
				continue;
			}
		}
		markCaseStarted();
		cmdPos = false;
		wordStart = false;
		prefixMod = undefined;
	}
	return stopAtCmdSubClose ? -1 : line.length;
}

/**
 * Neutralize `#` tokens strictly inside balanced `[[ ... ]]` conditional
 * expressions (where bash treats `#` as a pattern/regex character rather than
 * a comment introducer) while leaving every `#` comment outside `[[ ... ]]`
 * untouched. Runs in linear O(n) time bounded by a character work budget.
 */
function neutralizeConditionalHashes(
	command: string,
	allowHeredocs = true,
): { masked?: string; limitExceeded: boolean } {
	if (!command.includes("#")) return { limitExceeded: false };
	const hasCond =
		(command.includes("[[") || /\[(?:\\\n)+\[/.test(command)) &&
		(command.includes("]]") || /\](?:\\\n)+\]/.test(command));
	const hasWordParenHash = command.includes(")#") || /\)(?:\\\n)+#/.test(command);
	if (!hasCond && !hasWordParenHash) return { limitExceeded: false };
	const budget: CondMaskBudget = { chars: 0, limit: Math.max(command.length * 4, 32_768), exceeded: false };
	const hashSet = new Set<number>();
	collectConditionalHashOffsets(command, allowHeredocs, budget, hashSet);
	if (allowHeredocs && !budget.exceeded && command.includes("<<")) {
		collectConditionalHashOffsets(command, false, budget, hashSet);
	}
	if (budget.exceeded) return { limitExceeded: true };
	if (hashSet.size === 0) return { limitExceeded: false };
	const sorted = [...hashSet].sort((a, b) => a - b);
	let out = "";
	let cursor = 0;
	for (const pos of sorted) {
		out += `${command.slice(cursor, pos)}_`;
		cursor = pos + 1;
	}
	out += command.slice(cursor);
	return { masked: out, limitExceeded: false };
}

/**
 * The same split, keeping where in the line each command sat.
 *
 * [`hostReachableCommand`] blanks one command in place rather than rejoining
 * the survivors, so it needs the bounds. Every other reader wants the strings.
 */
export function splitCommandSpans(
	line: string,
	ignoreComments = false,
	syntax: ShellSyntax = "posix",
	substitutions?: string[],
	state?: CommandSpanState,
	heredocs = true,
	heredocDepth = 0,
): CommandSpan[] {
	const heredocBudget = state?.heredocBudget ?? { openers: 0, exceeded: false };
	const cache = createScanCache(line, heredocBudget);
	const spans: CommandSpan[] = [];
	const padSubSpanIndices = (beforeCount: number, spanIndex: number): void => {
		if (!substitutions || !state?.substitutionSpanIndices) return;
		while (state.substitutionSpanIndices.length < substitutions.length) {
			state.substitutionSpanIndices.push(state.substitutionSpanIndices.length >= beforeCount ? spanIndex : -1);
		}
	};
	const absBase = state?.absoluteOffset ?? 0;
	const recordSubstitution = (text: string, unclosed: boolean, ownerSpanIndex: number, startOffset?: number): void => {
		if (substitutions !== undefined) {
			const before = substitutions.length;
			substitutions.push(text);
			padSubSpanIndices(before, ownerSpanIndex);
		}
		if (state?.extractedSubstitutions !== undefined && text.trim() !== "") {
			state.extractedSubstitutions.push({
				text,
				unclosed,
				ownerSpanIndex,
				...(startOffset !== undefined ? { start: absBase + startOffset } : {}),
			});
		}
	};
	const collectClosedSubstitutions = <T>(run: (target: string[] | undefined) => T, startOffset?: number): T => {
		if (substitutions === undefined && state?.extractedSubstitutions === undefined) {
			return run(undefined);
		}
		const target: string[] = [];
		const result = run(target);
		for (const item of target) recordSubstitution(item, false, -1, startOffset);
		return result;
	};
	let current = "";
	let start = 0;
	let chunkStart = 0;
	let quote: '"' | "'" | undefined;
	let quoteStart = -1;
	let inComment = false;
	let wordStart = true;
	let braceDepth = 0;
	let prevUnescapedRedirect = false;
	let prevUnescapedGt = false;
	let sawEquals = false;
	let stoppedEarly = false;
	let scannedEnd = 0;
	const pendingHeredocs: PendingHeredoc[] = [];
	const getCurrent = (end: number): string => {
		if (chunkStart >= end) return current;
		return current === "" ? line.slice(chunkStart, end) : current + line.slice(chunkStart, end);
	};
	const appendReplacement = (from: number, replacement: string, nextChunkStart: number): void => {
		if (chunkStart < from) current += line.slice(chunkStart, from);
		if (replacement !== "") current += replacement;
		chunkStart = nextChunkStart;
	};
	const push = (end: number): void => {
		for (const pending of pendingHeredocs) {
			if (pending.segmentEnd === undefined) pending.segmentEnd = end;
		}
		const text = getCurrent(end).trim();
		if (text !== "") {
			const span: CommandSpan = { text, start, end };
			spans.push(span);
			state?.topLevelSpans?.push(span);
		}
		current = "";
		start = end + 1;
		chunkStart = end + 1;
	};
	const finishLine = (newlineIndex: number): number => {
		push(newlineIndex);
		wordStart = true;
		prevUnescapedRedirect = false;
		prevUnescapedGt = false;
		let nextPos = newlineIndex;
		if (pendingHeredocs.length > 0) {
			const crlfOpener = newlineIndex > 0 && line[newlineIndex - 1] === "\r";
			let bodyPos = newlineIndex + 1;
			for (const heredoc of pendingHeredocs) {
				if (heredocBudget.exceeded) break;
				const consumed = consumeHeredocBody(line, bodyPos, heredoc, crlfOpener);
				bodyPos = consumed.nextPos;
				if (bodyPos < line.length) {
					cache.heredocRestartOffsets.push(bodyPos);
				}
				const body = line.slice(consumed.bodyStart, consumed.bodyEnd);
				const proseSink =
					heredoc.quoted &&
					consumed.terminated &&
					isProseSinkHeredoc(
						line,
						heredoc.openerLineStart,
						heredoc.segmentStart,
						heredoc.segmentEnd ?? newlineIndex,
						newlineIndex,
					);
				if (!proseSink) {
					cache.sawNonProseHeredoc = true;
				}
				if (heredoc.quoted && state?.quotedHeredocBodies !== undefined && !state.keepQuotedHeredocSpans) {
					state.quotedHeredocBodies.push({
						body,
						bodyStart: consumed.bodyStart,
						bodyEnd: consumed.bodyEnd,
						proseSink,
					});
					continue;
				}
				if (!heredoc.quoted && (substitutions !== undefined || state?.extractedSubstitutions !== undefined)) {
					const beforeSub = substitutions?.length ?? 0;
					const extractBudget = substitutions === undefined ? { openers: 0, exceeded: false } : heredocBudget;
					extractUnquotedHeredocSubstitutions(
						body,
						substitutions,
						state,
						extractBudget,
						state?.extractedSubstitutions,
					);
					padSubSpanIndices(beforeSub, -1);
					if (extractBudget.exceeded) {
						heredocBudget.exceeded = true;
						cache.heredocLimitExceeded = true;
						break;
					}
				}
				if (heredocDepth >= MAX_HEREDOC_BODY_DEPTH) {
					heredocBudget.exceeded = true;
					cache.heredocLimitExceeded = true;
					break;
				}
				const collectQuotedBodySubs = heredoc.quoted && state?.quotedHeredocBodies !== undefined;
				const quotedBodySubs: ExtractedSubstitution[] | undefined =
					collectQuotedBodySubs && state?.extractedSubstitutions !== undefined ? [] : undefined;
				// Always scan heredoc bodies fail-closed (never skip them for data sinks,
				// because a persistent shell session can redefine commands like `cat` or
				// `tee` across calls). If a body ends with an unclosed quote, also scan
				// the text after that quote so an unmatched quote cannot hide a delete.
				let bodyOffset = 0;
				let nestedTailCount = 0;
				while (bodyOffset <= body.length) {
					const beforeNestedSubs = substitutions?.length ?? 0;
					const nestedState: CommandSpanState = {
						heredocBudget,
						...(quotedBodySubs !== undefined ? { extractedSubstitutions: quotedBodySubs } : {}),
					};
					const nestedSpans = splitCommandSpans(
						bodyOffset === 0 ? body : body.slice(bodyOffset),
						ignoreComments,
						syntax,
						heredoc.quoted && !collectQuotedBodySubs ? substitutions : undefined,
						nestedState,
						heredocs,
						heredocDepth + 1,
					);
					padSubSpanIndices(beforeNestedSubs, -1);
					if (state && nestedState.unclosed) state.unclosed = true;
					if (nestedState.sawNonProseHeredoc) cache.sawNonProseHeredoc = true;
					if (nestedState.heredocLimitExceeded || heredocBudget.exceeded) {
						heredocBudget.exceeded = true;
						cache.heredocLimitExceeded = true;
						break;
					}
					if (nestedState.heredocRestartOffsets !== undefined) {
						for (const nestedOffset of nestedState.heredocRestartOffsets) {
							const absOffset = consumed.bodyStart + bodyOffset + nestedOffset;
							if (absOffset >= 0 && absOffset < line.length) {
								cache.heredocRestartOffsets.push(absOffset);
							}
						}
					}
					for (const nested of nestedSpans) {
						spans.push({
							text: nested.text,
							start: consumed.bodyStart + bodyOffset + nested.start,
							end: consumed.bodyStart + bodyOffset + nested.end,
						});
					}
					if (nestedState.unclosedQuoteIndex === undefined) break;
					nestedTailCount += 1;
					if (nestedTailCount > MAX_UNCLOSED_QUOTE_TAIL_RESTARTS) break;
					bodyOffset += nestedState.unclosedQuoteIndex + 1;
				}
				if (collectQuotedBodySubs) {
					state.quotedHeredocBodies?.push({
						body,
						bodyStart: consumed.bodyStart,
						bodyEnd: consumed.bodyEnd,
						proseSink,
						...(quotedBodySubs !== undefined ? { substitutions: quotedBodySubs } : {}),
					});
				}
			}
			start = bodyPos;
			chunkStart = bodyPos;
			nextPos = bodyPos - 1;
			pendingHeredocs.length = 0;
		} else if (!heredocs && braceDepth === 0 && state?.visitedFreshLineStarts !== undefined) {
			const absNext = (state.absoluteOffset ?? 0) + newlineIndex + 1;
			const visitedWithEquals = state.visitedFreshWithEquals;
			if (state.stopAtVisitedFresh) {
				if (visitedWithEquals === undefined || !sawEquals) {
					if (state.visitedFreshLineStarts.has(absNext)) {
						stoppedEarly = true;
						scannedEnd = newlineIndex + 1;
						return line.length;
					}
				} else if (state.useEqualsVisitedFresh && visitedWithEquals.has(absNext)) {
					stoppedEarly = true;
					scannedEnd = newlineIndex + 1;
					return line.length;
				}
			}
			if (visitedWithEquals === undefined || !sawEquals) {
				state.visitedFreshLineStarts.add(absNext);
			} else {
				visitedWithEquals.add(absNext);
			}
		}
		return nextPos;
	};
	for (let index = 0; index < line.length; index += 1) {
		if (heredocBudget.exceeded || cache.heredocLimitExceeded) {
			stoppedEarly = true;
			scannedEnd = index;
			break;
		}
		scannedEnd = index + 1;
		const character = line[index]!;
		if (inComment) {
			const newline = line.indexOf("\n", index);
			if (newline === -1) {
				scannedEnd = line.length;
				break;
			}
			inComment = false;
			index = finishLine(newline);
			continue;
		}
		if (isShellEscape(character, quote, syntax) && index + 1 < line.length) {
			if (syntax === "posix" && character === "\\" && line[index + 1] === "\n") {
				appendReplacement(index, "", index + 2);
				index += 1;
				continue;
			}
			wordStart = false;
			prevUnescapedRedirect = false;
			prevUnescapedGt = false;
			index += 1;
			continue;
		}
		const expands = !quote || quote === '"';
		if (character === "$") {
			const afterDollar = syntax === "posix" ? skipPosixLineContinuations(line, index + 1) : index + 1;
			const nextChar = line[afterDollar];
			if (syntax === "posix" && !quote && nextChar === "$") {
				wordStart = false;
				prevUnescapedRedirect = false;
				prevUnescapedGt = false;
				if (afterDollar > index + 1) appendReplacement(index, "$$", afterDollar + 1);
				index = afterDollar;
				continue;
			}
			if (syntax === "posix" && !quote && nextChar === "'") {
				wordStart = false;
				prevUnescapedRedirect = false;
				prevUnescapedGt = false;
				const found = ansiCQuoteEnd(line, afterDollar + 1);
				const stop = found === -1 ? line.length : found;
				if (afterDollar > index + 1) appendReplacement(index, "$", afterDollar);
				index = stop - 1;
				continue;
			}
			// Substitutions run in the outer shell even inside double quotes, and
			// even when the receiving command is isolated in a container.
			if (expands && syntax !== "cmd" && nextChar === "(") {
				wordStart = false;
				prevUnescapedRedirect = false;
				prevUnescapedGt = false;
				if (syntax === "posix") {
					const afterOpen = skipPosixLineContinuations(line, afterDollar + 1);
					if (line[afterOpen] === "(") {
						const arith = collectClosedSubstitutions(
							target => arithmeticDoubleParenEnd(line, afterDollar, target, state, heredocs, cache),
							index,
						);
						if (arith !== undefined) {
							if (afterDollar > index + 1) appendReplacement(index, "$", afterDollar);
							index = arith.end - 1;
							continue;
						}
					}
				}
				const found = commandSubstitutionEnd(line, afterDollar, syntax, heredocs, cache);
				if (found === -1) {
					if (state) state.unclosed = true;
					if (state?.continuePastUnclosed) {
						push(index);
						start = afterDollar + 1;
						chunkStart = start;
						wordStart = true;
						prevUnescapedRedirect = false;
						prevUnescapedGt = false;
						index = afterDollar;
						continue;
					}
				}
				const stop = found === -1 ? line.length : found;
				recordSubstitution(
					line.slice(afterDollar + 1, found === -1 ? stop : stop - 1),
					found === -1,
					spans.length,
					index,
				);
				if (afterDollar > index + 1) appendReplacement(index, "$", afterDollar);
				index = stop - 1;
				continue;
			}
			if (expands && syntax === "posix" && nextChar === "[") {
				wordStart = false;
				prevUnescapedRedirect = false;
				prevUnescapedGt = false;
				const found = collectClosedSubstitutions(
					target => legacyArithmeticEnd(line, afterDollar, quote === '"', target, state, heredocs, cache),
					index,
				);
				if (found !== -1) {
					if (afterDollar > index + 1) appendReplacement(index, "$", afterDollar);
					index = found - 1;
					continue;
				}
				if (state) state.unclosed = true;
				if (state?.continuePastUnclosed) {
					push(index);
					start = afterDollar + 1;
					chunkStart = start;
					wordStart = true;
					prevUnescapedRedirect = false;
					prevUnescapedGt = false;
					index = afterDollar;
					continue;
				}
				if (afterDollar > index + 1) appendReplacement(index, "$[", afterDollar + 1);
				index = afterDollar;
				continue;
			}
			if (!quote && syntax !== "cmd" && nextChar === "{") {
				braceDepth += 1;
				wordStart = false;
				prevUnescapedRedirect = false;
				prevUnescapedGt = false;
				if (afterDollar > index + 1) appendReplacement(index, "${", afterDollar + 1);
				index = afterDollar;
				continue;
			}
		}
		if (expands && syntax === "posix" && character === "`") {
			wordStart = false;
			prevUnescapedRedirect = false;
			prevUnescapedGt = false;
			const end = backtickEnd(line, index + 1);
			if (end === -1) {
				if (state) state.unclosed = true;
				if (state?.continuePastUnclosed) {
					push(index);
					start = index + 1;
					chunkStart = start;
					wordStart = true;
					prevUnescapedRedirect = false;
					prevUnescapedGt = false;
					continue;
				}
			}
			const stop = end === -1 ? line.length : end + 1;
			recordSubstitution(
				line.slice(index + 1, end === -1 ? line.length : end).replace(/\\([$\\`])/g, "$1"),
				end === -1,
				-1,
				index,
			);
			index = stop - 1;
			continue;
		}
		if (quote) {
			if (character === quote) {
				quote = undefined;
				quoteStart = -1;
			}
			prevUnescapedRedirect = false;
			prevUnescapedGt = false;
			continue;
		}
		if (braceDepth > 0 && character === "}") {
			braceDepth -= 1;
			wordStart = false;
			prevUnescapedRedirect = false;
			prevUnescapedGt = false;
			continue;
		}
		if (braceDepth === 0 && character === "#" && wordStart) {
			if (ignoreComments) {
				const newline = line.indexOf("\n", index);
				if (newline === -1) {
					appendReplacement(index, "", line.length);
					scannedEnd = line.length;
					break;
				}
				appendReplacement(index, "", newline);
				index = finishLine(newline);
				continue;
			}
			if (syntax === "posix") {
				inComment = true;
				wordStart = false;
				prevUnescapedRedirect = false;
				prevUnescapedGt = false;
				continue;
			}
		}
		if (character === '"' || (syntax !== "cmd" && character === "'")) {
			wordStart = false;
			prevUnescapedRedirect = false;
			prevUnescapedGt = false;
			quote = character;
			quoteStart = index;
			continue;
		}
		if (
			syntax === "posix" &&
			braceDepth === 0 &&
			character === "(" &&
			(wordStart || /^(?:if|elif|while|until|for)$/.test(getCurrent(index).trim()))
		) {
			const afterOpen = skipPosixLineContinuations(line, index + 1);
			if (line[afterOpen] === "(") {
				const arith = collectClosedSubstitutions(
					target => arithmeticDoubleParenEnd(line, index, target, state, heredocs, cache),
					index,
				);
				if (arith !== undefined) {
					push(index);
					const innerText = line.slice(arith.innerStart, arith.innerEnd).trim();
					if (innerText !== "") {
						const span: CommandSpan = { text: innerText, start: arith.innerStart, end: arith.innerEnd };
						spans.push(span);
						state?.topLevelSpans?.push(span);
					}
					start = arith.end;
					chunkStart = arith.end;
					wordStart = true;
					prevUnescapedRedirect = false;
					prevUnescapedGt = false;
					index = arith.end - 1;
					continue;
				}
			}
		}
		if (syntax === "posix" && character === "&" && prevUnescapedRedirect) {
			prevUnescapedRedirect = false;
			prevUnescapedGt = false;
			continue;
		}
		if (syntax === "posix" && character === "|" && prevUnescapedGt) {
			prevUnescapedRedirect = false;
			prevUnescapedGt = false;
			continue;
		}
		if (syntax === "posix" && braceDepth === 0 && character === "&") {
			const afterAmp = skipPosixLineContinuations(line, index + 1);
			if (line[afterAmp] === ">" && line[index - 1] !== "&" && line[index - 1] !== "|") {
				prevUnescapedRedirect = true;
				prevUnescapedGt = true;
				wordStart = false;
				if (afterAmp > index + 1) appendReplacement(index, "&>", afterAmp + 1);
				index = afterAmp;
				continue;
			}
		}
		if (syntax === "posix" && heredocs && braceDepth === 0 && character === "<") {
			const afterLt1 = skipPosixLineContinuations(line, index + 1);
			if (line[afterLt1] === "<") {
				const afterLt2 = skipPosixLineContinuations(line, afterLt1 + 1);
				if (line[afterLt2] === "<") {
					wordStart = false;
					prevUnescapedRedirect = false;
					prevUnescapedGt = false;
					if (afterLt2 > index + 2) appendReplacement(index, "<<<", afterLt2 + 1);
					index = afterLt2;
					continue;
				}
				const opener = parseHeredocOpener(line, index);
				if (opener) {
					cache.sawHeredoc = true;
					heredocBudget.openers += 1;
					if (heredocBudget.openers > MAX_HEREDOC_OPENERS) {
						heredocBudget.exceeded = true;
						cache.heredocLimitExceeded = true;
						stoppedEarly = true;
						scannedEnd = index + 1;
						break;
					}
					recordHeredocOpenerOffsets(line, index, cache);
					pendingHeredocs.push({
						delimiter: opener.delimiter,
						stripTabs: opener.stripTabs,
						quoted: opener.quoted,
						openerLineStart: line.lastIndexOf("\n", index) + 1,
						segmentStart: start,
					});
					wordStart = false;
					prevUnescapedRedirect = false;
					prevUnescapedGt = false;
					index = opener.end - 1;
					continue;
				}
			}
		}
		if (character === "\n") {
			index = finishLine(index);
			continue;
		}
		if (
			(SEGMENT_BREAKS.has(character) && (syntax !== "cmd" || character !== ";")) ||
			(syntax !== "posix" && character === "\r") ||
			(syntax === "powershell" && (character === "{" || character === "}"))
		) {
			const prevTrimmed = getCurrent(index).trim();
			const subshellOpen = prevTrimmed === "" || COMMAND_POSITION_KEYWORDS.has(prevTrimmed);
			push(index);
			wordStart = character !== "(" || subshellOpen;
			prevUnescapedRedirect = false;
			prevUnescapedGt = false;
			continue;
		}
		if (character === "=") sawEquals = true;
		wordStart = character === " " || character === "\t";
		prevUnescapedRedirect = syntax === "posix" && braceDepth === 0 && (character === "<" || character === ">");
		prevUnescapedGt = syntax === "posix" && braceDepth === 0 && character === ">";
	}
	if (state) state.charsScanned = scannedEnd;
	if (!stoppedEarly) {
		push(line.length);
		if (quote !== undefined && quoteStart !== -1 && state) {
			state.unclosedQuoteIndex = quoteStart;
		}
	}
	if (state && (cache.sawHeredoc || pendingHeredocs.length > 0)) {
		state.sawHeredoc = true;
	}
	if (state && (cache.sawNonProseHeredoc || pendingHeredocs.length > 0)) {
		state.sawNonProseHeredoc = true;
	}
	if (state && (cache.heredocLimitExceeded || heredocBudget.exceeded)) {
		state.heredocLimitExceeded = true;
		state.unclosed = true;
		state.sawHeredoc = true;
		state.sawNonProseHeredoc = true;
	}
	if (state && cache.heredocRestartOffsets.length > 0) {
		state.heredocRestartOffsets = cache.heredocRestartOffsets;
	}
	if (state && cache.depthExceeded) {
		state.unclosed = true;
	}
	return spans;
}

interface SubstitutionFrame {
	readonly kind: "cmdsub" | "subshell" | "brace" | "case";
	readonly openIndex?: number;
	quote?: '"' | "'";
	readonly inDoubleQuote?: boolean;
	cmdPos: boolean;
	wordStart: boolean;
	pendingHeredocs?: PendingSubstitutionHeredoc[];
	prefixMod?: "time" | "coproc" | "function";
	casePhase?: "word" | "in" | "pattern" | "body";
	caseStarted?: boolean;
	caseExtglob?: number;
}

const COMMAND_POSITION_KEYWORDS = new Set(["if", "then", "elif", "else", "while", "until", "do", "{", "!"]);

function activeSubstitutionHeredocFrame(stack: readonly SubstitutionFrame[]): SubstitutionFrame | undefined {
	for (let i = stack.length - 1; i >= 0; i -= 1) {
		const frame = stack[i]!;
		if (frame.kind === "cmdsub" && frame.pendingHeredocs) return frame;
	}
	return undefined;
}

/**
 * The index just past the `)` that closes the `(` at `open`, counting nesting so
 * `$(dirname $(pwd))` is one word, or `-1` when the substitution is unclosed.
 */
function commandSubstitutionEnd(
	line: string,
	open: number,
	syntax: ShellSyntax,
	heredocs = true,
	cache: ScanCache = createScanCache(line),
	arithDepth = 0,
): number {
	const cachedEnd = cache.cmdSub.get(open);
	if (cachedEnd !== undefined) return cachedEnd;
	if (open >= cache.lastCloseParen) {
		cache.cmdSub.set(open, -1);
		return -1;
	}
	if (line[open + 1] === ")") {
		return open + 2;
	}
	if (syntax === "posix") {
		const afterOpen = skipPosixLineContinuations(line, open + 1);
		if (line[afterOpen] === "(") {
			const arith = arithmeticDoubleParenEnd(line, open, undefined, undefined, heredocs, cache, arithDepth);
			if (arith !== undefined) {
				cache.cmdSub.set(open, arith.end);
				return arith.end;
			}
		}
	}
	// Each nested substitution or `${...}` expansion starts a fresh quoting context.
	const stack: SubstitutionFrame[] = [
		{ kind: "cmdsub", openIndex: open, cmdPos: true, wordStart: true, pendingHeredocs: [] },
	];
	const failClosed = (): -1 => {
		if (cache.sawHeredoc) cache.sawNonProseHeredoc = true;
		for (const item of stack) {
			if (item.kind === "cmdsub" && item.openIndex !== undefined) {
				cache.cmdSub.set(item.openIndex, -1);
			}
		}
		return -1;
	};
	const markCaseToken = (frame: SubstitutionFrame): void => {
		if (frame.kind === "case" && (frame.casePhase === "word" || frame.casePhase === "pattern")) {
			frame.caseStarted = true;
		}
	};
	const consumeSubNewline = (newlineIndex: number, frame: SubstitutionFrame): number | undefined => {
		let nextIndex = newlineIndex;
		const activeHeredocs = activeSubstitutionHeredocFrame(stack)?.pendingHeredocs ?? [];
		if (activeHeredocs.length > 0) {
			const crlfOpener = newlineIndex > 0 && line[newlineIndex - 1] === "\r";
			let bodyPos = newlineIndex + 1;
			let allTerminated = true;
			for (const heredoc of activeHeredocs) {
				const consumed = consumeHeredocBody(line, bodyPos, heredoc, crlfOpener);
				bodyPos = consumed.nextPos;
				if (bodyPos < line.length) {
					cache.heredocRestartOffsets.push(bodyPos);
				}
				const openerStart = Math.max(heredoc.frameStart, line.lastIndexOf("\n", heredoc.openerIndex) + 1);
				// A terminated heredoc on bare `cat`/`tee` inside `$(...)` is guaranteed
				// to be a real heredoc (never a false `<<` shift/regex), so its body cannot
				// close `$(...)` early; the body itself is still scanned fail-closed when
				// `recursiveDeleteInText` recurses into the substitution text.
				const subRealSink =
					heredoc.inCmdSub &&
					consumed.terminated &&
					isProseSinkHeredoc(line, openerStart, openerStart, newlineIndex, newlineIndex);
				if (!subRealSink) {
					cache.sawNonProseHeredoc = true;
				}
				if (!consumed.terminated) {
					allTerminated = false;
					break;
				}
			}
			activeHeredocs.length = 0;
			if (!allTerminated) return undefined;
			nextIndex = bodyPos - 1;
		}
		frame.wordStart = true;
		if (frame.kind === "case") {
			if (frame.casePhase === "word" && frame.caseStarted) {
				frame.casePhase = "in";
				frame.caseStarted = false;
			} else if (frame.casePhase === "body") {
				frame.cmdPos = true;
				frame.prefixMod = undefined;
			}
		} else {
			frame.cmdPos = true;
			frame.prefixMod = undefined;
		}
		return nextIndex;
	};
	for (let index = open + 1; index < line.length; index++) {
		const frame = stack.at(-1)!;
		const ch = line[index]!;
		if (isShellEscape(ch, frame.quote, syntax)) {
			if (syntax === "posix" && ch === "\\" && line[index + 1] === "\n") {
				index++;
				continue;
			}
			if (!frame.quote && frame.kind !== "brace") {
				markCaseToken(frame);
				frame.wordStart = false;
				frame.cmdPos = false;
				frame.prefixMod = undefined;
			}
			index++;
			continue;
		}
		if (ch === "$") {
			const afterDollar = syntax === "posix" ? skipPosixLineContinuations(line, index + 1) : index + 1;
			const nextChar = line[afterDollar];
			if (
				syntax === "posix" &&
				!frame.quote &&
				(frame.kind !== "brace" || !frame.inDoubleQuote) &&
				nextChar === "$"
			) {
				if (frame.kind !== "brace") {
					markCaseToken(frame);
					frame.wordStart = false;
					frame.cmdPos = false;
					frame.prefixMod = undefined;
				}
				index = afterDollar;
				continue;
			}
			if (
				syntax === "posix" &&
				!frame.quote &&
				(frame.kind !== "brace" || !frame.inDoubleQuote) &&
				nextChar === "'"
			) {
				const end = ansiCQuoteEnd(line, afterDollar + 1);
				if (end < 0) return failClosed();
				if (frame.kind !== "brace") {
					markCaseToken(frame);
					frame.wordStart = false;
					frame.cmdPos = false;
					frame.prefixMod = undefined;
				}
				index = end - 1;
				continue;
			}
			if (frame.quote !== "'" && nextChar === "(") {
				if (!frame.quote && frame.kind !== "brace") {
					markCaseToken(frame);
					frame.wordStart = false;
					frame.cmdPos = false;
					frame.prefixMod = undefined;
				}
				const cachedInner = cache.cmdSub.get(afterDollar);
				if (cachedInner !== undefined) {
					if (cachedInner < 0) return failClosed();
					index = cachedInner - 1;
					continue;
				}
				if (syntax === "posix") {
					const afterInnerOpen = skipPosixLineContinuations(line, afterDollar + 1);
					if (line[afterInnerOpen] === "(") {
						const arith = arithmeticDoubleParenEnd(
							line,
							afterDollar,
							undefined,
							undefined,
							heredocs,
							cache,
							arithDepth,
						);
						if (arith !== undefined) {
							cache.cmdSub.set(afterDollar, arith.end);
							index = arith.end - 1;
							continue;
						}
					}
				}
				stack.push({ kind: "cmdsub", openIndex: afterDollar, cmdPos: true, wordStart: true, pendingHeredocs: [] });
				index = afterDollar;
				continue;
			}
			if (syntax === "posix" && frame.quote !== "'" && nextChar === "[") {
				const end = legacyArithmeticEnd(
					line,
					afterDollar,
					frame.quote === '"',
					undefined,
					undefined,
					heredocs,
					cache,
					arithDepth,
				);
				if (end < 0) return failClosed();
				if (!frame.quote && frame.kind !== "brace") {
					markCaseToken(frame);
					frame.wordStart = false;
					frame.cmdPos = false;
					frame.prefixMod = undefined;
				}
				index = end - 1;
				continue;
			}
			if (syntax !== "cmd" && frame.quote !== "'" && nextChar === "{") {
				if (!frame.quote && frame.kind !== "brace") {
					markCaseToken(frame);
					frame.wordStart = false;
					frame.cmdPos = false;
					frame.prefixMod = undefined;
				}
				stack.push({
					kind: "brace",
					inDoubleQuote: frame.quote === '"' || frame.inDoubleQuote === true,
					cmdPos: false,
					wordStart: false,
				});
				index = afterDollar;
				continue;
			}
		}
		if (frame.quote !== "'" && syntax === "posix" && ch === "`") {
			const end = backtickEnd(line, index + 1);
			if (end < 0) return failClosed();
			if (!frame.quote && frame.kind !== "brace") {
				markCaseToken(frame);
				frame.wordStart = false;
				frame.cmdPos = false;
				frame.prefixMod = undefined;
			}
			index = end;
			continue;
		}
		if (frame.quote) {
			if (ch === frame.quote) delete frame.quote;
			continue;
		}
		if (frame.kind === "brace") {
			if (ch === "}") {
				stack.pop();
			} else if (ch === '"' || (!frame.inDoubleQuote && ch === "'")) {
				frame.quote = ch;
			}
			continue;
		}
		if (ch === "#" && frame.wordStart) {
			const newline = line.indexOf("\n", index);
			if (newline < 0) return failClosed();
			const nextIndex = consumeSubNewline(newline, frame);
			if (nextIndex === undefined) return failClosed();
			index = nextIndex;
			continue;
		}
		if (syntax === "posix" && heredocs && ch === "<") {
			const afterLt1 = skipPosixLineContinuations(line, index + 1);
			if (line[afterLt1] === "<") {
				const afterLt2 = skipPosixLineContinuations(line, afterLt1 + 1);
				if (line[afterLt2] === "<") {
					frame.wordStart = false;
					frame.cmdPos = false;
					frame.prefixMod = undefined;
					index = afterLt2;
					continue;
				}
				const opener = parseHeredocOpener(line, index);
				if (opener) {
					cache.sawHeredoc = true;
					cache.heredocBudget.openers += 1;
					if (cache.heredocBudget.openers > MAX_HEREDOC_OPENERS) {
						cache.heredocBudget.exceeded = true;
						cache.heredocLimitExceeded = true;
						return failClosed();
					}
					recordHeredocOpenerOffsets(line, index, cache);
					const heredocFrame = activeSubstitutionHeredocFrame(stack);
					const inCmdSub = frame.kind === "cmdsub";
					heredocFrame?.pendingHeredocs?.push({
						delimiter: opener.delimiter,
						stripTabs: opener.stripTabs,
						quoted: opener.quoted,
						openerIndex: index,
						frameStart: heredocFrame.openIndex !== undefined ? heredocFrame.openIndex + 1 : 0,
						inCmdSub,
					});
					frame.wordStart = false;
					frame.cmdPos = false;
					frame.prefixMod = undefined;
					index = opener.end - 1;
					continue;
				}
			}
		}
		if (ch === "'" || ch === '"') {
			frame.quote = ch;
			markCaseToken(frame);
			frame.wordStart = false;
			frame.cmdPos = false;
			frame.prefixMod = undefined;
			continue;
		}
		if (ch === "\r" && line[index + 1] === "\n") {
			continue;
		}
		if (ch === "\n") {
			const nextIndex = consumeSubNewline(index, frame);
			if (nextIndex === undefined) return failClosed();
			index = nextIndex;
			continue;
		}
		if (ch === " " || ch === "\t") {
			frame.wordStart = true;
			if (frame.kind === "case" && frame.casePhase === "word" && frame.caseStarted) {
				frame.casePhase = "in";
				frame.caseStarted = false;
			}
			continue;
		}
		if (ch === "(") {
			if (frame.kind === "case" && frame.casePhase === "pattern") {
				if (!frame.caseStarted) {
					frame.caseStarted = true;
				} else {
					frame.caseExtglob = (frame.caseExtglob ?? 0) + 1;
				}
				frame.wordStart = true;
				continue;
			}
			if (syntax === "posix" && frame.wordStart && (frame.kind !== "case" || frame.casePhase === "body")) {
				const afterOpen = skipPosixLineContinuations(line, index + 1);
				if (line[afterOpen] === "(") {
					const arith = arithmeticDoubleParenEnd(line, index, undefined, undefined, heredocs, cache, arithDepth);
					if (arith !== undefined) {
						frame.wordStart = false;
						frame.cmdPos = false;
						frame.prefixMod = undefined;
						index = arith.end - 1;
						continue;
					}
				}
			}
			const isSubshell = frame.cmdPos;
			frame.wordStart = false;
			frame.cmdPos = false;
			frame.prefixMod = undefined;
			stack.push({
				kind: "subshell",
				cmdPos: isSubshell,
				wordStart: isSubshell,
			});
			continue;
		}
		if (ch === ")") {
			if (frame.kind === "case") {
				if (frame.casePhase !== "pattern" || !frame.caseStarted) return failClosed();
				if ((frame.caseExtglob ?? 0) > 0) {
					frame.caseExtglob = (frame.caseExtglob ?? 0) - 1;
					frame.wordStart = true;
					continue;
				}
				// A case pattern ends with an unmatched right parenthesis, followed by a command.
				frame.casePhase = "body";
				frame.caseStarted = false;
				frame.cmdPos = true;
				frame.wordStart = true;
				frame.prefixMod = undefined;
				continue;
			}
			const popped = stack.pop()!;
			if (popped.kind === "cmdsub" && popped.openIndex !== undefined) {
				cache.cmdSub.set(popped.openIndex, index + 1);
			}
			if (!stack.length) return index + 1;
			const parent = stack.at(-1)!;
			if (parent.kind !== "brace" && !parent.quote) parent.wordStart = true;
			continue;
		}
		if (ch === ";" || ch === "|" || ch === "&") {
			if (frame.kind === "case" && frame.casePhase === "pattern") {
				if (ch === "|") {
					frame.wordStart = true;
					continue;
				}
				return failClosed();
			}
			if (frame.kind === "case" && frame.casePhase === "body" && ch === ";") {
				if (line[index + 1] === ";") {
					index += line[index + 2] === "&" ? 2 : 1;
					frame.casePhase = "pattern";
					frame.caseStarted = false;
					frame.caseExtglob = 0;
					frame.cmdPos = false;
					frame.wordStart = true;
					frame.prefixMod = undefined;
					continue;
				}
				if (line[index + 1] === "&") {
					index += 1;
					frame.casePhase = "pattern";
					frame.caseStarted = false;
					frame.caseExtglob = 0;
					frame.cmdPos = false;
					frame.wordStart = true;
					frame.prefixMod = undefined;
					continue;
				}
			}
			frame.wordStart = true;
			if (frame.kind !== "case" || frame.casePhase === "body") {
				frame.cmdPos = true;
				frame.prefixMod = undefined;
			}
			continue;
		}
		if (ch === "<" || ch === ">") {
			frame.wordStart = false;
			frame.cmdPos = false;
			frame.prefixMod = undefined;
			continue;
		}
		if (syntax === "posix" && frame.wordStart) {
			let end = index;
			while (end < line.length && !isPosixBlankOrNewline(line, end) && !/[();|&<>'"\\$`]/.test(line[end]!)) end++;
			if (end > index) {
				const word = line.slice(index, end);
				const next = line[end] ?? "";
				const wordBoundary = end >= line.length || isPosixBlankOrNewline(line, end) || /[);|&<>]/.test(next);
				if (frame.kind === "case" && frame.casePhase === "word") {
					frame.caseStarted = true;
					frame.wordStart = false;
					index = end - 1;
					continue;
				}
				if (frame.kind === "case" && frame.casePhase === "in") {
					if (word === "in" && wordBoundary) {
						frame.casePhase = "pattern";
						frame.caseStarted = false;
						frame.caseExtglob = 0;
						frame.wordStart = false;
						frame.cmdPos = false;
						index = end - 1;
						continue;
					}
					return failClosed();
				}
				if (frame.kind === "case" && frame.casePhase === "pattern") {
					if (!frame.caseStarted && word === "esac" && wordBoundary) {
						stack.pop();
						const parent = stack.at(-1);
						if (parent && parent.kind !== "brace") {
							parent.wordStart = false;
							parent.cmdPos = false;
							parent.prefixMod = undefined;
						}
						index = end - 1;
						continue;
					}
					frame.caseStarted = true;
					frame.wordStart = false;
					index = end - 1;
					continue;
				}
				if (frame.cmdPos) {
					if (frame.kind === "case" && frame.casePhase === "body" && word === "esac" && wordBoundary) {
						stack.pop();
						const parent = stack.at(-1);
						if (parent && parent.kind !== "brace") {
							parent.wordStart = false;
							parent.cmdPos = false;
							parent.prefixMod = undefined;
						}
						index = end - 1;
						continue;
					}
					if (word === "case" && isPosixBlankOrNewline(line, end)) {
						frame.cmdPos = false;
						frame.wordStart = false;
						frame.prefixMod = undefined;
						stack.push({
							kind: "case",
							casePhase: "word",
							caseStarted: false,
							caseExtglob: 0,
							cmdPos: false,
							wordStart: false,
						});
						index = end - 1;
						continue;
					}
					if (word === "time" && wordBoundary) {
						frame.wordStart = false;
						frame.prefixMod = "time";
						index = end - 1;
						continue;
					}
					if (frame.prefixMod === "time" && (word === "-p" || word === "--") && wordBoundary) {
						frame.wordStart = false;
						index = end - 1;
						continue;
					}
					if (word === "coproc" && wordBoundary) {
						frame.wordStart = false;
						frame.prefixMod = "coproc";
						index = end - 1;
						continue;
					}
					if (frame.prefixMod === "coproc" && wordBoundary && /^[A-Za-z_][A-Za-z0-9_]*$/.test(word)) {
						frame.wordStart = false;
						frame.prefixMod = undefined;
						index = end - 1;
						continue;
					}
					if (word === "function" && wordBoundary) {
						frame.wordStart = false;
						frame.prefixMod = "function";
						index = end - 1;
						continue;
					}
					if (frame.prefixMod === "function" && word !== "") {
						let look = end;
						while (look < line.length && (line[look] === " " || line[look] === "\t")) look++;
						if (line[look] === "(") {
							let close = look + 1;
							while (close < line.length && (line[close] === " " || line[close] === "\t")) close++;
							if (line[close] === ")") {
								frame.wordStart = true;
								frame.prefixMod = undefined;
								index = close;
								continue;
							}
						}
						frame.wordStart = false;
						frame.prefixMod = undefined;
						index = end - 1;
						continue;
					}
					if (
						COMMAND_POSITION_KEYWORDS.has(word) &&
						(end >= line.length || isPosixBlankOrNewline(line, end) || /[;|&(]/.test(next))
					) {
						frame.wordStart = false;
						frame.prefixMod = undefined;
						index = end - 1;
						continue;
					}
					// POSIX function header `f()` / `f ()` keeps the body in command position.
					if (word !== "") {
						let look = end;
						while (look < line.length && (line[look] === " " || line[look] === "\t")) look++;
						if (line[look] === "(") {
							let close = look + 1;
							while (close < line.length && (line[close] === " " || line[close] === "\t")) close++;
							if (line[close] === ")") {
								frame.wordStart = true;
								frame.prefixMod = undefined;
								index = close;
								continue;
							}
						}
					}
				}
				frame.cmdPos = false;
				frame.wordStart = false;
				frame.prefixMod = undefined;
				index = end - 1;
				continue;
			}
		}
		markCaseToken(frame);
		frame.wordStart = false;
		frame.cmdPos = false;
		frame.prefixMod = undefined;
	}
	return failClosed();
}

/**
 * The index just past the `)` that closes the `(` at `open`, counting nesting so
 * `$(dirname $(pwd))` is one word. An unbalanced substitution runs to the end of
 * the line, which is what the shell would report as an error and what the guard
 * should treat as one unresolvable word rather than as a split.
 */
function endOfCommandSubstitution(
	line: string,
	open: number,
	syntax: ShellSyntax,
	heredocs = true,
	cache: ScanCache = createScanCache(line),
): number {
	const end = commandSubstitutionEnd(line, open, syntax, heredocs, cache);
	return end === -1 ? line.length : end;
}

function backtickEnd(line: string, start: number): number {
	for (let i = start; i < line.length; i++) {
		if (line[i] === "\\") i++;
		else if (line[i] === "`") return i;
	}
	return -1;
}

interface CommandWord {
	text: string;
	quotedStart?: true;
	unquotedExpansion?: true;
	hasCommandSubstitution?: true;
	hasEscape?: true;
	literal?: boolean;
}

export interface ShellWord {
	text: string;
	literal: boolean;
}

interface ParsedShellWord extends CommandWord {
	literal: boolean;
}

function splitCommandWords(segment: string, syntax: ShellSyntax = "posix"): ParsedShellWord[] {
	if (syntax === "posix" && !/[$`'"\\]/.test(segment)) {
		const plainWords: ParsedShellWord[] = [];
		let wordStart = -1;
		for (let i = 0; i < segment.length; i += 1) {
			const ch = segment[i]!;
			if (ch === " " || ch === "\t") {
				if (wordStart !== -1) {
					plainWords.push({ text: segment.slice(wordStart, i), literal: false });
					wordStart = -1;
				}
			} else if (wordStart === -1) {
				wordStart = i;
			}
		}
		if (wordStart !== -1) plainWords.push({ text: segment.slice(wordStart), literal: false });
		return plainWords;
	}
	let cache: ScanCache | undefined;
	const getCache = (): ScanCache => {
		cache ??= createScanCache(segment);
		return cache;
	};
	const words: ParsedShellWord[] = [];
	let current = "";
	let literal = false;
	let started = false;
	let quotedStart = false;
	let unquotedExpansion = false;
	let hasCommandSubstitution = false;
	let hasEscape = false;
	let hasLiveExpansion = false;
	let quote: '"' | "'" | undefined;
	const push = (): void => {
		if (started) {
			const word: ParsedShellWord = { text: current, literal };
			if (quotedStart) word.quotedStart = true;
			if (unquotedExpansion) word.unquotedExpansion = true;
			if (hasCommandSubstitution) word.hasCommandSubstitution = true;
			if (hasEscape) word.hasEscape = true;
			words.push(word);
		}
		current = "";
		literal = false;
		started = false;
		quotedStart = false;
		unquotedExpansion = false;
		hasCommandSubstitution = false;
		hasEscape = false;
		hasLiveExpansion = false;
	};
	for (let index = 0; index < segment.length; index += 1) {
		const character = segment[index]!;
		if (isShellEscape(character, quote, syntax) && index + 1 < segment.length) {
			if (!quote) hasEscape = true;
			if (syntax === "posix" && character === "\\" && segment[index + 1] === "\n") {
				index += 1;
				continue;
			}
			if (quote && current.length === 0 && syntax !== "cmd") quotedStart = true;
			current += segment[index + 1]!;
			if (!hasLiveExpansion) literal = true;
			started = true;
			index += 1;
			continue;
		}
		if (quote) {
			if (quote === '"' && syntax !== "cmd" && character === "$") {
				const afterDollar = syntax === "posix" ? skipPosixLineContinuations(segment, index + 1) : index + 1;
				if (segment[afterDollar] === "(") {
					if (current.length === 0) quotedStart = true;
					const stop = endOfCommandSubstitution(segment, afterDollar, syntax, true, getCache());
					literal = false;
					hasLiveExpansion = true;
					hasCommandSubstitution = true;
					current += `$${segment.slice(afterDollar, stop)}`;
					started = true;
					index = stop - 1;
					continue;
				}
				if (syntax === "posix" && segment[afterDollar] === "[") {
					const found = legacyArithmeticEnd(segment, afterDollar, true, undefined, undefined, true, getCache());
					if (found !== -1) {
						if (current.length === 0) quotedStart = true;
						literal = false;
						hasLiveExpansion = true;
						current += `$${segment.slice(afterDollar, found)}`;
						started = true;
						index = found - 1;
						continue;
					}
				}
				if (current.length === 0) quotedStart = true;
				literal = false;
				hasLiveExpansion = true;
				current += "$";
				started = true;
				index = afterDollar - 1;
				continue;
			}
			if (quote === '"' && syntax === "posix" && character === "`") {
				if (current.length === 0) quotedStart = true;
				const end = backtickEnd(segment, index + 1);
				const stop = end === -1 ? segment.length : end + 1;
				literal = false;
				hasLiveExpansion = true;
				hasCommandSubstitution = true;
				current += segment.slice(index, stop);
				started = true;
				index = stop - 1;
				continue;
			}
			if (character === quote) {
				quote = undefined;
				continue;
			}
			if (current.length === 0 && syntax !== "cmd") quotedStart = true;
			if (quote === '"' && syntax !== "cmd" && character === "`") {
				literal = false;
				hasLiveExpansion = true;
			}
			current += character;
			started = true;
			continue;
		}
		if (character === "$") {
			const afterDollar = syntax === "posix" ? skipPosixLineContinuations(segment, index + 1) : index + 1;
			const nextChar = segment[afterDollar];
			if (syntax === "posix" && nextChar === "$") {
				current += "$$";
				literal = false;
				hasLiveExpansion = true;
				started = true;
				index = afterDollar;
				continue;
			}
			if (syntax === "posix" && nextChar === "'") {
				const decoded = decodeAnsiCQuote(segment, afterDollar + 1);
				if (decoded) {
					if (current.length === 0 && decoded.value.length > 0) quotedStart = true;
					current += decoded.value;
					if (!hasLiveExpansion) literal = true;
					started = true;
					index = decoded.end - 1;
					continue;
				}
			}
			if (syntax === "posix" && nextChar === '"') {
				quote = '"';
				started = true;
				index = afterDollar;
				continue;
			}
			if (nextChar === "(") {
				const stop = endOfCommandSubstitution(segment, afterDollar, syntax, true, getCache());
				literal = false;
				hasLiveExpansion = true;
				hasCommandSubstitution = true;
				if (syntax === "posix") unquotedExpansion = true;
				current += `$${segment.slice(afterDollar, stop)}`;
				started = true;
				index = stop - 1;
				continue;
			}
			if (syntax === "posix" && nextChar === "[") {
				const found = legacyArithmeticEnd(segment, afterDollar, false, undefined, undefined, true, getCache());
				if (found !== -1) {
					literal = false;
					hasLiveExpansion = true;
					unquotedExpansion = true;
					current += `$${segment.slice(afterDollar, found)}`;
					started = true;
					index = found - 1;
					continue;
				}
			}
			if (syntax === "posix" && /[A-Za-z_{]/.test(nextChar ?? "")) {
				literal = false;
				hasLiveExpansion = true;
				unquotedExpansion = true;
				current += "$";
				started = true;
				index = afterDollar - 1;
				continue;
			}
		}
		// A command substitution is one word even when it contains spaces, so
		// `$(cat a b)` does not arrive as two targets, neither of which looks
		// like a substitution on its own.
		if (syntax === "posix" && character === "`") {
			const end = backtickEnd(segment, index + 1);
			const stop = end === -1 ? segment.length : end + 1;
			literal = false;
			hasLiveExpansion = true;
			hasCommandSubstitution = true;
			unquotedExpansion = true;
			current += segment.slice(index, stop);
			started = true;
			index = stop - 1;
			continue;
		}
		if (character === '"' || (syntax !== "cmd" && character === "'")) {
			quote = character;
			if (character === "'" && !hasLiveExpansion) literal = true;
			started = true;
			continue;
		}
		if (character === " " || character === "\t") {
			push();
			continue;
		}
		current += character;
		started = true;
	}
	push();
	return words;
}

/**
 * Split one segment into words the way a shell would, keeping enough of the
 * quoting to know which expansions survive.
 *
 * A single-quoted run is returned with its `$` intact but marked as literal, so
 * `rm -rf '$HOME'` is a request to delete a directory actually named `$HOME`
 * and is not confused with the expansion.
 */
export function splitWords(segment: string, syntax: ShellSyntax = "posix"): ShellWord[] {
	if (syntax === "posix" && !/[$`'"\\]/.test(segment)) {
		return splitCommandWords(segment, syntax);
	}
	return splitCommandWords(segment, syntax).map(({ text, literal }) => ({ text, literal }));
}

/** Matches `$NAME`, `${NAME}` and `$(…)` / backtick command substitution. */
const EXPANSION = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)|\$\(|`/;

/**
 * A variable value the guard is willing to substitute textually.
 *
 * Expansion here is plain string substitution into ONE word. The shell does
 * more than that: it word-splits and glob-expands an unquoted result. So a
 * value the guard pastes in is only faithful when neither of those can fire,
 * and a value that could fire either is refused and the word stays unknown.
 *
 * The three shapes this rejects were each a proven fail-open:
 *
 *     SPLITVAR="/ /tmp/x"   shell: rm -rf / /tmp/x   guard saw one odd path
 *     GLOBVAR="/*"          shell: every top-level entry
 *     WEIRD='$OTHER'        a second round of expansion the guard does not model
 *
 * Rejecting is close to free: a word left unknown is judged by what it can
 * become (see judgeDeleteTarget), so a refused value costs one prompt only when
 * some reading of that word is dangerous, and accepting a value the shell would
 * split or glob costs the incident this module is named after.
 */
function isQuietlySubstitutable(value: string): boolean {
	return !/[\s*?[\]{}$`~\\]/.test(value);
}

/**
 * Variables the SHELL maintains, whose value at the moment the command runs is
 * not the value this process holds.
 *
 * `cd / && rm -rf $PWD` is the case that matters and it is not exotic: `cd`
 * rewrites `PWD` inside the very command being judged, so the guard read
 * `/tmp`, judged it harmless, and the shell deleted the root. `pushd` does the
 * same, and so does any earlier segment of the same line. There is no reading
 * of the process environment that can be right here, because the value does not
 * exist yet when the judgement is made.
 *
 * Refusing them costs a prompt on a delete that names `$PWD`, which is a thing
 * worth being asked about anyway: it is the one variable whose whole purpose is
 * to change under you.
 */
export const SHELL_MAINTAINED_VARIABLES: ReadonlySet<string> = new Set([
	"PWD",
	"OLDPWD",
	"IFS",
	"RANDOM",
	"SECONDS",
	"LINENO",
	"SHLVL",
	"BASH_SUBSHELL",
	"REPLY",
]);

function isAsciiIdentStart(code: number): boolean {
	return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function isAsciiIdentContinue(code: number): boolean {
	return isAsciiIdentStart(code) || (code >= 48 && code <= 57);
}

/**
 * Any `${…}` form carrying an OPERATOR, which this module does not model.
 *
 * `${VAR:-/}`, `${VAR%%/*}`, `${VAR#x}`, `${VAR/a/b}`, `${!VAR}`, `${#VAR}`.
 * The plain-name regex below matches none of them, so before this they fell
 * through as `unknown: false` with their literal text, which does not start
 * with `/`, and `judgeDeleteTarget` waved them past: `rm -rf ${VAR:-/}` with
 * VAR unset runs `rm -rf /`. Treated as unknown, which is what every other
 * expansion the guard cannot resolve is.
 *
 * Implemented as a single linear pass instead of a backtracking regex so inputs
 * with many unclosed `${...` sequences and no closing `}` stay O(n).
 */
function hasOperatorExpansion(text: string): boolean {
	let pos = text.indexOf("${");
	if (pos === -1) return false;
	let noMoreClosingBraces = false;
	while (pos !== -1) {
		const start = pos + 2;
		if (start >= text.length) return false;
		if (!isAsciiIdentStart(text.charCodeAt(start))) return true;
		if (noMoreClosingBraces) {
			pos = text.indexOf("${", start);
			continue;
		}
		const close = text.indexOf("}", start);
		if (close === -1) {
			noMoreClosingBraces = true;
			pos = text.indexOf("${", start);
			continue;
		}
		for (let i = start + 1; i < close; i += 1) {
			if (!isAsciiIdentContinue(text.charCodeAt(i))) return true;
		}
		pos = text.indexOf("${", close + 1);
	}
	return false;
}

/**
 * Expand the parts of a word whose value is knowable, and say so when a part is
 * not.
 *
 * A leading `~`, `$HOME`, and any variable set in `env` whose value is quiet
 * enough to paste (see {@link isQuietlySubstitutable}) are resolved. Everything
 * else stays unknown, and a delete target left unknown is judged by every
 * dangerous value it could hold (see judgeDeleteTarget).
 *
 * WHY READING THE ENVIRONMENT IS NOT GUESSING. The command runs in a shell
 * spawned from this process, so `$TMPDIR` in the command text and `TMPDIR` in
 * the environment that shell inherits are the same lookup with the same answer.
 * Only `HOME` was resolved before, so every other variable was unknown and, under
 * the blanket rule of the time, therefore critical, and that made ordinary
 * commands prompt in a mode whose whole promise is that it does not:
 * `rm -rf $TMPDIR/scratch` and
 * `rm -rf ${CARGO_TARGET_DIR}/debug` both blocked. A guard that cries wolf on
 * `$TMPDIR` gets switched off before it ever sees a real one.
 *
 * `env` MUST be the environment the command will actually run with, not
 * `process.env`. The bash tool takes an `env` argument that is spread over the
 * inherited environment for the child, so judging against `process.env` let the
 * caller hand the guard one value and the shell another:
 * `bash({command:"rm -rf $LANG", env:{LANG:"/"}})` was allowed and ran
 * `rm -rf /`. Inline `VAR=value` assignments in the command text are the same
 * hole by a different route (`PWD=/ rm -rf $PWD`) and are applied by the caller
 * before this runs.
 *
 * A variable that is UNSET stays unknown, which is the case the fail-closed
 * rule was written for: `rm -rf "$dir"/*` where the script assigns `dir` itself
 * has no safe reading, because an empty `dir` starts the delete at the root. A
 * variable set to the EMPTY string expands to empty, the same substitution the
 * shell performs, and the collapsed word — `/*` in that example — reaches the
 * protected-root judgement as the path it now is.
 *
 * Command substitution (`$(…)`, backticks) stays unknown. Its value cannot be
 * had without running it, and running it is what the guard exists to precede.
 */
export function expandWord(
	word: { text: string; literal: boolean },
	home: string,
	env: NodeJS.ProcessEnv = process.env,
): ExpandedWord {
	if (!word.text.includes("$") && !word.text.includes("`") && !word.text.startsWith("~")) {
		return { text: word.text, unknown: false, emptied: false };
	}
	let text = word.text;

	const namesHome = !word.literal && (text === "~" || text.startsWith("~/") || /\$\{HOME\}|\$HOME\b/.test(text));

	// AN UNRESOLVABLE HOME MAKES THE WORD UNKNOWN, NOT EMPTY. Substituting an
	// empty string here would turn `rm -rf ~` into `rm -rf ` and the guard would
	// wave through the single most dangerous command it exists to catch, quietly
	// and while appearing to work. If we cannot say where home is, we cannot say
	// this command is safe.
	if (namesHome && home === "") {
		return { text, unknown: true, emptied: true };
	}

	if (!word.literal && (text === "~" || text.startsWith("~/"))) {
		text = home + text.slice(1);
	}

	if (!word.literal) {
		// An operator form is unmodelled, and unmodelled is unknown. Checked
		// before any substitution so a `${VAR:-/}` cannot be partly rewritten.
		// `unmodelled` because the form carries its own value: `${VAR:-/}` with
		// VAR unset IS `/`, which the text says outright.
		if (hasOperatorExpansion(text)) return { text, unknown: true, emptied: false, unmodelled: true };

		text = text.replace(/\$\{HOME\}|\$HOME\b/g, home);
		let emptiedByEnv = false;
		// Set when a name was left standing even though its value is knowable, or
		// is maintained by the shell and therefore certainly exists. See
		// `ExpandedWord.unmodelled`.
		let unmodelled = false;
		const substitute = (name: string, whole: string): string => {
			// A shell-maintained variable is never substituted: its value at the
			// moment the command runs is not the one this process holds, and
			// leaving the literal `$NAME` makes the word unknown, which is correct.
			// It always names a real directory, so it is evidence, not an absence.
			if (SHELL_MAINTAINED_VARIABLES.has(name)) {
				unmodelled = true;
				return whole;
			}
			const value = env[name];
			// Nothing set it, so the shell will expand it to nothing. That is the
			// one case where a dangerous reading is an assumption, and the only one
			// that leaves `unmodelled` false.
			if (value === undefined) return whole;
			// A value that would word-split or glob is left as the literal `$NAME`,
			// which the unknown test below then catches. The value was READ, so
			// whatever it does next, this scan is not guessing that it exists.
			if (!isQuietlySubstitutable(value)) {
				unmodelled = true;
				return whole;
			}
			if (value === "") emptiedByEnv = true;
			return value;
		};
		text = text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (whole, name: string) => substitute(name, whole));
		text = text.replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (whole, name: string) => substitute(name, whole));
		if (emptiedByEnv && !EXPANSION.test(text)) {
			// The shell would produce this exact word. An empty expansion inside a
			// path is the `rm -rf "$EMPTY"/*` shape, so hand the collapsed text to
			// the protected-root judgement rather than calling it resolved-and-safe.
			return { text, unknown: false, emptied: text === "" || text.startsWith("/") };
		}
		// A `~user` names another account's home directory: a real directory this
		// process cannot locate, which is evidence rather than an absence of it.
		if (/^~[^/]/.test(text)) unmodelled = true;
		if (unmodelled && (EXPANSION.test(text) || /^~[^/]/.test(text))) {
			return { text, unknown: true, emptied: false, unmodelled: true };
		}
	}

	// A `~user` form, a command substitution, or any variable we did not
	// resolve above leaves the word unknown.
	const unknown = word.literal ? false : EXPANSION.test(text) || /^~[^/]/.test(text);
	return { text, unknown, emptied: false };
}

/**
 * Where `~` and `$HOME` will actually expand to when this command runs.
 *
 * `process.env.HOME` comes FIRST, and the order matters. The command runs in a
 * shell that inherits this process's environment, so the shell's `$HOME` is the
 * environment variable, not the passwd entry. `os.homedir()` reads the passwd
 * entry and, in Bun, is resolved once at process start: assigning
 * `process.env.HOME` does not move it. Judging `rm -rf ~` against a different
 * directory than the one the shell will delete is the whole failure this guard
 * exists to prevent, so the guard asks the same question the shell will.
 *
 * A relative or empty answer is treated as no answer, which makes every
 * tilde and `$HOME` word unresolvable and therefore refused. That is the loud
 * direction: the alternative is a guard that silently stops protecting the home
 * directory on a host where the variable is unset.
 */
export function resolveGuardHome(env: NodeJS.ProcessEnv = process.env): string {
	const candidates = [env.HOME, env.USERPROFILE, safeHomedir()];
	for (const candidate of candidates) {
		if (typeof candidate === "string" && candidate.startsWith("/")) return candidate;
	}
	return "";
}

function safeHomedir(): string {
	try {
		return os.homedir();
	} catch {
		return "";
	}
}

/**
 * Reduce a path to the form the protected-root comparison expects: no repeated
 * separators, no `.` components, `..` resolved lexically, and no trailing
 * separator except on the root itself.
 *
 * Resolving `..` lexically rather than on disk is the correct choice for a
 * guard: `rm -rf ./a/../../..` must be judged before anything runs, and the
 * shell will do exactly this lexical walk when it hands the path to `rm`.
 */
export function normalizeAbsolutePath(path: string): string {
	const parts: string[] = [];
	for (const part of path.split("/")) {
		if (part === "" || part === ".") continue;
		if (part === "..") {
			parts.pop();
			continue;
		}
		parts.push(part);
	}
	return `/${parts.join("/")}`;
}

/** True when `candidate` is `ancestor` or lies beneath it. */
function isAtOrUnder(candidate: string, ancestor: string): boolean {
	if (ancestor === "/") return true;
	return candidate === ancestor || candidate.startsWith(`${ancestor}/`);
}

/** Glob and brace characters, which make a component name a SET of entries. */
const GLOB_METACHARACTERS = /[*?[\]{}]/;

/**
 * The deepest ancestor of `normalized` whose every component is literal.
 *
 * `rm -rf /var/*` empties `/var`, which is `/var` destroyed in every sense that
 * matters, and judged as the TEXT `/var/*` it matched nothing: `/var/*` equals
 * no protected root, is not an ancestor of the home directory, and sits under
 * none of the protected directories. So `rm -rf /*`, `rm -rf ~/*` and
 * `rm -rf ~/.config/*` were all allowed while every glob-free spelling of the
 * same destruction was refused. A component holding a glob is dropped together
 * with everything below it and the directory the glob READS is judged instead,
 * which is also what makes the empty-expansion shape (`rm -rf "$dir"/*`, the
 * July 2026 incident) resolve to the root rather than to the harmless-looking
 * path `/*`.
 */
function pathBeforeFirstGlob(normalized: string): string {
	const parts = normalized.slice(1).split("/");
	const literal: string[] = [];
	for (const part of parts) {
		if (GLOB_METACHARACTERS.test(part)) break;
		literal.push(part);
	}
	return literal.length === parts.length ? normalized : `/${literal.join("/")}`;
}

/** Said when a word holds an expansion there is no way to instantiate at all. */
const UNNAMEABLE_EXPANSION =
	"an expansion whose value is not knowable from the command text, in a form with no reading this scan can even name";

/**
 * Judge one expanded target of a recursive delete.
 *
 * Returns the verdict, or `undefined` when it is fine.
 *
 * AN UNSETTLED EXPANSION IS JUDGED BY WHAT IT CAN BECOME, NOT BY THE FACT THAT
 * IT IS ONE. This used to refuse every target holding an expansion the scan
 * could not settle, on the reading that an empty variable starts the delete at
 * the root. That reading is right about `rm -rf "$dir"` and `rm -rf "$dir"/*`
 * and wrong about `rm -rf "$dir/facet"`, whose empty reading is `/facet` — an
 * ordinary top-level path that the identical literal spelling `rm -rf /facet`
 * has always been allowed to delete. Refusing it anyway put the most ordinary
 * shape an agent writes on the `critical` floor, which is the one thing `/yolo`
 * cannot lift, and a floor that fires on `rm -rf "$DST/facet"` is a floor an
 * operator switches off before it ever sees a real `rm -rf /`.
 *
 * So the expansion is INSTANTIATED with the values that make a path dangerous —
 * empty, the root, and the home directory — and each concrete result is judged
 * by the same classifier a literal path goes through. Every incident shape
 * survives it: `$dir` alone reads as `/`, `$dir/*` reads as `/` through the
 * glob rule above, `$dir/lib` reads as `/lib`, and `$D/.ssh` reads as the
 * credentials directory. What SEVERITY each of those readings earns is
 * judgeUnsettledDeleteTarget's business.
 *
 * WHAT IT DOES NOT CATCH, deliberately: a value that CLIMBS. `rm -rf /var/log/$X`
 * with `X=../../..` is the root, and no finite set of readings finds that,
 * because a variable can climb from any depth. Covering it means refusing every
 * unknown suffix under every absolute prefix — `rm -rf ./dist/$TARGET` included
 * — which is the blanket rule this replaced, so the residual is accepted and
 * named here rather than paid for in prompts on ordinary work.
 *
 * A RELATIVE path is resolved against `cwd` and then judged like any other.
 * This used to return `undefined` for anything not starting with `/`, on the
 * reasoning that the published incidents all involved absolute paths and that
 * refusing relative paths would refuse the ordinary work the agent exists to
 * do. The second half is right and the first half does not follow:
 * `rm -rf ../../../../../..` reaches the root from any depth of six or less,
 * and it was allowed. Resolving instead of refusing keeps every ordinary
 * relative delete working — `rm -rf ../build` in a monorepo lands on a sibling
 * directory, which is not protected and still runs unasked — while a relative
 * path that climbs out to `/` or to the home directory is refused for exactly
 * the reason its absolute spelling would be.
 *
 * Without a `cwd` the old behaviour stands: a relative path cannot be resolved,
 * so it cannot be judged, and refusing every one of them blind would be the
 * noise the original reasoning was avoiding.
 */
export function judgeDeleteTarget(
	target: ExpandedWord,
	home: string,
	extra: readonly string[] = [],
	cwd = "",
): DeleteVerdict | undefined {
	if (target.unknown) {
		// An unresolvable HOME is the one shape with no reading to instantiate:
		// the word names a directory that certainly exists and this process
		// cannot say which one, so there is nothing to judge and it fails closed.
		if (target.emptied) {
			return {
				reason:
					"a path relative to a home directory this process cannot locate, so there is no way to tell what it names",
				severity: "destroys",
			};
		}
		return judgeUnsettledDeleteTarget(target.text, home, extra, cwd, target.unmodelled === true);
	}
	// `rm -rf ""` deletes nothing, which is what an expansion resolved to the
	// empty string leaves behind. Judged before the relative branch, which would
	// otherwise resolve it against `cwd` and refuse the working directory itself.
	if (target.text === "") return undefined;
	if (!target.text.startsWith("/")) {
		if (cwd === "" || !cwd.startsWith("/")) return undefined;
		return judgeDeleteTarget({ text: `${cwd}/${target.text}`, unknown: false, emptied: false }, home, extra);
	}

	const normalized = pathBeforeFirstGlob(normalizeAbsolutePath(target.text));
	const normalizedHome = home === "" ? "" : normalizeAbsolutePath(home);

	// Most specific reason first, because the reason is what an operator reads
	// in the prompt. `/` is a system root AND an ancestor of the home directory,
	// and "an ancestor of the home directory (/)" is a strange way to describe
	// deleting the entire filesystem.
	for (const root of PROTECTED_ROOTS) {
		if (normalized === root) return { reason: `a protected system directory (${root})`, severity: "destroys" };
	}
	if (normalizedHome !== "" && isAtOrUnder(normalizedHome, normalized)) {
		return {
			reason:
				normalized === normalizedHome
					? "the home directory itself"
					: `an ancestor of the home directory (${normalized})`,
			severity: "destroys",
		};
	}
	if (normalizedHome !== "") {
		for (const secret of SECRET_HOME_DIRECTORIES) {
			const directory = `${normalizedHome}/${secret}`;
			// Both directions: deleting the directory, deleting anything that
			// contains it, and deleting a single file inside it.
			if (isAtOrUnder(directory, normalized) || isAtOrUnder(normalized, directory)) {
				return { reason: `a directory holding credentials (${directory})`, severity: "destroys" };
			}
		}
		for (const child of PROTECTED_HOME_DIRECTORIES) {
			const directory = `${normalizedHome}/${child}`;
			if (isAtOrUnder(directory, normalized)) {
				return { reason: `a protected directory (${directory})`, severity: "destroys" };
			}
		}
	}
	// The operator's own additions, judged last so a built-in reason is never
	// replaced by a vaguer one. These can only ADD: nothing above consults
	// config, so a setting cannot shrink the floor.
	for (const configured of extra) {
		const directory = expandExtraPath(configured, normalizedHome);
		if (directory === undefined) continue;
		if (isAtOrUnder(directory, normalized) || isAtOrUnder(normalized, directory)) {
			return { reason: `a path protected by tools.protectedPaths (${directory})`, severity: "destroys" };
		}
	}
	return undefined;
}

/**
 * Judge a target holding an expansion this scan could not settle, by judging
 * every concrete path it can become.
 *
 * THE READINGS ARE THE THREE VALUES THAT MAKE A PATH DANGEROUS. Empty is the
 * incident shape and the reason this module exists. The root is the value a
 * variable holds when a script computed one and got `/`. The home directory is
 * the value that turns a benign-looking suffix into somebody's credentials, so
 * `rm -rf "$D/.ssh"` is refused for the same reason `rm -rf ~/.ssh` is.
 *
 * WHICH READINGS ARE KNOWN, AND WHICH ARE ASSUMED. All three used to be
 * `critical`, the one floor `/yolo` cannot lift, and that made the most ordinary
 * shape an agent writes stop the session: `rm -rf "$BUILD_DIR"` was refused
 * because a variable nobody set MIGHT hold `/`. The floor was doing the
 * opposite of its job — an operator who meets it on `rm -rf "$CARGO_TARGET_DIR"`
 * switches the guard off, and then nothing is left for the real `rm -rf /`.
 *
 * So a reading earns `destroys` only when it needs no assumption about the
 * value:
 *
 * - EMPTY is what an unset or misspelled variable already IS, so a word that is
 *   catastrophic when empty is catastrophic in its default state. This is the
 *   published incident (`rm -rf "$dir"/*`, July 2026, `dir` expanded to
 *   nothing) and it stays on the floor.
 * - THE ROOT and THE HOME DIRECTORY are assumptions about content. They keep
 *   `destroys` in two cases and drop to `dangerous` otherwise. They keep it when
 *   the WORD ITSELF spells a protected path component — `rm -rf "$D/.ssh"` names
 *   `.ssh` whatever `D` turns out to be — and when the word is `unmodelled`,
 *   meaning a value EXISTS and this scan refused to paste it. They drop to
 *   `dangerous` only for the remaining case: nothing set the name and the whole
 *   path came from it, as in a bare `rm -rf "$D"`. That still prompts at every
 *   rung below yolo; yolo, whose whole promise is that it does not ask, no
 *   longer asks.
 *
 * TWO WORDS CAN BOTH BE "UNKNOWN" AND CARRY OPPOSITE EVIDENCE, and collapsing
 * them is a fail-open hole. `rm -rf $V` with `V="/*"` reads a value, sees it
 * would glob, and declines to paste it; the shell then expands it to every
 * top-level entry. `${NOPE:-/}` carries `/` in the text. `cd / && rm -rf $PWD`
 * names a variable the shell maintains and which is `/` by the time it runs.
 * None of those is an absence of information, so none of them is speculative,
 * and all three stay on the floor — each was measured deleting the root with no
 * prompt at any rung before the guard read the environment at all.
 *
 * A word that cannot be instantiated at all — `${D}-$$` and other forms with no
 * name to substitute — has no reading to judge and stays refused on the floor.
 * (A bare `$$` or `$1` never reaches here: neither matches an expansion this
 * module recognizes, so the word is settled and judged as the literal text it
 * is.)
 *
 * The most severe verdict across the readings wins, not the first one found, so
 * reordering the table cannot hide a `destroys` behind a `dangerous`.
 */
function judgeUnsettledDeleteTarget(
	text: string,
	home: string,
	extra: readonly string[],
	cwd: string,
	/**
	 * True when a value EXISTS and this scan refused to model it, as opposed to
	 * nothing having set the name. See `ExpandedWord.unmodelled`: the readings
	 * stop being assumptions, so they all keep the floor.
	 */
	unmodelled: boolean,
): DeleteVerdict | undefined {
	// Whether the word contributes any path component of its own. Emptying every
	// expansion leaves exactly the literal text, so `"$D/.ssh"` leaves `/.ssh`
	// and a bare `"$D"` leaves nothing. This is what separates a verdict about
	// text the operator wrote from a verdict about a value nobody knows.
	const literalOnly = instantiateExpansions(text, "");
	const spellsOwnComponent = literalOnly !== undefined && normalizeAbsolutePath(literalOnly).replace(/^\//, "") !== "";
	const assumed: BashRiskSeverity = unmodelled || spellsOwnComponent ? "destroys" : "dangerous";

	const readings: readonly { value: string; label: string; severity: BashRiskSeverity }[] = [
		{ value: "", label: "empty", severity: "destroys" },
		{ value: "/", label: "the root", severity: assumed },
		...(home === "" ? [] : [{ value: home, label: "the home directory", severity: assumed }]),
	];

	let worst: DeleteVerdict | undefined;
	for (const reading of readings) {
		const instantiated = instantiateExpansions(text, reading.value);
		if (instantiated === undefined) return { reason: UNNAMEABLE_EXPANSION, severity: "destroys" };
		const verdict = judgeDeleteTarget({ text: instantiated, unknown: false, emptied: false }, home, extra, cwd);
		if (verdict === undefined) continue;
		const candidate: DeleteVerdict = {
			reason: `${verdict.reason} when the expansion this command line does not settle is ${reading.label}`,
			severity: reading.severity,
		};
		if (candidate.severity === "destroys") return candidate;
		worst ??= candidate;
	}
	return worst;
}

/**
 * Replace every expansion left in `text` with `value`, or `undefined` when one
 * of them is a form with no name to replace.
 *
 * The whole word is instantiated with ONE value rather than every combination
 * of values across several expansions: for the readings that matter the uniform
 * substitution is already the worst one, because emptying every expansion
 * removes the most path and rooting every expansion is `/` whatever follows.
 *
 * An unbalanced substitution runs to the end of the word, exactly as
 * [`endOfCommandSubstitution`] treats it, so `rm -rf $(cat missing` is still
 * one unresolvable word and still reads as the root.
 */
function instantiateExpansions(text: string, value: string): string | undefined {
	let result = "";
	let index = 0;
	// A leading `~user` names another account's home directory, which this scan
	// cannot locate. `~` and `~/…` never reach here: they were substituted when
	// home resolved and made the word `emptied` when it did not.
	if (text.startsWith("~")) {
		const cut = text.indexOf("/");
		result += value;
		index = cut === -1 ? text.length : cut;
	}
	while (index < text.length) {
		const character = text[index] as string;
		if (character === "`") {
			const end = text.indexOf("`", index + 1);
			result += value;
			index = end === -1 ? text.length : end + 1;
			continue;
		}
		if (character === "$" && text[index + 1] === "(") {
			result += value;
			index = endOfCommandSubstitution(text, index + 1, "posix");
			continue;
		}
		if (character === "$" && text[index + 1] === "{") {
			const end = text.indexOf("}", index + 2);
			result += value;
			index = end === -1 ? text.length : end + 1;
			continue;
		}
		if (character === "$") {
			const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(index + 1));
			if (name === null) return undefined;
			result += value;
			index += 1 + (name[0] as string).length;
			continue;
		}
		result += character;
		index += 1;
	}
	return result;
}

/**
 * Resolve one `tools.protectedPaths` entry to an absolute path, or `undefined`
 * when it does not name one.
 *
 * A leading `~` is expanded because that is how an operator writes a path in a
 * config file. An entry that is neither absolute nor home-relative is IGNORED
 * rather than guessed at: a relative entry would have to be resolved against
 * some working directory, and silently picking one would protect a different
 * place than the operator wrote down.
 */
function expandExtraPath(entry: string, normalizedHome: string): string | undefined {
	const trimmed = entry.trim();
	if (trimmed === "") return undefined;
	if (trimmed === "~" || trimmed.startsWith("~/")) {
		if (normalizedHome === "") return undefined;
		return normalizeAbsolutePath(normalizedHome + trimmed.slice(1));
	}
	if (!trimmed.startsWith("/")) return undefined;
	return normalizeAbsolutePath(trimmed);
}

/** True when this argv is a delete that walks into directories. */
function isRecursiveDelete(argv: ExpandedWord[]): boolean {
	const command = basename(argv[0]?.text ?? "");
	if (command === "find") {
		// `-exec` on its own is not destructive: `find ~ -exec ls {} \;` is a
		// listing, and refusing it would prompt on ordinary search work. What
		// makes an `-exec` dangerous is the command it runs, so read that.
		return argv.some((word, index) => {
			if (word.text === "-delete") return true;
			if (word.text !== "-exec" && word.text !== "-execdir") return false;
			const run = argv[index + 1];
			return run !== undefined && RECURSIVE_DELETE_COMMANDS.has(basename(run.text));
		});
	}
	if (RECURSIVE_DELETE_COMMANDS.has(command)) {
		if (command !== "rm") return true;
		return argv.slice(1).some(word => isShortFlagWith(word, ["r", "R"]) || word.text === "--recursive");
	}
	if (RECURSIVE_REWRITE_COMMANDS.has(command)) {
		return argv.slice(1).some(word => isShortFlagWith(word, ["R"]) || word.text === "--recursive");
	}
	return false;
}

/** True when the word is a short-flag cluster containing one of `letters`. */
function isShortFlagWith(word: ExpandedWord, letters: string[]): boolean {
	if (!word.text.startsWith("-") || word.text.startsWith("--")) return false;
	return letters.some(letter => word.text.slice(1).includes(letter));
}

/** The last path component, so `/bin/rm` is judged as `rm`. */
function basename(path: string): string {
	const cut = path.lastIndexOf("/");
	return cut === -1 ? path : path.slice(cut + 1);
}

/** True when the word is a flag rather than a target. */
function isFlag(word: ExpandedWord): boolean {
	return word.text.startsWith("-") && word.text !== "-" && word.text !== "--";
}

/**
 * Container runtimes whose `run` subcommand starts a fresh container.
 *
 * `exec` is deliberately absent, and so is `compose run`: both enter or start a
 * container whose mounts and privileges were decided somewhere this scan cannot
 * read (a running container, a compose file), so there is nothing here to
 * vouch for.
 */
export const CONTAINER_RUNTIMES: ReadonlySet<string> = new Set(["docker", "podman", "nerdctl"]);

/**
 * The `docker run` flags that leave this host out of reach, and how many words
 * each one takes.
 *
 * A WHITELIST, NOT A BLOCKLIST. The flags that matter are the ones that hand a
 * container part of the host (`-v`, `--volume`, `--volumes-from`, `--mount`,
 * `--privileged`, `--device`, `--cap-add`, `--security-opt`, `--pid host`,
 * `--ipc host`, `--userns host`, `--cgroupns host`), and a blocklist of those
 * would exempt whichever escape nobody wrote down. Here a flag that is missing
 * costs one approval prompt, which is the direction this module is allowed to
 * be wrong in.
 */
export const CONTAINER_RUN_FLAGS: ReadonlyMap<string, "boolean" | "value"> = new Map<string, "boolean" | "value">([
	["--rm", "boolean"],
	["--detach", "boolean"],
	["--interactive", "boolean"],
	["--tty", "boolean"],
	["--init", "boolean"],
	["--read-only", "boolean"],
	["--no-healthcheck", "boolean"],
	["--publish-all", "boolean"],
	["--quiet", "boolean"],
	["--attach", "value"],
	["--add-host", "value"],
	["--cpus", "value"],
	["--cpu-shares", "value"],
	["--cpuset-cpus", "value"],
	["--dns", "value"],
	["--dns-option", "value"],
	["--dns-search", "value"],
	["--entrypoint", "value"],
	["--env", "value"],
	["--env-file", "value"],
	["--expose", "value"],
	["--health-cmd", "value"],
	["--health-interval", "value"],
	["--health-retries", "value"],
	["--health-start-period", "value"],
	["--health-timeout", "value"],
	["--hostname", "value"],
	["--label", "value"],
	["--label-file", "value"],
	["--memory", "value"],
	["--memory-swap", "value"],
	["--name", "value"],
	["--pids-limit", "value"],
	["--platform", "value"],
	["--publish", "value"],
	["--pull", "value"],
	["--restart", "value"],
	["--shm-size", "value"],
	["--stop-signal", "value"],
	["--stop-timeout", "value"],
	["--tmpfs", "value"],
	["--ulimit", "value"],
	["--user", "value"],
	["--workdir", "value"],
]);

/**
 * Short-flag letters that take no value and grant the container nothing.
 *
 * Exported with the two tables above for the same reason
 * [`INTERPRETED_SCRIPT_COMMANDS`] is: a member added to any of them widens an
 * exemption on the critical floor, and the suite reads them at run time so a
 * new member cannot land with nobody having judged it.
 */
export const CONTAINER_BOOLEAN_LETTERS: ReadonlySet<string> = new Set(["i", "t", "d", "q", "P"]);

/** Short-flag letters that take the next word: `-e`, `-p`, `-u`, `-w`, `-m`, `-h`, `-l`. */
export const CONTAINER_VALUE_LETTERS: ReadonlySet<string> = new Set(["e", "p", "u", "w", "m", "h", "l"]);

/**
 * True when a `--network` value puts the container back on a stack it did not
 * get on its own. `host` is this machine's stack; `container:NAME` is another
 * container's, decided somewhere this scan cannot read.
 */
function joinsForeignNetwork(value: string): boolean {
	return value === "host" || value.startsWith("container:");
}

/**
 * True when these words are a container run that cannot reach this host.
 *
 * WHY THIS EXEMPTION EXISTS. The critical floor is the one thing `/yolo` cannot
 * lift, and it exists to protect THIS machine. Judged as text, every ordinary
 * install test in a throwaway container hits it: the operator's
 * `docker run --rm fedora:latest sh -c 'curl -fsSL … | sh && …'` matched the
 * remote-fetch-then-execute pattern and prompted, and the scan below it reads
 * the container's own script against the host's protected roots, so
 * `docker run --rm alpine rm -rf /` was critical for a root that is the image's
 * and lives for the length of the command. Neither can touch this host, so
 * neither is a host risk, and a floor that fires on them is the floor an
 * operator turns off.
 *
 * IT STILL FAILS CLOSED. The exemption holds only while every word from the
 * runtime through the image resolves and every flag is in
 * [`CONTAINER_RUN_FLAGS`]. A volume, a mount, a device, a capability, a
 * relaxed security profile, a host namespace, an unreadable expansion standing
 * where a flag goes, `docker exec`, and `docker compose run` all fall through
 * to the ordinary judgement. Words AFTER the image are the container's own
 * command and are not read: that is the whole point.
 */
export function isHostIsolatedContainerRun(words: readonly ExpandedWord[]): boolean {
	let index = 0;
	// Step over the same wrapper words and inline assignments the segment scan
	// steps over, plus a flag belonging to one of them, so `sudo docker run …`
	// and `sudo -E docker run …` both read as a container run.
	while (index < words.length) {
		const text = words[index]!.text;
		if (!isPrefixCommand(text) && !(index > 0 && text.startsWith("-"))) break;
		index += 1;
	}
	const runtime = words[index];
	if (runtime === undefined || runtime.unknown || !CONTAINER_RUNTIMES.has(basename(runtime.text))) return false;
	index += 1;
	// `docker container run` is the long spelling of `docker run`. Anything else
	// standing here (`exec`, `compose`, `build`, or the value of a global flag
	// this scan does not read) is not a fresh container.
	if (words[index]?.text === "container") index += 1;
	if (words[index]?.text !== "run") return false;
	index += 1;
	while (index < words.length) {
		const word = words[index]!;
		// An expansion standing in flag position could be any flag at all,
		// including `-v /:/host`.
		if (word.unknown) return false;
		const text = word.text;
		if (!text.startsWith("-") || text === "-" || text === "--") break;
		index += 1;
		if (text.startsWith("--")) {
			const equals = text.indexOf("=");
			const name = equals === -1 ? text : text.slice(0, equals);
			const inlineValue = equals === -1 ? undefined : text.slice(equals + 1);
			if (name === "--network" || name === "--net") {
				const value = inlineValue ?? words[index]?.text;
				if (value === undefined || joinsForeignNetwork(value)) return false;
				if (inlineValue === undefined) index += 1;
				continue;
			}
			const arity = CONTAINER_RUN_FLAGS.get(name);
			if (arity === undefined) return false;
			if (arity === "value" && inlineValue === undefined) index += 1;
			continue;
		}
		const letters = [...text.slice(1)];
		if (letters.length === 1 && CONTAINER_VALUE_LETTERS.has(letters[0]!)) {
			index += 1;
			continue;
		}
		// `-itv /home:/h` is `-v` with company, so a cluster is safe only when
		// every letter in it is.
		if (!letters.every(letter => CONTAINER_BOOLEAN_LETTERS.has(letter))) return false;
	}
	// A run with no image is not a run this scan can vouch for.
	return words[index] !== undefined;
}

/**
 * The command line with every host-isolated container run blanked out.
 *
 * WHY IT RETURNS TEXT RATHER THAN THE SURVIVING SEGMENTS. Several
 * [`FLAGGED_BASH_PATTERNS`] span a segment break (`curl … | sh`, the fork
 * bomb, `bash <(curl …)`), so rejoining the survivors with any separator would
 * quietly retire them. An isolated run is replaced by spaces of the same
 * length instead: every other character stays where it was, and blanking can
 * only remove text, never spell a match the line did not contain.
 */
function collectGuardSubstitutions(
	spans: readonly CommandSpan[],
	extracted: readonly ExtractedSubstitution[],
	quotedBodies: readonly QuotedHeredocBody[],
	prosePreChecksPass: boolean,
): ExtractedSubstitution[] {
	const collected: ExtractedSubstitution[] = [];
	for (const sub of extracted) {
		if (prosePreChecksPass && !sub.unclosed && sub.ownerSpanIndex >= 0) {
			const ownerSpan = spans[sub.ownerSpanIndex];
			if (
				ownerSpan !== undefined &&
				isAllowedProseSubHostSpan(ownerSpan.text) &&
				isSingleBareCatQuotedHeredoc(sub.text)
			) {
				continue;
			}
		}
		collected.push(sub);
	}
	for (const entry of quotedBodies) {
		if (prosePreChecksPass && entry.proseSink) continue;
		if (entry.substitutions !== undefined && entry.substitutions.length > 0) {
			collected.push(...entry.substitutions);
		}
	}
	return collected;
}

function filterFlatGuardSubstitutions(
	subs: readonly ExtractedSubstitution[],
	quotedBodies: readonly QuotedHeredocBody[],
	prosePreChecksPass: boolean,
): ExtractedSubstitution[] {
	if (!prosePreChecksPass || subs.length === 0) return [...subs];
	const proseRanges = quotedBodies.filter(entry => entry.proseSink && entry.bodyEnd > entry.bodyStart);
	if (proseRanges.length === 0) return [...subs];
	return subs.filter(sub => {
		if (sub.start === undefined) return true;
		return !proseRanges.some(range => sub.start! >= range.bodyStart && sub.start! < range.bodyEnd);
	});
}

type SubstitutionVisitOutcome<T> = { readonly hit: T } | { readonly limitExceeded: true } | undefined;

function visitGuardSubstitutions<T>(
	substitutions: readonly ExtractedSubstitution[],
	subDepth: number,
	unclosedDepth: number,
	budget: SubstitutionScanBudget,
	check: (
		subText: string,
		nextSubDepth: number,
		nextUnclosedDepth: number,
		budget: SubstitutionScanBudget,
	) => T | undefined,
	shouldStop: (value: T) => boolean = () => true,
	interpretedDepth = 0,
): SubstitutionVisitOutcome<T> {
	let fallback: T | undefined;
	for (const sub of substitutions) {
		if (sub.text.trim() === "") continue;
		const nextUnclosedDepth = sub.unclosed ? unclosedDepth + 1 : unclosedDepth;
		if (sub.unclosed && nextUnclosedDepth > MAX_UNCLOSED_SUBSTITUTION_DEPTH) {
			continue;
		}
		const nextSubDepth = sub.unclosed ? subDepth : subDepth + 1;
		if (!sub.unclosed && nextSubDepth > MAX_SUBSTITUTION_DEPTH) {
			budget.exceeded = true;
			return { limitExceeded: true };
		}
		budget.chars += sub.text.length + 1;
		if (budget.chars > budget.limit) {
			if (!sub.unclosed) {
				budget.exceeded = true;
				return { limitExceeded: true };
			}
			continue;
		}
		const seenKey =
			interpretedDepth === 0 && nextUnclosedDepth === 0
				? sub.text
				: `${interpretedDepth}\0${nextUnclosedDepth}\0${sub.text}`;
		const seenDepth = budget.seen.get(seenKey);
		if (seenDepth !== undefined && seenDepth >= nextSubDepth) continue;
		const result = check(sub.text, nextSubDepth, nextUnclosedDepth, budget);
		if (budget.exceeded) return { limitExceeded: true };
		if (result !== undefined) {
			if (shouldStop(result)) return { hit: result };
			fallback ??= result;
		}
		budget.seen.set(seenKey, nextSubDepth);
	}
	return fallback !== undefined ? { hit: fallback } : undefined;
}

function hostReachableCommandInner(
	command: string,
	home: string,
	env: NodeJS.ProcessEnv,
	subDepth: number,
	unclosedDepth: number,
	budget: SubstitutionScanBudget,
): string {
	let result = command;
	const exposedSubs: string[] = [];
	for (const span of splitCommandSpans(command)) {
		const words = splitWords(span.text).map(word => expandWord(word, home, env));
		if (words.length === 0 || !isHostIsolatedContainerRun(words)) continue;
		result = result.slice(0, span.start) + " ".repeat(span.end - span.start) + result.slice(span.end);
		if (!span.text.includes("$") && !span.text.includes("`")) continue;
		const spanSubs: ExtractedSubstitution[] = [];
		const spanState: CommandSpanState = { extractedSubstitutions: spanSubs };
		splitCommandSpans(span.text, false, "posix", undefined, spanState, true);
		for (const sub of spanSubs) {
			if (sub.text.trim() === "") continue;
			const nextUnclosedDepth = sub.unclosed ? unclosedDepth + 1 : unclosedDepth;
			if (sub.unclosed && nextUnclosedDepth > MAX_UNCLOSED_SUBSTITUTION_DEPTH) continue;
			const nextSubDepth = sub.unclosed ? subDepth : subDepth + 1;
			if (!sub.unclosed && nextSubDepth > MAX_SUBSTITUTION_DEPTH) {
				exposedSubs.push(sub.text);
				continue;
			}
			budget.chars += sub.text.length + 1;
			if (budget.chars > budget.limit) {
				if (!sub.unclosed) exposedSubs.push(sub.text);
				continue;
			}
			const hostSub = hostReachableCommandInner(sub.text, home, env, nextSubDepth, nextUnclosedDepth, budget);
			if (hostSub.trim() !== "") exposedSubs.push(hostSub);
		}
	}
	if (exposedSubs.length === 0) return result;
	return `${result}\n${exposedSubs.join("\n")}`;
}

export function hostReachableCommand(
	command: string,
	home: string = resolveGuardHome(),
	env: NodeJS.ProcessEnv = process.env,
): string {
	return hostReachableCommandInner(command, home, env, 0, 0, createSubstitutionScanBudget(command.length));
}

const PROCESS_STOP_PREFIX = /^(?:command|exec|builtin|then|do|else|if|elif|while|until|!|\{)$/;
const CMD_SCRIPT_FLAG = /^\/{1,2}[ckr]$/i;
const POWERSHELL_SCRIPT_FLAG =
	/^(?:--|-|\/)(?:c|co|com|comm|comma|comman|command|cwa|commandw(?:i(?:t(?:h(?:a(?:r(?:g(?:s)?)?)?)?)?)?)?)$/i;
const SLOT_RUNNERS: Record<string, true> = { vitest: true, jest: true, pytest: true, tsc: true };
const SLOT_PACKAGE_MANAGERS: Record<string, true> = { npm: true, yarn: true, bun: true, pnpm: true };
const SLOT_INPUT_OVERRIDE = /^(?:BUILD_SLOT_|PYTHON(?:HOME|PATH|STARTUP)(?:=|$))/i;

function testRunner(words: readonly ExpandedWord[], index: number): string | undefined {
	const name = processCommandName(words[index]?.text ?? "").replace(/\.(?:cmd|bat|ps1)$/, "");
	const firstArg = words[index + 1]?.text;
	if (Object.hasOwn(SLOT_RUNNERS, name)) return name;
	if (name === "node" && firstArg === "--test") return "node --test";
	if (Object.hasOwn(SLOT_PACKAGE_MANAGERS, name)) {
		if (firstArg === "test" || (firstArg === "run" && words[index + 2]?.text === "test")) return `${name} test`;
	}
	return undefined;
}

/**
 * Refuse known direct runners before Bash creates a process. This recognizes the
 * installed helper's explicit CLI form; it is not an admission receipt or a
 * sandbox for aliases, scripts, interpreters, or other tools.
 */
function findBuildSlotDenialInSpans(
	spans: readonly CommandSpan[],
	canonical: string,
	home: string,
	env: NodeJS.ProcessEnv,
	callEnv: Readonly<Record<string, string>> | undefined,
): string | undefined {
	const comparePath = (value: string) => {
		const path = value.replaceAll("\\", "/");
		return process.platform === "win32" ? path.toLowerCase() : path;
	};
	for (const { text } of spans) {
		const words = splitWords(text).map(word => expandWord(word, home, env));
		let index = 0;
		while (index < words.length) {
			const word = words[index]!.text;
			if (word === "command" && /^-[vV]$/.test(words[index + 1]?.text ?? "")) break;
			if (!PROCESS_STOP_PREFIX.test(word) && !isPrefixCommand(word)) break;
			index += 1;
		}
		const rawRunner = testRunner(words, index);
		if (rawRunner) {
			return `Refused raw ${rawRunner}. Use remote CI, or for a permitted local check use the installed build_slot.py run wrapper.`;
		}
		const python = processCommandName(words[index]?.text ?? "");
		const helper = words[index + 1]?.text ?? "";
		if (!/^(?:python(?:3(?:\.\d+)?)?|py)$/.test(python) || !/(?:^|[/\\])build_slot\.py$/i.test(helper)) {
			continue;
		}
		const delimiter = words.findIndex((word, position) => position > index + 1 && word.text === "--");
		if (delimiter < 0 || !testRunner(words, delimiter + 1)) continue;
		const options = words.slice(index + 4, delimiter);
		if (
			comparePath(helper) !== canonical ||
			words[index + 2]?.text !== "run" ||
			delimiter < index + 4 ||
			!words[index + 3]?.text ||
			options.some(({ text }) => text.startsWith("--f")) ||
			(callEnv && Object.keys(callEnv).some(key => SLOT_INPUT_OVERRIDE.test(key))) ||
			words.slice(0, index).some(({ text }) => text.includes("=") && SLOT_INPUT_OVERRIDE.test(text))
		) {
			return "Refused test wrapper. Use the installed build_slot.py run <name> [options] -- <command> without overriding admission.";
		}
	}
	return undefined;
}

const MAX_UNCLOSED_QUOTE_TAIL_RESTARTS = 16;

function collectFlatRestartOffsets(command: string, state: CommandSpanState): number[] {
	const offsets = new Set<number>([0]);
	if (state.heredocRestartOffsets !== undefined) {
		for (const offset of state.heredocRestartOffsets) {
			if (offset >= 0 && offset < command.length) offsets.add(offset);
		}
	}
	return [...offsets].sort((a, b) => a - b);
}

function splitFlatCommandSpansWithTails(
	command: string,
	ignoreComments: boolean,
	initialOffsets?: readonly number[],
	extractedSubstitutions?: ExtractedSubstitution[],
): { spans: CommandSpan[]; limitExceeded: boolean } {
	const all: CommandSpan[] = [];
	const visitedFreshLineStarts = new Set<number>();
	const queued = new Set<number>(initialOffsets && initialOffsets.length > 0 ? initialOffsets : [0]);
	queued.add(0);
	const pending = [...queued].sort((a, b) => a - b);
	const charBudget = maxFlatScanChars(command.length);
	let tailRestarts = 0;
	let restarts = 0;
	let charsScanned = 0;
	for (let idx = 0; idx < pending.length; idx += 1) {
		const offset = pending[idx]!;
		if (offset > command.length) continue;
		if (offset > 0 && visitedFreshLineStarts.has(offset)) continue;
		restarts += 1;
		if (restarts > MAX_FLAT_HEREDOC_RESTARTS || charsScanned > charBudget) {
			return { spans: all, limitExceeded: true };
		}
		if (offset === 0 || command[offset - 1] === "\n") {
			visitedFreshLineStarts.add(offset);
		}
		const slice = offset === 0 ? command : command.slice(offset);
		const sliceState: CommandSpanState = {
			visitedFreshLineStarts,
			absoluteOffset: offset,
			stopAtVisitedFresh: true,
			...(extractedSubstitutions !== undefined ? { extractedSubstitutions } : {}),
		};
		const spans = splitCommandSpans(slice, ignoreComments, "posix", undefined, sliceState, false);
		charsScanned += sliceState.charsScanned ?? slice.length;
		for (const span of spans) {
			all.push({ text: span.text, start: offset + span.start, end: offset + span.end });
		}
		if (slice.includes("#")) {
			const condSlice = neutralizeConditionalHashes(slice, false);
			if (condSlice.limitExceeded) return { spans: all, limitExceeded: true };
			if (condSlice.masked !== undefined) {
				const condFlatState: CommandSpanState | undefined =
					extractedSubstitutions !== undefined ? { extractedSubstitutions, absoluteOffset: offset } : undefined;
				const condSpans = splitCommandSpans(
					condSlice.masked,
					ignoreComments,
					"posix",
					undefined,
					condFlatState,
					false,
				);
				for (const span of condSpans) {
					all.push({ text: span.text, start: offset + span.start, end: offset + span.end });
				}
			}
		}
		if (sliceState.unclosedQuoteIndex !== undefined && tailRestarts < MAX_UNCLOSED_QUOTE_TAIL_RESTARTS) {
			const tailOffset = offset + sliceState.unclosedQuoteIndex + 1;
			if (tailOffset <= command.length && !queued.has(tailOffset)) {
				queued.add(tailOffset);
				pending.push(tailOffset);
				tailRestarts += 1;
			}
		}
	}
	return { spans: all, limitExceeded: false };
}

const BUILD_SLOT_SUB_LIMIT_DENIAL = "Refused command exceeding the shell substitution inspection limit.";

function findBuildSlotDenialInner(
	command: string,
	canonical: string,
	home: string,
	env: NodeJS.ProcessEnv,
	callEnv: Readonly<Record<string, string>> | undefined,
	allowProseSink: boolean,
	subDepth: number,
	unclosedDepth: number,
	budget: SubstitutionScanBudget,
): string | undefined {
	const primarySubs: ExtractedSubstitution[] = [];
	const quotedHeredocBodies: QuotedHeredocBody[] = [];
	const topLevelSpans: CommandSpan[] = [];
	const state: CommandSpanState = {
		extractedSubstitutions: primarySubs,
		quotedHeredocBodies,
		keepQuotedHeredocSpans: true,
		topLevelSpans,
	};
	const primarySpans = splitCommandSpans(command, true, "posix", undefined, state, true);
	if (state.heredocLimitExceeded) {
		return "Refused command exceeding the shell heredoc inspection limit.";
	}
	const primary = findBuildSlotDenialInSpans(primarySpans, canonical, home, env, callEnv);
	if (primary) return primary;
	const prosePreChecksPass =
		allowProseSink &&
		state.sawHeredoc === true &&
		(quotedHeredocBodies.length > 0 || primarySubs.length > 0) &&
		passesProseSinkWholeCommandPreChecks(command, topLevelSpans);
	const checkSubs = (subs: readonly ExtractedSubstitution[]): string | undefined => {
		const outcome = visitGuardSubstitutions(
			subs,
			subDepth,
			unclosedDepth,
			budget,
			(subText, nextSub, nextUnclosed, b) =>
				findBuildSlotDenialInner(subText, canonical, home, env, callEnv, false, nextSub, nextUnclosed, b),
		);
		if (outcome && "limitExceeded" in outcome) return BUILD_SLOT_SUB_LIMIT_DENIAL;
		return outcome?.hit;
	};
	const primarySubDenial = checkSubs(
		collectGuardSubstitutions(primarySpans, primarySubs, quotedHeredocBodies, prosePreChecksPass),
	);
	if (primarySubDenial) return primarySubDenial;
	if (state.sawHeredoc) {
		const collectFlatSubs = !(prosePreChecksPass && !state.sawNonProseHeredoc);
		const flatSubs: ExtractedSubstitution[] | undefined = collectFlatSubs ? [] : undefined;
		const flat = splitFlatCommandSpansWithTails(command, true, collectFlatRestartOffsets(command, state), flatSubs);
		if (flat.limitExceeded) {
			return "Refused command exceeding the shell heredoc inspection limit.";
		}
		const flatDenial = findBuildSlotDenialInSpans(flat.spans, canonical, home, env, callEnv);
		if (flatDenial) return flatDenial;
		if (flatSubs !== undefined) {
			const flatSubDenial = checkSubs(
				filterFlatGuardSubstitutions(flatSubs, quotedHeredocBodies, prosePreChecksPass),
			);
			if (flatSubDenial) return flatSubDenial;
		}
	}
	if (command.includes("#")) {
		const cond = neutralizeConditionalHashes(command, true);
		if (cond.limitExceeded) {
			return "Refused command exceeding the shell conditional inspection limit.";
		}
		if (cond.masked !== undefined) {
			const condSubs: ExtractedSubstitution[] = [];
			const condQuotedBodies: QuotedHeredocBody[] = [];
			const condTopLevelSpans: CommandSpan[] = [];
			const condState: CommandSpanState = {
				extractedSubstitutions: condSubs,
				quotedHeredocBodies: condQuotedBodies,
				keepQuotedHeredocSpans: true,
				topLevelSpans: condTopLevelSpans,
			};
			const condSpans = splitCommandSpans(cond.masked, true, "posix", undefined, condState, true);
			if (condState.heredocLimitExceeded) {
				return "Refused command exceeding the shell heredoc inspection limit.";
			}
			const condDenial = findBuildSlotDenialInSpans(condSpans, canonical, home, env, callEnv);
			if (condDenial) return condDenial;
			const condProsePass =
				allowProseSink &&
				condState.sawHeredoc === true &&
				(condQuotedBodies.length > 0 || condSubs.length > 0) &&
				passesProseSinkWholeCommandPreChecks(cond.masked, condTopLevelSpans);
			const condSubDenial = checkSubs(
				collectGuardSubstitutions(condSpans, condSubs, condQuotedBodies, condProsePass),
			);
			if (condSubDenial) return condSubDenial;
		}
	}
	return undefined;
}

export function findBuildSlotDenial(
	command: string,
	helperPath: string,
	env: NodeJS.ProcessEnv,
	callEnv: Readonly<Record<string, string>> | undefined,
): string | undefined {
	const canonicalPath = helperPath.replaceAll("\\", "/");
	const canonical = process.platform === "win32" ? canonicalPath.toLowerCase() : canonicalPath;
	const home = resolveGuardHome(env);
	return findBuildSlotDenialInner(
		command,
		canonical,
		home,
		env,
		callEnv,
		true,
		0,
		0,
		createSubstitutionScanBudget(command.length),
	);
}

const PROCESS_STOP_DENIAL = "Stopping processes by name or pattern is blocked. Use a verified process ID (PID).";

function findBroadProcessStopInSpans(
	spans: readonly CommandSpan[],
	env: NodeJS.ProcessEnv,
	home: string,
	depth: number,
	subDepth: number,
	unclosedDepth: number,
	budget: SubstitutionScanBudget,
): string | undefined {
	for (const { text } of spans) {
		const words = splitWords(text).map(word => expandWord(word, home, env));
		if (isHostIsolatedContainerRun(words)) continue;
		let index = 0;
		for (; index < words.length; index += 1) {
			const word = words[index]!.text;
			if (word === "command" && /^-[vV]$/.test(words[index + 1]?.text ?? "")) break;
			if (!PROCESS_STOP_PREFIX.test(word) && !isPrefixCommand(word) && !(index > 0 && word.startsWith("-"))) {
				break;
			}
		}
		const name = processCommandName(words[index]?.text ?? "");
		if (isBroadProcessStop(name, words, index + 1)) return PROCESS_STOP_DENIAL;

		const shape = INTERPRETED_SCRIPT_COMMANDS.get(name);
		const scriptFlag =
			name === "cmd"
				? CMD_SCRIPT_FLAG
				: name === "powershell" || name === "pwsh"
					? POWERSHELL_SCRIPT_FLAG
					: SCRIPT_FLAG;
		if (!shape && scriptFlag === SCRIPT_FLAG) continue;
		const flag = words.findIndex((word, position) => position > index && scriptFlag.test(word.text));
		const scriptIndex = shape === "nextWord" ? index + 1 : flag === -1 ? words.length : flag + 1;
		const script = words[scriptIndex]?.text;
		if (!script) continue;
		// Windows shells accept a command tail as well as a single script word.
		if (scriptFlag !== SCRIPT_FLAG) {
			const offset = name === "cmd" && script.toLowerCase() === "call" ? 1 : 0;
			const executable = processCommandName(words[scriptIndex + offset]?.text ?? "");
			if (isBroadProcessStop(executable, words, scriptIndex + offset + 1)) return PROCESS_STOP_DENIAL;
		}
		const inner = findBroadProcessStopDenialInner(
			script,
			env,
			home,
			depth + 1,
			false,
			subDepth,
			unclosedDepth,
			budget,
		);
		if (inner) return inner;
	}
	return undefined;
}

function findBroadProcessStopDenialInner(
	command: string,
	env: NodeJS.ProcessEnv,
	home: string,
	depth: number,
	allowProseSink: boolean,
	subDepth: number,
	unclosedDepth: number,
	budget: SubstitutionScanBudget,
): string | undefined {
	if (depth > MAX_INTERPRETED_SHELL_DEPTH) return undefined;
	if (command === "") return undefined;
	const primarySubs: ExtractedSubstitution[] = [];
	const quotedHeredocBodies: QuotedHeredocBody[] = [];
	const topLevelSpans: CommandSpan[] = [];
	const state: CommandSpanState = {
		extractedSubstitutions: primarySubs,
		quotedHeredocBodies,
		keepQuotedHeredocSpans: true,
		topLevelSpans,
	};
	const primarySpans = splitCommandSpans(command, true, "posix", undefined, state, true);
	if (state.heredocLimitExceeded) return PROCESS_STOP_DENIAL;
	const primary = findBroadProcessStopInSpans(primarySpans, env, home, depth, subDepth, unclosedDepth, budget);
	if (primary) return primary;
	const prosePreChecksPass =
		allowProseSink &&
		state.sawHeredoc === true &&
		(quotedHeredocBodies.length > 0 || primarySubs.length > 0) &&
		passesProseSinkWholeCommandPreChecks(command, topLevelSpans);
	const checkSubs = (subs: readonly ExtractedSubstitution[]): string | undefined => {
		const outcome = visitGuardSubstitutions(
			subs,
			subDepth,
			unclosedDepth,
			budget,
			(subText, nextSub, nextUnclosed, b) =>
				findBroadProcessStopDenialInner(subText, env, home, depth, false, nextSub, nextUnclosed, b),
			() => true,
			depth,
		);
		if (outcome && "limitExceeded" in outcome) return PROCESS_STOP_DENIAL;
		return outcome?.hit;
	};
	const primarySubDenial = checkSubs(
		collectGuardSubstitutions(primarySpans, primarySubs, quotedHeredocBodies, prosePreChecksPass),
	);
	if (primarySubDenial) return primarySubDenial;
	if (state.sawHeredoc) {
		const collectFlatSubs = !(prosePreChecksPass && !state.sawNonProseHeredoc);
		const flatSubs: ExtractedSubstitution[] | undefined = collectFlatSubs ? [] : undefined;
		const flat = splitFlatCommandSpansWithTails(command, true, collectFlatRestartOffsets(command, state), flatSubs);
		if (flat.limitExceeded) return PROCESS_STOP_DENIAL;
		const flatDenial = findBroadProcessStopInSpans(flat.spans, env, home, depth, subDepth, unclosedDepth, budget);
		if (flatDenial) return flatDenial;
		if (flatSubs !== undefined) {
			const flatSubDenial = checkSubs(
				filterFlatGuardSubstitutions(flatSubs, quotedHeredocBodies, prosePreChecksPass),
			);
			if (flatSubDenial) return flatSubDenial;
		}
	}
	if (command.includes("#")) {
		const cond = neutralizeConditionalHashes(command, true);
		if (cond.limitExceeded) return PROCESS_STOP_DENIAL;
		if (cond.masked !== undefined) {
			const condSubs: ExtractedSubstitution[] = [];
			const condQuotedBodies: QuotedHeredocBody[] = [];
			const condTopLevelSpans: CommandSpan[] = [];
			const condState: CommandSpanState = {
				extractedSubstitutions: condSubs,
				quotedHeredocBodies: condQuotedBodies,
				keepQuotedHeredocSpans: true,
				topLevelSpans: condTopLevelSpans,
			};
			const condSpans = splitCommandSpans(cond.masked, true, "posix", undefined, condState, true);
			if (condState.heredocLimitExceeded) return PROCESS_STOP_DENIAL;
			const condDenial = findBroadProcessStopInSpans(condSpans, env, home, depth, subDepth, unclosedDepth, budget);
			if (condDenial) return condDenial;
			const condProsePass =
				allowProseSink &&
				condState.sawHeredoc === true &&
				(condQuotedBodies.length > 0 || condSubs.length > 0) &&
				passesProseSinkWholeCommandPreChecks(cond.masked, condTopLevelSpans);
			const condSubDenial = checkSubs(
				collectGuardSubstitutions(condSpans, condSubs, condQuotedBodies, condProsePass),
			);
			if (condSubDenial) return condSubDenial;
		}
	}
	return undefined;
}

/** A host guard for common process-stop commands, not a sandbox for external scripts. */
export function findBroadProcessStopDenial(
	command: string,
	env: NodeJS.ProcessEnv = process.env,
	home: string = resolveGuardHome(),
	depth = 0,
): string | undefined {
	return findBroadProcessStopDenialInner(
		command,
		env,
		home,
		depth,
		true,
		0,
		0,
		createSubstitutionScanBudget(command.length),
	);
}

function processCommandName(word: string): string {
	const start = Math.max(word.lastIndexOf("/"), word.lastIndexOf("\\")) + 1;
	return word
		.slice(start)
		.toLowerCase()
		.replace(/\.exe$/, "");
}

const POWERSHELL_REMOVE: Readonly<Record<string, true>> = {
	"remove-item": true,
	ri: true,
	rm: true,
	rmdir: true,
	rd: true,
	del: true,
	erase: true,
};
const CMD_REMOVE: Readonly<Record<string, true>> = { rmdir: true, rd: true, del: true, erase: true };
const RECURSIVE_DELETE_DENIAL =
	"Recursive shell deletion is blocked. Use an approved cleanup operation, such as wt_remove.py for worktrees.";
const OPAQUE_SHELL_DENIAL =
	"Cannot check this shell command for recursive deletion. Supply a complete, readable command or use an approved cleanup operation.";

function powerShellFlagName(text: string): string | undefined {
	const match = /^(?:--|-|\/)([a-z]+)$/i.exec(text);
	return match ? match[1]!.toLowerCase() : undefined;
}

function powerShellValueFlag(text: string): boolean {
	const flag = powerShellFlagName(text);
	if (!flag) return false;
	return (
		["ep", "if", "in", "of", "out", "psc", "v", "wd"].includes(flag) ||
		[
			"executionpolicy",
			"windowstyle",
			"outputformat",
			"version",
			"configurationname",
			"configurationfile",
			"psconsolefile",
			"workingdirectory",
		].some(name => name.startsWith(flag)) ||
		(flag.length >= 2 && ["inputformat", "settingsfile", "custompipename"].some(name => name.startsWith(flag)))
	);
}

function isEncodedCommand({ text }: CommandWord): boolean {
	const flag = powerShellFlagName(text);
	if (!flag) return false;
	return flag === "ec" || "encodedcommand".startsWith(flag);
}

function findActionDenial(
	args: readonly CommandWord[],
	env: NodeJS.ProcessEnv,
	depth: number,
	ignoreOpaque = false,
): string | undefined {
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!.text;
		// A pattern can itself be named "-delete".
		if (["-name", "-iname", "-path", "-ipath", "-regex", "-iregex"].includes(arg)) {
			i++;
			continue;
		}
		if (arg === "-delete") return RECURSIVE_DELETE_DENIAL;
		if (arg === "-exec" || arg === "-execdir" || arg === "-ok" || arg === "-okdir") {
			const start = i + 1;
			while (i < args.length && args[i]!.text !== ";" && args[i]!.text !== "+") i++;
			const denial = recursiveDeleteInArgv(
				args.slice(start, i),
				env,
				"posix",
				depth + 1,
				true,
				undefined,
				false,
				undefined,
				ignoreOpaque,
			);
			if (denial) return denial;
		}
	}
	return undefined;
}

function hasRecursiveDeleteArgs(args: readonly CommandWord[], syntax: ShellSyntax): boolean {
	for (const { text: arg, quotedStart } of args) {
		if (quotedStart && syntax === "powershell") continue;
		if (arg === "--" && syntax !== "cmd") break;
		if (syntax === "powershell" && arg.startsWith("@")) return true;
		if (
			syntax !== "powershell" &&
			((arg.startsWith("--r") && "--recursive".startsWith(arg)) || /^-[^-]*[rR]/.test(arg))
		) {
			return true;
		}
		if (arg === "-delete") return true;
		if (arg.toLowerCase() === "/s" || (syntax === "cmd" && /\/s(?:\/|$)/i.test(arg))) return true;
		if (syntax === "powershell" && arg.startsWith("-")) {
			const colon = arg.indexOf(":");
			const parameter = (colon === -1 ? arg : arg.slice(0, colon)).toLowerCase();
			if (colon !== -1 && arg.slice(colon + 1).toLowerCase() === "$false") continue;
			if (parameter.startsWith("-r") && "-recurse".startsWith(parameter)) return true;
		}
	}
	return false;
}

function isDirectRecursiveDelete(name: string, args: readonly CommandWord[], syntax: ShellSyntax): boolean {
	const powershellRemove = Object.hasOwn(POWERSHELL_REMOVE, name);
	const cmdRemove = Object.hasOwn(CMD_REMOVE, name);
	if (!powershellRemove && !cmdRemove) return false;
	for (const [index, { text: arg, quotedStart, unquotedExpansion }] of args.entries()) {
		if (quotedStart && syntax === "powershell") continue;
		if (arg === "--" && syntax !== "cmd") break;
		if (syntax === "powershell" && arg.startsWith("@")) return true;
		// Quoted variable operands (e.g. `rm -f "$LOG" "$PIDFILE"`) are ordinary
		// targets; an expansion inside a switch, an unquoted expansion before
		// another operand (`rm $OPTIONS ./tree`, `rm ''$OPT ./tree`), or a command
		// substitution before another operand can supply recursive options.
		if (
			syntax === "posix" &&
			name === "rm" &&
			(/^-.*[$`]/.test(arg) ||
				(index + 1 < args.length &&
					(unquotedExpansion || (!quotedStart && /^[$`]/.test(arg)) || /^(?:\$\(|`)/.test(arg))))
		)
			return true;
		if (
			name === "rm" &&
			syntax !== "powershell" &&
			((arg.startsWith("--r") && "--recursive".startsWith(arg)) || /^-[^-]*[rR]/.test(arg))
		) {
			return true;
		}
		if (cmdRemove && (arg.toLowerCase() === "/s" || (syntax === "cmd" && /\/s(?:\/|$)/i.test(arg)))) return true;
		if (powershellRemove && arg.startsWith("-")) {
			const colon = arg.indexOf(":");
			const parameter = (colon === -1 ? arg : arg.slice(0, colon)).toLowerCase();
			if (syntax === "powershell" && colon !== -1 && arg.slice(colon + 1).toLowerCase() === "$false") continue;
			if (parameter.startsWith("-r") && "-recurse".startsWith(parameter)) return true;
		}
	}
	return false;
}

interface WrapperSpec {
	readonly shortValues: string;
	readonly longValues: readonly (readonly [name: string, minPrefix: number])[];
	readonly positionals?: number;
}

// Consume only options belonging to this wrapper. Its operand may itself be a wrapper.
const WRAPPERS = new Map<string, WrapperSpec>([
	[
		"env",
		{
			shortValues: "uCSa",
			longValues: [
				["--unset", 3],
				["--chdir", 3],
				["--split-string", 3],
				["--argv0", 3],
			],
		},
	],
	["exec", { shortValues: "a", longValues: [] }],
	[
		"sudo",
		{
			shortValues: "ughorptCDRTU",
			longValues: [
				["--user", 3],
				["--group", 3],
				["--host", 4],
				["--prompt", 5],
				["--chdir", 4],
				["--chroot", 4],
				["--close-from", 4],
				["--role", 4],
				["--type", 3],
				["--command-timeout", 4],
				["--other-user", 3],
			],
		},
	],
	["doas", { shortValues: "uC", longValues: [] }],
	["nice", { shortValues: "n", longValues: [["--adjustment", 3]] }],
	[
		"ionice",
		{
			shortValues: "cn",
			longValues: [
				["--class", 3],
				["--classdata", 3],
			],
		},
	],
	[
		"timeout",
		{
			shortValues: "ks",
			longValues: [
				["--kill-after", 3],
				["--signal", 3],
			],
			positionals: 1,
		},
	],
	[
		"time",
		{
			shortValues: "fo",
			longValues: [
				["--format", 3],
				["--output", 3],
			],
		},
	],
	[
		"xargs",
		{
			shortValues: "adEILnPs",
			longValues: [
				["--arg-file", 3],
				["--delimiter", 3],
				["--max-lines", 3],
				["--max-args", 3],
				["--max-procs", 3],
				["--max-chars", 3],
			],
		},
	],
	["nohup", { shortValues: "", longValues: [] }],
	["setsid", { shortValues: "", longValues: [] }],
	[
		"stdbuf",
		{
			shortValues: "ioe",
			longValues: [
				["--input", 3],
				["--output", 3],
				["--error", 3],
			],
		},
	],
	[
		"chroot",
		{
			shortValues: "",
			longValues: [
				["--userspec", 3],
				["--groups", 3],
			],
			positionals: 1,
		},
	],
	["busybox", { shortValues: "", longValues: [] }],
	[
		"wsl",
		{
			shortValues: "du",
			longValues: [
				["--distribution", 3],
				["--user", 3],
				["--cd", 4],
				["--shell-type", 5],
			],
		},
	],
]);

const WSL_MANAGEMENT_FLAGS =
	/^(?:-l|--list|--status|--version|--help|--shutdown|--terminate|--install|--unregister|--export|--import|--set-default|--set-version|--update|--mount|--unmount)$/i;

function wrapperValueOption(option: string, spec: WrapperSpec): string | undefined {
	if (option.startsWith("--")) {
		const equals = option.indexOf("=");
		const name = equals === -1 ? option : option.slice(0, equals);
		for (const [full, minPrefix] of spec.longValues) {
			if (name.length >= minPrefix && full.startsWith(name)) return full;
		}
		return undefined;
	}
	// The first value-taking flag consumes the rest of the bundle, if present.
	for (const flag of option.slice(1)) {
		if (spec.shortValues.includes(flag)) return `-${flag}`;
	}
	return undefined;
}

function isSudoShellOption(option: string, spec: WrapperSpec): boolean {
	if (option.startsWith("--")) {
		const equals = option.indexOf("=");
		const name = equals === -1 ? option : option.slice(0, equals);
		return (name.length >= 4 && "--shell".startsWith(name)) || (name.length >= 4 && "--login".startsWith(name));
	}
	for (const flag of option.slice(1)) {
		if (spec.shortValues.includes(flag)) return false;
		if (flag === "s" || flag === "i") return true;
	}
	return false;
}

function isDoasShellOption(option: string, spec: WrapperSpec): boolean {
	if (option.startsWith("--")) return false;
	for (const flag of option.slice(1)) {
		if (spec.shortValues.includes(flag)) return false;
		if (flag === "s") return true;
	}
	return false;
}

interface UnwrappedCommand {
	readonly words: CommandWord[];
	readonly implicitShell: boolean;
	readonly shellTail: boolean;
}

function unwrapCommandWords(input: readonly CommandWord[], syntax: ShellSyntax): UnwrappedCommand | undefined {
	const words = input.slice();
	let splits = 0;
	let start = 0;
	let implicitShell = false;
	let shellTail = false;
	while (start < words.length) {
		const currentWord = words[start]!;
		const word = currentWord.text;
		if (syntax === "posix" && !currentWord.quotedStart) {
			const redirect = POSIX_REDIRECT_WORD.exec(word);
			if (redirect) {
				start += redirect[1] ? 1 : 2;
				continue;
			}
		}
		if (word === "command" && /^-[vV]$/.test(words[start + 1]?.text ?? "")) {
			return { words: [], implicitShell: false, shellTail: false };
		}
		if (syntax === "cmd" && word.toLowerCase() === "call") {
			start += 1;
			continue;
		}
		if (syntax === "powershell" && word === ".") {
			start++;
			continue;
		}
		const wrapper = processCommandName(word);
		const spec = WRAPPERS.get(wrapper);
		if (spec) {
			start++;
			let wslExec = false;
			let wslManagement = false;
			while (start < words.length) {
				const option = words[start]!.text;
				if (!option.startsWith("-") || option === "-") break;
				start++;
				if (option === "--") break;
				if (
					(wrapper === "sudo" && isSudoShellOption(option, spec)) ||
					(wrapper === "doas" && isDoasShellOption(option, spec))
				) {
					implicitShell = true;
					shellTail = true;
				}
				if (wrapper === "wsl") {
					const lower = option.toLowerCase();
					if (lower === "-e" || (lower.length >= 3 && "--exec".startsWith(lower))) {
						wslExec = true;
						break;
					}
					if (WSL_MANAGEMENT_FLAGS.test(lower)) wslManagement = true;
				}
				const flag = wrapperValueOption(option, spec);
				if (!flag) continue;
				const equals = option.indexOf("=");
				const value = flag.startsWith("--")
					? equals === -1
						? words[start++]?.text
						: option.slice(equals + 1)
					: (() => {
							const attached = option.slice(option.indexOf(flag[1]!) + 1);
							return attached ? attached : words[start++]?.text;
						})();
				if (wrapper === "env" && (flag === "-S" || flag === "--split-string") && value) {
					if (++splits > MAX_INTERPRETED_SHELL_DEPTH) return undefined;
					words.splice(start, 0, ...splitCommandWords(value));
				}
			}
			let hadPositional = false;
			for (let count = 0; count < (spec.positionals ?? 0); count++) {
				if (start < words.length) {
					hadPositional = true;
					start++;
				}
			}
			if (wrapper === "chroot" && hadPositional && start >= words.length) implicitShell = true;
			if (wrapper === "wsl" && !wslExec && !wslManagement) {
				if (start >= words.length) implicitShell = true;
				else shellTail = true;
			}
			continue;
		}
		if (!PROCESS_STOP_PREFIX.test(word) && !isPrefixCommand(word) && !(start > 0 && word.startsWith("-"))) break;
		start += 1;
	}
	return { words: words.slice(start), implicitShell, shellTail };
}

/** A broker write has no command boundary, even if the caller appended Enter. */
export function isShellLaunch(application: string, args: readonly string[]): boolean {
	const words = [application, ...args].map(text => ({ text }));
	const unwrapped = unwrapCommandWords(words, "posix");
	if (!unwrapped) return true;
	if (unwrapped.implicitShell) return true;
	const name = processCommandName(unwrapped.words[0]?.text ?? "");
	return (
		INTERPRETED_SCRIPT_COMMANDS.get(name) === "afterScriptFlag" || ["cmd", "powershell", "pwsh", "su"].includes(name)
	);
}

interface CarriedVarEntry {
	readonly values: Set<string>;
	opaque: boolean;
}

const EVAL_INIT_SUBCOMMAND_PRODUCERS = new Set([
	"rbenv",
	"pyenv",
	"nodenv",
	"goenv",
	"jenv",
	"phpenv",
	"tfenv",
	"swiftenv",
	"starship",
	"zoxide",
]);

const EVAL_NETWORK_FETCHERS = new Set(["curl", "wget", "fetch"]);
const EVAL_HTTP_URL = /^https?:\/\/\S+$/i;
const EVAL_SAFE_SSH_AGENT_SOCKET = /^[A-Za-z0-9._/@:+-]+$/;
const EVAL_SAFE_SHELL_NAMES = new Set(["bash", "zsh", "sh", "fish", "ksh", "posix", "csh", "tcsh", "pwsh"]);
const EVAL_UNSAFE_ARG_CHARS = /[\s;|&$(){}'"`\\<>#]/;
const CURL_SAFE_LONG_FLAGS = new Set(["--silent", "--show-error", "--fail", "--location"]);
const DIRCOLORS_SAFE_FLAGS = new Set(["-b", "-c", "--sh", "--csh", "--bourne-shell", "--c-shell"]);
const FNM_SAFE_FLAGS = new Set(["--use-on-cd", "--resolve-engines", "--corepack-enabled"]);
const OPAM_SAFE_FLAGS = new Set(["--set-root", "--set-switch", "--readonly", "--safe", "--csh", "--fish", "--sexp"]);
const MISE_SAFE_FLAGS = new Set(["--shims", "--quiet", "-q", "--status"]);
const ZOXIDE_SAFE_FLAGS = new Set(["--no-cmd"]);
const STARSHIP_SAFE_FLAGS = new Set(["--print-full-init"]);
const ENV_INIT_SAFE_FLAGS = new Set(["--no-rehash", "--path"]);

function isSafeNetworkFetcherArgs(name: string, args: readonly CommandWord[]): boolean {
	let urlCount = 0;
	let endOfOptions = false;
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i]!.text;
		if (arg === "" || /\s/.test(arg)) return false;
		if (!endOfOptions && arg === "--") {
			endOfOptions = true;
			continue;
		}
		if (!endOfOptions && arg.startsWith("-")) {
			if (name === "curl") {
				if (CURL_SAFE_LONG_FLAGS.has(arg) || /^-[sSfL]+$/.test(arg)) continue;
				return false;
			}
			if (name === "wget") {
				if (arg === "-q" || arg === "--quiet" || arg === "-nv" || arg === "--no-verbose") continue;
				if (arg === "-O-" || arg === "-qO-" || arg === "--output-document=-") continue;
				if (arg === "-O" || arg === "-qO" || arg === "--output-document") {
					if (args[++i]?.text !== "-") return false;
					continue;
				}
				return false;
			}
			if (name === "fetch") {
				if (arg === "-q" || arg === "-o-" || arg === "-qo-") continue;
				if (arg === "-o" || arg === "-qo") {
					if (args[++i]?.text !== "-") return false;
					continue;
				}
				return false;
			}
			return false;
		}
		if (!EVAL_HTTP_URL.test(arg)) return false;
		urlCount += 1;
	}
	return urlCount > 0;
}

function isSafeSshAgentArgs(args: readonly CommandWord[]): boolean {
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i]!.text;
		if (!arg.startsWith("-") || arg === "-" || arg === "--") return false;
		for (let pos = 1; pos < arg.length; pos += 1) {
			const flag = arg[pos]!;
			if (flag === "s" || flag === "c") continue;
			if (flag === "t") {
				const attached = arg.slice(pos + 1);
				const value = attached !== "" ? attached : args[++i]?.text;
				if (!value || !/^\d+$/.test(value)) return false;
				break;
			}
			if (flag === "a") {
				const attached = arg.slice(pos + 1);
				const value = attached !== "" ? attached : args[++i]?.text;
				if (!value || !EVAL_SAFE_SSH_AGENT_SOCKET.test(value)) return false;
				break;
			}
			return false;
		}
	}
	return true;
}

function isSafeEnvProducerArgs(
	args: readonly CommandWord[],
	options: {
		readonly allowDash?: boolean;
		readonly allowShellFlag?: boolean;
		readonly booleanFlags?: ReadonlySet<string>;
	} = {},
): boolean {
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i]!.text;
		if (arg === "" || EVAL_UNSAFE_ARG_CHARS.test(arg)) return false;
		if (EVAL_SAFE_SHELL_NAMES.has(arg)) continue;
		if (options.allowDash && arg === "-") continue;
		if (options.booleanFlags?.has(arg)) continue;
		if (options.allowShellFlag) {
			if (arg === "-s" || arg === "--shell") {
				const shell = args[++i]?.text;
				if (!shell || !EVAL_SAFE_SHELL_NAMES.has(shell)) return false;
				continue;
			}
			if (arg.startsWith("--shell=")) {
				if (!EVAL_SAFE_SHELL_NAMES.has(arg.slice("--shell=".length))) return false;
				continue;
			}
		}
		return false;
	}
	return true;
}

function isSafeEvalSubstitutionProducer(subBody: string, env: NodeJS.ProcessEnv): boolean {
	const subSubsts: string[] = [];
	const subState: CommandSpanState = {};
	const spans = splitCommandSpans(subBody, true, "posix", subSubsts, subState);
	if (subState.unclosed || subSubsts.length > 0 || spans.length !== 1) return false;
	const home = resolveGuardHome(env);
	const raw = splitCommandWords(spans[0]!.text, "posix");
	const words: CommandWord[] = [];
	for (let i = 0; i < raw.length; i += 1) {
		const word = raw[i]!;
		if (!word.quotedStart && POSIX_REDIRECT_WORD.test(word.text)) {
			// Permit silencing stderr (`2>/dev/null`); reject any other redirect/heredoc.
			if (word.text === "2>/dev/null") continue;
			if (word.text === "2>" && raw[i + 1]?.text === "/dev/null") {
				i += 1;
				continue;
			}
			return false;
		}
		const resolved = expandWord(word, home, env);
		words.push({
			text: resolved.text,
			...(word.quotedStart ? { quotedStart: true as const } : {}),
			...(word.unquotedExpansion ? { unquotedExpansion: true as const } : {}),
			...(word.hasCommandSubstitution ? { hasCommandSubstitution: true as const } : {}),
			literal: word.literal,
		});
	}
	const head = words[0];
	if (!head || head.unquotedExpansion || /[$`~=]/.test(head.text)) return false;
	const name = basename(head.text);
	const args = words.slice(1);
	if (EVAL_NETWORK_FETCHERS.has(name)) return isSafeNetworkFetcherArgs(name, args);
	if (name === "ssh-agent") return isSafeSshAgentArgs(args);
	if (name === "direnv") {
		return (
			(args[0]?.text === "hook" || args[0]?.text === "export") &&
			args.length === 2 &&
			EVAL_SAFE_SHELL_NAMES.has(args[1]!.text)
		);
	}
	if (name === "brew") return args[0]?.text === "shellenv" && isSafeEnvProducerArgs(args.slice(1));
	if (name === "fnm") {
		return (
			args[0]?.text === "env" &&
			isSafeEnvProducerArgs(args.slice(1), { allowShellFlag: true, booleanFlags: FNM_SAFE_FLAGS })
		);
	}
	if (name === "opam") {
		return args[0]?.text === "env" && isSafeEnvProducerArgs(args.slice(1), { booleanFlags: OPAM_SAFE_FLAGS });
	}
	if (name === "mise") {
		return (
			(args[0]?.text === "activate" || args[0]?.text === "hook-env") &&
			isSafeEnvProducerArgs(args.slice(1), { allowShellFlag: true, booleanFlags: MISE_SAFE_FLAGS })
		);
	}
	if (name === "poetry") return args.length === 2 && args[0]?.text === "env" && args[1]?.text === "activate";
	if (name === "dircolors") return args.length === 0 || (args.length === 1 && DIRCOLORS_SAFE_FLAGS.has(args[0]!.text));
	if (EVAL_INIT_SUBCOMMAND_PRODUCERS.has(name)) {
		if (args[0]?.text !== "init") return false;
		if (name === "zoxide") return isSafeEnvProducerArgs(args.slice(1), { booleanFlags: ZOXIDE_SAFE_FLAGS });
		if (name === "starship") return isSafeEnvProducerArgs(args.slice(1), { booleanFlags: STARSHIP_SAFE_FLAGS });
		return isSafeEnvProducerArgs(args.slice(1), { allowDash: true, booleanFlags: ENV_INIT_SAFE_FLAGS });
	}
	if (name === "conda" || name === "mamba" || name === "micromamba") {
		const first = args[0]?.text ?? "";
		if (args[1]?.text !== "hook") return false;
		if (first === "shell") return isSafeEnvProducerArgs(args.slice(2), { allowShellFlag: true });
		if (first.startsWith("shell.") && EVAL_SAFE_SHELL_NAMES.has(first.slice("shell.".length))) {
			return isSafeEnvProducerArgs(args.slice(2), { allowShellFlag: true });
		}
		return false;
	}
	return false;
}

function wholeCommandSubstitutionBody(text: string): string | undefined {
	if (text.startsWith("$(")) {
		const end = commandSubstitutionEnd(text, 1, "posix");
		return end === text.length ? text.slice(2, -1) : undefined;
	}
	if (text.startsWith("`")) {
		const end = backtickEnd(text, 1);
		return end === text.length - 1 ? text.slice(1, -1).replace(/\\([$\\`])/g, "$1") : undefined;
	}
	return undefined;
}

function slicedScriptWord(arg: CommandWord, text: string): CommandWord {
	return {
		text,
		...(arg.hasCommandSubstitution ? { hasCommandSubstitution: true as const } : {}),
		...(arg.literal !== undefined ? { literal: arg.literal } : {}),
	};
}

function extractFishScripts(args: readonly CommandWord[]): CommandWord[] {
	const scripts: CommandWord[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		const text = arg.text;
		if (text === "--") break;
		if (!text.startsWith("-") || text === "-") continue;
		if (text.startsWith("--")) {
			const equals = text.indexOf("=");
			const flag = equals === -1 ? text : text.slice(0, equals);
			const isScript =
				(flag.length >= 4 && "--command".startsWith(flag)) ||
				(flag.length >= 5 && "--init-command".startsWith(flag));
			if (!isScript) continue;
			if (equals !== -1) scripts.push(slicedScriptWord(arg, text.slice(equals + 1)));
			else if (i + 1 < args.length) scripts.push(args[++i]!);
			continue;
		}
		for (let pos = 1; pos < text.length; pos++) {
			const flag = text[pos]!;
			if ("dfopP".includes(flag)) {
				if (pos === text.length - 1) i++;
				break;
			}
			if (flag === "c" || flag === "C") {
				const attached = text.slice(pos + 1);
				if (attached) scripts.push(slicedScriptWord(arg, attached));
				else {
					if (args[i + 1]?.text === "--") i++;
					if (i + 1 < args.length) scripts.push(args[++i]!);
				}
				break;
			}
		}
	}
	return scripts;
}

function extractNuScripts(args: readonly CommandWord[]): CommandWord[] {
	const scripts: CommandWord[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		const text = arg.text;
		if (text === "--") break;
		if (!text.startsWith("-") || text === "-") continue;
		if (text.startsWith("--")) {
			const equals = text.indexOf("=");
			const flag = equals === -1 ? text : text.slice(0, equals);
			if (flag === "--commands" || flag === "--execute") {
				if (equals !== -1) scripts.push(slicedScriptWord(arg, text.slice(equals + 1)));
				else if (i + 1 < args.length) scripts.push(args[++i]!);
			}
			continue;
		}
		for (let pos = 1; pos < text.length; pos++) {
			const flag = text[pos]!;
			if (flag === "c" || flag === "e") {
				const attached = text.slice(pos + 1);
				if (attached) scripts.push(slicedScriptWord(arg, attached));
				else {
					if (args[i + 1]?.text === "--") i++;
					if (i + 1 < args.length) scripts.push(args[++i]!);
				}
				break;
			}
		}
	}
	return scripts;
}

interface ParsedSuInvocation {
	readonly scripts: CommandWord[];
	readonly shell?: string;
	readonly tailArgs: CommandWord[];
}

function parseSuInvocation(args: readonly CommandWord[]): ParsedSuInvocation {
	const scripts: CommandWord[] = [];
	let shell: string | undefined;
	let tailArgs: CommandWord[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		const text = arg.text;
		if (text === "--") {
			tailArgs = args.slice(i + 1);
			break;
		}
		if (!text.startsWith("-") || text === "-") continue;
		if (text.startsWith("--")) {
			const equals = text.indexOf("=");
			const flag = equals === -1 ? text : text.slice(0, equals);
			const inline = equals === -1 ? undefined : text.slice(equals + 1);
			if (flag.length >= 4 && "--shell".startsWith(flag)) {
				shell = inline ?? args[++i]?.text;
				continue;
			}
			if (
				(flag.length >= 3 && "--group".startsWith(flag)) ||
				(flag.length >= 6 && "--supp-group".startsWith(flag)) ||
				(flag.length >= 3 && "--whitelist-environment".startsWith(flag))
			) {
				if (inline === undefined) i++;
				continue;
			}
			const isScript =
				(flag.length >= 3 && "--command".startsWith(flag)) ||
				(flag.length >= 4 && "--session-command".startsWith(flag));
			if (!isScript) continue;
			if (inline !== undefined) scripts.push(slicedScriptWord(arg, inline));
			else if (i + 1 < args.length) scripts.push(args[++i]!);
			continue;
		}
		for (let pos = 1; pos < text.length; pos++) {
			const flag = text[pos]!;
			if (flag === "s") {
				const attached = text.slice(pos + 1);
				shell = attached || args[++i]?.text;
				break;
			}
			if ("gGw".includes(flag)) {
				if (pos === text.length - 1) i++;
				break;
			}
			if (flag === "c") {
				const attached = text.slice(pos + 1);
				if (attached) scripts.push(slicedScriptWord(arg, attached));
				else if (i + 1 < args.length) scripts.push(args[++i]!);
				break;
			}
		}
	}
	return { scripts, shell, tailArgs };
}

function wholeVariableName(word: CommandWord): string | undefined {
	if (word.literal) return undefined;
	return (
		/^\$([A-Za-z_][A-Za-z0-9_]*)$/.exec(word.text)?.[1] ?? /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(word.text)?.[1]
	);
}

function extractDynamicScriptArgs(
	args: readonly CommandWord[],
	syntax: ShellSyntax,
): { opaque: boolean; scripts: { word: CommandWord; syntax: ShellSyntax }[] } {
	const scripts: { word: CommandWord; syntax: ShellSyntax }[] = [];
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i]!;
		const text = arg.text;
		if (text === "--" && syntax !== "cmd") break;
		if (isEncodedCommand(arg)) return { opaque: true, scripts };
		if (syntax === "posix") {
			if (text.startsWith("--")) {
				const equals = text.indexOf("=");
				const flag = equals === -1 ? text : text.slice(0, equals);
				const isScript =
					(flag.length >= 4 && "--command".startsWith(flag)) ||
					flag === "--commands" ||
					flag === "--session-command" ||
					flag === "--init-command" ||
					flag === "--execute";
				if (isScript) {
					if (equals !== -1)
						scripts.push({ word: slicedScriptWord(arg, text.slice(equals + 1)), syntax: "posix" });
					else if (i + 1 < args.length) scripts.push({ word: args[++i]!, syntax: "posix" });
				}
				continue;
			}
			if (SCRIPT_FLAG.test(text) || text === "-C") {
				let first = i + 1;
				if (/[oO]$/.test(text)) first += 1;
				while (first < args.length && /^[-+][a-zA-Z]+$/.test(args[first]!.text)) {
					if (/^[-+][a-zA-Z]*[oO]$/.test(args[first]!.text)) first += 1;
					first += 1;
				}
				if (args[first]?.text === "--" || args[first]?.text === "-") first += 1;
				if (first < args.length) {
					scripts.push({ word: args[first]!, syntax: "posix" });
					i = first;
				}
				continue;
			}
			if (/^-[cC].+/.test(text) && !/^-[a-zA-Z]+$/.test(text)) {
				scripts.push({ word: slicedScriptWord(arg, text.slice(2)), syntax: "posix" });
				continue;
			}
		}
		if (POWERSHELL_SCRIPT_FLAG.test(text) && i + 1 < args.length) {
			const tailWords = args.slice(i + 1);
			scripts.push({
				word: {
					text: tailWords.map(w => w.text).join(" "),
					...(tailWords.some(w => w.hasCommandSubstitution) ? { hasCommandSubstitution: true as const } : {}),
				},
				syntax: "powershell",
			});
			break;
		}
		if (CMD_SCRIPT_FLAG.test(text) && i + 1 < args.length) {
			const tailWords = args.slice(i + 1);
			scripts.push({
				word: {
					text: tailWords.map(w => w.text).join(" "),
					...(tailWords.some(w => w.hasCommandSubstitution) ? { hasCommandSubstitution: true as const } : {}),
				},
				syntax: "cmd",
			});
			break;
		}
	}
	return { opaque: false, scripts };
}

const MAX_CARRIED_SCRIPT_EXPANSIONS = 16;

function expandCarriedScriptText(
	script: string,
	env: NodeJS.ProcessEnv,
	carried?: ReadonlyMap<string, CarriedVarEntry>,
): { opaque: true } | { opaque: false; texts: string[]; values: string[] } {
	if (!script.includes("$")) return { opaque: false, texts: [script], values: [] };
	const varChoices = new Map<string, readonly string[]>();
	const referencedValues: string[] = [];
	const pattern = /\$\{([A-Za-z_][A-Za-z0-9_]*)([^}]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;
	for (const match of script.matchAll(pattern)) {
		const bracedName = match[1];
		const bracedRest = match[2] ?? "";
		const bareName = match[3];
		const name = bracedName ?? bareName;
		if (!name) continue;
		const entry = carried?.get(name);
		if (entry) {
			if (bracedRest !== "" || entry.opaque || entry.values.size === 0) return { opaque: true };
			if (!varChoices.has(name)) {
				const vals = [...entry.values];
				varChoices.set(name, vals);
				referencedValues.push(...vals);
			}
			continue;
		}
		if (bracedRest === "" && !SHELL_MAINTAINED_VARIABLES.has(name)) {
			const ambient = env[name];
			if (ambient !== undefined && !isQuietlySubstitutable(ambient) && !varChoices.has(name)) {
				varChoices.set(name, [ambient]);
				referencedValues.push(ambient);
			}
		}
	}
	if (varChoices.size === 0) return { opaque: false, texts: [script], values: [] };
	let combinations: Map<string, string>[] = [new Map<string, string>()];
	for (const [name, vals] of varChoices) {
		if (combinations.length * vals.length > MAX_CARRIED_SCRIPT_EXPANSIONS) return { opaque: true };
		const next: Map<string, string>[] = [];
		for (const combo of combinations) {
			for (const val of vals) {
				const copy = new Map(combo);
				copy.set(name, val);
				next.push(copy);
			}
		}
		combinations = next;
	}
	const texts = combinations.map(combo =>
		script.replace(
			/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)(?![A-Za-z0-9_])/g,
			(whole, braced: string | undefined, bare: string | undefined) => {
				const name = braced ?? bare;
				if (name !== undefined && combo.has(name)) return combo.get(name)!;
				return whole;
			},
		),
	);
	return { opaque: false, texts, values: referencedValues };
}

function inspectScriptWord(
	scriptWord: CommandWord,
	env: NodeJS.ProcessEnv,
	syntax: ShellSyntax,
	depth: number,
	findAction: boolean,
	carried?: ReadonlyMap<string, CarriedVarEntry>,
	inEval = false,
	childCarried?: ReadonlyMap<string, CarriedVarEntry>,
	ignoreOpaque = false,
): string | undefined {
	if (scriptWord.hasCommandSubstitution) return ignoreOpaque ? undefined : OPAQUE_SHELL_DENIAL;
	const innerCarried = childCarried ?? carried;
	if (syntax === "posix" && !scriptWord.literal) {
		const expanded = expandCarriedScriptText(scriptWord.text, env, carried);
		if (expanded.opaque) return ignoreOpaque ? undefined : OPAQUE_SHELL_DENIAL;
		for (const val of expanded.values) {
			const valueDenial = recursiveDeleteInText(
				val,
				env,
				syntax,
				depth + 1,
				findAction,
				undefined,
				false,
				ignoreOpaque,
			);
			if (valueDenial === RECURSIVE_DELETE_DENIAL) return valueDenial;
		}
		for (const text of expanded.texts) {
			const denial = recursiveDeleteInText(
				text,
				env,
				syntax,
				depth + 1,
				findAction,
				innerCarried,
				inEval,
				ignoreOpaque,
			);
			if (denial) return denial;
		}
		return undefined;
	}
	return recursiveDeleteInText(
		scriptWord.text,
		env,
		syntax,
		depth + 1,
		findAction,
		innerCarried,
		inEval,
		ignoreOpaque,
	);
}

function recursiveDeleteInArgv(
	words: readonly CommandWord[],
	env: NodeJS.ProcessEnv,
	syntax: ShellSyntax,
	depth: number,
	findAction = false,
	carried?: ReadonlyMap<string, CarriedVarEntry>,
	inEval = false,
	childCarried?: ReadonlyMap<string, CarriedVarEntry>,
	ignoreOpaque = false,
): string | undefined {
	if (depth > MAX_INTERPRETED_SHELL_DEPTH) return ignoreOpaque ? undefined : OPAQUE_SHELL_DENIAL;
	const unwrapped = unwrapCommandWords(words, syntax);
	if (!unwrapped) return ignoreOpaque ? undefined : OPAQUE_SHELL_DENIAL;
	const command = unwrapped.words;
	if (unwrapped.shellTail && command.length > 0 && command.some(word => /[\s;&|\n$`]/.test(word.text))) {
		if (command.some(word => word.hasCommandSubstitution)) return ignoreOpaque ? undefined : OPAQUE_SHELL_DENIAL;
		const tailScript = command.map(word => word.text).join(" ");
		const denial = recursiveDeleteInText(
			tailScript,
			env,
			"posix",
			depth + 1,
			findAction,
			childCarried ?? carried,
			inEval,
			ignoreOpaque,
		);
		if (denial) return denial;
	}
	const headWord = command[0];
	const executable = (headWord?.text ?? "").replace(/^@/, "");
	const attached = syntax === "cmd" ? /^(rd|rmdir|del|erase)(\/.*)$/i.exec(executable) : undefined;
	const name = processCommandName(attached?.[1] ?? executable);
	const args = command.slice(1);
	if (attached) args.unshift({ text: attached[2]! });
	const hasSubInExecutable =
		syntax === "posix" &&
		headWord !== undefined &&
		!headWord.literal &&
		(executable.includes("$(") || executable.includes("`"));
	if (hasSubInExecutable) {
		if (!ignoreOpaque || findAction || hasRecursiveDeleteArgs(args, syntax)) return OPAQUE_SHELL_DENIAL;
	}
	const dynamicExecutable =
		(syntax === "cmd" && /%[^%]+%|![^!]+!/.test(executable)) ||
		(/^[$`]/.test(executable) && args[0]?.text !== "=") ||
		(syntax === "posix" && inEval && headWord !== undefined && !headWord.literal && EXPANSION.test(executable));
	if (dynamicExecutable) {
		if (findAction || hasRecursiveDeleteArgs(args, syntax)) return OPAQUE_SHELL_DENIAL;
		const dynamicScripts = extractDynamicScriptArgs(args, syntax);
		if (dynamicScripts.opaque && !ignoreOpaque) return OPAQUE_SHELL_DENIAL;
		for (const item of dynamicScripts.scripts) {
			const denial = inspectScriptWord(
				item.word,
				env,
				item.syntax,
				depth,
				findAction,
				carried,
				false,
				childCarried,
				ignoreOpaque,
			);
			if (denial) return denial;
		}
		if (syntax === "posix" && headWord && carried) {
			const varName = wholeVariableName(headWord);
			if (varName !== undefined) {
				const entry = carried.get(varName);
				if (entry) {
					if (entry.opaque && !ignoreOpaque && (inEval || args.length === 0 || !headWord.quotedStart)) {
						return OPAQUE_SHELL_DENIAL;
					}
					for (const val of entry.values) {
						if (!headWord.quotedStart) {
							const expandedWords = [...splitCommandWords(val, "posix"), ...args];
							const denial = recursiveDeleteInArgv(
								expandedWords,
								env,
								"posix",
								depth + 1,
								findAction,
								carried,
								inEval,
								childCarried,
								ignoreOpaque,
							);
							if (denial) return denial;
						} else {
							const denial = recursiveDeleteInArgv(
								[{ text: val, quotedStart: true as const }, ...args],
								env,
								"posix",
								depth + 1,
								findAction,
								carried,
								inEval,
								childCarried,
								ignoreOpaque,
							);
							if (denial) return denial;
							if (args.length === 0) {
								const textDenial = recursiveDeleteInText(
									val,
									env,
									"posix",
									depth + 1,
									findAction,
									carried,
									inEval,
									ignoreOpaque,
								);
								if (textDenial) return textDenial;
							}
						}
					}
					return undefined;
				}
			}
		}
		if (syntax === "posix" && (inEval || args.length === 0)) {
			return ignoreOpaque ? undefined : OPAQUE_SHELL_DENIAL;
		}
	}
	if (findAction && (RECURSIVE_DELETE_COMMANDS.has(name) || Object.hasOwn(POWERSHELL_REMOVE, name)))
		return RECURSIVE_DELETE_DENIAL;
	if (name === "find") return findActionDenial(args, env, depth, ignoreOpaque);
	const nativeRm = name === "rm" && /\.exe$/i.test(executable);
	if (isDirectRecursiveDelete(name, args, nativeRm ? "posix" : syntax)) return RECURSIVE_DELETE_DENIAL;
	if (syntax === "posix" && name === "rm" && carried) {
		for (const arg of args) {
			if (arg.text === "--") break;
			const varName = wholeVariableName(arg);
			if (varName === undefined) continue;
			const entry = carried.get(varName);
			if (!entry) continue;
			if (entry.opaque && arg.unquotedExpansion && !ignoreOpaque) return OPAQUE_SHELL_DENIAL;
			for (const val of entry.values) {
				const extraArgs = arg.unquotedExpansion
					? splitCommandWords(val, "posix")
					: [{ text: val, quotedStart: true as const }];
				if (isDirectRecursiveDelete("rm", extraArgs, "posix")) return RECURSIVE_DELETE_DENIAL;
			}
		}
	}
	if (syntax === "powershell" && (name === "iex" || name === "invoke-expression")) {
		return ignoreOpaque ? undefined : OPAQUE_SHELL_DENIAL;
	}
	if (name === "su") {
		const parsedSu = parseSuInvocation(args);
		for (const script of parsedSu.scripts) {
			const denial = inspectScriptWord(
				script,
				env,
				"posix",
				depth,
				findAction,
				carried,
				false,
				childCarried,
				ignoreOpaque,
			);
			if (denial) return denial;
		}
		if (parsedSu.tailArgs.length > 0) {
			const shellWord: CommandWord = { text: parsedSu.shell ?? "sh" };
			const tailDenial = recursiveDeleteInArgv(
				[shellWord, ...parsedSu.tailArgs],
				env,
				"posix",
				depth + 1,
				findAction,
				carried,
				false,
				childCarried,
				ignoreOpaque,
			);
			if (tailDenial) return tailDenial;
			const extraScripts = extractDynamicScriptArgs(parsedSu.tailArgs, "posix");
			if (extraScripts.opaque && !ignoreOpaque) return OPAQUE_SHELL_DENIAL;
			for (const item of extraScripts.scripts) {
				const denial = inspectScriptWord(
					item.word,
					env,
					item.syntax,
					depth,
					findAction,
					carried,
					false,
					childCarried,
					ignoreOpaque,
				);
				if (denial) return denial;
			}
		}
		return undefined;
	}
	if (name === "fish") {
		for (const script of extractFishScripts(args)) {
			const denial = inspectScriptWord(
				script,
				env,
				"posix",
				depth,
				findAction,
				carried,
				false,
				childCarried,
				ignoreOpaque,
			);
			if (denial) return denial;
		}
		return undefined;
	}
	if (name === "nu") {
		for (const script of extractNuScripts(args)) {
			const denial = inspectScriptWord(
				script,
				env,
				"posix",
				depth,
				findAction,
				carried,
				false,
				childCarried,
				ignoreOpaque,
			);
			if (denial) return denial;
		}
		return undefined;
	}
	const shape = INTERPRETED_SCRIPT_COMMANDS.get(name);
	const innerSyntax = name === "cmd" ? "cmd" : name === "powershell" || name === "pwsh" ? "powershell" : "posix";
	if (!shape && innerSyntax === "posix") return undefined;
	const tail = (from: number) =>
		args
			.slice(from)
			.map(arg => arg.text)
			.join(" ");
	let scriptWord: CommandWord | undefined;
	if (innerSyntax === "cmd") {
		for (const [i, arg] of args.entries()) {
			const flag = /^\/(?:\/|(?:[adqsuxy]|t:[0-9a-f]{1,2}|[efv](?::(?:on|off))?)\/)*[ckr]/i.exec(arg.text);
			if (!flag) continue;
			const inline = arg.text.slice(flag[0].length);
			// Direct argv can retain the outer quotes stripped by cmd.
			const text = ((inline ? `${inline} ` : "") + tail(i + 1)).trim().replace(/^"([\s\S]*)"$/, "$1");
			const hasSub =
				arg.hasCommandSubstitution === true || args.slice(i + 1).some(item => item.hasCommandSubstitution === true);
			scriptWord = { text, ...(hasSub ? { hasCommandSubstitution: true as const } : {}) };
			break;
		}
	} else if (innerSyntax === "powershell") {
		for (let i = 0; i < args.length; i++) {
			const arg = args[i]!;
			if (isEncodedCommand(arg)) return ignoreOpaque ? undefined : OPAQUE_SHELL_DENIAL;
			if (POWERSHELL_SCRIPT_FLAG.test(arg.text)) {
				const tailWords = args.slice(i + 1);
				scriptWord = {
					text: tail(i + 1),
					...(tailWords.some(item => item.hasCommandSubstitution)
						? { hasCommandSubstitution: true as const }
						: {}),
				};
				break;
			}
			if (powerShellFlagName(arg.text) === "file") break;
			if (powerShellValueFlag(arg.text)) i++;
			else if (name === "powershell" && !/^[-/]/.test(arg.text)) {
				const tailWords = args.slice(i);
				scriptWord = {
					text: tail(i),
					...(tailWords.some(item => item.hasCommandSubstitution)
						? { hasCommandSubstitution: true as const }
						: {}),
				};
				break;
			}
		}
	} else if (shape === "nextWord") {
		const first = args[0]?.text === "--" ? 1 : 0;
		if (name === "eval" && args.length - first === 1) {
			const subBody = wholeCommandSubstitutionBody(args[first]!.text);
			if (subBody !== undefined) {
				const innerDenial = recursiveDeleteInText(
					subBody,
					env,
					"posix",
					depth + 1,
					findAction,
					undefined,
					false,
					ignoreOpaque,
				);
				if (innerDenial) return innerDenial;
				if (isSafeEvalSubstitutionProducer(subBody, env)) return undefined;
				return ignoreOpaque ? undefined : OPAQUE_SHELL_DENIAL;
			}
		}
		if (name === "eval") {
			const evalArgs = args.slice(first);
			if (evalArgs.some(arg => arg.hasCommandSubstitution)) return ignoreOpaque ? undefined : OPAQUE_SHELL_DENIAL;
			scriptWord =
				evalArgs.length === 1
					? evalArgs[0]
					: {
							text: tail(first),
							literal: evalArgs.every(arg => arg.literal === true),
						};
		} else {
			scriptWord = args[first];
		}
	} else {
		const flag = args.findIndex(arg => SCRIPT_FLAG.test(arg.text));
		if (flag < 0) return undefined;
		let first = flag + 1;
		if (/[oO]$/.test(args[flag]!.text)) first++;
		while (first < args.length && /^[-+][a-zA-Z]+$/.test(args[first]!.text)) {
			if (/^[-+][a-zA-Z]*[oO]$/.test(args[first]!.text)) first++;
			first++;
		}
		if (args[first]?.text === "--" || args[first]?.text === "-") first++;
		scriptWord = args[first];
	}
	if (!scriptWord?.text) return undefined;
	return inspectScriptWord(
		scriptWord,
		env,
		innerSyntax,
		depth,
		findAction,
		carried,
		name === "eval",
		childCarried,
		ignoreOpaque,
	);
}

function recordCarriedValue(carried: Map<string, CarriedVarEntry>, name: string, value: string | undefined): void {
	let entry = carried.get(name);
	if (!entry) {
		entry = { values: new Set<string>(), opaque: false };
		carried.set(name, entry);
	}
	if (value === undefined) entry.opaque = true;
	else entry.values.add(value);
}

const PROSE_ASSIGNMENT_TOKEN = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/;
const PROSE_ALLOWED_BIN_PREFIX = /^(?:\/bin\/|\/usr\/bin\/|\/usr\/local\/bin\/|\/opt\/homebrew\/bin\/)/;
const PROSE_SIBLING_SIMPLE_COMMANDS = new Set([
	"ls",
	"wc",
	"head",
	"tail",
	"cat",
	"echo",
	"pwd",
	"stat",
	"mkdir",
	"touch",
	"true",
	"false",
	":",
]);
const PROSE_SIBLING_GIT_SUBCOMMANDS = new Set([
	"status",
	"diff",
	"log",
	"add",
	"commit",
	"tag",
	"branch",
	"rev-parse",
	"show",
	"ls-files",
	"check-ignore",
	"describe",
	"shortlog",
]);
const PROSE_SIBLING_GIT_FORBIDDEN_FLAGS = new Set([
	"-c",
	"--config-env",
	"--exec-path",
	"--git-dir",
	"--work-tree",
	"--ext-diff",
	"--textconv",
	"-x",
	"--exec",
	"--upload-pack",
	"--receive-pack",
]);
const PROSE_SIBLING_GH_PR_ACTIONS = new Set([
	"create",
	"edit",
	"comment",
	"view",
	"list",
	"checks",
	"status",
	"diff",
	"review",
	"merge",
]);
const PROSE_SIBLING_GH_ISSUE_ACTIONS = new Set(["create", "edit", "comment", "view", "list", "status"]);
const PROSE_SIBLING_GH_RELEASE_ACTIONS = new Set(["create", "edit", "view", "list"]);
const PROSE_SIBLING_NODE_BLOCKED_FLAGS = new Set([
	"-e",
	"--eval",
	"-p",
	"--print",
	"-r",
	"--require",
	"--import",
	"--loader",
	"--experimental-loader",
	"--run",
	"-c",
	"--check",
	"-",
]);
const PROSE_SIBLING_JS_RUNNER_BLOCKED_FLAGS = new Set([
	"-e",
	"--eval",
	"-p",
	"--print",
	"-r",
	"--require",
	"--preload",
	"-c",
	"--config",
	"--script-shell",
	"-",
]);
const PROSE_SIBLING_BUN_SUBCOMMANDS = new Set(["-v", "--version", "run", "build", "check", "lint", "fmt", "typecheck"]);
const PROSE_SIBLING_PKG_SUBCOMMANDS = new Set(["-v", "--version", "run", "build", "lint", "check", "typecheck"]);
const PROSE_SIBLING_CARGO_SUBCOMMANDS = new Set([
	"-V",
	"--version",
	"check",
	"build",
	"clippy",
	"fmt",
	"doc",
	"metadata",
	"tree",
]);
const PROSE_SAFE_SCRIPT_NAME = /^[A-Za-z0-9][A-Za-z0-9:_-]*$/;
const PROSE_SCRIPT_EXTENSION = /\.(?:[cm]?[jt]sx?|sh|bash)$/i;
const PROSE_JS_MANIFEST_FILES = new Set([
	"package.json",
	"bunfig.toml",
	".npmrc",
	".yarnrc",
	".yarnrc.yml",
	"pnpm-workspace.yaml",
]);
const PROSE_SUB_GIT_COMMANDS = new Set(["git", "/bin/git", "/usr/bin/git"]);
const PROSE_SUB_GH_COMMANDS = new Set(["gh", "/usr/bin/gh", "/usr/local/bin/gh", "/opt/homebrew/bin/gh"]);
const PROSE_SUB_GH_PR_ACTIONS = new Set(["create", "edit", "comment", "review", "merge"]);
const PROSE_SUB_GH_ISSUE_ACTIONS = new Set(["create", "edit", "comment"]);
const PROSE_SUB_GH_RELEASE_ACTIONS = new Set(["create", "edit"]);
const PROSE_SUB_GH_VALUE_FLAGS = new Set(["--body", "-b", "--notes", "-n", "--title", "-t"]);

const PROSE_SIBLING_FD_REDIRECT = /^(?:[12])?>&[12]$/;
const PROSE_SIBLING_DEVNULL_REDIRECT = /^(?:[12]|&)?(?:>>|>\||>)(.*)$/;

function normalizeProsePath(rawPath: string): string {
	const cleaned = rawPath.replaceAll("\\", "/").toLowerCase();
	const leadingSlash = cleaned.startsWith("/");
	const parts: string[] = [];
	for (const part of cleaned.split("/")) {
		if (part === "" || part === ".") continue;
		if (part === ".." && parts.length > 0 && parts.at(-1) !== "..") {
			parts.pop();
			continue;
		}
		parts.push(part);
	}
	return (leadingSlash ? "/" : "") + parts.join("/");
}

function resolveAllowlistedCommandName(word: ParsedShellWord): string | undefined {
	if (word.quotedStart || word.literal || word.hasEscape || word.hasCommandSubstitution || word.unquotedExpansion) {
		return undefined;
	}
	if (/[$`=()]/.test(word.text)) return undefined;
	if (!word.text.includes("/") && !word.text.includes("\\")) return word.text;
	if (word.text.includes("\\")) return undefined;
	if (!PROSE_ALLOWED_BIN_PREFIX.test(word.text)) return undefined;
	return word.text.slice(word.text.lastIndexOf("/") + 1);
}

interface ProseWrittenTargets {
	readonly normalized: Set<string>;
	readonly basenames: Set<string>;
	readonly stems: Set<string>;
	readonly parentDirs: Set<string>;
	touchesGitDir: boolean;
	touchesJsManifest: boolean;
	touchesCargoManifest: boolean;
}

function recordProseWrittenTarget(targets: ProseWrittenTargets, rawTarget: string): void {
	const normalized = normalizeProsePath(rawTarget);
	if (normalized === "") return;
	targets.normalized.add(normalized);
	const slash = normalized.lastIndexOf("/");
	const base = normalized.slice(slash + 1);
	if (base !== "") {
		targets.basenames.add(base);
		const stem = base.replace(PROSE_SCRIPT_EXTENSION, "");
		if (stem !== "") targets.stems.add(stem);
	}
	if (slash > 0) {
		targets.parentDirs.add(normalized.slice(0, slash));
	}
	if (isSensitiveProsePath(normalized)) {
		targets.touchesGitDir = true;
	}
	if (PROSE_JS_MANIFEST_FILES.has(base)) {
		targets.touchesJsManifest = true;
	}
	if (
		base === "cargo.toml" ||
		base === "build.rs" ||
		normalized === ".cargo" ||
		normalized.startsWith(".cargo/") ||
		normalized.includes("/.cargo/")
	) {
		targets.touchesCargoManifest = true;
	}
}

function argumentReferencesWrittenTarget(argText: string, written: ProseWrittenTargets): boolean {
	if (written.normalized.size === 0) return false;
	const eq = argText.indexOf("=");
	const candidates = eq === -1 ? [argText] : [argText, argText.slice(eq + 1)];
	for (const candidate of candidates) {
		if (candidate === "") continue;
		if (candidate === "." || candidate === "./") return true;
		const normalized = normalizeProsePath(candidate);
		if (written.normalized.has(normalized) || written.parentDirs.has(normalized)) return true;
		const base = normalized.slice(normalized.lastIndexOf("/") + 1);
		if (base !== "") {
			if (written.basenames.has(base) || written.stems.has(base)) return true;
			const stem = base.replace(PROSE_SCRIPT_EXTENSION, "");
			if (stem !== "" && written.stems.has(stem)) return true;
		}
	}
	return false;
}

function collectProseSinkWrittenTargets(spanText: string, targets: ProseWrittenTargets): void {
	const words = splitCommandWords(spanText, "posix");
	let sinkKind: "cat" | "tee" | undefined;
	for (let i = 0; i < words.length; i += 1) {
		const word = words[i]!;
		if (!word.quotedStart && !word.hasEscape && POSIX_REDIRECT_WORD.test(word.text)) {
			const heredocMatch = PROSE_SINK_HEREDOC_REDIRECT.exec(word.text);
			if (heredocMatch) {
				if (!heredocMatch[1]) i += 1;
				continue;
			}
			const fileRedirect = PROSE_SINK_FILE_REDIRECT.exec(word.text);
			if (fileRedirect) {
				const target = fileRedirect[1] || words[++i]?.text || "";
				if (target) recordProseWrittenTarget(targets, target);
			}
			continue;
		}
		if (sinkKind === undefined) {
			if (PROSE_SINK_CAT_COMMANDS.has(word.text)) sinkKind = "cat";
			else if (PROSE_SINK_TEE_COMMANDS.has(word.text)) sinkKind = "tee";
			continue;
		}
		if (sinkKind === "tee" && !word.text.startsWith("-")) {
			recordProseWrittenTarget(targets, word.text);
		}
	}
}

function isAllowedProseSiblingSpan(raw: readonly ParsedShellWord[], written: ProseWrittenTargets): boolean {
	const nonRedirectWords: ParsedShellWord[] = [];
	for (let i = 0; i < raw.length; i += 1) {
		const word = raw[i]!;
		if (word.hasCommandSubstitution) return false;
		if (!word.quotedStart && PROSE_ASSIGNMENT_TOKEN.test(word.text)) return false;
		if (!word.quotedStart && (word.text === "{" || word.text === "}" || word.text === "!")) return false;
		if (!word.quotedStart && POSIX_REDIRECT_WORD.test(word.text)) {
			if (word.hasEscape) return false;
			if (PROSE_SIBLING_FD_REDIRECT.test(word.text)) continue;
			const devNullRedirect = PROSE_SIBLING_DEVNULL_REDIRECT.exec(word.text);
			if (!devNullRedirect) return false;
			const targetWord = devNullRedirect[1] ? word : raw[++i];
			if (!targetWord || targetWord.hasEscape || targetWord.hasCommandSubstitution) return false;
			const target = devNullRedirect[1] || targetWord.text;
			if (normalizeProsePath(target) !== "/dev/null") return false;
			continue;
		}
		if (word.hasEscape) return false;
		nonRedirectWords.push(word);
	}
	const head = nonRedirectWords[0];
	if (!head) return false;
	const cmdName = resolveAllowlistedCommandName(head);
	if (!cmdName) return false;
	const args = nonRedirectWords.slice(1);
	if (PROSE_SIBLING_SIMPLE_COMMANDS.has(cmdName)) {
		return true;
	}
	if (cmdName === "git") {
		if (written.touchesGitDir) return false;
		let idx = 0;
		while (idx < args.length) {
			const arg = args[idx]!;
			if (arg.text === "--no-pager") {
				idx += 1;
				continue;
			}
			if (arg.text === "-C") {
				const dir = args[idx + 1];
				if (!dir || dir.unquotedExpansion || !isProseSinkPathSafe(dir.text)) return false;
				idx += 2;
				continue;
			}
			break;
		}
		const subcmd = args[idx]?.text;
		if (!subcmd || !PROSE_SIBLING_GIT_SUBCOMMANDS.has(subcmd)) return false;
		for (let i = idx + 1; i < args.length; i += 1) {
			const argText = args[i]!.text;
			const flagName = argText.includes("=") ? argText.slice(0, argText.indexOf("=")) : argText;
			if (PROSE_SIBLING_GIT_FORBIDDEN_FLAGS.has(flagName)) return false;
		}
		return true;
	}
	if (cmdName === "gh") {
		const group = args[0]?.text;
		const action = args[1]?.text;
		return (
			(group === "pr" && action !== undefined && PROSE_SIBLING_GH_PR_ACTIONS.has(action)) ||
			(group === "issue" && action !== undefined && PROSE_SIBLING_GH_ISSUE_ACTIONS.has(action)) ||
			(group === "release" && action !== undefined && PROSE_SIBLING_GH_RELEASE_ACTIONS.has(action)) ||
			(group === "repo" && action === "view") ||
			(group === "run" && (action === "view" || action === "list")) ||
			(group === "auth" && action === "status")
		);
	}
	if (cmdName === "node") {
		if (written.touchesJsManifest || args.length === 0) return false;
		for (const arg of args) {
			if (arg.unquotedExpansion || (!arg.literal && /[$`]/.test(arg.text))) return false;
			const flagName = arg.text.includes("=") ? arg.text.slice(0, arg.text.indexOf("=")) : arg.text;
			if (PROSE_SIBLING_NODE_BLOCKED_FLAGS.has(flagName)) return false;
			if (arg.text.startsWith("-") && !arg.text.startsWith("--") && /[eprc]/.test(arg.text.slice(1))) return false;
			if (argumentReferencesWrittenTarget(arg.text, written)) return false;
		}
		return true;
	}
	if (cmdName === "bun" || cmdName === "npm" || cmdName === "pnpm" || cmdName === "yarn") {
		if (written.touchesJsManifest || args.length === 0) return false;
		const subcmd = args[0]!.text;
		const allowedSubs = cmdName === "bun" ? PROSE_SIBLING_BUN_SUBCOMMANDS : PROSE_SIBLING_PKG_SUBCOMMANDS;
		if (!allowedSubs.has(subcmd)) return false;
		if (subcmd === "run") {
			const scriptName = args[1]?.text;
			if (!scriptName || !PROSE_SAFE_SCRIPT_NAME.test(scriptName)) return false;
			if (argumentReferencesWrittenTarget(scriptName, written)) return false;
		}
		for (const arg of args) {
			if (arg.unquotedExpansion || (!arg.literal && /[$`]/.test(arg.text))) return false;
			const flagName = arg.text.includes("=") ? arg.text.slice(0, arg.text.indexOf("=")) : arg.text;
			if (PROSE_SIBLING_JS_RUNNER_BLOCKED_FLAGS.has(flagName)) return false;
			if (arg.text.startsWith("-") && !arg.text.startsWith("--") && /[eprc]/.test(arg.text.slice(1))) return false;
			if (argumentReferencesWrittenTarget(arg.text, written)) return false;
		}
		return true;
	}
	if (cmdName === "cargo") {
		if (written.touchesCargoManifest || args.length === 0) return false;
		const subcmd = args[0]!.text;
		if (!PROSE_SIBLING_CARGO_SUBCOMMANDS.has(subcmd)) return false;
		for (const arg of args) {
			if (arg.unquotedExpansion || (!arg.literal && /[$`]/.test(arg.text))) return false;
			const flagName = arg.text.includes("=") ? arg.text.slice(0, arg.text.indexOf("=")) : arg.text;
			if (PROSE_SIBLING_JS_RUNNER_BLOCKED_FLAGS.has(flagName)) return false;
			if (argumentReferencesWrittenTarget(arg.text, written)) return false;
		}
		return true;
	}
	return false;
}

/**
 * Strict whole-command allowlist required before ANY quoted heredoc in `command`
 * may be treated as literal prose (`ignoreOpaque = true`). Rejects ALL variable
 * assignments (`NAME=...`, `NAME[...]=...`), unquoted escapes, pipes, process
 * substitutions, here-strings, and compound blocks, and requires EVERY command
 * segment in the script to be either a verified `cat`/`tee` prose-sink heredoc,
 * a verified `git`/`gh` prose-substitution host, or an explicitly allowlisted
 * non-executing sibling command that cannot execute written files.
 */
function passesProseSinkWholeCommandPreChecks(command: string, spans: readonly CommandSpan[]): boolean {
	const written: ProseWrittenTargets = {
		normalized: new Set<string>(),
		basenames: new Set<string>(),
		stems: new Set<string>(),
		parentDirs: new Set<string>(),
		touchesGitDir: false,
		touchesJsManifest: false,
		touchesCargoManifest: false,
	};
	const parsedSpans: { span: CommandSpan; raw: ParsedShellWord[]; isHeredocSink: boolean }[] = [];
	for (const span of spans) {
		const beforeChar = span.start > 0 ? command[span.start - 1] : undefined;
		const afterChar = span.end < command.length ? command[span.end] : undefined;
		if (beforeChar === "(" || beforeChar === ")" || afterChar === "(" || afterChar === ")") return false;
		if (afterChar === "|" && command[span.end + 1] !== "|") return false;
		if (beforeChar === "|" && command[span.start - 2] !== "|") return false;
		const raw = splitCommandWords(span.text, "posix");
		if (raw.length === 0) continue;
		let hasHeredocRedirect = false;
		for (const word of raw) {
			if (!word.quotedStart && PROSE_ASSIGNMENT_TOKEN.test(word.text)) return false;
			if (!word.quotedStart && word.text.startsWith("<<<")) return false;
			if (!word.quotedStart && (word.text === "{" || word.text === "}" || word.text === "!")) return false;
			if (!word.quotedStart && !word.hasEscape && PROSE_SINK_HEREDOC_REDIRECT.test(word.text)) {
				hasHeredocRedirect = true;
			}
		}
		if (hasHeredocRedirect) {
			if (!isProseSinkHeredocSegment(span.text)) return false;
			collectProseSinkWrittenTargets(span.text, written);
			parsedSpans.push({ span, raw, isHeredocSink: true });
			continue;
		}
		parsedSpans.push({ span, raw, isHeredocSink: false });
	}
	for (const entry of parsedSpans) {
		if (entry.isHeredocSink) continue;
		if (entry.raw.some(w => w.hasCommandSubstitution)) {
			if (entry.raw.some(w => w.hasEscape)) return false;
			if (!isAllowedProseSubHostSpan(entry.span.text)) return false;
			const headName = resolveAllowlistedCommandName(entry.raw[0]!);
			if (headName === "git" && written.touchesGitDir) return false;
			continue;
		}
		if (!isAllowedProseSiblingSpan(entry.raw, written)) return false;
	}
	return true;
}

/**
 * Strict allowlist for command-substitution prose hosts: ONLY literal `git`
 * (`commit` / `tag` with `-m` / `--message`) or literal `gh` (`pr` / `issue` /
 * `release` with `--body` / `--notes` / `--title`) where every command
 * substitution in the span sits in the message/body value slot.
 */
function isAllowedProseSubHostSpan(spanText: string): boolean {
	const raw = splitCommandWords(spanText, "posix");
	if (raw.length < 3) return false;
	for (const word of raw) {
		if (word.hasEscape) return false;
		if (!word.quotedStart && POSIX_REDIRECT_WORD.test(word.text)) return false;
	}
	const head = raw[0]!;
	if (
		head.quotedStart ||
		head.literal ||
		head.hasCommandSubstitution ||
		head.unquotedExpansion ||
		/[$`=]/.test(head.text)
	) {
		return false;
	}
	if (PROSE_SUB_GIT_COMMANDS.has(head.text)) {
		let idx = 1;
		while (idx < raw.length) {
			const w = raw[idx]!;
			if (w.hasCommandSubstitution) return false;
			if (w.text === "--no-pager") {
				idx += 1;
				continue;
			}
			if (w.text === "-C") {
				const dir = raw[idx + 1];
				if (!dir || dir.hasCommandSubstitution || !isProseSinkPathSafe(dir.text)) return false;
				idx += 2;
				continue;
			}
			break;
		}
		const subcmd = raw[idx]?.text;
		if (subcmd !== "commit" && subcmd !== "tag") return false;
		for (let i = idx + 1; i < raw.length; i += 1) {
			const w = raw[i]!;
			if (!w.hasCommandSubstitution) continue;
			const prev = raw[i - 1]?.text ?? "";
			const prevIsMessageFlag = prev === "--message" || /^-[a-zA-Z]*m$/.test(prev);
			const inlineMessageFlag = w.text.startsWith("--message=$(") || /^-[a-zA-Z]*m\$\(/.test(w.text);
			if (!prevIsMessageFlag && !inlineMessageFlag) return false;
		}
		return true;
	}
	if (PROSE_SUB_GH_COMMANDS.has(head.text)) {
		const group = raw[1]?.text;
		const action = raw[2]?.text;
		const validPair =
			(group === "pr" && action !== undefined && PROSE_SUB_GH_PR_ACTIONS.has(action)) ||
			(group === "issue" && action !== undefined && PROSE_SUB_GH_ISSUE_ACTIONS.has(action)) ||
			(group === "release" && action !== undefined && PROSE_SUB_GH_RELEASE_ACTIONS.has(action));
		if (!validPair) return false;
		for (let i = 3; i < raw.length; i += 1) {
			const w = raw[i]!;
			if (!w.hasCommandSubstitution) continue;
			const prev = raw[i - 1]?.text ?? "";
			const prevIsAllowed = PROSE_SUB_GH_VALUE_FLAGS.has(prev);
			const inlineAllowed =
				w.text.startsWith("--body=$(") ||
				w.text.startsWith("--notes=$(") ||
				w.text.startsWith("--title=$(") ||
				/^-[bnt]\$\(/.test(w.text);
			if (!prevIsAllowed && !inlineAllowed) return false;
		}
		return true;
	}
	return false;
}

/**
 * True ONLY when a command substitution body is a single bare `cat <<'EOF'...`
 * (or `<<-'EOF'`) quoted heredoc with no pipes, output redirects, or trailing
 * commands.
 */
function isSingleBareCatQuotedHeredoc(sub: string): boolean {
	const trimmedStart = sub.replace(/^[ \t\r\n]+/, "");
	const firstNl = trimmedStart.indexOf("\n");
	if (firstNl === -1) return false;
	const crlfOpener = firstNl > 0 && trimmedStart[firstNl - 1] === "\r";
	const firstLine = (crlfOpener ? trimmedStart.slice(0, firstNl - 1) : trimmedStart.slice(0, firstNl)).trim();
	if (/[\r\n\v\f\u00A0|;&()[\]{}`#>]/.test(firstLine)) return false;
	if (!isProseSinkHeredocSegment(firstLine)) return false;
	const words = splitCommandWords(firstLine, "posix");
	if (!words.some(w => PROSE_SINK_CAT_COMMANDS.has(w.text))) return false;
	const ltIndex = firstLine.indexOf("<<");
	if (ltIndex === -1) return false;
	const opener = parseHeredocOpener(firstLine, ltIndex);
	if (!opener?.quoted) return false;
	const consumed = consumeHeredocBody(trimmedStart, firstNl + 1, opener, crlfOpener);
	if (!consumed.terminated) return false;
	return trimmedStart.slice(consumed.nextPos).trim() === "";
}

function blankProseHeredocRanges(command: string, bodies: readonly QuotedHeredocBody[]): string {
	const ranges = bodies.filter(item => item.proseSink && item.bodyEnd > item.bodyStart);
	if (ranges.length === 0) return command;
	let out = "";
	let cursor = 0;
	for (const range of ranges) {
		if (range.bodyStart < cursor) continue;
		out += command.slice(cursor, range.bodyStart);
		out += command.slice(range.bodyStart, range.bodyEnd).replace(/[^\n]/g, " ");
		cursor = range.bodyEnd;
	}
	out += command.slice(cursor);
	return out;
}

function recursiveDeleteInQuotedHeredocBody(
	body: string,
	env: NodeJS.ProcessEnv,
	syntax: ShellSyntax,
	depth: number,
	findAction: boolean,
	ignoreOpaque: boolean,
	bodyStart = 0,
	parentRestartOffsets?: number[],
	heredocBudget?: HeredocBudget,
	heredocDepth = 0,
	resolvedHome?: string,
): string | undefined {
	let bodyOffset = 0;
	let tailCount = 0;
	// Verified prose-sink bodies (`ignoreOpaque === true`) scan flat (`heredocs = false`)
	// so literal `<<` operators inside Markdown/C++ prose cannot trigger false heredocs
	// or hit heredoc opener caps while literal `rm -rf` commands remain denied.
	const scanHeredocs = !ignoreOpaque;
	while (bodyOffset <= body.length) {
		const slice = bodyOffset === 0 ? body : body.slice(bodyOffset);
		const sliceState: CommandSpanState = { ...(heredocBudget ? { heredocBudget } : {}) };
		const denial = recursiveDeleteInText(
			slice,
			env,
			syntax,
			depth,
			findAction,
			undefined,
			false,
			ignoreOpaque,
			scanHeredocs,
			sliceState,
			ignoreOpaque,
			resolvedHome,
			heredocDepth,
		);
		if (denial) return denial;
		if (parentRestartOffsets && sliceState.heredocRestartOffsets !== undefined) {
			for (const nestedOffset of sliceState.heredocRestartOffsets) {
				parentRestartOffsets.push(bodyStart + bodyOffset + nestedOffset);
			}
		}
		if (sliceState.unclosedQuoteIndex === undefined) break;
		tailCount += 1;
		if (tailCount > MAX_UNCLOSED_QUOTE_TAIL_RESTARTS) break;
		bodyOffset += sliceState.unclosedQuoteIndex + 1;
	}
	return undefined;
}

const MAX_EQUALS_CARRIED_RESTARTS = 16;

function recursiveDeleteInText(
	command: string,
	env: NodeJS.ProcessEnv,
	syntax: ShellSyntax,
	depth: number,
	findAction = false,
	initialCarried?: ReadonlyMap<string, CarriedVarEntry>,
	inEval = false,
	ignoreOpaque = false,
	heredocs = true,
	outSpanState?: CommandSpanState,
	allowProseSink = true,
	resolvedHome?: string,
	heredocDepth = 0,
	condMasked = false,
): string | undefined {
	if (depth > MAX_INTERPRETED_SHELL_DEPTH) return ignoreOpaque ? undefined : OPAQUE_SHELL_DENIAL;
	const home = resolvedHome ?? (syntax === "posix" ? resolveGuardHome(env) : "");
	const substitutions: string[] = [];
	const substitutionSpanIndices: number[] = [];
	const quotedHeredocBodies: QuotedHeredocBody[] = [];
	const heredocBudget = outSpanState?.heredocBudget ?? { openers: 0, exceeded: false };
	const spanState: CommandSpanState = {
		quotedHeredocBodies,
		substitutionSpanIndices,
		heredocBudget,
		...(ignoreOpaque ? { continuePastUnclosed: true } : {}),
		...(outSpanState?.visitedFreshLineStarts !== undefined
			? {
					visitedFreshLineStarts: outSpanState.visitedFreshLineStarts,
					visitedFreshWithEquals: outSpanState.visitedFreshWithEquals,
					absoluteOffset: outSpanState.absoluteOffset,
					stopAtVisitedFresh: outSpanState.stopAtVisitedFresh,
					useEqualsVisitedFresh: outSpanState.useEqualsVisitedFresh,
				}
			: {}),
	};
	const spans = splitCommandSpans(command, syntax !== "cmd", syntax, substitutions, spanState, heredocs, heredocDepth);
	if (outSpanState) {
		if (spanState.unclosedQuoteIndex !== undefined) outSpanState.unclosedQuoteIndex = spanState.unclosedQuoteIndex;
		if (spanState.charsScanned !== undefined) outSpanState.charsScanned = spanState.charsScanned;
		if (spanState.heredocLimitExceeded) outSpanState.heredocLimitExceeded = true;
		if (spanState.heredocRestartOffsets !== undefined) {
			outSpanState.heredocRestartOffsets = spanState.heredocRestartOffsets;
		}
	}
	if ((spanState.heredocLimitExceeded || spanState.unclosed) && !ignoreOpaque) {
		return OPAQUE_SHELL_DENIAL;
	}
	const prosePreChecksPass =
		heredocs &&
		allowProseSink &&
		!inEval &&
		(quotedHeredocBodies.length > 0 || substitutions.length > 0) &&
		(syntax !== "posix" || passesProseSinkWholeCommandPreChecks(command, spans));
	for (let subIdx = 0; subIdx < substitutions.length; subIdx += 1) {
		const sub = substitutions[subIdx]!;
		const ownerSpanIdx = substitutionSpanIndices[subIdx] ?? -1;
		const ownerSpan = ownerSpanIdx >= 0 ? spans[ownerSpanIdx] : undefined;
		const subAllowProse =
			prosePreChecksPass &&
			ownerSpan !== undefined &&
			isAllowedProseSubHostSpan(ownerSpan.text) &&
			isSingleBareCatQuotedHeredoc(sub);
		const denial = recursiveDeleteInText(
			sub,
			env,
			syntax,
			depth + 1,
			findAction,
			undefined,
			false,
			ignoreOpaque,
			heredocs,
			undefined,
			subAllowProse,
			home,
			0,
		);
		if (denial) return denial;
	}
	const extraRestartOffsets: number[] = [];
	for (const entry of quotedHeredocBodies) {
		const bodyIgnoreOpaque = ignoreOpaque || (prosePreChecksPass && entry.proseSink);
		if (!bodyIgnoreOpaque && heredocDepth >= MAX_HEREDOC_BODY_DEPTH) return OPAQUE_SHELL_DENIAL;
		const denial = recursiveDeleteInQuotedHeredocBody(
			entry.body,
			env,
			syntax,
			depth,
			findAction,
			bodyIgnoreOpaque,
			entry.bodyStart,
			bodyIgnoreOpaque ? undefined : extraRestartOffsets,
			bodyIgnoreOpaque ? undefined : heredocBudget,
			heredocDepth + 1,
			home,
		);
		if (denial) return denial;
	}
	if (extraRestartOffsets.length > 0) {
		spanState.heredocRestartOffsets = [...(spanState.heredocRestartOffsets ?? []), ...extraRestartOffsets];
		if (outSpanState) outSpanState.heredocRestartOffsets = spanState.heredocRestartOffsets;
	}
	if (heredocBudget.exceeded && !ignoreOpaque) return OPAQUE_SHELL_DENIAL;
	const carried = new Map<string, CarriedVarEntry>();
	if (initialCarried) {
		for (const [name, entry] of initialCarried) {
			carried.set(name, { values: new Set(entry.values), opaque: entry.opaque });
		}
	}
	const stagedCarried: { name: string; value: string | undefined }[] = [];
	for (const { text, start } of spans) {
		for (const item of stagedCarried) recordCarriedValue(carried, item.name, item.value);
		stagedCarried.length = 0;
		// The splitter separates a parenthesized call target from its arguments.
		if (
			!ignoreOpaque &&
			syntax === "powershell" &&
			command[start - 1] === "(" &&
			/(?:^|[\s;|])[&.]\s*$/.test(command.slice(0, start - 1))
		)
			return OPAQUE_SHELL_DENIAL;
		const raw = splitCommandWords(text, syntax);
		let words: readonly CommandWord[] = raw;
		let spanEnv = env;
		let childCarried: Map<string, CarriedVarEntry> | undefined;
		if (syntax === "posix") {
			const ownEnv = (): NodeJS.ProcessEnv => {
				if (spanEnv === env) spanEnv = { ...env };
				return spanEnv;
			};
			for (const [name, entry] of carried) {
				if (!entry.opaque && entry.values.size === 1) {
					const only = [...entry.values][0]!;
					if (isQuietlySubstitutable(only)) {
						ownEnv()[name] = only;
					} else if (ownEnv()[name] !== undefined) {
						delete ownEnv()[name];
					}
				} else if (spanEnv[name] !== undefined) {
					delete ownEnv()[name];
				}
			}
			const enteringEnv = spanEnv === env ? env : { ...spanEnv };
			let commandIndex = 0;
			const prefixAssignments: { name: string; value: string | undefined }[] = [];
			for (const word of raw) {
				const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(word.text);
				if (!assignment) {
					const wrapper = isPrefixCommand(word.text) || DECLARATION_BUILTINS.has(basename(word.text));
					if (wrapper || (commandIndex > 0 && word.text.startsWith("-"))) {
						commandIndex += 1;
						continue;
					}
					break;
				}
				commandIndex += 1;
				const name = assignment[1]!;
				const value = assignment[2] ?? "";
				if (!SHELL_MAINTAINED_VARIABLES.has(name)) {
					const expandedVal = expandWord({ text: value, literal: word.literal }, home, enteringEnv);
					const outer = env[name];
					const resolvedVal =
						expandedVal.unknown || (outer !== undefined && outer !== expandedVal.text)
							? undefined
							: expandedVal.text;
					stagedCarried.push({ name, value: resolvedVal });
					prefixAssignments.push({ name, value: resolvedVal });
				}
			}
			if (prefixAssignments.length > 0 && commandIndex < raw.length) {
				childCarried = new Map<string, CarriedVarEntry>();
				for (const [name, entry] of carried) {
					childCarried.set(name, { values: new Set(entry.values), opaque: entry.opaque });
				}
				for (const item of prefixAssignments) recordCarriedValue(childCarried, item.name, item.value);
			}
			const watched = new Set<string>(carried.keys());
			for (const item of stagedCarried) watched.add(item.name);
			for (const name of reboundNames(raw.slice(commandIndex), watched)) {
				stagedCarried.push({ name, value: undefined });
			}
			const expanded = new Array<ExpandedWord & CommandWord>(raw.length);
			for (let idx = 0; idx < raw.length; idx += 1) {
				const word = raw[idx]!;
				const resolved = expandWord(word, home, spanEnv);
				const out: ExpandedWord & CommandWord = resolved.unmodelled
					? {
							text: resolved.text,
							unknown: resolved.unknown,
							emptied: resolved.emptied,
							unmodelled: true,
							literal: word.literal,
						}
					: {
							text: resolved.text,
							unknown: resolved.unknown,
							emptied: resolved.emptied,
							literal: word.literal,
						};
				if (word.quotedStart) out.quotedStart = true;
				if (word.unquotedExpansion) out.unquotedExpansion = true;
				if (word.hasCommandSubstitution) out.hasCommandSubstitution = true;
				expanded[idx] = out;
			}
			if (isHostIsolatedContainerRun(expanded)) continue;
			words = expanded;
		}
		const denial = recursiveDeleteInArgv(
			words,
			spanEnv,
			syntax,
			depth,
			findAction,
			syntax === "posix" ? carried : undefined,
			inEval,
			syntax === "posix" ? childCarried : undefined,
			ignoreOpaque,
		);
		if (denial) return denial;
	}
	// A false heredoc opener (e.g. bitwise `<<` inside `if((1<<x))`, `a[1<<x]=1`,
	// or `[[ a =~ (<<x) ]]`) can jump across quotes and hide a subsequent delete.
	// Always also inspect the flat no-heredoc-jump reading from offset 0 AND from
	// every heredoc opener/body boundary (deduplicated by fresh line starts so
	// earlier real heredocs with apostrophes cannot flip quote parity for a later
	// false heredoc, while remaining linear-time).
	if (heredocs && syntax === "posix" && spanState.sawHeredoc) {
		const strictFlat = !ignoreOpaque && spanState.sawNonProseHeredoc === true;
		const flatSource =
			strictFlat && prosePreChecksPass ? blankProseHeredocRanges(command, quotedHeredocBodies) : command;
		const flatIgnoreOpaque = !strictFlat;
		const visitedFreshLineStarts = new Set<number>();
		const visitedFreshWithEquals = new Set<number>();
		const initialOffsets = collectFlatRestartOffsets(flatSource, spanState);
		const queued = new Set<number>(initialOffsets);
		const pending = [...initialOffsets];
		const charBudget = maxFlatScanChars(flatSource.length);
		let tailRestarts = 0;
		let equalsRestarts = 0;
		let restarts = 0;
		let charsScanned = 0;
		for (let idx = 0; idx < pending.length; idx += 1) {
			const flatOffset = pending[idx]!;
			if (flatOffset > flatSource.length) continue;
			if (flatOffset > 0 && visitedFreshLineStarts.has(flatOffset)) continue;
			restarts += 1;
			if (restarts > MAX_FLAT_HEREDOC_RESTARTS || charsScanned > charBudget) {
				return ignoreOpaque ? undefined : OPAQUE_SHELL_DENIAL;
			}
			if (flatOffset === 0 || flatSource[flatOffset - 1] === "\n") {
				visitedFreshLineStarts.add(flatOffset);
			}
			const slice = flatOffset === 0 ? flatSource : flatSource.slice(flatOffset);
			const flatState: CommandSpanState = {
				visitedFreshLineStarts,
				visitedFreshWithEquals,
				absoluteOffset: flatOffset,
				stopAtVisitedFresh: true,
				useEqualsVisitedFresh: equalsRestarts >= MAX_EQUALS_CARRIED_RESTARTS,
			};
			const flatDenial = recursiveDeleteInText(
				slice,
				env,
				syntax,
				depth,
				findAction,
				flatOffset === 0 ? initialCarried : undefined,
				inEval,
				flatIgnoreOpaque,
				false,
				flatState,
				prosePreChecksPass,
				home,
			);
			if (flatDenial) return flatDenial;
			charsScanned += flatState.charsScanned ?? slice.length;
			if (slice.includes("=")) equalsRestarts += 1;
			if (flatState.unclosedQuoteIndex !== undefined && tailRestarts < MAX_UNCLOSED_QUOTE_TAIL_RESTARTS) {
				const tailOffset = flatOffset + flatState.unclosedQuoteIndex + 1;
				if (tailOffset <= flatSource.length && !queued.has(tailOffset)) {
					queued.add(tailOffset);
					pending.push(tailOffset);
					tailRestarts += 1;
				}
			}
		}
	}
	// Inside `[[ ... ]]` conditional expressions (including after `time -p`, `coproc`,
	// line-continued `[\\\n[`, or `]]` inside regex alternations), `#` is a literal
	// pattern character rather than a comment introducer. Neutralize ONLY `#` tokens
	// strictly inside balanced `[[ ... ]]` spans while keeping every `#` comment
	// outside `[[ ... ]]` intact.
	if (!condMasked && syntax === "posix" && command.includes("#")) {
		const condSource = prosePreChecksPass ? blankProseHeredocRanges(command, quotedHeredocBodies) : command;
		const condResult = neutralizeConditionalHashes(condSource, heredocs);
		if (condResult.limitExceeded) return ignoreOpaque ? undefined : OPAQUE_SHELL_DENIAL;
		if (condResult.masked !== undefined) {
			const condDenial = recursiveDeleteInText(
				condResult.masked,
				env,
				syntax,
				depth,
				findAction,
				initialCarried,
				inEval,
				ignoreOpaque,
				heredocs,
				undefined,
				prosePreChecksPass,
				home,
				heredocDepth,
				true,
			);
			if (condDenial) return condDenial;
		}
	}
	return undefined;
}

/**
 * Refuse direct recursive deletes before shell dispatch. Inspect command words, not target paths:
 * nobody has proved that a generic shell delete can stay within a disposable root. This is not
 * confinement for an interpreter, an opaque script, or terminal input.
 */
export function findRecursiveShellDeleteDenial(
	command: string,
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	return recursiveDeleteInText(command, env, "posix", 0);
}

/** Launch starts an executable with argv, so only parse text passed to a shell. */
export function findRecursiveLaunchDeleteDenial(
	application: string,
	args: readonly string[],
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	const words = [application, ...args].map(text => ({ text }));
	return recursiveDeleteInArgv(words, env, "posix", 0);
}

function isBroadProcessStop(name: string, words: readonly ExpandedWord[], start: number): boolean {
	if (name === "pkill" || name === "killall") {
		for (let index = start; index < words.length; index += 1) {
			const arg = words[index]!.text;
			if (arg === "--") return index + 1 < words.length;
			// These options exit without stopping a process.
			if (arg === "--help" || arg === "--version" || (name === "killall" && /^(?:-l|--list)$/.test(arg))) {
				return false;
			}
		}
		return words.length > start;
	}
	for (let index = start; index < words.length; index += 1) {
		const arg = words[index]!.text;
		if (name === "taskkill") {
			if (/^\/{1,2}im$/i.test(arg)) return true;
			if (/^\/{1,2}fi$/i.test(arg) && /^imagename\s/i.test(words[index + 1]?.text ?? "")) return true;
			if (/^\/{1,2}(?:fi|pid|s|u|p)$/i.test(arg)) index += 1;
		} else if (name === "stop-process" || name === "spps") {
			if (/^-(?:n|na|nam|name)(?::|$)/i.test(arg)) return true;
		} else {
			return false;
		}
	}
	return false;
}

/**
 * Find the first critical risk in a command line, or `undefined` when there is
 * none.
 *
 * `home` is taken as an argument rather than read from the environment so a
 * test can state the whole rule without depending on the machine it runs on,
 * and so a session with a different `HOME` than the process is judged against
 * the one the command will actually see.
 *
 * `env` is the environment the command will RUN with. The bash tool spreads its
 * `env` argument over the inherited environment for the child, so judging
 * against `process.env` let a caller hand the guard one value and the shell
 * another: `bash({command:"rm -rf $LANG", env:{LANG:"/"}})` was allowed and ran
 * `rm -rf /`.
 */
function findCriticalBashRiskInSpans(
	spans: readonly CommandSpan[],
	home: string,
	extraProtectedPaths: readonly string[],
	env: NodeJS.ProcessEnv,
	cwd: string,
	depth: number,
	subDepth: number,
	unclosedDepth: number,
	budget: SubstitutionScanBudget,
): CriticalBashRisk | undefined {
	// Names this command line assigned from a `mktemp` substitution, carried
	// across segments as provenance with no value attached. See isMktempCreation.
	const selfCreatedTemp = new Set<string>();
	const staged: { name: string; created: boolean }[] = [];
	// VALUES an earlier segment of this same line assigned. `undefined` marks a
	// name we watched being written and cannot resolve; it MASKS any ambient value
	// the name would otherwise have read, because the shell will not read that one
	// either. See carriedValue for what makes a value resolvable.
	const carried = new Map<string, string | undefined>();
	const stagedValues = new Map<string, string | undefined>();
	let fallback: CriticalBashRisk | undefined;
	for (const { text: segment } of spans) {
		for (const entry of staged) {
			if (entry.created) selfCreatedTemp.add(entry.name);
			else selfCreatedTemp.delete(entry.name);
		}
		staged.length = 0;
		for (const [name, value] of stagedValues) carried.set(name, value);
		stagedValues.clear();
		// Inline `VAR=value` assignments bind for this segment, and the shell
		// honours them. They were skipped as prefix words and never applied, so
		// `PWD=/ rm -rf $PWD` expanded `$PWD` from the ambient environment, judged
		// a harmless directory, and ran `rm -rf /`.
		//
		// AN EARLIER SEGMENT'S ASSIGNMENT IS PART OF THE COMMAND TEXT. Applying
		// them over a copy that died with the segment made `DST=/srv/app;
		// rm -rf "$DST/build"` critical, because `$DST` read as an expansion "whose
		// value is not knowable from the command text" when the line says what it
		// is on the word before. `critical` is the floor `/yolo` cannot lift, so
		// that reading turned the most ordinary shape an agent writes into a prompt
		// in the one mode whose whole promise is that it does not prompt — and a
		// guard that fires on `DST=…; rm -rf "$DST/build"` is a guard an operator
		// switches off before it ever sees a real `rm -rf /`.
		//
		// Wrapper words are stepped over rather than stopping the scan, because
		// `env PWD=/ rm -rf $PWD` and `sudo -E FOO=/ rm -rf $FOO` set the variable
		// just as effectively as the bare form. Stopping at the first non-
		// assignment word left exactly those spellings reading the ambient value.
		// A declaration builtin is stepped over for the same reason: `export DST=/`
		// is an assignment with a word in front of it.
		const rawWords = splitWords(segment);
		let segmentEnv = env;
		const ownEnv = (): NodeJS.ProcessEnv => {
			if (segmentEnv === env) segmentEnv = { ...env };
			return segmentEnv;
		};
		for (const [name, value] of carried) {
			const target = ownEnv();
			if (value === undefined) delete target[name];
			else target[name] = value;
		}
		// The environment as this segment ENTERS it, for expanding the segment's own
		// assignment values. The shell binds prefix assignments left to right after
		// expanding the command's words, so a value must never be resolved against a
		// name the same segment is in the middle of writing.
		const enteringEnv = segmentEnv === env ? env : { ...segmentEnv };
		let commandIndex = 0;
		for (const word of rawWords) {
			const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(word.text);
			if (!assignment) {
				const wrapper = isPrefixCommand(word.text) || DECLARATION_BUILTINS.has(basename(word.text));
				// A flag belonging to a wrapper already stepped over, the same way
				// `isHostIsolatedContainerRun` reads `sudo -E docker run …`. Without
				// it the scan stopped at `-E` and `sudo -E FOO=/ rm -rf $FOO` read the
				// AMBIENT `FOO`, which is the spelling the comment above claims to
				// cover and did not.
				if (wrapper || (commandIndex > 0 && word.text.startsWith("-"))) {
					commandIndex += 1;
					continue;
				}
				break;
			}
			commandIndex += 1;
			const name = assignment[1] as string;
			const value = assignment[2] ?? "";
			ownEnv()[name] = value;
			// STAGED, NOT APPLIED. The shell expands a word before a prefix
			// assignment on the same command takes effect, so
			// `TMP=$(mktemp -d) rm -rf "$TMP"` deletes whatever the AMBIENT `TMP`
			// named. Only a LATER segment may read this. A shell-maintained name
			// is never given provenance: `cd` rewrites `PWD` with no assignment
			// for this scan to see, so an exemption there could not be withdrawn.
			if (!SHELL_MAINTAINED_VARIABLES.has(name)) {
				staged.push({ name, created: isMktempCreation(value) });
				stagedValues.set(name, carriedValue(word.literal, value, home, enteringEnv, env, name));
			}
		}
		// A name written by anything this scan cannot read loses BOTH its mktemp
		// exemption and its carried value: `DST=/srv/app; read DST; rm -rf "$DST"`
		// deletes whatever was typed, not what the line said one segment ago.
		const watched = new Set<string>(selfCreatedTemp);
		for (const k of carried.keys()) watched.add(k);
		for (const k of stagedValues.keys()) watched.add(k);
		for (const name of reboundNames(rawWords.slice(commandIndex), watched)) {
			staged.push({ name, created: false });
			stagedValues.set(name, undefined);
		}
		const words = rawWords.map(word => expandWord(word, home, segmentEnv));
		if (words.length === 0) continue;

		// A CONTAINER THAT CANNOT REACH THIS HOST IS NOT A HOST RISK. The words
		// after the image are the container's own command, judged against the
		// container's filesystem by the kernel and against nothing here. The
		// assignment bookkeeping above still ran, so a `mktemp` provenance this
		// segment staged is carried into the next one either way. See
		// isHostIsolatedContainerRun for what disqualifies a run.
		if (isHostIsolatedContainerRun(words)) continue;

		const overwrite = findTruncatingWriteRisk(words, home);
		if (overwrite) {
			if (overwrite.severity === "destroys") return overwrite;
			fallback ??= overwrite;
		}

		// EVERY WORD IS A POSSIBLE COMMAND. This used to read `argv[0]` after
		// stepping over `sudo` and friends, so anything else standing where the
		// command word goes hid the whole rule rather than weakening it:
		// `for i in 1 ; do rm -rf ~ ; done` and `if true ; then rm -rf ~ ; fi`
		// were not critical, and in yolo they ran with no prompt. Naming the
		// keywords would have been a blocklist, and the next shape walks past a
		// blocklist by construction, so the classifier asks the question at every
		// position instead. A word that is not a delete command answers no, which
		// is what the old scan did once and now does n times.
		for (let position = 0; position < words.length; position += 1) {
			const interpreted = findRiskInInterpretedShell(
				words,
				position,
				home,
				extraProtectedPaths,
				env,
				cwd,
				depth,
				subDepth,
				unclosedDepth,
				budget,
			);
			if (interpreted) {
				if (interpreted.severity === "destroys") return interpreted;
				fallback ??= interpreted;
			}
			const commandName = basename(words[position]!.text);
			if (!DESTRUCTIVE_VERBS.has(commandName)) continue;
			const argv = words.slice(position);
			if (!isRecursiveDelete(argv)) continue;

			for (let index = 1; index < argv.length; index += 1) {
				const candidate = argv[index]!;
				if (isFlag(candidate)) continue;
				if (commandName === "find" && candidate.text.startsWith("-")) continue;
				const verdict = judgeDeleteTarget(candidate, home, extraProtectedPaths, cwd);
				if (verdict === undefined) continue;
				// A path this command line created with `mktemp` is not one it can
				// destroy more of than it made. Judged on the RAW word, because the
				// ambient value of the name is stale the moment the assignment ran.
				if (namesSelfCreatedTemp(rawWords[position + index]!, selfCreatedTemp)) continue;
				const risk: CriticalBashRisk = {
					command: commandName,
					argument: candidate.text,
					...(candidate.unknown ? {} : { target: normalizeAbsolutePath(candidate.text) }),
					reason: `${commandName} would recursively remove ${verdict.reason}`,
					severity: verdict.severity,
				};
				if (risk.severity === "destroys") return risk;
				fallback ??= risk;
			}
		}
	}
	return fallback;
}

function substitutionLimitRisk(): CriticalBashRisk {
	return {
		command: "substitution",
		argument: "$(",
		reason: "command exceeds the command substitution inspection limit, so there is no telling what it deletes",
		severity: "destroys",
	};
}

function findCriticalBashRiskInner(
	command: string,
	home: string,
	extraProtectedPaths: readonly string[],
	env: NodeJS.ProcessEnv,
	cwd: string,
	depth: number,
	allowProseSink: boolean,
	inspectSubstitutions: boolean,
	subDepth: number,
	unclosedDepth: number,
	budget: SubstitutionScanBudget,
): CriticalBashRisk | undefined {
	const primarySubs: ExtractedSubstitution[] = [];
	const quotedHeredocBodies: QuotedHeredocBody[] = [];
	const topLevelSpans: CommandSpan[] = [];
	const state: CommandSpanState = {
		...(inspectSubstitutions ? { extractedSubstitutions: primarySubs } : {}),
		quotedHeredocBodies,
		keepQuotedHeredocSpans: true,
		topLevelSpans,
	};
	const spans = splitCommandSpans(command, false, "posix", undefined, state, true);
	if (state.heredocLimitExceeded) {
		return {
			command: "heredoc",
			argument: "<<",
			reason: "command exceeds the heredoc inspection limit, so there is no telling what it deletes",
			severity: "destroys",
		};
	}
	const primary = findCriticalBashRiskInSpans(
		spans,
		home,
		extraProtectedPaths,
		env,
		cwd,
		depth,
		subDepth,
		unclosedDepth,
		budget,
	);
	if (primary?.severity === "destroys") return primary;
	let fallback: CriticalBashRisk | undefined = primary;
	const prosePreChecksPass =
		allowProseSink &&
		state.sawHeredoc === true &&
		(quotedHeredocBodies.length > 0 || primarySubs.length > 0) &&
		passesProseSinkWholeCommandPreChecks(command, topLevelSpans);
	const checkSubs = (subs: readonly ExtractedSubstitution[]): CriticalBashRisk | undefined => {
		if (!inspectSubstitutions || subs.length === 0) return undefined;
		const outcome = visitGuardSubstitutions(
			subs,
			subDepth,
			unclosedDepth,
			budget,
			(subText, nextSub, nextUnclosed, b) =>
				findCriticalBashRiskInner(
					subText,
					home,
					extraProtectedPaths,
					env,
					cwd,
					depth,
					false,
					true,
					nextSub,
					nextUnclosed,
					b,
				),
			risk => risk.severity === "destroys",
			depth,
		);
		if (outcome && "limitExceeded" in outcome) return substitutionLimitRisk();
		return outcome?.hit;
	};
	if (inspectSubstitutions) {
		const primarySubRisk = checkSubs(
			collectGuardSubstitutions(spans, primarySubs, quotedHeredocBodies, prosePreChecksPass),
		);
		if (primarySubRisk?.severity === "destroys") return primarySubRisk;
		fallback ??= primarySubRisk;
	}
	if (state.sawHeredoc) {
		const collectFlatSubs = inspectSubstitutions && !(prosePreChecksPass && !state.sawNonProseHeredoc);
		const visitedFreshLineStarts = new Set<number>();
		const visitedFreshWithEquals = new Set<number>();
		const initialOffsets = collectFlatRestartOffsets(command, state);
		const queued = new Set<number>(initialOffsets);
		const pending = [...initialOffsets];
		const charBudget = maxFlatScanChars(command.length);
		let tailRestarts = 0;
		let equalsRestarts = 0;
		let restarts = 0;
		let charsScanned = 0;
		for (let idx = 0; idx < pending.length; idx += 1) {
			const flatOffset = pending[idx]!;
			if (flatOffset > command.length) continue;
			if (flatOffset > 0 && visitedFreshLineStarts.has(flatOffset)) continue;
			restarts += 1;
			if (restarts > MAX_FLAT_HEREDOC_RESTARTS || charsScanned > charBudget) {
				return {
					command: "heredoc",
					argument: "<<",
					reason: "command exceeds the heredoc inspection limit, so there is no telling what it deletes",
					severity: "destroys",
				};
			}
			if (flatOffset === 0 || command[flatOffset - 1] === "\n") {
				visitedFreshLineStarts.add(flatOffset);
			}
			const slice = flatOffset === 0 ? command : command.slice(flatOffset);
			const flatSubs: ExtractedSubstitution[] | undefined = collectFlatSubs ? [] : undefined;
			const flatState: CommandSpanState = {
				visitedFreshLineStarts,
				visitedFreshWithEquals,
				absoluteOffset: flatOffset,
				stopAtVisitedFresh: true,
				useEqualsVisitedFresh: equalsRestarts >= MAX_EQUALS_CARRIED_RESTARTS,
				...(flatSubs !== undefined ? { extractedSubstitutions: flatSubs } : {}),
			};
			const flatSpans = splitCommandSpans(slice, false, "posix", undefined, flatState, false);
			charsScanned += flatState.charsScanned ?? slice.length;
			const flat = findCriticalBashRiskInSpans(
				flatSpans,
				home,
				extraProtectedPaths,
				env,
				cwd,
				depth,
				subDepth,
				unclosedDepth,
				budget,
			);
			if (flat?.severity === "destroys") return flat;
			fallback ??= flat;
			if (flatSubs !== undefined) {
				const flatSubRisk = checkSubs(
					filterFlatGuardSubstitutions(flatSubs, quotedHeredocBodies, prosePreChecksPass),
				);
				if (flatSubRisk?.severity === "destroys") return flatSubRisk;
				fallback ??= flatSubRisk;
			}
			if (slice.includes("#")) {
				const condSlice = neutralizeConditionalHashes(slice, false);
				if (condSlice.limitExceeded) {
					return {
						command: "conditional",
						argument: "[[",
						reason: "command exceeds the conditional inspection limit, so there is no telling what it deletes",
						severity: "destroys",
					};
				}
				if (condSlice.masked !== undefined) {
					const condFlatSubs: ExtractedSubstitution[] | undefined = collectFlatSubs ? [] : undefined;
					const condFlatState: CommandSpanState | undefined =
						condFlatSubs !== undefined
							? { extractedSubstitutions: condFlatSubs, absoluteOffset: flatOffset }
							: undefined;
					const condSpans = splitCommandSpans(condSlice.masked, false, "posix", undefined, condFlatState, false);
					const condFlat = findCriticalBashRiskInSpans(
						condSpans,
						home,
						extraProtectedPaths,
						env,
						cwd,
						depth,
						subDepth,
						unclosedDepth,
						budget,
					);
					if (condFlat?.severity === "destroys") return condFlat;
					fallback ??= condFlat;
					if (condFlatSubs !== undefined) {
						const condFlatSubRisk = checkSubs(
							filterFlatGuardSubstitutions(condFlatSubs, quotedHeredocBodies, prosePreChecksPass),
						);
						if (condFlatSubRisk?.severity === "destroys") return condFlatSubRisk;
						fallback ??= condFlatSubRisk;
					}
				}
			}
			if (slice.includes("=")) equalsRestarts += 1;
			if (flatState.unclosedQuoteIndex !== undefined && tailRestarts < MAX_UNCLOSED_QUOTE_TAIL_RESTARTS) {
				const tailOffset = flatOffset + flatState.unclosedQuoteIndex + 1;
				if (tailOffset <= command.length && !queued.has(tailOffset)) {
					queued.add(tailOffset);
					pending.push(tailOffset);
					tailRestarts += 1;
				}
			}
		}
	}
	if (command.includes("#")) {
		const cond = neutralizeConditionalHashes(command, true);
		if (cond.limitExceeded) {
			return {
				command: "conditional",
				argument: "[[",
				reason: "command exceeds the conditional inspection limit, so there is no telling what it deletes",
				severity: "destroys",
			};
		}
		if (cond.masked !== undefined) {
			const condSubs: ExtractedSubstitution[] = [];
			const condQuotedBodies: QuotedHeredocBody[] = [];
			const condTopLevelSpans: CommandSpan[] = [];
			const condState: CommandSpanState = {
				...(inspectSubstitutions ? { extractedSubstitutions: condSubs } : {}),
				quotedHeredocBodies: condQuotedBodies,
				keepQuotedHeredocSpans: true,
				topLevelSpans: condTopLevelSpans,
			};
			const condSpans = splitCommandSpans(cond.masked, false, "posix", undefined, condState, true);
			if (condState.heredocLimitExceeded) {
				return {
					command: "heredoc",
					argument: "<<",
					reason: "command exceeds the heredoc inspection limit, so there is no telling what it deletes",
					severity: "destroys",
				};
			}
			const condRisk = findCriticalBashRiskInSpans(
				condSpans,
				home,
				extraProtectedPaths,
				env,
				cwd,
				depth,
				subDepth,
				unclosedDepth,
				budget,
			);
			if (condRisk?.severity === "destroys") return condRisk;
			fallback ??= condRisk;
			if (inspectSubstitutions) {
				const condProsePass =
					allowProseSink &&
					condState.sawHeredoc === true &&
					(condQuotedBodies.length > 0 || condSubs.length > 0) &&
					passesProseSinkWholeCommandPreChecks(cond.masked, condTopLevelSpans);
				const condSubRisk = checkSubs(
					collectGuardSubstitutions(condSpans, condSubs, condQuotedBodies, condProsePass),
				);
				if (condSubRisk?.severity === "destroys") return condSubRisk;
				fallback ??= condSubRisk;
			}
		}
	}
	return fallback;
}

export function findCriticalBashRisk(
	command: string,
	home: string = resolveGuardHome(),
	extraProtectedPaths: readonly string[] = [],
	env: NodeJS.ProcessEnv = process.env,
	/**
	 * Directory a relative delete target resolves against: the call's own `cwd`
	 * argument when it has one, else the session's. Empty leaves relative targets
	 * unjudged, which is the old behaviour.
	 */
	cwd = "",
	/**
	 * How many `sh -c` / `eval` strings deep this scan already is. A script
	 * argument is shell text and has to be judged as shell text, so the scan
	 * re-enters itself; the bound stops a self-referential command line from
	 * spinning and is far above any real nesting.
	 */
	depth = 0,
): CriticalBashRisk | undefined {
	return findCriticalBashRiskInner(
		command,
		home,
		extraProtectedPaths,
		env,
		cwd,
		depth,
		true,
		true,
		0,
		0,
		createSubstitutionScanBudget(command.length),
	);
}

/**
 * A truncating redirect into a directory that holds credentials.
 *
 * `> ~/.ssh/id_ed25519` destroys a private key exactly as thoroughly as `rm`
 * does, and it does not contain the word `rm`, so nothing above sees it. The
 * rule is deliberately narrow: only `>` (not `>>`, which appends), and only
 * into [`SECRET_HOME_DIRECTORIES`], because writing files is the ordinary work
 * an agent does all day and a broad rule here would prompt constantly. Writes
 * to the system credential files are already covered by
 * [`FLAGGED_BASH_PATTERNS`].
 */
function findTruncatingWriteRisk(words: ExpandedWord[], home: string): CriticalBashRisk | undefined {
	const normalizedHome = home === "" ? "" : normalizeAbsolutePath(home);
	if (normalizedHome === "") return undefined;

	for (const [index, word] of words.entries()) {
		if (!word.text.includes(">")) continue;
		// `> path`, `1> path`, `>path` and `2>path`, but never `>>`.
		const match = /^\d*>(?!>)(.*)$/.exec(word.text);
		if (!match) continue;
		// `>~/.ssh/x` needs expanding again: the tilde is not at the start of the
		// WORD, so the first pass left it alone.
		const inline = match[1] ?? "";
		const target = inline === "" ? words[index + 1] : expandWord({ text: inline, literal: false }, home);
		if (!target || target.unknown || !target.text.startsWith("/")) continue;

		const normalized = normalizeAbsolutePath(target.text);
		for (const secret of SECRET_HOME_DIRECTORIES) {
			const directory = `${normalizedHome}/${secret}`;
			if (isAtOrUnder(normalized, directory)) {
				return {
					command: "redirect",
					argument: target.text,
					target: normalized,
					reason: `a redirect would overwrite ${normalized}, inside a directory holding credentials (${directory})`,
					severity: "destroys",
				};
			}
		}
	}
	return undefined;
}

/**
 * Wrappers that take the real command as their tail.
 *
 * Only used to decide which leading words carry a `VAR=value` binding. Finding
 * the delete no longer depends on it: the scan asks at every word position, so
 * a wrapper this list has never heard of cannot hide anything.
 */
function isPrefixCommand(word: string): boolean {
	const name = basename(word);
	if (name === "sudo" || name === "doas" || name === "nice" || name === "ionice" || name === "env") return true;
	// `FOO=bar rm -rf /` puts an assignment where the command word would be.
	return /^[A-Za-z_][A-Za-z0-9_]*=/.test(word);
}

/** How many `sh -c` / `eval` strings deep the scan will follow before refusing. */
export const MAX_INTERPRETED_SHELL_DEPTH = 3;

/**
 * Where a command that runs shell text keeps that text.
 *
 * `nextWord` is the `eval "…"` / `trap "…" EXIT` shape, where the script is the
 * argument straight after the command. `afterScriptFlag` is the interpreter
 * shape, where the script follows a `-c` in whatever bundle the caller spelled.
 */
export type ScriptArgumentShape = "afterScriptFlag" | "nextWord";

/**
 * Every command this guard knows hands shell text to a shell, and where each
 * one keeps that text.
 *
 * ONE REGISTRY, BECAUSE THE CLASS IS WHAT MATTERS HERE. This lookup used to be
 * two conditionals inside the scan, so the set of commands that reach a shell
 * was something you could only learn by reading the branch. Adding a shell to
 * it was therefore a silent change: nothing enumerated the members, so nothing
 * could notice a new one arriving with no decision recorded about it, and this
 * rule is only as good as its least-considered member. Exported so a test can
 * enumerate the class at run time and fail on a member it has no case for,
 * rather than pinning the three spellings somebody happened to think of.
 */
export const INTERPRETED_SCRIPT_COMMANDS: ReadonlyMap<string, ScriptArgumentShape> = new Map<
	string,
	ScriptArgumentShape
>([
	["eval", "nextWord"],
	["trap", "nextWord"],
	["bash", "afterScriptFlag"],
	["sh", "afterScriptFlag"],
	["zsh", "afterScriptFlag"],
	["dash", "afterScriptFlag"],
	["ksh", "afterScriptFlag"],
	["mksh", "afterScriptFlag"],
	["ash", "afterScriptFlag"],
	["fish", "afterScriptFlag"],
	["csh", "afterScriptFlag"],
	["tcsh", "afterScriptFlag"],
	["nu", "afterScriptFlag"],
]);

/** `-c`, and the bundled spellings an agent writes: `-lc`, `-ec`, `-euc`. */
export const SCRIPT_FLAG = /^-[a-zA-Z]*c[a-zA-Z]*$/;

/**
 * Commands whose presence in an unreadable script is worth refusing over.
 *
 * Exported for the same reason the registry above is: a verb added to either
 * source set joins this class silently otherwise, and a delete verb nobody
 * wrote a case for is the recurring way this rule loses a member.
 */
export const DESTRUCTIVE_VERBS: ReadonlySet<string> = new Set([
	...RECURSIVE_DELETE_COMMANDS,
	...RECURSIVE_REWRITE_COMMANDS,
	"find",
]);

/**
 * True when a script's raw text names a delete the word scan never saw.
 *
 * `eval "$(rm -rf /)"` is one word to the splitter and `$(rm` is not `rm`, so
 * the scan that reads the script as shell walks straight past the delete. A
 * crude split on the punctuation a shell separates words with finds it.
 *
 * A verb the word scan DID see is not reported. It has already been judged, by
 * the same rule that judges it at the top level, and reporting it again here
 * would make `sh -c "rm -f $LOCK"` critical while the identical bare
 * `rm -f $LOCK` is not. Being stricter about a command because of the quotes
 * around it is the asymmetry this function exists to avoid.
 */
function namesUnparsedDestructiveVerb(script: string): boolean {
	const parsed = new Set<string>();
	for (const segment of splitCommandSegments(script)) {
		for (const word of splitWords(segment)) parsed.add(basename(word.text));
	}
	for (const token of script.split(/[\s;|&()<>{}`"'$]+/)) {
		if (token === "") continue;
		const name = basename(token);
		if (DESTRUCTIVE_VERBS.has(name) && !parsed.has(name)) return true;
	}
	return false;
}

/**
 * The risk inside a shell string this command hands to an interpreter.
 *
 * `bash -c "rm -rf ~"` and `eval "rm -rf ~"` are one word to the word scan and
 * a whole command line to the shell, so the text has to be judged as what it
 * is. Both were allowed before this.
 *
 * WHY AN UNREADABLE SCRIPT IS NO LONGER CRITICAL ON ITS OWN. The first version
 * of this refused any script word carrying an expansion it could not resolve,
 * on the reasoning that an unreadable script is every command at once. The
 * reasoning was right about the text and wrong about the guard, in two ways
 * that only showed up once it shipped.
 *
 * It bought no security. This module classifies one thing, a recursive delete
 * of a protected path, and it cannot classify what it cannot see. Every other
 * way of running text the guard cannot read stays allowed: `sh ./setup.sh`,
 * `make`, `npm run clean`, and a bare `$SCRIPT` standing where the command word
 * goes. Refusing one spelling of unreadable execution while permitting the
 * obvious four does not stop anybody who wants to hide a delete; it only picks
 * out the spelling honest scripts happen to use.
 *
 * It was not a prompt. `critical` is a floor `/yolo` cannot lift and a standing
 * grant cannot apply to, so a run with no interactive surface (headless, CI,
 * `-p` with no terminal, and every agent underneath such a root) has no
 * answer to give and the call fails outright. Fifteen ordinary shapes reached
 * that, including `sh -c "$SCRIPT"`, `bash -lc "$CMD"`, `eval "$SETUP"`, and
 * every `eval "$(direnv hook bash)"` / `eval "$(ssh-agent -s)"` line a shell
 * profile is made of. A guard that turns `eval "$(rbenv init -)"` into a hard
 * failure is not being careful, it is being wrong loudly.
 *
 * So the script is READ whether or not it resolved. The parts that resolve are
 * judged as ordinary shell text, and a part that did not resolve stays a
 * literal `$NAME` the inner scan calls unknown again, which keeps
 * `sh -c "rm -rf $DIR"` critical for the target it cannot name. Two refusals
 * remain on top of that reading:
 *
 *   - a script past the nesting bound, where the guard stops reading entirely;
 *   - an unreadable script naming a delete the word scan never reached, which
 *     is the `eval "$(rm -rf /)"` shape: the substitution is one word to the
 *     splitter, so the reading above walks past the delete inside it. See
 *     {@link namesUnparsedDestructiveVerb}.
 */
function findRiskInInterpretedShell(
	words: readonly ExpandedWord[],
	position: number,
	home: string,
	extraProtectedPaths: readonly string[],
	env: NodeJS.ProcessEnv,
	cwd: string,
	depth: number,
	subDepth: number,
	unclosedDepth: number,
	budget: SubstitutionScanBudget,
): CriticalBashRisk | undefined {
	const name = basename(words[position]!.text);
	const shape = INTERPRETED_SCRIPT_COMMANDS.get(name);
	if (shape === undefined) return undefined;
	let script: ExpandedWord | undefined;
	if (shape === "nextWord") {
		// `trap "rm -rf $T" EXIT` is a delete scheduled rather than a delete
		// written, and the shell runs it as shell all the same.
		script = words[position + 1];
	} else if (shape === "afterScriptFlag") {
		const flag = words.findIndex((word, index) => index > position && SCRIPT_FLAG.test(word.text));
		if (flag !== -1) script = words[flag + 1];
	} else {
		// A shape added to the union with no branch here is a compile error
		// rather than a command that quietly stops being read.
		const unhandled: never = shape;
		return unhandled;
	}
	if (script === undefined) return undefined;

	// A BOUND IS NOT A JUDGEMENT. Past it the guard stops reading, so it has
	// nothing to say about the text and says that rather than saying it is fine.
	if (depth >= MAX_INTERPRETED_SHELL_DEPTH) {
		return {
			command: name,
			argument: script.text,
			reason: `${name} would run a shell script nested deeper than this guard reads (${MAX_INTERPRETED_SHELL_DEPTH} levels)`,
			severity: "destroys",
		};
	}

	const preferUnreadableMessage = script.unknown && namesUnparsedDestructiveVerb(script.text);
	const inner = findCriticalBashRiskInner(
		script.text,
		home,
		extraProtectedPaths,
		env,
		cwd,
		depth + 1,
		false,
		!preferUnreadableMessage,
		subDepth,
		unclosedDepth,
		budget,
	);
	if (inner?.severity === "destroys") return inner;
	if (preferUnreadableMessage) {
		return {
			command: name,
			argument: script.text,
			reason: `${name} would run a delete this guard cannot read, so there is no telling what it removes`,
			severity: "destroys",
		};
	}
	return inner;
}

/**
 * Absolute paths a bash command names that sit inside a credentials directory.
 *
 * WHY BASH NEEDS THIS AT ALL. The cwd and secret boundaries only look at tools
 * that declare `filesystemTargets`, and `bash` declared none, so the boundary
 * governed `read` and not `cat`. At every rung below `yolo` that produced a
 * boundary with a hole in the middle of it:
 *
 *     read  {path: "~/.ssh/id_rsa"}      asks
 *     bash  {command: "cat ~/.ssh/id_rsa"}  ran, silently
 *
 * An agent does not have to intend anything to walk through that; `cat` is
 * simply the more natural way to say it.
 *
 * DELIBERATELY NARROW. It reports only paths under {@link SECRET_HOME_DIRECTORIES},
 * not every absolute path in the command. Running the whole boundary over bash
 * would prompt on `/usr/bin/env`, `/etc/hosts` and every toolchain path a build
 * mentions, which is the false-positive noise that makes people turn approvals
 * off — the same failure mode as the guard blocking `rm -rf $TMPDIR`. Credential
 * directories are the case where the boundary earns an interruption.
 *
 * Writes into those directories are already covered (`findTruncatingWriteRisk`);
 * this is the READ half, which nothing covered.
 */
function collectBashCredentialTargets(
	command: string,
	home: string,
	directories: readonly string[],
	env: NodeJS.ProcessEnv,
	found: Set<string>,
	allowProseSink: boolean,
	subDepth: number,
	unclosedDepth: number,
	budget: SubstitutionScanBudget,
): void {
	const collect = (spans: readonly CommandSpan[]): void => {
		for (const { text: segment } of spans) {
			for (const word of splitWords(segment)) {
				const expanded = expandWord(word, home, env);
				// An unknown expansion is not reported here. This surface adds a
				// PROMPT, and the destructive shapes an unknown expansion can hide are
				// already caught by `findCriticalBashRisk`, which fails closed on them.
				if (expanded.unknown || !expanded.text.startsWith("/")) continue;
				const normalized = normalizeAbsolutePath(expanded.text);
				if (directories.some(directory => isAtOrUnder(normalized, directory))) found.add(normalized);
			}
		}
	};
	const primarySubs: ExtractedSubstitution[] = [];
	const quotedHeredocBodies: QuotedHeredocBody[] = [];
	const topLevelSpans: CommandSpan[] = [];
	const state: CommandSpanState = {
		extractedSubstitutions: primarySubs,
		quotedHeredocBodies,
		keepQuotedHeredocSpans: true,
		topLevelSpans,
	};
	const primarySpans = splitCommandSpans(command, false, "posix", undefined, state, true);
	collect(primarySpans);
	if (state.heredocLimitExceeded) return;
	const prosePreChecksPass =
		allowProseSink &&
		state.sawHeredoc === true &&
		(quotedHeredocBodies.length > 0 || primarySubs.length > 0) &&
		passesProseSinkWholeCommandPreChecks(command, topLevelSpans);
	const inspectSubs = (subs: readonly ExtractedSubstitution[]): void => {
		if (budget.exceeded || subs.length === 0) return;
		visitGuardSubstitutions(
			subs,
			subDepth,
			unclosedDepth,
			budget,
			(subText, nextSub, nextUnclosed, b) => {
				collectBashCredentialTargets(subText, home, directories, env, found, false, nextSub, nextUnclosed, b);
				return undefined;
			},
			() => false,
		);
	};
	inspectSubs(collectGuardSubstitutions(primarySpans, primarySubs, quotedHeredocBodies, prosePreChecksPass));
	if (state.sawHeredoc) {
		const collectFlatSubs = !budget.exceeded && !(prosePreChecksPass && !state.sawNonProseHeredoc);
		const flatSubs: ExtractedSubstitution[] | undefined = collectFlatSubs ? [] : undefined;
		const flat = splitFlatCommandSpansWithTails(command, false, collectFlatRestartOffsets(command, state), flatSubs);
		collect(flat.spans);
		if (!flat.limitExceeded && flatSubs !== undefined) {
			inspectSubs(filterFlatGuardSubstitutions(flatSubs, quotedHeredocBodies, prosePreChecksPass));
		}
	}
	if (command.includes("#")) {
		const cond = neutralizeConditionalHashes(command, true);
		if (cond.masked !== undefined) {
			const condSubs: ExtractedSubstitution[] = [];
			const condQuotedBodies: QuotedHeredocBody[] = [];
			const condTopLevelSpans: CommandSpan[] = [];
			const condState: CommandSpanState = {
				extractedSubstitutions: condSubs,
				quotedHeredocBodies: condQuotedBodies,
				keepQuotedHeredocSpans: true,
				topLevelSpans: condTopLevelSpans,
			};
			const condSpans = splitCommandSpans(cond.masked, false, "posix", undefined, condState, true);
			collect(condSpans);
			if (!condState.heredocLimitExceeded) {
				const condProsePass =
					allowProseSink &&
					condState.sawHeredoc === true &&
					(condQuotedBodies.length > 0 || condSubs.length > 0) &&
					passesProseSinkWholeCommandPreChecks(cond.masked, condTopLevelSpans);
				inspectSubs(collectGuardSubstitutions(condSpans, condSubs, condQuotedBodies, condProsePass));
			}
		}
	}
}

export function bashCredentialTargets(command: string, env: NodeJS.ProcessEnv = process.env): string[] {
	if (typeof command !== "string" || command === "") return [];
	const home = resolveGuardHome(env);
	if (home === "") return [];
	const normalizedHome = normalizeAbsolutePath(home);
	const directories = SECRET_HOME_DIRECTORIES.map(secret => `${normalizedHome}/${secret}`);
	const found = new Set<string>();
	collectBashCredentialTargets(
		command,
		home,
		directories,
		env,
		found,
		true,
		0,
		0,
		createSubstitutionScanBudget(command.length),
	);
	return Array.from(found);
}
/**
 * Package-manager commands that create artifacts (package.json, lockfile,
 * node_modules) in whatever directory they run in.
 */
export const HOMEDIR_GUARDED_COMMANDS: ReadonlySet<string> = new Set([
	"npm",
	"npx",
	"bun",
	"bunx",
	"yarn",
	"pnpm",
	"pnpx",
]);

/** Subcommands that actually install / mutate the package tree. */
const INSTALL_SUBCOMMANDS = new Set([
	"install",
	"add",
	"i",
	"ci",
	"update",
	"upgrade",
	"remove",
	"uninstall",
	"init",
	"create",
	"link",
]);

/**
 * True when `command` is a package-manager invocation that would create
 * artifacts in the working directory. Does not flag read-only subcommands
 * like `npm ls` or `bun run`.
 */
function hasHomedirUnsafePackageInSpans(spans: readonly CommandSpan[]): boolean {
	for (const { text: seg } of spans) {
		const words = splitWords(seg).filter(w => w.text.length > 0);
		if (words.length === 0) continue;
		const cmd = words[0]!.text.replace(/^.*[/\\]/, ""); // basename
		if (!HOMEDIR_GUARDED_COMMANDS.has(cmd)) continue;
		// bare command without a subcommand — harmless
		if (words.length === 1) continue;
		const sub = words[1]!.text;
		if (sub.startsWith("-")) continue; // flags like `npm --version`
		if (INSTALL_SUBCOMMANDS.has(sub)) return true;
		// `npx` / `bunx` / `pnpx` always install transient packages
		if (cmd === "npx" || cmd === "bunx" || cmd === "pnpx") return true;
	}
	return false;
}

function isHomedirUnsafePackageCommandInner(
	command: string,
	allowProseSink: boolean,
	subDepth: number,
	unclosedDepth: number,
	budget: SubstitutionScanBudget,
): boolean {
	const primarySubs: ExtractedSubstitution[] = [];
	const quotedHeredocBodies: QuotedHeredocBody[] = [];
	const topLevelSpans: CommandSpan[] = [];
	const state: CommandSpanState = {
		extractedSubstitutions: primarySubs,
		quotedHeredocBodies,
		keepQuotedHeredocSpans: true,
		topLevelSpans,
	};
	const primarySpans = splitCommandSpans(command, false, "posix", undefined, state, true);
	if (state.heredocLimitExceeded) return true;
	if (hasHomedirUnsafePackageInSpans(primarySpans)) {
		return true;
	}
	const prosePreChecksPass =
		allowProseSink &&
		state.sawHeredoc === true &&
		(quotedHeredocBodies.length > 0 || primarySubs.length > 0) &&
		passesProseSinkWholeCommandPreChecks(command, topLevelSpans);
	const checkSubs = (subs: readonly ExtractedSubstitution[]): boolean => {
		const outcome = visitGuardSubstitutions(
			subs,
			subDepth,
			unclosedDepth,
			budget,
			(subText, nextSub, nextUnclosed, b) =>
				isHomedirUnsafePackageCommandInner(subText, false, nextSub, nextUnclosed, b) ? true : undefined,
		);
		return outcome !== undefined;
	};
	if (checkSubs(collectGuardSubstitutions(primarySpans, primarySubs, quotedHeredocBodies, prosePreChecksPass))) {
		return true;
	}
	if (state.sawHeredoc) {
		const collectFlatSubs = !(prosePreChecksPass && !state.sawNonProseHeredoc);
		const flatSubs: ExtractedSubstitution[] | undefined = collectFlatSubs ? [] : undefined;
		const flat = splitFlatCommandSpansWithTails(command, false, collectFlatRestartOffsets(command, state), flatSubs);
		if (flat.limitExceeded || hasHomedirUnsafePackageInSpans(flat.spans)) return true;
		if (
			flatSubs !== undefined &&
			checkSubs(filterFlatGuardSubstitutions(flatSubs, quotedHeredocBodies, prosePreChecksPass))
		) {
			return true;
		}
	}
	if (command.includes("#")) {
		const cond = neutralizeConditionalHashes(command, true);
		if (cond.limitExceeded) return true;
		if (cond.masked !== undefined) {
			const condSubs: ExtractedSubstitution[] = [];
			const condQuotedBodies: QuotedHeredocBody[] = [];
			const condTopLevelSpans: CommandSpan[] = [];
			const condState: CommandSpanState = {
				extractedSubstitutions: condSubs,
				quotedHeredocBodies: condQuotedBodies,
				keepQuotedHeredocSpans: true,
				topLevelSpans: condTopLevelSpans,
			};
			const condSpans = splitCommandSpans(cond.masked, false, "posix", undefined, condState, true);
			if (condState.heredocLimitExceeded || hasHomedirUnsafePackageInSpans(condSpans)) {
				return true;
			}
			const condProsePass =
				allowProseSink &&
				condState.sawHeredoc === true &&
				(condQuotedBodies.length > 0 || condSubs.length > 0) &&
				passesProseSinkWholeCommandPreChecks(cond.masked, condTopLevelSpans);
			if (checkSubs(collectGuardSubstitutions(condSpans, condSubs, condQuotedBodies, condProsePass))) {
				return true;
			}
		}
	}
	return false;
}

export function isHomedirUnsafePackageCommand(command: string): boolean {
	return isHomedirUnsafePackageCommandInner(command, true, 0, 0, createSubstitutionScanBudget(command.length));
}
