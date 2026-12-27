import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, type Hash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fsyncDirEntrySync, retryWindowsRename } from "@veyyon/utils/atomic-write";
import { reportFault } from "@veyyon/utils/fault-sink";
import {
	acquireFileLockSync,
	DEFAULT_FILE_LOCK_QUEUE_WAIT_MS,
	FileLockQueueTimeoutError,
	waitForFileLockQueueTurn,
	withFileLock,
	withFileLockSync,
} from "@veyyon/utils/file-lock";
import { hasFsCode, isEnoent } from "@veyyon/utils/fs-error";
import { type PathState, pathStateSync } from "@veyyon/utils/fs-optional";
// Owners, not the `@veyyon/utils` barrel: 5 modules against 74.
import * as logger from "@veyyon/utils/logger";
import { peekFileEnds } from "@veyyon/utils/peek-file";
import {
	isSessionFileName,
	SESSION_BACKUP_EXTENSION,
	sessionBackupName,
	sessionBackupPrimaryName,
	sessionFileStem,
} from "@veyyon/utils/session-file";
import { Snowflake } from "@veyyon/utils/snowflake";
import { escapeTerminalText } from "@veyyon/utils/terminal-safe";
import { toError } from "@veyyon/utils/type-guards";
import {
	isArtifactSequenceMetadataEntry,
	mergeArtifactStoreMetadata,
	type RemovedArtifactStoreSequenceSnapshot,
	removeArtifactStoreSequenceMetadata,
	restoreArtifactStoreSequenceMetadata,
} from "./artifacts";
import { SESSION_TITLE_SLOT_ENTRY_TYPE } from "./session-entries";
import { hasInvalidLaunchGrantEncoding, isSubagentLaunchGrantRecord } from "./session-launch-grants";
import { overlayTitleSlotContent, type SessionTitleUpdate, serializeTitleSlot } from "./session-title-slot";
import { windowsWriteThroughRenameSync } from "./windows-write-through-rename";

const utf8Decoder = new TextDecoder("utf-8");

const journalLockStorage = new AsyncLocalStorage<Set<string>>();
interface JournalQueue {
	tail: Promise<void>;
	progress: PromiseWithResolvers<void>;
}
const inProcessJournalQueues = new Map<string, JournalQueue>();
const syncJournalLockDepths = new Map<string, number>();
interface JournalAppendBatch {
	canonical: string;
	end(): void;
}

// Do not carry one implicit lock into acquisition of another path. Different
// processes can append to two journals in opposite orders.
let appendBatch: JournalAppendBatch | undefined;

/** Keep immediate append visibility without publishing a lock owner for every entry in a burst. */
function appendInJournalBatch(canonical: string, write: () => void): void {
	const held = journalLockStorage.getStore();
	if (held?.has(canonical) || syncJournalLockDepths.has(canonical)) {
		write();
		return;
	}
	if (held?.size || syncJournalLockDepths.size) {
		withJournalLockSync(canonical, write);
		return;
	}
	if (appendBatch?.canonical !== canonical) {
		appendBatch?.end();
		const release = acquireFileLockSync(canonical);
		const batch: JournalAppendBatch = {
			canonical,
			end() {
				if (appendBatch !== batch) return;
				appendBatch = undefined;
				release();
			},
		};
		appendBatch = batch;
		queueMicrotask(batch.end);
	}
	const batch = appendBatch;
	try {
		write();
	} catch (error) {
		batch.end();
		throw error;
	}
}

/** @internal Test-only handle for verifying async journal queue cleanup. */
export const __journalLockInternalsForTesting = {
	queueSize: (): number => inProcessJournalQueues.size,
};

export async function withJournalLock<T>(filePath: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
	signal?.throwIfAborted();
	const canonical = path.resolve(filePath);
	const held = journalLockStorage.getStore();
	if (held?.has(canonical)) {
		return await fn();
	}
	const existing = inProcessJournalQueues.get(canonical);
	const priorQueue = existing?.tail;
	const { promise: gate, resolve: releaseQueue } = Promise.withResolvers<void>();
	const queued = priorQueue ? priorQueue.then(() => gate) : gate;
	const queue = existing ?? { tail: queued, progress: Promise.withResolvers<void>() };
	queue.tail = queued;
	if (!existing) inProcessJournalQueues.set(canonical, queue);
	let acquired = false;
	try {
		const budget = DEFAULT_FILE_LOCK_QUEUE_WAIT_MS;
		acquired = await (!priorQueue || waitForFileLockQueueTurn(queue, priorQueue, budget, signal));
		if (!acquired) {
			throw new FileLockQueueTimeoutError(
				`Failed to acquire lock for ${escapeTerminalText(canonical)}: in-process journal queue made no progress for ${budget}ms`,
			);
		}
		const nextHeld = new Set(held);
		nextHeld.add(canonical);
		appendBatch?.end();
		await fsp.mkdir(path.dirname(canonical), { recursive: true });
		return await withFileLock(
			canonical,
			async () => {
				signal?.throwIfAborted();
				return await journalLockStorage.run(nextHeld, fn);
			},
			{ signal },
		);
	} finally {
		releaseQueue();
		if (!acquired) {
			// A timed-out turn does not advance or remove the queue before its predecessor finishes.
			void queued.then(() => {
				if (queue.tail === queued) inProcessJournalQueues.delete(canonical);
			});
		} else if (queue.tail === queued) {
			inProcessJournalQueues.delete(canonical);
		} else {
			const progressed = queue.progress;
			queue.progress = Promise.withResolvers<void>();
			progressed.resolve();
		}
	}
}

async function withJournalLocks<T>(filePaths: readonly string[], fn: () => Promise<T>): Promise<T> {
	const canonicalPaths = [...new Set(filePaths.map(filePath => path.resolve(filePath)))].sort();
	const acquireNext = async (index: number): Promise<T> => {
		if (index >= canonicalPaths.length) {
			return await fn();
		}
		return await withJournalLock(canonicalPaths[index]!, () => acquireNext(index + 1));
	};
	return await acquireNext(0);
}

/** A synchronous caller cannot wait for an asynchronous holder in this process. */
export class JournalLockBusyError extends Error {
	constructor(canonical: string) {
		super(`Journal lock for ${canonical} is held asynchronously in this process`);
	}
}

export function withJournalLockSync<T>(filePath: string, fn: () => T): T {
	const canonical = path.resolve(filePath);
	const held = journalLockStorage.getStore();
	if (held?.has(canonical)) {
		return fn();
	}
	if (inProcessJournalQueues.has(canonical)) {
		throw new JournalLockBusyError(canonical);
	}
	appendBatch?.end();
	const currentDepth = syncJournalLockDepths.get(canonical) ?? 0;
	if (currentDepth > 0) {
		syncJournalLockDepths.set(canonical, currentDepth + 1);
		try {
			return fn();
		} finally {
			if (currentDepth === 0) {
				syncJournalLockDepths.delete(canonical);
			} else {
				syncJournalLockDepths.set(canonical, currentDepth);
			}
		}
	}
	syncJournalLockDepths.set(canonical, 1);
	try {
		fs.mkdirSync(path.dirname(canonical), { recursive: true });
		return withFileLockSync(canonical, fn);
	} finally {
		syncJournalLockDepths.delete(canonical);
	}
}

export interface SessionStorageStat {
	size: number;
	mtimeMs: number;
	mtime: Date;
	/** The filesystem's metadata-change time, when available. Unlike mtime this
	 * advances for timestamp-preserving in-place rewrites on POSIX filesystems. */
	ctimeMs?: number;
	/**
	 * What the path names RIGHT NOW, for a backend where a path can start naming
	 * a different object: `dev:ino` on a real filesystem, where a rewrite is a
	 * temp write plus a rename and every open handle on the old inode keeps
	 * writing into a file nothing can reach. Left undefined by backends that
	 * address by path (memory, sql, redis), which cannot have that problem.
	 */
	identity?: string;
}

/**
 * Full-prefix content proof for a previously published or observed append-only journal.
 *
 * Legitimate same-inode writes only patch the fixed-width title slot (line 0, `[0, bodyStart)`)
 * or append bytes at EOF (`>= size`). Any in-place truncation or rewrite anywhere inside the
 * published body `[bodyStart, size)` either shrinks the file below `size` or changes `bodySha256`.
 */
export interface JournalVersionProof {
	/** Minimum byte length the journal must still retain. */
	readonly size: number;
	/** Start byte offset of the immutable published body (`0` for slotless journals, past line 0 when a title slot is present). */
	readonly bodyStart: number;
	/** SHA-256 hex digest of the exact bytes at `[bodyStart, size)`. */
	readonly bodySha256: string;
	/** SHA-256 hex digest of the leading title slot `[0, bodyStart)` when `bodyStart > 0`. */
	readonly titleSlotSha256?: string;
	/** Expected session ID from the journal header, when known. */
	readonly sessionId?: string;
	/** File object identity (`dev:ino`) the proof belongs to, when available. */
	readonly identity?: string;
	/** Metadata change timestamp captured alongside the proof, when available. */
	readonly ctimeMs?: number;
	/** Content modification timestamp captured alongside the proof, when available. */
	readonly mtimeMs?: number;
}

/** Result of verifying an on-disk session journal against a previously recorded {@link JournalVersionProof}. */
export type JournalVersionCheckResult =
	| "valid"
	| "different-inode"
	| "absent"
	| "truncated"
	| "modified"
	| "header-mismatch"
	| "unreadable";

export interface SessionStorageWriterOptions {
	flags?: "a" | "w";
	onError?: (err: Error) => void;
	/**
	 * Published journal version proof expected on the pinned inode before appending.
	 * When set, an in-place truncation or body rewrite anywhere in `[bodyStart, size)`
	 * on the same inode fails closed with {@link SessionJournalIntegrityError} before writing any bytes.
	 */
	expectedVersion?: JournalVersionProof;
}

export interface SessionStorageWriter {
	/**
	 * Append one newline-terminated line. File and memory storage perform the
	 * write synchronously in-body; indexed backends queue in call order.
	 *
	 * `line` MUST include the trailing newline.
	 */
	append(line: string): Promise<void>;
	/** Resolve once all queued appends complete. No fsync. */
	flush(): Promise<void>;
	/** Flush appends and make them durable at the storage backend. */
	sync(): Promise<void>;
	/** False once close() has begun/finished. */
	isOpen(): boolean;
	close(): Promise<void>;
	getError(): Error | undefined;
	/** Latest verified full-prefix version proof for the pinned journal, when tracked. */
	getVersionProof?(): JournalVersionProof | undefined;
}

/**
 * A read handle on the object a session path named when it was opened. Reads keep answering from
 * that object after the path is republished over, renamed or unlinked, so byte offsets recorded
 * against it stay valid for as long as the handle is open.
 *
 * Implementations may buffer sequential small reads in a read-ahead window assuming bytes already
 * written to a pinned object stay immutable (normal session writes append at EOF or publish a new
 * inode via atomic rename). Call {@link invalidate} to discard buffered bytes after an in-place
 * rewrite on the same object; {@link scanLines} invalidates automatically before scanning.
 */
export interface PinnedSessionReader {
	/** {@link SessionStorageStat.identity} of the object the handle reads. */
	readonly identity: string;
	/** The UTF-8 text of `length` bytes starting at byte `offset`. Throws on a short read. */
	read(offset: number, length: number): string;
	/**
	 * Visit each newline-terminated line from byte `from` on, in order: the first `headBytes` bytes of
	 * the line decoded as UTF-8, its byte offset, and its length including the newline. A last line
	 * with no newline yet is not visited. Returns the offset just past the last line visited, where a
	 * scan for lines written later resumes. Reads in fixed-size chunks, so a scan of the whole object
	 * holds one chunk and the heads, never the object.
	 */
	scanLines(from: number, headBytes: number, visit: (head: string, offset: number, length: number) => void): number;
	/**
	 * Discard any buffered read-ahead window so subsequent reads fetch directly from the pinned
	 * object. Returns `true` when the immediately preceding {@link read} was served from the buffer.
	 */
	invalidate?(): boolean;
	/** Release the handle. Later reads throw. */
	close(): void;
}

/** {@link SessionStorageStat.identity} of a file object, from its `stat` or `fstat`. */
export function fileObjectIdentity(stats: { readonly dev: number; readonly ino: number }): string {
	return `${stats.dev}:${stats.ino}`;
}

/** The prefix of one journal object seen by the refresh that precedes publication. */
export interface JournalSnapshot {
	readonly identity: string;
	readonly size: number;
	readonly ctimeMs?: number;
	readonly mtimeMs?: number;
}

/**
 * The pinned session journal on disk was truncated or altered in place on the
 * same inode, so previously published history can no longer be verified.
 *
 * Unlike transient I/O errors or atomic replacement by a cooperating peer, a
 * manager must fail closed and must never overwrite the peer-modified journal
 * from stale in-memory entries.
 */
export class SessionJournalIntegrityError extends Error {
	readonly path: string;

	constructor(filePath: string, message: string) {
		super(message);
		this.name = "SessionJournalIntegrityError";
		this.path = filePath;
	}
}

/**
 * The session changed after a writer loaded or observed it, so replacing it
 * would discard another writer's durable entries.
 */
export class SessionWriteConflictError extends Error {
	readonly path: string;
	readonly expectedDiskSize: number | null;
	readonly actualDiskSize: number | null;

	constructor(path: string, expectedDiskSize: number | null, actualDiskSize: number | null) {
		const expected = expectedDiskSize === null ? "missing" : `${expectedDiskSize} bytes`;
		const actual = actualDiskSize === null ? "missing" : `${actualDiskSize} bytes`;
		super(`Session file changed before rewrite: ${path} (expected ${expected}, found ${actual}).`);
		this.name = "SessionWriteConflictError";
		this.path = path;
		this.expectedDiskSize = expectedDiskSize;
		this.actualDiskSize = actualDiskSize;
	}
}

/**
 * Optional guards applied by {@link SessionStorage.writeTextAtomic},
 * {@link SessionStorage.rewriteTailAtomic}, and {@link SessionStorage.writeTextSync}.
 * The backend MUST check `commitGuard()` and `expectedDiskSize` synchronously
 * immediately before it makes the staged content visible at `path`. If
 * `commitGuard()` returns `false`, the staged write is discarded and the target
 * is left untouched. If `expectedDiskSize` does not match the target's current
 * UTF-8 byte length (`null` when absent), the backend throws
 * {@link SessionWriteConflictError} and leaves the target untouched. Backends
 * MUST NOT yield between checking the guards and publishing the write.
 */
export interface WriteTextAtomicOptions {
	/** Cancel file staging up to the first successful rename. Never abandon publication in progress. */
	stagingSignal?: AbortSignal;
	/** The EPERM move-aside path, when a backend has renamed the original there. */
	commitGuard?: (sourcePath?: string) => boolean;
	/** Replay growth beyond this snapshot. `null` means the refresh saw no journal. */
	sourceSnapshot?: JournalSnapshot | null;
	/**
	 * Optimistic CAS precondition: expected UTF-8 byte length of the target
	 * immediately before publication, or `null` when the target must not exist.
	 */
	expectedDiskSize?: number | null;
}

/**
 * What a whole-file write is handed: either the text, or a factory that produces
 * it in chunks.
 *
 * A session rewrite publishes the entire transcript, and building that as one
 * string costs a copy of the whole file on top of the lines it is made of: a
 * 253MiB transcript rewrote at a peak of 684MiB above baseline and held the loop
 * for 554ms in one stretch. A factory lets a backend write chunk by chunk and
 * keep only the chunk in hand.
 *
 * It is a factory and not an iterable because a write can be attempted more than
 * once — the EPERM fallback re-writes the same body at the target path — and a
 * generator is spent after one pass. Every call MUST produce the same bytes.
 */
export type SessionFileBody = string | (() => Iterable<string>);

/** Iterate a body's chunks, whichever form it took. */
export function sessionBodyChunks(body: SessionFileBody): Iterable<string> {
	return typeof body === "string" ? [body] : body();
}

/** Materialize a body, for a backend that has to hold the whole text anyway. */
export function sessionBodyToString(body: SessionFileBody): string {
	if (typeof body === "string") return body;
	let text = "";
	for (const chunk of body()) text += chunk;
	return text;
}

/**
 * Write a whole file from a body's chunks, without ever holding the joined text.
 *
 * Truncates on open, so a shorter body cannot leave a tail of the previous file
 * behind. The fd is closed on every path, including a throwing chunk.
 */
function writeChunksSync(fpath: string, body: SessionFileBody): void {
	const fd = fs.openSync(fpath, "w");
	try {
		for (const chunk of sessionBodyChunks(body)) {
			if (chunk.length === 0) continue;
			// A successful writeSync can still write fewer bytes than requested.
			// Keep a single encoded chunk so retries cannot split or duplicate UTF-8.
			const bytes = Buffer.from(chunk, "utf8");
			let offset = 0;
			while (offset < bytes.length) {
				const written = fs.writeSync(fd, bytes, offset, bytes.length - offset);
				if (written === 0) {
					throw new Error(`Short sync session journal write: ${offset} of ${bytes.length} bytes`);
				}
				offset += written;
			}
		}
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * The async twin of {@link writeChunksSync}, for a file a rename publishes.
 *
 * Each chunk is awaited, so a large rewrite yields to the loop between chunks
 * instead of holding it for the whole file. That is the point of the async path:
 * one 253MiB body used to stall the loop for 554ms in a single stretch. The
 * file is flushed before it closes, see {@link flushStaged}.
 */
async function writeChunks(fpath: string, body: SessionFileBody, signal?: AbortSignal): Promise<void> {
	const handle = await fs.promises.open(fpath, "w");
	try {
		for (const chunk of sessionBodyChunks(body)) {
			signal?.throwIfAborted();
			if (chunk.length === 0) continue;
			// Stage all UTF-8 bytes: a fulfilled write can still be short.
			const bytes = Buffer.from(chunk, "utf8");
			let offset = 0;
			while (offset < bytes.length) {
				const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset, null);
				if (bytesWritten === 0) {
					throw new Error(`Short async session journal write: ${offset} of ${bytes.length} bytes`);
				}
				offset += bytesWritten;
			}
		}
		signal?.throwIfAborted();
		await flushStaged(handle);
	} finally {
		await handle.close();
	}
}

/**
 * Write a staged file's data to disk on the thread pool, before the rename that publishes it. ext4
 * writes back a file renamed over another inside `rename(2)` (`auto_da_alloc`), so a sync rename of
 * an unflushed 420MB session held the event loop for 38-92ms; flushed first, it took 0.1ms.
 * This flush covers the staged file contents, not the rename.
 */
async function flushStaged(handle: fs.promises.FileHandle): Promise<void> {
	await handle.datasync();
}

/**
 * Bytes a shifted tail rewrite moves per read. Copying 321MB of a session through a 1MiB buffer
 * took 58-65ms against 53-61ms for an in-kernel copy of the whole file, and an 8MiB buffer
 * 107-496ms.
 */
const COPY_CHUNK_BYTES = 1 << 20;

function keptBytesMissing(size: number, keepBytes: number): Error {
	return new Error(`Session file holds ${size} bytes, fewer than the ${keepBytes} a tail rewrite keeps`);
}

/** Write `text` at byte `position` of `handle`, and return how many bytes that took. */
async function writeTextAt(
	handle: fs.promises.FileHandle,
	tempPath: string,
	text: string,
	position: number,
): Promise<number> {
	if (text.length === 0) return 0;
	const { bytesWritten } = await handle.write(text, position, "utf-8");
	const bytes = Buffer.byteLength(text, "utf-8");
	if (bytesWritten !== bytes) throw new Error(`Short write to ${tempPath}: ${bytesWritten} of ${bytes} bytes`);
	return bytes;
}

/** Copy bytes `from` up to `to` of the file at `source` to byte `at` of `target`. */
async function copyRange(
	source: string,
	target: fs.promises.FileHandle,
	from: number,
	to: number,
	at: number,
	expectedDiskSize?: number | null,
	signal?: AbortSignal,
): Promise<void> {
	let input: fs.promises.FileHandle;
	try {
		input = await fs.promises.open(source, "r");
	} catch (error) {
		if (expectedDiskSize !== undefined && isEnoent(error)) {
			throw new SessionWriteConflictError(source, expectedDiskSize, null);
		}
		throw error;
	}
	try {
		const { size } = await input.stat();
		if (size < to) {
			if (expectedDiskSize !== undefined) {
				throw new SessionWriteConflictError(source, expectedDiskSize, size);
			}
			throw keptBytesMissing(size, to);
		}
		const buffer = Buffer.allocUnsafe(Math.min(COPY_CHUNK_BYTES, to - from));
		for (let position = from; position < to; ) {
			signal?.throwIfAborted();
			const { bytesRead } = await input.read(buffer, 0, Math.min(buffer.length, to - position), position);
			if (bytesRead === 0) {
				if (expectedDiskSize !== undefined) {
					const actualSize = await input.stat().then(
						stats => stats.size,
						() => position,
					);
					throw new SessionWriteConflictError(source, expectedDiskSize, actualSize);
				}
				throw keptBytesMissing(position, to);
			}
			const { bytesWritten } = await target.write(buffer, 0, bytesRead, at + position - from);
			if (bytesWritten !== bytesRead) throw new Error(`Short write: ${bytesWritten} of ${bytesRead} bytes`);
			position += bytesRead;
		}
	} finally {
		await input.close();
	}
}

export interface SessionStorage {
	/** True when writeTextSync returns before the backend publishes the write. */
	readonly defersSyncPublish?: boolean;
	/** Await the current pending write for this path and propagate its failure. */
	confirmWrites?(path: string): Promise<void>;
	ensureDirSync(dir: string): void;
	existsSync(path: string): boolean;
	/**
	 * Existence as THREE answers, for a caller that destroys something on `false`.
	 *
	 * {@link existsSync} collapses "not there" and "there but I cannot tell" into one `false`, which is the
	 * right shape for a guard and the wrong shape for a decision to delete. `SessionManager`'s
	 * draft-only cleanup is the caller that needs the difference: a draft in the session's ARTIFACTS
	 * directory means "keep this session", and with a boolean an unreachable artifacts directory answered
	 * "no draft" and the session was deleted along with the draft in it.
	 *
	 * Backed by `pathStateSync` for the filesystem. The in-memory and indexed backends answer from their
	 * own index, where `unreadable` cannot occur: an index either holds a path or does not, and inventing a
	 * third state there would be a lie about a data structure that has no such failure mode. That is why
	 * this is a storage METHOD and not a direct call to `pathStateSync` at the call site, which would ask
	 * the filesystem about a path those backends never wrote.
	 */
	existsStateSync(path: string): PathState;
	/** Optional synchronous publication fence; a rejecting guard throws and preserves the target. */
	writeTextSync(path: string, body: SessionFileBody, options?: WriteTextAtomicOptions): void;
	/**
	 * Update the current session title through the storage backend.
	 *
	 * File-like backends rewrite the fixed-width JSONL title slot; indexed
	 * backends can store the semantic title fields and synthesize the slot when
	 * reading.
	 */
	updateSessionTitle(path: string, update: SessionTitleUpdate): Promise<void>;
	statSync(path: string): SessionStorageStat;
	listFilesSync(dir: string, pattern: string): string[];
	/** List matching files at any depth below `dir`. Paths are returned in the backend's namespace. */
	listFilesRecursiveSync(dir: string, pattern: string): string[];

	exists(path: string): Promise<boolean>;
	readText(path: string): Promise<string>;
	/**
	 * Optional byte-strict UTF-8 read for fail-closed history repair: unlike
	 * ordinary text reads, malformed source bytes must never be republished as U+FFFD.
	 */
	readTextStrict?(path: string): Promise<string>;
	/**
	 * Optional synchronous byte-strict twin for failed-fork exit/flush repair.
	 */
	readTextSyncStrict?(path: string): string | undefined;
	/**
	 * Read a whole file without yielding, for a caller that cannot await.
	 *
	 * OPTIONAL, and the reason is the point: a backend that reaches a socket or a
	 * database cannot answer without awaiting, so requiring this would either make
	 * those backends lie or make them block. A caller that finds it absent
	 * degrades. Absent path answers `undefined`; a path the backend holds and
	 * cannot read throws, because that is a fault rather than an answer.
	 */
	readTextSync?(path: string): string | undefined;
	/** Read the requested UTF-8 byte windows from the head and tail of the file. */
	readTextSlices(path: string, prefixBytes: number, suffixBytes: number): Promise<[string, string]>;
	/**
	 * Open a {@link PinnedSessionReader} on what `path` names now.
	 *
	 * OPTIONAL: only a backend whose rewrites publish a new object by rename can keep an old object
	 * readable behind a handle. Absent, or returning `undefined`, means the caller holds every entry
	 * in memory. A path that is gone throws.
	 */
	openPinnedReaderSync?(path: string): PinnedSessionReader | undefined;
	writeText(path: string, content: string): Promise<void>;
	writeTextAtomic(path: string, body: SessionFileBody, options?: WriteTextAtomicOptions): Promise<void>;
	/**
	 * Replace `path` atomically with `head`, then the file's bytes from `headBytes` up to
	 * `keepBytes`, then `tail`: `head` takes the place of the first `headBytes` bytes. `commitGuard`
	 * applies as it does to {@link writeTextAtomic}.
	 *
	 * OPTIONAL: a session rewrite that changed only its header and its last entries uses this to keep
	 * the bytes of every entry before them instead of serializing the whole transcript again. A
	 * backend without it, or one whose paths name no object that can be copied, publishes the whole
	 * body through {@link writeTextAtomic}. Fails when the file holds fewer than `keepBytes` bytes or
	 * `headBytes` exceeds `keepBytes`.
	 */
	rewriteTailAtomic?(
		path: string,
		headBytes: number,
		keepBytes: number,
		head: string,
		tail: SessionFileBody,
		options?: WriteTextAtomicOptions,
	): Promise<void>;
	rename(path: string, nextPath: string): Promise<void>;
	/**
	 * Relocate a session transcript and every artifact beneath its sibling
	 * artifact directory as one logical operation. Implementations MUST restore
	 * the source if any part of the relocation fails.
	 */
	moveSessionWithArtifacts(path: string, nextPath: string): Promise<void>;
	/** Remove one file in the backend's namespace. */
	unlink(path: string): Promise<void>;
	/** Remove a session transcript and its sibling artifact directory. */
	deleteSessionWithArtifacts(path: string): Promise<void>;
	openWriter(path: string, options?: SessionStorageWriterOptions): SessionStorageWriter;
	/**
	 * Capture a full-prefix version proof for the regular file currently at `path`,
	 * or `undefined` when unavailable (non-file backend, absent, empty, or changed mid-probe).
	 */
	probeJournalVersionSync?(path: string): JournalVersionProof | undefined;
	/**
	 * Verify that the regular file currently at `path` still retains the published prefix
	 * recorded by `expectedVersion` (or distinguish an atomic replacement on a different inode).
	 */
	verifyJournalVersionSync?(
		path: string,
		expectedVersion: JournalVersionProof,
		options?: { verifyTitleSlot?: boolean },
	): JournalVersionCheckResult;
	withJournalLock?<T>(filePath: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T>;
	withJournalLockSync?<T>(filePath: string, fn: () => T): T;
	/**
	 * Wait for every backing write scheduled by this storage to become durably
	 * visible. Sync backends (file, memory) return immediately because their
	 * writes complete in-body; async backends (Redis/SQL via
	 * {@link IndexedSessionStorage}) await their per-path queues so a caller
	 * driving a graceful shutdown does not exit while a fire-and-forget
	 * `writeTextSync` publish is still on the wire.
	 */
	drain(): Promise<void>;
}

// FinalizationRegistry to clean up leaked file descriptors
const writerRegistry = new FinalizationRegistry<number>(fd => {
	try {
		fs.closeSync(fd);
	} catch {
		// Ignore - fd may already be closed or invalid
	}
});

/** Closes the descriptor of a pinned reader that was dropped without {@link PinnedSessionReader.close}. */
const pinnedReaderRegistry = new FinalizationRegistry<number>(fd => {
	try {
		fs.closeSync(fd);
	} catch {
		// Already closed.
	}
});

/** Positional synchronous read primitive used by {@link FilePinnedSessionReader}. */
export type PinnedReadSync = (fd: number, buffer: Buffer, offset: number, length: number, position: number) => number;

/** Bytes a {@link FilePinnedSessionReader.scanLines} pass reads at a time. */
const SCAN_CHUNK_BYTES = 1 << 20;
/** Read-ahead window for sequential small cold-entry reads (e.g. full-history replay). */
const PINNED_READ_WINDOW_BYTES = 64 << 10;

/**
 * POSIX pinned descriptor reader with a bounded 64 KiB read-ahead window for sequential small
 * reads. Avoiding a per-hit `fstatSync` preserves full syscall coalescing during replay; callers
 * that detect an in-place rewrite on the same inode invalidate the window via {@link invalidate}
 * (and {@link scanLines} invalidates automatically before scanning).
 */
export class FilePinnedSessionReader implements PinnedSessionReader {
	readonly identity: string;
	readonly #readSync: PinnedReadSync;
	#fd: number | undefined;
	#window: Buffer | undefined;
	#windowStart = 0;
	#windowFilled = 0;
	#lastReadFromWindow = false;

	constructor(fd: number, identity: string, readSync: PinnedReadSync = fs.readSync) {
		this.#fd = fd;
		this.identity = identity;
		this.#readSync = readSync;
		pinnedReaderRegistry.register(this, fd, this);
	}

	invalidate(): boolean {
		const hadCachedRead = this.#lastReadFromWindow;
		this.#windowStart = 0;
		this.#windowFilled = 0;
		this.#lastReadFromWindow = false;
		return hadCachedRead;
	}

	read(offset: number, length: number): string {
		const fd = this.#fd;
		if (fd === undefined) throw new Error("Pinned session reader is closed");
		if (offset < 0 || length < 0) {
			throw new RangeError(
				`Invalid read range for session object ${this.identity}: offset=${offset}, length=${length}`,
			);
		}
		if (length === 0) {
			this.#lastReadFromWindow = false;
			return "";
		}
		if (length > PINNED_READ_WINDOW_BYTES) {
			this.#lastReadFromWindow = false;
			const buffer = Buffer.allocUnsafe(length);
			let filled = 0;
			while (filled < length) {
				const read = this.#readSync(fd, buffer, filled, length - filled, offset + filled);
				if (read === 0) {
					throw new Error(
						`Short read from session object ${this.identity}: ${filled} of ${length} bytes at ${offset}`,
					);
				}
				filled += read;
			}
			return buffer.toString("utf-8");
		}
		if (
			this.#window !== undefined &&
			offset >= this.#windowStart &&
			offset + length <= this.#windowStart + this.#windowFilled
		) {
			this.#lastReadFromWindow = true;
			const start = offset - this.#windowStart;
			return this.#window.toString("utf-8", start, start + length);
		}
		// Reset window bounds before writing into the buffer so a mid-fill read error
		// (e.g. EIO) never leaves stale or partially overwritten bytes advertised.
		this.#windowStart = 0;
		this.#windowFilled = 0;
		this.#lastReadFromWindow = false;
		if (this.#window === undefined) {
			this.#window = Buffer.allocUnsafe(PINNED_READ_WINDOW_BYTES);
		}
		const window = this.#window;
		let filled = 0;
		while (filled < window.length) {
			const read = this.#readSync(fd, window, filled, window.length - filled, offset + filled);
			if (read === 0) break;
			filled += read;
		}
		if (filled < length) {
			throw new Error(`Short read from session object ${this.identity}: ${filled} of ${length} bytes at ${offset}`);
		}
		this.#windowStart = offset;
		this.#windowFilled = filled;
		return window.toString("utf-8", 0, length);
	}

	scanLines(from: number, headBytes: number, visit: (head: string, offset: number, length: number) => void): number {
		const fd = this.#fd;
		if (fd === undefined) throw new Error("Pinned session reader is closed");
		this.invalidate();
		const chunk = Buffer.allocUnsafe(SCAN_CHUNK_BYTES);
		let lineStart = from;
		let position = from;
		for (;;) {
			const read = this.#readSync(fd, chunk, 0, chunk.length, position);
			if (read === 0) return lineStart;
			const view = chunk.subarray(0, read);
			for (let newline = view.indexOf(10); newline !== -1; newline = view.indexOf(10, newline + 1)) {
				const end = position + newline + 1;
				const bytes = Math.min(headBytes, end - lineStart);
				const start = lineStart - position;
				// A line that began in an earlier chunk has its head read on its own.
				const head = start >= 0 ? view.toString("utf-8", start, start + bytes) : this.read(lineStart, bytes);
				visit(head, lineStart, end - lineStart);
				lineStart = end;
			}
			position += read;
		}
	}

	/**
	 * The descriptor is closed on the thread pool. The object a reader is released from is usually
	 * one a republish replaced, and closing its last descriptor frees its blocks: 19-23ms on the
	 * calling thread for a 420MB session on ext4.
	 */
	close(): void {
		const fd = this.#fd;
		if (fd === undefined) return;
		this.#fd = undefined;
		this.#window = undefined;
		this.#windowStart = 0;
		this.#windowFilled = 0;
		this.#lastReadFromWindow = false;
		pinnedReaderRegistry.unregister(this);
		fs.close(fd, err => {
			if (err) logger.debug("pinned session reader did not close", { identity: this.identity, error: err.message });
		});
	}
}

export abstract class BaseSessionStorageWriter implements SessionStorageWriter {
	#closed = false;
	#error: Error | undefined;
	readonly #onError: ((err: Error) => void) | undefined;

	constructor(options?: { onError?: (err: Error) => void }) {
		this.#onError = options?.onError;
	}

	get isClosed(): boolean {
		return this.#closed;
	}

	markClosed(): void {
		this.#closed = true;
	}

	recordError(err: unknown): Error {
		const error = toError(err);
		if (!this.#error) this.#error = error;
		this.#onError?.(error);
		return error;
	}

	ensureOpen(): void {
		if (this.#closed) throw new Error("Writer closed");
		if (this.#error) throw this.#error;
	}

	ensureNoError(): void {
		if (this.#error) throw this.#error;
	}
	abstract append(line: string): Promise<void>;

	async flush(): Promise<void> {
		this.ensureNoError();
	}
	async sync(): Promise<void> {
		await this.flush();
	}

	isOpen(): boolean {
		return !this.#closed;
	}

	abstract close(): Promise<void>;

	getError(): Error | undefined {
		return this.#error;
	}
}

function sha256Buffer(buffer: Buffer): string {
	return createHash("sha256").update(buffer).digest("hex");
}

const PROOF_HASH_CHUNK_BYTES = 64 * 1024;
const TRANSIENT_VERIFICATION_IO_CODES = new Set([
	"EACCES",
	"EPERM",
	"EMFILE",
	"ENFILE",
	"EBUSY",
	"EAGAIN",
	"EWOULDBLOCK",
	"EIO",
	"EINTR",
	"ENOMEM",
	"ESTALE",
	"ETIMEDOUT",
]);

/**
 * Live incremental SHA-256 hashers attached to plain {@link JournalVersionProof} records.
 * Keeps `JournalVersionProof` JSON-serializable while letting writers advance `bodySha256`
 * in O(new_line_bytes) without re-reading the published prefix on every hot append.
 */
const journalProofHashers = new WeakMap<JournalVersionProof, Hash>();

/** Attach a live SHA-256 hasher covering `[proof.bodyStart, proof.size)` to `proof`. */
export function attachJournalVersionProofHasher(proof: JournalVersionProof, hasher: Hash): void {
	journalProofHashers.set(proof, hasher.copy());
}

/** Preserve an attached live SHA-256 hasher when cloning a proof with identical body bounds and digest. */
export function carryJournalVersionProofHasher(
	from: JournalVersionProof | undefined,
	to: JournalVersionProof | undefined,
): void {
	if (!from || !to) return;
	if (from.size !== to.size || from.bodyStart !== to.bodyStart || from.bodySha256 !== to.bodySha256) return;
	const existing = journalProofHashers.get(from);
	if (existing) journalProofHashers.set(to, existing.copy());
}

function cloneJournalVersionProofHasher(proof: JournalVersionProof | undefined): Hash | undefined {
	if (!proof) return undefined;
	return journalProofHashers.get(proof)?.copy();
}

function isTransientVerificationIoError(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const code = (error as NodeJS.ErrnoException).code;
	return typeof code === "string" && TRANSIENT_VERIFICATION_IO_CODES.has(code);
}

function matchesProofMetadata(
	stat: { readonly size: number; readonly ctimeMs: number; readonly mtimeMs: number },
	identity: string,
	proof: JournalVersionProof,
): boolean {
	return (
		proof.identity !== undefined &&
		identity === proof.identity &&
		stat.size === proof.size &&
		proof.ctimeMs !== undefined &&
		stat.ctimeMs === proof.ctimeMs &&
		(proof.mtimeMs === undefined || stat.mtimeMs === proof.mtimeMs)
	);
}

function hashFdRangeSync(
	fd: number,
	start: number,
	end: number,
	headBuffer: Buffer,
	headLength: number,
	existing?: Hash,
): Hash | undefined {
	if (start < 0 || end < start) return undefined;
	const hasher = existing ?? createHash("sha256");
	let position = start;
	if (position < headLength && position < end) {
		const sliceEnd = Math.min(end, headLength);
		hasher.update(headBuffer.subarray(position, sliceEnd));
		position = sliceEnd;
	}
	if (position < end) {
		const chunk = Buffer.allocUnsafe(Math.min(PROOF_HASH_CHUNK_BYTES, end - position));
		while (position < end) {
			const toRead = Math.min(chunk.length, end - position);
			const bytesRead = fs.readSync(fd, chunk, 0, toRead, position);
			if (bytesRead === 0) return undefined;
			hasher.update(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
			position += bytesRead;
		}
	}
	return hasher;
}

function isTitleSlotLine(line: string): boolean {
	try {
		const parsed = JSON.parse(line) as { type?: unknown };
		return parsed?.type === SESSION_TITLE_SLOT_ENTRY_TYPE;
	} catch {
		return false;
	}
}

interface OpenedJournalProbe {
	readonly sessionId: string | undefined;
	readonly size: number;
	readonly identity: string;
	readonly ctimeMs: number;
	readonly mtimeMs: number;
	readonly bodyStart: number;
	readonly titleSlotSha256?: string;
	readonly proofStatus: "none" | "valid" | "truncated" | "modified" | "unreadable";
	readonly currentProof?: JournalVersionProof;
	readonly bodyHasher?: Hash;
}

function probeJournalFd(
	readFd: number,
	options?: {
		expectedIdentity?: string;
		expectedVersion?: JournalVersionProof;
		verifyTitleSlot?: boolean;
		captureProof?: boolean;
		captureHasher?: boolean;
	},
): OpenedJournalProbe | undefined {
	const readStat = fs.fstatSync(readFd);
	const identity = fileObjectIdentity(readStat);
	if (!readStat.isFile()) return undefined;
	if (options?.expectedIdentity !== undefined && identity !== options.expectedIdentity) {
		return undefined;
	}
	const buffer = Buffer.alloc(64 * 1024);
	const length = fs.readSync(readFd, buffer, 0, buffer.length, 0);
	let sessionId: string | undefined;
	let bodyStart = 0;
	let titleSlotSha256: string | undefined;
	const firstEnd = buffer.indexOf(10);
	if (firstEnd >= 0 && firstEnd < length) {
		try {
			const first = JSON.parse(buffer.toString("utf-8", 0, firstEnd)) as { type?: unknown; id?: unknown };
			let header = first;
			if (first?.type === SESSION_TITLE_SLOT_ENTRY_TYPE) {
				bodyStart = firstEnd + 1;
				titleSlotSha256 = sha256Buffer(buffer.subarray(0, bodyStart));
				const secondEnd = buffer.indexOf(10, firstEnd + 1);
				if (secondEnd >= 0 && secondEnd < length) {
					header = JSON.parse(buffer.toString("utf-8", firstEnd + 1, secondEnd)) as {
						type?: unknown;
						id?: unknown;
					};
				} else {
					header = {};
				}
			}
			if (header?.type === "session" && typeof header.id === "string" && header.id.length > 0) {
				sessionId = header.id;
			}
		} catch {
			// Malformed or truncated header leaves sessionId undefined while still allowing proof verification.
		}
	}

	let proofStatus: OpenedJournalProbe["proofStatus"] = "none";
	let bodyHasher: Hash | undefined;
	let bodyHasherStart: number | undefined;
	const expectedVersion = options?.expectedVersion;
	if (expectedVersion) {
		if (
			readStat.size < expectedVersion.size ||
			expectedVersion.bodyStart < 0 ||
			expectedVersion.bodyStart > expectedVersion.size
		) {
			proofStatus = "truncated";
		} else {
			const prefixHasher = hashFdRangeSync(readFd, expectedVersion.bodyStart, expectedVersion.size, buffer, length);
			if (!prefixHasher) {
				proofStatus = "truncated";
			} else if (prefixHasher.copy().digest("hex") !== expectedVersion.bodySha256) {
				proofStatus = "modified";
			} else if (
				options?.verifyTitleSlot &&
				expectedVersion.titleSlotSha256 !== undefined &&
				(bodyStart !== expectedVersion.bodyStart || titleSlotSha256 !== expectedVersion.titleSlotSha256)
			) {
				proofStatus = "modified";
			} else {
				proofStatus = "valid";
				if (options?.captureHasher || options?.captureProof) {
					if (readStat.size > expectedVersion.size) {
						const extended = hashFdRangeSync(
							readFd,
							expectedVersion.size,
							readStat.size,
							buffer,
							length,
							prefixHasher,
						);
						if (extended) {
							bodyHasher = extended;
							bodyHasherStart = expectedVersion.bodyStart;
						}
					} else {
						bodyHasher = prefixHasher;
						bodyHasherStart = expectedVersion.bodyStart;
					}
				}
			}
		}
	}

	let currentProof: JournalVersionProof | undefined;
	if (options?.captureProof && readStat.size > bodyStart) {
		const hasher =
			bodyHasher && bodyHasherStart === bodyStart
				? bodyHasher
				: hashFdRangeSync(readFd, bodyStart, readStat.size, buffer, length);
		if (hasher) {
			currentProof = {
				size: readStat.size,
				bodyStart,
				bodySha256: hasher.copy().digest("hex"),
				titleSlotSha256,
				sessionId,
				identity,
				ctimeMs: readStat.ctimeMs,
				mtimeMs: readStat.mtimeMs,
			};
			attachJournalVersionProofHasher(currentProof, hasher);
			if (options.captureHasher) {
				bodyHasher = hasher;
			}
		}
	}

	return {
		sessionId,
		size: readStat.size,
		identity,
		ctimeMs: readStat.ctimeMs,
		mtimeMs: readStat.mtimeMs,
		bodyStart,
		titleSlotSha256,
		proofStatus,
		currentProof,
		bodyHasher: options?.captureHasher ? bodyHasher : undefined,
	};
}

/**
 * Probe the session header and optional full-prefix version proof from an already-open
 * journal object, with an independent read descriptor pinned to the SAME inode as
 * the writer. A peer may replace or truncate the pathname in place; regular-file
 * and matching-inode checks alone do not prove earlier published entries survived.
 */
function probeOpenedJournal(
	fpath: string,
	writerFd: number,
	options?: {
		expectedVersion?: JournalVersionProof;
		verifyTitleSlot?: boolean;
		captureProof?: boolean;
		captureHasher?: boolean;
	},
): OpenedJournalProbe | undefined {
	let readFd: number | undefined;
	try {
		readFd = fs.openSync(
			fpath,
			fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
		);
		// O_NOFOLLOW does not reject FIFOs. Nonblocking open plus an opened-object
		// regular-file check prevents a pathname swap from hanging this sync probe.
		return probeJournalFd(readFd, {
			expectedIdentity: fileObjectIdentity(fs.fstatSync(writerFd)),
			expectedVersion: options?.expectedVersion,
			verifyTitleSlot: options?.verifyTitleSlot,
			captureProof: options?.captureProof,
			captureHasher: options?.captureHasher,
		});
	} catch (error) {
		if (isTransientVerificationIoError(error)) throw error;
		return undefined;
	} finally {
		if (readFd !== undefined) fs.closeSync(readFd);
	}
}

function openedJournalSessionId(fpath: string, writerFd: number): string | undefined {
	return probeOpenedJournal(fpath, writerFd)?.sessionId;
}

class FileSessionStorageWriter extends BaseSessionStorageWriter {
	#fd: number;
	readonly #path: string;
	readonly #appendMode: boolean;
	#sessionIdAtOpen: string | undefined;
	/** Any prior append could be lost when a replacement lacks this writer's history, even after fsync. */
	#hasAppendedToPinnedJournal = false;
	readonly #emptyAtOpen: boolean;
	#versionProof: JournalVersionProof | undefined;
	/** Live incremental SHA-256 over `[#versionProof.bodyStart, #bodyHasherSize)` kept across hot appends. */
	#bodyHasher: Hash | undefined;
	#bodyHasherSize: number | undefined;
	#pendingAppends: Promise<void> = Promise.resolve();
	#pendingAppendCount = 0;
	#closePromise: Promise<void> | undefined;

	constructor(fpath: string, options?: SessionStorageWriterOptions) {
		super(options);
		const flags = options?.flags ?? "a";
		this.#path = fpath;
		this.#appendMode = flags === "a";
		// Ensure parent directory exists
		const dir = path.dirname(fpath);
		if (!fs.existsSync(dir)) {
			fs.mkdirSync(dir, { recursive: true });
		}
		// Open file once, keep fd for lifetime; close it if post-open probing throws (e.g. EMFILE).
		const fd = fs.openSync(fpath, flags === "w" ? "w" : "a");
		try {
			this.#fd = fd;
			if (this.#appendMode && options?.expectedVersion) {
				// A reopened writer for an already-published journal must retain its
				// expected proof even if a peer already truncated the inode to 0 bytes.
				this.#emptyAtOpen = false;
				this.#setVersionProof(options.expectedVersion);
				this.#sessionIdAtOpen = options.expectedVersion.sessionId ?? openedJournalSessionId(fpath, this.#fd);
			} else if (this.#appendMode) {
				const initialStat = fs.fstatSync(this.#fd);
				this.#emptyAtOpen = initialStat.size === 0;
				if (!this.#emptyAtOpen) {
					const probe = probeOpenedJournal(fpath, this.#fd, { captureProof: true, captureHasher: true });
					this.#sessionIdAtOpen = probe?.sessionId;
					this.#setVersionProof(probe?.currentProof, probe?.bodyHasher);
				}
			} else {
				this.#emptyAtOpen = false;
				this.#sessionIdAtOpen = undefined;
			}
			// Register for cleanup if abandoned without close()
			writerRegistry.register(this, this.#fd, this);
		} catch (error) {
			try {
				fs.closeSync(fd);
			} catch {
				// Best-effort cleanup of the opened descriptor when constructor probing fails.
			}
			throw error;
		}
	}

	#setVersionProof(proof: JournalVersionProof | undefined, hasher?: Hash): void {
		this.#versionProof = proof;
		if (!proof) {
			this.#bodyHasher = undefined;
			this.#bodyHasherSize = undefined;
			return;
		}
		if (hasher) {
			this.#bodyHasher = hasher;
			this.#bodyHasherSize = proof.size;
			attachJournalVersionProofHasher(proof, hasher);
			return;
		}
		const cloned = cloneJournalVersionProofHasher(proof);
		this.#bodyHasher = cloned;
		this.#bodyHasherSize = cloned ? proof.size : undefined;
	}

	getVersionProof(): JournalVersionProof | undefined {
		return this.#versionProof;
	}

	#assertVersionProof(probe: OpenedJournalProbe | undefined): void {
		if (!this.#versionProof) return;
		if (!probe) {
			throw new Error("Session writer refused append: cannot verify published journal version on pinned inode");
		}
		const expectedSessionId = this.#versionProof.sessionId ?? this.#sessionIdAtOpen;
		if (expectedSessionId && probe.size > 0 && probe.sessionId !== expectedSessionId) {
			throw new SessionJournalIntegrityError(
				this.#path,
				"Session writer current journal has an unrelated or unverifiable session header",
			);
		}
		if (probe.proofStatus === "truncated") {
			throw new SessionJournalIntegrityError(
				this.#path,
				`Session writer refused append: journal shrank on same inode (${probe.size} < ${this.#versionProof.size} bytes)`,
			);
		}
		if (probe.proofStatus === "modified") {
			throw new SessionJournalIntegrityError(
				this.#path,
				"Session writer refused append: published journal bytes were altered in place on same inode",
			);
		}
		if (probe.proofStatus !== "valid") {
			throw new Error("Session writer refused append: published journal proof could not be verified");
		}
	}

	/** A peer can atomically replace or truncate the pathname while this writer keeps the inode open. */
	#rebindAfterReplacement(): {
		sizeBeforeWrite: number;
		pinnedIdentity: string;
		bodyStart: number;
		titleSlotSha256: string | undefined;
		bodyHasher: Hash | undefined;
	} {
		const pinnedStat = fs.fstatSync(this.#fd);
		const pinnedIdentity = fileObjectIdentity(pinnedStat);
		// Never follow a substituted symlink, even when it resolves to the
		// original pinned inode. A stat-based same-inode fast path otherwise
		// bypasses every later no-follow check before appending.
		const current = fs.lstatSync(this.#path);
		if (!current.isFile() || current.isSymbolicLink()) {
			throw new Error("Session writer target is not a regular file");
		}
		if (fileObjectIdentity(current) === pinnedIdentity) {
			// An empty journal has no session ID to pin at open. If a peer
			// writes its own header before our first append, adopting that ID
			// would mix our new session with the peer's on the same inode.
			// Prior appends (including an owned title-slot prefix) are allowed
			// to complete our own session header on a subsequent call.
			if (this.#emptyAtOpen && !this.#sessionIdAtOpen && !this.#hasAppendedToPinnedJournal && pinnedStat.size > 0) {
				throw new Error("Session writer journal gained content before first append");
			}
			if (this.#versionProof?.identity !== undefined && pinnedIdentity !== this.#versionProof.identity) {
				throw new Error("Session writer target was replaced before open");
			}
			// O(1) hot-append fast path: when inode, size, ctime, and mtime all match our
			// cached proof and our live incremental SHA-256 hasher is in sync, skip re-reading
			// the entire published prefix from disk.
			if (
				this.#appendMode &&
				this.#versionProof &&
				this.#bodyHasher &&
				this.#bodyHasherSize === this.#versionProof.size &&
				this.#sessionIdAtOpen &&
				matchesProofMetadata(pinnedStat, pinnedIdentity, this.#versionProof)
			) {
				return {
					sizeBeforeWrite: pinnedStat.size,
					pinnedIdentity,
					bodyStart: this.#versionProof.bodyStart,
					titleSlotSha256: this.#versionProof.titleSlotSha256,
					bodyHasher: this.#bodyHasher,
				};
			}
			// Slow path: metadata or size changed (external in-place edit, title-slot patch,
			// or legitimate peer foreign tail), or the live hasher is not yet initialized.
			// Verify the full-prefix version proof on the same descriptor before appending.
			const probe = probeOpenedJournal(this.#path, this.#fd, {
				expectedVersion: this.#versionProof,
				captureProof: !this.#versionProof && this.#appendMode,
				captureHasher: this.#appendMode,
			});
			// The pathname can change after the earlier lstat and during the
			// independent header open. Revalidate the exact writer inode after
			// the probe before allowing an append to the pinned descriptor.
			const afterHeaderProbe = fs.lstatSync(this.#path);
			if (
				!afterHeaderProbe.isFile() ||
				afterHeaderProbe.isSymbolicLink() ||
				fileObjectIdentity(afterHeaderProbe) !== pinnedIdentity
			) {
				throw new Error("Session writer target changed during header probe");
			}
			this.#assertVersionProof(probe);
			if (this.#sessionIdAtOpen && probe?.sessionId !== this.#sessionIdAtOpen) {
				throw new SessionJournalIntegrityError(
					this.#path,
					"Session writer current journal has an unrelated or unverifiable session header",
				);
			}
			if (!this.#sessionIdAtOpen && probe?.sessionId) this.#sessionIdAtOpen = probe.sessionId;
			if (probe?.bodyHasher) {
				this.#bodyHasher = probe.bodyHasher;
				this.#bodyHasherSize = probe.size;
			}
			return {
				sizeBeforeWrite: probe?.size ?? pinnedStat.size,
				pinnedIdentity,
				bodyStart: this.#versionProof?.bodyStart ?? probe?.bodyStart ?? 0,
				titleSlotSha256: probe?.titleSlotSha256 ?? this.#versionProof?.titleSlotSha256,
				bodyHasher: probe?.bodyHasher,
			};
		}
		if (!this.#appendMode) throw new Error("Session writer target was replaced");
		// Neither fsync nor matching session IDs proves the new journal retained
		// this descriptor's earlier lines. Without a content proof, preserve the
		// old descriptor for explicit recovery instead of closing it on rebind.
		if (this.#hasAppendedToPinnedJournal) {
			throw new Error("Session writer target changed after earlier appends");
		}
		const entry = fs.lstatSync(this.#path);
		if (!entry.isFile() || entry.isSymbolicLink()) {
			throw new Error("Session writer target is not a regular file");
		}
		// Reopen in append mode WITHOUT O_CREAT or truncation. O_NOFOLLOW, where
		// available, closes the symlink-swap window around the initial lstat.
		const nextFd = fs.openSync(
			this.#path,
			fs.constants.O_WRONLY | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW ?? 0),
		);
		let reboundProbe: OpenedJournalProbe | undefined;
		try {
			const next = fs.lstatSync(this.#path);
			if (
				!next.isFile() ||
				next.isSymbolicLink() ||
				fileObjectIdentity(next) !== fileObjectIdentity(fs.fstatSync(nextFd))
			) {
				throw new Error("Session writer target changed during reopen");
			}
			// A different regular session file is not an authorized continuation.
			// Fail closed if either header cannot be proven, including legacy or
			// inaccessible files; never splice this writer's transcript into it.
			reboundProbe = probeOpenedJournal(this.#path, nextFd, { captureProof: true, captureHasher: true });
			if (!this.#sessionIdAtOpen || reboundProbe?.sessionId !== this.#sessionIdAtOpen) {
				throw new Error("Session writer replacement has an unrelated or unverifiable session header");
			}
			fs.closeSync(this.#fd);
		} catch (error) {
			fs.closeSync(nextFd);
			throw error;
		}
		writerRegistry.unregister(this);
		this.#fd = nextFd;
		writerRegistry.register(this, nextFd, this);
		this.#setVersionProof(reboundProbe.currentProof, reboundProbe.bodyHasher);
		return {
			sizeBeforeWrite: reboundProbe.size,
			pinnedIdentity: reboundProbe.identity,
			bodyStart: reboundProbe.bodyStart,
			titleSlotSha256: reboundProbe.titleSlotSha256,
			bodyHasher: reboundProbe.bodyHasher,
		};
	}
	async append(line: string): Promise<void> {
		this.ensureOpen();
		const writeLocked = (): void => {
			try {
				// A post-rename or in-place-truncated append must not silently write
				// to a displaced or erased inode. This observation cannot serialize
				// arbitrary concurrent OS writers.
				const { sizeBeforeWrite, pinnedIdentity, bodyStart, titleSlotSha256, bodyHasher } =
					this.#rebindAfterReplacement();
				const buf = Buffer.from(line, "utf-8");
				let offset = 0;
				while (offset < buf.length) {
					const written = fs.writeSync(this.#fd, buf, offset, buf.length - offset);
					if (written === 0) {
						throw new Error("Short write");
					}
					offset += written;
				}
				this.#hasAppendedToPinnedJournal = true;
				const afterStat = fs.fstatSync(this.#fd);
				// New append-mode files have no header at open. Capture the first
				// complete session header after writing it; otherwise a foreign
				// in-place rewrite before the next append could become the first ID
				// we ever pin, silently claiming the unrelated session.
				if (this.#appendMode && !this.#sessionIdAtOpen) {
					this.#sessionIdAtOpen = openedJournalSessionId(this.#path, this.#fd);
				}
				if (this.#appendMode && buf.length > 0) {
					if (sizeBeforeWrite === 0) {
						if (!isTitleSlotLine(line)) {
							const probed = probeOpenedJournal(this.#path, this.#fd, {
								captureProof: true,
								captureHasher: true,
							});
							if (probed?.currentProof) this.#setVersionProof(probed.currentProof, probed.bodyHasher);
						}
					} else if (afterStat.size === sizeBeforeWrite + buf.length) {
						if (bodyHasher) {
							bodyHasher.update(buf);
							this.#setVersionProof(
								{
									size: afterStat.size,
									bodyStart,
									bodySha256: bodyHasher.copy().digest("hex"),
									titleSlotSha256,
									sessionId: this.#sessionIdAtOpen,
									identity: pinnedIdentity,
									ctimeMs: afterStat.ctimeMs,
									mtimeMs: afterStat.mtimeMs,
								},
								bodyHasher,
							);
						} else if (sizeBeforeWrite === bodyStart) {
							const hasher = createHash("sha256");
							hasher.update(buf);
							this.#setVersionProof(
								{
									size: afterStat.size,
									bodyStart,
									bodySha256: hasher.copy().digest("hex"),
									titleSlotSha256,
									sessionId: this.#sessionIdAtOpen,
									identity: pinnedIdentity,
									ctimeMs: afterStat.ctimeMs,
									mtimeMs: afterStat.mtimeMs,
								},
								hasher,
							);
						} else {
							const probed = probeOpenedJournal(this.#path, this.#fd, {
								captureProof: true,
								captureHasher: true,
							});
							if (probed?.currentProof) this.#setVersionProof(probed.currentProof, probed.bodyHasher);
						}
					} else if (afterStat.size > sizeBeforeWrite + buf.length) {
						const probed = probeOpenedJournal(this.#path, this.#fd, {
							captureProof: true,
							captureHasher: true,
						});
						if (probed?.currentProof) this.#setVersionProof(probed.currentProof, probed.bodyHasher);
					} else {
						throw new SessionJournalIntegrityError(
							this.#path,
							`Session writer detected concurrent same-inode truncation during append (${afterStat.size} < ${sizeBeforeWrite + buf.length} bytes)`,
						);
					}
				}
			} catch (err) {
				throw this.recordError(err);
			}
		};
		const canonical = path.resolve(this.#path);
		if (
			(inProcessJournalQueues.has(canonical) && !journalLockStorage.getStore()?.has(canonical)) ||
			this.#pendingAppendCount > 0
		) {
			this.#pendingAppendCount++;
			const next = this.#pendingAppends.then(
				() =>
					withJournalLock(this.#path, async () => {
						writeLocked();
					}),
				() =>
					withJournalLock(this.#path, async () => {
						writeLocked();
					}),
			);
			this.#pendingAppends = next.catch(() => {});
			try {
				await next;
			} finally {
				this.#pendingAppendCount--;
			}
			return;
		}
		appendInJournalBatch(canonical, writeLocked);
	}

	override async flush(): Promise<void> {
		await this.#pendingAppends;
		this.ensureNoError();
	}
	async sync(): Promise<void> {
		await this.flush();
		try {
			// A peer may replace the journal after our last append. fsync of the
			// displaced inode still succeeds, but cannot acknowledge the journal
			// currently reachable at this pathname. Unlike append(), do NOT
			// rebind here: already written lines could remain only on the old inode.
			const pinnedIdentity = fileObjectIdentity(fs.fstatSync(this.#fd));
			const assertCurrentTarget = (forceFullVerify: boolean): void => {
				const pinnedStat = fs.fstatSync(this.#fd);
				const entry = fs.lstatSync(this.#path);
				if (!entry.isFile() || entry.isSymbolicLink() || fileObjectIdentity(entry) !== pinnedIdentity) {
					throw new Error("Session writer target changed before durable sync");
				}
				if (this.#versionProof) {
					if (this.#versionProof.identity !== undefined && pinnedIdentity !== this.#versionProof.identity) {
						throw new Error("Session writer target was replaced before durable sync");
					}
					if (!forceFullVerify && matchesProofMetadata(pinnedStat, pinnedIdentity, this.#versionProof)) {
						return;
					}
					const probe = probeOpenedJournal(this.#path, this.#fd, {
						expectedVersion: this.#versionProof,
						captureHasher: this.#appendMode,
					});
					const afterProbe = fs.lstatSync(this.#path);
					if (
						!afterProbe.isFile() ||
						afterProbe.isSymbolicLink() ||
						fileObjectIdentity(afterProbe) !== pinnedIdentity
					) {
						throw new Error("Session writer target changed before durable sync");
					}
					this.#assertVersionProof(probe);
					if (probe?.proofStatus === "valid" && probe.bodyHasher) {
						this.#setVersionProof(
							{
								size: probe.size,
								bodyStart: this.#versionProof.bodyStart,
								bodySha256: probe.bodyHasher.copy().digest("hex"),
								titleSlotSha256: probe.titleSlotSha256 ?? this.#versionProof.titleSlotSha256,
								sessionId: this.#versionProof.sessionId ?? probe.sessionId ?? this.#sessionIdAtOpen,
								identity: pinnedIdentity,
								ctimeMs: probe.ctimeMs,
								mtimeMs: probe.mtimeMs,
							},
							probe.bodyHasher,
						);
					}
				}
			};
			assertCurrentTarget(true);
			fs.fsyncSync(this.#fd);
			// Detect replacement or concurrent modification during fsync without
			// repeating a full-prefix hash when stat metadata is unchanged.
			assertCurrentTarget(false);
		} catch (error) {
			throw this.recordError(error);
		}
	}

	async close(): Promise<void> {
		if (this.#closePromise) {
			await this.#closePromise;
			return;
		}
		if (this.isClosed) return;
		this.markClosed();
		this.#closePromise = (async () => {
			await this.#pendingAppends;
			// Unregister from finalization - we're closing properly
			writerRegistry.unregister(this);
			try {
				fs.closeSync(this.#fd);
			} catch (err) {
				const error = this.recordError(err);
				logger.warn("Could not close the session file cleanly; the transcript may be missing its last writes", {
					error: error.message,
					fix: "Check that the session directory is writable and not out of space. The session's earlier messages are unaffected.",
				});
			}
		})();
		await this.#closePromise;
	}
}

// Only a writer that ignores the journal lock can append after staging starts.
// Limit that exceptional synchronous work. If it exceeds the limit, keep the original.
const MAX_LATE_JOURNAL_BYTES = 1 << 20;
const strictReplayDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

interface StagedPublishScope {
	readonly tempPath: string;
	readonly targetPath: string;
	readonly identity: string | undefined;
	readonly expectedDiskSize: number | null | undefined;
	/**
	 * Byte offset in the original inode already accounted for by staging or a
	 * previous replay pass, preventing double-replay across EPERM retries.
	 */
	nextOffset: number;
	/** Set after EPERM move-aside moves the original inode to a backup path. */
	backupPath?: string;
}

interface ArtifactMerge {
	staged: Array<{ from: string; to: string; removed: boolean }>;
	created: string[];
	directories: string[];
	transcriptCopied: boolean;
	moved: Array<{ from: string; to: string }>;
	removed: string[];
	sequenceSourceDir?: string;
	createdSequenceInTarget?: string;
	removedSequence?: { dir: string; snapshot: RemovedArtifactStoreSequenceSnapshot };
}

export class FileSessionStorage implements SessionStorage {
	/**
	 * Paths already reported as unreachable, so a per-turn probe does not log per turn.
	 *
	 * Keyed by path rather than by a single flag: two different session files can be unreachable for two
	 * different reasons, and collapsing them would report the first and hide the second.
	 */
	readonly #reportedUnreachable = new Set<string>();
	#activePublishScope: StagedPublishScope | undefined;

	ensureDirSync(dir: string): void {
		if (!fs.existsSync(dir)) {
			fs.mkdirSync(dir, { recursive: true });
		}
	}

	/**
	 * Whether the path is there, and a REPORT when the honest answer is "cannot tell".
	 *
	 * This one method backs eight probes in `SessionManager`: whether the session file is there before a
	 * rewrite, whether a marker exists, whether an old file existed before a move, whether a draft is
	 * already written. `fs.existsSync` answers `false` for a path that exists and cannot be reached
	 * exactly as it does for one that is absent, so a session directory on a mount that has gone away, or
	 * whose permissions changed, made every one of those probes say "not there" and the session behave as
	 * though it had no history. Nothing failed, so nobody looked (Law 10).
	 *
	 * THE RETURN IS STILL `false`, DELIBERATELY, and that is the whole design of this change. Several
	 * callers WRITE on the false branch, and each needs its own decision about whether a wrong answer
	 * there is worse than failing: that is a per-site contract choice (`pathExistsOrThrow` is the shape
	 * for the ones that overwrite) and it is recorded as its own task rather than guessed at here, in
	 * session persistence, in one sweep. What this method can do safely today is stop the answer being
	 * SILENT. Reach is added; no caller's control flow changes.
	 *
	 * EVERY CALLER PASSES A FILE, which is what makes that last sentence true. `pathStateSync` answers
	 * `present` for any file it can stat, including one it could not open, so the boolean is identical to
	 * `existsSync`'s for a file. It is STRICTER for a directory, which `existsSync` calls present even when
	 * it cannot be traversed; that is the better answer, and no call site passes one today (all nine pass a
	 * session file, a marker, a draft or an old path). A future caller handing this a directory gets the
	 * stricter answer on purpose.
	 */
	existsSync(path: string): boolean {
		const state = pathStateSync(path);
		if (state === "unreadable" && !this.#reportedUnreachable.has(path)) {
			this.#reportedUnreachable.add(path);
			reportFault({
				source: "session",
				text: `${path} exists but could not be reached, so this session is being treated as though it were not there. Check the directory's permissions and whether its filesystem is mounted.`,
				context: { path },
			});
		}
		if (state === "present") this.#reportedUnreachable.delete(path);
		return state === "present";
	}

	/** The filesystem's own three answers, reported the same way as {@link existsSync}. */
	existsStateSync(path: string): PathState {
		const state = pathStateSync(path);
		if (state === "unreadable" && !this.#reportedUnreachable.has(path)) {
			this.#reportedUnreachable.add(path);
			reportFault({
				source: "session",
				text: `${path} exists but could not be reached, so what it holds is unknown. Check the directory's permissions and whether its filesystem is mounted.`,
				context: { path },
			});
		}
		if (state === "present") this.#reportedUnreachable.delete(path);
		return state;
	}
	#assertExpectedDiskSize(fpath: string, expectedDiskSize: number | null | undefined, statPath = fpath): void {
		if (expectedDiskSize === undefined) return;
		let actualSize: number | null;
		try {
			actualSize = fs.statSync(statPath).size;
		} catch (error) {
			if (!isEnoent(error)) throw error;
			actualSize = null;
		}
		if (actualSize !== expectedDiskSize) {
			throw new SessionWriteConflictError(fpath, expectedDiskSize, actualSize);
		}
	}

	writeTextSync(fpath: string, body: SessionFileBody, options?: WriteTextAtomicOptions): void {
		withJournalLockSync(fpath, () => {
			const dir = path.dirname(fpath);
			this.ensureDirSync(dir);
			const tempPath = path.join(dir, `.${path.basename(fpath)}.${Snowflake.next()}.tmp`);
			let guardRejected = false;
			const commitGuard = (sourcePath?: string): boolean => {
				const allowed = options?.commitGuard?.(sourcePath) ?? true;
				if (!allowed) guardRejected = true;
				return allowed;
			};
			try {
				const publishScope = this.#captureStagedPublishScope(
					fpath,
					tempPath,
					options?.sourceSnapshot,
					options?.expectedDiskSize,
				);
				const strictExpectedDiskSize =
					options?.expectedDiskSize !== undefined &&
					(options.sourceSnapshot === undefined || publishScope === undefined)
						? options.expectedDiskSize
						: undefined;
				writeChunksSync(tempPath, body);
				if (!commitGuard()) throw new Error("Original journal changed before synchronous publication");
				if (strictExpectedDiskSize !== undefined) {
					this.#assertExpectedDiskSize(fpath, strictExpectedDiskSize);
				}
				this.#withStagedPublishScope(publishScope, () => {
					try {
						this.renameSync(tempPath, fpath);
					} catch (renameError) {
						if (!hasFsCode(renameError, "EPERM")) throw renameError;
						// Never truncate the previous journal when replacement is refused.
						// The existing staged-file fallback preserves or restores its backup.
						this.#replaceSessionFileAfterEpermSync(
							tempPath,
							fpath,
							renameError,
							options?.commitGuard ? commitGuard : undefined,
							strictExpectedDiskSize,
						);
						if (guardRejected) throw new Error("Original journal changed before synchronous publication");
					}
				});
			} catch (err) {
				try {
					if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
				} catch (cleanupErr) {
					if (!isEnoent(cleanupErr)) {
						logger.warn("Failed to remove session rewrite temp file", {
							sessionFile: fpath,
							tempPath,
							error: toError(cleanupErr).message,
						});
					}
				}
				throw toError(err);
			}
		});
	}

	async updateSessionTitle(fpath: string, update: SessionTitleUpdate): Promise<void> {
		await withJournalLock(fpath, async () => {
			const fd = fs.openSync(fpath, "r+");
			try {
				const buf = Buffer.from(serializeTitleSlot(update), "utf-8");
				let offset = 0;
				while (offset < buf.length) {
					const written = fs.writeSync(fd, buf, offset, buf.length - offset, offset);
					if (written === 0) {
						throw new Error("Short write");
					}
					offset += written;
				}
			} catch (err) {
				throw toError(err);
			} finally {
				fs.closeSync(fd);
			}
		});
	}

	statSync(path: string): SessionStorageStat {
		const stats = fs.statSync(path);
		return {
			size: stats.size,
			mtimeMs: stats.mtimeMs,
			mtime: stats.mtime,
			ctimeMs: stats.ctimeMs,
			identity: fileObjectIdentity(stats),
		};
	}

	/**
	 * Files in `dir` matching `pattern`, or an empty list.
	 *
	 * A directory that is not there yet is genuinely empty and stays quiet. Anything else is reported:
	 * callers read this as "these are all the session files", so an unreadable directory otherwise
	 * presents as a project with no sessions in it.
	 */
	listFilesSync(dir: string, pattern: string): string[] {
		try {
			return Array.from(new Bun.Glob(pattern).scanSync(dir)).map(name => path.join(dir, name));
		} catch (err) {
			if (isEnoent(err)) return [];
			logger.warn("Session directory could not be listed; its sessions are invisible to this run", {
				dir,
				pattern,
				error: toError(err).message,
			});
			return [];
		}
	}

	listFilesRecursiveSync(dir: string, pattern: string): string[] {
		try {
			return Array.from(new Bun.Glob(`**/${pattern}`).scanSync(dir)).map(name => path.join(dir, name));
		} catch (err) {
			if (isEnoent(err)) return [];
			logger.warn("Session directory tree could not be listed; some sessions are invisible to this run", {
				dir,
				pattern,
				error: toError(err).message,
			});
			return [];
		}
	}

	async exists(path: string): Promise<boolean> {
		try {
			await fs.promises.access(path);
			return true;
		} catch (err) {
			if (isEnoent(err)) return false;
			throw err;
		}
	}

	async readText(path: string): Promise<string> {
		const text = await fsp.readFile(path, "utf8");
		return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
	}

	async readTextStrict(path: string): Promise<string> {
		// Default UTF-8 text decoding replaces malformed bytes with U+FFFD, which
		// would silently change an independently written journal during a repair.
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await fs.promises.readFile(path));
	}

	readTextSyncStrict(path: string): string | undefined {
		try {
			return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(path));
		} catch (err) {
			if (isEnoent(err)) return undefined;
			throw toError(err);
		}
	}

	readTextSync(path: string): string | undefined {
		try {
			return fs.readFileSync(path, "utf-8");
		} catch (err) {
			if (isEnoent(err)) return undefined;
			throw toError(err);
		}
	}

	/**
	 * On Windows a rename over a path fails while another handle holds the file open, unless every
	 * holder shares delete access, which this process cannot promise for the handles antivirus and
	 * indexers open. Holding a read handle there would turn each republish into the EPERM fallback,
	 * so the pin is POSIX only.
	 */
	openPinnedReaderSync(path: string): PinnedSessionReader | undefined {
		if (process.platform === "win32") return undefined;
		const fd = fs.openSync(path, "r");
		try {
			const stats = fs.fstatSync(fd);
			return new FilePinnedSessionReader(fd, fileObjectIdentity(stats));
		} catch (err) {
			fs.closeSync(fd);
			throw toError(err);
		}
	}

	async readTextSlices(path: string, prefixBytes: number, suffixBytes: number): Promise<[string, string]> {
		return peekFileEnds(path, prefixBytes, suffixBytes, (head, tail) => [
			utf8Decoder.decode(head),
			utf8Decoder.decode(tail),
		]);
	}

	async writeText(path: string, content: string): Promise<void> {
		await Bun.write(path, content, { createPath: true });
	}

	async writeTextAtomic(fpath: string, body: SessionFileBody, options?: WriteTextAtomicOptions): Promise<void> {
		await withJournalLock(
			fpath,
			async () => {
				const dir = path.resolve(fpath, "..");
				const tempPath = stagingPath(fpath);
				await fs.promises.mkdir(dir, { recursive: true });
				let publishScope: StagedPublishScope | undefined;
				try {
					publishScope = this.#captureStagedPublishScope(
						fpath,
						tempPath,
						options?.sourceSnapshot,
						options?.expectedDiskSize,
					);
					await writeChunks(tempPath, body, options?.stagingSignal);
				} catch (err) {
					discardTemp(tempPath, fpath);
					if (options?.stagingSignal?.aborted && Object.is(err, options.stagingSignal.reason)) throw err;
					throw toError(err);
				}
				await this.#publishStaged(tempPath, fpath, options, publishScope);
			},
			options?.stagingSignal,
		);
	}
	/**
	 * A head as long as the bytes it replaces is written over a copy of the file, which is a reflink
	 * where the filesystem supports one (btrfs, XFS, APFS) and an in-kernel copy elsewhere, so the kept
	 * bytes never pass through this process. A head of another length moves every kept byte, which no
	 * reflink can express, so those bytes are copied through one reused buffer behind the new head.
	 */
	async rewriteTailAtomic(
		fpath: string,
		headBytes: number,
		keepBytes: number,
		head: string,
		tail: SessionFileBody,
		options?: WriteTextAtomicOptions,
	): Promise<void> {
		await withJournalLock(
			fpath,
			async () => {
				if (headBytes > keepBytes) {
					throw new Error(`A tail rewrite cannot replace ${headBytes} head bytes when it keeps only ${keepBytes}`);
				}
				const tempPath = stagingPath(fpath);
				const headLength = Buffer.byteLength(head, "utf-8");
				let publishScope: StagedPublishScope | undefined;
				try {
					publishScope = this.#captureStagedPublishScope(
						fpath,
						tempPath,
						options?.sourceSnapshot,
						options?.expectedDiskSize,
					);
					const strictExpectedDiskSize =
						options?.expectedDiskSize !== undefined &&
						(options.sourceSnapshot === undefined || publishScope === undefined)
							? options.expectedDiskSize
							: undefined;
					if (strictExpectedDiskSize !== undefined && (!options?.commitGuard || options.commitGuard())) {
						this.#assertExpectedDiskSize(fpath, strictExpectedDiskSize);
					}
					const signal = options?.stagingSignal;
					signal?.throwIfAborted();
					// On Windows a full copyFile cannot observe cancellation. Keep
					// the reflink fast path elsewhere and copy cancellable ranges here.
					let inPlace = headLength === headBytes && !(signal && process.platform === "win32");
					if (inPlace) {
						try {
							await fs.promises.copyFile(
								fpath,
								tempPath,
								signal ? fs.constants.COPYFILE_FICLONE_FORCE : fs.constants.COPYFILE_FICLONE,
							);
						} catch (error) {
							if (options?.expectedDiskSize !== undefined && isEnoent(error)) {
								throw new SessionWriteConflictError(fpath, options.expectedDiskSize, null);
							}
							// A best-effort clone can silently copy the entire journal.
							// Use a bounded copy if this volume cannot clone it.
							if (
								!signal ||
								!["ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EINVAL", "EXDEV", "ENOTTY"].some(code =>
									hasFsCode(error, code),
								)
							)
								throw error;
							inPlace = false;
						}
					}
					const handle = await fs.promises.open(tempPath, inPlace ? "r+" : "w");
					try {
						if (inPlace) {
							const { size } = await handle.stat();
							if (size < keepBytes) {
								if (options?.expectedDiskSize !== undefined) {
									throw new SessionWriteConflictError(fpath, options.expectedDiskSize, size);
								}
								throw keptBytesMissing(size, keepBytes);
							}
							await handle.truncate(keepBytes);
						} else {
							await copyRange(
								fpath,
								handle,
								headBytes,
								keepBytes,
								headLength,
								options?.expectedDiskSize,
								signal,
							);
						}
						signal?.throwIfAborted();
						await writeTextAt(handle, tempPath, head, 0);
						let position = keepBytes - headBytes + headLength;
						for (const chunk of sessionBodyChunks(tail)) {
							signal?.throwIfAborted();
							position += await writeTextAt(handle, tempPath, chunk, position);
						}
						signal?.throwIfAborted();
						await flushStaged(handle);
					} finally {
						await handle.close();
					}
				} catch (err) {
					discardTemp(tempPath, fpath);
					if (options?.stagingSignal?.aborted && Object.is(err, options.stagingSignal.reason)) throw err;
					throw toError(err);
				}
				await this.#publishStaged(tempPath, fpath, options, publishScope);
			},
			options?.stagingSignal,
		);
	}

	snapshotJournal(file: string): JournalSnapshot | null {
		const stats = fs.lstatSync(file, { throwIfNoEntry: false });
		if (!stats) return null;
		if (!stats.isFile()) throw new Error(`Session journal is not a regular file: ${file}`);
		return {
			identity: fileObjectIdentity(stats),
			size: stats.size,
			ctimeMs: stats.ctimeMs,
			mtimeMs: stats.mtimeMs,
		};
	}

	probeJournalVersionSync(fpath: string): JournalVersionProof | undefined {
		let readFd: number | undefined;
		try {
			readFd = fs.openSync(
				fpath,
				fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
			);
			const probe = probeJournalFd(readFd, { captureProof: true, captureHasher: true });
			if (!probe?.currentProof) return undefined;
			const after = fs.lstatSync(fpath);
			if (
				!after.isFile() ||
				after.isSymbolicLink() ||
				fileObjectIdentity(after) !== probe.identity ||
				after.size !== probe.size
			) {
				return undefined;
			}
			return probe.currentProof;
		} catch (error) {
			if (isTransientVerificationIoError(error)) throw error;
			return undefined;
		} finally {
			if (readFd !== undefined) fs.closeSync(readFd);
		}
	}

	verifyJournalVersionSync(
		fpath: string,
		expectedVersion: JournalVersionProof,
		options?: { verifyTitleSlot?: boolean },
	): JournalVersionCheckResult {
		const before = fs.lstatSync(fpath, { throwIfNoEntry: false });
		if (!before) return "absent";
		if (!before.isFile() || before.isSymbolicLink()) return "unreadable";
		const beforeIdentity = fileObjectIdentity(before);
		if (expectedVersion.identity !== undefined && beforeIdentity !== expectedVersion.identity) {
			return "different-inode";
		}
		let readFd: number | undefined;
		try {
			readFd = fs.openSync(
				fpath,
				fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
			);
			const probe = probeJournalFd(readFd, {
				expectedIdentity: beforeIdentity,
				expectedVersion,
				verifyTitleSlot: options?.verifyTitleSlot,
			});
			const after = fs.lstatSync(fpath, { throwIfNoEntry: false });
			if (!after) return "absent";
			if (!after.isFile() || after.isSymbolicLink()) return "unreadable";
			const afterIdentity = fileObjectIdentity(after);
			if (afterIdentity !== beforeIdentity) {
				return expectedVersion.identity !== undefined && afterIdentity !== expectedVersion.identity
					? "different-inode"
					: "unreadable";
			}
			if (!probe) return "unreadable";
			if (expectedVersion.sessionId && probe.size > 0 && probe.sessionId !== expectedVersion.sessionId) {
				return "header-mismatch";
			}
			if (probe.proofStatus === "valid") return "valid";
			if (probe.proofStatus === "truncated") return "truncated";
			if (probe.proofStatus === "modified") return "modified";
			return "unreadable";
		} catch (error) {
			if (isEnoent(error)) return "absent";
			if (isTransientVerificationIoError(error)) throw error;
			return "unreadable";
		} finally {
			if (readFd !== undefined) fs.closeSync(readFd);
		}
	}

	/** Without a prior refresh, use the journal boundary just before staging. */
	#captureStagedPublishScope(
		targetPath: string,
		tempPath: string,
		sourceSnapshot: JournalSnapshot | null | undefined,
		expectedDiskSize: number | null | undefined,
	): StagedPublishScope | undefined {
		if (!isSessionFileName(targetPath)) return undefined;
		const snapshot = sourceSnapshot === undefined ? this.snapshotJournal(targetPath) : sourceSnapshot;
		return {
			tempPath,
			targetPath,
			identity: snapshot?.identity,
			expectedDiskSize,
			nextOffset: snapshot?.size ?? 0,
		};
	}

	#withStagedPublishScope<T>(scope: StagedPublishScope | undefined, fn: () => T): T {
		if (scope === undefined && this.#activePublishScope === undefined) return fn();
		const previous = this.#activePublishScope;
		this.#activePublishScope = scope;
		try {
			return fn();
		} finally {
			this.#activePublishScope = previous;
		}
	}

	/** Make a fully written temp file the file at `fpath`, or discard it. */
	async #publishStaged(
		tempPath: string,
		fpath: string,
		options?: WriteTextAtomicOptions,
		publishScope?: StagedPublishScope,
	): Promise<void> {
		const guard = options?.commitGuard;
		const strictExpectedDiskSize =
			options?.expectedDiskSize !== undefined && (options.sourceSnapshot === undefined || publishScope === undefined)
				? options.expectedDiskSize
				: undefined;
		let published: boolean;
		try {
			try {
				published = await retryWindowsRename(() => {
					options?.stagingSignal?.throwIfAborted();
					// Never yield between checking the guard and renaming.
					if (guard && !guard()) return false;
					if (strictExpectedDiskSize !== undefined) {
						this.#assertExpectedDiskSize(fpath, strictExpectedDiskSize);
					}
					this.#withStagedPublishScope(publishScope, () => this.renameSync(tempPath, fpath));
					return true;
				}, options?.stagingSignal);
			} catch (error) {
				if (options?.stagingSignal?.aborted && Object.is(error, options.stagingSignal.reason)) throw error;
				if (!hasFsCode(error, "EPERM")) throw toError(error);
				options?.stagingSignal?.throwIfAborted();
				published =
					(!guard || guard()) &&
					this.#withStagedPublishScope(publishScope, () =>
						this.#replaceSessionFileAfterEpermSync(tempPath, fpath, error, guard, strictExpectedDiskSize),
					);
			}
		} catch (error) {
			discardTemp(tempPath, fpath);
			throw error;
		}
		if (!published) {
			discardTemp(tempPath, fpath);
			return;
		}
		// The replacement is already visible. A sync failure must not enter the rename fallback.
		if (os.platform() === "win32") {
			// Sync the published file too: renameSync can replay appends after the staged flush.
			const fd = fs.openSync(fpath, "r+");
			try {
				fs.fsyncSync(fd);
			} finally {
				fs.closeSync(fd);
			}
		} else {
			fsyncDirEntrySync(path.dirname(fpath), { required: true });
		}
	}

	/**
	 * Sync rename hook. Split from `rename` so `writeTextAtomic` can perform its
	 * guard-then-publish step without a yield, and so tests can inject
	 * Windows-style EPERM at the sync layer used by the atomic path.
	 */
	renameSync(source: string, target: string): void {
		withJournalLockSync(target, () => {
			const scope = this.#activePublishScope;
			if (scope?.tempPath === source && scope.targetPath === target) {
				this.#prepareStagedJournalPublish(scope);
			}
			if (os.platform() === "win32") windowsWriteThroughRenameSync(source, target);
			else fs.renameSync(source, target);
		});
	}

	/** The common case checks only a stat. Never reread the staged body or the old journal. */
	#prepareStagedJournalPublish(scope: StagedPublishScope): void {
		if (scope.backupPath && fs.lstatSync(scope.targetPath, { throwIfNoEntry: false })) {
			throw new Error(
				`Session journal reappeared during EPERM replacement; original retained at ${scope.backupPath}`,
			);
		}
		const original = scope.backupPath ?? scope.targetPath;
		const stats = fs.lstatSync(original, { throwIfNoEntry: false });
		if (!stats && !scope.identity) return;
		if (!stats?.isFile() || fileObjectIdentity(stats) !== scope.identity || stats.size < scope.nextOffset) {
			if (scope.expectedDiskSize !== undefined) {
				throw new SessionWriteConflictError(
					scope.targetPath,
					scope.expectedDiskSize,
					stats?.isFile() ? stats.size : null,
				);
			}
			throw new Error(`Session journal was replaced or truncated during publication: ${original}`);
		}
		if (stats.size === scope.nextOffset) return;
		this.#replayAppendedTailBytes(scope, original);
	}

	#replayAppendedTailBytes(scope: StagedPublishScope, original: string): void {
		const start = Math.max(0, scope.nextOffset - 1);
		const fd = fs.openSync(
			original,
			fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
		);
		try {
			const stats = fs.fstatSync(fd);
			const length = stats.size - start;
			if (!stats.isFile() || fileObjectIdentity(stats) !== scope.identity || stats.size < scope.nextOffset) {
				throw new Error(`Session journal changed during appended-byte replay: ${original}`);
			}
			if (stats.size === scope.nextOffset) return;
			if (length > MAX_LATE_JOURNAL_BYTES) {
				throw new Error(`Too many bytes appended during session journal publication: ${original}`);
			}
			const tail = Buffer.allocUnsafe(length);
			for (let offset = 0; offset < length; ) {
				const bytes = fs.readSync(fd, tail, offset, length - offset, start + offset);
				if (bytes === 0) throw new Error(`Short read during session journal publication: ${original}`);
				offset += bytes;
			}
			if ((scope.nextOffset > 0 && tail[0] !== 10) || tail[length - 1] !== 10) {
				throw new Error(`Incomplete session journal record during publication: ${original}`);
			}
			const lines = [];
			for (let from = scope.nextOffset - start; from < length; ) {
				const to = tail.indexOf(10, from);
				try {
					const line = strictReplayDecoder.decode(tail.subarray(from, to));
					const record = JSON.parse(line) as { type?: unknown; reason?: unknown } | null;
					if (
						record &&
						typeof record === "object" &&
						!Array.isArray(record) &&
						!(record.type === "session_lifecycle" && record.reason === "session_switched")
					) {
						lines.push(line);
					}
				} catch {
					// Ordinary malformed rows are skipped, but dropping a misencoded
					// receipt could leave a conflicting copy as the only surviving one.
					const raw = tail.toString("utf8", from, to);
					if (hasInvalidLaunchGrantEncoding(raw, tail, from, to)) {
						let value: unknown;
						try {
							value = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
						} catch {
							// The bytes do not decode to a receipt record.
						}
						if (isSubagentLaunchGrantRecord(value)) {
							throw new Error("Cannot rewrite session journal with invalid launch grant encoding");
						}
					}
				}
				from = to + 1;
			}
			if (lines.length > 0) fs.appendFileSync(scope.tempPath, `${lines.join("\n")}\n`);
			const after = fs.lstatSync(original);
			if (fileObjectIdentity(after) !== scope.identity || after.size !== stats.size) {
				throw new Error(`Session journal changed during appended-byte replay: ${original}`);
			}
			// A Windows move-aside can retry publication. Do not replay these rows twice.
			scope.nextOffset = stats.size;
		} finally {
			fs.closeSync(fd);
		}
	}

	async withJournalLock<T>(filePath: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
		return withJournalLock(filePath, fn, signal);
	}

	withJournalLockSync<T>(filePath: string, fn: () => T): T {
		return withJournalLockSync(filePath, fn);
	}

	#replaceSessionFileAfterEpermSync(
		tempPath: string,
		targetPath: string,
		renameError: unknown,
		commitGuard?: (sourcePath?: string) => boolean,
		strictExpectedDiskSize?: number | null,
	): boolean {
		// If replacement consumed the staged name before reporting failure, leave the target alone.
		if (this.existsStateSync(tempPath) !== "present") throw toError(renameError);
		const dir = path.resolve(targetPath, "..");
		const backupPath = path.join(dir, sessionBackupName(path.basename(targetPath), Snowflake.next()));
		try {
			this.renameSync(targetPath, backupPath);
		} catch (moveAsideError) {
			if (isEnoent(moveAsideError)) {
				if (commitGuard && !commitGuard()) {
					discardTemp(tempPath, targetPath);
					return false;
				}
				if (strictExpectedDiskSize !== undefined && strictExpectedDiskSize !== null) {
					discardTemp(tempPath, targetPath);
					throw new SessionWriteConflictError(targetPath, strictExpectedDiskSize, null);
				}
				this.renameSync(tempPath, targetPath);
				return true;
			}
			throw toError(renameError);
		}
		const scope = this.#activePublishScope;
		if (scope?.tempPath === tempPath && scope.targetPath === targetPath) scope.backupPath = backupPath;
		// Another writer may publish a new journal at targetPath after we move
		// its old inode aside. Even an unchanged backup cannot authorize replacing
		// that new journal: retain both files and report the conflict for recovery.
		// This check is not an atomic cross-process CAS with the later rename.
		if (this.existsStateSync(targetPath) !== "absent") {
			throw new Error(`Session journal reappeared during EPERM replacement; original retained at ${backupPath}`);
		}
		// The original journal now lives at backupPath. Give the guard that
		// original-object path so version checks remain meaningful on Windows
		// rather than treating our own EPERM move-aside as a foreign deletion.
		if (commitGuard && !commitGuard(backupPath)) {
			// A concurrent synchronous rewrite published a fresh body between the
			// move-aside and this point. Restore the moved-aside file so we do
			// not overwrite it with our staged (stale) body, and drop the temp
			// so `writeTextAtomic`'s "discard on abandon" contract holds.
			// A foreign writer can reclaim the vacated pathname after the first
			// existence check. Never restore our backup over its new journal.
			if (this.existsStateSync(targetPath) !== "absent") {
				throw new Error(`Session journal reappeared during EPERM rollback; original retained at ${backupPath}`);
			}
			try {
				this.renameSync(backupPath, targetPath);
			} catch (restoreErr) {
				logger.warn("Failed to restore backup after commitGuard rejection", {
					sessionFile: targetPath,
					backupPath,
					error: toError(restoreErr).message,
				});
			}
			discardTemp(tempPath, targetPath);
			return false;
		}
		if (strictExpectedDiskSize !== undefined) {
			let actualSize: number | null;
			try {
				actualSize = fs.statSync(backupPath).size;
			} catch (error) {
				if (!isEnoent(error)) throw error;
				actualSize = null;
			}
			if (actualSize !== strictExpectedDiskSize) {
				if (this.existsStateSync(targetPath) !== "absent") {
					throw new Error(`Session journal reappeared during EPERM rollback; original retained at ${backupPath}`);
				}
				try {
					this.renameSync(backupPath, targetPath);
				} catch (restoreErr) {
					const restoreError = toError(restoreErr);
					logger.warn("Failed to restore backup after expectedDiskSize rejection", {
						sessionFile: targetPath,
						backupPath,
						error: restoreError.message,
					});
					discardTemp(tempPath, targetPath);
					throw new Error(
						`Failed to restore session journal after EPERM size conflict (rollback: ${restoreError.message}); original retained at ${backupPath}`,
						{ cause: restoreErr },
					);
				}
				discardTemp(tempPath, targetPath);
				throw new SessionWriteConflictError(targetPath, strictExpectedDiskSize, actualSize);
			}
		}
		try {
			this.renameSync(tempPath, targetPath);
		} catch (replaceError) {
			// The failed retry does not authorize discarding a journal another
			// writer published at the vacated path. This observation is not CAS.
			if (this.existsStateSync(targetPath) !== "absent") {
				throw new Error(
					`Session journal reappeared after failed EPERM replacement; original retained at ${backupPath}`,
					{ cause: toError(replaceError) },
				);
			}
			try {
				this.renameSync(backupPath, targetPath);
			} catch (rollbackErr) {
				const rollbackError = toError(rollbackErr);
				throw new Error(
					`Failed to replace session file after EPERM (original: ${toError(renameError).message}; retry: ${
						toError(replaceError).message
					}; rollback: ${rollbackError.message})`,
					{ cause: toError(renameError) },
				);
			}
			throw toError(replaceError);
		}
		try {
			fs.unlinkSync(backupPath);
		} catch (err) {
			if (!isEnoent(err)) {
				logger.warn("Failed to remove session rewrite backup", {
					sessionFile: targetPath,
					backupPath,
					error: toError(err).message,
				});
			}
		}
		return true;
	}

	renameEntry(from: string, to: string): Promise<void> {
		return fsp.rename(from, to);
	}

	linkEntry(from: string, to: string): Promise<void> {
		return fsp.link(from, to);
	}

	copyEntry(from: string, to: string): Promise<void> {
		return fsp.copyFile(from, to, fs.constants.COPYFILE_EXCL);
	}

	async #publishTranscript(source: string, target: string): Promise<void> {
		const temp = path.join(path.dirname(target), `.${randomUUID()}.tmp`);
		await this.copyEntry(source, temp);
		try {
			const handle = await fsp.open(temp, "r+");
			try {
				await flushStaged(handle);
			} finally {
				await handle.close();
			}
			await this.renameEntry(temp, target);
		} catch (error) {
			await fsp.unlink(temp);
			throw error;
		}
	}

	async rename(sourcePath: string, nextPath: string, merge?: ArtifactMerge): Promise<void> {
		try {
			await withJournalLocks([sourcePath, nextPath], async () => {
				try {
					await this.renameEntry(sourcePath, nextPath);
				} catch (error) {
					if (!hasFsCode(error, "EXDEV") || !(await fsp.lstat(sourcePath)).isFile()) throw error;
					await this.#publishTranscript(sourcePath, nextPath);
					if (merge) merge.transcriptCopied = true;
					else await fsp.unlink(sourcePath);
				}
			});
		} catch (err) {
			throw toError(err);
		}
	}

	async #createArtifactDirectory(target: string, merge: ArtifactMerge): Promise<void> {
		try {
			await fsp.mkdir(target);
			merge.created.push(target);
		} catch (error) {
			if (!hasFsCode(error, "EEXIST") || !(await fsp.lstat(target)).isDirectory()) throw error;
		}
	}

	async #relocateArtifactsDirectory(source: string, target: string, merge: ArtifactMerge): Promise<void> {
		try {
			await this.rename(source, target);
			return;
		} catch (error) {
			if (isEnoent(error) && !fs.lstatSync(source, { throwIfNoEntry: false })) return;
			if (hasFsCode(error, "EXDEV")) {
				await this.#createArtifactDirectory(target, merge);
			} else if (
				!["EEXIST", "ENOTEMPTY", "EPERM", "EISDIR", "ENOTDIR", "EACCES"].some(code => hasFsCode(error, code))
			) {
				throw error;
			}
			if (!fs.lstatSync(target, { throwIfNoEntry: false })?.isDirectory()) throw error;
		}
		await this.#assertNoDestinationSymlinks(source, target, true);
		await this.#mergeDirectoryInto(source, target, merge, true);
		const sequenceMerge = mergeArtifactStoreMetadata(source, target);
		if (sequenceMerge.sourceHadMetadata) {
			merge.sequenceSourceDir = source;
		}
		if (sequenceMerge.merged && merge.created.includes(target)) {
			merge.createdSequenceInTarget = target;
		}
	}

	async #assertNoDestinationSymlinks(source: string, target: string, isRoot = false): Promise<void> {
		if (!(await fsp.lstat(source)).isDirectory() || !(await fsp.lstat(target)).isDirectory()) {
			throw new Error("Artifact merge requires real directories");
		}
		for (const name of await fsp.readdir(source)) {
			if (isRoot && name.startsWith(".artifact-sequence.lock")) continue;
			const to = path.join(target, name);
			const destination = fs.lstatSync(to, { throwIfNoEntry: false });
			if (destination?.isSymbolicLink()) throw new Error("Refusing to merge artifacts through a symlink");
			const from = path.join(source, name);
			if (destination?.isDirectory() && (await fsp.lstat(from)).isDirectory()) {
				await this.#assertNoDestinationSymlinks(from, to, false);
			}
		}
	}

	async #mergeDirectoryInto(source: string, target: string, merge: ArtifactMerge, isRoot = false): Promise<void> {
		if (!(await fsp.lstat(source)).isDirectory() || !(await fsp.lstat(target)).isDirectory()) {
			throw new Error("Artifact merge requires real directories");
		}
		for (const name of await fsp.readdir(source)) {
			if (isRoot && isArtifactSequenceMetadataEntry(name)) continue;
			const from = path.join(source, name);
			const to = path.join(target, name);
			const destination = fs.lstatSync(to, { throwIfNoEntry: false });
			const entry = await fsp.lstat(from);
			if (destination?.isSymbolicLink() || entry.isSymbolicLink())
				throw new Error("Refusing to merge artifacts through a symlink");
			if (entry.isDirectory()) {
				if (!destination) {
					// Journal locks would claim a sibling artifact named <name>.lock.
					try {
						await this.renameEntry(from, to);
						merge.moved.push({ from, to });
						continue;
					} catch (error) {
						if (!hasFsCode(error, "EXDEV")) throw error;
					}
					await this.#createArtifactDirectory(to, merge);
				} else if (!destination.isDirectory()) continue;
				await this.#mergeDirectoryInto(from, to, merge, false);
			} else if (!destination) {
				if (!entry.isFile()) throw new Error("Expected a regular artifact file");
				// Neither link nor exclusive copy can overwrite a concurrent arrival.
				try {
					try {
						await this.linkEntry(from, to);
					} catch (error) {
						if (!hasFsCode(error, "EXDEV")) throw error;
						await this.copyEntry(from, to);
					}
				} catch (error) {
					if (hasFsCode(error, "EEXIST")) continue;
					throw error;
				}
				merge.staged.push({ from, to, removed: false });
			}
		}
		merge.directories.push(source);
	}

	async #removeStagedSources(merge: ArtifactMerge): Promise<void> {
		// All destination files exist before the first source file is removed.
		for (const file of merge.staged) {
			await fsp.unlink(file.from);
			file.removed = true;
		}
		for (const directory of merge.directories) {
			if (merge.sequenceSourceDir && directory === merge.sequenceSourceDir && !merge.removedSequence) {
				const snapshot = removeArtifactStoreSequenceMetadata(directory);
				if (snapshot.kind !== "absent") {
					merge.removedSequence = { dir: directory, snapshot };
				}
			}
			try {
				await fsp.rmdir(directory);
				merge.removed.push(directory);
			} catch (error) {
				// A collision leaves both copies intact.
				if (!hasFsCode(error, "ENOTEMPTY") && !hasFsCode(error, "EEXIST")) throw error;
			}
		}
	}

	async moveSessionWithArtifacts(sourcePath: string, targetPath: string): Promise<void> {
		const sourceArtifacts = sessionFileStem(sourcePath);
		const targetArtifacts = sessionFileStem(targetPath);
		const sessionPathChanged = path.resolve(sourcePath) !== path.resolve(targetPath);
		const artifactPathChanged = path.resolve(sourceArtifacts) !== path.resolve(targetArtifacts);
		this.ensureDirSync(path.dirname(targetPath));

		await withJournalLocks([sourcePath, targetPath], async () => {
			let sessionMoved = false;
			const merge: ArtifactMerge = {
				moved: [],
				removed: [],
				created: [],
				directories: [],
				staged: [],
				transcriptCopied: false,
			};
			try {
				if (sessionPathChanged && this.existsStateSync(sourcePath) !== "absent") {
					await this.rename(sourcePath, targetPath, merge);
					sessionMoved = true;
				}
				if (artifactPathChanged) await this.#relocateArtifactsDirectory(sourceArtifacts, targetArtifacts, merge);
				await this.#removeStagedSources(merge);
				if (merge.transcriptCopied) await fsp.unlink(sourcePath);
			} catch (error) {
				const rollbackErrors: Error[] = [];
				// Restore parents before children, then remove only directories created by this move.
				for (const directory of merge.removed.reverse()) {
					try {
						await fsp.mkdir(directory);
					} catch (rollbackError) {
						rollbackErrors.push(toError(rollbackError));
					}
				}
				if (merge.removedSequence) {
					try {
						restoreArtifactStoreSequenceMetadata(merge.removedSequence.dir, merge.removedSequence.snapshot);
					} catch (rollbackError) {
						rollbackErrors.push(toError(rollbackError));
					}
				}
				for (const file of merge.staged.reverse()) {
					try {
						if (file.removed) await this.copyEntry(file.to, file.from);
						await fsp.unlink(file.to);
					} catch (rollbackError) {
						rollbackErrors.push(toError(rollbackError));
					}
				}
				for (const { from, to } of merge.moved.reverse()) {
					try {
						await fsp.rename(to, from);
					} catch (rollbackError) {
						rollbackErrors.push(toError(rollbackError));
					}
				}
				if (merge.createdSequenceInTarget) {
					try {
						removeArtifactStoreSequenceMetadata(merge.createdSequenceInTarget);
					} catch (rollbackError) {
						rollbackErrors.push(toError(rollbackError));
					}
				}
				for (const directory of merge.created.reverse()) {
					try {
						await fsp.rmdir(directory);
					} catch (rollbackError) {
						rollbackErrors.push(toError(rollbackError));
					}
				}
				if (sessionMoved) {
					try {
						if (merge.transcriptCopied) await fsp.unlink(targetPath);
						else await this.rename(targetPath, sourcePath);
					} catch (rollbackError) {
						rollbackErrors.push(toError(rollbackError));
					}
				}
				if (rollbackErrors.length > 0) {
					throw new AggregateError([toError(error), ...rollbackErrors], "Session relocation and rollback failed");
				}
				throw error;
			}
		});
	}

	unlink(path: string): Promise<void> {
		return fs.promises.unlink(path);
	}

	drain(): Promise<void> {
		// File writes complete synchronously in-body via fs.writeFileSync /
		// fs.renameSync, so there is no queued work to await.
		return Promise.resolve();
	}

	openWriter(path: string, options?: SessionStorageWriterOptions): SessionStorageWriter {
		return new FileSessionStorageWriter(path, options);
	}

	/**
	 * Delete a session file, its optional backup, and its artifacts directory.
	 * Artifacts are stored in a sibling directory with the same name minus .jsonl extension.
	 */
	async deleteSessionWithArtifacts(sessionPath: string): Promise<void> {
		// Delete the session file itself
		await this.unlink(sessionPath);

		// Compute artifacts directory: /path/to/session.jsonl -> /path/to/session
		const artifactsDir = sessionFileStem(sessionPath);

		// Delete artifacts directory if it exists. Missing directories are fine, but
		// surface real cleanup failures because the session file is already gone.
		try {
			await fsp.rm(artifactsDir, { recursive: true, force: true });
		} catch (err) {
			const error = toError(err);
			throw new Error(
				`Session file deleted but failed to remove artifacts directory ${artifactsDir}: ${error.message}`,
				{
					cause: error,
				},
			);
		}

		const dir = path.dirname(sessionPath);
		const primary = path.basename(sessionPath);
		let names: string[];
		try {
			names = await fsp.readdir(dir);
		} catch (err) {
			if (!isEnoent(err)) logger.warn("Failed to list session backups", { dir, error: toError(err).message });
			return;
		}
		for (const name of names) {
			if (sessionBackupPrimaryName(name) !== primary) continue;
			const backup = path.join(dir, name);
			try {
				await fsp.unlink(backup);
			} catch (err) {
				if (!isEnoent(err)) logger.warn("Failed to remove session backup", { backup, error: toError(err).message });
			}
		}
	}
}

export function isSessionBackupSibling(sessionPath: string, candidate: string): boolean {
	return (
		candidate.endsWith(SESSION_BACKUP_EXTENSION) &&
		path.dirname(candidate) === path.dirname(sessionPath) &&
		sessionBackupPrimaryName(path.basename(candidate)) === path.basename(sessionPath)
	);
}

/** A temp path beside `fpath`, so the publish is a rename within one directory. */
function stagingPath(fpath: string): string {
	return path.join(path.resolve(fpath, ".."), `.${path.basename(fpath)}.${Snowflake.next()}.tmp`);
}

function discardTemp(tempPath: string, targetPath: string): void {
	try {
		fs.unlinkSync(tempPath);
	} catch (err) {
		if (!isEnoent(err)) {
			logger.warn("Failed to remove session rewrite temp file", {
				sessionFile: targetPath,
				tempPath,
				error: toError(err).message,
			});
		}
	}
}

export function matchStorageGlob(name: string, pattern: string): boolean {
	if (pattern === "*") return true;
	if (pattern.startsWith("*.")) return name.endsWith(pattern.slice(1));
	return name === pattern;
}

export function filterStorageMapKeys(
	keys: Iterable<string>,
	dir: string,
	pattern: string,
	recursive: boolean,
): string[] {
	const prefix = dir.endsWith("/") ? dir : `${dir}/`;
	const matches: string[] = [];
	for (const filePath of keys) {
		if (!filePath.startsWith(prefix)) continue;
		if (recursive) {
			const relative = filePath.slice(prefix.length);
			const name = relative.slice(Math.max(relative.lastIndexOf("/"), relative.lastIndexOf("\\")) + 1);
			if (matchStorageGlob(name, pattern)) matches.push(filePath);
		} else {
			const name = filePath.slice(prefix.length);
			if (name.includes("/") || name.includes("\\")) continue;
			if (matchStorageGlob(name, pattern)) matches.push(filePath);
		}
	}
	return matches;
}

class MemorySessionStorageWriter extends BaseSessionStorageWriter {
	#storage: MemorySessionStorage;
	#path: string;

	constructor(
		storage: MemorySessionStorage,
		path: string,
		options?: { flags?: "a" | "w"; onError?: (err: Error) => void },
	) {
		super(options);
		this.#storage = storage;
		this.#path = path;
		if ((options?.flags ?? "a") === "w") {
			this.#storage.writeTextSync(path, "");
		}
	}

	async append(line: string): Promise<void> {
		this.ensureOpen();
		try {
			// O(1) append — push onto the path's indexed in-memory entry.
			this.#storage.appendSync(this.#path, line);
		} catch (err) {
			throw this.recordError(err);
		}
	}

	async close(): Promise<void> {
		if (this.isClosed) return;
		this.markClosed();
	}
}

interface MemoryFileEntry {
	chunks: string[];
	cumulativeBytes: number[];
	size: number;
	mtimeMs: number;
}

function createMemoryFileEntry(content: string, mtimeMs: number): MemoryFileEntry {
	const size = Buffer.byteLength(content, "utf-8");
	return {
		chunks: size === 0 ? [] : [content],
		cumulativeBytes: size === 0 ? [] : [size],
		size,
		mtimeMs,
	};
}

function appendMemoryChunk(entry: MemoryFileEntry, chunk: string): void {
	const chunkSize = Buffer.byteLength(chunk, "utf-8");
	if (chunkSize === 0) return;
	entry.size += chunkSize;
	entry.chunks.push(chunk);
	entry.cumulativeBytes.push(entry.size);
}

function normalizeByteLimit(maxBytes: number, size: number): number {
	if (!(maxBytes > 0) || size === 0) return 0;
	return Math.min(Math.trunc(maxBytes), size);
}

function lowerBound(values: readonly number[], target: number): number {
	let lo = 0;
	let hi = values.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (values[mid] < target) {
			lo = mid + 1;
		} else {
			hi = mid;
		}
	}
	return lo;
}

function upperBound(values: readonly number[], target: number): number {
	let lo = 0;
	let hi = values.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (values[mid] <= target) {
			lo = mid + 1;
		} else {
			hi = mid;
		}
	}
	return lo;
}

function joinChunkRange(chunks: readonly string[], start: number, end: number): string {
	const count = end - start;
	if (count <= 0) return "";
	if (count === 1) return chunks[start] ?? "";

	let content = "";
	for (let i = start; i < end; i++) {
		content += chunks[i];
	}
	return content;
}

function decodeChunkByteRange(chunk: string, startByte: number, endByte: number, chunkSize: number): string {
	if (startByte >= endByte) return "";
	if (startByte === 0 && endByte === chunkSize) return chunk;
	if (chunk.length === chunkSize) return chunk.slice(startByte, endByte);
	const bytes = Buffer.from(chunk, "utf-8");
	return utf8Decoder.decode(bytes.subarray(startByte, endByte));
}

function materializeMemoryEntry(entry: MemoryFileEntry): string {
	const { chunks } = entry;
	if (chunks.length === 0) return "";
	if (chunks.length === 1) return chunks[0];

	const content = chunks.join("");
	entry.chunks = [content];
	entry.cumulativeBytes = [entry.size];
	return content;
}

function sliceChunksHead(entry: MemoryFileEntry, maxBytes: number): string {
	const limit = normalizeByteLimit(maxBytes, entry.size);
	if (limit === 0) return "";
	if (limit >= entry.size) return materializeMemoryEntry(entry);

	const boundaryIndex = lowerBound(entry.cumulativeBytes, limit);
	const chunkStart = boundaryIndex === 0 ? 0 : entry.cumulativeBytes[boundaryIndex - 1];
	const chunkEnd = entry.cumulativeBytes[boundaryIndex];
	if (chunkEnd === limit) return joinChunkRange(entry.chunks, 0, boundaryIndex + 1);

	const chunk = entry.chunks[boundaryIndex];
	const chunkPrefix = decodeChunkByteRange(chunk, 0, limit - chunkStart, chunkEnd - chunkStart);
	return joinChunkRange(entry.chunks, 0, boundaryIndex) + chunkPrefix;
}

function sliceChunksTail(entry: MemoryFileEntry, maxBytes: number): string {
	const limit = normalizeByteLimit(maxBytes, entry.size);
	if (limit === 0) return "";
	if (limit >= entry.size) return materializeMemoryEntry(entry);

	const startByte = entry.size - limit;
	const boundaryIndex = upperBound(entry.cumulativeBytes, startByte);
	const chunkStart = boundaryIndex === 0 ? 0 : entry.cumulativeBytes[boundaryIndex - 1];
	const chunkEnd = entry.cumulativeBytes[boundaryIndex];
	const chunkOffset = startByte - chunkStart;
	if (chunkOffset === 0) return joinChunkRange(entry.chunks, boundaryIndex, entry.chunks.length);

	const chunk = entry.chunks[boundaryIndex];
	const chunkSuffix = decodeChunkByteRange(chunk, chunkOffset, chunkEnd - chunkStart, chunkEnd - chunkStart);
	return chunkSuffix + joinChunkRange(entry.chunks, boundaryIndex + 1, entry.chunks.length);
}

export class MemorySessionStorage implements SessionStorage {
	// Each path keeps appended string chunks plus cumulative UTF-8 byte offsets.
	// Full reads materialize the chunks into one string chunk, so repeated reads
	// do not re-join stale history. Later appends still stay O(1) by pushing
	// after that materialized chunk. Prefix/suffix reads binary-search byte
	// offsets and join only the requested window.
	#files = new Map<string, MemoryFileEntry>();

	#requireEntry(path: string): MemoryFileEntry {
		const entry = this.#files.get(path);
		if (!entry) throw new Error(`File not found: ${path}`);
		return entry;
	}

	ensureDirSync(_dir: string): void {
		// No-op for in-memory storage.
	}

	existsSync(path: string): boolean {
		return this.#files.has(path);
	}

	/**
	 * An index has two answers, not three.
	 *
	 * `unreadable` is a filesystem state: a mount that went away, a directory that cannot be traversed. A
	 * `Map` cannot be in that state, so answering anything but `present`/`absent` here would invent a
	 * failure mode this backend does not have and make every caller handle it.
	 */
	existsStateSync(path: string): PathState {
		return this.#files.has(path) ? "present" : "absent";
	}

	#assertExpectedDiskSize(path: string, expectedDiskSize: number | null | undefined): void {
		if (expectedDiskSize === undefined) return;
		const actualSize = this.#files.get(path)?.size ?? null;
		if (actualSize !== expectedDiskSize) {
			throw new SessionWriteConflictError(path, expectedDiskSize, actualSize);
		}
	}

	writeTextSync(path: string, body: SessionFileBody, options?: WriteTextAtomicOptions): void {
		if (options?.commitGuard && !options.commitGuard()) {
			throw new Error("Original journal changed before synchronous publication");
		}
		this.#assertExpectedDiskSize(path, options?.expectedDiskSize);
		this.#files.set(path, createMemoryFileEntry(sessionBodyToString(body), Date.now()));
	}

	/**
	 * Stamp an existing file's mtime explicitly. A test/simulation affordance:
	 * `writeTextSync` records `Date.now()`, which collapses several rapid writes
	 * to the same millisecond, so callers that need to model distinct
	 * last-activity times (the signal `getRecentSessions` sorts by) cannot rely
	 * on wall-clock write ordering. Setting mtimes explicitly makes that ordering
	 * deterministic instead of timing-dependent.
	 */
	setMtimeSync(path: string, mtimeMs: number): void {
		this.#requireEntry(path).mtimeMs = mtimeMs;
	}

	async updateSessionTitle(path: string, update: SessionTitleUpdate): Promise<void> {
		const entry = this.#requireEntry(path);
		this.#files.set(
			path,
			createMemoryFileEntry(overlayTitleSlotContent(materializeMemoryEntry(entry), update), Date.now()),
		);
	}

	/**
	 * Internal O(1) append used by {@link MemorySessionStorageWriter}. Lazily
	 * creates the entry. External callers should go through `openWriter()`
	 * rather than touching the mirror directly.
	 */
	appendSync(path: string, chunk: string): void {
		const mtimeMs = Date.now();
		let entry = this.#files.get(path);
		if (!entry) {
			entry = createMemoryFileEntry("", mtimeMs);
			this.#files.set(path, entry);
		}
		appendMemoryChunk(entry, chunk);
		entry.mtimeMs = mtimeMs;
	}

	statSync(path: string): SessionStorageStat {
		const entry = this.#requireEntry(path);
		return {
			size: entry.size,
			mtimeMs: entry.mtimeMs,
			mtime: new Date(entry.mtimeMs),
		};
	}

	listFilesSync(dir: string, pattern: string): string[] {
		return filterStorageMapKeys(this.#files.keys(), dir, pattern, false);
	}

	listFilesRecursiveSync(dir: string, pattern: string): string[] {
		return filterStorageMapKeys(this.#files.keys(), dir, pattern, true);
	}

	exists(path: string): Promise<boolean> {
		return Promise.resolve(this.existsSync(path));
	}

	readText(path: string): Promise<string> {
		const entry = this.#files.get(path);
		if (!entry) return Promise.reject(new Error(`File not found: ${path}`));
		return Promise.resolve(materializeMemoryEntry(entry));
	}

	readTextSync(path: string): string | undefined {
		const entry = this.#files.get(path);
		return entry ? materializeMemoryEntry(entry) : undefined;
	}

	// MemorySessionStorage holds already-decoded text chunks, never raw bytes.
	// Its existing exact-string reads therefore satisfy byte-strict recovery:
	// there is no external UTF-8 decoder that could replace malformed bytes.
	readTextStrict(path: string): Promise<string> {
		return this.readText(path);
	}

	readTextSyncStrict(path: string): string | undefined {
		return this.readTextSync(path);
	}

	readTextSlices(path: string, prefixBytes: number, suffixBytes: number): Promise<[string, string]> {
		const entry = this.#files.get(path);
		if (!entry) return Promise.reject(new Error(`File not found: ${path}`));
		return Promise.resolve([sliceChunksHead(entry, prefixBytes), sliceChunksTail(entry, suffixBytes)]);
	}

	writeText(path: string, content: string): Promise<void> {
		this.writeTextSync(path, content);
		return Promise.resolve();
	}

	async writeTextAtomic(path: string, body: SessionFileBody, options?: WriteTextAtomicOptions): Promise<void> {
		if (options?.commitGuard && !options.commitGuard()) return;
		this.writeTextSync(path, body, { expectedDiskSize: options?.expectedDiskSize });
	}

	rename(path: string, nextPath: string): Promise<void> {
		const entry = this.#files.get(path);
		if (!entry) return Promise.reject(new Error(`File not found: ${path}`));
		this.#files.set(nextPath, entry);
		this.#files.delete(path);
		return Promise.resolve();
	}

	moveSessionWithArtifacts(sourcePath: string, targetPath: string): Promise<void> {
		const sourceArtifacts = sessionFileStem(sourcePath);
		const targetArtifacts = sessionFileStem(targetPath);
		const artifactPrefix = `${sourceArtifacts}/`;
		const moves: Array<[string, string, MemoryFileEntry]> = [];
		for (const [filePath, entry] of this.#files) {
			if (filePath === sourcePath) {
				moves.push([filePath, targetPath, entry]);
			} else if (filePath.startsWith(artifactPrefix)) {
				const target = `${targetArtifacts}/${filePath.slice(artifactPrefix.length)}`;
				if (!this.#files.has(target)) moves.push([filePath, target, entry]);
			}
		}
		for (const [source] of moves) this.#files.delete(source);
		for (const [, target, entry] of moves) this.#files.set(target, entry);
		return Promise.resolve();
	}

	unlink(path: string): Promise<void> {
		this.#files.delete(path);
		return Promise.resolve();
	}

	deleteSessionWithArtifacts(sessionPath: string): Promise<void> {
		this.#files.delete(sessionPath);
		const artifactsDir = sessionFileStem(sessionPath);
		const prefix = `${artifactsDir}/`;
		for (const key of Array.from(this.#files.keys())) {
			if (key.startsWith(prefix) || isSessionBackupSibling(sessionPath, key)) this.#files.delete(key);
		}
		return Promise.resolve();
	}

	drain(): Promise<void> {
		return Promise.resolve();
	}

	openWriter(path: string, options?: { flags?: "a" | "w"; onError?: (err: Error) => void }): SessionStorageWriter {
		return new MemorySessionStorageWriter(this, path, options);
	}
}
