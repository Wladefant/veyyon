import * as fs from "node:fs";
import * as path from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import type { AgentMessage } from "@veyyon/agent-core";
import { type SessionSkim, type SessionSkimRules, skimSessionFile } from "@veyyon/natives";
import { TimeSlice } from "@veyyon/utils/async";
import { isEnoent } from "@veyyon/utils/fs-error";
// Owners, not the `@veyyon/utils` barrel: 5 modules against 74.
import * as logger from "@veyyon/utils/logger";
import { StreamFrameLimitError, streamFrameCeiling } from "@veyyon/utils/stream";
import { errorMessage } from "@veyyon/utils/type-guards";
import {
	BlobStore,
	blobsDirForSessionDir,
	isBlobRef,
	isTextBlobRef,
	parseTextBlobRef,
	type ResolvedTextBlob,
	resolveImageData,
	resolveImageDataSync,
	resolveImageDataUrl,
	resolveImageDataUrlSync,
	resolveTextBlobRefSync,
	resolveTextBlobRefWithMeta,
	trimIncompleteUtf8Tail,
} from "./blob-store";
import { sanitizeRehydratedOpenAIResponsesAssistantMessage } from "./custom-message-payload";
import type { OperatorNotices } from "./operator-notices";
import { COLD_FIELD_RULES, coldFieldsOf } from "./session-cold-payloads";
import { buildSessionContext, RESIDENT_SETTINGS_ENTRY_TYPES } from "./session-context";
import {
	type FileEntry,
	SESSION_TITLE_SLOT_BYTES,
	type SessionEntry,
	type SessionHeader,
	type SessionTitleSlotEntry,
} from "./session-entries";
import { checkSessionEntryShape } from "./session-entry-shape";
import { hasInvalidLaunchGrantEncoding, isSubagentLaunchGrantRecord } from "./session-launch-grants";
import { LoadCooling, type LoadedColdHistory, type SkimmedProjection } from "./session-load-cooling";
import { migrateToCurrentVersion } from "./session-migrations";
import { isImageBlock, isImageDataPayload } from "./session-persistence";
import {
	FileSessionStorage,
	fileObjectIdentity,
	type PinnedSessionReader,
	type SessionStorage,
	type SessionStorageStat,
} from "./session-storage";
import {
	parseTitleSlotFromContent,
	parseTitleSlotLine,
	type SessionTitleUpdate,
	titleUpdateFromSlot,
} from "./session-title-slot";
import { restoreToolResultEntries } from "./tool-result-codecs";

/** Size at which a load reads the file in a stream of reads instead of as one string. */
export const STREAM_LOAD_THRESHOLD_BYTES = 8 * 1024 * 1024;

export interface SessionLoadOptions {
	source?: string;
	operatorNotices?: OperatorNotices;
	/** Stream records even when the file is smaller than the automatic threshold. */
	stream?: boolean;
	/**
	 * Move compacted history to disk while a streamed file loads (see {@link LoadCooling}). The
	 * result's `cold` holds the store the moved entries read back through and the usage totals.
	 * A file read as one string loads whole.
	 */
	coolCompactedHistory?: boolean;
	/** Caller's abort signal. */
	signal?: AbortSignal;
}

interface SessionRecordIssue {
	line: number;
	byteOffset: number;
	problem: string;
}

export class CorruptSessionFileError extends Error {
	readonly path: string;

	constructor(filePath: string, problem: string) {
		super(`Cannot load corrupt session ${filePath}: ${problem}`);
		this.name = "CorruptSessionFileError";
		this.path = filePath;
	}
}

/**
 * Where a file's records sit, for a file laid out the way a publish writes it: a fixed-width title
 * slot, then one line per record. Every line parsed, no record was dropped or re-linked, and `end`
 * is the byte just past the last record's newline, so the file holds nothing else when `end` is
 * its size.
 */
export interface SessionRecordLayout {
	/** Byte offset of each record line after the header, parallel to `entries.slice(1)`. */
	entryOffsets: number[];
	/** Byte offset just past the last record's newline. */
	end: number;
}

function splitTitleSlot(content: string): {
	body: string;
	slot: SessionTitleUpdate | undefined;
	slotLineBytes: number | undefined;
} {
	const slot = titleUpdateFromSlot(
		parseTitleSlotFromContent(content.charCodeAt(0) === 0xfeff ? content.slice(1) : content),
	);
	if (!slot) return { body: content, slot: undefined, slotLineBytes: undefined };
	const newlineIndex = content.indexOf("\n");
	return {
		body: content.slice(newlineIndex + 1),
		slot,
		slotLineBytes: Buffer.byteLength(content.slice(0, newlineIndex), "utf-8"),
	};
}

function foldTitleSlot(entries: FileEntry[], slot: SessionTitleUpdate | undefined): FileEntry[] {
	if (!slot || entries.length === 0) return entries;
	const header = entries[0] as SessionHeader;
	if (header.type !== "session" || typeof header.id !== "string") return entries;
	if (slot.title && slot.title.length > 0) {
		header.title = slot.title;
	} else {
		delete header.title;
	}
	if (slot.source) {
		header.titleSource = slot.source;
	} else {
		delete header.titleSource;
	}
	return entries;
}

function emitDroppedRecordNotice(options: SessionLoadOptions, issues: readonly SessionRecordIssue[]): void {
	if (!options.operatorNotices || issues.length === 0) return;
	const shown = issues.slice(0, 5);
	const details = shown.map(issue => `line ${issue.line}, byte ${issue.byteOffset}: ${issue.problem}`).join("; ");
	const remainder = issues.length - shown.length;
	options.operatorNotices.warn(
		"session",
		`Skipped ${issues.length} malformed record${issues.length === 1 ? "" : "s"} while loading ${
			options.source ?? "(unknown session)"
		}: ${details}${remainder > 0 ? `; and ${remainder} more` : ""}.`,
	);
}

/**
 * Re-link entries whose parent is not in the file, and say how many were re-linked.
 *
 * Entries form a tree keyed by `parentId`, and the branch walk climbs from a leaf to
 * the header, so an entry whose parent is missing is where that climb stops: every
 * turn on the far side of the gap is still loaded, still on disk, and invisible to the
 * conversation. One dropped line above (a half-written record from a killed process, a
 * shape this build refuses) is enough to reach it, which turns a one-record loss into
 * the loss of everything the walk can no longer reach.
 *
 * A missing parent is only ever damage. Every producer of a session file writes the
 * parent before the child (an append, a full-file publish, a fork's verbatim copy, a
 * branch's prefix, the foreign-line merge), so a parent that is absent was lost rather
 * than never written, and re-parenting an orphan onto the record in front of it in FILE
 * order restores the append order the file was written in. A `parentId` of `null` is NOT
 * damage: it is how a producer spells "this record is a root", which is what a legacy
 * migration and the first turn of a session both write, and the branch walk ends there
 * by design. Entries with a parent that IS present are untouched, so a transcript that
 * is legitimately a tree (two windows appending at once) keeps its shape.
 */
function stitchOrphanedEntries(entries: readonly FileEntry[]): number {
	if (entries.length < 2) return 0;
	// Every id in the file, built at the first parent that is not the record in front, which a
	// file appended turn by turn never has.
	let ids: Set<string> | undefined;
	let stitched = 0;
	for (let i = 1; i < entries.length; i++) {
		const entry = entries[i];
		if (!("parentId" in entry)) continue;
		const parentId = entry.parentId;
		if (parentId === null || parentId === undefined) continue;
		const previous = entries[i - 1].id;
		if (parentId === previous) continue;
		if (ids === undefined) {
			ids = new Set<string>();
			for (const each of entries) ids.add(each.id);
		}
		if (ids.has(parentId)) continue;
		entry.parentId = previous;
		stitched += 1;
	}
	return stitched;
}

function emitStitchedRecordNotice(options: SessionLoadOptions, stitched: number): void {
	if (!options.operatorNotices || stitched === 0) return;
	options.operatorNotices.warn(
		"session",
		`Re-linked ${stitched} record${stitched === 1 ? "" : "s"} whose place in ${
			options.source ?? "(unknown session)"
		} was lost, so the turns on the far side of the gap are still part of this conversation.`,
	);
}

/**
 * The record loop both load paths feed, so a rule written once reaches both.
 *
 * There are two paths because a session under 8 MiB is read as one string and a larger
 * one is streamed line by line, and that is the ONLY difference between them: how a
 * line arrives. Everything after it arrives (the JSON parse, the shape check, the
 * line/byte cursor a drop is reported at, the orphan re-link, the notices) is one
 * algorithm, and it used to be written twice. That is not a style problem: the orphan
 * re-link had to be added to both copies, and a rule added to one copy is a rule the
 * other silently does not have.
 *
 * A malformed record is skipped so one corrupt line cannot make a whole session
 * unopenable, but the skip is NEVER silent: each dropped record is logged with its
 * offset so a lost entry is visible when studying the session later.
 */
class SessionRecordLoop {
	readonly entries: FileEntry[] = [];
	/** Receipt lines in file order. Never entries. */
	readonly receiptLines: string[] = [];
	invalidReceiptEncoding = false;
	readonly #issues: SessionRecordIssue[] = [];
	readonly #streaming: boolean;
	readonly #logSource: string | undefined;
	readonly #notices: SessionLoadOptions;
	readonly #cooling: LoadCooling | undefined;
	#line = 1;
	#byteOffset = 1;
	/** Bytes of the title slot line, newline included, when the file starts with one. */
	#titleSlotBytes = 0;
	/** 0-based byte offset of each record line after the header, parallel to `entries.slice(1)`. */
	readonly #offsets: number[] = [];
	/** The title slot a streamed load found on the file's first line. */
	titleSlot: SessionTitleUpdate | undefined;
	#hasNonHeadReceipt = false;
	/** 0-based byte offset just past the last record's newline. */
	#end = 0;
	#stitched = 0;

	constructor(options: {
		streaming: boolean;
		logSource: string | undefined;
		notices: SessionLoadOptions;
		cooling?: LoadCooling;
	}) {
		this.#streaming = options.streaming;
		this.#logSource = options.logSource;
		this.#notices = options.notices;
		this.#cooling = options.cooling;
	}

	/** Advance past a line the caller consumed itself. */
	skip(byteLength: number): void {
		this.#line += 1;
		this.#byteOffset += byteLength + 1;
	}

	/** Advance past the physical title slot, which is not a record. */
	skipTitleSlot(byteLength: number): void {
		if (this.#byteOffset === 1) this.#titleSlotBytes = byteLength + 1;
		this.skip(byteLength);
	}

	/** Feed one physical line and its byte length. A blank line only moves the cursor. */
	push(text: string, byteLength: number, bytes?: Buffer, start = 0): void {
		const bom = text.charCodeAt(0) === 0xfeff;
		if (text.trim().length === 0) {
			this.skip(byteLength);
			return;
		}
		let value: unknown;
		try {
			value = JSON.parse(bom ? text.slice(1) : text);
			// A receipt is never an ordinary malformed row to drop, even on a text read.
			if (bom && this.#line > 1 && bytes === undefined && !isSubagentLaunchGrantRecord(value)) {
				throw new SyntaxError("Unexpected BOM in session record");
			}
		} catch {
			this.#issues.push({ line: this.#line, byteOffset: this.#byteOffset, problem: "invalid JSON" });
			logger.warn(
				this.#streaming
					? "Skipped a malformed session record on streaming load (data lost)"
					: "Skipped a malformed session record on load (data lost)",
				{ source: this.#logSource, offset: this.#byteOffset },
			);
			this.skip(byteLength);
			return;
		}
		if (isSubagentLaunchGrantRecord(value)) {
			this.invalidReceiptEncoding ||= hasInvalidLaunchGrantEncoding(text, bytes, start, start + byteLength);
			this.#keepReceipt(text, byteLength);
			return;
		}
		this.#take(value, byteLength);
	}

	/**
	 * {@link push} for the line held in `bytes[start, end)`, parsed from the bytes. A line decoded
	 * to a string first is a copy of the line that stays allocated until the next collection: opening
	 * a 312 MB, 108,163-entry session peaked at a median 318 MiB resident in 667 ms that way, and at
	 * 256 MiB in 598 ms parsing the bytes.
	 * A line the byte parse does not take as exactly one JSON value, and the header record, go through
	 * {@link push}, which skips a blank line and records and logs a malformed one.
	 */
	pushBytes(bytes: Buffer, start: number, end: number): void {
		if (this.entries.length > 0) {
			// `JSON.parse` takes only a string; `Bun.JSONL` is the one parser of UTF-8 bytes.
			const parsed = Bun.JSONL.parseChunk(bytes, start, end);
			if (parsed.done && parsed.values.length === 1 && !isSubagentLaunchGrantRecord(parsed.values[0])) {
				this.#take(parsed.values[0], end - start);
				return;
			}
		}
		this.push(bytes.toString("utf8", start, end), end - start, bytes, start);
	}

	/**
	 * {@link pushBytes} for the next line of a streamed file, `bytes[start, end)`. The first line may
	 * be the fixed-size title slot, which is not a record and never reaches the shape check; the
	 * cursor still steps over its bytes.
	 */
	pushFileLine(bytes: Buffer, start: number, end: number): void {
		if (this.#line > 1) {
			this.pushBytes(bytes, start, end);
			return;
		}
		const text = bytes.toString("utf8", start, end);
		const slot = parseTitleSlotLine(text.trim());
		if (slot) {
			this.titleSlot = titleUpdateFromSlot(slot);
			this.skipTitleSlot(end - start);
			return;
		}
		this.push(text, end - start, bytes, start);
	}

	/**
	 * Keep `value`, the whole value of the next line after the header, `byteLength` bytes, as
	 * {@link pushBytes} keeps a line it parsed.
	 */
	takeRecord(value: unknown, byteLength: number): boolean {
		if (isSubagentLaunchGrantRecord(value)) return false;
		this.#take(value, byteLength);
		return true;
	}

	/**
	 * Keep the record a skim projected from the next line after the header, as {@link pushBytes}
	 * keeps the line's value, or return false and consume nothing when it does not have an entry's
	 * shape: the line is parsed in full to report why.
	 */
	takeProjected(projection: SkimmedProjection): boolean {
		const record = projection[1];
		if (isSubagentLaunchGrantRecord(record)) return false;
		if (!checkSessionEntryShape(record).ok) return false;
		this.#keep(record, projection[0], projection);
		return true;
	}

	/** Keep the parsed `value` of a line when it has an entry's shape. */
	#take(value: unknown, byteLength: number): void {
		const shape = checkSessionEntryShape(value);
		if (shape.ok) {
			this.#keep(value as FileEntry, byteLength, undefined);
			return;
		}
		this.#issues.push({ line: this.#line, byteOffset: this.#byteOffset, problem: shape.problem });
		logger.warn("Dropped a session record that decoded to the wrong shape (data lost)", {
			source: this.#logSource,
			offset: this.#byteOffset,
			problem: shape.problem,
		});
		this.skip(byteLength);
	}

	/** Keep a receipt line outside the entry graph and step over its original bytes. */
	#keepReceipt(text: string, byteLength: number): void {
		if (this.entries.length !== 1) this.#hasNonHeadReceipt = true;
		this.receiptLines.push(text);
		this.#end = this.#byteOffset + byteLength;
		this.skip(byteLength);
	}

	#keep(record: FileEntry, byteLength: number, projection: SkimmedProjection | undefined): void {
		if (this.entries.length > 0) this.#offsets.push(this.#byteOffset - 1);
		this.entries.push(record);
		this.#cooling?.add(record, this.#byteOffset - 1, byteLength, projection);
		this.#end = this.#byteOffset + byteLength;
		this.skip(byteLength);
	}

	/** Report what was dropped, re-link what was orphaned, and hand back the entries. */
	finish(): FileEntry[] {
		if (this.#issues.length > 0) {
			logger.warn(
				this.#streaming
					? "Session streaming load dropped malformed records"
					: "Session load dropped malformed records",
				{ source: this.#logSource, skipped: this.#issues.length },
			);
			emitDroppedRecordNotice(this.#notices, this.#issues);
		}
		const stitched = stitchOrphanedEntries(this.entries);
		this.#stitched = stitched;
		if (stitched > 0) {
			logger.warn("Re-linked session records whose parent was lost", { source: this.#logSource, stitched });
			emitStitchedRecordNotice(this.#notices, stitched);
		}
		return this.entries;
	}

	/**
	 * Where the records sit, when the file read so far is laid out the way a publish writes it (see
	 * {@link SessionRecordLayout}). Read after {@link finish}.
	 */
	layout(): SessionRecordLayout | undefined {
		if (this.#titleSlotBytes !== SESSION_TITLE_SLOT_BYTES || this.entries.length === 0) return undefined;
		if (this.#issues.length > 0 || this.#stitched > 0 || this.#hasNonHeadReceipt) return undefined;
		return { entryOffsets: this.#offsets, end: this.#end };
	}
}

/** What one read of a session file produced, from either load path. */
export interface ParsedSessionContent {
	entries: FileEntry[];
	titleSlot: SessionTitleUpdate | undefined;
	layout: SessionRecordLayout | undefined;
	/** Receipt lines to validate and publish, in file order. */
	receiptLines: string[];
	invalidReceiptEncoding: boolean;
	/** What a load asked to {@link SessionLoadOptions.coolCompactedHistory} moved to disk. */
	cold?: LoadedColdHistory;
}

/** Parse session JSONL while stripping and folding the optional fixed title slot. */
export function parseSessionContent(content: string, context: SessionLoadOptions = {}): ParsedSessionContent {
	const { body, slot, slotLineBytes } = splitTitleSlot(content);
	const loop = new SessionRecordLoop({ streaming: false, logSource: context.source, notices: context });
	if (slotLineBytes !== undefined) loop.skipTitleSlot(slotLineBytes);
	for (const rawLine of body.split("\n")) loop.push(rawLine, Buffer.byteLength(rawLine, "utf-8"));
	return {
		entries: foldTitleSlot(loop.finish(), slot),
		titleSlot: slot,
		layout: loop.layout(),
		receiptLines: loop.receiptLines,
		invalidReceiptEncoding: loop.invalidReceiptEncoding,
	};
}

/**
 * How many bytes one read of a streamed session file asks for. Each read is split into lines and
 * parsed before the next one is issued, so this is the most file text the load holds at once
 * beyond the one line that spans two reads.
 */
const STREAM_READ_BYTES = 1 << 20;

const LINE_FEED = 0x0a;

/**
 * Hand each line of the file open at `handle` from byte `from` on to `onLine` as the window
 * `bytes[start, end)`, reading {@link STREAM_READ_BYTES} at a time. The window is valid only during
 * the call. A line is the bytes before a line feed, or the bytes after the last one when the file
 * does not end with one; an empty line is a line. A line longer than the stream frame bound fails
 * with `StreamFrameLimitError`, as every line reader does.
 * When `endOffset` is set, it is the exclusive end of the snapshot. EOF before it is an error.
 *
 * Each read is split synchronously: an async iterator over lines cost one promise per line, and
 * with a `TextDecoder` per line it took 97 ms of a 139 ms load of an 85.6 MB, 27,602-line session.
 */
export async function forEachFileLine(
	handle: fs.promises.FileHandle,
	from: number,
	onLine: (bytes: Buffer, start: number, end: number) => void,
	signal?: AbortSignal,
	endOffset?: number,
): Promise<void> {
	if (endOffset === from) {
		signal?.throwIfAborted();
		return;
	}
	const limit = streamFrameCeiling();
	let buffer = Buffer.allocUnsafe(Math.min(STREAM_READ_BYTES, (endOffset ?? Infinity) - from));
	let position = from;
	// Bytes of a line that started in an earlier read, kept at the front of `buffer`.
	let carried = 0;
	for (;;) {
		signal?.throwIfAborted();
		if (carried === buffer.length) {
			const grown = Buffer.allocUnsafe(buffer.length * 2);
			buffer.copy(grown, 0, 0, carried);
			buffer = grown;
		}
		const length = Math.min(buffer.length - carried, (endOffset ?? Infinity) - position);
		const { bytesRead } = await handle.read(buffer, carried, length, position);
		if (bytesRead === 0 && endOffset !== undefined) {
			throw new Error("Short read during session journal refresh");
		}
		position += bytesRead;
		const filled = buffer.subarray(0, carried + bytesRead);
		let start = 0;
		for (let end = filled.indexOf(LINE_FEED, carried); end !== -1; end = filled.indexOf(LINE_FEED, start)) {
			if (end - start > limit) throw new StreamFrameLimitError("line", end - start, limit);
			onLine(filled, start, end);
			start = end + 1;
		}
		carried = filled.length - start;
		if (carried > limit) throw new StreamFrameLimitError("line", carried, limit);
		if (bytesRead === 0 || position === endOffset) {
			signal?.throwIfAborted();
			if (carried > 0) onLine(filled, start, filled.length);
			return;
		}
		filled.copyWithin(0, start);
	}
}

/** The least one read of a {@link FileLineWindow} asks for. */
const WINDOW_READ_BYTES = 64 << 10;

/**
 * Lines of the file open at `fd`, read by offset through one window of the file that a read
 * outside it moves. A read asks for the line, or {@link WINDOW_READ_BYTES} when the line is
 * shorter, so lines read in file order share reads and a lone long line is read once.
 */
class FileLineWindow {
	bytes = Buffer.allocUnsafe(WINDOW_READ_BYTES);
	readonly #fd: number;
	/** File offset of `bytes[0]`. */
	#start = 0;
	#filled = 0;

	constructor(fd: number) {
		this.#fd = fd;
	}

	/** Where the `length` bytes at file offset `offset` start in {@link bytes}. */
	at(offset: number, length: number): number {
		if (offset >= this.#start && offset + length <= this.#start + this.#filled) return offset - this.#start;
		const want = Math.max(length, WINDOW_READ_BYTES);
		if (want > this.bytes.length) this.bytes = Buffer.allocUnsafe(want);
		let filled = 0;
		while (filled < want) {
			const read = fs.readSync(this.#fd, this.bytes, filled, want - filled, offset + filled);
			if (read === 0) break;
			filled += read;
		}
		this.#start = offset;
		this.#filled = filled;
		if (filled < length) {
			throw new Error(`Session file ended at byte ${offset + filled}, inside a line it held at byte ${offset}`);
		}
		return 0;
	}
}

/**
 * What the skim of a load that moves compacted history to disk reports whole and what it projects
 * (see `skimSessionFile`): the header and every entry kind the load keeps in memory are whole, and
 * the title slot and the header line are read as a streamed load reads its first lines. A
 * compaction is projected with its summary and its server-side window moved, which the load reads
 * back in full when no later compaction summarized it. One skim returns about `outputBytes` of
 * output, and the load parses it before it reads the next, so it holds that much of the skim at a
 * time rather than the skim of the whole file.
 *
 * A line that moves nothing is copied into the skim when it is under a kilobyte and read again from
 * the file otherwise, where a copy would hold as many bytes as the line. A line that moves a value
 * is projected whatever its length: projecting the 46,000 lines under a kilobyte of a 148 MB session
 * instead of parsing them whole loads it in 210 ms instead of 277 ms, and its resume peaks at 262 MB
 * resident instead of 276 MB.
 */
const SKIM_RULES: Omit<SessionSkimRules, "maxLineBytes"> = {
	...COLD_FIELD_RULES,
	minLineBytes: 1024,
	wholeEntryTypes: ["session", ...RESIDENT_SETTINGS_ENTRY_TYPES],
	rawLines: 2,
	outputBytes: 8 << 20,
};

/** Bytes of skim output one parse reads, cut at a line feed so it holds whole values. */
const SKIM_PARSE_BYTES = 1 << 20;

/** The length of the line the skim value `value` reports, or undefined when it reports none. */
function skimmedLineLength(value: unknown): number | undefined {
	if (typeof value === "number") return value;
	if (!Array.isArray(value) || (value.length !== 2 && value.length !== 6)) return undefined;
	return typeof value[0] === "number" ? value[0] : undefined;
}

/**
 * The record loop of a streamed load that moves compacted history to disk, fed from the skim of
 * the file instead of a parse of every line, and ready for {@link SessionRecordLoop.finish}. The
 * skim reports each line as the record the load keeps once the entry is cold, so an entry the load
 * moves is made cold from that record and its large values are never parsed. An entry the load
 * keeps in memory is parsed from its line once the last line is read. A line the skim leaves to
 * the caller, and every line after the skim's end, is read as a streamed load reads it. The file
 * is skimmed again from where each skim ends until one reports no line. The load yields a turn of
 * the event loop for each {@link STREAM_READ_BYTES} of the file it passes, as a streamed load
 * yields after each read.
 *
 * Undefined when the skim cannot stand in for a full load: the skim failed, the header leaves the
 * load nothing to move, or a line disagrees with its skim. `cooling` then holds entries the caller
 * discards.
 */
async function loadSkimmed(
	handle: fs.promises.FileHandle,
	filePath: string,
	notices: SessionLoadOptions,
	cooling: LoadCooling,
): Promise<SessionRecordLoop | undefined> {
	const signal = notices.signal;
	const rules: SessionSkimRules = { ...SKIM_RULES, maxLineBytes: streamFrameCeiling() };
	const loop = new SessionRecordLoop({ streaming: true, logSource: filePath, notices, cooling });
	const window = new FileLineWindow(handle.fd);
	// Entry index, line offset and line length of each record kept from its projection.
	const projected: number[] = [];
	let offset = 0;
	let yieldAt = STREAM_READ_BYTES;
	for (;;) {
		signal?.throwIfAborted();
		const from = offset;
		let skim: SessionSkim;
		try {
			// Only the first lines of the file are read as a streamed load reads them.
			skim = await skimSessionFile(handle.fd, from, from === 0 ? rules : { ...rules, rawLines: 0 });
		} catch (err) {
			logger.warn("Session skim failed; parsing every line", { source: filePath, error: errorMessage(err) });
			return undefined;
		}
		const out = skim.lines;
		for (let at = 0; at < out.length; ) {
			let end = out.lastIndexOf(LINE_FEED, Math.min(out.length, at + SKIM_PARSE_BYTES) - 1);
			if (end < at) end = out.indexOf(LINE_FEED, at);
			const parsed = end === -1 ? undefined : Bun.JSONL.parseChunk(out, at, end + 1);
			if (parsed === undefined || !parsed.done || parsed.error !== null) {
				logger.warn("Session skim output did not parse; parsing every line", { source: filePath, offset });
				return undefined;
			}
			for (const value of parsed.values) {
				const length = skimmedLineLength(value);
				if (length === undefined) {
					logger.warn("Session skim reported no line; parsing every line", { source: filePath, offset });
					return undefined;
				}
				let kept = false;
				if (Array.isArray(value) && loop.entries.length > 0) {
					if (value.length === 2) {
						kept = loop.takeRecord(value[1], length);
					} else if (loop.takeProjected(value as unknown as SkimmedProjection)) {
						projected.push(loop.entries.length - 1, offset, length);
						kept = true;
					}
				}
				if (!kept) {
					const start = window.at(offset, length);
					loop.pushFileLine(window.bytes, start, start + length);
				}
				if (loop.entries.length > 0 && !cooling.active) return undefined;
				offset += length + 1;
				if (offset >= yieldAt) {
					yieldAt = offset + STREAM_READ_BYTES;
					await yieldToEventLoop();
					signal?.throwIfAborted();
				}
			}
			at = end + 1;
		}
		if (offset !== skim.end) {
			logger.warn("Session skim ended off its last line; parsing every line", { source: filePath, offset });
			return undefined;
		}
		if (offset === from) break;
	}
	await forEachFileLine(handle, offset, (bytes, start, end) => loop.pushFileLine(bytes, start, end), signal);
	const entries = loop.entries;
	let reread = 0;
	for (let i = 0; i < projected.length; i += 3) {
		signal?.throwIfAborted();
		const index = projected[i]!;
		if (coldFieldsOf(entries[index]!) !== undefined) continue;
		const lineOffset = projected[i + 1]!;
		const length = projected[i + 2]!;
		const start = window.at(lineOffset, length);
		const parsed = Bun.JSONL.parseChunk(window.bytes, start, start + length);
		const record = parsed.done && parsed.values.length === 1 ? parsed.values[0] : undefined;
		if (!checkSessionEntryShape(record).ok) {
			logger.warn("A session line disagreed with its skim; parsing every line", {
				source: filePath,
				offset: lineOffset,
			});
			return undefined;
		}
		entries[index] = record as FileEntry;
		reread += length;
		if (reread >= STREAM_READ_BYTES) {
			reread = 0;
			await yieldToEventLoop();
			signal?.throwIfAborted();
		}
	}
	return loop;
}

/**
 * The cooling a load of the file open at `handle` runs, or `undefined` when `storage` cannot keep
 * a handle on that object: the path names another object by now, or the backend pins nothing.
 */
async function loadCoolingFor(
	handle: fs.promises.FileHandle,
	filePath: string,
	storage: SessionStorage,
): Promise<LoadCooling | undefined> {
	if (storage.openPinnedReaderSync === undefined) return undefined;
	const identity = fileObjectIdentity(await handle.stat());
	let reader: PinnedSessionReader | undefined;
	try {
		reader = storage.openPinnedReaderSync(filePath);
	} catch {
		return undefined;
	}
	if (reader === undefined) return undefined;
	if (reader.identity !== identity) {
		reader.close();
		return undefined;
	}
	// Resolved now: a cold entry reads back after the process may have changed its directory.
	const blobs = new BlobStore(blobsDirForSessionDir(path.dirname(path.resolve(filePath))));
	return new LoadCooling(reader, line => restoreColdLine(line, blobs));
}

/** Exported for testing — the ≥8MiB streaming path (works on any file size). */
export async function loadEntriesFromFileStream(
	filePath: string,
	options: SessionLoadOptions = {},
	storage: SessionStorage = new FileSessionStorage(),
): Promise<ParsedSessionContent> {
	let handle: fs.promises.FileHandle;
	try {
		handle = await fs.promises.open(filePath, "r");
	} catch (err) {
		if (isEnoent(err)) {
			return {
				entries: [],
				titleSlot: undefined,
				layout: undefined,
				receiptLines: [],
				invalidReceiptEncoding: false,
			};
		}
		throw err;
	}
	let cooling: LoadCooling | undefined;
	try {
		const notices = { ...options, source: options.source ?? filePath };
		cooling = options.coolCompactedHistory ? await loadCoolingFor(handle, filePath, storage) : undefined;
		let loop = cooling === undefined ? undefined : await loadSkimmed(handle, filePath, notices, cooling);
		if (loop === undefined) {
			if (cooling !== undefined) {
				cooling.abandon();
				cooling = await loadCoolingFor(handle, filePath, storage);
			}
			const full = new SessionRecordLoop({ streaming: true, logSource: filePath, notices, cooling });
			await forEachFileLine(handle, 0, (bytes, start, end) => full.pushFileLine(bytes, start, end), options.signal);
			loop = full;
		}
		const entries = foldTitleSlot(loop.finish(), loop.titleSlot);
		const cold = cooling?.finish();
		cooling = undefined;
		options.signal?.throwIfAborted();
		return {
			entries,
			titleSlot: loop.titleSlot,
			layout: loop.layout(),
			cold,
			receiptLines: loop.receiptLines,
			invalidReceiptEncoding: loop.invalidReceiptEncoding,
		};
	} finally {
		cooling?.finish();
		await handle.close();
	}
}

/** Read only the fixed-size head window to detect a physical title slot. */
export async function readTitleSlotFromFile(
	filePath: string,
	storage: SessionStorage = new FileSessionStorage(),
): Promise<SessionTitleSlotEntry | undefined> {
	let head: string;
	try {
		[head] = await storage.readTextSlices(filePath, SESSION_TITLE_SLOT_BYTES, 0);
	} catch (err) {
		if (isEnoent(err)) return undefined;
		throw err;
	}
	const newlineIndex = head.indexOf("\n");
	if (newlineIndex < 0) return undefined;
	return parseTitleSlotLine(head.slice(0, newlineIndex));
}
/** Exported for compaction.test.ts */
export function parseSessionEntries(content: string): FileEntry[] {
	return parseSessionContent(content).entries;
}

/**
 * Where each record of a loaded file sits, for a file laid out the way a publish writes it (see
 * {@link SessionRecordLayout}) that was the same object, the same size, before and after the read.
 * A writer that keeps the bytes before its first changed record can start from this instead of
 * reading the file back.
 */
export interface SessionFileLayout {
	size: number;
	/** The storage's identity for the object read (see {@link SessionStorageStat.identity}). */
	identity: string;
	/** Byte offset of each record line after the header, parallel to `entries.slice(1)`. */
	entryOffsets: number[];
}

export interface LoadedSessionFile {
	entries: FileEntry[];
	/** Receipt lines to validate and publish, in file order. */
	receiptLines: string[];
	invalidReceiptEncoding: boolean;
	layout: SessionFileLayout | undefined;
	/** What a load asked to {@link SessionLoadOptions.coolCompactedHistory} moved to disk. */
	cold?: LoadedColdHistory;
	/**
	 * The file's last byte is not a line feed: a write that never finished cut its last line off,
	 * and a byte appended to the file would continue that line instead of starting one.
	 */
	endsMidLine: boolean;
	/** Byte length observed before loading, or `null` when the path did not exist. */
	sourceSize?: number | null;
}

/** Exported for testing */
export async function loadEntriesFromFile(
	filePath: string,
	storage: SessionStorage = new FileSessionStorage(),
	options: SessionLoadOptions = {},
): Promise<FileEntry[]> {
	return (await loadSessionFile(filePath, storage, options)).entries;
}

/** Load a session file's entries, and where they sit in it when that can be established. */
export async function loadSessionFile(
	filePath: string,
	storage: SessionStorage = new FileSessionStorage(),
	options: SessionLoadOptions = {},
): Promise<LoadedSessionFile> {
	let loaded: ParsedSessionContent;
	let before: SessionStorageStat;
	options.signal?.throwIfAborted();
	try {
		before = storage.statSync(filePath);
		options.signal?.throwIfAborted();
		const context = { ...options, source: options.source ?? filePath };
		if (storage instanceof FileSessionStorage && (options.stream || before.size >= STREAM_LOAD_THRESHOLD_BYTES)) {
			loaded = await loadEntriesFromFileStream(filePath, context, storage);
		} else {
			// Read the first BOM too: if it belongs to a receipt it is not a file prefix to strip.
			const text = await (storage instanceof FileSessionStorage
				? fs.promises.readFile(filePath, { encoding: "utf8", signal: options.signal })
				: storage.readText(filePath));
			loaded = parseSessionContent(text, context);
			// A text read can't distinguish a literal U+FFFD from an invalid byte sequence.
			if (storage instanceof FileSessionStorage && loaded.receiptLines.some(line => line.includes("\ufffd"))) {
				loaded = await loadEntriesFromFileStream(filePath, { ...context, coolCompactedHistory: false }, storage);
			}
		}
	} catch (err) {
		if (isEnoent(err)) {
			return {
				entries: [],
				layout: undefined,
				endsMidLine: false,
				receiptLines: [],
				invalidReceiptEncoding: false,
				sourceSize: null,
			};
		}
		throw err;
	}
	options.signal?.throwIfAborted();
	const { entries } = loaded;

	if (before.size === 0) {
		return {
			entries: [],
			layout: undefined,
			endsMidLine: false,
			receiptLines: [],
			invalidReceiptEncoding: false,
			sourceSize: 0,
		};
	}
	if (entries.length === 0) {
		throw new CorruptSessionFileError(filePath, "the non-empty file has no readable session header");
	}
	const header = entries[0] as SessionHeader;
	if (header.type !== "session" || typeof header.id !== "string") {
		throw new CorruptSessionFileError(filePath, "the first readable record is not a session header");
	}

	const layout = verifiedLayout(storage, filePath, before, loaded.layout);
	// A verified layout ends just past a record's line feed at the file's size, so only a file
	// without one can end inside a line.
	const endsMidLine = layout === undefined && (await endsInsideALine(storage, filePath));
	options.signal?.throwIfAborted();
	return {
		entries,
		layout,
		cold: loaded.cold,
		endsMidLine,
		receiptLines: loaded.receiptLines,
		invalidReceiptEncoding: loaded.invalidReceiptEncoding,
		sourceSize: before.size,
	};
}

/** Whether the last byte of the file at `filePath` is there and is not a line feed. */
async function endsInsideALine(storage: SessionStorage, filePath: string): Promise<boolean> {
	let last: string;
	try {
		[, last] = await storage.readTextSlices(filePath, 0, 1);
	} catch (err) {
		// Gone since the load: an append creates the file again and starts on its first byte.
		if (isEnoent(err)) return false;
		throw err;
	}
	return last.length > 0 && last !== "\n";
}

/**
 * `layout` as a description of the file at `filePath`, when the read covered all of it and nothing
 * replaced or grew the file while it was read. Appends only grow a file and a publish replaces the
 * object, so an unchanged identity and size on both sides of the read rule out both.
 */
function verifiedLayout(
	storage: SessionStorage,
	filePath: string,
	before: SessionStorageStat,
	layout: SessionRecordLayout | undefined,
): SessionFileLayout | undefined {
	if (!layout || before.identity === undefined || layout.end !== before.size) return undefined;
	let after: SessionStorageStat;
	try {
		after = storage.statSync(filePath);
	} catch {
		return undefined;
	}
	if (after.identity !== before.identity || after.size !== before.size) return undefined;
	return { size: before.size, identity: before.identity, entryOffsets: layout.entryOffsets };
}

/**
 * Resolve blob references in loaded entries, restoring both session image blocks and persisted
 * provider image URLs back to the inline data expected by downstream transports. Mutates entries in place.
 */
function hasImageUrl(value: unknown): value is { image_url: string } {
	return typeof value === "object" && value !== null && "image_url" in value && typeof value.image_url === "string";
}

function shouldResolveImagePayload(value: unknown, key: string | undefined): value is { data: string } {
	if (!isImageDataPayload(value) || !isBlobRef(value.data)) return false;
	return (key === "content" && isImageBlock(value)) || key === "images";
}

/** Running count of references the blob store could not answer, threaded through the walk. */
interface LostPayloads {
	count: number;
}

/**
 * One reference the walk found, and the slot it has to be written back into.
 *
 * The traversal is synchronous and the reads are not, so a site names its own
 * container: an object plus a key, or an array plus an index. Nothing else in the
 * transcript is touched, which is what keeps the mutation-in-place contract.
 */
export type TextBlobSiteMode = "budget" | "preview" | "skip";

export type TextBlobSiteClassifier = (path: readonly (string | number)[], root: unknown) => TextBlobSiteMode;

type TextBlobSite =
	| { kind: "text"; owner: Record<string, unknown>; key: string; mode?: "budget" | "preview" }
	| { kind: "text-item"; owner: unknown[]; index: number; mode?: "budget" | "preview" };

type BlobSite =
	| { kind: "image-data"; owner: { data: string } }
	| { kind: "image-url"; owner: { image_url: string } }
	| TextBlobSite;

/**
 * Strings shorter than this are pooled per key, not by text. On a 372.7 MiB session of 107,918
 * entries, pooling every string from 64 characters took the loaded heap from 608.7 MiB to
 * 397.9 MiB; from 256 characters it reached only 474.5 MiB, and from 8 characters it saved 17 MiB
 * more than 64 for 105 ms more of the walk, most of it spent inserting ids and timestamps no other
 * string repeats.
 */
const MIN_POOLED_LENGTH = 64;

/**
 * Distinct short strings one key pools before the load stops pooling that key. A key whose values
 * come from a small set (`role`, `type`, `api`, `provider`, `model`, `stopReason`, a tool name)
 * stays under it for a whole session; a key holding ids or timestamps reaches it within the first
 * entries and costs one lookup per string after that.
 */
export const MAX_SHORT_VALUES_PER_KEY = 256;

/**
 * One copy of each repeated string in the entries one load restores.
 *
 * A session file writes a text once for every place it occurs: a file read twice, an eval cell's
 * code beside the call that ran it, a card's text beside the result's own, each compaction's file
 * list, and the role, api, provider and model of every message. `JSON.parse` gives every occurrence
 * its own string. Strings are immutable, so pointing each occurrence at the first leaves the entries
 * equal and lets the copies be collected. The load empties the pool before it returns:
 * JavaScriptCore kept the first load's pool reachable after that load returned, which held every
 * distinct pooled string of a session the caller had already released.
 *
 * A field a result codec rebuilds is not pooled: the rebuild is the result's content string or a
 * slice of it, and that content is pooled. Pooling the rebuilt fields of a 372.7 MiB session written
 * through every codec left its loaded heap at 393.0 MiB either way.
 */
class StringPool {
	readonly #strings = new Map<string, string>();
	/**
	 * The short strings pooled under each key, or `null` for a key that held more than
	 * {@link MAX_SHORT_VALUES_PER_KEY} distinct ones; `undefined` when the pool keeps short strings
	 * as they are.
	 */
	readonly #shortByKey: Map<string, Map<string, string> | null> | undefined;

	/**
	 * `pooledShort` pools strings shorter than {@link MIN_POOLED_LENGTH}: a load of a whole session
	 * repeats them across entries, and the read-back of one entry does not.
	 */
	constructor(pooledShort: boolean) {
		this.#shortByKey = pooledShort ? new Map() : undefined;
	}

	/**
	 * The earlier pooled string equal to `value`, or undefined when `value` stays where it is: it is
	 * the first of its text, which the pool now holds, or a string the pool does not pool. A string
	 * shorter than {@link MIN_POOLED_LENGTH} is pooled with the strings under the same `key`, and a
	 * string of one character, which the engine holds once already, is not pooled. A caller writes
	 * only a returned string back, so the walk stores nothing for an id, a timestamp or the first
	 * copy of a text.
	 */
	intern(value: string, key?: string): string | undefined {
		if (value.length < MIN_POOLED_LENGTH) {
			const byKey = this.#shortByKey;
			return value.length < 2 || key === undefined || byKey === undefined
				? undefined
				: internShort(byKey, value, key);
		}
		const known = this.#strings.get(value);
		if (known !== undefined) return known;
		this.#strings.set(value, value);
		return undefined;
	}

	/** Drop every pooled string, so a pool the engine keeps reachable holds no text. */
	clear(): void {
		this.#strings.clear();
		this.#shortByKey?.clear();
	}
}

/** {@link StringPool.intern} for a string shorter than {@link MIN_POOLED_LENGTH} under `key`. */
function internShort(byKey: Map<string, Map<string, string> | null>, value: string, key: string): string | undefined {
	let values = byKey.get(key);
	if (values === null) return undefined;
	if (values === undefined) {
		values = new Map();
		byKey.set(key, values);
	}
	const known = values.get(value);
	if (known !== undefined) return known;
	if (values.size >= MAX_SHORT_VALUES_PER_KEY) byKey.set(key, null);
	else values.set(value, value);
	return undefined;
}

/** What the one walk over the loaded entries gathers. */
interface EntryScan {
	sites: BlobSite[];
	strings: StringPool;
	skipImages: boolean;
	skipText?: boolean;
	classifyTextSite?: TextBlobSiteClassifier;
	path?: (string | number)[];
	root?: unknown;
}

function pushTextSite(
	scan: EntryScan,
	site:
		| { kind: "text"; owner: Record<string, unknown>; key: string }
		| { kind: "text-item"; owner: unknown[]; index: number },
	segment: string | number,
): void {
	if (scan.skipText) return;
	if (!scan.classifyTextSite) {
		scan.sites.push(site);
		return;
	}
	const currentPath = scan.path!;
	currentPath.push(segment);
	const mode = scan.classifyTextSite(currentPath, scan.root);
	currentPath.pop();
	if (mode === "skip") return;
	scan.sites.push({ ...site, mode });
}

/**
 * Walk the transcript once, without awaiting anything: record each blob reference, and point every
 * other string at its pooled copy.
 *
 * The walk used to be `async` and mapped every array element and every object key
 * through `Promise.all`, so a session with no externalized payload at all still
 * allocated one closure and one promise per node: 2,000 ordinary tool entries cost
 * ~17ms and ~27MiB of churn to discover that there was nothing to read. A
 * synchronous walk that only records the sites it finds costs neither. Pooling rides the same walk
 * rather than a second pass over every node.
 */
function scanEntryValue(value: unknown, scan: EntryScan, key?: string): void {
	if (shouldResolveImagePayload(value, key)) {
		if (!scan.skipImages) scan.sites.push({ kind: "image-data", owner: value });
		return;
	}

	if (Array.isArray(value)) {
		const currentPath = scan.path;
		for (let index = 0; index < value.length; index++) {
			const item = value[index];
			// A string child is recorded against the parent, because a resolver receives
			// the string by value and cannot rewrite the slot it lives in.
			if (typeof item === "string") {
				if (isTextBlobRef(item)) pushTextSite(scan, { kind: "text-item", owner: value, index }, index);
				else {
					const pooled = scan.strings.intern(item, key);
					if (pooled !== undefined) value[index] = pooled;
				}
			} else if (typeof item === "object" && item !== null) {
				if (currentPath) currentPath.push(index);
				scanEntryValue(item, scan, key);
				if (currentPath) currentPath.pop();
			}
		}
		return;
	}

	if (typeof value !== "object" || value === null) return;

	if (!scan.skipImages && hasImageUrl(value) && isBlobRef(value.image_url)) {
		scan.sites.push({ kind: "image-url", owner: value });
	}

	const target = value as Record<string, unknown>;
	const currentPath = scan.path;
	for (const childKey of Object.keys(target)) {
		const item = target[childKey];
		// Externalized text (large tool results, text blocks) is a plain `blobtext:`
		// string value at an arbitrary key; restore the full content in place.
		if (typeof item === "string") {
			if (isTextBlobRef(item)) pushTextSite(scan, { kind: "text", owner: target, key: childKey }, childKey);
			else {
				const pooled = scan.strings.intern(item, childKey);
				if (pooled !== undefined) target[childKey] = pooled;
			}
		} else if (typeof item === "object" && item !== null) {
			if (currentPath) currentPath.push(childKey);
			scanEntryValue(item, scan, childKey);
			if (currentPath) currentPath.pop();
		}
	}
}

/**
 * {@link scanEntryValue} over a cold entry, a stand-in, or a copy on the way to one: every resident
 * string is pooled, and the fields in `cold` stay on disk. A cold field is restored when its entry
 * reads the line back, through {@link restoreColdLine}. `cold` lists its keys in the target's key
 * order, so one cursor marks each cold key as the walk reaches it.
 */
function scanResidentValues(target: Record<string, unknown>, cold: readonly string[], scan: EntryScan): void {
	let moved = 0;
	const currentPath = scan.path;
	for (const key of Object.keys(target)) {
		if (key === cold[moved]) {
			moved += 1;
			continue;
		}
		const item = target[key];
		if (typeof item === "string") {
			const pooled = scan.strings.intern(item, key);
			if (pooled !== undefined) target[key] = pooled;
			continue;
		}
		if (typeof item !== "object" || item === null) continue;
		const nested = coldFieldsOf(item);
		if (currentPath) currentPath.push(key);
		if (nested === undefined) scanEntryValue(item, scan, key);
		else scanResidentValues(item as Record<string, unknown>, nested, scan);
		if (currentPath) currentPath.pop();
	}
}

/**
 * How many blob reads may be in flight at once.
 *
 * A session-wide `Promise.all` over every reference issued all of them at once: a
 * 200-payload transcript opened 200 files and held 200 decoded buffers alongside
 * the 200 strings they decode into, so the restore peaked at ~120MiB above the
 * transcript it produced. Eight keeps a spinning disk and an NFS mount busy
 * without letting the transient buffers accumulate; the payloads themselves are
 * retained by the transcript either way.
 */
const BLOB_READ_CONCURRENCY = 8;

/** The reference `site` holds, or `undefined` when its slot no longer holds a string. */
function siteReference(site: BlobSite): string | undefined {
	switch (site.kind) {
		case "image-data":
			return site.owner.data;
		case "image-url":
			return site.owner.image_url;
		case "text": {
			const reference = site.owner[site.key];
			return typeof reference === "string" ? reference : undefined;
		}
		case "text-item": {
			const reference = site.owner[site.index];
			return typeof reference === "string" ? reference : undefined;
		}
	}
}

/** Write what `reference` resolved to back into its slot. */
function settleBlobSite(
	site: BlobSite,
	reference: string,
	resolved: string,
	lost: LostPayloads,
	strings: StringPool,
): void {
	// Each resolver returns the reference unchanged when the blob is gone, and it is
	// only called on a value that IS a reference, so an unchanged value is a loss.
	if (resolved === reference) lost.count += 1;
	const value = strings.intern(resolved) ?? resolved;
	switch (site.kind) {
		case "image-data":
			site.owner.data = value;
			return;
		case "image-url":
			site.owner.image_url = value;
			return;
		case "text":
			site.owner[site.key] = value;
			return;
		case "text-item":
			site.owner[site.index] = value;
			return;
	}
}

/**
 * The restore of each distinct reference one load has started, per decoding: a transcript repeats
 * one payload in every turn that resends it (a 5,660-reference session held 267 distinct blobs),
 * and every site of it receives the one string the first read decoded.
 */
interface BlobReads {
	imageData: Map<string, Promise<string>>;
	imageUrl: Map<string, Promise<string>>;
	text: Map<string, Promise<ResolvedTextBlob>>;
}

function validateByteBudget(name: string, value: number): number {
	if (!Number.isSafeInteger(value) || value < 0) {
		throw new RangeError(`${name} must be a non-negative safe integer, got ${value}`);
	}
	return value;
}

function readImageBlobSite(
	site: Extract<BlobSite, { kind: "image-data" | "image-url" }>,
	reference: string,
	blobStore: BlobStore,
	reads: BlobReads,
	signal?: AbortSignal,
): Promise<string> {
	const started = site.kind === "image-data" ? reads.imageData : reads.imageUrl;
	let read = started.get(reference);
	if (read === undefined) {
		read =
			site.kind === "image-data"
				? resolveImageData(blobStore, reference, { signal })
				: resolveImageDataUrl(blobStore, reference, { signal });
		started.set(reference, read);
	}
	return read;
}

function readTextBlobSite(
	reference: string,
	blobStore: BlobStore,
	reads: BlobReads,
	signal?: AbortSignal,
	maxTextBytes?: number,
): Promise<ResolvedTextBlob> {
	let read = reads.text.get(reference);
	if (read === undefined) {
		read = resolveTextBlobRefWithMeta(blobStore, reference, { signal, maxBytes: maxTextBytes });
		reads.text.set(reference, read);
	}
	return read;
}

async function resolveBlobSite(
	site: BlobSite,
	blobStore: BlobStore,
	lost: LostPayloads,
	strings: StringPool,
	reads: BlobReads,
	options?: BlobResolutionOptions,
): Promise<void> {
	const reference = siteReference(site);
	if (reference === undefined) return;
	const signal = options?.signal;
	if (site.kind === "image-data" || site.kind === "image-url") {
		const resolved = await readImageBlobSite(site, reference, blobStore, reads, signal);
		signal?.throwIfAborted();
		settleBlobSite(site, reference, resolved, lost, strings);
		return;
	}
	const resolved = await readTextBlobSite(reference, blobStore, reads, signal, options?.maxTextBytes);
	signal?.throwIfAborted();
	if (resolved.truncated) {
		options?.onTextTruncated?.({
			reference,
			readBytes: Buffer.byteLength(resolved.text, "utf8"),
			totalBytes: resolved.totalBytes,
		});
	}
	settleBlobSite(site, reference, resolved.text, lost, strings);
}

function resolveBlobSiteSync(site: BlobSite, blobStore: BlobStore, lost: LostPayloads, strings: StringPool): void {
	const reference = siteReference(site);
	if (reference === undefined) return;
	const resolved =
		site.kind === "image-data"
			? resolveImageDataSync(blobStore, reference)
			: site.kind === "image-url"
				? resolveImageDataUrlSync(blobStore, reference)
				: resolveTextBlobRefSync(blobStore, reference);
	settleBlobSite(site, reference, resolved, lost, strings);
}

async function resolveSitesConcurrent(
	sites: readonly BlobSite[],
	blobStore: BlobStore,
	lost: LostPayloads,
	strings: StringPool,
	reads: BlobReads,
	options?: BlobResolutionOptions,
): Promise<void> {
	if (sites.length === 0) return;
	let next = 0;
	const workers = Math.min(BLOB_READ_CONCURRENCY, sites.length);
	await Promise.all(
		Array.from({ length: workers }, async () => {
			for (let index = next++; index < sites.length; index = next++) {
				options?.signal?.throwIfAborted();
				const site = sites[index];
				if (site) await resolveBlobSite(site, blobStore, lost, strings, reads, options);
			}
		}),
	);
}

const DEFAULT_PREVIEW_TEXT_BYTES = 4096;

async function resolveTextSitesWithTotalBudget(
	textSites: readonly BlobSite[],
	blobStore: BlobStore,
	lost: LostPayloads,
	strings: StringPool,
	maxTotalTextBytes: number,
	options: BlobResolutionOptions | undefined,
	cachedText: Map<string, ResolvedTextBlob>,
): Promise<void> {
	const signal = options?.signal;
	const maxTextBytes = options?.maxTextBytes;
	const onTextTruncated = options?.onTextTruncated;
	let remaining = maxTotalTextBytes;
	for (const site of textSites) {
		signal?.throwIfAborted();
		const reference = siteReference(site);
		if (reference === undefined) continue;
		const siteCap = maxTextBytes !== undefined ? Math.min(maxTextBytes, remaining) : remaining;
		const cached = cachedText.get(reference);
		if (cached !== undefined) {
			if (cached.text === reference) {
				settleBlobSite(site, reference, reference, lost, strings);
				continue;
			}
			const cachedBytes = Buffer.byteLength(cached.text, "utf8");
			if (cachedBytes <= siteCap) {
				remaining = Math.max(0, remaining - cachedBytes);
				if (cached.truncated) {
					onTextTruncated?.({ reference, readBytes: cachedBytes, totalBytes: cached.totalBytes });
				}
				settleBlobSite(site, reference, cached.text, lost, strings);
			} else {
				const sliced =
					siteCap === 0
						? ""
						: trimIncompleteUtf8Tail(Buffer.from(cached.text, "utf8").subarray(0, siteCap)).toString("utf8");
				const readBytes = Buffer.byteLength(sliced, "utf8");
				remaining = Math.max(0, remaining - readBytes);
				onTextTruncated?.({ reference, readBytes, totalBytes: cached.totalBytes ?? cachedBytes });
				settleBlobSite(site, reference, sliced, lost, strings);
			}
			continue;
		}
		if (siteCap === 0) {
			// Only omit well-formed blobtext refs; malformed refs stay untouched for confinement.
			if (parseTextBlobRef(reference) !== null) {
				onTextTruncated?.({ reference, readBytes: 0 });
				settleBlobSite(site, reference, "", lost, strings);
			} else {
				settleBlobSite(site, reference, reference, lost, strings);
			}
			continue;
		}
		const resolved = await resolveTextBlobRefWithMeta(blobStore, reference, { signal, maxBytes: siteCap });
		signal?.throwIfAborted();
		cachedText.set(reference, resolved);
		if (resolved.text === reference) {
			settleBlobSite(site, reference, reference, lost, strings);
			continue;
		}
		const readBytes = Buffer.byteLength(resolved.text, "utf8");
		remaining = Math.max(0, remaining - readBytes);
		if (resolved.truncated) {
			onTextTruncated?.({ reference, readBytes, totalBytes: resolved.totalBytes });
		}
		settleBlobSite(site, reference, resolved.text, lost, strings);
	}
}

async function resolvePreviewTextSites(
	previewSites: readonly BlobSite[],
	blobStore: BlobStore,
	lost: LostPayloads,
	strings: StringPool,
	options: BlobResolutionOptions | undefined,
	budgetCache: ReadonlyMap<string, ResolvedTextBlob>,
	concurrentBudgetReads: ReadonlyMap<string, Promise<ResolvedTextBlob>>,
): Promise<void> {
	if (previewSites.length === 0) return;
	const signal = options?.signal;
	const perSiteCap = options?.maxPreviewTextBytes ?? DEFAULT_PREVIEW_TEXT_BYTES;
	let remaining = options?.maxTotalPreviewTextBytes;
	const previewCache = new Map<string, ResolvedTextBlob>();
	for (const site of previewSites) {
		signal?.throwIfAborted();
		const reference = siteReference(site);
		if (reference === undefined) continue;
		const siteCap = remaining !== undefined ? Math.min(perSiteCap, remaining) : perSiteCap;
		let cached = budgetCache.get(reference);
		if (cached === undefined) {
			const concurrentRead = concurrentBudgetReads.get(reference);
			if (concurrentRead !== undefined) {
				cached = await concurrentRead;
				signal?.throwIfAborted();
			}
		}
		if (cached !== undefined && cached.text !== reference) {
			const cachedBytes = Buffer.byteLength(cached.text, "utf8");
			if (cached.truncated && cachedBytes < siteCap) {
				cached = undefined;
			}
		}
		if (cached === undefined) {
			cached = previewCache.get(reference);
		}
		if (cached !== undefined) {
			if (cached.text === reference) {
				settleBlobSite(site, reference, reference, lost, strings);
				continue;
			}
			const cachedBytes = Buffer.byteLength(cached.text, "utf8");
			if (cachedBytes <= siteCap) {
				if (remaining !== undefined) remaining = Math.max(0, remaining - cachedBytes);
				settleBlobSite(site, reference, cached.text, lost, strings);
			} else {
				const sliced =
					siteCap === 0
						? ""
						: trimIncompleteUtf8Tail(Buffer.from(cached.text, "utf8").subarray(0, siteCap)).toString("utf8");
				const readBytes = Buffer.byteLength(sliced, "utf8");
				if (remaining !== undefined) remaining = Math.max(0, remaining - readBytes);
				settleBlobSite(site, reference, sliced, lost, strings);
			}
			continue;
		}
		if (siteCap === 0) {
			// Only omit well-formed blobtext refs; malformed refs stay untouched for confinement.
			if (parseTextBlobRef(reference) !== null) {
				settleBlobSite(site, reference, "", lost, strings);
			} else {
				settleBlobSite(site, reference, reference, lost, strings);
			}
			continue;
		}
		const resolved = await resolveTextBlobRefWithMeta(blobStore, reference, { signal, maxBytes: siteCap });
		signal?.throwIfAborted();
		previewCache.set(reference, resolved);
		if (resolved.text === reference) {
			settleBlobSite(site, reference, reference, lost, strings);
			continue;
		}
		const readBytes = Buffer.byteLength(resolved.text, "utf8");
		if (remaining !== undefined) remaining = Math.max(0, remaining - readBytes);
		settleBlobSite(site, reference, resolved.text, lost, strings);
	}
}

async function resolveBlobSites(
	scan: EntryScan,
	blobStore: BlobStore,
	lost: LostPayloads,
	options?: BlobResolutionOptions,
): Promise<void> {
	const { sites, strings } = scan;
	if (sites.length === 0) return;
	const reads: BlobReads = { imageData: new Map(), imageUrl: new Map(), text: new Map() };
	const hasPreviewSites = sites.some(
		site => (site.kind === "text" || site.kind === "text-item") && site.mode === "preview",
	);
	if (options?.maxTotalTextBytes === undefined && !hasPreviewSites) {
		await resolveSitesConcurrent(sites, blobStore, lost, strings, reads, options);
		return;
	}
	const imageSites: BlobSite[] = [];
	const budgetTextSites: BlobSite[] = [];
	const previewTextSites: BlobSite[] = [];
	for (const site of sites) {
		if (site.kind === "image-data" || site.kind === "image-url") {
			imageSites.push(site);
		} else if (site.mode === "preview") {
			previewTextSites.push(site);
		} else {
			budgetTextSites.push(site);
		}
	}
	await resolveSitesConcurrent(imageSites, blobStore, lost, strings, reads, options);
	const budgetCache = new Map<string, ResolvedTextBlob>();
	if (options?.maxTotalTextBytes !== undefined) {
		await resolveTextSitesWithTotalBudget(
			budgetTextSites,
			blobStore,
			lost,
			strings,
			options.maxTotalTextBytes,
			options,
			budgetCache,
		);
	} else {
		await resolveSitesConcurrent(budgetTextSites, blobStore, lost, strings, reads, options);
	}
	await resolvePreviewTextSites(previewTextSites, blobStore, lost, strings, options, budgetCache, reads.text);
}

/**
 * Tell the operator that a payload the transcript points at is not in the blob store.
 *
 * The load keeps the reference, which is what makes the loss recoverable: restoring the
 * blobs directory restores the content. Until then the payload is not in the
 * conversation, and a `logger.warn` says that to a file nobody has open. The request
 * itself carries a sentence in place of the reference (`replaceLostBlobPayloads`), so
 * this notice is the operator's copy of the same fact.
 */
function emitLostPayloadNotice(options: BlobResolutionOptions, lost: number): void {
	if (!options.operatorNotices || lost === 0) return;
	options.operatorNotices.warn(
		"session",
		`${lost} stored payload${lost === 1 ? "" : "s"} of ${
			options.source ?? "this session"
		} ${lost === 1 ? "is" : "are"} missing from the blob store, so ${
			lost === 1 ? "that text or image is" : "those texts or images are"
		} not part of this conversation until the blob store is restored.`,
	);
}

export interface TextBlobTruncation {
	reference: string;
	readBytes: number;
	totalBytes?: number;
}

/** Where a load reports a payload the blob store could not answer. */
export interface BlobResolutionOptions {
	source?: string;
	operatorNotices?: OperatorNotices;
	/** Caller's abort signal. */
	signal?: AbortSignal;
	/** Optional upper bound on bytes read per externalized text blob. */
	maxTextBytes?: number;
	/**
	 * Optional cumulative upper bound on UTF-8 bytes restored across all `"budget"` externalized text
	 * blobs in this call. When set, budget text sites resolve sequentially in traversal order against
	 * the shared budget so aggregate memory and I/O stay bounded.
	 */
	maxTotalTextBytes?: number;
	/**
	 * Optional classifier assigning each externalized text blob site to `"budget"` (uses the main
	 * budget and reports truncation), `"preview"` (uses the separate preview cap without reporting
	 * truncation), or `"skip"` (leaves the reference untouched without disk I/O).
	 */
	classifyTextSite?: TextBlobSiteClassifier;
	/** Optional upper bound on UTF-8 bytes read per `"preview"` externalized text blob. */
	maxPreviewTextBytes?: number;
	/** Optional cumulative upper bound on UTF-8 bytes restored across all `"preview"` text blobs. */
	maxTotalPreviewTextBytes?: number;
	/** Skip restoring externalized image payloads (`image-data` and `image-url`). */
	skipImages?: boolean;
	/** Notified whenever a `"budget"` externalized text blob is clipped or omitted due to a byte budget. */
	onTextTruncated?: (info: TextBlobTruncation) => void;
}

interface InternalBlobResolutionOptions extends BlobResolutionOptions {
	/** Internal: resolve only image blobs without scanning or mutating text blob sites. */
	skipText?: boolean;
}

function validateResolutionBudgets(options?: BlobResolutionOptions): void {
	if (options?.maxTextBytes !== undefined) validateByteBudget("maxTextBytes", options.maxTextBytes);
	if (options?.maxTotalTextBytes !== undefined) validateByteBudget("maxTotalTextBytes", options.maxTotalTextBytes);
	if (options?.maxPreviewTextBytes !== undefined) {
		validateByteBudget("maxPreviewTextBytes", options.maxPreviewTextBytes);
	}
	if (options?.maxTotalPreviewTextBytes !== undefined) {
		validateByteBudget("maxTotalPreviewTextBytes", options.maxTotalPreviewTextBytes);
	}
}

async function resolveBlobRefsInternal(
	entries: FileEntry[],
	blobStore: BlobStore,
	options?: InternalBlobResolutionOptions,
): Promise<number> {
	validateResolutionBudgets(options);
	const lost: LostPayloads = { count: 0 };
	const classifyTextSite = options?.classifyTextSite;
	const scan: EntryScan = {
		sites: [],
		strings: new StringPool(true),
		skipImages: options?.skipImages === true,
		skipText: options?.skipText === true,
		classifyTextSite,
		path: classifyTextSite ? [] : undefined,
	};
	const slice = new TimeSlice();
	let hasCold = false;
	options?.signal?.throwIfAborted();
	try {
		for (const entry of entries) {
			options?.signal?.throwIfAborted();
			if (slice.due) await slice.yield();
			options?.signal?.throwIfAborted();
			if (entry.type === "session") continue;
			if (scan.path) {
				scan.path.length = 0;
				scan.root = entry;
			}
			const cold = coldFieldsOf(entry);
			if (cold === undefined) {
				scanEntryValue(entry, scan);
			} else {
				hasCold = true;
				scanResidentValues(entry as unknown as Record<string, unknown>, cold, scan);
			}
		}
		await resolveBlobSites(scan, blobStore, lost, options);
	} finally {
		// Each site holds the object its payload restores into, so a scan the engine keeps reachable
		// past the load would hold every restored text of a session the caller has released.
		scan.sites.length = 0;
		scan.strings.clear();
		scan.root = undefined;
	}
	options?.signal?.throwIfAborted();
	if (!options?.skipText) {
		restoreToolResultEntries(hasCold ? entries.filter(entry => coldFieldsOf(entry) === undefined) : entries);
	}
	if (lost.count > 0) {
		logger.warn("Session payloads missing from the blob store", { source: options?.source, lost: lost.count });
		if (options) emitLostPayloadNotice(options, lost.count);
	}
	return lost.count;
}

/**
 * Restore what persistence moved out of each entry: every externalized payload the blob store still
 * holds, then every tool-result field a codec dropped, which a codec rebuilds from that restored
 * content. Every parsed or blob-restored string of 64 characters or more ends up sharing one copy
 * with each equal string in `entries`, and so does every shorter parsed string of two characters or
 * more under a key holding at most 256 distinct ones. Reports the payloads the blob store does not
 * hold and returns how many references stayed references.
 *
 * A field of a cold entry (see {@link coldFieldsOf}) is left on disk: its payloads are restored
 * when the entry reads its line back, and a missing one is logged then.
 *
 * Two phases for the blobs: collect every reference in the session, in slices that let input and
 * rendering run between them (see {@link TimeSlice}), then read them through one bounded pool. The
 * cap is session-wide rather than per-entry, so a transcript of a thousand entries each holding one
 * payload reads eight files at a time and not a thousand. Each distinct reference is read once per
 * decoding (see {@link BlobReads}), and every site of it receives that one string.
 */
export async function resolveBlobRefsInEntries(
	entries: FileEntry[],
	blobStore: BlobStore,
	options?: BlobResolutionOptions,
): Promise<number> {
	return resolveBlobRefsInternal(entries, blobStore, options);
}

/**
 * Restore one entry read back from its session line without awaiting: the externalized payloads
 * and codec-dropped fields {@link resolveBlobRefsInEntries} restores on load. Returns how many
 * references the blob store could not answer; the blob store logs each missing blob the first time
 * the process finds it missing.
 */
export function restoreEntryPayloadsSync(entry: FileEntry, blobStore: BlobStore): number {
	const lost: LostPayloads = { count: 0 };
	const scan: EntryScan = { sites: [], strings: new StringPool(false), skipImages: false };
	scanEntryValue(entry, scan);
	for (const site of scan.sites) resolveBlobSiteSync(site, blobStore, lost, scan.strings);
	restoreToolResultEntries([entry]);
	return lost.count;
}

/**
 * Parse a session line and restore what persistence moved out of it, as a load does. The range a
 * cold entry reads may run to the next entry's line, so it may hold a blank line after its own.
 */
export function restoreColdLine(line: string, blobs: BlobStore): SessionEntry {
	const end = line.indexOf("\n");
	const entry = JSON.parse(end === -1 ? line : line.slice(0, end)) as SessionEntry;
	restoreEntryPayloadsSync(entry, blobs);
	if (entry.type === "message" && entry.message.role === "assistant") {
		entry.message = sanitizeRehydratedOpenAIResponsesAssistantMessage(entry.message);
	}
	return entry;
}

export interface PrepareHistoryMessageOptions {
	/** Optional upper bound on bytes read per externalized text blob. */
	maxTextBytes?: number;
	/** Optional cumulative upper bound on UTF-8 bytes restored across `"budget"` text blobs in this message. */
	maxTotalTextBytes?: number;
	/** Optional classifier separating `"budget"`, `"preview"`, and `"skip"` text sites on this message. */
	classifyTextSite?: TextBlobSiteClassifier;
	/** Optional upper bound on UTF-8 bytes read per `"preview"` text blob site. */
	maxPreviewTextBytes?: number;
	/** Optional cumulative upper bound on UTF-8 bytes restored across `"preview"` text blob sites. */
	maxTotalPreviewTextBytes?: number;
	/** Skip restoring externalized image payloads. */
	skipImages?: boolean;
}

export interface PrepareHistoryMessageResult {
	/** True when any `"budget"` externalized text blob in this message was clipped or omitted by a byte cap. */
	truncated: boolean;
}

export type ReadOnlySessionHistory = {
	messages: AgentMessage[];
	prepareMessage: (message: AgentMessage, opts?: PrepareHistoryMessageOptions) => Promise<PrepareHistoryMessageResult>;
};

interface SavedTextBlobSite {
	site: TextBlobSite;
	reference: string;
}

interface NormalizedPrepareTextOptions {
	maxTextBytes: number | undefined;
	maxTotalTextBytes: number | undefined;
	classifyTextSite: TextBlobSiteClassifier | undefined;
	maxPreviewTextBytes: number | undefined;
	maxTotalPreviewTextBytes: number | undefined;
}

interface PreparedMessageState {
	originalTextSites: SavedTextBlobSite[] | undefined;
	imagesRestored: boolean;
	fullTextRestored: boolean;
	lastTextOptions: NormalizedPrepareTextOptions | undefined;
	lastResult: PrepareHistoryMessageResult;
}

function collectOriginalTextSites(value: unknown, out: SavedTextBlobSite[], seen: Set<object>, key?: string): void {
	if (typeof value !== "object" || value === null) return;
	if (shouldResolveImagePayload(value, key)) return;
	if (seen.has(value)) return;
	seen.add(value);
	if (Array.isArray(value)) {
		for (let index = 0; index < value.length; index++) {
			const item = value[index];
			if (typeof item === "string") {
				if (isTextBlobRef(item)) out.push({ site: { kind: "text-item", owner: value, index }, reference: item });
			} else if (typeof item === "object" && item !== null) {
				collectOriginalTextSites(item, out, seen, key);
			}
		}
		return;
	}
	const target = value as Record<string, unknown>;
	for (const childKey of Object.keys(target)) {
		const item = target[childKey];
		if (typeof item === "string") {
			if (isTextBlobRef(item)) out.push({ site: { kind: "text", owner: target, key: childKey }, reference: item });
		} else if (typeof item === "object" && item !== null) {
			collectOriginalTextSites(item, out, seen, childKey);
		}
	}
}

function readTextBlobSiteSlot(site: TextBlobSite): unknown {
	return site.kind === "text" ? site.owner[site.key] : site.owner[site.index];
}

function writeTextBlobSiteSlot(site: TextBlobSite, value: unknown): void {
	if (site.kind === "text") site.owner[site.key] = value;
	else site.owner[site.index] = value;
}

function samePrepareTextOptions(a: NormalizedPrepareTextOptions | undefined, b: NormalizedPrepareTextOptions): boolean {
	return (
		a !== undefined &&
		a.maxTextBytes === b.maxTextBytes &&
		a.maxTotalTextBytes === b.maxTotalTextBytes &&
		a.classifyTextSite === b.classifyTextSite &&
		a.maxPreviewTextBytes === b.maxPreviewTextBytes &&
		a.maxTotalPreviewTextBytes === b.maxTotalPreviewTextBytes
	);
}

/**
 * Read-only message view of a session file: load entries, migrate to the
 * current version, resolve blob refs, and build the context along the
 * persisted leaf path (last entry). Does NOT create a writer or take the
 * session lock — safe to call against a file another session is writing.
 */
export async function loadSessionHistoryReadOnly(
	filePath: string,
	signal?: AbortSignal,
	options: { deferPayloads?: boolean; stream?: boolean; skipImages?: boolean } = {},
): Promise<ReadOnlySessionHistory> {
	signal?.throwIfAborted();
	const entries = await loadEntriesFromFile(filePath, undefined, {
		signal,
		stream: options.stream ?? options.deferPayloads,
	});
	signal?.throwIfAborted();
	const blobs = new BlobStore(blobsDirForSessionDir(path.dirname(filePath)));
	if (!options.deferPayloads) {
		await resolveBlobRefsInEntries(entries, blobs, { signal, skipImages: options.skipImages });
	}
	signal?.throwIfAborted();
	await migrateToCurrentVersion(entries);
	signal?.throwIfAborted();
	const sessionEntries = entries.filter((e): e is SessionEntry => e.type !== "session");
	const context = buildSessionContext(sessionEntries);
	const prepared = new WeakMap<AgentMessage, PreparedMessageState>();
	if (!options.deferPayloads) {
		const imagesRestored = options.skipImages !== true;
		for (const message of context.messages) {
			prepared.set(message, {
				originalTextSites: undefined,
				imagesRestored,
				fullTextRestored: true,
				lastTextOptions: undefined,
				lastResult: { truncated: false },
			});
		}
	}
	const prepareMessage = async (
		message: AgentMessage,
		prepareOpts?: PrepareHistoryMessageOptions,
	): Promise<PrepareHistoryMessageResult> => {
		signal?.throwIfAborted();
		validateResolutionBudgets(prepareOpts);
		const effectiveSkipImages = (prepareOpts?.skipImages ?? options.skipImages) === true;
		const textOptions: NormalizedPrepareTextOptions = {
			maxTextBytes: prepareOpts?.maxTextBytes,
			maxTotalTextBytes: prepareOpts?.maxTotalTextBytes,
			classifyTextSite: prepareOpts?.classifyTextSite,
			maxPreviewTextBytes: prepareOpts?.maxPreviewTextBytes,
			maxTotalPreviewTextBytes: prepareOpts?.maxTotalPreviewTextBytes,
		};
		const isUnboundedText =
			textOptions.maxTextBytes === undefined &&
			textOptions.maxTotalTextBytes === undefined &&
			textOptions.classifyTextSite === undefined;

		const prior = prepared.get(message);
		if (prior) {
			const needImages = !effectiveSkipImages && !prior.imagesRestored;
			const canReResolveText = prior.originalTextSites !== undefined;
			const textAlreadyMatches =
				(prior.fullTextRestored && isUnboundedText) || samePrepareTextOptions(prior.lastTextOptions, textOptions);
			const needText = canReResolveText && !textAlreadyMatches;
			if (!needImages && !needText) return prior.lastResult;
			if (!needText) {
				await resolveBlobRefsInternal(
					[{ type: "message", id: "history-view", parentId: null, timestamp: "", message }],
					blobs,
					{ signal, skipImages: false, skipText: true },
				);
				prior.imagesRestored = true;
				return prior.lastResult;
			}
			const savedSites = prior.originalTextSites!;
			const previousValues = savedSites.map(({ site }) => readTextBlobSiteSlot(site));
			for (const { site, reference } of savedSites) writeTextBlobSiteSlot(site, reference);
			let truncated = false;
			const callerClassify = textOptions.classifyTextSite;
			const entryClassify: TextBlobSiteClassifier | undefined = callerClassify
				? entryPath => (entryPath[0] === "message" ? callerClassify(entryPath.slice(1), message) : "budget")
				: undefined;
			try {
				await resolveBlobRefsInternal(
					[{ type: "message", id: "history-view", parentId: null, timestamp: "", message }],
					blobs,
					{
						signal,
						maxTextBytes: textOptions.maxTextBytes,
						maxTotalTextBytes: textOptions.maxTotalTextBytes,
						classifyTextSite: entryClassify,
						maxPreviewTextBytes: textOptions.maxPreviewTextBytes,
						maxTotalPreviewTextBytes: textOptions.maxTotalPreviewTextBytes,
						skipImages: effectiveSkipImages || prior.imagesRestored,
						onTextTruncated: () => {
							truncated = true;
						},
					},
				);
			} catch (err) {
				for (let index = 0; index < savedSites.length; index++) {
					writeTextBlobSiteSlot(savedSites[index]!.site, previousValues[index]);
				}
				throw err;
			}
			const result: PrepareHistoryMessageResult = { truncated };
			prior.imagesRestored = prior.imagesRestored || !effectiveSkipImages;
			prior.fullTextRestored = isUnboundedText;
			prior.lastTextOptions = textOptions;
			prior.lastResult = result;
			return result;
		}

		const originalTextSites: SavedTextBlobSite[] = [];
		collectOriginalTextSites(message, originalTextSites, new Set());
		let truncated = false;
		const callerClassify = textOptions.classifyTextSite;
		const entryClassify: TextBlobSiteClassifier | undefined = callerClassify
			? entryPath => (entryPath[0] === "message" ? callerClassify(entryPath.slice(1), message) : "budget")
			: undefined;
		try {
			// Restoration reads only the payload, not event identity. This transient
			// message view is never persisted and also covers generated summary messages.
			await resolveBlobRefsInternal(
				[{ type: "message", id: "history-view", parentId: null, timestamp: "", message }],
				blobs,
				{
					signal,
					maxTextBytes: textOptions.maxTextBytes,
					maxTotalTextBytes: textOptions.maxTotalTextBytes,
					classifyTextSite: entryClassify,
					maxPreviewTextBytes: textOptions.maxPreviewTextBytes,
					maxTotalPreviewTextBytes: textOptions.maxTotalPreviewTextBytes,
					skipImages: effectiveSkipImages,
					onTextTruncated: () => {
						truncated = true;
					},
				},
			);
		} catch (err) {
			for (const { site, reference } of originalTextSites) writeTextBlobSiteSlot(site, reference);
			throw err;
		}
		const result: PrepareHistoryMessageResult = { truncated };
		prepared.set(message, {
			originalTextSites,
			imagesRestored: !effectiveSkipImages,
			fullTextRestored: isUnboundedText,
			lastTextOptions: textOptions,
			lastResult: result,
		});
		return result;
	};
	signal?.throwIfAborted();
	return { messages: context.messages, prepareMessage };
}
