/**
 * Reproducible provider-bound schema baseline & token-delta benchmark for #697.
 *
 * Measures the fixed built-in Veyyon tool set (all built-in tools enabled under
 * deterministic isolated settings) plus a representative ArkType tagged-union /
 * optional-null / safe-integer workload before and after `compactAdvertisedSchema`,
 * using the named tiktoken encoders (`o200k_base` and `cl100k_base`) embedded in
 * `@veyyon/natives`.
 *
 * Run from the repository root:
 *   bun packages/coding-agent/bench/advertised-schema-compaction.bench.ts
 *   bun packages/coding-agent/bench/advertised-schema-compaction.bench.ts --json
 */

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
import { type } from "@veyyon/ai/utils/schema/arktype";
import { countTokens, Encoding } from "@veyyon/natives";
import { Settings } from "../src/config/settings";
import { createTools, type ToolSession } from "../src/tools";
import { GithubTool } from "../src/tools/web/gh";

type ProviderName = "wire" | "openaiStrict" | "openaiResponses" | "anthropic" | "google" | "cca";

interface ProviderMetrics {
	readonly baselineBytes: number;
	readonly compactedBytes: number;
	readonly deltaBytes: number;
	readonly baselineO200k: number;
	readonly compactedO200k: number;
	readonly deltaO200k: number;
	readonly baselineCl100k: number;
	readonly compactedCl100k: number;
	readonly deltaCl100k: number;
	readonly strictBaseline?: boolean;
	readonly strictCompacted?: boolean;
	readonly validCompacted: boolean;
	readonly strictViolation: string | null;
}

interface ToolRow {
	readonly name: string;
	readonly providers: Record<ProviderName, ProviderMetrics>;
}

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

function measurePair(
	baseline: Record<string, unknown>,
	compacted: Record<string, unknown>,
	strictMeta?: { baseline: boolean; compacted: boolean },
): ProviderMetrics {
	const baseJson = JSON.stringify(baseline);
	const compJson = JSON.stringify(compacted);
	const baselineO200k = countTokens(baseJson, Encoding.O200kBase);
	const compactedO200k = countTokens(compJson, Encoding.O200kBase);
	const baselineCl100k = countTokens(baseJson, Encoding.Cl100kBase);
	const compactedCl100k = countTokens(compJson, Encoding.Cl100kBase);
	return {
		baselineBytes: Buffer.byteLength(baseJson, "utf8"),
		compactedBytes: Buffer.byteLength(compJson, "utf8"),
		deltaBytes: Buffer.byteLength(compJson, "utf8") - Buffer.byteLength(baseJson, "utf8"),
		baselineO200k,
		compactedO200k,
		deltaO200k: compactedO200k - baselineO200k,
		baselineCl100k,
		compactedCl100k,
		deltaCl100k: compactedCl100k - baselineCl100k,
		strictBaseline: strictMeta?.baseline,
		strictCompacted: strictMeta?.compacted,
		validCompacted: isValidJsonSchema(compacted),
		strictViolation: strictMeta?.compacted ? findStrictToolSchemaViolation(compacted) : null,
	};
}

function measureTool(tool: Tool): ToolRow {
	const wireBase = toolWireSchema(tool);
	const wireComp = compactAdvertisedSchema(wireBase);

	const strictBase = adaptSchemaForStrict(wireBase, true);
	const strictComp = adaptSchemaForStrict(wireComp, true);

	const respBase = normalizeSchemaForOpenAIResponses(wireBase) as Record<string, unknown>;
	const respComp = normalizeSchemaForOpenAIResponses(wireComp) as Record<string, unknown>;

	const anthBase = normalizeAnthropicToolSchema(wireBase) as Record<string, unknown>;
	const anthComp = normalizeAnthropicToolSchema(wireComp) as Record<string, unknown>;

	const googleBase = normalizeSchemaForGoogle(wireBase) as Record<string, unknown>;
	const googleComp = normalizeSchemaForGoogle(wireComp) as Record<string, unknown>;

	const ccaBase = normalizeSchemaForCCA(wireBase) as Record<string, unknown>;
	const ccaComp = normalizeSchemaForCCA(wireComp) as Record<string, unknown>;

	return {
		name: tool.name,
		providers: {
			wire: measurePair(wireBase, wireComp),
			openaiStrict: measurePair(strictBase.schema, strictComp.schema, {
				baseline: strictBase.strict,
				compacted: strictComp.strict,
			}),
			openaiResponses: measurePair(respBase, respComp),
			anthropic: measurePair(anthBase, anthComp),
			google: measurePair(googleBase, googleComp),
			cca: measurePair(ccaBase, ccaComp),
		},
	};
}

function sumProvider(rows: readonly ToolRow[], provider: ProviderName): ProviderMetrics {
	let baselineBytes = 0;
	let compactedBytes = 0;
	let baselineO200k = 0;
	let compactedO200k = 0;
	let baselineCl100k = 0;
	let compactedCl100k = 0;
	let validCompacted = true;
	let strictViolation: string | null = null;

	for (const row of rows) {
		const m = row.providers[provider];
		baselineBytes += m.baselineBytes;
		compactedBytes += m.compactedBytes;
		baselineO200k += m.baselineO200k;
		compactedO200k += m.compactedO200k;
		baselineCl100k += m.baselineCl100k;
		compactedCl100k += m.compactedCl100k;
		validCompacted &&= m.validCompacted;
		if (strictViolation === null && m.strictViolation !== null) {
			strictViolation = `${row.name}:${m.strictViolation}`;
		}
	}

	return {
		baselineBytes,
		compactedBytes,
		deltaBytes: compactedBytes - baselineBytes,
		baselineO200k,
		compactedO200k,
		deltaO200k: compactedO200k - baselineO200k,
		baselineCl100k,
		compactedCl100k,
		deltaCl100k: compactedCl100k - baselineCl100k,
		validCompacted,
		strictViolation,
	};
}

function buildRepresentativeArkTypeTools(): Tool[] {
	const actionTarget = type({
		"+": "reject",
		kind: "'url'",
		url: type("string").describe("target URL"),
		"timeoutMs?": "number.safe",
	})
		.or(
			type({
				"+": "reject",
				kind: "'issue'",
				number: type("number.integer >= 1").describe("issue number"),
				repo: type("string").describe("owner/repo"),
			}),
		)
		.or(
			type({
				"+": "reject",
				kind: "'commit'",
				sha: type("string").describe("commit SHA"),
				repo: type("string").describe("owner/repo"),
			}),
		);

	return [
		{
			name: "sample_tagged_action",
			description: "representative ArkType tagged-union + optional-null + safe-integer tool",
			parameters: type({
				"+": "reject",
				"threadId?": "string | null",
				beforeRunId: "string | null",
				"limit?": "number.safe",
				"target?": actionTarget.or("null").describe("target selector"),
				requiredTarget: actionTarget,
			}),
		},
	];
}

async function main(): Promise<void> {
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

	const builtinTools = await createTools(session);
	if (!builtinTools.some(tool => tool.name === "github")) {
		builtinTools.push(new GithubTool(session));
	}
	const builtinRows = builtinTools.map(tool => measureTool(tool as Tool));
	const sampleRows = buildRepresentativeArkTypeTools().map(measureTool);

	const providers: readonly ProviderName[] = ["wire", "openaiStrict", "openaiResponses", "anthropic", "google", "cca"];
	const builtinTotals = Object.fromEntries(
		providers.map(provider => [provider, sumProvider(builtinRows, provider)]),
	) as Record<ProviderName, ProviderMetrics>;
	const sampleTotals = Object.fromEntries(
		providers.map(provider => [provider, sumProvider(sampleRows, provider)]),
	) as Record<ProviderName, ProviderMetrics>;

	const report = {
		tokenizers: ["tiktoken-rs/o200k_base", "tiktoken-rs/cl100k_base"],
		builtinToolCount: builtinRows.length,
		builtinToolNames: builtinRows.map(row => row.name),
		builtinRows,
		builtinTotals,
		representativeRows: sampleRows,
		representativeTotals: sampleTotals,
	};

	if (process.argv.includes("--json")) {
		console.log(JSON.stringify(report, null, 2));
		return;
	}

	console.log(`Tokenizer: tiktoken-rs o200k_base (primary) & cl100k_base`);
	console.log(`Fixed built-in tool set (${builtinRows.length} tools): ${report.builtinToolNames.join(", ")}`);
	console.log("\n=== Built-in tool set — provider totals ===");
	for (const provider of providers) {
		const t = builtinTotals[provider];
		console.log(
			`${provider.padEnd(16)} bytes=${t.baselineBytes}->${t.compactedBytes} (${t.deltaBytes >= 0 ? "+" : ""}${t.deltaBytes})  o200k=${t.baselineO200k}->${t.compactedO200k} (${t.deltaO200k >= 0 ? "+" : ""}${t.deltaO200k})  cl100k=${t.baselineCl100k}->${t.compactedCl100k} (${t.deltaCl100k >= 0 ? "+" : ""}${t.deltaCl100k})  valid=${t.validCompacted}  violation=${t.strictViolation ?? "none"}`,
		);
	}

	console.log("\n=== Per-tool wire & OpenAI-strict breakdown ===");
	for (const row of builtinRows) {
		const w = row.providers.wire;
		const s = row.providers.openaiStrict;
		console.log(
			`${row.name.padEnd(18)} wireBytes=${String(w.baselineBytes).padStart(4)}->${String(w.compactedBytes).padStart(4)} (${w.deltaBytes >= 0 ? "+" : ""}${w.deltaBytes})  wireO200k=${String(w.baselineO200k).padStart(4)}->${String(w.compactedO200k).padStart(4)} (${w.deltaO200k >= 0 ? "+" : ""}${w.deltaO200k})  strict=${s.strictBaseline}->${s.strictCompacted}  strictO200k=${String(s.baselineO200k).padStart(4)}->${String(s.compactedO200k).padStart(4)} (${s.deltaO200k >= 0 ? "+" : ""}${s.deltaO200k})`,
		);
	}

	console.log("\n=== Representative ArkType tagged-union workload ===");
	for (const provider of providers) {
		const t = sampleTotals[provider];
		console.log(
			`${provider.padEnd(16)} bytes=${t.baselineBytes}->${t.compactedBytes} (${t.deltaBytes >= 0 ? "+" : ""}${t.deltaBytes})  o200k=${t.baselineO200k}->${t.compactedO200k} (${t.deltaO200k >= 0 ? "+" : ""}${t.deltaO200k})  cl100k=${t.baselineCl100k}->${t.compactedCl100k} (${t.deltaCl100k >= 0 ? "+" : ""}${t.deltaCl100k})  valid=${t.validCompacted}`,
		);
	}
}

await main();
