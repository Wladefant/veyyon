/**
 * Cleanup and postmortem handler utilities.
 *
 * This module provides a system for registering and running cleanup callbacks
 * in response to process exit, signals, or fatal exceptions. It is intended to
 * allow reliably releasing resources or shutting down subprocesses, files, sockets, etc.
 */
// `node:inspector` is NOT imported here. It is reached only by the SIGUSR1 handler below, and
// importing it cost 4.3ms of module evaluation on every launch, because this module is on the
// first-frame path (`@veyyon/tui/terminal` registers its terminal restore through it). `require`
// is the deferred form that stays synchronous inside a signal handler, and the specifier is
// literal, so the bundler still resolves it into the compiled binary.
import { writeSync } from "node:fs";
import type * as inspectorModule from "node:inspector";
import { isMainThread } from "node:worker_threads";
// Import submodules directly, not the "." barrel: the barrel re-exports env.ts,
// whose import-time dotenv load must stay behind the profile bootstrap for
// consumers that import postmortem early (e.g. the JS eval process entry).
import * as logger from "./logger";
import { restoreTerminalStderr } from "./stderr-guard";
import { toError } from "./type-guards";

// Cleanup reasons, in order of priority/meaning.
export enum Reason {
	PRE_EXIT = "pre_exit", // Pre-exit phase (not used by default)
	EXIT = "exit", // Normal process exit
	SIGINT = "sigint", // Ctrl-C or SIGINT
	SIGTERM = "sigterm", // SIGTERM
	SIGHUP = "sighup", // SIGHUP; on Windows also a closed console window (CTRL_CLOSE_EVENT)
	SIGBREAK = "sigbreak", // Windows Ctrl+Break (CTRL_BREAK_EVENT)
	UNCAUGHT_EXCEPTION = "uncaught_exception", // Fatal exception
	UNHANDLED_REJECTION = "unhandled_rejection", // Unhandled promise rejection
	MANUAL = "manual", // Manual cleanup (not triggered by process)
}

type CleanupCallback = (reason: Reason, canWait: boolean) => Promise<void> | void;

/** Controls when a registered cleanup callback participates in cleanup passes. */
export interface CleanupRegistrationOptions {
	/**
	 * Run only on a real exit, never during a manual keep-alive cleanup.
	 * The registration remains armed when a keep-alive pass skips it.
	 */
	exitOnly?: boolean;
	/**
	 * How long a pass waits for this callback, when that is longer than the
	 * default 10 s cleanup deadline. It extends the pass only while the callback
	 * is still pending: one that settles early ends its hold at once.
	 */
	deadlineMs?: number;
	/**
	 * With `deadlineMs`: a line printed to stderr, with the remaining wait
	 * appended, if exit is still waiting on this callback once every other
	 * callback has finished (a terminal owner has then released the screen), or
	 * at the default 10 s deadline when another callback is still running.
	 * Nothing is printed when the callback finishes first.
	 */
	waitMessage?: string;
}

interface CleanupRegistration {
	id: string;
	callback: CleanupCallback;
	exitOnly: boolean;
	deadlineMs: number | undefined;
	waitMessage: string | undefined;
	done: boolean;
}

interface CleanupPassDeadline {
	extend(pending: Promise<unknown>, deadlineMs: number, waitMessage?: string): void;
}

// Active cleanup callbacks in registration order. Each callback runs at most once;
// exit-only callbacks remain armed when a keep-alive cleanup pass skips them.
const callbackList: CleanupRegistration[] = [];
// Tracks cleanup run state (to prevent recursion/reentry issues)
let cleanupStage: "idle" | "running" | "complete" = "idle";
let cleanupPass = 0;
let activeCleanupReason: Reason | undefined;
let activeCleanupKeepAlive = false;
let activeCleanupPromise: Promise<void> | undefined;
let activeDrain: { pending: Promise<void>[] } | undefined;
let activePassDeadline: CleanupPassDeadline | undefined;
const CLEANUP_DEADLINE_MS = 10_000;

function removeRegistration(registration: CleanupRegistration): void {
	const index = callbackList.indexOf(registration);
	if (index >= 0) {
		callbackList.splice(index, 1);
	}
}

function invokeCleanup(
	registration: CleanupRegistration,
	reason: Reason,
	canWait: boolean,
	keepAlive: boolean,
): Promise<void> | void {
	if (registration.done) return;
	if (registration.exitOnly && keepAlive) return;
	registration.done = true;
	removeRegistration(registration);
	try {
		return registration.callback(reason, canWait);
	} catch (e) {
		const err = toError(e);
		logger.error("Cleanup callback failed", { err, id: registration.id, stack: err.stack });
	}
}

/**
 * Internal: runs all registered cleanup callbacks for the given reason.
 * Ensures each callback is invoked at most once, handles errors, and prevents
 * reentrancy.
 *
 * `keepAlive` marks a manual cleanup that keeps the process running (see
 * {@link cleanup}). Such a pass returns the stage to `idle`; exit-only callbacks
 * skip keep-alive passes without consuming their registration so the eventual
 * real exit still runs them. An exit-driven pass instead settles to `complete`
 * and stays there.
 *
 * Returns a Promise that settles after all cleanups complete or error out.
 */
function runCleanup(reason: Reason, canWait = true, keepAlive = false): Promise<void> {
	switch (cleanupStage) {
		case "idle":
			cleanupStage = "running";
			break;
		case "running":
			if (!keepAlive && activeCleanupKeepAlive && activeCleanupPromise) {
				return activeCleanupPromise.then(() => runCleanup(reason, canWait, false));
			}
			return activeCleanupPromise ?? Promise.resolve();
		case "complete":
			return Promise.resolve();
	}

	const pass = ++cleanupPass;
	activeCleanupReason = reason;
	activeCleanupKeepAlive = keepAlive;
	const drain: { pending: Promise<void>[] } = { pending: [] };
	if (canWait) activeDrain = drain;

	const deadline = Promise.withResolvers<void>();
	const deadlineTimers = new Set<NodeJS.Timeout>();
	let baseDeadlineElapsed = false;
	let openExtensions = 0;
	let passDone = false;

	const scheduleTimer = (fn: () => void, ms: number): NodeJS.Timeout => {
		const timer = setTimeout(() => {
			deadlineTimers.delete(timer);
			fn();
		}, ms);
		timer.unref();
		deadlineTimers.add(timer);
		return timer;
	};

	const settle = (): void => {
		if (activeDrain === drain) activeDrain = undefined;
		if (activePassDeadline === passDeadline) activePassDeadline = undefined;
		if (cleanupPass !== pass) return;
		cleanupStage = keepAlive ? "idle" : "complete";
		if (keepAlive) {
			activeCleanupReason = undefined;
			activeCleanupKeepAlive = false;
		}
	};

	const expireIfDue = (): void => {
		if (passDone || !baseDeadlineElapsed || openExtensions > 0) return;
		passDone = true;
		logger.error("Cleanup deadline exceeded; proceeding with exit", { reason });
		settle();
		deadline.resolve();
	};

	const announced: { message: string; until: number; open: () => boolean }[] = [];
	let othersSettled = false;
	const announce = (): void => {
		if (passDone || !othersSettled) return;
		for (const hold of announced.splice(0)) {
			if (!hold.open()) continue;
			const seconds = Math.max(1, Math.ceil((hold.until - Date.now()) / 1000));
			try {
				process.stderr.write(`${hold.message} (up to ${seconds} s)…\n`);
			} catch {}
		}
	};

	const passDeadline: CleanupPassDeadline = {
		extend(pending, deadlineMs, waitMessage) {
			if (passDone || !canWait || deadlineMs <= 0) return;
			openExtensions++;
			let open = true;
			let holdTimer: NodeJS.Timeout | undefined;
			const close = (): void => {
				if (!open) return;
				open = false;
				if (holdTimer !== undefined) {
					clearTimeout(holdTimer);
					deadlineTimers.delete(holdTimer);
					holdTimer = undefined;
				}
				openExtensions--;
				// Check on a later macrotask: when this was the last pending callback,
				// cleanupSettled completes first and no deadline is reported.
				scheduleTimer(expireIfDue, 0);
			};

			holdTimer = scheduleTimer(close, deadlineMs);
			void pending.then(close, close);
			if (waitMessage !== undefined) {
				announced.push({ message: waitMessage, until: Date.now() + deadlineMs, open: () => open });
				if (othersSettled) scheduleTimer(announce, 0);
			}
		},
	};
	if (canWait) activePassDeadline = passDeadline;

	const snapshot = callbackList.toReversed();
	const otherPromises: Promise<void>[] = [];
	for (const registration of snapshot) {
		const pending = Promise.try(() => {
			const result = invokeCleanup(registration, reason, canWait, keepAlive);
			if (result && registration.deadlineMs !== undefined) {
				passDeadline.extend(result, registration.deadlineMs, registration.waitMessage);
			}
			return result;
		});
		drain.pending.push(pending);
		if (registration.deadlineMs === undefined) {
			otherPromises.push(pending);
		}
	}
	void Promise.allSettled(otherPromises).then(() => {
		othersSettled = true;
		scheduleTimer(announce, 0);
	});

	const cleanupSettled = (async () => {
		while (drain.pending.length > 0) {
			const pending = drain.pending;
			drain.pending = [];
			for (const result of await Promise.allSettled(pending)) {
				if (result.status === "rejected") {
					const err = toError(result.reason);
					logger.error("Cleanup callback failed", { err, stack: err.stack });
				}
			}
		}
		passDone = true;
		settle();
	})();
	scheduleTimer(() => {
		baseDeadlineElapsed = true;
		othersSettled = true;
		announce();
		expireIfDue();
	}, CLEANUP_DEADLINE_MS);
	const passPromise = Promise.race([cleanupSettled, deadline.promise]).finally(() => {
		passDone = true;
		for (const timer of deadlineTimers) {
			clearTimeout(timer);
		}
		deadlineTimers.clear();
		if (activeCleanupPromise === passPromise) activeCleanupPromise = undefined;
	});
	activeCleanupPromise = passPromise;
	return passPromise;
}

// Register signal and error event handlers to trigger cleanup before exit.
// Main thread: full signal handling (SIGINT, SIGTERM, SIGHUP) + exceptions + exit
// Worker thread: exit only (workers use self.addEventListener for exceptions)
let inspectorOpened = false;

/**
 * Detect an EPIPE rejection that originated from an IPC `send()` to a worker
 * subprocess (`syscall: "send"`), as opposed to a stdin/stdout pipe write
 * (`syscall: "write"`). The owning worker handles recovery. See issue #2997.
 */
export function isIpcSendEpipe(err: Error): boolean {
	const code = (err as { code?: unknown }).code;
	const syscall = (err as { syscall?: unknown }).syscall;
	return code === "EPIPE" && syscall === "send";
}

const stdioErrors = new WeakSet<object>();

function isWriteEpipe(err: unknown): boolean {
	if (err === null || typeof err !== "object") return false;
	const { code, syscall } = err as { code?: unknown; syscall?: unknown };
	return code === "EPIPE" && syscall === "write";
}

/** Only errors observed on our output streams prove a consumer closed them. */
export function isStdioWriteEpipe(err: Error): boolean {
	return isWriteEpipe(err) && stdioErrors.has(err);
}

/**
 * Whether `err` is an ENOSPC ("no space left on device") filesystem error.
 * Disk-full writes from logs, sessions, or artifacts must never be fatal —
 * killing Main discards every running lane. The session can continue even
 * when individual writes fail; disk pressure is transient. See issue #73.
 */
export function isEnospc(err: unknown): boolean {
	if (err === null || typeof err !== "object") return false;
	if (!("code" in err)) return false;
	return err.code === "ENOSPC";
}

/**
 * Detect Bun's advanced-serialization (structured-clone) IPC decode failure.
 *
 * When a worker subprocess spawned with `serialization: "advanced"` sends a
 * malformed or truncated frame, Bun raises the decode failure as a
 * process-level `uncaughtException` in the *parent* rather than routing it to
 * the channel's `ipc()` callback (oven-sh/bun#37287). The error is a bare
 * `TypeError: Unable to deserialize data.` whose only own property is `message`
 * — it carries no `code`, no `syscall`, and no `stack`. Matching all four traits
 * keeps unrelated application `TypeError`s (which always carry a populated
 * multi-frame stack) on the fatal path, so a genuine bug is never silently
 * swallowed.
 *
 * Every advanced-serialization channel in this process is an optional worker
 * subsystem (TTS, STT, tiny-title, mnemopi embeddings, JS eval), so one
 * worker's bad frame must fault only that worker — via its own `onExit`/error
 * path — never tear down the whole session. Callers log-and-continue instead of
 * taking the fatal path. Mirrors {@link isIpcSendEpipe} for the send side
 * (#2997, #9158).
 */
export function isWorkerIpcDeserializeError(err: unknown): boolean {
	return (
		err instanceof TypeError &&
		err.message === "Unable to deserialize data." &&
		!err.stack &&
		!("code" in err) &&
		!("syscall" in err)
	);
}

/** Recycle callbacks for the active advanced-serialization worker IPC channels. */
const workerIpcFaultHandlers = new Set<(err: Error) => void>();

/**
 * Register a fault/recycle callback for an active advanced-serialization worker
 * IPC channel.
 *
 * Bun surfaces a malformed frame as a process-global `uncaughtException`
 * ({@link isWorkerIpcDeserializeError}) with no way to attribute it to a
 * specific channel, so when one fires every registered handler is invoked to
 * conservatively fault its worker — reject in-flight requests and recycle the
 * subprocess — instead of leaving pending work to await forever. Returns an
 * unregister function; callers MUST unregister when the worker exits.
 */
export function registerWorkerIpcFaultHandler(handler: (err: Error) => void): () => void {
	workerIpcFaultHandlers.add(handler);
	return () => workerIpcFaultHandlers.delete(handler);
}

/** Invoke every registered worker IPC fault handler, isolating handler throws. */
function faultWorkerIpcChannels(err: Error): void {
	for (const handler of workerIpcFaultHandlers) {
		try {
			handler(err);
		} catch (handlerErr) {
			logger.warn("Worker IPC fault handler threw", { err: handlerErr });
		}
	}
}

// Well-known key marking an error as an *expected* teardown artifact (e.g. a
// browser run-scope abort at normal run end). `Symbol.for` so the marker
// survives duplicate module instances across bundles/realms.
const EXPECTED_CLEANUP = Symbol.for("veyyon.expectedCleanupError");

/**
 * Mark an error as expected cleanup fallout so the global fatal handlers
 * downgrade it to a log line instead of tearing down the process. Use for
 * abort reasons fired by routine resource teardown (browser run end, tab
 * close) whose rejections may surface on fire-and-forget promises with no
 * consumer. Returns the same error for inline use at the `abort()` callsite.
 */
export function markExpectedCleanupError<T extends object>(reason: T): T {
	(reason as Record<PropertyKey, unknown>)[EXPECTED_CLEANUP] = true;
	return reason;
}

/**
 * Whether `reason` (or any error in its `cause` chain) was marked via
 * {@link markExpectedCleanupError}. Walks the chain because the unhandled
 * reason is often a wrapper (`AbortError`) with the marked abort reason as
 * its `cause`.
 */
export function isExpectedCleanupError(reason: unknown): boolean {
	let current: unknown = reason;
	for (let depth = 0; depth < 8 && current !== null && typeof current === "object"; depth++) {
		if ((current as Record<PropertyKey, unknown>)[EXPECTED_CLEANUP] === true) return true;
		current = (current as { cause?: unknown }).cause;
	}
	return false;
}

/**
 * Interceptors consulted by the global `unhandledRejection` handler before the
 * fatal path. See {@link interceptUnhandledRejections}.
 */
const rejectionInterceptors = new Set<(reason: unknown) => boolean>();

/**
 * Register an interceptor consulted before an unhandled rejection tears the
 * process down. Return `true` to consume the rejection — the interceptor owns
 * reporting and the process continues. Used by embedded script runtimes (JS
 * eval cells) whose user code can float rejections the host must not die for.
 * Returns an unregister function.
 */
export function interceptUnhandledRejections(interceptor: (reason: unknown) => boolean): () => void {
	rejectionInterceptors.add(interceptor);
	return () => rejectionInterceptors.delete(interceptor);
}

function formatFatalError(label: string, err: Error): string {
	const name = err.name || "Error";
	const message = err.message || "(no message)";
	const stack = err.stack || "";
	const stackLines = stack.split("\n").slice(1);
	const formattedStack = stackLines.length > 0 ? `\n${stackLines.join("\n")}` : "";
	return `\n[${label}] ${name}: ${message}${formattedStack}\n`;
}

type RecoveryHintProvider = () => string | undefined | null;
const recoveryHints = new Map<string, RecoveryHintProvider>();

/** Register a hint evaluated against the session state left by signal cleanup. */
export function registerRecoveryHint(id: string, provider: RecoveryHintProvider): () => void {
	const entry = () => provider();
	recoveryHints.set(id, entry);
	return () => {
		if (recoveryHints.get(id) === entry) recoveryHints.delete(id);
	};
}

function collectRecoveryHints(providers: Iterable<RecoveryHintProvider>): string[] {
	const lines = new Set<string>();
	for (const provider of providers) {
		try {
			for (const line of provider()?.split("\n") ?? []) {
				const hint = line.trim();
				if (hint) lines.add(hint);
			}
		} catch {
			// A broken provider must not suppress the remaining hints.
		}
	}
	return [...lines];
}

async function exitAfterSignal(reason: Reason.SIGTERM | Reason.SIGHUP, code: number): Promise<void> {
	// Cleanup can unregister providers, but only its final state tells us what survived.
	const providers = [...recoveryHints.values()];
	await runCleanup(reason);
	const hints = collectRecoveryHints(providers);
	if (hints.length) {
		try {
			restoreTerminalStderr();
			writeSync(2, `\n[Stopped by ${reason.toUpperCase()}]\n${hints.join("\n")}\n`);
		} catch {
			// A disconnected terminal or broken pipe must not change the signal exit code.
		}
	}
	process.exit(code);
}

if (isMainThread) {
	// A syscall alone cannot distinguish child stdin from our own output pipes.
	for (const stream of [process.stdout, process.stderr]) {
		stream.on("error", err => {
			stdioErrors.add(err);
			// The first failure owns shutdown. Teardown can itself emit output
			// errors; re-entering would exit before asynchronous persistence settles.
			if (cleanupStage !== "idle") return;
			process.emit("uncaughtException", err);
		});
	}
	process
		.on("SIGINT", async () => {
			await runCleanup(Reason.SIGINT);
			process.exit(130); // 128 + SIGINT (2)
		})
		.on("SIGUSR1", () => {
			if (inspectorOpened) return;
			inspectorOpened = true;
			const inspector = require("node:inspector") as typeof inspectorModule;
			inspector.open(undefined, undefined, false);
			const url = inspector.url();
			process.stderr.write(`Inspector opened: ${url}\n`);
		})
		.on("uncaughtException", async err => {
			if (isExpectedCleanupError(err)) {
				logger.warn("Ignoring expected cleanup exception", { err });
				return;
			}
			if (isStdioWriteEpipe(err)) {
				if (cleanupStage !== "idle") return;
				logger.info("stdout/stderr pipe closed by consumer; exiting quietly", { err });
				await runCleanup(Reason.EXIT);
				process.exit(0);
			}
			if (isWriteEpipe(err)) {
				logger.warn("Ignoring EPIPE from non-stdio write; owning operation handles failure", { err });
				return;
			}
			// ENOSPC from a log, session, or artifact write must not be fatal —
			// killing Main discards every running lane. Disk pressure is
			// transient; the write's caller handles the local failure. #73.
			if (isEnospc(err)) {
				logger.warn("Disk full (ENOSPC) — degrading gracefully instead of crashing", { err });
				return;
			}
			// A malformed advanced-serialization frame from a worker subprocess
			// surfaces here as a process-level uncaughtException (oven-sh/bun#37287)
			// rather than in the channel's ipc() callback, and Bun gives no way to
			// tell which channel produced it. Contain it to the worker layer: keep
			// the session alive and conservatively fault every active advanced-IPC
			// worker so its owning client rejects in-flight requests and recycles
			// the subprocess — a worker that sent a bad frame but stays alive would
			// otherwise never fire onExit and leave callers awaiting forever.
			// Mirrors the ipc-send EPIPE containment below (#9158, #2997).
			if (isWorkerIpcDeserializeError(err)) {
				logger.warn("Malformed worker IPC frame; faulting active worker subsystems", { err });
				faultWorkerIpcChannels(err);
				return;
			}
			// fd 2 may be redirected to the log while a TUI owns the terminal
			// (stderr-guard); re-point it at the real terminal so the fatal
			// report is visible. Terminal modes are restored moments later by
			// the terminal-restore cleanup callback inside runCleanup().
			restoreTerminalStderr();
			process.stderr.write(formatFatalError("Uncaught Exception", err));
			logger.error("Uncaught exception", { err });
			await runCleanup(Reason.UNCAUGHT_EXCEPTION);
			process.exit(1);
		})
		.on("unhandledRejection", async reason => {
			const err = toError(reason);
			// EPIPE from an IPC `send()` (`syscall: "send"`) originates from a
			// worker subprocess whose pipe broke between the exit being observed
			// and the next `proc.send()` — a race window that Bun surfaces as an
			// async rejection rather than the synchronous "cannot be used after
			// the process has exited" guard. Every `send()` target is an optional
			// worker subsystem (TTS, STT, tiny-title, MCP servers), so a broken
			// send pipe must never take down the whole session. Log and continue
			// instead of exiting; the owning client detects the dead worker via
			// its own `onExit`/error path and respawns or disables it. See #2997.
			if (isIpcSendEpipe(err)) {
				logger.warn("Ignoring EPIPE from worker IPC send; optional subsystem will self-recover", { err });
				return;
			}
			if (isExpectedCleanupError(reason)) {
				logger.warn("Ignoring expected cleanup rejection", { err });
				return;
			}
			// Async stdout/stderr writes surface consumer-closed pipes here.
			if (isStdioWriteEpipe(err)) {
				if (cleanupStage !== "idle") return;
				logger.info("stdout/stderr pipe closed by consumer; exiting quietly", { err });
				await runCleanup(Reason.EXIT);
				process.exit(0);
			}
			if (isWriteEpipe(reason)) {
				logger.warn("Ignoring EPIPE from non-stdio write; owning operation handles failure", { err: reason });
				return;
			}
			// ENOSPC: same rationale as the uncaughtException guard above. #73.
			if (isEnospc(reason)) {
				logger.warn("Disk full (ENOSPC) — degrading gracefully instead of crashing", { err });
				return;
			}
			for (const interceptor of rejectionInterceptors) {
				try {
					if (interceptor(reason)) return;
				} catch (interceptorErr) {
					logger.warn("Unhandled-rejection interceptor threw; continuing with fatal path", {
						err: interceptorErr,
					});
				}
			}
			// See uncaughtException above: surface the report on the real stderr.
			restoreTerminalStderr();
			process.stderr.write(formatFatalError("Unhandled Rejection", err));
			logger.error("Unhandled rejection", { err });
			await runCleanup(Reason.UNHANDLED_REJECTION);
			process.exit(1);
		})
		.on("exit", () => {
			void runCleanup(Reason.EXIT, false); // fire and forget (exit imminent)
		})
		.on("SIGTERM", async () => {
			await exitAfterSignal(Reason.SIGTERM, 143); // 128 + SIGTERM (15)
		})
		.on("SIGHUP", async () => {
			// On Windows libuv raises this for CTRL_CLOSE_EVENT and then holds the
			// console's control thread, so the few seconds Windows allows before it
			// terminates the process are ours to record the exit in.
			await exitAfterSignal(Reason.SIGHUP, 129); // 128 + SIGHUP (1)
		});
	if (process.platform === "win32") {
		// Ctrl+Break is delivered even while the terminal reads Ctrl+C as input.
		// With no listener libuv declines it and Windows ends the process from the
		// control thread: no JavaScript, no exit record (veyyon#73).
		process.on("SIGBREAK", async () => {
			await runCleanup(Reason.SIGBREAK);
			process.exit(149); // 128 + SIGBREAK (21)
		});
	}
} else {
	// Worker thread: only register exit handler for cleanup.
	// DO NOT register uncaughtException/unhandledRejection handlers here -
	// they would swallow errors before the worker's own handlers (self.addEventListener)
	// can report failures back to the parent thread.
	process.on("exit", () => {
		void runCleanup(Reason.EXIT, false);
	});
}

/**
 * Register a process cleanup callback, to be run on shutdown, signal, or fatal error.
 *
 * Each callback runs at most once. Set `exitOnly` for callbacks that should be
 * skipped by keep-alive {@link cleanup} passes and remain armed for a real exit.
 *
 * Returns a function that permanently unregisters the callback. Late registrations
 * run immediately and join any active waitable cleanup (and extend its deadline
 * when `deadlineMs` is set).
 */
export function register(id: string, callback: CleanupCallback, options: CleanupRegistrationOptions = {}): () => void {
	const registration: CleanupRegistration = {
		id,
		callback,
		exitOnly: options.exitOnly ?? false,
		deadlineMs: options.deadlineMs,
		waitMessage: options.waitMessage,
		done: false,
	};

	const cancel = (): void => {
		registration.done = true;
		removeRegistration(registration);
	};

	const invokeLate = (reason: Reason, canWait: boolean, keepAlive: boolean): void => {
		const drain = activeDrain;
		const passDeadline = activePassDeadline;
		const pending = Promise.try(() => {
			const result = invokeCleanup(registration, reason, canWait, keepAlive);
			if (result && registration.deadlineMs !== undefined) {
				passDeadline?.extend(result, registration.deadlineMs, registration.waitMessage);
			}
			return result;
		}).catch(error => {
			const err = toError(error);
			logger.error("Cleanup callback failed", { err, id, stack: err.stack });
		});
		drain?.pending.push(pending);
	};

	if (cleanupStage === "idle") {
		callbackList.push(registration);
		return cancel;
	}

	const reason = activeCleanupReason ?? Reason.MANUAL;
	const canWait = activeDrain !== undefined;

	if (cleanupStage === "running" && activeCleanupKeepAlive) {
		// The current keep-alive pass already snapshotted its callbacks. Exit-only
		// callbacks stay armed for a later real exit; normal callbacks join now.
		if (registration.exitOnly) {
			callbackList.push(registration);
		} else {
			invokeLate(reason, canWait, true);
		}
		return cancel;
	}

	// A real exit is running or complete. There is no later pass to arm for, so
	// invoke every late registration now, including exit-only callbacks.
	logger.debug("Cleanup already started; running late callback once", { id });
	invokeLate(reason, canWait, false);
	return cancel;
}

/**
 * Runs all non-exit-only cleanup callbacks without exiting, then re-arms the
 * system so resources opened afterwards are still cleaned at the eventual real exit.
 * Use this in workers or when you need to clean up but continue execution.
 */
export function cleanup(): Promise<void> {
	return runCleanup(Reason.MANUAL, true, true);
}

/** Controls how manual process shutdown handles terminal output. */
export interface QuitOptions {
	/** Wait for buffered stdout before exiting; disable after the terminal has disconnected. */
	drainStdout?: boolean;
}

/**
 * Runs all cleanup callbacks and exits.
 *
 * In main thread: waits for stdout drain unless disabled, then calls process.exit().
 * In workers: runs cleanup only (process.exit would kill entire process).
 */
export async function quit(code: number = 0, options: QuitOptions = {}): Promise<void> {
	await runCleanup(Reason.MANUAL);

	if (!isMainThread) {
		return; // Workers: cleanup done, let worker exit naturally
	}

	if (options.drainStdout !== false && process.stdout.writableLength > 0) {
		// One promise settled by whichever comes first, the drain or the 5s bound; the timer is
		// cleared either way so it cannot hold the loop open past the drain.
		const { promise, resolve } = Promise.withResolvers<void>();
		process.stdout.once("drain", resolve);
		const timer = setTimeout(resolve, 5000);
		await promise;
		clearTimeout(timer);
	}
	process.exit(code);
}
