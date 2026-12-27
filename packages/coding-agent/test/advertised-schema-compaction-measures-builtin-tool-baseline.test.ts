/**
 * WHY THIS SUITE EXISTS.
 *
 * Sweeps the real built-in coding-agent tool registry at run time through
 * `toolWireSchema` -> `compactAdvertisedSchema` -> every production provider adapter
 * (`adaptSchemaForStrict`, `normalizeSchemaForOpenAIResponses`,
 * `normalizeAnthropicToolSchema`, `normalizeSchemaForGoogle`, `normalizeSchemaForCCA`).
 *
 * THE CLASS CLOSED: ensures no current or newly added built-in tool suffers a schema
 * validity regression, OpenAI strict violation, strict-eligibility flip (such as
 * silently closing `resolve.extra`, `yield.result.data`, or `debug.arguments`), or wire
 * byte inflation under advertised-schema compaction.
 *
 * GAP LEFT: runs offline with deterministic byte/estimator checks (no native Rust addon
 * required in focused JS shards) and does not run live model failure-replay scoring
 * against the frozen #695 corpus.
 */

import { describe, expect, it } from "bun:test";
import { normalizeAnthropicToolSchema } from "@veyyon/ai/providers/anthropic-tool-schema";
import type { Tool } from "@veyyon/ai/types";
import {
	adaptSchemaForStrict,
	findStrictToolSchemaViolation,
	isValidJsonSchema,
	normalizeSchemaForCCA,
	normalizeSchemaForGoogle,
	normalizeSchemaForOpenAIResponses,
	toolWireSchema,
} from "@veyyon/ai/utils/schema";
import { compactAdvertisedSchema } from "@veyyon/ai/utils/schema/advertised";
import { Settings } from "../src/config/settings";
import { createTools, type ToolSession } from "../src/tools";
import { GithubTool } from "../src/tools/web/gh";

const FIXED_SETTINGS_OVERRIDES = {
	"astEdit.enabled": true,
	"ask.enabled": true,
	"bash.enabled": true,
	"browser.enabled": true,
	"checkpoint.enabled": true,
	"debug.enabled": true,
	"github.enabled": true,
	"goal.enabled": true,
	"inspect_image.enabled": true,
	"launch.enabled": true,
	"lsp.enabled": true,
	"lsp.tool": true,
	"todo.enabled": true,
	"web_search.enabled": true,
	"autolearn.enabled": true,
	"memory.backend": "mnemopi" as const,
	"tools.discoveryMode": "off" as const,
};

describe("advertised-schema compaction across every built-in coding-agent tool", () => {
	it(
		"preserves provider validity, strict-mode eligibility, and open-map semantics without inflating any built-in wire schema",
		async () => {
			const settings = Settings.isolated(FIXED_SETTINGS_OVERRIDES);
			const session: ToolSession = {
				cwd: process.cwd(),
				hasUI: true,
				settings,
				skipPythonPreflight: true,
				enableLsp: true,
				requireYieldTool: true,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
			};

			const tools = await createTools(session);
			if (!tools.some(tool => tool.name === "github")) {
				tools.push(new GithubTool(session));
			}
			expect(tools.length).toBeGreaterThanOrEqual(25);

			let totalBaselineWireBytes = 0;
			let totalCompactedWireBytes = 0;
			const reducedTools: string[] = [];

			for (const rawTool of tools) {
				const tool = rawTool as Tool;
				const baselineWire = toolWireSchema(tool);
				const baselineSnapshot = structuredClone(baselineWire);
				const compactedWire = compactAdvertisedSchema(baselineWire);

				// Compaction never mutates the cached wire schema.
				expect(baselineWire).toEqual(baselineSnapshot);
				expect(isValidJsonSchema(compactedWire)).toBe(true);

				const baseBytes = Buffer.byteLength(JSON.stringify(baselineWire), "utf8");
				const compBytes = Buffer.byteLength(JSON.stringify(compactedWire), "utf8");
				totalBaselineWireBytes += baseBytes;
				totalCompactedWireBytes += compBytes;
				expect(compBytes).toBeLessThanOrEqual(baseBytes);
				if (compBytes < baseBytes) {
					reducedTools.push(tool.name);
				}

				const strictBase = adaptSchemaForStrict(baselineWire, true);
				const strictComp = adaptSchemaForStrict(compactedWire, true);
				// Open-map tools (resolve, yield, debug, bash, launch) must never flip strict eligibility.
				expect(strictComp.strict).toBe(strictBase.strict);
				expect(isValidJsonSchema(strictComp.schema)).toBe(true);
				if (strictComp.strict) {
					expect(findStrictToolSchemaViolation(strictComp.schema)).toBeNull();
				}

				const responsesComp = normalizeSchemaForOpenAIResponses(compactedWire) as Record<string, unknown>;
				expect(isValidJsonSchema(responsesComp)).toBe(true);

				const anthropicComp = normalizeAnthropicToolSchema(compactedWire) as Record<string, unknown>;
				expect(isValidJsonSchema(anthropicComp)).toBe(true);

				const googleComp = normalizeSchemaForGoogle(compactedWire) as Record<string, unknown>;
				expect(isValidJsonSchema(googleComp)).toBe(true);

				const ccaComp = normalizeSchemaForCCA(compactedWire) as Record<string, unknown>;
				expect(isValidJsonSchema(ccaComp)).toBe(true);
			}

			// Real built-in schemas that carry ArkType duplicate union descriptions (`github`) or empty required (`yield`) shrink.
			expect(reducedTools).toContain("github");
			expect(reducedTools).toContain("yield");
			expect(totalCompactedWireBytes).toBeLessThan(totalBaselineWireBytes);

			// Open-map tools preserve `additionalProperties: true` through Anthropic normalization.
			const resolveTool = tools.find(tool => tool.name === "resolve") as Tool;
			const compactedResolve = compactAdvertisedSchema(toolWireSchema(resolveTool));
			const anthropicResolve = normalizeAnthropicToolSchema(compactedResolve) as Record<string, unknown>;
			const resolveExtra = (anthropicResolve.properties as Record<string, Record<string, unknown>>).extra!;
			expect(resolveExtra.additionalProperties).toBe(true);

			// `github.pr` keeps its description on the union while dropping the two duplicate ArkType branch copies.
			const githubTool = tools.find(tool => tool.name === "github") as Tool;
			const compactedGithub = compactAdvertisedSchema(toolWireSchema(githubTool));
			const githubPr = (compactedGithub.properties as Record<string, Record<string, unknown>>).pr!;
			expect(githubPr.description).toBe("pr number, url, or branch");
			expect(githubPr.anyOf).toEqual([{ type: "string" }, { type: "array", items: { type: "string" } }]);
		},
		{ timeout: 30_000 },
	);
});
