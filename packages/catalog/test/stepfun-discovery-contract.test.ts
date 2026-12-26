import { describe, expect, test } from "bun:test";
import { resolveProviderModels } from "@veyyon/catalog/model-manager";
import { getBundledModels } from "@veyyon/catalog/models";
import { stepfunModelManagerOptions } from "@veyyon/catalog/provider-models/openai-compat";
import { Effort } from "@veyyon/model";

describe("StepFun discovery contract", () => {
	test("bundled metadata takes precedence over advertised efforts", async () => {
		const reference = getBundledModels("stepfun").find(model => model.id === "step-5-preview");
		if (!reference) throw new Error("Missing bundled step-5-preview");
		const options = stepfunModelManagerOptions({
			apiKey: crypto.randomUUID(),
			fetch: async () => Response.json({ data: [{ id: reference.id, reasoning_effort_support_list: ["low"] }] }),
		});
		const models = await options.fetchDynamicModels?.();
		expect(models?.[0]).toMatchObject({
			id: reference.id,
			reasoning: reference.reasoning,
			thinking: reference.thinking,
			input: reference.input,
			contextWindow: reference.contextWindow,
			maxTokens: reference.maxTokens,
			cost: reference.cost,
		});
	});

	test("discovery enables reasoning only for recognized StepFun efforts on new models", async () => {
		const options = stepfunModelManagerOptions({
			apiKey: crypto.randomUUID(),
			fetch: async () =>
				Response.json({
					data: [
						{ id: "step-new", reasoning_effort_support_list: ["low", "high", "unknown-tier"] },
						{ id: "step-empty", reasoning_effort_support_list: [] },
						{ id: "step-unknown", reasoning_effort_support_list: ["unknown-tier"] },
						{ id: "step-invalid", reasoning_effort_support_list: [42] },
					],
				}),
		});
		const models = await options.fetchDynamicModels?.();
		const byId = new Map(models?.map(model => [model.id, model]));
		expect(byId.get("step-new")?.reasoning).toBe(true);
		expect(byId.get("step-new")?.thinking).toEqual({ mode: "effort", efforts: [Effort.Low, Effort.High] });
		for (const id of ["step-empty", "step-unknown", "step-invalid"]) {
			expect(byId.get(id)?.reasoning).toBe(false);
			expect(byId.get(id)?.thinking).toBeUndefined();
		}
	});

	test("a successful StepFun snapshot prunes retired seed models", async () => {
		const options = stepfunModelManagerOptions({
			apiKey: crypto.randomUUID(),
			fetch: async () => Response.json({ data: [{ id: "step-5-preview" }] }),
		});
		expect(options.dynamicModelsAuthoritative).toBe(true);
		const manager = { ...options, cacheDbPath: ":memory:" };
		const offline = await resolveProviderModels(manager, "offline");
		expect(offline.models.map(model => model.id)).toContain("step-3.5-flash");
		const result = await resolveProviderModels(manager, "online");
		expect(result.models.map(model => model.id)).toEqual(["step-5-preview"]);
	});
});
