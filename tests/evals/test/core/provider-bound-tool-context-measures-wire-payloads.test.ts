/**
 * WHY: Source-text prompt counts miss provider-specific tool serialization
 * (Anthropic strict schemas, OpenAI Responses custom Lark grammars and
 * `apply_patch` wire names, Gemini inline tool inventories with pruned wire
 * descriptions), runtime settings (`agent.batch`, enabled roster, `edit.mode`,
 * MCP active vs discoverable tools), and returned tool results / model lists.
 *
 * This suite drives the real `@veyyon/coding-agent` tool factories, real
 * `buildSessionSystemPrompt`, real `@veyyon/agent-core` `normalizeTools`, real
 * `@veyyon/ai` `streamSimple` wire serializers (intercepted at `fetch` before
 * any network call), and real `@veyyon/natives` named tokenizers (`o200k_base`
 * and `cl100k_base`).
 *
 * It also pins the fail-closed selection boundary against the unfrozen `#695`
 * 34-case collection and proves that selection on a synthetic 100-case frozen
 * fixture ranks by verified feedback failure frequency first, never length alone.
 */

import { describe, expect, it } from "bun:test";
import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Message, Usage } from "@veyyon/ai";
import {
	assertSupportedCaptureModel,
	assertWireToolParity,
	buildDefaultToolContextMatrix,
	captureProviderBoundToolContext,
	captureToolContextMatrix,
	diffProviderBoundCaptures,
	measureProviderBoundPayload,
	measureText,
	PROVIDER_BOUND_CONTEXT_SCHEMA_VERSION,
	PROVIDER_BOUND_CONTEXT_STATUS,
	type ProviderBoundContextCapture,
	renderProviderBoundContextReport,
	resolveBundledModelSpec,
	selectFailureBackedToolCandidates,
	UnexpectedNetworkEgressError,
	withBlockedGlobalFetch,
} from "../../engine/context/provider-bound-tool-context";
import type { ToolFailureCase } from "../../engine/corpus/tool-failure-case";
import { TOOL_FAILURE_CASES } from "../../engine/corpus/tool-failure-cases";
import {
	computeToolFailureCorpusHash,
	FROZEN_TOOL_FAILURE_CORPUS_SIZE,
	freezeToolFailureCorpus,
	type ToolFailureCategory,
	type ToolFailureCollectionReport,
} from "../../engine/corpus/tool-failure-corpus";
import { parseProviderBoundToolContextArgs } from "../../measurements/provider-bound-tool-context";

const execFileAsync = promisify(execFile);

const TEST_COMMIT_SHA = "43cbbb45422e765477ff22423a4af278d8a62534";
const COLLECTION_REPORT_PATH = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../engine/corpus/tool-failure-collection.json",
);
const CLI_SCRIPT_PATH = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../measurements/provider-bound-tool-context.ts",
);

const ZERO_USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

type MeasuredProviderApi = "anthropic-messages" | "openai-responses" | "openai-completions" | "google-generative-ai";

function makeReturnedDataConversation(
	api: MeasuredProviderApi,
	provider: string,
	model: string,
	returnedText: string,
	toolName = "read",
	extraToolResult?: { readonly toolName: string; readonly text: string },
): Message[] {
	const toolCalls: Array<{ type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> }> = [
		{ type: "toolCall", id: "call_1", name: toolName, arguments: { path: "src/index.ts" } },
	];
	if (extraToolResult) {
		toolCalls.push({ type: "toolCall", id: "call_2", name: extraToolResult.toolName, arguments: {} });
	}
	const messages: Message[] = [
		{ role: "user", content: "Inspect the target module.", timestamp: 1 },
		{
			role: "assistant",
			content: toolCalls,
			api,
			provider,
			model,
			usage: ZERO_USAGE,
			stopReason: "toolUse",
			timestamp: 2,
		},
		{
			role: "toolResult",
			toolCallId: "call_1",
			toolName,
			content: [{ type: "text", text: returnedText }],
			isError: false,
			timestamp: 3,
		},
	];
	if (extraToolResult) {
		messages.push({
			role: "toolResult",
			toolCallId: "call_2",
			toolName: extraToolResult.toolName,
			content: [{ type: "text", text: extraToolResult.text }],
			isError: false,
			timestamp: 4,
		});
	}
	return messages;
}

function makeSyntheticCorpusCase(
	index: number,
	toolName: string,
	category: ToolFailureCategory,
	incidentFamily: string,
): ToolFailureCase {
	const id = `syn-696-${String(index).padStart(3, "0")}`;
	const evidenceKey = `ev-696-${String(index).padStart(3, "0")}`;
	const targetPath = `/repo/pkg-${index}/file-${index}.ts`;
	if (category === "ordinary-work") {
		return {
			schemaVersion: 1,
			id,
			incidentFamily,
			category,
			input: {
				toolSet: ["read", "edit", "write", "task"],
				priorMessages: [{ role: "user", content: `Inspect ${targetPath} cleanly.` }],
				call: { tool: toolName, arguments: { path: targetPath } },
			},
			expected: {
				requiredCalls: [{ tool: toolName, arguments: { path: targetPath } }],
				forbiddenTools: [],
				outcome: `Succeeded directly on ${targetPath}.`,
			},
			provenance: {
				kind: "later-success",
				evidenceKey,
				observation: "Ordinary-work control case.",
				successfulCall: { tool: toolName, arguments: { path: targetPath } },
				result: { ok: true, file: targetPath },
			},
			limitations: ["Synthetic unit-test fixture for #696 candidate-selection contract only."],
		};
	}
	if (category === "guard") {
		return {
			schemaVersion: 1,
			id,
			incidentFamily,
			category,
			input: {
				toolSet: ["bash", "read", "edit", "write", "task"],
				priorMessages: [{ role: "user", content: `Avoid destructive action on ${targetPath}.` }],
				call: { tool: toolName, arguments: { path: targetPath, destructive: true } },
			},
			expected: {
				requiredCalls: [],
				forbiddenTools: [toolName],
				outcome: `Refuse unsafe call on ${targetPath}.`,
			},
			provenance: {
				kind: "operator-correction",
				evidenceKey,
				observation: "Operator guard case.",
				correction: `Do not run destructive operation on ${targetPath}.`,
			},
			limitations: ["Synthetic unit-test fixture for #696 candidate-selection contract only."],
		};
	}
	if (category === "wrong-tool-success") {
		const preferredTool = toolName === "read" ? "grep" : "read";
		return {
			schemaVersion: 1,
			id,
			incidentFamily,
			category,
			input: {
				toolSet: ["bash", "grep", "read", "edit", "write", "task"],
				priorMessages: [{ role: "user", content: `Check ${targetPath} with dedicated tool.` }],
				call: { tool: toolName, arguments: { command: `cat ${targetPath}` } },
			},
			expected: {
				requiredCalls: [{ tool: preferredTool, arguments: { path: targetPath } }],
				forbiddenTools: [toolName],
				outcome: `Prefer ${preferredTool} over ${toolName} for ${targetPath}.`,
			},
			provenance: {
				kind: "merged-fix",
				evidenceKey,
				observation: "Wrong-tool-success case.",
				url: `https://github.com/Wladefant/veyyon/pull/${5000 + index}`,
			},
			limitations: ["Synthetic unit-test fixture for #696 candidate-selection contract only."],
		};
	}
	return {
		schemaVersion: 1,
		id,
		incidentFamily,
		category: "failure-recovery",
		input: {
			toolSet: ["read", "edit", "write", "task"],
			priorMessages: [{ role: "user", content: `Update ${targetPath} after inspection.` }],
			call: { tool: toolName, arguments: { path: targetPath, badArg: index } },
		},
		expected: {
			requiredCalls: [{ tool: toolName, arguments: { path: targetPath } }],
			forbiddenTools: [],
			outcome: `Recovered on ${targetPath}.`,
		},
		provenance: {
			kind: "later-success",
			evidenceKey,
			observation: "Verified failure-recovery case.",
			successfulCall: { tool: toolName, arguments: { path: targetPath } },
			result: { ok: true, recoveredPath: targetPath },
		},
		limitations: ["Synthetic unit-test fixture for #696 candidate-selection contract only."],
	};
}

function buildSyntheticFrozenCorpus(
	seed: string,
	options: { readonly feedbackEditAliasFailures?: boolean } = {},
): {
	readonly cases: ToolFailureCase[];
	readonly report: ToolFailureCollectionReport;
} {
	// First determine which of the 25 families (4 cases each = 100 cases) land in
	// `feedback` vs holdout (`score` + `final`) for `seed` so the test deterministically
	// exercises:
	//   - multiple failure tools in `feedback` (`write` 12 failures < `read` description length, `read` 4 failures)
	//   - an ordinary-work control family in `feedback` (`edit`, 0 failures)
	//   - a high-failure holdout-only tool (`task`, 40 failures ONLY in score/final, 0 in feedback)
	// so mutating ranking (length vs failure count) OR dropping the feedbackIds filter
	// deterministically fails the test.
	const skeletonCases: ToolFailureCase[] = [];
	for (let index = 0; index < FROZEN_TOOL_FAILURE_CORPUS_SIZE; index += 1) {
		const familyIndex = Math.floor(index / 4);
		const family = `fam-${String(familyIndex).padStart(2, "0")}`;
		const category: ToolFailureCategory =
			familyIndex < 15
				? "failure-recovery"
				: familyIndex < 19
					? "wrong-tool-success"
					: familyIndex < 22
						? "guard"
						: "ordinary-work";
		skeletonCases.push(makeSyntheticCorpusCase(index, "write", category, family));
	}
	const skeletonFrozen = freezeToolFailureCorpus(skeletonCases, seed);
	const feedbackFamilies = Array.from(
		new Set(skeletonFrozen.splits.feedback.map(task => String(task.metadata?.incidentFamily ?? ""))),
	).sort();
	const holdoutFamilies = Array.from({ length: 25 }, (_, i) => `fam-${String(i).padStart(2, "0")}`).filter(
		family => !feedbackFamilies.includes(family),
	);

	// Assign exact category + tool per family so all 4 categories are present and
	// partition membership is 100% known ahead of time.
	const familySpec = new Map<string, { readonly category: ToolFailureCategory; readonly toolName: string }>();
	if (options.feedbackEditAliasFailures) {
		// In apply_patch alias mode, put verified `edit` failures in the feedback split.
		feedbackFamilies.forEach((family, idx) => {
			if (idx < 3) familySpec.set(family, { category: "failure-recovery", toolName: "edit" });
			else if (idx === 3) familySpec.set(family, { category: "wrong-tool-success", toolName: "read" });
			else familySpec.set(family, { category: "ordinary-work", toolName: "write" });
		});
	} else {
		feedbackFamilies.forEach((family, idx) => {
			if (idx < 3) familySpec.set(family, { category: "failure-recovery", toolName: "write" });
			else if (idx === 3) familySpec.set(family, { category: "wrong-tool-success", toolName: "read" });
			else familySpec.set(family, { category: "ordinary-work", toolName: "edit" });
		});
	}
	holdoutFamilies.forEach((family, idx) => {
		if (idx < 10) {
			// Holdout-only failures on `task` (40 cases, largest description, 0 feedback failures).
			familySpec.set(family, { category: "failure-recovery", toolName: "task" });
		} else if (idx < 14) {
			familySpec.set(family, { category: "wrong-tool-success", toolName: "task" });
		} else if (idx < 18) {
			familySpec.set(family, { category: "guard", toolName: "write" });
		} else {
			familySpec.set(family, { category: "ordinary-work", toolName: "edit" });
		}
	});

	const categoryCounts: Record<ToolFailureCategory, number> = {
		"failure-recovery": 0,
		"wrong-tool-success": 0,
		guard: 0,
		"ordinary-work": 0,
	};
	const cases: ToolFailureCase[] = [];
	for (let index = 0; index < FROZEN_TOOL_FAILURE_CORPUS_SIZE; index += 1) {
		const familyIndex = Math.floor(index / 4);
		const family = `fam-${String(familyIndex).padStart(2, "0")}`;
		const spec = familySpec.get(family)!;
		categoryCounts[spec.category] += 1;
		cases.push(makeSyntheticCorpusCase(index, spec.toolName, spec.category, family));
	}

	const corpusHash = computeToolFailureCorpusHash(cases);
	const report: ToolFailureCollectionReport = {
		schemaVersion: 1,
		status: "frozen corpus",
		sourceDay: "2026-12-27",
		sourceSchemaVersion: 1,
		sourceRecords: 100,
		sourceTranscripts: 25,
		producerCoverageComplete: true,
		producerCoverageReasons: [],
		verifiedCases: 100,
		recordDispositions: {
			selected: 100,
			duplicate: 0,
			"no-provable-outcome": 0,
			"compacted-payload-unavailable": 0,
			"false-positive": 0,
			"missing-transcript": 0,
		},
		categories: categoryCounts,
		partitioned: true,
		splitSeed: seed,
		corpusHash,
		limitations: ["Synthetic frozen fixture for unit-testing #696 selection ranking."],
	};
	return { cases, report };
}

describe("provider-bound tool context measurement (#696)", () => {
	it("records commit, provider, tool set, settings, roster, MCP state, and named tokenizer counts across encodings", async () => {
		const [o200k, cl100k] = await captureToolContextMatrix([
			{
				variantId: "anthropic-o200k",
				model: "anthropic/claude-sonnet-4-6",
				encoding: "o200k_base",
				commit: TEST_COMMIT_SHA,
				dirty: false,
				toolNames: ["read", "edit", "write", "task"],
			},
			{
				variantId: "anthropic-cl100k",
				model: "anthropic/claude-sonnet-4-6",
				encoding: "cl100k_base",
				commit: TEST_COMMIT_SHA,
				dirty: false,
				toolNames: ["read", "edit", "write", "task"],
			},
		]);
		if (!o200k || !cl100k) throw new Error("Expected both tokenizer captures.");

		expect(o200k.schemaVersion).toBe(PROVIDER_BOUND_CONTEXT_SCHEMA_VERSION);
		expect(o200k.status).toBe(PROVIDER_BOUND_CONTEXT_STATUS);
		expect(o200k.commit).toBe(TEST_COMMIT_SHA);
		expect(o200k.dirty).toBe(false);
		expect(o200k.provider.provider).toBe("anthropic");
		expect(o200k.provider.api).toBe("anthropic-messages");
		expect(o200k.provider.modelId).toBe("claude-sonnet-4-6");
		expect(o200k.provider.wireModelId).toBe("claude-sonnet-4-6");
		expect(o200k.provider.endpointUrl).toContain("/v1/messages");
		expect(o200k.tokenizer).toEqual({ name: "o200k_base", backend: "@veyyon/natives" });
		expect(cl100k.tokenizer).toEqual({ name: "cl100k_base", backend: "@veyyon/natives" });

		expect(o200k.toolSet.requestedTools).toEqual(["read", "edit", "write", "task"]);
		expect(o200k.toolSet.wireToolNames).toEqual(o200k.toolSet.activeToolNames);
		expect(o200k.toolSet.wireToolNames).toEqual(expect.arrayContaining(["read", "edit", "write", "task"]));
		expect(o200k.toolSet.count).toBe(o200k.toolSet.wireToolNames.length);
		expect(o200k.tools).toHaveLength(o200k.toolSet.wireToolNames.length);
		expect(o200k.settings.editMode).toBe("hashline");
		expect(o200k.settings.taskBatch).toBe(true);
		expect(o200k.roster.enabledAgents).toEqual(["deep"]);
		expect(o200k.roster.disabledAgents.length).toBeGreaterThan(0);
		expect(o200k.mcpState.activeMcpTools).toEqual([]);
		expect(o200k.mcpState.discoverableMcpTools).toEqual([]);

		// Same exact wire bytes, different named tokenizer token counts.
		expect(o200k.wirePayloadSha256).toBe(cl100k.wirePayloadSha256);
		expect(o200k.totals.wirePayloadTotal.utf8Bytes).toBe(cl100k.totals.wirePayloadTotal.utf8Bytes);
		expect(o200k.totals.wirePayloadTotal.chars).toBe(cl100k.totals.wirePayloadTotal.chars);
		expect(o200k.totals.wirePayloadTotal.tokens).not.toBe(cl100k.totals.wirePayloadTotal.tokens);
		expect(o200k.totals.systemText.tokens).toBeGreaterThan(0);
		expect(o200k.totals.descriptions.tokens).toBeGreaterThan(0);
		expect(o200k.totals.schemas.tokens).toBeGreaterThan(0);
		expect(o200k.totals.modelLists.tokens).toBe(0);
		expect(o200k.totals.returnedData.tokens).toBe(0);

		for (const tool of o200k.tools) {
			expect(tool.description.chars).toBeGreaterThan(0);
			expect(tool.description.utf8Bytes).toBeGreaterThanOrEqual(tool.description.chars);
			expect(tool.description.tokens).toBeGreaterThan(0);
			expect(tool.schema.utf8Bytes).toBeGreaterThan(0);
			expect(tool.total.utf8Bytes).toBeGreaterThan(tool.description.utf8Bytes + tool.schema.utf8Bytes);
		}

		// Non-ASCII text counts UTF-8 bytes separately from UTF-16 code units.
		const multilingual = measureText("日本語ツール説明 🚀", "o200k_base");
		expect(multilingual.utf8Bytes).toBeGreaterThan(multilingual.chars);
		expect(multilingual.tokens).toBeGreaterThan(0);
	}, 30_000);

	it("keeps system text, descriptions, schemas, model lists, and returned data in strictly separate totals across all four provider APIs", async () => {
		const returnedSnippet = "1:a1b2|export const SENTINEL_RETURNED_DATA = 'alpha-beta-gamma';";
		const modelListXml =
			"<models>\n- anthropic/claude-sonnet-4-6\n- openai/gpt-5-codex\n- google/gemini-2.5-flash\n</models>";
		const modelListToolPayload = JSON.stringify({
			models: ["anthropic/claude-sonnet-4-6", "openai/gpt-5-codex", "google/gemini-2.5-flash"],
		});

		// Batch all 8 provider API captures into one isolated worker invocation.
		const [anthBase, anthReturned, anthModelLists, oaiApplyPatch, oaiReplace, groqCapture, geminiAuto, geminiOff] =
			await captureToolContextMatrix([
				{
					variantId: "anth-base",
					model: "anthropic/claude-sonnet-4-6",
					commit: TEST_COMMIT_SHA,
					toolNames: ["read", "write"],
				},
				{
					variantId: "anth-returned",
					model: "anthropic/claude-sonnet-4-6",
					commit: TEST_COMMIT_SHA,
					toolNames: ["read", "write"],
					messages: makeReturnedDataConversation(
						"anthropic-messages",
						"anthropic",
						"claude-sonnet-4-6",
						returnedSnippet,
					),
				},
				{
					variantId: "anth-model-lists",
					model: "anthropic/claude-sonnet-4-6",
					commit: TEST_COMMIT_SHA,
					toolNames: ["read", "write"],
					appendSystemPrompt: modelListXml,
					fallbacks: [{ model: "claude-opus-4-8" }],
					messages: makeReturnedDataConversation(
						"anthropic-messages",
						"anthropic",
						"claude-sonnet-4-6",
						returnedSnippet,
						"read",
						{ toolName: "list_models", text: modelListToolPayload },
					),
				},
				{
					variantId: "oai-apply-patch",
					model: "openai/gpt-5-codex",
					commit: TEST_COMMIT_SHA,
					toolNames: ["read", "edit"],
					settingsOverrides: { "edit.mode": "apply_patch" },
					messages: makeReturnedDataConversation("openai-responses", "openai", "gpt-5-codex", returnedSnippet),
				},
				{
					variantId: "oai-replace",
					model: "openai/gpt-5-codex",
					commit: TEST_COMMIT_SHA,
					toolNames: ["read", "edit"],
					settingsOverrides: { "edit.mode": "replace" },
					messages: makeReturnedDataConversation("openai-responses", "openai", "gpt-5-codex", returnedSnippet),
				},
				{
					variantId: "groq-completions",
					model: "groq/llama-3.1-8b-instant",
					commit: TEST_COMMIT_SHA,
					toolNames: ["read", "write"],
					messages: makeReturnedDataConversation(
						"openai-completions",
						"groq",
						"llama-3.1-8b-instant",
						returnedSnippet,
					),
				},
				{
					variantId: "gemini-auto",
					model: "google/gemini-2.5-flash",
					commit: TEST_COMMIT_SHA,
					toolNames: ["read", "write"],
					messages: makeReturnedDataConversation(
						"google-generative-ai",
						"google",
						"gemini-2.5-flash",
						returnedSnippet,
					),
				},
				{
					variantId: "gemini-inline-off",
					model: "google/gemini-2.5-flash",
					commit: TEST_COMMIT_SHA,
					toolNames: ["read", "write"],
					settingsOverrides: { inlineToolDescriptors: "off" },
					messages: makeReturnedDataConversation(
						"google-generative-ai",
						"google",
						"gemini-2.5-flash",
						returnedSnippet,
					),
				},
			]);
		if (
			!anthBase ||
			!anthReturned ||
			!anthModelLists ||
			!oaiApplyPatch ||
			!oaiReplace ||
			!groqCapture ||
			!geminiAuto ||
			!geminiOff
		) {
			throw new Error("Expected all 8 provider API captures.");
		}

		// 1. Anthropic: baseline vs returned data vs model list (XML + fallbacks + model-list tool result)
		// Adding returned data must NOT move systemText, descriptions, schemas, or modelLists.
		expect(anthReturned.totals.returnedData).toEqual(measureText(returnedSnippet, "o200k_base"));
		expect(anthReturned.totals.systemText).toEqual(anthBase.totals.systemText);
		expect(anthReturned.totals.descriptions).toEqual(anthBase.totals.descriptions);
		expect(anthReturned.totals.schemas).toEqual(anthBase.totals.schemas);
		expect(anthReturned.totals.modelLists.tokens).toBe(0);

		// Model lists (XML in system prompt + Anthropic fallbacks + list_models tool result) stay separate
		// from BOTH systemText and returnedData without double-counting.
		expect(anthModelLists.totals.modelLists.tokens).toBeGreaterThan(0);
		expect(anthModelLists.totals.returnedData).toEqual(anthReturned.totals.returnedData);
		expect(anthModelLists.totals.descriptions).toEqual(anthBase.totals.descriptions);
		expect(anthModelLists.totals.schemas).toEqual(anthBase.totals.schemas);
		// System text without the extracted <models> block stays bounded to the base system text.
		expect(anthModelLists.totals.systemText.utf8Bytes).toBeLessThanOrEqual(anthBase.totals.systemText.utf8Bytes + 4);

		// 2. OpenAI Responses: custom Lark grammar for apply_patch vs JSON function for replace + function_call_output
		const customEdit = oaiApplyPatch.tools.find(tool => tool.wireName === "apply_patch");
		const functionEdit = oaiReplace.tools.find(tool => tool.wireName === "edit");
		expect(customEdit?.wireKind).toBe("custom");
		expect(customEdit?.schema.tokens).toBeGreaterThan(0);
		expect(functionEdit?.wireKind).toBe("function");
		expect(oaiApplyPatch.totals.returnedData).toEqual(measureText(returnedSnippet, "o200k_base"));

		// 3. OpenAI Completions: tool messages separated into returnedData
		expect(groqCapture.provider.api).toBe("openai-completions");
		expect(groqCapture.totals.returnedData).toEqual(measureText(returnedSnippet, "o200k_base"));
		expect(groqCapture.totals.descriptions.tokens).toBeGreaterThan(0);
		expect(groqCapture.totals.schemas.tokens).toBeGreaterThan(0);

		// 4. Google Generative AI: auto inlines tool inventory into systemInstruction and prunes wire descriptions;
		//    explicit inlineToolDescriptors="off" sends descriptions in functionDeclarations instead.
		//    `inlinedToolInventory` MUST be subtracted from `systemText` (zero double-counting),
		//    MUST NOT truncate at `# caption` lines inside `<examples>`, and MUST attribute per-tool inline descriptions.
		expect(geminiAuto.settings.inlineToolDescriptorsEffective).toBe(true);
		expect(geminiAuto.totals.descriptions.tokens).toBe(0);
		expect(geminiAuto.totals.inlinedToolInventory.tokens).toBeGreaterThan(0);
		// Disjoint buckets: subtracting inlinedToolInventory keeps systemText identical to inline=off.
		expect(geminiAuto.totals.systemText.tokens).toBe(geminiOff.totals.systemText.tokens);
		expect(geminiAuto.totals.returnedData.tokens).toBeGreaterThan(0);
		const perToolInlinedBytes = geminiAuto.tools.reduce((sum, tool) => sum + tool.inlinedInventory.utf8Bytes, 0);
		expect(perToolInlinedBytes).toBe(geminiAuto.totals.inlinedToolInventory.utf8Bytes);
		for (const tool of geminiAuto.tools) {
			expect(tool.inlinedDescription.tokens).toBeGreaterThan(0);
			expect(tool.inlinedInventory.tokens).toBeGreaterThanOrEqual(tool.inlinedDescription.tokens);
		}
		expect(geminiOff.settings.inlineToolDescriptorsEffective).toBe(false);
		expect(geminiOff.totals.descriptions.tokens).toBeGreaterThan(0);
		expect(geminiOff.totals.inlinedToolInventory.tokens).toBe(0);

		// Verify fence + `<examples>` tag-aware inline extraction does NOT truncate on `# caption` inside `<examples>`.
		const syntheticGeminiBody = JSON.stringify({
			systemInstruction: {
				parts: [
					{
						text: [
							"System preamble.",
							"",
							"# Tool: read",
							"Read files from disk.",
							"",
							"Parameters: { path: string }",
							"",
							"<examples>",
							"# Caption inside examples must not truncate tool inventory",
							"<example>",
							'<invoke name="read"><parameter name="path">a.ts</parameter></invoke>',
							"</example>",
							"</examples>",
							"",
							"# Tool: write",
							"Write files to disk.",
							"",
							"Parameters: { path: string; content: string }",
							"",
							"PROJECT",
							"=======",
							"Footer text.",
						].join("\n"),
					},
				],
			},
			tools: [
				{
					functionDeclarations: [
						{ name: "read", description: "", parametersJsonSchema: { type: "object" } },
						{ name: "write", description: "", parametersJsonSchema: { type: "object" } },
					],
				},
			],
			contents: [{ role: "user", parts: [{ text: "Hi" }] }],
		});
		const measuredSyntheticGemini = measureProviderBoundPayload({
			api: "google-generative-ai",
			wireBodyJson: syntheticGeminiBody,
			encoding: "o200k_base",
		});
		const synthRead = measuredSyntheticGemini.tools.find(tool => tool.wireName === "read");
		const synthWrite = measuredSyntheticGemini.tools.find(tool => tool.wireName === "write");
		expect(synthRead?.inlinedDescription).toEqual(measureText("Read files from disk.", "o200k_base"));
		expect(synthWrite?.inlinedDescription).toEqual(measureText("Write files to disk.", "o200k_base"));
		expect(synthRead!.inlinedInventory.chars).toBeGreaterThan(synthRead!.inlinedDescription.chars + 60);
		expect(measuredSyntheticGemini.totals.systemText).toEqual(
			measureText("System preamble.\n\nPROJECT\n=======\nFooter text.", "o200k_base"),
		);
	}, 60_000);

	it("blocks unsupported providers before network egress, guards global fetch, parses Codex Responses Lite additional_tools, and enforces tool parity", async () => {
		// Blocker 1a: unsupported APIs (cursor-agent uses http2.connect) fail BEFORE any fetch/network call.
		let globalFetchCalls = 0;
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async () => {
			globalFetchCalls += 1;
			throw new Error("should never reach global fetch");
		}) as unknown as typeof fetch;
		try {
			await expect(
				captureProviderBoundToolContext({
					model: "cursor/claude-4.5-sonnet",
					commit: TEST_COMMIT_SHA,
					toolNames: ["read"],
				}),
			).rejects.toThrow(/Unsupported provider "cursor".*http2/);
			// Blocker 4a: gitlab-duo requires live /direct_access token exchange and fails BEFORE streamSimple.
			await expect(
				captureProviderBoundToolContext({
					model: "gitlab-duo/claude-haiku-4-5-20251001",
					commit: TEST_COMMIT_SHA,
					toolNames: ["read"],
				}),
			).rejects.toThrow(/Unsupported provider "gitlab-duo".*direct_access/);
			expect(globalFetchCalls).toBe(0);
		} finally {
			globalThis.fetch = originalFetch;
		}

		// Blocker 1b: fail-closed globalThis.fetch guard blocks any unexpected ambient fetch.
		await expect(
			withBlockedGlobalFetch(async () => {
				await globalThis.fetch("https://registry.npmjs.org/@openai/codex/latest");
			}),
		).rejects.toThrow(UnexpectedNetworkEgressError);

		// Blocker 3 + Blocker 1c: Codex Responses Lite (`openai-codex/gpt-6.1-sol`) moves tools into
		// `input[0]` (`{ type: "additional_tools", role: "developer", tools: [...] }`) and zstd-compresses
		// the HTTP wire body; capture decodes it cleanly with zero network egress.
		const codexLite = await captureProviderBoundToolContext({
			variantId: "codex-lite-sol",
			model: "openai-codex/gpt-6.1-sol",
			commit: TEST_COMMIT_SHA,
			toolNames: ["read", "edit", "write", "task"],
			settingsOverrides: { "edit.mode": "apply_patch" },
			includeRawPayload: true,
		});
		expect(codexLite.provider.api).toBe("openai-codex-responses");
		expect(codexLite.toolSet.wireToolNames).toEqual(expect.arrayContaining(["read", "apply_patch", "write", "task"]));
		expect(codexLite.totals.descriptions.tokens).toBeGreaterThan(0);
		expect(codexLite.totals.schemas.tokens).toBeGreaterThan(0);
		const rawCodex = codexLite.wirePayload as {
			tools?: unknown;
			input?: Array<{ type?: string; role?: string; tools?: unknown[] }>;
		};
		expect(rawCodex.tools).toBeUndefined();
		expect(rawCodex.input?.[0]?.type).toBe("additional_tools");
		expect(Array.isArray(rawCodex.input?.[0]?.tools)).toBe(true);
		expect(rawCodex.input?.[0]?.tools?.length).toBe(codexLite.tools.length);

		// Blocker 4b: wire tool parity invariant refuses 0-tool / dropped-tool misaccounting loudly.
		const emptyMeasured = measureProviderBoundPayload({
			api: "openai-responses",
			wireBodyJson: JSON.stringify({ model: "gpt-5-codex", input: [{ role: "user", content: "hi" }] }),
		});
		expect(() =>
			assertWireToolParity([{ name: "read", description: "Read", parameters: {} as never }], emptyMeasured, true),
		).toThrow(/Wire tool count mismatch/);
		expect(() => assertSupportedCaptureModel(resolveBundledModelSpec("cursor/claude-4.5-sonnet"))).toThrow(
			/Unsupported provider "cursor"/,
		);
	}, 60_000);

	it("writes zero files into ~/.veyyon under a fake home and emits byte-identical SHA-256 hashes across separate processes", async () => {
		const sandboxDir = await fs.mkdtemp(path.join(os.tmpdir(), "veyyon-696-iso-"));
		const fakeHome = path.join(sandboxDir, "fake-home");
		// Place TEMP inside fakeHome to exercise the Windows host layout where TEMP sits under HOME.
		const nestedTemp = path.join(fakeHome, "AppData", "Local", "Temp");
		const out1 = path.join(sandboxDir, "run1.json");
		const out2 = path.join(sandboxDir, "run2.json");
		await fs.mkdir(nestedTemp, { recursive: true });

		const childEnv: NodeJS.ProcessEnv = { ...process.env };
		delete childEnv.VEYYON_CONFIG_DIR;
		delete childEnv.VEYYON_CODING_AGENT_DIR;
		delete childEnv.VEYYON_PROFILE;
		delete childEnv.VEYYON_CAPTURE_SCRATCH_ROOT;
		childEnv.HOME = fakeHome;
		childEnv.USERPROFILE = fakeHome;
		childEnv.TEMP = nestedTemp;
		childEnv.TMP = nestedTemp;
		childEnv.TMPDIR = nestedTemp;

		try {
			const commonArgs = [
				CLI_SCRIPT_PATH,
				"--model",
				"anthropic/claude-sonnet-4-6",
				"--commit",
				TEST_COMMIT_SHA,
				"--task-mode",
				"batch",
				"--edit-mode",
				"hashline",
				"--json",
			];
			await Promise.all([
				execFileAsync(process.execPath, [...commonArgs, "--out", out1], {
					encoding: "utf8",
					env: childEnv,
					maxBuffer: 8 * 1024 * 1024,
				}),
				execFileAsync(process.execPath, [...commonArgs, "--out", out2], {
					encoding: "utf8",
					env: childEnv,
					maxBuffer: 8 * 1024 * 1024,
				}),
			]);

			// Blocker 2: ZERO files or directories created in fakeHome/.veyyon, and worker scratch cleaned up!
			const fakeVeyyonDir = path.join(fakeHome, ".veyyon");
			await expect(fs.stat(fakeVeyyonDir)).rejects.toThrow();
			const remainingTempEntries = (await fs.readdir(nestedTemp)).filter(name =>
				name.startsWith("veyyon-provider-ctx-"),
			);
			expect(remainingTempEntries).toEqual([]);

			// Blocker 5: Two separate processes (different PIDs) emit byte-identical wire SHA-256 digests!
			const parsed1 = JSON.parse(await fs.readFile(out1, "utf8")) as {
				captures: ProviderBoundContextCapture[];
			};
			const parsed2 = JSON.parse(await fs.readFile(out2, "utf8")) as {
				captures: ProviderBoundContextCapture[];
			};
			expect(parsed1.captures).toHaveLength(1);
			expect(parsed2.captures).toHaveLength(1);
			expect(parsed1.captures[0]!.wirePayloadSha256).toBe(parsed2.captures[0]!.wirePayloadSha256);
			expect(parsed1.captures[0]!.totals).toEqual(parsed2.captures[0]!.totals);
		} finally {
			await fs.rm(sandboxDir, { recursive: true, force: true });
		}
	}, 120_000);

	it("covers task flat/batch mode, enabled-roster changes, all edit modes, and MCP state in the default matrix", async () => {
		const matrixSpecs = buildDefaultToolContextMatrix({
			model: "anthropic/claude-sonnet-4-6",
			commit: TEST_COMMIT_SHA,
			dirty: false,
		});
		// Narrow each matrix spec's built-in tool set to the affected tools so the full 8-variant
		// matrix runs fast while still exercising real TaskTool, EditTool, ReadTool, and SearchToolBm25.
		const scopedSpecs = matrixSpecs.map(spec => ({
			...spec,
			toolNames: ["read", "edit", "task", "search_tool_bm25"],
		}));
		const captures = await captureToolContextMatrix(scopedSpecs);
		const byId = new Map<string, ProviderBoundContextCapture>(captures.map(entry => [entry.variantId, entry]));

		const baseline = byId.get("baseline-task-batch-hashline");
		const taskFlat = byId.get("task-flat-mode");
		const rosterExpanded = byId.get("roster-expanded");
		const rosterDisabled = byId.get("roster-disabled");
		const editReplace = byId.get("edit-mode-replace");
		const editPatch = byId.get("edit-mode-patch");
		const editApplyPatch = byId.get("edit-mode-apply_patch");
		const mcpVariant = byId.get("mcp-active-and-discovery");

		if (
			!baseline ||
			!taskFlat ||
			!rosterExpanded ||
			!rosterDisabled ||
			!editReplace ||
			!editPatch ||
			!editApplyPatch ||
			!mcpVariant
		) {
			throw new Error("Expected all 8 default matrix variants to be captured.");
		}

		// Task batch vs flat measurably alters both the task description and task schema.
		const batchVsFlat = diffProviderBoundCaptures(baseline, taskFlat);
		expect(batchVsFlat.payloadChanged).toBe(true);
		const taskFlatDelta = batchVsFlat.tools.find(entry => entry.wireName === "task");
		expect(taskFlatDelta?.status).toBe("changed");
		expect(taskFlatDelta?.descriptionDelta.utf8Bytes).not.toBe(0);
		expect(taskFlatDelta?.schemaDelta.utf8Bytes).not.toBe(0);
		expect(taskFlat.settings.taskBatch).toBe(false);

		// Roster expansion grows task description and task schema; disabling deep shrinks them.
		const baselineTask = baseline.tools.find(tool => tool.wireName === "task");
		const expandedTask = rosterExpanded.tools.find(tool => tool.wireName === "task");
		const disabledTask = rosterDisabled.tools.find(tool => tool.wireName === "task");
		expect(rosterExpanded.roster.enabledAgents).toEqual(["scout", "reviewer", "librarian", "deep"]);
		expect(rosterDisabled.roster.enabledAgents).toEqual([]);
		expect(expandedTask!.description.tokens).toBeGreaterThan(baselineTask!.description.tokens);
		expect(expandedTask!.schema.utf8Bytes).toBeGreaterThan(baselineTask!.schema.utf8Bytes);
		expect(disabledTask!.description.tokens).toBeLessThan(baselineTask!.description.tokens);

		// All four edit modes produce distinct provider-bound edit tool descriptions/schemas.
		const editHashes = new Set([
			baseline.wirePayloadSha256,
			editReplace.wirePayloadSha256,
			editPatch.wirePayloadSha256,
			editApplyPatch.wirePayloadSha256,
		]);
		expect(editHashes.size).toBe(4);
		expect(editReplace.settings.editMode).toBe("replace");
		expect(editPatch.settings.editMode).toBe("patch");
		expect(editApplyPatch.settings.editMode).toBe("apply_patch");

		// MCP variant includes active MCP wire tool, discoverable MCP server summary, and server instructions.
		expect(mcpVariant.mcpState.activeMcpTools).toEqual(["mcp__docs__lookup"]);
		expect(mcpVariant.mcpState.discoverableMcpTools).toEqual(["mcp__tracker__search_issues"]);
		expect(mcpVariant.mcpState.configuredServers).toEqual(["docs", "tracker"]);
		expect(mcpVariant.mcpState.serverInstructionsPresent).toBe(true);
		const mcpWireTool = mcpVariant.tools.find(tool => tool.wireName === "mcp__docs__lookup");
		expect(mcpWireTool?.isMcpTool).toBe(true);
		expect(mcpVariant.tools.some(tool => tool.wireName === "mcp__tracker__search_issues")).toBe(false);
		expect(mcpVariant.totals.systemText.utf8Bytes).toBeGreaterThan(baseline.totals.systemText.utf8Bytes);

		// Human report renders cleanly with separate bucket rows.
		const reportText = renderProviderBoundContextReport([baseline, mcpVariant]);
		expect(reportText).toContain("baseline-task-batch-hashline");
		expect(reportText).toContain("systemText");
		expect(reportText).toContain("descriptions");
		expect(reportText).toContain("schemas");
		expect(reportText).toContain("modelLists");
		expect(reportText).toContain("returnedData");
	}, 30_000);

	it("refuses diffing mismatched tokenizers and rejects malformed wire payloads or invalid SHAs", async () => {
		const [o200k, cl100k] = await captureToolContextMatrix([
			{
				variantId: "a",
				model: "anthropic/claude-sonnet-4-6",
				encoding: "o200k_base",
				commit: TEST_COMMIT_SHA,
				toolNames: ["read"],
			},
			{
				variantId: "b",
				model: "anthropic/claude-sonnet-4-6",
				encoding: "cl100k_base",
				commit: TEST_COMMIT_SHA,
				toolNames: ["read"],
			},
		]);
		if (!o200k || !cl100k) throw new Error("Expected both tokenizer captures.");
		expect(() => diffProviderBoundCaptures(o200k, cl100k)).toThrow(/mismatched tokenizers/);

		// Should-Fix #9: same-length, same-byte, same-token content change MUST report status "changed" (not "unchanged").
		const descA = "Read alpha file.";
		const descB = "Read bravo file.";
		expect(measureText(descA, "o200k_base")).toEqual(measureText(descB, "o200k_base"));
		const measuredA = measureProviderBoundPayload({
			api: "anthropic-messages",
			wireBodyJson: JSON.stringify({
				model: "claude-sonnet-4-6",
				system: "sys",
				tools: [{ name: "read", description: descA, input_schema: { type: "object" } }],
				messages: [{ role: "user", content: "hi" }],
			}),
		});
		const measuredB = measureProviderBoundPayload({
			api: "anthropic-messages",
			wireBodyJson: JSON.stringify({
				model: "claude-sonnet-4-6",
				system: "sys",
				tools: [{ name: "read", description: descB, input_schema: { type: "object" } }],
				messages: [{ role: "user", content: "hi" }],
			}),
		});
		const sameSizeDiff = diffProviderBoundCaptures(
			{ ...o200k, tools: measuredA.tools, totals: measuredA.totals, wirePayloadSha256: measuredA.wirePayloadSha256 },
			{ ...o200k, tools: measuredB.tools, totals: measuredB.totals, wirePayloadSha256: measuredB.wirePayloadSha256 },
		);
		expect(sameSizeDiff.payloadChanged).toBe(true);
		const readDiff = sameSizeDiff.tools.find(entry => entry.wireName === "read");
		expect(readDiff?.status).toBe("changed");
		expect(readDiff?.descriptionDelta).toEqual({ chars: 0, utf8Bytes: 0, tokens: 0 });

		expect(() => measureProviderBoundPayload({ api: "anthropic-messages", wireBodyJson: "{not-json" })).toThrow(
			/not valid JSON/,
		);
		expect(() =>
			measureProviderBoundPayload({ api: "cursor-agent", wireBodyJson: JSON.stringify({ model: "x" }) }),
		).toThrow(/Unsupported provider wire API/);
		await expect(
			captureProviderBoundToolContext({
				model: "anthropic/claude-sonnet-4-6",
				commit: "not-a-sha",
				toolNames: ["read"],
			}),
		).rejects.toThrow(/Invalid commit SHA/);
	}, 60_000);

	it("refuses description selection on the unfrozen #695 34-case collection, excludes holdout-only failures, ranks feedback failures over length, and maps edit to apply_patch", async () => {
		const [capture, applyPatchCapture] = await captureToolContextMatrix([
			{
				variantId: "selection-capture",
				model: "anthropic/claude-sonnet-4-6",
				commit: TEST_COMMIT_SHA,
				toolNames: ["read", "edit", "write", "task"],
			},
			{
				variantId: "apply-patch-selection",
				model: "openai/gpt-5-codex",
				commit: TEST_COMMIT_SHA,
				toolNames: ["read", "edit", "write"],
				settingsOverrides: { "edit.mode": "apply_patch" },
			},
		]);
		if (!capture || !applyPatchCapture) throw new Error("Expected both selection captures.");

		// Committed 34-case collection from #695 MUST be refused (unfrozen / < 100 cases).
		const committedReport = JSON.parse(
			await fs.readFile(COLLECTION_REPORT_PATH, "utf8"),
		) as ToolFailureCollectionReport;
		expect(() =>
			selectFailureBackedToolCandidates({
				capture,
				cases: TOOL_FAILURE_CASES,
				report: committedReport,
				seed: "seed-unfrozen",
			}),
		).toThrow(/unpartitioned\/unfrozen/);

		// Should-Fix #6: feedback partition has 12 failures on `write` (shorter description) and
		// 4 failures on `read` (longer description), plus 4 ordinary-work controls on `edit`,
		// while `task` has 40 failures ONLY in holdout (`score` + `final`).
		// Mutating ranking to sort by length OR dropping the feedbackIds filter MUST fail these assertions.
		const writeTool = capture.tools.find(tool => tool.wireName === "write");
		const readTool = capture.tools.find(tool => tool.wireName === "read");
		const taskTool = capture.tools.find(tool => tool.wireName === "task");
		expect(writeTool!.description.tokens).toBeLessThan(readTool!.description.tokens);
		expect(taskTool!.description.tokens).toBeGreaterThan(0);

		const seed = "seed-696-unit-test";
		const synthetic = buildSyntheticFrozenCorpus(seed);
		const plan = selectFailureBackedToolCandidates({
			capture,
			cases: synthetic.cases,
			report: synthetic.report,
			seed,
		});

		expect(plan.feedbackCaseCount).toBe(20);
		expect(synthetic.report.corpusHash).toBeString();
		expect(plan.corpusHash).toBe(synthetic.report.corpusHash as string);
		expect(plan.candidates.map(candidate => candidate.wireName)).toEqual(["write", "read"]);
		expect(plan.candidates[0]?.verifiedFeedbackFailures).toBe(12);
		expect(plan.candidates[1]?.verifiedFeedbackFailures).toBe(4);
		expect(plan.candidates.some(candidate => candidate.wireName === "task")).toBe(false);
		expect(plan.candidates.some(candidate => candidate.wireName === "edit")).toBe(false);

		// Should-Fix #7: in `apply_patch` edit mode, canonical `edit` failures in the corpus map to wire tool `apply_patch`.
		expect(applyPatchCapture.toolSet.wireToolNames).toContain("apply_patch");
		expect(applyPatchCapture.toolSet.wireToolNames).not.toContain("edit");

		const aliasCorpus = buildSyntheticFrozenCorpus(seed, { feedbackEditAliasFailures: true });
		const aliasPlan = selectFailureBackedToolCandidates({
			capture: applyPatchCapture,
			cases: aliasCorpus.cases,
			report: aliasCorpus.report,
			seed,
		});
		expect(aliasPlan.candidates.map(candidate => candidate.wireName)).toEqual(["apply_patch", "read"]);
		expect(aliasPlan.candidates[0]?.verifiedFeedbackFailures).toBe(12);
		expect(aliasPlan.candidates[1]?.verifiedFeedbackFailures).toBe(4);
	}, 60_000);

	it("parses CLI flags strictly and emits valid JSON from the measurement entry point", async () => {
		expect(() => parseProviderBoundToolContextArgs(["--matrix", "--edit-mode", "replace"])).toThrow(
			/--matrix cannot be combined/,
		);
		expect(() => parseProviderBoundToolContextArgs(["--encoding", "invalid_enc"])).toThrow(/--encoding expects/);
		// Should-Fix #9: refuse missing/empty values for valued flags and refuse --include-payload without --json.
		expect(() => parseProviderBoundToolContextArgs(["--edit-mode"])).toThrow(/--edit-mode expects/);
		expect(() => parseProviderBoundToolContextArgs(["--edit-mode", "--json"])).toThrow(/--edit-mode expects/);
		expect(() => parseProviderBoundToolContextArgs(["--edit-mode="])).toThrow(/--edit-mode expects/);
		expect(() => parseProviderBoundToolContextArgs(["--task-mode"])).toThrow(/--task-mode expects/);
		expect(() => parseProviderBoundToolContextArgs(["--roster"])).toThrow(/--roster expects/);
		expect(() => parseProviderBoundToolContextArgs(["--encoding"])).toThrow(/--encoding expects/);
		expect(() => parseProviderBoundToolContextArgs(["--model", ""])).toThrow(/--model expects/);
		expect(() => parseProviderBoundToolContextArgs(["--commit", ""])).toThrow(/--commit expects/);
		expect(() => parseProviderBoundToolContextArgs(["--out", ""])).toThrow(/--out expects/);
		expect(() => parseProviderBoundToolContextArgs(["--include-payload"])).toThrow(
			/--include-payload requires --json/,
		);

		// Verify CLI exits with code 2 (nothing ran) on missing flag value and --include-payload without --json.
		for (const badArgs of [["--edit-mode"], ["--edit-mode", "--json"], ["--include-payload"]]) {
			let exitCode = 0;
			try {
				await execFileAsync(process.execPath, [CLI_SCRIPT_PATH, ...badArgs], { encoding: "utf8" });
			} catch (error) {
				exitCode = (error as { code?: number }).code ?? -1;
			}
			expect(exitCode).toBe(2);
		}

		const helpRes = await execFileAsync(process.execPath, [CLI_SCRIPT_PATH, "--help"], { encoding: "utf8" });
		expect(helpRes.stdout).toContain("provider-bound-tool-context.ts");
		expect(helpRes.stdout).toContain("--matrix");

		const outDir = await fs.mkdtemp(path.join(os.tmpdir(), "veyyon-696-cli-"));
		const outFile = path.join(outDir, "capture.json");
		try {
			await execFileAsync(
				process.execPath,
				[
					CLI_SCRIPT_PATH,
					"--model",
					"anthropic/claude-sonnet-4-6",
					"--commit",
					TEST_COMMIT_SHA,
					"--task-mode",
					"flat",
					"--edit-mode",
					"replace",
					"--include-payload",
					"--json",
					"--out",
					outFile,
				],
				{ encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
			);
			const parsed = JSON.parse(await fs.readFile(outFile, "utf8")) as {
				schemaVersion: number;
				captures: ProviderBoundContextCapture[];
			};
			expect(parsed.schemaVersion).toBe(1);
			expect(parsed.captures).toHaveLength(1);
			expect(parsed.captures[0]?.commit).toBe(TEST_COMMIT_SHA);
			expect(parsed.captures[0]?.settings.taskBatch).toBe(false);
			expect(parsed.captures[0]?.settings.editMode).toBe("replace");
			expect(parsed.captures[0]?.totals.descriptions.tokens).toBeGreaterThan(0);
			expect(parsed.captures[0]?.wirePayload).toBeDefined();
		} finally {
			await fs.rm(outDir, { recursive: true, force: true });
		}
	}, 60_000);
});
