import { Database } from "bun:sqlite";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { REPO_ROOT, typeScriptMembersOf } from "./workspace-layout";

export type StepRunner = (command: string[]) => Promise<number>;

export const DEFAULT_GOMAXPROCS = "2";
export const DEFAULT_GOMEMLIMIT = "1500MiB";
export const DEFAULT_LOCK_POLL_INTERVAL_MS = 100;

export interface CheckTsLockOptions {
	lockPath?: string;
	pollIntervalMs?: number;
}

export interface CheckTsOptions extends CheckTsLockOptions {
	repoRoot?: string;
	workspaceDirs?: readonly string[];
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
		return path.join(programData, "veyyon-check-ts", "veyyon-check-ts.sqlite");
	}
	return path.join(os.tmpdir(), "veyyon-check-ts.sqlite");
}

// node:fs has no portable cross-process flock. SQLite's default rollback journal
// uses OS locks that disappear on process exit. Never unlink the shared file.
const lockQueues = new Map<string, Promise<void>>();

export async function withCheckTsLock<T>(fn: () => Promise<T>, options: CheckTsLockOptions = {}): Promise<T> {
	const lockPath = path.resolve(options.lockPath ?? resolveCheckTsLockPath());
	const key = process.platform === "win32" ? lockPath.toLowerCase() : lockPath;
	const previous = lockQueues.get(key);
	const turn = Promise.withResolvers<void>();
	lockQueues.set(key, turn.promise);
	try {
		await previous;
		await fs.mkdir(path.dirname(lockPath), { recursive: true });
		const db = new Database(lockPath, { create: true, readwrite: true });
		try {
			db.run("PRAGMA busy_timeout = 0");
			for (;;) {
				try {
					db.run("BEGIN EXCLUSIVE");
					break;
				} catch (error) {
					if (!(error instanceof Error && "code" in error && error.code === "SQLITE_BUSY")) throw error;
					await delay(options.pollIntervalMs ?? DEFAULT_LOCK_POLL_INTERVAL_MS);
				}
			}
			try {
				return await fn();
			} finally {
				db.run("ROLLBACK");
			}
		} finally {
			db.close();
		}
	} finally {
		turn.resolve();
		if (lockQueues.get(key) === turn.promise) lockQueues.delete(key);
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
