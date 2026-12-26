import { describe, expect, it } from "bun:test";
import { buildModel } from "@veyyon/catalog/build";
import { Effort } from "@veyyon/catalog/effort";
import { mapEffortToAnthropicAdaptiveEffort, requireSupportedEffort } from "@veyyon/catalog/model-thinking";

const higher = [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max] as const;

function customModel(mode: "anthropic-adaptive" | "effort", effortMap?: Partial<Record<Effort, string>>) {
	return buildModel({
		id: "custom",
		name: "Custom",
		api: "anthropic-messages",
		provider: "custom",
		baseUrl: "https://custom.example",
		reasoning: true,
		thinking: { mode, efforts: [Effort.Minimal, ...higher], effortMap },
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200000,
		maxTokens: 32000,
	});
}

describe("Anthropic adaptive effort", () => {
	it("sends low for a supported minimal tier", () => {
		const model = customModel("anthropic-adaptive");
		expect(requireSupportedEffort(model, Effort.Minimal)).toBe(Effort.Minimal);
		expect(mapEffortToAnthropicAdaptiveEffort(model, Effort.Minimal)).toBe("low");
	});

	it("preserves every higher adaptive tier", () => {
		const model = customModel("anthropic-adaptive");
		for (const effort of higher) expect(mapEffortToAnthropicAdaptiveEffort(model, effort)).toBe(effort);
	});

	it("applies the provider map before clamping", () => {
		const model = customModel("anthropic-adaptive", { minimal: "medium", low: "minimal" });
		expect(mapEffortToAnthropicAdaptiveEffort(model, Effort.Minimal)).toBe("medium");
		expect(mapEffortToAnthropicAdaptiveEffort(model, Effort.Low)).toBe("low");
	});

	it("keeps minimal available for non-adaptive models", () => {
		expect(requireSupportedEffort(customModel("effort"), Effort.Minimal)).toBe(Effort.Minimal);
	});
});
