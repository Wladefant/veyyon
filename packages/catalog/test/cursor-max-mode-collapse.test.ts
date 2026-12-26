import { describe, expect, it } from "bun:test";
import type { ModelSpec } from "@veyyon/catalog/types";
import { CURSOR_VARIANT_COLLAPSE_TABLE, collapseEffortVariants } from "@veyyon/catalog/variant-collapse";

type CursorSpec = ModelSpec<"cursor-agent">;

function member(effort: "low" | "xhigh", cursorMaxMode?: boolean): CursorSpec {
	const id = `gpt-5.3-codex-${effort}`;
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
		...(cursorMaxMode === undefined ? {} : { cursorMaxMode }),
	};
}

function collapse(...rows: CursorSpec[]): CursorSpec {
	const models = collapseEffortVariants(rows, CURSOR_VARIANT_COLLAPSE_TABLE);
	expect(models.map(model => model.id)).toEqual(["gpt-5.3-codex"]);
	return models[0]!;
}

describe("Cursor Max Mode across effort tiers", () => {
	it("retains Max Mode when only xhigh supports it", () => {
		expect(collapse(member("low", false), member("xhigh", true)).cursorMaxMode).toBe(true);
	});

	it("preserves false and absent flags when no tier supports Max Mode", () => {
		expect(collapse(member("low", false), member("xhigh", false)).cursorMaxMode).toBe(false);
		expect(collapse(member("low"), member("xhigh"))).not.toHaveProperty("cursorMaxMode");
	});

	it("promotes a stale snapshot without mutating it and reuses unchanged snapshots", () => {
		const low = member("low", false);
		const snapshot = collapse(low, member("xhigh", false));
		const xhigh = member("xhigh", true);
		const updated = collapse(snapshot, low, xhigh);
		expect(snapshot.cursorMaxMode).toBe(false);
		expect(updated).toEqual({ ...snapshot, cursorMaxMode: true });
		expect(collapse(snapshot, low, member("xhigh", false))).toBe(snapshot);
		expect(collapse(updated, low, xhigh)).toBe(updated);
	});
});
