import { describe, expect, it } from "bun:test";
import {
	type ExecutableIdentity,
	isRunningImageReplaced,
	resolveWorkerSpawnCmd,
} from "@veyyon/coding-agent/subprocess/worker-client";
import { JS_EVAL_PROCESS_ARG } from "@veyyon/coding-agent/worker-args";

const PROC_SELF_EXE = "/proc/self/exe";
const EXEC_PATH = "/usr/local/bin/veyyon";

function makeStatLookup(
	entries: Record<string, ExecutableIdentity | undefined | Error>,
): (filePath: string) => ExecutableIdentity | undefined {
	return filePath => {
		const entry = entries[filePath];
		if (entry instanceof Error) throw entry;
		return entry;
	};
}

describe("isRunningImageReplaced", () => {
	it("returns true when inode differs from /proc/self/exe", () => {
		const stat = makeStatLookup({
			[PROC_SELF_EXE]: { dev: 100, ino: 1001 },
			[EXEC_PATH]: { dev: 100, ino: 2002 },
		});
		expect(isRunningImageReplaced(EXEC_PATH, stat)).toBe(true);
	});

	it("returns true when device differs from /proc/self/exe", () => {
		const stat = makeStatLookup({
			[PROC_SELF_EXE]: { dev: 100, ino: 1001 },
			[EXEC_PATH]: { dev: 200, ino: 1001 },
		});
		expect(isRunningImageReplaced(EXEC_PATH, stat)).toBe(true);
	});

	it("returns true when execPath stat returns undefined", () => {
		const stat = makeStatLookup({
			[PROC_SELF_EXE]: { dev: 100, ino: 1001 },
			[EXEC_PATH]: undefined,
		});
		expect(isRunningImageReplaced(EXEC_PATH, stat)).toBe(true);
	});

	it("returns true when execPath stat throws", () => {
		const stat = makeStatLookup({
			[PROC_SELF_EXE]: { dev: 100, ino: 1001 },
			[EXEC_PATH]: new Error("ENOENT"),
		});
		expect(isRunningImageReplaced(EXEC_PATH, stat)).toBe(true);
	});

	it("returns false when (dev, ino) matches /proc/self/exe", () => {
		const stat = makeStatLookup({
			[PROC_SELF_EXE]: { dev: 100, ino: 1001 },
			[EXEC_PATH]: { dev: 100, ino: 1001 },
		});
		expect(isRunningImageReplaced(EXEC_PATH, stat)).toBe(false);
	});

	it("returns false when /proc/self/exe cannot be stat'd", () => {
		const throwing = makeStatLookup({
			[PROC_SELF_EXE]: new Error("ENOENT"),
			[EXEC_PATH]: { dev: 100, ino: 1001 },
		});
		const missing = makeStatLookup({
			[PROC_SELF_EXE]: undefined,
			[EXEC_PATH]: { dev: 100, ino: 1001 },
		});
		expect(isRunningImageReplaced(EXEC_PATH, throwing)).toBe(false);
		expect(isRunningImageReplaced(EXEC_PATH, missing)).toBe(false);
	});
});

describe("resolveWorkerSpawnCmd sameBuild", () => {
	it("spawns /proc/self/exe on Linux when compiled, sameBuild is true, and (dev, ino) differs", () => {
		const result = resolveWorkerSpawnCmd(JS_EVAL_PROCESS_ARG, {
			sameBuild: true,
			platform: "linux",
			compiled: true,
			execPath: EXEC_PATH,
			statSync: makeStatLookup({
				[PROC_SELF_EXE]: { dev: 42, ino: 1 },
				[EXEC_PATH]: { dev: 42, ino: 2 },
			}),
		});
		expect(result).toEqual({ cmd: [PROC_SELF_EXE, JS_EVAL_PROCESS_ARG] });
	});

	it("spawns /proc/self/exe on Linux when compiled, sameBuild is true, and execPath stat fails", () => {
		const missingResult = resolveWorkerSpawnCmd(JS_EVAL_PROCESS_ARG, {
			sameBuild: true,
			platform: "linux",
			compiled: true,
			execPath: EXEC_PATH,
			statSync: makeStatLookup({
				[PROC_SELF_EXE]: { dev: 42, ino: 1 },
				[EXEC_PATH]: undefined,
			}),
		});
		const errorResult = resolveWorkerSpawnCmd(JS_EVAL_PROCESS_ARG, {
			sameBuild: true,
			platform: "linux",
			compiled: true,
			execPath: EXEC_PATH,
			statSync: makeStatLookup({
				[PROC_SELF_EXE]: { dev: 42, ino: 1 },
				[EXEC_PATH]: new Error("EACCES"),
			}),
		});
		expect(missingResult).toEqual({ cmd: [PROC_SELF_EXE, JS_EVAL_PROCESS_ARG] });
		expect(errorResult).toEqual({ cmd: [PROC_SELF_EXE, JS_EVAL_PROCESS_ARG] });
	});

	it("keeps execPath on Linux when (dev, ino) matches", () => {
		const result = resolveWorkerSpawnCmd(JS_EVAL_PROCESS_ARG, {
			sameBuild: true,
			platform: "linux",
			compiled: true,
			execPath: EXEC_PATH,
			statSync: makeStatLookup({
				[PROC_SELF_EXE]: { dev: 42, ino: 99 },
				[EXEC_PATH]: { dev: 42, ino: 99 },
			}),
		});
		expect(result).toEqual({ cmd: [EXEC_PATH, JS_EVAL_PROCESS_ARG] });
	});

	it("keeps execPath when sameBuild is false or omitted without calling stat", () => {
		let calls = 0;
		const statSync = () => {
			calls += 1;
			return undefined;
		};
		expect(
			resolveWorkerSpawnCmd(JS_EVAL_PROCESS_ARG, {
				sameBuild: false,
				platform: "linux",
				compiled: true,
				execPath: EXEC_PATH,
				statSync,
			}),
		).toEqual({ cmd: [EXEC_PATH, JS_EVAL_PROCESS_ARG] });
		expect(
			resolveWorkerSpawnCmd(JS_EVAL_PROCESS_ARG, {
				platform: "linux",
				compiled: true,
				execPath: EXEC_PATH,
				statSync,
			}),
		).toEqual({ cmd: [EXEC_PATH, JS_EVAL_PROCESS_ARG] });
		expect(calls).toBe(0);
	});

	it("keeps execPath on non-Linux platforms without calling stat", () => {
		let calls = 0;
		const statSync = () => {
			calls += 1;
			return undefined;
		};
		for (const platform of ["darwin", "win32"] as const) {
			expect(
				resolveWorkerSpawnCmd(JS_EVAL_PROCESS_ARG, {
					sameBuild: true,
					platform,
					compiled: true,
					execPath: EXEC_PATH,
					statSync,
				}),
			).toEqual({ cmd: [EXEC_PATH, JS_EVAL_PROCESS_ARG] });
		}
		expect(calls).toBe(0);
	});

	it("keeps execPath when not running as a compiled binary without calling stat", () => {
		let calls = 0;
		const statSync = () => {
			calls += 1;
			return undefined;
		};
		const result = resolveWorkerSpawnCmd(JS_EVAL_PROCESS_ARG, {
			sameBuild: true,
			platform: "linux",
			compiled: false,
			execPath: EXEC_PATH,
			statSync,
		});
		expect(result.cmd[0]).toBe(EXEC_PATH);
		expect(result.cmd[result.cmd.length - 1]).toBe(JS_EVAL_PROCESS_ARG);
		expect(calls).toBe(0);
	});
});
