/**
 * Stage lifecycle logging and deadline/abort coordination for session compaction passes.
 *
 * This is a compaction collaborator. `CompactionRuntime` and `compaction-commit` route every
 * timed or logged compaction stage through these helpers so stage telemetry, preparation timeout
 * races, and post-commit bounded waits obey one set of rules.
 */
import { CompactionCancelledError } from "@veyyon/agent-core/compaction";
import { errorMessage, isAbortError, isTimeoutError, logger, raceWithTimeout } from "@veyyon/utils";

export const COMPACTION_PREPARATION_TIMEOUT_MS = 8 * 60_000;
/** Short fresh grace budget for persisting a dead-end warning stamp after a timed-out rescue. */
export const DEAD_END_WARNING_REWRITE_TIMEOUT_MS = 10_000;

export type CompactionMode = "manual" | "auto" | "remote_port";
export type CompactionStageOutcome = "ok" | "cancelled" | "timeout" | "error" | "skipped";

export interface CompactionStageBase {
	readonly mode: CompactionMode;
	readonly reason: string;
	readonly signal: AbortSignal;
}

export interface CompactionStageMeta<T> {
	readonly mode: CompactionMode;
	readonly reason: string;
	readonly stage: string;
	readonly signal?: AbortSignal;
	readonly classifyOutcome?: (value: T) => CompactionStageOutcome;
}

export interface PostCommitDeadline {
	readonly signal: AbortSignal;
	readonly timedOut: () => boolean;
	readonly disarm: () => void;
}

export function compactionStageOutcome(error: unknown, signal?: AbortSignal): CompactionStageOutcome {
	if (isTimeoutError(error) || (signal?.aborted && isTimeoutError(signal.reason))) {
		return "timeout";
	}
	if (error instanceof CompactionCancelledError || isAbortError(error) || signal?.aborted) {
		return "cancelled";
	}
	return "error";
}

export async function runCompactionStage<T>(
	sessionId: string,
	meta: CompactionStageMeta<T>,
	run: () => T | Promise<T>,
): Promise<T> {
	const startedAt = performance.now();
	logger.info("Compaction stage started", {
		sessionId,
		mode: meta.mode,
		reason: meta.reason,
		stage: meta.stage,
	});
	try {
		const result = await run();
		logger.info("Compaction stage finished", {
			sessionId,
			mode: meta.mode,
			reason: meta.reason,
			stage: meta.stage,
			outcome: meta.classifyOutcome ? meta.classifyOutcome(result) : "ok",
			elapsedMs: Math.round(performance.now() - startedAt),
		});
		return result;
	} catch (error) {
		logger.info("Compaction stage finished", {
			sessionId,
			mode: meta.mode,
			reason: meta.reason,
			stage: meta.stage,
			outcome: compactionStageOutcome(error, meta.signal),
			elapsedMs: Math.round(performance.now() - startedAt),
			error: errorMessage(error),
		});
		throw error;
	}
}

export function armCompactionDeadlineTimer(controller: AbortController, deadline: number, stage: string): () => void {
	const expire = () => controller.abort(new DOMException(`Compaction timed out during ${stage}`, "TimeoutError"));
	const remaining = deadline - performance.now();
	if (remaining <= 0) {
		expire();
		return () => {};
	}
	const timer = setTimeout(expire, remaining);
	return () => clearTimeout(timer);
}

export async function withCompactionDeadlineAbort<T>(
	controller: AbortController,
	deadline: number,
	stage: string,
	run: () => Promise<T>,
): Promise<T> {
	const disarm = armCompactionDeadlineTimer(controller, deadline, stage);
	try {
		controller.signal.throwIfAborted();
		return await run();
	} finally {
		disarm();
	}
}

export function createPostCommitDeadline(
	operatorSignal: AbortSignal,
	deadline: number,
	stage: string,
): PostCommitDeadline {
	const timeoutController = new AbortController();
	const disarm = armCompactionDeadlineTimer(timeoutController, deadline, stage);
	const signal = AbortSignal.any([operatorSignal, timeoutController.signal]);
	return {
		signal,
		timedOut: () => !operatorSignal.aborted && timeoutController.signal.aborted,
		disarm,
	};
}

/**
 * Bound post-commit hooks/cleanup so a stall cannot pin `isCompacting` after publication.
 *
 * Takes only the operator abort `AbortSignal` so post-commit deadline expiry can never abort
 * the compaction controller. When `alwaysDispatch` is set (for `session_compact`), `run` is
 * always invoked for every committed compaction, bounding only how long compaction awaits it.
 */
export async function awaitPostCommitStage(
	sessionId: string,
	operatorSignal: AbortSignal,
	deadline: number,
	stage: string,
	run: () => Promise<void>,
	options: {
		readonly alwaysDispatch?: boolean;
		readonly onTimeout?: () => void;
		readonly onSettled?: () => void;
	} = {},
): Promise<void> {
	const alwaysDispatch = options.alwaysDispatch === true;
	const remaining = deadline - performance.now();
	if (!alwaysDispatch) {
		if (operatorSignal.aborted) {
			options.onSettled?.();
			logger.warn(`Skipping post-commit compaction ${stage}: compaction was aborted`, {
				sessionId,
			});
			return;
		}
		if (remaining <= 0) {
			options.onSettled?.();
			logger.warn(`Skipping post-commit compaction ${stage}: compaction deadline elapsed`, {
				sessionId,
			});
			return;
		}
	}

	let waitEnded = false;
	let pending: Promise<void>;
	try {
		pending = Promise.resolve(run());
	} catch (error) {
		pending = Promise.reject(error);
	}
	if (options.onSettled) {
		pending = pending.finally(options.onSettled);
	}
	// Always observe late rejections so abandoning the await on abort/timeout never leaks an
	// UnhandledPromiseRejection if the background hook/cleanup rejects afterwards.
	void pending.catch(error => {
		if (!waitEnded) return;
		if (operatorSignal.aborted && error === operatorSignal.reason) return;
		logger.warn(`Post-commit compaction ${stage} failed after compaction released wait`, {
			sessionId,
			error: errorMessage(error),
		});
	});

	if (operatorSignal.aborted) {
		waitEnded = true;
		logger.warn(`Dispatched post-commit compaction ${stage} without waiting: compaction was aborted`, {
			sessionId,
		});
		return;
	}
	if (remaining <= 0) {
		waitEnded = true;
		logger.warn(`Dispatched post-commit compaction ${stage} without waiting: compaction deadline elapsed`, {
			sessionId,
		});
		return;
	}

	const makeTimeoutError = () => new DOMException(`Compaction timed out during ${stage}`, "TimeoutError");
	try {
		await raceWithTimeout(pending, remaining, makeTimeoutError, {
			signal: operatorSignal,
			...(options.onTimeout ? { onTimeout: async () => options.onTimeout?.() } : {}),
		});
	} catch (error) {
		logger.warn(`Post-commit compaction ${stage} did not finish`, {
			sessionId,
			aborted: operatorSignal.aborted,
			timedOut: isTimeoutError(error),
			error: errorMessage(error),
		});
	} finally {
		waitEnded = true;
	}
}

/**
 * Dispatch `auto_compaction_start` synchronously and bound waiting on its listeners by the
 * compaction abort signal and preparation deadline. Synchronous dispatch ensures subscribers
 * receive `auto_compaction_start` as soon as `isCompacting` becomes true, and late listener
 * completion or rejection after abort/timeout cannot emit out of order or leak unhandled rejections.
 */
export async function awaitAutoCompactionStart(
	sessionId: string,
	controller: AbortController,
	deadline: number,
	dispatch: () => Promise<void>,
): Promise<void> {
	const { signal } = controller;
	signal.throwIfAborted();
	const makeTimeoutError = () => new DOMException("Compaction timed out during auto_compaction_start", "TimeoutError");
	const remaining = deadline - performance.now();
	if (remaining <= 0) {
		controller.abort(makeTimeoutError());
		signal.throwIfAborted();
	}
	let waitEnded = false;
	let pending: Promise<void>;
	try {
		pending = Promise.resolve(dispatch());
	} catch (error) {
		pending = Promise.reject(error);
	}
	void pending.catch(error => {
		if (!waitEnded) return;
		if (signal.aborted && error === signal.reason) return;
		logger.warn("Compaction auto_compaction_start listener failed after compaction released wait", {
			sessionId,
			error: errorMessage(error),
		});
	});
	try {
		signal.throwIfAborted();
		await raceWithTimeout(pending, remaining, makeTimeoutError, {
			signal,
			onTimeout: async () => controller.abort(makeTimeoutError()),
		});
	} finally {
		waitEnded = true;
	}
}

/** Race preparation only. Do not release compaction state while a journal write is active. */
export async function awaitCompactionPreparation<T>(
	controller: AbortController,
	deadline: number,
	stage: string,
	run: () => Promise<T>,
): Promise<T> {
	const { signal } = controller;
	signal.throwIfAborted();
	const makeTimeoutError = () => new DOMException(`Compaction timed out during ${stage}`, "TimeoutError");
	const remaining = deadline - performance.now();
	if (remaining <= 0) {
		controller.abort(makeTimeoutError());
		signal.throwIfAborted();
	}
	const pending = Promise.resolve().then(() => {
		signal.throwIfAborted();
		return run();
	});
	return raceWithTimeout(pending, remaining, makeTimeoutError, {
		signal,
		onTimeout: async () => controller.abort(makeTimeoutError()),
	});
}
