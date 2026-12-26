/**
 * AgentLifecycleManager - Owns the idle → parked → revived lifecycle of
 * adopted spawned agents.
 *
 * The task executor hands a finished agent over via {@link AgentLifecycleManager.adopt};
 * from then on the manager arms a TTL timer whenever the agent goes `idle`,
 * parks it on expiry (disposes the live session, keeps the AgentRef +
 * sessionFile), and revives it on demand through
 * {@link AgentLifecycleManager.ensureLive}. Only this manager flips
 * `parked` ↔ `idle`.
 */

import { statSync } from "node:fs";
import { readSessionExit } from "@veyyon/kernel/session/exit-diagnostics";
import { readColdEntry } from "@veyyon/kernel/session/session-cold-payloads";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import { clamp, errorMessage, isRecord, logger } from "@veyyon/utils";
import type { AgentSession } from "../session/agent-session";
import { isTerminalYieldToolResult } from "../session/runtime/yield-tracker";
import { TOOL } from "../tools/core/builtin-names";
import {
	type AgentRef,
	AgentRegistry,
	type AgentTerminalOutcome,
	MAIN_AGENT_ID,
	type RegistryEvent,
} from "./agent-registry";
import { assertUnclaimed, hasSuccessorClaim } from "./successor-claim";

export type AgentReviver = () => Promise<AgentSession>;

/**
 * Builds a reviver for a `parked` ref restored from disk (the persisted-agent scan,
 * collab mirror, resumed process) that carries a sessionFile but no in-memory
 * adoption. Returns undefined when the ref cannot be faithfully rebuilt (no
 * persisted session contract, or its workspace is gone). Injected from the
 * top-level session so this manager stays free of sdk/SessionManager imports.
 */
export type PersistedAgentReviverFactory = (ref: AgentRef) => Promise<AgentReviver | undefined>;
export type PersistedAgentIdleTtlResolver = (ref: AgentRef) => number;

/**
 * Prune budgets for a ref the manager adopts on demand rather than at hand-over.
 *
 * A cold-revived ref used to be adopted with both budgets at zero, so it parked on its
 * idle TTL and then stayed listed for the rest of the session whatever the operator had
 * set. Resume a session, message a few old agents, and the roster grew monotonically,
 * which is the one thing the prune stage exists to prevent. The budgets travel through
 * the same injected seam as the idle TTL because the reason they were missing was
 * plumbing rather than policy.
 */
export interface PersistedAgentPruneBudget {
	afterMs: number;
	waitingAfterMs: number;
}
export type PersistedAgentPruneBudgetResolver = (ref: AgentRef) => PersistedAgentPruneBudget;

export interface AdoptOptions {
	/** TTL before an idle agent is parked. <= 0 disables parking. */
	idleTtlMs: number;
	/**
	 * TTL before a PARKED agent is pruned, counted from the park. <= 0 keeps it
	 * listed and revivable until exit, which is the operator's off switch.
	 */
	pruneAfterMs?: number;
	/**
	 * The same budget for an agent whose last message said it was waiting on another
	 * agent (see {@link AgentRef.waitingOnPeer}). Defaults to `pruneAfterMs`.
	 */
	pruneWaitingAfterMs?: number;
	/** Recreates a live AgentSession from the ref's sessionFile. Absent => not resumable after park (e.g. isolated runs). */
	revive?: AgentReviver;
}

interface AdoptedAgent {
	idleTtlMs: number;
	pruneAfterMs: number;
	pruneWaitingAfterMs: number;
	revive?: AgentReviver;
	/** Changes when this adoption gets a new deadline, even if it is later consumed. */
	deadlineGeneration: number;
	deadline?: number;
	/** Which stage `deadline` belongs to, so the timer knows what to do when it fires. */
	stage?: "park" | "prune";
}

/**
 * Arm the next deadline. `deadline` and `stage` are only ever written together,
 * because a deadline the expiry cannot classify is worse than no deadline: it stays in
 * the map, already in the past, so the scheduler keeps selecting it as the next wake
 * with a zero delay and spins instead of failing once. Writing both through one
 * function is what keeps that pair from drifting.
 */
function arm(adopted: AdoptedAgent, at: number, stage: "park" | "prune"): void {
	adopted.deadlineGeneration++;
	adopted.deadline = at;
	adopted.stage = stage;
}

/** Drop any pending deadline, clearing its stage with it. See {@link arm}. */
function disarm(adopted: AdoptedAgent): void {
	adopted.deadline = undefined;
	adopted.stage = undefined;
}

/**
 * Build an adoption from raw budgets. The one place that decides what zero means, for
 * every path that adopts: the hand-over ({@link AgentLifecycleManager.adopt}), the
 * cold revive and the restored-ref scan.
 *
 * A zero quiet budget means "never prune", and that has to include the waiting case:
 * honouring a waiting budget beside it would prune exactly the agents most likely to be
 * needed while leaving every ordinary one listed, which inverts the switch instead of
 * disabling it. The waiting budget is also never shorter than the quiet one, because an
 * agent that stopped to let a peer finish has not run out of things to do.
 */
function adoption(
	idleTtlMs: number,
	afterMs: number | undefined,
	waitingAfterMs: number | undefined,
	revive: AgentReviver | undefined,
): AdoptedAgent {
	const parked = Math.max(0, afterMs ?? 0);
	return {
		idleTtlMs,
		pruneAfterMs: parked,
		pruneWaitingAfterMs: parked === 0 ? 0 : Math.max(parked, waitingAfterMs ?? parked),
		revive,
		deadlineGeneration: 0,
	};
}

/**
 * How long {@link AgentLifecycleManager.prune} waits before re-checking an agent
 * whose revive was still in flight when its prune budget expired.
 *
 * A fixed step, deliberately not derived from the prune budget: the question it
 * answers is "has the wake finished yet", which has nothing to do with how long
 * the agent was allowed to sit parked.
 */
const REVIVE_RECHECK_MS = 1_000;
const TERMINAL_PARKED_TTL_MS = 5 * 60_000;
const PARKED_ORPHAN_RECHECK_MS = 30_000;

/**
 * Report a session's turns to the registry: `agent_start` on an `idle` ref makes
 * it `running`, `agent_end` on a `running` ref makes it `idle`. Installed once per
 * live session by the executor at hand-over and by a cold revive; the
 * subscription needs no teardown because a disposed session emits nothing.
 *
 * Both writes are conditional on the current status so a turn event that arrives
 * after a kill (`aborted`) or a park (`parked`) is dropped rather than rejected
 * by the transition table: the event describes a session the registry has
 * already let go of.
 */
export function syncStatusWithTurns(registry: AgentRegistry, id: string, session: AgentSession): void {
	void session.replayIrcContinuations?.().catch(error => {
		logger.warn("Retained agent continuation delivery failed", { id, error: errorMessage(error) });
	});
	session.subscribe(event => {
		const status = registry.get(id)?.status;
		if (event.type === "agent_start" && status === "idle") registry.setStatus(id, "running");
		else if (event.type === "agent_end" && status === "running") registry.setStatus(id, "idle");
	});
}

export class AgentLifecycleManager {
	static #global: AgentLifecycleManager | undefined;

	/**
	 * The manager of the process-wide registry. It is rebuilt when that registry has been replaced, so
	 * a manager never terminates, parks or revives through a registry nothing else reads any more.
	 */
	static global(): AgentLifecycleManager {
		const registry = AgentRegistry.global();
		const current = AgentLifecycleManager.#global;
		if (current && current.#registry === registry) return current;
		if (current) current.#retire();
		AgentLifecycleManager.#global = new AgentLifecycleManager(registry);
		return AgentLifecycleManager.#global;
	}

	/** Reset the global manager. Test-only. */
	static resetGlobalForTests(): void {
		const current = AgentLifecycleManager.#global;
		if (current) current.#retire();
		AgentLifecycleManager.#global = undefined;
	}

	/** Stop listening to the registry and drop every timer and tracked agent. */
	#retire(): void {
		this.#disposed = true;
		this.#orphanCleanupPending = false;
		this.#unsubscribe?.();
		this.#unsubscribe = undefined;
		this.#clearTimer();
		this.#adopted.clear();
		this.#revivals.clear();
		this.#parking.clear();
		this.#stalling.clear();
		this.#pinned.clear();
		this.#persistedReviverFactory = undefined;
		this.#orphanSweepDeadline = undefined;
	}

	readonly #registry: AgentRegistry;
	readonly #adopted = new Map<string, AdoptedAgent>();
	/** Latest park per ID. A replacement queues behind an older close, but owns its own park. */
	readonly #parking = new Map<
		string,
		{ ref: AgentRef; session: AgentSession; adopted: AdoptedAgent; generation: number; done: Promise<void> }
	>();
	readonly #disposingForPark = new Set<AgentSession>();
	/** Ids whose stalled outcome is currently being persisted by {@link prune} or {@link cleanupParkedOrphans}. */
	readonly #stalling = new Set<string>();
	/** In-flight revives, so concurrent {@link ensureLive} calls coalesce. */
	readonly #revivals = new Map<string, Promise<AgentSession>>();
	/**
	 * Ids a screen is attached to, with the number of holders. A pinned agent is
	 * never parked: the park that its idle TTL fires is dropped and re-armed from
	 * the last unpin. Without this a focus could attach to the session a concurrent
	 * park was flushing and disposing, leaving the transcript, the status line and
	 * the editor's interrupt on a dead session.
	 */
	readonly #pinned = new Map<string, number>();
	#unsubscribe: (() => void) | undefined;
	#persistedReviverFactory: PersistedAgentReviverFactory | undefined;
	/** One process-wide next-deadline timer; never one poller/timer per agent. */
	#timer: NodeJS.Timeout | undefined;
	#orphanSweepDeadline: number | undefined;
	#orphanCleanupInFlight: Promise<void> | undefined;
	#orphanCleanupPending = false;
	#disposed = false;
	/** TTL policy applied when a cold-revived ref is adopted on demand. */
	#persistedReviveTtl: number | PersistedAgentIdleTtlResolver = 0;
	/**
	 * Prune budgets applied when a cold-revived ref is adopted on demand.
	 *
	 * Defaults to zero so a host that installs a factory without them keeps the old
	 * never-prune behaviour rather than silently acquiring a prune stage it did not ask
	 * for. The non-ACP bootstrap passes the operator's resolved budgets.
	 */
	#persistedRevivePruneBudget: PersistedAgentPruneBudget | PersistedAgentPruneBudgetResolver = {
		afterMs: 0,
		waitingAfterMs: 0,
	};

	constructor(registry: AgentRegistry = AgentRegistry.global()) {
		this.#registry = registry;
		this.#unsubscribe = registry.onChange(event => this.#onRegistryEvent(event));
		this.#orphanSweepDeadline = Date.now() + PARKED_ORPHAN_RECHECK_MS;
		this.#scheduleNext();
	}

	/**
	 * Install the factory used to cold-revive `parked` refs restored from disk
	 * (the persisted-agent scan, collab mirror, resumed process) — they carry a sessionFile
	 * but no adoption. Set by the top-level session, which owns the ambient deps
	 * (auth, models, MCP, artifacts) the factory needs at revive time.
	 */
	setPersistedAgentReviverFactory(
		factory: PersistedAgentReviverFactory,
		idleTtl: number | PersistedAgentIdleTtlResolver,
		pruneBudget: PersistedAgentPruneBudget | PersistedAgentPruneBudgetResolver = {
			afterMs: 0,
			waitingAfterMs: 0,
		},
	): void {
		this.#persistedReviverFactory = factory;
		this.#persistedReviveTtl = idleTtl;
		this.#persistedRevivePruneBudget = pruneBudget;
	}

	/**
	 * Take ownership of a finished spawned agent. Caller has already set registry
	 * status to "idle". Arms the TTL timer (idleTtlMs <= 0 adopts without one).
	 *
	 * Two stages, one timer. An idle agent is parked when `idleTtlMs` elapses, which
	 * releases its session and keeps its transcript; a parked agent is pruned when
	 * its prune budget elapses, which drops the ref so a long session stops
	 * accumulating finished agents in every roster. Either budget at or below zero
	 * disables its stage.
	 */
	adopt(id: string, opts: AdoptOptions): void {
		// The bare alias names whichever agent drives the asking conversation, and
		// a driving agent is never adopted: there is no owner to hand it to.
		if (id === MAIN_AGENT_ID) return;
		const ref = this.#registry.get(id);
		if (!ref) {
			logger.warn("AgentLifecycleManager.adopt: unknown agent id", { id });
			return;
		}
		// Recognized by role rather than by name: a driving agent's id is derived
		// from the conversation it drives, so there is no one id to compare with.
		if (ref.kind === "main") return;
		const adopted = adoption(opts.idleTtlMs, opts.pruneAfterMs, opts.pruneWaitingAfterMs, opts.revive);
		this.#adopted.set(id, adopted);
		this.#refreshDeadline(id, adopted);
		this.#scheduleNext();
	}

	/** True if the id is adopted (parked or live). */
	has(id: string): boolean {
		return this.#adopted.has(id);
	}

	/** Lets a session's disposal hook distinguish parking from teardown. */
	isParking(session: AgentSession): boolean {
		return this.#disposingForPark.has(session);
	}

	/**
	 * Keep an agent's session live while something is attached to it. Returns the
	 * release, which is idempotent. Pinning is independent of adoption so a screen
	 * can attach to a running agent before the executor hands it over.
	 */
	pin(id: string): () => void {
		this.#pinned.set(id, (this.#pinned.get(id) ?? 0) + 1);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			const holders = this.#pinned.get(id);
			if (holders === undefined) return;
			if (holders > 1) {
				this.#pinned.set(id, holders - 1);
				return;
			}
			this.#pinned.delete(id);
			const adopted = this.#adopted.get(id);
			const ref = this.#registry.get(id);
			if (!adopted || ref?.status !== "idle" || !ref.session || adopted.idleTtlMs <= 0) return;
			// Counted from the unpin, not from `lastActivity`: the agent was idle on
			// screen for as long as the operator was reading it, and a park that fires
			// the instant the screen leaves would drop the session they just left.
			arm(adopted, Date.now() + adopted.idleTtlMs, "park");
			this.#scheduleNext();
		};
	}

	/** True while a screen is attached to this agent's session. */
	isPinned(id: string): boolean {
		return this.#pinned.has(id);
	}

	/**
	 * Persist the live idle session, dispose only its live resources, detach it,
	 * and mark the agent `parked`. Running agents are never parked. No-op unless
	 * the id is adopted, idle, and live.
	 */
	async park(id: string): Promise<void> {
		const adopted = this.#adopted.get(id);
		const ref = this.#registry.get(id);
		const session = ref?.status === "idle" ? ref.session : null;
		// Parkability is decided BEFORE the deadline is touched. Disarming first meant
		// that a park() on an agent that is not parkable (already `parked`, running,
		// detached) wiped its armed deadline and returned without re-arming, and
		// `parked` is a stable state, so no later `status_changed` would ever re-derive
		// one: the agent stayed listed forever. The disarm belongs to the park that
		// actually happens.
		if (!adopted || !ref || !session) return;
		const previous = this.#parking.get(id);
		const generation = adopted.deadlineGeneration;
		if (
			previous?.ref === ref &&
			previous.session === session &&
			previous.adopted === adopted &&
			previous.generation === generation
		)
			return previous.done;
		disarm(adopted);
		this.#scheduleNext();
		// A pinned agent is on screen. The deadline stays disarmed; the unpin re-arms
		// it, so the park is deferred rather than lost.
		if (this.#pinned.has(id)) return;

		const { promise: done, resolve } = Promise.withResolvers<void>();
		const pending = { ref, session, adopted, generation, done };
		this.#parking.set(id, pending);
		let parked = false;
		try {
			if (previous) {
				await previous.done;
				if (
					this.#registry.get(id) !== ref ||
					this.#adopted.get(id) !== adopted ||
					adopted.deadlineGeneration !== generation ||
					ref.session !== session ||
					ref.status !== "idle" ||
					this.#pinned.has(id)
				)
					return;
			}
			try {
				await session.sessionManager.flush();
			} catch (error) {
				logger.warn("AgentLifecycleManager.park: session flush failed; keeping agent live", {
					id,
					error: errorMessage(error),
				});
				return;
			}
			// A follow-up or a screen attachment can renew the deadline during the flush.
			// Re-check before closing any live resources.
			if (
				this.#registry.get(id) !== ref ||
				this.#adopted.get(id) !== adopted ||
				adopted.deadlineGeneration !== generation ||
				ref.session !== session ||
				ref.status !== "idle" ||
				this.#pinned.has(id)
			)
				return;
			this.#disposingForPark.add(session);
			try {
				await session.dispose();
			} catch (error) {
				logger.warn("AgentLifecycleManager.park: session dispose failed", { id, error: errorMessage(error) });
			} finally {
				this.#disposingForPark.delete(session);
			}
			if (this.#registry.get(id) !== ref || ref.session !== session) return;
			this.#registry.detachSession(id);
			this.#registry.setStatus(id, "parked");
			parked = true;
		} finally {
			if (this.#parking.get(id) === pending) this.#parking.delete(id);
			if (!parked) {
				const current = this.#registry.get(id);
				const currentAdoption = this.#adopted.get(id);
				if (
					current === ref &&
					ref.status === "idle" &&
					ref.session === session &&
					currentAdoption === adopted &&
					adopted.deadlineGeneration === generation &&
					currentAdoption.idleTtlMs > 0 &&
					!this.#pinned.has(id)
				) {
					// Re-armed through `arm` so the stage travels with it: the expiry that fired
					// this park cleared both, and a deadline it cannot classify is one it cannot
					// act on.
					arm(currentAdoption, Date.now() + currentAdoption.idleTtlMs, "park");
				}
			}
			resolve();
			this.#scheduleNext();
		}
	}

	/**
	 * Return the live session, reviving from the sessionFile if parked.
	 * Throws a plain Error if the id is unknown, aborted, or parked without a
	 * reviver. Concurrent calls share one in-flight revive.
	 */
	async ensureLive(id: string): Promise<AgentSession> {
		const ref = this.#registry.get(id);
		if (!ref) {
			throw new Error(
				`Unknown agent "${id}" — it was never registered or has been released. If a transcript exists, read history://${id}.`,
			);
		}
		if (ref.abortSettling) throw new Error(`Agent "${id}" is still stopping and cannot be woken.`);
		// Other abort paths can still hold a session while bounded disposal runs.
		if (ref.status === "aborted") {
			throw new Error(
				`Agent "${id}" was terminated and cannot be revived. Its transcript remains readable at history://${id}.`,
			);
		}
		if (ref.session) return ref.session;
		assertUnclaimed(ref.sessionFile, id);
		const inflight = this.#revivals.get(id);
		if (inflight) return inflight;
		const revival = this.#resolveAndRevive(id, ref);
		this.#revivals.set(id, revival);
		try {
			return await revival;
		} finally {
			this.#revivals.delete(id);
		}
	}

	/**
	 * Resolve a reviver and bring the agent back to a live session. A ref
	 * restored from disk is `parked` with a sessionFile but no in-memory
	 * adoption; build a reviver via the injected persisted-agent factory and
	 * adopt it so the agent rejoins the normal idle↔parked lifecycle. Throws
	 * when the agent is not revivable or no reviver can be produced.
	 */
	async #resolveAndRevive(id: string, ref: AgentRef): Promise<AgentSession> {
		let revive = this.#adopted.get(id)?.revive;
		let coldAdopted = false;
		if (!revive && ref.status === "parked" && ref.sessionFile && this.#persistedReviverFactory) {
			revive = await this.#persistedReviverFactory(ref);
			if (revive) {
				// A cold-revived ref carries the operator's CURRENT prune budgets beside the
				// idle TTL. The prune budget counts from `lastActivity`, and the revive below
				// bumps that through `setStatus(id, "idle")`, so a just-woken agent gets a
				// FULL budget from the wake rather than being dropped for having been parked
				// a long time.
				this.#adopted.set(id, this.#persistedAdoption(ref, revive));
				coldAdopted = true;
			}
		}
		// Every exit from the cold-adopt region is compensated, not just the one the
		// revive throws from. The status re-check below used to sit OUTSIDE this try, so
		// a ref whose status changed during the `await` on the factory (abort,
		// release-and-reregister, collab mirror update) threw past the compensation and
		// left a reviver built from a STALE ref in #adopted with no deadline armed:
		// every later ensureLive then prefers that over rebuilding via the factory.
		// Guarding the whole region means a fourth exit path added later is covered by
		// construction rather than by remembering this comment.
		try {
			if (ref.status !== "parked" || !revive) {
				throw new Error(
					`Agent "${id}" is ${ref.status} and cannot be revived${revive ? "" : " (no reviver registered)"}. Its transcript remains readable at history://${id}.`,
				);
			}
			return await this.#revive(id, revive, ref);
		} catch (error) {
			// A failed cold revive (stale ctx, missing cwd, bad MCP) must not leave a
			// poisoned reviver stuck in #adopted — drop it so a later ensureLive
			// rebuilds via the factory (which may have fresher context by then).
			if (coldAdopted) this.#adopted.delete(id);
			throw error;
		}
	}

	/** Hard removal: dispose if live, unregister from registry, drop deadlines. */
	async release(id: string, options?: { throwOnDisposeError?: boolean }): Promise<void> {
		const ref = this.#registry.get(id);
		if (ref?.session) {
			try {
				await ref.session.dispose();
			} catch (error) {
				if (options?.throwOnDisposeError) {
					throw error;
				}
				logger.warn("AgentLifecycleManager.release: session dispose failed", { id, error: errorMessage(error) });
			}
		}
		const adopted = this.#adopted.get(id);
		if (adopted) disarm(adopted);
		this.#adopted.delete(id);
		this.#scheduleNext();
		this.#registry.unregister(id);
	}
	/**
	 * Release parked task refs whose recorded parent has disappeared. Root sessions
	 * and unattributed refs are intentionally outside this cleanup rule.
	 */
	async cleanupParkedOrphans(): Promise<void> {
		if (this.#disposed) return;
		if (this.#orphanCleanupInFlight) {
			this.#orphanCleanupPending = true;
			return this.#orphanCleanupInFlight;
		}
		let run!: Promise<void>;
		run = (async () => {
			await Promise.resolve();
			try {
				while (!this.#disposed) {
					this.#orphanCleanupPending = false;
					await this.#runParkedOrphanSweep();
					if (!this.#orphanCleanupPending) break;
				}
			} finally {
				if (this.#orphanCleanupInFlight === run) {
					this.#orphanCleanupInFlight = undefined;
				}
				if (this.#orphanCleanupPending && !this.#disposed) {
					void this.cleanupParkedOrphans();
				}
			}
		})();
		this.#orphanCleanupInFlight = run;
		await run;
	}

	async #runParkedOrphanSweep(): Promise<void> {
		for (const ref of this.#registry.list()) {
			if (this.#disposed) return;
			if (
				ref.kind !== "sub" ||
				ref.status !== "parked" ||
				!ref.parentId ||
				ref.coldRestoredFromDisk ||
				this.#registry.get(ref.parentId) ||
				this.#parking.get(ref.id)?.ref === ref ||
				this.#revivals.has(ref.id) ||
				this.#stalling.has(ref.id)
			) {
				continue;
			}
			const reason = "Parent session no longer exists.";
			if (!ref.terminalOutcome) {
				this.#stalling.add(ref.id);
				let outcome: AgentTerminalOutcome | null | undefined;
				try {
					outcome = await this.#reconcilePruneOutcome(ref, reason);
				} finally {
					this.#stalling.delete(ref.id);
				}
				if (this.#disposed) return;
				if (!outcome) continue;
				if (this.#registry.get(ref.id) !== ref || ref.status !== "parked" || this.#registry.get(ref.parentId))
					continue;
				this.#registry.recordTerminalOutcome(ref.id, outcome, outcome === "stalled" ? reason : undefined);
			}
			const current = this.#registry.get(ref.id);
			if (
				current !== ref ||
				current.status !== "parked" ||
				this.#parking.get(ref.id)?.ref === ref ||
				this.#revivals.has(ref.id) ||
				this.#registry.get(ref.parentId)
			) {
				continue;
			}
			await this.release(ref.id);
		}
	}

	/** Resolve the current child phase. Null means quiet history; undefined means retry. */
	async #reconcilePruneOutcome(ref: AgentRef, reason: string): Promise<AgentTerminalOutcome | null | undefined> {
		const cold = ref.coldRestoredFromDisk === true;
		// Keep the cold notice and its exit in the same journal, even if a parent is live.
		const parentSession = !cold && ref.parentId ? this.#registry.get(ref.parentId)?.session : undefined;
		let manager = parentSession?.sessionManager;
		let child: SessionManager | undefined;
		try {
			if (this.#disposed) return undefined;
			const file = ref.sessionFile;
			const stat = file ? statSync(file, { throwIfNoEntry: false }) : undefined;
			const hasTranscript = stat?.isFile();
			if (cold && (!hasTranscript || stat?.size === 0)) return null;
			if (file && (hasTranscript || !manager)) {
				child = await SessionManager.open(file, undefined, undefined, { suppressBreadcrumb: true });
				manager ??= child;
			}
			let pendingExitId: string | false | undefined;
			if (hasTranscript && child) {
				const branch = child.getBranch();
				for (let i = branch.length - 1; i >= 0; i--) {
					const entry = branch[i];
					if (
						(entry.type === "custom" && entry.customType === "irc:continuation-phase") ||
						(entry.type === "custom_message" &&
							(entry.customType === "irc:incoming" || entry.customType === "task:continuation"))
					) {
						break;
					}
					if (cold && pendingExitId === undefined) {
						const exit = readSessionExit(entry);
						if (exit) pendingExitId = exit.pendingToolCalls?.length ? entry.id : false;
					}
					if (entry.type !== "message") continue;
					// A message newer than the exit supersedes its pending-call snapshot.
					pendingExitId ??= false;
					if (entry.message.role === "user") break;
					if (entry.message.role !== "toolResult" || entry.message.toolName !== TOOL.yield) continue;
					const materialized = readColdEntry(entry) ?? entry;
					if (materialized.type !== "message" || materialized.message.role !== "toolResult") continue;
					const { toolName, isError, details } = materialized.message;
					if (isTerminalYieldToolResult({ toolName, isError, result: { details } })) {
						if (cold) return null;
						return isRecord(details) && details.status === "aborted" ? "cancelled" : "completed";
					}
				}
				if (
					pendingExitId &&
					branch.findLast(
						entry =>
							entry.type === "custom_message" &&
							entry.customType === "agent-terminal-outcome" &&
							isRecord(entry.details) &&
							entry.details.exitEntryId === pendingExitId,
					)
				) {
					return null;
				}
			}
			if (cold && !pendingExitId) return null;
			if (
				!manager ||
				this.#disposed ||
				this.#registry.get(ref.id) !== ref ||
				ref.status !== "parked" ||
				this.#parking.get(ref.id)?.ref === ref ||
				this.#revivals.has(ref.id)
			) {
				return undefined;
			}
			if (ref.terminalOutcome) return ref.terminalOutcome;
			const content = `Agent "${ref.id}" stalled: ${reason}`;
			manager.appendCustomMessageEntry(
				"agent-terminal-outcome",
				content,
				true,
				{ agentId: ref.id, outcome: "stalled", reason, ...(pendingExitId && { exitEntryId: pendingExitId }) },
				"agent",
			);
			await manager.flush();
			return "stalled";
		} catch (error) {
			logger.warn(
				"AgentLifecycleManager: child outcome could not be verified or recorded; keeping agent registered",
				{
					id: ref.id,
					error: errorMessage(error),
				},
			);
			return undefined;
		} finally {
			if (child) {
				try {
					await child.close();
				} catch (error) {
					logger.warn("AgentLifecycleManager: child outcome session close failed", {
						id: ref.id,
						error: errorMessage(error),
					});
				}
			}
		}
	}

	/**
	 * Kill an agent and everything it spawned: abort the turn each one is in the
	 * middle of, then release it.
	 *
	 * The order matters twice over.
	 *
	 * Within one agent: releasing a running session disposes it with a provider
	 * request still in flight and nothing left to receive the answer, so the abort
	 * has to land first. A parked or idle agent has no turn to abort and goes
	 * straight to release.
	 *
	 * Across the subtree: deepest first, and the whole subtree before the agent
	 * that was named. Killing only the named agent unregisters it, and
	 * `descendantsOf` walks `parentId` through the registry, so the moment its ref
	 * is gone its children stop resolving as anyone's descendants. They keep
	 * running and spending tokens, they still appear in `job list` under "Running
	 * Agents" because that listing is scoped rather than descended, and the
	 * descent bound on `cancel` then refuses every attempt to kill them: the
	 * chain from the child reaches a parent id the registry no longer holds. That
	 * is precisely the visible-running-immortal agent this kill was added to
	 * abolish, recreated one level down by the kill itself.
	 *
	 * Shared rather than reimplemented per caller: the dashboard's `x` key and
	 * the `job` tool's `cancel` are the same operation reached two ways, and both
	 * orderings are exactly the kind of detail a second copy gets wrong. The
	 * transcript of every agent involved survives at `history://<id>`; what is
	 * destroyed is the live agent, not the record of what it did.
	 *
	 * A throwing abort propagates and NOTHING below it is released. That looks
	 * like the wrong call for a method whose purpose is to guarantee a kill, and
	 * it is deliberate on both axes. A session that cannot abort is a session
	 * whose provider request cannot be stopped, and disposing it anyway is the
	 * exact "response lands on nothing" the ordering exists to prevent. And
	 * leaving the named agent registered when one of its descendants would not die
	 * is what keeps that descendant reachable: it still resolves through the
	 * parent chain, so the caller can retry, which an orphan can never be. The
	 * caller surfaces the failure to whoever asked, which is the only thing that
	 * turns it into something a human can act on.
	 */
	async terminate(id: string, reason: string): Promise<void> {
		// Snapshotted before anything is unregistered: the walk reads live
		// `parentId` links, and releasing as we go would cut the tree from under it.
		// Reversed because the walk is breadth-first from `id`, so the tail is the
		// deepest generation and a parent is never released before its children.
		for (const descendant of this.#registry.descendantsOf(id).reverse()) {
			await this.#terminateOne(descendant, reason);
		}
		await this.#terminateOne(id, reason);
	}

	async #terminateOne(id: string, reason: string): Promise<void> {
		const ref = this.#registry.get(id);
		if (ref?.abortSettling) throw new Error(`Cancellation is pending for agent "${id}".`);
		ref?.session?.fenceTurnsForCancellation?.();
		if (ref?.status === "running" && ref.session) {
			await ref.session.abort({ reason });
		}
		await this.release(id, { throwOnDisposeError: true });
	}

	/**
	 * Prune a parked agent: drop the ref so it stops appearing in rosters and can no
	 * longer be revived by messaging it.
	 *
	 * Pruning is the SECOND stage and is not parking. Parking released the session and
	 * kept the row; pruning drops the row. Only a `parked` agent is pruned. An agent
	 * that was revived, or that a follow-up turn is driving, is `idle` or `running` by
	 * the time this runs and is left alone. The prune deadline was set when it parked
	 * and a status change re-derives it, but this second check makes the ordering
	 * irrelevant.
	 *
	 * A revive already IN FLIGHT is the third case, and status alone cannot see it: a
	 * reviving agent is still `parked` until its rebuilt session is attached, so
	 * pruning on that window would unregister the ref while someone is waking the
	 * agent. `ensureLive` records the revive in `#revivals` before it yields, so this
	 * check observes every wake that could interleave with the timer.
	 *
	 * That third case is also the one `#refreshDeadline` cannot serve, and re-deriving
	 * through it was a zero-delay spin. The ref is still `parked`, so the derivation
	 * produces `lastActivity + pruneBudget` again, and that instant is already in the
	 * past by definition: it is what fired this call. The scheduler then wakes on a
	 * zero delay, the prune refuses again, and the pair runs flat out for as long as
	 * the revive takes (transcript replay, MCP, auth: seconds), starving the event loop
	 * that the revive itself is waiting on. Counting the re-check from NOW keeps
	 * exactly one pending wake. It is also the only thing that re-examines an agent
	 * whose revive THREW: that leaves the ref `parked` with no status change, so
	 * nothing else would ever derive a deadline for it again.
	 *
	 * Its transcript is untouched and stays readable through `history://`, which is
	 * what makes pruning safe: what is dropped is the live reference and the ability
	 * to wake it, not the record of what it did.
	 */
	async prune(id: string): Promise<void> {
		const ref = this.#registry.get(id);
		const reviving = this.#revivals.has(id);
		const stalling = this.#stalling.has(id);
		if (ref?.status !== "parked" || reviving || stalling || this.#parking.get(id)?.ref === ref) {
			const adopted = this.#adopted.get(id);
			if (adopted) {
				if (reviving || stalling) arm(adopted, Date.now() + REVIVE_RECHECK_MS, "prune");
				else this.#refreshDeadline(id, adopted);
				this.#scheduleNext();
			}
			return;
		}
		logger.debug("AgentLifecycleManager.prune: dropping parked agent", {
			id,
			waitingOnPeer: ref.waitingOnPeer === true,
			parkedForMs: Date.now() - ref.lastActivity,
		});
		if (!ref.terminalOutcome && ref.kind === "sub") {
			const reason = ref.coldRestoredFromDisk
				? "Previous process exited with pending tool calls."
				: "Assignment was pruned before reporting a terminal outcome.";
			this.#stalling.add(id);
			let outcome: AgentTerminalOutcome | null | undefined;
			try {
				outcome = await this.#reconcilePruneOutcome(ref, reason);
			} finally {
				this.#stalling.delete(id);
			}
			if (outcome === undefined) {
				const adopted = this.#adopted.get(id);
				if (adopted) arm(adopted, Date.now() + PARKED_ORPHAN_RECHECK_MS, "prune");
				this.#scheduleNext();
				return;
			}
			const current = this.#registry.get(id);
			if (
				current !== ref ||
				current.status !== "parked" ||
				this.#revivals.has(id) ||
				this.#parking.get(id)?.ref === ref
			)
				return;
			if (outcome) this.#registry.recordTerminalOutcome(id, outcome, outcome === "stalled" ? reason : undefined);
		}
		const current = this.#registry.get(id);
		if (
			current !== ref ||
			current.status !== "parked" ||
			this.#revivals.has(id) ||
			this.#parking.get(id)?.ref === ref
		)
			return;
		await this.release(id);
	}

	/** Teardown everything (process exit / main session dispose). */
	async dispose(): Promise<void> {
		if (AgentLifecycleManager.#global === this) AgentLifecycleManager.#global = undefined;
		this.#disposed = true;
		this.#orphanCleanupPending = false;
		this.#unsubscribe?.();
		this.#unsubscribe = undefined;
		this.#orphanSweepDeadline = undefined;
		this.#clearTimer();
		const ids = Array.from(this.#adopted.keys());
		await Promise.all(ids.map(id => this.release(id)));
		const inFlight = this.#orphanCleanupInFlight;
		if (inFlight) {
			await inFlight.catch(() => {});
		}
		this.#revivals.clear();
		this.#parking.clear();
		this.#stalling.clear();
		this.#pinned.clear();
		this.#persistedReviverFactory = undefined;
	}

	/**
	 * Attach a freshly rebuilt session to its ref.
	 *
	 * The ref is re-read AFTER the rebuild because `revive()` is slow (transcript
	 * replay, MCP, auth) and anything may have released the id meanwhile: process
	 * teardown, an explicit release, an abort. `attachSession` and `setStatus` both
	 * no-op on an unknown id, so without this check the caller would receive a live
	 * session that no registry entry owns and nothing will ever dispose. Fail loudly
	 * and dispose it here instead.
	 *
	 * `aborted` is the second half of that check and it is refused for the same
	 * reason, mirroring the in-flight-revive guard in {@link prune}. A kill flips the
	 * status and then disposes `ref.session`, which is already null for a `parked`
	 * ref, so the abort disposes nothing; attaching here afterwards would resurrect a
	 * terminal agent with a live session no teardown path will ever reach. Refusing
	 * costs one condition and the wake is refused the same way {@link ensureLive}
	 * refuses one that arrives a moment later.
	 */
	async #revive(id: string, revive: AgentReviver, expectedRef: AgentRef): Promise<AgentSession> {
		const session = await revive();
		const current = this.#registry.get(id);
		if (
			!current ||
			(current !== expectedRef && current.session !== session) ||
			current.status === "aborted" ||
			hasSuccessorClaim(expectedRef.sessionFile, id)
		) {
			try {
				await session.dispose();
			} catch (error) {
				logger.warn("AgentLifecycleManager.revive: disposing an orphaned revive failed", {
					id,
					error: errorMessage(error),
				});
			}
			throw new Error(
				current?.status === "aborted"
					? `Agent "${id}" was terminated while it was being revived. Its transcript remains readable at history://${id}.`
					: current
						? `Agent "${id}" was replaced while it was being revived. Its transcript remains readable at history://${id}.`
						: `Agent "${id}" was released while it was being revived. Its transcript remains readable at history://${id}.`,
			);
		}
		this.#registry.attachSession(id, session, expectedRef.sessionFile);
		// Emits status_changed → "idle", which re-arms the TTL timer below.
		this.#registry.setStatus(id, "idle");
		return session;
	}

	/**
	 * Set the next deadline for whichever stage the agent is in.
	 *
	 * `idle` counts toward the park, `parked` toward the prune. Both count from
	 * `lastActivity`, which `setStatus` bumps on every transition, so a parked
	 * agent's prune budget starts at the park and a revived agent's park budget
	 * starts again from the revival. A waiting agent gets its own budget, because it
	 * stopped to let a peer finish rather than because it ran out of things to do.
	 * Every other status (`running`, `aborted`) carries no deadline at all.
	 */
	#refreshDeadline(id: string, adopted: AdoptedAgent): void {
		const ref = this.#registry.get(id);
		if (ref?.status === "idle" && adopted.idleTtlMs > 0) {
			arm(adopted, ref.lastActivity + adopted.idleTtlMs, "park");
			return;
		}
		if (ref?.status === "parked") {
			const budget =
				ref.terminalOutcome !== undefined
					? TERMINAL_PARKED_TTL_MS
					: ref.waitingOnPeer === true
						? adopted.pruneWaitingAfterMs
						: adopted.pruneAfterMs;
			if (budget > 0) {
				arm(adopted, ref.lastActivity + budget, "prune");
				return;
			}
		}
		disarm(adopted);
	}

	#clearTimer(): void {
		clearTimeout(this.#timer);
		this.#timer = undefined;
	}

	#scheduleNext(): void {
		this.#clearTimer();
		let nextDeadline = this.#orphanSweepDeadline ?? Number.POSITIVE_INFINITY;
		for (const adopted of this.#adopted.values()) {
			if (adopted.deadline !== undefined) nextDeadline = Math.min(nextDeadline, adopted.deadline);
		}
		if (!Number.isFinite(nextDeadline)) return;
		const delay = clamp(nextDeadline - Date.now(), 0, 2_147_483_647);
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			const now = Date.now();
			const sweepOrphans = this.#orphanSweepDeadline !== undefined && this.#orphanSweepDeadline <= now;
			if (sweepOrphans) this.#orphanSweepDeadline = now + PARKED_ORPHAN_RECHECK_MS;
			const due: Array<{ id: string; stage: "park" | "prune" }> = [];
			for (const [id, adopted] of this.#adopted) {
				if (adopted.deadline === undefined || adopted.deadline > now) continue;
				const stage = adopted.stage;
				disarm(adopted);
				if (stage === undefined) {
					this.#refreshDeadline(id, adopted);
					continue;
				}
				due.push({ id, stage });
			}
			void (async () => {
				if (sweepOrphans) await this.cleanupParkedOrphans();
				for (const { id, stage } of due) {
					const adopted = this.#adopted.get(id);
					if (!adopted || adopted.deadline !== undefined) continue;
					if (stage === "prune") {
						await this.prune(id);
					} else if (this.#parking.has(id)) {
						// Only the pending close for this ID should delay its replacement.
						void this.park(id).catch(error =>
							logger.warn("AgentLifecycleManager.park failed", { id, error: errorMessage(error) }),
						);
					} else {
						await this.park(id);
					}
				}
				this.#scheduleNext();
			})();
		}, delay);
		this.#timer.unref?.();
	}

	#onRegistryEvent(event: RegistryEvent): void {
		if (event.type === "removed") {
			this.#adopted.delete(event.ref.id);
			this.#scheduleNext();
			if (!this.#disposed) {
				void this.cleanupParkedOrphans().catch(error =>
					logger.warn("AgentLifecycleManager.cleanupParkedOrphans failed", { error: errorMessage(error) }),
				);
			}
			return;
		}
		const adopted = this.#adopted.get(event.ref.id);
		if (!adopted) {
			if (event.type === "registered") this.#adoptRestored(event.ref);
			return;
		}
		if (event.type !== "status_changed") return;
		this.#refreshDeadline(event.ref.id, adopted);
		this.#scheduleNext();
	}

	/**
	 * Put a spawned agent restored from disk under the same prune budget as one this
	 * process parked itself.
	 *
	 * Adoption used to happen only at hand-over, so a ref the persisted-agent
	 * scan registered was `parked` with no adoption and therefore no deadline of
	 * any kind: nothing ever re-derived one, because `parked` is a stable state
	 * and only a status change re-derives. Every agent of every previous run
	 * stayed in the roster for the whole session however long it had been quiet,
	 * while the operator's "Prune After" governed only the agents this process
	 * happened to spawn. One roster held eighty of them.
	 *
	 * No reviver is built here. Pruning needs none, and building one per restored
	 * agent would replay a transcript for every row on a screen nobody has opened;
	 * `ensureLive` still cold-revives through the factory, replacing this entry.
	 *
	 * A ref with no `sessionFile` is skipped, which is what keeps a collab guest's
	 * mirrored rows out: they are registered from the host's snapshot, carry no
	 * file, and are owned by the host that sent them.
	 */
	#adoptRestored(ref: AgentRef): void {
		if (ref.kind !== "sub" || ref.status !== "parked" || !ref.sessionFile) return;
		// Zero is the operator's off switch and also what a host that installed no
		// budget carries. It is NOT re-checked here: `#refreshDeadline` arms nothing
		// for a zero budget, and a second copy of that rule is a second place for it
		// to drift.
		const adopted = this.#persistedAdoption(ref, undefined);
		this.#adopted.set(ref.id, adopted);
		this.#refreshDeadline(ref.id, adopted);
		this.#scheduleNext();
	}

	/**
	 * The adoption a ref restored from disk receives, whether it is being revived
	 * (`revive` set) or only listed: the operator's current idle TTL and prune
	 * budgets, read through the installed resolvers at the moment of adoption so a
	 * change in `/settings` governs every agent adopted after it, normalized by the
	 * same rule as a hand-over.
	 */
	#persistedAdoption(ref: AgentRef, revive: AgentReviver | undefined): AdoptedAgent {
		const idleTtlMs =
			typeof this.#persistedReviveTtl === "function" ? this.#persistedReviveTtl(ref) : this.#persistedReviveTtl;
		const budget =
			typeof this.#persistedRevivePruneBudget === "function"
				? this.#persistedRevivePruneBudget(ref)
				: this.#persistedRevivePruneBudget;
		return adoption(idleTtlMs, budget.afterMs, budget.waitingAfterMs, revive);
	}
}
