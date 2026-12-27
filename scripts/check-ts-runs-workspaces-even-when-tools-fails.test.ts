import { describe, expect, it } from "bun:test";
import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import {
	buildCheckTsEnv,
	DEFAULT_GOMAXPROCS,
	DEFAULT_GOMEMLIMIT,
	listWorkspaceCheckTypeDirs,
	runCheckTs,
	withCheckTsLock,
} from "./check-ts";

const SAMPLE_WORKSPACES = ["contracts/model", "packages/utils", "packages/ai"] as const;

async function withTempLockPath<T>(fn: (lockPath: string) => Promise<T>): Promise<T> {
	// Windows can redirect AppContainer TEMP to a directory created on first use.
	await fs.mkdir(os.tmpdir(), { recursive: true });
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "check-ts-lock-test-"));
	try {
		return await fn(path.join(dir, "check-ts.lock"));
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}

describe("runCheckTs", () => {
	it("runs workspace typechecks even when root tools typecheck fails and preserves nonzero exit", async () => {
		await withTempLockPath(async lockPath => {
			const calls: string[][] = [];
			const code = await runCheckTs(
				async command => {
					calls.push(command);
					return calls.length === 1 ? 2 : 0;
				},
				{ lockPath, pollIntervalMs: 10, workspaceDirs: SAMPLE_WORKSPACES },
			);
			expect(calls).toEqual([
				["bun", "run", "check:types"],
				["bun", "run", "--cwd", "contracts/model", "check:types"],
				["bun", "run", "--cwd", "packages/utils", "check:types"],
				["bun", "run", "--cwd", "packages/ai", "check:types"],
			]);
			expect(code).toBe(2);
		});
	});

	it("runs subsequent workspaces even when an earlier workspace fails and returns nonzero", async () => {
		await withTempLockPath(async lockPath => {
			const calls: string[][] = [];
			const code = await runCheckTs(
				async command => {
					calls.push(command);
					return calls.length === 2 ? 3 : 0;
				},
				{ lockPath, pollIntervalMs: 10, workspaceDirs: SAMPLE_WORKSPACES },
			);
			expect(calls).toEqual([
				["bun", "run", "check:types"],
				["bun", "run", "--cwd", "contracts/model", "check:types"],
				["bun", "run", "--cwd", "packages/utils", "check:types"],
				["bun", "run", "--cwd", "packages/ai", "check:types"],
			]);
			expect(code).toBe(3);
		});
	});

	it("runs workspace typechecks strictly sequentially with maxInFlight === 1 and never uses --workspaces", async () => {
		await withTempLockPath(async lockPath => {
			let inFlight = 0;
			let maxInFlight = 0;
			const calls: string[][] = [];

			const code = await runCheckTs(
				async command => {
					inFlight++;
					if (inFlight > maxInFlight) maxInFlight = inFlight;
					calls.push(command);
					await delay(10);
					inFlight--;
					return 0;
				},
				{ lockPath, pollIntervalMs: 10, workspaceDirs: SAMPLE_WORKSPACES },
			);

			expect(code).toBe(0);
			expect(maxInFlight).toBe(1);
			expect(calls.length).toBe(1 + SAMPLE_WORKSPACES.length);
			for (const command of calls) {
				expect(command).not.toContain("--workspaces");
			}
		});
	});

	it("runs workspace typechecks even when root tools step rejects and returns nonzero", async () => {
		await withTempLockPath(async lockPath => {
			const calls: string[][] = [];
			const code = await runCheckTs(
				async command => {
					calls.push(command);
					if (calls.length === 1) throw new Error("spawn EAGAIN");
					return 0;
				},
				{ lockPath, pollIntervalMs: 10, workspaceDirs: SAMPLE_WORKSPACES },
			);
			expect(calls).toEqual([
				["bun", "run", "check:types"],
				["bun", "run", "--cwd", "contracts/model", "check:types"],
				["bun", "run", "--cwd", "packages/utils", "check:types"],
				["bun", "run", "--cwd", "packages/ai", "check:types"],
			]);
			expect(code).toBe(1);
		});
	});

	it("returns zero when all steps pass and discovers repo workspaces deterministically", async () => {
		const discovered = listWorkspaceCheckTypeDirs();
		expect(discovered.length).toBeGreaterThan(10);
		expect(discovered).toEqual([...discovered].sort());

		await withTempLockPath(async lockPath => {
			const code = await runCheckTs(async () => 0, {
				lockPath,
				pollIntervalMs: 10,
				workspaceDirs: SAMPLE_WORKSPACES,
			});
			expect(code).toBe(0);
		});
	});
});

describe("buildCheckTsEnv", () => {
	it("defaults GOMAXPROCS and GOMEMLIMIT when unset", () => {
		const env = buildCheckTsEnv({ PATH: "/usr/bin" });
		expect(env.GOMAXPROCS).toBe(DEFAULT_GOMAXPROCS);
		expect(env.GOMEMLIMIT).toBe(DEFAULT_GOMEMLIMIT);
		expect(env.PATH).toBe("/usr/bin");
	});

	it("preserves explicit caller overrides for GOMAXPROCS and GOMEMLIMIT", () => {
		const env = buildCheckTsEnv({
			GOMAXPROCS: "4",
			GOMEMLIMIT: "3000MiB",
		});
		expect(env.GOMAXPROCS).toBe("4");
		expect(env.GOMEMLIMIT).toBe("3000MiB");
	});
});

describe("withCheckTsLock", () => {
	it("admits only one of four concurrent callers in each of ten trials", async () => {
		await withTempLockPath(async lockPath => {
			for (let trial = 0; trial < 10; trial++) {
				let active = 0;
				let maxConcurrent = 0;
				await Promise.all(
					Array.from({ length: 4 }, () =>
						withCheckTsLock(
							async () => {
								maxConcurrent = Math.max(maxConcurrent, ++active);
								await delay(5);
								active--;
							},
							{ lockPath },
						),
					),
				);
				expect(maxConcurrent).toBe(1);
			}
		});
	});

	it("releases the transaction and queue after a rejected step", async () => {
		await withTempLockPath(async lockPath => {
			await expect(
				withCheckTsLock(
					async () => {
						throw new Error("step failed");
					},
					{ lockPath },
				),
			).rejects.toThrow("step failed");
			expect(await withCheckTsLock(async () => 42, { lockPath })).toBe(42);
		});
	});

	it("serializes four separate Bun processes", async () => {
		await withTempLockPath(async lockPath => {
			const events = `${lockPath}.events`;
			const script = `
				import { withCheckTsLock } from "./check-ts.ts";
				import { appendFileSync } from "node:fs";
				import { setTimeout as delay } from "node:timers/promises";
				await withCheckTsLock(async () => {
					appendFileSync(process.env.EVENTS, "+");
					await delay(100);
					appendFileSync(process.env.EVENTS, "-");
				}, {pollIntervalMs: 10});
			`;
			const run = promisify(execFile);
			const results = await Promise.all(
				Array.from({ length: 4 }, () =>
					run(process.execPath, ["-e", script], {
						cwd: import.meta.dirname,
						env: { ...process.env, VEYYON_CHECK_TS_LOCK_PATH: lockPath, EVENTS: events },
						windowsHide: true,
						timeout: 15000,
					}),
				),
			);
			for (const result of results) expect(result.stderr).not.toContain("EPERM");
			expect(await fs.readFile(events, "utf8")).toBe("+-+-+-+-");
		});
	}, 20000);
});
