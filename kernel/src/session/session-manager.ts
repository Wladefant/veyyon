import { createHash, type Hash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentMessage, SyntheticToolResultDetails } from "@veyyon/agent-core";
import type { BranchSummaryMessage, CompactionSummaryMessage } from "@veyyon/agent-core/compaction/messages";
import type {
	ImageContent,
	MessageAttribution,
	ServiceTierByFamily,
	TextContent,
	ToolResultMessage,
	VideoContent,
} from "@veyyon/ai";
import { allowsSessionTelemetry, type InstrumentationLevel } from "@veyyon/ai/instrumentation";
import {
	directoryExists,
	errorMessage,
	getProjectDir,
	getSessionsDir,
	isEnoent,
	logger,
	pathIsWithin,
	stringifyJson,
	toError,
} from "@veyyon/utils";
import { acquireFileLock, type FileLockHandle, tryWithFileLock, withFileLock } from "@veyyon/utils/file-lock";
import { pathStateSync } from "@veyyon/utils/fs-optional";
import { normalizeWindowsDriveLetter, stripWindowsExtendedLengthPathPrefix } from "@veyyon/utils/path";
import { sessionFileName, sessionFileStem } from "@veyyon/utils/session-file";
import { ArtifactManager } from "./artifacts";
import { type BlobPutOptions, type BlobPutResult, BlobStore, blobsDirForSessionDir } from "./blob-store";
import {
	normalizeCustomMessagePayload,
	sanitizeRehydratedOpenAIResponsesAssistantMessage,
	stripInternalDetailsFields,
} from "./custom-message-payload";
import { SESSION_EXIT_CUSTOM_TYPE } from "./exit-diagnostics";
import type { OperatorNotices } from "./operator-notices";
import {
	ColdEntryPayloads,
	coldFieldsOf,
	LEADING_ENTRY_ID,
	MIN_COLD_LINE_BYTES,
	RECORD_ONLY_ENTRY_TYPES,
} from "./session-cold-payloads";
import {
	type BuildSessionContextOptions,
	buildSessionContext,
	buildSessionContextFromPath,
	compactedHistoryEnd,
	contextCompaction,
	RESIDENT_SETTINGS_ENTRY_TYPES,
	resolveContextLeaf,
	type SessionContext,
	walkBranchPath,
} from "./session-context";
import {
	type AgentSpawnRecord,
	type BranchSummaryEntry,
	CURRENT_SESSION_VERSION,
	type FileEntry,
	type LabelEntry,
	type NewSessionOptions,
	SESSION_TITLE_SLOT_BYTES,
	SESSION_TITLE_SLOT_ENTRY_TYPE,
	type SessionCheckpoint,
	type SessionCheckpointEntry,
	type SessionEntry,
	type SessionHeader,
	type SessionLifecycleEntry,
	type SessionLifecycleReason,
	type SessionLifecycleState,
	type SessionTitleSource,
	type SessionTreeNode,
	SUBAGENT_LAUNCH_GRANT_ENTRY_TYPE,
	type SubagentLaunchGrant,
	TITLE_CHANGE_ENTRY_TYPE,
	type TitleChangeEntry,
	type UsageStatistics,
} from "./session-entries";
import { SessionEntryIndex } from "./session-entry-index";
import {
	hasDuplicateJsonMemberNames,
	hasInvalidLaunchGrantEncoding,
	parseSubagentLaunchGrantLine,
	serializeSubagentLaunchGrant,
	validateSubagentLaunchGrant,
} from "./session-launch-grants";
import {
	acquireSessionLease,
	acquireSessionLeaseSync,
	registerIdleSessionLeaseYield,
	resolveSessionLeaseKey,
	resolveSessionLeaseKeySync,
	type SessionLeaseHandle,
	withSessionLease,
} from "./session-lease";
import {
	findMostRecentSession,
	foreignSessionFileProfile,
	listAllSessions,
	listSessions,
	type SessionInfo,
} from "./session-listing";
import {
	forEachFileLine,
	type LoadedSessionFile,
	loadEntriesFromFile,
	loadSessionFile,
	readTitleSlotFromFile,
	resolveBlobRefsInEntries,
	restoreColdLine,
	type SessionFileLayout,
} from "./session-loader";
import { generateId, migrateToCurrentVersion } from "./session-migrations";
import {
	computeDefaultSessionDir,
	hasPositiveMovedProjectEvidence,
	readTerminalBreadcrumbEntry,
	resolveManagedSessionRoot,
	writeTerminalBreadcrumb,
} from "./session-paths";
import { prepareEntryForPersistence } from "./session-persistence";
import {
	attachJournalVersionProofHasher,
	carryJournalVersionProofHasher,
	FileSessionStorage,
	fileObjectIdentity,
	JournalLockBusyError,
	type JournalSnapshot,
	type JournalVersionCheckResult,
	type JournalVersionProof,
	MemorySessionStorage,
	type PinnedSessionReader,
	type SessionFileBody,
	SessionJournalIntegrityError,
	type SessionStorage,
	type SessionStorageStat,
	type SessionStorageWriter,
	SessionWriteConflictError,
	type WriteTextAtomicOptions,
} from "./session-storage";
import { type SessionTitleUpdate, serializeTitleSlot } from "./session-title-slot";
import { assertNotTerminalOwned } from "./terminal-ownership";
import { hasPendingToolResultMigrations, settleToolResultMessage } from "./tool-result-codecs";

const DRAFT_ONLY_SESSION_MARKER = ".draft-only-session";

/**
 * Model-facing text for a synthetic tool result paired onto a forked session's interrupted tail.
 *
 * Consumers classify these placeholders structurally via {@link SyntheticToolResultDetails}
 * (`__synthetic: true`, `executed: false`) rather than matching placeholder text.
 */
const INTERRUPTED_FORK_TOOL_RESULT_TEXT =
	"Session forked before this tool call completed; no result is available in this fork.";

/**
 * Build a structurally classified synthetic tool result for an unanswered call left on a live
 * parent's tail when forking with `repairInterruptedTail`.
 */
function createInterruptedForkToolResult(
	toolCallId: string,
	toolName: string,
	timestamp: number,
): ToolResultMessage<SyntheticToolResultDetails> {
	const details: SyntheticToolResultDetails = {
		__synthetic: true,
		source: "assistant_stop_aborted",
		executed: false,
	};
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text: INTERRUPTED_FORK_TOOL_RESULT_TEXT }],
		details,
		isError: true,
		timestamp,
	};
}

/**
 * How much text a session rewrite hands the filesystem at a time. Big enough
 * that a whole-file write is a handful of syscalls rather than one per line,
 * small enough that the transient copy is bounded no matter how large the
 * transcript is, and that the async writer yields to the loop while it works.
 *
 * Counted in characters, which is what a JS string charges for; a chunk of
 * multibyte text reaches the filesystem as a few times this many bytes, and
 * bounded is bounded either way.
 */
const CHUNK_TARGET_CHARS = 1 << 20;

/**
 * Where this manager's entry lines sit in the file it last published. Valid while that file is
 * exactly what it published plus the entries it appended since, and holds no line from another
 * writer, so the bytes before any entry are known without serializing anything.
 *
 * A rewrite whose updates start at some entry keeps the bytes before it and writes the rest
 * ({@link SessionStorage.rewriteTailAtomic}). On a long session that is the live context instead
 * of the whole transcript: every prune rewrites the file, and a prune touches only entries after
 * the compaction boundary.
 */
interface PublishedLines {
	/**
	 * The entries whose lines open the file: the first `baseLength` items of `base`, an array that is or
	 * was `#entries`. Such an array only ever grows by `push`, so those items stay the entries that were
	 * published without a copy of the list; an entry replaced or dropped since is in a newer `#entries`
	 * and no longer matches.
	 */
	base: readonly SessionEntry[];
	baseLength: number;
	/** Each entry whose line was appended after the base, in file order, which can differ from `#entries`. */
	appended: SessionEntry[];
	/** Byte offset of each entry's line, the base's then the appended ones. */
	entryOffsets: number[];
}

/** `lines` batched into writes of about {@link CHUNK_TARGET_CHARS}. */
function* batchLines(lines: Iterable<string>): Generator<string> {
	let chunk = "";
	for (const line of lines) {
		chunk += line;
		if (chunk.length < CHUNK_TARGET_CHARS) continue;
		yield chunk;
		chunk = "";
	}
	if (chunk.length > 0) yield chunk;
}

function mintSessionId(): string {
	return Bun.randomUUIDv7();
}

function nowIso(): string {
	return new Date().toISOString();
}

function fileSafeTimestamp(iso: string): string {
	return iso.replace(/[:.]/g, "-");
}

function artifactsDirectoryFor(sessionFile: string | undefined): string | null {
	return sessionFile ? sessionFileStem(sessionFile) : null;
}

function resolveSessionCwd(target: string, base?: string): string {
	const stripped = stripWindowsExtendedLengthPathPrefix(target);
	const pathOps = process.platform === "win32" ? path.win32 : path;
	const resolved = base === undefined ? pathOps.resolve(stripped) : pathOps.resolve(base, stripped);
	return normalizeWindowsDriveLetter(resolved);
}

const NATIVE_OWNER_LOCK = ".lock";
const NATIVE_OWNER_TRANSITION = `${NATIVE_OWNER_LOCK}.transition`;
const nativeRelocationGate = (directory: string): string => `${directory}.native-relocation`;
// Keep leases outside the artifact tree. Close can retire its lease without
// the relocation gate, and a concurrent move cannot carry off a retiring lease.
const nativeOwnerDirectory = (directory: string): string => `${directory}.native-owners`;

// Leave room for one turn to finish filesystem work after its retry deadline.
const NATIVE_RELOCATION_WAIT = { contentionTimeoutMs: 5_000, queueWaitMs: 15_000 };
const NATIVE_OPEN_GATE_OPTIONS = {
	...NATIVE_RELOCATION_WAIT,
	queueContext: { owner: "native-transcript", site: "native-transcript-open" },
};
const NATIVE_MOVE_SOURCE_GATE_OPTIONS = {
	...NATIVE_RELOCATION_WAIT,
	queueContext: { owner: "session-move", site: "native-relocation-source" },
};
const NATIVE_MOVE_TARGET_GATE_OPTIONS = {
	retries: 1,
	queueWaitMs: 1,
	queueContext: { owner: "session-move", site: "native-relocation-target" },
};
const NATIVE_OWNER_LOCK_OPTIONS = { retries: 1, queueWaitMs: 1 };

interface GrantRequest {
	record: SubagentLaunchGrant;
	resolve(): void;
	reject(error: unknown): void;
}

interface NativeOwnerBatch {
	gate: Promise<FileLockHandle>;
	directory?: Promise<fs.BigIntStats | undefined>;
	released: PromiseWithResolvers<void>;
	pending: number;
}

// Only ready publications awaiting the same gate acquisition share a batch.
// Arrivals during publication take a new turn and do not delay a queued move.
const pendingNativeOwnerBatches = new Map<string, NativeOwnerBatch>();

async function publishNativeOwner<T>(
	directory: string,
	expected: fs.BigIntStats,
	publish: () => Promise<T>,
): Promise<T> {
	let batch = pendingNativeOwnerBatches.get(directory);
	if (!batch) {
		const gate = acquireFileLock(nativeRelocationGate(directory), NATIVE_OPEN_GATE_OPTIONS).finally(() => {
			pendingNativeOwnerBatches.delete(directory);
		});
		batch = { gate, released: Promise.withResolvers<void>(), pending: 0 };
		pendingNativeOwnerBatches.set(directory, batch);
	}
	batch.pending++;
	let gate: FileLockHandle | undefined;
	try {
		gate = await batch.gate;
		// A move can replace the artifact directory while the sibling owner directory stays in place.
		// Check the live directory once under the gate, against each opener's pre-sync snapshot.
		batch.directory ??= fs.promises.lstat(directory, { bigint: true }).catch(error => {
			if (!isEnoent(error)) throw error;
			return undefined;
		});
		const current = await batch.directory;
		if (
			!current?.isDirectory() ||
			current.dev !== expected.dev ||
			current.ino !== expected.ino ||
			current.birthtimeNs !== expected.birthtimeNs
		) {
			throw new Error("Cannot open native transcript: artifact directory changed before owner publication");
		}
		return await publish();
	} finally {
		if (--batch.pending === 0) {
			try {
				await gate?.release();
				batch.released.resolve();
			} catch (error) {
				batch.released.reject(error);
			}
		}
		// The opener cannot load or write its transcript before the batch returns the gate.
		await batch.released.promise;
	}
}

async function canonicalArtifactDirectory(directory: string): Promise<string> {
	return fs.promises.realpath(directory).catch(async error => {
		if (!isEnoent(error)) throw error;
		return path.join(await fs.promises.realpath(path.dirname(directory)), path.basename(directory));
	});
}

function nativeOwnerLockNames(directory: string): Promise<string[]> {
	return fs.promises
		.readdir(directory)
		.then(names => names.filter(name => name.endsWith(NATIVE_OWNER_LOCK) || name.endsWith(NATIVE_OWNER_TRANSITION)))
		.catch(error => {
			if (!isEnoent(error)) throw error;
			return [];
		});
}

async function assertNoNativeOwners(directory: string): Promise<void> {
	const owners = nativeOwnerDirectory(directory);
	const names = await nativeOwnerLockNames(owners);
	// Let the lock utility retire dead owners; never unlink a lease ourselves.
	for (const name of names) {
		const suffix = name.endsWith(NATIVE_OWNER_TRANSITION) ? NATIVE_OWNER_TRANSITION : NATIVE_OWNER_LOCK;
		const transcript = name.slice(0, -suffix.length);
		const owner = await tryWithFileLock(path.join(owners, transcript), async () => {});
		if (!owner.acquired) throw new Error(`Cannot move session: active native transcript ${transcript}.`);
	}
	// Acquisition can succeed even if lock retirement later reports an error.
	if (names.length && (await nativeOwnerLockNames(owners)).length) {
		throw new Error(`Cannot move session: active native transcript in ${directory}.`);
	}
}

/**
 * Resolve a breadcrumb's recorded session file to its interactive root. Agent
 * (and other artifact) sessions live inside a parent session's artifacts dir —
 * `<parent>.jsonl` strips its suffix to `<parent>/`, and a child writes
 * `<parent>/<agentId>.jsonl`. A breadcrumb that points at such a child — a
 * pre-fix poisoned crumb left by an agent that opened in the parent's TTY, or
 * any nested artifact — must resolve back up to the top-level session so
 * `--continue` resumes the real conversation instead of an agent transcript.
 */
function resolveBreadcrumbToInteractiveRoot(sessionFile: string): string {
	let current = path.resolve(sessionFile);
	// Walk up while the containing dir is itself a session's artifacts dir
	// (`<dir>.jsonl` exists). Capped to defend against pathological layouts.
	for (let depth = 0; depth < 8; depth++) {
		const parentSessionFile = sessionFileName(path.dirname(current));
		// `!== "present"` stops the climb on absent AND on unreachable. This is a resolution walk
		// where a miss is the expected answer at nearly every step, so the state is not reported,
		// but the direction still matters: climbing into a parent transcript this process cannot
		// read would hand `--continue` a session it cannot load, and stopping one level down hands
		// it a real one.
		if (pathStateSync(parentSessionFile) !== "present") return current;
		current = parentSessionFile;
	}
	return current;
}

function isAssistantEntry(entry: SessionEntry): boolean {
	return entry.type === "message" && entry.message.role === "assistant";
}

function isDraftOnlyMetadataEntry(entry: SessionEntry): boolean {
	// Startup-recorded selector state and additive lifecycle telemetry do not
	// survive as user intent once the draft is cleared. `mode_change` covers
	// the `plan.defaultOnStartup` path (interactive-mode.ts enters plan mode
	// before draft restoration) and `/plan` toggles that leave the session
	// otherwise empty. Entries carrying real conversation state, such as
	// messages, compactions, branch summaries, custom/custom_message,
	// session_init, labels, and title/tool selection, always keep the file
	// resumable.
	switch (entry.type) {
		case "model_change":
		case "thinking_level_change":
		case "service_tier_change":
		case "mode_change":
		case "session_lifecycle":
			return true;
		default:
			return false;
	}
}

/**
 * Whether this journal holds nothing worth resuming, so the file it materialized
 * for a draft may be dropped once the draft is gone.
 *
 * A GOAL IS NOT SELECTOR STATE, which is why this is a question about the list
 * and not about one entry. The `mode_change` that records a goal carries the
 * objective text, and it is the whole record of the goal: dropping the file
 * dropped the objective, so a goal set before the first turn — the ordinary way
 * one is set — came back unset with nothing saying why. A goal the operator
 * dropped leaves `mode_change("none")` behind it and is selector state again, so
 * the test is whether the LAST mode change still holds one. Plan mode keeps the
 * old ruling either way: its entry can be written by a startup default nobody
 * chose.
 */
function holdsOnlyDraftMetadata(entries: readonly SessionEntry[]): boolean {
	let goalIsLive = false;
	for (const entry of entries) {
		if (entry.type === "mode_change") {
			goalIsLive = entry.mode === "goal" || entry.mode === "goal_paused";
			continue;
		}
		if (!isDraftOnlyMetadataEntry(entry)) return false;
	}
	return !goalIsLive;
}

function isSessionIncarnationTelemetry(entry: SessionEntry): boolean {
	return entry.type === "session_lifecycle" || entry.type === "session_checkpoint";
}

export type ReadonlySessionManager = Pick<
	SessionManager,
	| "getCwd"
	| "getSessionDir"
	| "getSessionId"
	| "getSessionFile"
	| "getSessionName"
	| "getArtifactsDir"
	| "getArtifactManager"
	| "allocateArtifactPath"
	| "saveArtifact"
	| "getArtifactPath"
	| "getLeafId"
	| "getLeafEntry"
	| "getEntry"
	| "getLabel"
	| "getBranch"
	| "getHeader"
	| "getEntries"
	| "getLifecycleState"
	| "getEntriesThroughCheckpoint"
	| "getTree"
	| "getUsageStatistics"
	| "getSubagentLaunchGrants"
	| "putBlob"
	| "putBlobSync"
>;

export interface SessionManagerNoticeOptions {
	/** Operator-visible channel for non-fatal session-load data loss. */
	operatorNotices?: OperatorNotices;
	/** Canonical granularity controlling additive session telemetry. */
	instrumentation?: InstrumentationLevel;
	/** Hold a cross-host exclusive writer lease for the lifetime of this session writer. */
	writerLease?: boolean;
}

interface SessionOpenOptions extends SessionManagerNoticeOptions {
	initialCwd?: string;
	suppressBreadcrumb?: boolean;
	/** Open for read-only inspection without acquiring a writer lease or mutating disk state. */
	readOnly?: boolean;
	/** Reserve this transcript until close. The caller must not switch to another transcript. */
	exclusiveOwner?: boolean;
	/** Refuse to bind a new launch to a transcript that already exists. Requires exclusive ownership. */
	requireNew?: boolean;
}

export interface SessionWriterLeaseTransaction {
	/** Release outgoing leases that are no longer active after the switch succeeded. */
	commit(): Promise<void>;
	/** Release any leases acquired during the aborted switch that are no longer active. */
	rollback(): Promise<void>;
}

interface WriterLeaseTransactionState {
	stashedLeases: SessionLeaseHandle[];
	finished: boolean;
}

interface TempMutationLeaseEntry {
	readonly key: string;
	readonly handle: SessionLeaseHandle;
	depth: number;
	idleReleaseScheduled: boolean;
	unregisterYield?: () => void;
}

interface PendingTempLeaseAcquisition {
	readonly trackingKey: string;
	readonly promise: Promise<TempMutationLeaseEntry>;
	claimants: number;
}

export interface SessionManagerStateSnapshot {
	cwd: string;
	sessionDir: string;
	sessionId: string;
	sessionName: string | undefined;
	titleSource: SessionTitleSource | undefined;
	sessionFile: string | undefined;
	titleUpdatedAt: string;
	hasTitleSlot: boolean;
	onDisk: boolean;
	hadWriterLease?: boolean;
	needsRewrite: boolean;
	deferredLegacyRewrite?: boolean;
	draftOnlySessionCleanupArmed: boolean;
	nextSequence: number;
	lifecycleStarted: boolean;
	lifecycleEnded: boolean;
	header: SessionHeader;
	entries: SessionEntry[];
	receiptLines: string[];
	invalidReceiptEncoding: boolean;
	grants: SubagentLaunchGrant[];
	grantsAmbiguous: string | undefined;
	expectedDiskSize?: number | null;
	publishedFileState?: {
		size: number;
		identity?: string;
		ctimeMs?: number;
		versionProof?: JournalVersionProof;
		lines?: PublishedLines;
		ownedIds?: Set<string>;
	} | null;
	loadedVersionProof?: JournalVersionProof;
	unverifiedPublishedFloor?: {
		readonly path: string;
		readonly identity: string;
		readonly size: number;
	} | null;
}

interface ForeignLineRefreshResult {
	sourceSnapshot?: JournalSnapshot | null;
	expectedDiskSize: number | null;
}

interface DiskQueueOptions {
	stagingSignal?: AbortSignal;
	ignorePriorError?: boolean;
	ignoreEpoch?: boolean;
	epoch?: number;
}

function assertSessionSequence(sequence: unknown): asserts sequence is number {
	if (!Number.isSafeInteger(sequence) || (sequence as number) < 0 || (sequence as number) >= Number.MAX_SAFE_INTEGER) {
		throw new Error(
			`Session sequence must be a non-negative safe integer below ${Number.MAX_SAFE_INTEGER}; repair or remove the invalid telemetry entry before resuming`,
		);
	}
}

function nextSessionSequence(entries: readonly SessionEntry[]): number {
	let highest = entries.length;
	for (const entry of entries) {
		if (entry.sequence === undefined) continue;
		assertSessionSequence(entry.sequence);
		if (entry.sequence > highest) highest = entry.sequence;
	}
	assertSessionSequence(highest);
	return highest + 1;
}

/**
 * Stores and navigates an append-only conversation journal.
 *
 * A session is a JSONL file: one header line followed by entries. Entries form a
 * tree by `(id, parentId)`, and the mutable leaf pointer selects which path is
 * active for future appends and for LLM context construction.
 *
 * Durability: appends are handed to the OS synchronously in-body (so an entry survives an
 * OOM/SIGKILL the instant `appendMessage` returns) but never `fsync`'d. Full-file rewrites go
 * through the storage layer's atomic temp-write+flush+rename, so a crash or a power cut mid-rewrite
 * leaves the prior file or the new one, never a truncated one.
 */
export class SessionManager {
	#absoluteCwd = "";
	#sessionDir: string;
	readonly #persist: boolean;
	readonly #storage: SessionStorage;
	// The store beside the current session file (see blobsDirForSessionDir), rebuilt
	// when the file or the directory it would be created in changes.
	#blobStore: BlobStore | undefined;
	#blobStoreKey: string | undefined;
	#operatorNotices: OperatorNotices | undefined;

	#sessionId = "";
	/**
	 * Notified whenever the session id changes, which is every `/new`, `/resume`,
	 * fork, and branch. Per-session machinery registered against an id at
	 * construction (the CPU budget group) is orphaned by that change otherwise:
	 * it keeps enforcing under a name nothing resolves any more, and the
	 * conversation the operator is now in has no limiter at all.
	 */
	readonly #sessionIdListeners = new Set<(sessionId: string) => void>();
	#sessionName: string | undefined;
	#titleSource: SessionTitleSource | undefined;
	#sessionFile: string | undefined;
	#header!: SessionHeader;
	#titleUpdatedAt = "";
	#hasTitleSlot = true;
	#entries: SessionEntry[] = [];
	#index = new SessionEntryIndex();
	/**
	 * Payloads of entries the live context cannot reach, read back from the session file on use. A
	 * resume adopts the store its load moved history into.
	 */
	#cold = new ColdEntryPayloads();
	#instrumentation: InstrumentationLevel | undefined;
	#nextSequence = 1;
	#lifecycleStarted = false;
	#lifecycleEnded = false;
	/**
	 * A rejected source close or new-file publication can leave this fork's own
	 * terminal marker appended to the old JSONL. Keep each marker's exact serialized
	 * bytes: a peer can reuse its ID or change its content; neither may be discarded
	 * as though it were our original aborted marker.
	 */
	#abortedForkLifecycleLinesByFile = new Map<string, Map<string, string>>();

	/** File reflects all current entries; appends can go incrementally. */
	#fileIsCurrent = false;
	/** In-memory entries diverged from disk (load-migration/sanitize) → next persist must full-rewrite. */
	#rewriteRequired = false;
	/** UTF-8 byte length this manager last loaded, refreshed, or durably wrote; `null` means absent. */
	#expectedDiskSize: number | null = null;
	/** Structural load migrations wait for a writable publish; ordinary dirty state does not. */
	#deferredLegacyRewrite = false;
	/** Lazy gate crossed (ensureOnDisk / loaded file): every entry must persist from now on. */
	#forceFileCreation = false;
	/**
	 * Armed only when this manager observed a draft sidecar lifecycle that
	 * materialized an otherwise metadata-only session file. Explicit
	 * ensureOnDisk() callers (ACP session/new, handoff) must survive close().
	 */
	#draftOnlySessionCleanupArmed = false;

	/**
	 * Collab replication tap: invoked for every appended entry with the
	 * in-memory (pre-blob-externalization) entry, so inline images survive.
	 */
	onEntryAppended?: (entry: SessionEntry) => void;

	#turnBudgetTotal: number | null = null;
	#turnBudgetHard = false;
	#turnOutputBaseline = 0;
	#turnEvalOutput = 0;

	/** The single open append writer; the manager only ever writes one file at a time. */
	#writer: SessionStorageWriter | undefined;
	#exclusiveOwner: { handle: FileLockHandle; closing?: Promise<void> } | undefined;
	readonly #readOnly: boolean;
	#writerLeaseEnabled = false;
	#writerLease: SessionLeaseHandle | undefined;
	/** Exact `sessionFile` path verified to match `#writerLease.key` for O(1) append checks. */
	#writerLeaseFile: string | undefined;
	#writerLeaseClosing: Promise<void> | undefined;
	#closing = false;
	#closed = false;
	#cachedLeaseKeyFile: string | undefined;
	#cachedLeaseKey: string | undefined;
	#cachedLeaseKeyOnDisk = false;
	#pendingLeaseAcquires = new Map<string, Promise<void>>();
	#writerLeaseTxStack: WriterLeaseTransactionState[] = [];
	#tempMutationLeases = new Map<string, TempMutationLeaseEntry>();
	#tempMutationAcquiring = new Map<string, PendingTempLeaseAcquisition>();
	#tempMutationReleasing = new Map<string, Promise<void>>();
	/** Serializes async disk work (flush/close/atomic rewrite). Appends are synchronous and bypass it. */
	#diskTail: Promise<void> = Promise.resolve();
	#diskFailure: Error | undefined;
	#diskFailureLogged = false;
	/** Non-retriable same-inode integrity refusal; never heal by rewriting stale memory over peer bytes. */
	#integrityFault: SessionJournalIntegrityError | undefined;
	/** Independent operator-notice latch so a prior transient disk error cannot suppress a terminal integrity notice. */
	#integrityFaultLogged = false;
	/** Bumped on every sync rewrite / chain reset so stale queued tasks become no-ops. */
	#diskEpoch = 0;
	/** Most recently queued atomic rewrite, until its disk work starts. */
	#queuedAtomicRewrite: DiskQueueOptions | undefined;
	/**
	 * UTF-8 bytes of the file the most recent {@link #fileLines} or {@link #tailLines} pass produced. The body is
	 * never held whole, so this is how a publish knows the file's size without
	 * serializing it a second time.
	 */
	#lastBodyBytes = 0;
	/**
	 * Epoch of the in-flight atomic rewrite, or `null` when no rewrite is running.
	 * The fence in {@link #appendToSessionFile} only applies while this matches
	 * `#diskEpoch`: once a synchronous rewrite (`flushSync` → `#rewriteSynchronously`)
	 * bumps the epoch, the pending atomic publish is guaranteed to abandon via
	 * its `commitGuard`, and appends can safely take the hot path against the
	 * freshly-published file.
	 */
	#atomicRewriteFenceEpoch: number | null = null;
	/** The grant queue owns this fence independently of the atomic rewrite queue. */
	#grantAppendFenceEpoch: number | null = null;
	/** Set by synchronous appends that land while publication is fenced. */
	#atomicRewriteDirty = false;
	/** Set while the current atomic-rewrite pass owns dirty appends taken at pass start. */
	#atomicRewritePassDirty = false;

	/**
	 * Raw lines of the current file that belong to another writer, in file order,
	 * carried through every full-file publish so a rewrite cannot delete them.
	 * Refreshed from disk before each atomic publish.
	 *
	 * A full-file publish writes only the entries this manager holds, so a line
	 * some OTHER process appended after we read the file is deleted by our next
	 * rewrite. Two terminals on one session (`--continue` twice, or `/resume` on
	 * a session another instance still has open) is enough: the second process
	 * compacts, drops images, or dedupes, and the first process's turns are gone
	 * from disk and from every later reader. Nothing surfaces it, because the
	 * process that lost the work is not the process that wrote the file.
	 *
	 * So a line is foreign only when its id was never ours: see {@link #isOwnId}.
	 */
	#foreignLines: string[] = [];
	/** One warning per file: a foreign writer stays foreign for the whole session. */
	#reportedForeignWriter = false;
	/**
	 * What this manager believes is at {@link #sessionFile}: the object the path
	 * named when it last published (`identity`, where the backend reports one) and
	 * how many bytes it has written to it. `null` means it has published nothing
	 * yet and cannot tell.
	 *
	 * An append goes through a writer HANDLE, and a full-file publish by anyone is
	 * a temp write plus a rename, so a second window's publish leaves this
	 * window's handle pointing at an unlinked inode. Appends through it then
	 * report success, are visible to nothing, and disappear when the last handle
	 * closes. Comparing this against a `statSync` is what makes that detectable
	 * without reading the file: a different inode means someone republished the
	 * path, whether or not the body they wrote is the same length as ours.
	 */
	#publishedFileState: {
		size: number;
		identity?: string;
		ctimeMs?: number;
		versionProof?: JournalVersionProof;
		lines?: PublishedLines;
		ownedIds?: Set<string>;
		/** Start of the first receipt appended after an entry. Loaded layouts exclude such receipts. */
		firstNonHeadReceiptOffset?: number;
	} | null = null;
	/**
	 * Integrity proof for an opened file-backed journal that did not adopt a full
	 * `#publishedFileState` layout (slotless or containing lines the loader skipped).
	 * Keeping this separate ensures the first rewrite still runs foreign-line refresh
	 * while appends, syncs, rewrites, and relocations remain protected against same-inode
	 * truncation or in-place alteration.
	 */
	#loadedVersionProof: JournalVersionProof | undefined;
	/**
	 * Lightweight `{ path, identity, size }` truncation floor retained when a file-backed
	 * publish or load succeeded on disk, `statSync` observed the inode and size, and
	 * capturing the full SHA-256 version proof failed (for example, transient `EMFILE`).
	 * Guards against same-inode truncation during the idle window before the next full
	 * rewrite re-establishes a verified hash proof; cleared whenever a full proof is
	 * established or the manager switches, deletes, or closes the file.
	 */
	#unverifiedPublishedFloor: {
		readonly path: string;
		readonly identity: string;
		readonly size: number;
	} | null = null;
	/** Receipt lines in file order, published in the journal head. */
	#receiptLines: string[] = [];
	#invalidReceiptEncoding = false;
	/** The receipts in {@link #receiptLines} that validate for this root. */
	#grants: SubagentLaunchGrant[] = [];
	/** Why {@link #grants} cannot be trusted (malformed, stale, or duplicate receipt), or undefined. */
	#grantsAmbiguous: string | undefined;
	/** Serialize grant publication and rollback, independently of other entry writers. */
	#grantTail = Promise.resolve();
	#pendingGrants?: { file: string | undefined; requests: GrantRequest[] };
	/**
	 * The line layout the most recent {@link #fileLines} or {@link #tailLines} pass produced,
	 * installed with {@link #lastBodyBytes} once that body is published.
	 */
	#lastBodyLines: PublishedLines | undefined;
	/** Owned entries actually serialized by a full rewrite with a foreign tail (no reusable offset layout). */
	#lastBodyOwnedIds: Set<string> | undefined;
	/** Full-prefix version proof computed from the most recent full-file body pass. */
	#lastBodyProof: JournalVersionProof | undefined;
	/**
	 * Index in `#entries` of the earliest entry an in-place update may have changed since a rewrite
	 * last started serializing, or `Infinity` when none has. Each rewrite takes it and resets it, so
	 * an update that lands while a rewrite runs is written by the next one.
	 */
	#firstUpdatedEntry = Number.POSITIVE_INFINITY;
	/**
	 * What the last {@link #coolUnreachablePayloads} walk that visited every entry read: the file
	 * object, the active path with its length, and how many cold entries had been read back. Every
	 * entry the index takes either extends its cached path, changing the length, or drops it, so the
	 * next path is another array, and a load replaces the cold store and the path together. A walk
	 * over the same four finds nothing new to move, and is skipped: a compaction's tail republish
	 * walks and the compaction then asks for a walk, and each took 21-43ms of the event loop on a
	 * 198,874-entry session.
	 */
	#cooledWalk: { identity: string; path: readonly SessionEntry[]; pathLength: number; warmed: number } | undefined;

	#artifactManager: ArtifactManager | null = null;
	#artifactManagerSessionFile: string | null = null;
	#adoptedArtifactManager: ArtifactManager | null = null;
	#inMemoryArtifacts: Map<string, string> | null = null;
	#inMemoryArtifactCounter = 0;

	#suppressBreadcrumb = false;
	#sessionNameChangedCallbacks = new Set<() => void>();
	#cwdChangedCallbacks = new Set<(previous: string, next: string) => void>();

	/**
	 * True when the caller passed an explicit `sessionDir` rather than letting one
	 * be derived. {@link moveTo} honours a pinned directory instead of relocating
	 * storage on a cwd change.
	 *
	 * This is recorded rather than inferred. `moveTo` used to guess at the same
	 * question by checking whether the directory's basename was the encoded form
	 * of the cwd, which cannot tell "the caller pinned this path" apart from "this
	 * session was opened from a file that happens to live somewhere arbitrary".
	 * The two want opposite things, and the guess silently gave the first one the
	 * second one's answer: a pinned directory was abandoned for the global
	 * sessions root.
	 */
	#sessionDirPinned: boolean;
	/**
	 * The last breadcrumb this manager wrote marked a lazy `/new` boundary whose
	 * JSONL is not yet on disk. Cleared (and the crumb re-stamped non-fresh) once
	 * the session materializes, so a materialized-then-deleted session still falls
	 * back to the most-recent session instead of being treated as a fresh crumb.
	 */
	#breadcrumbFresh = false;

	private constructor(
		cwd: string,
		sessionDir: string,
		persist: boolean,
		storage: SessionStorage,
		sessionDirPinned = false,
		operatorNotices?: OperatorNotices,
		instrumentation?: InstrumentationLevel,
		writerLease = false,
		readOnly = false,
	) {
		// The `#cwd` setter resolves the seed, so the field is absolute from the start.
		this.#cwd = cwd;
		this.#sessionDir = sessionDir;
		this.#sessionDirPinned = sessionDirPinned;
		this.#persist = persist;
		this.#storage = storage;
		this.#operatorNotices = operatorNotices;
		this.#instrumentation = instrumentation;
		this.#readOnly = readOnly;
		this.#writerLeaseEnabled = !readOnly && writerLease;

		if (persist && sessionDir) this.#storage.ensureDirSync(sessionDir);
	}

	/** Opt this session manager into cross-host exclusive writer leases across all subsequent switches and writes. */
	enableWriterLease(): void {
		if (this.#readOnly) {
			throw new Error("Cannot enable writer lease on a read-only SessionManager");
		}
		if (this.#isClosingOrClosed()) {
			throw new Error("Cannot enable writer lease on a closed SessionManager");
		}
		this.#releaseAllIdleTempMutationLeasesSync();
		this.#writerLeaseEnabled = true;
	}

	/** Whether this manager currently holds an active cross-host writer lease. */
	hasWriterLease(): boolean {
		return this.#writerLease !== undefined && !this.#writerLease.isReleased;
	}

	#isClosingOrClosed(): boolean {
		return this.#closed || this.#closing;
	}

	#usesFileSessionLease(): boolean {
		return this.#persist && this.#storage instanceof FileSessionStorage;
	}

	#invalidateLeaseKeyCache(): void {
		this.#cachedLeaseKeyFile = undefined;
		this.#cachedLeaseKey = undefined;
		this.#cachedLeaseKeyOnDisk = false;
		this.#writerLeaseFile = undefined;
	}

	#setWriterLease(lease: SessionLeaseHandle | undefined, verifiedSessionFile?: string): void {
		this.#writerLease = lease;
		this.#writerLeaseFile = lease !== undefined && !lease.isReleased ? verifiedSessionFile : undefined;
		if (lease !== undefined && verifiedSessionFile !== undefined && this.#sessionFile === verifiedSessionFile) {
			this.#cachedLeaseKeyFile = verifiedSessionFile;
			this.#cachedLeaseKey = lease.key;
			this.#cachedLeaseKeyOnDisk = this.#fileIsCurrent || this.#publishedFileState !== null;
		}
	}

	#cacheLeaseKey(sessionFile: string, key: string): void {
		if (this.#sessionFile !== sessionFile) return;
		this.#cachedLeaseKeyFile = sessionFile;
		this.#cachedLeaseKey = key;
		this.#cachedLeaseKeyOnDisk = this.#fileIsCurrent || this.#publishedFileState !== null;
	}

	async #resolveLeaseKey(sessionFile: string): Promise<string | undefined> {
		if (this.#cachedLeaseKeyFile === sessionFile && this.#cachedLeaseKey !== undefined) {
			return this.#cachedLeaseKey;
		}
		const key = await resolveSessionLeaseKey(sessionFile);
		if (key !== undefined) this.#cacheLeaseKey(sessionFile, key);
		return key;
	}

	#resolveLeaseKeySync(sessionFile: string): string | undefined {
		if (this.#cachedLeaseKeyFile === sessionFile && this.#cachedLeaseKey !== undefined) {
			return this.#cachedLeaseKey;
		}
		const key = resolveSessionLeaseKeySync(sessionFile);
		if (key !== undefined) this.#cacheLeaseKey(sessionFile, key);
		return key;
	}

	async #acquireLeaseForFile(sessionFile: string): Promise<SessionLeaseHandle | undefined> {
		if (this.#isClosingOrClosed()) {
			throw new Error("Cannot acquire session lease on a closed SessionManager");
		}
		if (!this.#usesFileSessionLease()) return undefined;
		const currentLease = this.#writerLease;
		if (currentLease && !currentLease.isReleased) {
			if (this.#writerLeaseFile === sessionFile) {
				return currentLease;
			}
			const targetKey = await this.#resolveLeaseKey(sessionFile);
			if (this.#isClosingOrClosed()) {
				throw new Error("Cannot acquire session lease on a closed SessionManager");
			}
			if (
				targetKey !== undefined &&
				this.#writerLease === currentLease &&
				!currentLease.isReleased &&
				targetKey === currentLease.key
			) {
				if (this.#sessionFile === sessionFile) {
					this.#writerLeaseFile = sessionFile;
				}
				return currentLease;
			}
		}
		const acquired = await acquireSessionLease(sessionFile);
		if (this.#isClosingOrClosed()) {
			await acquired.release();
			throw new Error("Cannot acquire session lease on a closed SessionManager");
		}
		return acquired;
	}

	async #ensurePersistentWriterLease(sessionFile: string): Promise<void> {
		if (this.#closed) {
			throw new Error("Cannot acquire session lease on a closed SessionManager");
		}
		if (!this.#usesFileSessionLease() || !this.#writerLeaseEnabled) return;
		const existingLease = this.#writerLease;
		if (existingLease && !existingLease.isReleased && this.#writerLeaseFile === sessionFile) {
			return;
		}
		const pendingKey = this.#tempLeaseLookupKey(sessionFile);
		const inflight = this.#pendingLeaseAcquires.get(pendingKey);
		if (inflight) {
			await inflight;
			return;
		}
		const acquirePromise = (async () => {
			const leaseBeforeResolve = this.#writerLease;
			if (leaseBeforeResolve && !leaseBeforeResolve.isReleased) {
				const targetKey = await this.#resolveLeaseKey(sessionFile);
				if (this.#closed) {
					throw new Error("Cannot acquire session lease on a closed SessionManager");
				}
				if (
					targetKey !== undefined &&
					this.#writerLease === leaseBeforeResolve &&
					!leaseBeforeResolve.isReleased &&
					targetKey === leaseBeforeResolve.key
				) {
					if (this.#sessionFile === sessionFile) {
						this.#writerLeaseFile = sessionFile;
					}
					return;
				}
			}
			if (this.#closed) {
				throw new Error("Cannot acquire session lease on a closed SessionManager");
			}
			if (this.#sessionFile && this.#tempLeaseLookupKey(this.#sessionFile) !== pendingKey) {
				return;
			}
			const nextLease = await acquireSessionLease(sessionFile);
			if (this.#closed) {
				await nextLease.release();
				throw new Error("Cannot acquire session lease on a closed SessionManager");
			}
			if (this.#sessionFile && this.#tempLeaseLookupKey(this.#sessionFile) !== pendingKey) {
				await nextLease.release();
				return;
			}
			const previousLease = this.#writerLease;
			this.#setWriterLease(nextLease, this.#sessionFile === sessionFile ? sessionFile : undefined);
			if (previousLease && previousLease !== nextLease) await previousLease.release();
		})().finally(() => {
			if (this.#pendingLeaseAcquires.get(pendingKey) === acquirePromise) {
				this.#pendingLeaseAcquires.delete(pendingKey);
			}
		});
		this.#pendingLeaseAcquires.set(pendingKey, acquirePromise);
		await acquirePromise;
	}

	#ensurePersistentWriterLeaseSync(sessionFile: string): void {
		if (this.#closed) {
			throw new Error("Cannot acquire session lease on a closed SessionManager");
		}
		if (!this.#usesFileSessionLease() || !this.#writerLeaseEnabled) return;
		const currentLease = this.#writerLease;
		if (currentLease && !currentLease.isReleased) {
			if (this.#writerLeaseFile === sessionFile) return;
			const targetKey = this.#resolveLeaseKeySync(sessionFile);
			if (targetKey !== undefined && targetKey === currentLease.key) {
				if (this.#sessionFile === sessionFile) {
					this.#writerLeaseFile = sessionFile;
				}
				return;
			}
		}
		const nextLease = acquireSessionLeaseSync(sessionFile);
		const previousLease = this.#writerLease;
		this.#setWriterLease(nextLease, this.#sessionFile === sessionFile ? sessionFile : undefined);
		if (previousLease && previousLease !== nextLease) previousLease.releaseSync();
	}

	/**
	 * Hold outgoing writer leases across a multi-step session switch until the
	 * caller commits or rolls back. While active, switching from A to B keeps A's
	 * lease held so another writer cannot claim A before rollback completes.
	 */
	beginWriterLeaseTransaction(): SessionWriterLeaseTransaction {
		const tx: WriterLeaseTransactionState = { stashedLeases: [], finished: false };
		this.#writerLeaseTxStack.push(tx);
		const finish = async (): Promise<void> => {
			if (tx.finished) return;
			tx.finished = true;
			const idx = this.#writerLeaseTxStack.lastIndexOf(tx);
			if (idx >= 0) this.#writerLeaseTxStack.splice(idx, 1);
			const toRelease = tx.stashedLeases.splice(0);
			let firstError: unknown;
			for (const lease of toRelease) {
				if (lease === this.#writerLease || lease.isReleased) continue;
				if (this.#writerLeaseTxStack.some(other => other.stashedLeases.includes(lease))) continue;
				try {
					await lease.release();
				} catch (error) {
					firstError ??= error;
				}
			}
			if (firstError !== undefined) throw firstError;
		};
		return {
			commit: finish,
			rollback: finish,
		};
	}

	async #releaseOrStashPreviousLease(previousLease: SessionLeaseHandle | undefined): Promise<void> {
		if (!previousLease || previousLease === this.#writerLease || previousLease.isReleased) return;
		if (!this.#isClosingOrClosed()) {
			const activeTx = this.#writerLeaseTxStack.at(-1);
			if (activeTx) {
				if (!activeTx.stashedLeases.includes(previousLease)) {
					activeTx.stashedLeases.push(previousLease);
				}
				return;
			}
		}
		await previousLease.release();
	}

	#findStashedTransactionLease(key: string): SessionLeaseHandle | undefined {
		for (let i = this.#writerLeaseTxStack.length - 1; i >= 0; i--) {
			const lease = this.#writerLeaseTxStack[i]!.stashedLeases.find(
				candidate => !candidate.isReleased && candidate.key === key,
			);
			if (lease) return lease;
		}
		return undefined;
	}

	#takeStashedTransactionLease(lease: SessionLeaseHandle): void {
		for (const tx of this.#writerLeaseTxStack) {
			const idx = tx.stashedLeases.indexOf(lease);
			if (idx >= 0) tx.stashedLeases.splice(idx, 1);
		}
	}

	#tempLeaseLookupKey(sessionFile: string): string {
		const resolved = path.resolve(sessionFile);
		return process.platform === "win32" ? resolved.toLowerCase() : resolved;
	}

	#hasInFlightTempLeaseTransition(sessionFile: string): boolean {
		if (this.#writerLeaseEnabled || !this.#usesFileSessionLease()) return false;
		if (this.#tempMutationAcquiring.size === 0 && this.#tempMutationReleasing.size === 0) {
			return false;
		}
		const canonicalKey = this.#resolveLeaseKeySync(sessionFile);
		if (
			canonicalKey !== undefined &&
			(this.#tempMutationAcquiring.has(canonicalKey) || this.#tempMutationReleasing.has(canonicalKey))
		) {
			return true;
		}
		const lookupKey = this.#tempLeaseLookupKey(sessionFile);
		return this.#tempMutationAcquiring.has(lookupKey) || this.#tempMutationReleasing.has(lookupKey);
	}

	#releaseIdleTempMutationLeaseSync(entry: TempMutationLeaseEntry): void {
		if (entry.depth > 0) return;
		const unregister = entry.unregisterYield;
		entry.unregisterYield = undefined;
		unregister?.();
		if (this.#tempMutationLeases.get(entry.key) !== entry) return;
		this.#tempMutationLeases.delete(entry.key);
		if (!entry.handle.isReleased) {
			entry.handle.releaseSync();
		}
	}

	#releaseAllIdleTempMutationLeasesSync(): void {
		if (this.#tempMutationLeases.size === 0) return;
		for (const entry of [...this.#tempMutationLeases.values()]) {
			this.#releaseIdleTempMutationLeaseSync(entry);
		}
	}

	async #releaseAllIdleTempMutationLeases(): Promise<void> {
		if (this.#tempMutationLeases.size === 0) return;
		let firstError: unknown;
		for (const entry of [...this.#tempMutationLeases.values()]) {
			if (entry.depth > 0) continue;
			const unregister = entry.unregisterYield;
			entry.unregisterYield = undefined;
			unregister?.();
			if (this.#tempMutationLeases.get(entry.key) !== entry) continue;
			this.#tempMutationLeases.delete(entry.key);
			if (entry.handle.isReleased) continue;
			try {
				const releasePromise = entry.handle.release().finally(() => {
					if (this.#tempMutationReleasing.get(entry.key) === releasePromise) {
						this.#tempMutationReleasing.delete(entry.key);
					}
				});
				this.#tempMutationReleasing.set(entry.key, releasePromise);
				await releasePromise;
			} catch (error) {
				firstError ??= error;
			}
		}
		if (firstError !== undefined) throw firstError;
	}

	async #releaseTempMutationLease(entry: TempMutationLeaseEntry): Promise<void> {
		entry.depth--;
		if (entry.depth > 0) return;
		const unregister = entry.unregisterYield;
		entry.unregisterYield = undefined;
		unregister?.();
		if (this.#tempMutationLeases.get(entry.key) === entry) {
			this.#tempMutationLeases.delete(entry.key);
		}
		if (entry.handle.isReleased) return;
		const releasePromise = entry.handle.release().finally(() => {
			if (this.#tempMutationReleasing.get(entry.key) === releasePromise) {
				this.#tempMutationReleasing.delete(entry.key);
			}
		});
		this.#tempMutationReleasing.set(entry.key, releasePromise);
		await releasePromise;
	}

	#releaseTempMutationLeaseSync(entry: TempMutationLeaseEntry, releaseImmediately = false): void {
		entry.depth--;
		if (entry.depth > 0) return;
		if (releaseImmediately || this.#isClosingOrClosed() || entry.handle.isReleased) {
			const unregister = entry.unregisterYield;
			entry.unregisterYield = undefined;
			unregister?.();
			if (this.#tempMutationLeases.get(entry.key) === entry) {
				this.#tempMutationLeases.delete(entry.key);
			}
			if (!entry.handle.isReleased) {
				entry.handle.releaseSync();
			}
			return;
		}
		// Keep the temporary lease cached as an idle burst lease across a tight synchronous
		// append loop so only one acquire/release runs per turn while the real on-disk lock
		// remains held for every byte appended. Any in-process contender yields it immediately
		// and the next microtask releases it automatically.
		if (entry.unregisterYield === undefined) {
			entry.unregisterYield = registerIdleSessionLeaseYield(entry.key, () => {
				this.#releaseIdleTempMutationLeaseSync(entry);
			});
		}
		if (!entry.idleReleaseScheduled) {
			entry.idleReleaseScheduled = true;
			queueMicrotask(() => {
				entry.idleReleaseScheduled = false;
				this.#releaseIdleTempMutationLeaseSync(entry);
			});
		}
	}

	async #withMutationLease<T>(sessionFile: string, fn: () => Promise<T>): Promise<T> {
		if (this.#closed) {
			throw new Error("Cannot acquire session lease on a closed SessionManager");
		}
		if (!this.#usesFileSessionLease()) return await fn();
		if (this.#writerLeaseEnabled) {
			await this.#ensurePersistentWriterLease(sessionFile);
			return await fn();
		}
		const syncKey = this.#resolveLeaseKeySync(sessionFile);
		const currentLease = this.#writerLease;
		if (syncKey !== undefined && currentLease && !currentLease.isReleased && currentLease.key === syncKey) {
			return await fn();
		}
		if (syncKey !== undefined) {
			const activeTemp = this.#tempMutationLeases.get(syncKey);
			if (activeTemp && !activeTemp.handle.isReleased) {
				activeTemp.depth++;
				try {
					return await fn();
				} finally {
					await this.#releaseTempMutationLease(activeTemp);
				}
			}
		}
		const trackingKey = syncKey ?? this.#tempLeaseLookupKey(sessionFile);
		const existingPending = this.#tempMutationAcquiring.get(trackingKey);
		if (existingPending) {
			existingPending.claimants++;
			const entry = await existingPending.promise;
			try {
				return await fn();
			} finally {
				await this.#releaseTempMutationLease(entry);
			}
		}

		const { promise, resolve, reject } = Promise.withResolvers<TempMutationLeaseEntry>();
		const newPending: PendingTempLeaseAcquisition = {
			trackingKey,
			claimants: 1,
			promise,
		};
		this.#tempMutationAcquiring.set(trackingKey, newPending);
		void (async () => {
			try {
				const releasing = this.#tempMutationReleasing.get(trackingKey);
				if (releasing !== undefined) {
					await releasing.catch(() => undefined);
				}
				if (this.#closed) {
					throw new Error("Cannot acquire session lease on a closed SessionManager");
				}
				const canonicalKey = syncKey ?? (await this.#resolveLeaseKey(sessionFile));
				if (canonicalKey !== undefined) {
					const existingAfterRelease = this.#tempMutationLeases.get(canonicalKey);
					if (existingAfterRelease && !existingAfterRelease.handle.isReleased) {
						existingAfterRelease.depth += newPending.claimants;
						if (this.#tempMutationAcquiring.get(trackingKey) === newPending) {
							this.#tempMutationAcquiring.delete(trackingKey);
						}
						resolve(existingAfterRelease);
						return;
					}
				}
				const lease = await acquireSessionLease(sessionFile);
				if (this.#closed) {
					await lease.release();
					throw new Error("Cannot acquire session lease on a closed SessionManager");
				}
				this.#cacheLeaseKey(sessionFile, lease.key);
				const entry: TempMutationLeaseEntry = {
					key: lease.key,
					handle: lease,
					depth: newPending.claimants,
					idleReleaseScheduled: false,
				};
				this.#tempMutationLeases.set(lease.key, entry);
				if (this.#tempMutationAcquiring.get(trackingKey) === newPending) {
					this.#tempMutationAcquiring.delete(trackingKey);
				}
				resolve(entry);
			} catch (error) {
				if (this.#tempMutationAcquiring.get(trackingKey) === newPending) {
					this.#tempMutationAcquiring.delete(trackingKey);
				}
				reject(error);
			}
		})();

		const entry = await promise;
		try {
			return await fn();
		} finally {
			await this.#releaseTempMutationLease(entry);
		}
	}

	#withMutationLeaseSync<T>(sessionFile: string, fn: () => T): T {
		if (this.#closed) {
			throw new Error("Cannot acquire session lease on a closed SessionManager");
		}
		if (!this.#usesFileSessionLease()) return fn();
		if (this.#writerLeaseEnabled) {
			this.#ensurePersistentWriterLeaseSync(sessionFile);
			return fn();
		}
		const existingKey = this.#resolveLeaseKeySync(sessionFile);
		const currentLease = this.#writerLease;
		if (existingKey !== undefined && currentLease && !currentLease.isReleased && currentLease.key === existingKey) {
			return fn();
		}
		if (existingKey !== undefined) {
			const activeTemp = this.#tempMutationLeases.get(existingKey);
			if (activeTemp && !activeTemp.handle.isReleased) {
				activeTemp.depth++;
				let threw = false;
				try {
					return fn();
				} catch (error) {
					threw = true;
					throw error;
				} finally {
					this.#releaseTempMutationLeaseSync(activeTemp, threw);
				}
			}
		}
		const lease = acquireSessionLeaseSync(sessionFile);
		this.#cacheLeaseKey(sessionFile, lease.key);
		const entry: TempMutationLeaseEntry = {
			key: lease.key,
			handle: lease,
			depth: 1,
			idleReleaseScheduled: false,
		};
		this.#tempMutationLeases.set(lease.key, entry);
		let threw = false;
		try {
			return fn();
		} catch (error) {
			threw = true;
			throw error;
		} finally {
			this.#releaseTempMutationLeaseSync(entry, threw);
		}
	}

	async #releaseWriterLease(): Promise<void> {
		const lease = this.#writerLease;
		this.#setWriterLease(undefined);
		this.#invalidateLeaseKeyCache();
		const stashed: SessionLeaseHandle[] = [];
		for (const tx of this.#writerLeaseTxStack.splice(0)) {
			tx.finished = true;
			stashed.push(...tx.stashedLeases.splice(0));
		}
		let firstError: unknown;
		if (lease) {
			try {
				await lease.release();
			} catch (error) {
				firstError ??= error;
			}
		}
		for (const extra of stashed) {
			if (extra === lease || extra.isReleased) continue;
			try {
				await extra.release();
			} catch (error) {
				firstError ??= error;
			}
		}
		try {
			await this.#releaseAllIdleTempMutationLeases();
		} catch (error) {
			firstError ??= error;
		}
		if (firstError !== undefined) throw firstError;
	}

	get #blobs(): BlobStore {
		const key = this.#sessionFile ?? this.#sessionDir;
		if (this.#blobStore === undefined || this.#blobStoreKey !== key) {
			const dir = this.#sessionFile === undefined ? this.#sessionDir : path.dirname(this.#sessionFile);
			this.#blobStore = new BlobStore(blobsDirForSessionDir(dir));
			this.#blobStoreKey = key;
		}
		return this.#blobStore;
	}

	#rememberBreadcrumb(cwd: string, sessionFile: string, fresh = false): void {
		this.#breadcrumbFresh = fresh;
		if (this.#suppressBreadcrumb) return;
		writeTerminalBreadcrumb(cwd, sessionFile, fresh);
	}

	/**
	 * Re-stamp a fresh `/new` breadcrumb as non-fresh once the session has
	 * materialized on disk. A no-op unless the current breadcrumb is still fresh.
	 */
	#materializeBreadcrumb(): void {
		if (!this.#breadcrumbFresh || !this.#sessionFile) return;
		this.#rememberBreadcrumb(this.#cwd, this.#sessionFile, false);
	}

	#clearDiskError(): void {
		this.#diskFailure = undefined;
		this.#diskFailureLogged = false;
		this.#integrityFault = undefined;
		this.#integrityFaultLogged = false;
	}

	/**
	 * Give a latched persistence fault one attempt to heal, and say whether there
	 * was one to heal.
	 *
	 * A failed write latches `#diskFailure`, and every later persist refused on the
	 * strength of that latch: the next append threw the OLD error at a caller doing
	 * nothing wrong, the disk chain refused to run the work, and `close()` rethrew
	 * instead of publishing. A fault is a moment, not a property of the session. A
	 * disk that fills and is emptied, a network mount that blips, a directory whose
	 * permissions are fixed while the session is open: after any of those the
	 * conversation is still whole in memory and cannot reach the file again, so
	 * every turn from the fault onwards is lost with a healthy disk underneath it.
	 *
	 * The attempt needs no schedule and no backoff, because a full-file publish is
	 * self-sufficient: it writes every entry this manager holds, so ONE successful
	 * rewrite makes the file whole again however many appends were refused before
	 * it. An append takes the attempt on the disk chain (`#publishInBackground`),
	 * so the entries that arrive before it runs share it and none of them waits on
	 * it, and a fault that is still there simply latches again.
	 */
	#retryPersistenceAfterFailure(): boolean {
		if (this.#integrityFault) return false;
		if (!this.#diskFailure) return false;
		// Unlatch, but leave `#diskFailureLogged` alone. A broken disk retries on every
		// entry, and clearing the reported flag here would put one notice on screen per
		// entry for a fault the operator already knows about. Only a successful publish
		// clears it (`#clearDiskError`), which is what makes the NEXT fault speak.
		this.#diskFailure = undefined;
		this.#fileIsCurrent = false;
		this.#rewriteRequired = true;
		return true;
	}

	#noteDiskFailure(errorLike: unknown): Error {
		const error = toError(errorLike);
		const isIntegrityError = error instanceof SessionJournalIntegrityError;
		if (isIntegrityError && !this.#integrityFault) {
			this.#integrityFault = error;
		}
		if (!this.#diskFailure || isIntegrityError) {
			this.#diskFailure = this.#integrityFault ?? error;
		}
		this.#fileIsCurrent = false;
		this.#rewriteRequired = true;
		// What reached the file is no longer known, so the next rewrite writes all of it.
		this.#firstUpdatedEntry = 0;

		const shouldNotifyIntegrity = this.#integrityFault !== undefined && !this.#integrityFaultLogged;
		const shouldNotifyTransient = this.#integrityFault === undefined && !this.#diskFailureLogged;
		if (shouldNotifyIntegrity || shouldNotifyTransient) {
			if (shouldNotifyIntegrity) {
				this.#integrityFaultLogged = true;
			}
			this.#diskFailureLogged = true;
			const reportedError = shouldNotifyIntegrity ? this.#integrityFault! : error;
			logger.error("Session persistence error.", {
				sessionFile: this.#sessionFile,
				error: reportedError.message,
				stack: reportedError.stack,
			});
			// The log alone reaches nobody: the default transports are file-only and a
			// TUI cannot use the console. The conversation continuing on screen while
			// nothing of it is being saved is exactly the state an operator has to be
			// told about, so it goes to the channel a surface renders. Once per fault:
			// `#clearDiskError` resets this, so a fresh fault after a recovery speaks
			// again and a fault that stays put does not repeat itself every entry.
			const guidance = shouldNotifyIntegrity
				? "The file on disk was modified in place and was left untouched; reopen the session to recover."
				: "It is still complete in this window and the whole file is rewritten on the next attempt.";
			this.#operatorNotices?.error(
				"session",
				`could not write this conversation to ${this.#sessionFile ?? "its transcript"} (${reportedError.message}). ${guidance}`,
			);
		}

		return this.#diskFailure;
	}

	#scheduleDiskWork(work: () => Promise<void>, options: DiskQueueOptions = {}): Promise<void> {
		const epoch = options.epoch ?? this.#diskEpoch;
		// The PREVIOUS disk write's failure was already delivered to its own caller and latched in
		// `#diskFailure`, which the work below rethrows for anyone who has not opted out. Chaining onto the
		// caught copy is what keeps one bad write from rejecting every later one.
		const scheduled = this.#diskTail
			.catch(() => undefined)
			.then(async () => {
				if (!options.ignoreEpoch && epoch !== this.#diskEpoch) return;
				if (this.#diskFailure && !options.ignorePriorError) throw this.#diskFailure;
				await work();
			});

		const reported = scheduled.catch(err => {
			// A discarded stage left the old journal intact. Do not latch a
			// persistence failure or force the next append to rewrite the file.
			if (options.stagingSignal?.aborted && Object.is(err, options.stagingSignal.reason)) throw err;
			const error = this.#noteDiskFailure(err);
			throw options.ignorePriorError ? toError(err) : error;
		});
		// `reported` is returned and carries the failure (and `#noteDiskFailure` records it); the tail only
		// orders the next write.
		this.#diskTail = reported.catch(() => undefined);
		return reported;
	}

	async #drainAndCloseWriter(): Promise<void> {
		try {
			await this.#scheduleDiskWork(
				async () => {
					await this.#closeWriterHandle();
				},
				{ ignorePriorError: true, ignoreEpoch: true },
			);
		} finally {
			this.#writer = undefined;
			this.#diskTail = Promise.resolve();
		}
	}

	#activeVersionProof(): JournalVersionProof | undefined {
		return this.#publishedFileState?.versionProof ?? this.#loadedVersionProof;
	}

	#syncPublishedProofFromWriter(writer: SessionStorageWriter): void {
		if (writer.getError()) return;
		const proof = writer.getVersionProof?.();
		if (!proof) return;
		const state = this.#publishedFileState;
		if (state === null) {
			const previous = this.#loadedVersionProof;
			if (!previous) return;
			if (previous.identity !== undefined && proof.identity !== undefined && proof.identity !== previous.identity) {
				return;
			}
			if (proof.size < previous.size) return;
			const grew = proof.size > previous.size || proof.bodySha256 !== previous.bodySha256;
			const nextProof: JournalVersionProof = {
				...proof,
				titleSlotSha256:
					!grew && previous.titleSlotSha256 !== undefined
						? previous.titleSlotSha256
						: (proof.titleSlotSha256 ?? previous.titleSlotSha256),
				ctimeMs:
					!grew &&
					previous.ctimeMs !== undefined &&
					(proof.ctimeMs === undefined || previous.ctimeMs > proof.ctimeMs)
						? previous.ctimeMs
						: proof.ctimeMs,
				mtimeMs:
					!grew &&
					previous.mtimeMs !== undefined &&
					(proof.mtimeMs === undefined || previous.mtimeMs > proof.mtimeMs)
						? previous.mtimeMs
						: proof.mtimeMs,
			};
			carryJournalVersionProofHasher(grew ? proof : previous, nextProof);
			this.#loadedVersionProof = nextProof;
			return;
		}
		if (state.identity !== undefined && proof.identity !== undefined && proof.identity !== state.identity) return;
		const previous = state.versionProof;
		if (previous && proof.size < previous.size) return;
		const grew = !previous || proof.size > previous.size || proof.bodySha256 !== previous.bodySha256;
		const titleSlotSha256 =
			!grew && previous?.titleSlotSha256 !== undefined
				? previous.titleSlotSha256
				: (proof.titleSlotSha256 ?? previous?.titleSlotSha256);
		let nextCtimeMs: number | undefined;
		if (proof.size !== state.size) {
			nextCtimeMs = undefined;
		} else if (grew || state.ctimeMs === undefined) {
			nextCtimeMs = proof.ctimeMs;
		} else if (proof.ctimeMs !== undefined && proof.ctimeMs > state.ctimeMs) {
			nextCtimeMs = proof.ctimeMs;
		} else {
			nextCtimeMs = state.ctimeMs;
		}
		const nextMtimeMs =
			!grew && previous?.mtimeMs !== undefined && (proof.mtimeMs === undefined || previous.mtimeMs > proof.mtimeMs)
				? previous.mtimeMs
				: proof.mtimeMs;
		const nextProof: JournalVersionProof = {
			...proof,
			titleSlotSha256,
			ctimeMs: nextCtimeMs ?? proof.ctimeMs,
			mtimeMs: nextMtimeMs,
		};
		carryJournalVersionProofHasher(grew ? proof : (previous ?? proof), nextProof);
		state.versionProof = nextProof;
		state.ctimeMs = nextCtimeMs;
	}

	/**
	 * Verify that an already-published file-backed journal still retains its verified
	 * published prefix on the same inode before mutating, relocating, or rewriting it.
	 * Atomic replacements on a different inode are left to the foreign-line merge / CAS path.
	 * Transient I/O errors (such as EMFILE or EACCES) surface as retryable disk failures
	 * without latching a permanent integrity fault.
	 */
	#assertPublishedJournalIntact(filePath = this.#sessionFile): void {
		if (!this.#persist || !filePath || !(this.#storage instanceof FileSessionStorage)) return;
		if (this.#integrityFault) throw this.#integrityFault;
		const state = this.#publishedFileState;
		const proof = this.#activeVersionProof();
		if (state !== null && state.size > 0 && !proof) {
			throw this.#noteDiskFailure(
				new SessionJournalIntegrityError(
					filePath,
					"Session journal refused mutation: published journal version proof is unavailable",
				),
			);
		}
		if (!proof) {
			const floor = this.#unverifiedPublishedFloor;
			if (floor !== null && path.resolve(filePath) === floor.path) {
				// Guards same-inode truncation during the unverified-probe window after a
				// transient post-publish or load-time probe failure; same-size in-place edits
				// without a hash proof are outside this window until the next full rewrite
				// re-establishes the hash.
				let current: SessionStorageStat;
				try {
					current = this.#storage.statSync(filePath);
				} catch (error) {
					if (isEnoent(error)) return;
					throw this.#noteDiskFailure(error);
				}
				if (current.identity === floor.identity && current.size < floor.size) {
					throw this.#noteDiskFailure(
						new SessionJournalIntegrityError(
							filePath,
							`Session journal refused mutation: journal shrank on same inode (${current.size} < ${floor.size} bytes)`,
						),
					);
				}
			}
			return;
		}
		let status: JournalVersionCheckResult;
		try {
			status = this.#storage.verifyJournalVersionSync(filePath, proof);
		} catch (error) {
			throw this.#noteDiskFailure(error);
		}
		if (status === "valid" || status === "different-inode" || status === "absent") return;
		if (status === "unreadable") {
			throw this.#noteDiskFailure(new Error("Session journal could not be verified due to an unreadable target"));
		}
		const message =
			status === "truncated"
				? `Session journal refused mutation: journal shrank on same inode (< ${proof.size} bytes)`
				: status === "modified"
					? "Session journal refused mutation: published journal bytes were altered in place on same inode"
					: "Session journal refused mutation: current journal has an unrelated or unverifiable session header";
		throw this.#noteDiskFailure(new SessionJournalIntegrityError(filePath, message));
	}

	#closeWriterEventually(): void {
		const writer = this.#writer;
		this.#writer = undefined;
		// Nobody awaits this close, so a failure here used to vanish -- and this writer holds the session's
		// JSONL: a close that fails can mean buffered entries never reached disk. Reported so a truncated
		// session file has an explanation.
		if (writer) {
			this.#syncPublishedProofFromWriter(writer);
			void writer.close().catch((error: unknown) => {
				logger.warn("session writer close failed; buffered entries may be lost", {
					error: errorMessage(error),
				});
			});
		}
	}

	async #closeWriterHandle(): Promise<void> {
		const writer = this.#writer;
		if (!writer) return;
		this.#writer = undefined;
		this.#syncPublishedProofFromWriter(writer);
		await writer.close();
	}

	#appendWriter(): SessionStorageWriter {
		if (!this.#sessionFile) throw new Error("Cannot open a session writer before a session file exists");

		if (this.#writer?.isOpen()) return this.#writer;

		this.#writer = this.#storage.openWriter(this.#sessionFile, {
			flags: "a",
			onError: err => this.#noteDiskFailure(err),
			expectedVersion: this.#activeVersionProof(),
		});
		return this.#writer;
	}

	#lineFor(entry: FileEntry): string {
		return `${stringifyJson(prepareEntryForPersistence(entry, this.#blobs)) ?? "null"}\n`;
	}

	/**
	 * The header's line, without the title and its source. The title slot written ahead of the header
	 * holds them and a load reads them from there, so a header line carrying them is a second copy that
	 * no reader uses, and a rename that changed it would stop every later rewrite keeping the lines
	 * that follow the header.
	 */
	#headerLine(): string {
		const { title: _title, titleSource: _titleSource, ...header } = this.#header;
		return this.#lineFor(header);
	}

	#titleSlotLine(): string {
		return serializeTitleSlot({
			title: this.#sessionName,
			source: this.#titleSource,
			updatedAt: this.#titleUpdatedAt || this.#header.timestamp,
		});
	}

	/**
	 * The whole file as this manager would publish it: the title slot, the header,
	 * our entries, and finally any line another writer appended (see
	 * {@link #foreignLines}). The foreign tail goes last because its entries hang
	 * off ids we already emitted, so parents still precede children.
	 *
	 * A factory over chunks rather than one string, because the joined body is a
	 * second copy of the entire transcript on top of the lines it is made of: a
	 * 253MiB session rewrote at a peak of 684MiB above baseline and held the loop
	 * for 554ms in one stretch. Each pass records its own byte total in
	 * {@link #lastBodyBytes}, so `#notePublishedFile` costs no second
	 * serialization, and the total resets per pass so a body written twice (the
	 * EPERM fallback re-writes it at the target path) still reports one file's
	 * size. Read it only after the write returns.
	 */
	#fileBody(): SessionFileBody {
		return () => batchLines(this.#fileLines());
	}

	/**
	 * Every line of the file, in publish order. A pass records the file's size in
	 * {@link #lastBodyBytes} and, unless another writer's line is in it, where each
	 * entry's line starts in {@link #lastBodyLines}.
	 */
	*#fileLines(): Generator<string> {
		this.#lastBodyBytes = 0;
		this.#lastBodyLines = undefined;
		this.#lastBodyOwnedIds = undefined;
		this.#lastBodyProof = undefined;
		const titleSlot = this.#titleSlotLine();
		const titleSlotBuf = Buffer.from(titleSlot, "utf-8");
		const titleSlotSha256 = createHash("sha256").update(titleSlotBuf).digest("hex");
		const bodyHasher = createHash("sha256");
		const header = this.#headerLine();
		const foreign = this.#foreignLines;
		const lines: PublishedLines = { base: this.#entries, baseLength: 0, appended: [], entryOffsets: [] };
		yield titleSlot;
		bodyHasher.update(header, "utf-8");
		yield header;
		let offset = SESSION_TITLE_SLOT_BYTES + Buffer.byteLength(header, "utf-8");
		for (const receipt of this.#receiptLines) {
			const line = `${receipt}\n`;
			offset += Buffer.byteLength(line, "utf-8");
			bodyHasher.update(line, "utf-8");
			yield line;
		}
		let bytes = yield* this.#entryLines(lines, 0, offset, bodyHasher);
		for (const raw of foreign) {
			const line = raw.endsWith("\n") ? raw : `${raw}\n`;
			bytes += Buffer.byteLength(line, "utf-8");
			bodyHasher.update(line, "utf-8");
			yield line;
		}
		this.#lastBodyBytes = bytes;
		this.#lastBodyProof =
			bytes > titleSlotBuf.length
				? {
						size: bytes,
						bodyStart: titleSlotBuf.length,
						bodySha256: bodyHasher.copy().digest("hex"),
						titleSlotSha256,
						sessionId: this.#sessionId,
					}
				: undefined;
		if (this.#lastBodyProof) {
			attachJournalVersionProofHasher(this.#lastBodyProof, bodyHasher);
		}
		if (foreign.length === 0) {
			this.#lastBodyLines = lines;
		} else {
			// Foreign lines invalidate the offset layout for future tail rewrites,
			// but cannot erase evidence of which owned entries we actually published.
			const ownedIds = new Set<string>();
			for (let i = 0; i < lines.baseLength; i++) ownedIds.add(lines.base[i]!.id);
			for (const entry of lines.appended) ownedIds.add(entry.id);
			this.#lastBodyOwnedIds = ownedIds;
		}
	}

	/**
	 * The lines of `#entries` from index `from` on, the first starting at byte `offset`. Each entry
	 * and its offset is recorded in `lines`: as a longer run of the base when the base is this
	 * `#entries` and ends at `from`, otherwise appended. Returns the offset after the last line.
	 */
	*#entryLines(lines: PublishedLines, from: number, offset: number, bodyHasher?: Hash): Generator<string, number> {
		const entries = this.#entries;
		const extendsBase = lines.base === entries && lines.baseLength === from && lines.appended.length === 0;
		for (let i = from; i < entries.length; i++) {
			const entry = entries[i]!;
			const line = this.#lineFor(entry);
			if (extendsBase) lines.baseLength = i + 1;
			else lines.appended.push(entry);
			lines.entryOffsets.push(offset);
			offset += Buffer.byteLength(line, "utf-8");
			bodyHasher?.update(line, "utf-8");
			yield line;
		}
		return offset;
	}

	/**
	 * The lines a tail rewrite writes after the first `keep` entries of `lines`, the first starting
	 * at byte `start` of the new file. `lines` is cut back to those entries and extended to describe
	 * the new file.
	 */
	*#tailLines(lines: PublishedLines, keep: number, start: number): Generator<string> {
		this.#lastBodyBytes = 0;
		this.#lastBodyLines = undefined;
		this.#lastBodyOwnedIds = undefined;
		this.#lastBodyProof = undefined;
		// The plan matched every kept entry against `#entries`, so while the base is still that array the
		// kept entries are its first `keep`, appended ones included.
		if (this.#entries === lines.base || keep <= lines.baseLength) {
			lines.baseLength = keep;
			lines.appended.length = 0;
		} else {
			lines.appended.length = keep - lines.baseLength;
		}
		lines.entryOffsets.length = keep;
		this.#lastBodyBytes = yield* this.#entryLines(lines, keep, start);
		this.#lastBodyLines = lines;
	}

	/**
	 * How much of the published file a rewrite can keep: the first `keep` entry lines, ending at
	 * byte `keepBytes`, when the storage can copy them and the file is still exactly what
	 * {@link #publishedFileState} describes. `undefined` when the whole file has to be written.
	 *
	 * `updatedFrom` is the earliest entry an in-place update may have changed. An entry replaced,
	 * dropped or reordered since the publish ends the kept run too, because it no longer matches the
	 * entry whose line is at that position. The header is not kept: every tail rewrite writes the
	 * title slot and the header again, so a header that changed (a moved working directory) costs
	 * its own line, not the transcript.
	 */
	#tailRewritePlan(updatedFrom: number): { lines: PublishedLines; keep: number; keepBytes: number } | undefined {
		const state = this.#publishedFileState;
		const lines = state?.lines;
		if (!state || !lines || !this.#storage.rewriteTailAtomic || this.#foreignLines.length > 0) return undefined;
		if (!this.#fileIsExactlyAsPublished()) return undefined;
		const entries = this.#entries;
		const { base, baseLength, appended, entryOffsets } = lines;
		let keep = Math.min(updatedFrom, entryOffsets.length, entries.length);
		// The base matches without a walk while it is `#entries`, which only grows while its file is current.
		for (let i = base === entries ? Math.min(keep, baseLength) : 0; i < keep; i++) {
			if ((i < baseLength ? base[i] : appended[i - baseLength]) !== entries[i]) {
				keep = i;
				break;
			}
		}
		if (keep === 0) return undefined;
		const keepBytes = keep < entryOffsets.length ? entryOffsets[keep]! : state.size;
		// The new head already includes every receipt. Do not copy one again with the entries.
		const receiptOffset = state.firstNonHeadReceiptOffset;
		if (receiptOffset !== undefined && receiptOffset < keepBytes) return undefined;
		return { lines, keep, keepBytes };
	}

	/**
	 * Publish the file at `sessionFile` atomically, writing only the head and the lines after the
	 * kept prefix when {@link #tailRewritePlan} finds one. Returns how many bytes the kept lines moved.
	 */
	async #publishAtomically(
		sessionFile: string,
		epoch: number,
		updatedFrom: number,
		refresh: ForeignLineRefreshResult,
		stagingSignal?: AbortSignal,
		canPublishSource?: (sourcePath?: string) => boolean,
	): Promise<number> {
		this.#assertCanPublishReceiptLines();
		const options: WriteTextAtomicOptions = {
			stagingSignal,
			commitGuard: (sourcePath?: string) => this.#diskEpoch === epoch && (canPublishSource?.(sourcePath) ?? true),
			sourceSnapshot: refresh.sourceSnapshot,
			expectedDiskSize: refresh.expectedDiskSize,
		};
		const plan = this.#tailRewritePlan(updatedFrom);
		if (!plan || !this.#storage.rewriteTailAtomic) {
			await this.#storage.writeTextAtomic(sessionFile, this.#fileBody(), options);
			return 0;
		}
		// Staging mutates the layout as it serializes. Keep the published offsets
		// intact until the replacement commits, including on cancellation.
		const { keep, keepBytes } = plan;
		const lines: PublishedLines = {
			...plan.lines,
			entryOffsets: plan.lines.entryOffsets.slice(0, keep),
			appended: plan.lines.appended.slice(0, Math.max(0, keep - plan.lines.baseLength)),
		};
		// The first entry's line starts where the old title slot and header end. A header of another
		// length moves every kept line by the difference, once, before the tail is written.
		const headBytes = lines.entryOffsets[0]!;
		const head = this.#titleSlotLine() + this.#headerLine() + this.#receiptLines.map(line => `${line}\n`).join("");
		const shift = Buffer.byteLength(head, "utf-8") - headBytes;
		if (shift !== 0) {
			const offsets = lines.entryOffsets;
			for (let i = 0; i < keep; i++) offsets[i] = offsets[i]! + shift;
		}
		await this.#storage.rewriteTailAtomic(
			sessionFile,
			headBytes,
			keepBytes,
			head,
			() => batchLines(this.#tailLines(lines, keep, keepBytes + shift)),
			options,
		);
		return shift;
	}

	/**
	 * Whether an entry id is one this manager holds for the current file: what it
	 * loaded, plus everything it appended since. The entry list only grows while
	 * one file is current; a load, a fork, a branch and a new session replace it
	 * together with the file, so the id index answers this without a second set
	 * of every id. An entry the publish leaves out of the file (incarnation
	 * telemetry) is still in the list, which is what stops the foreign-line merge
	 * from resurrecting it.
	 */
	#isOwnId(id: string): boolean {
		return this.#index.has(id);
	}

	/**
	 * Start foreign tracking over for the file this manager now owns: another
	 * file's foreign tail is not ours to publish, and everything we hold at this
	 * moment is ours in the new file.
	 *
	 * A fork or a branch carries the source entries into a fresh file; they stay
	 * in the id index, so they read back as ours rather than as a foreign tail
	 * that would duplicate the history on the next publish.
	 */
	#forgetForeignWriter(): void {
		this.#foreignLines = [];
		this.#reportedForeignWriter = false;
		// A different file: how many bytes are at the new path is not known until we
		// publish it.
		this.#publishedFileState = null;
		this.#loadedVersionProof = undefined;
		this.#unverifiedPublishedFloor = null;
		this.#expectedDiskSize = null;
	}

	/**
	 * True when what is at {@link #sessionFile} is exactly what this manager put
	 * there: same object, same length. Nothing else has written to it, so a
	 * read-back can only report the lines we already know about.
	 *
	 * Both halves are required. Equal length alone does not rule out a same-size
	 * replacement, and matching identity alone does not rule out an append, so an
	 * unknown identity (a backend that reports none) answers `false` and pays for
	 * the read.
	 */
	#fileIsExactlyAsPublished(
		current?: Pick<SessionStorageStat, "identity" | "size" | "ctimeMs"> & { readonly mtimeMs?: number },
	): boolean {
		const expected = this.#publishedFileState;
		if (expected === null || !this.#sessionFile) return false;
		if (expected.identity === undefined) return false;
		try {
			current ??= this.#storage.statSync(this.#sessionFile);
		} catch {
			return false;
		}
		if (current.identity !== expected.identity || current.size !== expected.size) return false;
		if (expected.ctimeMs !== undefined && current.ctimeMs !== undefined && current.ctimeMs === expected.ctimeMs) {
			return true;
		}
		// Metadata-only updates (such as fs.utimesSync) and in-place title-slot patches advance
		// ctime while keeping the same inode and byte length. Verify the actual content proof
		// instead of falsely declaring the journal stale on a ctime difference alone.
		if (expected.versionProof && this.#storage.verifyJournalVersionSync) {
			let status: JournalVersionCheckResult;
			try {
				status = this.#storage.verifyJournalVersionSync(this.#sessionFile, expected.versionProof, {
					verifyTitleSlot: expected.versionProof.titleSlotSha256 !== undefined,
				});
			} catch {
				return false;
			}
			if (status !== "valid") return false;
			if (current.ctimeMs !== undefined) {
				const previousProof = expected.versionProof;
				expected.ctimeMs = current.ctimeMs;
				const refreshedProof: JournalVersionProof = {
					...previousProof,
					ctimeMs: current.ctimeMs,
					mtimeMs: current.mtimeMs ?? previousProof.mtimeMs,
				};
				carryJournalVersionProofHasher(previousProof, refreshedProof);
				expected.versionProof = refreshedProof;
			}
			return true;
		}
		return true;
	}

	/**
	 * Re-read the session file and record any line this manager never wrote, so
	 * the publish that follows carries it instead of deleting it.
	 *
	 * For file rewrites, return the exact boundary we inspected. Publication
	 * must replay anything appended after that boundary. If we cannot read
	 * the snapshot, leave the original journal in place.
	 *
	 * The read is skipped when the file is still byte-for-byte the one we
	 * published, which is the ordinary case: a second writer is rare, and reading
	 * a large transcript back to learn nothing is the single most expensive step
	 * of a rewrite (246ms and 322MiB of a 253MiB session's 778ms and 1056MiB).
	 */
	async #refreshForeignLines(requireReadable = false): Promise<ForeignLineRefreshResult> {
		if (!this.#persist || !this.#sessionFile) return { expectedDiskSize: this.#expectedDiskSize };
		if (!requireReadable && this.#storage instanceof FileSessionStorage) {
			const snapshot = this.#storage.snapshotJournal(this.#sessionFile);
			if (snapshot && !this.#fileIsExactlyAsPublished(snapshot)) {
				await this.#refreshFileForeignLines(this.#sessionFile, snapshot);
			}
			const expectedDiskSize = snapshot?.size ?? null;
			this.#expectedDiskSize = expectedDiskSize;
			return { sourceSnapshot: snapshot, expectedDiskSize };
		}
		// A fixed-width title update writes in place: inode and byte count stay the
		// same. Strict failed-fork recovery must inspect its actual contents.
		if (!requireReadable && this.#fileIsExactlyAsPublished()) {
			return { expectedDiskSize: this.#expectedDiskSize };
		}
		if (requireReadable) {
			const state = this.#storage.existsStateSync(this.#sessionFile);
			if (state === "absent" && !this.#forceFileCreation && this.#publishedFileState === null) {
				this.#expectedDiskSize = null;
				return { expectedDiskSize: null };
			}
			if (state !== "present") throw new Error("Cannot verify current session journal");
		} else if (!(await this.#storage.exists(this.#sessionFile))) {
			this.#expectedDiskSize = null;
			return { expectedDiskSize: null };
		}
		let expectedDiskSize = this.#expectedDiskSize;
		try {
			expectedDiskSize = this.#storage.statSync(this.#sessionFile).size;
		} catch {
			if (requireReadable) throw new Error("Cannot verify current session journal");
		}
		let text: string;
		try {
			// Strict failed-fork recovery may not fall back to a lossy text reader:
			// a backend without byte-strict UTF-8 support cannot prove it retained
			// independent source bytes. Other backends remain best-effort.
			if (requireReadable) {
				if (!this.#storage.readTextStrict) throw new Error("Cannot verify current session journal");
				text = await this.#storage.readTextStrict(this.#sessionFile);
			} else {
				text = await this.#storage.readText(this.#sessionFile);
			}
		} catch {
			if (requireReadable) throw new Error("Cannot verify current session journal");
			return { expectedDiskSize: this.#expectedDiskSize };
		}
		this.#adoptForeignLines(text, requireReadable);
		this.#expectedDiskSize = expectedDiskSize;
		return { expectedDiskSize };
	}

	async #refreshFileForeignLines(file: string, snapshot: JournalSnapshot): Promise<void> {
		const foreign: string[] = [];
		let liveWriterEntries = 0;
		let ownReceipts: Map<string, number> | undefined;
		const aborted = this.#abortedForkLifecycleLinesByFile.get(file);
		const handle = await fs.promises.open(
			file,
			fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
		);
		try {
			const stats = await handle.stat();
			if (!stats.isFile() || fileObjectIdentity(stats) !== snapshot.identity || stats.size < snapshot.size) {
				throw new SessionWriteConflictError(file, snapshot.size, stats.isFile() ? stats.size : null);
			}
			await forEachFileLine(
				handle,
				0,
				(bytes, start, end) => {
					if (start === end) return;
					// Decode only the prefix of ordinary entries we already hold.
					const leadingId = LEADING_ENTRY_ID.exec(bytes.toString("utf8", start, Math.min(start + 64, end)))?.[1];
					if (leadingId !== undefined && this.#isOwnId(leadingId)) return;
					const raw = bytes.toString("utf8", start, end);
					const bom = raw.charCodeAt(0) === 0xfeff;
					let entry: { id?: unknown; type?: unknown; customType?: unknown } | null;
					try {
						entry = JSON.parse(bom ? raw.slice(1) : raw);
					} catch {
						return;
					}
					if (entry?.type === SUBAGENT_LAUNCH_GRANT_ENTRY_TYPE) {
						if (hasInvalidLaunchGrantEncoding(raw, bytes, start, end)) this.#refuseReceiptRewrite();
						// Match with multiplicity without altering the receipt text.
						ownReceipts ??= this.#ownReceiptCounts();
						this.#retainForeignReceipt(raw, ownReceipts, foreign);
						return;
					}
					if (bom) return;
					const id = entry?.id;
					if (typeof id !== "string" || !id || this.#isOwnId(id) || aborted?.has(id)) return;
					if (entry?.type === "session" || entry?.type === SESSION_TITLE_SLOT_ENTRY_TYPE) return;
					foreign.push(raw);
					if (entry?.customType !== SESSION_EXIT_CUSTOM_TYPE) liveWriterEntries++;
				},
				undefined,
				snapshot.size,
			);
		} finally {
			await handle.close();
		}
		this.#recordForeignLines(foreign, liveWriterEntries);
	}

	/**
	 * The same refresh for the synchronous publish, which is the one that runs on
	 * the way out (`flushSync`, exit) and as the fallback when an append finds the
	 * file not current.
	 *
	 * The loss is at its worst here precisely because the process is leaving: no
	 * later atomic publish will carry back a line this one deletes. A backend that
	 * can read without yielding says so by implementing `readTextSync`; one that
	 * cannot leaves the previous knowledge in place, which is all this path could
	 * ever do.
	 */
	#refreshForeignLinesSync(sourceSnapshot?: JournalSnapshot | null): number | null {
		if (!this.#persist || !this.#sessionFile) return this.#expectedDiskSize;
		const repairingFailedFork = this.#abortedForkLifecycleLinesByFile.has(this.#sessionFile);
		if (!repairingFailedFork && this.#fileIsExactlyAsPublished(sourceSnapshot ?? undefined)) {
			return sourceSnapshot !== undefined ? (sourceSnapshot?.size ?? null) : this.#expectedDiskSize;
		}
		if (repairingFailedFork && this.#storage.existsStateSync(this.#sessionFile) !== "present") {
			throw new Error("Cannot verify current session journal");
		}
		const fileStorage = this.#storage instanceof FileSessionStorage ? this.#storage : undefined;
		if (!repairingFailedFork && !this.#storage.readTextSync) {
			// Backend cannot read synchronously (e.g. IndexedSessionStorage): preserve
			// our last known disk size so writeTextSync's CAS check rejects concurrent
			// appends instead of silently overwriting durable turns.
			return this.#expectedDiskSize;
		}
		let observedSize: number | null;
		if (sourceSnapshot !== undefined) {
			observedSize = sourceSnapshot?.size ?? null;
		} else if (this.#storage.existsStateSync(this.#sessionFile) === "absent") {
			observedSize = null;
		} else {
			try {
				observedSize = this.#storage.statSync(this.#sessionFile).size;
			} catch {
				if (repairingFailedFork || fileStorage) throw new Error("Cannot verify current session journal");
				return this.#expectedDiskSize;
			}
		}
		let text: string | undefined;
		try {
			if (repairingFailedFork) {
				if (!this.#storage.readTextSyncStrict) throw new Error("Cannot verify current session journal");
				text = this.#storage.readTextSyncStrict(this.#sessionFile);
			} else {
				text = this.#storage.readTextSync?.(this.#sessionFile);
			}
		} catch {
			if (repairingFailedFork || fileStorage) throw new Error("Cannot verify current session journal");
			return this.#expectedDiskSize;
		}
		if (text === undefined) {
			if (repairingFailedFork) throw new Error("Cannot verify current session journal");
			this.#expectedDiskSize = null;
			return null;
		}
		this.#adoptForeignLines(
			text,
			repairingFailedFork,
			fileStorage && !repairingFailedFork
				? () => fileStorage.readTextSyncStrict(this.#sessionFile!) === text
				: undefined,
		);
		this.#expectedDiskSize = observedSize;
		return observedSize;
	}

	#assertCanPublishReceiptLines(): void {
		if (this.#invalidReceiptEncoding) this.#refuseReceiptRewrite();
	}

	#refuseReceiptRewrite(): never {
		this.#grantsAmbiguous = "a receipt has invalid encoding";
		throw new Error("Cannot rewrite session journal with invalid launch grant encoding");
	}

	#ownReceiptCounts(): Map<string, number> {
		const counts = new Map<string, number>();
		for (const line of this.#receiptLines) counts.set(line, (counts.get(line) ?? 0) + 1);
		return counts;
	}

	#retainForeignReceipt(raw: string, ownReceipts: Map<string, number>, foreign: string[], strict = false): void {
		const ownCount = ownReceipts.get(raw) ?? 0;
		if (ownCount > 0) {
			ownReceipts.set(raw, ownCount - 1);
			return;
		}
		if (strict) throw new Error("Cannot preserve unrecognized subagent launch grant during failed-fork repair");
		// Preserve even invalid receipts verbatim. Only a fresh load can validate
		// the complete receipt set and its identity collisions.
		foreign.push(raw);
		this.#grantsAmbiguous = "the journal contains an unrecognized subagent launch grant";
	}

	/**
	 * Record which of a file's lines were never ours, and tell the operator once
	 * that something else is writing the file.
	 *
	 * `split("\n")` and not an index walk over the text. The walk looks like the
	 * cheaper shape and measures worse: on a 253MiB transcript it costs 482MiB of
	 * peak RSS against 325MiB for the split, because JSC hands out substrings that
	 * share the parent buffer while `indexOf`/`slice` over a string that size
	 * materializes copies.
	 */
	#adoptForeignLines(text: string, requireCompleteHistory = false, verifyEncoding?: () => boolean): void {
		// A partial final record can belong to another active writer. Do not
		// replace the original journal while a failed-fork repair cannot prove
		// which foreign bytes it would discard. Ordinary rewrites stay best-effort.
		if (requireCompleteHistory && text.length > 0 && !text.endsWith("\n")) {
			throw new Error("Cannot preserve incomplete session journal during failed-fork repair");
		}
		const foreign: string[] = [];
		const abortedForkLines = this.#sessionFile
			? this.#abortedForkLifecycleLinesByFile.get(this.#sessionFile)
			: undefined;
		let liveWriterEntries = 0;
		let seenSourceHeader = false;
		let seenTitleSlot = false;
		const seenStrictEntryIds = requireCompleteHistory ? new Set<string>() : undefined;
		// Only entries known to have been published are mandatory on strict
		// recovery. Entries still queued in memory are not evidence of an
		// independently removed record, but a persisted entry that vanished
		// must never be resurrected from stale memory.
		const publishedLines = requireCompleteHistory ? this.#publishedFileState?.lines : undefined;
		const missingPublishedIds = !requireCompleteHistory
			? undefined
			: publishedLines
				? new Set<string>()
				: this.#publishedFileState?.ownedIds
					? new Set(this.#publishedFileState.ownedIds)
					: undefined;
		if (publishedLines && missingPublishedIds) {
			for (let i = 0; i < publishedLines.baseLength; i++) {
				const id = publishedLines.base[i]?.id;
				if (id && this.#isOwnId(id)) missingPublishedIds.add(id);
			}
			for (const entry of publishedLines.appended) {
				if (this.#isOwnId(entry.id)) missingPublishedIds.add(entry.id);
			}
		}
		let ownReceipts: Map<string, number> | undefined;
		const journalLines = text.split("\n");
		for (let lineIndex = 0; lineIndex < journalLines.length; lineIndex++) {
			const raw = journalLines[lineIndex]!;
			// Most entry lines open with their id, so a line this manager wrote is known
			// without parsing it. Parsing every line was most of a refresh: 231ms of a
			// 146MB transcript against 19ms for this match, and a refresh runs on every
			// publish while another window holds the file. A line of any other shape takes
			// the full parse below.
			const leadingId = LEADING_ENTRY_ID.exec(raw)?.[1];
			// Strict repair validates even our own lines before replacing the inode.
			if (!requireCompleteHistory && leadingId !== undefined && this.#isOwnId(leadingId)) continue;
			if (!raw.trim()) {
				// The last empty item is the terminator from our final newline. A
				// separate blank line (or whitespace-only line) is unknown journal
				// content and may not be discarded by strict failed-fork repair.
				if (requireCompleteHistory && lineIndex < journalLines.length - 1) {
					throw new Error("Cannot preserve malformed session journal during failed-fork repair");
				}
				continue;
			}
			let parsed: { type?: unknown; id?: unknown; customType?: unknown } | null;
			const bom = raw.charCodeAt(0) === 0xfeff;
			try {
				parsed = JSON.parse(bom && !requireCompleteHistory ? raw.slice(1) : raw);
			} catch {
				if (requireCompleteHistory) {
					throw new Error("Cannot preserve malformed session journal during failed-fork repair");
				}
				continue;
			}
			if (requireCompleteHistory && hasDuplicateJsonMemberNames(raw)) {
				throw new Error("Cannot preserve ambiguous session journal during failed-fork repair");
			}
			if (requireCompleteHistory && (!parsed || typeof parsed !== "object" || Array.isArray(parsed))) {
				throw new Error("Cannot preserve unrecognized session journal entry during failed-fork repair");
			}
			if (!parsed) continue;
			// The title slot is a fixed-width line this manager rewrites every time,
			// and a header belongs to whoever owns the file's identity.
			if (parsed.type === "session") {
				// A second header (even with our ID) or a foreign replacement
				// header is not an owned entry. Never discard its original bytes
				// while repairing an aborted fork.
				if (requireCompleteHistory) {
					if (seenSourceHeader || parsed.id !== this.#sessionId || `${raw}\n` !== this.#headerLine()) {
						throw new Error("Cannot preserve unexpected session journal header during failed-fork repair");
					}
					seenSourceHeader = true;
				}
				continue;
			}
			if (parsed.type === SESSION_TITLE_SLOT_ENTRY_TYPE) {
				// The fixed-width title slot belongs before the original header.
				// An appended peer slot is history we cannot silently discard.
				if (requireCompleteHistory) {
					if (seenTitleSlot || seenSourceHeader) {
						throw new Error("Cannot preserve unexpected session title slot during failed-fork repair");
					}
					// The title slot is mutable in place. A peer can change its
					// fixed-width bytes while inode and length still look unchanged.
					if (`${raw}\n` !== this.#titleSlotLine()) {
						throw new Error(
							"Cannot preserve independently modified session title slot during failed-fork repair",
						);
					}
					seenTitleSlot = true;
				}
				continue;
			}
			// Strict rollback cannot silently move a foreign prefix past the
			// session header when rebuilding the journal. The source header must
			// precede every ordinary record; legacy title-slot-free sources qualify.
			if (requireCompleteHistory && !seenSourceHeader) {
				throw new Error("Cannot preserve journal entry before source header during failed-fork repair");
			}
			if (parsed.type === SUBAGENT_LAUNCH_GRANT_ENTRY_TYPE) {
				if (bom) this.#refuseReceiptRewrite();
				if (verifyEncoding && raw.includes("\ufffd")) {
					let verified = false;
					try {
						verified = verifyEncoding();
					} catch {
						// A lossy text read cannot prove that U+FFFD was in the source.
					}
					if (!verified) this.#refuseReceiptRewrite();
					verifyEncoding = undefined;
				}
				// Our receipts are published from memory in the head. Any other receipt is another writer's:
				// carried as-is, never adopted, and refused outright by a strict repair.
				ownReceipts ??= this.#ownReceiptCounts();
				this.#retainForeignReceipt(raw, ownReceipts, foreign, requireCompleteHistory);
				continue;
			}
			if (bom) continue;
			const id = typeof parsed.id === "string" ? parsed.id : undefined;
			if (requireCompleteHistory && !id) {
				throw new Error("Cannot preserve unrecognized session journal entry during failed-fork repair");
			}
			// Separate Snowflake sources may reuse an entry ID in the same journal.
			// Never classify the second raw record as owned and erase its bytes.
			if (id && seenStrictEntryIds) {
				if (seenStrictEntryIds.has(id)) {
					throw new Error("Cannot preserve repeated session journal entry ID during failed-fork repair");
				}
				seenStrictEntryIds.add(id);
			}
			// An independently edited owned record keeps its ID. Its original bytes
			// must not be replaced with our older in-memory serialization during
			if (id && seenStrictEntryIds && this.#isOwnId(id)) {
				const owned = this.#index.get(id);
				if (!owned || `${raw}\n` !== this.#lineFor(owned)) {
					throw new Error(
						"Cannot preserve independently modified session journal entry during failed-fork repair",
					);
				}
				missingPublishedIds?.delete(id);
			}
			const abortedLine = id ? abortedForkLines?.get(id) : undefined;
			// replace its bytes while retaining the ID, so ID-only matching loses history.
			if (requireCompleteHistory && abortedLine !== undefined && `${raw}\n` !== abortedLine) {
				throw new Error(
					"Cannot preserve independently modified aborted fork lifecycle marker during failed-fork repair",
				);
			}
			// A strict repair republishes retained owned entries before its
			// foreign tail. A peer row between owned messages would move.
			if (requireCompleteHistory && id && this.#isOwnId(id) && abortedLine === undefined && foreign.length > 0) {
				throw new Error("Cannot preserve interleaved foreign journal history during failed-fork repair");
			}
			if (!id || this.#isOwnId(id) || abortedLine !== undefined) continue;
			foreign.push(raw);
			if (parsed.customType !== SESSION_EXIT_CUSTOM_TYPE) liveWriterEntries += 1;
		}
		if (requireCompleteHistory && !seenSourceHeader) {
			throw new Error("Cannot verify original session journal header during failed-fork repair");
		}
		if (missingPublishedIds && missingPublishedIds.size > 0) {
			throw new Error("Cannot preserve missing previously published session entry during failed-fork repair");
		}
		// A title slot published by this manager cannot disappear silently during
		// failed-fork recovery. Older loaded journals without a title slot remain
		// valid because #hasTitleSlot reflects their original on-disk layout.
		if (requireCompleteHistory && this.#hasTitleSlot && !seenTitleSlot) {
			throw new Error("Cannot preserve missing session title slot during failed-fork repair");
		}
		this.#recordForeignLines(foreign, liveWriterEntries);
	}

	#recordForeignLines(foreign: string[], liveWriterEntries: number): void {
		this.#foreignLines = foreign;
		if (this.#reportedForeignWriter) return;
		// A `session_exit` record is the last thing a run writes, so a foreign one is
		// the other writer reporting that it is GONE. Counting it as evidence of a
		// live writer inverted what it says: a window closed by SIGHUP appends its
		// exit carrying the leaf id it was holding, and the surviving session read
		// that unknown id and told the operator to close a session that had just
		// closed itself. An ordinary entry is different — nothing in it says the
		// writer stopped — so it still raises the warning.
		if (liveWriterEntries === 0) {
			if (foreign.length > 0) {
				logger.debug("session file carries the exit record of a run that has ended", {
					sessionFile: this.#sessionFile,
					foreignLines: foreign.length,
				});
			}
			return;
		}
		this.#reportedForeignWriter = true;
		const message = `Another veyyon session is writing ${this.#sessionFile}; its entries are being kept alongside this session's. Close one of them, or run /fork to give this session its own transcript.`;
		logger.warn("session file has a second writer", {
			sessionFile: this.#sessionFile,
			foreignLines: foreign.length,
			liveWriterEntries,
		});
		this.#operatorNotices?.warn("session", message);
	}

	#historyContainsAssistantMessage(): boolean {
		return this.#entries.some(isAssistantEntry);
	}

	#shouldHaveSessionFile(): boolean {
		return this.#forceFileCreation || this.#fileIsCurrent || this.#historyContainsAssistantMessage();
	}

	/**
	 * Synchronously rewrite the whole file (header + entries) and keep no open
	 * writer; the next append re-opens one. `writeTextSync` returns with the
	 * bytes in the kernel page cache, so the file is software-crash durable.
	 *
	 * This path runs on exit and on the `flushSync` fallback, so it re-reads the
	 * file first through {@link #refreshForeignLinesSync}: a second writer's tail
	 * deleted here is deleted for good, since the process is on its way out and no
	 * later atomic publish will carry it back. A backend that cannot read without
	 * yielding carries only the foreign lines the last atomic publish learned
	 * about, which is all a synchronous path can do there.
	 */
	#rewriteSynchronously(deferOnContention = false): Error | undefined {
		if (!this.#persist || !this.#sessionFile || !this.#shouldHaveSessionFile()) return undefined;
		const sessionFile = this.#sessionFile;
		const repairingFailedFork = this.#abortedForkLifecycleLinesByFile.has(sessionFile);
		if (this.#integrityFault && !repairingFailedFork) {
			return this.#noteDiskFailure(this.#integrityFault);
		}
		if (this.#closed) {
			return this.#noteDiskFailure(new Error("Cannot write to a closed SessionManager"));
		}
		this.#invalidateLeaseKeyCache();
		let rewriteError: Error | undefined;
		const runRewrite = (): void => {
			try {
				this.#assertCanPublishReceiptLines();
				if (!repairingFailedFork) {
					this.#assertPublishedJournalIntact(sessionFile);
				}
				const fileStorage = this.#storage instanceof FileSessionStorage ? this.#storage : undefined;
				const sourceSnapshot = fileStorage?.snapshotJournal(sessionFile);
				// Strict failed-fork repair must recheck the original object at publication,
				// including its EPERM backup. This is not cross-process append-at-rename CAS.
				let originalState: SessionStorageStat | undefined;
				if (repairingFailedFork) {
					try {
						originalState = this.#storage.statSync(sessionFile);
					} catch {
						throw new Error("Cannot verify original journal before synchronous failed-fork repair");
					}
				}
				const expectedDiskSize = this.#refreshForeignLinesSync(sourceSnapshot);
				if (repairingFailedFork) {
					if (this.#integrityFault) throw this.#integrityFault;
					this.#assertPublishedJournalIntact(sessionFile);
				}
				const refreshed = fileStorage?.snapshotJournal(sessionFile);
				if (sourceSnapshot?.identity !== refreshed?.identity || sourceSnapshot?.size !== refreshed?.size) {
					throw new SessionWriteConflictError(sessionFile, sourceSnapshot?.size ?? null, refreshed?.size ?? null);
				}
				const sourceUnchanged = (sourcePath = sessionFile): boolean => {
					if (!originalState) return true;
					try {
						const current = this.#storage.statSync(sourcePath);
						return (
							current.identity === originalState.identity &&
							current.size === originalState.size &&
							current.mtimeMs === originalState.mtimeMs &&
							// A strict reread alone cannot detect a peer restoring mtime after
							// a same-size edit. A Windows EPERM move-aside can legitimately
							// change ctime, so only compare it at the original path.
							(sourcePath !== sessionFile ||
								originalState.ctimeMs === undefined ||
								current.ctimeMs === originalState.ctimeMs)
						);
					} catch {
						return false;
					}
				};
				const body = this.#fileBody();
				this.#closeWriterEventually();
				this.#storage.writeTextSync(sessionFile, body, {
					sourceSnapshot,
					expectedDiskSize,
					commitGuard: repairingFailedFork ? sourceUnchanged : undefined,
				});
				this.#diskEpoch++;
				this.#diskTail = Promise.resolve();
				this.#firstUpdatedEntry = Number.POSITIVE_INFINITY;
				this.#atomicRewriteDirty = false;
				this.#atomicRewritePassDirty = false;
				const proofReady = this.#notePublishedFile();
				this.#materializeBreadcrumb();
				if (proofReady) {
					// The file matches memory again, so the fault episode is over and a later one
					// is a new thing to report.
					this.#clearDiskError();
					this.#fileIsCurrent = true;
					this.#rewriteRequired = false;
					this.#coolUnreachablePayloads();
				} else {
					this.#fileIsCurrent = false;
					this.#rewriteRequired = true;
					this.#firstUpdatedEntry = 0;
				}
			} catch (err) {
				const recorded = this.#noteDiskFailure(err);
				rewriteError = repairingFailedFork ? toError(err) : recorded;
			}
		};
		const executeRewrite = (): void => {
			if (this.#storage.withJournalLockSync) {
				try {
					this.#storage.withJournalLockSync(sessionFile, runRewrite);
				} catch (err) {
					if (deferOnContention && err instanceof JournalLockBusyError) {
						this.#publishInBackground();
						return;
					}
					rewriteError = this.#noteDiskFailure(err);
				}
			} else {
				runRewrite();
			}
		};
		if (deferOnContention && this.#hasInFlightTempLeaseTransition(sessionFile)) {
			this.#publishInBackground();
			return undefined;
		}
		try {
			this.#withMutationLeaseSync(sessionFile, executeRewrite);
		} catch (err) {
			rewriteError = this.#noteDiskFailure(err);
		}
		return rewriteError;
	}

	/**
	 * Republish the file atomically (temp-write + rename, EPERM-safe) on the
	 * disk chain. `updatedFrom` is the earliest entry an in-place update changed;
	 * lines before it may be kept as published (see {@link #tailRewritePlan}), and
	 * the default writes every line. The body is serialized after the writer is
	 * closed. The fence is enabled BEFORE `#closeWriterHandle()` and stays active
	 * until the last atomic publish returns, so a sync append landing in the
	 * close-yield window cannot open a fresh writer that the pending replacement
	 * would then detach from the current JSONL path. A `commitGuard` also prevents
	 * a superseding synchronous rewrite from being overwritten by the stale body
	 * serialized before it ran.
	 */
	async #rewriteAtomically(
		updatedFrom: number | "if-needed" = 0,
		stagingSignal?: AbortSignal,
		rollback?: () => void,
	): Promise<void> {
		if (this.#closed) throw new Error("Cannot mutate a closed SessionManager");
		if (!this.#persist || !this.#sessionFile) return;
		const repairingFailedFork = this.#abortedForkLifecycleLinesByFile.has(this.#sessionFile);
		if (this.#integrityFault && !repairingFailedFork) throw this.#integrityFault;
		this.#invalidateLeaseKeyCache();
		// Keep a cancellable edit local to its own pass. An abort while
		// waiting for the lock must not invalidate the published prefix.
		const stagedFrom = stagingSignal && updatedFrom !== "if-needed" ? updatedFrom : Number.POSITIVE_INFINITY;
		if (!stagingSignal && updatedFrom !== "if-needed") {
			this.#firstUpdatedEntry = Math.min(this.#firstUpdatedEntry, updatedFrom);
		}

		const startEpoch = this.#diskEpoch;
		// A full publish can heal a fault that latches while it waits on the chain.
		const options = { epoch: startEpoch, ignorePriorError: true, stagingSignal };
		this.#queuedAtomicRewrite = options;
		await this.#scheduleDiskWork(async () => {
			if (this.#queuedAtomicRewrite === options) this.#queuedAtomicRewrite = undefined;
			const repairing =
				this.#sessionFile !== undefined && this.#abortedForkLifecycleLinesByFile.has(this.#sessionFile);
			if (this.#integrityFault && !repairing) throw this.#integrityFault;
			if (updatedFrom === "if-needed") {
				// A publish ahead of this request may already have made the journal current.
				if (this.#fileIsCurrent && !this.#rewriteRequired) return;
				this.#firstUpdatedEntry = 0;
			}
			if (await this.#runFencedAtomicRewrite(startEpoch, stagingSignal, rollback, stagedFrom)) {
				// Same as the synchronous publish: the episode ends when the file is whole.
				this.#clearDiskError();
				this.#materializeBreadcrumb();
				this.#hasTitleSlot = true;
				this.#coolUnreachablePayloads();
			}
		}, options);
	}

	/**
	 * Publish the whole transcript on the disk chain, and absorb every append into that publish
	 * until it runs: the fence is taken now, at the epoch the publish runs under, so an append
	 * landing before it starts sets `#atomicRewriteDirty` instead of writing on its own.
	 *
	 * A failure is latched and reported by `#noteDiskFailure`, and the next append retries it.
	 */
	#publishInBackground(): void {
		this.#fileIsCurrent = false;
		this.#rewriteRequired = true;
		this.#atomicRewriteDirty = true;
		this.#atomicRewriteFenceEpoch = this.#diskEpoch;
		if (this.#queuedAtomicRewrite?.epoch === this.#diskEpoch && !this.#queuedAtomicRewrite.stagingSignal) {
			// The queued publish has not serialized its body yet. Make it a full rewrite.
			this.#firstUpdatedEntry = 0;
			return;
		}
		this.#rewriteAtomically().catch(() => undefined);
	}

	/**
	 * Shared fenced atomic-rewrite loop used by `#rewriteAtomically` and the
	 * `#persistTitleChangeEntry` fallback. Holds the append fence across
	 * the writer close and the full-file replace. Drain ordinary late appends onto that
	 * replacement under the same lock; only changes to published bytes need another pass.
	 * Returns `false` when a superseding synchronous rewrite took over the disk epoch.
	 * Callers then skip their post-publish state updates.
	 */
	async #runFencedAtomicRewrite(
		epoch: number,
		stagingSignal?: AbortSignal,
		rollback?: () => void,
		stagedFrom = Number.POSITIVE_INFINITY,
	): Promise<boolean> {
		const sessionFile = this.#sessionFile;
		if (!sessionFile) return false;
		this.#atomicRewriteFenceEpoch = epoch;
		const currentBeforeStage = this.#fileIsCurrent && !this.#rewriteRequired;
		const originalTitle = stagingSignal ? this.#titleSlotLine() : "";
		const repairingFailedFork = this.#abortedForkLifecycleLinesByFile.has(sessionFile);
		let publishedAny = false;
		const runRewrite = async (): Promise<boolean> => {
			try {
				let proofReady = true;
				do {
					stagingSignal?.throwIfAborted();
					const dirtyBeforePass = this.#atomicRewriteDirty;
					this.#atomicRewritePassDirty = this.#atomicRewriteDirty;
					this.#atomicRewriteDirty = false;
					let pendingFrom = Number.POSITIVE_INFINITY;
					let updatedFrom = Number.POSITIVE_INFINITY;
					let published = false;
					try {
						if (this.#writer) await this.#closeWriterHandle();
						if (!this.#sessionFile || this.#sessionFile !== sessionFile) return false;
						if (this.#diskEpoch !== epoch) return false;
						if (!repairingFailedFork) {
							this.#assertPublishedJournalIntact(sessionFile);
						}
						let originalState: SessionStorageStat | undefined;
						if (repairingFailedFork) {
							try {
								originalState = this.#storage.statSync(sessionFile);
							} catch {
								throw new Error("Cannot verify original journal before failed-fork repair");
							}
						}
						const sourceUnchanged = (sourcePath = sessionFile): boolean => {
							if (!originalState) return true;
							try {
								const current = this.#storage.statSync(sourcePath);
								return (
									current.identity === originalState.identity &&
									current.size === originalState.size &&
									current.mtimeMs === originalState.mtimeMs &&
									// The optional POSIX change stamp also catches equal-length
									// peer rewrites that restore their previous mtime.
									(sourcePath !== sessionFile ||
										originalState.ctimeMs === undefined ||
										current.ctimeMs === originalState.ctimeMs)
								);
							} catch {
								return false;
							}
						};
						const refresh = await this.#refreshForeignLines(repairingFailedFork);
						if (repairingFailedFork) {
							if (this.#integrityFault) throw this.#integrityFault;
							this.#assertPublishedJournalIntact(sessionFile);
							if (!sourceUnchanged()) {
								throw new Error("Original journal changed during failed-fork repair");
							}
						}
						if (this.#diskEpoch !== epoch) return false;
						pendingFrom = this.#firstUpdatedEntry;
						updatedFrom = Math.min(pendingFrom, stagedFrom);
						this.#firstUpdatedEntry = Number.POSITIVE_INFINITY;
						let foreignChangeRejected = false;
						const titleSlot = this.#titleSlotLine();
						const coldIdentity = this.#publishedFileState?.identity;
						const shift = await this.#publishAtomically(
							sessionFile,
							epoch,
							updatedFrom,
							refresh,
							stagingSignal,
							repairingFailedFork
								? (sourcePath?: string) => {
										const unchanged = sourceUnchanged(sourcePath);
										if (!unchanged) foreignChangeRejected = true;
										return unchanged;
									}
								: undefined,
						);
						// writeTextAtomic discards a rejected staged write without
						// throwing. Do not mistake its successful return for a repair.
						if (foreignChangeRejected)
							throw new Error("Original journal changed before failed-fork repair publication");
						if (this.#diskEpoch !== epoch) return false;
						// The first publish commits the caller's edits. Any remaining
						// passes must finish the appends absorbed under this fence.
						publishedAny = true;
						stagingSignal = undefined;
						stagedFrom = Number.POSITIVE_INFINITY;
						proofReady = this.#notePublishedFile();
						this.#rebaseColdPayloads(coldIdentity, shift);
						published = true;
						if (
							proofReady &&
							this.#atomicRewriteDirty &&
							!repairingFailedFork &&
							this.#storage.withJournalLock &&
							!(await this.#appendAfterAtomicRewrite(sessionFile, epoch, titleSlot))
						) {
							return false;
						}
					} finally {
						// Not written, so the next rewrite still owes these entries.
						if (this.#diskEpoch === epoch) {
							if (!published && dirtyBeforePass) this.#atomicRewriteDirty = true;
							this.#atomicRewritePassDirty = false;
							if (!published)
								this.#firstUpdatedEntry = Math.min(
									this.#firstUpdatedEntry,
									stagingSignal?.aborted ? pendingFrom : updatedFrom,
								);
						} else if (this.#atomicRewriteFenceEpoch === epoch) {
							this.#atomicRewritePassDirty = false;
						}
					}
				} while (this.#atomicRewriteDirty);
				if (!proofReady) {
					this.#fileIsCurrent = false;
					this.#rewriteRequired = true;
					this.#firstUpdatedEntry = 0;
					this.#materializeBreadcrumb();
					this.#hasTitleSlot = true;
					return false;
				}
				this.#fileIsCurrent = true;
				this.#rewriteRequired = false;
				return true;
			} finally {
				// Only relinquish the fence if we still own it. A superseding
				// synchronous rewrite (`flushSync` → `#rewriteSynchronously`) may
				// have reset `#diskTail`, scheduled a fresh atomic task at the new
				// epoch, and that task may have taken ownership of the fence while
				// this stale rewrite was still awaiting storage. Clearing it here
				// would tear down the newer rewrite's fence.
				if (!stagingSignal?.aborted && this.#atomicRewriteFenceEpoch === epoch)
					this.#atomicRewriteFenceEpoch = null;
			}
		};
		try {
			// Pending appends may already be queued behind another journal holder.
			// Close before queueing the rewrite, or a later append could queue
			// behind the rewrite that waits for it. The fence absorbs new appends.
			await this.#closeWriterHandle();
			if (this.#diskEpoch !== epoch) return false;
			return await this.#withMutationLease(sessionFile, async () => {
				if (this.#storage.withJournalLock) {
					return await this.#storage.withJournalLock(sessionFile, runRewrite, stagingSignal);
				}
				return await runRewrite();
			});
		} catch (error) {
			const supersededBySyncPublish = this.#diskEpoch !== epoch && this.#sessionFile === sessionFile;
			try {
				// Restore edited entries before any queued ensureOnDisk can serialize them.
				if (!publishedAny && !supersededBySyncPublish) rollback?.();
				if (stagingSignal?.aborted && Object.is(error, stagingSignal.reason) && this.#diskEpoch === epoch) {
					if (this.#atomicRewriteDirty) {
						const drain = async () => {
							if (this.#diskEpoch !== epoch) return;
							if (currentBeforeStage && !repairingFailedFork) {
								// Another append can land between the drain and this continuation.
								while (this.#atomicRewriteDirty && this.#diskEpoch === epoch) {
									const count = this.#entries.length;
									await this.#appendAfterAtomicRewrite(sessionFile, epoch, originalTitle);
									if (count === this.#entries.length) break;
								}
							}
							if (this.#diskEpoch !== epoch || this.#atomicRewriteDirty) return;
							this.#fileIsCurrent = true;
							this.#rewriteRequired = false;
							this.#atomicRewriteFenceEpoch = null;
						};
						await this.#withMutationLease(sessionFile, async () => {
							if (this.#storage.withJournalLock) await this.#storage.withJournalLock(sessionFile, drain);
							else await drain();
						});
						// A changed header or foreign replacement needs the normal merge.
						if (
							this.#diskEpoch === epoch &&
							this.#atomicRewriteDirty &&
							this.#atomicRewriteFenceEpoch === epoch
						) {
							await this.#runFencedAtomicRewrite(epoch);
						}
					}
				}
			} finally {
				if (this.#atomicRewriteFenceEpoch === epoch) this.#atomicRewriteFenceEpoch = null;
			}
			// A successful synchronous rewrite already published these edits on a newer epoch.
			if (supersededBySyncPublish) return false;
			throw error;
		}
	}

	/**
	 * The staged body may already include appends that landed during the copy.
	 * Write only the entries it missed; copying the journal again on each append
	 * can keep a cwd change pending for as long as background agents report results.
	 */
	async #appendAfterAtomicRewrite(sessionFile: string, epoch: number, titleSlot: string): Promise<boolean> {
		const state = this.#publishedFileState;
		const from = state?.lines?.entryOffsets.length ?? state?.ownedIds?.size;
		if (from === undefined || from > this.#entries.length || !this.#fileIsExactlyAsPublished()) return true;
		for (let next = from; ; ) {
			// A concurrent title update changes the header slot. An in-place entry
			// update requires the ordinary rewrite, not just a suffix append.
			if (titleSlot !== this.#titleSlotLine() || this.#firstUpdatedEntry !== Number.POSITIVE_INFINITY) return true;
			const end = this.#entries.length;
			if (next === end) {
				this.#atomicRewriteDirty = false;
				return true;
			}
			for (; next < end; next++) {
				const entry = this.#entries[next]!;
				const line = this.#lineFor(entry);
				const writer = this.#appendWriter();
				await writer.append(line);
				if (this.#diskEpoch !== epoch || this.#sessionFile !== sessionFile) return false;
				this.#notePublishedAppend(entry, line, writer.getVersionProof?.());
			}
		}
	}

	#hasAppendFence(): boolean {
		return this.#atomicRewriteFenceEpoch === this.#diskEpoch || this.#grantAppendFenceEpoch === this.#diskEpoch;
	}

	#appendToSessionFile(entry: SessionEntry): void {
		if (!this.#persist || !this.#sessionFile) return;
		if (this.#closed) {
			this.#noteDiskFailure(new Error("Cannot write to a closed SessionManager"));
			return;
		}
		if (this.#integrityFault) return;
		// A latched fault does not refuse this entry: it makes the entry the reason to
		// try the file again, with a publish of the whole transcript rather than one line
		// appended to a file that is missing everything since the fault.
		const retrying = this.#retryPersistenceAfterFailure();

		// Lazy gate: a brand-new session is not written until it has an assistant
		// message (or someone forced creation), so sessions that never produce
		// output never create a file.
		if (!this.#shouldHaveSessionFile()) {
			this.#fileIsCurrent = false;
			return;
		}

		// Atomic replacement window: the old path may be moved aside underneath
		// any newly-opened append handle (Windows EPERM fallback). Do not open a
		// writer here; the active rewrite loops and serializes a fresh full body.
		// A superseding synchronous rewrite bumps `#diskEpoch`, at which point
		// the pending atomic publish is guaranteed to abandon via its
		// `commitGuard`, so appends can (and must) take the hot path so they
		// don't strand in memory while `close()` returns without a rewrite.
		if (this.#hasAppendFence()) {
			this.#fileIsCurrent = false;
			this.#rewriteRequired = true;
			this.#atomicRewriteDirty = true;
			return;
		}

		// When this manager is mid-way through an async temporary lease acquire/release or
		// persistent writer-lease acquire on this path, route this synchronous append onto
		// the background atomic publish chain instead of racing our own in-flight lock transition.
		if (
			this.#hasInFlightTempLeaseTransition(this.#sessionFile) ||
			(this.#pendingLeaseAcquires.size > 0 &&
				this.#pendingLeaseAcquires.has(this.#tempLeaseLookupKey(this.#sessionFile)))
		) {
			this.#publishInBackground();
			return;
		}

		// The retry publishes on the disk chain, not here. A fault that lasts made the
		// synchronous rewrite below run once per entry, each one reading and writing the
		// whole transcript on the event loop: 1.7s per entry on a 146MB session, so the
		// window froze for every keystroke that appended. On the chain a burst of entries
		// shares one publish, and the loop keeps running while it writes. Durability moves
		// to the disk chain (`flush()`) for these entries, which were not reaching the
		// file anyway.
		if (retrying) {
			this.#publishInBackground();
			return;
		}

		// Cold/divergent: not on disk yet, or in-memory entries diverged from the
		// file → rewrite the whole file synchronously and keep going.
		if (!this.#fileIsCurrent || this.#rewriteRequired) {
			// A lock held in this process can advance only after this append returns.
			this.#rewriteSynchronously(true);
			return;
		}

		// Another window may have replaced the file since the writer was opened, in
		// which case the handle addresses an inode nothing can reach any more. The merge
		// that carries both histories needs to READ the file, which this synchronous path
		// cannot do, so hand the entry to the atomic rewrite: it refreshes the foreign
		// lines and republishes everything, including this entry. Durability moves to the
		// disk chain (`flush()`) for this one entry, which is the cost of not writing it
		// into a file that no longer exists.
		if (this.#fileReplacedUnderWriter()) {
			this.#invalidateLeaseKeyCache();
			this.#publishInBackground();
			return;
		}

		// Fail closed when a published file-backed journal has no verifiable version proof.
		if (
			this.#storage instanceof FileSessionStorage &&
			this.#publishedFileState !== null &&
			this.#publishedFileState.size > 0 &&
			!this.#publishedFileState.versionProof
		) {
			this.#noteDiskFailure(
				new SessionJournalIntegrityError(
					this.#sessionFile,
					"Session writer refused append: published journal version proof is unavailable",
				),
			);
			return;
		}

		// Hot path: append synchronously so the entry is durable the instant this
		// returns (file/memory writers perform the write in-body). Never routed
		// through the async disk chain — durability must hold without a flush().
		// A mid-close writer leaves `#writer` undefined, so `#appendWriter` simply
		// opens a fresh append handle and the entry still lands.
		const line = this.#lineFor(entry);
		try {
			this.#withMutationLeaseSync(this.#sessionFile, () => {
				const writer = this.#appendWriter();
				const priorProof = writer.getVersionProof?.();
				void writer.append(line).then(
					() => {
						this.#syncPublishedProofFromWriter(writer);
					},
					err => this.#noteDiskFailure(err),
				);
				if (!this.#integrityFault && !writer.getError()) {
					const afterProof = writer.getVersionProof?.();
					const completedSync = afterProof !== undefined && afterProof !== priorProof;
					this.#notePublishedAppend(entry, line, completedSync ? afterProof : undefined);
				}
			});
		} catch (err) {
			this.#noteDiskFailure(err);
		}
	}

	/**
	 * Record a line just handed to the append writer as the last line of the published file. Call in
	 * the same synchronous step as `append`: file and memory writers write in-body and indexed writers
	 * queue in call order, so the line starts where the file ended when `append` was called.
	 */
	#notePublishedAppend(entry: SessionEntry, line: string, writerProof?: JournalVersionProof): void {
		const length = Buffer.byteLength(line, "utf-8");
		if (this.#expectedDiskSize !== null) {
			this.#expectedDiskSize += length;
		}
		const state = this.#publishedFileState;
		if (state === null) {
			if (
				writerProof &&
				this.#loadedVersionProof &&
				(this.#loadedVersionProof.identity === undefined ||
					writerProof.identity === undefined ||
					writerProof.identity === this.#loadedVersionProof.identity) &&
				writerProof.size >= this.#loadedVersionProof.size
			) {
				this.#loadedVersionProof = writerProof;
			}
			return;
		}
		const offset = state.size;
		state.lines?.appended.push(entry);
		state.lines?.entryOffsets.push(offset);
		state.ownedIds?.add(entry.id);
		state.size += length;
		if (writerProof && (state.identity === undefined || writerProof.identity === state.identity)) {
			state.versionProof = writerProof;
			state.ctimeMs = writerProof.size === state.size ? writerProof.ctimeMs : undefined;
		} else if (writerProof === undefined) {
			state.ctimeMs = undefined;
		}
		if (RECORD_ONLY_ENTRY_TYPES.has(entry.type)) this.#coolAppendedRecord(entry, line, offset, length);
	}

	/**
	 * True when the bytes at the session path are not the bytes this manager
	 * wrote, which means someone else published a whole file over it (or removed
	 * it) and the append handle no longer addresses it.
	 *
	 * Identity is the real test where the backend reports one: a full-file publish
	 * renames a temp file over the path, so the inode changes even when the body
	 * is byte-identical to ours, which is the ordinary case (the other window
	 * republished the same history it loaded from us). Size is the fallback for a
	 * backend that addresses by path and therefore cannot strand a handle at all;
	 * there it only catches another writer's growth, and reading as replaced
	 * costs one merging rewrite.
	 */
	#fileReplacedUnderWriter(): boolean {
		const expected = this.#publishedFileState;
		if (expected === null || !this.#sessionFile) return false;
		let current: SessionStorageStat;
		try {
			current = this.#storage.statSync(this.#sessionFile);
		} catch {
			// Gone, or unreadable: whatever the handle points at, it is not the file
			// at this path.
			return true;
		}
		if (expected.identity !== undefined && current.identity !== undefined) {
			return current.identity !== expected.identity;
		}
		return current.size !== expected.size;
	}

	/**
	 * Record the body the last {@link #fileLines} or {@link #tailLines} pass produced as what is
	 * at the session path, so the next append can tell it is still there.
	 *
	 * Returns `false` when a file-backed publish succeeded on disk but capturing its post-publish
	 * version proof failed (for example, a transient `EMFILE` after a tail rewrite), leaving
	 * `#publishedFileState` unset and requiring a full rewrite on the next write instead of
	 * latching a false integrity refusal.
	 */
	#notePublishedFile(): boolean {
		if (!this.#sessionFile) return true;
		const wasOnDisk = this.#publishedFileState !== null;
		let identity: string | undefined;
		let ctimeMs: number | undefined;
		let mtimeMs: number | undefined;
		let actualSize: number | undefined;
		let statFailed = false;
		try {
			const stat = this.#storage.statSync(this.#sessionFile);
			identity = stat.identity;
			ctimeMs = stat.ctimeMs;
			mtimeMs = stat.mtimeMs;
			actualSize = stat.size;
		} catch {
			statFailed = true;
			identity = undefined;
			ctimeMs = undefined;
			mtimeMs = undefined;
			actualSize = undefined;
		}
		const bodyProof = this.#lastBodyProof;
		let versionProof: JournalVersionProof | undefined;
		let probeError: unknown;
		if (bodyProof && bodyProof.size === this.#lastBodyBytes && actualSize === this.#lastBodyBytes) {
			versionProof = { ...bodyProof, identity, ctimeMs, mtimeMs };
			carryJournalVersionProofHasher(bodyProof, versionProof);
		} else {
			try {
				versionProof = this.#storage.probeJournalVersionSync?.(this.#sessionFile);
			} catch (error) {
				probeError = error;
				versionProof = undefined;
			}
		}
		if (this.#storage instanceof FileSessionStorage && this.#lastBodyBytes > 0 && !versionProof) {
			this.#publishedFileState = null;
			this.#loadedVersionProof = undefined;
			const floorSize = actualSize ?? this.#lastBodyBytes;
			this.#unverifiedPublishedFloor =
				!statFailed && identity !== undefined && floorSize > 0
					? {
							path: path.resolve(this.#sessionFile),
							identity,
							size: floorSize,
						}
					: null;
			this.#expectedDiskSize = this.#lastBodyBytes;
			if (!wasOnDisk || !this.#cachedLeaseKeyOnDisk) {
				this.#invalidateLeaseKeyCache();
			}
			this.#abortedForkLifecycleLinesByFile.delete(this.#sessionFile);
			if (probeError !== undefined) {
				this.#noteDiskFailure(probeError);
			} else {
				this.#fileIsCurrent = false;
				this.#rewriteRequired = true;
				this.#firstUpdatedEntry = 0;
			}
			return false;
		}
		const resolvedIdentity = statFailed ? versionProof?.identity : identity;
		this.#publishedFileState = {
			size: this.#lastBodyBytes,
			identity: resolvedIdentity,
			ctimeMs: versionProof?.ctimeMs ?? ctimeMs,
			versionProof,
			lines: this.#lastBodyLines,
			ownedIds: this.#lastBodyOwnedIds,
		};
		this.#loadedVersionProof = undefined;
		this.#unverifiedPublishedFloor = null;
		this.#expectedDiskSize = this.#lastBodyBytes;
		if (!wasOnDisk || !this.#cachedLeaseKeyOnDisk) {
			this.#invalidateLeaseKeyCache();
		}
		// The old file has now been durably republished without our cancelled
		// lifecycle marker; later genuine foreign entries still remain intact.
		this.#abortedForkLifecycleLinesByFile.delete(this.#sessionFile);
		return true;
	}

	/**
	 * After a publish of this manager's that kept the bytes before its first rewritten entry, read
	 * the cold entries in that prefix from the new file, so the one it replaced is released. `from`
	 * is the identity the publish started from; cold entries recorded against any other object
	 * stay on it. `shift` is how many bytes the publish moved the kept lines by.
	 */
	#rebaseColdPayloads(from: string | undefined, shift: number): void {
		const sessionFile = this.#sessionFile;
		const to = this.#publishedFileState?.identity;
		if (from === undefined || to === undefined || sessionFile === undefined) return;
		if (this.#cold.pinnedIdentity !== from) return;
		this.#cold.rebase(to, () => this.#openPinnedReader(sessionFile), shift);
	}

	#openPinnedReader(sessionFile: string): PinnedSessionReader | undefined {
		try {
			return this.#storage.openPinnedReaderSync?.(sessionFile);
		} catch (err) {
			logger.debug("session file could not be pinned; its entries stay in memory", {
				sessionFile,
				error: errorMessage(err),
			});
			return undefined;
		}
	}

	/**
	 * Move the payloads of entries the live context cannot reach out of memory, to be read back
	 * from the session file on use (see {@link ColdEntryPayloads}).
	 *
	 * Runs only while every entry's line in the file is what the entry holds: after a load that
	 * changed nothing, after this manager's own publish, and after a compaction the caller has
	 * persisted ({@link coolCompactedHistory}). An in-place update not yet handed to
	 * {@link rewriteEntries}, a publish in flight, or a line of another writer's stops it. So does a
	 * file that is not the size this manager published: another writer appending to the same file
	 * object moves every line this manager appended after it, so the offsets recorded for them
	 * name another entry's bytes.
	 *
	 * The live context is the active branch from the keep boundary of the compaction the context
	 * applies on ({@link compactedHistoryEnd}), that compaction, and every entry on the branch whose
	 * kind the settings walk of each context build reads ({@link RESIDENT_SETTINGS_ENTRY_TYPES}).
	 * Every other compaction moves its summary and its server-side window alone. Everything else,
	 * including other branches and every {@link RECORD_ONLY_ENTRY_TYPES} entry, reads back on use.
	 */
	#coolUnreachablePayloads(): void {
		const sessionFile = this.#sessionFile;
		const state = this.#publishedFileState;
		const lines = state?.lines;
		if (!this.#persist || sessionFile === undefined || !state || !lines || state.identity === undefined) return;
		if (this.#storage.openPinnedReaderSync === undefined) return;
		if (
			!this.#fileIsCurrent ||
			this.#rewriteRequired ||
			this.#firstUpdatedEntry !== Number.POSITIVE_INFINITY ||
			this.#hasAppendFence() ||
			this.#foreignLines.length > 0 ||
			!this.#fileIsExactlyAsPublished()
		) {
			return;
		}
		const { base, baseLength, appended, entryOffsets } = lines;
		const identity = state.identity;
		const path = this.#activePath();
		const walked = this.#cooledWalk;
		if (
			walked !== undefined &&
			walked.identity === identity &&
			walked.path === path &&
			walked.pathLength === path.length &&
			walked.warmed === this.#cold.warmed
		) {
			return;
		}
		const applied = contextCompaction(path);
		const liveFrom = compactedHistoryEnd(path, applied);
		// A session that never branched has the whole file as its branch, in file order: an entry's
		// index in the file is its index on the branch, and no set of the live entries is needed.
		let inFileOrder = path.length === entryOffsets.length;
		for (let i = 0; inFileOrder && i < path.length; i++) {
			inFileOrder = path[i] === (i < baseLength ? base[i] : appended[i - baseLength]);
		}
		// Undefined when the branch is the file in file order, or the whole file is live: then only
		// record-only entries and entries before `liveFrom` go cold.
		let live: Set<SessionEntry> | undefined;
		if (!inFileOrder && (liveFrom > 0 || path.length !== this.#entries.length)) {
			live = new Set<SessionEntry>();
			for (let i = 0; i < path.length; i++) {
				const entry = path[i]!;
				if (i >= liveFrom || entry === applied || RESIDENT_SETTINGS_ENTRY_TYPES.has(entry.type)) live.add(entry);
			}
		}
		const blobs = this.#blobs;
		let pinned = false;
		for (let i = 0; i < entryOffsets.length; i++) {
			const entry = i < baseLength ? base[i]! : appended[i - baseLength]!;
			if (!RECORD_ONLY_ENTRY_TYPES.has(entry.type)) {
				if (
					live !== undefined
						? live.has(entry)
						: i >= liveFrom || entry === applied || RESIDENT_SETTINGS_ENTRY_TYPES.has(entry.type)
				)
					continue;
			}
			const offset = entryOffsets[i]!;
			const end = i + 1 < entryOffsets.length ? entryOffsets[i + 1]! : state.size;
			if (!pinned) {
				pinned = this.#cold.pin(
					identity,
					() => this.#openPinnedReader(sessionFile),
					line => restoreColdLine(line, blobs),
				);
				if (!pinned) return;
			}
			this.#cold.cool(entry, offset, end - offset);
		}
		this.#cooledWalk = { identity, path, pathLength: path.length, warmed: this.#cold.warmed };
	}

	/**
	 * Move a {@link RECORD_ONLY_ENTRY_TYPES} entry the append path just wrote out of memory. The
	 * write completes inside `append`, so the line is in the file object the last publish recorded;
	 * {@link ColdEntryPayloads.coolWritten} reads it back before cooling. Without this, a spawned
	 * agent's `session_init` appended after its file was created, and every `subagent_spawn`, stays
	 * in memory until the next whole-file publish.
	 */
	#coolAppendedRecord(entry: SessionEntry, line: string, offset: number, length: number): void {
		const sessionFile = this.#sessionFile;
		const identity = this.#publishedFileState?.identity;
		if (!this.#persist || sessionFile === undefined || identity === undefined) return;
		if (length < MIN_COLD_LINE_BYTES || this.#storage.openPinnedReaderSync === undefined) return;
		const blobs = this.#blobs;
		const pinned = this.#cold.pin(
			identity,
			() => this.#openPinnedReader(sessionFile),
			restored => restoreColdLine(restored, blobs),
		);
		if (pinned) this.#cold.coolWritten(entry, line, offset, length);
	}

	/**
	 * Move the payloads of the history a compaction just summarized out of memory. Call once the
	 * compaction entry and every in-place update that came with it are handed to the session.
	 */
	coolCompactedHistory(): void {
		this.#coolUnreachablePayloads();
	}

	/** The active branch, root first: the index's cached path when the leaf resolves. */
	#activePath(): readonly SessionEntry[] {
		if (this.#index.leafEntry()) return this.#index.leafPath();
		return walkBranchPath(this.#index, resolveContextLeaf(this.#entries, this.#index.leafId(), this.#index));
	}

	async #persistTitleChangeEntry(entry: TitleChangeEntry, update: SessionTitleUpdate): Promise<void> {
		if (this.#closed) throw new Error("Cannot mutate a closed SessionManager");
		if (!this.#persist || !this.#sessionFile) return;
		this.#retryPersistenceAfterFailure();

		if (!this.#shouldHaveSessionFile()) {
			this.#fileIsCurrent = false;
			return;
		}

		// `!== "present"` keeps the answer this had and stops it being silent. Both other states
		// take the same branch on purpose: a title change is written by patching a fixed-width slot
		// in place, which needs the file to be readable, so "gone" and "there but unreachable" are
		// equally reasons to rewrite the whole thing instead. The rewrite then fails with the real
		// errno if the path is genuinely unusable. What changes is that the unreachable case is
		// REPORTED once through the storage fault channel rather than looking like an absent file.
		//
		// The replacement probe belongs here for the same reason it belongs on the append hot path:
		// this path appends the entry through the writer handle, which another window's publish
		// leaves addressing an unlinked inode. The slot patch addresses the PATH and lands on the
		// new file, so without the probe the title changes and the entry recording it disappears.
		if (
			!this.#fileIsCurrent ||
			this.#rewriteRequired ||
			!this.#hasTitleSlot ||
			this.#fileReplacedUnderWriter() ||
			this.#storage.existsStateSync(this.#sessionFile) !== "present"
		) {
			this.#invalidateLeaseKeyCache();
			await this.#rewriteAtomically();
			return;
		}

		// A publish may already own the title line. A rewrite replaces the published state;
		// a grant append can add the line to the same state while draining its suffix.
		const fenced = this.#hasAppendFence();
		if (fenced) {
			this.#atomicRewriteDirty = true;
		}
		const epoch = this.#diskEpoch;
		const published = this.#publishedFileState;
		const line = this.#lineFor(entry);
		await this.#scheduleDiskWork(
			async () => {
				const sessionFile = this.#sessionFile;
				if (!sessionFile || this.#publishedFileState !== published) return;
				await this.#withMutationLease(sessionFile, async () => {
					try {
						if (!fenced || !(published?.ownedIds?.has(entry.id) || published?.lines?.appended.includes(entry))) {
							const writer = this.#appendWriter();
							const appended = writer.append(line);
							// An immediate append may have reached disk ahead of this queued entry.
							await appended;
							this.#notePublishedAppend(entry, line, writer.getVersionProof?.());
						}
						await this.#storage.updateSessionTitle(sessionFile, update);
						const titleSlotSha256 = createHash("sha256")
							.update(serializeTitleSlot(update), "utf-8")
							.digest("hex");
						let nextCtimeMs: number | undefined;
						let nextMtimeMs: number | undefined;
						try {
							const stat = this.#storage.statSync(sessionFile);
							nextCtimeMs = stat.ctimeMs;
							nextMtimeMs = stat.mtimeMs;
						} catch {
							// Next check will verify content proof if stat fails.
						}
						if (this.#publishedFileState === published && published !== null) {
							published.ctimeMs = nextCtimeMs ?? published.ctimeMs;
							if (published.versionProof) {
								const previousProof = published.versionProof;
								const updatedProof: JournalVersionProof = {
									...previousProof,
									titleSlotSha256,
									ctimeMs: nextCtimeMs ?? previousProof.ctimeMs,
									mtimeMs: nextMtimeMs ?? previousProof.mtimeMs,
								};
								carryJournalVersionProofHasher(previousProof, updatedProof);
								published.versionProof = updatedProof;
							}
						} else if (this.#publishedFileState === null && this.#loadedVersionProof) {
							const previousProof = this.#loadedVersionProof;
							const updatedProof: JournalVersionProof = {
								...previousProof,
								titleSlotSha256,
								ctimeMs: nextCtimeMs ?? previousProof.ctimeMs,
								mtimeMs: nextMtimeMs ?? previousProof.mtimeMs,
							};
							carryJournalVersionProofHasher(previousProof, updatedProof);
							this.#loadedVersionProof = updatedProof;
						}
						if (this.#diskEpoch === epoch && !this.#atomicRewriteDirty && !this.#rewriteRequired) {
							this.#fileIsCurrent = true;
						}
					} catch (error) {
						if (error instanceof SessionJournalIntegrityError) throw error;
						this.#firstUpdatedEntry = 0;
						if (!(await this.#runFencedAtomicRewrite(epoch))) return;
						this.#clearDiskError();
						this.#hasTitleSlot = true;
					}
				});
			},
			{ epoch },
		);
	}

	#notifyEntryAppended(entry: SessionEntry): void {
		const callback = this.onEntryAppended;
		if (callback) {
			try {
				callback(entry);
			} catch (err) {
				logger.warn("collab entry hook failed", { error: String(err) });
			}
		}
	}

	#resetToNewSession(options?: NewSessionOptions, forcedSessionFile?: string): string | undefined {
		this.#diskTail = Promise.resolve();
		this.#clearDiskError();
		this.#setSessionId(mintSessionId());
		this.#sessionName = undefined;
		this.#titleSource = undefined;
		this.#titleUpdatedAt = "";
		this.#hasTitleSlot = true;

		const timestamp = nowIso();
		this.#header = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: this.#sessionId,
			timestamp,
			cwd: this.#cwd,
			parentSession: options?.parentSession,
			providerPromptCacheKey: options?.providerPromptCacheKey,
		};
		this.#titleUpdatedAt = timestamp;

		this.#entries = [];
		this.#index.clear();
		this.#clearSubagentLaunchGrants();
		this.#forgetForeignWriter();
		this.#nextSequence = 1;
		this.#lifecycleStarted = false;
		this.#lifecycleEnded = false;
		this.#fileIsCurrent = false;
		this.#rewriteRequired = false;
		this.#forceFileCreation = false;
		this.#draftOnlySessionCleanupArmed = false;
		this.#turnBudgetTotal = null;
		this.#turnBudgetHard = false;
		this.#turnOutputBaseline = 0;
		this.#turnEvalOutput = 0;
		this.#artifactManager = null;
		this.#artifactManagerSessionFile = null;
		this.#adoptedArtifactManager = null;
		this.#inMemoryArtifacts = null;
		this.#inMemoryArtifactCounter = 0;

		this.#invalidateLeaseKeyCache();
		if (this.#persist) {
			this.#sessionFile =
				forcedSessionFile ??
				path.join(this.#sessionDir, sessionFileName(`${fileSafeTimestamp(timestamp)}_${this.#sessionId}`));
			this.#rememberBreadcrumb(this.#cwd, this.#sessionFile, true);
		} else {
			this.#sessionFile = undefined;
		}

		return this.#sessionFile;
	}

	/** `usage` is the totals of `entries` when the load that read them already added them up. */
	#applyEntries(header: SessionHeader, entries: SessionEntry[], usage?: UsageStatistics): void {
		this.#header = header;
		this.#entries = entries;
		this.#setSessionId(header.id);
		this.#sessionName = header.title;
		this.#titleSource = header.titleSource;
		this.#titleUpdatedAt = header.timestamp;
		this.#index.rebuild(entries, usage);
		this.#nextSequence = nextSessionSequence(entries);
		this.#lifecycleStarted = false;
		this.#lifecycleEnded = false;
		// Every loaded id is ours from here on, including one a later rewrite drops
		// on purpose: that is what keeps the foreign-line merge from resurrecting it.
		this.#forgetForeignWriter();
	}

	/** Forget every receipt: a fork, branch or new session starts with none of its source's. */
	#clearSubagentLaunchGrants(): void {
		this.#receiptLines = [];
		this.#invalidReceiptEncoding = false;
		this.#grants = [];
		this.#grantsAmbiguous = undefined;
	}

	/**
	 * Count exact copies of a verified receipt once. If decoding was lossy, the decoded
	 * text is not evidence of equality and must never be published back to disk.
	 */
	#adoptSubagentLaunchGrants(
		{ receiptLines: lines, invalidReceiptEncoding }: LoadedSessionFile,
		rootSessionId: string,
	): void {
		const grants: SubagentLaunchGrant[] = [];
		const verifiedLines = new Set<string>();
		let problem = invalidReceiptEncoding ? "a receipt has invalid encoding" : undefined;
		for (const line of lines) {
			if (verifiedLines.has(line)) continue;
			const checked = parseSubagentLaunchGrantLine(line);
			if (!checked.ok) {
				problem ??= checked.problem;
				continue;
			}
			const grant = checked.grant;
			if (grant.rootSessionId !== rootSessionId) {
				problem ??= "a receipt names another root session";
				continue;
			}
			if (grant.childSessionId === rootSessionId || grant.agentId === rootSessionId) {
				problem ??= "a receipt names the root session as its own child";
				continue;
			}
			if (
				(this.#sessionFile !== undefined && path.resolve(grant.sessionFile) === path.resolve(this.#sessionFile)) ||
				grants.some(
					held =>
						held.agentId === grant.agentId ||
						held.childSessionId === grant.childSessionId ||
						held.sessionFile === grant.sessionFile,
				)
			) {
				problem ??= "two receipts share an identity";
				continue;
			}
			grants.push(grant);
			verifiedLines.add(line);
		}
		this.#receiptLines = [...lines];
		this.#invalidReceiptEncoding = invalidReceiptEncoding;
		this.#grants = grants;
		this.#grantsAmbiguous = problem;
		if (problem === undefined) return;
		logger.warn("Session subagent launch grants are unverified", { sessionFile: this.#sessionFile, problem });
		this.#operatorNotices?.error(
			"session",
			`Subagent launch grants in ${this.#sessionFile} are unverified (${problem}). Child launches from this session are refused until its journal is repaired.`,
		);
	}

	#allocateSequence(): number {
		assertSessionSequence(this.#nextSequence);
		return this.#nextSequence++;
	}

	#freshEntryFields(): { id: string; parentId: string | null; timestamp: string; sequence?: number } {
		const sequence = allowsSessionTelemetry(this.#instrumentation, "lifecycle")
			? this.#allocateSequence()
			: undefined;
		return {
			id: generateId(this.#index),
			parentId: this.#index.leafId(),
			timestamp: nowIso(),
			sequence,
		};
	}

	#recordEntry(entry: SessionEntry): void {
		if (allowsSessionTelemetry(this.#instrumentation, "lifecycle")) {
			if (entry.sequence === undefined) {
				entry.sequence = this.#allocateSequence();
			} else {
				assertSessionSequence(entry.sequence);
				this.#nextSequence = Math.max(this.#nextSequence, entry.sequence + 1);
			}
		}
		this.#entries.push(entry);
		this.#index.insert(entry);
		this.#appendToSessionFile(entry);
		this.#notifyEntryAppended(entry);
	}

	#startLifecycle(reason: Extract<SessionLifecycleReason, "created" | "resumed">): void {
		const instrumentationLevel = this.#instrumentation;
		if (
			!allowsSessionTelemetry(instrumentationLevel, "lifecycle") ||
			instrumentationLevel === undefined ||
			instrumentationLevel === "off" ||
			this.#lifecycleStarted
		)
			return;
		const entry: SessionLifecycleEntry = {
			type: "session_lifecycle",
			...this.#freshEntryFields(),
			state: "running",
			reason,
			instrumentationLevel,
		};
		this.#recordEntry(entry);
		this.#lifecycleStarted = true;
		this.#lifecycleEnded = false;
	}

	#endLifecycle(
		reason: Extract<
			SessionLifecycleReason,
			"closed" | "new_session" | "session_switched" | "instrumentation_disabled" | "instrumentation_changed"
		>,
	): void {
		if (
			!allowsSessionTelemetry(this.#instrumentation, "lifecycle") ||
			!this.#lifecycleStarted ||
			this.#lifecycleEnded
		)
			return;
		const entry: SessionLifecycleEntry = {
			type: "session_lifecycle",
			...this.#freshEntryFields(),
			state: "ended",
			reason,
		};
		this.#recordEntry(entry);
		this.#lifecycleEnded = true;
	}

	#draftPath(): string | null {
		const artifactsDir = this.getArtifactsDir();
		return artifactsDir ? path.join(artifactsDir, "draft.txt") : null;
	}

	#draftOnlySessionMarkerPath(): string | null {
		const artifactsDir = this.getArtifactsDir();
		return artifactsDir ? path.join(artifactsDir, DRAFT_ONLY_SESSION_MARKER) : null;
	}

	// `=== "present"` because a `true` here ARMS the cleanup that deletes the session on close.
	// Only a marker this manager can actually see may do that, so an unreachable artifacts
	// directory answers `false` and the session is kept, which is the same direction
	// `#dropIfEmptyAndNoDraft` takes for the draft itself: not knowing means keep. The state
	// probe reports the unreachable case instead of letting it read as "no marker was written".
	#hasDraftOnlySessionMarker(): boolean {
		const markerPath = this.#draftOnlySessionMarkerPath();
		return markerPath !== null && this.#storage.existsStateSync(markerPath) === "present";
	}

	async #writeDraftOnlySessionMarker(): Promise<void> {
		const markerPath = this.#draftOnlySessionMarkerPath();
		if (!markerPath) return;
		await this.#storage.writeText(markerPath, "");
	}

	async #clearDraftOnlySessionMarker(): Promise<void> {
		const markerPath = this.#draftOnlySessionMarkerPath();
		if (!markerPath) return;
		try {
			await this.#storage.unlink(markerPath);
		} catch (err) {
			if (!isEnoent(err)) throw err;
		}
	}

	#artifactManagerForSession(): ArtifactManager | null {
		if (this.#adoptedArtifactManager) return this.#adoptedArtifactManager;

		const sessionFile = this.#sessionFile;
		if (!sessionFile) {
			this.#artifactManager = null;
			this.#artifactManagerSessionFile = null;
			return null;
		}

		if (this.#artifactManager && this.#artifactManagerSessionFile === sessionFile) return this.#artifactManager;

		this.#artifactManager = new ArtifactManager(sessionFileStem(sessionFile));
		this.#artifactManagerSessionFile = sessionFile;
		return this.#artifactManager;
	}

	#notifySessionNameListeners(): void {
		for (const callback of Array.from(this.#sessionNameChangedCallbacks)) {
			try {
				callback();
			} catch (err) {
				logger.warn("SessionManager: session name change hook failed", { error: String(err) });
			}
		}
	}

	#notifyCwdListeners(previous: string, next: string): void {
		for (const callback of Array.from(this.#cwdChangedCallbacks)) {
			try {
				callback(previous, next);
			} catch (err) {
				logger.warn("SessionManager: cwd change hook failed", { error: String(err) });
			}
		}
	}

	/** Puts a binary blob into the blob store and returns the blob reference. */
	async putBlob(data: Buffer, options?: BlobPutOptions): Promise<BlobPutResult> {
		return this.#blobs.put(data, options);
	}

	/** Synchronous variant of {@link putBlob} for rebuild-only render paths. */
	putBlobSync(data: Buffer, options?: BlobPutOptions): BlobPutResult {
		return this.#blobs.putSync(data, options);
	}

	captureState(): SessionManagerStateSnapshot {
		return {
			cwd: this.#cwd,
			sessionDir: this.#sessionDir,
			sessionId: this.#sessionId,
			sessionName: this.#sessionName,
			titleSource: this.#titleSource,
			titleUpdatedAt: this.#titleUpdatedAt,
			hasTitleSlot: this.#hasTitleSlot,
			sessionFile: this.#sessionFile,
			onDisk: this.#fileIsCurrent,
			hadWriterLease: this.hasWriterLease(),
			needsRewrite: this.#rewriteRequired,
			deferredLegacyRewrite: this.#deferredLegacyRewrite,
			draftOnlySessionCleanupArmed: this.#draftOnlySessionCleanupArmed,
			nextSequence: this.#nextSequence,
			lifecycleStarted: this.#lifecycleStarted,
			lifecycleEnded: this.#lifecycleEnded,
			// Snapshot header + entries by reference: switch/reload replaces the
			// active header/array wholesale, so rollback needs no deep clone.
			header: this.#header,
			entries: this.#entries.slice(),
			receiptLines: this.#receiptLines.slice(),
			invalidReceiptEncoding: this.#invalidReceiptEncoding,
			grants: this.#grants.slice(),
			grantsAmbiguous: this.#grantsAmbiguous,
			expectedDiskSize: this.#expectedDiskSize,
			publishedFileState: this.#publishedFileState
				? {
						size: this.#publishedFileState.size,
						identity: this.#publishedFileState.identity,
						ctimeMs: this.#publishedFileState.ctimeMs,
						versionProof: this.#publishedFileState.versionProof,
						ownedIds: (() => {
							if (this.#publishedFileState?.ownedIds) {
								return new Set(this.#publishedFileState.ownedIds);
							}
							if (this.#publishedFileState?.lines) {
								const ids = new Set<string>();
								const lines = this.#publishedFileState.lines;
								for (let i = 0; i < lines.baseLength; i++) {
									const id = lines.base[i]?.id;
									if (id) ids.add(id);
								}
								for (const entry of lines.appended) {
									if (entry.id) ids.add(entry.id);
								}
								return ids;
							}
							return undefined;
						})(),
					}
				: null,
			loadedVersionProof: this.#loadedVersionProof,
			unverifiedPublishedFloor: this.#unverifiedPublishedFloor ? { ...this.#unverifiedPublishedFloor } : null,
		};
	}

	restoreState(snapshot: SessionManagerStateSnapshot): void {
		if (this.#isClosingOrClosed()) throw new Error("Cannot mutate a closed SessionManager");
		this.#releaseAllIdleTempMutationLeasesSync();
		this.#invalidateLeaseKeyCache();
		const currentLease = this.#writerLease && !this.#writerLease.isReleased ? this.#writerLease : undefined;
		const snapshotKey = snapshot.sessionFile ? resolveSessionLeaseKeySync(snapshot.sessionFile) : undefined;
		const keepsCurrentLease =
			currentLease !== undefined && snapshotKey !== undefined && snapshotKey === currentLease.key;
		const stashedLease =
			!keepsCurrentLease && snapshotKey !== undefined ? this.#findStashedTransactionLease(snapshotKey) : undefined;
		const replacingDifferentLease = currentLease !== undefined && !keepsCurrentLease;
		const snapshotNeedsLease =
			snapshot.hadWriterLease === true ||
			snapshot.onDisk ||
			(snapshot.hadWriterLease === undefined && replacingDifferentLease);
		const needsFreshLease =
			!keepsCurrentLease &&
			stashedLease === undefined &&
			this.#writerLeaseEnabled &&
			this.#usesFileSessionLease() &&
			snapshot.sessionFile !== undefined &&
			snapshotNeedsLease;

		// Acquire the target snapshot's lease BEFORE mutating any manager state or
		// releasing the current lease so a contention error leaves the manager intact.
		const freshLease =
			needsFreshLease && snapshot.sessionFile ? acquireSessionLeaseSync(snapshot.sessionFile) : undefined;

		try {
			const preservedIntegrityFault =
				this.#integrityFault &&
				snapshot.sessionFile !== undefined &&
				path.resolve(snapshot.sessionFile) === path.resolve(this.#integrityFault.path)
					? this.#integrityFault
					: undefined;
			const preservedIntegrityLogged = preservedIntegrityFault !== undefined ? this.#integrityFaultLogged : false;
			this.#closeWriterEventually();
			this.#diskTail = Promise.resolve();
			this.#clearDiskError();
			if (preservedIntegrityFault) {
				this.#integrityFault = preservedIntegrityFault;
				this.#integrityFaultLogged = preservedIntegrityLogged;
				this.#diskFailure = preservedIntegrityFault;
				this.#diskFailureLogged = true;
			}

			// A snapshot is plain data a caller can build; the `#cwd` setter resolves it like every other
			// write to the field.
			this.#cwd = snapshot.cwd;
			this.#sessionDir = snapshot.sessionDir;
			this.#sessionFile = snapshot.sessionFile;
			this.#fileIsCurrent = preservedIntegrityFault ? false : snapshot.onDisk;
			this.#rewriteRequired = preservedIntegrityFault ? true : snapshot.needsRewrite;
			this.#deferredLegacyRewrite = snapshot.deferredLegacyRewrite ?? false;
			this.#forceFileCreation = snapshot.onDisk;
			this.#draftOnlySessionCleanupArmed = snapshot.draftOnlySessionCleanupArmed;
			this.#applyEntries(snapshot.header, snapshot.entries.slice());
			this.#receiptLines = snapshot.receiptLines.slice();
			this.#invalidReceiptEncoding = snapshot.invalidReceiptEncoding;
			this.#grants = snapshot.grants.slice();
			this.#grantsAmbiguous = snapshot.grantsAmbiguous;
			if (snapshot.publishedFileState !== undefined) {
				this.#publishedFileState = snapshot.publishedFileState
					? {
							...snapshot.publishedFileState,
							ownedIds: snapshot.publishedFileState.ownedIds
								? new Set(snapshot.publishedFileState.ownedIds)
								: undefined,
						}
					: null;
			}
			this.#loadedVersionProof = snapshot.loadedVersionProof;
			this.#unverifiedPublishedFloor = snapshot.unverifiedPublishedFloor
				? { ...snapshot.unverifiedPublishedFloor }
				: null;
			if (snapshot.expectedDiskSize !== undefined) {
				this.#expectedDiskSize = snapshot.expectedDiskSize;
			} else if (snapshot.publishedFileState) {
				this.#expectedDiskSize = snapshot.publishedFileState.size;
			}
			this.#nextSequence = snapshot.nextSequence;
			this.#lifecycleStarted = snapshot.lifecycleStarted;
			this.#lifecycleEnded = snapshot.lifecycleEnded;
			this.#sessionName = snapshot.sessionName;
			this.#titleSource = snapshot.titleSource;
			this.#titleUpdatedAt = snapshot.titleUpdatedAt;
			this.#hasTitleSlot = snapshot.hasTitleSlot;
			this.#artifactManager = null;
			this.#artifactManagerSessionFile = null;
			this.#adoptedArtifactManager = null;
		} catch (error) {
			freshLease?.releaseSync();
			throw error;
		}

		if (stashedLease !== undefined) {
			this.#takeStashedTransactionLease(stashedLease);
		}
		const nextLease = keepsCurrentLease ? currentLease : (stashedLease ?? freshLease);
		if (currentLease !== undefined && currentLease !== nextLease) {
			const activeTx = this.#writerLeaseTxStack.at(-1);
			if (activeTx) {
				if (!activeTx.stashedLeases.includes(currentLease)) {
					activeTx.stashedLeases.push(currentLease);
				}
			} else {
				currentLease.releaseSync();
			}
		}
		this.#setWriterLease(nextLease, undefined);

		if (this.#sessionFile) this.#rememberBreadcrumb(this.#cwd, this.#sessionFile);
	}

	/** Switch to a different session file (resume / branch). */
	async setSessionFile(sessionFile: string, options?: { preAcquiredLease?: SessionLeaseHandle }): Promise<void> {
		if (this.#isClosingOrClosed()) {
			if (options?.preAcquiredLease && !options.preAcquiredLease.isReleased) {
				await options.preAcquiredLease.release();
			}
			throw new Error("Cannot mutate a closed SessionManager");
		}
		this.#releaseAllIdleTempMutationLeasesSync();
		this.#invalidateLeaseKeyCache();
		const resolvedSessionFile = path.resolve(sessionFile);
		let acquiredLease: SessionLeaseHandle | undefined;
		if (this.#writerLeaseEnabled && this.#usesFileSessionLease()) {
			const preAcquired = options?.preAcquiredLease;
			if (preAcquired && !preAcquired.isReleased) {
				const targetKey = await resolveSessionLeaseKey(resolvedSessionFile);
				if (this.#isClosingOrClosed()) {
					await preAcquired.release();
					throw new Error("Cannot mutate a closed SessionManager");
				}
				if (targetKey === undefined || targetKey !== preAcquired.key) {
					throw new Error("Pre-acquired session lease does not match target session file");
				}
				acquiredLease = preAcquired;
			} else {
				acquiredLease = await this.#acquireLeaseForFile(resolvedSessionFile);
				if (this.#isClosingOrClosed()) {
					if (acquiredLease && !acquiredLease.isReleased) {
						await acquiredLease.release();
					}
					throw new Error("Cannot mutate a closed SessionManager");
				}
			}
		}
		const ownsNewLease =
			acquiredLease !== undefined &&
			acquiredLease !== this.#writerLease &&
			acquiredLease !== options?.preAcquiredLease;
		const releaseAbandonedLease = async (): Promise<void> => {
			if (acquiredLease && acquiredLease !== this.#writerLease && !acquiredLease.isReleased) {
				await acquiredLease.release();
			}
		};
		try {
			await assertNotTerminalOwned(resolvedSessionFile);
			if (this.#isClosingOrClosed()) {
				await releaseAbandonedLease();
				throw new Error("Cannot mutate a closed SessionManager");
			}
			const loaded = await loadSessionFile(resolvedSessionFile, this.#storage, {
				operatorNotices: this.#operatorNotices,
				coolCompactedHistory: true,
			});
			if (this.#isClosingOrClosed()) {
				await releaseAbandonedLease();
				throw new Error("Cannot mutate a closed SessionManager");
			}
			// A draft can have a planned path before it is written. Reloading that path must not
			// materialize a different transcript that cannot be rolled back to the draft's identity.
			if (
				resolvedSessionFile === this.#sessionFile &&
				loaded.entries.length === 0 &&
				!this.#shouldHaveSessionFile() &&
				this.#storage.existsStateSync(resolvedSessionFile) === "absent"
			) {
				if (ownsNewLease && acquiredLease) await acquiredLease.release();
				return;
			}
			await this.#switchToLoadedFile(resolvedSessionFile, loaded, acquiredLease);
		} catch (error) {
			if (
				acquiredLease &&
				acquiredLease !== this.#writerLease &&
				!acquiredLease.isReleased &&
				(ownsNewLease || this.#isClosingOrClosed())
			) {
				await acquiredLease.release();
			}
			throw error;
		}
	}

	/**
	 * Adopt entries already parsed from `resolvedSessionFile`. {@link open} parses the file once to
	 * read the header's cwd before the manager exists, and hands the same entries here rather than
	 * parsing a second time.
	 */
	async #switchToLoadedFile(
		resolvedSessionFile: string,
		loaded: LoadedSessionFile,
		nextLease?: SessionLeaseHandle,
		readOnly = false,
	): Promise<void> {
		const abortIfClosed = async (): Promise<void> => {
			if (!this.#isClosingOrClosed()) return;
			if (nextLease && nextLease !== this.#writerLease && !nextLease.isReleased) {
				await nextLease.release();
			}
			throw new Error("Cannot mutate a closed SessionManager");
		};
		await abortIfClosed();
		const { entries: fileEntries, layout, cold, endsMidLine } = loaded;
		const sourceSize =
			loaded.sourceSize !== undefined
				? loaded.sourceSize
				: this.#storage.existsSync(resolvedSessionFile)
					? this.#storage.statSync(resolvedSessionFile).size
					: null;
		const titleSlot = await readTitleSlotFromFile(resolvedSessionFile, this.#storage);
		await abortIfClosed();
		let migrated = false;
		let header: SessionHeader | undefined;
		let adoptedCwd: string | undefined;
		if (fileEntries.length > 0) {
			await resolveBlobRefsInEntries(
				fileEntries,
				new BlobStore(blobsDirForSessionDir(path.dirname(resolvedSessionFile))),
				{
					source: resolvedSessionFile,
					operatorNotices: this.#operatorNotices,
				},
			);
			await abortIfClosed();
			migrated = await migrateToCurrentVersion(fileEntries);
			await abortIfClosed();
			// loadSessionFile guarantees entries[0] is a valid session header.
			header = fileEntries[0] as SessionHeader;
			const headerCwd = header.cwd ? resolveSessionCwd(header.cwd) : undefined;
			if (headerCwd && headerCwd !== this.#cwd && (await directoryExists(headerCwd))) {
				adoptedCwd = headerCwd;
			}
			await abortIfClosed();
		}

		// Prepare and preserve payloads before committing the identity switch.
		// The target must load and validate first, so a failed
		// switch cannot append a terminal lifecycle record to the current file.
		const previousState = !header && !readOnly && this.#header !== undefined ? this.captureState() : undefined;
		const previousForceFileCreation = this.#forceFileCreation;
		const previousBreadcrumbFresh = this.#breadcrumbFresh;
		const previousTurnBudgetTotal = this.#turnBudgetTotal;
		const previousTurnBudgetHard = this.#turnBudgetHard;
		const previousTurnOutputBaseline = this.#turnOutputBaseline;
		const previousTurnEvalOutput = this.#turnEvalOutput;
		const previousInMemoryArtifacts = this.#inMemoryArtifacts;
		const previousInMemoryArtifactCounter = this.#inMemoryArtifactCounter;
		const entriesBeforeEnd = this.#entries.length;
		if (!readOnly) this.#endLifecycle("session_switched");
		const appendedSwitchEnd = this.#entries.length > entriesBeforeEnd;
		await this.#drainAndCloseWriter();
		await abortIfClosed();
		this.#clearDiskError();
		this.#draftOnlySessionCleanupArmed = false;
		const previousLease = this.#writerLease;
		this.#sessionFile = resolvedSessionFile;
		this.#invalidateLeaseKeyCache();
		if (nextLease !== undefined) {
			this.#setWriterLease(nextLease, header ? resolvedSessionFile : undefined);
		}

		if (!header) {
			// Explicit but empty/missing path (e.g. --session flag): start fresh but
			// keep the requested path and materialize the header immediately.
			const previousSuppressBreadcrumb = this.#suppressBreadcrumb;
			this.#suppressBreadcrumb = true;
			try {
				this.#resetToNewSession(undefined, resolvedSessionFile);
			} finally {
				this.#suppressBreadcrumb = previousSuppressBreadcrumb;
			}
			this.#expectedDiskSize = sourceSize;
			if (readOnly) {
				this.#sessionFile = resolvedSessionFile;
				return;
			}
			this.#startLifecycle("created");
			this.#forceFileCreation = true;
			try {
				await this.#rewriteAtomically();
			} catch (error) {
				if (this.#isClosingOrClosed()) {
					await this.#releaseWriterLease();
					if (nextLease && !nextLease.isReleased) await nextLease.release();
					if (previousLease && !previousLease.isReleased) await previousLease.release();
					throw error;
				}
				this.#setWriterLease(previousLease, undefined);
				if (nextLease && nextLease !== previousLease && !nextLease.isReleased) {
					await nextLease.release();
				}
				if (previousState) {
					this.restoreState(appendedSwitchEnd ? { ...previousState, needsRewrite: true } : previousState);
					this.#forceFileCreation = previousForceFileCreation;
					this.#breadcrumbFresh = previousBreadcrumbFresh;
					this.#turnBudgetTotal = previousTurnBudgetTotal;
					this.#turnBudgetHard = previousTurnBudgetHard;
					this.#turnOutputBaseline = previousTurnOutputBaseline;
					this.#turnEvalOutput = previousTurnEvalOutput;
					this.#inMemoryArtifacts = previousInMemoryArtifacts;
					this.#inMemoryArtifactCounter = previousInMemoryArtifactCounter;
				}
				throw error;
			}
			if (this.#isClosingOrClosed()) {
				await this.#releaseWriterLease();
				if (nextLease && !nextLease.isReleased) await nextLease.release();
				if (previousLease && !previousLease.isReleased) await previousLease.release();
				throw new Error("Cannot mutate a closed SessionManager");
			}
			this.#fileIsCurrent = true;
			this.#rememberBreadcrumb(this.#cwd, resolvedSessionFile);
			await this.#releaseOrStashPreviousLease(previousLease);
			return;
		}

		if (!readOnly) this.#rememberBreadcrumb(this.#cwd, resolvedSessionFile);

		// Adopt the loaded session's working directory only when it still exists.
		if (adoptedCwd) {
			this.#cwd = adoptedCwd;
			this.#sessionDir = path.dirname(resolvedSessionFile);
			this.#sessionDirPinned = false;
			if (!readOnly) this.#rememberBreadcrumb(this.#cwd, resolvedSessionFile);
		}

		if (cold !== undefined) this.#cold = cold.payloads;
		this.#applyEntries(header, fileEntries.slice(1) as SessionEntry[], cold?.usage);
		this.#expectedDiskSize = sourceSize;
		this.#adoptSubagentLaunchGrants(loaded, header.id);
		this.#titleUpdatedAt = titleSlot?.updatedAt ?? header.timestamp;
		this.#hasTitleSlot = titleSlot !== undefined;
		this.#fileIsCurrent = true;
		if (nextLease !== undefined) {
			this.#setWriterLease(nextLease, resolvedSessionFile);
		}
		// Repair a cut final line before appending; structural migrations may still wait.
		this.#rewriteRequired = migrated || endsMidLine;
		this.#deferredLegacyRewrite = migrated && !endsMidLine;
		this.#forceFileCreation = !readOnly;
		this.#artifactManager = null;
		this.#artifactManagerSessionFile = null;

		if (this.sanitizeLoadedOpenAIResponsesReplayMetadata()) {
			this.#rewriteRequired = true;
			this.#deferredLegacyRewrite = false;
		}
		if (layout && this.#hasTitleSlot && !this.#rewriteRequired) {
			this.#adoptLoadedLayout(layout, readOnly);
		} else if (sourceSize !== null && sourceSize > 0 && this.#storage instanceof FileSessionStorage) {
			// Keep `#publishedFileState = null` so the first rewrite still runs foreign-line
			// refresh and preserves lines the loader skipped (e.g. unknown or malformed-shape
			// records), while retaining a version proof for same-inode integrity checks.
			const probed = this.#probeJournalVersionForLoad(resolvedSessionFile, readOnly);
			if (probed && probed.size === sourceSize) {
				this.#loadedVersionProof = probed;
				this.#unverifiedPublishedFloor = null;
			} else {
				this.#loadedVersionProof = undefined;
				this.#captureUnverifiedFloor(resolvedSessionFile, probed?.identity, probed?.size);
			}
		}
		if (!readOnly) this.#startLifecycle("resumed");
		this.#coolUnreachablePayloads();
		await this.#releaseOrStashPreviousLease(previousLease);
	}

	#probeJournalVersionForLoad(filePath: string, readOnly = false): JournalVersionProof | undefined {
		if (!this.#storage.probeJournalVersionSync) return undefined;
		try {
			return this.#storage.probeJournalVersionSync(filePath);
		} catch (error) {
			if (!readOnly) {
				// Transient I/O errors during post-load proof capture must not fail an
				// already-loaded open or leave a proofless `#publishedFileState`; force a
				// full rewrite on the next write to establish an in-memory version proof.
				this.#rewriteRequired = true;
				this.#deferredLegacyRewrite = false;
				this.#firstUpdatedEntry = 0;
			}
			logger.warn("Session version proof probe failed during load", {
				sessionFile: filePath,
				error: errorMessage(error),
			});
			return undefined;
		}
	}

	#captureUnverifiedFloor(filePath: string, identity?: string, size?: number): void {
		if (!(this.#storage instanceof FileSessionStorage)) {
			this.#unverifiedPublishedFloor = null;
			return;
		}
		if (identity !== undefined && size !== undefined && size > 0) {
			this.#unverifiedPublishedFloor = { path: path.resolve(filePath), identity, size };
			return;
		}
		try {
			const stat = this.#storage.statSync(filePath);
			this.#unverifiedPublishedFloor =
				stat.identity !== undefined && stat.size > 0
					? { path: path.resolve(filePath), identity: stat.identity, size: stat.size }
					: null;
		} catch {
			this.#unverifiedPublishedFloor = null;
		}
	}

	/**
	 * Take a loaded file's layout as what this manager published there. The file is a title slot,
	 * the header and one line per entry, in `#entries` order, and nothing was changed on load that a
	 * publish would write differently, so the next rewrite can keep the lines before its first
	 * changed entry and skip reading the file back for another writer's lines, as it would after
	 * its own publish. A header that serializes differently from its line is caught by the rewrite
	 * plan, which then writes the whole file.
	 */
	#adoptLoadedLayout(layout: SessionFileLayout, readOnly = false): void {
		const probed = this.#sessionFile ? this.#probeJournalVersionForLoad(this.#sessionFile, readOnly) : undefined;
		if (
			this.#storage instanceof FileSessionStorage &&
			layout.size > 0 &&
			(!probed || probed.identity !== layout.identity || probed.size !== layout.size)
		) {
			if (this.#sessionFile) {
				let floorIdentity: string | undefined;
				let floorSize: number | undefined;
				if (probed && probed.identity !== undefined && probed.identity !== layout.identity) {
					floorIdentity = probed.identity;
					floorSize = probed.size;
				} else if (layout.identity !== undefined) {
					floorIdentity = layout.identity;
					floorSize =
						probed && probed.identity === layout.identity ? Math.max(probed.size, layout.size) : layout.size;
				} else {
					floorIdentity = probed?.identity;
					floorSize = probed?.size;
				}
				this.#captureUnverifiedFloor(this.#sessionFile, floorIdentity, floorSize);
			}
			return;
		}
		this.#publishedFileState = {
			size: layout.size,
			identity: layout.identity,
			ctimeMs: probed?.ctimeMs,
			versionProof: probed,
			lines: {
				base: this.#entries,
				baseLength: this.#entries.length,
				appended: [],
				entryOffsets: layout.entryOffsets,
			},
		};
		this.#loadedVersionProof = undefined;
		this.#unverifiedPublishedFloor = null;
	}

	/** Start a new session. Drains and closes any existing writer first. */
	async newSession(options?: NewSessionOptions): Promise<string | undefined> {
		if (this.#isClosingOrClosed()) throw new Error("Cannot mutate a closed SessionManager");
		this.#releaseAllIdleTempMutationLeasesSync();
		this.#endLifecycle("new_session");
		await this.#drainAndCloseWriter();
		if (this.#isClosingOrClosed()) {
			await this.#releaseWriterLease();
			throw new Error("Cannot mutate a closed SessionManager");
		}
		const previousLease = this.#writerLease;
		this.#setWriterLease(undefined);
		this.#invalidateLeaseKeyCache();
		const stashedLeases: SessionLeaseHandle[] = [];
		for (const tx of this.#writerLeaseTxStack.splice(0)) {
			tx.finished = true;
			stashedLeases.push(...tx.stashedLeases.splice(0));
		}
		let sessionFile: string | undefined;
		let resetError: unknown;
		let hasResetError = false;
		try {
			sessionFile = this.#resetToNewSession(options);
			this.#startLifecycle("created");
		} catch (error) {
			resetError = error;
			hasResetError = true;
		}
		let releaseError: unknown;
		if (previousLease && !previousLease.isReleased) {
			try {
				await previousLease.release();
			} catch (error) {
				releaseError ??= error;
			}
		}
		for (const extra of stashedLeases) {
			if (extra === previousLease || extra === this.#writerLease || extra.isReleased) continue;
			try {
				await extra.release();
			} catch (error) {
				releaseError ??= error;
			}
		}
		if (hasResetError) throw resetError;
		if (releaseError !== undefined) throw releaseError;
		return sessionFile;
	}

	/** Delete a session file and its artifact directory. ENOENT is treated as success. */
	async dropSession(sessionPath: string): Promise<void> {
		if (this.#readOnly) {
			throw new Error("Cannot drop a session from a read-only SessionManager");
		}
		if (this.#isClosingOrClosed()) {
			throw new Error("Cannot drop a session from a closed SessionManager");
		}
		this.#releaseAllIdleTempMutationLeasesSync();
		const isCurrentFile =
			this.#sessionFile !== undefined && path.resolve(sessionPath) === path.resolve(this.#sessionFile);
		const leaseBeforeResolve = this.#writerLease;
		const targetKey =
			this.#storage instanceof FileSessionStorage ? await resolveSessionLeaseKey(sessionPath) : undefined;
		if (this.#isClosingOrClosed()) {
			throw new Error("Cannot drop a session from a closed SessionManager");
		}
		const currentLease = this.#writerLease;
		const ownsLeaseForTarget =
			targetKey !== undefined &&
			currentLease !== undefined &&
			currentLease === leaseBeforeResolve &&
			!currentLease.isReleased &&
			targetKey === currentLease.key;
		if (isCurrentFile || ownsLeaseForTarget) {
			await this.#drainAndCloseWriter();
			if (this.#isClosingOrClosed()) {
				throw new Error("Cannot drop a session from a closed SessionManager");
			}
		}
		const deleteTarget = async (): Promise<void> => {
			try {
				await this.#storage.deleteSessionWithArtifacts(sessionPath);
			} catch (err) {
				if (!isEnoent(err)) throw err;
			}
		};
		if (ownsLeaseForTarget) {
			try {
				await deleteTarget();
			} finally {
				await this.#releaseWriterLease();
			}
		} else if (this.#storage instanceof FileSessionStorage && targetKey !== undefined) {
			await withSessionLease(sessionPath, deleteTarget);
		} else {
			await deleteTarget();
		}
		if (isCurrentFile) {
			this.#invalidateLeaseKeyCache();
			this.#publishedFileState = null;
			this.#loadedVersionProof = undefined;
			this.#unverifiedPublishedFloor = null;
			this.#expectedDiskSize = null;
		}
	}

	/** Shared local-vs-explicit-foreign artifact URL scanner for forks and synchronous branches. */
	static #localArtifactReferences(
		retainedEntries: readonly FileEntry[],
		parentSessionId: string | undefined,
	): Set<string> {
		const referencedIds = new Set<string>();
		for (const entry of retainedEntries) {
			// Artifact IDs are per session. An explicit foreign-session reference
			// must not be checked or copied from this session's artifact store.
			for (const match of JSON.stringify(entry).matchAll(
				/\bartifact:\/\/([^/?#\s"'\\<>)\]]+)(?:\?([^#\s"'\\<>)\],;]+))?/gi,
			)) {
				let id = match[1];
				if (!id) continue;
				// The internal URL parser percent-decodes rawHost before checking
				// the *whole* numeric ID. A valid artifact://%30 is local artifact 0
				// and must not evade copy-before-fork validation.
				try {
					id = decodeURIComponent(id);
				} catch {
					// Keep malformed escapes unchanged, as parseInternalUrl does.
				}
				if (!/^\d+$/.test(id)) continue;
				const query = match[2];
				if (query !== undefined) {
					const sessions = new URLSearchParams(query).getAll("session");
					if (
						sessions.length === 1 &&
						/^[A-Za-z0-9_.:-]{1,128}$/.test(sessions[0]!) &&
						sessions[0] !== parentSessionId
					)
						continue;
				}
				referencedIds.add(id);
			}
		}
		return referencedIds;
	}

	/**
	 * Keep the original session's locally referenced artifact bytes available
	 * before a fork publishes a new session. Both current-session forks and
	 * imported historical forks must use the same identity and copy contract.
	 */
	static async #copyForkArtifactEvidence(
		oldSessionFile: string,
		nextSessionFile: string,
		retainedEntries: readonly FileEntry[],
		parentSessionId: string | undefined,
	): Promise<void> {
		const oldArtifactDir = artifactsDirectoryFor(oldSessionFile);
		const nextArtifactDir = artifactsDirectoryFor(nextSessionFile);
		if (!oldArtifactDir || !nextArtifactDir) throw new Error("Cannot fork session: artifact directory unavailable");
		// Refuse a pinned destination inside the original evidence tree before
		// reserving a sidecar. Otherwise mkdir mutates the source, and copying a
		// directory into its own descendant can recurse or fail after the mutation.
		const destinationInsideSource = (source: string, target: string): boolean => {
			const relative = path.relative(source, target);
			return (
				relative === "" ||
				(relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
			);
		};
		if (destinationInsideSource(path.resolve(oldArtifactDir), path.resolve(nextArtifactDir))) {
			throw new Error("Cannot fork session: destination inside source artifact tree");
		}
		// A pinned forkFrom() destination may be reached through a directory
		// symlink/junction *outside* the source tree. Lexical containment alone
		// misses the physical alias; reserving the child sidecar then modifies
		// the source evidence before recursive copy even starts.
		// Only existing directories can be realpathed. When the source has no
		// sidecar, there is no source tree to copy; when the destination parent
		// is absent, mkdir below will refuse without creating descendants.
		let physicalSource: string | undefined;
		try {
			physicalSource = await fs.promises.realpath(oldArtifactDir);
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}
		if (physicalSource) {
			let physicalTargetParent: string | undefined;
			try {
				physicalTargetParent = await fs.promises.realpath(path.dirname(nextArtifactDir));
			} catch (error) {
				if (!isEnoent(error)) throw error;
			}
			if (
				physicalTargetParent &&
				destinationInsideSource(physicalSource, path.join(physicalTargetParent, path.basename(nextArtifactDir)))
			) {
				throw new Error("Cannot fork session: destination inside source artifact tree");
			}
		}

		// A pinned forkFrom() target may name another persisted session, and a
		// missing source artifact directory must not allow its pre-existing
		// destination sidecar to become this fork's unrelated recovery evidence.
		// Refuse both occupied paths before any copy or JSONL publication. This
		// preflight protects known existing targets; it is not a cross-process
		// exclusive reservation of a newly created destination path.
		for (const destination of [nextSessionFile, nextArtifactDir]) {
			try {
				await fs.promises.lstat(destination);
			} catch (error) {
				if (isEnoent(error)) continue;
				throw error;
			}
			throw new Error("Cannot fork session: destination transcript or artifact directory already exists");
		}

		// Preserve the original referenced bytes before mutating the active
		// session identity, entries or file. A best-effort post-switch copy can
		// otherwise leave inherited artifact://0 pointing at unrelated new output.
		const referencedIds = SessionManager.#localArtifactReferences(retainedEntries, parentSessionId);
		let sourceNames: string[] | undefined;
		try {
			const stat = await fs.promises.lstat(oldArtifactDir);
			if (!stat.isDirectory()) throw new Error("Cannot fork session: source artifact path is not a directory");
			sourceNames = await fs.promises.readdir(oldArtifactDir);
		} catch (error) {
			if (!isEnoent(error)) throw error;
			// An absent directory is normal only if there is nothing to recover.
			if (referencedIds.size > 0) throw new Error("Cannot fork session: referenced artifacts unavailable");
		}
		// The initial lstat checks are not an exclusive reservation: two
		// forkFrom callers naming one empty target can otherwise publish over
		// each other. Reserve its sidecar atomically before copying *or* publishing
		// a JSONL, including when the source has no artifact directory.
		// Keep the sidecar private; a failed later publication leaves the
		// reservation/evidence in place for explicit owner recovery, not deletion.
		const destinationParentPath = path.dirname(nextArtifactDir);
		const destinationParentRealPath = await fs.promises.realpath(destinationParentPath);
		const destinationParentStat = await fs.promises.lstat(destinationParentRealPath);
		if (!destinationParentStat.isDirectory()) {
			throw new Error("Cannot fork session: destination session directory is not regular");
		}
		const verifyDestinationParent = async (): Promise<void> => {
			const currentRealPath = await fs.promises.realpath(destinationParentPath);
			const current = await fs.promises.lstat(currentRealPath);
			if (
				currentRealPath !== destinationParentRealPath ||
				!current.isDirectory() ||
				current.dev !== destinationParentStat.dev ||
				current.ino !== destinationParentStat.ino
			) {
				throw new Error("Cannot fork session: destination session directory changed");
			}
		};
		const reserveDestination = async (): Promise<void> => {
			try {
				await fs.promises.mkdir(nextArtifactDir, { mode: 0o700 });
			} catch (error) {
				if (error instanceof Error && "code" in error && error.code === "EEXIST") {
					throw new Error("Cannot fork session: destination transcript or artifact directory already exists");
				}
				throw error;
			}
			// A non-cooperating writer may have created the JSONL since preflight;
			// never overwrite it even after winning the sidecar reservation.
			try {
				await fs.promises.lstat(nextSessionFile);
			} catch (error) {
				if (isEnoent(error)) return;
				throw error;
			}
			throw new Error("Cannot fork session: destination transcript or artifact directory already exists");
		};
		if (!sourceNames) {
			await reserveDestination();
			await verifyDestinationParent();
			return;
		}
		if (sourceNames) {
			// The full artifact tree is copied, not just files linked by retained
			// messages. Refuse even an unrelated symlink (including a nested one):
			// the ordinary artifact reader can otherwise follow the inherited link
			// to bytes outside this session's evidence directory.
			const assertSafeEntry = async (filename: string): Promise<fs.Stats> => {
				const stat = await fs.promises.lstat(filename);
				if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink > 1) || (!stat.isFile() && !stat.isDirectory())) {
					throw new Error("Cannot fork session: unsafe artifact entry");
				}
				return stat;
			};
			const assertRegularTree = async (directory: string) => {
				const pending = [directory];
				const entries: string[] = [];
				// Pin the directory and file identities seen by each inventory
				// before later pathname-based digest operations.
				const directories = new Map<string, fs.Stats>();
				const files = new Map<string, fs.Stats>();
				while (pending.length > 0) {
					const current = pending.pop()!;
					const currentStat = await assertSafeEntry(current);
					if (!currentStat.isDirectory()) {
						throw new Error("Cannot fork session: unsafe artifact tree");
					}
					directories.set(path.relative(directory, current), currentStat);
					for (const name of await fs.promises.readdir(current)) {
						const child = path.join(current, name);
						const childStat = await assertSafeEntry(child);
						const isDirectory = childStat.isDirectory();
						const relative = path.relative(directory, child);
						entries.push(`${isDirectory ? "dir" : "file"}:${relative}`);
						if (isDirectory) pending.push(child);
						else files.set(relative, childStat);
					}
				}
				return { entries: entries.sort(), directories, files };
			};
			// Check before copying to avoid publishing even a temporary linked
			// destination on a known-bad input. The copy filter and destination
			// check also reject links introduced during the copy itself.
			const sourceTree = await assertRegularTree(oldArtifactDir);
			const referencedNames = new Set<string>();
			for (const id of referencedIds) {
				const matches = sourceNames.filter(name => name.startsWith(`${id}.`) && name.endsWith(".log"));
				if (matches.length !== 1) throw new Error("Cannot fork session: referenced artifact missing or ambiguous");
				const original = await fs.promises.lstat(path.join(oldArtifactDir, matches[0]!));
				if (!original.isFile()) throw new Error("Cannot fork session: referenced artifact is not a regular file");
				referencedNames.add(matches[0]!);
			}
			// A failed copy leaves the old session and its original evidence usable.
			// Never overwrite a newly created destination with another fork's data.
			await reserveDestination();
			await verifyDestinationParent();
			for (const name of sourceNames) {
				await fs.promises.cp(path.join(oldArtifactDir, name), path.join(nextArtifactDir, name), {
					recursive: true,
					force: false,
					errorOnExist: true,
					filter: async source => {
						await assertSafeEntry(source);
						return true;
					},
				});
			}
			const copiedTree = await assertRegularTree(nextArtifactDir);
			if (
				sourceTree.entries.length !== copiedTree.entries.length ||
				sourceTree.entries.some((entry, index) => entry !== copiedTree.entries[index])
			) {
				throw new Error("Cannot fork session: artifact copy incomplete");
			}
			// A full-tree fork must preserve all regular evidence bytes, including
			// unreferenced nested output. Stream each comparison to bound memory;
			// a type/size-only check cannot detect equal-length corruption.
			// A pathname checked by lstat can be replaced before createReadStream()
			// opens it. Hash through one pinned descriptor, refusing a symlink,
			// special file, hard link or substituted inode before reading bytes.
			const sha256File = async (
				filename: string,
				expected: fs.Stats,
				root: string,
				directories: Map<string, fs.Stats>,
			): Promise<string> => {
				const changed = () => new Error("Cannot fork session: artifact changed during digest read");
				const verifyAncestors = async () => {
					const parent = path.relative(root, path.dirname(filename));
					if (parent === ".." || parent.startsWith(`..${path.sep}`) || path.isAbsolute(parent)) {
						throw changed();
					}
					let current = root;
					let relative = "";
					for (const component of ["", ...parent.split(path.sep).filter(Boolean)]) {
						if (component) {
							current = path.join(current, component);
							relative = relative ? path.join(relative, component) : component;
						}
						const expectedDirectory = directories.get(relative);
						if (!expectedDirectory) throw changed();
						const actualDirectory = await fs.promises.lstat(current);
						if (
							!actualDirectory.isDirectory() ||
							actualDirectory.dev !== expectedDirectory.dev ||
							actualDirectory.ino !== expectedDirectory.ino
						)
							throw changed();
					}
				};
				const matches = (actual: fs.Stats): boolean =>
					actual.isFile() &&
					actual.nlink === 1 &&
					actual.dev === expected.dev &&
					actual.ino === expected.ino &&
					actual.size === expected.size;
				await verifyAncestors();
				const before = await fs.promises.lstat(filename);
				if (!matches(before)) throw changed();
				// NOFOLLOW prevents POSIX symlink substitution; NONBLOCK avoids
				// hanging on a replaced FIFO where these flags are supported.
				// Windows does not accept these open flags: retain its supported
				// read-only open and refuse a descriptor/path identity mismatch.
				// This does not prove safety against all Windows reparse races.
				const flags =
					fs.constants.O_RDONLY |
					(process.platform === "win32" ? 0 : (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
				const file = await fs.promises.open(filename, flags);
				try {
					// O_NOFOLLOW covers only the leaf; refuse a changed parent
					// before reading bytes through an already opened descriptor.
					await verifyAncestors();
					const opened = await file.stat();
					const afterOpen = await fs.promises.lstat(filename);
					if (!matches(opened) || !matches(afterOpen)) throw changed();
					const digest = createHash("sha256");
					const buffer = Buffer.alloc(64 * 1024);
					let position = 0;
					while (position < opened.size) {
						const { bytesRead } = await file.read(
							buffer,
							0,
							Math.min(buffer.length, opened.size - position),
							position,
						);
						if (bytesRead === 0) throw changed();
						digest.update(buffer.subarray(0, bytesRead));
						position += bytesRead;
					}
					await verifyAncestors();
					const afterRead = await file.stat();
					const pathAfterRead = await fs.promises.lstat(filename);
					if (
						!matches(afterRead) ||
						!matches(pathAfterRead) ||
						afterRead.mtimeMs !== opened.mtimeMs ||
						afterRead.ctimeMs !== opened.ctimeMs ||
						pathAfterRead.mtimeMs !== before.mtimeMs ||
						pathAfterRead.ctimeMs !== before.ctimeMs
					)
						throw changed();
					await verifyAncestors();
					return digest.digest("hex");
				} finally {
					await file.close();
				}
			};
			for (const entry of sourceTree.entries) {
				if (!entry.startsWith("file:")) continue;
				const filename = entry.slice("file:".length);
				const referenced = referencedNames.has(filename);
				const originalPath = path.join(oldArtifactDir, filename);
				const copiedPath = path.join(nextArtifactDir, filename);
				const original = sourceTree.files.get(filename);
				const copied = copiedTree.files.get(filename);
				if (
					!original ||
					!copied ||
					!original.isFile() ||
					!copied.isFile() ||
					original.nlink > 1 ||
					copied.nlink > 1 ||
					original.size !== copied.size
				) {
					throw new Error(
						referenced
							? "Cannot fork session: referenced artifact copy incomplete"
							: "Cannot fork session: artifact copy incomplete",
					);
				}
				const [originalHash, copiedHash] = await Promise.all([
					sha256File(originalPath, original, oldArtifactDir, sourceTree.directories),
					sha256File(copiedPath, copied, nextArtifactDir, copiedTree.directories),
				]);
				if (originalHash !== copiedHash) {
					throw new Error(
						referenced
							? "Cannot fork session: referenced artifact bytes differ from source"
							: "Cannot fork session: unreferenced artifact bytes differ from source",
					);
				}
			}
			// Re-inventory the source after copying. Directory inode checks alone
			// miss a regular file added or removed inside an existing directory.
			const finalSourceTree = await assertRegularTree(oldArtifactDir);
			const sourceTreeChanged =
				sourceTree.entries.length !== finalSourceTree.entries.length ||
				sourceTree.entries.some((entry, index) => entry !== finalSourceTree.entries[index]) ||
				[...sourceTree.directories].some(([relative, expected]) => {
					const actual = finalSourceTree.directories.get(relative);
					return (
						!actual ||
						actual.dev !== expected.dev ||
						actual.ino !== expected.ino ||
						actual.mode !== expected.mode ||
						actual.uid !== expected.uid ||
						actual.gid !== expected.gid ||
						actual.mtimeMs !== expected.mtimeMs ||
						actual.ctimeMs !== expected.ctimeMs
					);
				}) ||
				[...sourceTree.files].some(([relative, expected]) => {
					const actual = finalSourceTree.files.get(relative);
					return (
						!actual ||
						actual.dev !== expected.dev ||
						actual.ino !== expected.ino ||
						actual.nlink !== expected.nlink ||
						actual.size !== expected.size ||
						actual.mode !== expected.mode ||
						actual.uid !== expected.uid ||
						actual.gid !== expected.gid ||
						actual.mtimeMs !== expected.mtimeMs ||
						actual.ctimeMs !== expected.ctimeMs
					);
				});
			if (sourceTreeChanged) throw new Error("Cannot fork session: artifact source changed during copy");
			// This narrows the copy window; it is not an interprocess lock. A peer
			// can still mutate the source after this final inventory.
			// Recheck empty destination directories too: they have no file hash operation.
			for (const [relative, expected] of copiedTree.directories) {
				const actual = await fs.promises.lstat(path.join(nextArtifactDir, relative));
				if (!actual.isDirectory() || actual.dev !== expected.dev || actual.ino !== expected.ino)
					throw new Error("Cannot fork session: artifact directory changed during verification");
			}
			await verifyDestinationParent();

			// A child JSONL can become durable before the artifact bytes it names.
			// Flush every copied file first, then directory entries from the leaves
			// upward, and finally the session directory containing the sidecar root.
			const copiedDirectoryMatches = (actual: fs.Stats, expected: fs.Stats): boolean =>
				actual.isDirectory() &&
				actual.dev === expected.dev &&
				actual.ino === expected.ino &&
				actual.mode === expected.mode &&
				actual.uid === expected.uid &&
				actual.gid === expected.gid &&
				actual.mtimeMs === expected.mtimeMs &&
				actual.ctimeMs === expected.ctimeMs;
			const verifyCopiedDirectoryPath = async (relative: string): Promise<void> => {
				let current = nextArtifactDir;
				let currentRelative = "";
				const components = relative ? relative.split(path.sep) : [];
				for (const component of ["", ...components]) {
					if (component) {
						current = path.join(current, component);
						currentRelative = currentRelative ? path.join(currentRelative, component) : component;
					}
					const expected = copiedTree.directories.get(currentRelative);
					const actual = await fs.promises.lstat(current);
					if (!expected || !copiedDirectoryMatches(actual, expected)) {
						throw new Error("Cannot fork session: copied artifact directory changed before durability flush");
					}
				}
			};
			const copiedFileMatches = (actual: fs.Stats, expected: fs.Stats): boolean =>
				actual.isFile() &&
				actual.nlink === 1 &&
				actual.dev === expected.dev &&
				actual.ino === expected.ino &&
				actual.size === expected.size;
			const flushCopiedFile = async (relative: string, expected: fs.Stats): Promise<void> => {
				const filename = path.join(nextArtifactDir, relative);
				const parentRelative = path.dirname(relative) === "." ? "" : path.dirname(relative);
				const changed = () => new Error("Cannot fork session: copied artifact changed before durability flush");
				await verifyCopiedDirectoryPath(parentRelative);
				const before = await fs.promises.lstat(filename);
				if (
					!copiedFileMatches(before, expected) ||
					before.mtimeMs !== expected.mtimeMs ||
					before.ctimeMs !== expected.ctimeMs
				)
					throw changed();
				// Windows FlushFileBuffers requires GENERIC_WRITE. Use a write-only
				// handle there; POSIX fsync permits the read-only handle used below.
				// A read-only copied artifact therefore fails closed on Windows.
				const flags =
					process.platform === "win32"
						? fs.constants.O_WRONLY
						: fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
				const file = await fs.promises.open(filename, flags);
				try {
					await verifyCopiedDirectoryPath(parentRelative);
					const opened = await file.stat();
					const pathAfterOpen = await fs.promises.lstat(filename);
					if (
						!copiedFileMatches(opened, expected) ||
						!copiedFileMatches(pathAfterOpen, expected) ||
						opened.mtimeMs !== expected.mtimeMs ||
						opened.ctimeMs !== expected.ctimeMs ||
						pathAfterOpen.mtimeMs !== expected.mtimeMs ||
						pathAfterOpen.ctimeMs !== expected.ctimeMs
					)
						throw changed();
					await file.sync();
					await verifyCopiedDirectoryPath(parentRelative);
					const afterSync = await file.stat();
					const pathAfterSync = await fs.promises.lstat(filename);
					if (
						!copiedFileMatches(afterSync, expected) ||
						!copiedFileMatches(pathAfterSync, expected) ||
						afterSync.mtimeMs !== expected.mtimeMs ||
						afterSync.ctimeMs !== expected.ctimeMs ||
						pathAfterSync.mtimeMs !== expected.mtimeMs ||
						pathAfterSync.ctimeMs !== expected.ctimeMs
					)
						throw changed();
				} finally {
					await file.close();
				}
			};
			for (const [relative, expected] of [...copiedTree.files.entries()].sort(([left], [right]) =>
				left.localeCompare(right),
			)) {
				await flushCopiedFile(relative, expected);
			}

			if (process.platform !== "win32") {
				const flushDirectory = async (
					filename: string,
					expected: fs.Stats,
					verifyPath: () => Promise<void>,
					compareMetadata: boolean,
				): Promise<void> => {
					const matches = (actual: fs.Stats): boolean =>
						actual.isDirectory() &&
						actual.dev === expected.dev &&
						actual.ino === expected.ino &&
						(!compareMetadata ||
							(actual.mode === expected.mode &&
								actual.uid === expected.uid &&
								actual.gid === expected.gid &&
								actual.mtimeMs === expected.mtimeMs &&
								actual.ctimeMs === expected.ctimeMs));
					const changed = () =>
						new Error("Cannot fork session: artifact directory changed before durability flush");
					const before = await fs.promises.lstat(filename);
					if (!matches(before)) throw changed();
					const flags =
						fs.constants.O_RDONLY |
						(fs.constants.O_DIRECTORY ?? 0) |
						(fs.constants.O_NOFOLLOW ?? 0) |
						(fs.constants.O_NONBLOCK ?? 0);
					const directory = await fs.promises.open(filename, flags);
					try {
						await verifyPath();
						const opened = await directory.stat();
						const pathAfterOpen = await fs.promises.lstat(filename);
						if (!matches(opened) || !matches(pathAfterOpen)) throw changed();
						await directory.sync();
						await verifyPath();
						const afterSync = await directory.stat();
						const pathAfterSync = await fs.promises.lstat(filename);
						if (!matches(afterSync) || !matches(pathAfterSync)) throw changed();
					} finally {
						await directory.close();
					}
				};
				const directories = [...copiedTree.directories.entries()].sort(([left], [right]) => {
					const depth = (relative: string): number => (relative ? relative.split(path.sep).length : 0);
					return depth(right) - depth(left) || left.localeCompare(right);
				});
				for (const [relative, expected] of directories) {
					const filename = relative ? path.join(nextArtifactDir, relative) : nextArtifactDir;
					await flushDirectory(filename, expected, () => verifyCopiedDirectoryPath(relative), true);
				}
				await verifyDestinationParent();
				await flushDirectory(destinationParentRealPath, destinationParentStat, verifyDestinationParent, false);
				await verifyDestinationParent();
			}
			// Windows file contents are flushed above, but this portable Node path
			// does not claim directory-entry durability on Windows.
			await verifyDestinationParent();
		}
	}

	/**
	 * Fork the current conversation into a new file with fresh lifecycle metadata.
	 * @returns the old and new session file paths, or undefined when not persisting.
	 */
	async fork(): Promise<{ oldSessionFile: string; newSessionFile: string } | undefined> {
		if (this.#isClosingOrClosed()) throw new Error("Cannot mutate a closed SessionManager");
		if (this.#integrityFault) throw this.#integrityFault;
		if (!this.#persist || !this.#sessionFile) return undefined;
		this.#releaseAllIdleTempMutationLeasesSync();

		const oldSessionFile = this.#sessionFile;
		// Agents may inherit the parent's ArtifactManager and numeric IDs while
		// persisting their JSONL beneath that parent's artifact tree. Copying the
		// JSONL-derived child sidecar would then bind inherited artifact://N to
		// unrelated same-ID bytes, even if every source/destination hash matches.
		// Fail before reserving any destination until shared-parent provenance has
		// an explicit, safely scoped copy contract. Never recurse into the parent.
		const sessionArtifactDir = artifactsDirectoryFor(oldSessionFile);
		const effectiveArtifactDir = this.getArtifactsDir();
		if (
			!sessionArtifactDir ||
			!effectiveArtifactDir ||
			path.resolve(effectiveArtifactDir) !== path.resolve(sessionArtifactDir)
		) {
			throw new Error("Cannot fork session: adopted artifact scope differs from session sidecar");
		}
		// A direct caller may retry fork without an AgentSession-level flush.
		// Repair its still-active original JSONL before leaving that file behind.
		if (this.#abortedForkLifecycleLinesByFile.has(oldSessionFile)) {
			await this.flush();
			if (this.#isClosingOrClosed()) throw new Error("Cannot mutate a closed SessionManager");
		}
		const parentSessionId = this.#sessionId;
		const timestamp = nowIso();
		const nextSessionId = mintSessionId();
		const nextSessionFile = path.join(
			this.#sessionDir,
			sessionFileName(`${fileSafeTimestamp(timestamp)}_${nextSessionId}`),
		);
		const retainedEntries = this.#entries.filter(entry => !isSessionIncarnationTelemetry(entry));
		await SessionManager.#copyForkArtifactEvidence(oldSessionFile, nextSessionFile, retainedEntries, parentSessionId);
		if (this.#isClosingOrClosed()) throw new Error("Cannot mutate a closed SessionManager");
		const previousLease = this.#writerLease;
		const nextLease =
			this.#writerLeaseEnabled && this.#usesFileSessionLease()
				? await acquireSessionLease(nextSessionFile)
				: undefined;
		if (this.#isClosingOrClosed()) {
			if (nextLease && !nextLease.isReleased) await nextLease.release();
			throw new Error("Cannot mutate a closed SessionManager");
		}

		const beforeSwitch = this.captureState();
		try {
			this.#endLifecycle("session_switched");
			await this.#drainAndCloseWriter();
			if (this.#isClosingOrClosed()) {
				if (nextLease && !nextLease.isReleased) await nextLease.release();
				throw new Error("Cannot mutate a closed SessionManager");
			}
			if (this.#integrityFault) throw this.#integrityFault;
			this.#assertPublishedJournalIntact(oldSessionFile);
		} catch (error) {
			if (nextLease && !nextLease.isReleased) await nextLease.release();
			if (this.#isClosingOrClosed()) throw error;
			if (error instanceof SessionJournalIntegrityError) {
				const copiedArtifactsDir = artifactsDirectoryFor(nextSessionFile);
				if (copiedArtifactsDir && path.resolve(copiedArtifactsDir) !== path.resolve(sessionArtifactDir)) {
					try {
						fs.rmSync(copiedArtifactsDir, { recursive: true, force: true });
					} catch {
						// Best-effort cleanup of uncommitted fork artifact copy.
					}
				}
				this.restoreState(beforeSwitch);
				throw error;
			}
			// A close error may occur after the end marker has reached the old file,
			// but before either identity or path changes. Ordinary AgentSession
			// identity guards cannot detect that abandoned lifecycle transition.
			const appended = this.#entries.at(-1);
			if (
				this.#entries.length > beforeSwitch.entries.length &&
				appended?.type === "session_lifecycle" &&
				appended.state === "ended" &&
				appended.reason === "session_switched"
			) {
				const aborted = this.#abortedForkLifecycleLinesByFile.get(oldSessionFile) ?? new Map<string, string>();
				aborted.set(appended.id, this.#lineFor(appended));
				this.#abortedForkLifecycleLinesByFile.set(oldSessionFile, aborted);
			}
			try {
				this.restoreState({ ...beforeSwitch, needsRewrite: true });
				// Close can fail after the old file accepted session_switched.
				// Repair that journal before exposing the failed fork to the caller:
				// a process restart without a later caller flush must not see a
				await this.flush();
			} catch (restoreError) {
				throw new AggregateError(
					[error, restoreError],
					"Fork failed and could not durably restore the active source",
				);
			}
			throw error;
		}
		const sourceEndEntry = this.#entries.at(-1);
		const sourceEndId =
			this.#entries.length > beforeSwitch.entries.length &&
			sourceEndEntry?.type === "session_lifecycle" &&
			sourceEndEntry.state === "ended" &&
			sourceEndEntry.reason === "session_switched"
				? sourceEndEntry.id
				: undefined;
		const sourceEndLine = sourceEndId && sourceEndEntry ? this.#lineFor(sourceEndEntry) : undefined;
		this.#entries = retainedEntries;
		this.#index.rebuild(this.#entries);
		this.#clearSubagentLaunchGrants();

		this.#setSessionId(nextSessionId);
		this.#sessionFile = nextSessionFile;
		this.#clearDiskError();
		this.#header = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: this.#sessionId,
			title: this.#header.title ?? this.#sessionName,
			titleSource: this.#header.titleSource ?? this.#titleSource,
			timestamp,
			cwd: this.#cwd,
			parentSession: parentSessionId,
			providerPromptCacheKey: this.#header.providerPromptCacheKey ?? parentSessionId,
		};
		this.#sessionName = this.#header.title;
		this.#titleSource = this.#header.titleSource;
		this.#titleUpdatedAt = timestamp;
		this.#hasTitleSlot = true;
		this.#fileIsCurrent = false;
		this.#rewriteRequired = false;
		this.#forceFileCreation = true;
		this.#draftOnlySessionCleanupArmed = false;
		this.#nextSequence = nextSessionSequence(this.#entries);
		this.#lifecycleStarted = false;
		this.#lifecycleEnded = false;
		this.#artifactManager = null;
		this.#artifactManagerSessionFile = null;
		// Same-sidecar adoption was scoped to the original session. Later
		// allocations must use the fork's newly copied artifact directory.
		this.#adoptedArtifactManager = null;

		// A new file, so another writer's tail on the old one is not ours to carry,
		// and the history we brought along is.
		this.#forgetForeignWriter();
		// Arm the existing publish-time breadcrumb hook. A failed new-file write
		// keeps the old recovery pointer, while a later successful retry promotes
		// the new one only after its JSONL is actually published.
		this.#breadcrumbFresh = true;
		this.#invalidateLeaseKeyCache();
		if (nextLease !== undefined) this.#setWriterLease(nextLease, undefined);
		try {
			this.#startLifecycle("created");
			await this.#rewriteAtomically();
		} catch (error) {
			if (this.#isClosingOrClosed()) {
				await this.#releaseWriterLease();
				if (nextLease && !nextLease.isReleased) await nextLease.release();
				if (previousLease && !previousLease.isReleased) await previousLease.release();
				throw error;
			}
			if (nextLease !== undefined) {
				this.#setWriterLease(previousLease, undefined);
				await nextLease.release();
			}
			// AgentSession restores the source snapshot after a publication error.
			// Its own flushed end marker must not return as a foreign writer tail.
			if (sourceEndId && sourceEndLine) {
				const aborted = this.#abortedForkLifecycleLinesByFile.get(oldSessionFile) ?? new Map<string, string>();
				aborted.set(sourceEndId, sourceEndLine);
				this.#abortedForkLifecycleLinesByFile.set(oldSessionFile, aborted);
			}
			throw error;
		}
		if (this.#isClosingOrClosed()) {
			await this.#releaseWriterLease();
			if (nextLease && !nextLease.isReleased) await nextLease.release();
			if (previousLease && !previousLease.isReleased) await previousLease.release();
			throw new Error("Cannot mutate a closed SessionManager");
		}
		if (previousLease && previousLease !== this.#writerLease) await previousLease.release();
		return { oldSessionFile, newSessionFile: this.#sessionFile };
	}

	/**
	 * Move the session to a new working directory: relocate the session file and
	 * artifacts on disk, update internal references, and rewrite the header cwd.
	 */
	async moveTo(newCwd: string, targetSessionDir?: string): Promise<void> {
		if (this.#isClosingOrClosed()) throw new Error("Cannot mutate a closed SessionManager");
		this.#releaseAllIdleTempMutationLeasesSync();
		// Same single-authority rule as setCwd: a relative target resolves against
		// the session cwd, not `process.cwd()`. (targetSessionDir is a storage path,
		// independent of the session cwd, so it keeps the plain process-relative
		// resolve.)
		const resolvedCwd = resolveSessionCwd(newCwd, this.#cwd);
		const resolvedTargetDir = targetSessionDir ? path.resolve(targetSessionDir) : undefined;
		if (resolvedCwd === this.#cwd && (!resolvedTargetDir || resolvedTargetDir === path.resolve(this.#sessionDir))) {
			return;
		}

		// Where the session's files live after the move, in three cases.
		//
		// An explicit `targetSessionDir` always wins.
		//
		// Otherwise a PINNED directory stays put. The caller passed an explicit
		// `sessionDir` saying where this session's files go, and changing directory
		// does not revoke that. This case used to fall through to
		// `computeDefaultSessionDir(resolvedCwd, storage)` and redirect to the
		// GLOBAL sessions root, so a caller that had deliberately pinned session
		// storage silently had its data land somewhere else, with nothing logged.
		//
		// Everything else is derived storage, and follows the cwd. A MANAGED dir
		// (basename is the encoded cwd, so it sits inside a sessions root) is
		// re-derived under the SAME root, which keeps a session beside its siblings
		// and is what the `--resume` re-root flow depends on. A session opened from
		// an arbitrary file path re-roots into the default dir for the new cwd,
		// which is what makes `--resume` able to adopt a session whose project
		// directory was moved or renamed.
		const managedRoot = resolveManagedSessionRoot(this.#sessionDir, this.#cwd);
		const nextSessionDir =
			resolvedTargetDir ??
			(this.#sessionDirPinned
				? this.#sessionDir
				: managedRoot
					? computeDefaultSessionDir(resolvedCwd, this.#storage, managedRoot)
					: computeDefaultSessionDir(resolvedCwd, this.#storage));

		if (this.#integrityFault) throw this.#integrityFault;
		if (this.#persist && this.#sessionFile && this.#storage instanceof FileSessionStorage) {
			const nextFile = path.join(nextSessionDir, path.basename(this.#sessionFile));
			const sourceDir = sessionFileStem(this.#sessionFile);
			const relocating = nextFile !== this.#sessionFile;
			if (relocating && this.#exclusiveOwner) throw new Error("Cannot move an active native transcript.");
			if (relocating && sourceDir !== this.#sessionFile) {
				await fs.promises.mkdir(path.dirname(sourceDir), { recursive: true });
				const source = await canonicalArtifactDirectory(sourceDir);
				// The gate is outside the tree being moved. Hold it across the scan,
				// rename and header rewrite, including storage rollback on rewrite failure.
				return withFileLock(
					nativeRelocationGate(source),
					async () => {
						await assertNoNativeOwners(source);
						await fs.promises.mkdir(nextSessionDir, { recursive: true });
						const target = await canonicalArtifactDirectory(sessionFileStem(nextFile));
						if (target === source) return this.#moveTo(resolvedCwd, nextSessionDir);
						// Fail fast rather than deadlock with a competing move in the opposite direction.
						return withFileLock(
							nativeRelocationGate(target),
							async () => {
								await assertNoNativeOwners(target);
								await this.#moveTo(resolvedCwd, nextSessionDir);
							},
							NATIVE_MOVE_TARGET_GATE_OPTIONS,
						);
					},
					NATIVE_MOVE_SOURCE_GATE_OPTIONS,
				);
			}
		}
		return this.#moveTo(resolvedCwd, nextSessionDir);
	}

	async #moveTo(resolvedCwd: string, nextSessionDir: string): Promise<void> {
		if (this.#persist && this.#sessionFile && this.#usesFileSessionLease() && !this.#writerLeaseEnabled) {
			const oldPath = this.#sessionFile;
			const newPath = path.join(nextSessionDir, path.basename(oldPath));
			await this.#withMutationLease(oldPath, async () => {
				if (oldPath !== newPath) {
					await this.#withMutationLease(newPath, () => this.#moveToInner(resolvedCwd, nextSessionDir));
				} else {
					await this.#moveToInner(resolvedCwd, nextSessionDir);
				}
			});
			return;
		}
		await this.#moveToInner(resolvedCwd, nextSessionDir);
	}

	async #moveToInner(resolvedCwd: string, nextSessionDir: string): Promise<void> {
		let sessionFileExisted = false;
		const previousCwd = this.#cwd;
		const previousSessionDir = this.#sessionDir;
		const previousSessionFile = this.#sessionFile;
		const previousHeaderCwd = this.#header.cwd;
		const previousArtifactManager = this.#artifactManager;
		const previousArtifactManagerSessionFile = this.#artifactManagerSessionFile;
		const previousForceFileCreation = this.#forceFileCreation;
		const previousFileIsCurrent = this.#fileIsCurrent;
		const previousRewriteRequired = this.#rewriteRequired;
		const previousExpectedDiskSize = this.#expectedDiskSize;
		const previousUnverifiedPublishedFloor = this.#unverifiedPublishedFloor;
		const previousDiskFailure = this.#diskFailure;
		const previousDiskFailureLogged = this.#diskFailureLogged;
		const previousIntegrityFault = this.#integrityFault;
		const previousIntegrityFaultLogged = this.#integrityFaultLogged;
		const previousLease = this.#writerLease;
		let sourceLease: SessionLeaseHandle | undefined;
		let relocatedLease: SessionLeaseHandle | undefined;
		let oldSessionFile: string | undefined;
		let newSessionFile: string | undefined;
		let storageMoved = false;

		try {
			if (this.#integrityFault) throw this.#integrityFault;
			if (this.#persist && this.#sessionFile) {
				await this.#drainAndCloseWriter();
				if (this.#isClosingOrClosed()) throw new Error("Cannot mutate a closed SessionManager");
				this.#assertPublishedJournalIntact(this.#sessionFile);
				this.#storage.ensureDirSync(nextSessionDir);
				this.#clearDiskError();

				oldSessionFile = this.#sessionFile;
				newSessionFile = path.join(nextSessionDir, path.basename(oldSessionFile));
				if (this.#usesFileSessionLease() && this.#writerLeaseEnabled) {
					this.#invalidateLeaseKeyCache();
					sourceLease = await this.#acquireLeaseForFile(oldSessionFile);
					if (this.#isClosingOrClosed()) throw new Error("Cannot mutate a closed SessionManager");
					if (oldSessionFile !== newSessionFile) {
						const targetKey = await resolveSessionLeaseKey(newSessionFile);
						if (this.#isClosingOrClosed()) throw new Error("Cannot mutate a closed SessionManager");
						if (targetKey === undefined || targetKey !== sourceLease?.key) {
							relocatedLease = await acquireSessionLease(newSessionFile);
							if (this.#isClosingOrClosed()) throw new Error("Cannot mutate a closed SessionManager");
						}
					}
				}
				sessionFileExisted = this.#storage.existsStateSync(oldSessionFile) !== "absent";
				if (oldSessionFile !== newSessionFile) {
					await this.#storage.moveSessionWithArtifacts(oldSessionFile, newSessionFile);
					storageMoved = true;
				}
				if (this.#isClosingOrClosed()) throw new Error("Cannot mutate a closed SessionManager");
				const targetLease = relocatedLease ?? sourceLease;
				this.#sessionFile = newSessionFile;
				if (
					this.#unverifiedPublishedFloor !== null &&
					oldSessionFile !== newSessionFile &&
					this.#unverifiedPublishedFloor.path === path.resolve(oldSessionFile)
				) {
					this.#unverifiedPublishedFloor = {
						...this.#unverifiedPublishedFloor,
						path: path.resolve(newSessionFile),
					};
				}
				this.#invalidateLeaseKeyCache();
				if (targetLease !== undefined) {
					this.#setWriterLease(targetLease, sessionFileExisted ? newSessionFile : undefined);
				}
				this.#artifactManager = null;
				this.#artifactManagerSessionFile = null;
			}

			this.#cwd = resolvedCwd;
			this.#sessionDir = nextSessionDir;
			this.#header.cwd = resolvedCwd;

			// The relocation is not committed until the header naming the new cwd
			// has been published. If that final rewrite fails, the catch below
			// restores both backend paths and every in-memory authority.
			const hasAssistant = this.#historyContainsAssistantMessage();
			if (this.#persist && this.#sessionFile && (sessionFileExisted || hasAssistant)) {
				this.#forceFileCreation = true;
				// Only the header changed, so a rewrite keeps every entry line already on disk.
				await this.#rewriteAtomically(this.#entries.length);
			}
			if (this.#isClosingOrClosed()) {
				await this.#releaseWriterLease();
				if (relocatedLease && !relocatedLease.isReleased) await relocatedLease.release();
				if (sourceLease && !sourceLease.isReleased) await sourceLease.release();
				if (previousLease && !previousLease.isReleased) await previousLease.release();
				throw new Error("Cannot mutate a closed SessionManager");
			}
			const committedLease = this.#writerLease;
			if (sourceLease && sourceLease !== committedLease) {
				await sourceLease.release();
			}
			if (previousLease && previousLease !== committedLease && previousLease !== sourceLease) {
				await previousLease.release();
			}
		} catch (error) {
			let rollbackError: Error | undefined;
			if (storageMoved && oldSessionFile && newSessionFile) {
				try {
					await this.#storage.moveSessionWithArtifacts(newSessionFile, oldSessionFile);
				} catch (failure) {
					rollbackError = toError(failure);
				}
			}
			this.#invalidateLeaseKeyCache();
			if (this.#isClosingOrClosed()) {
				await this.#releaseWriterLease().catch(() => undefined);
				if (relocatedLease && !relocatedLease.isReleased) {
					await relocatedLease.release().catch(() => undefined);
				}
				if (sourceLease && !sourceLease.isReleased) {
					await sourceLease.release().catch(() => undefined);
				}
				if (previousLease && !previousLease.isReleased) {
					await previousLease.release().catch(() => undefined);
				}
			} else {
				this.#setWriterLease(previousLease, undefined);
				if (relocatedLease && relocatedLease !== previousLease && relocatedLease !== sourceLease) {
					await relocatedLease.release().catch(() => undefined);
				}
				if (sourceLease && sourceLease !== previousLease) {
					await sourceLease.release().catch(() => undefined);
				}
			}

			this.#cwd = previousCwd;
			this.#sessionDir = previousSessionDir;
			this.#sessionFile = previousSessionFile;
			this.#header.cwd = previousHeaderCwd;
			this.#artifactManager = previousArtifactManager;
			this.#artifactManagerSessionFile = previousArtifactManagerSessionFile;
			this.#forceFileCreation = previousForceFileCreation;
			this.#fileIsCurrent = previousFileIsCurrent;
			this.#rewriteRequired = previousRewriteRequired;
			this.#expectedDiskSize = previousExpectedDiskSize;
			this.#unverifiedPublishedFloor = previousUnverifiedPublishedFloor;
			if (!this.#integrityFault) {
				this.#diskFailure = previousDiskFailure;
				this.#diskFailureLogged = previousDiskFailureLogged;
				this.#integrityFault = previousIntegrityFault;
				this.#integrityFaultLogged = previousIntegrityFaultLogged;
			}
			this.#diskTail = Promise.resolve();

			if (rollbackError) {
				throw new AggregateError([toError(error), rollbackError], "Session move and rollback failed");
			}
			throw error;
		}

		if (this.#sessionFile) this.#rememberBreadcrumb(resolvedCwd, this.#sessionFile);
	}

	/**
	 * Force the session onto disk even with no assistant message yet (ACP
	 * session/new must create a discoverable file immediately).
	 */
	async ensureOnDisk(): Promise<void> {
		if (this.#isClosingOrClosed()) throw new Error("Cannot mutate a closed SessionManager");
		if (this.#integrityFault) throw this.#integrityFault;
		if (!this.#persist || !this.#sessionFile) return;
		const targetFile = this.#sessionFile;
		if (this.#writerLeaseEnabled && this.#usesFileSessionLease()) {
			await this.#ensurePersistentWriterLease(targetFile);
			if (this.#isClosingOrClosed()) throw new Error("Cannot mutate a closed SessionManager");
			if (this.#sessionFile && this.#sessionFile !== targetFile) {
				await this.#ensurePersistentWriterLease(this.#sessionFile);
				if (this.#isClosingOrClosed()) throw new Error("Cannot mutate a closed SessionManager");
			}
		}
		this.#forceFileCreation = true;
		this.#retryPersistenceAfterFailure();
		if (this.#fileIsCurrent && !this.#rewriteRequired) return;
		await this.#rewriteAtomically("if-needed");
	}

	/** Flush pending writes. Call before switching sessions or on shutdown. */
	async flush(): Promise<void> {
		if (!this.#persist || !this.#sessionFile) return;
		if (this.#closed) {
			await this.#releaseAllIdleTempMutationLeases();
			if (this.#diskFailure) throw this.#diskFailure;
			return;
		}
		try {
			const repairingFailedFork = this.#abortedForkLifecycleLinesByFile.has(this.#sessionFile);
			if (this.#integrityFault && !repairingFailedFork) throw this.#integrityFault;
			// A flush is a request to make the file match memory, so a latched fault takes
			// its attempt here instead of being rethrown at a caller who asked for the
			// opposite of a refusal.
			const pendingMigration = hasPendingToolResultMigrations(this.#entries);
			if (pendingMigration) {
				const artifacts = this.#artifactManagerForSession();
				if (!artifacts) throw new Error("Cannot migrate tool results without session artifact storage");
				await migrateToCurrentVersion([this.#header, ...this.#entries], {
					saveArtifact: (content, toolType) => artifacts.save(content, toolType),
				});
				this.#rewriteRequired = true;
			}
			const retry = this.#retryPersistenceAfterFailure();
			const dirty = this.#rewriteRequired && (!this.#deferredLegacyRewrite || !this.#fileIsCurrent);
			// The active publish already owns entries that arrived under its append fence.
			// Queue the flush behind it instead of asking for another full publish per child report.
			const appendFence = this.#hasAppendFence() && (this.#atomicRewriteDirty || this.#atomicRewritePassDirty);
			if (retry || pendingMigration || (dirty && !appendFence)) {
				await this.#rewriteAtomically();
				this.#deferredLegacyRewrite = false;
			}
			await this.#scheduleDiskWork(async () => {
				if (this.#writer?.isOpen()) {
					await this.#writer.flush();
					this.#syncPublishedProofFromWriter(this.#writer);
				}
			});
			// Drain any fire-and-forget backing writes (e.g. `writeTextSync` queued
			// on IndexedSessionStorage during `flushSync`) so callers relying on
			// flush() see the write durably visible to readers.
			await this.#storage.drain();
		} finally {
			if (this.#tempMutationLeases.size > 0) {
				await this.#releaseAllIdleTempMutationLeases();
			}
		}
		if (this.#diskFailure) throw this.#diskFailure;
	}

	/** Flush session writes and fsync the current journal before acknowledging durable receipts. */
	async sync(): Promise<void> {
		if (this.#closed) throw new Error("Cannot sync a closed SessionManager");
		if (!this.#persist || !this.#sessionFile) throw new Error("Cannot make a non-persistent session durable");
		await this.flush();
		await this.#scheduleDiskWork(async () => {
			const writer = this.#appendWriter();
			await writer.sync();
			this.#syncPublishedProofFromWriter(writer);
		});
		await this.#storage.drain();
		if (this.#diskFailure) throw this.#diskFailure;
	}

	/**
	 * Synchronously makes the current append-only session durable. Avoid rewriting
	 * an already-current file: large restored sessions can contain GiB of compacted
	 * history, and Ctrl+C must not rebuild the whole JSONL string just to flush.
	 */
	flushSync(): void {
		if (!this.#persist || !this.#sessionFile) return;
		if (this.#closed) {
			this.#releaseAllIdleTempMutationLeasesSync();
			if (this.#diskFailure) throw this.#diskFailure;
			return;
		}
		try {
			const repairingFailedFork = this.#abortedForkLifecycleLinesByFile.has(this.#sessionFile);
			if (this.#integrityFault && !repairingFailedFork) throw this.#integrityFault;
			// The exit path, and the last chance the transcript gets. A latched fault takes
			// its attempt here because there is no later publish to carry the entries: the
			// divergent-file branch below writes the whole transcript, and the throw at the
			// end reports the fault only if that attempt failed as well.
			this.#retryPersistenceAfterFailure();
			if (this.#fileIsCurrent && !this.#rewriteRequired) {
				const writerError = this.#writer?.getError();
				if (writerError) throw writerError;
				return;
			}
			const syncError = this.#rewriteSynchronously();
			const failure = syncError ?? this.#diskFailure;
			if (failure) throw failure;
		} finally {
			this.#releaseAllIdleTempMutationLeasesSync();
		}
	}

	/**
	 * Verify replay authority without allocating a complete historical transcript
	 * when a previously loaded journal has changed beneath this manager.
	 * Identity plus length are the same guards used for the loaded/published
	 * layout; a changed file is unsafe to replay even before scanning its lines.
	 * For storage backends without a trustworthy loaded identity, retain the
	 * existing strict readable/foreign-entry check rather than guessing.
	 */
	async assertReplayJournalCurrent(): Promise<void> {
		if (!this.#persist || !this.#sessionFile) return;
		if (this.#integrityFault) throw this.#integrityFault;
		if (this.#foreignLines.length > 0)
			throw new Error("Operator-answer journal is stale; reopen session before accepting");
		if (this.#fileIsExactlyAsPublished()) return;
		// The append path records its expected byte count before a contended writer
		// reaches disk. Drain only this manager's writer before treating that gap
		// as foreign history. Do not rewrite or adopt the file to make it match.
		const writer = this.#writer;
		if (writer?.isOpen()) {
			const sessionFile = this.#sessionFile;
			const sessionId = this.getSessionId();
			const timeout = Promise.withResolvers<never>();
			const timer = setTimeout(() => {
				timeout.reject(new Error("Operator-answer journal is stale: timed out draining owned appends"));
			}, 1_000);
			try {
				for (;;) {
					const publishedSize = this.#publishedFileState?.size;
					await Promise.race([writer.flush(), timeout.promise]);
					this.#syncPublishedProofFromWriter(writer);
					if (this.#sessionFile !== sessionFile || this.getSessionId() !== sessionId)
						throw new Error("Operator-answer session changed before journaling");
					if (this.#foreignLines.length > 0)
						throw new Error("Operator-answer journal is stale; reopen session before accepting");
					if (this.#fileIsExactlyAsPublished()) return;
					// A flush covers one snapshot of the writer's tail.
					if (this.#writer !== writer || this.#publishedFileState?.size === publishedSize) break;
				}
			} finally {
				clearTimeout(timer);
			}
		}
		const state = this.#storage.existsStateSync(this.#sessionFile);
		if (state === "absent" && !this.#forceFileCreation && this.#publishedFileState === null) return;
		if (state !== "present") throw new Error("Cannot verify current session journal");
		if (this.#publishedFileState?.identity !== undefined)
			throw new Error("Operator-answer journal is stale; reopen session before accepting");
		if (await this.holdsForeignEntries({ requireReadable: true }))
			throw new Error("Operator-answer journal is stale; reopen session before accepting");
	}

	/**
	 * True when the session file holds a line this manager never wrote.
	 *
	 * The question every full-file operation has to ask before it destroys what is
	 * there, and a delete is the widest of those. It re-reads, so the answer is
	 * about the bytes on disk now rather than about the last publish, and the
	 * re-read is what tells the operator once that a second session is writing this
	 * file.
	 */
	async holdsForeignEntries(options: { requireReadable?: boolean } = {}): Promise<boolean> {
		await this.#refreshForeignLines(options.requireReadable === true);
		return this.#foreignLines.length > 0;
	}

	/**
	 * Adopt a completed turn written by another manager to this transcript, and
	 * return the ids of the entries it adopted, in branch order. An empty result
	 * means nothing changed.
	 *
	 * The stat/version check in {@link #refreshForeignLines} keeps the ordinary
	 * no-change path cheap. A foreign line triggers one full load. The foreign
	 * entries are adopted only when they extend the branch this manager holds
	 * right now: the first unknown entry must be a child of the current leaf, so a
	 * sibling branch or a metadata-only append never moves the selected leaf. The
	 * extension must also end in a finished run: its last message is an assistant
	 * message that is not waiting on a tool, and every tool call in it has a
	 * result. Anything else stays foreign and the local branch is kept. The caller
	 * must use this only while its agent is idle.
	 */
	async refreshExternalTurn(): Promise<readonly string[]> {
		if (!(await this.holdsForeignEntries())) return [];
		const sessionFile = this.#sessionFile;
		if (!sessionFile) return [];

		// Flush local appends before loading, so the foreign adoption cannot discard
		// entries that were still pending in this manager's writer.
		await this.flush();
		const capturedLeafId = this.#index.leafId();
		const resolvedSessionFile = path.resolve(sessionFile);
		const loaded = await loadSessionFile(resolvedSessionFile, this.#storage, {
			operatorNotices: this.#operatorNotices,
			coolCompactedHistory: true,
		});
		if (loaded.entries.length < 2) return [];

		const fileEntries = loaded.entries;
		const header = fileEntries[0] as SessionHeader;
		if (header.id !== this.#sessionId) return [];
		await resolveBlobRefsInEntries(
			fileEntries,
			new BlobStore(blobsDirForSessionDir(path.dirname(resolvedSessionFile))),
			{
				source: resolvedSessionFile,
				operatorNotices: this.#operatorNotices,
			},
		);
		const migrated = await migrateToCurrentVersion(fileEntries);
		const entries = fileEntries.slice(1) as SessionEntry[];
		const byId = new Map(entries.map(entry => [entry.id, entry]));
		const activePath = walkBranchPath(byId, entries.at(-1));
		const adopted = this.#completedExtensionOf(capturedLeafId, activePath);
		// The awaited load can race a local selection or append; adopt only against
		// the branch the extension was validated for.
		if (adopted.length === 0 || this.#index.leafId() !== capturedLeafId) return [];

		const titleSlot = await readTitleSlotFromFile(resolvedSessionFile, this.#storage);
		const lifecycleStarted = this.#lifecycleStarted;
		const lifecycleEnded = this.#lifecycleEnded;
		await this.#drainAndCloseWriter();
		if (this.#index.leafId() !== capturedLeafId) return [];
		if (loaded.cold !== undefined) this.#cold = loaded.cold.payloads;
		this.#applyEntries(header, entries, loaded.cold?.usage);
		this.#expectedDiskSize =
			loaded.sourceSize !== undefined
				? loaded.sourceSize
				: this.#storage.existsSync(resolvedSessionFile)
					? this.#storage.statSync(resolvedSessionFile).size
					: null;
		this.#adoptSubagentLaunchGrants(loaded, header.id);
		this.#lifecycleStarted = lifecycleStarted;
		this.#lifecycleEnded = lifecycleEnded;
		this.#titleUpdatedAt = titleSlot?.updatedAt ?? header.timestamp;
		this.#hasTitleSlot = titleSlot !== undefined;
		this.#fileIsCurrent = true;
		this.#rewriteRequired = migrated;
		this.#deferredLegacyRewrite = migrated;
		this.#forceFileCreation = true;
		this.#artifactManager = null;
		this.#artifactManagerSessionFile = null;
		if (this.sanitizeLoadedOpenAIResponsesReplayMetadata()) {
			this.#rewriteRequired = true;
			this.#deferredLegacyRewrite = false;
		}
		if (loaded.layout && this.#hasTitleSlot && !this.#rewriteRequired) {
			this.#adoptLoadedLayout(loaded.layout, false);
		} else if (
			this.#expectedDiskSize !== null &&
			this.#expectedDiskSize > 0 &&
			this.#storage instanceof FileSessionStorage
		) {
			const probed = this.#probeJournalVersionForLoad(resolvedSessionFile, false);
			if (probed && probed.size === this.#expectedDiskSize) {
				this.#loadedVersionProof = probed;
				this.#unverifiedPublishedFloor = null;
			} else {
				this.#loadedVersionProof = undefined;
				this.#captureUnverifiedFloor(resolvedSessionFile, probed?.identity, probed?.size);
			}
		}
		this.#coolUnreachablePayloads();
		return adopted.map(entry => entry.id);
	}

	/**
	 * The entries of `activePath` this manager does not hold, when they are a
	 * finished extension of the branch ending at `leafId`; otherwise none.
	 */
	#completedExtensionOf(leafId: string | null, activePath: readonly SessionEntry[]): readonly SessionEntry[] {
		const firstUnknown = activePath.findIndex(entry => !this.#index.has(entry.id));
		if (firstUnknown < 0) return [];
		const extension = activePath.slice(firstUnknown);
		if (extension.some(entry => this.#index.has(entry.id))) return [];
		if ((extension[0]!.parentId ?? null) !== leafId) return [];

		const calls = new Set<string>();
		const results = new Set<string>();
		let lastMessage: AgentMessage | undefined;
		for (const entry of extension) {
			if (entry.type !== "message") continue;
			const message = entry.message;
			lastMessage = message;
			if (message.role === "assistant") {
				for (const block of message.content) if (block.type === "toolCall") calls.add(block.id);
			} else if (message.role === "toolResult") {
				results.add(message.toolCallId);
			}
		}
		if (lastMessage === undefined && extension.some(entry => entry.type === "message")) {
			throw new Error("Unfinished external session extension: messages do not end in a completed assistant turn");
		}
		if (
			lastMessage?.role !== "assistant" ||
			(lastMessage.stopReason !== "stop" && lastMessage.stopReason !== "length")
		) {
			if (lastMessage !== undefined) {
				throw new Error("Unfinished external session extension: messages do not end in a completed assistant turn");
			}
			return [];
		}
		for (const id of calls) {
			if (!results.has(id)) {
				throw new Error(`Unfinished external session extension: tool call ${id} has no result`);
			}
		}
		return extension;
	}

	// The foreign-line scan skips malformed records and trusts known IDs. Before
	// deletion, verify the journal itself, including the optional leading title slot.
	async #canDropDraftJournal(sessionFile: string): Promise<boolean> {
		try {
			if (await this.holdsForeignEntries()) return false;
			const text = this.#storage.readTextStrict
				? await this.#storage.readTextStrict(sessionFile)
				: await this.#storage.readText(sessionFile);
			const lines = text.split("\n");
			const headerIndex = `${lines[0]}\n` === this.#titleSlotLine() ? 1 : 0;
			if (`${lines[headerIndex]}\n` !== this.#headerLine()) return false;

			const entries: SessionEntry[] = [];
			for (const line of lines.slice(headerIndex + 1)) {
				if (!line.trim()) continue;
				const entry: SessionEntry = JSON.parse(line);
				if (!entry) return false;
				entries.push(entry);
			}
			return holdsOnlyDraftMetadata(entries);
		} catch {
			return false;
		}
	}

	/**
	 * Drop only session files that this manager saw materialized for a draft and
	 * that still contain no durable conversation or extension state. Explicit
	 * ensureOnDisk() records (ACP session/new, handoff) stay resumable.
	 */
	async #dropIfEmptyAndNoDraft(): Promise<void> {
		if (this.#integrityFault) return;
		if (!this.#draftOnlySessionCleanupArmed) return;
		const sessionFile = this.#sessionFile;
		// `!== "present"` disarms on both absent and unreachable. Falling through is the branch that
		// DELETES, so the only state allowed to reach it is one where this manager can see the file
		// it is about to remove. An unreachable session file used to read as absent here too, which
		// happened to disarm as well; the difference now is that it is reported rather than guessed
		// right by accident.
		if (!sessionFile || this.#storage.existsStateSync(sessionFile) !== "present") {
			this.#draftOnlySessionCleanupArmed = false;
			return;
		}
		// A DRAFT MEANS KEEP THE SESSION, AND SO DOES NOT KNOWING. The draft lives in the session's
		// ARTIFACTS directory, which is a different directory from the session file, so it can be
		// unreachable while the session file beside it reads fine. With the boolean probe an unreachable
		// artifacts directory answered "no draft" and fell through to `deleteSessionWithArtifacts`, which
		// deletes the session AND the draft in it: the operator loses unsent text because a mount was
		// briefly unavailable. This is the case `pathExistsOrThrow` exists for, and the safe direction here
		// is to keep the session rather than to throw out of a close path.
		const draftPath = this.#draftPath();
		if (draftPath && this.#storage.existsStateSync(draftPath) !== "absent") return;
		if (!holdsOnlyDraftMetadata(this.#entries)) {
			await this.#clearDraftOnlySessionMarker();
			this.#draftOnlySessionCleanupArmed = false;
			return;
		}
		// A DELETE IS THE WIDEST FULL-FILE OPERATION, so it asks the same question a
		// publish asks: is any line in this file not ours? A draft-only session's file
		// is the newest one in its directory, which makes it exactly the file another
		// window resumes, and this manager's own entries being draft-only says nothing
		// about the turns that window appended to it. Dropping the session then
		// deletes a real conversation, from a process that never held it and cannot
		// report the loss.
		this.#invalidateLeaseKeyCache();
		try {
			await this.#withMutationLease(sessionFile, async () => {
				if (!(await this.#canDropDraftJournal(sessionFile))) {
					await this.#clearDraftOnlySessionMarker();
					this.#draftOnlySessionCleanupArmed = false;
					return;
				}
				await this.#storage.deleteSessionWithArtifacts(sessionFile);
				this.#invalidateLeaseKeyCache();
				this.#fileIsCurrent = false;
				this.#forceFileCreation = false;
				this.#hasTitleSlot = false;
				this.#draftOnlySessionCleanupArmed = false;
				this.#publishedFileState = null;
				this.#loadedVersionProof = undefined;
				this.#unverifiedPublishedFloor = null;
				this.#expectedDiskSize = null;
			});
		} catch (err) {
			if (!isEnoent(err)) {
				logger.warn("Failed to drop empty session on close", { sessionFile, error: String(err) });
			}
		}
	}

	/** Flush, then close the append writer. */
	close(): Promise<void> {
		this.#closing = true;
		this.#releaseAllIdleTempMutationLeasesSync();
		const owner = this.#exclusiveOwner;
		if (owner) {
			if (!owner.closing) {
				owner.closing = this.#close().finally(async () => {
					this.#closed = true;
					this.#unverifiedPublishedFloor = null;
					try {
						await this.#releaseWriterLease();
					} finally {
						await owner.handle.release();
					}
				});
				return owner.closing;
			}
			if (this.#closed) {
				return owner.closing.finally(() => this.#releaseWriterLease());
			}
			return owner.closing;
		}
		if (this.#writerLeaseClosing) {
			return this.#writerLeaseClosing;
		}
		if (this.#closed) {
			return this.#releaseWriterLease();
		}
		this.#writerLeaseClosing = this.#close().finally(async () => {
			this.#closed = true;
			this.#unverifiedPublishedFloor = null;
			try {
				await this.#releaseWriterLease();
			} finally {
				this.#writerLeaseClosing = undefined;
			}
		});
		return this.#writerLeaseClosing;
	}

	/**
	 * Flush and close this manager while atomically transferring its active
	 * writer lease to `target` without any unleased gap between handoff and
	 * adoption.
	 */
	async closeAndTransferWriterLeaseTo(target: SessionManager): Promise<void> {
		if (target === this) return;
		if (this.#isClosingOrClosed()) {
			throw new Error("Cannot transfer writer lease from a closed SessionManager");
		}
		if (target.#isClosingOrClosed()) {
			throw new Error("Cannot transfer writer lease to a closed SessionManager");
		}
		if (this.#exclusiveOwner) {
			throw new Error("Cannot transfer writer lease from an exclusively owned SessionManager");
		}
		if (target.#readOnly) {
			throw new Error("Cannot transfer writer lease to a read-only SessionManager");
		}
		if (target.#writerLease && !target.#writerLease.isReleased && target.#writerLease !== this.#writerLease) {
			throw new Error("Target SessionManager already holds an active writer lease");
		}
		this.#closing = true;
		this.#releaseAllIdleTempMutationLeasesSync();
		const lease = this.#writerLease;
		try {
			await this.#close();
		} catch (error) {
			this.#closed = true;
			await this.#releaseWriterLease();
			throw error;
		}
		this.#closed = true;
		if (target.#isClosingOrClosed()) {
			await this.#releaseWriterLease();
			throw new Error("Cannot transfer writer lease to a closed SessionManager");
		}
		if (target.#writerLease && !target.#writerLease.isReleased && target.#writerLease !== lease) {
			await this.#releaseWriterLease();
			throw new Error("Target SessionManager already holds an active writer lease");
		}
		if (lease && !lease.isReleased && this.#writerLease === lease) {
			this.#setWriterLease(undefined);
			this.#invalidateLeaseKeyCache();
			target.#writerLeaseEnabled = true;
			target.#setWriterLease(lease, undefined);
			target.#invalidateLeaseKeyCache();
		} else if (this.#writerLeaseEnabled) {
			target.#writerLeaseEnabled = true;
		}
		await this.#releaseWriterLease();
	}

	async #close(): Promise<void> {
		this.#endLifecycle("closed");
		if (!this.#persist) return;
		if (this.#integrityFault) {
			await this.#drainAndCloseWriter();
			await this.#storage.drain();
			throw this.#integrityFault;
		}
		// A fault latched earlier in the session leaves entries that reached memory and
		// never reached the file, and this is the last call that can carry them. The
		// publish is conditional on there having BEEN a fault so a session that closes
		// cleanly writes exactly what it wrote before.
		if (this.#retryPersistenceAfterFailure()) await this.#rewriteAtomically();
		await this.#scheduleDiskWork(async () => {
			const hadWriter = this.#writer !== undefined;
			await this.#closeWriterHandle();
			// `=== "present"` because `#fileIsCurrent` is a claim that the file on disk MATCHES the
			// entries in memory, and an unreachable file cannot be claimed to match anything. Leaving
			// it false costs a full rewrite on the next write, which is the cheap wrong answer; the
			// expensive one is a title patch applied to a file nobody could read.
			if (hadWriter || (this.#sessionFile && this.#storage.existsStateSync(this.#sessionFile) === "present"))
				this.#fileIsCurrent = true;
		});
		await this.#dropIfEmptyAndNoDraft();
		// Wait for any queued backing writes (IndexedSessionStorage per-path
		// tail) to become durable so a graceful shutdown does not exit while
		// a fire-and-forget publish is still on the wire.
		await this.#storage.drain();
		if (this.#diskFailure) throw this.#diskFailure;
	}

	/**
	 * The session cwd. Every write resolves the value, so the field is absolute from the constructor
	 * on and no assignment in this class can store a relative one.
	 *
	 * The session cwd is the single authority every tool resolves against: the two `ToolSession.cwd`
	 * getters in `sdk.ts` return {@link getCwd} directly, so a relative value would reach every tool at
	 * once. A relative cwd makes `set_cwd` answer `Session cwd is now . (previously .)` on a successful
	 * re-root, and makes `resolveToCwd(target, session.cwd)` rebase on `process.cwd()`, so the tools
	 * and the session disagree about where the session is the moment those two differ.
	 */
	get #cwd(): string {
		return this.#absoluteCwd;
	}

	set #cwd(cwd: string) {
		const resolved = resolveSessionCwd(cwd);
		// An already resolved value is kept as given, so the header, the cwd listeners and the value
		// `setCwd` returns share the one string the field holds.
		this.#absoluteCwd = resolved === cwd ? cwd : resolved;
	}

	/**
	 * The session's working directory, ALWAYS as an absolute path. Every read returns the one string
	 * the session holds, so a transcript row or a tool that keeps the cwd shares it rather than
	 * holding its own copy.
	 */
	getCwd(): string {
		return this.#cwd;
	}

	/**
	 * Attach the operator-visible channel used by later session loads.
	 *
	 * Hosts that supply an already-constructed manager call this once their
	 * shared UI channel exists. Repeating the attachment is harmless and simply
	 * makes the most recent host channel authoritative.
	 */
	setOperatorNotices(operatorNotices?: OperatorNotices): void {
		this.#operatorNotices = operatorNotices;
	}

	/**
	 * Apply the canonical session telemetry granularity. Every level change
	 * closes the current measured interval before the new policy takes effect,
	 * then starts a fresh interval when telemetry remains enabled.
	 */
	setInstrumentationLevel(level: InstrumentationLevel | undefined): void {
		const previous = this.#instrumentation;
		if (previous === level) return;
		const wasEnabled = allowsSessionTelemetry(previous, "lifecycle");
		const isEnabled = allowsSessionTelemetry(level, "lifecycle");
		if (wasEnabled) {
			this.#endLifecycle(isEnabled ? "instrumentation_changed" : "instrumentation_disabled");
		}
		this.#instrumentation = level;
		if (!isEnabled) return;
		this.#nextSequence = nextSessionSequence(this.#entries);
		this.#lifecycleStarted = false;
		this.#lifecycleEnded = false;
		this.#startLifecycle(this.#entries.length === 0 ? "created" : "resumed");
	}

	/**
	 * Re-root this session's working directory in place.
	 *
	 * Unlike {@link moveTo}, this does NOT relocate session storage or artifacts —
	 * only the live session cwd (and header) change. Profile settings are never
	 * written. Validation (exists + isDirectory) is on by default.
	 */
	async setCwd(newCwd: string, options?: { validate?: boolean }): Promise<string> {
		// ONE cwd authority. A relative target resolves against THIS session's cwd,
		// never `process.cwd()`. Bare `path.resolve(newCwd)` used the OS process dir
		// as its hidden base, so a relative path validated (and, on the callers that
		// pass raw input, could move to) a DIFFERENT directory than the tools, which
		// all resolve against the session cwd via `resolveToCwd(path, session.cwd)`.
		// That split base is what let `set_cwd home/x` report "does not exist" while
		// bash/eval still ended up in the intended directory. `path.resolve(base,
		// target)` returns `target` when it is absolute (base ignored) and resolves
		// it against `base` when it is relative, which is exactly the tool contract.
		const resolvedCwd = resolveSessionCwd(newCwd, this.#cwd);
		const validate = options?.validate !== false;
		if (validate) {
			let st: fs.Stats;
			try {
				st = await fs.promises.stat(resolvedCwd);
			} catch (err) {
				if (isEnoent(err)) {
					throw new Error(`Directory does not exist: ${resolvedCwd}`);
				}
				throw new Error(`Cannot access directory ${resolvedCwd}: ${errorMessage(err)}`);
			}
			if (!st.isDirectory()) {
				throw new Error(`Not a directory: ${resolvedCwd}`);
			}
		}

		// The field is always resolved, so a target naming the current directory, relative or not,
		// matches here and the call reports the absolute path it already holds. The header is left
		// alone: this is the no-move case, so there is no change to persist, and the header does not
		// exist yet on a manager that has not been initialized.
		if (resolvedCwd === this.#cwd) return this.#cwd;

		const previous = this.#cwd;
		const previousHeaderCwd = this.#header.cwd;
		const previousForceFileCreation = this.#forceFileCreation;
		const previousFileIsCurrent = this.#fileIsCurrent;
		const previousRewriteRequired = this.#rewriteRequired;
		const previousExpectedDiskSize = this.#expectedDiskSize;
		const previousUnverifiedPublishedFloor = this.#unverifiedPublishedFloor;
		const previousDiskFailure = this.#diskFailure;
		const previousDiskFailureLogged = this.#diskFailureLogged;
		const previousIntegrityFault = this.#integrityFault;
		const previousIntegrityFaultLogged = this.#integrityFaultLogged;
		if (this.#integrityFault) throw this.#integrityFault;
		if (this.#persist && this.#sessionFile && this.#storage.existsStateSync(this.#sessionFile) !== "absent") {
			this.#assertPublishedJournalIntact(this.#sessionFile);
		}
		this.#cwd = resolvedCwd;
		this.#header.cwd = resolvedCwd;

		// Persist the updated header cwd when a session file already exists so
		// resume/adoption sees the live root. Storage location is unchanged.
		try {
			if (this.#persist && this.#sessionFile && this.#storage.existsStateSync(this.#sessionFile) !== "absent") {
				this.#forceFileCreation = true;
				// Only the header changed, so a rewrite keeps every entry line already on disk.
				await this.#rewriteAtomically(this.#entries.length);
			}
		} catch (error) {
			// Atomic persistence leaves the old transcript intact. Restore the
			// matching in-memory authority as well, so a rejected cwd change never
			// splits live tool resolution from the resumable header.
			this.#cwd = previous;
			this.#header.cwd = previousHeaderCwd;
			this.#forceFileCreation = previousForceFileCreation;
			this.#fileIsCurrent = previousFileIsCurrent;
			this.#rewriteRequired = previousRewriteRequired;
			this.#expectedDiskSize = previousExpectedDiskSize;
			this.#unverifiedPublishedFloor = previousUnverifiedPublishedFloor;
			if (!this.#integrityFault) {
				this.#diskFailure = previousDiskFailure;
				this.#diskFailureLogged = previousDiskFailureLogged;
				this.#integrityFault = previousIntegrityFault;
				this.#integrityFaultLogged = previousIntegrityFaultLogged;
			}
			throw error;
		}

		this.#notifyCwdListeners(previous, this.#cwd);
		return this.#cwd;
	}

	getUsageStatistics(): UsageStatistics {
		return this.#index.usageSnapshot();
	}

	/**
	 * Open a new per-turn budget window: snapshot the cumulative output baseline,
	 * reset the eval-agent counter, and set the (optional) ceiling.
	 */
	beginTurnBudget(total: number | null, hard: boolean): void {
		this.#turnBudgetTotal = total;
		this.#turnBudgetHard = hard;
		this.#turnOutputBaseline = this.#index.usageSnapshot().output;
		this.#turnEvalOutput = 0;
	}

	recordEvalAgentOutput(output: number): void {
		if (Number.isFinite(output) && output > 0) this.#turnEvalOutput += output;
	}

	getTurnBudget(): { total: number | null; spent: number; hard: boolean } {
		const mainOutput = Math.max(0, this.#index.usageSnapshot().output - this.#turnOutputBaseline);
		return { total: this.#turnBudgetTotal, spent: mainOutput + this.#turnEvalOutput, hard: this.#turnBudgetHard };
	}

	getSessionDir(): string {
		return this.#sessionDir;
	}

	getSessionId(): string {
		return this.#sessionId;
	}

	/**
	 * The one place `#sessionId` is written. Every mint site goes through it so
	 * a listener cannot be bypassed by a new one.
	 */
	#setSessionId(next: string): void {
		if (this.#sessionId === next) return;
		this.#sessionId = next;
		for (const listener of this.#sessionIdListeners) listener(next);
	}

	/** Observe session-id changes. Returns the unsubscribe. */
	onSessionIdChanged(listener: (sessionId: string) => void): () => void {
		this.#sessionIdListeners.add(listener);
		return () => {
			this.#sessionIdListeners.delete(listener);
		};
	}

	getSessionFile(): string | undefined {
		return this.#sessionFile;
	}

	getArtifactsDir(): string | null {
		if (this.#adoptedArtifactManager) return this.#adoptedArtifactManager.dir;
		return artifactsDirectoryFor(this.#sessionFile);
	}

	adoptArtifactManager(manager: ArtifactManager): void {
		this.#adoptedArtifactManager = manager;
	}

	getArtifactManager(): ArtifactManager | null {
		return this.#artifactManagerForSession();
	}

	async allocateArtifactPath(toolType: string): Promise<{ id?: string; path?: string }> {
		return (await this.#artifactManagerForSession()?.allocatePath(toolType)) ?? {};
	}

	async saveArtifact(content: string, toolType: string): Promise<string | undefined> {
		const manager = this.#artifactManagerForSession();
		if (manager) return manager.save(content, toolType);

		// Non-persistent session: keep an in-memory copy so spill truncation works.
		this.#inMemoryArtifacts ??= new Map();
		const id = String(this.#inMemoryArtifactCounter++);
		this.#inMemoryArtifacts.set(id, content);
		return id;
	}

	saveArtifactSync(content: string, toolType: string): string | undefined {
		const manager = this.#artifactManagerForSession();
		if (manager) return manager.saveSync(content, toolType);

		this.#inMemoryArtifacts ??= new Map();
		const id = String(this.#inMemoryArtifactCounter++);
		this.#inMemoryArtifacts.set(id, content);
		return id;
	}

	async getArtifactPath(id: string): Promise<string | null> {
		return (await this.#artifactManagerForSession()?.getPath(id)) ?? null;
	}

	async saveDraft(text: string): Promise<void> {
		const draftPath = this.#draftPath();
		if (!draftPath || !this.#persist) return;

		if (text.length === 0) {
			try {
				await this.#storage.unlink(draftPath);
			} catch (err) {
				if (!isEnoent(err)) throw err;
			}
			return;
		}

		const sessionFile = this.#sessionFile;
		// `=== "absent"` and not `!existsSync(...)`, because this flag ARMS the cleanup that deletes
		// the session on close. The boolean answered `false` for an unreachable file, which negates
		// to `true` here: a session whose file exists and could not be reached was recorded as one
		// this draft had just brought into being, and closing then deleted a real transcript. Only a
		// file that is genuinely not there yet can make this a materialization.
		const draftWillMaterializeMetadataOnlyFile =
			sessionFile !== undefined &&
			this.#storage.existsStateSync(sessionFile) === "absent" &&
			holdsOnlyDraftMetadata(this.#entries);
		// Force the header onto disk so resume can find the file this draft attaches to.
		await this.ensureOnDisk();
		if (draftWillMaterializeMetadataOnlyFile) {
			await this.#writeDraftOnlySessionMarker();
			this.#draftOnlySessionCleanupArmed = true;
		}
		await this.#storage.writeText(draftPath, text);
	}

	async consumeDraft(): Promise<string | null> {
		const draftPath = this.#draftPath();
		if (!draftPath) return null;

		let draft: string;
		try {
			draft = await this.#storage.readText(draftPath);
		} catch (err) {
			if (isEnoent(err)) return null;
			throw err;
		}

		try {
			await this.#storage.unlink(draftPath);
		} catch (err) {
			if (!isEnoent(err)) throw err;
		}
		if (holdsOnlyDraftMetadata(this.#entries) && this.#hasDraftOnlySessionMarker())
			this.#draftOnlySessionCleanupArmed = true;

		return draft;
	}

	/** The source that set the session name: "user" (manual/RPC) or "auto" (generated title). */
	get titleSource(): SessionTitleSource | undefined {
		return this.#titleSource;
	}

	getSessionName(): string | undefined {
		return this.#sessionName;
	}

	onSessionNameChanged(cb: () => void): () => void {
		this.#sessionNameChangedCallbacks.add(cb);
		return () => {
			this.#sessionNameChangedCallbacks.delete(cb);
		};
	}

	onCwdChanged(cb: (previous: string, next: string) => void): () => void {
		this.#cwdChangedCallbacks.add(cb);
		return () => {
			this.#cwdChangedCallbacks.delete(cb);
		};
	}

	/**
	 * Set the session display name.
	 * @param source "user" for explicit renames; "auto" for generated titles.
	 *   Auto titles are ignored once the user has set a name.
	 */
	async setSessionName(name: string, source: SessionTitleSource = "auto", trigger?: string): Promise<boolean> {
		if (this.#closed) throw new Error("Cannot mutate a closed SessionManager");
		if (this.#titleSource === "user" && source === "auto") return false;

		const title = cleanTitle(name);
		if (!title) return false;

		const previousTitle = this.#sessionName;
		const timestamp = nowIso();
		this.#sessionName = title;
		this.#titleSource = source;
		this.#titleUpdatedAt = timestamp;
		this.#header.title = title;
		this.#header.titleSource = source;

		const entry: TitleChangeEntry = {
			type: TITLE_CHANGE_ENTRY_TYPE,
			...this.#freshEntryFields(),
			timestamp,
			title,
			source,
		};
		if (previousTitle) entry.previousTitle = previousTitle;
		if (trigger) entry.trigger = trigger;
		this.#entries.push(entry);
		this.#index.insert(entry);
		this.#notifyEntryAppended(entry);
		await this.#persistTitleChangeEntry(entry, { title, source, updatedAt: timestamp });

		this.#notifySessionNameListeners();
		return true;
	}

	/**
	 * Append a foreign (host-authored) entry verbatim, preserving its
	 * `id`/`parentId`. Used by collab guests to mirror the host session.
	 */
	ingestReplicatedEntry(entry: SessionEntry): void {
		this.#recordEntry(entry);
	}

	/**
	 * Snapshot the session for collab replication: the live header plus a deep
	 * copy of every entry (the host mutates entries in place on rewrite paths, so
	 * guests must not share references).
	 */
	snapshotForReplication(): { header: SessionHeader; entries: SessionEntry[] } {
		return { header: structuredClone(this.#header), entries: structuredClone(this.#entries) as SessionEntry[] };
	}

	/**
	 * Append a message as a child of the current leaf, then advance the leaf.
	 * CompactionSummaryMessage / BranchSummaryMessage are rejected here — they are
	 * top-level entries via appendCompaction()/branchWithSummary().
	 */
	#appendFresh<T extends object>(payload: T): string {
		const entry = { ...this.#freshEntryFields(), ...payload } as unknown as SessionEntry;
		this.#recordEntry(entry);
		return entry.id;
	}

	appendMessage(message: Exclude<AgentMessage, BranchSummaryMessage | CompactionSummaryMessage>): string {
		// Only a persisting session settles. Its rewrite after a prune builds a settled card's text and
		// drops the numbered rows it was built from; a session that writes nothing never rewrites, so a
		// settled card would keep those rows after the prune.
		if (this.#persist && message.role === "toolResult") settleToolResultMessage(message);
		return this.#appendFresh({ type: "message", message });
	}

	/** Append a thinking level change as child of current leaf, then advance leaf. Returns entry id. */
	appendThinkingLevelChange(thinkingLevel?: string, configured?: string): string {
		return this.#appendFresh({
			type: "thinking_level_change",
			thinkingLevel: thinkingLevel ?? null,
			configured: configured ?? null,
		});
	}

	appendServiceTierChange(serviceTier: ServiceTierByFamily | null): string {
		return this.#appendFresh({ type: "service_tier_change", serviceTier });
	}

	appendModeChange(mode: string, data?: Record<string, unknown>): string {
		return this.#appendFresh({ type: "mode_change", mode, data });
	}

	/**
	 * Append a model change as a child of the current leaf, then advance the leaf.
	 * @param model Model in "provider/modelId" format
	 * @param role Optional role (default: "default")
	 */
	appendModelChange(model: string, role?: string): string {
		return this.#appendFresh({ type: "model_change", model, role });
	}

	appendSessionInit(init: {
		systemPrompt: string;
		task: string;
		tools: string[];
		outputSchema?: unknown;
		spawns?: string;
		readSummarize?: boolean;
		maxNestedSpawnDepth?: number;
	}): string {
		return this.#appendFresh({ type: "session_init", ...init });
	}

	/**
	 * Append a structured parent->child index entry recording one agent this
	 * session spawned. The record points at the child's durable transcript and
	 * captures its task, isolation, outcome, timing, and usage so a study/backtest
	 * tool can enumerate a session's agents without scraping tool-result prose.
	 */
	appendAgentSpawn(record: AgentSpawnRecord): string {
		return this.#appendFresh({ type: "subagent_spawn", ...record });
	}

	/**
	 * Durably record that this root authorized a child launch for the grants in `record`. Resolves only after
	 * the receipt is published to this root's journal. Rejects, and keeps nothing in memory, when the receipt
	 * is invalid, names another root, collides with this root's own identities, repeats an identity already
	 * recorded, or the journal's receipts are unverified.
	 * Sibling requests already waiting on the same root share one durable publication.
	 */
	appendSubagentLaunchGrant(record: SubagentLaunchGrant): Promise<void> {
		const sessionFile = this.#sessionFile;
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const request = { record, resolve, reject };
		const pending = this.#pendingGrants;
		if (pending && pending.file === sessionFile) {
			pending.requests.push(request);
		} else {
			const batch = { file: sessionFile, requests: [request] };
			this.#pendingGrants = batch;
			this.#grantTail = this.#grantTail.then(async () => {
				// Freeze membership before I/O. Later requests queue for the next durable publication.
				if (this.#pendingGrants === batch) this.#pendingGrants = undefined;
				try {
					await this.#publishSubagentLaunchGrants(batch.requests, sessionFile);
				} catch (error) {
					for (const member of batch.requests) member.reject(error);
				}
			});
		}
		return promise;
	}

	#checkLaunchGrant(
		record: SubagentLaunchGrant,
		sessionFile: string,
		rootDir: string,
		heldGrants: readonly SubagentLaunchGrant[],
	): SubagentLaunchGrant {
		const checked = validateSubagentLaunchGrant(record);
		if (!checked.ok) throw new Error(`Invalid subagent launch grant: ${checked.problem}`);
		const grant = checked.grant;
		if (grant.rootSessionId !== this.#sessionId) {
			throw new Error("Subagent launch grant names a different root session");
		}
		const rootName = path.basename(sessionFile);
		if (
			this.#sessionFile !== sessionFile ||
			path.basename(path.dirname(rootDir)).toLowerCase() !== "sessions" ||
			!rootName.endsWith(`_${grant.rootSessionId}.jsonl`) ||
			path.dirname(grant.sessionFile) !== path.join(rootDir, sessionFileStem(rootName))
		) {
			throw new Error("Subagent launch grants require the canonical root and child journal paths");
		}
		if (
			grant.childSessionId === this.#sessionId ||
			grant.agentId === this.#sessionId ||
			path.resolve(grant.sessionFile) === path.resolve(sessionFile)
		) {
			throw new Error("Subagent launch grant identity collides with the root session");
		}
		for (const held of heldGrants) {
			if (
				held.agentId === grant.agentId ||
				held.childSessionId === grant.childSessionId ||
				held.sessionFile === grant.sessionFile
			) {
				throw new Error("Subagent launch grant repeats an identity already recorded for this root");
			}
		}
		return grant;
	}

	async #publishSubagentLaunchGrants(requests: GrantRequest[], sessionFile: string | undefined): Promise<void> {
		if (!this.#persist || !sessionFile || this.#sessionFile !== sessionFile) {
			throw new Error("Cannot record a subagent launch grant in a non-persistent session");
		}
		const rootDir = await fs.promises.realpath(path.dirname(sessionFile));
		if (this.#grantsAmbiguous !== undefined) {
			throw new Error(`Subagent launch grants are unverified: ${this.#grantsAmbiguous}`);
		}
		const rootId = this.#sessionId;
		const epoch = this.#diskEpoch;
		const previousLines = this.#receiptLines;
		const previousGrants = this.#grants;
		const nextLines = [...previousLines];
		const nextGrants = [...previousGrants];
		const accepted: GrantRequest[] = [];
		for (const request of requests) {
			try {
				const grant = this.#checkLaunchGrant(request.record, sessionFile, rootDir, nextGrants);
				nextLines.push(serializeSubagentLaunchGrant(grant));
				nextGrants.push(grant);
				accepted.push(request);
			} catch (error) {
				request.reject(error);
			}
		}
		if (accepted.length === 0) return;
		const appendedLines = nextLines.slice(previousLines.length).map(line => `${line}\n`);
		this.#forceFileCreation = true;
		// Appending avoids relocating every entry when the receipt list, stored at the file head, grows.
		// Fence synchronous appends until the receipt and every entry accumulated behind it are durable.
		let appendAttempted = false;
		this.#grantAppendFenceEpoch = epoch;
		try {
			await this.#scheduleDiskWork(async () => {
				await this.#closeWriterHandle();
				const append = async () => {
					const published = this.#publishedFileState;
					if (!published || !this.#fileIsCurrent || this.#rewriteRequired || !this.#fileIsExactlyAsPublished()) {
						throw new Error("Cannot append a launch grant to a changed session journal");
					}
					if (this.#diskEpoch !== epoch || this.#sessionFile !== sessionFile || this.#sessionId !== rootId) {
						throw new Error("Root session changed before recording launch grants");
					}
					this.#receiptLines = nextLines;
					this.#grants = nextGrants;
					this.#forceFileCreation = true;
					let entryCount = published.lines?.entryOffsets.length ?? published.ownedIds?.size ?? 0;
					const writer = this.#appendWriter();
					appendAttempted = true;
					for (const line of appendedLines) {
						await writer.append(line);
						const lineBytes = Buffer.byteLength(line, "utf8");
						if (entryCount > 0) published.firstNonHeadReceiptOffset ??= published.size;
						published.size += lineBytes;
						if (this.#expectedDiskSize !== null) this.#expectedDiskSize += lineBytes;
					}
					this.#syncPublishedProofFromWriter(writer);
					// Drain entries that arrive during sync under the same journal lock.
					do {
						for (; entryCount < this.#entries.length; entryCount++) {
							const entry = this.#entries[entryCount]!;
							const line = this.#lineFor(entry);
							await writer.append(line);
							this.#notePublishedAppend(entry, line, writer.getVersionProof?.());
						}
						await writer.sync();
						if (this.#diskEpoch !== epoch || this.#sessionFile !== sessionFile || this.#sessionId !== rootId) {
							throw new Error("Root session changed before launch grant publication completed");
						}
					} while (entryCount < this.#entries.length);
					this.#atomicRewriteDirty = false;
					this.#rewriteRequired = this.#firstUpdatedEntry !== Number.POSITIVE_INFINITY;
					this.#fileIsCurrent = !this.#rewriteRequired;
					// Later appends can queue behind the journal lock instead of joining this drain.
					this.#grantAppendFenceEpoch = null;
				};
				await this.#withMutationLease(sessionFile, async () => {
					if (this.#storage.withJournalLock) await this.#storage.withJournalLock(sessionFile, append);
					else await append();
				});
			});
			if (
				this.#diskEpoch !== epoch ||
				this.#sessionFile !== sessionFile ||
				this.#sessionId !== rootId ||
				this.#grantsAmbiguous !== undefined
			) {
				throw new Error("Subagent launch grant was not published to the session journal");
			}
			for (const request of accepted) request.resolve();
		} catch (error) {
			if (appendAttempted) this.#grantsAmbiguous = "a launch grant append may not have reached durable storage";
			if (!appendAttempted && this.#sessionFile === sessionFile && this.#sessionId === rootId) {
				this.#receiptLines = previousLines;
				this.#grants = previousGrants;
			}
			this.#rewriteRequired = true;
			this.#fileIsCurrent = false;
			throw error;
		} finally {
			if (this.#grantAppendFenceEpoch === epoch) this.#grantAppendFenceEpoch = null;
		}
	}

	/**
	 * This root's verified launch receipts. Throws, rather than answering, while the journal's receipts are
	 * unverified, so a caller cannot dispatch on a receipt set it cannot trust.
	 */
	getSubagentLaunchGrants(): SubagentLaunchGrant[] {
		if (this.#grantsAmbiguous !== undefined) {
			throw new Error(`Subagent launch grants are unverified: ${this.#grantsAmbiguous}`);
		}
		return this.#grants.map(grant => ({
			...grant,
			grants: { mergeRepos: [...grant.grants.mergeRepos], dismissRepos: [...grant.grants.dismissRepos] },
		}));
	}

	/**
	 * Append an effective-settings snapshot recording the resolved config that
	 * governed the run. `kind: "full"` is the complete config written at session
	 * start; `kind: "diff"` carries only keys that changed since the prior snapshot.
	 */
	appendSettingsSnapshot(values: Record<string, unknown>, kind: "full" | "diff" = "full"): string {
		return this.#appendFresh({ type: "settings_snapshot", kind, values });
	}

	appendCompaction<T = unknown>(
		summary: string,
		shortSummary: string | undefined,
		firstKeptEntryId: string,
		tokensBefore: number,
		details?: T,
		fromExtension?: boolean,
		preserveData?: Record<string, unknown>,
	): string {
		// Every compaction summary is retained verbatim on the active branch. Superseded
		// summaries stay out of the LLM context (buildSessionContext emits only the latest
		// compaction), but they are preserved on disk so a session can be studied in full
		// after any number of compactions.
		return this.#appendFresh({
			type: "compaction",
			summary,
			shortSummary,
			firstKeptEntryId,
			tokensBefore,
			details,
			fromExtension,
			preserveData,
		});
	}

	appendCustomEntry(customType: string, data?: unknown): string {
		return this.#appendFresh({ type: "custom", customType, data });
	}

	/**
	 * Rewrite the session file after in-place entry updates (e.g. pruning old tool
	 * outputs). Use sparingly.
	 *
	 * `updated` lists every entry changed in place since the file was last
	 * written. The lines before the earliest of them are kept as they are on disk
	 * instead of serialized again, which on a long session is most of the file.
	 * Omit it when the changed set is not known: every line is written.
	 */
	async rewriteEntries(
		updated?: Iterable<SessionEntry>,
		stagingSignal?: AbortSignal,
		rollback?: () => void,
	): Promise<void> {
		if (!this.#persist || !this.#sessionFile) return;
		await this.#rewriteAtomically(
			updated === undefined ? 0 : this.#earliestIndexOf(updated),
			stagingSignal,
			rollback,
		);
	}

	/**
	 * Index in `#entries` of the earliest of `updated`, found from the end because
	 * updates cluster in the live tail. `Infinity` for none, and 0 when one of
	 * them is not in `#entries`, since its position is then unknown.
	 */
	#earliestIndexOf(updated: Iterable<SessionEntry>): number {
		const pending = new Set(updated);
		if (pending.size === 0) return Number.POSITIVE_INFINITY;
		const entries = this.#entries;
		for (let i = entries.length - 1; i >= 0; i--) {
			if (pending.delete(entries[i]!) && pending.size === 0) return i;
		}
		return 0;
	}

	/**
	 * Append a custom message entry (for extensions) that participates in LLM context.
	 * @param customType Hook identifier for filtering on reload
	 * @param content Message content (string or TextContent/ImageContent array)
	 * @param display Whether to show in TUI (true = styled display, false = hidden)
	 * @param details Optional extension-specific metadata (not sent to LLM)
	 * @param attribution Who initiated this message for billing/attribution semantics
	 */
	appendCustomMessageEntry<T = unknown>(
		customType: string | undefined,
		content: string | (TextContent | ImageContent | VideoContent)[] | undefined,
		display: boolean | undefined,
		details?: T,
		attribution: MessageAttribution | undefined = "agent",
	): string {
		const normalized = normalizeCustomMessagePayload<T>({ customType, content, display, details, attribution });
		return this.#appendFresh({
			type: "custom_message",
			customType: normalized.customType,
			content: normalized.content,
			display: normalized.display,
			// Drop AgentSession-internal transient fields before disk persistence.
			details: stripInternalDetailsFields(normalized.details),
			attribution: normalized.attribution,
		});
	}

	/**
	 * Append an MCP tool selection entry recording the discovery-selected MCP tools.
	 */
	appendMCPToolSelection(selectedToolNames: string[]): string {
		return this.#appendFresh({
			type: "mcp_tool_selection",
			selectedToolNames: selectedToolNames.slice(),
		});
	}

	/** Append a TTSR injection entry recording which rules were injected. */
	appendTtsrInjection(ruleNames: string[]): string {
		return this.#appendFresh({
			type: "ttsr_injection",
			injectedRules: ruleNames.slice(),
		});
	}
	/** All unique TTSR rule names injected on the current branch (root → leaf). */
	getInjectedTtsrRules(): string[] {
		const names = new Set<string>();
		for (const entry of this.getBranch()) {
			if (entry.type !== "ttsr_injection") continue;
			for (const name of entry.injectedRules) names.add(name);
		}
		return [...names];
	}

	getLeafId(): string | null {
		return this.#index.leafId();
	}

	getLeafEntry(): SessionEntry | undefined {
		return this.#index.leafEntry();
	}

	/**
	 * The most recent model role on the current branch, or undefined when no
	 * model change has been recorded.
	 */
	getLastModelChangeRole(): string | undefined {
		const branch = this.getBranch();
		for (let index = branch.length - 1; index >= 0; index--) {
			const entry = branch[index];
			if (entry.type === "model_change") return entry.role ?? "default";
		}
		return undefined;
	}

	getEntry(id: string): SessionEntry | undefined {
		return this.#index.get(id);
	}

	/** All direct children of an entry, in the order they were recorded. */
	getChildren(parentId: string): SessionEntry[] {
		return this.#entries.filter(entry => entry.parentId === parentId);
	}

	getLabel(id: string): string | undefined {
		return this.#index.labelFor(id);
	}

	/**
	 * Set or clear a label on an entry. Pass undefined/empty to clear.
	 */
	appendLabelChange(targetId: string, label: string | undefined): string {
		if (!this.#index.has(targetId)) throw new Error(`Entry ${targetId} not found`);

		const entry: LabelEntry = { type: "label", ...this.#freshEntryFields(), targetId, label };
		this.#recordEntry(entry);
		return entry.id;
	}

	/**
	 * Walk from an entry to root, returning entries in path order. Includes all
	 * entry types; use buildSessionContext() for the resolved LLM messages.
	 */
	getBranch(fromId?: string): SessionEntry[] {
		return this.#index.pathTo(fromId ?? this.#index.leafId());
	}

	/**
	 * Build the session context (LLM messages), or — with `{ transcript: true }` —
	 * the full-history display transcript, from the current leaf path.
	 */
	buildSessionContext(options?: BuildSessionContextOptions): SessionContext {
		// A leaf that resolves reads the index's cached branch. A null leaf and one
		// naming a missing entry take the free function's empty / tail fallbacks.
		if (!this.#index.leafEntry()) {
			return buildSessionContext(this.#entries, this.#index.leafId(), this.#index, options);
		}
		return buildSessionContextFromPath(this.#index.leafPath(), options);
	}

	/**
	 * The display transcript one persisted entry contributes: its message, its
	 * visible custom message or its compaction divider, and nothing for entries
	 * that carry no message. Built from the entry alone, so a caller that tracks
	 * entries by id can map each id to what the transcript shows for it.
	 */
	buildEntryContext(entry: SessionEntry, options?: BuildSessionContextOptions): SessionContext {
		return buildSessionContextFromPath([entry], { ...options, transcript: true, keepDanglingToolCalls: true });
	}

	/**
	 * The tool names the newest `mcp_tool_selection` entry records on the branch
	 * {@link buildSessionContext} reads, or `undefined` when that branch records
	 * none. Scans for the one entry instead of rebuilding the branch's messages.
	 */
	getMCPToolSelection(): readonly string[] | undefined {
		const path = this.#activePath();
		for (let i = path.length - 1; i >= 0; i--) {
			const entry = path[i]!;
			if (entry.type === "mcp_tool_selection") return entry.selectedToolNames;
		}
		return undefined;
	}

	/** Strip stale OpenAI Responses assistant replay metadata from loaded entries. */
	sanitizeLoadedOpenAIResponsesReplayMetadata(): boolean {
		let changed = false;
		for (const entry of this.#entries) {
			if (entry.type !== "message" || entry.message.role !== "assistant") continue;
			if (entry.message.provider !== "github-copilot") continue;
			// Cold entries stay on disk; `restoreColdLine` applies the same sanitization on read-back.
			if (coldFieldsOf(entry.message)?.includes("providerPayload")) continue;

			const sanitized = sanitizeRehydratedOpenAIResponsesAssistantMessage(entry.message);
			if (sanitized === entry.message) continue;

			entry.message = sanitized;
			changed = true;
		}

		return changed;
	}

	getHeader(): SessionHeader | null {
		return this.#header;
	}

	/** All session entries (excludes header). Returns a shallow copy. */
	getEntries(): SessionEntry[] {
		return this.#entries.slice();
	}

	/** Latest persisted lifecycle state, or `unknown` for old/off files. */
	getLifecycleState(): SessionLifecycleState | "unknown" {
		for (let index = this.#entries.length - 1; index >= 0; index--) {
			const entry = this.#entries[index];
			if (entry?.type === "session_lifecycle") return entry.state;
		}
		return "unknown";
	}

	/**
	 * Append an immutable marker naming the exact entry prefix that exists now.
	 * Later appends cannot move the marker or change its frozen prefix.
	 */
	createCheckpoint(): SessionCheckpoint | null {
		if (!allowsSessionTelemetry(this.#instrumentation, "lifecycle") || this.#lifecycleEnded) return null;
		const prefixSequence = this.#nextSequence - 1;
		const entry: SessionCheckpointEntry = {
			type: "session_checkpoint",
			...this.#freshEntryFields(),
			prefixSequence,
		};
		this.#recordEntry(entry);
		return { id: entry.id, prefixSequence };
	}

	/**
	 * Resolve a checkpoint to the immutable prefix preceding its marker.
	 * The marker id, rather than the current tail, is the boundary.
	 */
	getEntriesThroughCheckpoint(checkpoint: SessionCheckpoint | string): SessionEntry[] {
		const checkpointId = typeof checkpoint === "string" ? checkpoint : checkpoint.id;
		const index = this.#entries.findIndex(
			(entry): entry is SessionCheckpointEntry => entry.type === "session_checkpoint" && entry.id === checkpointId,
		);
		if (index < 0) throw new Error(`Session checkpoint ${checkpointId} not found`);
		const entry = this.#entries[index] as SessionCheckpointEntry;
		if (typeof checkpoint !== "string" && entry.prefixSequence !== checkpoint.prefixSequence) {
			throw new Error(`Session checkpoint ${checkpointId} identity does not match`);
		}
		return this.#entries.slice(0, index);
	}

	/**
	 * The session as a tree. A well-formed session has exactly one root; orphaned
	 * entries (broken parent chain) are returned as roots too.
	 */
	getTree(): SessionTreeNode[] {
		return this.#index.tree(this.#entries);
	}

	/**
	 * Move the leaf to an earlier entry so the next append forms a new branch.
	 * Existing entries are never modified or deleted.
	 */
	branch(branchFromId: string): void {
		if (!this.#index.has(branchFromId)) throw new Error(`Entry ${branchFromId} not found`);
		this.#index.setLeaf(branchFromId);
	}

	/** Reset the leaf to null so the next append creates a new root entry. */
	resetLeaf(): void {
		this.#index.setLeaf(null);
	}

	/** Like branch(), but also records a branch_summary of the abandoned path. */
	branchWithSummary(branchFromId: string | null, summary: string, details?: unknown, fromExtension?: boolean): string {
		if (branchFromId !== null && !this.#index.has(branchFromId)) throw new Error(`Entry ${branchFromId} not found`);

		this.#index.setLeaf(branchFromId);
		const entry: BranchSummaryEntry = {
			type: "branch_summary",
			id: generateId(this.#index),
			parentId: branchFromId,
			timestamp: nowIso(),
			fromId: branchFromId ?? "root",
			summary,
			details,
			fromExtension,
		};
		this.#recordEntry(entry);
		return entry.id;
	}

	/**
	 * Create a new session file containing only the path from root to `leafId`.
	 * Returns the new file path, or undefined when not persisting.
	 */
	createBranchedSession(leafId: string): string | undefined {
		if (this.#isClosingOrClosed()) throw new Error("Cannot mutate a closed SessionManager");
		this.#releaseAllIdleTempMutationLeasesSync();
		const sourceSessionFile = this.#sessionFile;
		if (!this.#index.has(leafId)) throw new Error(`Entry ${leafId} not found`);
		const branchPath = this.getBranch(leafId);

		// Labels are resolved afresh, and lifecycle/checkpoint entries belong to
		// the source session identity rather than the child.
		const entriesToKeep = branchPath.filter(entry => entry.type !== "label" && !isSessionIncarnationTelemetry(entry));
		// This synchronous API cannot await the fork\x27s verified evidence copy.
		// Refuse before mutating source lifecycle or session identity. A foreign
		// ?session= link is not locally owned and need not be copied.
		if (this.#persist && SessionManager.#localArtifactReferences(entriesToKeep, this.#sessionId).size > 0) {
			throw new Error("Cannot branch session: retained local artifact evidence cannot be preserved synchronously");
		}
		const timestamp = nowIso();
		const newSessionId = mintSessionId();
		const newSessionFile = path.join(
			this.#sessionDir,
			sessionFileName(`${fileSafeTimestamp(timestamp)}_${newSessionId}`),
		);
		const previousLease = this.#writerLease;
		const nextLease =
			this.#persist && this.#writerLeaseEnabled && this.#usesFileSessionLease()
				? acquireSessionLeaseSync(newSessionFile)
				: undefined;
		this.#endLifecycle("session_switched");
		const keptIds = new Set(entriesToKeep.map(entry => entry.id));
		const labelsToCarry: Array<{ targetId: string; label: string }> = [];
		for (const [targetId, label] of this.#index.labelsInEffect()) {
			if (keptIds.has(targetId)) labelsToCarry.push({ targetId, label });
		}
		const title = this.#header.title ?? this.#sessionName;
		const titleSource = this.#header.titleSource ?? this.#titleSource;
		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: newSessionId,
			timestamp,
			cwd: this.#cwd,
			parentSession: this.#persist ? sourceSessionFile : undefined,
			...(title !== undefined && { title }),
			...(titleSource !== undefined && { titleSource }),
			// A branch keeps `entriesToKeep`, a genuine prefix of the source
			// conversation, so the provider prefix cache the source populated is
			// still valid for it. Carry the source's cache identity forward the
			// same way `fork()` does; without it the reminted session id becomes a
			// brand-new `prompt_cache_key` and the first post-branch turn pays a
			// full uncached prefill of the entire retained history.
			providerPromptCacheKey: this.#header.providerPromptCacheKey ?? this.#sessionId,
		};

		const labels: LabelEntry[] = [];
		let parentId = entriesToKeep[entriesToKeep.length - 1]?.id ?? null;
		for (const carried of labelsToCarry) {
			const labelEntry: LabelEntry = {
				type: "label",
				id: generateId({ has: id => keptIds.has(id) || labels.some(entry => entry.id === id) }),
				parentId,
				timestamp: nowIso(),
				targetId: carried.targetId,
				label: carried.label,
			};
			labels.push(labelEntry);
			parentId = labelEntry.id;
		}

		this.#header = header;
		this.#entries = entriesToKeep.concat(labels);
		this.#setSessionId(newSessionId);
		this.#sessionName = header.title;
		this.#titleSource = header.titleSource;
		this.#titleUpdatedAt = timestamp;
		this.#hasTitleSlot = true;
		this.#index.rebuild(this.#entries);
		this.#clearSubagentLaunchGrants();
		// A branch is a new file holding a prefix of the source: the source's foreign
		// tail stays behind, and the prefix we kept is ours here.
		this.#forgetForeignWriter();
		this.#nextSequence = nextSessionSequence(this.#entries);
		this.#lifecycleStarted = false;
		this.#lifecycleEnded = false;
		this.#artifactManager = null;
		this.#artifactManagerSessionFile = null;
		// The new session must allocate into its own sidecar rather than a former parent's.
		this.#adoptedArtifactManager = null;
		this.#forceFileCreation = this.#persist;

		if (!this.#persist) {
			this.#sessionFile = undefined;
			this.#invalidateLeaseKeyCache();
			this.#fileIsCurrent = false;
			this.#rewriteRequired = false;
			this.#startLifecycle("created");
			return undefined;
		}

		this.#sessionFile = newSessionFile;
		this.#invalidateLeaseKeyCache();
		if (nextLease !== undefined) this.#setWriterLease(nextLease, undefined);
		this.#fileIsCurrent = false;
		this.#rewriteRequired = true;
		this.#startLifecycle("created");
		if (!this.#lifecycleStarted) this.#rewriteSynchronously();
		this.#releaseAllIdleTempMutationLeasesSync();
		if (previousLease && previousLease !== this.#writerLease) previousLease.releaseSync();
		this.#rememberBreadcrumb(this.#cwd, newSessionFile);
		return newSessionFile;
	}

	/** Resolve the canonical default session directory for a cwd. */
	static getDefaultSessionDir(
		cwd: string,
		agentDir?: string,
		storage: SessionStorage = new FileSessionStorage(),
	): string {
		return computeDefaultSessionDir(cwd, storage, getSessionsDir(agentDir));
	}

	/**
	 * Start a fresh session at `cwd`.
	 *
	 * `sessionDir` pins where this session's files live. It is honoured for the
	 * life of the session: {@link moveTo} re-derives a cwd-encoded directory only
	 * when the current one sits inside a sessions root, so a pinned directory
	 * stays pinned across a cwd change rather than being redirected to the global
	 * sessions root.
	 */
	static create(
		cwd: string,
		sessionDir?: string,
		storage: SessionStorage = new FileSessionStorage(),
		options?: SessionManagerNoticeOptions,
	): SessionManager {
		const dir = sessionDir ?? SessionManager.getDefaultSessionDir(cwd, undefined, storage);
		const manager = new SessionManager(
			cwd,
			dir,
			true,
			storage,
			sessionDir !== undefined,
			options?.operatorNotices,
			options?.instrumentation,
			options?.writerLease === true,
		);
		manager.#resetToNewSession();
		manager.#startLifecycle("created");
		return manager;
	}

	/**
	 * Create a fresh empty session file in the default session directory for
	 * `cwd`, writing only the session header. The returned path can be passed to
	 * `setSessionFile` / `AgentSession.switchSession` when a caller explicitly
	 * needs a brand-new persisted session at a cwd-derived path.
	 */
	static createEmptySessionFile(cwd: string, storage: SessionStorage = new FileSessionStorage()): string {
		const sessionDir = SessionManager.getDefaultSessionDir(cwd, undefined, storage);
		const id = mintSessionId();
		const timestamp = nowIso();
		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id,
			timestamp,
			cwd: resolveSessionCwd(cwd),
		};
		const file = path.join(sessionDir, sessionFileName(`${fileSafeTimestamp(timestamp)}_${id}`));
		storage.writeTextSync(file, `${serializeTitleSlot({ updatedAt: timestamp })}${JSON.stringify(header)}\n`);
		return file;
	}

	/**
	 * Fork a session into the current project directory: copy history from another
	 * session file while creating a fresh session file in this sessionDir.
	 *
	 * `options.sessionFile` pins the new session's file path (default: an
	 * auto-named `<timestamp>_<id>.jsonl` in `sessionDir`). Callers that register
	 * the fork as a named agent (e.g. `/tan`) pass `<agentId>.jsonl` so the
	 * persisted-agent scan keys the agent by the same id the live ref uses.
	 */
	static async forkFrom(
		sourcePath: string,
		cwd: string,
		sessionDir?: string,
		storage: SessionStorage = new FileSessionStorage(),
		options?: {
			suppressBreadcrumb?: boolean;
			/** Pair outstanding calls from a live parent with aborted results in the fork. */
			repairInterruptedTail?: boolean;
			sessionFile?: string;
			operatorNotices?: OperatorNotices;
			instrumentation?: InstrumentationLevel;
			writerLease?: boolean;
		},
	): Promise<SessionManager> {
		const dir = sessionDir ?? SessionManager.getDefaultSessionDir(cwd, undefined, storage);
		const manager = new SessionManager(
			cwd,
			dir,
			true,
			storage,
			sessionDir !== undefined,
			options?.operatorNotices,
			options?.instrumentation,
			options?.writerLease === true,
		);
		// Do not point the terminal at a future fork while evidence validation or
		// JSONL publication can still fail. Keep the caller's last valid breadcrumb.
		const suppressBreadcrumb = options?.suppressBreadcrumb === true;
		manager.#suppressBreadcrumb = true;

		// forkFrom reads a transcript by pathname but derives its evidence
		// sidecar from that SAME name. A directly symlinked or hardlinked
		// transcript can therefore load somebody else's history and copy an
		// unrelated alias sidecar with matching artifact IDs. Refuse before
		// loading or reserving a destination; a hash of the wrong sidecar
		// would not prove that its bytes belong to this transcript.
		// An injected virtual SessionStorage may have no host file; retain
		// its existing loader error/success behavior on a truly absent path.
		try {
			const sourceStat = await fs.promises.lstat(sourcePath);
			if (sourceStat.isSymbolicLink() || (sourceStat.isFile() && sourceStat.nlink > 1)) {
				throw new Error("Cannot fork session: source transcript alias cannot establish artifact provenance");
			}
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}

		const sourceEntries = structuredClone(
			await loadEntriesFromFile(sourcePath, storage, { operatorNotices: options?.operatorNotices }),
		) as FileEntry[];
		await resolveBlobRefsInEntries(sourceEntries, new BlobStore(blobsDirForSessionDir(path.dirname(sourcePath))), {
			source: sourcePath,
			operatorNotices: options?.operatorNotices,
		});
		await migrateToCurrentVersion(sourceEntries);

		const sourceHeader = sourceEntries.find(entry => entry.type === "session") as SessionHeader | undefined;
		const history = sourceEntries.filter((entry): entry is SessionEntry => {
			if (!("parentId" in entry)) return false;
			return !isSessionIncarnationTelemetry(entry);
		});
		manager.#resetToNewSession(
			{
				parentSession: sourceHeader?.id,
				providerPromptCacheKey: sourceHeader?.providerPromptCacheKey ?? sourceHeader?.id,
			},
			options?.sessionFile,
		);
		// Copy all required local evidence before the new JSONL can be written;
		// forkFrom retains historic artifact://N links just like fork().
		const nextSessionFile = manager.getSessionFile();
		if (!nextSessionFile) throw new Error("Cannot fork session: destination unavailable");
		if (path.resolve(nextSessionFile) === path.resolve(sourcePath)) {
			throw new Error("Cannot fork session: destination must differ from source");
		}
		if (manager.#writerLeaseEnabled && manager.#usesFileSessionLease()) {
			manager.#setWriterLease(await acquireSessionLease(nextSessionFile), undefined);
		}
		try {
			await SessionManager.#copyForkArtifactEvidence(sourcePath, nextSessionFile, history, sourceHeader?.id);
			manager.#header.title = sourceHeader?.title;
			manager.#header.titleSource = sourceHeader?.titleSource;
			manager.#sessionName = manager.#header.title;
			manager.#titleSource = manager.#header.titleSource;
			manager.#titleUpdatedAt = nowIso();
			manager.#hasTitleSlot = true;
			manager.#applyEntries(manager.#header, history);
			if (options?.repairInterruptedTail) manager.#repairInterruptedTail();
			manager.sanitizeLoadedOpenAIResponsesReplayMetadata();
			manager.#startLifecycle("created");
			manager.#forceFileCreation = true;
			await manager.#rewriteAtomically();
		} catch (error) {
			await manager.#releaseWriterLease();
			throw error;
		}
		manager.#suppressBreadcrumb = suppressBreadcrumb;
		manager.#rememberBreadcrumb(manager.#cwd, nextSessionFile);
		return manager;
	}

	#repairInterruptedTail(): void {
		const paired = new Set<string>();
		for (const entry of this.getBranch().reverse()) {
			if (entry.type === "compaction" || entry.type === "branch_summary") return;
			if (entry.type !== "message") continue;
			const { message } = entry;
			if (message.role === "toolResult") {
				paired.add(message.toolCallId);
				continue;
			}
			if (message.role !== "assistant") return;
			for (const call of message.content) {
				if (call.type !== "toolCall" || paired.has(call.id)) continue;
				paired.add(call.id);
				const result: SessionEntry = {
					...this.#freshEntryFields(),
					type: "message",
					message: createInterruptedForkToolResult(call.id, call.name, Date.now()),
				};
				// Stage the entire batch for the fork's atomic write without opening an append writer.
				this.#entries.push(result);
				this.#index.insert(result);
			}
			return;
		}
	}

	/**
	 * Open a specific session file.
	 * @param sessionDir Optional dir for /new or /branch; defaults to the file's parent.
	 * @param options.initialCwd Cwd to use when the file is empty or missing.
	 */
	static async open(
		filePath: string,
		sessionDir?: string,
		storage: SessionStorage = new FileSessionStorage(),
		options?: SessionOpenOptions,
	): Promise<SessionManager> {
		if (options?.readOnly) {
			return SessionManager.#open(filePath, sessionDir, storage, options);
		}
		if (!options?.exclusiveOwner) {
			if (!options?.writerLease || !(storage instanceof FileSessionStorage)) {
				return SessionManager.#open(filePath, sessionDir, storage, options);
			}
			const lease = await acquireSessionLease(filePath);
			try {
				return await SessionManager.#open(filePath, sessionDir, storage, options, lease);
			} catch (error) {
				await lease.release();
				throw error;
			}
		}
		const resolved = path.resolve(filePath);
		const parent = path.dirname(resolved);
		await fs.promises.mkdir(parent, { recursive: true });
		const transcript = await fs.promises.realpath(resolved).catch(async error => {
			if (isEnoent(error)) return path.join(await fs.promises.realpath(parent), path.basename(resolved));
			throw error;
		});
		const directory = path.dirname(transcript);
		const expectedDirectory = await fs.promises.lstat(directory, { bigint: true });
		const owners = nativeOwnerDirectory(directory);
		await fs.promises.mkdir(owners, { recursive: true });
		// Stage and sync each candidate independently. A move scans only published
		// leases and their transitions, and publication still takes the move gate.
		const handle = await acquireFileLock(path.join(owners, path.basename(transcript)), {
			...NATIVE_OWNER_LOCK_OPTIONS,
			publishUnder: publish => publishNativeOwner(directory, expectedDirectory, publish),
		});
		let lease: SessionLeaseHandle | undefined;
		try {
			if (options.writerLease && storage instanceof FileSessionStorage) {
				lease = await acquireSessionLease(transcript);
			}
			if (options.requireNew && storage.existsStateSync(transcript) !== "absent") {
				throw new Error("A new launch grant requires a fresh child transcript");
			}
			const manager = await SessionManager.#open(transcript, sessionDir, storage, options, lease);
			manager.#exclusiveOwner = { handle };
			return manager;
		} catch (error) {
			await lease?.release();
			await handle.release();
			throw error;
		}
	}

	static async #open(
		filePath: string,
		sessionDir: string | undefined,
		storage: SessionStorage,
		options: SessionOpenOptions | undefined,
		lease?: SessionLeaseHandle,
	): Promise<SessionManager> {
		const readOnly = options?.readOnly === true;
		if (!readOnly) {
			await assertNotTerminalOwned(filePath);
		}
		const loaded = await loadSessionFile(filePath, storage, {
			operatorNotices: options?.operatorNotices,
			coolCompactedHistory: true,
		});
		const header = loaded.entries.find(entry => entry.type === "session") as SessionHeader | undefined;
		// Resume into the session's recorded cwd only when that directory still
		// exists. A deleted project dir would make the constructor's #cwd — and the
		// `setProjectDir` chdir interactive mode runs next — point at (and fail on)
		// a missing path, so fall back to the launch cwd and anchor /new and /branch
		// there too, keeping the resumed session where the user already is.
		const recordedCwd = header?.cwd ? resolveSessionCwd(header.cwd) : undefined;
		const recordedCwdUsable = !!recordedCwd && (await directoryExists(recordedCwd));
		const cwd = recordedCwdUsable ? recordedCwd : (options?.initialCwd ?? getProjectDir());
		const dir =
			sessionDir ??
			(recordedCwd && !recordedCwdUsable
				? SessionManager.getDefaultSessionDir(cwd, undefined, storage)
				: path.dirname(path.resolve(filePath)));
		const manager = new SessionManager(
			cwd,
			dir,
			!readOnly,
			storage,
			sessionDir !== undefined,
			options?.operatorNotices,
			options?.instrumentation,
			!readOnly && options?.writerLease === true,
			readOnly,
		);
		manager.#suppressBreadcrumb = readOnly || options?.suppressBreadcrumb === true;
		await manager.#switchToLoadedFile(path.resolve(filePath), loaded, lease, readOnly);
		return manager;
	}

	/**
	 * Lock-free peek for cold agent revival: returns the recorded working
	 * directory (session header) and the latest `session_init` contract (system
	 * prompt / tools / output schema) without reserving exclusive ownership. The
	 * caller must open the transcript exclusively before it attaches a native agent.
	 * Returns null when the file can't be read, and reports it first unless the file is
	 * simply absent, so an unreadable session is not silently a missing one;
	 * `init` is null for files written before `session_init` was recorded (no
	 * faithful contract to rebuild from).
	 */
	static async peekSessionInit(
		filePath: string,
		storage: SessionStorage = new FileSessionStorage(),
	): Promise<{
		cwd: string;
		init: {
			systemPrompt: string;
			task: string;
			tools: string[];
			outputSchema?: unknown;
			spawns?: string;
			readSummarize?: boolean;
			maxNestedSpawnDepth?: number;
		} | null;
	} | null> {
		let loaded: FileEntry[];
		try {
			loaded = await loadEntriesFromFile(filePath, storage);
		} catch (err) {
			// A session file that is not there is a normal miss and the caller says so. A file that IS
			// there and could not be loaded is a different fact, and returning the same null told the
			// user their session did not exist when it did.
			if (!isEnoent(err)) {
				logger.warn("Session file exists but could not be loaded; treating it as missing", {
					path: filePath,
					error: errorMessage(err),
				});
			}
			return null;
		}
		// A missing/empty file has no usable session — nothing to revive from.
		if (loaded.length === 0) return null;
		const header = loaded.find(entry => entry.type === "session") as SessionHeader | undefined;
		let init: {
			systemPrompt: string;
			task: string;
			tools: string[];
			outputSchema?: unknown;
			spawns?: string;
			readSummarize?: boolean;
			maxNestedSpawnDepth?: number;
		} | null = null;
		for (let index = loaded.length - 1; index >= 0; index--) {
			const entry = loaded[index];
			if (entry.type === "session_init") {
				init = {
					systemPrompt: entry.systemPrompt,
					task: entry.task,
					tools: entry.tools,
					outputSchema: entry.outputSchema,
					readSummarize: entry.readSummarize,
					spawns: entry.spawns,
					maxNestedSpawnDepth: entry.maxNestedSpawnDepth,
				};
				break;
			}
		}
		return { cwd: header?.cwd ?? getProjectDir(), init };
	}

	/** Continue the most recent session, or create a new one if none exists. */
	static async continueRecent(
		cwd: string,
		sessionDir?: string,
		storage: SessionStorage = new FileSessionStorage(),
		options?: SessionManagerNoticeOptions,
	): Promise<SessionManager> {
		const dir = sessionDir ?? SessionManager.getDefaultSessionDir(cwd, undefined, storage);
		const resolvedCwd = resolveSessionCwd(cwd);
		const breadcrumb = await readTerminalBreadcrumbEntry();
		let chosenSession: string | null | undefined;

		// A crumb naming another profile's transcript is written by a pre-isolation build. Following it
		// would continue that profile's session under this one's settings, and the moved-project branch
		// below would relocate the file into this profile. `--continue` stays inside the active profile.
		if (breadcrumb && !foreignSessionFileProfile(breadcrumb.sessionFile)) {
			// A fresh `/new` boundary whose JSONL was never materialized (lazy
			// new-session persistence, then a process exit before any assistant
			// output). Honor the boundary: start fresh rather than falling back to
			// findMostRecentSession(), which would resurrect the pre-`/new`
			// transcript. A materialized (or genuinely stale/deleted) crumb reports
			// exists=false only when fresh, so this never masks a real stale crumb.
			if (
				breadcrumb.fresh &&
				!breadcrumb.exists &&
				(!sessionDir || pathIsWithin(dir, path.dirname(breadcrumb.sessionFile)))
			) {
				const manager = new SessionManager(
					cwd,
					dir,
					true,
					storage,
					sessionDir !== undefined,
					options?.operatorNotices,
					options?.instrumentation,
					options?.writerLease === true,
				);
				manager.#resetToNewSession();
				manager.#startLifecycle("created");
				return manager;
			}
			// Recover stale crumbs: an agent open (pre-fix) may have pointed this
			// terminal's breadcrumb at an artifact child; resume the parent instead.
			breadcrumb.sessionFile = resolveBreadcrumbToInteractiveRoot(breadcrumb.sessionFile);
			const breadcrumbCwd = resolveSessionCwd(breadcrumb.cwd);
			if (breadcrumbCwd === resolvedCwd) {
				if (!sessionDir || pathIsWithin(dir, breadcrumb.sessionFile)) {
					chosenSession = breadcrumb.sessionFile;
				}
			} else {
				// The terminal's last session started in a different cwd. If that cwd is
				// gone (worktree move/rename) and this location has no sessions of its
				// own, re-root the moved session here instead of starting fresh. When an
				// explicit sessionDir is reused across the move, the stale breadcrumb file
				// may be the newest entry there; prefer a genuine current-cwd session.
				let newestInTargetDir = await findMostRecentSession(dir, storage);
				const breadcrumbFile = path.resolve(breadcrumb.sessionFile);
				// `=== "absent"` because "missing" here means the worktree was moved or renamed, and
				// that conclusion RE-ROOTS a session into a different directory. `existsSync` answered
				// `false` for a cwd that exists and cannot be reached (an unmounted network project, a
				// directory whose permissions changed), so a temporarily unavailable project read as a
				// deleted one and the terminal's session was adopted somewhere else. Not knowing is not
				// the same as gone.
				const breadcrumbCwdMissing = pathStateSync(breadcrumbCwd) === "absent";
				const newestIsBreadcrumb = newestInTargetDir ? path.resolve(newestInTargetDir) === breadcrumbFile : false;
				let currentProjectAlreadyHasSession = false;

				if (breadcrumbCwdMissing && newestIsBreadcrumb) {
					const localSession = (await SessionManager.list(cwd, dir, storage)).find(
						session =>
							path.resolve(session.path) !== breadcrumbFile &&
							session.cwd &&
							resolveSessionCwd(session.cwd) === resolvedCwd,
					);
					if (localSession) {
						newestInTargetDir = localSession.path;
						currentProjectAlreadyHasSession = true;
					}
				}

				const candidateForMove =
					breadcrumbCwdMissing &&
					(newestInTargetDir === null || (newestIsBreadcrumb && !currentProjectAlreadyHasSession));
				// Absence of the recorded cwd is not a move: deleted, unmounted, and
				// offline paths also fail existsSync. Only re-root when the continue
				// cwd is the same directory inode the breadcrumb recorded — a rename.
				const looksLikeMovedProject =
					candidateForMove && hasPositiveMovedProjectEvidence(breadcrumb.cwdIdentity, resolvedCwd);
				if (looksLikeMovedProject) {
					logger.warn("Re-rooting moved session", { from: breadcrumbCwd, to: resolvedCwd });
					// Anchor at the gone breadcrumb cwd so the moveTo below relocates the
					// session: open() now falls back to the launch cwd for a missing
					// recorded cwd, which would no-op moveTo when it equals `cwd`.
					const manager = await SessionManager.open(breadcrumb.sessionFile, undefined, storage, {
						initialCwd: breadcrumbCwd,
						operatorNotices: options?.operatorNotices,
						instrumentation: options?.instrumentation,
						writerLease: options?.writerLease,
					});
					try {
						await manager.moveTo(cwd, sessionDir);
					} catch (error) {
						await manager.close();
						throw error;
					}
					return manager;
				}
				if (candidateForMove) {
					logger.warn(
						"Not relocating session: project directory is unavailable and there is no evidence it moved here",
						{ from: breadcrumbCwd, to: resolvedCwd },
					);
				}

				chosenSession = newestInTargetDir;
			}
		}

		if (chosenSession === undefined) chosenSession = await findMostRecentSession(dir, storage);

		const manager = new SessionManager(
			cwd,
			dir,
			true,
			storage,
			sessionDir !== undefined,
			options?.operatorNotices,
			options?.instrumentation,
			options?.writerLease === true,
		);
		if (chosenSession) await manager.setSessionFile(chosenSession);
		else {
			manager.#resetToNewSession();
			manager.#startLifecycle("created");
		}
		return manager;
	}

	/** Create an in-memory session (no file persistence). */
	static inMemory(
		cwd: string = getProjectDir(),
		storage: SessionStorage = new MemorySessionStorage(),
	): SessionManager {
		const manager = new SessionManager(cwd, "", false, storage);
		manager.#resetToNewSession();
		return manager;
	}

	/**
	 * List sessions for a project directory.
	 * @param sessionDir Optional dir; defaults to the cwd-derived dir.
	 */
	static async list(
		cwd: string,
		sessionDir?: string,
		storage: SessionStorage = new FileSessionStorage(),
	): Promise<SessionInfo[]> {
		const dir = sessionDir ?? SessionManager.getDefaultSessionDir(cwd, undefined, storage);
		return listSessions(dir, storage);
	}

	/** List all sessions across all project directories. */
	static listAll(storage: SessionStorage = new FileSessionStorage()): Promise<SessionInfo[]> {
		return listAllSessions(storage);
	}
}

function cleanTitle(raw: string): string {
	return raw
		.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
		.replace(/ +/g, " ")
		.trim();
}

/**
 * If the current session was created by `/move` and contains no real
 * user/assistant messages, delete it so empty move sessions don't accumulate.
 */
export async function cleanupEmptyMoveSession(
	sessionManager: SessionManager,
	movedFromEmptySessionFile: string | undefined,
): Promise<void> {
	const sessionFile = sessionManager.getSessionFile();
	if (!sessionFile || !movedFromEmptySessionFile) return;
	if (path.resolve(sessionFile) !== path.resolve(movedFromEmptySessionFile)) return;
	const entries = sessionManager.getEntries();
	const hasRealMessages = entries.some(
		e => e.type === "message" && (e.message.role === "user" || e.message.role === "assistant"),
	);
	if (hasRealMessages) return;
	// The same question the draft-only drop asks: this session having no real
	// messages says nothing about the turns another window appended to the file it
	// created. A `/move` session is a fresh file and therefore the newest one in its
	// directory, which is exactly the file the other window resumes.
	if (await sessionManager.holdsForeignEntries()) return;
	try {
		await sessionManager.dropSession(sessionFile);
	} catch (err) {
		logger.warn("Failed to clean up empty move session", { sessionFile, error: String(err) });
	}
}
