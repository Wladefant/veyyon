/**
 * Abort signals and timeouts stay active until inherited stdout/stderr collection finishes.
 *
 * WHY THIS SUITE EXISTS. `ChildProcess.attachSignal()` and `ChildProcess.attachTimeout()` used to
 * tear down cancellation as soon as `proc.exited` resolved, and `attachTimeout()` skipped attaching
 * altogether when `proc.killed` was already true (which Bun sets when a fast root exits before
 * `spawn()` returns). Meanwhile `wait()` and the output helpers (`text()`, `bytes()`, `blob()`,
 * `json()`, `arrayBuffer()`) still waited for full stdout/stderr EOF without cancellable readers.
 * Any descendant that inherited stdout or stderr and outlived the root therefore hung the caller
 * indefinitely past its timeout or abort signal.
 *
 * The class this closes: post-root-exit output hangs across stdout and stderr, across timeout and
 * `AbortSignal` cancellation (including signals aborted while idle before a delayed read starts,
 * and signals aborted after an earlier graceful stop let the root exit), across every output helper,
 * and without leaking timers or abort listeners once collection completes.
 *
 * What it does NOT catch: descendants that change session/process group on POSIX without a Linux
 * subreaper (only the detached process group on POSIX or the retained Windows root handle's
 * Toolhelp tree walk can be signalled; non-detached POSIX orphans are released by pipe reader
 * cutoff alone).
 */

import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Process, ProcessStatus } from "@veyyon/natives";
import { ChildProcess, type ExecResult, exec, ProcessAbortError, spawn, TimeoutError } from "../src/ptree";

const BLOCK_FOREVER = `${JSON.stringify(process.execPath)} -e 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)'`;

interface Restorable {
	mockRestore(): void;
}

async function waitForExitOrKill(pid: number | undefined, timeoutMs = 2_000): Promise<boolean> {
	if (!pid) return true;
	const handle = Process.fromPid(pid);
	if (!handle) return true;
	const deadline = Date.now() + timeoutMs;
	let status = handle.status();
	while (status === ProcessStatus.Running && Date.now() < deadline) {
		await sleep(10);
		status = Process.fromPid(pid)?.status() ?? ProcessStatus.Exited;
	}
	return status !== ProcessStatus.Running;
}

async function cleanupOrphan(pid: number | undefined): Promise<void> {
	if (!pid) return;
	const handle = Process.fromPid(pid);
	if (!handle) return;
	handle.killTree(9);
	await handle.waitForExit({ timeoutMs: 2_000 }).catch(() => {});
}

async function nextTurn(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	await promise;
}

describe("ptree inherited pipe timeout handling", () => {
	it.skipIf(process.platform === "win32")(
		"applies the deadline when the root exited before attachTimeout() was called",
		async () => {
			// Bun.spawn is required here because ChildProcess wraps Bun.Subprocess directly;
			// node:child_process cannot construct the input type under test.
			const proc = Bun.spawn(["/bin/sh", "-c", "sleep 30 & echo token $!"], {
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
			});
			await proc.exited;
			expect(proc.killed).toBe(true);
			let orphanPid: number | undefined;
			try {
				const started = performance.now();
				const child = new ChildProcess(proc, false);
				child.attachTimeout(250);
				const text = await child.nothrow().text();
				const elapsedMs = performance.now() - started;
				const match = /^token (\d+)$/.exec(text.trim());
				orphanPid = match ? Number.parseInt(match[1], 10) : undefined;
				expect(match, `stdout was: ${text}`).not.toBeNull();
				expect(elapsedMs).toBeLessThan(3_000);
			} finally {
				await cleanupOrphan(orphanPid);
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"completes within the deadline when an orphan holds stdout open past root exit",
		async () => {
			let orphanPid: number | undefined;
			try {
				const started = performance.now();
				const result = await exec(["/bin/sh", "-c", "sleep 30 & echo token $!"], {
					timeout: 250,
					allowNonZero: true,
					allowAbort: true,
				});
				const elapsedMs = performance.now() - started;
				const match = /^token (\d+)$/.exec(result.stdout.trim());
				orphanPid = match ? Number.parseInt(match[1], 10) : undefined;
				expect(result.ok).toBe(true);
				expect(match, `stdout was: ${result.stdout}`).not.toBeNull();
				expect(elapsedMs).toBeLessThan(3_000);
			} finally {
				await cleanupOrphan(orphanPid);
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"completes within the deadline when an orphan holds stderr open past root exit",
		async () => {
			let orphanPid: number | undefined;
			try {
				const started = performance.now();
				const result = await exec(["/bin/sh", "-c", "sleep 30 >&2 & echo token2 $!"], {
					timeout: 250,
					allowNonZero: true,
					allowAbort: true,
				});
				const elapsedMs = performance.now() - started;
				const match = /^token2 (\d+)$/.exec(result.stdout.trim());
				orphanPid = match ? Number.parseInt(match[1], 10) : undefined;
				expect(result.ok).toBe(true);
				expect(match, `stdout was: ${result.stdout}`).not.toBeNull();
				expect(elapsedMs).toBeLessThan(3_000);
			} finally {
				await cleanupOrphan(orphanPid);
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"terminates a detached group that holds stdout past the deadline after root exit",
		async () => {
			let orphanPid: number | undefined;
			try {
				const started = performance.now();
				const result = await exec(["/bin/sh", "-c", "sleep 30 & echo $!"], {
					detached: true,
					timeout: 250,
					allowNonZero: true,
					allowAbort: true,
				});
				const elapsedMs = performance.now() - started;
				orphanPid = Number.parseInt(result.stdout.trim(), 10);
				expect(result.exitError).toBeInstanceOf(TimeoutError);
				expect(result.ok).toBe(false);
				expect(result.exitCode).toBeNull();
				expect(elapsedMs).toBeLessThan(3_000);
				expect(await waitForExitOrKill(orphanPid)).toBe(true);
			} finally {
				await cleanupOrphan(orphanPid);
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"preserves TimeoutError when a nonzero root exit waits on a detached descendant holding stderr",
		async () => {
			let caught: unknown;
			const started = performance.now();
			try {
				await exec(["/bin/sh", "-c", "sleep 30 >&2 & exit 7"], {
					detached: true,
					timeout: 250,
					allowNonZero: true,
				});
			} catch (err) {
				caught = err;
			}
			const elapsedMs = performance.now() - started;
			expect(caught).toBeInstanceOf(TimeoutError);
			expect(elapsedMs).toBeLessThan(3_000);
		},
	);

	it.skipIf(process.platform === "win32")(
		"keeps reading delayed output from a descendant until the configured deadline",
		async () => {
			const result = await exec(["/bin/sh", "-c", "(sleep 0.2; printf token) &"], {
				timeout: 2_000,
				allowNonZero: true,
				allowAbort: true,
			});
			expect(result.ok).toBe(true);
			expect(result.stdout).toBe("token");
		},
	);

	for (const outputMethod of ["text", "blob", "json", "arrayBuffer", "bytes"] as const) {
		it.skipIf(process.platform === "win32")(
			`rejects ${outputMethod}() with TimeoutError when the deadline fires after root exit`,
			async () => {
				using child = spawn(["/bin/sh", "-c", `sleep 30 2>/dev/null & printf '"token"'`], {
					detached: true,
					timeout: 250,
				});
				let caught: unknown;
				const started = performance.now();
				try {
					await child[outputMethod]();
				} catch (err) {
					caught = err;
				}
				const elapsedMs = performance.now() - started;
				expect(caught).toBeInstanceOf(TimeoutError);
				expect(elapsedMs).toBeLessThan(3_000);
			},
		);
	}

	it.skipIf(process.platform !== "win32")(
		"terminates a pipe-holding descendant on Windows after the root exits",
		async () => {
			// Windows places non-detached children in the parent job (which dies with the root);
			// `detached: true` lets the grandchild outlive the root while inheriting stdout/stderr.
			const script = [
				'import { spawn } from "node:child_process";',
				'const c = spawn(process.execPath, ["-e", "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)"], { detached: true, stdio: ["ignore", "inherit", "inherit"], windowsHide: true });',
				'process.stdout.write(String(c.pid) + "\\n");',
				"c.unref();",
				"process.exit(0);",
			].join(" ");
			let descendantPid: number | undefined;
			try {
				const started = performance.now();
				const result = await exec([process.execPath, "-e", script], {
					timeout: 500,
					allowNonZero: true,
					allowAbort: true,
				});
				const elapsedMs = performance.now() - started;
				descendantPid = Number.parseInt(result.stdout.trim(), 10);
				expect(result.exitError).toBeInstanceOf(TimeoutError);
				expect(result.ok).toBe(false);
				expect(result.exitCode).toBeNull();
				expect(elapsedMs).toBeLessThan(10_000);
				expect(await waitForExitOrKill(descendantPid)).toBe(true);
			} finally {
				await cleanupOrphan(descendantPid);
			}
		},
	);

	it("clears the timeout timer once text() finishes so the process exits without waiting", () => {
		const ptreeUrl = new URL("../src/ptree.ts", import.meta.url).href;
		const started = performance.now();
		const run = spawnSync(
			process.execPath,
			[
				"-e",
				`const { spawn } = await import(${JSON.stringify(ptreeUrl)}); const text = await spawn([process.execPath, "-e", 'process.stdout.write("done\\\\n")'], { timeout: 10_000 }).text(); if (text.trim() !== "done") process.exit(2);`,
			],
			{ encoding: "utf8", timeout: 4_000 },
		);
		const elapsedMs = performance.now() - started;
		expect({ status: run.status, stderr: run.stderr }).toEqual({ status: 0, stderr: "" });
		expect(elapsedMs).toBeLessThan(3_000);
	});
});

describe("ptree inherited pipe abort handling", () => {
	let fromPidSpy: Restorable | undefined;

	afterEach(() => {
		fromPidSpy?.mockRestore();
		fromPidSpy = undefined;
	});

	it.skipIf(process.platform === "win32").each([false, true])(
		"aborts wait() started after root exit and stderr EOF while a descendant holds stdout (detached: %s)",
		async detached => {
			const dir = await fs.mkdtemp(path.join(os.tmpdir(), "veyyon-utils-abort-stdout-"));
			const pidFile = path.join(dir, "pid");
			const controller = new AbortController();
			using child = spawn(["/bin/sh", "-c", `${BLOCK_FOREVER} 2>/dev/null & echo $! > '${pidFile}'; echo token`], {
				detached,
				signal: controller.signal,
			});
			let orphanPid: number | undefined;
			let outcome: Promise<ExecResult> | undefined;
			try {
				await child.exited;
				orphanPid = Number.parseInt((await fs.readFile(pidFile, "utf8")).trim(), 10);
				expect(orphanPid).toBeGreaterThan(0);
				await nextTurn();

				const started = performance.now();
				outcome = child.wait({ allowAbort: true });
				await sleep(30);
				controller.abort("abort inherited output");
				expect(child.exitReason).toBeInstanceOf(ProcessAbortError);

				const result = await outcome;
				const elapsedMs = performance.now() - started;
				expect(result.exitError).toBeInstanceOf(ProcessAbortError);
				expect(result.ok).toBe(false);
				expect(result.exitCode).toBeNull();
				expect(result.stdout).toBe("token\n");
				expect(elapsedMs).toBeLessThan(3_000);
				if (detached) {
					expect(await waitForExitOrKill(orphanPid)).toBe(true);
				}
			} finally {
				await cleanupOrphan(orphanPid);
				await outcome?.catch(() => {});
				await fs.rm(dir, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"aborts wait() when signal fires after root exit and stderr EOF before wait() starts",
		async () => {
			const dir = await fs.mkdtemp(path.join(os.tmpdir(), "veyyon-utils-abort-before-wait-"));
			const pidFile = path.join(dir, "pid");
			const controller = new AbortController();
			using child = spawn(["/bin/sh", "-c", `${BLOCK_FOREVER} 2>/dev/null & echo $! > '${pidFile}'; echo token`], {
				detached: true,
				signal: controller.signal,
			});
			let orphanPid: number | undefined;
			let outcome: Promise<ExecResult> | undefined;
			try {
				await child.exited;
				orphanPid = Number.parseInt((await fs.readFile(pidFile, "utf8")).trim(), 10);
				expect(orphanPid).toBeGreaterThan(0);
				await nextTurn();

				controller.abort("abort while idle");
				const started = performance.now();
				outcome = child.wait({ allowAbort: true });
				expect(child.exitReason).toBeInstanceOf(ProcessAbortError);

				const result = await outcome;
				const elapsedMs = performance.now() - started;
				expect(result.exitError).toBeInstanceOf(ProcessAbortError);
				expect(result.ok).toBe(false);
				expect(result.exitCode).toBeNull();
				expect(elapsedMs).toBeLessThan(3_000);
				expect(await waitForExitOrKill(orphanPid)).toBe(true);
			} finally {
				await cleanupOrphan(orphanPid);
				await outcome?.catch(() => {});
				await fs.rm(dir, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"aborts wait() when a descendant holds stderr open after root exits",
		async () => {
			const dir = await fs.mkdtemp(path.join(os.tmpdir(), "veyyon-utils-abort-stderr-"));
			const pidFile = path.join(dir, "pid");
			const controller = new AbortController();
			using child = spawn(
				["/bin/sh", "-c", `${BLOCK_FOREVER} >/dev/null & echo $! > '${pidFile}'; echo err >&2; echo out`],
				{
					detached: true,
					signal: controller.signal,
				},
			);
			let orphanPid: number | undefined;
			let outcome: Promise<ExecResult> | undefined;
			try {
				await child.exited;
				orphanPid = Number.parseInt((await fs.readFile(pidFile, "utf8")).trim(), 10);
				expect(orphanPid).toBeGreaterThan(0);

				const started = performance.now();
				outcome = child.wait({ allowAbort: true });
				const stderrDeadline = Date.now() + 2_000;
				while (!child.peekStderr().includes("err") && Date.now() < stderrDeadline) {
					await sleep(10);
				}
				controller.abort("abort inherited stderr");
				expect(child.exitReason).toBeInstanceOf(ProcessAbortError);

				const result = await outcome;
				const elapsedMs = performance.now() - started;
				expect(result.exitError).toBeInstanceOf(ProcessAbortError);
				expect(result.stdout).toBe("out\n");
				expect(result.stderr).toContain("err");
				expect(elapsedMs).toBeLessThan(3_000);
				expect(await waitForExitOrKill(orphanPid)).toBe(true);
			} finally {
				await cleanupOrphan(orphanPid);
				await outcome?.catch(() => {});
				await fs.rm(dir, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform === "win32")("aborts a delayed bytes() read started after the root exits", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "veyyon-utils-abort-bytes-"));
		const pidFile = path.join(dir, "pid");
		const controller = new AbortController();
		using child = spawn(["/bin/sh", "-c", `${BLOCK_FOREVER} 2>/dev/null & echo $! > '${pidFile}'; printf token`], {
			signal: controller.signal,
		});
		let orphanPid: number | undefined;
		let outcome: Promise<Uint8Array> | undefined;
		try {
			await child.exited;
			orphanPid = Number.parseInt((await fs.readFile(pidFile, "utf8")).trim(), 10);
			expect(orphanPid).toBeGreaterThan(0);
			await nextTurn();

			const started = performance.now();
			outcome = child.bytes();
			controller.abort("abort inherited bytes");
			expect(child.exitReason).toBeInstanceOf(ProcessAbortError);
			const error = await outcome.then(
				() => undefined,
				(reason: unknown) => reason,
			);
			const elapsedMs = performance.now() - started;
			expect(error).toBeInstanceOf(ProcessAbortError);
			expect(elapsedMs).toBeLessThan(3_000);
		} finally {
			await cleanupOrphan(orphanPid);
			await outcome?.catch(() => {});
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it.skipIf(process.platform === "win32")(
		"aborts a SIGTERM-ignoring pipe holder after an earlier graceful stop lets the root exit cleanly",
		async () => {
			const dir = await fs.mkdtemp(path.join(os.tmpdir(), "veyyon-utils-abort-after-stop-"));
			const pidFile = path.join(dir, "pid");
			const controller = new AbortController();
			using child = spawn(
				[
					"/bin/sh",
					"-c",
					`(trap "" TERM; exec ${BLOCK_FOREVER}) & echo $! > '${pidFile}'; trap 'exit 0' TERM; echo token; wait`,
				],
				{ detached: true, signal: controller.signal },
			);
			let orphanPid: number | undefined;
			let outcome: Promise<ExecResult> | undefined;
			try {
				const readyReader = child.stdout.getReader();
				const ready = await readyReader.read();
				readyReader.releaseLock();
				expect(ready.done).toBe(false);
				orphanPid = Number.parseInt((await fs.readFile(pidFile, "utf8")).trim(), 10);
				expect(orphanPid).toBeGreaterThan(0);
				outcome = child.wait({ allowAbort: true });

				// Force the direct-signal fallback so its polite SIGTERM lets the root
				// exit cleanly while the SIGTERM-ignoring descendant keeps stdout open.
				fromPidSpy = spyOn(Process, "fromPid").mockReturnValue(null);
				child.kill(undefined, 1_000);
				fromPidSpy.mockRestore();
				fromPidSpy = undefined;

				await child.exited;
				await Promise.resolve();

				const started = performance.now();
				controller.abort("abort after graceful stop");
				expect(child.exitReason).toBeInstanceOf(ProcessAbortError);

				const result = await outcome;
				const elapsedMs = performance.now() - started;
				expect(result.exitError).toBeInstanceOf(ProcessAbortError);
				expect(elapsedMs).toBeLessThan(3_000);
				expect(await waitForExitOrKill(orphanPid)).toBe(true);
			} finally {
				await cleanupOrphan(orphanPid);
				await outcome?.catch(() => {});
				await fs.rm(dir, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform !== "win32")(
		"aborts wait() on Windows and terminates a pipe-holding descendant after root exit",
		async () => {
			const script = [
				'import { spawn } from "node:child_process";',
				'const c = spawn(process.execPath, ["-e", "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)"], { detached: true, stdio: ["ignore", "inherit", "inherit"], windowsHide: true });',
				'process.stdout.write(String(c.pid) + "\\n");',
				"c.unref();",
				"process.exit(0);",
			].join(" ");
			const controller = new AbortController();
			using child = spawn([process.execPath, "-e", script], { signal: controller.signal });
			let descendantPid: number | undefined;
			let outcome: Promise<ExecResult> | undefined;
			try {
				await child.exited;
				outcome = child.wait({ allowAbort: true });
				await sleep(50);
				const started = performance.now();
				controller.abort("abort windows inherited pipe");
				expect(child.exitReason).toBeInstanceOf(ProcessAbortError);
				const result = await outcome;
				const elapsedMs = performance.now() - started;
				descendantPid = Number.parseInt(result.stdout.trim(), 10);
				expect(result.exitError).toBeInstanceOf(ProcessAbortError);
				expect(result.ok).toBe(false);
				expect(result.exitCode).toBeNull();
				expect(elapsedMs).toBeLessThan(10_000);
				expect(await waitForExitOrKill(descendantPid)).toBe(true);
			} finally {
				await cleanupOrphan(descendantPid);
				await outcome?.catch(() => {});
			}
		},
	);

	it("detaches its abort listener once output collection finishes cleanly", async () => {
		const controller = new AbortController();
		const child = spawn([process.execPath, "-e", 'process.stdout.write("clean\\n")'], {
			signal: controller.signal,
		});
		const result = await child.wait();
		expect(result.ok).toBe(true);
		expect(result.stdout).toBe("clean\n");
		expect(child.exitReason).toBeUndefined();

		// Aborting a long-lived signal after collection completes must not touch the finished child.
		controller.abort("late abort");
		expect(child.exitReason).toBeUndefined();
	});
});
