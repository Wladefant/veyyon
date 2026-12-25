/**
 * WHY THIS SUITE EXISTS (Refs #1031). When a subprocess-backed eval kernel exited while a cell was
 * running (crash, external signal, concurrent shutdown, or broken stdout stream), `BaseKernel`
 * discarded the subprocess exit metadata and logged no exit record, while `executeWithKernelBase`
 * threw a bare `<Language> kernel exited during execution` error with no PID, exit status or
 * signal, timestamp, kernel ID, or termination reason. Post-incident transcripts and logs therefore
 * could not correlate the dead cell with any OS process or termination cause.
 *
 * THE CLASS THIS CLOSES: any subprocess exit or stream failure that aborts an in-flight kernel
 * execution (across Python, Ruby, and Julia via shared `BaseKernel` / `executeWithKernelBase` /
 * `createKernelExecutionDriver`) must record a structured exit event (`eval kernel subprocess
 * exited`) and surface correlated `pid`, `exitCode` / `signal`, `reason`, `kernelId`, and
 * `exitedAt` on both the thrown error and the host execution-failure log.
 *
 * WHAT THIS DOES NOT CATCH: OS-level out-of-memory killer causes outside the exit code / signal
 * reported by `Bun.spawn`, and ownerless raw stderr bytes (which remain intentionally withheld
 * under the stderr disclosure policy).
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import {
	createKernelExecutionDriver,
	executeWithKernelBase,
	formatKernelTimeoutAnnotation,
	formatTimeoutAnnotation,
	KernelExecutionCancelledError,
	type KernelExecutorBaseOptions,
	KernelExitedDuringExecutionError,
} from "@veyyon/coding-agent/eval/executor-base";
import {
	BaseKernel,
	initializeKernelSubprocess,
	type KernelSubprocessRuntime,
	launchKernelSubprocess,
	type SessionKernel,
	spawnKernelProcess,
} from "@veyyon/coding-agent/eval/kernel-base";
import { logger, TempDir } from "@veyyon/utils";
import type { Subprocess } from "bun";
import { useIsolatedAgentDir } from "../helpers/isolated-agent-dir";

useIsolatedAgentDir({ globalSettings: true });

class TestKernel extends BaseKernel {}

/**
 * Minimal NDJSON runner executed under `bun -e`: completes init/prelude silently, then responds to
 * cell code `"EXIT_17"` by exiting with code 17, `"EXIT_23"` with code 23, `"HANG"` by emitting a
 * `started` frame and waiting forever (so a test can signal it), and `"OK"` by completing normally.
 */
const REAL_TEST_RUNNER = `
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
	buf += chunk;
	for (let idx = buf.indexOf("\\n"); idx !== -1; idx = buf.indexOf("\\n")) {
		const line = buf.slice(0, idx).trim();
		buf = buf.slice(idx + 1);
		if (!line) continue;
		const msg = JSON.parse(line);
		if (msg.type === "exit") process.exit(0);
		if (msg.silent) {
			process.stdout.write(JSON.stringify({ type: "done", id: msg.id, status: "ok", executionCount: 0 }) + "\\n");
			continue;
		}
		if (msg.code === "EXIT_17") process.exit(17);
		if (msg.code === "EXIT_23") process.exit(23);
		if (msg.code === "HANG") {
			process.stdout.write(JSON.stringify({ type: "started", id: msg.id }) + "\\n");
			process.stdout.write(JSON.stringify({ type: "stdout", id: msg.id, data: "READY\\n" }) + "\\n");
			continue;
		}
		process.stdout.write(JSON.stringify({ type: "done", id: msg.id, status: "ok", executionCount: 1 }) + "\\n");
	}
});
setInterval(() => {}, 10_000);
`;

async function startRealTestKernel(
	cwd: string,
	options?: { sessionId?: string; kernelOwnerId?: string },
): Promise<TestKernel> {
	const runtime: KernelSubprocessRuntime = { env: {} };
	return await launchKernelSubprocess<TestKernel>({
		languageName: "Test",
		options: {
			cwd,
			sessionId: options?.sessionId,
			kernelOwnerId: options?.kernelOwnerId,
		},
		checkAvailability: async () => ({ ok: true, runtime }),
		resolveRuntimeFallback: () => runtime,
		ensureRunnerScript: async () => REAL_TEST_RUNNER,
		createKernel: id =>
			new TestKernel(id, { languageName: "Test", interruptEscalationMs: 200, shutdownGraceMs: 200 }),
		getExecutableCommand: (_runtime, script) => [process.execPath, "-e", script],
		getSpawnEnv: () => ({ PATH: process.env.PATH ?? "" }),
		initScript: "init",
		preludeScript: "prelude",
		releaseReason: "test-kernel-startup-failed",
	});
}

async function startDriverTestKernel(
	cwd: string,
	options?: { sessionId?: string; kernelOwnerId?: string },
): Promise<TestKernel> {
	const kernel = new TestKernel(`driver-${crypto.randomUUID()}`, {
		languageName: "Test",
		interruptEscalationMs: 200,
		shutdownGraceMs: 200,
	});
	const proc = spawnKernelProcess([process.execPath, "-e", REAL_TEST_RUNNER], {
		cwd,
		env: { PATH: process.env.PATH ?? "" },
	});
	kernel.setProcess(proc, undefined, {
		sessionId: options?.sessionId,
		ownerId: options?.kernelOwnerId,
	});
	return await initializeKernelSubprocess(kernel, {
		initScript: "init",
		preludeScript: "prelude",
		languageName: "Test",
		releaseReason: "test-kernel-startup-failed",
	});
}

function runCell(kernel: SessionKernel, code: string, options?: KernelExecutorBaseOptions) {
	return executeWithKernelBase({
		kernel,
		code,
		options,
		runIdPrefix: "test",
		errorLogLabel: "Test",
		cancelledErrorClass: KernelExecutionCancelledError,
		buildKernelEnvPatch: () => ({}),
		formatKernelTimeoutAnnotation,
		formatTimeoutAnnotation,
	});
}

interface LogCall {
	message: string;
	context: Record<string, unknown> | undefined;
}

function captureLogs(): {
	info: LogCall[];
	warn: LogCall[];
	error: LogCall[];
} {
	const info: LogCall[] = [];
	const warn: LogCall[] = [];
	const error: LogCall[] = [];
	vi.spyOn(logger, "info").mockImplementation((message: string, context?: Record<string, unknown>) => {
		info.push({ message, context });
	});
	vi.spyOn(logger, "warn").mockImplementation((message: string, context?: Record<string, unknown>) => {
		warn.push({ message, context });
	});
	vi.spyOn(logger, "error").mockImplementation((message: string, context?: Record<string, unknown>) => {
		error.push({ message, context });
	});
	return { info, warn, error };
}

describe("kernel exit process correlation", () => {
	const cleanups: Array<() => Promise<void>> = [];

	afterEach(async () => {
		vi.restoreAllMocks();
		while (cleanups.length > 0) {
			const cleanup = cleanups.pop();
			if (cleanup) await cleanup().catch(() => {});
		}
	});

	it("correlates an unexpected non-zero subprocess exit with PID, exitCode, timestamp, kernelId, and logs", async () => {
		using tempDir = TempDir.createSync("@kernel-exit-code-");
		const logs = captureLogs();
		const kernel = await startRealTestKernel(tempDir.path(), {
			sessionId: "sess-exit-code",
			kernelOwnerId: "owner-exit-code",
		});
		cleanups.push(async () => {
			await kernel.shutdown();
		});
		const realPid = kernel.processId;
		expect(typeof realPid).toBe("number");
		expect(realPid).toBeGreaterThan(0);

		const beforeMs = Date.now();
		let caught: unknown;
		try {
			await runCell(kernel, "EXIT_17", {
				cwd: tempDir.path(),
				sessionId: "sess-exit-code",
				kernelOwnerId: "owner-exit-code",
			});
		} catch (err) {
			caught = err;
		}
		const afterMs = Date.now();

		expect(caught).toBeInstanceOf(KernelExitedDuringExecutionError);
		const error = caught as KernelExitedDuringExecutionError;
		expect(error.message).toContain("Test kernel exited during execution (");
		expect(error.message).toContain(`pid=${realPid}`);
		expect(error.message).toContain("exitCode=17");
		expect(error.message).toContain("reason=unexpected-exit");
		expect(error.message).toContain(`kernelId=${kernel.id}`);
		expect(error.message).toContain(`exitedAt=${error.kernelExit.exitedAt}`);

		expect(error.kernelExit).toMatchObject({
			language: "Test",
			kernelId: kernel.id,
			pid: realPid,
			exitCode: 17,
			signal: null,
			reason: "unexpected-exit",
		});
		const exitedMs = Date.parse(error.kernelExit.exitedAt);
		expect(Number.isNaN(exitedMs)).toBe(false);
		expect(exitedMs).toBeGreaterThanOrEqual(beforeMs - 50);
		expect(exitedMs).toBeLessThanOrEqual(afterMs + 50);

		const exitLog = logs.warn.find(entry => entry.message === "eval kernel subprocess exited");
		expect(exitLog?.context).toMatchObject({
			language: "Test",
			kernelId: kernel.id,
			pid: realPid,
			exitCode: 17,
			signal: null,
			exitedAt: error.kernelExit.exitedAt,
			reason: "unexpected-exit",
			sessionId: "sess-exit-code",
			ownerId: "owner-exit-code",
		});
		expect(Array.isArray(exitLog?.context?.pendingRequestIds)).toBe(true);
		expect(exitLog?.context?.pendingRequestIds).toEqual([error.runId]);

		const execFailLog = logs.error.find(entry => entry.message === "Test execution failed");
		expect(execFailLog?.context).toMatchObject({
			error: error.message,
			runId: error.runId,
			sessionId: "sess-exit-code",
			ownerId: "owner-exit-code",
			kernelId: kernel.id,
			pid: realPid,
			exitCode: 17,
			signal: null,
			exitedAt: error.kernelExit.exitedAt,
			reason: "unexpected-exit",
		});
	}, 15_000);

	it("correlates a signal-terminated subprocess exit with signal name and PID", async () => {
		using tempDir = TempDir.createSync("@kernel-exit-signal-");
		const logs = captureLogs();
		const kernel = await startRealTestKernel(tempDir.path(), {
			sessionId: "sess-signal",
			kernelOwnerId: "owner-signal",
		});
		cleanups.push(async () => {
			await kernel.shutdown();
		});
		const realPid = kernel.processId;
		expect(typeof realPid).toBe("number");
		expect(realPid).toBeGreaterThan(0);

		const ready = Promise.withResolvers<void>();
		const running = runCell(kernel, "HANG", {
			cwd: tempDir.path(),
			sessionId: "sess-signal",
			kernelOwnerId: "owner-signal",
			onChunk: chunk => {
				if (chunk.includes("READY")) ready.resolve();
			},
		});
		await ready.promise;

		process.kill(realPid!, "SIGKILL");

		let caught: unknown;
		try {
			await running;
		} catch (err) {
			caught = err;
		}

		expect(caught).toBeInstanceOf(KernelExitedDuringExecutionError);
		const error = caught as KernelExitedDuringExecutionError;
		expect(error.message).toContain(`pid=${realPid}`);
		expect(error.message).toContain("reason=unexpected-exit");
		expect(error.message).toContain(`kernelId=${kernel.id}`);
		expect(error.message).toContain(`exitedAt=${error.kernelExit.exitedAt}`);
		// On POSIX, process.kill(pid, "SIGKILL") reports signal="SIGKILL", exitCode=null;
		// on Windows TerminateProcess can report either a signal or a non-zero exit code.
		if (error.kernelExit.signal !== null) {
			expect(error.message).toContain(`signal=${error.kernelExit.signal}`);
		} else {
			expect(error.kernelExit.exitCode).not.toBeNull();
			expect(error.message).toContain(`exitCode=${error.kernelExit.exitCode}`);
		}

		const exitLog = logs.warn.find(entry => entry.message === "eval kernel subprocess exited");
		expect(exitLog?.context).toMatchObject({
			language: "Test",
			kernelId: kernel.id,
			pid: realPid,
			signal: error.kernelExit.signal,
			exitCode: error.kernelExit.exitCode,
			exitedAt: error.kernelExit.exitedAt,
			reason: "unexpected-exit",
		});
	}, 15_000);

	it("reports signalCode cleanly when a subprocess terminates by signal without an exit code", async () => {
		const logs = captureLogs();
		const { promise: exited, resolve: resolveExit } = Promise.withResolvers<number>();
		const proc = {
			pid: 98765,
			exitCode: null,
			signalCode: "SIGKILL",
			stdin: { write: () => 0, flush: () => {}, end: () => {} },
			stdout: new ReadableStream<Uint8Array>({ start: () => {} }),
			stderr: new ReadableStream<Uint8Array>({ start: controller => controller.close() }),
			exited,
			kill: () => {},
		} as unknown as Subprocess<"pipe", "pipe", "pipe">;
		const kernel = new TestKernel("k-sigkill", { languageName: "Python", shutdownGraceMs: 50 });
		kernel.setProcess(proc, undefined, { sessionId: "sess-sig", ownerId: "owner-sig" });

		const running = executeWithKernelBase({
			kernel,
			code: "work()",
			options: { sessionId: "sess-sig", kernelOwnerId: "owner-sig" },
			runIdPrefix: "py",
			errorLogLabel: "Python",
			cancelledErrorClass: KernelExecutionCancelledError,
			buildKernelEnvPatch: () => ({}),
			formatKernelTimeoutAnnotation,
			formatTimeoutAnnotation,
		});
		await Promise.resolve();
		resolveExit(137);

		let caught: unknown;
		try {
			await running;
		} catch (err) {
			caught = err;
		}

		expect(caught).toBeInstanceOf(KernelExitedDuringExecutionError);
		const error = caught as KernelExitedDuringExecutionError;
		expect(error.message).toContain("Python kernel exited during execution (");
		expect(error.message).toContain("pid=98765");
		expect(error.message).toContain("signal=SIGKILL");
		expect(error.message).not.toContain("exitCode=137");
		expect(error.message).toContain("reason=unexpected-exit");
		expect(error.message).toContain("kernelId=k-sigkill");
		expect(error.kernelExit).toMatchObject({
			language: "Python",
			kernelId: "k-sigkill",
			pid: 98765,
			exitCode: null,
			signal: "SIGKILL",
			reason: "unexpected-exit",
		});

		const exitLog = logs.warn.find(entry => entry.message === "eval kernel subprocess exited");
		expect(exitLog?.context).toMatchObject({
			kernelId: "k-sigkill",
			pid: 98765,
			exitCode: null,
			signal: "SIGKILL",
			reason: "unexpected-exit",
			sessionId: "sess-sig",
			ownerId: "owner-sig",
		});
	});

	it("marks an in-flight cell aborted by kernel.shutdown() with reason=shutdown and logs exit at info (not warn)", async () => {
		const logs = captureLogs();
		const { promise: exited, resolve: resolveExit } = Promise.withResolvers<number>();
		const proc = {
			pid: 55123,
			exitCode: null as number | null,
			signalCode: null,
			stdin: { write: () => 0, flush: () => {}, end: () => {} },
			stdout: new ReadableStream<Uint8Array>({ start: () => {} }),
			stderr: new ReadableStream<Uint8Array>({ start: controller => controller.close() }),
			exited,
			kill: () => {},
		} as unknown as Subprocess<"pipe", "pipe", "pipe">;
		const kernel = new TestKernel("k-shutdown", { languageName: "Python", shutdownGraceMs: 50 });
		kernel.setProcess(proc);

		const running = executeWithKernelBase({
			kernel,
			code: "work()",
			options: { sessionId: "sess-shut", kernelOwnerId: "owner-shut" },
			runIdPrefix: "py",
			errorLogLabel: "Python",
			cancelledErrorClass: KernelExecutionCancelledError,
			buildKernelEnvPatch: () => ({}),
			formatKernelTimeoutAnnotation,
			formatTimeoutAnnotation,
		});
		await Promise.resolve();

		const shutdownPromise = kernel.shutdown({ timeoutMs: 50 });
		(proc as unknown as { exitCode: number | null }).exitCode = 0;
		resolveExit(0);
		await shutdownPromise;

		let caught: unknown;
		try {
			await running;
		} catch (err) {
			caught = err;
		}

		expect(caught).toBeInstanceOf(KernelExitedDuringExecutionError);
		const error = caught as KernelExitedDuringExecutionError;
		expect(error.message).toContain("pid=55123");
		expect(error.message).toContain("reason=shutdown");
		expect(error.message).toContain("kernelId=k-shutdown");
		expect(logs.warn.filter(entry => entry.message === "eval kernel subprocess exited")).toEqual([]);
		expect(logs.info.some(entry => entry.message === "eval kernel subprocess exited")).toBe(true);
	});

	it("correlates a stdout stream read error during execution with reason=stdout-read-error and detail", async () => {
		const logs = captureLogs();
		const { promise: exited, resolve: resolveExit } = Promise.withResolvers<number>();
		let stdoutController!: ReadableStreamDefaultController<Uint8Array>;
		const proc = {
			pid: 66234,
			exitCode: null,
			signalCode: null,
			stdin: { write: () => 0, flush: () => {}, end: () => resolveExit(1) },
			stdout: new ReadableStream<Uint8Array>({
				start: controller => {
					stdoutController = controller;
				},
			}),
			stderr: new ReadableStream<Uint8Array>({ start: controller => controller.close() }),
			exited,
			kill: () => resolveExit(1),
		} as unknown as Subprocess<"pipe", "pipe", "pipe">;
		const kernel = new TestKernel("k-read-err", { languageName: "Ruby", shutdownGraceMs: 50 });
		kernel.setProcess(proc);

		const running = executeWithKernelBase({
			kernel,
			code: "work",
			options: { sessionId: "sess-read" },
			runIdPrefix: "rb",
			errorLogLabel: "Ruby",
			cancelledErrorClass: KernelExecutionCancelledError,
			buildKernelEnvPatch: () => ({}),
			formatKernelTimeoutAnnotation,
			formatTimeoutAnnotation,
		});
		await Promise.resolve();
		stdoutController.error(new Error("pipe exploded"));

		let caught: unknown;
		try {
			await running;
		} catch (err) {
			caught = err;
		}

		expect(caught).toBeInstanceOf(KernelExitedDuringExecutionError);
		const error = caught as KernelExitedDuringExecutionError;
		expect(error.message).toContain("Ruby kernel exited during execution (");
		expect(error.message).toContain("pid=66234");
		expect(error.message).toContain("reason=stdout-read-error");
		expect(error.message).toContain("detail=pipe exploded");
		expect(error.message).toContain("kernelId=k-read-err");
		expect(logs.warn.some(entry => entry.message.includes("Ruby kernel output could not be read"))).toBe(true);
	});

	it("surfaces correlated exit metadata through createKernelExecutionDriver when both attempts die and in per-call mode", async () => {
		using tempDir = TempDir.createSync("@kernel-driver-exit-");
		const logs = captureLogs();
		const startedPids: number[] = [];
		const driver = createKernelExecutionDriver<KernelExecutorBaseOptions, TestKernel>({
			languageName: "Test",
			logLabel: "test-driver-exit",
			runIdPrefix: "test",
			disposerName: `test-driver-exit-${crypto.randomUUID()}`,
			checkKernelAvailability: async () => ({ ok: true }),
			resolveInterpreterPath: interpreter => interpreter,
			startKernel: async (cwd, options) => {
				const kernel = await startDriverTestKernel(cwd, {
					sessionId: options.sessionId,
					kernelOwnerId: options.kernelOwnerId,
				});
				if (kernel.processId) startedPids.push(kernel.processId);
				return kernel;
			},
		});
		cleanups.push(async () => {
			await driver.disposeAll();
		});

		let sessionErr: unknown;
		try {
			await driver.execute("EXIT_17", {
				cwd: tempDir.path(),
				sessionId: "sess-double-crash",
				kernelOwnerId: "owner-double-crash",
			});
		} catch (err) {
			sessionErr = err;
		}

		expect(startedPids).toHaveLength(2);
		expect(sessionErr).toBeInstanceOf(KernelExitedDuringExecutionError);
		const sessionError = sessionErr as KernelExitedDuringExecutionError;
		expect(sessionError.kernelExit.pid).toBe(startedPids[1]);
		expect(sessionError.kernelExit.exitCode).toBe(17);
		expect(sessionError.message).toContain(`pid=${startedPids[1]}`);
		expect(sessionError.message).toContain("exitCode=17");

		const retryLog = logs.warn.find(
			entry => entry.message === "eval kernel exited during execution; replacing session kernel and retrying",
		);
		expect(retryLog?.context).toMatchObject({
			language: "Test",
			sessionId: "sess-double-crash",
			ownerId: "owner-double-crash",
			pid: startedPids[0],
			exitCode: 17,
			reason: "unexpected-exit",
		});

		let perCallErr: unknown;
		try {
			await driver.execute("EXIT_23", {
				cwd: tempDir.path(),
				sessionId: "sess-per-call",
				kernelOwnerId: "owner-per-call",
				kernelMode: "per-call",
			});
		} catch (err) {
			perCallErr = err;
		}

		expect(startedPids).toHaveLength(3);
		expect(perCallErr).toBeInstanceOf(KernelExitedDuringExecutionError);
		const perCallError = perCallErr as KernelExitedDuringExecutionError;
		expect(perCallError.kernelExit.pid).toBe(startedPids[2]);
		expect(perCallError.kernelExit.exitCode).toBe(23);
		expect(perCallError.message).toContain(`pid=${startedPids[2]}`);
		expect(perCallError.message).toContain("exitCode=23");
	}, 20_000);

	it("includes recorded exit correlation when execute() is called on an already-exited BaseKernel", async () => {
		using tempDir = TempDir.createSync("@kernel-dead-execute-");
		const kernel = await startRealTestKernel(tempDir.path());
		cleanups.push(async () => {
			await kernel.shutdown();
		});
		const realPid = kernel.processId;
		await kernel.execute("EXIT_23");

		let caught: unknown;
		try {
			await kernel.execute("OK");
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(Error);
		const message = (caught as Error).message;
		expect(message).toContain("Test kernel is not running (");
		expect(message).toContain(`pid=${realPid}`);
		expect(message).toContain("exitCode=23");
		expect(message).toContain("reason=unexpected-exit");
		expect(message).toContain(`kernelId=${kernel.id}`);
	}, 15_000);

	it("still attaches fallback correlation when a non-BaseKernel SessionKernel omits kernelExit", async () => {
		const fakeKernel: SessionKernel = {
			processId: 77441,
			isAlive: () => false,
			shutdown: async () => ({ confirmed: true }),
			execute: async () => ({
				status: "error",
				cancelled: true,
				timedOut: false,
				stdinRequested: false,
				kernelKilled: true,
			}),
		};

		let caught: unknown;
		try {
			await runCell(fakeKernel, "x = 1", { sessionId: "sess-fallback" });
		} catch (err) {
			caught = err;
		}

		expect(caught).toBeInstanceOf(KernelExitedDuringExecutionError);
		const error = caught as KernelExitedDuringExecutionError;
		expect(error.message).toContain("Test kernel exited during execution (");
		expect(error.message).toContain("pid=77441");
		expect(error.message).toContain("status=unknown");
		expect(error.message).toContain("reason=unknown");
		expect(error.message).toContain(`exitedAt=${error.kernelExit.exitedAt}`);
	});
});
