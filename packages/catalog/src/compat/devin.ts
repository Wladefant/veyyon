import type { ModelSpec, ResolvedDevinCompat } from "../types";

/**
 * Resolve devin-agent (Codeium Cascade) compat. Cascade has no wire
 * reasoning/effort field — effort is selected by routing to a sibling model id
 * (the `thinking.effortRouting` baked by variant-collapse). So the thinking
 * deriver must never fabricate an effort ladder from identity for these models;
 * only explicit routed metadata counts.
 */
export function buildDevinCompat(spec: ModelSpec<"devin-agent">): ResolvedDevinCompat {
	const floor = spec.compat?.temperatureFloor;
	return {
		trustExplicitThinkingOnly: true,
		temperatureFloor: typeof floor === "number" && Number.isFinite(floor) ? Math.max(0.0001, floor) : 0.0001,
	};
}
