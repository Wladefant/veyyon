import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	acquireFileLock,
	acquireFileLockSync,
	type FileLockHandle,
	FileLockQueueTimeoutError,
} from "@veyyon/utils/file-lock";
import { isEnoent } from "@veyyon/utils/fs-error";
import * as logger from "@veyyon/utils/logger";
import { escapeTerminalText } from "@veyyon/utils/terminal-safe";
import { errorMessage } from "@veyyon/utils/type-guards";

const LEASE_LOCK_OPTIONS = {
	retries: 3,
	retryDelayMs: 15,
	// Active in-process holders fail immediately via `inProcessLeases`/`inProcessPending`.
	// Give `file-lock.ts`'s turn queue enough budget to outlast `RELEASE_BUSY_BUDGET_MS`
	// (2s) so a release finishing on disk never trips a spurious 1ms queue timeout.
	queueWaitMs: 2_500,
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
const inProcessReleasing = new Map<string, Promise<void>>();
const inProcessDeferredReleases = new Map<string, DeferredAsyncRelease>();
const inProcessIdleYields = new Map<string, Set<() => void>>();

/**
 * Register a synchronous yield hook for an idle temporary session lease.
 * Invoked immediately before any in-process {@link acquireSessionLease} or
 * {@link acquireSessionLeaseSync} checks contention for `key`, allowing an
 * idle synchronous burst lease to relinquish the lock before contention occurs.
 */
export function registerIdleSessionLeaseYield(key: string, onYield: () => void): () => void {
	let hooks = inProcessIdleYields.get(key);
	if (!hooks) {
		hooks = new Set();
		inProcessIdleYields.set(key, hooks);
	}
	hooks.add(onYield);
	return () => {
		const current = inProcessIdleYields.get(key);
		if (!current) return;
		current.delete(onYield);
		if (current.size === 0) inProcessIdleYields.delete(key);
	};
}

function yieldIdleSessionLeases(key: string): void {
	const hooks = inProcessIdleYields.get(key);
	if (!hooks || hooks.size === 0) return;
	for (const hook of [...hooks]) {
		try {
			hook();
		} catch (error) {
			logger.debug("session-lease: idle yield hook failed", {
				key,
				error: errorMessage(error),
			});
		}
	}
}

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
	// `realpathSync.native` resolves via the OS handle without `lstat`-ing every ancestor root
	// (such as `C:\`, which fails with `EPERM` inside Windows AppContainer sandboxes).
	try {
		return fsSync.realpathSync.native(resolved);
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
	const parent = path.dirname(resolved);
	if (options.ensureParent) {
		fsSync.mkdirSync(parent, { recursive: true });
		return path.join(fsSync.realpathSync.native(parent), path.basename(resolved));
	}
	try {
		return path.join(fsSync.realpathSync.native(parent), path.basename(resolved));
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

class DeferredAsyncRelease {
	readonly #key: string;
	readonly #canonicalPath: string;
	#fileLock: FileLockHandle | undefined;
	#releasePromise: Promise<void> | undefined;

	constructor(key: string, canonicalPath: string, fileLock: FileLockHandle) {
		this.#key = key;
		this.#canonicalPath = canonicalPath;
		this.#fileLock = fileLock;
	}

	claim(): FileLockHandle | undefined {
		if (this.#releasePromise !== undefined || this.#fileLock === undefined) return undefined;
		const fileLock = this.#fileLock;
		this.#fileLock = undefined;
		if (inProcessDeferredReleases.get(this.#key) === this) {
			inProcessDeferredReleases.delete(this.#key);
		}
		return fileLock;
	}

	start(): Promise<void> {
		if (this.#releasePromise !== undefined) return this.#releasePromise;
		const fileLock = this.#fileLock;
		this.#fileLock = undefined;
		if (inProcessDeferredReleases.get(this.#key) === this) {
			inProcessDeferredReleases.delete(this.#key);
		}
		if (fileLock === undefined) {
			this.#releasePromise = Promise.resolve();
			return this.#releasePromise;
		}
		const releasePromise = fileLock.release().finally(() => {
			if (inProcessReleasing.get(this.#key) === releasePromise) {
				inProcessReleasing.delete(this.#key);
			}
		});
		this.#releasePromise = releasePromise;
		inProcessReleasing.set(this.#key, releasePromise);
		return releasePromise;
	}

	startDetached(): void {
		void this.start().catch((error: unknown) => {
			logger.debug("session-lease: async release from sync path failed", {
				sessionFile: this.#canonicalPath,
				error: errorMessage(error),
			});
		});
	}
}

class AsyncSessionLeaseHandle implements SessionLeaseHandle {
	readonly sessionFile: string;
	readonly canonicalPath: string;
	readonly key: string;
	#fileLock: FileLockHandle;
	#released = false;
	#releasePromise: Promise<void> | undefined;
	#deferredRelease: DeferredAsyncRelease | undefined;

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
		if (this.#releasePromise !== undefined) return this.#releasePromise;
		if (this.#deferredRelease !== undefined) {
			this.#releasePromise = this.#deferredRelease.start();
			return this.#releasePromise;
		}
		this.#released = true;
		if (inProcessLeases.get(this.key) === this) inProcessLeases.delete(this.key);
		const deferred = new DeferredAsyncRelease(this.key, this.canonicalPath, this.#fileLock);
		this.#deferredRelease = deferred;
		inProcessDeferredReleases.set(this.key, deferred);
		// Defer the on-disk unlock by one microtask so a same-tick sync handoff
		// (`acquireSessionLeaseSync`) can reclaim the live lock handle, while async
		// handoffs (`acquireSessionLease`) start and await the unlock immediately.
		this.#releasePromise = Promise.resolve().then(() => deferred.start());
		return this.#releasePromise;
	}

	releaseSync(): void {
		if (this.#released) return;
		this.#released = true;
		if (inProcessLeases.get(this.key) === this) inProcessLeases.delete(this.key);
		const deferred = new DeferredAsyncRelease(this.key, this.canonicalPath, this.#fileLock);
		this.#deferredRelease = deferred;
		inProcessDeferredReleases.set(this.key, deferred);
		queueMicrotask(() => {
			deferred.startDetached();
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
	yieldIdleSessionLeases(key);
	if (inProcessPending.has(key) || inProcessLeases.has(key)) {
		throw leaseBusyError(canonical, process.pid);
	}
	inProcessPending.add(key);
	try {
		const deferred = inProcessDeferredReleases.get(key);
		if (deferred !== undefined) {
			await deferred.start().catch(() => undefined);
		} else {
			const releasing = inProcessReleasing.get(key);
			if (releasing !== undefined) {
				await releasing.catch(() => undefined);
			}
		}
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
	yieldIdleSessionLeases(key);
	if (inProcessPending.has(key) || inProcessLeases.has(key) || inProcessReleasing.has(key)) {
		throw leaseBusyError(canonical, process.pid);
	}
	inProcessPending.add(key);
	try {
		const reclaimedLock = inProcessDeferredReleases.get(key)?.claim();
		if (reclaimedLock !== undefined) {
			const handle = new AsyncSessionLeaseHandle(sessionFile, canonical, key, reclaimedLock);
			inProcessLeases.set(key, handle);
			return handle;
		}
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
export async function withSessionLease<T>(
	sessionFile: string,
	fn: (lease: SessionLeaseHandle) => Promise<T>,
): Promise<T> {
	const lease = await acquireSessionLease(sessionFile);
	try {
		return await fn(lease);
	} finally {
		await lease.release();
	}
}

/** Synchronous twin of {@link withSessionLease}, for synchronous journal mutation paths. */
export function withSessionLeaseSync<T>(sessionFile: string, fn: (lease: SessionLeaseHandle) => T): T {
	const lease = acquireSessionLeaseSync(sessionFile);
	try {
		return fn(lease);
	} finally {
		lease.releaseSync();
	}
}
