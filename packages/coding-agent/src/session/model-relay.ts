/**
 * An opt-in relay for settled attempts. The host supplies eligible models and time and owns
 * credential rotation, replay safety and dispatch. No provider or session is opened here.
 */
import { isDeepStrictEqual } from "node:util";
import type { Model } from "@veyyon/ai";
import { modelFamilyToken } from "@veyyon/catalog/identity/family";
import { z } from "zod/v4";

const count = z.int().nonnegative();
const positive = z.int().positive();
const percent = z.number().min(0).max(100);
const name = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/);
const identity = z.object({
	provider: z.string().regex(/^[^/*\s]+$/),
	id: z
		.string()
		.min(1)
		.refine(id => id.trim() === id && !id.includes("*")),
});
const model = z.strictObject(identity.shape).readonly();

export type RelayModel = Readonly<Pick<Model, "provider" | "id">>;

function modelKey(value: RelayModel): string {
	return `${value.provider}/${value.id}`;
}

function family(value: RelayModel): string {
	return modelFamilyToken(value.id) || value.provider.toLowerCase();
}

const laneSchema = z
	.strictObject({
		id: name,
		model,
		failureThreshold: positive,
		stallThreshold: positive,
		rateLimitThreshold: positive,
		quotaFloorPercent: percent.lt(100),
		maxLatencyMs: positive,
		/** Per attempt, in millionths of a US dollar. */
		maxCostMicros: count,
		cooldownMs: positive,
	})
	.readonly();

const policySchema = z
	.strictObject({
		lanes: z.array(laneSchema).min(1).readonly(),
		recoverySuccesses: positive,
	})
	.refine(({ lanes }) => new Set(lanes.map(lane => lane.id)).size === lanes.length, "Duplicate relay lane")
	.refine(
		({ lanes }) => new Set(lanes.map(lane => modelKey(lane.model))).size === lanes.length,
		"Duplicate relay model",
	)
	.readonly();

export type RelayLane = z.infer<typeof laneSchema>;
/** One distinct model per lane, in preferred escalation order. */
export type RelayPolicy = z.infer<typeof policySchema>;

const kind = z.enum(["success", "quota_exhausted", "rate_limited", "stalled", "verification_failed", "provider_error"]);
type OutcomeKind = z.infer<typeof kind>;
const sample = z.strictObject({
	kind,
	latencyMs: count.nullable(),
	costMicros: count.nullable(),
	quotaRemainingPercent: percent.nullable(),
	retryAfterMs: count.nullable(),
});
const outcomeSchema = sample
	.partial({ latencyMs: true, costMicros: true, quotaRemainingPercent: true, retryAfterMs: true })
	.extend({ lane: name });
export type RelayOutcome = z.infer<typeof outcomeSchema>;

const ledgerRow = z.strictObject({
	lane: name,
	counts: z.record(kind, count),
	/** Length of the last run of the same signal, grouping provider and verification failures. */
	streak: count,
	last: sample.extend({ atMs: count }).nullable(),
});
const stateSchema = z.strictObject({
	version: z.literal(1),
	policy: policySchema,
	updatedAtMs: count,
	activeLane: name.nullable(),
	recoveryStreak: count,
	ledger: z.array(ledgerRow),
});
export type RelayState = z.infer<typeof stateSchema>;
type Health = z.infer<typeof ledgerRow>;

export type RelayRequest = { purpose?: "work" } | { purpose: "review" | "stuck"; source: RelayModel };
export type RelayContext = RelayRequest & {
	/** An empty list denies every lane. Omit only when the full policy is authorized. */
	availableModels?: readonly RelayModel[];
};

type ParkReason = Exclude<OutcomeKind, "success"> | "quota_floor" | "latency_limit" | "cost_limit";
interface Cooldown {
	reasonCode: ParkReason;
	cooldownUntilMs: number;
}

export interface RelayCandidate {
	lane: string;
	model: RelayModel;
	reasonCode: "eligible" | "hysteresis" | "same_family" | "unavailable" | ParkReason;
	cooldownUntilMs?: number;
}

type SelectionReason =
	| ParkReason
	| "initial"
	| "retained"
	| "recovered"
	| "unavailable"
	| "opposing_family_review"
	| "opposing_family_stuck";

export type RelayDecision = {
	fromLane: string | null;
	/** Best first, followed by excluded models in policy order and their reasons. */
	candidateRanking: RelayCandidate[];
	/** Earliest relevant cooldown expiry, excluding unavailable and same-family models. */
	cooldownUntilMs?: number;
} & (
	| { status: "selected"; toLane: string; model: RelayModel; reasonCode: SelectionReason }
	| { status: "exhausted"; toLane: null; model: null; reasonCode: "exhausted" }
);

function group(outcome: OutcomeKind): OutcomeKind {
	return outcome === "verification_failed" ? "provider_error" : outcome;
}

function threshold(lane: RelayLane, outcome: OutcomeKind): number {
	switch (outcome) {
		case "success":
			return Number.MAX_SAFE_INTEGER;
		case "quota_exhausted":
			return 1;
		case "rate_limited":
			return lane.rateLimitThreshold;
		case "stalled":
			return lane.stallThreshold;
		case "provider_error":
		case "verification_failed":
			return lane.failureThreshold;
	}
}

// Derive deadlines from the authoritative observation. A handoff cannot shorten a provider delay
// by supplying a second, inconsistent cooldown timestamp.
function cooldown(lane: RelayLane, row: Health): Cooldown | undefined {
	const { last, streak } = row;
	if (!last) return undefined;
	const delay = last.retryAfterMs ?? 0;
	let reasonCode: ParkReason;
	if (last.kind !== "success" && (delay > 0 || streak >= threshold(lane, last.kind))) {
		reasonCode = last.kind;
	} else if (last.quotaRemainingPercent !== null && last.quotaRemainingPercent <= lane.quotaFloorPercent) {
		reasonCode = "quota_floor";
	} else if (last.costMicros !== null && last.costMicros > lane.maxCostMicros) {
		reasonCode = "cost_limit";
	} else if (last.latencyMs !== null && last.latencyMs > lane.maxLatencyMs) {
		reasonCode = "latency_limit";
	} else {
		return undefined;
	}
	return { reasonCode, cooldownUntilMs: count.parse(last.atMs + Math.max(delay, lane.cooldownMs)) };
}

function emptyHealth(lane: RelayLane): Health {
	return {
		lane: lane.id,
		counts: {
			success: 0,
			quota_exhausted: 0,
			rate_limited: 0,
			stalled: 0,
			verification_failed: 0,
			provider_error: 0,
		},
		streak: 0,
		last: null,
	};
}

function validateHealth(row: Health, lane: RelayLane, updatedAtMs: number): Cooldown | undefined {
	const { counts, last, streak } = row;
	if (row.lane !== lane.id) throw new Error("Relay ledger is out of policy order");
	if (!last) {
		if (streak !== 0 || Object.values(counts).some(n => n !== 0)) throw new Error("Missing relay observation");
		return;
	}
	const total =
		group(last.kind) === "provider_error" ? counts.provider_error + counts.verification_failed : counts[last.kind];
	if (
		last.atMs > updatedAtMs ||
		counts[last.kind] === 0 ||
		streak === 0 ||
		streak > total ||
		streak > threshold(lane, last.kind)
	) {
		throw new Error("Inconsistent relay observation");
	}
	if (last.kind === "success" && last.retryAfterMs !== null) {
		throw new Error("Successful attempt cannot request a retry");
	}
	return cooldown(lane, row);
}

function rank(state: RelayState, context: RelayContext, now: number): RelayCandidate[] {
	const { lanes } = state.policy;
	const available =
		context.availableModels === undefined
			? undefined
			: new Set(context.availableModels.map(item => modelKey(identity.parse(item))));
	if (
		context.purpose !== undefined &&
		context.purpose !== "work" &&
		context.purpose !== "review" &&
		context.purpose !== "stuck"
	) {
		throw new Error("Unknown relay purpose");
	}
	const opponent =
		context.purpose === "review" || context.purpose === "stuck" ? family(identity.parse(context.source)) : undefined;
	const candidates = lanes.map((lane, index): RelayCandidate => {
		const candidate = { lane: lane.id, model: { ...lane.model } };
		if (available && !available.has(modelKey(lane.model))) return { ...candidate, reasonCode: "unavailable" };
		if (opponent !== undefined && family(lane.model) === opponent) return { ...candidate, reasonCode: "same_family" };
		const park = cooldown(lane, state.ledger[index]);
		if (park && park.cooldownUntilMs > now) return { ...candidate, ...park };
		return { ...candidate, reasonCode: "eligible" };
	});

	const active = candidates.findIndex(row => row.lane === state.activeLane);
	const current = candidates[active];
	let start = 0;
	if (current && context.purpose !== "review") {
		if (current.reasonCode === "eligible") {
			if (state.recoveryStreak < state.policy.recoverySuccesses) {
				for (const row of candidates.slice(0, active)) {
					if (row.reasonCode === "eligible") row.reasonCode = "hysteresis";
				}
			}
		} else if (current.reasonCode !== "cost_limit" && current.reasonCode !== "latency_limit") {
			// Try higher rungs first after failure. Budget pressure instead prefers cheaper capacity.
			start = active + 1;
		}
	}
	const ordered = [...candidates.slice(start), ...candidates.slice(0, start)];
	return [
		...ordered.filter(row => row.reasonCode === "eligible"),
		...candidates.filter(row => row.reasonCode !== "eligible"),
	];
}

function selectionReason(
	request: RelayRequest,
	previous: RelayCandidate | undefined,
	target: RelayCandidate,
): SelectionReason {
	if (request.purpose === "review") return "opposing_family_review";
	if (request.purpose === "stuck") return "opposing_family_stuck";
	if (!previous) return "initial";
	if (previous.lane === target.lane) return "retained";
	switch (previous.reasonCode) {
		case "eligible":
		case "hysteresis":
		case "same_family":
			return "recovered";
		default:
			return previous.reasonCode;
	}
}

export class ModelRelayBrain {
	readonly #nowMs: () => number;
	#state: RelayState;

	constructor(policy: RelayPolicy, nowMs: () => number) {
		const validated = policySchema.parse(policy);
		this.#nowMs = nowMs;
		this.#state = {
			version: 1,
			policy: validated,
			updatedAtMs: 0,
			activeLane: null,
			recoveryStreak: 0,
			ledger: validated.lanes.map(emptyHealth),
		};
	}

	/** The immutable policy order, so a host can scope its availability checks to these models. */
	get lanes(): readonly RelayLane[] {
		return structuredClone(this.#state.policy.lanes);
	}

	#time(): number {
		const now = count.parse(this.#nowMs());
		if (now < this.#state.updatedAtMs) throw new RangeError("Relay clock moved backwards");
		return now;
	}

	/** One final observation per attempt. A parked lane cannot submit a premature recovery. */
	recordOutcome(outcome: RelayOutcome): void {
		const value = outcomeSchema.parse(outcome);
		const now = this.#time();
		const state = this.#state;
		const index = state.policy.lanes.findIndex(lane => lane.id === value.lane);
		const lane = state.policy.lanes[index];
		if (!lane) throw new Error("Unknown relay lane");
		const prior = state.ledger[index];
		const park = cooldown(lane, prior);
		if (park && now < park.cooldownUntilMs) throw new Error("Relay lane is cooling down");

		const next: Health = {
			lane: lane.id,
			counts: { ...prior.counts, [value.kind]: count.parse(prior.counts[value.kind] + 1) },
			streak: !park && prior.last && group(prior.last.kind) === group(value.kind) ? prior.streak + 1 : 1,
			last: {
				kind: value.kind,
				latencyMs: value.latencyMs ?? null,
				costMicros: value.costMicros ?? null,
				quotaRemainingPercent: value.quotaRemainingPercent ?? null,
				retryAfterMs: value.retryAfterMs ?? null,
				atMs: now,
			},
		};
		const parked = validateHealth(next, lane, now);
		if (state.activeLane === lane.id) {
			state.recoveryStreak =
				value.kind === "success" && !parked
					? Math.min(state.policy.recoverySuccesses, state.recoveryStreak + 1)
					: 0;
		}
		state.ledger[index] = next;
		state.updatedAtMs = now;
	}

	selectLane(context: RelayContext = {}): RelayDecision {
		const now = this.#time();
		const state = this.#state;
		const fromLane = state.activeLane;
		const candidateRanking = rank(state, context, now);
		const target = candidateRanking[0];
		const previous = candidateRanking.find(row => row.lane === fromLane);
		let earliest = Infinity;
		for (const row of candidateRanking) earliest = Math.min(earliest, row.cooldownUntilMs ?? Infinity);
		const common = {
			fromLane,
			candidateRanking,
			...(earliest < Infinity ? { cooldownUntilMs: earliest } : {}),
		};
		state.updatedAtMs = now;
		if (target.reasonCode !== "eligible") {
			return { ...common, status: "exhausted", model: null, toLane: null, reasonCode: "exhausted" };
		}
		if (context.purpose !== "review" && fromLane !== target.lane) {
			state.activeLane = target.lane;
			state.recoveryStreak = 0;
		}
		return {
			...common,
			status: "selected",
			toLane: target.lane,
			model: { ...target.model },
			reasonCode: selectionReason(context, previous, target),
		};
	}

	exportRelayState(): RelayState {
		return structuredClone(this.#state);
	}

	/** Accept decoded JSON only after checking the whole handoff against the local policy and clock. */
	importRelayState(snapshot: unknown): void {
		const next = stateSchema.parse(snapshot);
		const { lanes, recoverySuccesses } = this.#state.policy;
		if (!isDeepStrictEqual(next.policy, this.#state.policy) || next.ledger.length !== lanes.length) {
			throw new Error("Relay policy or ledger mismatch");
		}
		if (next.updatedAtMs < this.#state.updatedAtMs || next.updatedAtMs > this.#time()) {
			throw new Error("Stale or future relay state");
		}
		for (const [index, row] of next.ledger.entries()) {
			validateHealth(row, lanes[index], next.updatedAtMs);
			// Several attempts can land in the same millisecond. Time alone cannot spot a stale handoff.
			const prior = this.#state.ledger[index];
			if (kind.options.some(signal => row.counts[signal] < prior.counts[signal])) {
				throw new Error("Relay observations moved backwards");
			}
			if (isDeepStrictEqual(row.counts, prior.counts)) {
				if (!isDeepStrictEqual(row, prior)) throw new Error("Relay observation changed without a new attempt");
				continue;
			}
			const earliest = cooldown(lanes[index], prior)?.cooldownUntilMs ?? prior.last?.atMs ?? 0;
			if (!row.last || row.last.atMs < earliest || row.counts[row.last.kind] === prior.counts[row.last.kind]) {
				throw new Error("Inconsistent relay attempt progression");
			}
		}
		const active = next.ledger.findIndex(row => row.lane === next.activeLane);
		if (next.activeLane !== null && active < 0) throw new Error("Unknown active relay lane");
		if (next.recoveryStreak > 0) {
			const row = next.ledger[active];
			if (
				row?.last?.kind !== "success" ||
				next.recoveryStreak > recoverySuccesses ||
				next.recoveryStreak > row.streak ||
				cooldown(lanes[active], row)
			) {
				throw new Error("Inconsistent relay recovery streak");
			}
		}
		this.#state = next;
	}
}
