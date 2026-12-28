/**
 * WHY: an unhealthy primary must neither monopolize retries nor reclaim work on a clock tick.
 * Drive the ranked decisions through failures, recovery and family changes. Live availability and
 * provider retry classification belong to the host and are outside this state machine.
 */
import { describe, expect, it } from "bun:test";
import { ModelRelayBrain, type RelayOutcome } from "@veyyon/coding-agent/session/model-relay";
import { balanced, deep, fast, policy, startRelay } from "../helpers/model-relay";

describe("relay lane selection", () => {
	it("ranks by policy even when the host enumerates models in reverse", () => {
		const brain = new ModelRelayBrain(policy, () => 0);
		const selection = brain.selectLane({ availableModels: [deep, balanced, fast] });
		expect(selection).toEqual({
			status: "selected",
			fromLane: null,
			toLane: "fast",
			model: fast,
			reasonCode: "initial",
			candidateRanking: [
				{ lane: "fast", model: fast, reasonCode: "eligible" },
				{ lane: "balanced", model: balanced, reasonCode: "eligible" },
				{ lane: "deep", model: deep, reasonCode: "eligible" },
			],
		});
		expect(brain.selectLane()).toMatchObject({ fromLane: "fast", toLane: "fast", reasonCode: "retained" });
	});

	it("parks exhausted quota immediately and respects a longer provider deadline", () => {
		const { brain, clock } = startRelay();
		brain.recordOutcome({ lane: "fast", kind: "quota_exhausted", retryAfterMs: 2000 });
		expect(brain.selectLane()).toMatchObject({
			fromLane: "fast",
			toLane: "balanced",
			model: balanced,
			reasonCode: "quota_exhausted",
			cooldownUntilMs: 2100,
		});
		brain.recordOutcome({ lane: "balanced", kind: "success" });
		brain.recordOutcome({ lane: "balanced", kind: "success" });
		clock.now = 2099;
		expect(brain.selectLane().toLane).toBe("balanced");
		clock.now = 2100;
		expect(brain.selectLane()).toMatchObject({ fromLane: "balanced", toLane: "fast", reasonCode: "recovered" });
	});

	it("shares the failure streak across verification and provider errors and resets on success", () => {
		const { brain } = startRelay();
		brain.recordOutcome({ lane: "fast", kind: "provider_error" });
		brain.recordOutcome({ lane: "fast", kind: "success" });
		brain.recordOutcome({ lane: "fast", kind: "verification_failed" });
		expect(brain.selectLane().toLane).toBe("fast");
		brain.recordOutcome({ lane: "fast", kind: "provider_error" });
		expect(brain.selectLane()).toMatchObject({ reasonCode: "provider_error", toLane: "balanced" });
		brain.recordOutcome({ lane: "balanced", kind: "verification_failed" });
		brain.recordOutcome({ lane: "balanced", kind: "verification_failed" });
		expect(brain.selectLane()).toMatchObject({ reasonCode: "verification_failed", toLane: "deep" });
	});

	it("keeps rate limits and stalls separate and starts a fresh streak after cooldown", () => {
		const { brain, clock } = startRelay();
		brain.recordOutcome({ lane: "fast", kind: "rate_limited" });
		brain.recordOutcome({ lane: "fast", kind: "stalled" });
		expect(brain.selectLane().toLane).toBe("fast");
		brain.recordOutcome({ lane: "fast", kind: "stalled" });
		expect(brain.selectLane()).toMatchObject({ toLane: "balanced", reasonCode: "stalled" });
		brain.recordOutcome({ lane: "balanced", kind: "rate_limited" });
		expect(brain.selectLane().toLane).toBe("balanced");
		brain.recordOutcome({ lane: "balanced", kind: "rate_limited" });
		expect(brain.selectLane()).toMatchObject({ toLane: "deep", reasonCode: "rate_limited" });
		clock.now = 1100;
		brain.recordOutcome({ lane: "fast", kind: "stalled" });
		expect(brain.selectLane({ availableModels: [fast] }).toLane).toBe("fast");
	});

	it("does not grant recovery credit for polls, failed attempts or work on another lane", () => {
		const { brain, clock } = startRelay();
		brain.recordOutcome({ lane: "fast", kind: "quota_exhausted" });
		brain.selectLane();
		brain.recordOutcome({ lane: "balanced", kind: "success" });
		brain.recordOutcome({ lane: "balanced", kind: "verification_failed" });
		brain.recordOutcome({ lane: "deep", kind: "success" });
		brain.recordOutcome({ lane: "balanced", kind: "success" });
		clock.now = 1100;
		for (let i = 0; i < 3; i++) {
			const held = brain.selectLane();
			expect(held.toLane).toBe("balanced");
			expect(held.candidateRanking).toContainEqual({ lane: "fast", model: fast, reasonCode: "hysteresis" });
		}
		brain.recordOutcome({ lane: "balanced", kind: "success" });
		expect(brain.selectLane().toLane).toBe("fast");
		brain.recordOutcome({ lane: "fast", kind: "quota_exhausted" });
		expect(brain.selectLane().toLane).toBe("balanced");
		clock.now = 2100;
		expect(brain.selectLane().toLane).toBe("balanced");
	});

	it("prefers the next rung on failure but sheds work to a cheaper recovered lane on overspend", () => {
		for (const kind of ["quota_exhausted", "success"] as const) {
			const { brain, clock } = startRelay();
			brain.recordOutcome({ lane: "fast", kind: "quota_exhausted" });
			brain.selectLane();
			clock.now = 1100;
			brain.recordOutcome({ lane: "balanced", kind, costMicros: 201 });
			expect(brain.selectLane().toLane).toBe(kind === "success" ? "fast" : "deep");
		}
	});

	it("enforces inclusive quota floors and strictly exceeded per-call budgets", () => {
		const cases: [RelayOutcome, string][] = [
			[{ lane: "fast", kind: "success", costMicros: 101 }, "cost_limit"],
			[{ lane: "fast", kind: "success", latencyMs: 501 }, "latency_limit"],
			[{ lane: "fast", kind: "success", quotaRemainingPercent: 5 }, "quota_floor"],
			[{ lane: "fast", kind: "rate_limited", retryAfterMs: 10 }, "rate_limited"],
		];
		for (const [outcome, reasonCode] of cases) {
			const { brain } = startRelay();
			brain.recordOutcome({
				lane: "fast",
				kind: "success",
				costMicros: 100,
				latencyMs: 500,
				quotaRemainingPercent: 6,
			});
			expect(brain.selectLane().toLane).toBe("fast");
			brain.recordOutcome(outcome);
			expect(brain.selectLane()).toMatchObject({ toLane: "balanced", reasonCode, cooldownUntilMs: 1100 });
		}
	});

	it("returns no model when all lanes are parked and resumes at the first eligible deadline", () => {
		const { brain, clock } = startRelay();
		for (const lane of ["fast", "balanced", "deep"]) {
			brain.recordOutcome({ lane, kind: lane === "deep" ? "stalled" : "quota_exhausted" });
		}
		const exhausted = brain.selectLane();
		expect(exhausted).toMatchObject({
			status: "exhausted",
			fromLane: "fast",
			toLane: null,
			model: null,
			reasonCode: "exhausted",
			cooldownUntilMs: 400,
		});
		expect(exhausted.candidateRanking.map(row => row.reasonCode)).toEqual([
			"quota_exhausted",
			"quota_exhausted",
			"stalled",
		]);
		expect(brain.selectLane({ availableModels: [fast, deep] }).cooldownUntilMs).toBe(1100);
		clock.now = 399;
		expect(brain.selectLane().status).toBe("exhausted");
		clock.now = 400;
		expect(brain.selectLane()).toMatchObject({ fromLane: "fast", toLane: "balanced", model: balanced });
	});
});

describe("opposing-family relay", () => {
	it("skips a mirror of the source family and leaves the work lane alone for reviews", () => {
		const { brain } = startRelay();
		const review = brain.selectLane({ purpose: "review", source: fast });
		expect(review).toMatchObject({ toLane: "deep", model: deep, reasonCode: "opposing_family_review" });
		expect(review.candidateRanking.map(row => row.reasonCode)).toEqual(["eligible", "same_family", "same_family"]);
		expect(brain.selectLane().fromLane).toBe("fast");
	});

	it("makes a stuck handoff sticky without alternating families on repeated requests", () => {
		const { brain } = startRelay();
		const request = { purpose: "stuck", source: fast } as const;
		expect(brain.selectLane(request)).toMatchObject({
			fromLane: "fast",
			toLane: "deep",
			reasonCode: "opposing_family_stuck",
		});
		expect(brain.selectLane(request).toLane).toBe("deep");
		expect(brain.selectLane().toLane).toBe("deep");
	});

	it("prefers an opposing higher rung for stuck work even when a cheaper opponent recovers", () => {
		const alternate = { provider: "google", id: "gemini-2.5-pro" };
		const brain = new ModelRelayBrain(
			{
				...policy,
				lanes: [{ ...policy.lanes[0], model: alternate }, ...policy.lanes.slice(1)],
			},
			() => 0,
		);
		expect(brain.selectLane({ availableModels: [balanced] }).toLane).toBe("balanced");
		expect(brain.selectLane({ purpose: "stuck", source: balanced }).model).toEqual(deep);
		expect(brain.selectLane({ purpose: "review", source: balanced }).model).toEqual(alternate);
	});

	it("never sends work back to the same family when the only opponent is parked or absent", () => {
		const { brain } = startRelay();
		brain.recordOutcome({ lane: "deep", kind: "stalled" });
		for (const purpose of ["review", "stuck"] as const) {
			expect(brain.selectLane({ purpose, source: fast })).toMatchObject({
				status: "exhausted",
				model: null,
				cooldownUntilMs: 1100,
			});
			expect(
				brain.selectLane({ purpose, source: fast, availableModels: [balanced] }).cooldownUntilMs,
			).toBeUndefined();
		}
		expect(brain.selectLane().fromLane).toBe("fast");
	});
});
