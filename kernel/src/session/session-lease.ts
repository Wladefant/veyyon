import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	acquireFileLock,
	acquireFileLockSync,
	type FileLockHandle,
	FileLockQueueTimeoutError,
	tryWithFileLock,
} from "@veyyon/utils/file-lock";
import { isEnoent } from "@veyyon/utils/fs-error";
import * as logger from "@veyyon/utils/logger";
import { escapeTerminalText } from "@veyyon/utils/terminal-safe";
import { errorMessage } from "@veyyon/utils/type-guards";

const LEASE_LOCK_OPTIONS = {
	retries: 3,
	retryDelayMs: 15,
	queueWaitMs: 1,
	queueContext: { owner: "session-lease", site: "session-writer-lease" },
} as const;

const LEASE_SUFFIX = ".writer-lease";
const MAX_OWNER_INFO_BYTES = 4_096;

/**
 * Raised when another live writer (TUI, GUI, ACP, or another process) already
 * holds the exclusive session-lifetime lease for a session journal.
 */
export class SessionLeaseError extends Error {
	readonly sessionFile: string;
	readonly ownerPid?: number;

	constructor(sessionFile: string, message: string, options?: { cause?: unknown; ownerPid?: number }) {
		super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
		this.name = "SessionLeaseError";
		this.sessionFile = sessionFile;
		this.ownerPid = options?.ownerPid;
	}
}

/** An exclusive cross-host writer lease held for the lifetime of one session writer. */
export interface SessionLeaseHandle {
	readonly sessionFile: string;
	readonly canonicalPath: string;
	readonly key: string;
	readonly isReleased: boolean;
	release(): Promise<void>;
	releaseSync(): void;
}

const inProcessLeases = new Map<string, SessionLeaseHandle>();
const inProcessPending = new Set<string>();

function leaseKey(canonicalPath: string): string {
	return process.platform === "win32" ? canonicalPath.toLowerCase() : canonicalPath;
}

/** Path passed to `@veyyon/utils/file-lock` (which appends `.lock`). */
export function sessionLeaseLockTarget(canonicalPath: string): string {
	return `${canonicalPath}${LEASE_SUFFIX}`;
}

/** On-disk lock directory path for a canonical session file path. */
export function sessionLeaseLockDirectory(canonicalPath: string): string {
	return `${sessionLeaseLockTarget(canonicalPath)}.lock`;
}

async function canonicalizeLeaseTarget(
	sessionFile: string,
	options: { ensureParent: boolean },
): Promise<string | undefined> {
	const resolved = path.resolve(sessionFile);
	try {
		return await fs.realpath(resolved);
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
	const parent = path.dirname(resolved);
	if (options.ensureParent) {
		await fs.mkdir(parent, { recursive: true });
		return path.join(await fs.realpath(parent), path.basename(resolved));
	}
	try {
		return path.join(await fs.realpath(parent), path.basename(resolved));
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
}

function canonicalizeLeaseTargetSync(sessionFile: string, options: { ensureParent: boolean }): string | undefined {
	const resolved = path.resolve(sessionFile);
	try {
		return fsSync.realpathSync(resolved);
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
	const parent = path.dirname(resolved);
	if (options.ensureParent) {
		fsSync.mkdirSync(parent, { recursive: true });
		return path.join(fsSync.realpathSync(parent), path.basename(resolved));
	}
	try {
		return path.join(fsSync.realpathSync(parent), path.basename(resolved));
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
}

function parseOwnerPid(raw: string): number | undefined {
	try {
		const parsed = JSON.parse(raw) as { pid?: unknown };
		return typeof parsed?.pid === "number" && Number.isSafeInteger(parsed.pid) && parsed.pid > 0
			? parsed.pid
			: undefined;
	} catch {
		return undefined;
	}
}

async function readLeaseOwnerPid(canonicalPath: string): Promise<number | undefined> {
	const infoPath = path.join(sessionLeaseLockDirectory(canonicalPath), "info");
	try {
		const stat = await fs.lstat(infoPath);
		if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 1 || stat.size > MAX_OWNER_INFO_BYTES) {
			return undefined;
		}
		return parseOwnerPid(await fs.readFile(infoPath, "utf8"));
	} catch {
		return undefined;
	}
}

function readLeaseOwnerPidSync(canonicalPath: string): number | undefined {
	const infoPath = path.join(sessionLeaseLockDirectory(canonicalPath), "info");
	try {
		const stat = fsSync.lstatSync(infoPath);
		if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 1 || stat.size > MAX_OWNER_INFO_BYTES) {
			return undefined;
		}
		return parseOwnerPid(fsSync.readFileSync(infoPath, "utf8"));
	} catch {
		return undefined;
	}
}

function isLockContentionError(error: unknown): boolean {
	if (error instanceof FileLockQueueTimeoutError) return true;
	const message = errorMessage(error);
	return message.includes("Failed to acquire lock");
}

function leaseBusyError(canonicalPath: string, ownerPid: number | undefined, cause?: unknown): SessionLeaseError {
	const target = escapeTerminalText(canonicalPath);
	const detail = ownerPid !== undefined ? ` (pid ${ownerPid})` : "";
	return new SessionLeaseError(canonicalPath, `Session is already held by another active writer${detail}: ${target}`, {
		cause,
		ownerPid,
	});
}

class AsyncSessionLeaseHandle implements SessionLeaseHandle {
	readonly sessionFile: string;
	readonly canonicalPath: string;
	readonly key: string;
	#fileLock: FileLockHandle;
	#released = false;
	#releasePromise: Promise<void> | undefined;

	constructor(sessionFile: string, canonicalPath: string, key: string, fileLock: FileLockHandle) {
		this.sessionFile = sessionFile;
		this.canonicalPath = canonicalPath;
		this.key = key;
		this.#fileLock = fileLock;
	}

	get isReleased(): boolean {
		return this.#released;
	}

	release(): Promise<void> {
		if (!this.#releasePromise) {
			this.#released = true;
			this.#releasePromise = this.#fileLock.release().finally(() => {
				if (inProcessLeases.get(this.key) === this) inProcessLeases.delete(this.key);
			});
		}
		return this.#releasePromise;
	}

	releaseSync(): void {
		if (this.#released) return;
		this.#released = true;
		if (inProcessLeases.get(this.key) === this) inProcessLeases.delete(this.key);
		this.#releasePromise = this.#fileLock.release().catch((error: unknown) => {
			logger.debug("session-lease: async release from sync path failed", {
				sessionFile: this.canonicalPath,
				error: errorMessage(error),
			});
		});
	}
}

class SyncSessionLeaseHandle implements SessionLeaseHandle {
	readonly sessionFile: string;
	readonly canonicalPath: string;
	readonly key: string;
	#releaseFn: () => void;
	#released = false;

	constructor(sessionFile: string, canonicalPath: string, key: string, releaseFn: () => void) {
		this.sessionFile = sessionFile;
		this.canonicalPath = canonicalPath;
		this.key = key;
		this.#releaseFn = releaseFn;
	}

	get isReleased(): boolean {
		return this.#released;
	}

	async release(): Promise<void> {
		this.releaseSync();
	}

	releaseSync(): void {
		if (this.#released) return;
		this.#released = true;
		try {
			this.#releaseFn();
		} finally {
			if (inProcessLeases.get(this.key) === this) inProcessLeases.delete(this.key);
		}
	}
}

/**
 * Resolve the canonical lease key for `sessionFile`, matching the key stored on
 * {@link SessionLeaseHandle.key}. Returns `undefined` when the parent directory
 * does not exist yet.
 */
export async function resolveSessionLeaseKey(sessionFile: string): Promise<string | undefined> {
	const canonical = await canonicalizeLeaseTarget(sessionFile, { ensureParent: false });
	return canonical === undefined ? undefined : leaseKey(canonical);
}

/** Synchronous twin of {@link resolveSessionLeaseKey}. */
export function resolveSessionLeaseKeySync(sessionFile: string): string | undefined {
	const canonical = canonicalizeLeaseTargetSync(sessionFile, { ensureParent: false });
	return canonical === undefined ? undefined : leaseKey(canonical);
}

/**
 * Acquire an exclusive cross-host writer lease for `sessionFile`.
 *
 * Fails immediately with {@link SessionLeaseError} when another live writer in
 * this process or another process holds the lease. Stale leases left behind by
 * dead or PID-reused processes are automatically reaped by `@veyyon/utils/file-lock`.
 */
export async function acquireSessionLease(sessionFile: string): Promise<SessionLeaseHandle> {
	const canonical = await canonicalizeLeaseTarget(sessionFile, { ensureParent: true });
	if (canonical === undefined) {
		throw new Error(`Cannot resolve session lease path for ${escapeTerminalText(sessionFile)}`);
	}
	const key = leaseKey(canonical);
	if (inProcessPending.has(key) || inProcessLeases.has(key)) {
		throw leaseBusyError(canonical, process.pid);
	}
	inProcessPending.add(key);
	try {
		const fileLock = await acquireFileLock(sessionLeaseLockTarget(canonical), LEASE_LOCK_OPTIONS);
		const handle = new AsyncSessionLeaseHandle(sessionFile, canonical, key, fileLock);
		inProcessLeases.set(key, handle);
		return handle;
	} catch (error) {
		if (isLockContentionError(error)) {
			const ownerPid = await readLeaseOwnerPid(canonical);
			throw leaseBusyError(canonical, ownerPid, error);
		}
		throw error;
	} finally {
		inProcessPending.delete(key);
	}
}

/** Synchronous twin of {@link acquireSessionLease}, for synchronous journal mutation paths. */
export function acquireSessionLeaseSync(sessionFile: string): SessionLeaseHandle {
	const canonical = canonicalizeLeaseTargetSync(sessionFile, { ensureParent: true });
	if (canonical === undefined) {
		throw new Error(`Cannot resolve session lease path for ${escapeTerminalText(sessionFile)}`);
	}
	const key = leaseKey(canonical);
	if (inProcessPending.has(key) || inProcessLeases.has(key)) {
		throw leaseBusyError(canonical, process.pid);
	}
	inProcessPending.add(key);
	try {
		const releaseFn = acquireFileLockSync(sessionLeaseLockTarget(canonical), {
			retries: LEASE_LOCK_OPTIONS.retries,
			retryDelayMs: LEASE_LOCK_OPTIONS.retryDelayMs,
		});
		const handle = new SyncSessionLeaseHandle(sessionFile, canonical, key, releaseFn);
		inProcessLeases.set(key, handle);
		return handle;
	} catch (error) {
		if (isLockContentionError(error)) {
			const ownerPid = readLeaseOwnerPidSync(canonical);
			throw leaseBusyError(canonical, ownerPid, error);
		}
		throw error;
	} finally {
		inProcessPending.delete(key);
	}
}

/** Run `fn` while holding an exclusive cross-host writer lease on `sessionFile`. */
export async function withSessionLease<T>(sessionFile: string, fn: () => Promise<T>): Promise<T> {
	const lease = await acquireSessionLease(sessionFile);
	try {
		return await fn();
	} finally {
		await lease.release();
	}
}

/**
 * Refuse a journal mutation when another active writer holds a lease on `sessionFile`.
 *
 * When no lease directory exists on disk and no in-process lease is registered,
 * returns after a single `lstat` without creating or mutating any files. When a
 * stale lease from a dead or PID-reused process is found, reaps it via
 * `@veyyon/utils/file-lock`.
 */
export async function assertNoActiveSessionLease(
	sessionFile: string,
	options?: { ignoreHandle?: SessionLeaseHandle },
): Promise<void> {
	const canonical = await canonicalizeLeaseTarget(sessionFile, { ensureParent: false });
	if (canonical === undefined) return;
	const key = leaseKey(canonical);
	if (inProcessPending.has(key)) {
		throw leaseBusyError(canonical, process.pid);
	}
	const existing = inProcessLeases.get(key);
	if (existing) {
		if (existing === options?.ignoreHandle) return;
		throw leaseBusyError(canonical, process.pid);
	}
	const lockDir = sessionLeaseLockDirectory(canonical);
	try {
		await fs.lstat(lockDir);
	} catch (error) {
		if (isEnoent(error)) return;
		throw error;
	}
	const probe = await tryWithFileLock(sessionLeaseLockTarget(canonical), async () => {}, {
		retries: 1,
		retryDelayMs: 0,
		queueWaitMs: 1,
	});
	if (!probe.acquired) {
		const ownerPid = await readLeaseOwnerPid(canonical);
		throw leaseBusyError(canonical, ownerPid);
	}
}

/** Synchronous twin of {@link assertNoActiveSessionLease}. */
export function assertNoActiveSessionLeaseSync(
	sessionFile: string,
	options?: { ignoreHandle?: SessionLeaseHandle },
): void {
	const canonical = canonicalizeLeaseTargetSync(sessionFile, { ensureParent: false });
	if (canonical === undefined) return;
	const key = leaseKey(canonical);
	if (inProcessPending.has(key)) {
		throw leaseBusyError(canonical, process.pid);
	}
	const existing = inProcessLeases.get(key);
	if (existing) {
		if (existing === options?.ignoreHandle) return;
		throw leaseBusyError(canonical, process.pid);
	}
	const lockDir = sessionLeaseLockDirectory(canonical);
	try {
		fsSync.lstatSync(lockDir);
	} catch (error) {
		if (isEnoent(error)) return;
		throw error;
	}
	try {
		const release = acquireFileLockSync(sessionLeaseLockTarget(canonical), { retries: 1, retryDelayMs: 0 });
		release();
	} catch (error) {
		if (isLockContentionError(error)) {
			const ownerPid = readLeaseOwnerPidSync(canonical);
			throw leaseBusyError(canonical, ownerPid, error);
		}
		throw error;
	}
}
