import { spawn } from "node:child_process";
import { constants as fsConstants, readFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { REPO_ROOT, typeScriptMembersOf } from "./workspace-layout";

export type StepRunner = (command: string[]) => Promise<number>;

export const DEFAULT_GOMAXPROCS = "2";
export const DEFAULT_GOMEMLIMIT = "1500MiB";
export const DEFAULT_LOCK_POLL_INTERVAL_MS = 100;
export const DEFAULT_LOCK_STALE_MS = 30 * 60 * 1000;
const UNREADABLE_LOCK_GRACE_MS = 1000;

export interface CheckTsLockOptions {
	lockPath?: string;
	pollIntervalMs?: number;
	staleMs?: number;
}

export interface CheckTsOptions extends CheckTsLockOptions {
	repoRoot?: string;
	workspaceDirs?: readonly string[];
}

interface LockMetadata {
	pid: number;
	startedAt: string;
}

/**
 * Return workspace member directories that declare a `check:types` script,
 * sorted deterministically so `runCheckTs` can execute them strictly one at a time.
 */
export function listWorkspaceCheckTypeDirs(repoRoot: string = REPO_ROOT): string[] {
	const dirs: string[] = [];
	for (const memberDir of typeScriptMembersOf(repoRoot)) {
		const manifestPath = path.join(repoRoot, memberDir, "package.json");
		const parsed: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
		if (typeof parsed !== "object" || parsed === null) continue;
		const scripts = (parsed as { scripts?: unknown }).scripts;
		if (typeof scripts !== "object" || scripts === null) continue;
		const checkTypes = (scripts as Record<string, unknown>)["check:types"];
		if (typeof checkTypes === "string" && checkTypes.trim().length > 0) {
			dirs.push(memberDir);
		}
	}
	return dirs.sort();
}

/**
 * Build the child environment for `tsgo` typecheck steps with bounded Go
 * runtime defaults when unset, preserving any explicit caller overrides.
 */
export function buildCheckTsEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...baseEnv };
	if (!env.GOMAXPROCS) {
		env.GOMAXPROCS = DEFAULT_GOMAXPROCS;
	}
	if (!env.GOMEMLIMIT) {
		env.GOMEMLIMIT = DEFAULT_GOMEMLIMIT;
	}
	return env;
}

export function resolveCheckTsLockPath(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): string {
	const override = env.VEYYON_CHECK_TS_LOCK_PATH?.trim();
	if (override) {
		return override;
	}
	if (platform === "win32" && !env.VEYYON_TEST_SANDBOX) {
		const programData = env.ProgramData?.trim() || "C:\\ProgramData";
		return path.join(programData, "veyyon-check-ts", "veyyon-check-ts.lock");
	}
	return path.join(os.tmpdir(), "veyyon-check-ts.lock");
}

function isErrnoCode(error: unknown, code: string): boolean {
	return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === code;
}

function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) {
		return false;
	}
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		if (isErrnoCode(error, "ESRCH")) {
			return false;
		}
		// EPERM means the process exists under another privilege context.
		return true;
	}
}

function parseLockMetadata(raw: string): LockMetadata | null {
	try {
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed !== "object" || parsed === null) return null;
		const candidate = parsed as { pid?: unknown; startedAt?: unknown };
		if (typeof candidate.pid !== "number" || typeof candidate.startedAt !== "string") {
			return null;
		}
		return { pid: candidate.pid, startedAt: candidate.startedAt };
	} catch {
		return null;
	}
}

async function isLockStale(lockPath: string, staleMs: number): Promise<boolean> {
	let raw: string;
	try {
		raw = await fs.readFile(lockPath, "utf8");
	} catch (error) {
		return isErrnoCode(error, "ENOENT");
	}

	const metadata = parseLockMetadata(raw);
	if (metadata) {
		if (!isPidAlive(metadata.pid)) {
			return true;
		}
		const startedAtMs = Date.parse(metadata.startedAt);
		if (!Number.isNaN(startedAtMs) && Date.now() - startedAtMs >= staleMs) {
			return true;
		}
		return false;
	}

	// Lockfile may be mid-write by a concurrent creator; only reclaim if past grace period.
	try {
		const stat = await fs.stat(lockPath);
		return Date.now() - stat.mtimeMs >= Math.min(UNREADABLE_LOCK_GRACE_MS, staleMs);
	} catch (error) {
		return isErrnoCode(error, "ENOENT");
	}
}

async function acquireCheckTsLock(lockPath: string, pollIntervalMs: number, staleMs: number): Promise<void> {
	await fs.mkdir(path.dirname(lockPath), { recursive: true });
	const payload = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() });

	while (true) {
		try {
			const handle = await fs.open(lockPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
			try {
				await handle.writeFile(payload, "utf8");
			} finally {
				await handle.close();
			}
			return;
		} catch (error) {
			if (!isErrnoCode(error, "EEXIST")) {
				throw error;
			}
			if (await isLockStale(lockPath, staleMs)) {
				try {
					await fs.unlink(lockPath);
				} catch (unlinkError) {
					if (!isErrnoCode(unlinkError, "ENOENT")) {
						throw unlinkError;
					}
				}
				continue;
			}
			await delay(pollIntervalMs);
		}
	}
}

async function releaseCheckTsLock(lockPath: string): Promise<void> {
	try {
		await fs.unlink(lockPath);
	} catch (error) {
		if (!isErrnoCode(error, "ENOENT")) {
			throw error;
		}
	}
}

export async function withCheckTsLock<T>(fn: () => Promise<T>, options: CheckTsLockOptions = {}): Promise<T> {
	let lockPath = options.lockPath ?? resolveCheckTsLockPath();
	const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_LOCK_POLL_INTERVAL_MS;
	const staleMs = options.staleMs ?? DEFAULT_LOCK_STALE_MS;

	try {
		await acquireCheckTsLock(lockPath, pollIntervalMs, staleMs);
	} catch (error) {
		// Inside restricted sandboxes (e.g., Windows AppContainer), ProgramData is read-only.
		// Fall back to os.tmpdir() only when no explicit lockPath/VEYYON_CHECK_TS_LOCK_PATH was supplied.
		if (
			!options.lockPath &&
			!process.env.VEYYON_CHECK_TS_LOCK_PATH?.trim() &&
			(isErrnoCode(error, "EACCES") || isErrnoCode(error, "EPERM"))
		) {
			lockPath = path.join(os.tmpdir(), "veyyon-check-ts.lock");
			await acquireCheckTsLock(lockPath, pollIntervalMs, staleMs);
		} else {
			throw error;
		}
	}
	try {
		return await fn();
	} finally {
		await releaseCheckTsLock(lockPath);
	}
}

function spawnCommand(command: string[]): Promise<number> {
	const { promise, resolve, reject } = Promise.withResolvers<number>();
	const [cmd, ...args] = command;
	if (!cmd) {
		reject(new Error("Empty command"));
		return promise;
	}
	const child = spawn(cmd, args, {
		stdio: "inherit",
		windowsHide: true,
		env: buildCheckTsEnv(),
	});
	if (process.platform === "win32" && typeof child.pid === "number") {
		try {
			os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
		} catch {
			// Best-effort priority lowering; do not fail typecheck if restricted.
		}
	}
	child.on("error", reject);
	child.on("close", (code, signal) => {
		if (code !== null) {
			resolve(code);
		} else {
			resolve(signal ? 1 : 0);
		}
	});
	return promise;
}

/**
 * Run root tools typecheck and every workspace `check:types` strictly sequentially
 * (concurrency = 1) under a host-wide cross-process lock, without short-circuiting
 * on failure so diagnostics from every package still surface.
 */
export async function runCheckTs(runStep: StepRunner = spawnCommand, options?: CheckTsOptions): Promise<number> {
	const workspaceDirs = options?.workspaceDirs ?? listWorkspaceCheckTypeDirs(options?.repoRoot);
	return await withCheckTsLock(async () => {
		let toolsCode = 0;
		try {
			toolsCode = await runStep(["bun", "run", "check:types"]);
		} catch (error) {
			console.error("Root tools typecheck failed to run:", error instanceof Error ? error.message : String(error));
			toolsCode = 1;
		}

		let workspacesCode = 0;
		for (const memberDir of workspaceDirs) {
			try {
				const code = await runStep(["bun", "run", "--cwd", memberDir, "check:types"]);
				if (code !== 0 && workspacesCode === 0) {
					workspacesCode = code;
				}
			} catch (error) {
				console.error(
					`Workspace typecheck failed to run (${memberDir}):`,
					error instanceof Error ? error.message : String(error),
				);
				if (workspacesCode === 0) {
					workspacesCode = 1;
				}
			}
		}

		if (toolsCode !== 0) return toolsCode;
		if (workspacesCode !== 0) return workspacesCode;
		return 0;
	}, options);
}

if (import.meta.main) {
	const exitCode = await runCheckTs();
	if (exitCode !== 0) {
		process.exitCode = exitCode;
	}
}
