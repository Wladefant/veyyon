import { ModelRelayBrain, type RelayPolicy } from "@veyyon/coding-agent/session/model-relay";

export const fast = { provider: "openai", id: "gpt-5.1" };
export const balanced = { provider: "openrouter", id: "openai/gpt-5.4" };
export const deep = { provider: "anthropic", id: "claude-sonnet-4-5" };

const limits = {
	failureThreshold: 2,
	stallThreshold: 2,
	rateLimitThreshold: 2,
	quotaFloorPercent: 5,
	maxLatencyMs: 500,
	maxCostMicros: 100,
	cooldownMs: 1000,
};

export const policy = {
	recoverySuccesses: 2,
	lanes: [
		{ id: "fast", model: fast, ...limits },
		{ id: "balanced", model: balanced, ...limits, cooldownMs: 300, maxCostMicros: 200 },
		{ id: "deep", model: deep, ...limits, stallThreshold: 1 },
	],
} satisfies RelayPolicy;

export function startRelay() {
	const clock = { now: 100 };
	const brain = new ModelRelayBrain(policy, () => clock.now);
	brain.selectLane();
	return { clock, brain };
}
