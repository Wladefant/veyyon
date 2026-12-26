import { describe, expect, it } from "bun:test";
import { buildModel } from "@veyyon/catalog/build";
import { Effort } from "@veyyon/catalog/effort";
import { resolveWireModelId } from "@veyyon/catalog/model-thinking";
import type { ModelSpec } from "@veyyon/catalog/types";
import {
	CURSOR_VARIANT_COLLAPSE_TABLE,
	collapseEffortVariants,
	resolveVariantAlias,
} from "@veyyon/catalog/variant-collapse";

function member(id: string): ModelSpec<"cursor-agent"> {
	return {
		id,
		name: id,
		api: "cursor-agent",
		provider: "cursor",
		baseUrl: "https://example.test",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 8192,
	};
}

describe("Cursor Grok effort tiers", () => {
	for (const version of ["4.5", "4.6"]) {
		const base = `cursor-grok-${version}`;
		const efforts = [Effort.Low, Effort.Medium, Effort.High];
		if (version === "4.6") efforts.push(Effort.XHigh);
		it(`keeps standard and fast ${version} routes and aliases separate`, () => {
			const rows = ["", "-fast"].flatMap(suffix => efforts.map(effort => member(`${base}-${effort}${suffix}`)));
			const models = collapseEffortVariants(rows, CURSOR_VARIANT_COLLAPSE_TABLE);
			expect(models.map(model => model.id)).toEqual([base, `${base}-fast`]);
			for (const row of models) {
				const suffix = row.id.slice(base.length);
				const model = buildModel(row);
				expect(model.reasoning).toBe(true);
				expect(model.thinking?.efforts).toEqual(efforts);
				expect(resolveWireModelId(model, undefined)).toBe(`${base}-medium${suffix}`);
				for (const effort of efforts) {
					const wire = `${base}-${effort}${suffix}`;
					expect(resolveWireModelId(model, effort)).toBe(wire);
					expect(resolveVariantAlias("cursor", wire)).toBe(row.id);
				}
			}
		});

		it(`uses only live ${version} tiers with or without a cached model`, () => {
			const cached = collapseEffortVariants(
				efforts.map(effort => member(`${base}-${effort}`)),
				CURSOR_VARIANT_COLLAPSE_TABLE,
			);
			const live = [member(`${base}-high`), member(`${base}-low`)];
			for (const rows of [live, [...cached, ...live]]) {
				const models = collapseEffortVariants(rows, CURSOR_VARIANT_COLLAPSE_TABLE);
				expect(models).toHaveLength(1);
				const model = buildModel(models[0]!);
				expect(model.id).toBe(base);
				expect(model.thinking?.efforts).toEqual([Effort.Low, Effort.High]);
				expect(resolveWireModelId(model, undefined)).toBe(`${base}-low`);
				expect(resolveWireModelId(model, Effort.Medium)).toBe(`${base}-low`);
				expect(resolveWireModelId(model, Effort.High)).toBe(`${base}-high`);
			}
		});
	}
});
