// `crypto.randomUUID` off the global WebCrypto object rather than `node:crypto`. This module is on
// the launch path (`dirs.ts` locks with it), and importing `node:crypto` for one identifier cost
// about 4ms of module evaluation before the first frame reached the terminal. The global is the
// same generator, present on Bun 1.3 and Node 22 without an import.
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { isEnoent } from "./fs-error";
import { tryParseJson } from "./json";
import * as logger from "./logger";
import { getProcessStartIdentity, isProcessInstanceAlive } from "./process-liveness";
import { sleepSync } from "./sleep";
import { escapeTerminalText } from "./terminal-safe";
import { isRecord } from "./type-guards";

export interface FileLockOptions {
	/** Cancel asynchronous acquisition without interrupting release. */
	signal?: AbortSignal;
	staleMs?: number;
	retries?: number;
	retryDelayMs?: number;
	/** Maximum time an async queue may make no progress, separate from filesystem retries. */
	queueWaitMs?: number;
	/** Async filesystem wait budget after the local turn starts. Replaces the attempt count when set. */
	contentionTimeoutMs?: number;
	/** Non-secret labels for the asynchronous transaction, used only on a stall. */
	queueContext?: { owner?: string; site: string };
	/** For async locks, run validated publication under a caller's guard. Await and return the callback once. */
	publishUnder?: <T>(publish: () => Promise<T>) => Promise<T>;
}

/** An exclusive advisory lock handle. Releasing an already-released handle is idempotent and safe. */
export interface FileLockHandle {
	release(): Promise<void>;
}

type FilesystemLockOptions = Required<Pick<FileLockOptions, "staleMs" | "retries" | "retryDelayMs">>;

const DEFAULT_OPTIONS: FilesystemLockOptions = {
	staleMs: 10_000,
	retries: 50,
	retryDelayMs: 100,
};

function queueWaitBudget({ retries, retryDelayMs }: FilesystemLockOptions): number {
	return retries * Math.max(retryDelayMs, 1);
}

export const DEFAULT_FILE_LOCK_QUEUE_WAIT_MS = queueWaitBudget(DEFAULT_OPTIONS);

/** A same-process lock queue made no progress within its wait budget. */
export class FileLockQueueTimeoutError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "FileLockQueueTimeoutError";
	}
}

/** Maximum time an interrupted legacy creator gets to publish its owner record. */
const OWNER_INFO_GRACE_MS = 1_000;
const MAX_OWNER_INFO_BYTES = 4_096;
const RESTORE_ATTEMPTS = 200;
const LOCK_INFO_VERSION = 1;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

interface FileIdentity {
	dev: number;
	ino: number;
	birthtimeMs: number;
}

interface LockInfo {
	version: typeof LOCK_INFO_VERSION;
	pid: number;
	timestamp: number;
	token: string;
	processIdentity: string | null;
}

interface LockObservation {
	kind: "valid" | "invalid" | "ownerless" | "unsafe";
	directoryIdentity: FileIdentity;
	directoryMtimeMs: number;
	directoryCtimeMs: number;
	infoIdentity?: FileIdentity;
	info?: LockInfo;
}

interface LockLease {
	token: string;
	directoryIdentity: FileIdentity;
	infoIdentity: FileIdentity;
}

type ProcessInstanceVerifier = (pid: number, expectedIdentity: string | null) => boolean;

type RemovalAuthorization =
	| { kind: "owner"; lease: LockLease }
	| { kind: "stale"; staleMs: number; isOwnerAlive?: ProcessInstanceVerifier };

type RetireResult = "removed" | "changed" | "busy" | "not-authorized" | "abandoned" | { accessError: unknown };

function identityOf(stat: fsSync.Stats): FileIdentity {
	return { dev: stat.dev, ino: stat.ino, birthtimeMs: stat.birthtimeMs };
}

function sameIdentity(left: FileIdentity, right: FileIdentity): boolean {
	return left.dev === right.dev && left.ino === right.ino && left.birthtimeMs === right.birthtimeMs;
}

function sameObservationIdentity(left: LockObservation, right: LockObservation): boolean {
	if (!sameIdentity(left.directoryIdentity, right.directoryIdentity)) return false;
	if (left.infoIdentity === undefined || right.infoIdentity === undefined) {
		return left.infoIdentity === right.infoIdentity;
	}
	return sameIdentity(left.infoIdentity, right.infoIdentity);
}

function isLockInfo(value: unknown): value is LockInfo {
	if (!isRecord(value)) return false;
	const info = value as Record<string, unknown>;
	const keys = Object.keys(info).sort();
	if (keys.join("\0") !== "pid\0processIdentity\0timestamp\0token\0version") return false;
	return (
		info.version === LOCK_INFO_VERSION &&
		typeof info.pid === "number" &&
		Number.isSafeInteger(info.pid) &&
		info.pid > 0 &&
		info.pid <= 0x7fffffff &&
		typeof info.timestamp === "number" &&
		Number.isSafeInteger(info.timestamp) &&
		info.timestamp >= 0 &&
		typeof info.token === "string" &&
		UUID_PATTERN.test(info.token) &&
		(info.processIdentity === null ||
			(typeof info.processIdentity === "string" &&
				info.processIdentity.length > 0 &&
				info.processIdentity.length <= 512 &&
				!/[\u0000-\u001f\u007f-\u009f]/u.test(info.processIdentity)))
	);
}

function getLockPath(filePath: string): string {
	return `${filePath}.lock`;
}

function getTransitionPath(lockPath: string): string {
	return `${lockPath}.transition`;
}

function getRetirementSlot(lockPath: string, token: string): string {
	return `${lockPath}.retired-${token}`;
}

function retirementSlotExistsSync(lockPath: string, token: string): boolean {
	try {
		return isPlainDirectory(fsSync.lstatSync(getRetirementSlot(lockPath, token)));
	} catch (error) {
		if (isEnoent(error)) return false;
		throw error;
	}
}

async function retirementSlotExists(lockPath: string, token: string): Promise<boolean> {
	try {
		return isPlainDirectory(await fs.lstat(getRetirementSlot(lockPath, token)));
	} catch (error) {
		if (isEnoent(error)) return false;
		throw error;
	}
}

function buildLockInfo(token: string): LockInfo {
	return {
		version: LOCK_INFO_VERSION,
		pid: process.pid,
		timestamp: Date.now(),
		token,
		processIdentity: getProcessStartIdentity(process.pid),
	};
}

function validateOptions(options: FileLockOptions): FilesystemLockOptions {
	const opts = { ...DEFAULT_OPTIONS, ...options };
	if (!(opts.staleMs >= 0) || Number.isNaN(opts.staleMs)) {
		throw new TypeError("file-lock: staleMs must be a non-negative number");
	}
	if (!Number.isSafeInteger(opts.retries) || opts.retries < 1) {
		throw new TypeError("file-lock: retries must be a positive safe integer");
	}
	if (!Number.isFinite(opts.retryDelayMs) || opts.retryDelayMs < 0) {
		throw new TypeError("file-lock: retryDelayMs must be a finite non-negative number");
	}
	if (options.queueWaitMs !== undefined && (!Number.isSafeInteger(options.queueWaitMs) || options.queueWaitMs < 1)) {
		throw new TypeError("file-lock: queueWaitMs must be a positive safe integer");
	}
	if (
		options.contentionTimeoutMs !== undefined &&
		(!Number.isSafeInteger(options.contentionTimeoutMs) || options.contentionTimeoutMs < 1)
	) {
		throw new TypeError("file-lock: contentionTimeoutMs must be a positive safe integer");
	}
	return opts;
}

async function inspectParent(filePath: string): Promise<FileIdentity> {
	const stat = await fs.lstat(path.dirname(filePath));
	if (!isPlainDirectory(stat)) {
		throw new Error(`file-lock: unsafe parent directory for ${escapeTerminalText(filePath)}`);
	}
	return identityOf(stat);
}

function inspectParentSync(filePath: string): FileIdentity {
	const stat = fsSync.lstatSync(path.dirname(filePath));
	if (!isPlainDirectory(stat)) {
		throw new Error(`file-lock: unsafe parent directory for ${escapeTerminalText(filePath)}`);
	}
	return identityOf(stat);
}

async function assertParentIdentity(filePath: string, expected: FileIdentity): Promise<void> {
	if (!sameIdentity(await inspectParent(filePath), expected)) {
		throw new Error(`file-lock: parent directory changed while locking ${escapeTerminalText(filePath)}`);
	}
}

function assertParentIdentitySync(filePath: string, expected: FileIdentity): void {
	if (!sameIdentity(inspectParentSync(filePath), expected)) {
		throw new Error(`file-lock: parent directory changed while locking ${escapeTerminalText(filePath)}`);
	}
}

function parseOwnerBytes(bytes: Buffer): LockInfo | null {
	// Two failure modes, kept apart. The decoder is `fatal`, so a lock file holding
	// bytes that are not UTF-8 THROWS and only the decode needs guarding; the JSON
	// half goes through `tryParseJson`, which is this package's one owner of
	// "parse it or give me null". Writing that try/catch out again here is how a
	// second, slightly different answer to the same question gets into the tree.
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return null;
	}
	const parsed = tryParseJson(text);
	return isLockInfo(parsed) ? parsed : null;
}

/** Both inspect twins state what they saw through this one shape; `infoIdentity` and `info` only when observed. */
function observe(
	kind: LockObservation["kind"],
	directoryStat: fsSync.Stats,
	directoryIdentity: FileIdentity,
	infoIdentity?: FileIdentity,
	info?: LockInfo,
): LockObservation {
	const observation: LockObservation = {
		kind,
		directoryIdentity,
		directoryMtimeMs: directoryStat.mtimeMs,
		directoryCtimeMs: directoryStat.ctimeMs,
	};
	if (infoIdentity) observation.infoIdentity = infoIdentity;
	if (info) observation.info = info;
	return observation;
}

function isPlainDirectory(stat: fsSync.Stats): boolean {
	return stat.isDirectory() && !stat.isSymbolicLink();
}

/** What the `info` file's lstat alone rules out before it is opened; `null` when it is worth opening. */
function classifyInfoStat(infoStat: fsSync.Stats): "unsafe" | "invalid" | null {
	if (!infoStat.isFile() || infoStat.isSymbolicLink() || infoStat.nlink !== 1) return "unsafe";
	if (infoStat.size < 1 || infoStat.size > MAX_OWNER_INFO_BYTES) return "invalid";
	return null;
}

/** The opened descriptor is the single-linked regular file the lstat described. */
function openedInfoMatches(openedStat: fsSync.Stats, infoStat: fsSync.Stats, infoIdentity: FileIdentity): boolean {
	return (
		openedStat.isFile() &&
		openedStat.nlink === 1 &&
		openedStat.size === infoStat.size &&
		sameIdentity(identityOf(openedStat), infoIdentity)
	);
}

/** The read covered the whole file and the file is still the one opened. */
function readInfoMatches(
	bytesRead: number,
	finalStat: fsSync.Stats,
	infoStat: fsSync.Stats,
	infoIdentity: FileIdentity,
): boolean {
	return (
		bytesRead === infoStat.size &&
		finalStat.size === infoStat.size &&
		sameIdentity(identityOf(finalStat), infoIdentity)
	);
}

function ownerObservation(
	bytes: Buffer,
	directoryStat: fsSync.Stats,
	directoryIdentity: FileIdentity,
	infoIdentity: FileIdentity,
): LockObservation {
	const info = parseOwnerBytes(bytes);
	return info
		? observe("valid", directoryStat, directoryIdentity, infoIdentity, info)
		: observe("invalid", directoryStat, directoryIdentity, infoIdentity);
}

async function inspectLockDirectory(lockPath: string): Promise<LockObservation | null> {
	let directoryStat: fsSync.Stats;
	try {
		directoryStat = await fs.lstat(lockPath);
	} catch (error) {
		if (isEnoent(error)) return null;
		throw error;
	}
	const directoryIdentity = identityOf(directoryStat);
	if (!isPlainDirectory(directoryStat)) return observe("unsafe", directoryStat, directoryIdentity);

	const infoPath = path.join(lockPath, "info");
	let infoStat: fsSync.Stats;
	try {
		infoStat = await fs.lstat(infoPath);
	} catch (error) {
		if (isEnoent(error)) return observe("ownerless", directoryStat, directoryIdentity);
		throw error;
	}
	const infoIdentity = identityOf(infoStat);
	const ruledOut = classifyInfoStat(infoStat);
	if (ruledOut) return observe(ruledOut, directoryStat, directoryIdentity, infoIdentity);

	let handle: fs.FileHandle | undefined;
	try {
		handle = await fs.open(infoPath, fsSync.constants.O_RDONLY | (fsSync.constants.O_NOFOLLOW ?? 0));
		const openedStat = await handle.stat();
		if (!openedInfoMatches(openedStat, infoStat, infoIdentity)) {
			return observe("unsafe", directoryStat, directoryIdentity, infoIdentity);
		}
		const bytes = Buffer.allocUnsafe(infoStat.size + 1);
		const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
		const finalStat = await handle.stat();
		if (!readInfoMatches(bytesRead, finalStat, infoStat, infoIdentity)) {
			return observe("unsafe", directoryStat, directoryIdentity, infoIdentity);
		}
		return ownerObservation(bytes.subarray(0, bytesRead), directoryStat, directoryIdentity, infoIdentity);
	} catch {
		return observe("unsafe", directoryStat, directoryIdentity, infoIdentity);
	} finally {
		await handle?.close().catch(() => {});
	}
}

function inspectLockDirectorySync(lockPath: string): LockObservation | null {
	let directoryStat: fsSync.Stats;
	try {
		directoryStat = fsSync.lstatSync(lockPath);
	} catch (error) {
		if (isEnoent(error)) return null;
		throw error;
	}
	const directoryIdentity = identityOf(directoryStat);
	if (!isPlainDirectory(directoryStat)) return observe("unsafe", directoryStat, directoryIdentity);

	const infoPath = path.join(lockPath, "info");
	let infoStat: fsSync.Stats;
	try {
		infoStat = fsSync.lstatSync(infoPath);
	} catch (error) {
		if (isEnoent(error)) return observe("ownerless", directoryStat, directoryIdentity);
		throw error;
	}
	const infoIdentity = identityOf(infoStat);
	const ruledOut = classifyInfoStat(infoStat);
	if (ruledOut) return observe(ruledOut, directoryStat, directoryIdentity, infoIdentity);

	let fd: number | undefined;
	try {
		fd = fsSync.openSync(infoPath, fsSync.constants.O_RDONLY | (fsSync.constants.O_NOFOLLOW ?? 0));
		const openedStat = fsSync.fstatSync(fd);
		if (!openedInfoMatches(openedStat, infoStat, infoIdentity)) {
			return observe("unsafe", directoryStat, directoryIdentity, infoIdentity);
		}
		const bytes = Buffer.allocUnsafe(infoStat.size + 1);
		const bytesRead = fsSync.readSync(fd, bytes, 0, bytes.length, 0);
		const finalStat = fsSync.fstatSync(fd);
		if (!readInfoMatches(bytesRead, finalStat, infoStat, infoIdentity)) {
			return observe("unsafe", directoryStat, directoryIdentity, infoIdentity);
		}
		return ownerObservation(bytes.subarray(0, bytesRead), directoryStat, directoryIdentity, infoIdentity);
	} catch {
		return observe("unsafe", directoryStat, directoryIdentity, infoIdentity);
	} finally {
		closeObservedInfoSync(fd);
	}
}

/** Synchronous twin of `handle?.close().catch(() => {})` for the descriptor an observation read. */
function closeObservedInfoSync(fd: number | undefined): void {
	if (fd === undefined) return;
	try {
		fsSync.closeSync(fd);
	} catch {
		// The observation is already complete; close errors do not authorize mutation.
	}
}

/**
 * Tokens of locks this process published, then failed to hand off or remove. The live PID alone
 * cannot prove that these locks are abandoned. Only this process can record that it gave up a
 * lease and recover that lock without waiting for the process to exit.
 */
const abandonedOwnTokens = new Set<string>();
const abandonedOwnTransitionKeys = new Set<string>();

function transitionIdentityKey(identity: FileIdentity): string {
	return `${identity.dev}:${identity.ino}:${identity.birthtimeMs}`;
}

function sleepMs(ms: number): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, ms);
	return promise;
}

const RELEASE_STEPS = [
	"inspect-lock",
	"claim-transition",
	"verify-transition",
	"detach-transition",
	"restore-transition",
	"remove-transition",
	"settle-transition",
	"retry-delay",
] as const;

type ReleaseStep = (typeof RELEASE_STEPS)[number];

type ReleaseStepTotals = Record<ReleaseStep, number>;

interface ReleaseDiagnostics {
	releaseAgeMs: number;
	releaseAttempts: number;
	releaseStep: ReleaseStep | "completed";
	releaseStepElapsedMs: number;
	stepMs: ReleaseStepTotals;
}

type RetirementState = "probing" | "mutating" | "detached" | "abandoned";

interface ReleaseRetirement {
	readonly slot: string;
	readonly directory: string;
	readonly beginSharedMutation: () => boolean;
	readonly endSharedMutation: () => void;
	readonly markDetached: () => void;
	readonly isAbandoned: () => boolean;
	state: RetirementState;
	pendingDetach?: FileIdentity;
	detached: boolean;
}

interface ReleaseTrace {
	readonly startedAt: number;
	readonly deadline: number;
	attempts: number;
	step: ReleaseStep | null;
	stepStartedAt: number;
	readonly stepMs: ReleaseStepTotals;
	budgetExpired: boolean;
	claimedTransition?: FileIdentity;
	lastAccessError?: unknown;
	retirement?: ReleaseRetirement;
}

function emptyReleaseStepTotals(): ReleaseStepTotals {
	return {
		"inspect-lock": 0,
		"claim-transition": 0,
		"verify-transition": 0,
		"detach-transition": 0,
		"restore-transition": 0,
		"remove-transition": 0,
		"settle-transition": 0,
		"retry-delay": 0,
	};
}

function createReleaseTrace(deadline: number): ReleaseTrace {
	const startedAt = performance.now();
	return {
		startedAt,
		deadline,
		attempts: 0,
		step: null,
		stepStartedAt: startedAt,
		stepMs: emptyReleaseStepTotals(),
		budgetExpired: false,
	};
}

async function runReleaseStep<T>(trace: ReleaseTrace | undefined, step: ReleaseStep, op: () => Promise<T>): Promise<T> {
	if (!trace) return op();
	const previousStep = trace.step;
	const previousStartedAt = trace.stepStartedAt;
	const startedAt = performance.now();
	trace.step = step;
	trace.stepStartedAt = startedAt;
	try {
		return await op();
	} finally {
		trace.stepMs[step] += performance.now() - startedAt;
		trace.step = previousStep;
		trace.stepStartedAt = previousStartedAt;
	}
}

function runReleaseStepSync<T>(trace: ReleaseTrace | undefined, step: ReleaseStep, op: () => T): T {
	if (!trace) return op();
	const previousStep = trace.step;
	const previousStartedAt = trace.stepStartedAt;
	const startedAt = performance.now();
	trace.step = step;
	trace.stepStartedAt = startedAt;
	try {
		return op();
	} finally {
		trace.stepMs[step] += performance.now() - startedAt;
		trace.step = previousStep;
		trace.stepStartedAt = previousStartedAt;
	}
}

function snapshotReleaseDiagnostics(trace: ReleaseTrace, now = performance.now()): ReleaseDiagnostics {
	const activeElapsed = trace.step !== null ? Math.max(0, now - trace.stepStartedAt) : 0;
	const stepMs = emptyReleaseStepTotals();
	for (const step of RELEASE_STEPS) {
		const inFlight = trace.step === step ? activeElapsed : 0;
		stepMs[step] = Math.round(trace.stepMs[step] + inFlight);
	}
	return {
		releaseAgeMs: Math.round(Math.max(0, now - trace.startedAt)),
		releaseAttempts: trace.attempts,
		releaseStep: trace.step ?? "completed",
		releaseStepElapsedMs: Math.round(activeElapsed),
		stepMs,
	};
}

function observationIsStale(
	observation: LockObservation,
	_staleMs: number,
	now: number,
	isOwnerAlive: ProcessInstanceVerifier = isProcessInstanceAlive,
): boolean {
	if (observation.kind === "valid" && observation.info) {
		if (observation.info.pid === process.pid && abandonedOwnTokens.has(observation.info.token)) return true;
		// Wall age never proves abandonment. A long-running live critical
		// section remains exclusive until its exact process incarnation is
		// proven dead or reused.
		return !isOwnerAlive(observation.info.pid, observation.info.processIdentity);
	}
	if (observation.kind === "ownerless" || observation.kind === "invalid") {
		return now - observation.directoryMtimeMs > OWNER_INFO_GRACE_MS;
	}
	return false;
}

async function readLockInfo(lockPath: string): Promise<LockInfo | null> {
	const observation = await inspectLockDirectory(lockPath);
	return observation?.kind === "valid" ? (observation.info ?? null) : null;
}

function readLockInfoSync(lockPath: string): LockInfo | null {
	const observation = inspectLockDirectorySync(lockPath);
	return observation?.kind === "valid" ? (observation.info ?? null) : null;
}

async function isLockStale(lockPath: string, staleMs: number): Promise<boolean> {
	const observation = await inspectLockDirectory(lockPath);
	return observation !== null && observationIsStale(observation, staleMs, Date.now());
}

function isLockStaleSync(lockPath: string, staleMs: number): boolean {
	const observation = inspectLockDirectorySync(lockPath);
	return observation !== null && observationIsStale(observation, staleMs, Date.now());
}

async function directoryHasOnlyInfo(directoryPath: string, hasInfo: boolean): Promise<boolean> {
	const directory = await fs.opendir(directoryPath);
	let count = 0;
	for await (const entry of directory) {
		count += 1;
		if (count > 1 || entry.name !== "info" || !hasInfo) return false;
	}
	return count === (hasInfo ? 1 : 0);
}

function directoryHasOnlyInfoSync(directoryPath: string, hasInfo: boolean): boolean {
	const directory = fsSync.opendirSync(directoryPath);
	try {
		let count = 0;
		while (true) {
			const entry = directory.readSync();
			if (entry === null) break;
			count += 1;
			if (count > 1 || entry.name !== "info" || !hasInfo) return false;
		}
		return count === (hasInfo ? 1 : 0);
	} finally {
		directory.closeSync();
	}
}

async function removeObservedDirectory(
	directoryPath: string,
	expected: LockObservation,
	retirement?: ReleaseRetirement,
): Promise<void> {
	const parentIdentity = await inspectParent(directoryPath);
	const current = await inspectLockDirectory(directoryPath);
	if (current === null || !sameObservationIdentity(current, expected) || current.kind === "unsafe") {
		throw new Error("file-lock: refusing to remove a directory whose identity changed");
	}
	const hasInfo = expected.infoIdentity !== undefined;
	if (!(await directoryHasOnlyInfo(directoryPath, hasInfo))) {
		throw new Error("file-lock: refusing to remove a lock directory with unexpected entries");
	}
	if (hasInfo) {
		const currentInfo = await fs.lstat(path.join(directoryPath, "info"));
		if (currentInfo.nlink !== 1 || !sameIdentity(identityOf(currentInfo), expected.infoIdentity!)) {
			throw new Error("file-lock: refusing to unlink owner info whose identity changed");
		}
		await assertParentIdentity(directoryPath, parentIdentity);
		if (retirement && !retirement.beginSharedMutation()) return;
		try {
			await fs.unlink(path.join(directoryPath, "info"));
			if (expected.info?.pid === process.pid) abandonedOwnTokens.delete(expected.info.token);
		} finally {
			retirement?.endSharedMutation();
		}
	}
	if (retirement?.isAbandoned()) return;
	await assertParentIdentity(directoryPath, parentIdentity);
	if (retirement && hasInfo) {
		// Once info is gone, an abandoned cleanup leaves an ownerless transition
		// for normal recovery. Never rmdir a different directory at that path.
		const directory = await fs.lstat(directoryPath);
		if (!isPlainDirectory(directory) || !sameIdentity(identityOf(directory), expected.directoryIdentity)) {
			throw new Error("file-lock: refusing to remove a directory whose identity changed");
		}
	}
	if (retirement && !retirement.beginSharedMutation()) return;
	try {
		await fs.rmdir(directoryPath);
		abandonedOwnTransitionKeys.delete(transitionIdentityKey(expected.directoryIdentity));
	} finally {
		retirement?.endSharedMutation();
	}
	await assertParentIdentity(directoryPath, parentIdentity);
}

function removeObservedDirectorySync(directoryPath: string, expected: LockObservation): void {
	const parentIdentity = inspectParentSync(directoryPath);
	const current = inspectLockDirectorySync(directoryPath);
	if (current === null || !sameObservationIdentity(current, expected) || current.kind === "unsafe") {
		throw new Error("file-lock: refusing to remove a directory whose identity changed");
	}
	const hasInfo = expected.infoIdentity !== undefined;
	if (!directoryHasOnlyInfoSync(directoryPath, hasInfo)) {
		throw new Error("file-lock: refusing to remove a lock directory with unexpected entries");
	}
	if (hasInfo) {
		const currentInfo = fsSync.lstatSync(path.join(directoryPath, "info"));
		if (currentInfo.nlink !== 1 || !sameIdentity(identityOf(currentInfo), expected.infoIdentity!)) {
			throw new Error("file-lock: refusing to unlink owner info whose identity changed");
		}
		assertParentIdentitySync(directoryPath, parentIdentity);
		fsSync.unlinkSync(path.join(directoryPath, "info"));
		if (expected.info?.pid === process.pid) abandonedOwnTokens.delete(expected.info.token);
	}
	assertParentIdentitySync(directoryPath, parentIdentity);
	fsSync.rmdirSync(directoryPath);
	abandonedOwnTransitionKeys.delete(transitionIdentityKey(expected.directoryIdentity));
	assertParentIdentitySync(directoryPath, parentIdentity);
}

async function restoreTransition(
	lockPath: string,
	expected: LockObservation,
	deadline?: number,
	retirement?: ReleaseRetirement,
): Promise<boolean> {
	const transitionPath = getTransitionPath(lockPath);
	const parentIdentity = await inspectParent(lockPath);
	for (let attempt = 0; attempt < RESTORE_ATTEMPTS; attempt++) {
		if (attempt > 0 && deadline !== undefined && Date.now() >= deadline) return false;
		const transition = await inspectLockDirectory(transitionPath);
		if (transition === null) return false;
		if (!sameObservationIdentity(transition, expected)) return false;
		try {
			await assertParentIdentity(lockPath, parentIdentity);
			if (retirement && !retirement.beginSharedMutation()) return false;
			try {
				await fs.rename(transitionPath, lockPath);
			} finally {
				retirement?.endSharedMutation();
			}
			if (retirement?.isAbandoned()) return false;
			await assertParentIdentity(lockPath, parentIdentity);
			const restored = await inspectLockDirectory(lockPath);
			return restored !== null && sameObservationIdentity(restored, expected);
		} catch (error) {
			if (retirement?.isAbandoned()) return false;
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT") return false;
			if (isWindowsRetirementAccessConflict(error)) {
				if (attempt + 1 === RESTORE_ATTEMPTS || (deadline !== undefined && Date.now() >= deadline)) {
					throw error;
				}
			} else if (code !== "EEXIST" && code !== "ENOTEMPTY") {
				throw error;
			}
			if (deadline !== undefined && Date.now() >= deadline) return false;
			await sleepMs(1);
		}
	}
	return false;
}

function restoreTransitionSync(lockPath: string, expected: LockObservation, deadline?: number): boolean {
	const transitionPath = getTransitionPath(lockPath);
	const parentIdentity = inspectParentSync(lockPath);
	for (let attempt = 0; attempt < RESTORE_ATTEMPTS; attempt++) {
		if (attempt > 0 && deadline !== undefined && Date.now() >= deadline) return false;
		const transition = inspectLockDirectorySync(transitionPath);
		if (transition === null) return false;
		if (!sameObservationIdentity(transition, expected)) return false;
		try {
			assertParentIdentitySync(lockPath, parentIdentity);
			fsSync.renameSync(transitionPath, lockPath);
			assertParentIdentitySync(lockPath, parentIdentity);
			const restored = inspectLockDirectorySync(lockPath);
			return restored !== null && sameObservationIdentity(restored, expected);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT") return false;
			if (isWindowsRetirementAccessConflict(error)) {
				if (attempt + 1 === RESTORE_ATTEMPTS || (deadline !== undefined && Date.now() >= deadline)) {
					throw error;
				}
			} else if (code !== "EEXIST" && code !== "ENOTEMPTY") {
				throw error;
			}
			if (deadline !== undefined && Date.now() >= deadline) return false;
			sleepSync(1);
		}
	}
	return false;
}

function removalIsAuthorized(observation: LockObservation, authorization: RemovalAuthorization): boolean {
	if (authorization.kind === "stale") {
		return observationIsStale(observation, authorization.staleMs, Date.now(), authorization.isOwnerAlive);
	}
	return (
		observation.kind === "valid" &&
		observation.info !== undefined &&
		observation.infoIdentity !== undefined &&
		observation.info.token === authorization.lease.token &&
		sameIdentity(observation.directoryIdentity, authorization.lease.directoryIdentity) &&
		sameIdentity(observation.infoIdentity, authorization.lease.infoIdentity)
	);
}

async function detachClaimedTransition(
	lockPath: string,
	transitionPath: string,
	parentIdentity: FileIdentity,
	claimed: LockObservation,
	retirement: ReleaseRetirement,
	deadline: number | undefined,
	trace: ReleaseTrace,
): Promise<"detached" | "removed" | "changed" | "abandoned" | { accessError: unknown }> {
	let lastStepBudgetMs = RELEASE_BUSY_DELAY_MS;
	for (;;) {
		const stepStartedAt = Date.now();
		try {
			const detached = await runReleaseStep(trace, "detach-transition", async () => {
				await assertParentIdentity(lockPath, parentIdentity);
				if (!retirement.beginSharedMutation()) return false;
				retirement.pendingDetach = claimed.directoryIdentity;
				try {
					await fs.rename(transitionPath, retirement.directory);
					retirement.markDetached();
				} finally {
					retirement.pendingDetach = undefined;
					retirement.endSharedMutation();
				}
				return true;
			});
			return detached ? "detached" : "abandoned";
		} catch (error) {
			if (retirement.isAbandoned()) return "abandoned";
			if (retirement.detached) return "detached";
			if (isEnoent(error)) {
				const detached = await inspectLockDirectory(retirement.directory).catch(() => null);
				if (detached !== null && sameObservationIdentity(detached, claimed)) {
					retirement.markDetached();
					return "detached";
				}
				return "changed";
			}
			if (!isWindowsRetirementAccessConflict(error)) throw error;
			lastStepBudgetMs = Math.max(lastStepBudgetMs, Date.now() - stepStartedAt + RELEASE_BUSY_DELAY_MS);
			if (deadline === undefined || deadline - Date.now() <= lastStepBudgetMs) {
				abandonedOwnTransitionKeys.add(transitionIdentityKey(claimed.directoryIdentity));
				return { accessError: error };
			}
			trace.attempts += 1;
			const remainingMs = deadline - Date.now();
			await runReleaseStep(trace, "retry-delay", () => sleepMs(Math.min(RELEASE_BUSY_DELAY_MS, remainingMs)));
			const verifyStartedAt = Date.now();
			const refreshed = await runReleaseStep(trace, "verify-transition", () => inspectLockDirectory(transitionPath));
			if (retirement.isAbandoned()) return "abandoned";
			if (refreshed === null) {
				const detached = await inspectLockDirectory(retirement.directory).catch(() => null);
				if (detached !== null && sameObservationIdentity(detached, claimed)) {
					retirement.markDetached();
					return "detached";
				}
				trace.claimedTransition = undefined;
				return "removed";
			}
			if (!sameObservationIdentity(refreshed, claimed)) return "changed";
			lastStepBudgetMs = Math.max(lastStepBudgetMs, Date.now() - verifyStartedAt + RELEASE_BUSY_DELAY_MS);
			if (deadline - Date.now() <= lastStepBudgetMs) {
				abandonedOwnTransitionKeys.add(transitionIdentityKey(claimed.directoryIdentity));
				return { accessError: error };
			}
		}
	}
}

async function retireObservedLock(
	lockPath: string,
	expected: LockObservation,
	authorization: RemovalAuthorization,
	deadline?: number,
	trace?: ReleaseTrace,
): Promise<RetireResult> {
	if (expected.kind === "unsafe") return "not-authorized";
	const retirement = trace?.retirement;
	const current = await runReleaseStep(trace, "inspect-lock", () => inspectLockDirectory(lockPath));
	if (retirement?.isAbandoned()) return "abandoned";
	if (current === null || !sameObservationIdentity(current, expected)) return "changed";
	const transitionPath = getTransitionPath(lockPath);
	let parentIdentity: FileIdentity | null;
	try {
		parentIdentity = await runReleaseStep(trace, "claim-transition", async () => {
			const observedParent = await inspectParent(lockPath);
			if (retirement && !retirement.beginSharedMutation()) return null;
			try {
				await fs.rename(lockPath, transitionPath);
			} finally {
				retirement?.endSharedMutation();
			}
			return observedParent;
		});
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return "changed";
		if (code === "EEXIST" || code === "ENOTEMPTY") return "busy";
		if (isWindowsRetirementAccessConflict(error)) return { accessError: error };
		throw error;
	}
	if (parentIdentity === null || retirement?.isAbandoned()) return "abandoned";
	const claimed = await runReleaseStep(trace, "verify-transition", async () => {
		await assertParentIdentity(lockPath, parentIdentity);
		if (retirement?.isAbandoned()) return null;
		return inspectLockDirectory(transitionPath);
	});
	if (retirement?.isAbandoned()) return "abandoned";
	if (claimed === null) return "changed";
	if (!sameObservationIdentity(claimed, expected) || !removalIsAuthorized(claimed, authorization)) {
		await runReleaseStep(trace, "restore-transition", () =>
			restoreTransition(lockPath, claimed, deadline, retirement),
		);
		if (retirement?.isAbandoned()) return "abandoned";
		return sameObservationIdentity(claimed, expected) ? "not-authorized" : "changed";
	}
	if (trace && authorization.kind === "owner") {
		trace.claimedTransition = claimed.directoryIdentity;
		// Fence the shared rename. Once it commits, cleanup only touches the private slot.
		if (retirement) {
			const detachResult = await detachClaimedTransition(
				lockPath,
				transitionPath,
				parentIdentity,
				claimed,
				retirement,
				deadline,
				trace,
			);
			if (detachResult !== "detached") return detachResult;
		}
	}
	const removalPath = retirement?.detached ? retirement.directory : transitionPath;
	let targetObservation: LockObservation = claimed;
	let lastStepBudgetMs = RELEASE_BUSY_DELAY_MS;
	for (;;) {
		const stepStartedAt = Date.now();
		try {
			await runReleaseStep(trace, "remove-transition", async () => {
				await removeObservedDirectory(removalPath, targetObservation);
				if (!retirement?.detached) await assertParentIdentity(lockPath, parentIdentity);
			});
			if (trace) trace.claimedTransition = undefined;
			return "removed";
		} catch (error) {
			if (!isWindowsRetirementAccessConflict(error)) throw error;
			lastStepBudgetMs = Math.max(lastStepBudgetMs, Date.now() - stepStartedAt + RELEASE_BUSY_DELAY_MS);
			if (deadline === undefined || deadline - Date.now() <= lastStepBudgetMs) {
				if (!retirement?.detached && authorization.kind === "owner") {
					abandonedOwnTransitionKeys.add(transitionIdentityKey(claimed.directoryIdentity));
				}
				return { accessError: error };
			}
			if (trace) trace.attempts += 1;
			const remainingMs = deadline - Date.now();
			await runReleaseStep(trace, "retry-delay", () => sleepMs(Math.min(RELEASE_BUSY_DELAY_MS, remainingMs)));
			const verifyStartedAt = Date.now();
			const refreshed = await runReleaseStep(trace, "verify-transition", () => inspectLockDirectory(removalPath));
			if (refreshed === null) {
				if (trace) trace.claimedTransition = undefined;
				return "removed";
			}
			const stillClaimed =
				sameIdentity(refreshed.directoryIdentity, claimed.directoryIdentity) &&
				(sameObservationIdentity(refreshed, claimed) ||
					(refreshed.kind === "ownerless" && refreshed.infoIdentity === undefined));
			if (!stillClaimed) return "changed";
			lastStepBudgetMs = Math.max(lastStepBudgetMs, Date.now() - verifyStartedAt + RELEASE_BUSY_DELAY_MS);
			if (deadline - Date.now() <= lastStepBudgetMs) {
				if (!retirement?.detached && authorization.kind === "owner") {
					abandonedOwnTransitionKeys.add(transitionIdentityKey(claimed.directoryIdentity));
				}
				return { accessError: error };
			}
			targetObservation = refreshed;
		}
	}
}

function retireObservedLockSync(
	lockPath: string,
	expected: LockObservation,
	authorization: RemovalAuthorization,
	deadline?: number,
	trace?: ReleaseTrace,
): RetireResult {
	if (expected.kind === "unsafe") return "not-authorized";
	const current = runReleaseStepSync(trace, "inspect-lock", () => inspectLockDirectorySync(lockPath));
	if (current === null || !sameObservationIdentity(current, expected)) return "changed";
	const transitionPath = getTransitionPath(lockPath);
	let parentIdentity: FileIdentity;
	try {
		parentIdentity = runReleaseStepSync(trace, "claim-transition", () => {
			const observedParent = inspectParentSync(lockPath);
			fsSync.renameSync(lockPath, transitionPath);
			return observedParent;
		});
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return "changed";
		if (code === "EEXIST" || code === "ENOTEMPTY") return "busy";
		if (isWindowsRetirementAccessConflict(error)) return { accessError: error };
		throw error;
	}
	const claimed = runReleaseStepSync(trace, "verify-transition", () => {
		assertParentIdentitySync(lockPath, parentIdentity);
		return inspectLockDirectorySync(transitionPath);
	});
	if (claimed === null) return "changed";
	if (!sameObservationIdentity(claimed, expected) || !removalIsAuthorized(claimed, authorization)) {
		runReleaseStepSync(trace, "restore-transition", () => restoreTransitionSync(lockPath, claimed, deadline));
		return sameObservationIdentity(claimed, expected) ? "not-authorized" : "changed";
	}
	if (trace && authorization.kind === "owner") {
		trace.claimedTransition = claimed.directoryIdentity;
	}
	let targetObservation: LockObservation = claimed;
	for (;;) {
		try {
			runReleaseStepSync(trace, "remove-transition", () => {
				removeObservedDirectorySync(transitionPath, targetObservation);
				assertParentIdentitySync(lockPath, parentIdentity);
			});
			if (trace) trace.claimedTransition = undefined;
			return "removed";
		} catch (error) {
			if (!isWindowsRetirementAccessConflict(error)) throw error;
			if (deadline === undefined || deadline - Date.now() <= RELEASE_BUSY_DELAY_MS) {
				if (authorization.kind === "owner") {
					abandonedOwnTransitionKeys.add(transitionIdentityKey(claimed.directoryIdentity));
				}
				return { accessError: error };
			}
			if (trace) trace.attempts += 1;
			sleepSync(RELEASE_BUSY_DELAY_MS);
			const refreshed = runReleaseStepSync(trace, "verify-transition", () =>
				inspectLockDirectorySync(transitionPath),
			);
			if (refreshed === null) {
				if (trace) trace.claimedTransition = undefined;
				return "removed";
			}
			const stillClaimed =
				sameIdentity(refreshed.directoryIdentity, claimed.directoryIdentity) &&
				(sameObservationIdentity(refreshed, claimed) ||
					(refreshed.kind === "ownerless" && refreshed.infoIdentity === undefined));
			if (!stillClaimed) return "changed";
			targetObservation = refreshed;
		}
	}
}

async function settleTransition(
	lockPath: string,
	staleMs: number,
	deadline?: number,
	retirement?: ReleaseRetirement,
): Promise<void> {
	const transitionPath = getTransitionPath(lockPath);
	const transition = await inspectLockDirectory(transitionPath);
	if (transition === null || transition.kind === "unsafe" || retirement?.isAbandoned()) return;
	// A transition is the brief atomic claim used by a release or stale reaper.
	// Rename updates ctime, so contenders leave an active operation alone. If
	// its process crashes, the same bounded grace turns it into recoverable
	// state without ever chasing the live pathname.
	const abandonedByOwner =
		(transition.info?.pid === process.pid && abandonedOwnTokens.has(transition.info.token)) ||
		abandonedOwnTransitionKeys.has(transitionIdentityKey(transition.directoryIdentity));
	if (!abandonedByOwner && Date.now() - transition.directoryCtimeMs <= OWNER_INFO_GRACE_MS) return;
	if (abandonedByOwner || observationIsStale(transition, staleMs, Date.now())) {
		await removeObservedDirectory(transitionPath, transition, retirement).catch(() => {
			// Another lifecycle participant won, or the inode changed. Either
			// way, refusing the stale observation is the safe result.
		});
		return;
	}
	// An async owner reserves this slot before claiming the shared transition.
	// Do not restore that live owner's transition while its detach rename is pending.
	if (transition.info && (await retirementSlotExists(lockPath, transition.info.token))) return;
	const livePath = await inspectLockDirectory(lockPath);
	if (livePath !== null || retirement?.isAbandoned()) return;
	await restoreTransition(lockPath, transition, deadline, retirement);
}

function settleTransitionSync(lockPath: string, staleMs: number, deadline?: number): void {
	const transitionPath = getTransitionPath(lockPath);
	const transition = inspectLockDirectorySync(transitionPath);
	if (transition === null || transition.kind === "unsafe") return;
	const abandonedByOwner =
		(transition.info?.pid === process.pid && abandonedOwnTokens.has(transition.info.token)) ||
		abandonedOwnTransitionKeys.has(transitionIdentityKey(transition.directoryIdentity));
	if (!abandonedByOwner && Date.now() - transition.directoryCtimeMs <= OWNER_INFO_GRACE_MS) return;
	if (abandonedByOwner || observationIsStale(transition, staleMs, Date.now())) {
		try {
			removeObservedDirectorySync(transitionPath, transition);
		} catch {
			// The transition was completed or replaced; never chase its pathname.
		}
		return;
	}
	if (transition.info && retirementSlotExistsSync(lockPath, transition.info.token)) return;
	const livePath = inspectLockDirectorySync(lockPath);
	if (livePath !== null) return;
	restoreTransitionSync(lockPath, transition, deadline);
}

/**
 * The lease `observation` grants the holder of `token`, or undefined unless it is a valid lock whose
 * owner record holds that token.
 */
function leaseFor(observation: LockObservation | null, token: string): LockLease | undefined {
	if (observation?.kind !== "valid" || observation.infoIdentity === undefined || observation.info?.token !== token) {
		return undefined;
	}
	return { token, directoryIdentity: observation.directoryIdentity, infoIdentity: observation.infoIdentity };
}

async function prepareCandidate(lockPath: string): Promise<{
	path: string;
	observation: LockObservation;
	lease: LockLease;
	parentIdentity: FileIdentity;
} | null> {
	const parentIdentity = await inspectParent(lockPath);
	// Do not flush a speculative owner record while another process holds the pathname.
	// The checks after preparation still fence races before publication.
	try {
		await fs.lstat(lockPath);
		return null;
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
	const candidatePath = `${lockPath}.candidate-${process.pid}-${crypto.randomUUID()}`;
	await fs.mkdir(candidatePath, { mode: 0o700 });
	await assertParentIdentity(lockPath, parentIdentity);
	try {
		const token = crypto.randomUUID();
		const handle = await fs.open(path.join(candidatePath, "info"), "wx", 0o600);
		try {
			await handle.writeFile(JSON.stringify(buildLockInfo(token)), "utf8");
			await handle.sync();
		} finally {
			await handle.close();
		}
		await assertParentIdentity(lockPath, parentIdentity);
		const observation = await inspectLockDirectory(candidatePath);
		const lease = leaseFor(observation, token);
		if (observation === null || lease === undefined) {
			throw new Error("file-lock: candidate owner record failed validation");
		}
		return { path: candidatePath, observation, lease, parentIdentity };
	} catch (error) {
		const observation = await inspectLockDirectory(candidatePath).catch(() => null);
		if (observation && observation.kind !== "unsafe") {
			await removeObservedDirectory(candidatePath, observation).catch(() => {});
		}
		throw error;
	}
}

function prepareCandidateSync(lockPath: string): {
	path: string;
	observation: LockObservation;
	lease: LockLease;
	parentIdentity: FileIdentity;
} {
	const candidatePath = `${lockPath}.candidate-${process.pid}-${crypto.randomUUID()}`;
	const parentIdentity = inspectParentSync(lockPath);
	fsSync.mkdirSync(candidatePath, { mode: 0o700 });
	assertParentIdentitySync(lockPath, parentIdentity);
	try {
		const token = crypto.randomUUID();
		const fd = fsSync.openSync(path.join(candidatePath, "info"), "wx", 0o600);
		try {
			// This record identifies a live process, so it need not survive a system crash.
			fsSync.writeFileSync(fd, JSON.stringify(buildLockInfo(token)), "utf8");
		} finally {
			fsSync.closeSync(fd);
		}
		assertParentIdentitySync(lockPath, parentIdentity);
		const observation = inspectLockDirectorySync(candidatePath);
		const lease = leaseFor(observation, token);
		if (observation === null || lease === undefined) {
			throw new Error("file-lock: candidate owner record failed validation");
		}
		return { path: candidatePath, observation, lease, parentIdentity };
	} catch (error) {
		try {
			const observation = inspectLockDirectorySync(candidatePath);
			if (observation && observation.kind !== "unsafe") removeObservedDirectorySync(candidatePath, observation);
		} catch {
			// Preserve the acquisition error; the unique candidate is never the live lock.
		}
		throw error;
	}
}

async function withdrawCandidate(lockPath: string, candidatePath: string, expected: LockObservation): Promise<boolean> {
	const parentIdentity = await inspectParent(lockPath);
	const current = await inspectLockDirectory(lockPath);
	if (current === null || !sameObservationIdentity(current, expected)) return false;
	try {
		await assertParentIdentity(lockPath, parentIdentity);
		await fs.rename(lockPath, candidatePath);
		await assertParentIdentity(lockPath, parentIdentity);
		return true;
	} catch (error) {
		if (!isEnoent(error)) throw error;
		return false;
	}
}

function withdrawCandidateSync(lockPath: string, candidatePath: string, expected: LockObservation): boolean {
	const parentIdentity = inspectParentSync(lockPath);
	const current = inspectLockDirectorySync(lockPath);
	if (current === null || !sameObservationIdentity(current, expected)) return false;
	try {
		assertParentIdentitySync(lockPath, parentIdentity);
		fsSync.renameSync(lockPath, candidatePath);
		assertParentIdentitySync(lockPath, parentIdentity);
		return true;
	} catch (error) {
		if (!isEnoent(error)) throw error;
		return false;
	}
}

/** Remove a candidate that was never published, and only while it is still the directory this process created. */
async function discardCandidate(candidatePath: string, expected: LockObservation): Promise<void> {
	const leftover = await inspectLockDirectory(candidatePath).catch(() => null);
	if (leftover && sameObservationIdentity(leftover, expected)) {
		await removeObservedDirectory(candidatePath, leftover).catch(() => {});
	}
}

function discardCandidateSync(candidatePath: string, expected: LockObservation): void {
	try {
		const leftover = inspectLockDirectorySync(candidatePath);
		if (leftover && sameObservationIdentity(leftover, expected)) {
			removeObservedDirectorySync(candidatePath, leftover);
		}
	} catch {
		// A unique failed candidate is never removed without its pinned identity.
	}
}

/** Windows can report an occupied rename target as an access or sharing error. */
function isPublicationAccessConflict(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException)?.code;
	return code === "EPERM" || code === "EACCES" || code === "EBUSY";
}

/**
 * Windows can report an open reader or an actual permission denial with the same errno.
 * Retry either briefly, but keep the error for the diagnostic if access does not recover.
 */
function isWindowsRetirementAccessConflict(error: unknown): boolean {
	return process.platform === "win32" && isPublicationAccessConflict(error);
}

async function tryAcquireLock(
	lockPath: string,
	publishUnder?: FileLockOptions["publishUnder"],
): Promise<LockLease | null> {
	const candidate = await prepareCandidate(lockPath);
	if (candidate === null) return null;
	let published = false;
	let handedOff = false;
	const publish = async () => {
		await assertParentIdentity(lockPath, candidate.parentIdentity);
		if ((await inspectLockDirectory(getTransitionPath(lockPath))) !== null) return null;
		if ((await inspectLockDirectory(lockPath)) !== null) return null;
		try {
			await fs.rename(candidate.path, lockPath);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException)?.code;
			if (code === "EEXIST" || code === "ENOTEMPTY") return null;
			if (
				isPublicationAccessConflict(error) &&
				((await inspectLockDirectory(lockPath)) !== null ||
					(await inspectLockDirectory(getTransitionPath(lockPath))) !== null)
			)
				return null;
			throw error;
		}
		published = true;
		await assertParentIdentity(lockPath, candidate.parentIdentity);
		const current = await inspectLockDirectory(lockPath);
		if (current === null || !removalIsAuthorized(current, { kind: "owner", lease: candidate.lease })) return null;
		if ((await inspectLockDirectory(getTransitionPath(lockPath))) !== null) {
			published = !(await withdrawCandidate(lockPath, candidate.path, candidate.observation));
			return null;
		}
		// Transfer ownership only after the caller's publication guard has completed.
		return candidate.lease;
	};
	try {
		const lease = publishUnder ? await publishUnder(publish) : await publish();
		handedOff = lease !== null;
		return lease;
	} finally {
		if (!published) {
			await discardCandidate(candidate.path, candidate.observation);
		} else if (!handedOff) {
			// Rename succeeded, but no callback received the lease. If cleanup still
			// cannot read the owner record, a later acquire can recover our own token.
			abandonedOwnTokens.add(candidate.lease.token);
			await releaseLock(lockPath, candidate.lease);
		}
	}
}

function tryAcquireLockSync(lockPath: string): LockLease | null {
	const candidate = prepareCandidateSync(lockPath);
	let published = false;
	let handedOff = false;
	try {
		assertParentIdentitySync(lockPath, candidate.parentIdentity);
		if (inspectLockDirectorySync(getTransitionPath(lockPath)) !== null) return null;
		if (inspectLockDirectorySync(lockPath) !== null) return null;
		try {
			fsSync.renameSync(candidate.path, lockPath);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException)?.code;
			if (code === "EEXIST" || code === "ENOTEMPTY") return null;
			if (
				isPublicationAccessConflict(error) &&
				(inspectLockDirectorySync(lockPath) !== null ||
					inspectLockDirectorySync(getTransitionPath(lockPath)) !== null)
			)
				return null;
			throw error;
		}
		published = true;
		assertParentIdentitySync(lockPath, candidate.parentIdentity);
		const current = inspectLockDirectorySync(lockPath);
		if (current === null || !removalIsAuthorized(current, { kind: "owner", lease: candidate.lease })) return null;
		if (inspectLockDirectorySync(getTransitionPath(lockPath)) !== null) {
			published = !withdrawCandidateSync(lockPath, candidate.path, candidate.observation);
			return null;
		}
		handedOff = true;
		return candidate.lease;
	} finally {
		if (!published) {
			discardCandidateSync(candidate.path, candidate.observation);
		} else if (!handedOff) {
			abandonedOwnTokens.add(candidate.lease.token);
			releaseLockSync(lockPath, candidate.lease);
		}
	}
}

function reportLostLockOwnership(lockPath: string, expectedToken: string, actualToken: string | undefined): void {
	logger.warn(
		"file-lock: the lock was taken by another process before this one finished with it, so the work it guards was not actually exclusive; check the guarded resource for conflicting writes",
		{
			lockPath: escapeTerminalText(lockPath),
			expectedToken: escapeTerminalText(expectedToken),
			actualToken: escapeTerminalText(actualToken ?? "(lock is gone)"),
		},
	);
}

function reportFailedRelease(lockPath: string, token: string | undefined, error: unknown, trace?: ReleaseTrace): void {
	if (isEnoent(error)) return;
	if (token !== undefined) abandonedOwnTokens.add(token);
	const diag = trace ? snapshotReleaseDiagnostics(trace) : undefined;
	logger.warn("file-lock: could not remove the lock; this process can retry cleanup only after the error clears", {
		lockPath: escapeTerminalText(lockPath),
		error: escapeTerminalText(String(error)),
		...(diag
			? {
					releaseAgeMs: diag.releaseAgeMs,
					releaseAttempts: diag.releaseAttempts,
					releaseStep: diag.releaseStep,
					releaseStepElapsedMs: diag.releaseStepElapsedMs,
					releaseStepsMs: diag.stepMs,
				}
			: {}),
	});
}

/** How long a release keeps retrying a lock whose retirement stays busy. */
const RELEASE_BUSY_BUDGET_MS = 2_000;
const RELEASE_BUSY_DELAY_MS = 5;

function releaseBusyError(accessError: unknown, trace?: ReleaseTrace): Error {
	const diag = trace ? snapshotReleaseDiagnostics(trace) : undefined;
	const timing = diag
		? ` (attempts=${diag.releaseAttempts}, elapsedMs=${diag.releaseAgeMs}, lastStep=${diag.releaseStep})`
		: "";
	const message = `file-lock lifecycle remained busy during release${timing}`;
	return new Error(accessError === undefined ? message : `${message}: ${String(accessError)}`);
}

async function releaseLock(
	lockPath: string,
	expected: LockLease | string,
	trace: ReleaseTrace = createReleaseTrace(Date.now() + RELEASE_BUSY_BUDGET_MS),
): Promise<void> {
	const expectedToken = typeof expected === "string" ? expected : expected.token;
	const retirement = trace.retirement;
	let reservedSlot = false;
	try {
		const observation = await runReleaseStep(trace, "inspect-lock", () => inspectLockDirectory(lockPath));
		if (retirement?.isAbandoned()) return;
		const observed = leaseFor(observation, expectedToken);
		if (observation === null || observed === undefined) {
			reportLostLockOwnership(lockPath, expectedToken, observation?.info?.token);
			return;
		}
		const lease = typeof expected === "string" ? observed : expected;
		if (retirement && removalIsAuthorized(observation, { kind: "owner", lease })) {
			await runReleaseStep(trace, "claim-transition", () => fs.mkdir(retirement.slot, { mode: 0o700 }));
			reservedSlot = true;
			if (retirement.isAbandoned()) return;
		}
		let accessError: unknown;
		let lastAttemptBudgetMs = RELEASE_BUSY_DELAY_MS;
		for (;;) {
			const attemptStartedAt = Date.now();
			trace.attempts += 1;
			const result = await retireObservedLock(
				lockPath,
				observation,
				{ kind: "owner", lease },
				trace.deadline,
				trace,
			);
			if (result === "removed" || result === "abandoned") return;
			if (retirement?.detached || trace.claimedTransition !== undefined) {
				if (typeof result === "object") throw releaseBusyError(result.accessError, trace);
				throw new Error(
					retirement?.detached
						? "file-lock: detached retirement identity changed"
						: "file-lock: claimed transition identity changed",
				);
			}
			if (result === "changed" || result === "not-authorized") {
				const actual = await runReleaseStep(trace, "inspect-lock", () => readLockInfo(lockPath));
				reportLostLockOwnership(lockPath, expectedToken, actual?.token);
				return;
			}
			if (typeof result === "object") {
				accessError = result.accessError;
				trace.lastAccessError = accessError;
			}
			lastAttemptBudgetMs = Math.max(lastAttemptBudgetMs, Date.now() - attemptStartedAt + RELEASE_BUSY_DELAY_MS);
			if (trace.deadline - Date.now() <= lastAttemptBudgetMs) break;
			if (retirement?.isAbandoned()) return;
			await runReleaseStep(trace, "settle-transition", () =>
				settleTransition(lockPath, Number.POSITIVE_INFINITY, trace.deadline, retirement),
			);
			if (retirement?.isAbandoned()) return;
			const remainingMs = trace.deadline - Date.now();
			if (remainingMs <= lastAttemptBudgetMs) break;
			await runReleaseStep(trace, "retry-delay", () => sleepMs(Math.min(RELEASE_BUSY_DELAY_MS, remainingMs)));
			if (retirement?.isAbandoned()) return;
			if (trace.deadline - Date.now() <= lastAttemptBudgetMs) break;
		}
		throw releaseBusyError(accessError, trace);
	} catch (error) {
		if (retirement?.isAbandoned()) return;
		if (!retirement?.detached && trace.claimedTransition !== undefined) {
			abandonedOwnTransitionKeys.add(transitionIdentityKey(trace.claimedTransition));
		}
		reportFailedRelease(
			retirement?.detached ? retirement.directory : lockPath,
			retirement?.detached ? undefined : expectedToken,
			error,
			trace,
		);
	} finally {
		if (reservedSlot && retirement) {
			await fs.rmdir(retirement.slot).catch(() => {});
		}
	}
}

function releaseLockSync(lockPath: string, expected: LockLease | string): void {
	const trace = createReleaseTrace(Date.now() + RELEASE_BUSY_BUDGET_MS);
	const expectedToken = typeof expected === "string" ? expected : expected.token;
	try {
		const observation = runReleaseStepSync(trace, "inspect-lock", () => inspectLockDirectorySync(lockPath));
		const observed = leaseFor(observation, expectedToken);
		if (observation === null || observed === undefined) {
			reportLostLockOwnership(lockPath, expectedToken, observation?.info?.token);
			return;
		}
		const lease = typeof expected === "string" ? observed : expected;
		let accessError: unknown;
		for (;;) {
			trace.attempts += 1;
			const result = retireObservedLockSync(lockPath, observation, { kind: "owner", lease }, trace.deadline, trace);
			if (result === "removed") return;
			if (result === "changed" || result === "not-authorized") {
				const actual = runReleaseStepSync(trace, "inspect-lock", () => readLockInfoSync(lockPath));
				reportLostLockOwnership(lockPath, expectedToken, actual?.token);
				return;
			}
			if (typeof result === "object") accessError = result.accessError;
			if (trace.deadline - Date.now() <= RELEASE_BUSY_DELAY_MS) break;
			runReleaseStepSync(trace, "settle-transition", () =>
				settleTransitionSync(lockPath, Number.POSITIVE_INFINITY, trace.deadline),
			);
			if (trace.deadline - Date.now() <= RELEASE_BUSY_DELAY_MS) break;
			runReleaseStepSync(trace, "retry-delay", () => sleepSync(RELEASE_BUSY_DELAY_MS));
			if (Date.now() >= trace.deadline) break;
		}
		throw releaseBusyError(accessError, trace);
	} catch (error) {
		if (trace.claimedTransition !== undefined) {
			abandonedOwnTransitionKeys.add(transitionIdentityKey(trace.claimedTransition));
		}
		reportFailedRelease(lockPath, expectedToken, error, trace);
	}
}

/**
 * Retire a lock whose owner is PROVEN gone and take it in the same breath, or
 * `null` when the pathname is not recoverable right now.
 *
 * Retiring and then sleeping through the retry delay before trying again made
 * recovery from a SIGKILLed process cost a whole extra retry interval for
 * nothing: once the reap reports "removed" the pathname is free, and no other
 * participant is closer to it than the process that just proved the owner dead.
 * The reap is still authorized by inode identity and by liveness, so this only
 * shortens the wait, it never widens who may remove a lock.
 *
 * Note what is NOT the fix here: `staleMs`. Abandonment is decided by
 * {@link observationIsStale}, which proves it from the owner's process identity
 * (immediately) or, for a torn directory with no publishable owner record, from
 * {@link OWNER_INFO_GRACE_MS}. Neither consults `staleMs`, so no value a call site
 * could pass for it would make an abandoned lock recoverable; the reachability had
 * to be fixed in the acquire loop. The grace that IS consulted is 1s against a
 * default retry window of 50 x 100ms, so it stays reachable inside one acquire.
 */
async function reapStaleAndAcquire(
	lockPath: string,
	opts: FilesystemLockOptions,
	publishUnder?: FileLockOptions["publishUnder"],
): Promise<LockLease | null> {
	const observation = await inspectLockDirectory(lockPath);
	if (!observation || !observationIsStale(observation, opts.staleMs, Date.now())) return null;
	const retired = await retireObservedLock(lockPath, observation, { kind: "stale", staleMs: opts.staleMs });
	if (retired !== "removed") return null;
	return tryAcquireLock(lockPath, publishUnder);
}

/** Synchronous twin of {@link reapStaleAndAcquire}. */
function reapStaleAndAcquireSync(lockPath: string, opts: FilesystemLockOptions): LockLease | null {
	const observation = inspectLockDirectorySync(lockPath);
	if (!observation || !observationIsStale(observation, opts.staleMs, Date.now())) return null;
	const retired = retireObservedLockSync(lockPath, observation, { kind: "stale", staleMs: opts.staleMs });
	if (retired !== "removed") return null;
	return tryAcquireLockSync(lockPath);
}

interface ActiveTurn {
	context: FileLockOptions["queueContext"];
	startedAt: number;
	phase: "acquiring" | "holding" | "releasing";
	reportedStall: boolean;
	release?: ReleaseTrace;
}

/**
 * Contenders in one process take turns before they touch the filesystem. On Windows,
 * concurrent reads of the owner record can prevent the holder from renaming it at release.
 */
interface TurnQueue {
	tail: Promise<void>;
	/** Resolves, and is replaced, each time a holder releases this path. */
	progress: PromiseWithResolvers<void>;
	active?: ActiveTurn;
}

const inProcessTurns = new Map<string, TurnQueue>();

function startFencedRelease(
	lockPath: string,
	lease: LockLease,
	onSettled: () => void,
): { trace: ReleaseTrace; callerDone: Promise<void> } {
	const trace = createReleaseTrace(Date.now() + RELEASE_BUSY_BUDGET_MS);
	const callerBudget = Promise.withResolvers<void>();
	let handedOff = false;
	const handOff = () => {
		if (handedOff) return;
		handedOff = true;
		onSettled();
	};
	const slot = getRetirementSlot(lockPath, lease.token);
	const abandonIfExpired = () => {
		if (!trace.budgetExpired || retirement.state !== "probing") return false;
		// Only the original token is known here. A successor must verify the on-disk
		// owner before reaping; the abandoned continuation must not mutate either path.
		retirement.state = "abandoned";
		reportFailedRelease(lockPath, lease.token, releaseBusyError(trace.lastAccessError, trace), trace);
		handOff();
		return true;
	};
	const retirement: ReleaseRetirement = {
		slot,
		directory: path.join(slot, "lease"),
		state: "probing",
		detached: false,
		beginSharedMutation() {
			if (retirement.isAbandoned()) return false;
			retirement.state = "mutating";
			return true;
		},
		endSharedMutation() {
			if (retirement.state !== "mutating") return;
			retirement.state = "probing";
			// The budget may have expired while the filesystem call was pending.
			abandonIfExpired();
		},
		markDetached() {
			retirement.detached = true;
			retirement.state = "detached";
			if (trace.budgetExpired) handOff();
		},
		isAbandoned() {
			return retirement.state === "abandoned";
		},
	};
	trace.retirement = retirement;
	const budgetTimer = setTimeout(() => {
		trace.budgetExpired = true;
		callerBudget.resolve();
		if (retirement.detached) {
			handOff();
		} else if (!abandonIfExpired() && retirement.pendingDetach) {
			// The rename can be visible before its promise settles. Only the claimed
			// inode at this private destination proves the shared mutation committed.
			const expected = retirement.pendingDetach;
			void fs.lstat(retirement.directory).then(
				stat => {
					if (retirement.pendingDetach === expected && sameIdentity(identityOf(stat), expected)) {
						retirement.markDetached();
					}
				},
				() => {},
			);
		}
	}, RELEASE_BUSY_BUDGET_MS);
	const done = releaseLock(lockPath, lease, trace).finally(() => {
		clearTimeout(budgetTimer);
		handOff();
	});
	return {
		trace,
		callerDone: Promise.race([done, callerBudget.promise]),
	};
}

function stalledQueueError(
	filePath: string,
	turn: ActiveTurn | undefined,
	budgetMs: number,
): FileLockQueueTimeoutError {
	const lock = escapeTerminalText(filePath);
	const owner = escapeTerminalText(turn?.context?.owner ?? "(unknown)");
	const site = escapeTerminalText(turn?.context?.site ?? "(unspecified)");
	const now = performance.now();
	const ageMs = turn ? Math.round(now - turn.startedAt) : null;
	const phase = turn?.phase ?? "handoff";
	const releaseDiag =
		turn?.phase === "releasing" && turn.release ? snapshotReleaseDiagnostics(turn.release, now) : undefined;
	const releaseClause = releaseDiag
		? `, releaseAgeMs=${releaseDiag.releaseAgeMs}, releaseAttempts=${releaseDiag.releaseAttempts}, releaseStep=${releaseDiag.releaseStep}, releaseStepMs=${releaseDiag.releaseStepElapsedMs}`
		: "";
	const message = `Failed to acquire lock for ${lock}: in-process queue made no progress for ${budgetMs}ms (owner=${owner}, site=${site}, ageMs=${ageMs}, phase=${phase}${releaseClause}; reap not attempted)`;
	if (!turn?.reportedStall) {
		if (turn) turn.reportedStall = true;
		logger.warn("file-lock: in-process queue stalled", {
			filePath: lock,
			owner,
			site,
			ageMs,
			phase,
			budgetMs,
			reapDecision: "not_attempted_live_turn",
			...(releaseDiag
				? {
						releaseAgeMs: releaseDiag.releaseAgeMs,
						releaseAttempts: releaseDiag.releaseAttempts,
						releaseStep: releaseDiag.releaseStep,
						releaseStepElapsedMs: releaseDiag.releaseStepElapsedMs,
						releaseStepsMs: releaseDiag.stepMs,
					}
				: {}),
		});
	}
	return new FileLockQueueTimeoutError(message);
}

/**
 * Wait for `previous` to finish. Fails only when the queue makes no progress for `budgetMs`, so a
 * long burst still drains while a holder that never releases cannot stall its successors forever.
 */
export async function waitForFileLockQueueTurn(
	queue: Pick<TurnQueue, "progress">,
	previous: Promise<void>,
	budgetMs: number,
	signal?: AbortSignal,
): Promise<boolean> {
	const ready = previous.then(() => "ready" as const);
	for (;;) {
		const { promise: expired, resolve: expire } = Promise.withResolvers<"expired">();
		signal?.throwIfAborted();
		const abort = () => expire("expired");
		signal?.addEventListener("abort", abort, { once: true });
		const timer = setTimeout(() => expire("expired"), budgetMs);
		try {
			const outcome = await Promise.race([ready, queue.progress.promise.then(() => "progress" as const), expired]);
			signal?.throwIfAborted();
			if (outcome === "ready") return true;
			if (outcome === "expired") return false;
		} finally {
			signal?.removeEventListener("abort", abort);
			clearTimeout(timer);
		}
	}
}

async function acquireLock(filePath: string, options: FileLockOptions = {}): Promise<() => Promise<void>> {
	const opts = validateOptions(options);
	const lockPath = getLockPath(filePath);
	let queue = inProcessTurns.get(lockPath);
	if (queue === undefined) {
		queue = { tail: Promise.resolve(), progress: Promise.withResolvers<void>() };
		inProcessTurns.set(lockPath, queue);
	}
	const turnQueue = queue;
	const previous = turnQueue.tail;
	const { promise: turnDone, resolve: finishTurn } = Promise.withResolvers<void>();
	const tail = previous.then(() => turnDone);
	let active: ActiveTurn | undefined;
	const complete = () => {
		finishTurn();
		if (active === undefined || turnQueue.active !== active) return;
		turnQueue.active = undefined;
		const progressed = turnQueue.progress;
		turnQueue.progress = Promise.withResolvers<void>();
		progressed.resolve();
	};
	turnQueue.tail = tail;
	void tail.then(() => {
		if (turnQueue.tail === tail && inProcessTurns.get(lockPath) === turnQueue) inProcessTurns.delete(lockPath);
	});
	try {
		const budgetMs = options.queueWaitMs ?? queueWaitBudget(opts);
		if (!(await waitForFileLockQueueTurn(turnQueue, previous, budgetMs, options.signal))) {
			throw stalledQueueError(filePath, turnQueue.active, budgetMs);
		}
		const turn: ActiveTurn = {
			context: options.queueContext,
			startedAt: performance.now(),
			phase: "acquiring",
			reportedStall: false,
		};
		active = turn;
		turnQueue.active = turn;
		const timeoutMs = options.contentionTimeoutMs;
		const deadline = timeoutMs === undefined ? undefined : performance.now() + timeoutMs;
		for (let attempt = 0; ; attempt++) {
			options.signal?.throwIfAborted();
			if (attempt > 0 && deadline !== undefined && performance.now() >= deadline) break;
			await settleTransition(lockPath, opts.staleMs);
			const lease =
				(await tryAcquireLock(lockPath, options.publishUnder)) ??
				(await reapStaleAndAcquire(lockPath, opts, options.publishUnder));
			if (lease !== null) {
				turn.phase = "holding";
				return async () => {
					turn.phase = "releasing";
					const fenced = startFencedRelease(lockPath, lease, complete);
					turn.release = fenced.trace;
					await fenced.callerDone;
				};
			}
			if (deadline === undefined) {
				if (attempt + 1 >= opts.retries) break;
				await scheduler.wait(opts.retryDelayMs, { signal: options.signal });
			} else {
				const remaining = deadline - performance.now();
				if (remaining <= 0) break;
				// Other processes poll the same pathname. Give them different wake times.
				const interval = Math.max(1, opts.retryDelayMs);
				await scheduler.wait(Math.min(remaining, interval * (1 + Math.random())), { signal: options.signal });
			}
		}
		if (timeoutMs !== undefined) {
			throw new Error(
				`Failed to acquire lock for ${escapeTerminalText(filePath)} within ${timeoutMs} ms under filesystem contention`,
			);
		}
		throw new Error(`Failed to acquire lock for ${escapeTerminalText(filePath)} after ${opts.retries} attempts`);
	} catch (error) {
		complete();
		if (error instanceof Error && error.name === "AbortError") options.signal?.throwIfAborted();
		throw error;
	}
}

/** Acquire a synchronous advisory lock. Call the returned release function when finished. */
export function acquireFileLockSync(filePath: string, options: FileLockOptions = {}): () => void {
	const opts = validateOptions(options);
	const lockPath = getLockPath(filePath);
	for (let attempt = 0; attempt < opts.retries; attempt++) {
		settleTransitionSync(lockPath, opts.staleMs);
		const lease = tryAcquireLockSync(lockPath) ?? reapStaleAndAcquireSync(lockPath, opts);
		if (lease !== null) return () => releaseLockSync(lockPath, lease);
		if (attempt + 1 < opts.retries) sleepSync(opts.retryDelayMs);
	}
	throw new Error(`Failed to acquire lock for ${escapeTerminalText(filePath)} after ${opts.retries} attempts`);
}

/**
 * Acquire an exclusive advisory file lock on `filePath`.
 *
 * Returns a {@link FileLockHandle} whose `release()` method releases the
 * advisory lock. Calling `release()` multiple times is idempotent and safe.
 */
export async function acquireFileLock(filePath: string, options: FileLockOptions = {}): Promise<FileLockHandle> {
	const release = await acquireLock(filePath, options);
	let released = false;
	let releasePromise: Promise<void> | undefined;
	return {
		async release(): Promise<void> {
			if (!released) {
				released = true;
				releasePromise = release();
			}
			await releasePromise;
		},
	};
}
/**
 * Run `fn` while holding a cross-process advisory lock on the pathname.
 *
 * This API deliberately has generic pathname-only alias semantics: two callers
 * contend when they pass the same spelling, not merely when their resource
 * paths happen to resolve to the same inode. Security-sensitive callers must
 * separately canonicalize and pin the identity of the resource being guarded.
 */
export async function withFileLock<T>(
	filePath: string,
	fn: () => Promise<T>,
	options: FileLockOptions = {},
): Promise<T> {
	const handle = await acquireFileLock(filePath, options);
	try {
		return await fn();
	} finally {
		await handle.release();
	}
}

export type TryFileLockResult<T> = { acquired: true; value: T } | { acquired: false };

/**
 * Acquire an exclusive advisory lock on `filePath` if it is immediately available,
 * returning a {@link FileLockHandle} or `null` when already held.
 *
 * Like {@link withFileLock}, aliases are not canonicalized. A caller protecting
 * a security-sensitive file must pin/canonicalize that file independently.
 */
export async function tryAcquireFileLock(
	filePath: string,
	options: FileLockOptions = {},
): Promise<FileLockHandle | null> {
	const opts = validateOptions(options);
	const lockPath = getLockPath(filePath);
	const existingTurn = inProcessTurns.get(lockPath)?.active;
	if (existingTurn?.phase === "holding" || existingTurn?.phase === "releasing") {
		return null;
	}
	for (let attempt = 0; attempt < 2; attempt++) {
		await settleTransition(lockPath, opts.staleMs);
		const lease = await tryAcquireLock(lockPath, options.publishUnder);
		if (lease !== null) {
			let queue = inProcessTurns.get(lockPath);
			if (queue === undefined) {
				queue = { tail: Promise.resolve(), progress: Promise.withResolvers<void>() };
				inProcessTurns.set(lockPath, queue);
			}
			const turnQueue = queue;
			const previous = turnQueue.tail;
			const { promise: turnDone, resolve: finishTurn } = Promise.withResolvers<void>();
			const tail = previous.then(() => turnDone);
			const turn: ActiveTurn = {
				context: options.queueContext,
				startedAt: performance.now(),
				phase: "holding",
				reportedStall: false,
			};
			const handedTurn = turnQueue.active === undefined;
			if (handedTurn) turnQueue.active = turn;
			turnQueue.tail = tail;
			void tail.then(() => {
				if (turnQueue.tail === tail && inProcessTurns.get(lockPath) === turnQueue) {
					inProcessTurns.delete(lockPath);
				}
			});
			const complete = () => {
				finishTurn();
				if (!handedTurn || turnQueue.active !== turn) return;
				turnQueue.active = undefined;
				const progressed = turnQueue.progress;
				turnQueue.progress = Promise.withResolvers<void>();
				progressed.resolve();
			};
			let released = false;
			let releasePromise: Promise<void> | undefined;
			return {
				async release(): Promise<void> {
					if (!released) {
						released = true;
						turn.phase = "releasing";
						const fenced = startFencedRelease(lockPath, lease, complete);
						turn.release = fenced.trace;
						releasePromise = fenced.callerDone;
					}
					await releasePromise;
				},
			};
		}
		const observation = await inspectLockDirectory(lockPath);
		if (!observation || !observationIsStale(observation, opts.staleMs, Date.now())) break;
		const result = await retireObservedLock(lockPath, observation, { kind: "stale", staleMs: opts.staleMs });
		if (result !== "removed") break;
	}
	return null;
}

/**
 * Run `fn` under the pathname lock if it is immediately available.
 *
 * Like {@link withFileLock}, aliases are not canonicalized. A caller protecting
 * a security-sensitive file must pin/canonicalize that file independently.
 */
export async function tryWithFileLock<T>(
	filePath: string,
	fn: () => Promise<T>,
	options: FileLockOptions = {},
): Promise<TryFileLockResult<T>> {
	const handle = await tryAcquireFileLock(filePath, options);
	if (handle === null) return { acquired: false };
	try {
		return { acquired: true, value: await fn() };
	} finally {
		await handle.release();
	}
}

/**
 * Synchronous twin of {@link withFileLock}; it uses the identical staged
 * publication and inode-authorized transition protocol.
 */
export function withFileLockSync<T>(filePath: string, fn: () => T, options: FileLockOptions = {}): T {
	const release = acquireFileLockSync(filePath, options);
	try {
		return fn();
	} finally {
		release();
	}
}

/** Test-only handles for lifecycle and bounded-read contract tests. */
export const __internalsForTesting = {
	RELEASE_STEPS,
	tryAcquireLock,
	releaseLock,
	readLockInfo,
	isLockStale,
	getLockPath,
	getTransitionPath,
	inspectLockDirectory,
	retireObservedLock,
	prepareCandidate,
	removeObservedDirectory,
	tryAcquireLockSync,
	releaseLockSync,
	readLockInfoSync,
	isLockStaleSync,
	inspectLockDirectorySync,
	retireObservedLockSync,
	prepareCandidateSync,
	removeObservedDirectorySync,
};
