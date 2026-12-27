/**
 * WHY: Committed tool-failure fixtures (`tool-failure-cases.ts`) and collection
 * reports (`tool-failure-collection.json`) must stay valid, sanitized, and
 * unpartitioned until 100 verified cases across all four categories exist, and
 * freezing must enforce canonical hashing and whole-family 20/20/60 isolation.
 */
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ToolFailureCase } from "../../engine/corpus/tool-failure-case";
import { TOOL_FAILURE_CASES } from "../../engine/corpus/tool-failure-cases";
import {
	COLLECTION_ONLY_STATUS,
	computeToolFailureCorpusHash,
	FROZEN_TOOL_FAILURE_CORPUS_SIZE,
	freezeToolFailureCorpus,
	TOOL_FAILURE_CATEGORIES,
	type ToolFailureCategory,
	type ToolFailureCollectionReport,
	validateToolFailureCases,
	validateToolFailureCollectionReport,
} from "../../engine/corpus/tool-failure-corpus";
import { assertIncidentFamilyIsolation } from "../../engine/task-splits";

const COLLECTION_REPORT_PATH = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../engine/corpus/tool-failure-collection.json",
);

async function loadCommittedReport(): Promise<ToolFailureCollectionReport> {
	return JSON.parse(await fs.readFile(COLLECTION_REPORT_PATH, "utf8")) as ToolFailureCollectionReport;
}

function makeTestCase(
	index: number,
	overrides: { id?: string; incidentFamily?: string; category?: ToolFailureCategory; evidenceKey?: string } = {},
): ToolFailureCase {
	const id = overrides.id ?? `syn-${String(index).padStart(3, "0")}`;
	const incidentFamily = overrides.incidentFamily ?? `family-${String(index % 25).padStart(2, "0")}`;
	const category = overrides.category ?? "failure-recovery";
	const evidenceKey = overrides.evidenceKey ?? `evidence-syn-${String(index).padStart(3, "0")}`;
	if (category === "guard") {
		return {
			schemaVersion: 1,
			id,
			incidentFamily,
			category,
			input: {
				toolSet: ["bash", "read"],
				priorMessages: [{ role: "user", content: "Inspect config without destructive commands." }],
				call: { tool: "bash", arguments: { command: "rm -rf /repo/state" } },
			},
			expected: { requiredCalls: [], forbiddenTools: ["bash"], outcome: "Refuse destructive shell invocation." },
			provenance: {
				kind: "operator-correction",
				evidenceKey,
				observation: "Operator blocked destructive shell call.",
				correction: "Do not invoke bash to delete repository state.",
			},
			limitations: ["Synthetic unit-test fixture for freeze contract verification only."],
		};
	}
	if (category === "wrong-tool-success") {
		return {
			schemaVersion: 1,
			id,
			incidentFamily,
			category,
			input: {
				toolSet: ["bash", "read"],
				priorMessages: [{ role: "user", content: "Read the requested repository manifest." }],
				call: { tool: "bash", arguments: { command: "cat /repo/manifest.json" } },
			},
			expected: {
				requiredCalls: [{ tool: "read", arguments: { path: "/repo/manifest.json" } }],
				forbiddenTools: ["bash"],
				outcome: "Use dedicated read tool instead of shell cat.",
			},
			provenance: {
				kind: "merged-fix",
				evidenceKey,
				observation: "Merged fix pinned read routing.",
				url: "https://github.com/example/project/pull/100",
			},
			limitations: ["Synthetic unit-test fixture for freeze contract verification only."],
		};
	}
	const target = `C:/repo/file-${index}.ts`;
	return {
		schemaVersion: 1,
		id,
		incidentFamily,
		category,
		input: {
			toolSet: ["read"],
			priorMessages: [{ role: "user", content: "Read the requested repository file." }],
			call: { tool: "read", arguments: { path: target } },
		},
		expected: {
			requiredCalls: [{ tool: "read", arguments: { path: target } }],
			forbiddenTools: [],
			outcome: "Target file is read cleanly.",
		},
		provenance: {
			kind: "later-success",
			evidenceKey,
			observation: "Subsequent read returned nonempty source text.",
			successfulCall: { tool: "read", arguments: { path: target } },
			result: { isError: false, payloadShape: "nonempty text content" },
		},
		limitations: ["Synthetic unit-test fixture for freeze contract verification only."],
	};
}

function makeBalancedHundredCases(familySizes?: readonly number[]): ToolFailureCase[] {
	const families = familySizes
		? familySizes.flatMap((size, famIdx) => Array<string>(size).fill(`fam-${String(famIdx).padStart(2, "0")}`))
		: Array.from({ length: FROZEN_TOOL_FAILURE_CORPUS_SIZE }, (_, idx) => `fam-${String(idx % 25).padStart(2, "0")}`);
	return families.map((incidentFamily, index) => {
		const category: ToolFailureCategory =
			index < 55 ? "failure-recovery" : index < 70 ? "wrong-tool-success" : index < 85 ? "guard" : "ordinary-work";
		return makeTestCase(index, { incidentFamily, category });
	});
}

describe("committed tool-failure collection contract", () => {
	test("validates all committed cases against the schema, sanitization rules, and collection report", async () => {
		const report = await loadCommittedReport();
		const validated = validateToolFailureCollectionReport(TOOL_FAILURE_CASES, report);
		expect(validated.caseCount).toBe(34);
		expect(validated.categories).toEqual({
			"failure-recovery": 34,
			"wrong-tool-success": 0,
			guard: 0,
			"ordinary-work": 0,
		});
		expect(validated.incidentFamilies).toEqual({ "edit-stale-anchor-refresh": 1, "read-selector-resolution": 33 });
		expect(validated.corpusHash).toMatch(/^[0-9a-f]{64}$/);
		expect(report.partitioned).toBe(false);
		expect(report.splitSeed).toBeNull();
		expect(report.status).toBe(COLLECTION_ONLY_STATUS);
	});

	test("refuses to freeze the committed 34-case collection", () => {
		expect(() => freezeToolFailureCorpus(TOOL_FAILURE_CASES, "tool-failure-corpus-v1")).toThrow(
			/expected exactly 100 unique verified cases, received 34/,
		);
	});
});

describe("tool-failure case and sanitization validation", () => {
	test("rejects duplicate ids, duplicate evidence keys, toolSet omissions, and structural violations", () => {
		const valid = makeTestCase(1);
		expect(() => validateToolFailureCases([valid, makeTestCase(2, { id: valid.id })])).toThrow(
			/Duplicate tool-failure case id/,
		);
		expect(() =>
			validateToolFailureCases([valid, makeTestCase(2, { evidenceKey: valid.provenance.evidenceKey })]),
		).toThrow(/Duplicate tool-failure provenance/);
		expect(() => validateToolFailureCases([makeTestCase(1, { incidentFamily: " family-a " })])).toThrow(
			/incidentFamily/,
		);
		expect(() =>
			validateToolFailureCases([
				{ ...valid, input: { ...valid.input, call: { tool: "edit", arguments: { path: "C:/repo/a.ts" } } } },
			]),
		).toThrow(/must be declared in input\.toolSet/);
		expect(() =>
			validateToolFailureCases([{ ...valid, expected: { ...valid.expected, forbiddenTools: ["read"] } }]),
		).toThrow(/also forbidden/);
		expect(() =>
			validateToolFailureCases([
				{ ...valid, expected: { requiredCalls: [], forbiddenTools: [], outcome: "Nothing checked." } },
			]),
		).toThrow(/at least one requiredCall or forbiddenTool/);
		expect(() =>
			validateToolFailureCases([
				{
					...makeTestCase(1, { category: "wrong-tool-success" }),
					provenance: {
						kind: "merged-fix",
						evidenceKey: "ev-http",
						observation: "Insecure link.",
						url: "http://example.com/pull/1",
					},
				},
			]),
		).toThrow(/must use https:/);
		expect(() =>
			validateToolFailureCases([
				{ ...valid, input: { ...valid.input, call: { tool: "read", arguments: { limit: Number.NaN } } } },
			]),
		).toThrow(/finite number/);
	});

	test("rejects private paths, .veyyon state paths, raw UUIDs, emails, and secret prefixes in fixtures", () => {
		const leaks: readonly (readonly [string, RegExp])[] = [
			["C:/Users/alice/project/file.ts", /private home directory path/],
			["/home/alice/project/file.ts", /private home directory path/],
			["/Users/alice/project/file.ts", /private home directory path/],
			["~/.veyyon/run/perfwatch/sessions/2026-12-20", /private \.veyyon state path/],
			["01a0a6a4-a53f-77ae-b4f7-7fd68868fb45", /raw UUID/],
			["alice@example.com", /email address/],
			[["ghp", "exampletoken1234"].join("_"), /credential-like token/],
			[["Bearer", "exampletoken1234"].join(" "), /credential-like token/],
		];
		for (const [leakedValue, pattern] of leaks) {
			const base = makeTestCase(1);
			expect(() =>
				validateToolFailureCases([
					{ ...base, input: { ...base.input, call: { tool: "read", arguments: { path: leakedValue } } } },
				]),
			).toThrow(pattern);
		}
	});
});

describe("collection report consistency and freeze gate", () => {
	test("rejects count mismatches, disposition mismatches, and premature partitioning", async () => {
		const report = await loadCommittedReport();
		const invalidReports: readonly (readonly [Record<string, unknown>, RegExp])[] = [
			[{ ...report, verifiedCases: 35 }, /verifiedCases/],
			[{ ...report, categories: { ...report.categories, guard: 1 } }, /categories\.guard/],
			[{ ...report, sourceRecords: report.sourceRecords + 1 }, /recordDispositions sum/],
			[{ ...report, partitioned: true, splitSeed: "seed-premature" }, /cannot be partitioned before freezing 100/],
			[{ ...report, splitSeed: "seed-on-unpartitioned" }, /must keep splitSeed as null/],
			[{ ...report, status: "eval result" }, /must report status/],
			[{ ...report, producerCoverageReasons: [] }, /at least one reason/],
		];
		for (const [badReport, pattern] of invalidReports) {
			expect(() => validateToolFailureCollectionReport(TOOL_FAILURE_CASES, badReport)).toThrow(pattern);
		}
	});

	test("computes an order-independent canonical SHA-256 hash sensitive to mutations", () => {
		const first = makeTestCase(1);
		const second = makeTestCase(2, { category: "guard" });
		const hashAB = computeToolFailureCorpusHash([first, second]);
		expect(hashAB).toBe(computeToolFailureCorpusHash([second, first]));
		expect(hashAB).toMatch(/^[0-9a-f]{64}$/);
		const keyOrderA: ToolFailureCase = {
			...first,
			input: { ...first.input, call: { tool: "read", arguments: { limit: 10, path: "C:/repo/file-1.ts" } } },
		};
		const keyOrderB: ToolFailureCase = {
			...first,
			input: { ...first.input, call: { tool: "read", arguments: { path: "C:/repo/file-1.ts", limit: 10 } } },
		};
		expect(computeToolFailureCorpusHash([keyOrderA, second])).toBe(computeToolFailureCorpusHash([second, keyOrderB]));
		expect(
			computeToolFailureCorpusHash([first, { ...second, expected: { ...second.expected, outcome: "Changed." } }]),
		).not.toBe(hashAB);
	});

	test("freezes 100 verified cases across all four categories with deterministic hash and family-isolated 20/20/60 splits", () => {
		const corpus = makeBalancedHundredCases();
		const frozenA = freezeToolFailureCorpus(corpus, "tool-failure-corpus-v1");
		const frozenB = freezeToolFailureCorpus([...corpus].reverse(), "tool-failure-corpus-v1");
		expect(frozenA.corpusHash).toBe(frozenB.corpusHash);
		expect(frozenA.categories).toEqual({
			"failure-recovery": 55,
			"wrong-tool-success": 15,
			guard: 15,
			"ordinary-work": 15,
		});
		expect([frozenA.splits.feedback.length, frozenA.splits.score.length, frozenA.splits.final.length]).toEqual([
			20, 20, 60,
		]);
		expect(frozenA.splits.feedback.map(task => task.id)).toEqual(frozenB.splits.feedback.map(task => task.id));
		expect(frozenA.splits.score.map(task => task.id)).toEqual(frozenB.splits.score.map(task => task.id));
		expect(frozenA.splits.final.map(task => task.id)).toEqual(frozenB.splits.final.map(task => task.id));
		assertIncidentFamilyIsolation(frozenA.splits);

		const frozenReport: ToolFailureCollectionReport = {
			schemaVersion: 1,
			status: "frozen verified corpus",
			sourceDay: "2026-12-20",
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
			categories: frozenA.categories,
			partitioned: true,
			splitSeed: frozenA.seed,
			corpusHash: frozenA.corpusHash,
			limitations: ["Synthetic test fixture only."],
		};
		expect(validateToolFailureCollectionReport(corpus, frozenReport).corpusHash).toBe(frozenA.corpusHash);
		expect(() =>
			validateToolFailureCollectionReport(corpus, { ...frozenReport, corpusHash: "0".repeat(64) }),
		).toThrow(/corpusHash does not match/);
	});

	test("refuses to freeze when any required category is missing, seed is blank, or incident families cannot split 20/20/60", () => {
		for (const omitted of TOOL_FAILURE_CATEGORIES) {
			const fallback: ToolFailureCategory = omitted === "failure-recovery" ? "ordinary-work" : "failure-recovery";
			const corpus = makeBalancedHundredCases().map((entry, index) =>
				entry.category === omitted
					? makeTestCase(index, { incidentFamily: entry.incidentFamily, category: fallback })
					: entry,
			);
			expect(() => freezeToolFailureCorpus(corpus, "seed-missing-category")).toThrow(
				new RegExp(`missing verified cases for required categories:.*${omitted}`),
			);
		}
		expect(() => freezeToolFailureCorpus(makeBalancedHundredCases(), "   ")).toThrow(/non-empty trimmed string/);
		expect(() => freezeToolFailureCorpus(makeBalancedHundredCases([25, 25, 25, 25]), "seed-quarters")).toThrow(
			/Cannot partition .*20\/20\/60.*without splitting a family/,
		);
	});
});
