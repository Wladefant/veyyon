import { expect, it } from "bun:test";
import { transformRequestBody } from "@veyyon/ai/providers/openai-codex/request-transformer";
import { buildModel } from "@veyyon/catalog/build";
import { fetchCodexModels } from "@veyyon/catalog/discovery/codex";
import { Effort } from "@veyyon/catalog/effort";
import { getSupportedEfforts, minimumSupportedEffort } from "@veyyon/catalog/model-thinking";

it("keeps Codex persistent explicit, separate from ordinary efforts, automatic selection and off", async () => {
	const slug = "gpt-6.3-astra";
	const result = await fetchCodexModels({
		baseUrl: "https://codex.example/backend-api",
		accessToken: "test",
		fetchFn: Object.assign(
			async () =>
				Response.json({
					models: [
						{
							slug,
							supported_reasoning_levels: ["low", { effort: "high" }, "ultra", { effort: "persistent" }],
							model_messages: {
								persistent_turn_budget: { budget_seconds: 3600, refresh_interval_seconds: -1 },
								instructions: "discard",
							},
						},
					],
				}),
			{ preconnect() {} },
		),
	});
	const spec = result?.models[0];
	if (!spec) throw new Error("Missing discovered Astra");
	const model = buildModel(spec);
	expect(model.supportsPersistentThinking).toBe(true);
	expect(model.persistentTurnBudget).toEqual({ budgetSeconds: 3600 });
	expect(getSupportedEfforts(model)).toEqual([Effort.Low, Effort.High]);
	expect(minimumSupportedEffort(model)).toBe(Effort.Low);
	const send = (reasoningEffort: "none" | "persistent" | "high" | undefined) =>
		transformRequestBody({ model: slug }, model, { reasoningEffort });
	expect((await send(undefined)).reasoning?.effort).toBeUndefined();
	expect((await send("none")).reasoning?.effort).toBe("none");
	expect((await send("high")).reasoning?.effort).toBe("high");
	expect((await send("persistent")).reasoning?.effort).toBe("disabled");
	await expect(
		transformRequestBody(
			{ model: slug },
			{ ...model, supportsPersistentThinking: false },
			{ reasoningEffort: "persistent" },
		),
	).rejects.toThrow("does not advertise persistent");
});
