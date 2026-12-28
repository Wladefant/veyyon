import { describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import {
	isBrokenPipeError,
	isStdoutDisconnected,
	registerStdioDisconnectHandling,
	type StdioDisconnectProcess,
} from "@veyyon/coding-agent/cli";

function createErrnoError(code: string, message: string): NodeJS.ErrnoException {
	return Object.assign(new Error(message), { code, syscall: "write" });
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
		const disconnects: Array<{ reason: "EPIPE" | "SIGPIPE"; error?: unknown }> = [];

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
		const disconnects: Array<{ reason: "EPIPE" | "SIGPIPE"; error?: unknown }> = [];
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

	it("handles SIGPIPE on POSIX and skips SIGPIPE safely on win32", () => {
		const posixStdout = new EventEmitter();
		const { emitter: posixEmitter, proc: posixProc } = createFakeProcess("linux");
		const posixDisconnects: Array<"EPIPE" | "SIGPIPE"> = [];

		const disposePosix = registerStdioDisconnectHandling({
			stdout: posixStdout,
			proc: posixProc,
			onDisconnect: reason => posixDisconnects.push(reason),
		});

		try {
			expect(posixEmitter.listenerCount("SIGPIPE")).toBe(1);
			posixEmitter.emit("SIGPIPE");
			expect(posixDisconnects).toEqual(["SIGPIPE"]);
			expect(isStdoutDisconnected(posixStdout)).toBe(true);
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
});
