import { errorMessage, logger, sanitizeText } from "@veyyon/utils";
import { formatDuration } from "@veyyon/utils/format";
import type { DaemonBrokerClient } from "../../launch/client";
import type { DaemonSnapshot } from "../../launch/protocol";
import type { ToolSession } from "..";

/**
 * A supervised process that ends on its own reports that end the way an async
 * bash job does, instead of waiting to be asked.
 *
 * `launch start` returns as soon as the process is spawned (or ready), and
 * nothing afterwards said the process had finished: the only way to learn it
 * was to call `wait`, which blocks a turn, or to poll `logs`. So "start it and
 * go do other work" — the reason to background anything — was exactly what
 * `launch` could not do, and a finite command handed to it (a test gate, a
 * build) trapped the caller in a poll loop it had no way to leave. The exit is
 * now a background job: it lands as a follow-up with the exit code and the tail
 * of the output.
 *
 * A stop or a restart the caller asked for is not news, so those cancel the
 * watch instead of delivering it.
 */

/** One `wait` request per window; the loop re-issues until the process exits. */
const EXIT_WAIT_WINDOW_MS = 5 * 60_000;
/** Tail carried in the completion notice, in lines and in bytes. */
const EXIT_TAIL_LINES = 60;
const EXIT_TAIL_BYTES = 8_000;

export interface LaunchWatchIdentity {
	jobId: string;
	id: string;
	generation?: number;
}

interface LaunchWatchEntry extends LaunchWatchIdentity {
	readonly gates: Set<Promise<void>>;
	cancelled: boolean;
}

export interface LaunchExitWatchPause {
	readonly captured?: LaunchWatchIdentity;
	resume(): void;
}

/** `${projectDir}\0${name}` → watch entry, so a stop can find the watch to cancel. */
const watches = new Map<string, LaunchWatchEntry>();
/** Carries a completed exit notice out of the watch as a failed job. */
class LaunchExitFailure extends Error {}

function watchKey(projectDir: string, name: string): string {
	return `${projectDir}\0${name}`;
}

function exitPhrase(daemon: DaemonSnapshot): string {
	if (daemon.signal) return `was terminated by ${daemon.signal}`;
	if (daemon.exitCode === undefined) return "ended";
	return `exited ${daemon.exitCode}`;
}

function tail(text: string): string {
	const clean = sanitizeText(text).trimEnd();
	if (!clean) return "";
	const lines = clean.split("\n").slice(-EXIT_TAIL_LINES).join("\n");
	return lines.length > EXIT_TAIL_BYTES ? `…${lines.slice(-EXIT_TAIL_BYTES)}` : lines;
}

async function exitNotice(client: DaemonBrokerClient, daemon: DaemonSnapshot, signal: AbortSignal): Promise<string> {
	const ran = formatDuration((daemon.exitedAt ?? Date.now()) - daemon.startedAt);
	const lines = [`Launched process ${daemon.name} ${exitPhrase(daemon)} after ${ran}.`];
	// Who ended it and why: an exit the caller did not request must never read
	// as an unexplained death.
	if (daemon.terminatedBy) {
		lines.push(`Terminated by: ${daemon.terminatedBy}${daemon.exitReason ? ` — ${daemon.exitReason}` : ""}`);
	} else if (daemon.exitReason) {
		lines.push(`Reason: ${daemon.exitReason}`);
	}
	if (daemon.ownershipUncertain) {
		lines.push(
			"Ownership: uncertain; its process tree was not proven gone, so a replacement needs its ready port free.",
		);
	}
	if (daemon.restartBudgetExhausted) {
		lines.push("Restart budget: exhausted; automatic restarts stopped after consecutive failures.");
	}
	let output = "";
	try {
		const logs = await client.request(
			{ op: "logs", name: daemon.name, lines: EXIT_TAIL_LINES, head: false, follow: false, timeoutMs: 5_000 },
			signal,
		);
		if (logs.op === "logs") output = tail(logs.text);
	} catch (error) {
		logger.debug("Launch exit tail unavailable", { name: daemon.name, error: errorMessage(error) });
	}
	if (output) lines.push("", output);
	return lines.join("\n");
}

/**
 * Report the exit of `daemon` as a background job on the session that started
 * it. A detached process outlives the session that would receive the notice,
 * so it is not watched. A process that already reached a terminal state before
 * the watch registered still reports its exit.
 */
export function watchLaunchedProcessExit(options: {
	session: ToolSession;
	client: DaemonBrokerClient;
	daemon: DaemonSnapshot;
}): void {
	const { session, client, daemon } = options;
	const manager = session.asyncJobManager;
	if (!manager) return;
	if (daemon.detached) return;
	const key = watchKey(client.projectDir, daemon.name);
	const existing = watches.get(key);
	if (existing && existing.id === daemon.id && existing.generation === daemon.generation) return;
	if (existing) {
		existing.cancelled = true;
		watches.delete(key);
		session.asyncJobManager?.cancel(existing.jobId);
	}
	// A watch must never be the reason a start fails: the job cap, a disposed
	// manager and a broker that goes away all leave the process running and the
	// caller able to reach it by name.
	try {
		const entry: LaunchWatchEntry = {
			jobId: "",
			id: daemon.id,
			generation: daemon.generation,
			gates: new Set(),
			cancelled: false,
		};
		const jobId = manager.register(
			"launch",
			`${daemon.name} (launched process)`,
			async ({ jobId, signal }) => {
				try {
					while (!signal.aborted && !entry.cancelled) {
						const result = await client.request(
							{ op: "wait", name: daemon.name, for: "exit", timeoutMs: EXIT_WAIT_WINDOW_MS },
							signal,
						);
						if (result.op !== "wait") break;
						if (result.timedOut) continue;

						const notice = await exitNotice(client, result.daemon, signal);

						// Await outstanding notification gates before publishing and respect cancellation
						while (entry.gates.size > 0 && !signal.aborted && !entry.cancelled) {
							await Promise.allSettled(Array.from(entry.gates));
						}
						if (signal.aborted || entry.cancelled) break;
						// A process that did not end cleanly is a failed job, the same as a
						// backgrounded command with a non-zero exit: the text is identical,
						// the status is what a reader scanning the job list sees.
						if (result.daemon.signal || (result.daemon.exitCode ?? 0) !== 0) throw new LaunchExitFailure(notice);
						return notice;
					}
					// Cancelled: the caller stopped or restarted it, or the session is
					// tearing down. A cancelled job delivers nothing.
					manager.cancel(jobId);
					return "";
				} catch (error) {
					// A process that ended badly IS the report; everything else here
					// (the broker forgot the process, went away, the request was
					// aborted) is news about the watch, not about the process.
					if (error instanceof LaunchExitFailure) throw error;
					logger.debug("Launch exit watch ended early", { name: daemon.name, error: errorMessage(error) });
					manager.cancel(jobId);
					return "";
				} finally {
					if (watches.get(key)?.jobId === jobId) watches.delete(key);
				}
			},
			{ ownerId: session.getAgentId?.() ?? undefined },
		);
		entry.jobId = jobId;
		watches.set(key, entry);
	} catch (error) {
		logger.debug("Launch exit watch not registered", { name: daemon.name, error: errorMessage(error) });
	}
}

/**
 * Pause watcher notification for an in-flight stop or restart until broker outcome.
 * Captures matching watch identity and registers a pending gate. Returns a resume callback.
 */
export function pauseLaunchExitWatch(
	_session: ToolSession,
	projectDir: string,
	name: string,
	expected?: { expectedId?: string; expectedGeneration?: number },
): LaunchExitWatchPause {
	const key = watchKey(projectDir, name);
	const watch = watches.get(key);
	if (!watch) {
		return { resume: () => {} };
	}
	if (expected?.expectedId !== undefined && expected.expectedId !== watch.id) {
		return { resume: () => {} };
	}
	if (expected?.expectedGeneration !== undefined && expected.expectedGeneration !== watch.generation) {
		return { resume: () => {} };
	}
	const captured: LaunchWatchIdentity = {
		jobId: watch.jobId,
		id: watch.id,
		generation: watch.generation,
	};
	let resolveGate: () => void = () => {};
	const gate = new Promise<void>(resolve => {
		resolveGate = resolve;
	});
	watch.gates.add(gate);
	let resumed = false;
	const resume = () => {
		if (resumed) return;
		resumed = true;
		watch.gates.delete(gate);
		resolveGate();
	};
	return { captured, resume };
}

/**
 * Cancel only the captured matching watcher upon successful stop/restart.
 * Avoids name-only cancellation of replacement watchers.
 */
export function cancelCapturedLaunchExitWatch(
	session: ToolSession,
	projectDir: string,
	name: string,
	captured: LaunchWatchIdentity,
): void {
	const key = watchKey(projectDir, name);
	const watch = watches.get(key);
	if (watch && watch.jobId === captured.jobId) {
		watch.cancelled = true;
		watches.delete(key);
	}
	session.asyncJobManager?.cancel(captured.jobId);
}

/** Drop the watch on `name`: its end was asked for, so it is not reported. */
export function releaseLaunchExitWatch(
	session: ToolSession,
	projectDir: string,
	name: string,
	expected?: { expectedId?: string; expectedGeneration?: number },
): void {
	const key = watchKey(projectDir, name);
	const watch = watches.get(key);
	if (watch === undefined) return;
	if (expected?.expectedId !== undefined && expected.expectedId !== watch.id) return;
	if (expected?.expectedGeneration !== undefined && expected.expectedGeneration !== watch.generation) return;
	watch.cancelled = true;
	watches.delete(key);
	session.asyncJobManager?.cancel(watch.jobId);
}

/** Test seam: forget every watch this process is holding. */
export function resetLaunchExitWatchesForTests(): void {
	watches.clear();
}
