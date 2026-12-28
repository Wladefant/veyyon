import { describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import {
	handleCliRejection,
	isBrokenPipeError,
	isStdoutDisconnected,
	registerStdioDisconnectHandling,
	type StdioDisconnectProcess,
	shouldIgnoreBrokenStdoutPipeError,
} from "@veyyon/coding-agent/cli";

function createErrnoError(code: string, message: string, fd?: number): NodeJS.ErrnoException & { fd?: number } {
	return Object.assign(
		new Error(message),
		fd === undefined ? { code, syscall: "write" } : { code, syscall: "write", fd },
	);
}

function createFakeProcess(
	platform: NodeJS.Platform,
	options?: { throwOnSigpipe?: boolean },
): { emitter: EventEmitter; proc: StdioDisconnectProcess } {
	const emitter = new EventEmitter();
	const proc: StdioDisconnectProcess = {
		platform,
		on(event, listener) {
			if (options?.throwOnSigpipe) {
				throw new Error("SIGPIPE unsupported");
			}
			emitter.on(event, listener);
			return proc;
		},
		off(event, listener) {
			emitter.off(event, listener);
			return proc;
		},
	};
	return { emitter, proc };
}

describe("CLI stdio disconnect handling", () => {
	it("handles EPIPE on stdout cleanly, marks stdout disconnected, and fires onDisconnect once", () => {
		const fakeStdout = new EventEmitter();
		const { proc } = createFakeProcess("linux");
		const disconnects: Array<{ reason: "EPIPE"; error?: unknown }> = [];

		const dispose = registerStdioDisconnectHandling({
			stdout: fakeStdout,
			proc,
			onDisconnect: (reason, error) => {
				disconnects.push({ reason, error });
			},
		});

		try {
			expect(isStdoutDisconnected(fakeStdout)).toBe(false);

			const firstEpipe = createErrnoError("EPIPE", "write EPIPE");
			const secondEpipe = createErrnoError("EPIPE", "write EPIPE again");
			expect(() => fakeStdout.emit("error", firstEpipe)).not.toThrow();
			expect(() => fakeStdout.emit("error", secondEpipe)).not.toThrow();

			expect(isStdoutDisconnected(fakeStdout)).toBe(true);
			expect(disconnects).toEqual([{ reason: "EPIPE", error: firstEpipe }]);
		} finally {
			dispose();
		}
	});

	it("surfaces non-EPIPE stream errors via onUnhandledError or rethrow instead of swallowing them", () => {
		const fakeStdout = new EventEmitter();
		const { proc } = createFakeProcess("linux");
		const disconnects: Array<{ reason: "EPIPE"; error?: unknown }> = [];
		const unhandled: unknown[] = [];

		const disposeWithHandler = registerStdioDisconnectHandling({
			stdout: fakeStdout,
			proc,
			onDisconnect: (reason, error) => disconnects.push({ reason, error }),
			onUnhandledError: error => unhandled.push(error),
		});

		const eioError = createErrnoError("EIO", "i/o error");
		try {
			expect(() => fakeStdout.emit("error", eioError)).not.toThrow();
			expect(unhandled).toEqual([eioError]);
			expect(disconnects).toEqual([]);
			expect(isStdoutDisconnected(fakeStdout)).toBe(false);
		} finally {
			disposeWithHandler();
		}

		const fakeStdoutRethrow = new EventEmitter();
		const disposeRethrow = registerStdioDisconnectHandling({
			stdout: fakeStdoutRethrow,
			proc,
			onDisconnect: (reason, error) => disconnects.push({ reason, error }),
		});

		try {
			expect(() => fakeStdoutRethrow.emit("error", eioError)).toThrow("i/o error");
			expect(disconnects).toEqual([]);
			expect(isStdoutDisconnected(fakeStdoutRethrow)).toBe(false);
		} finally {
			disposeRethrow();
		}
	});

	it("suppresses SIGPIPE on POSIX without marking stdout disconnected and skips SIGPIPE safely on win32", () => {
		const posixStdout = new EventEmitter();
		const { emitter: posixEmitter, proc: posixProc } = createFakeProcess("linux");
		const posixDisconnects: Array<{ reason: "EPIPE"; error?: unknown }> = [];
		const stderrChunks: string[] = [];

		const disposePosix = registerStdioDisconnectHandling({
			stdout: posixStdout,
			proc: posixProc,
			onDisconnect: (reason, error) => posixDisconnects.push({ reason, error }),
		});

		try {
			expect(posixEmitter.listenerCount("SIGPIPE")).toBe(1);
			expect(() => posixEmitter.emit("SIGPIPE")).not.toThrow();
			expect(posixDisconnects).toEqual([]);
			expect(isStdoutDisconnected(posixStdout)).toBe(false);

			const unattributedEpipe = createErrnoError("EPIPE", "write EPIPE");
			const exitCodeBeforeStdoutEpipe = handleCliRejection(unattributedEpipe, {
				stdout: posixStdout,
				stderr: { write: chunk => stderrChunks.push(chunk), isTTY: false },
				stack: false,
			});
			expect(exitCodeBeforeStdoutEpipe).toBe(1);
			expect(stderrChunks.join("")).toContain("Error: write EPIPE");

			// A subsequent stdout-specific EPIPE still confirms disconnect and exits cleanly.
			const stdoutEpipe = createErrnoError("EPIPE", "write EPIPE");
			posixStdout.emit("error", stdoutEpipe);
			expect(isStdoutDisconnected(posixStdout)).toBe(true);
			expect(posixDisconnects).toEqual([{ reason: "EPIPE", error: stdoutEpipe }]);

			const cleanStderrChunks: string[] = [];
			const exitCodeAfterStdoutEpipe = handleCliRejection(unattributedEpipe, {
				stdout: posixStdout,
				stderr: { write: chunk => cleanStderrChunks.push(chunk), isTTY: false },
				stack: false,
			});
			expect(exitCodeAfterStdoutEpipe).toBe(0);
			expect(cleanStderrChunks).toEqual([]);
		} finally {
			disposePosix();
		}
		expect(posixEmitter.listenerCount("SIGPIPE")).toBe(0);

		const winStdout = new EventEmitter();
		const { emitter: winEmitter, proc: winProc } = createFakeProcess("win32", { throwOnSigpipe: true });
		const disposeWin = registerStdioDisconnectHandling({
			stdout: winStdout,
			proc: winProc,
			onDisconnect: () => {},
		});

		try {
			expect(winEmitter.listenerCount("SIGPIPE")).toBe(0);
		} finally {
			disposeWin();
		}
	});

	it("removes listeners cleanly on dispose and is idempotent", () => {
		const fakeStdout = new EventEmitter();
		const { emitter: procEmitter, proc } = createFakeProcess("linux");

		const dispose = registerStdioDisconnectHandling({
			stdout: fakeStdout,
			proc,
			onDisconnect: () => {},
		});

		expect(fakeStdout.listenerCount("error")).toBe(1);
		expect(procEmitter.listenerCount("SIGPIPE")).toBe(1);

		dispose();
		expect(fakeStdout.listenerCount("error")).toBe(0);
		expect(procEmitter.listenerCount("SIGPIPE")).toBe(0);

		expect(() => dispose()).not.toThrow();
		expect(fakeStdout.listenerCount("error")).toBe(0);
		expect(procEmitter.listenerCount("SIGPIPE")).toBe(0);
	});

	it("identifies EPIPE errors accurately", () => {
		expect(isBrokenPipeError(createErrnoError("EPIPE", "broken pipe"))).toBe(true);
		expect(isBrokenPipeError(createErrnoError("EIO", "i/o error"))).toBe(false);
		expect(isBrokenPipeError(new Error("plain error"))).toBe(false);
		expect(isBrokenPipeError(null)).toBe(false);
		expect(isBrokenPipeError("EPIPE")).toBe(false);
	});

	it("does not swallow unrelated EPIPE rejections (e.g. fd 9) while stdout is connected", () => {
		const fakeStdout = new EventEmitter();
		const unrelatedEpipe = createErrnoError("EPIPE", "write EPIPE", 9);
		const unattributedEpipe = createErrnoError("EPIPE", "write EPIPE");
		const stderrChunks: string[] = [];

		expect(isStdoutDisconnected(fakeStdout)).toBe(false);
		expect(shouldIgnoreBrokenStdoutPipeError(unrelatedEpipe, fakeStdout)).toBe(false);
		expect(shouldIgnoreBrokenStdoutPipeError(unattributedEpipe, fakeStdout)).toBe(false);

		const exitCode = handleCliRejection(unrelatedEpipe, {
			stdout: fakeStdout,
			stderr: { write: chunk => stderrChunks.push(chunk), isTTY: false },
			stack: false,
		});

		expect(exitCode).toBe(1);
		expect(stderrChunks.join("")).toContain("Error: write EPIPE");
	});

	it("treats confirmed stdout disconnect + EPIPE (and verified stdout fd 1 EPIPE) as a clean exit", () => {
		const fakeStdout = new EventEmitter();
		const { proc } = createFakeProcess("linux");
		const stderrChunks: string[] = [];

		const dispose = registerStdioDisconnectHandling({
			stdout: fakeStdout,
			proc,
			onDisconnect: () => {},
		});

		try {
			const stdoutEpipe = createErrnoError("EPIPE", "write EPIPE");
			fakeStdout.emit("error", stdoutEpipe);

			expect(isStdoutDisconnected(fakeStdout)).toBe(true);
			expect(shouldIgnoreBrokenStdoutPipeError(stdoutEpipe, fakeStdout)).toBe(true);

			const exitCode = handleCliRejection(stdoutEpipe, {
				stdout: fakeStdout,
				stderr: { write: chunk => stderrChunks.push(chunk), isTTY: false },
				stack: false,
			});

			expect(exitCode).toBe(0);
			expect(stderrChunks).toEqual([]);

			// Even after stdout disconnects, an explicit non-stdout fd or non-EPIPE error must still fail.
			expect(shouldIgnoreBrokenStdoutPipeError(createErrnoError("EPIPE", "write EPIPE", 9), fakeStdout)).toBe(false);
			expect(shouldIgnoreBrokenStdoutPipeError(createErrnoError("EIO", "i/o error"), fakeStdout)).toBe(false);
		} finally {
			dispose();
		}

		// Synchronous EPIPE directly targeting stdout fd 1 before the error event fires.
		const syncStdout = Object.assign(new EventEmitter(), { fd: 1 });
		const syncStdoutEpipe = createErrnoError("EPIPE", "write EPIPE", 1);
		expect(shouldIgnoreBrokenStdoutPipeError(syncStdoutEpipe, syncStdout)).toBe(true);
	});
});
