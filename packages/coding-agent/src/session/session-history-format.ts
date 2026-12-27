/**
 * Concise markdown transcript serializer for `history://` URLs.
 *
 * Unlike `session-dump-format.ts` (verbose `/dump` export), this emits a
 * compressed transcript: full user/assistant/developer text, tool call +
 * result pairs collapsed to single lines, thinking elided, custom messages
 * as one-liners. No system prompt, no tool catalog, no config sections.
 */
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import type { AgentMessage } from "@veyyon/agent-core";
import type { AssistantMessage, ImageContent, TextContent, ToolResultMessage, VideoContent } from "@veyyon/ai";
import { isTextBlobRef } from "@veyyon/kernel/session/blob-store";
import type {
	PrepareHistoryMessageOptions,
	PrepareHistoryMessageResult,
	TextBlobSiteClassifier,
	TextBlobSiteMode,
} from "@veyyon/kernel/session/session-loader";
// Owners, not the `@veyyon/utils` barrel: 3 modules against 74.
import { collapseWhitespace } from "@veyyon/utils/collapse-whitespace";
import { contentText } from "@veyyon/utils/content-text";
import { formatCount, truncate } from "@veyyon/utils/format";
import { escapeXmlText } from "@veyyon/utils/sanitize-text";
import { INTENT_FIELD } from "@veyyon/wire";
import type { BashExecutionMessage, PythonExecutionMessage } from "../tools/shell/execution-messages";
import type {
	BranchSummaryMessage,
	CompactionSummaryMessage,
	CustomMessage,
	FileMentionMessage,
	HookMessage,
} from "./messages";
export const MAX_RECORD_BYTES = 8 * 1024 * 1024;
export const MAX_INDEX_ENTRIES = 100_000;
const BOUNDED_FRAMING_HEADROOM = 4096;
const PREVIEW_TEXT_BLOB_CAP_BYTES = 4096;
const MAX_TOTAL_PREVIEW_TEXT_BYTES = 64 * 1024;
const TRUNCATED_PAYLOAD_NOTICE =
	"[truncated: stored text exceeded bounded history budget; read exact record with ?entry=<id> or search with ?q=<term>]";

export interface FormattedSessionHistory {
	content: string;
	/** True when rendering stopped at `maxLines` or any stored text payload was truncated. */
	incomplete: boolean;
	/** True when at least one stored text payload exceeded the bounded history budget. */
	payloadTruncated: boolean;
}

export interface HistoryFormatOptions {
	/** Optional H1 prepended to the transcript. */
	title?: string;
	/** Render assistant thinking blocks (default: elided). */
	includeThinking?: boolean;
	/** Render tool intent comment before tool call lines. */
	includeToolIntent?: boolean;
	/** Render watched-session roles as inline `**agent**:` / `**user**:` labels (collapsing consecutive same-role messages) instead of `## ` headings, so a primary transcript embedded inside an advisor turn stays visually distinct. */
	watchedRoles?: boolean;
	/**
	 * Expand the primary agent's injected constraint context — plan mode's rules
	 * (`plan-mode-context`) and the approved plan it implements
	 * (`plan-mode-reference`) — verbatim instead of as a truncated one-liner,
	 * wrapped in a `<primary-context>` tag so a reviewer reads it as the primary's
	 * instructions, not its own. The advisor sets this: a truncated rule (plan
	 * mode's "NEVER create files … except the plan file") makes it raise false
	 * blockers. See {@link PRIMARY_CONTEXT_CUSTOM_TYPES}. Other custom messages
	 * still collapse to a one-liner.
	 */
	expandPrimaryContext?: boolean;
	/**
	 * Append the full unified diff (from a tool result's `details.diff`) below
	 * edit/apply_patch tool lines, instead of just the path. The advisor sets
	 * this so it sees what changed without re-reading the file.
	 */
	expandEditDiffs?: boolean;
	/** Stop after this many markdown lines without rendering later messages. */
	maxLines?: number;
	/** Restore stored payloads only when the requested view reaches this message. */
	prepareMessage?: (
		message: AgentMessage,
		opts?: PrepareHistoryMessageOptions,
	) => Promise<PrepareHistoryMessageResult> | Promise<void>;
}

/** Max length of the primary-arg summary inside `→ tool(...)` lines. */
const PRIMARY_ARG_MAX = 120;
const SKILL_PROMPT_ARGS_MAX = 500;

/** Per-tool preference order for the most informative scalar argument. */
const PRIMARY_ARG_KEYS = [
	"path",
	"file_path",
	"filePath",
	"command",
	"cmd",
	"pattern",
	"url",
	"query",
	"prompt",
	"assignment",
	"note",
	"message",
	"op",
	"name",
	"id",
] as const;

/** Collapse whitespace runs and truncate to `max` chars with an ellipsis. */
function oneLine(text: string, max = PRIMARY_ARG_MAX): string {
	if (text.length > max * 4) {
		let start = 0;
		const searchLimit = Math.min(text.length, 1024);
		while (start < searchLimit && text.charCodeAt(start) <= 32) {
			start++;
		}
		text = text.slice(start, start + max * 4);
	}
	return truncate(collapseWhitespace(text), max);
}

/** Join the text blocks of a string-or-blocks content field. Images become `[image]`. */
// This view renders image blocks as an "[image]" placeholder rather than
// dropping them, so the reader sees that an image was present.
const contentToText = (content: string | readonly (TextContent | ImageContent | VideoContent)[]): string =>
	contentText(content, { image: "[image]" });

async function preflightContentBytes(
	content: unknown,
	maxBytes = MAX_RECORD_BYTES,
	signal?: AbortSignal,
): Promise<void> {
	signal?.throwIfAborted();
	if (typeof content === "string") {
		if (content.length > maxBytes) {
			throw new Error(`Session history formatting exceeded the ${maxBytes} byte output cap`);
		}
	} else if (Array.isArray(content)) {
		let total = 0;
		for (let i = 0; i < content.length; i++) {
			if ((i & 255) === 0) {
				await yieldToEventLoop();
				signal?.throwIfAborted();
			}
			const part = content[i];
			if (part && typeof part === "object" && "text" in part && typeof part.text === "string") {
				total += part.text.length + 1;
				if (total > maxBytes) {
					throw new Error(`Session history formatting exceeded the ${maxBytes} byte output cap`);
				}
			}
		}
	}
}

function* extractFirstLinePreview(text: string, max = PRIMARY_ARG_MAX): Generator<undefined, string> {
	let start = 0;
	let scanned = 0;
	const CHUNK = 32_768;
	while (start < text.length && text.charCodeAt(start) <= 32) {
		if (text.charCodeAt(start) === 10) break;
		start++;
		scanned++;
		if ((scanned & (CHUNK - 1)) === 0) yield undefined;
	}
	if (start >= text.length || text.charCodeAt(start) === 10) {
		return "";
	}
	let end = start;
	while (end < text.length && text.charCodeAt(end) !== 10 && end - start < max * 4) {
		end++;
	}
	return oneLine(text.slice(start, end), max);
}

function* scanTextLines(text: string): Generator<undefined, number> {
	if (!text) return 0;
	let count = 1;
	const CHUNK_SIZE = 32_768;
	for (let i = 0; i < text.length; i++) {
		if (text.charCodeAt(i) === 10) count++;
		if (((i + 1) & (CHUNK_SIZE - 1)) === 0) yield undefined;
	}
	return count;
}

function* summarizeToolResult(result: ToolResultMessage): Generator<undefined, { lines: number; firstLine?: string }> {
	const content = result.content;
	if (!content) return { lines: 0 };
	let lines = 0;
	let firstLine: string | undefined;
	const CHUNK_SIZE = 32_768;
	let scanned = 0;

	const rawContent: unknown = result.content;
	if (typeof rawContent === "string") {
		lines = rawContent.length ? 1 : 0;
		if (result.isError) {
			firstLine = yield* extractFirstLinePreview(rawContent);
		}
		for (let i = 0; i < rawContent.length; i++) {
			if (rawContent.charCodeAt(i) === 10) lines++;
			scanned++;
			if ((scanned & (CHUNK_SIZE - 1)) === 0) yield undefined;
		}
		return { lines, firstLine };
	}

	let firstLineFound = !result.isError;
	let emitted = 0;
	let hasText = false;
	for (const block of content) {
		if (block.type === "text") {
			const text = block.text;
			if (emitted++ > 0) lines++;
			hasText ||= text.length > 0;
			if (!firstLineFound) {
				firstLine = yield* extractFirstLinePreview(text);
				firstLineFound = true;
			}
			for (let i = 0; i < text.length; i++) {
				if (text.charCodeAt(i) === 10) lines++;
				scanned++;
				if ((scanned & (CHUNK_SIZE - 1)) === 0) yield undefined;
			}
		} else if (block.type === "image") {
			if (emitted++ > 0) lines++;
			hasText = true;
			if (!firstLineFound) {
				firstLine = "[image]";
				firstLineFound = true;
			}
		}
	}
	if (hasText || emitted > 1) lines++;
	return { lines, firstLine };
}

function primaryArgValue(value: unknown, maxChars = PRIMARY_ARG_MAX * 4): string {
	if (typeof value === "string" && value.length > 0) {
		return value.length > maxChars ? value.slice(0, maxChars) : value;
	}
	if (Array.isArray(value) && value.length > 0) {
		let joined = "";
		for (let i = 0; i < Math.min(value.length, 32) && joined.length < maxChars; i++) {
			const item = value[i];
			if (typeof item !== "string") return "";
			const slice = item.length > maxChars ? item.slice(0, maxChars) : item;
			joined = joined ? `${joined}, ${slice}` : slice;
		}
		return joined;
	}
	return "";
}

/** Preview only: never visit a whole nested argument or invoke its JSON hooks. */
function argumentPreview(value: unknown): string {
	let output = "";
	let nodes = 0;
	const append = (text: string) => {
		output += text.slice(0, 256 - output.length);
	};
	const visit = (item: unknown, depth: number): void => {
		if (output.length >= 256) return;
		if (++nodes > 64 || depth > 4) {
			append("…");
			return;
		}
		if (typeof item === "string") {
			append(JSON.stringify(item.slice(0, 256 - output.length)));
		} else if (item === null || typeof item !== "object") {
			append(typeof item === "number" || typeof item === "boolean" ? String(item) : "null");
		} else if (Array.isArray(item)) {
			append("[");
			for (let i = 0; i < item.length && output.length < 256 && nodes < 64; i++) {
				if (i) append(",");
				visit(item[i], depth + 1);
			}
			append("]");
		} else {
			append("{");
			let keys = 0;
			for (const key in item) {
				if (output.length >= 256 || nodes >= 64 || keys >= 16) break;
				if (!Object.hasOwn(item, key)) continue;
				if (keys++) append(",");
				append(JSON.stringify(key.slice(0, 256 - output.length)));
				append(":");
				visit((item as Record<string, unknown>)[key], depth + 1);
			}
			append("}");
		}
	};
	visit(value, 0);
	return output;
}

/** Count nested argument bytes cooperatively; reject excessive depth or work too. */
async function preflightArgumentBytes(value: unknown, signal?: AbortSignal): Promise<number> {
	let bytes = 0;
	let nodes = 0;
	function* walk(item: unknown, depth: number): Generator<void> {
		if (++nodes > 65_536 || depth > 64) {
			throw new Error("Session history formatting exceeded the tool argument complexity cap");
		}
		if ((nodes & 255) === 0) yield;
		if (typeof item === "string") {
			// Each UTF-16 unit requires at least one JSON byte. Bound the scan first.
			if (item.length > MAX_RECORD_BYTES) bytes = MAX_RECORD_BYTES + 1;
			else {
				bytes += 2;
				for (let i = 0; i < item.length && bytes <= MAX_RECORD_BYTES; i += 4096) {
					bytes += Buffer.byteLength(JSON.stringify(item.slice(i, i + 4096)), "utf8") - 2;
					yield;
				}
			}
		} else if (item && typeof item === "object") {
			bytes += 2;
			if (Array.isArray(item)) {
				bytes += Math.max(0, item.length - 1);
				if (bytes > MAX_RECORD_BYTES)
					throw new Error("Session history formatting exceeded the tool argument byte cap");
				for (const child of item) yield* walk(child, depth + 1);
			} else {
				for (const key in item) {
					if (!Object.hasOwn(item, key)) continue;
					yield* walk(key, depth + 1);
					bytes += 2;
					yield* walk((item as Record<string, unknown>)[key], depth + 1);
				}
			}
		} else {
			bytes += typeof item === "number" ? 24 : 5;
		}
		if (bytes > MAX_RECORD_BYTES) {
			throw new Error(`Session history formatting exceeded the ${MAX_RECORD_BYTES} byte output cap`);
		}
	}
	for (const _step of walk(value, 0)) {
		await yieldToEventLoop();
		signal?.throwIfAborted();
	}
	signal?.throwIfAborted();
	return bytes;
}

/** Pick the most informative scalar argument of a tool call. */
function primaryArg(name: string, args: Record<string, unknown> | undefined): string {
	if (!args || typeof args !== "object") return "";
	// Advisor note is the most informative summary; preserve severity too.
	if (name === "advise") {
		const note = primaryArgValue(args.note);
		const severity = primaryArgValue(args.severity);
		if (note && severity) return oneLine(`${severity}: ${note}`);
		if (note) return oneLine(note);
		if (severity) return oneLine(severity);
	}
	if (name === "search") {
		const type = primaryArgValue(args.type);
		const input = primaryArgValue(args.input);
		const path = primaryArgValue(args.path);
		if (type && input && path) return oneLine(`${type}: ${input} @ ${path}`);
		if (type && input) return oneLine(`${type}: ${input}`);
		if (input) return oneLine(input);
	}
	for (const key of PRIMARY_ARG_KEYS) {
		const value = args[key];
		const summary = primaryArgValue(value);
		if (summary) return oneLine(summary);
	}
	// Fallback: first non-intent string arg, then a compact JSON of the args.
	const rest: Record<string, unknown> = {};
	let restCount = 0;
	for (const key in args) {
		if (key === INTENT_FIELD) continue;
		const value = args[key];
		if (typeof value === "string" && value.length > 0) return oneLine(primaryArgValue(value));
		if (restCount < 16) {
			rest[key] = typeof value === "string" && value.length > 256 ? value.slice(0, 256) : value;
		}
		restCount++;
		if (restCount > 32) break;
	}
	if (restCount === 0) return "{}";
	try {
		return oneLine(argumentPreview(rest));
	} catch {
		return oneLine(`{unserializable: ${Object.keys(rest).slice(0, 8).join(", ")}}`);
	}
}

/**
 * Wrap a diff body in a backtick fence sized to outlast the longest backtick
 * run inside it, so a diff that touches markdown (triple backticks) can't break
 * out of the fence. Info string `diff` for syntax highlighting.
 */
function fenceDiff(diff: string): string {
	const longest = diff.match(/`+/g)?.reduce((m, run) => Math.max(m, run.length), 0) ?? 0;
	const fence = "`".repeat(Math.max(3, longest + 1));
	return `${fence}diff\n${diff}\n${fence}`;
}

/** One line per tool call: `→ read(src/foo.ts:50-80) ⇒ ok · 31 lines`. */
function* toolCallLine(
	name: string,
	args: Record<string, unknown> | undefined,
	result: ToolResultMessage | undefined,
	includeToolIntent?: boolean,
	expandEditDiffs?: boolean,
	truncatedMessages?: WeakSet<AgentMessage>,
): Generator<void | AgentMessage, string> {
	const head = `→ ${name}(${primaryArg(name, args)})`;
	let base: string;
	if (!result) {
		base = `${head} ⇒ pending`;
	} else {
		yield result;
		const { lines, firstLine } = yield* summarizeToolResult(result);
		const count = truncatedMessages?.has(result) ? `${lines}+ lines (truncated)` : formatCount("line", lines);
		if (result.isError) {
			base = firstLine ? `${head} ⇒ error · ${count} — ${firstLine}` : `${head} ⇒ error · ${count}`;
		} else {
			base = `${head} ⇒ ok · ${count}`;
		}
	}

	if (expandEditDiffs) {
		const diff = (result?.details as { diff?: unknown } | undefined)?.diff;
		if (typeof diff === "string" && diff.trim()) {
			base = `${base}\n${fenceDiff(diff)}`;
		}
	}

	const intent = includeToolIntent ? args?.[INTENT_FIELD] : undefined;
	if (typeof intent === "string" && intent.trim()) {
		const formattedIntent = oneLine(intent, 80);
		return `// ${formattedIntent}\n${base}`;
	}
	return base;
}

/** One line for a user-initiated `!`/`$` execution. */
function* executionLine(
	kind: "bash" | "python",
	source: string,
	msg: BashExecutionMessage | PythonExecutionMessage,
	truncatedMessages?: WeakSet<AgentMessage>,
): Generator<undefined, string> {
	const status = msg.cancelled
		? "cancelled"
		: msg.exitCode !== undefined && msg.exitCode !== 0
			? `error · exit ${msg.exitCode}`
			: "ok";
	const lines = yield* scanTextLines(msg.output);
	const count = truncatedMessages?.has(msg) ? `${lines}+ lines (truncated)` : formatCount("line", lines);
	return `→ ${kind}! ${oneLine(source)} ⇒ ${status} · ${count}`;
}

/**
 * Hidden custom messages that inject the primary agent's operative *constraints*
 * — plan mode's rules and the approved plan it implements. A reviewer (the
 * advisor) must read these verbatim; truncating them hides load-bearing
 * exceptions (e.g. plan mode permits exactly one plan file). Every other custom
 * type stays a one-liner.
 *
 * Deliberately excludes `goal-mode-context`: its body carries live budget
 * counters (tokens/seconds used) that change every turn, so it can neither be
 * deduped against a prior copy nor expanded each turn without flooding the
 * reviewer — and its constraints don't drive the file-write misreads this
 * targets.
 */
export const PRIMARY_CONTEXT_CUSTOM_TYPES: ReadonlySet<string> = new Set(["plan-mode-context", "plan-mode-reference"]);

/** Hidden non-primary custom messages whose content is needed to understand visible transcript entries. */
const CONTEXTUAL_NON_PRIMARY_HIDDEN_CUSTOM_TYPES: Record<string, true> = {
	"image-attachment-description": true,
};

/** One-liner for custom/hook messages: `[irc] A → B: body…`. */
function customOneLiner(msg: CustomMessage | HookMessage): string {
	const details = (msg.details ?? {}) as Record<string, unknown>;
	const str = (key: string): string => (typeof details[key] === "string" ? (details[key] as string) : "");
	switch (msg.customType) {
		case "irc:incoming":
			return `[irc] ${str("from") || "?"} → me: ${oneLine(str("message"))}`;
		case "irc:relay":
			return `[irc] ${str("from") || "?"} → ${str("to") || "?"}: ${oneLine(str("body"))}`;
		case "async-result": {
			const jobs = Array.isArray(details.jobs) && details.jobs.length > 0 ? details.jobs : [details];
			const labels = jobs
				.map(job => {
					const j = (job ?? {}) as Record<string, unknown>;
					return typeof j.label === "string" && j.label ? j.label : typeof j.jobId === "string" ? j.jobId : "job";
				})
				.join(", ");
			return `[async-result] ${oneLine(labels)}`;
		}
		case "skill-prompt": {
			// The rendered skill body precedes the request and can consume the entire preview.
			const name = str("name").trim();
			const label = name ? `skill:${name}` : "skill-prompt";
			const args = str("args").trim();
			const request = str("prompt").trim() || (args ? `User: ${args}` : "");
			const preview = request ? oneLine(request, SKILL_PROMPT_ARGS_MAX) : oneLine(contentToText(msg.content));
			return `[${label}] ${preview}`;
		}
		default:
			return `[${msg.customType}] ${oneLine(contentToText(msg.content))}`;
	}
}

/**
 * Format a session's message array as a concise markdown transcript.
 *
 * `messages` is the session's in-memory message array (or the read-only
 * equivalent loaded from a session file) — the same shapes
 * `session-dump-format.ts` consumes.
 */
function* historyMarkdownSteps(
	messages: unknown[],
	opts?: HistoryFormatOptions,
	truncatedMessages?: WeakSet<AgentMessage>,
): Generator<string | AgentMessage | void, void> {
	const typed = (messages ?? []) as AgentMessage[];
	if (opts?.title) {
		yield `# ${opts.title}`;
		yield "";
	}

	// A user-only prefix needs no lookahead. Build the result index only when
	// a rendered tool call needs it, preserving last-result-wins semantics.
	let resultsByCallId: Map<string, ToolResultMessage> | undefined;
	function* resultForCall(id: string): Generator<undefined, ToolResultMessage | undefined> {
		if (!resultsByCallId) {
			resultsByCallId = new Map<string, ToolResultMessage>();
			for (const msg of typed) {
				yield undefined;
				if (msg.role === "toolResult") resultsByCallId.set(msg.toolCallId, msg);
			}
		}
		return resultsByCallId.get(id);
	}
	const consumed = new Set<string>();
	let lastWatchedLabel: string | undefined;

	for (const msg of typed) {
		yield msg;
		switch (msg.role) {
			case "user":
			case "developer": {
				const text = contentToText(msg.content);
				const isTruncated = truncatedMessages?.has(msg) === true;
				if (!text.trim() && !isTruncated) break;
				if (opts?.watchedRoles) {
					const label = `**${msg.role}**:`;
					if (lastWatchedLabel === label) {
						if (text) yield text;
						if (isTruncated) yield TRUNCATED_PAYLOAD_NOTICE;
						yield "";
					} else {
						yield label;
						if (text) yield text;
						if (isTruncated) yield TRUNCATED_PAYLOAD_NOTICE;
						yield "";
						lastWatchedLabel = label;
					}
				} else {
					yield `## ${msg.role}`;
					yield "";
					if (text) yield text;
					if (isTruncated) yield TRUNCATED_PAYLOAD_NOTICE;
					yield "";
				}
				break;
			}
			case "assistant": {
				const assistantMsg = msg as AssistantMessage;
				let headerEmitted = false;
				const emitAssistantHeader = function* (): Generator<string, void> {
					if (headerEmitted) return;
					headerEmitted = true;
					if (opts?.watchedRoles) {
						const label = "**agent**:";
						if (lastWatchedLabel !== label) {
							yield label;
							lastWatchedLabel = label;
						}
					} else {
						yield "## assistant";
						yield "";
					}
				};
				for (const block of assistantMsg.content) {
					yield undefined;
					let line: string | undefined;
					if (block.type === "text") {
						if (block.text.trim()) line = block.text;
					} else if (block.type === "toolCall") {
						const result = yield* resultForCall(block.id);
						if (result) consumed.add(block.id);
						line = yield* toolCallLine(
							block.name,
							block.arguments,
							result,
							opts?.includeToolIntent,
							opts?.expandEditDiffs,
							truncatedMessages,
						);
					} else if (opts?.includeThinking && block.type === "thinking" && block.thinking.trim()) {
						line = `_thinking:_ ${block.thinking}`;
					}
					if (line) {
						yield* emitAssistantHeader();
						yield line;
					}
				}
				if (truncatedMessages?.has(msg)) {
					yield* emitAssistantHeader();
					yield TRUNCATED_PAYLOAD_NOTICE;
				}
				if (headerEmitted) {
					yield "";
				}
				break;
			}
			case "toolResult": {
				if (consumed.has(msg.toolCallId)) break;
				const line = yield* toolCallLine(
					msg.toolName,
					undefined,
					msg,
					opts?.includeToolIntent,
					opts?.expandEditDiffs,
					truncatedMessages,
				);
				yield line;
				yield "";
				lastWatchedLabel = undefined;
				break;
			}
			case "bashExecution": {
				const bashMsg = msg as BashExecutionMessage;
				if (bashMsg.excludeFromContext) break;
				const line = yield* executionLine("bash", bashMsg.command, bashMsg, truncatedMessages);
				yield line;
				yield "";
				lastWatchedLabel = undefined;
				break;
			}
			case "pythonExecution": {
				const pythonMsg = msg as PythonExecutionMessage;
				if (pythonMsg.excludeFromContext) break;
				const line = yield* executionLine("python", pythonMsg.code, pythonMsg, truncatedMessages);
				yield line;
				yield "";
				lastWatchedLabel = undefined;
				break;
			}
			case "custom":
			case "hookMessage": {
				const custom = msg as CustomMessage | HookMessage;
				if (
					custom.display === false &&
					!PRIMARY_CONTEXT_CUSTOM_TYPES.has(custom.customType) &&
					CONTEXTUAL_NON_PRIMARY_HIDDEN_CUSTOM_TYPES[custom.customType] !== true
				) {
					break;
				}
				if (opts?.expandPrimaryContext && PRIMARY_CONTEXT_CUSTOM_TYPES.has(custom.customType)) {
					const text = contentToText(custom.content).trim();
					if (text) {
						yield `<primary-context kind="${custom.customType}">`;
						yield escapeXmlText(text);
						yield "</primary-context>";
						if (truncatedMessages?.has(msg)) yield TRUNCATED_PAYLOAD_NOTICE;
						yield "";
					} else if (truncatedMessages?.has(msg)) {
						yield TRUNCATED_PAYLOAD_NOTICE;
						yield "";
					}
				} else {
					yield customOneLiner(custom);
					if (truncatedMessages?.has(msg)) yield TRUNCATED_PAYLOAD_NOTICE;
					yield "";
				}
				lastWatchedLabel = undefined;
				break;
			}
			case "branchSummary": {
				const branchMsg = msg as BranchSummaryMessage;
				yield `[branch] from ${branchMsg.fromId}: ${oneLine(branchMsg.summary)}`;
				if (truncatedMessages?.has(msg)) yield TRUNCATED_PAYLOAD_NOTICE;
				yield "";
				lastWatchedLabel = undefined;
				break;
			}
			case "compactionSummary": {
				const compactMsg = msg as CompactionSummaryMessage;
				yield `[compaction] ${oneLine(compactMsg.summary)}`;
				if (truncatedMessages?.has(msg)) yield TRUNCATED_PAYLOAD_NOTICE;
				yield "";
				lastWatchedLabel = undefined;
				break;
			}
			case "fileMention": {
				const fileMsg = msg as FileMentionMessage;
				yield `[file-mention] ${oneLine(fileMsg.files.map(f => f.path).join(", "))}`;
				yield "";
				lastWatchedLabel = undefined;
				break;
			}
		}
	}
}

export function formatSessionHistoryMarkdown(messages: unknown[], opts?: HistoryFormatOptions): string {
	const steps = historyMarkdownSteps(messages, opts);
	const lines: string[] = [];
	let step = steps.next();
	while (!step.done) {
		if (typeof step.value === "string") {
			lines.push(step.value);
		}
		step = steps.next();
	}
	return `${lines.join("\n").trim()}\n`;
}

function isContentTextBlockPath(path: readonly (string | number)[], content: unknown): boolean {
	if (path.length === 1 && path[0] === "content") return true;
	if (path.length !== 3 || path[0] !== "content" || typeof path[1] !== "number" || path[2] !== "text") {
		return false;
	}
	if (!Array.isArray(content)) return false;
	const block = content[path[1]];
	return Boolean(block && typeof block === "object" && (block as { type?: unknown }).type === "text");
}

function classifyHistoryMessageTextSite(
	path: readonly (string | number)[],
	root: unknown,
	includeThinking: boolean,
	expandEditDiffs: boolean,
	expandPrimaryContext: boolean,
): TextBlobSiteMode {
	if (!root || typeof root !== "object" || !("role" in root)) return "skip";
	const msg = root as AgentMessage;
	switch (msg.role) {
		case "user":
		case "developer":
			return isContentTextBlockPath(path, msg.content) ? "budget" : "skip";
		case "assistant": {
			if (path[0] === "content" && typeof path[1] === "number") {
				const content = (msg as AssistantMessage).content;
				const block = Array.isArray(content) ? content[path[1]] : undefined;
				if (block && typeof block === "object") {
					if (block.type === "text" && path.length === 3 && path[2] === "text") return "budget";
					if (block.type === "thinking" && path.length === 3 && path[2] === "thinking") {
						return includeThinking ? "budget" : "skip";
					}
					if (block.type === "toolCall" && path[2] === "arguments") {
						return "preview";
					}
				}
			}
			return "skip";
		}
		case "toolResult": {
			if (isContentTextBlockPath(path, msg.content)) return "budget";
			if (expandEditDiffs && path.length === 2 && path[0] === "details" && path[1] === "diff") {
				return "budget";
			}
			return "skip";
		}
		case "bashExecution": {
			const bashMsg = msg as BashExecutionMessage;
			if (bashMsg.excludeFromContext) return "skip";
			if (path.length === 1 && path[0] === "output") return "budget";
			if (path.length === 1 && path[0] === "command") return "preview";
			return "skip";
		}
		case "pythonExecution": {
			const pythonMsg = msg as PythonExecutionMessage;
			if (pythonMsg.excludeFromContext) return "skip";
			if (path.length === 1 && path[0] === "output") return "budget";
			if (path.length === 1 && path[0] === "code") return "preview";
			return "skip";
		}
		case "custom":
		case "hookMessage": {
			const custom = msg as CustomMessage | HookMessage;
			if (
				custom.display === false &&
				!PRIMARY_CONTEXT_CUSTOM_TYPES.has(custom.customType) &&
				CONTEXTUAL_NON_PRIMARY_HIDDEN_CUSTOM_TYPES[custom.customType] !== true
			) {
				return "skip";
			}
			if (expandPrimaryContext && PRIMARY_CONTEXT_CUSTOM_TYPES.has(custom.customType)) {
				return isContentTextBlockPath(path, custom.content) ? "budget" : "skip";
			}
			if (path[0] === "details") return "preview";
			if (
				path[0] === "content" &&
				custom.customType !== "irc:incoming" &&
				custom.customType !== "irc:relay" &&
				custom.customType !== "async-result"
			) {
				return "preview";
			}
			return "skip";
		}
		case "branchSummary":
		case "compactionSummary":
			return path.length === 1 && path[0] === "summary" ? "budget" : "skip";
		case "fileMention":
			return path.length === 3 && path[0] === "files" && typeof path[1] === "number" && path[2] === "path"
				? "preview"
				: "skip";
		default:
			return "skip";
	}
}

const HISTORY_TEXT_SITE_CLASSIFIERS = new Map<number, TextBlobSiteClassifier>();

function historyTextSiteClassifier(opts?: HistoryFormatOptions): TextBlobSiteClassifier {
	const includeThinking = opts?.includeThinking === true;
	const expandEditDiffs = opts?.expandEditDiffs === true;
	const expandPrimaryContext = opts?.expandPrimaryContext === true;
	const key = (includeThinking ? 1 : 0) | (expandEditDiffs ? 2 : 0) | (expandPrimaryContext ? 4 : 0);
	let classifier = HISTORY_TEXT_SITE_CLASSIFIERS.get(key);
	if (!classifier) {
		classifier = (path, root) =>
			classifyHistoryMessageTextSite(path, root, includeThinking, expandEditDiffs, expandPrimaryContext);
		HISTORY_TEXT_SITE_CLASSIFIERS.set(key, classifier);
	}
	return classifier;
}

function measureInlineMessageBytes(msg: AgentMessage, opts?: HistoryFormatOptions): number {
	let total = 0;
	if ("content" in msg) {
		const content = msg.content;
		if (typeof content === "string") {
			if (!isTextBlobRef(content)) total += Buffer.byteLength(content, "utf8");
		} else if (Array.isArray(content)) {
			// Account for per-part join newlines and preflightContentBytes's +1 per part.
			total += content.length;
			for (const part of content) {
				if (!part || typeof part !== "object") continue;
				if (part.type === "text" && "text" in part && typeof part.text === "string" && !isTextBlobRef(part.text)) {
					total += Buffer.byteLength(part.text, "utf8");
				} else if (
					msg.role === "assistant" &&
					opts?.includeThinking &&
					part.type === "thinking" &&
					"thinking" in part &&
					typeof part.thinking === "string" &&
					!isTextBlobRef(part.thinking)
				) {
					total += Buffer.byteLength(part.thinking, "utf8");
				}
			}
		}
	}
	if (msg.role === "toolResult" && opts?.expandEditDiffs) {
		const diff = (msg.details as { diff?: unknown } | undefined)?.diff;
		if (typeof diff === "string" && !isTextBlobRef(diff)) {
			total += Buffer.byteLength(diff, "utf8");
		}
	}
	if ("summary" in msg && typeof msg.summary === "string" && !isTextBlobRef(msg.summary)) {
		total += Buffer.byteLength(msg.summary, "utf8");
	}
	if ("output" in msg && typeof msg.output === "string" && !isTextBlobRef(msg.output)) {
		total += Buffer.byteLength(msg.output, "utf8");
	}
	return total;
}

function messageTextBlobBudget(msg: AgentMessage, emittedBytes: number, opts?: HistoryFormatOptions): number {
	const inlineBytes = measureInlineMessageBytes(msg, opts);
	const summaryOnly =
		(msg.role === "toolResult" && !opts?.expandEditDiffs) ||
		msg.role === "bashExecution" ||
		msg.role === "pythonExecution";
	const cap = summaryOnly ? MAX_RECORD_BYTES : Math.max(0, MAX_RECORD_BYTES - emittedBytes - BOUNDED_FRAMING_HEADROOM);
	return Math.max(0, cap - inlineBytes);
}

async function preflightHistoryMessage(
	msg: AgentMessage,
	opts?: HistoryFormatOptions,
	signal?: AbortSignal,
	boundedEmittedBytes?: number,
): Promise<boolean> {
	if (!msg || typeof msg !== "object") return false;
	const classifyTextSite = historyTextSiteClassifier(opts);
	const prepareOpts: PrepareHistoryMessageOptions =
		boundedEmittedBytes !== undefined
			? {
					maxTotalTextBytes: messageTextBlobBudget(msg, boundedEmittedBytes, opts),
					maxPreviewTextBytes: PREVIEW_TEXT_BLOB_CAP_BYTES,
					maxTotalPreviewTextBytes: MAX_TOTAL_PREVIEW_TEXT_BYTES,
					classifyTextSite,
					skipImages: true,
				}
			: {
					maxPreviewTextBytes: PREVIEW_TEXT_BLOB_CAP_BYTES,
					maxTotalPreviewTextBytes: MAX_TOTAL_PREVIEW_TEXT_BYTES,
					classifyTextSite,
					skipImages: true,
				};
	const prepared = await opts?.prepareMessage?.(msg, prepareOpts);
	const truncated = prepared?.truncated === true;
	if ("content" in msg) await preflightContentBytes(msg.content, MAX_RECORD_BYTES, signal);
	if (msg.role !== "assistant" || !Array.isArray(msg.content)) return truncated;
	let totalAssistantText = 0;
	let totalArgumentBytes = 0;
	for (let bi = 0; bi < msg.content.length; bi++) {
		if ((bi & 255) === 0) {
			await yieldToEventLoop();
			signal?.throwIfAborted();
		}
		const block = msg.content[bi];
		if (!block || typeof block !== "object") continue;
		if (block.type === "text" && typeof block.text === "string") {
			totalAssistantText += block.text.length;
		} else if (opts?.includeThinking && block.type === "thinking" && typeof block.thinking === "string") {
			totalAssistantText += block.thinking.length;
		} else if (block.type === "toolCall") {
			totalArgumentBytes += await preflightArgumentBytes(block.arguments, signal);
		}
		if (totalAssistantText > MAX_RECORD_BYTES || totalArgumentBytes > MAX_RECORD_BYTES) {
			throw new Error(`Session history formatting exceeded the ${MAX_RECORD_BYTES} byte output cap`);
		}
	}
	return truncated;
}

async function formatHistoryPrefix(
	messages: unknown[],
	opts: HistoryFormatOptions,
	signal?: AbortSignal,
): Promise<FormattedSessionHistory> {
	const limit = opts.maxLines!;
	if (messages.length > MAX_INDEX_ENTRIES) {
		throw new Error(`Session history formatting exceeded the ${MAX_INDEX_ENTRIES} message entry cap`);
	}
	if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Invalid history line limit");
	const parts: string[] = [];
	const preflighted = new WeakSet<AgentMessage>();
	const truncatedMessages = new WeakSet<AgentMessage>();
	let payloadTruncated = false;
	let lines = 0;
	let bytes = 0;
	let started = false;
	let steps = 0;
	for (const part of historyMarkdownSteps(messages, opts, truncatedMessages)) {
		signal?.throwIfAborted();
		if (++steps % 64 === 0) await yieldToEventLoop();
		if (part === undefined) continue;
		if (typeof part !== "string") {
			if (part && !preflighted.has(part)) {
				preflighted.add(part);
				if (await preflightHistoryMessage(part, opts, signal, bytes)) {
					truncatedMessages.add(part);
					payloadTruncated = true;
				}
			}
			continue;
		}
		const text = started ? part : part.trimStart();
		if (!started && !text) continue;
		started = true;
		let from = 0;
		for (;;) {
			const newline = text.indexOf("\n", from);
			const end = newline === -1 ? text.length : newline;
			const line = text.slice(from, end);
			const nextBytes = bytes + Buffer.byteLength(line, "utf8") + 1;
			if (nextBytes > MAX_RECORD_BYTES) {
				if (payloadTruncated) {
					return {
						content: `${parts.join("\n").trimEnd()}\n`,
						incomplete: true,
						payloadTruncated: true,
					};
				}
				throw new Error(`Session history formatting exceeded the ${MAX_RECORD_BYTES} byte output cap`);
			}
			bytes = nextBytes;
			parts.push(line);
			if (++lines >= limit) {
				return {
					content: `${parts.join("\n")}\n`,
					incomplete: true,
					payloadTruncated,
				};
			}
			if (newline === -1) break;
			from = newline + 1;
		}
	}
	return {
		content: `${parts.join("\n").trimEnd()}\n`,
		incomplete: payloadTruncated,
		payloadTruncated,
	};
}

/** Yield between rendering batches so cancellation and deadline timers can run, returning truncation metadata. */
export async function formatSessionHistoryMarkdownDetailedAsync(
	messages: unknown[],
	opts?: HistoryFormatOptions,
	signal?: AbortSignal,
): Promise<FormattedSessionHistory> {
	signal?.throwIfAborted();
	if (opts?.maxLines !== undefined) return formatHistoryPrefix(messages, opts, signal);
	const rawMessages: unknown = messages;
	let msgCount = 0;
	if (Array.isArray(rawMessages)) {
		msgCount = rawMessages.length;
	} else if (
		rawMessages &&
		typeof rawMessages === "object" &&
		"length" in rawMessages &&
		typeof rawMessages.length === "number"
	) {
		msgCount = rawMessages.length;
	}
	if (msgCount > MAX_INDEX_ENTRIES) {
		throw new Error(`Session history formatting exceeded the ${MAX_INDEX_ENTRIES} message entry cap`);
	}

	const truncatedMessages = new WeakSet<AgentMessage>();
	let payloadTruncated = false;
	for (let mi = 0; mi < (Array.isArray(messages) ? messages.length : 0); mi++) {
		if ((mi & 255) === 0) {
			await yieldToEventLoop();
			signal?.throwIfAborted();
		}
		const msg = (messages as AgentMessage[])[mi]!;
		if (await preflightHistoryMessage(msg, opts, signal)) {
			truncatedMessages.add(msg);
			payloadTruncated = true;
		}
	}
	const steps = historyMarkdownSteps(messages, opts, truncatedMessages);
	const lines: string[] = [];
	let totalOutputBytes = 0;
	let count = 0;
	let step = steps.next();
	while (!step.done) {
		signal?.throwIfAborted();
		if (typeof step.value === "string") {
			const line = step.value;
			totalOutputBytes += Buffer.byteLength(line, "utf8") + 1;
			if (totalOutputBytes > MAX_RECORD_BYTES) {
				throw new Error(`Session history formatting exceeded the ${MAX_RECORD_BYTES} byte output cap`);
			}
			lines.push(line);
		}
		if (++count % 64 === 0) {
			await yieldToEventLoop();
			signal?.throwIfAborted();
		}
		step = steps.next();
	}
	signal?.throwIfAborted();
	await yieldToEventLoop();
	signal?.throwIfAborted();
	if (totalOutputBytes > MAX_RECORD_BYTES) {
		throw new Error(`Session history formatting exceeded the ${MAX_RECORD_BYTES} byte output cap`);
	}
	return {
		content: `${lines.join("\n").trim()}\n`,
		incomplete: payloadTruncated,
		payloadTruncated,
	};
}

/** Yield between rendering batches so cancellation and deadline timers can run. */
export async function formatSessionHistoryMarkdownAsync(
	messages: unknown[],
	opts?: HistoryFormatOptions,
	signal?: AbortSignal,
): Promise<string> {
	return (await formatSessionHistoryMarkdownDetailedAsync(messages, opts, signal)).content;
}
