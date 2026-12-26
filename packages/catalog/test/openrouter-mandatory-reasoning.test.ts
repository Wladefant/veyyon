import { describe, expect, it } from "bun:test";
import { buildModel } from "../src/build";
import { Effort } from "../src/effort";
import { getBundledModels } from "../src/models";
import { openrouterModelManagerOptions } from "../src/provider-models/openai-compat";

async function discover(reasoning?: Record<string, unknown>, id = "vendor/model") {
	const options = openrouterModelManagerOptions({
		fetch: async () => Response.json({ data: [{ id, supported_parameters: ["tools"], reasoning }] }),
	});
	const models = await options.fetchDynamicModels?.();
	const model = models?.[0];
	if (!model) throw new Error("Expected an OpenRouter model");
	return model;
}

describe("OpenRouter reasoning metadata", () => {
	it("recognizes mandatory reasoning without a reasoning parameter", async () => {
		const model = await discover({
			mandatory: true,
			supported_efforts: ["max", "high", "low"],
			default_effort: "high",
		});
		expect(model.reasoning).toBe(true);
		expect(model.thinking).toEqual({
			mode: "effort",
			efforts: [Effort.Low, Effort.High, Effort.Max],
			defaultLevel: Effort.High,
			requiresEffort: true,
		});
	});

	it("drops unsupported defaults, duplicates and unknown efforts", async () => {
		const model = await discover({ supported_efforts: ["low", "unknown", "low"], default_effort: "high" });
		expect(model.thinking).toEqual({ mode: "effort", efforts: [Effort.Low] });
	});

	it("preserves bundled thinking when discovery omits reasoning metadata", async () => {
		const reference = getBundledModels("openrouter").find(model => model.thinking && model.reasoningOptions?.efforts);
		if (!reference) throw new Error("Expected bundled OpenRouter reasoning options");
		expect((await discover(undefined, reference.id)).thinking).toEqual(reference.thinking);
		const updated = await discover({ mandatory: true, supported_efforts: ["high"] }, reference.id);
		expect(buildModel(updated).thinking).toMatchObject({ efforts: [Effort.High], requiresEffort: true });
	});

	it("uses a declared default when no effort list is supplied", async () => {
		const model = await discover({ mandatory: true, default_effort: "high" });
		expect(model.thinking).toMatchObject({ efforts: [Effort.High], defaultLevel: Effort.High, requiresEffort: true });
	});
});
