import type { AgentToolUpdateCallback } from "@veyyon/agent-core";
// Owners, not the `@veyyon/utils` barrel: 3 modules against 74.
import { capTextBytes, dropFrontBytes, truncateHeadBytes, truncateTailBytes } from "@veyyon/utils/byte-truncate";
import { clampLow } from "@veyyon/utils/math";
import { sanitizeText, splitTrailingPartialEscape } from "@veyyon/utils/sanitize-text";

export { type ByteTruncationResult, truncateHeadBytes, truncateTailBytes } from "@veyyon/utils/byte-truncate";

import { formatBytes } from "@veyyon/utils/format";
import { DEFAULT_INLINE_FLOOR_FRACTION, DEFAULT_INLINE_OUTPUT_MAX_BYTES } from "../config/settings-domains/shared";
import { hasOversizedLine, ProducerOutputGuard } from "../secrets/producer-output";
import { currentProducerSecretOwner } from "../secrets/producer-owner";
import { sanitizeWithOptionalSixelPassthrough } from "../utils/sixel";

// =============================================================================
// Constants
// =============================================================================

export const DEFAULT_MAX_LINES = 3000;
/**
 * The compiled inline output budget, 50KB.
 *
 * The number itself is owned by `DEFAULT_INLINE_OUTPUT_MAX_BYTES` in the
 * settings domains, next to the floor fraction it pairs with, because
 * `tools.artifactSpillThreshold` configures it and a schema default that is a
 * second literal drifts from the compiled one the first time either is tuned.
 * This name stays because it is what every caller and every tool doc says.
 */
export const DEFAULT_MAX_BYTES = DEFAULT_INLINE_OUTPUT_MAX_BYTES;
export const DEFAULT_MAX_COLUMN = 512; // Max UTF-8 bytes per grep match line

/**
 * Default artifact-on-disk cap for {@link OutputSink}.
 *
 * When non-zero, captures that exceed this size keep a head sample and a
 * rolling tail buffer, dropping the middle behind an in-file truncation notice.
 * `0` means unbounded.
 */
export const ARTIFACT_DEFAULT_MAX_BYTES = 16 * 1024 * 1024; // 16 MiB
/** Default head budget; the remainder becomes the rolling tail window. */
export const ARTIFACT_DEFAULT_HEAD_BYTES = 3 * 1024 * 1024; // 3 MiB
/**
 * Minimum ms between two live output updates a running command sends its caller. Each update carries the whole
 * visible tail, which the agent loop sanitizes and the renderer redraws, so an update per chunk costs the tail per
 * printed line.
 */
export const LIVE_OUTPUT_INTERVAL_MS = 50;

const NL = "\n";
const NL_CODE = 0x0a;
const ELLIPSIS = "…";

// =============================================================================
// Interfaces
// =============================================================================

export type OutputArtifactError = "open" | "write" | "flush" | "end";

export interface OutputSummary {
	output: string;
	truncated: boolean;
	totalLines: number;
	totalBytes: number;
	outputLines: number;
	outputBytes: number;
	/** Bytes elided from the middle when head-retain mode is active. */
	elidedBytes?: number;
	/** Lines elided from the middle when head-retain mode is active. */
	elidedLines?: number;
	/**
	 * Lines the head window kept, set with {@link elidedLines}. The windows are cut by bytes, so the
	 * head and tail hold different numbers of lines and a range derived by splitting the kept lines
	 * in half states lines the output does not show.
	 */
	headLines?: number;
	/** Lines the tail window kept, set with {@link elidedLines}. See {@link headLines}. */
	tailLines?: number;
	/** Bytes dropped by the per-line column cap (sum across all lines). */
	columnDroppedBytes?: number;
	/** Number of distinct lines that hit the per-line column cap. */
	columnTruncatedLines?: number;
	/** Configured per-line column cap in effect (UTF-8 bytes), when > 0. */
	columnMax?: number;
	/** Artifact ID for internal URL access (artifact://<id>) when truncated */
	artifactId?: string;
	/** The guarded capture saw a line above the normal producer record limit. */
	wideRecord?: boolean;
	/**
	 * Bytes elided from the middle of the on-disk artifact when the artifact
	 * cap was exceeded. Present only when artifact truncation occurred.
	 */
	artifactElidedBytes?: number;
	/**
	 * First failure encountered while creating or writing the artifact file.
	 * When present, artifactId is omitted because the on-disk copy is incomplete
	 * or was never written.
	 */
	artifactError?: OutputArtifactError;
}

export interface OutputSinkOptions {
	/** Opt-in producer protection, applied before callbacks or backing artifact writes. */
	outputGuard?: ProducerOutputGuard;
	artifactPath?: string;
	artifactId?: string;
	/** Spill approved wide lines even when the inline window could hold them. */
	spillWideRecords?: boolean;
	/** Tail buffer budget (bytes). Default DEFAULT_MAX_BYTES. */
	spillThreshold?: number;
	/**
	 * When > 0, the sink keeps the first `headBytes` of output in addition to
	 * the rolling tail window. Output between the two windows is elided
	 * (middle elision). Default 0 = tail-only behavior.
	 */
	headBytes?: number;
	/**
	 * Per-line byte cap. When > 0, lines wider than `maxColumns` bytes are
	 * truncated with an ellipsis at write time; remaining bytes up to the next
	 * `\n` are dropped. Cap state persists across chunks so split-mid-line
	 * writes still respect the budget. Default 0 = no per-line cap.
	 */
	maxColumns?: number;
	onChunk?: (chunk: string) => void;
	/** Minimum ms between onChunk calls. 0 = every chunk (default). */
	chunkThrottleMs?: number;
	/**
	 * Optional cap on bytes written to the artifact-on-disk file. When the cap
	 * is hit, the head window is preserved verbatim and subsequent output feeds
	 * a rolling tail window; on close, the sink writes a single
	 * `[ARTIFACT TRUNCATED: …]` notice between them. Default
	 * {@link ARTIFACT_DEFAULT_MAX_BYTES} (unbounded).
	 */
	artifactMaxBytes?: number;
	/**
	 * Bytes reserved for the head window of the capped artifact file. The
	 * tail window receives `artifactMaxBytes - artifactHeadBytes`. Default
	 * {@link ARTIFACT_DEFAULT_HEAD_BYTES}; clamped to `[0, artifactMaxBytes]`.
	 */
	artifactHeadBytes?: number;
}

export interface TruncationResult {
	content: string;
	truncated?: boolean;
	truncatedBy?: "lines" | "bytes" | "middle";
	totalLines: number;
	totalBytes: number;
	outputLines?: number;
	outputBytes?: number;
	/** Bytes elided from the middle (truncateMiddle only). */
	elidedBytes?: number;
	/** Lines elided from the middle (truncateMiddle only). */
	elidedLines?: number;
	/**
	 * Kept head-window line count (truncateMiddle only). The head and tail windows
	 * are sized by independent byte and line budgets, so this is NOT half of the
	 * kept lines — a byte-limited head can keep far fewer lines than the tail.
	 * Consumers must use this instead of re-deriving an even split, or the reported
	 * head/tail line ranges will be wrong.
	 */
	headLines?: number;
	/** Kept tail-window line count (truncateMiddle only). See {@link headLines}. */
	tailLines?: number;
	lastLinePartial?: boolean;
	firstLineExceedsLimit?: boolean;
}

/**
 * A truncation as a tool result's `details` records it: the counts and the bound
 * that cut, without the kept text. The result's content already holds that text,
 * formatted for the model, and a renderer reads only the counts, so a copy in
 * `details` is persisted with every truncated result and read by nothing.
 * `content?: never` makes assigning a whole {@link TruncationResult} a type error.
 */
export type TruncationSummary = Omit<TruncationResult, "content"> & { content?: never };

/** The {@link TruncationSummary} of a truncation, for a result's `details`. */
export function truncationSummary(truncation: TruncationResult): TruncationSummary {
	const { content: _content, ...summary } = truncation;
	return summary;
}

export interface TruncationOptions {
	/** Maximum number of lines (default: 3000) */
	maxLines?: number;
	/** Maximum number of bytes (default: 50KB) */
	maxBytes?: number;
	/**
	 * For `truncateMiddle`: bytes reserved for the head window. The tail
	 * window receives `maxBytes - maxHeadBytes`. Default `floor(maxBytes/2)`.
	 */
	maxHeadBytes?: number;
	/**
	 * For `truncateMiddle`: lines reserved for the head window. The tail
	 * window receives `maxLines - maxHeadLines`. Default `floor(maxLines/2)`.
	 */
	maxHeadLines?: number;
}

export interface TailTruncationNoticeOptions {
	fullOutputPath?: string;
	originalContent?: string;
	suffix?: string;
}

export interface HeadTruncationNoticeOptions {
	startLine?: number;
	totalFileLines?: number;
}

// =============================================================================
// Internal low-level helpers
// =============================================================================

/** Count newline characters via native substring search. */
function countNewlines(text: string): number {
	let count = 0;
	let pos = text.indexOf(NL);
	while (pos !== -1) {
		count++;
		pos = text.indexOf(NL, pos + 1);
	}
	return count;
}

// =============================================================================
// Line-level utilities
// =============================================================================

/**
 * Truncate a single line to max characters, appending '…' if truncated.
 */
export function truncateLine(
	line: string,
	maxChars: number = DEFAULT_MAX_COLUMN,
): { text: string; wasTruncated: boolean } {
	if (line.length <= maxChars) return { text: line, wasTruncated: false };
	return { text: `${line.slice(0, maxChars)}…`, wasTruncated: true };
}

/**
 * Truncate a single line to a UTF-8 byte budget, appending '…' if truncated.
 * Mirrors the native grep `truncate_line` (reserves 3 bytes for the marker and
 * cuts on a char boundary) so JS-side virtual-resource matches truncate in the
 * same unit as on-disk matches from the Rust searcher.
 */
export function truncateLineBytes(
	line: string,
	maxBytes: number = DEFAULT_MAX_COLUMN,
): { text: string; wasTruncated: boolean } {
	if (Buffer.byteLength(line, "utf-8") <= maxBytes) return { text: line, wasTruncated: false };
	const head = truncateHeadBytes(line, Math.max(0, maxBytes - 3)).text;
	return { text: `${head}${ELLIPSIS}`, wasTruncated: true };
}

// =============================================================================
// Content truncation (line + byte aware, no full Buffer allocation)
// =============================================================================

/** Shared helper to build a no-truncation result. */
export function noTruncResult(content: string, totalLines?: number, totalBytes?: number): TruncationResult {
	if (totalLines == null) totalLines = countNewlines(content) + 1;
	if (totalBytes == null) totalBytes = Buffer.byteLength(content, "utf-8");
	return { content, totalLines, totalBytes };
}

/** Head truncation where the first line alone exceeds the byte budget: nothing is kept. */
function firstLineExceedsLimitResult(totalLines: number, totalBytes: number): TruncationResult {
	return {
		content: "",
		truncated: true,
		truncatedBy: "bytes",
		totalLines,
		totalBytes,
		outputLines: 0,
		outputBytes: 0,
		lastLinePartial: false,
		firstLineExceedsLimit: true,
	};
}

/** Tail truncation where the last line alone exceeds the byte budget: its last `maxBytes` are kept. */
function partialLastLineResult(
	line: string,
	maxBytes: number,
	totalLines: number,
	totalBytes: number,
): TruncationResult {
	const tail = truncateTailBytes(line, maxBytes);
	return {
		content: tail.text,
		truncated: true,
		truncatedBy: "bytes",
		totalLines,
		totalBytes,
		outputLines: 1,
		outputBytes: tail.bytes,
		lastLinePartial: true,
		firstLineExceedsLimit: false,
	};
}

/**
 * Truncate content from the head (keep first N lines/bytes).
 * Never returns partial lines. If the first line exceeds the byte limit,
 * returns empty content with firstLineExceedsLimit=true.
 *
 * This implementation avoids Buffer.from(content) for the whole input.
 * It only computes UTF-8 byteLength for candidate lines that can still fit.
 */
export function truncateHead(content: string, options: TruncationOptions = {}): TruncationResult {
	const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;

	const totalBytes = Buffer.byteLength(content, "utf-8");
	const totalLines = countNewlines(content) + 1;

	if (totalLines <= maxLines && totalBytes <= maxBytes) {
		return noTruncResult(content, totalLines, totalBytes);
	}

	let includedLines = 0;
	let bytesUsed = 0;
	let cutIndex = 0; // char index where we cut (exclusive)
	let cursor = 0;

	let truncatedBy: "lines" | "bytes" = "lines";

	while (includedLines < maxLines) {
		const nl = content.indexOf(NL, cursor);
		const lineEnd = nl === -1 ? content.length : nl;

		const sepBytes = includedLines > 0 ? 1 : 0;
		const remaining = maxBytes - bytesUsed - sepBytes;

		// No room even for separators / bytes.
		if (remaining < 0) {
			truncatedBy = "bytes";
			break;
		}

		// Fast reject huge lines without slicing/encoding:
		// UTF-8 bytes >= UTF-16 code units, so if code units exceed remaining, bytes must exceed too.
		const lineCodeUnits = lineEnd - cursor;
		if (lineCodeUnits > remaining) {
			truncatedBy = "bytes";
			if (includedLines === 0) return firstLineExceedsLimitResult(totalLines, totalBytes);
			break;
		}

		// Small slice (bounded by remaining <= maxBytes) for exact UTF-8 byte count.
		const lineText = content.slice(cursor, lineEnd);
		const lineBytes = Buffer.byteLength(lineText, "utf-8");

		if (lineBytes > remaining) {
			truncatedBy = "bytes";
			if (includedLines === 0) return firstLineExceedsLimitResult(totalLines, totalBytes);
			break;
		}

		// Include the line (join semantics: no trailing newline after the last included line).
		bytesUsed += sepBytes + lineBytes;
		includedLines++;

		cutIndex = nl === -1 ? content.length : nl; // exclude the newline after the last included line
		if (nl === -1) break;
		cursor = nl + 1;
	}

	if (includedLines >= maxLines && bytesUsed <= maxBytes) truncatedBy = "lines";

	return {
		content: content.slice(0, cutIndex),
		truncated: true,
		truncatedBy,
		totalLines,
		totalBytes,
		outputLines: includedLines,
		outputBytes: bytesUsed,
		lastLinePartial: false,
		firstLineExceedsLimit: false,
	};
}

/**
 * Truncate content from the tail (keep last N lines/bytes).
 * May return a partial first line if the last line exceeds the byte limit.
 *
 * Also avoids Buffer.from(content) for the whole input.
 */
export function truncateTail(content: string, options: TruncationOptions = {}): TruncationResult {
	const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;

	const totalBytes = Buffer.byteLength(content, "utf-8");
	const totalLines = countNewlines(content) + 1;

	if (totalLines <= maxLines && totalBytes <= maxBytes) {
		return noTruncResult(content, totalLines, totalBytes);
	}

	let includedLines = 0;
	let bytesUsed = 0;
	let startIndex = content.length; // char index where output starts
	let end = content.length; // char index where current line ends (exclusive)

	let truncatedBy: "lines" | "bytes" = "lines";

	while (includedLines < maxLines) {
		const nl = content.lastIndexOf(NL, end - 1);
		const lineStart = nl === -1 ? 0 : nl + 1;

		const sepBytes = includedLines > 0 ? 1 : 0;
		const remaining = maxBytes - bytesUsed - sepBytes;

		if (remaining < 0) {
			truncatedBy = "bytes";
			break;
		}

		const lineCodeUnits = end - lineStart;

		// Fast reject huge line without slicing/encoding.
		if (lineCodeUnits > remaining) {
			truncatedBy = "bytes";
			if (includedLines === 0) {
				// Window the line substring to avoid materializing a giant string.
				const windowStart = Math.max(lineStart, end - maxBytes);
				return partialLastLineResult(content.substring(windowStart, end), maxBytes, totalLines, totalBytes);
			}
			break;
		}

		const lineText = content.slice(lineStart, end);
		const lineBytes = Buffer.byteLength(lineText, "utf-8");

		if (lineBytes > remaining) {
			truncatedBy = "bytes";
			if (includedLines === 0) return partialLastLineResult(lineText, maxBytes, totalLines, totalBytes);
			break;
		}

		bytesUsed += sepBytes + lineBytes;
		includedLines++;
		startIndex = lineStart;

		if (nl === -1) break;
		end = nl; // exclude the newline itself; it'll be accounted as sepBytes in the next iteration
	}

	if (includedLines >= maxLines && bytesUsed <= maxBytes) truncatedBy = "lines";

	return {
		content: content.slice(startIndex),
		truncated: true,
		truncatedBy,
		totalLines,
		totalBytes,
		outputLines: includedLines,
		outputBytes: bytesUsed,
		lastLinePartial: false,
		firstLineExceedsLimit: false,
	};
}

// =============================================================================
// Middle elision (keep head + tail, drop middle)
// =============================================================================

/**
 * Format the inline marker substituted for the elided middle region.
 * Returned without surrounding newlines so callers can position it freely.
 */
export function formatMiddleElisionMarker(elidedLines: number, elidedBytes: number): string {
	// A 0/1-line elision (e.g. one giant single line) would read as
	// "[…0ln elided…]"; fall back to a byte count there.
	if (elidedLines <= 1) return `[…${elidedBytes}B elided…]`;
	return `[…${elidedLines}ln elided…]`;
}

/**
 * The most bytes a middle elision adds to a body: the longest marker {@link formatMiddleElisionMarker}
 * writes and a line break on each side of it. A head and tail window sized to fit a budget leave
 * this much of it for the marker.
 */
export const MIDDLE_ELISION_MAX_BYTES =
	Math.max(
		Buffer.byteLength(formatMiddleElisionMarker(Number.MAX_SAFE_INTEGER, 0), "utf-8"),
		Buffer.byteLength(formatMiddleElisionMarker(0, Number.MAX_SAFE_INTEGER), "utf-8"),
	) + 2;

/**
 * `window`, or the bytes of `content` up to `maxBytes` when a line too long for the byte budget left
 * the window with nothing but blank lines, LF or CRLF. The cut spans the same budget and reaches into
 * that line. When it reaches no character of it, the window keeps only its whole lines, and none at
 * all if the long line is the outermost one: a line is never counted as kept when nothing of it was.
 */
function recoverLongLine(
	window: TruncationResult,
	side: "head" | "tail",
	content: string,
	maxBytes: number,
): TruncationResult {
	if (window.truncatedBy !== "bytes" || /[^\r\n]/.test(window.content)) return window;
	const lines = window.outputLines ?? 0;
	const bytes = window.outputBytes ?? 0;
	// `truncateTail` counts a partial last line even when the cut kept no character of it.
	if (window.lastLinePartial) {
		return bytes === 0 ? { ...window, outputLines: 0, lastLinePartial: false } : window;
	}
	const cut = side === "head" ? truncateHeadBytes(content, maxBytes) : truncateTailBytes(content, maxBytes);
	// Past the whole blank lines, the cut must reach past the line break (`\n`, or `\r\n` before a
	// trailing tail window) into the oversized line itself; otherwise no character of that line fit.
	let sepBytes = 0;
	if (lines > 0) {
		const isCrlfTailSep =
			side === "tail" &&
			content.length > window.content.length + 1 &&
			content[content.length - window.content.length - 2] === "\r";
		sepBytes = isCrlfTailSep ? 2 : 1;
	}
	if (cut.bytes > bytes + sepBytes) {
		return {
			...window,
			content: cut.text,
			outputLines: countNewlines(cut.text) + 1,
			outputBytes: cut.bytes,
			lastLinePartial: true,
			firstLineExceedsLimit: false,
		};
	}
	return window;
}

/**
 * Truncate content keeping a head window and a tail window, eliding the middle.
 *
 * The combined output is `<head>\n<marker>\n<tail>` when truncation is needed.
 * `maxHeadBytes` defaults to `floor(maxBytes / 2)`; the tail receives the
 * remainder. Falls back to `truncateTail` / `truncateHead` if either side's
 * budget is empty. A side whose window a too-long line leaves without text keeps
 * the bytes of its budget from that line, cut on a character boundary; the other
 * side keeps whole lines. A side that keeps no line at all is left out together
 * with its line break. The windows never overlap: content over the byte budget is
 * longer than both together, and content over the line budget has a line in neither.
 */
export function truncateMiddle(content: string, options: TruncationOptions = {}): TruncationResult {
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
	const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
	const headBytes = options.maxHeadBytes ?? Math.floor(maxBytes / 2);
	const tailBytes = Math.max(0, maxBytes - headBytes);
	const headLines = options.maxHeadLines ?? Math.max(1, Math.floor(maxLines / 2));
	const tailLines = Math.max(0, maxLines - headLines);

	const totalBytes = Buffer.byteLength(content, "utf-8");
	const totalLines = countNewlines(content) + 1;

	if (totalBytes <= maxBytes && totalLines <= maxLines) {
		return noTruncResult(content, totalLines, totalBytes);
	}

	// Degenerate budgets → fall back to one-sided truncation.
	if (headBytes <= 0 || headLines <= 0) {
		return truncateTail(content, { maxBytes: tailBytes || maxBytes, maxLines: tailLines || maxLines });
	}
	if (tailBytes <= 0 || tailLines <= 0) {
		return truncateHead(content, { maxBytes: headBytes, maxLines: headLines });
	}

	const head = recoverLongLine(
		truncateHead(content, { maxBytes: headBytes, maxLines: headLines }),
		"head",
		content,
		headBytes,
	);
	const tail = recoverLongLine(
		truncateTail(content, { maxBytes: tailBytes, maxLines: tailLines }),
		"tail",
		content,
		tailBytes,
	);

	const headLinesKept = head.outputLines ?? 0;
	const tailLinesKept = tail.outputLines ?? 0;
	const headBytesKept = head.outputBytes ?? Buffer.byteLength(head.content, "utf-8");
	const tailBytesKept = tail.outputBytes ?? Buffer.byteLength(tail.content, "utf-8");

	// A partial line counts as a line even when most of its bytes are missing.
	if (!head.lastLinePartial && !tail.lastLinePartial && headLinesKept + tailLinesKept >= totalLines) {
		return noTruncResult(content, totalLines, totalBytes);
	}

	// Both windows count a line they each keep a part of, so the kept counts can exceed the total.
	const elidedLines = Math.max(0, totalLines - headLinesKept - tailLinesKept);
	// `totalBytes - headBytesKept - tailBytesKept` includes newline separators
	// between the kept windows and the elided region; close enough for a notice.
	const elidedBytes = Math.max(0, totalBytes - headBytesKept - tailBytesKept);
	const marker = formatMiddleElisionMarker(elidedLines, elidedBytes);
	// A kept empty line still gets its line break; a side that kept no line gets none.
	const before = headLinesKept > 0 ? `${head.content}\n` : "";
	const after = tailLinesKept > 0 ? `\n${tail.content}` : "";
	const composed = `${before}${marker}${after}`;

	return {
		content: composed,
		truncated: true,
		truncatedBy: "middle",
		totalLines,
		totalBytes,
		outputLines: headLinesKept + tailLinesKept + 1,
		outputBytes: Buffer.byteLength(composed, "utf-8"),
		elidedLines,
		elidedBytes,
		headLines: headLinesKept,
		tailLines: tailLinesKept,
		lastLinePartial: tail.lastLinePartial,
		firstLineExceedsLimit: false,
	};
}

// =============================================================================
// Inline byte cap — final defense at the tool-result boundary
// =============================================================================

/**
 * Footer appended to a spilled tool result, pointing at the artifact that holds
 * the full (un-elided) output. One definition so every tool that spills — bash,
 * grep, fetch — emits the identical `artifact://<id>` marker the reader parses.
 */
export function artifactFooter(id: string): string {
	return `[raw output: artifact://${id}]`;
}

/**
 * How many more turns a result entering at `turnIndex` is expected to be
 * re-read for, given a typical session length.
 *
 * WHY THIS EXISTS. A tool result is not paid for once. It stays in context and
 * is re-read as a cache token on every later turn, so what a result actually
 * costs is its size multiplied by how much session is left. On a measured
 * 66-turn trace a 40k-char `go test` result arrived at turn 13 and was re-read
 * 52 times, costing about 4.7% of the entire session bill; the same bytes
 * arriving at turn 60 would have cost almost nothing.
 *
 * A fixed byte cap is blind to this. It spills a huge late result that was
 * nearly free and keeps a moderate early one that will be billed sixty more
 * times. This is the multiplier that lets the cap price the difference.
 *
 * `horizon` is the assumed session length. It is an estimate and does not need
 * to be right: the ordering it produces (earlier costs more) holds for any
 * horizon, and only the strength of the effect changes. Turns past the horizon
 * clamp to one remaining read rather than to zero, because a result is always
 * read at least by the turn it arrives on.
 */
export function expectedRereads(turnIndex: number, horizon = DEFAULT_SESSION_HORIZON_TURNS): number {
	return Math.max(1, horizon - Math.max(0, turnIndex));
}

/**
 * Typical agent session length, in turns, used to price how long a result will
 * sit in context.
 *
 * Measured rather than guessed: the DeepSWE traces run 66 and 79 turns for the
 * two arms of `runs/argot-smoke-0724`. Sixty is a deliberately conservative
 * round number just under those, so the mechanism understates how expensive
 * early output is rather than overstating it.
 */
export const DEFAULT_SESSION_HORIZON_TURNS = 60;

/**
 * The inline budget a result deserves given when it arrives.
 *
 * Early results are held to a TIGHTER cap and spill to an artifact sooner,
 * because they will be re-read for the rest of the session. Late results get
 * the full budget, because almost nothing re-reads them. The total context cost
 * a result is allowed to incur is therefore roughly constant, instead of its
 * inline size being constant.
 *
 * The floor matters: it stops the earliest turns from being squeezed to
 * nothing, which would spill the very output an agent most needs to see while
 * it is still orienting, and would trade cost for the extra turns that a
 * needless retrieval costs.
 *
 * The floor is in fact the only parameter that binds. The scaled value is
 * `maxBytes / remaining re-reads`, which stays under a 0.25 floor until about
 * four turns from the horizon, so over almost all of a session this is a flat
 * tightening by `1 / floorFraction` rather than a curve. That is why it is the
 * setting (`tools.inlineOutputFloor`) and the curve is not, and why 1 is a
 * meaningful value: it lifts the floor to the whole budget and restores the
 * flat cap exactly, which is what an unpriced control arm needs.
 *
 * A floor outside 0..1 is nonsense rather than a preference, so it is clamped:
 * above 1 would be a cap larger than the budget the caller set, and below 0 a
 * negative one. A non-finite value falls back to the default.
 */
export function inlineCapForTurn(
	maxBytes: number,
	turnIndex: number,
	horizon = DEFAULT_SESSION_HORIZON_TURNS,
	floorFraction = DEFAULT_INLINE_FLOOR_FRACTION,
): number {
	const floor = Number.isFinite(floorFraction)
		? Math.min(1, Math.max(0, floorFraction))
		: DEFAULT_INLINE_FLOOR_FRACTION;
	const rereads = expectedRereads(turnIndex, horizon);
	const scaled = Math.round((maxBytes * expectedRereads(horizon, horizon)) / rereads);
	// `clampLow` rather than a hand-rolled floor-first clamp: one owner for the idiom, and it
	// returns the floor for a non-finite value instead of propagating a NaN cap into every byte
	// comparison downstream. (The source lock in `utils/test/math.test.ts` scans raw file text,
	// so spelling the idiom out even in a comment counts as an offence.)
	return clampLow(scaled, Math.round(maxBytes * floor), maxBytes);
}

/** Options for {@link enforceInlineByteCap}. */
export interface InlineByteCapOptions {
	/** Inline byte budget. Defaults to {@link DEFAULT_MAX_BYTES}. */
	maxBytes?: number;
	/**
	 * Turn this result arrives on. When given, the effective cap is scaled by
	 * {@link inlineCapForTurn} so an early result, which will be re-read for the
	 * rest of the session, spills sooner than a late one. Omit to keep the flat
	 * cap.
	 */
	turnIndex?: number;
	/**
	 * Smallest share of `maxBytes` an early result may keep inline, passed to
	 * {@link inlineCapForTurn}. Only meaningful alongside `turnIndex`, since it
	 * is the floor under the turn-scaled budget. 1 makes the floor the whole
	 * budget, which is the flat cap. Omit to take the default.
	 */
	floorFraction?: number;
	/**
	 * Persist the full text as a session artifact. When an artifact id is
	 * returned, a `[raw output: artifact://<id>]` footer is appended so the
	 * elided bytes stay recoverable.
	 */
	saveArtifact?: (full: string) => string | undefined | Promise<string | undefined>;
}

/**
 * The byte budget a result actually gets, given when it arrives.
 *
 * Exported because not every tool bounds its output the same way.
 * {@link enforceInlineByteCap} keeps a head AND tail window, which is right for
 * a command's output where the ending matters; grep keeps a head only, because
 * matches come in order and a truncated tail is not a partial line. Those are
 * different truncation shapes and should stay different, but the BUDGET must be
 * one number derived one way, or a grep result at turn 3 is held to a different
 * standard than a bash result at turn 3 for no reason anyone chose.
 */
export function resolveInlineCap(options: InlineByteCapOptions): number {
	const budget = options.maxBytes ?? DEFAULT_MAX_BYTES;
	if (options.turnIndex === undefined) return budget;
	return inlineCapForTurn(budget, options.turnIndex, DEFAULT_SESSION_HORIZON_TURNS, options.floorFraction);
}

/**
 * Per-tool inline size guard, with the elided bytes kept as a session artifact.
 *
 * The head/tail windowing itself lives in {@link capTextBytes}; this wrapper
 * adds the one thing that is specific to a tool result, which is persisting the
 * full text and appending a `[raw output: artifact://<id>]` footer so the
 * elided bytes stay recoverable.
 *
 * This is not the last line of defence. A tool that never calls it, including
 * any MCP or third-party tool, is still capped by the agent loop before its
 * result reaches the provider.
 */
export async function enforceInlineByteCap(text: string, options: InlineByteCapOptions): Promise<string> {
	const capped = capTextBytes(text, resolveInlineCap(options));
	if (capped.elidedBytes === 0) return capped.text;

	const artifactId = await options.saveArtifact?.(text);
	if (!artifactId) return capped.text;
	const sep = capped.text.endsWith(NL) ? "" : NL;
	return `${capped.text}${sep}${artifactFooter(artifactId)}`;
}

// =============================================================================
// TailBuffer — the last bytes of a stream, cut by walking characters off its front
// =============================================================================

/**
 * Appends concatenated onto the tail before it is joined into the head, which bounds the
 * concatenation chain a stream of one-byte chunks builds.
 */
const MAX_TAIL_APPENDS = 256;

/**
 * The last `maxBytes` bytes of a stream, never splitting a character.
 *
 * `text()` is read after every streamed chunk, so it costs the chunk rather than the window: the kept
 * text is a substring of `#head` followed by `#tail`, the appends concatenated as they arrived, and a
 * read returns the two concatenated without copying either. The front is cut by walking characters
 * off `#head`; when the walk reaches the head's end, the tail is joined onto what the head keeps and
 * becomes the next head. Joining on every read copied the whole window per chunk, a 50 KB string of
 * garbage for each line a command printed.
 */
export class TailBuffer {
	/** The string the kept text starts in, at `#start`. Read by character only here. */
	#head = "";
	#start = 0;
	/** Everything appended since `#head` was joined, concatenated in order and never read by character. */
	#tail = "";
	#tailAppends = 0;
	/** The last UTF-16 unit appended, so a surrogate pair split across two appends counts as one character. */
	#lastUnit = 0;
	/** UTF-8 bytes kept: `#head` from `#start`, then `#tail`. */
	#pos = 0;

	constructor(readonly maxBytes: number) {}

	append(text: string): void {
		if (!text) return;

		const max = this.maxBytes;
		if (max === 0) {
			this.#clear();
			return;
		}

		let n = Buffer.byteLength(text, "utf-8");
		// The stream's last unit opens a pair this chunk's first unit closes.
		const opener = this.#lastUnit;
		const closesPair = (opener & 0xfc00) === 0xd800 && (text.charCodeAt(0) & 0xfc00) === 0xdc00;
		this.#lastUnit = text.charCodeAt(text.length - 1);

		// If the incoming chunk alone is >= budget, it fully dominates the tail; the first half of a
		// pair it closes is cut with it, so the pair is kept or dropped whole.
		if (n >= max) {
			const { text: t, bytes } = truncateTailBytes(closesPair ? String.fromCharCode(opener) + text : text, max);
			this.#clear();
			this.#head = t;
			this.#pos = bytes;
			return;
		}

		// Each half of a pair split across two appends was counted as a lone surrogate, three bytes;
		// the pair they make is four.
		if (closesPair && this.#pos > 0) n -= 2;
		this.#pos += n;
		this.#tail += text;
		if (++this.#tailAppends > MAX_TAIL_APPENDS) this.#join();

		// Trim when we exceed 2× budget to amortize cost.
		if (this.#pos > max * 2) this.#trimTo(max);
	}

	text(): string {
		this.#trimTo(this.maxBytes);
		return (this.#start === 0 ? this.#head : this.#head.slice(this.#start)) + this.#tail;
	}

	bytes(): number {
		this.#trimTo(this.maxBytes);
		return this.#pos;
	}

	// -- private ---------------------------------------------------------------

	#clear(): void {
		this.#head = "";
		this.#start = 0;
		this.#tail = "";
		this.#tailAppends = 0;
		this.#pos = 0;
	}

	/** Make what is kept one string, which the next walk reads flat. */
	#join(): void {
		this.#head = (this.#start === 0 ? this.#head : this.#head.slice(this.#start)) + this.#tail;
		this.#start = 0;
		this.#tail = "";
		this.#tailAppends = 0;
	}

	#trimTo(max: number): void {
		if (max === 0) {
			this.#clear();
			return;
		}
		if (this.#pos <= max) return;

		// The head's last unit may be the first half of a pair the tail completes, so while a tail is
		// held the walk stops short of it, and the tail is joined on before the walk goes further.
		const head = this.#head;
		let cut = dropFrontBytes(head, this.#start, this.#tail === "" ? head.length : head.length - 1, this.#pos, max);
		if (cut.bytes > max) {
			this.#start = cut.start;
			this.#join();
			cut = dropFrontBytes(this.#head, 0, this.#head.length, cut.bytes, max);
		}
		this.#start = cut.start;
		this.#pos = cut.bytes;
	}
}

// =============================================================================
// OutputSink — line-buffered output with file spill support
// =============================================================================

export class OutputSink {
	#buffer = "";
	#bufferBytes = 0;
	/**
	 * `#buffer` holds more than the spill window. An overflowing push appends and cuts back only once two windows
	 * are held, so a stream of small chunks encodes the window once per window of input rather than once per chunk;
	 * {@link #cutTailToWindow} cuts the rest before the buffer is read.
	 */
	#bufferOverWindow = false;
	/**
	 * `#buffer` starts at the start of a line. A cut that drops the front of the buffer inside a line
	 * clears it, and `dump()` then drops the fragment before the buffer's first line break.
	 */
	#tailStartsLine = true;
	/** Bytes cut from the front of `#buffer`: the middle a head window elides. */
	#tailDroppedBytes = 0;
	#head = "";
	#headBytes = 0;
	#headLines = 0; // newline count inside #head
	#headRetentionDisabled = false;
	#totalLines = 0; // newline count
	#totalBytes = 0;
	#sawData = false;
	#truncated = false;
	#lastChunkTime = 0;
	#pendingChunk = "";
	#pendingChunkTimer: Timer | undefined;
	/**
	 * A trailing escape sequence the last chunk ended inside, held until the
	 * chunk that finishes it. Sanitizing half a sequence leaks its tail as text,
	 * and where a pipe splits is not ours to choose. Dropped by `dump()` and
	 * `replace()`: a sequence that never completed is not text.
	 */
	#partialEscape = "";

	// Per-line column cap streaming state (persists across `push` calls so a
	// long line split across chunks still trips the same trigger).
	#currentLineBytes = 0;
	#columnEllipsisAdded = false;
	#columnDroppedBytes = 0;
	#columnTruncatedLines = 0;
	#file?: {
		path: string;
		artifactId?: string;
		sink: Bun.FileSink;
	};

	// Queue of chunks waiting for the file sink to be created.
	#pendingFileWrites?: string[];
	#fileReady = false;
	#artifactError?: OutputArtifactError;
	#artifactRawError?: Error;
	#createFileSinkPromise?: Promise<void>;
	#pendingArtifactWrites = 0;
	#artifactWritesSettled?: PromiseWithResolvers<void>;
	#closeFilePromise?: Promise<void>;

	readonly #artifactPath?: string;
	readonly #artifactId?: string;
	readonly #spillThreshold: number;
	readonly #headLimit: number;
	readonly #onChunk?: (chunk: string) => void;
	readonly #chunkThrottleMs: number;
	readonly #maxColumns: number;
	readonly #outputGuard?: ProducerOutputGuard;
	readonly #spillWideRecords: boolean;
	#wideRecord = false;

	// Optional artifact-on-disk cap. When `#artifactMaxBytes > 0` the file sink
	// owns a head budget + a rolling tail buffer; once the head is closed,
	// subsequent chunks are diverted into the rolling tail. On `dump()` it is flushed to the sink
	// behind a `[ARTIFACT TRUNCATED: …]` notice. The default cap is 16 MiB;
	// set `artifactMaxBytes` to zero for a lossless artifact capture.
	readonly #artifactMaxBytes: number;
	readonly #artifactHeadBudget: number;
	readonly #artifactTailBudget: number;
	#artifactHeadBytesWritten = 0;
	#artifactHeadClosed = false;
	#artifactTail: TailBuffer | undefined;
	#artifactTailRingBytes = 0;
	#artifactTailIncomingBytes = 0;

	#failArtifact(operation: OutputArtifactError, error: unknown): void {
		this.#artifactError ??= operation;
		this.#artifactRawError ??= error instanceof Error ? error : new Error(String(error));
	}
	constructor(options?: OutputSinkOptions) {
		const {
			artifactPath,
			artifactId,
			spillThreshold = DEFAULT_MAX_BYTES,
			spillWideRecords = false,
			headBytes = 0,
			maxColumns = 0,
			onChunk,
			chunkThrottleMs = 0,
			artifactMaxBytes = ARTIFACT_DEFAULT_MAX_BYTES,
			artifactHeadBytes = ARTIFACT_DEFAULT_HEAD_BYTES,
		} = options ?? {};
		this.#artifactPath = artifactPath;
		const producerOwner = currentProducerSecretOwner();
		this.#outputGuard =
			options?.outputGuard ?? (producerOwner ? new ProducerOutputGuard(producerOwner.redact) : undefined);
		this.#artifactId = artifactId;
		this.#spillWideRecords = spillWideRecords;
		this.#spillThreshold = spillThreshold;
		this.#headLimit = Math.max(0, headBytes);
		this.#maxColumns = Math.max(0, maxColumns);
		this.#onChunk = onChunk;
		this.#chunkThrottleMs = chunkThrottleMs;
		this.#artifactMaxBytes = Math.max(0, artifactMaxBytes);
		const maxHead =
			this.#artifactMaxBytes === 0
				? artifactHeadBytes
				: Math.min(artifactHeadBytes, Math.floor(this.#artifactMaxBytes / 2));
		this.#artifactHeadBudget = clampLow(maxHead, 0, this.#artifactMaxBytes);
		this.#artifactTailBudget = Math.max(0, this.#artifactMaxBytes - this.#artifactHeadBudget);
	}

	/**
	 * Push a chunk of output. The buffer management and onChunk callback run
	 * synchronously. File sink writes are deferred and serialized internally.
	 *
	 * `inline` substitutes a bounded representation for the in-memory buffer and
	 * live preview while the complete chunk is mirrored to the artifact.
	 * `emitInline: false` keeps that representation out of the live callback.
	 */
	push(chunk: string, options?: { inline?: string; emitInline?: boolean }): void {
		this.#pushFiltered(this.#outputGuard ? this.#outputGuard.push(chunk) : chunk, options);
	}

	/**
	 * Append host explanations after finalizing the producer stream, so a withheld
	 * unfinished record cannot absorb them. Validate the separate payload structurally:
	 * exception and PTY explanations can still contain producer-controlled text.
	 */
	pushHostText(text: string): void {
		if (this.#outputGuard) {
			const tail = this.#outputGuard.finish();
			this.#pushFiltered(tail && !tail.endsWith("\n") ? `${tail}\n` : tail);
			text = this.#outputGuard.sanitizeComplete(text);
		}
		this.#pushFiltered(text);
	}

	#pushFiltered(chunk: string, options?: { inline?: string; emitInline?: boolean }): void {
		const { head, partial } = splitTrailingPartialEscape(this.#partialEscape + chunk);
		this.#partialEscape = partial;
		if (head.length === 0) return;
		chunk = sanitizeWithOptionalSixelPassthrough(head, sanitizeText);
		const wideRecord = this.#spillWideRecords && hasOversizedLine(chunk);
		this.#wideRecord ||= wideRecord;
		const inline =
			options?.inline === undefined ? undefined : (this.#outputGuard?.sanitize(options.inline) ?? options.inline);
		const substituted = inline !== undefined;
		const inlineChunk = inline === undefined ? chunk : sanitizeText(inline);

		// Throttled onChunk: coalesce chunks arriving inside the throttle window.
		// A timer flushes quiet tails at the throttle boundary; dump() catches a
		// final pending chunk when the process exits before that timer fires.
		// Live preview gets the inline (pre-cap) chunk so the TUI never lags behind
		// what reached the in-memory sink — the column cap is for the persisted LLM view.
		if (this.#onChunk && options?.emitInline !== false && inlineChunk.length > 0) {
			const now = Date.now();
			if (now - this.#lastChunkTime >= this.#chunkThrottleMs) {
				this.#emitPendingChunkWith(inlineChunk, now);
			} else {
				this.#pendingChunk += inlineChunk;
				this.#schedulePendingChunkFlush();
			}
		}

		const rawBytes = Buffer.byteLength(chunk, "utf-8");
		this.#totalBytes += rawBytes;

		if (chunk.length > 0) {
			this.#sawData = true;
			this.#totalLines += countNewlines(chunk);
		}

		const inlineBytes = substituted ? Buffer.byteLength(inlineChunk, "utf-8") : rawBytes;
		// Per-line column cap. State persists across chunks so a mid-line split
		// still respects the budget. Operates on the inline chunk; the complete
		// chunk is mirrored to the artifact before any cap is applied.
		const capped = this.#maxColumns > 0 ? this.#applyColumnCap(inlineChunk) : inlineChunk;
		const cappedBytes = capped === inlineChunk ? inlineBytes : Buffer.byteLength(capped, "utf-8");
		const cappedThisChunk = cappedBytes < inlineBytes;
		if (substituted) this.#truncated = true;

		// Mirror the complete chunk to the artifact file whenever the inline
		// representation differs, overflows memory, hits the column cap, or a
		// prior chunk already opened the artifact.
		if (
			this.#artifactPath &&
			(this.#file != null || wideRecord || substituted || cappedThisChunk || this.#willOverflow(cappedBytes))
		) {
			this.#writeToFile(chunk);
		}

		if (cappedBytes === 0) return;

		// Head retention: drain the (capped) chunk into #head until the budget is
		// exhausted, then forward any leftover to the tail buffer.
		let tailChunk = capped;
		let tailBytes = cappedBytes;
		if (this.#headLimit > 0 && !this.#headRetentionDisabled && this.#headBytes < this.#headLimit) {
			const room = this.#headLimit - this.#headBytes;
			if (cappedBytes <= room) {
				this.#head += capped;
				this.#headBytes += cappedBytes;
				this.#headLines += countNewlines(capped);
				return;
			}
			// Split: head takes a UTF-8-safe prefix; remainder flows to tail. The head is closed from here on:
			// room left by a character that did not fit would otherwise take a later, smaller chunk, placing
			// it ahead of the output that went to the tail first.
			const headSlice = truncateHeadBytes(capped, room);
			this.#headRetentionDisabled = true;
			if (headSlice.bytes > 0) {
				this.#head += headSlice.text;
				this.#headBytes += headSlice.bytes;
				this.#headLines += countNewlines(headSlice.text);
				tailChunk = capped.substring(headSlice.text.length);
				tailBytes = cappedBytes - headSlice.bytes;
			}
		}

		this.#pushTail(tailChunk, tailBytes);
	}

	/**
	 * Apply the per-line byte cap to `chunk`, dropping bytes that would push the
	 * current line beyond `#maxColumns`. Emits a single `…` once a line trips the
	 * cap; subsequent bytes are skipped until the next `\n`. State persists
	 * across calls so a long line split across chunks still produces one marker.
	 */
	#applyColumnCap(chunk: string): string {
		if (chunk.length === 0) return chunk;
		const max = this.#maxColumns;
		let parts: string[] | undefined;
		let cursor = 0;
		while (cursor < chunk.length) {
			const nlIdx = chunk.indexOf(NL, cursor);
			const segEnd = nlIdx === -1 ? chunk.length : nlIdx;
			if (segEnd > cursor) {
				if (this.#columnEllipsisAdded) {
					// Past the cap; drop until newline.
					if (!parts) parts = cursor > 0 ? [chunk.slice(0, cursor)] : [];
					const segment = cursor === 0 && segEnd === chunk.length ? chunk : chunk.slice(cursor, segEnd);
					this.#columnDroppedBytes += Buffer.byteLength(segment, "utf-8");
				} else {
					const segLen = segEnd - cursor;
					const remaining = max - this.#currentLineBytes;
					// Each UTF-16 code unit encodes to at most 3 UTF-8 bytes (a 2-unit surrogate pair is 4 bytes).
					if (segLen * 3 <= remaining) {
						if (parts) parts.push(chunk.slice(cursor, segEnd));
						if (nlIdx === -1) {
							const segment = cursor === 0 && segEnd === chunk.length ? chunk : chunk.slice(cursor, segEnd);
							this.#currentLineBytes += Buffer.byteLength(segment, "utf-8");
						}
					} else {
						const segment = cursor === 0 && segEnd === chunk.length ? chunk : chunk.slice(cursor, segEnd);
						const segBytes = Buffer.byteLength(segment, "utf-8");
						if (segBytes <= remaining) {
							if (parts) parts.push(segment);
							if (nlIdx === -1) this.#currentLineBytes += segBytes;
						} else {
							// First overflow on this line: keep what fits, append ellipsis,
							// arm the skip-until-newline flag.
							if (!parts) parts = cursor > 0 ? [chunk.slice(0, cursor)] : [];
							const ellipsisBytes = 3; // "…" in UTF-8
							const headRoom = Math.max(0, remaining - ellipsisBytes);
							let kept = "";
							let keptBytes = 0;
							if (headRoom > 0) {
								const sliced = truncateHeadBytes(segment, headRoom);
								kept = sliced.text;
								keptBytes = sliced.bytes;
								parts.push(kept);
							}
							parts.push(ELLIPSIS);
							this.#columnDroppedBytes += segBytes - keptBytes;
							this.#columnTruncatedLines++;
							this.#currentLineBytes += keptBytes + ellipsisBytes;
							this.#columnEllipsisAdded = true;
						}
					}
				}
			}
			if (nlIdx === -1) break;
			if (parts) parts.push(NL);
			this.#currentLineBytes = 0;
			this.#columnEllipsisAdded = false;
			cursor = nlIdx + 1;
		}
		return parts ? parts.join("") : chunk;
	}

	#willOverflow(dataBytes: number): boolean {
		// Triggers file mirroring as soon as the next chunk would push us over
		// the tail budget (head retention does not change spill-to-artifact).
		return this.#bufferBytes + dataBytes > this.#spillThreshold;
	}

	#pushTail(chunk: string, dataBytes: number): void {
		if (dataBytes === 0) return;

		const threshold = this.#spillThreshold;
		const willOverflow = this.#bufferBytes + dataBytes > threshold;

		if (!willOverflow) {
			this.#buffer += chunk;
			this.#bufferBytes += dataBytes;
			return;
		}

		// Overflow: keep only a tail window in memory.
		this.#truncated = true;

		// Avoid creating a giant intermediate string when chunk alone dominates.
		if (dataBytes >= threshold) {
			const { text, bytes } = truncateTailBytes(chunk, threshold);
			const cut = chunk.length - text.length;
			// A chunk of exactly the window drops only the buffer before it, so its own first character
			// starts a line when the buffer ended one.
			this.#tailStartsLine =
				cut > 0
					? chunk.charCodeAt(cut - 1) === NL_CODE
					: this.#buffer.length === 0 || this.#buffer.charCodeAt(this.#buffer.length - 1) === NL_CODE;
			this.#tailDroppedBytes += this.#bufferBytes + dataBytes - bytes;
			this.#buffer = text;
			this.#bufferBytes = bytes;
			this.#bufferOverWindow = false;
			return;
		}
		this.#buffer += chunk;
		this.#bufferBytes += dataBytes;
		this.#bufferOverWindow = true;
		if (this.#bufferBytes > threshold * 2) this.#cutTailToWindow();
	}

	/** Cut `#buffer` to the last spill window of bytes, which is what every per-chunk cut would have kept. */
	#cutTailToWindow(): void {
		if (!this.#bufferOverWindow) return;
		const buffer = this.#buffer;
		const { text, bytes } = truncateTailBytes(buffer, this.#spillThreshold);
		const cut = buffer.length - text.length;
		if (cut > 0) this.#tailStartsLine = buffer.charCodeAt(cut - 1) === NL_CODE;
		this.#tailDroppedBytes += this.#bufferBytes - bytes;
		this.#buffer = text;
		this.#bufferBytes = bytes;
		this.#bufferOverWindow = false;
	}

	/**
	 * Write a chunk to the artifact file. Handles the async file sink creation
	 * by queuing writes until the sink is ready, then draining synchronously.
	 * Once the sink is up, every byte flows through {@link #emitToSink} which
	 * owns the head + tail cap so artifacts cannot grow beyond
	 * `#artifactMaxBytes` on disk.
	 */
	#writeToFile(chunk: string): void {
		if (this.#fileReady && this.#file) {
			this.#emitToSink(chunk);
			return;
		}
		// File sink not yet created — queue this chunk and kick off creation.
		// The queue is bounded only by how many chunks arrive before the open
		// resolves (typically <2). The cap is enforced on drain.
		if (!this.#pendingFileWrites) {
			this.#pendingFileWrites = [chunk];
			this.#createFileSinkPromise = this.#createFileSink();
		} else {
			this.#pendingFileWrites.push(chunk);
		}
	}

	/**
	 * Cap-aware sink writer. Bytes flow into the head window verbatim until the
	 * budget is exhausted; subsequent bytes are diverted into a rolling tail
	 * ring, evicted from the front so total RAM stays bounded by
	 * `#artifactTailBudget`. `dump()` replays the ring behind a single notice
	 * line before closing the sink.
	 *
	 * When the cap is disabled (`#artifactMaxBytes === 0`) this collapses to a
	 * straight pass-through, preserving the historical "stream everything"
	 * contract.
	 */
	#writeArtifactChunk(chunk: string, operation: OutputArtifactError = "write"): void {
		if (this.#artifactRawError || !this.#file) return;
		try {
			const written = this.#file.sink.write(chunk);
			if (typeof written === "number") return;
			if (this.#pendingArtifactWrites === 0) {
				this.#artifactWritesSettled = Promise.withResolvers<void>();
			}
			this.#pendingArtifactWrites++;
			void written
				.catch(error => {
					this.#failArtifact(operation, error);
				})
				.finally(() => {
					this.#pendingArtifactWrites--;
					if (this.#pendingArtifactWrites === 0) this.#artifactWritesSettled?.resolve();
				});
		} catch (error) {
			this.#failArtifact(operation, error);
		}
	}

	#emitToSink(chunk: string): void {
		if (this.#artifactRawError || !this.#file || chunk.length === 0) return;
		try {
			if (this.#artifactMaxBytes === 0) {
				this.#writeArtifactChunk(chunk, "write");
				return;
			}
			const chunkBytes = Buffer.byteLength(chunk, "utf-8");
			const room = this.#artifactHeadClosed ? 0 : this.#artifactHeadBudget - this.#artifactHeadBytesWritten;
			if (room >= chunkBytes) {
				this.#writeArtifactChunk(chunk, "write");
				this.#artifactHeadBytesWritten += chunkBytes;
				return;
			}
			let overflow = chunk;
			if (room > 0) {
				const headSlice = truncateHeadBytes(chunk, room);
				if (headSlice.bytes > 0) {
					this.#writeArtifactChunk(headSlice.text, "write");
					this.#artifactHeadBytesWritten += headSlice.bytes;
				}
				// Even when UTF-8 boundary safety leaves a few bytes of nominal room,
				// this chunk has already overflowed the head window. Close it now so a
				// later small ASCII chunk cannot be written before this overflow tail.
				this.#artifactHeadClosed = true;
				overflow = chunk.substring(headSlice.text.length);
			}
			if (overflow.length === 0 || this.#artifactTailBudget === 0) {
				// No tail budget: count the dropped bytes so the notice reflects them.
				if (overflow.length > 0) {
					this.#artifactTailIncomingBytes += Buffer.byteLength(overflow, "utf-8");
				}
				return;
			}
			this.#pushArtifactTail(overflow);
		} catch (error) {
			this.#failArtifact("write", error);
		}
	}

	#pushArtifactTail(chunk: string): void {
		this.#artifactTailIncomingBytes += Buffer.byteLength(chunk, "utf-8");
		this.#artifactTail ??= new TailBuffer(this.#artifactTailBudget);
		this.#artifactTail.append(chunk);
	}

	async #createFileSink(): Promise<void> {
		if (!this.#artifactPath || this.#fileReady) return;
		try {
			const sink = Bun.file(this.#artifactPath).writer();
			this.#file = { path: this.#artifactPath, artifactId: this.#artifactId, sink };
			this.#fileReady = true;

			// Head-retained bytes precede the rolling tail buffer in the capture.
			// Route through #emitToSink so they count against the artifact head
			// budget — a direct sink.write would let them escape the cap.
			if (this.#head.length > 0) {
				this.#emitToSink(this.#head);
			}

			// Flush existing buffer to file BEFORE it gets trimmed further.
			if (this.#buffer.length > 0) {
				this.#emitToSink(this.#buffer);
			}

			// Drain any chunks that arrived while the sink was being created.
			if (this.#pendingFileWrites) {
				for (const pending of this.#pendingFileWrites) {
					this.#emitToSink(pending);
				}
				this.#pendingFileWrites = undefined;
			}
		} catch (error) {
			try {
				await this.#file?.sink?.end();
			} catch {
				/* ignore */
			}
			this.#file = undefined;
			this.#pendingFileWrites = undefined;
			this.#fileReady = false;
			this.#failArtifact("open", error);
		}
	}

	createInput(): WritableStream<Uint8Array | string> {
		const dec = new TextDecoder("utf-8", { ignoreBOM: true });
		const finalize = () => {
			this.push(dec.decode());
		};
		return new WritableStream({
			write: chunk => {
				this.push(typeof chunk === "string" ? chunk : dec.decode(chunk, { stream: true }));
			},
			close: finalize,
			abort: finalize,
		});
	}

	/**
	 * Replace the in-memory buffer with the given text. Used when an upstream
	 * minimizer rewrites the captured output after the raw bytes have already
	 * been streamed.
	 *
	 * Keep the replacement whole until another push overflows the window.
	 * Seed the head from the replacement so appending a raw-output link
	 * elides the middle instead of discarding the first lines.
	 */
	replace(text: string): void {
		this.#outputGuard?.reset();
		text = this.#outputGuard?.sanitize(text) ?? text;
		this.#clearPendingChunkTimer();
		const head = truncateHeadBytes(text, this.#headLimit);
		this.#head = head.text;
		this.#headBytes = head.bytes;
		this.#headLines = countNewlines(head.text);
		this.#buffer = text.slice(head.text.length);
		// Once a character went to the tail, a smaller chunk must never jump ahead of it.
		this.#headRetentionDisabled = this.#buffer.length > 0;
		this.#bufferBytes = Buffer.byteLength(this.#buffer, "utf-8");
		this.#bufferOverWindow = false;
		this.#tailStartsLine = true;
		this.#tailDroppedBytes = 0;
		this.#totalBytes = this.#headBytes + this.#bufferBytes;
		this.#totalLines = this.#headLines + countNewlines(this.#buffer);
		this.#sawData = text.length > 0;
		this.#truncated = false;
		this.#currentLineBytes = 0;
		this.#columnEllipsisAdded = false;
		this.#columnDroppedBytes = 0;
		this.#columnTruncatedLines = 0;
		this.#pendingChunk = "";
		this.#partialEscape = "";
	}

	#clearPendingChunkTimer(): void {
		if (!this.#pendingChunkTimer) return;
		clearTimeout(this.#pendingChunkTimer);
		this.#pendingChunkTimer = undefined;
	}

	#emitPendingChunkWith(chunk: string, now: number): void {
		this.#clearPendingChunkTimer();
		this.#lastChunkTime = now;
		const merged = this.#pendingChunk + chunk;
		this.#pendingChunk = "";
		this.#onChunk?.(merged);
	}

	#flushPendingChunk(): void {
		if (this.#pendingChunk.length === 0) {
			this.#clearPendingChunkTimer();
			return;
		}
		this.#emitPendingChunkWith("", Date.now());
	}

	#schedulePendingChunkFlush(): void {
		if (this.#chunkThrottleMs <= 0 || this.#pendingChunkTimer) return;
		const elapsed = Date.now() - this.#lastChunkTime;
		const delay = Math.max(0, this.#chunkThrottleMs - elapsed);
		this.#pendingChunkTimer = setTimeout(() => {
			this.#pendingChunkTimer = undefined;
			this.#flushPendingChunk();
		}, delay);
	}

	/**
	 * Replay the rolling tail ring back into the artifact sink. When bytes
	 * were actually dropped from the middle (the head budget was exhausted
	 * *and* the tail ring evicted), a single `[ARTIFACT TRUNCATED: …]`
	 * notice is injected between head and tail so a reader of
	 * `artifact://<id>` understands the gap. When the total stream simply
	 * spilled past the head budget but still fits below `artifactMaxBytes`,
	 * `droppedBytes` is zero — head + tail together are the verbatim stream
	 * and the notice is suppressed so we don't corrupt the artifact with a
	 * misleading "0 B elided" marker (PR #2083 review by codex).
	 *
	 * No-op when the cap was never hit at all (head budget never exhausted,
	 * tail ring empty).
	 */
	#flushArtifactTailIfCapped(): void {
		if (!this.#file) return;
		if (this.#artifactMaxBytes === 0) return;
		const tail = this.#artifactTail?.text() ?? "";
		const tailBytes = Buffer.byteLength(tail, "utf-8");
		this.#artifactTail = undefined;
		this.#artifactTailRingBytes = tailBytes;
		const droppedBytes = Math.max(0, this.#artifactTailIncomingBytes - tailBytes);
		if (tailBytes === 0 && droppedBytes === 0) return;

		if (droppedBytes > 0) {
			const headWritten = this.#artifactHeadBytesWritten;
			const totalCapped = headWritten + this.#artifactTailIncomingBytes;
			const headSep = headWritten > 0 ? "\n" : "";
			const tailSep = tailBytes > 0 && !tail.startsWith("\n") ? "\n" : "";
			const notice =
				`${headSep}[ARTIFACT TRUNCATED: kept first ${formatBytes(headWritten)} + last ${formatBytes(tailBytes)} ` +
				`of ${formatBytes(totalCapped)}; ${formatBytes(droppedBytes)} elided from the middle]${tailSep}`;
			this.#writeArtifactChunk(notice, "flush");
		}
		if (tailBytes > 0) {
			this.#writeArtifactChunk(tail, "flush");
		}
	}

	#finalizeFile(): Promise<void> {
		if (this.#closeFilePromise) return this.#closeFilePromise;
		this.#closeFilePromise = this.#closeFile();
		return this.#closeFilePromise;
	}

	async #closeFile(): Promise<void> {
		if (this.#createFileSinkPromise) {
			try {
				await this.#createFileSinkPromise;
			} catch (error) {
				this.#failArtifact("open", error);
			}
		}

		if (this.#pendingArtifactWrites > 0) {
			await this.#artifactWritesSettled?.promise;
		}

		const file = this.#file;
		if (!file) return;

		try {
			if (!this.#artifactRawError) {
				this.#flushArtifactTailIfCapped();
			}
			if (this.#pendingArtifactWrites > 0) {
				await this.#artifactWritesSettled?.promise;
			}
			if (!this.#artifactRawError && typeof file.sink.flush === "function") {
				await file.sink.flush();
			}
		} catch (error) {
			this.#failArtifact("flush", error);
		} finally {
			try {
				if (typeof file.sink.end === "function") {
					await file.sink.end();
				}
			} catch (error) {
				this.#failArtifact("end", error);
			}
		}
	}

	/** The artifact ID allocated for this sink, if any. */
	get artifactId(): string | undefined {
		return this.#file?.artifactId ?? this.#artifactId;
	}

	async dump(notice?: string): Promise<OutputSummary> {
		return this.#dumpInternal(notice, true);
	}

	async dumpWithArtifactStatus(notice?: string): Promise<OutputSummary> {
		return this.#dumpInternal(notice, false);
	}

	async #dumpInternal(notice: string | undefined, strict: boolean): Promise<OutputSummary> {
		if (this.#outputGuard) this.#pushFiltered(this.#outputGuard.finish());
		const safeNotice = notice ? (this.#outputGuard?.sanitize(notice) ?? notice) : undefined;
		const noticeLine = safeNotice ? `[${safeNotice}]\n` : "";

		// Flush any chunk still held back by the throttle so the live preview
		// ends with the complete stream. A throwing onChunk must not skip the
		// artifact writer cleanup below, so hold its error and rethrow after.
		let previewFlushFailed = false;
		let previewFlushError: unknown;
		try {
			this.#flushPendingChunk();
		} catch (error) {
			previewFlushFailed = true;
			previewFlushError = error;
		}
		// A sequence the stream ended inside never completed, so it is not text:
		// drop it rather than emitting the fragment the reader happened to see.
		this.#partialEscape = "";
		const totalLines = this.#sawData ? this.#totalLines + 1 : 0;

		await this.#finalizeFile();

		if (previewFlushFailed) {
			throw previewFlushError;
		}

		if (strict && this.#artifactRawError) {
			throw this.#artifactRawError;
		}

		// Compose the visible output. With head retention, splice head + marker
		// + tail when content was elided. Otherwise return the rolling buffer.
		this.#cutTailToWindow();
		let head = this.#head;
		let headBytes = this.#headBytes;
		let tail = this.#buffer;
		let tailBytes = this.#bufferBytes;
		const elided = headBytes > 0 && this.#tailDroppedBytes > 0;
		let fragmentBytes = 0;

		// A window cut on a byte boundary starts or ends inside a line. That fragment is not a line of the
		// output, and a line range that counts it states a line the result does not show whole, so it is
		// dropped with the elided bytes. A window that holds no whole line after the fragment (no line
		// break, or only the one ending the fragment) is part of one line longer than the window and is
		// kept: it is all of that line there is to show.
		if (!this.#tailStartsLine) {
			const start = tail.indexOf(NL) + 1;
			if (start > 0 && start < tail.length) {
				const n = Buffer.byteLength(tail.slice(0, start), "utf-8");
				tail = tail.slice(start);
				tailBytes -= n;
				fragmentBytes += n;
			}
		}
		if (elided && !head.endsWith(NL)) {
			const end = head.lastIndexOf(NL) + 1;
			if (end > 0) {
				const n = Buffer.byteLength(head.slice(end), "utf-8");
				head = head.slice(0, end);
				headBytes -= n;
				fragmentBytes += n;
			}
		}
		const tailLines = tail.length > 0 ? countNewlines(tail) + 1 : 0;

		let body: string;
		let outputBytes: number;
		let outputLines: number;
		let elidedBytes: number | undefined;
		let elidedLines: number | undefined;
		let headLines: number | undefined;
		let keptTailLines: number | undefined;

		if (elided) {
			// The trimmed head ends at a line break unless it holds none, when its one line is partial.
			headLines = this.#headLines + (head.endsWith(NL) ? 0 : 1);
			keptTailLines = tailLines;
			elidedBytes = this.#tailDroppedBytes + fragmentBytes;
			elidedLines = Math.max(0, totalLines - headLines - tailLines);
			const marker = formatMiddleElisionMarker(elidedLines, elidedBytes);
			const headSep = head.endsWith(NL) ? "" : NL;
			const tailSep = tail.length > 0 ? NL : "";
			body = `${head}${headSep}${marker}${tailSep}${tail}`;
			outputBytes = headBytes + headSep.length + Buffer.byteLength(marker, "utf-8") + tailSep.length + tailBytes;
			outputLines = headLines + 1 + tailLines;
			this.#truncated = true;
		} else if (headBytes > 0) {
			// Head + tail combine into the full buffered output (no overlap or elision).
			body = `${head}${tail}`;
			outputBytes = headBytes + tailBytes;
			outputLines = body.length > 0 ? countNewlines(body) + 1 : 0;
		} else {
			body = tail;
			outputBytes = tailBytes;
			outputLines = tailLines;
		}

		const hasArtifactError = this.#artifactError !== undefined || this.#artifactRawError !== undefined;
		const artifactElidedBytes =
			this.#artifactMaxBytes > 0 && this.#file && !hasArtifactError
				? Math.max(0, this.#artifactTailIncomingBytes - this.#artifactTailRingBytes)
				: undefined;

		return {
			output: `${noticeLine}${body}`,
			truncated: this.#truncated,
			totalLines,
			totalBytes: this.#totalBytes,
			outputLines,
			outputBytes,
			elidedBytes,
			elidedLines,
			headLines,
			tailLines: keptTailLines,
			columnDroppedBytes: this.#columnDroppedBytes > 0 ? this.#columnDroppedBytes : undefined,
			columnTruncatedLines: this.#columnTruncatedLines > 0 ? this.#columnTruncatedLines : undefined,
			columnMax: this.#columnTruncatedLines > 0 ? this.#maxColumns : undefined,
			artifactId: hasArtifactError ? undefined : this.#file?.artifactId,
			...(this.#wideRecord ? { wideRecord: true } : {}),
			artifactElidedBytes: artifactElidedBytes && artifactElidedBytes > 0 ? artifactElidedBytes : undefined,
			artifactError: this.#artifactError,
		};
	}

	async dispose(): Promise<void> {
		this.#clearPendingChunkTimer();
		await this.#finalizeFile();
	}
}

// =============================================================================
// Truncation notice formatting
// =============================================================================

/**
 * Format a truncation notice for tail-truncated output (bash, python, ssh).
 * Returns empty string if not truncated.
 */
export function formatTailTruncationNotice(
	truncation: TruncationResult,
	options: TailTruncationNoticeOptions = {},
): string {
	if (!truncation.truncated) return "";

	const { fullOutputPath, originalContent, suffix = "" } = options;
	const startLine = truncation.totalLines - (truncation.outputLines ?? truncation.totalLines) + 1;
	const endLine = truncation.totalLines;
	const fullOutputPart = fullOutputPath ? `. Full output: ${fullOutputPath}` : "";

	let notice: string;
	if (truncation.lastLinePartial) {
		let lastLineSizePart = "";
		if (originalContent) {
			const lastNl = originalContent.lastIndexOf(NL);
			const lastLine = lastNl === -1 ? originalContent : originalContent.substring(lastNl + 1);
			lastLineSizePart = ` (line is ${formatBytes(Buffer.byteLength(lastLine, "utf-8"))})`;
		}
		notice = `[Showing last ${formatBytes(truncation.outputBytes ?? truncation.totalBytes)} of line ${endLine}${lastLineSizePart}${fullOutputPart}${suffix}]`;
	} else {
		notice = `[Showing lines ${startLine}-${endLine} of ${truncation.totalLines}${fullOutputPart}${suffix}]`;
	}

	return `\n\n${notice}`;
}

/**
 * Format a truncation notice for head-truncated output (read tool).
 * Returns empty string if not truncated.
 */
export function formatHeadTruncationNotice(
	truncation: TruncationResult,
	options: HeadTruncationNoticeOptions = {},
): string {
	if (!truncation.truncated) return "";

	const startLineDisplay = options.startLine ?? 1;
	const totalFileLines = options.totalFileLines ?? truncation.totalLines;
	const endLineDisplay = startLineDisplay + (truncation.outputLines ?? truncation.totalLines) - 1;
	const nextOffset = endLineDisplay + 1;
	const notice = `[Showing lines ${startLineDisplay}-${endLineDisplay} of ${totalFileLines}. Use :${nextOffset} to continue]`;
	return `\n\n${notice}`;
}

// =============================================================================
// Streaming tail update helper (shared by bash/ssh tools)
// =============================================================================

/**
 * Build an onChunk handler that appends to a TailBuffer and emits a streaming
 * update (when `onUpdate` is defined) with the buffer's current text.
 */
export function streamTailUpdates<TDetails, TInput = unknown>(
	tailBuffer: TailBuffer,
	onUpdate: AgentToolUpdateCallback<TDetails, TInput> | undefined,
): (chunk: string) => void {
	return chunk => {
		tailBuffer.append(chunk);
		if (onUpdate) {
			onUpdate({
				content: [{ type: "text", text: tailBuffer.text() }],
				details: {} as TDetails,
			});
		}
	};
}
