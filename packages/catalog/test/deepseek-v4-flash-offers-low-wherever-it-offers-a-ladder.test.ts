/**
 * WHY: DeepSeek V4 Flash accepts `low`, but Fireworks, Ollama Cloud, OpenRouter
 * and other hosts declared a ladder starting at `high`, so the cheapest tier
 * could not be selected (oh-my-pi 736b496cc689).
 *
 * The class this closes is "a V4 Flash row with an effort ladder hides `low`".
 * It sweeps every bundled provider at run time, so a new host is covered without
 * being named. It also pins what must not change: a row with no declared ladder
 * gets none, an explicit ladder stands, and other DeepSeek models are untouched.
 *
 * What it does not catch: a host that rejects `low` for V4 Flash. Only a live
 * request can show that.
 */
import { describe, expect, it } from "bun:test";
import { buildModel } from "@veyyon/catalog/build";
import { Effort } from "@veyyon/catalog/effort";
import { isDeepseekModelIdOrName, isDeepseekV4FlashModelId } from "@veyyon/catalog/identity/family";
import { getSupportedEfforts, resolveReasoningSelection } from "@veyyon/catalog/model-thinking";
import { getBundledModels, getBundledProviders } from "@veyyon/catalog/models";
import { mapModelsDevReasoningOptions } from "@veyyon/catalog/provider-models/openai-compat";
import type { Api, Model, ModelSpec } from "@veyyon/catalog/types";

function build(
	provider: string,
	id: string,
	api: Api,
	surface: Pick<ModelSpec<Api>, "thinking" | "reasoningOptions">,
): Model<Api> {
	return buildModel<Api>({
		id,
		name: id,
		api,
		provider,
		baseUrl: "https://host.example/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 32_000,
		...surface,
	});
}

const bundledDeepseek = getBundledProviders()
	.flatMap(provider => getBundledModels(provider) as Model<Api>[])
	.filter(model => isDeepseekModelIdOrName(model.id));
const bundledFlash = bundledDeepseek.filter(model => isDeepseekV4FlashModelId(model.id));

describe("DeepSeek V4 Flash offers low wherever it offers a ladder", () => {
	it("recognizes V4 Flash in every id form and no sibling", () => {
		const flash = [
			"deepseek-v4-flash",
			"deepseek-v4-flash:0731",
			"deepseek-ai/DeepSeek-V4-Flash-0731",
			"deepseek/deepseek-v4-flash-vision-exp",
			"~deepseek/deepseek-v4-flash-latest",
			"umans-deepseek-v4-flash-0731",
			"e2ee-deepseek-v4-flash",
			"hf:deepseek-v4-flash",
		];
		const siblings = [
			"deepseek-v4-pro",
			"deepseek/deepseek-v4.1-flash",
			"deepseek-v4-1-flash",
			"deepseek-reasoner",
			"vendor/deepseek-v4-flashlight",
			"other/notdeepseek-v4-flash",
			"deepseek-v4-flash/other-model",
		];
		expect(flash.filter(id => !isDeepseekV4FlashModelId(id))).toEqual([]);
		expect(siblings.filter(isDeepseekV4FlashModelId)).toEqual([]);
	});

	it("exposes low on every bundled V4 Flash row that has a ladder", () => {
		const withLadder = bundledFlash.filter(model => getSupportedEfforts(model).length > 0);
		const providers = new Set<string>(withLadder.map(model => model.provider));
		for (const provider of ["command-code", "deepseek", "fireworks", "nvidia", "ollama-cloud", "openrouter"]) {
			expect(providers).toContain(provider);
		}
		const hidden = withLadder.filter(model => !getSupportedEfforts(model).includes(Effort.Low));
		expect(hidden.map(model => `${model.provider}/${model.id}`)).toEqual([]);
	});

	it.each([
		["deepseek-v4-flash", ["high", "max"], [Effort.Low, Effort.High, Effort.Max]],
		["deepseek/deepseek-v4-flash", ["high", "xhigh"], [Effort.Low, Effort.High, Effort.XHigh]],
		["deepseek-v4-flash:0731", ["low", "high", "max"], [Effort.Low, Effort.High, Effort.Max]],
		["deepseek-v4-pro", ["high", "max"], [Effort.High, Effort.Max]],
		["deepseek/deepseek-v4.1-flash", ["high", "max"], [Effort.High, Effort.Max]],
		["vendor/deepseek-v4-flashlight", ["high", "max"], [Effort.High, Effort.Max]],
		["other/notdeepseek-v4-flash", ["high", "max"], [Effort.High, Effort.Max]],
		["glm-5.2", ["high", "max"], [Effort.High, Effort.Max]],
	])("maps the %s declaration %j to the ladder it accepts", (id, values, expected) => {
		const reasoningOptions = mapModelsDevReasoningOptions([{ type: "effort", values }], id);
		expect(getSupportedEfforts(build("fireworks", id, "openai-completions", { reasoningOptions }))).toEqual(expected);
	});

	it("sends low as low", () => {
		for (const model of bundledFlash) {
			if (getSupportedEfforts(model).length === 0) continue;
			expect(resolveReasoningSelection(model, { effort: Effort.Low }).wireEffort).toBe("low");
		}
	});

	it("leaves bundled V4 Pro on hosts that declare only high and max", () => {
		for (const provider of ["fireworks", "nvidia", "opencode-zen", "command-code"]) {
			const pro = bundledDeepseek.filter(
				model => model.provider === provider && model.id.endsWith("deepseek-v4-pro"),
			);
			expect(pro.map(getSupportedEfforts)).toEqual([[Effort.High, Effort.Max]]);
		}
	});

	it("does not invent a ladder the endpoint never declared", () => {
		expect(build("wafer-serverless", "deepseek-v4-flash", "openai-completions", {}).thinking).toBeUndefined();
		expect(mapModelsDevReasoningOptions(undefined, "deepseek-v4-flash")).toBeUndefined();
		expect(mapModelsDevReasoningOptions([{ type: "toggle" }], "deepseek-v4-flash")).toEqual({
			noEffortControl: true,
		});
	});

	it("respects an explicitly configured ladder", () => {
		const model = build("fireworks", "deepseek-v4-flash", "openai-completions", {
			thinking: { mode: "effort", efforts: [Effort.High, Effort.Max] },
		});
		expect(getSupportedEfforts(model)).toEqual([Effort.High, Effort.Max]);
	});
});
