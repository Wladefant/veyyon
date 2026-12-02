import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { readFile } from "node:fs/promises";
import { AgentLifecycleManager } from "@veyyon/coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@veyyon/coding-agent/registry/agent-registry";
import type { AgentSession } from "@veyyon/coding-agent/session/agent-session";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import { TempDir } from "@veyyon/utils";
import { drainMicrotasks } from "../../../utils/test/helpers/drain-microtasks";

const deferred = <T = void>() => Promise.withResolvers<T>();
interface SessionStub {
	session: AgentSession;
	flushCalls: () => number;
	disposeCalls: () => number;
	customMessages: () => string[];
}

/** Minimal durable session exposing the flush-before-dispose boundary owned by the lifecycle manager. */
function makeSessionStub(dispose?: () => Promise<void>, flush?: () => Promise<void>): SessionStub {
	let flushCount = 0;
	let disposeCount = 0;
	const messages: string[] = [];
	const stub = {
		sessionManager: {
			flush: async () => {
				flushCount++;
				await flush?.();
			},
			appendCustomMessageEntry: (_type: string, content: string) => {
				messages.push(content);
				return "entry";
			},
			close: async () => {},
		},
		dispose: async () => {
			disposeCount++;
			await dispose?.();
		},
	};
	return {
		session: stub as unknown as AgentSession,
		flushCalls: () => flushCount,
		disposeCalls: () => disposeCount,
		customMessages: () => messages,
	};
}

/** Settle the async park chain (timer callback → park() → dispose → setStatus). */
async function flushAsync(): Promise<void> {
	await drainMicrotasks(5);
}

const TTL = 20;

describe("AgentLifecycleManager", () => {
	let registry: AgentRegistry;
	let lifecycle: AgentLifecycleManager;

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		registry = AgentRegistry.global();
		lifecycle = AgentLifecycleManager.global();
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	function registerIdleSub(
		id: string,
		session: AgentSession | null,
		sessionFile: string | null = `/tmp/${id}.jsonl`,
		parentId?: string,
	) {
		return registry.register({
			id,
			displayName: "task",
			kind: "sub",
			session,
			sessionFile,
			parentId,
			status: "idle",
		});
	}

	function registerReportingParent(): string {
		const id = "PruneParent";
		registry.register({ id, displayName: "parent", kind: "main", session: makeSessionStub().session });
		return id;
	}

	/**
	 * The deadline is inclusive, and expiry retains the durable transcript
	 * reference while pruning only the live session.
	 */
	it("parks an idle agent exactly at its deadline and retains its transcript reference", async () => {
		vi.useFakeTimers();
		const stub = makeSessionStub();
		registerIdleSub("1-Sub", stub.session, "/tmp/1-Sub.jsonl");
		lifecycle.adopt("1-Sub", { idleTtlMs: TTL });

		vi.advanceTimersByTime(TTL - 1);
		await flushAsync();
		expect(registry.get("1-Sub")?.status).toBe("idle");

		vi.advanceTimersByTime(1);
		await flushAsync();

		const ref = registry.get("1-Sub");
		expect(stub.flushCalls()).toBe(1);
		expect(stub.disposeCalls()).toBe(1);
		expect(ref?.status).toBe("parked");
		expect(ref?.session).toBeNull();
		expect(ref?.sessionFile).toBe("/tmp/1-Sub.jsonl");
		expect(lifecycle.has("1-Sub")).toBe(true);
	});

	/** A running transition cancels expiry; the next idle transition starts a fresh deadline. */
	it("resets the idle deadline from the canonical activity transition and never expires a running agent", async () => {
		vi.useFakeTimers();
		const stub = makeSessionStub();
		registerIdleSub("2-Sub", stub.session);
		lifecycle.adopt("2-Sub", { idleTtlMs: TTL });
		vi.advanceTimersByTime(TTL - 1);
		registry.setStatus("2-Sub", "running");

		vi.advanceTimersByTime(TTL * 10);
		await flushAsync();
		expect(registry.get("2-Sub")?.status).toBe("running");
		expect(registry.get("2-Sub")?.session).toBe(stub.session);
		expect(stub.disposeCalls()).toBe(0);

		registry.setStatus("2-Sub", "idle");
		vi.advanceTimersByTime(TTL - 1);
		await flushAsync();
		expect(registry.get("2-Sub")?.status).toBe("idle");
		vi.advanceTimersByTime(1);
		await flushAsync();
		expect(registry.get("2-Sub")?.status).toBe("parked");
		expect(stub.disposeCalls()).toBe(1);
	});

	/** Durable state lands before live teardown, followed by the ordinary registry lifecycle notification. */
	it("flushes before prune and publishes the parked transition", async () => {
		vi.useFakeTimers();
		const order: string[] = [];
		const stub = makeSessionStub(
			async () => {
				order.push("prune");
			},
			async () => {
				order.push("persist");
			},
		);
		registerIdleSub("ordered", stub.session, "/tmp/ordered.jsonl");
		const unsubscribe = registry.onChange(event => {
			if (event.type === "status_changed" && event.ref.id === "ordered") {
				order.push(`status:${event.ref.status}`);
			}
		});
		lifecycle.adopt("ordered", { idleTtlMs: TTL });

		vi.advanceTimersByTime(TTL);
		await flushAsync();
		unsubscribe();

		expect(order).toEqual(["persist", "prune", "status:parked"]);
		expect(registry.get("ordered")).toMatchObject({
			status: "parked",
			session: null,
			sessionFile: "/tmp/ordered.jsonl",
		});
	});

	/** A cohort shares one next-deadline timer and is drained without per-agent pollers. */
	it("uses one scheduler timer for multiple idle agents", async () => {
		vi.useFakeTimers();
		const first = makeSessionStub();
		const second = makeSessionStub();
		registerIdleSub("cohort-a", first.session);
		registerIdleSub("cohort-b", second.session);

		lifecycle.adopt("cohort-a", { idleTtlMs: TTL });
		lifecycle.adopt("cohort-b", { idleTtlMs: TTL });

		expect(vi.getTimerCount()).toBe(1);
		vi.advanceTimersByTime(TTL);
		await flushAsync();
		expect(registry.get("cohort-a")?.status).toBe("parked");
		expect(registry.get("cohort-b")?.status).toBe("parked");
	});

	it("ensureLive revives a parked agent through its reviver and flips it back to idle", async () => {
		const revived = makeSessionStub();
		registry.register({
			id: "3-Sub",
			displayName: "task",
			kind: "sub",
			session: null,
			sessionFile: "/tmp/3-Sub.jsonl",
			status: "parked",
		});
		lifecycle.adopt("3-Sub", { idleTtlMs: 0, revive: async () => revived.session });

		const session = await lifecycle.ensureLive("3-Sub");

		expect(session).toBe(revived.session);
		const ref = registry.get("3-Sub");
		expect(ref?.status).toBe("idle");
		expect(ref?.session).toBe(revived.session);
		expect(ref?.sessionFile).toBe("/tmp/3-Sub.jsonl");
	});

	it("concurrent ensureLive calls during a slow revive coalesce into one reviver run", async () => {
		const gate = Promise.withResolvers<void>();
		const revived = makeSessionStub();
		let reviverRuns = 0;
		registry.register({
			id: "4-Sub",
			displayName: "task",
			kind: "sub",
			session: null,
			sessionFile: "/tmp/4-Sub.jsonl",
			status: "parked",
		});
		lifecycle.adopt("4-Sub", {
			idleTtlMs: 0,
			revive: async () => {
				reviverRuns++;
				await gate.promise;
				return revived.session;
			},
		});

		const first = lifecycle.ensureLive("4-Sub");
		const second = lifecycle.ensureLive("4-Sub");
		gate.resolve();
		const [a, b] = await Promise.all([first, second]);

		expect(reviverRuns).toBe(1);
		expect(a).toBe(revived.session);
		expect(b).toBe(revived.session);
	});

	it("ensureLive on an unknown id throws and points at history://", async () => {
		await expect(lifecycle.ensureLive("9-Ghost")).rejects.toThrow(/history:\/\/9-Ghost/);
	});

	it("ensureLive on a parked agent without a reviver throws as not revivable", async () => {
		registry.register({ id: "5-Sub", displayName: "task", kind: "sub", session: null, status: "parked" });
		lifecycle.adopt("5-Sub", { idleTtlMs: 0 });

		await expect(lifecycle.ensureLive("5-Sub")).rejects.toThrow(/cannot be revived.*no reviver registered/);
	});

	/** A restored ref's model metadata selects its own cold-revive idle deadline. */
	it("ensureLive cold-revives a parked ref via the persisted factory and rejoins the lifecycle", async () => {
		vi.useFakeTimers();
		const revived = makeSessionStub();
		// Restored from disk (hub scan / resume): parked with a sessionFile but NEVER adopted.
		registry.register({
			id: "6-Sub",
			displayName: "task",
			kind: "sub",
			session: null,
			sessionFile: "/tmp/6-Sub.jsonl",
			status: "parked",
			model: "anthropic/claude-sonnet-4-5",
		});
		let factoryCalls = 0;
		lifecycle.setPersistedAgentReviverFactory(
			async () => {
				factoryCalls++;
				return async () => revived.session;
			},
			ref => (ref.model?.startsWith("anthropic/") ? TTL * 2 : TTL),
		);

		const session = await lifecycle.ensureLive("6-Sub");

		expect(factoryCalls).toBe(1);
		expect(session).toBe(revived.session);
		expect(registry.get("6-Sub")?.status).toBe("idle");
		expect(registry.get("6-Sub")?.session).toBe(revived.session);

		// The per-ref resolver selected 2 × TTL from the persisted model metadata.
		vi.advanceTimersByTime(TTL);
		await flushAsync();
		expect(registry.get("6-Sub")?.status).toBe("idle");
		vi.advanceTimersByTime(TTL);
		await flushAsync();
		expect(registry.get("6-Sub")?.status).toBe("parked");
		expect(revived.disposeCalls()).toBe(1);
	});

	/**
	 * A ref revived from disk must rejoin the CLOSE stage, not just the park stage.
	 *
	 * It used to be cold-adopted with both prune budgets hardcoded to zero, so an agent
	 * restored from disk and woken once parked on its idle TTL and then stayed listed for
	 * the rest of the session whatever `agent.prune.*` said. Resume a session,
	 * message a few old agents, and the roster grew monotonically, which is the one thing
	 * the prune stage exists to prevent. Locks the budgets travelling through the same
	 * injected seam as the idle TTL.
	 */
	it("prunes a cold-revived ref on the injected prune budget instead of listing it forever", async () => {
		vi.useFakeTimers();
		const revived = makeSessionStub();
		registry.register({
			id: "Cold-Prunes",
			displayName: "task",
			kind: "sub",
			parentId: registerReportingParent(),
			session: null,
			sessionFile: "/tmp/Cold-Prunes.jsonl",
			status: "parked",
		});
		lifecycle.setPersistedAgentReviverFactory(async () => async () => revived.session, TTL, {
			afterMs: TTL * 3,
			waitingAfterMs: TTL * 3,
		});

		await lifecycle.ensureLive("Cold-Prunes");
		expect(registry.get("Cold-Prunes")?.status).toBe("idle");

		// Parks on the idle TTL, exactly as before.
		vi.advanceTimersByTime(TTL);
		await flushAsync();
		expect(registry.get("Cold-Prunes")?.status).toBe("parked");

		// And is then CLOSED on the injected budget. Before the fix it stayed parked here
		// forever, so this is the assertion that goes red on a hardcoded zero.
		vi.advanceTimersByTime(TTL * 3);
		await flushAsync();
		expect(registry.get("Cold-Prunes")).toBeUndefined();
		expect(lifecycle.has("Cold-Prunes")).toBe(false);
	});

	/**
	 * A cold-revived ref that stopped to wait on a peer gets the LONGER budget.
	 *
	 * The waiting budget exists because an agent that stopped to let a peer finish is the
	 * one you are most likely to message next. That reasoning does not stop applying just
	 * because the ref came from disk, so the waiting budget has to survive the cold-adopt
	 * path too rather than collapsing to the quiet one.
	 */
	it("spends the waiting budget on a cold-revived ref that is waiting on a peer", async () => {
		vi.useFakeTimers();
		const revived = makeSessionStub();
		registry.register({
			id: "Cold-Waits",
			displayName: "task",
			kind: "sub",
			parentId: registerReportingParent(),
			session: null,
			sessionFile: "/tmp/Cold-Waits.jsonl",
			status: "parked",
		});
		lifecycle.setPersistedAgentReviverFactory(async () => async () => revived.session, TTL, {
			afterMs: TTL * 2,
			waitingAfterMs: TTL * 6,
		});

		await lifecycle.ensureLive("Cold-Waits");
		registry.setWaitingOnPeer("Cold-Waits", true);
		vi.advanceTimersByTime(TTL);
		await flushAsync();
		expect(registry.get("Cold-Waits")?.status).toBe("parked");

		// The quiet budget has elapsed and it is STILL listed, because the waiting budget
		// is the one being spent.
		vi.advanceTimersByTime(TTL * 2);
		await flushAsync();
		expect(registry.get("Cold-Waits")?.status).toBe("parked");

		vi.advanceTimersByTime(TTL * 4);
		await flushAsync();
		expect(registry.get("Cold-Waits")).toBeUndefined();
	});

	/**
	 * The cold-adopt path normalizes budgets by the SAME rule as a hand-over: a waiting
	 * budget shorter than the quiet one is lifted to it, because an agent that stopped to
	 * let a peer finish has not run out of things to do. One builder serves both paths
	 * (`adoption`), so this sibling of the hand-over test is what turns red if a second
	 * copy of the rule ever reappears on this path and drifts.
	 */
	it("lifts a cold-revived ref's waiting budget to the quiet budget when it is shorter", async () => {
		vi.useFakeTimers();
		const revived = makeSessionStub();
		registry.register({
			id: "Cold-Lifted",
			displayName: "task",
			kind: "sub",
			parentId: registerReportingParent(),
			session: null,
			sessionFile: "/repo/Cold-Lifted.jsonl",
			status: "parked",
		});
		lifecycle.setPersistedAgentReviverFactory(async () => async () => revived.session, TTL, {
			afterMs: TTL * 4,
			waitingAfterMs: TTL,
		});

		await lifecycle.ensureLive("Cold-Lifted");
		registry.setWaitingOnPeer("Cold-Lifted", true);
		vi.advanceTimersByTime(TTL);
		await flushAsync();
		expect(registry.get("Cold-Lifted")?.status).toBe("parked");

		// The shorter waiting budget has elapsed; the agent is still listed because it
		// was lifted to the quiet budget.
		vi.advanceTimersByTime(TTL * 2);
		await flushAsync();
		expect(registry.get("Cold-Lifted")?.status).toBe("parked");

		vi.advanceTimersByTime(TTL * 2);
		await flushAsync();
		expect(registry.get("Cold-Lifted")).toBeUndefined();
	});

	/**
	 * A host that installs a factory WITHOUT budgets keeps the old never-prune behaviour.
	 *
	 * The control for the two cases above. ACP installs no factory at all and other
	 * embedders may install one without budgets, so the default must not silently acquire
	 * a prune stage nobody asked for. This also stops the two tests above from passing
	 * because pruning became unconditional.
	 */
	it("never prunes a cold-revived ref when the host injected no prune budget", async () => {
		vi.useFakeTimers();
		const revived = makeSessionStub();
		registry.register({
			id: "Cold-Stays",
			displayName: "task",
			kind: "sub",
			session: null,
			sessionFile: "/tmp/Cold-Stays.jsonl",
			status: "parked",
		});
		lifecycle.setPersistedAgentReviverFactory(async () => async () => revived.session, TTL);

		await lifecycle.ensureLive("Cold-Stays");
		vi.advanceTimersByTime(TTL);
		await flushAsync();
		expect(registry.get("Cold-Stays")?.status).toBe("parked");

		vi.advanceTimersByTime(TTL * 100);
		await flushAsync();
		expect(registry.get("Cold-Stays")?.status).toBe("parked");
	});

	it("a persisted factory that declines leaves the parked ref transcript-only", async () => {
		registry.register({
			id: "7-Sub",
			displayName: "task",
			kind: "sub",
			session: null,
			sessionFile: "/tmp/7-Sub.jsonl",
			status: "parked",
		});
		lifecycle.setPersistedAgentReviverFactory(async () => undefined, TTL);

		await expect(lifecycle.ensureLive("7-Sub")).rejects.toThrow(/cannot be revived.*no reviver registered/);
	});

	it("a failed cold revive is not sticky: the next ensureLive re-runs the factory", async () => {
		const revived = makeSessionStub();
		registry.register({
			id: "8-Sub",
			displayName: "task",
			kind: "sub",
			session: null,
			sessionFile: "/tmp/8-Sub.jsonl",
			status: "parked",
		});
		let factoryCalls = 0;
		lifecycle.setPersistedAgentReviverFactory(async () => {
			factoryCalls++;
			const failFirst = factoryCalls === 1;
			return async () => {
				if (failFirst) throw new Error("stale context");
				return revived.session;
			};
		}, TTL);

		await expect(lifecycle.ensureLive("8-Sub")).rejects.toThrow(/stale context/);
		expect(registry.get("8-Sub")?.status).toBe("parked");

		const session = await lifecycle.ensureLive("8-Sub");
		expect(factoryCalls).toBe(2);
		expect(session).toBe(revived.session);
		expect(registry.get("8-Sub")?.status).toBe("idle");
	});

	it("release disposes a live adopted agent, unregisters it, and leaves no pending park", async () => {
		vi.useFakeTimers();
		const stub = makeSessionStub();
		registerIdleSub("6-Sub", stub.session);
		lifecycle.adopt("6-Sub", { idleTtlMs: TTL });

		await lifecycle.release("6-Sub");

		expect(stub.disposeCalls()).toBe(1);
		expect(registry.get("6-Sub")).toBeUndefined();
		expect(lifecycle.has("6-Sub")).toBe(false);

		// The disarmed timer must not fire a late park (which would double-dispose).
		vi.advanceTimersByTime(TTL * 10);
		await flushAsync();
		expect(stub.disposeCalls()).toBe(1);
		expect(registry.get("6-Sub")).toBeUndefined();
	});

	it("adopt(Main) is a no-op: Main is never adopted or parked", async () => {
		vi.useFakeTimers();
		const stub = makeSessionStub();
		registry.register({
			id: MAIN_AGENT_ID,
			displayName: "main",
			kind: "main",
			session: stub.session,
			status: "idle",
		});
		lifecycle.adopt(MAIN_AGENT_ID, { idleTtlMs: TTL });

		expect(lifecycle.has(MAIN_AGENT_ID)).toBe(false);
		vi.advanceTimersByTime(TTL * 10);
		await flushAsync();
		expect(registry.get(MAIN_AGENT_ID)?.status).toBe("idle");
		expect(registry.get(MAIN_AGENT_ID)?.session).toBe(stub.session);
		expect(stub.disposeCalls()).toBe(0);
	});

	it("isParking is true exactly while park's dispose is in flight; parked only after it completes", async () => {
		const gate = Promise.withResolvers<void>();
		const stub = makeSessionStub(() => gate.promise);
		registerIdleSub("7-Sub", stub.session);
		lifecycle.adopt("7-Sub", { idleTtlMs: 0 });

		// park() first flushes, then enters dispose(), which we hold open.
		const parking = lifecycle.park("7-Sub");
		await flushAsync();

		expect(stub.disposeCalls()).toBe(1);
		expect(lifecycle.isParking(stub.session)).toBe(true);
		expect(lifecycle.isParking(makeSessionStub().session)).toBe(false);
		expect(registry.get("7-Sub")).toBeDefined();
		expect(registry.get("7-Sub")?.status).toBe("idle"); // not yet flipped

		gate.resolve();
		await parking;

		expect(lifecycle.isParking(stub.session)).toBe(false);
		expect(registry.get("7-Sub")?.status).toBe("parked");
		expect(registry.get("7-Sub")?.session).toBeNull();
	});

	it("idleTtlMs <= 0 adopts without a timer: the agent never parks", async () => {
		vi.useFakeTimers();
		const stub = makeSessionStub();
		registerIdleSub("8-Sub", stub.session);
		lifecycle.adopt("8-Sub", { idleTtlMs: 0 });

		vi.advanceTimersByTime(60_000);
		await flushAsync();
		const ref = registry.get("8-Sub");
		expect(ref?.status).toBe("idle");
		expect(ref?.session).toBe(stub.session);
		expect(stub.disposeCalls()).toBe(0);
		expect(lifecycle.has("8-Sub")).toBe(true);
	});

	/**
	 * BUG: the cold-adopt compensation in `#resolveAndRevive` covered only the
	 * `#revive` call. The `ref.status !== "parked"` re-check threw from OUTSIDE that
	 * try, so a ref whose status changed while `#persistedReviverFactory` was awaited
	 * left the reviver built from the STALE ref sitting in `#adopted` with no deadline
	 * armed. `#resolveAndRevive` prefers `#adopted.get(id)?.revive` over the factory,
	 * so that poisoned reviver is what every later wake would use, forever.
	 *
	 * If this regresses: the second ensureLive below reuses the stale reviver instead
	 * of rebuilding (factoryCalls stays 1) and `has()` reports an adoption that was
	 * never armed.
	 */
	it("drops the cold adoption when the ref's status changes during the reviver factory await", async () => {
		const gate = Promise.withResolvers<void>();
		const revived = makeSessionStub();
		registry.register({
			id: "Cold",
			displayName: "task",
			kind: "sub",
			session: null,
			sessionFile: "/tmp/Cold.jsonl",
			status: "parked",
		});
		let factoryCalls = 0;
		lifecycle.setPersistedAgentReviverFactory(async () => {
			factoryCalls++;
			if (factoryCalls === 1) await gate.promise;
			return async () => revived.session;
		}, TTL);

		const waking = lifecycle.ensureLive("Cold");
		await flushAsync();
		// A collab mirror update flips the ref out of `parked` while the factory is
		// still building a reviver from the ref as it was. A mirror copies the host's
		// status without the transition check, so `parked → running` is reachable here.
		registry.mirrorStatus("Cold", "running");
		gate.resolve();

		await expect(waking).rejects.toThrow(
			'Agent "Cold" is running and cannot be revived. Its transcript remains readable at history://Cold.',
		);
		expect(factoryCalls).toBe(1);
		expect(lifecycle.has("Cold")).toBe(false);

		// The stale reviver is gone, so the next wake rebuilds through the factory.
		registry.setStatus("Cold", "parked");
		const session = await lifecycle.ensureLive("Cold");
		expect(factoryCalls).toBe(2);
		expect(session).toBe(revived.session);
		expect(registry.get("Cold")?.status).toBe("idle");
	});

	/**
	 * BUG: `#revive` re-read the ref only to ask whether it had been RELEASED. A ref
	 * flipped to `aborted` mid-revive was resurrected: the abort's dispose ran against
	 * a parked ref and therefore against no session, then `#revive` attached the
	 * freshly rebuilt one and set `idle`. That session is a leaked process, MCP client
	 * and file-handle set for the rest of the run, and the terminal agent is back in
	 * the roster.
	 *
	 * If this regresses: the wake resolves instead of rejecting, `disposeCalls()` is 0
	 * and the ref reads `idle` with a live session.
	 */
	it("refuses the wake and disposes the rebuilt session when the ref is aborted mid-revive", async () => {
		const gate = Promise.withResolvers<void>();
		const revived = makeSessionStub();
		registry.register({
			id: "Killed",
			displayName: "task",
			kind: "sub",
			session: null,
			sessionFile: "/tmp/Killed.jsonl",
			status: "parked",
		});
		lifecycle.adopt("Killed", {
			idleTtlMs: 0,
			revive: async () => {
				await gate.promise;
				return revived.session;
			},
		});

		const waking = lifecycle.ensureLive("Killed");
		await flushAsync();
		registry.setStatus("Killed", "aborted");
		gate.resolve();

		await expect(waking).rejects.toThrow(
			'Agent "Killed" was terminated while it was being revived. Its transcript remains readable at history://Killed.',
		);
		expect(revived.disposeCalls()).toBe(1);
		expect(registry.get("Killed")?.status).toBe("aborted");
		expect(registry.get("Killed")?.session).toBeNull();
	});

	it("parks a replacement without letting the old close detach it", async () => {
		const oldDisposing = deferred();
		const oldGate = deferred();
		const newDisposing = deferred();
		const newGate = deferred();
		const oldStub = makeSessionStub(() => {
			oldDisposing.resolve();
			return oldGate.promise;
		});
		const newStub = makeSessionStub(() => {
			newDisposing.resolve();
			return newGate.promise;
		});
		registerIdleSub("Race", oldStub.session);
		lifecycle.adopt("Race", { idleTtlMs: 0 });
		const oldPark = lifecycle.park("Race");
		await oldDisposing.promise;

		registry.unregister("Race");
		const replacement = registerIdleSub("Race", newStub.session);
		lifecycle.adopt("Race", { idleTtlMs: 0 });
		const newPark = lifecycle.park("Race");
		const duplicatePark = lifecycle.park("Race");

		try {
			expect(newStub.disposeCalls()).toBe(0);
			oldGate.resolve();
			await oldPark;
			expect(replacement.session).toBe(newStub.session);
			expect(replacement.status).toBe("idle");
			await newDisposing.promise;
		} finally {
			oldGate.resolve();
			newGate.resolve();
			await Promise.all([oldPark, newPark, duplicatePark]);
		}

		expect(newStub.disposeCalls()).toBe(1);
		expect(replacement.session).toBeNull();
		expect(replacement.status).toBe("parked");
	});

	it("parks another due agent while a replacement waits for its previous close", async () => {
		vi.useFakeTimers();
		const oldDisposing = deferred();
		const oldGate = deferred();
		const oldStub = makeSessionStub(() => {
			oldDisposing.resolve();
			return oldGate.promise;
		});
		registerIdleSub("Race", oldStub.session);
		lifecycle.adopt("Race", { idleTtlMs: 0 });
		const oldPark = lifecycle.park("Race");
		await oldDisposing.promise;

		registry.unregister("Race");
		const newStub = makeSessionStub();
		const replacement = registerIdleSub("Race", newStub.session);
		lifecycle.adopt("Race", { idleTtlMs: TTL });
		const other = registerIdleSub("Other", makeSessionStub().session);
		lifecycle.adopt("Other", { idleTtlMs: TTL });

		try {
			vi.advanceTimersByTime(TTL);
			await flushAsync();
			expect(newStub.disposeCalls()).toBe(0);
			expect(other.status).toBe("parked");
			expect(other.session).toBeNull();
		} finally {
			oldGate.resolve();
			await oldPark;
			await flushAsync();
		}

		expect(newStub.disposeCalls()).toBe(1);
		expect(replacement.status).toBe("parked");
	});

	it("keeps a replacement live until its renewed idle deadline after the previous close", async () => {
		vi.useFakeTimers();
		const oldDisposing = deferred();
		const oldGate = deferred();
		const oldStub = makeSessionStub(() => {
			oldDisposing.resolve();
			return oldGate.promise;
		});
		registerIdleSub("Race", oldStub.session);
		lifecycle.adopt("Race", { idleTtlMs: 0 });
		const oldPark = lifecycle.park("Race");
		await oldDisposing.promise;

		registry.unregister("Race");
		const newStub = makeSessionStub();
		const replacement = registerIdleSub("Race", newStub.session);
		lifecycle.adopt("Race", { idleTtlMs: TTL });

		try {
			vi.advanceTimersByTime(TTL);
			await flushAsync();
			expect(newStub.disposeCalls()).toBe(0);
			const unpin = lifecycle.pin("Race");
			unpin();
			vi.advanceTimersByTime(TTL / 2);
		} finally {
			oldGate.resolve();
			await oldPark;
			await flushAsync();
		}

		vi.advanceTimersByTime(TTL / 2 - 1);
		await flushAsync();
		expect(newStub.disposeCalls()).toBe(0);
		expect(replacement.session).toBe(newStub.session);
		expect(replacement.status).toBe("idle");

		vi.advanceTimersByTime(1);
		await flushAsync();
		expect(newStub.disposeCalls()).toBe(1);
		expect(replacement.status).toBe("parked");
	});

	/**
	 * BUG: `park()` disarmed the deadline and rescheduled BEFORE checking whether the
	 * agent was parkable at all. Called on an already-parked agent it wiped the armed
	 * prune deadline and returned without re-arming, and `parked` is a stable state,
	 * so no later `status_changed` ever re-derived one: the agent stayed listed for
	 * the rest of the run and never pruned.
	 *
	 * If this regresses: the prune below never fires and the ref is still registered.
	 */
	it("park() on an already-parked agent leaves its prune deadline armed", async () => {
		vi.useFakeTimers();
		const stub = makeSessionStub();
		registerIdleSub("Twice", stub.session, "/tmp/Twice.jsonl", registerReportingParent());
		lifecycle.adopt("Twice", { idleTtlMs: TTL, pruneAfterMs: TTL * 5 });

		vi.advanceTimersByTime(TTL);
		await flushAsync();
		expect(registry.get("Twice")?.status).toBe("parked");

		// A second park on a ref that is already parked must be a pure no-op.
		await lifecycle.park("Twice");
		expect(stub.disposeCalls()).toBe(1);

		vi.advanceTimersByTime(TTL * 5);
		await flushAsync();
		expect(registry.get("Twice")).toBeUndefined();
		expect(lifecycle.has("Twice")).toBe(false);
	});

	/**
	 * BUG: `prune()` refused a reviving agent and then re-derived its deadline through
	 * `#refreshDeadline`. The ref is still `parked` during a revive, so the derivation
	 * produced `lastActivity + pruneAfterMs` — the very instant that had just fired —
	 * and `#scheduleNext` armed a `setTimeout` of 0. That timer re-entered `prune`,
	 * which refused and armed 0 again: a hot loop for the whole duration of the wake,
	 * starving the event loop the revive is waiting on. The operator sees veyyon peg a
	 * core and hang the moment they message a long-parked agent.
	 *
	 * If this regresses: `prune` is re-entered once per millisecond for the whole
	 * revive, and the failed-revive prune below never fires because nothing else
	 * re-examines a ref whose revive threw.
	 */
	it("prune() during an in-flight revive arms a future re-check instead of spinning", async () => {
		vi.useFakeTimers();
		registry.register({
			id: "Waking",
			displayName: "task",
			kind: "sub",
			parentId: registerReportingParent(),
			session: null,
			sessionFile: "/tmp/Waking.jsonl",
			status: "parked",
		});
		const gate = Promise.withResolvers<AgentSession>();
		lifecycle.adopt("Waking", { idleTtlMs: 0, pruneAfterMs: TTL, revive: () => gate.promise });
		const closeCalls = vi.spyOn(lifecycle, "prune");

		const waking = lifecycle.ensureLive("Waking");
		await flushAsync();

		// Drive the clock past the prune budget one millisecond at a time, draining the
		// scheduler's async expiry drain between steps, while the wake is still
		// rebuilding the session. The spin needs exactly this interleaving to show up.
		for (let elapsed = 0; elapsed < TTL * 5; elapsed++) {
			vi.advanceTimersByTime(1);
			await flushAsync();
		}

		// One refusal, not one per millisecond.
		expect(closeCalls).toHaveBeenCalledTimes(1);
		expect(registry.get("Waking")?.status).toBe("parked");

		// A revive that THROWS leaves the ref `parked` with no status change, so the
		// re-check armed by that refusal is the only thing that can ever prune it.
		gate.reject(new Error("stale context"));
		await expect(waking).rejects.toThrow("stale context");
		for (let elapsed = 0; elapsed < 1_000; elapsed += TTL) {
			vi.advanceTimersByTime(TTL);
			await flushAsync();
		}

		expect(registry.get("Waking")).toBeUndefined();
		expect(lifecycle.has("Waking")).toBe(false);
	});
	it("prunes parked terminal agents after the fixed five-minute retention TTL", async () => {
		vi.useFakeTimers();
		const parked = registry.register({
			id: "Expired",
			displayName: "task",
			kind: "sub",
			session: null,
			sessionFile: "/tmp/Expired.jsonl",
			status: "parked",
		});
		registry.recordTerminalOutcome("Expired", "completed");
		expect(parked.terminalOutcome).toBe("completed");
		lifecycle.adopt("Expired", { idleTtlMs: 0 });

		vi.advanceTimersByTime(5 * 60_000 - 1);
		await flushAsync();
		expect(registry.get("Expired")).toBe(parked);
		vi.advanceTimersByTime(1);
		await flushAsync();

		expect(registry.get("Expired")).toBeUndefined();
		expect(parked.terminalOutcome).toBe("completed");
		await expect(lifecycle.ensureLive("Expired")).rejects.toThrow(/history:\/\/Expired/);
	});

	it("marks an unfinished parked child stalled before cleaning up its missing-parent orphan", async () => {
		const temp = TempDir.createSync("parked-orphan-history-");
		const transcript = SessionManager.create(temp.path(), temp.path());
		try {
			transcript.appendCustomEntry("fixture", { agentId: "Orphan" });
			await transcript.flush();
			const sessionFile = transcript.getSessionFile();
			if (!sessionFile) throw new Error("Missing orphan transcript");
			await transcript.close();
			const child = registry.register({
				id: "Orphan",
				displayName: "child",
				kind: "sub",
				parentId: "Gone",
				session: null,
				sessionFile,
				status: "parked",
			});
			await lifecycle.cleanupParkedOrphans();

			expect(registry.get("Orphan")).toBeUndefined();
			expect(child.terminalOutcome).toBe("stalled");
			expect(child.terminalOutcomeReason).toMatch(/parent/i);
			const reopened = await SessionManager.open(sessionFile);
			try {
				expect(reopened.getEntries()).toContainEqual(
					expect.objectContaining({
						type: "custom_message",
						customType: "agent-terminal-outcome",
						display: true,
						content: 'Agent "Orphan" stalled: Parent session no longer exists.',
					}),
				);
			} finally {
				await reopened.close();
			}
		} finally {
			await transcript.close();
			temp.removeSync();
		}
	});
	it("prunes cold-restored scoped history without a stalled notice", async () => {
		const temp = TempDir.createSync("cold-restored-history-");
		registry.register({ id: "Parent", displayName: "parent", kind: "main", session: null });
		const transcript = SessionManager.create(temp.path(), temp.path());
		try {
			transcript.appendMessage({ role: "user", content: "cold history", timestamp: 1 });
			await transcript.flush();
			await transcript.ensureOnDisk();
			const sessionFile = transcript.getSessionFile();
			if (!sessionFile) throw new Error("Missing cold history transcript");
			await transcript.close();
			const originalTranscript = await readFile(sessionFile);
			const ref = registry.register({
				id: "ColdHistory",
				displayName: "child",
				kind: "sub",
				parentId: "Parent",
				session: null,
				sessionFile,
				status: "parked",
				coldRestoredFromDisk: true,
				scope: "session-a",
			});
			await lifecycle.prune(ref.id);

			expect(ref.terminalOutcome).toBeUndefined();
			expect(registry.get(ref.id)).toBeUndefined();
			const reopened = await SessionManager.open(sessionFile);
			try {
				expect(reopened.getEntries()).not.toContainEqual(
					expect.objectContaining({ customType: "agent-terminal-outcome" }),
				);
				expect(await readFile(sessionFile)).toEqual(originalTranscript);
			} finally {
				await reopened.close();
			}
		} finally {
			await transcript.close();
			temp.removeSync();
		}
	});

	it("does not drop a cold-restored parked ref during the orphan sweep when its parent is absent", async () => {
		const ref = registry.register({
			id: "ColdOrphan",
			displayName: "child",
			kind: "sub",
			parentId: "AbsentParent",
			session: null,
			sessionFile: "/tmp/ColdOrphan.jsonl",
			status: "parked",
			coldRestoredFromDisk: true,
			scope: "session-a",
		});
		await lifecycle.cleanupParkedOrphans();
		expect(registry.get(ref.id)).toBe(ref);
		expect(ref.terminalOutcome).toBeUndefined();
	});

	it("does not classify root sessions without a parent as missing-parent orphans", async () => {
		const root = registry.register({
			id: "main:root",
			displayName: "root",
			kind: "main",
			session: null,
			status: "parked",
		});
		await lifecycle.cleanupParkedOrphans();
		expect(registry.get(root.id)).toBe(root);
	});

	it("reports unfinished parked assignments as stalled before ordinary pruning", async () => {
		const parentSession = makeSessionStub();
		registry.register({
			id: "Parent",
			displayName: "parent",
			kind: "main",
			session: parentSession.session,
			sessionFile: "/tmp/Parent.jsonl",
		});
		const parked = registry.register({
			id: "Unfinished",
			displayName: "task",
			kind: "sub",
			parentId: "Parent",
			session: null,
			sessionFile: "/tmp/Unfinished.jsonl",
			status: "parked",
		});
		await lifecycle.prune("Unfinished");

		expect(parentSession.customMessages()).toContain(
			'Agent "Unfinished" stalled: Assignment was pruned before reporting a terminal outcome.',
		);
		expect(parentSession.flushCalls()).toBe(1);
		expect(parked.terminalOutcome).toBe("stalled");
		expect(parked.terminalOutcomeReason).toMatch(/pruned|pruning/i);
		expect(registry.get("Unfinished")).toBeUndefined();
	});

	it("reconciles a pruned child against its durable accepted result before reporting it stalled", async () => {
		const temp = TempDir.createSync("pruned-accepted-result-");
		const transcript = SessionManager.create(temp.path(), temp.path());
		try {
			transcript.appendMessage({ role: "user", content: "do the work", timestamp: 1 });
			transcript.appendMessage({
				role: "toolResult",
				toolCallId: "yield-1",
				toolName: "yield",
				content: [{ type: "text", text: "Result submitted." }],
				details: { status: "success", data: { ok: true } },
				isError: false,
				timestamp: 2,
			});
			await transcript.ensureOnDisk();
			await transcript.flush();
			const sessionFile = transcript.getSessionFile();
			if (!sessionFile) throw new Error("Missing child transcript");
			await transcript.close();

			const parentSession = makeSessionStub();
			registry.register({
				id: "AcceptedParent",
				displayName: "parent",
				kind: "main",
				session: parentSession.session,
				sessionFile: "/tmp/AcceptedParent.jsonl",
			});
			const child = registry.register({
				id: "AcceptedChild",
				displayName: "task",
				kind: "sub",
				parentId: "AcceptedParent",
				session: null,
				sessionFile,
				status: "parked",
			});
			await lifecycle.prune("AcceptedChild");

			expect(parentSession.customMessages()).toEqual([]);
			expect(child.terminalOutcome).toBe("completed");
			expect(registry.get("AcceptedChild")).toBeUndefined();

			// A peer wake is new work, even if it did not write a parent continuation phase.
			const resumed = await SessionManager.open(sessionFile, undefined, undefined, { suppressBreadcrumb: true });
			try {
				resumed.appendCustomMessageEntry("irc:incoming", "New peer work", false, { relation: "peer" }, "agent");
				await resumed.flush();
			} finally {
				await resumed.close();
			}
			const peerWake = registry.register({
				id: "AcceptedChild",
				displayName: "task",
				kind: "sub",
				parentId: "AcceptedParent",
				session: null,
				sessionFile,
				status: "parked",
			});
			await lifecycle.prune("AcceptedChild");
			expect(peerWake.terminalOutcome).toBe("stalled");
		} finally {
			await transcript.close();
			temp.removeSync();
		}
	});

	it("clears the prior terminal outcome only when a new assignment starts", () => {
		const ref = registry.register({
			id: "Reused",
			displayName: "task",
			kind: "sub",
			session: null,
			status: "parked",
		});
		registry.recordTerminalOutcome("Reused", "completed", "first run");
		registry.recordTerminalOutcome("Reused", "failed", "late report");
		expect(ref.terminalOutcome).toBe("completed");
		expect(ref.terminalOutcomeReason).toBe("first run");

		registry.setStatus("Reused", "idle");
		expect(ref.terminalOutcome).toBe("completed");
		registry.setStatus("Reused", "running");
		expect(ref.terminalOutcome).toBeUndefined();
		expect(ref.terminalOutcomeReason).toBeUndefined();
	});

	it("rechecks restored parked refs for missing parents after allowing registration to settle", async () => {
		vi.useFakeTimers();
		AgentLifecycleManager.resetGlobalForTests();
		lifecycle = new AgentLifecycleManager(registry);
		const transcript = makeSessionStub();
		vi.spyOn(SessionManager, "open").mockResolvedValue(
			transcript.session.sessionManager as unknown as SessionManager,
		);

		const orphan = registry.register({
			id: "RestoredOrphan",
			displayName: "task",
			kind: "sub",
			parentId: "AbsentParent",
			session: null,
			sessionFile: "/tmp/RestoredOrphan.jsonl",
			status: "parked",
		});
		expect(registry.get(orphan.id)).toBe(orphan);

		vi.advanceTimersByTime(30_000);
		await flushAsync();

		expect(transcript.customMessages()).toContain('Agent "RestoredOrphan" stalled: Parent session no longer exists.');
		expect(transcript.flushCalls()).toBe(1);
		expect(registry.get(orphan.id)).toBeUndefined();
		expect(orphan.terminalOutcome).toBe("stalled");
	});

	it("does not release a parked ref revived while its stalled notification flushes", async () => {
		const flushGate = deferred();
		const flushStarted = deferred();
		const parentSession = makeSessionStub(undefined, async () => {
			flushStarted.resolve();
			await flushGate.promise;
		});
		registry.register({
			id: "RaceParent",
			displayName: "parent",
			kind: "main",
			session: parentSession.session,
			sessionFile: "/tmp/RaceParent.jsonl",
		});
		const ref = registry.register({
			id: "RaceChild",
			displayName: "task",
			kind: "sub",
			parentId: "RaceParent",
			session: null,
			sessionFile: "/tmp/RaceChild.jsonl",
			status: "parked",
		});

		const pruning = lifecycle.prune(ref.id);
		await flushStarted.promise;
		registry.setStatus(ref.id, "idle");
		registry.setStatus(ref.id, "running");
		flushGate.resolve();
		await pruning;

		expect(registry.get(ref.id)).toBe(ref);
		expect(ref.status).toBe("running");
		expect(ref.terminalOutcome).toBeUndefined();
	});

	it("keeps an unfinished parked ref registered when its stalled notification cannot be persisted", async () => {
		const parentSession = makeSessionStub(undefined, async () => {
			throw new Error("disk unavailable");
		});
		registry.register({
			id: "ParentWithFailedFlush",
			displayName: "parent",
			kind: "main",
			session: parentSession.session,
			sessionFile: "/tmp/ParentWithFailedFlush.jsonl",
		});
		const parked = registry.register({
			id: "Unreported",
			displayName: "task",
			kind: "sub",
			parentId: "ParentWithFailedFlush",
			session: null,
			sessionFile: "/tmp/Unreported.jsonl",
			status: "parked",
		});
		await lifecycle.prune(parked.id);

		expect(registry.get(parked.id)).toBe(parked);
		expect(parked.terminalOutcome).toBeUndefined();
	});
	it("coalesces concurrent cleanupParkedOrphans passes so each orphan is opened and stalled once", async () => {
		const gate = deferred();
		let openInFlight = 0;
		let maxOpenInFlight = 0;
		const opensByPath = new Map<string, number>();
		const openedManagers: SessionStub[] = [];
		vi.spyOn(SessionManager, "open").mockImplementation(async filePath => {
			openInFlight++;
			maxOpenInFlight = Math.max(maxOpenInFlight, openInFlight);
			opensByPath.set(filePath, (opensByPath.get(filePath) ?? 0) + 1);
			await gate.promise;
			openInFlight--;
			const stub = makeSessionStub();
			openedManagers.push(stub);
			return stub.session.sessionManager as unknown as SessionManager;
		});

		for (let i = 0; i < 4; i++) {
			registry.register({
				id: `Orphan${i}`,
				displayName: `Orphan${i}`,
				kind: "sub",
				parentId: "GoneParent",
				session: null,
				sessionFile: `/tmp/Orphan${i}.jsonl`,
				status: "parked",
			});
		}

		const first = lifecycle.cleanupParkedOrphans();
		const second = lifecycle.cleanupParkedOrphans();
		// Removing another unrelated ref emits a registry "removed" event mid-sweep.
		registry.register({
			id: "Other",
			displayName: "Other",
			kind: "sub",
			session: null,
			status: "parked",
		});
		registry.unregister("Other");
		await drainMicrotasks(5);

		gate.resolve();
		await Promise.all([first, second]);

		expect(maxOpenInFlight).toBe(1);
		for (let i = 0; i < 4; i++) {
			expect(opensByPath.get(`/tmp/Orphan${i}.jsonl`)).toBe(1);
			expect(registry.get(`Orphan${i}`)).toBeUndefined();
		}
		expect(openedManagers).toHaveLength(4);
		for (const stub of openedManagers) {
			expect(stub.customMessages()).toHaveLength(1);
			expect(stub.flushCalls()).toBe(1);
		}
	});

	it("does not double-report stalled when prune() and cleanupParkedOrphans() target the same ref", async () => {
		const gate = deferred();
		const openStarted = deferred();
		let openCount = 0;
		const stub = makeSessionStub();
		vi.spyOn(SessionManager, "open").mockImplementation(async () => {
			openCount++;
			openStarted.resolve();
			await gate.promise;
			return stub.session.sessionManager as unknown as SessionManager;
		});

		const child = registry.register({
			id: "SharedOrphan",
			displayName: "SharedOrphan",
			kind: "sub",
			parentId: "MissingParent",
			session: null,
			sessionFile: "/tmp/SharedOrphan.jsonl",
			status: "parked",
		});

		const sweep = lifecycle.cleanupParkedOrphans();
		await openStarted.promise;
		const pruneRun = lifecycle.prune(child.id);
		gate.resolve();
		await Promise.all([sweep, pruneRun]);

		expect(openCount).toBe(1);
		expect(stub.customMessages()).toHaveLength(1);
		expect(registry.get(child.id)).toBeUndefined();
	});

	it("stops an in-flight orphan sweep when lifecycle.dispose() runs without post-dispose append", async () => {
		const gate = deferred();
		const firstOpen = deferred();
		let openCount = 0;
		const openedStubs: SessionStub[] = [];
		vi.spyOn(SessionManager, "open").mockImplementation(async () => {
			openCount++;
			firstOpen.resolve();
			await gate.promise;
			const stub = makeSessionStub();
			openedStubs.push(stub);
			return stub.session.sessionManager as unknown as SessionManager;
		});

		for (let i = 0; i < 3; i++) {
			registry.register({
				id: `DisposeOrphan${i}`,
				displayName: `DisposeOrphan${i}`,
				kind: "sub",
				parentId: "MissingParent",
				session: null,
				sessionFile: `/tmp/DisposeOrphan${i}.jsonl`,
				status: "parked",
			});
		}

		const sweep = lifecycle.cleanupParkedOrphans();
		await firstOpen.promise;
		const disposing = lifecycle.dispose();
		gate.resolve();
		await Promise.all([sweep, disposing]);

		expect(openCount).toBe(1);
		expect(openedStubs).toHaveLength(1);
		expect(openedStubs[0]!.customMessages()).toHaveLength(0);
		expect(openedStubs[0]!.flushCalls()).toBe(0);
	});

	it("coalesces synchronous re-entrant sweeps when parked orphans already have terminalOutcome", async () => {
		const parentStub = makeSessionStub();
		registry.register({
			id: "LiveParent",
			displayName: "LiveParent",
			kind: "main",
			session: parentStub.session as unknown as AgentSession,
			status: "running",
		});
		for (let i = 0; i < 5; i++) {
			const child = registry.register({
				id: `TerminalChild${i}`,
				displayName: `TerminalChild${i}`,
				kind: "sub",
				parentId: "LiveParent",
				session: null,
				status: "parked",
			});
			registry.recordTerminalOutcome(child.id, "completed", "done");
		}

		const sweepSpy = vi.spyOn(lifecycle, "cleanupParkedOrphans");
		const openSpy = vi.spyOn(SessionManager, "open");
		const unregisterSpy = vi.spyOn(registry, "unregister");
		registry.unregister("LiveParent");
		await drainMicrotasks(50);

		expect(openSpy.mock.calls).toHaveLength(0);
		for (let i = 0; i < 5; i++) {
			expect(registry.get(`TerminalChild${i}`)).toBeUndefined();
			expect(unregisterSpy.mock.calls.filter(args => args[0] === `TerminalChild${i}`)).toHaveLength(1);
		}
		expect(sweepSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
	});

	it("consumes a removed event that arrives at the sweep completion boundary", async () => {
		const gate = deferred();
		const openStarted = deferred();
		let openCount = 0;
		vi.spyOn(SessionManager, "open").mockImplementation(async () => {
			openCount++;
			if (openCount === 1) {
				openStarted.resolve();
				await gate.promise;
			}
			return makeSessionStub().session.sessionManager as unknown as SessionManager;
		});

		registry.register({
			id: "FirstOrphan",
			displayName: "FirstOrphan",
			kind: "sub",
			parentId: "MissingParent",
			session: null,
			sessionFile: "/tmp/FirstOrphan.jsonl",
			status: "parked",
		});

		const sweep = lifecycle.cleanupParkedOrphans();
		await openStarted.promise;
		gate.resolve();
		// Register a second orphan and trigger a removed event right as the first sweep completes
		registry.register({
			id: "BoundaryOrphan",
			displayName: "BoundaryOrphan",
			kind: "sub",
			parentId: "MissingParent",
			session: null,
			sessionFile: "/tmp/BoundaryOrphan.jsonl",
			status: "parked",
		});
		registry.register({
			id: "BoundaryTrigger",
			displayName: "BoundaryTrigger",
			kind: "sub",
			session: null,
			status: "parked",
		});
		registry.unregister("BoundaryTrigger");

		await sweep;
		await drainMicrotasks(50);

		expect(registry.get("FirstOrphan")).toBeUndefined();
		expect(registry.get("BoundaryOrphan")).toBeUndefined();
		expect(openCount).toBe(2);
	});
});
