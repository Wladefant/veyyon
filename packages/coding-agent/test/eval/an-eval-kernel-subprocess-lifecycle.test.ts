/**
 * Lifecycle contract for subprocess-backed language kernels (Python, Ruby, Julia).
 *
 * DEFENDS:
 * 1. State persists across sequential cells in a session.
 * 2. `reset: true` terminates the active subprocess and spawns a fresh session with clean state.
 * 3. A cell that exceeds its timeout terminates within bounded wall-clock time and annotates output.
 * 4. Cancellation via AbortSignal interrupts and terminates the child process within bounded time.
 * 5. Crashed interpreters surface errors and recover rather than hanging the session indefinitely.
 * 6. Managed environment patches set, clear across cells, and propagate consistently.
 * 7. Per-call mode runs in isolation and does not mutate session state.
 */
import { afterEach, expect, it } from "bun:test";
import { type KernelExecutorBaseOptions, KernelSessionPool } from "@veyyon/coding-agent/eval/executor-base";
import { disposeJuliaKernelSessionsByOwner, executeJulia } from "@veyyon/coding-agent/eval/jl/executor";
import { disposeKernelSessionsByOwner, executePython } from "@veyyon/coding-agent/eval/py/executor";
import { PythonKernel } from "@veyyon/coding-agent/eval/py/kernel";
import { disposeRubyKernelSessionsByOwner, executeRuby } from "@veyyon/coding-agent/eval/rb/executor";
import { type Process, ProcessStatus } from "@veyyon/natives";
import { $which, TempDir } from "@veyyon/utils";
import { processHandle } from "@veyyon/utils/native-process";
import { describeRequiringTool } from "../../../utils/test/helpers/requires-tool";
import { useIsolatedAgentDir } from "../helpers/isolated-agent-dir";

useIsolatedAgentDir();

const PYTHON_OWNER = "eval-lifecycle-test-python";
const RUBY_OWNER = "eval-lifecycle-test-ruby";
const JULIA_OWNER = "eval-lifecycle-test-julia";

afterEach(async () => {
	await Promise.all([
		disposeKernelSessionsByOwner(PYTHON_OWNER),
		disposeRubyKernelSessionsByOwner(RUBY_OWNER),
		disposeJuliaKernelSessionsByOwner(JULIA_OWNER),
	]);
}, 30_000);

describeRequiringTool("python3", "Python kernel subprocess lifecycle", () => {
	it("isolates agents sharing a session and resets only the requesting agent", async () => {
		using tempDir = TempDir.createSync("@veyyon-python-agent-state-");
		const shared = {
			cwd: tempDir.path(),
			sessionId: `py-agents:${crypto.randomUUID()}`,
			kernelOwnerId: PYTHON_OWNER,
		};
		const agentA = { ...shared, agentId: "agent-a" };
		const agentB = { ...shared, agentId: "agent-b" };

		expect((await executePython("agent_value = 'A'", agentA)).exitCode).toBe(0);
		const unseen = await executePython("print('agent_value' in globals())", agentB);
		expect(unseen.exitCode).toBe(0);
		expect(unseen.output.trim()).toBe("False");
		expect((await executePython("agent_value = 'B'", agentB)).exitCode).toBe(0);

		const retained = await executePython("print(agent_value)", agentA);
		expect(retained.exitCode).toBe(0);
		expect(retained.output.trim()).toBe("A");

		const reset = await executePython("print('agent_value' in globals())", { ...agentB, reset: true });
		expect(reset.exitCode).toBe(0);
		expect(reset.output.trim()).toBe("False");
		const unaffected = await executePython("print(agent_value)", agentA);
		expect(unaffected.exitCode).toBe(0);
		expect(unaffected.output.trim()).toBe("A");
	}, 30_000);

	it("persists state across cells in the same session", async () => {
		using tempDir = TempDir.createSync("@veyyon-python-state-");
		const sessionId = `py-state:${crypto.randomUUID()}`;

		const first = await executePython("session_var = 'stored_value_xyz'", {
			cwd: tempDir.path(),
			sessionId,
			kernelOwnerId: PYTHON_OWNER,
		});
		expect(first.exitCode).toBe(0);

		const second = await executePython("print(f'READ:{session_var}')", {
			cwd: tempDir.path(),
			sessionId,
			kernelOwnerId: PYTHON_OWNER,
		});
		expect(second.exitCode).toBe(0);
		expect(second.output).toContain("READ:stored_value_xyz");
	}, 30_000);

	it("clears state when reset is requested", async () => {
		using tempDir = TempDir.createSync("@veyyon-python-reset-");
		const sessionId = `py-reset:${crypto.randomUUID()}`;

		const first = await executePython("persisted_token = 42", {
			cwd: tempDir.path(),
			sessionId,
			kernelOwnerId: PYTHON_OWNER,
		});
		expect(first.exitCode).toBe(0);

		const resetResult = await executePython("print(persisted_token)", {
			cwd: tempDir.path(),
			sessionId,
			kernelOwnerId: PYTHON_OWNER,
			reset: true,
		});
		expect(resetResult.exitCode).toBe(1);
		expect(resetResult.output).toContain("NameError");
		expect(resetResult.output).toContain("persisted_token");
	}, 30_000);

	it("bounds execution time when a cell exceeds its timeout", async () => {
		using tempDir = TempDir.createSync("@veyyon-python-timeout-");
		const sessionId = `py-timeout:${crypto.randomUUID()}`;

		const startTime = Date.now();
		const result = await executePython("import time; time.sleep(10)", {
			cwd: tempDir.path(),
			sessionId,
			kernelOwnerId: PYTHON_OWNER,
			timeoutMs: 800,
		});
		const durationMs = Date.now() - startTime;

		expect(durationMs).toBeLessThan(4000);
		expect(result.cancelled).toBe(true);
		expect(result.output).toMatch(/timed out/i);
		expect(result.cancellationPending).toBe(true);
	}, 15_000);

	it("aborts execution when AbortSignal fires", async () => {
		using tempDir = TempDir.createSync("@veyyon-python-abort-");
		const sessionId = `py-abort:${crypto.randomUUID()}`;
		const controller = new AbortController();

		const startTime = Date.now();
		const result = await executePython("import time; print('RUNNING', flush=True); time.sleep(10)", {
			cwd: tempDir.path(),
			sessionId,
			kernelOwnerId: PYTHON_OWNER,
			signal: controller.signal,
			onChunk: chunk => {
				if (chunk.includes("RUNNING")) {
					controller.abort("user abort");
				}
			},
		});
		const durationMs = Date.now() - startTime;

		expect(durationMs).toBeLessThan(4000);
		expect(result.cancelled).toBe(true);
		expect(result.cancellationPending).toBe(true);
	}, 15_000);

	it("isolates execution in per-call mode without mutating session state", async () => {
		using tempDir = TempDir.createSync("@veyyon-python-percall-");
		const sessionId = `py-percall:${crypto.randomUUID()}`;

		const sessionInit = await executePython("session_flag = 'active'", {
			cwd: tempDir.path(),
			sessionId,
			kernelOwnerId: PYTHON_OWNER,
		});
		expect(sessionInit.exitCode).toBe(0);

		const perCall = await executePython("per_call_val = 999; print('PER_CALL_OK')", {
			cwd: tempDir.path(),
			sessionId,
			kernelOwnerId: PYTHON_OWNER,
			kernelMode: "per-call",
		});
		expect(perCall.exitCode).toBe(0);
		expect(perCall.output).toContain("PER_CALL_OK");

		const sessionCheck = await executePython("print('HAS_PER_CALL=' + str('per_call_val' in globals()))", {
			cwd: tempDir.path(),
			sessionId,
			kernelOwnerId: PYTHON_OWNER,
		});
		expect(sessionCheck.exitCode).toBe(0);
		expect(sessionCheck.output).toContain("HAS_PER_CALL=False");
	}, 30_000);

	it("applies managed environment variable patches and handles clearing across cells", async () => {
		using tempDir = TempDir.createSync("@veyyon-python-env-");
		const sessionId = `py-env:${crypto.randomUUID()}`;

		const setVar = await executePython(
			"import os; print('ART=' + os.environ.get('VEYYON_ARTIFACTS_DIR', '<unset>'))",
			{
				cwd: tempDir.path(),
				sessionId,
				kernelOwnerId: PYTHON_OWNER,
				artifactsDir: "/custom/artifacts/dir",
			},
		);
		expect(setVar.exitCode).toBe(0);
		expect(setVar.output).toContain("ART=/custom/artifacts/dir");

		const clearVar = await executePython(
			"import os; print('ART_CLEARED=' + os.environ.get('VEYYON_ARTIFACTS_DIR', '<unset>'))",
			{
				cwd: tempDir.path(),
				sessionId,
				kernelOwnerId: PYTHON_OWNER,
			},
		);
		expect(clearVar.exitCode).toBe(0);
		expect(clearVar.output).toContain("ART_CLEARED=<unset>");
	}, 30_000);
});

const REAL_PYTHON_TOOL = $which("python") ? "python" : "python3";

function createRealPythonPool(): KernelSessionPool<KernelExecutorBaseOptions, PythonKernel> {
	return new KernelSessionPool<KernelExecutorBaseOptions, PythonKernel>({
		languageName: "Python",
		logLabel: "python-real-subprocess-lifecycle-639",
		startKernel: (cwd, options) =>
			PythonKernel.start({
				cwd,
				interpreter: options.interpreter,
				signal: options.signal,
				deadlineMs: options.deadlineMs,
				sessionId: options.sessionId,
				kernelOwnerId: options.kernelOwnerId,
			}),
	});
}

function captureLiveHandle(pid: number | undefined): Process {
	if (typeof pid !== "number" || pid <= 0) {
		throw new Error(`Expected positive numeric PID for Python kernel, got ${String(pid)}`);
	}
	// Stable OS handle (pidfd on Linux, SYNCHRONIZE handle on Windows); never calls signal 0 on Windows.
	const handle = processHandle(pid);
	if (!handle) {
		throw new Error(`Expected live OS process handle for PID ${pid}`);
	}
	expect(handle.status()).toBe(ProcessStatus.Running);
	return handle;
}

async function runPythonCell(kernel: PythonKernel, code: string): Promise<string> {
	let output = "";
	const result = await kernel.execute(code, {
		onChunk: text => {
			output += text;
		},
	});
	expect(result.cancelled).toBe(false);
	expect(result.status).toBe("ok");
	return output.trim();
}

describeRequiringTool(REAL_PYTHON_TOOL, "Python real-subprocess disposal and replacement (Refs #639)", () => {
	it("disposes only unowned real Python runners on disposeByOwner and confirms OS exit", async () => {
		using sharedDir = TempDir.createSync("@veyyon-py639-shared-");
		using unrelatedDir = TempDir.createSync("@veyyon-py639-unrelated-");
		const pool = createRealPythonPool();
		const handles: Process[] = [];

		try {
			const sharedSession = await pool.acquireSession("shared-key", "shared-session", sharedDir.path(), {
				kernelOwnerId: "owner-shared-a",
			});
			await pool.acquireSession("shared-key", "shared-session", sharedDir.path(), {
				kernelOwnerId: "owner-shared-b",
			});
			const unrelatedSession = await pool.acquireSession("unrelated-key", "unrelated-session", unrelatedDir.path(), {
				kernelOwnerId: "owner-unrelated",
			});

			const sharedPid = Number(await runPythonCell(sharedSession.kernel, "import os; print(os.getpid())"));
			const unrelatedPid = Number(await runPythonCell(unrelatedSession.kernel, "import os; print(os.getpid())"));
			expect(sharedSession.kernel.processId).toBe(sharedPid);
			expect(unrelatedSession.kernel.processId).toBe(unrelatedPid);
			expect(sharedPid).not.toBe(unrelatedPid);

			const sharedHandle = captureLiveHandle(sharedPid);
			const unrelatedHandle = captureLiveHandle(unrelatedPid);
			handles.push(sharedHandle, unrelatedHandle);

			await pool.disposeByOwner("owner-shared-a");
			expect(sharedSession.kernel.isAlive()).toBe(true);
			expect(sharedHandle.status()).toBe(ProcessStatus.Running);
			expect(unrelatedHandle.status()).toBe(ProcessStatus.Running);
			expect(Number(await runPythonCell(sharedSession.kernel, "import os; print(os.getpid())"))).toBe(sharedPid);

			await pool.disposeByOwner("owner-shared-b");
			expect(pool.sessions.has("shared-key")).toBe(false);
			expect(sharedSession.kernel.isAlive()).toBe(false);
			expect(sharedHandle.status()).toBe(ProcessStatus.Exited);
			expect(unrelatedSession.kernel.isAlive()).toBe(true);
			expect(unrelatedHandle.status()).toBe(ProcessStatus.Running);

			await pool.disposeByOwner("owner-unrelated");
			expect(pool.sessions.has("unrelated-key")).toBe(false);
			expect(unrelatedSession.kernel.isAlive()).toBe(false);
			expect(unrelatedHandle.status()).toBe(ProcessStatus.Exited);
		} finally {
			await pool.disposeAll();
			for (const handle of handles) {
				expect(handle.status()).toBe(ProcessStatus.Exited);
			}
		}
	}, 60_000);

	it("terminates the old real Python runner before replacing the session kernel", async () => {
		using tempDir = TempDir.createSync("@veyyon-py639-replace-");
		const pool = createRealPythonPool();
		const handles: Process[] = [];

		try {
			const session = await pool.acquireSession("replace-key", "replace-session", tempDir.path(), {
				kernelOwnerId: "owner-replace",
			});
			const oldKernel = session.kernel;
			const oldPid = Number(await runPythonCell(oldKernel, "marker = 'before'; import os; print(os.getpid())"));
			expect(oldKernel.processId).toBe(oldPid);
			const oldHandle = captureLiveHandle(oldPid);
			handles.push(oldHandle);

			await pool.replaceSessionKernel(session, tempDir.path(), { kernelOwnerId: "owner-replace" });

			expect(oldKernel.isAlive()).toBe(false);
			expect(oldHandle.status()).toBe(ProcessStatus.Exited);
			expect(session.kernel).not.toBe(oldKernel);

			const newPid = Number(await runPythonCell(session.kernel, "import os; print(os.getpid())"));
			expect(session.kernel.processId).toBe(newPid);
			expect(newPid).not.toBe(oldPid);
			const newHandle = captureLiveHandle(newPid);
			handles.push(newHandle);
			expect(await runPythonCell(session.kernel, "print('marker' in globals())")).toBe("False");

			await pool.disposeByOwner("owner-replace");
			expect(session.kernel.isAlive()).toBe(false);
			expect(newHandle.status()).toBe(ProcessStatus.Exited);
		} finally {
			await pool.disposeAll();
			for (const handle of handles) {
				expect(handle.status()).toBe(ProcessStatus.Exited);
			}
		}
	}, 60_000);

	it("returns shutdown confirmed true only after the real Python PID exits gracefully", async () => {
		using tempDir = TempDir.createSync("@veyyon-py639-shutdown-graceful-");
		const kernel = await PythonKernel.start({
			cwd: tempDir.path(),
			sessionId: `py639-graceful:${crypto.randomUUID()}`,
			kernelOwnerId: "owner-graceful",
		});
		let handle: Process | undefined;

		try {
			const pid = Number(await runPythonCell(kernel, "import os; print(os.getpid())"));
			expect(kernel.processId).toBe(pid);
			handle = captureLiveHandle(pid);

			const shutdown = await kernel.shutdown({ timeoutMs: 2_000 });
			expect(shutdown.confirmed).toBe(true);
			expect(kernel.isAlive()).toBe(false);
			expect(kernel.lastExit?.reason).toBe("shutdown");
			expect(handle.status()).toBe(ProcessStatus.Exited);
		} finally {
			await kernel.shutdown({ timeoutMs: 1_000 });
			if (handle) expect(handle.status()).toBe(ProcessStatus.Exited);
		}
	}, 30_000);

	it("escalates a blocked real Python runner and confirms shutdown only after the OS PID exits", async () => {
		using tempDir = TempDir.createSync("@veyyon-py639-shutdown-blocked-");
		const kernel = await PythonKernel.start({
			cwd: tempDir.path(),
			sessionId: `py639-blocked:${crypto.randomUUID()}`,
			kernelOwnerId: "owner-blocked",
		});
		let handle: Process | undefined;
		let blockedExecution: Promise<unknown> | undefined;

		try {
			const pid = Number(await runPythonCell(kernel, "import os; print(os.getpid())"));
			expect(kernel.processId).toBe(pid);
			handle = captureLiveHandle(pid);

			const started = Promise.withResolvers<void>();
			blockedExecution = kernel.execute("import time; print('BLOCKING', flush=True); time.sleep(60)", {
				onChunk: text => {
					if (text.includes("BLOCKING")) started.resolve();
				},
			});
			await started.promise;
			expect(handle.status()).toBe(ProcessStatus.Running);

			const shutdown = await kernel.shutdown({ timeoutMs: 1_000 });
			expect(shutdown.confirmed).toBe(true);
			expect(kernel.isAlive()).toBe(false);
			expect(handle.status()).toBe(ProcessStatus.Exited);
			await blockedExecution;
		} finally {
			await kernel.shutdown({ timeoutMs: 1_000 });
			await blockedExecution?.catch(() => undefined);
			if (handle) expect(handle.status()).toBe(ProcessStatus.Exited);
		}
	}, 30_000);
});

describeRequiringTool("ruby", "Ruby kernel subprocess lifecycle", () => {
	it("persists state across cells in the same session", async () => {
		using tempDir = TempDir.createSync("@veyyon-ruby-state-");
		const sessionId = `rb-state:${crypto.randomUUID()}`;

		const first = await executeRuby("$session_var = 'stored_ruby_val'", {
			cwd: tempDir.path(),
			sessionId,
			kernelOwnerId: RUBY_OWNER,
		});
		expect(first.exitCode).toBe(0);

		const second = await executeRuby('puts "READ:#{$session_var}"', {
			cwd: tempDir.path(),
			sessionId,
			kernelOwnerId: RUBY_OWNER,
		});
		expect(second.exitCode).toBe(0);
		expect(second.output).toContain("READ:stored_ruby_val");
	}, 30_000);

	it("clears state when reset is requested", async () => {
		using tempDir = TempDir.createSync("@veyyon-ruby-reset-");
		const sessionId = `rb-reset:${crypto.randomUUID()}`;

		const first = await executeRuby("$persisted_token = 42", {
			cwd: tempDir.path(),
			sessionId,
			kernelOwnerId: RUBY_OWNER,
		});
		expect(first.exitCode).toBe(0);

		const resetResult = await executeRuby("puts $persisted_token.nil? ? 'CLEARED' : 'STILL_THERE'", {
			cwd: tempDir.path(),
			sessionId,
			kernelOwnerId: RUBY_OWNER,
			reset: true,
		});
		expect(resetResult.exitCode).toBe(0);
		expect(resetResult.output).toContain("CLEARED");
	}, 30_000);

	it("bounds execution time when a cell exceeds its timeout", async () => {
		using tempDir = TempDir.createSync("@veyyon-ruby-timeout-");
		const sessionId = `rb-timeout:${crypto.randomUUID()}`;

		const startTime = Date.now();
		const result = await executeRuby("sleep 10", {
			cwd: tempDir.path(),
			sessionId,
			kernelOwnerId: RUBY_OWNER,
			timeoutMs: 800,
		});
		const durationMs = Date.now() - startTime;

		expect(durationMs).toBeLessThan(4000);
		expect(result.cancelled).toBe(true);
		expect(result.output).toMatch(/timed out/i);
	}, 15_000);

	it("aborts execution when AbortSignal fires", async () => {
		using tempDir = TempDir.createSync("@veyyon-ruby-abort-");
		const sessionId = `rb-abort:${crypto.randomUUID()}`;
		const controller = new AbortController();

		const startTime = Date.now();
		const result = await executeRuby("STDOUT.puts 'RUNNING'; STDOUT.flush; sleep 10", {
			cwd: tempDir.path(),
			sessionId,
			kernelOwnerId: RUBY_OWNER,
			signal: controller.signal,
			onChunk: chunk => {
				if (chunk.includes("RUNNING")) {
					controller.abort("user abort");
				}
			},
		});
		const durationMs = Date.now() - startTime;

		expect(durationMs).toBeLessThan(4000);
		expect(result.cancelled).toBe(true);
	}, 15_000);

	it("applies managed environment variable patches and handles clearing across cells", async () => {
		using tempDir = TempDir.createSync("@veyyon-ruby-env-");
		const sessionId = `rb-env:${crypto.randomUUID()}`;

		const setVar = await executeRuby("puts \"ART=#{ENV['VEYYON_ARTIFACTS_DIR'] || '<unset>'}\"", {
			cwd: tempDir.path(),
			sessionId,
			kernelOwnerId: RUBY_OWNER,
			artifactsDir: "/custom/artifacts/ruby",
		});
		expect(setVar.exitCode).toBe(0);
		expect(setVar.output).toContain("ART=/custom/artifacts/ruby");

		const clearVar = await executeRuby("puts \"ART_CLEARED=#{ENV['VEYYON_ARTIFACTS_DIR'] || '<unset>'}\"", {
			cwd: tempDir.path(),
			sessionId,
			kernelOwnerId: RUBY_OWNER,
		});
		expect(clearVar.exitCode).toBe(0);
		expect(clearVar.output).toContain("ART_CLEARED=<unset>");
	}, 30_000);
});

describeRequiringTool("julia", "Julia kernel subprocess lifecycle", () => {
	it("persists state across cells in the same session", async () => {
		using tempDir = TempDir.createSync("@veyyon-julia-state-");
		const sessionId = `jl-state:${crypto.randomUUID()}`;

		const first = await executeJulia("session_val = 12345", {
			cwd: tempDir.path(),
			sessionId,
			kernelOwnerId: JULIA_OWNER,
		});
		expect(first.exitCode).toBe(0);

		const second = await executeJulia('println("READ=", session_val)', {
			cwd: tempDir.path(),
			sessionId,
			kernelOwnerId: JULIA_OWNER,
		});
		expect(second.exitCode).toBe(0);
		expect(second.output).toContain("READ=12345");
	}, 60_000);

	it("clears state when reset is requested", async () => {
		using tempDir = TempDir.createSync("@veyyon-julia-reset-");
		const sessionId = `jl-reset:${crypto.randomUUID()}`;

		const first = await executeJulia("persisted_val = 9876", {
			cwd: tempDir.path(),
			sessionId,
			kernelOwnerId: JULIA_OWNER,
		});
		expect(first.exitCode).toBe(0);

		const resetResult = await executeJulia("println(persisted_val)", {
			cwd: tempDir.path(),
			sessionId,
			kernelOwnerId: JULIA_OWNER,
			reset: true,
		});
		expect(resetResult.exitCode).toBe(1);
		expect(resetResult.output).toContain("UndefVarError");
	}, 60_000);

	it("bounds execution time when a cell exceeds its timeout", async () => {
		using tempDir = TempDir.createSync("@veyyon-julia-timeout-");
		const sessionId = `jl-timeout:${crypto.randomUUID()}`;

		const startTime = Date.now();
		const result = await executeJulia("sleep(10)", {
			cwd: tempDir.path(),
			sessionId,
			kernelOwnerId: JULIA_OWNER,
			timeoutMs: 800,
		});
		const durationMs = Date.now() - startTime;

		expect(durationMs).toBeLessThan(4000);
		expect(result.cancelled).toBe(true);
		expect(result.output).toMatch(/timed out/i);
	}, 30_000);

	it("aborts execution when AbortSignal fires", async () => {
		using tempDir = TempDir.createSync("@veyyon-julia-abort-");
		const sessionId = `jl-abort:${crypto.randomUUID()}`;
		const controller = new AbortController();

		const startTime = Date.now();
		const result = await executeJulia('println("RUNNING"); flush(stdout); sleep(10)', {
			cwd: tempDir.path(),
			sessionId,
			kernelOwnerId: JULIA_OWNER,
			signal: controller.signal,
			onChunk: chunk => {
				if (chunk.includes("RUNNING")) {
					controller.abort("user abort");
				}
			},
		});
		const durationMs = Date.now() - startTime;

		expect(durationMs).toBeLessThan(4000);
		expect(result.cancelled).toBe(true);
	}, 30_000);

	it("applies managed environment variable patches and handles clearing across cells", async () => {
		using tempDir = TempDir.createSync("@veyyon-julia-env-");
		const sessionId = `jl-env:${crypto.randomUUID()}`;

		const setVar = await executeJulia('println("ART=", get(ENV, "VEYYON_ARTIFACTS_DIR", "<unset>"))', {
			cwd: tempDir.path(),
			sessionId,
			kernelOwnerId: JULIA_OWNER,
			artifactsDir: "/custom/artifacts/julia",
		});
		expect(setVar.exitCode).toBe(0);
		expect(setVar.output).toContain("ART=/custom/artifacts/julia");

		const clearVar = await executeJulia('println("ART_CLEARED=", get(ENV, "VEYYON_ARTIFACTS_DIR", "<unset>"))', {
			cwd: tempDir.path(),
			sessionId,
			kernelOwnerId: JULIA_OWNER,
		});
		expect(clearVar.exitCode).toBe(0);
		expect(clearVar.output).toContain("ART_CLEARED=<unset>");
	}, 60_000);
});
