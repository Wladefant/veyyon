import { describe, expect, it } from "bun:test";
import { buildModel } from "@veyyon/catalog/build";
import { fetchAntigravityDiscoveryModels } from "@veyyon/catalog/discovery/antigravity";
import { Effort } from "@veyyon/catalog/effort";
import { parseGeminiModel, parseKnownModel } from "@veyyon/catalog/identity/classify";
import { preferredDialect } from "@veyyon/catalog/identity/dialect";
import { modelFamilyToken } from "@veyyon/catalog/identity/family";
import { resolveReasoningSelection, resolveWireModelId } from "@veyyon/catalog/model-thinking";
import type { FetchImpl, ModelSpec } from "@veyyon/catalog/types";
import {
	ANTIGRAVITY_VARIANT_COLLAPSE_TABLE,
	collapseBuiltModelVariants,
	collapseEffortVariants,
	GEMINI_CLI_VARIANT_COLLAPSE_TABLE,
	resolveVariantAlias,
} from "@veyyon/catalog/variant-collapse";

function ccaSpec(id: string, overrides: Partial<ModelSpec<"google-gemini-cli">> = {}): ModelSpec<"google-gemini-cli"> {
	return {
		id,
		name: id,
		api: "google-gemini-cli",
		provider: "google-antigravity",
		baseUrl: "https://daily-cloudcode-pa.googleapis.com",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
		...overrides,
	};
}

describe("Gemini 4 classification and CCA effort routing", () => {
	it.each([
		["gemini-4-neon", "neon"],
		["gemini-4-neon-medium", "neon"],
		["google-antigravity/Gemini-4-Neon-High", "neon"],
		["gemini-4-carbon-medium", "carbon"],
		["gemini-4-carbon-high", "carbon"],
		["gemini-4-hydrogen-medium", "hydrogen"],
		["gemini-4-hydrogen-xhigh", "hydrogen"],
		["gemini-4-helium-medium", "helium"],
		["gemini-4-neon-preview", "neon"],
	] as const)("classifies %s as Gemini 4 (%s)", (id, kind) => {
		expect(parseGeminiModel(id)).toEqual({
			family: "gemini",
			kind,
			version: { major: 4, minor: 0, patch: 0 },
		});
		expect(parseKnownModel(id)).toEqual({
			family: "gemini",
			kind,
			version: { major: 4, minor: 0, patch: 0 },
		});
		expect(modelFamilyToken(id)).toBe("gemini");
		expect(preferredDialect(id)).toBe("gemini");
	});

	it("bakes google-level with mandatory reasoning and never fabricates budget control on bare Gemini 4 specs", () => {
		for (const id of [
			"gemini-4-neon-medium",
			"gemini-4-carbon-high",
			"gemini-4-hydrogen-medium",
			"gemini-4-helium",
		]) {
			const bare = buildModel(ccaSpec(id));
			expect(bare.thinking).toBeUndefined();

			for (const api of ["google-generative-ai", "google-vertex", "google-gemini-cli"] as const) {
				const declared = buildModel({
					id,
					name: id,
					api,
					provider: api === "google-gemini-cli" ? "google-antigravity" : "google",
					baseUrl: "https://example.invalid",
					reasoning: true,
					reasoningOptions: { efforts: [Effort.Medium, Effort.High] },
					input: ["text", "image"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 1_048_576,
					maxTokens: 65_536,
				});
				expect(declared.thinking).toEqual({
					mode: "google-level",
					efforts: [Effort.Medium, Effort.High],
					requiresEffort: true,
				});
			}
		}
	});

	it("collapses discovered Gemini 4 Neon, Carbon, Hydrogen and Helium SKUs onto live google-level families", async () => {
		const payload = {
			models: {
				"gemini-4-neon-medium": {
					displayName: "Gemini 4 Neon (Medium)",
					supportsThinking: true,
					supportsImages: true,
				},
				"gemini-4-neon-high": { displayName: "Gemini 4 Neon (High)", supportsThinking: true, supportsImages: true },
				"gemini-4-carbon-medium": {
					displayName: "Gemini 4 Carbon (Medium)",
					supportsThinking: true,
					supportsImages: true,
				},
				"gemini-4-carbon-high": {
					displayName: "Gemini 4 Carbon (High)",
					supportsThinking: true,
					supportsImages: true,
				},
				"gemini-4-hydrogen-medium": {
					displayName: "Gemini 4 Hydrogen (Medium)",
					supportsThinking: true,
					supportsImages: true,
				},
				"gemini-4-hydrogen-xhigh": {
					displayName: "Gemini 4 Hydrogen (XHigh)",
					supportsThinking: true,
					supportsImages: true,
				},
				"gemini-4-helium-low": {
					displayName: "Gemini 4 Helium (Low)",
					supportsThinking: true,
					supportsImages: true,
				},
				"gemini-4-helium-medium": {
					displayName: "Gemini 4 Helium (Medium)",
					supportsThinking: true,
					supportsImages: true,
				},
			},
		};
		const fetcher: FetchImpl = Object.assign(
			() => Promise.resolve(new Response(JSON.stringify(payload), { status: 200 })),
			{ preconnect: fetch.preconnect },
		);

		const discovered = await fetchAntigravityDiscoveryModels({
			token: "test-token",
			endpoint: "https://cca.test",
			fetcher,
		});
		expect(discovered?.map(model => model.id)).toEqual([
			"gemini-4-carbon",
			"gemini-4-helium",
			"gemini-4-hydrogen",
			"gemini-4-neon",
		]);

		const byId = new Map(discovered?.map(spec => [spec.id, buildModel(spec)]) ?? []);
		const neon = byId.get("gemini-4-neon")!;
		expect(neon.requestModelId).toBe("gemini-4-neon-medium");
		expect(neon.thinking).toEqual({
			mode: "google-level",
			efforts: [Effort.Medium, Effort.High],
			defaultLevel: Effort.Medium,
			effortRouting: {
				[Effort.Medium]: "gemini-4-neon-medium",
				[Effort.High]: "gemini-4-neon-high",
			},
			requiresEffort: true,
		});
		expect(resolveWireModelId(neon, Effort.Medium)).toBe("gemini-4-neon-medium");
		expect(resolveWireModelId(neon, Effort.High)).toBe("gemini-4-neon-high");

		const carbon = byId.get("gemini-4-carbon")!;
		expect(carbon.thinking?.mode).toBe("google-level");
		expect(carbon.thinking?.efforts).toEqual([Effort.Medium, Effort.High]);
		expect(resolveWireModelId(carbon, Effort.Medium)).toBe("gemini-4-carbon-medium");
		expect(resolveWireModelId(carbon, Effort.High)).toBe("gemini-4-carbon-high");

		const hydrogen = byId.get("gemini-4-hydrogen")!;
		expect(hydrogen.thinking?.mode).toBe("google-level");
		expect(hydrogen.thinking?.efforts).toEqual([Effort.Medium, Effort.XHigh]);
		expect(resolveWireModelId(hydrogen, Effort.Medium)).toBe("gemini-4-hydrogen-medium");
		expect(resolveWireModelId(hydrogen, Effort.XHigh)).toBe("gemini-4-hydrogen-xhigh");

		const helium = byId.get("gemini-4-helium")!;
		expect(helium.thinking?.mode).toBe("google-level");
		expect(helium.thinking?.efforts).toEqual([Effort.Low, Effort.Medium]);
		expect(resolveWireModelId(helium, Effort.Low)).toBe("gemini-4-helium-low");
		expect(resolveWireModelId(helium, Effort.Medium)).toBe("gemini-4-helium-medium");

		for (const provider of ["google-antigravity", "google-gemini-cli"] as const) {
			expect(resolveVariantAlias(provider, "gemini-4-neon-medium")).toBe("gemini-4-neon");
			expect(resolveVariantAlias(provider, "gemini-4-neon-high")).toBe("gemini-4-neon");
			expect(resolveVariantAlias(provider, "gemini-4-carbon-medium")).toBe("gemini-4-carbon");
			expect(resolveVariantAlias(provider, "gemini-4-carbon-high")).toBe("gemini-4-carbon");
			expect(resolveVariantAlias(provider, "gemini-4-hydrogen-medium")).toBe("gemini-4-hydrogen");
			expect(resolveVariantAlias(provider, "gemini-4-hydrogen-xhigh")).toBe("gemini-4-hydrogen");
			expect(resolveVariantAlias(provider, "gemini-4-helium-medium")).toBe("gemini-4-helium");
		}
	});

	it("drops defaultLevel when medium is absent and self-heals stale raw budget rows on both CCA tables", () => {
		for (const table of [ANTIGRAVITY_VARIANT_COLLAPSE_TABLE, GEMINI_CLI_VARIANT_COLLAPSE_TABLE]) {
			const collapsed = collapseEffortVariants([ccaSpec("gemini-4-hydrogen-xhigh")], table);
			expect(collapsed).toHaveLength(1);
			const model = buildModel(collapsed[0]!);
			expect(model.id).toBe("gemini-4-hydrogen");
			expect(model.requestModelId).toBe("gemini-4-hydrogen-xhigh");
			expect(model.thinking?.mode).toBe("google-level");
			expect(model.thinking?.efforts).toEqual([Effort.XHigh]);
			expect(model.thinking?.defaultLevel).toBeUndefined();
			expect(model.thinking?.requiresEffort).toBe(true);
			expect(resolveReasoningSelection(model, { disabled: true })).toMatchObject({
				enabled: true,
				effort: Effort.XHigh,
				wireModelId: "gemini-4-hydrogen-xhigh",
			});
		}

		const staleCachedBudgetRows = [
			buildModel(
				ccaSpec("gemini-4-neon-medium", {
					thinking: {
						mode: "budget",
						efforts: [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High, Effort.XHigh],
					},
				}),
			),
			buildModel(
				ccaSpec("gemini-4-neon-high", {
					thinking: {
						mode: "budget",
						efforts: [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High, Effort.XHigh],
					},
				}),
			),
		];
		const healed = collapseBuiltModelVariants(staleCachedBudgetRows);
		expect(healed).toHaveLength(1);
		expect(healed[0]?.id).toBe("gemini-4-neon");
		expect(healed[0]?.thinking?.mode).toBe("google-level");
		expect(healed[0]?.thinking?.efforts).toEqual([Effort.Medium, Effort.High]);
	});
});
