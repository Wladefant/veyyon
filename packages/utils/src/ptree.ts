/**
 * Process tree management utilities for Bun subprocesses.
 *
 * - Track managed child processes for cleanup on shutdown (postmortem).
 * - Drain stdout/stderr to avoid subprocess pipe deadlocks.
 * - Cross-platform tree kill for process groups (Windows taskkill, Unix -pid).
 * - Convenience helpers: captureText / execText, AbortSignal, timeouts.
 */

import type { Process, ProcessTerminateOptions } from "@veyyon/natives";
import type { Spawn, Subprocess } from "bun";
import { processHandle } from "./native-process";
import { errorMessage } from "./type-guards";

type InMask = "pipe" | "ignore" | Buffer | Uint8Array | null;

/** A Bun subprocess with stdout/stderr always piped (stdin may vary). */
type PipedSubprocess<In extends InMask = InMask> = Subprocess<In, "pipe", "pipe">;

/** Grace before a killed child that is still running gets SIGKILL; matches the native `terminate()` default. */
const KILL_GRACE_MS = 1_000;

// ── Exceptions ───────────────────────────────────────────────────────────────

/**
 * Base for all exceptions representing child process nonzero exit, killed, or
 * cancellation.
 */
export abstract class Exception extends Error {
	constructor(
		message: string,
		public readonly exitCode: number,
		public readonly stderr: string,
	) {
		super(message);
		this.name = this.constructor.name;
	}
	abstract readonly aborted: boolean;
}

/** Exception for nonzero exit codes (not cancellation). */
export class NonZeroExitError extends Exception {
	static readonly MAX_TRACE = 32 * 1024;

	constructor(exitCode: number, stderr: string) {
		super(`Process exited with code ${exitCode}:\n${stderr}`, exitCode, stderr);
	}
	get aborted() {
		return false;
	}
}

/**
 * A child process was killed on purpose: a signal fired, or the tree was disposed.
 *
 * Named for the layer it comes from. Three unrelated classes in this workspace used to be called
 * `AbortError` -- this one, the signal-shaped one in `abortable.ts`, and a cancelled provider request
 * in `@veyyon/ai` -- and `@veyyon/utils`'s barrel exported THIS one, so `import { AbortError } from
 * "@veyyon/utils"` handed you the process-abort class whichever one you meant. A wrong constructor
 * call is the cheap version of that trap; an `instanceof AbortError` check that compiles, passes, and
 * asks about a different class than the author had in mind is the expensive one.
 *
 * The `name` stays `"AbortError"` on the wire. `isAbortError` reads the name rather than testing an
 * instance, precisely so a caller never has to know which class it caught, and session message shapes
 * and log output carry that string. `Exception` derives `name` from the constructor, so the wire name
 * is restored here, and only for THIS class: {@link TimeoutError} extends it and keeps its own name,
 * which `isTimeoutError` depends on.
 */
export class ProcessAbortError extends Exception {
	constructor(
		public readonly reason: unknown,
		stderr: string,
	) {
		const msg = reason instanceof Error ? reason.message : String(reason ?? "aborted");
		super(`Operation cancelled: ${msg}`, -1, stderr);
		if (new.target === ProcessAbortError) {
			this.name = "AbortError";
		}
	}
	get aborted() {
		return true;
	}
}

/** Exception for process timeout. */
export class TimeoutError extends ProcessAbortError {
	constructor(timeout: number, stderr: string) {
		super(new Error(`Timed out after ${Math.round(timeout / 1000)}s`), stderr);
	}
}

// ── Wait / Exec types ────────────────────────────────────────────────────────

/** Options for waiting for process exit and capturing output. */
export interface WaitOptions {
	allowNonZero?: boolean;
	allowAbort?: boolean;
	stderr?: "full" | "buffer";
}

/** Result from wait and exec. */
export interface ExecResult {
	stdout: string;
	stderr: string;
	exitCode: number | null;
	ok: boolean;
	exitError?: Exception;
}

// ── ChildProcess ─────────────────────────────────────────────────────────────

/**
 * ChildProcess wraps a managed subprocess, capturing stderr tail, providing
 * cross-platform kill/detach logic plus AbortSignal integration.
 *
 * Stdout is exposed directly from the underlying Bun subprocess; consumers
 * must read it (via text(), wait(), etc.) to prevent pipe deadlock.
 * Stderr is eagerly drained into an internal buffer.
 */
export class ChildProcess<In extends InMask = InMask> {
	#nothrow = false;
	#stderrTail = "";
	#stderrChunks: Uint8Array[] = [];
	#exitReason?: Exception;
	#exitReasonPending?: Exception;
	#stderrDone: Promise<void>;
	#exited: Promise<number>;
	#rootExited = false;
	#openPipeReaders = 1;
	#stdoutReadDone = false;
	// Set at the command deadline or on abort; otherwise commands keep complete
	// EOF-based capture. Active pipe readers are cancelled at cutoff so their
	// pending read() settles as done and partial output is kept.
	#cutoff = false;
	/** Readers of piped stdio; timeout and abort cancel them so pending reads settle. */
	#pipeReaders = new Set<{ cancel(reason?: unknown): Promise<void> }>();
	// Each registration reconciles its listener with root-exit and reader activity.
	// Keeping the registration after idle lets a later output read re-arm the signal.
	#abortRegistrations?: Set<() => void>;
	#timeoutTimer?: NodeJS.Timeout;
	#stderrStream?: ReadableStream<Uint8Array>;
	// Termination in flight after kill(); aborted exits await it before reporting.
	#terminating?: Promise<void>;
	#terminateGroup: boolean;
	// Windows has no process groups. Retaining the root's native handle pins
	// its PID after exit so killTree() can still enumerate its original children.
	#windowsRootProcess?: Process;

	constructor(
		readonly proc: PipedSubprocess<In>,
		readonly exposeStderr: boolean,
		terminateGroup = false,
	) {
		this.#terminateGroup = terminateGroup;
		this.#windowsRootProcess =
			process.platform === "win32" && proc.pid > 0 ? (processHandle(proc.pid) ?? undefined) : undefined;
		// Eagerly drain stderr into a truncated tail string + raw chunks.
		const dec = new TextDecoder();
		const trim = () => {
			if (this.#stderrTail.length > NonZeroExitError.MAX_TRACE)
				this.#stderrTail = this.#stderrTail.slice(-NonZeroExitError.MAX_TRACE);
		};
		let stderrStream = proc.stderr;
		if (exposeStderr) {
			const [teeStream, drainStream] = stderrStream.tee();
			this.#stderrStream = teeStream;
			stderrStream = drainStream;
		}

		// Normalize Bun's exited promise into our exitReason / exitedCleanly model.
		const { promise, resolve, reject } = Promise.withResolvers<number>();
		this.#exited = promise;

		this.#stderrDone = (async () => {
			const reader = stderrStream.getReader();
			this.#pipeReaders.add(reader);
			try {
				for (;;) {
					if (this.#cutoff) {
						await reader.cancel().catch(() => {});
						break;
					}
					const r = await reader.read();
					if (r.done) break;
					this.#stderrChunks.push(r.value);
					this.#stderrTail += dec.decode(r.value, { stream: true });
					trim();
				}
			} catch (error) {
				if (!this.#cutoff) {
					// The tail is not a debug convenience: it IS the diagnostic
					// `NonZeroExitError` shows when a child fails. A drain that stopped early
					// used to leave a tail that looked complete, so the reader saw a truncated
					// trace and concluded the child said nothing more. The marker goes into the
					// tail itself rather than a log, because the tail is the surface the reader
					// is already looking at.
					this.#stderrTail += `\n[stderr capture stopped early: ${errorMessage(error)}]`;
				}
			} finally {
				this.#pipeReaders.delete(reader);
				this.#openPipeReaders--;
				reader.releaseLock();
			}
			this.#stderrTail += dec.decode();
			trim();
			this.#syncAbortListeners();
			this.#clearTimeoutIfFinished();
		})();

		proc.exited
			.catch(() => null)
			.then(async exitCode => {
				this.#rootExited = true;
				this.#syncAbortListeners();
				this.#clearTimeoutIfFinished();
				if (this.#exitReasonPending) {
					this.#exitReason = this.#exitReasonPending;
					reject(this.#exitReasonPending);
					return;
				}
				if (exitCode === 0) {
					resolve(0);
					return;
				}

				await this.#stderrDone;
				if (this.#exitReasonPending) {
					this.#exitReason = this.#exitReasonPending;
					reject(this.#exitReasonPending);
					return;
				}

				if (exitCode !== null) {
					this.#exitReason = new NonZeroExitError(exitCode, this.#stderrTail);
					resolve(exitCode);
					return;
				}

				const ex = this.proc.killed
					? new ProcessAbortError(new Error("process killed"), this.#stderrTail)
					: new NonZeroExitError(-1, this.#stderrTail);
				this.#exitReason = ex;
				reject(ex);
			});
	}

	// ── Properties ───────────────────────────────────────────────────────

	get pid() {
		return this.proc.pid;
	}
	get exited() {
		return this.#exited;
	}
	get exitCode() {
		return this.proc.exitCode;
	}
	get exitReason() {
		return this.#exitReason;
	}
	get killed() {
		return this.proc.killed;
	}
	get stdin(): Bun.SpawnOptions.WritableToIO<In> {
		return this.proc.stdin;
	}

	/** Raw stdout stream. Must be consumed to prevent pipe deadlock. */
	get stdout() {
		return this.proc.stdout;
	}

	/** Optional stderr stream (only when requested in spawn options). */
	get stderr() {
		return this.#stderrStream;
	}

	get exitedCleanly(): Promise<number> {
		if (this.#nothrow) return this.#exited;
		return this.#exited.then(code => {
			if (code !== 0) throw new NonZeroExitError(code, this.#stderrTail);
			return code;
		});
	}

	/** Returns the truncated stderr tail (last 32KB). */
	peekStderr() {
		return this.#stderrTail;
	}

	nothrow(): this {
		this.#nothrow = true;
		return this;
	}

	#isRootRunning(): boolean {
		return !this.#rootExited && this.proc.exitCode === null && this.proc.signalCode == null;
	}

	kill(reason?: Exception, gracefulMs?: number) {
		if (reason && !this.#exitReasonPending) {
			this.#exitReasonPending = reason;
			// The normalized exit promise may already have resolved from a dead
			// root process; wait() and output readers still need to see the later
			// abort or timeout reason.
			if (!this.#isRootRunning()) this.#exitReason = reason;
		}
		if (!this.#isRootRunning() && this.#terminateGroup && this.#openPipeReaders > 0 && process.platform !== "win32") {
			// Bun detached children are POSIX session/process-group leaders. If
			// the leader has exited, the native Process handle cannot rediscover
			// its PGID, but a pipe-holding descendant keeps that exact group alive.
			try {
				process.kill(-this.proc.pid, "SIGKILL");
			} catch {
				// Process group already exited.
			}
			this.#terminating = Promise.resolve();
			return;
		}
		if (!this.#isRootRunning() && this.#windowsRootProcess && this.#openPipeReaders > 0) {
			// The retained handle keeps the dead root PID reserved, making the
			// Windows Toolhelp descendant walk identity-safe after root exit.
			try {
				this.#windowsRootProcess.killTree();
			} catch {
				// Handle already unusable or descendants exited.
			}
			this.#terminating = Promise.resolve();
			return;
		}
		if (!this.proc.killed) {
			const options: ProcessTerminateOptions | undefined =
				gracefulMs === undefined
					? this.#terminateGroup
						? { group: true }
						: undefined
					: { gracefulMs, group: this.#terminateGroup };
			this.#terminating = this.#terminateTree(options);
		} else if (gracefulMs !== undefined && gracefulMs < 0 && this.#isRootRunning()) {
			// A prior polite direct kill already marked `proc.killed`, while the
			// child is still alive in its grace window; escalate immediately.
			this.#terminating = this.#killDirect(-1);
		}
	}

	#terminateTree(options: ProcessTerminateOptions | undefined): Promise<void> {
		const gracefulMs = options?.gracefulMs ?? KILL_GRACE_MS;
		const handle = this.#windowsRootProcess ?? processHandle(this.proc.pid);
		if (handle) {
			try {
				const pending = options === undefined ? handle.terminate() : handle.terminate(options);
				if (pending) {
					return pending.then(
						() => undefined,
						() => this.#killDirect(gracefulMs),
					);
				}
				return Promise.resolve();
			} catch {
				// Handle became unusable (e.g. exited pid or napi realm mismatch); fall through to direct kill.
			}
		}
		return this.#killDirect(gracefulMs);
	}

	async #killDirect(gracefulMs = KILL_GRACE_MS): Promise<void> {
		if (!this.#isRootRunning() || (gracefulMs >= 0 && this.proc.killed)) return;
		// No usable native handle means no tree walk, so a descendant that outlived
		// its parent is not reached (except a POSIX process group this child leads).
		// Ending the direct child is what the runtime still offers, and it is what
		// the exit handlers below wait on. `terminate()` hard-kills after its grace;
		// the runtime kill does not, so a child that ignores SIGTERM would hold every
		// wait on `exited` open.
		const signal = (name: NodeJS.Signals): boolean => {
			if (this.#terminateGroup && process.platform !== "win32") {
				try {
					process.kill(-this.proc.pid, name);
					return true;
				} catch {
					// Fall through to direct child signal if the group is not addressable.
				}
			}
			try {
				this.proc.kill(name);
				return true;
			} catch {
				// Already gone, which is the state this asked for.
				return false;
			}
		};
		if (gracefulMs < 0) {
			signal("SIGKILL");
			return;
		}
		if (!signal("SIGTERM")) return;
		const { promise: graceOver, resolve: endGrace } = Promise.withResolvers<void>();
		const escalate = setTimeout(endGrace, gracefulMs);
		escalate.unref?.();
		try {
			await Promise.race([this.proc.exited.catch(() => null), graceOver]);
		} finally {
			clearTimeout(escalate);
		}
		if (this.#isRootRunning()) signal("SIGKILL");
	}

	// ── Output helpers ───────────────────────────────────────────────────

	async #throwIfAborted(): Promise<void> {
		// A kill() issued before Bun reports the root's exit only records the
		// reason as pending; output readers that do not wait for exit must still see it.
		const exitReason = this.#exitReason ?? this.#exitReasonPending;
		if (!exitReason?.aborted) return;
		if (this.#terminating) await this.#terminating;
		throw exitReason;
	}

	async text(): Promise<string> {
		const p = this.#readStream(this.proc.stdout);
		if (this.#nothrow) return p;
		const [text] = await Promise.all([p, this.exitedCleanly]);
		await this.#throwIfAborted();
		return text;
	}

	/**
	 * Read a pipe fully, stopping early only at an explicit command deadline or abort.
	 */
	async #readStream(stream: ReadableStream<Uint8Array>): Promise<string> {
		const reader = stream.getReader();
		this.#openPipeReaders++;
		this.#pipeReaders.add(reader);
		this.#syncAbortListeners();
		const dec = new TextDecoder();
		let out = "";
		try {
			for (;;) {
				if (this.#cutoff) {
					await reader.cancel().catch(() => {});
					break;
				}
				const r = await reader.read();
				if (r.done) break;
				out += dec.decode(r.value, { stream: true });
			}
		} catch {
			// A cancelled or failed read keeps whatever was already collected.
		} finally {
			this.#pipeReaders.delete(reader);
			this.#openPipeReaders--;
			reader.releaseLock();
			this.#stdoutReadDone = true;
			this.#syncAbortListeners();
			this.#clearTimeoutIfFinished();
		}
		return out + dec.decode();
	}

	async #readBytes(): Promise<Uint8Array<ArrayBuffer>> {
		const reader = this.proc.stdout.getReader();
		this.#openPipeReaders++;
		this.#pipeReaders.add(reader);
		this.#syncAbortListeners();
		const chunks: Uint8Array[] = [];
		let length = 0;
		try {
			for (;;) {
				if (this.#cutoff) {
					await reader.cancel().catch(() => {});
					break;
				}
				const r = await reader.read();
				if (r.done) break;
				chunks.push(r.value);
				length += r.value.byteLength;
			}
		} catch {
			// A cancelled or failed read keeps whatever was already collected.
		} finally {
			this.#pipeReaders.delete(reader);
			this.#openPipeReaders--;
			reader.releaseLock();
			this.#stdoutReadDone = true;
			this.#syncAbortListeners();
			this.#clearTimeoutIfFinished();
		}
		const bytes = new Uint8Array(length);
		let offset = 0;
		for (const chunk of chunks) {
			bytes.set(chunk, offset);
			offset += chunk.byteLength;
		}
		return bytes;
	}

	async #readOutputBytes(waitForCleanExit = false): Promise<Uint8Array<ArrayBuffer>> {
		const p = this.#readBytes();
		if (this.#nothrow) return p;
		const bytes = waitForCleanExit ? (await Promise.all([p, this.exitedCleanly]))[0] : await p;
		await this.#throwIfAborted();
		return bytes;
	}

	async blob(): Promise<Blob> {
		return new Blob([await this.#readOutputBytes(true)]);
	}

	async json(): Promise<unknown> {
		return JSON.parse(new TextDecoder().decode(await this.#readOutputBytes()));
	}

	async arrayBuffer(): Promise<ArrayBuffer> {
		return (await this.#readOutputBytes()).buffer;
	}

	async bytes(): Promise<Uint8Array> {
		return this.#readOutputBytes();
	}

	// ── Wait ─────────────────────────────────────────────────────────────

	async wait(opts?: WaitOptions): Promise<ExecResult> {
		const { allowNonZero = false, allowAbort = false, stderr: stderrMode = "buffer" } = opts ?? {};

		// Attach the exit handler synchronously, BEFORE draining stdout/stderr.
		// A kill that lands during the drain window (timeout fired, signal
		// aborted) rejects `#exited` immediately; if nothing were awaiting it
		// yet, that rejection would surface as a spurious unhandledRejection for
		// a process being cancelled exactly as designed. This settled promise
		// never rejects (both paths capture into locals), so there is no window.
		let exitError: Exception | undefined;
		let fatalError: unknown;
		let hasFatal = false;
		const exitSettled = this.#exited.then(
			() => {},
			(err: unknown) => {
				if (err instanceof Exception) exitError = err;
				else {
					fatalError = err;
					hasFatal = true;
				}
			},
		);

		const stdoutP = this.#readStream(this.proc.stdout);
		const stderrP =
			stderrMode === "full"
				? this.#stderrDone.then(() => new TextDecoder().decode(Buffer.concat(this.#stderrChunks)))
				: this.#stderrDone.then(() => this.#stderrTail);

		let stdout: string;
		let stderr: string;
		try {
			[stdout, stderr] = await Promise.all([stdoutP, stderrP]);
			await exitSettled;
		} finally {
			this.#clearTimeout();
		}
		if (hasFatal) throw fatalError;

		if (!exitError) exitError = this.exitReason;
		if (!exitError && this.exitCode !== null && this.exitCode !== 0) {
			exitError = new NonZeroExitError(this.exitCode, this.#stderrTail);
		}

		// On abort/timeout, hold the result until the tree is actually gone: the
		// native terminate() is graceful-first, and reporting before it finishes
		// would leave timed-out descendants alive past the caller's budget.
		if (exitError?.aborted && this.#terminating) await this.#terminating;

		const exitCode = exitError?.aborted ? null : (this.exitCode ?? exitError?.exitCode ?? null);
		const ok = exitCode === 0;

		if (exitError) {
			if ((exitError.aborted && !allowAbort) || (!exitError.aborted && !allowNonZero)) throw exitError;
		}

		return { stdout, stderr, exitCode, ok, exitError };
	}

	// ── Signal / timeout ─────────────────────────────────────────────────

	attachSignal(signal: AbortSignal): void {
		this.#exited.catch(() => {});
		let attached = false;
		const onAbort = () => {
			// The { once: true } listener has removed itself at this point.
			attached = false;
			if (this.#isRootRunning() || this.#openPipeReaders > 0) {
				this.#abortRegistrations?.delete(sync);
			}
			this.kill(new ProcessAbortError(signal.reason, "<cancelled>"));
			this.#cutoffOutput();
		};
		const sync = () => {
			const active = this.#isRootRunning() || this.#openPipeReaders > 0;
			if (signal.aborted) {
				if (active) onAbort();
				return;
			}
			if (active === attached) return;
			if (active) signal.addEventListener("abort", onAbort, { once: true });
			else signal.removeEventListener("abort", onAbort);
			attached = active;
		};
		if (!this.#abortRegistrations) this.#abortRegistrations = new Set();
		this.#abortRegistrations.add(sync);
		if (signal.aborted) onAbort();
		else sync();
	}

	#syncAbortListeners(): void {
		if (!this.#abortRegistrations) return;
		for (const sync of this.#abortRegistrations) sync();
		if (!this.#isRootRunning() && this.#openPipeReaders === 0 && this.#stdoutReadDone) {
			this.#abortRegistrations.clear();
		}
	}

	#cutoffOutput(): void {
		this.#cutoff = true;
		for (const reader of this.#pipeReaders) reader.cancel().catch(() => {});
	}

	#clearTimeout(): void {
		if (!this.#timeoutTimer) return;
		clearTimeout(this.#timeoutTimer);
		this.#timeoutTimer = undefined;
	}

	#clearTimeoutIfFinished(): void {
		if (!this.#isRootRunning() && this.#openPipeReaders === 0 && this.#stdoutReadDone) {
			this.#clearTimeout();
		}
	}

	attachTimeout(ms: number): void {
		// Not skipped for a root Bun already reports as exited (`proc.killed`): it can
		// exit before spawn() returns, while a descendant still holds its pipes.
		if (ms <= 0) return;
		this.#exited.catch(() => {});
		this.#clearTimeout();
		// One unref'd deadline controls both termination and pipe collection.
		// A clean command clears it once wait() or full pipe collection completes,
		// so fast invocations do not hold a timer or the event loop for the remainder.
		const timer = setTimeout(() => {
			if (this.#timeoutTimer === timer) this.#timeoutTimer = undefined;
			// A detached group (or Windows tree via retained root handle) can remain
			// alive after its leader exits. Only use the dead-leader kill path while
			// an inherited pipe proves a member is still holding output open; this
			// avoids stale-PGID reuse on POSIX.
			if (
				this.#isRootRunning() ||
				(this.#openPipeReaders > 0 && (this.#terminateGroup || this.#windowsRootProcess))
			) {
				this.kill(new TimeoutError(ms, this.#stderrTail), -1);
			}
			this.#cutoffOutput();
		}, ms);
		timer.unref?.();
		this.#timeoutTimer = timer;
	}

	[Symbol.dispose](): void {
		this.#clearTimeout();
		if (this.#isRootRunning() || this.#openPipeReaders > 0) {
			this.kill(new ProcessAbortError("process disposed", this.#stderrTail));
		}
		this.#cutoffOutput();
		this.#windowsRootProcess = undefined;
	}
}

// ── Spawn / exec ─────────────────────────────────────────────────────────────

/** Options for child spawn. Always pipes stdout/stderr. */
type ChildSpawnOptions<In extends InMask = InMask> = Omit<
	Spawn.SpawnOptions<In, "pipe", "pipe">,
	"stdout" | "stderr" | "detached"
> & {
	signal?: AbortSignal;
	detached?: boolean;
	stderr?: "full" | null;
	/** Called with the fresh child pid right after spawn (session CPU budget adoption). */
	onSpawnPid?: (pid: number) => void;
};

/**
 * Spawn options for a child that must leave the parent's session or process group.
 *
 * On POSIX that is `detached: true` (setsid). On Windows Bun maps `detached: true` to
 * `DETACHED_PROCESS`, which gives the child NO console, so every console-subsystem
 * grandchild (git, gh, cmd, python subprocess.run, ...) allocates its own conhost and
 * flashes a visible window. `windowsHide: true` maps to `CREATE_NO_WINDOW` instead: the
 * child owns one hidden console that its grandchildren inherit, and it is independent of
 * the parent's console, so it still survives the parent exiting.
 */
export function detachedSpawnOptions(platform: NodeJS.Platform = process.platform): {
	detached: boolean;
	windowsHide: true;
} {
	return { detached: platform !== "win32", windowsHide: true };
}

/** Spawn a child process with piped stdout/stderr. */
export function spawn<In extends InMask = InMask>(cmd: string[], opts?: ChildSpawnOptions<In>): ChildProcess<In> {
	const { timeout = -1, signal, stderr, onSpawnPid, detached, ...rest } = opts ?? {};
	const child = Bun.spawn(cmd, {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		windowsHide: true,
		...rest,
		...(detached ? detachedSpawnOptions() : {}),
	});
	onSpawnPid?.(child.pid);
	const cp = new ChildProcess(child, stderr === "full", detached === true);
	if (signal) cp.attachSignal(signal);
	if (timeout > 0) cp.attachTimeout(timeout);
	return cp;
}

/** Options for exec. */
export interface ExecOptions extends Omit<ChildSpawnOptions, "stderr" | "stdin">, WaitOptions {
	input?: string | Buffer | Uint8Array;
}

/** Spawn, wait, and return captured output. */
export async function exec(cmd: string[], opts?: ExecOptions): Promise<ExecResult> {
	const { input, stderr, allowAbort, allowNonZero, ...spawnOpts } = opts ?? {};
	const stdin = typeof input === "string" ? Buffer.from(input) : input;
	const resolved: ChildSpawnOptions = stdin === undefined ? spawnOpts : { ...spawnOpts, stdin };
	using child = spawn(cmd, resolved);
	return await child.wait({ stderr, allowAbort, allowNonZero });
}

// ── Signal combinators ───────────────────────────────────────────────────────

type SignalValue = AbortSignal | null | undefined;

/**
 * Combine AbortSignals into a single signal.
 *
 * Deliberately signal-only: it used to also accept timeout numbers, which
 * minted a bare `AbortSignal.timeout` whose backing timer no caller could
 * clear — the API shape itself forced a timer leak. For a deadline, use
 * `scopedTimeoutSignal(timeoutMs, parent)` from ./scoped-timeout and cancel
 * it when the operation settles.
 */
export function combineSignals(...signals: SignalValue[]): AbortSignal | undefined {
	let n = 0;
	for (let i = 0; i < signals.length; i++) {
		const s = signals[i];
		if (s instanceof AbortSignal) {
			if (s.aborted) return s;
			if (i !== n) signals[n] = s;
			n++;
		}
	}
	switch (n) {
		case 0:
			return undefined;
		case 1:
			return signals[0] as AbortSignal;
		default:
			return AbortSignal.any(signals.slice(0, n) as AbortSignal[]);
	}
}
