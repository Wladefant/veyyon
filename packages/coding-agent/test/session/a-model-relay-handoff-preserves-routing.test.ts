/**
 * WHY: a handoff that drops one streak or silently accepts another ladder can retry a parked model.
 * Compare future decisions after crossing JSON and reject inconsistent state atomically. Transport,
 * clock synchronization and the storage of the JSON document are the caller's responsibility.
 */
import { describe, expect, it } from "bun:test";
import { ModelRelayBrain, type RelayPolicy } from "@veyyon/coding-agent/session/model-relay";
import { balanced, fast, policy, startRelay } from "../helpers/model-relay";

describe("relay handoff", () => {
	it("retains quota deadlines, telemetry and partially earned recovery credit across JSON", () => {
		const { brain, clock } = startRelay();
		brain.recordOutcome({ lane: "fast", kind: "quota_exhausted", retryAfterMs: 2000, quotaRemainingPercent: 0 });
		brain.selectLane();
		clock.now = 200;
		brain.recordOutcome({ lane: "balanced", kind: "success", costMicros: 123, latencyMs: 20 });
		const wire = JSON.stringify(brain.exportRelayState());
		const peer = new ModelRelayBrain(policy, () => clock.now);
		peer.importRelayState(JSON.parse(wire));
		expect(JSON.stringify(peer.exportRelayState())).toBe(wire);
		expect(peer.exportRelayState()).toMatchObject({
			version: 1,
			activeLane: "balanced",
			recoveryStreak: 1,
			updatedAtMs: 200,
		});
		expect(peer.exportRelayState().ledger[1]).toMatchObject({
			lane: "balanced",
			counts: { success: 1 },
			last: { atMs: 200, costMicros: 123, latencyMs: 20 },
		});
		clock.now = 2099;
		for (const relay of [brain, peer]) {
			relay.recordOutcome({ lane: "balanced", kind: "success" });
			expect(relay.selectLane().model).toEqual(balanced);
		}
		clock.now = 2100;
		const decision = peer.selectLane();
		expect(decision).toEqual(brain.selectLane());
		expect(decision).toMatchObject({ reasonCode: "recovered", model: fast });
		expect(peer.exportRelayState()).toEqual(brain.exportRelayState());
	});

	it("keeps a failure in flight and never shares mutable state with the sender or a decision", () => {
		const { brain, clock } = startRelay();
		brain.recordOutcome({ lane: "fast", kind: "verification_failed" });
		const snapshot = brain.exportRelayState();
		const peer = new ModelRelayBrain(policy, () => clock.now);
		peer.importRelayState(snapshot);
		snapshot.ledger[0].counts.verification_failed = 0;
		expect(brain.exportRelayState().ledger[0].counts.verification_failed).toBe(1);
		peer.recordOutcome({ lane: "fast", kind: "provider_error" });
		expect(peer.selectLane().toLane).toBe("balanced");
		expect(brain.selectLane().toLane).toBe("fast");
	});

	it("rejects stale versions, mismatched policies, malformed rows and impossible counters before replacing state", () => {
		const { brain } = startRelay();
		brain.recordOutcome({ lane: "fast", kind: "provider_error" });
		const good = brain.exportRelayState();
		const [first, second, third] = good.ledger;
		const withFirst = (patch: object) => ({ ...good, ledger: [{ ...first, ...patch }, second, third] });
		const invalid: unknown[] = [
			null,
			"{}",
			{ ...good, version: 2 },
			{ ...good, unknown: true },
			{ ...good, policy: { ...policy, recoverySuccesses: 3 } },
			{ ...good, activeLane: "missing" },
			{ ...good, updatedAtMs: 101 },
			{ ...good, recoveryStreak: 1 },
			{ ...good, ledger: [first, second] },
			{ ...good, ledger: [first, first, third] },
			{ ...good, ledger: [second, first, third] },
			withFirst({ extra: 0 }),
			withFirst({ streak: 2 }),
			withFirst({ last: null }),
			withFirst({ last: { ...first.last, kind: "other" } }),
			withFirst({ last: { ...first.last, atMs: 101 } }),
			withFirst({ last: { ...first.last, costMicros: -1 } }),
			withFirst({ counts: { ...first.counts, provider_error: 0 } }),
			withFirst({ counts: { ...first.counts, success: 0.1 } }),
			withFirst({ counts: { ...first.counts, stalled: Number.MAX_SAFE_INTEGER + 1 } }),
			withFirst({ counts: { provider_error: 1 } }),
		];
		for (const value of invalid) {
			expect(() => brain.importRelayState(value)).toThrow();
			expect(brain.exportRelayState()).toEqual(good);
		}
	});

	it("keeps lane and decision models separate from policy and each other after import", () => {
		const { brain } = startRelay();
		const before = brain.exportRelayState();
		brain.importRelayState(before);
		const lanes = brain.lanes;
		const decision = brain.selectLane();
		expect(lanes).not.toBe(brain.lanes);
		expect(lanes[0]).not.toBe(brain.lanes[0]);
		expect(lanes[0].model).not.toBe(brain.lanes[0].model);
		expect(decision.model).not.toBe(decision.candidateRanking[0].model);
		Reflect.set(lanes[0], "cooldownMs", 1);
		Reflect.set(lanes[0].model, "id", "changed");
		Reflect.set(decision.candidateRanking[1].model, "provider", "changed");
		if (!decision.model) throw new Error("Expected a selection");
		Reflect.set(decision.model, "id", "changed");
		expect(decision.candidateRanking[0].model).toEqual(fast);
		expect(brain.exportRelayState()).toEqual(before);
		expect(brain.selectLane().model).toEqual(fast);
	});

	it("rejects rewritten observations and premature attempts even with a newer snapshot clock", () => {
		const { brain, clock } = startRelay();
		brain.recordOutcome({ lane: "fast", kind: "rate_limited", retryAfterMs: 2000 });
		const before = brain.exportRelayState();
		clock.now = 2100;
		const [first, ...rest] = before.ledger;
		for (const patch of [
			{ last: { ...first.last, retryAfterMs: null } },
			{ last: { ...first.last, retryAfterMs: 1 } },
			{ last: { ...first.last, atMs: 101 } },
			{ counts: { ...first.counts, success: 1 }, last: { ...first.last, atMs: 2100 } },
			{ counts: { ...first.counts, rate_limited: 2 }, last: { ...first.last, atMs: 2099 } },
		]) {
			expect(() =>
				brain.importRelayState({ ...before, updatedAtMs: 2100, ledger: [{ ...first, ...patch }, ...rest] }),
			).toThrow();
			expect(brain.exportRelayState()).toEqual(before);
		}
	});

	it("accepts repeated snapshots, selection changes, same-tick progress and recovery at expiry", () => {
		const { brain, clock } = startRelay();
		const peer = new ModelRelayBrain(policy, () => clock.now);
		const sync = () => {
			const snapshot = brain.exportRelayState();
			peer.importRelayState(snapshot);
			peer.importRelayState(snapshot);
			expect(peer.exportRelayState()).toEqual(snapshot);
		};
		brain.recordOutcome({ lane: "fast", kind: "provider_error" });
		sync();
		brain.recordOutcome({ lane: "fast", kind: "verification_failed" });
		sync();
		brain.selectLane();
		sync();
		clock.now = 1100;
		brain.recordOutcome({ lane: "fast", kind: "success" });
		sync();
	});

	it("rejects an older observation even when both snapshots have the same timestamp", () => {
		const { brain } = startRelay();
		const before = brain.exportRelayState();
		brain.recordOutcome({ lane: "fast", kind: "quota_exhausted" });
		expect(() => brain.importRelayState(before)).toThrow();
		expect(brain.selectLane().model).toEqual(balanced);
	});

	it("does not roll back live observations or accept a deadline outside exact JSON integers", () => {
		const { brain, clock } = startRelay();
		const old = brain.exportRelayState();
		clock.now = 101;
		brain.recordOutcome({ lane: "fast", kind: "quota_exhausted" });
		const parked = brain.exportRelayState();
		expect(() => brain.importRelayState(old)).toThrow();
		expect(() => brain.recordOutcome({ lane: "fast", kind: "success" })).toThrow();
		expect(() =>
			brain.recordOutcome({ lane: "balanced", kind: "rate_limited", retryAfterMs: Number.MAX_SAFE_INTEGER }),
		).toThrow();
		clock.now = 99;
		expect(() => brain.selectLane()).toThrow();
		expect(brain.exportRelayState()).toEqual(parked);
	});
});

describe("relay input validation", () => {
	it("rejects empty or ambiguous ladders, invalid thresholds and unsupported metadata", () => {
		const [first, second] = policy.lanes;
		const invalid: RelayPolicy[] = [
			{ ...policy, lanes: [] },
			{ ...policy, lanes: [first, { ...second, id: first.id }] },
			{ ...policy, lanes: [first, { ...second, model: fast }] },
			{ ...policy, recoverySuccesses: 0 },
			...[
				{ id: " " },
				{ model: { ...fast, provider: "" } },
				{ model: { ...fast, id: " " } },
				{ failureThreshold: 0 },
				{ stallThreshold: 0.5 },
				{ rateLimitThreshold: -1 },
				{ cooldownMs: 0 },
				{ maxLatencyMs: Number.NaN },
				{ quotaFloorPercent: 101 },
				{ maxCostMicros: Number.POSITIVE_INFINITY },
				{ unrecognized: 1 },
			].map(patch => ({ ...policy, lanes: [{ ...first, ...patch }] })),
		];
		for (const value of invalid) expect(() => new ModelRelayBrain(value, () => 0)).toThrow();
	});

	it("isolates constructor input and rejects invalid outcomes and clock readings without partial writes", () => {
		const input = structuredClone(policy);
		const clock = { now: 0 };
		const brain = new ModelRelayBrain(input, () => clock.now);
		input.lanes[0].model.id = "changed";
		expect(brain.selectLane().model).toEqual(fast);
		const before = brain.exportRelayState();
		expect(() => brain.recordOutcome({ lane: "other", kind: "stalled" })).toThrow();
		expect(() => brain.recordOutcome({ lane: "fast", kind: "rate_limited", retryAfterMs: -1 })).toThrow();
		expect(() => brain.recordOutcome({ lane: "fast", kind: "success", quotaRemainingPercent: 101 })).toThrow();
		expect(() => brain.recordOutcome({ lane: "fast", kind: "success", latencyMs: Number.NaN })).toThrow();
		for (const value of [0.5, -1, Number.POSITIVE_INFINITY]) {
			clock.now = value;
			expect(() => brain.selectLane()).toThrow();
		}
		expect(brain.exportRelayState()).toEqual(before);
	});
});
