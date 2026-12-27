import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
	buildCheckTsEnv,
	DEFAULT_GOMAXPROCS,
	DEFAULT_GOMEMLIMIT,
	listWorkspaceCheckTypeDirs,
	runCheckTs,
} from "./check-ts";

const SAMPLE_WORKSPACES = ["contracts/model", "packages/utils", "packages/ai"] as const;

async function withTempLockPath<T>(fn: (lockPath: string) => Promise<T>): Promise<T> {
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

describe("runCheckTs cross-process lock", () => {
	it("serializes concurrent callers on the same lockfile and releases it afterwards", async () => {
		await withTempLockPath(async lockPath => {
			const events: string[] = [];
			const firstStarted = Promise.withResolvers<void>();
			const releaseFirst = Promise.withResolvers<void>();

			const first = runCheckTs(
				async command => {
					if (command[2] === "check:types") {
						events.push("first:start");
						firstStarted.resolve();
						await releaseFirst.promise;
						events.push("first:end");
					}
					return 0;
				},
				{ lockPath, pollIntervalMs: 10, workspaceDirs: ["packages/utils"] },
			);

			await firstStarted.promise;

			const second = runCheckTs(
				async command => {
					if (command[2] === "check:types") {
						events.push("second:start");
						events.push("second:end");
					}
					return 0;
				},
				{ lockPath, pollIntervalMs: 10, workspaceDirs: ["packages/utils"] },
			);

			await delay(50);
			expect(events).toEqual(["first:start"]);

			releaseFirst.resolve();
			expect(await first).toBe(0);
			expect(await second).toBe(0);
			expect(events).toEqual(["first:start", "first:end", "second:start", "second:end"]);

			await expect(fs.stat(lockPath)).rejects.toThrow();
		});
	});

	it("recovers from a stale lockfile left by a dead PID", async () => {
		await withTempLockPath(async lockPath => {
			await fs.writeFile(
				lockPath,
				JSON.stringify({ pid: 999_999_999, startedAt: new Date(0).toISOString() }),
				"utf8",
			);

			const code = await runCheckTs(async () => 0, {
				lockPath,
				pollIntervalMs: 10,
				workspaceDirs: ["packages/utils"],
			});
			expect(code).toBe(0);
			await expect(fs.stat(lockPath)).rejects.toThrow();
		});
	});
});
