/**
 * WHY: an optimistic relay must never revive a disabled or suppressed route or load along with the CLI.
 * Use real model metadata and the session's read interfaces. No credential lookup or dispatch occurs.
 */
import { expect, it } from "bun:test";
import * as path from "node:path";
import { buildModel } from "@veyyon/catalog/build";
import { ModelRelayBrain } from "@veyyon/coding-agent/session/model-relay";
import { selectSessionRelayModel } from "@veyyon/coding-agent/session/model-relay-selection";
import { createMockModel } from "../helpers/mock-model";
import { balanced, deep, fast, policy } from "../helpers/model-relay";
import { reachedNames } from "../helpers/module-reach-gate";

it("returns the live permitted model and filters the exact routed selector", () => {
	const brain = new ModelRelayBrain(policy, () => 0);
	const routed = buildModel({
		...createMockModel(),
		...balanced,
		api: "openai-completions",
		compat: { openRouterRouting: { only: ["edge"] } },
	});
	const permitted = { ...createMockModel(), ...deep };
	const session = {
		getAvailableModels: () => [routed, permitted],
		modelRegistry: { isSelectorSuppressed: (selector: string) => selector === "openrouter/openai/gpt-5.4@edge" },
	};
	const { decision, model } = selectSessionRelayModel(session, brain);
	expect(model).toBe(permitted);
	expect(decision.model).toEqual(deep);
	expect(decision.candidateRanking.map(row => [row.lane, row.reasonCode])).toEqual([
		["deep", "eligible"],
		["fast", "unavailable"],
		["balanced", "unavailable"],
	]);
	expect(JSON.stringify(brain.exportRelayState())).not.toContain("baseUrl");
});

it("checks session availability on every call, including review and an empty catalog", () => {
	const brain = new ModelRelayBrain(policy, () => 0);
	const primary = { ...createMockModel(), ...fast };
	const reviewer = { ...createMockModel(), ...deep };
	const available = [primary, reviewer];
	const session = {
		getAvailableModels: () => available,
		modelRegistry: { isSelectorSuppressed: () => false },
	};
	expect(selectSessionRelayModel(session, brain).model).toBe(primary);
	const request = { purpose: "review", source: primary } as const;
	expect(selectSessionRelayModel(session, brain, request).model).toBe(reviewer);
	available.pop();
	expect(selectSessionRelayModel(session, brain, request)).toMatchObject({
		model: null,
		decision: { status: "exhausted" },
	});
	available.pop();
	expect(selectSessionRelayModel(session, brain)).toMatchObject({ model: null, decision: { status: "exhausted" } });
});

it("never widens a task's permitted set to escape quota or a missing provider", () => {
	const brain = new ModelRelayBrain(policy, () => 0);
	const primary = { ...createMockModel(), ...fast };
	const alternate = { ...createMockModel(), ...deep };
	const session = {
		getAvailableModels: () => [primary, alternate],
		modelRegistry: { isSelectorSuppressed: () => false },
	};
	expect(selectSessionRelayModel(session, brain, { availableModels: [fast] }).model).toBe(primary);
	brain.recordOutcome({ lane: "fast", kind: "quota_exhausted" });
	for (const allowed of [[], [fast], [balanced]]) {
		expect(selectSessionRelayModel(session, brain, { availableModels: allowed })).toMatchObject({
			model: null,
			decision: { status: "exhausted" },
		});
	}
	expect(selectSessionRelayModel(session, brain, { availableModels: [deep] }).model).toBe(alternate);
});

it("keeps the policy and its session adapter off both startup graphs", () => {
	const modules = ["session/model-relay.ts", "session/model-relay-selection.ts"];
	for (const entry of ["cli.ts", "main.ts"]) {
		const loaded = reachedNames(entry);
		expect(loaded).toContain(path.join("coding-agent", "src", entry));
		for (const file of modules) {
			const name = path.join("coding-agent", "src", file);
			expect(reachedNames(file)).toContain(name);
			expect(loaded).not.toContain(name);
		}
	}
}, 30_000);
