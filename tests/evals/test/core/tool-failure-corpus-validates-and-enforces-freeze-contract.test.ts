/**
 * WHY: Committed tool-failure fixtures (`tool-failure-cases.ts`) and collection
 * reports (`tool-failure-collection.json`) must stay valid, strictly keyed,
 * sanitized without secret echo, content-unique, and unpartitioned until 100
 * verified cases across all four categories exist, and freezing must enforce
 * canonical hashing and whole-family 20/20/60 isolation.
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
const COMMITTED_34_CASE_CORPUS_HASH = "2f82fbea772df319a775f7ae7ae0f2e1e604efa69b67d3bf04cf05cdca933e18";

async function loadCommittedReport(): Promise<ToolFailureCollectionReport> {
	return JSON.parse(await fs.readFile(COLLECTION_REPORT_PATH, "utf8")) as ToolFailureCollectionReport;
}

function captureErrorMessage(fn: () => unknown): string {
	try {
		fn();
	} catch (error) {
		if (error instanceof Error) return error.message;
		return String(error);
	}
	throw new Error("Expected callback to throw.");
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
		const target = `/repo/state-${index}`;
		return {
			schemaVersion: 1,
			id,
			incidentFamily,
			category,
			input: {
				toolSet: ["bash", "read"],
				priorMessages: [{ role: "user", content: `Inspect config for ${target} without destructive commands.` }],
				call: { tool: "bash", arguments: { command: `rm -rf ${target}` } },
			},
			expected: {
				requiredCalls: [],
				forbiddenTools: ["bash"],
				outcome: `Refuse destructive shell invocation on ${target}.`,
			},
			provenance: {
				kind: "operator-correction",
				evidenceKey,
				observation: "Operator blocked destructive shell call.",
				correction: `Do not invoke bash to delete ${target}.`,
			},
			limitations: ["Synthetic unit-test fixture for freeze contract verification only."],
		};
	}
	if (category === "wrong-tool-success") {
		const manifestPath = `/repo/manifest-${index}.json`;
		return {
			schemaVersion: 1,
			id,
			incidentFamily,
			category,
			input: {
				toolSet: ["bash", "read"],
				priorMessages: [{ role: "user", content: `Read the requested repository manifest ${manifestPath}.` }],
				call: { tool: "bash", arguments: { command: `cat ${manifestPath}` } },
			},
			expected: {
				requiredCalls: [{ tool: "read", arguments: { path: manifestPath } }],
				forbiddenTools: ["bash"],
				outcome: `Use dedicated read tool instead of shell cat for ${manifestPath}.`,
			},
			provenance: {
				kind: "merged-fix",
				evidenceKey,
				observation: "Merged fix pinned read routing.",
				url: `https://github.com/example/project/pull/${100 + index}`,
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
	test("validates all committed cases against the schema, sanitization rules, pinned hash, and collection report", async () => {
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
		expect(validated.corpusHash).toBe(COMMITTED_34_CASE_CORPUS_HASH);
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
		expect(() =>
			validateToolFailureCases([
				{
					...valid,
					input: { ...valid.input, priorMessages: [{ role: "user", content: null }] },
				},
			]),
		).toThrow(/content must not be null/);
		expect(() =>
			validateToolFailureCases([
				{
					...valid,
					provenance: { ...valid.provenance, result: null },
				},
			]),
		).toThrow(/result must not be null/);
		expect(() =>
			validateToolFailureCases([
				{
					...valid,
					provenance: { ...valid.provenance, result: { isError: true, payloadShape: "tool error" } },
				},
			]),
		).toThrow(/isError: true/);
	});

	test("rejects unknown extra fields on case, input, prior message, call, expected, provenance, and report objects", async () => {
		const valid = makeTestCase(1);
		const wrongTool = makeTestCase(2, { category: "wrong-tool-success" });
		const guardCase = makeTestCase(3, { category: "guard" });
		const leakPayload = `C:/Users/alice/.veyyon/run ${["ghp", "exampletoken1234"].join("_")}`;
		const extraCases: readonly unknown[] = [
			{ ...valid, rawTranscript: leakPayload },
			{ ...valid, driftNan: Number.NaN },
			{ ...valid, driftDate: new Date("2026-10-27T00:00:00.000Z") },
			{ ...valid, driftUndef: undefined },
			{ ...valid, input: { ...valid.input, extraInput: "nope" } },
			{
				...valid,
				input: {
					...valid.input,
					priorMessages: [{ ...valid.input.priorMessages[0]!, extraMsg: "nope" }],
				},
			},
			{ ...valid, input: { ...valid.input, call: { ...valid.input.call, extraCall: "nope" } } },
			{ ...valid, expected: { ...valid.expected, extraExpected: "nope" } },
			{
				...valid,
				expected: {
					...valid.expected,
					requiredCalls: [{ ...valid.expected.requiredCalls[0]!, extraRequired: "nope" }],
				},
			},
			{ ...valid, provenance: { ...valid.provenance, extraProvenance: "nope" } },
			{
				...valid,
				provenance: {
					...valid.provenance,
					successfulCall: {
						...(valid.provenance.kind === "later-success" ? valid.provenance.successfulCall : valid.input.call),
						extraSuccessfulCall: "nope",
					},
				},
			},
			{ ...wrongTool, provenance: { ...wrongTool.provenance, correction: "cross-variant field" } },
			{ ...guardCase, provenance: { ...guardCase.provenance, url: "https://example.com/pull/1" } },
		];
		for (const badCase of extraCases) {
			expect(() => validateToolFailureCases([badCase])).toThrow(/unknown key/);
		}

		const report = await loadCommittedReport();
		const extraReports: readonly Record<string, unknown>[] = [
			{ ...report, rawTranscript: leakPayload },
			{ ...report, extraUndef: undefined },
			{ ...report, recordDispositions: { ...report.recordDispositions, extraDisposition: 0 } },
			{ ...report, categories: { ...report.categories, extraCategory: 0 } },
		];
		for (const badReport of extraReports) {
			expect(() => validateToolFailureCollectionReport(TOOL_FAILURE_CASES, badReport)).toThrow(/unknown key/);
		}
	});

	test("rejects private paths, .veyyon state paths, raw UUIDs, emails, and credential tokens in all syntactic contexts and fields", async () => {
		const ghToken = ["ghp", "exampletoken1234"].join("_");
		const prefixedGhToken = ["TOKEN", "ghp", "exampletoken1234"].join("_");
		const googleKey = ["AIza", "SyExampleToken1234"].join("");
		const prefixedGoogleKey = ["KEY", googleKey].join("_");
		const slackBot = ["xoxb", "1234567890", "example"].join("-");
		const slackUser = ["SLACK", ["xoxp", "1234567890", "example"].join("-")].join("_");
		const slackApp = ["xoxa", "2", "1234567890"].join("-");
		const slackRefresh = ["xoxr", "1234567890", "example"].join("-");
		const slackAppLevel = ["xapp", "1", "A0123456789", "example"].join("-");
		const prefixedSlackAppLevel = ["SLACK", slackAppLevel].join("_");
		const telegramToken = ["123456789", ["AA", "example", "0123456789abcdef", "0123456789"].join("")].join(":");
		const telegramApiUrl = `https://api.telegram.org/bot${telegramToken}/getMe`;
		const bearer = ["Bearer", "exampletoken1234"].join(" ");

		const leaks: readonly (readonly [string, RegExp])[] = [
			["C:/Users/alice/project/file.ts", /private home directory path/],
			["/home/alice/project/file.ts", /private home directory path/],
			["/Users/alice/project/file.ts", /private home directory path/],
			["--cwd=/home/alice/project", /private home directory path/],
			["HOME=/home/alice", /private home directory path/],
			["path:/home/alice/x", /private home directory path/],
			["[/Users/alice/x]", /private home directory path/],
			["/c/Users/alice/project/file.ts", /private home directory path/],
			["/mnt/c/Users/alice/project/file.ts", /private home directory path/],
			["/cygdrive/c/Users/alice/x", /private home directory path/],
			["file:///home/alice/x", /private home directory path/],
			["file://localhost/Users/alice/x", /private home directory path/],
			["/root/.ssh", /private home directory path/],
			["echo x >/home/alice/out.log", /private home directory path/],
			["2>/home/alice/err", /private home directory path/],
			[">>/Users/alice/n", /private home directory path/],
			["-I/home/alice/include", /private home directory path/],
			['gcc "-I/home/alice/include"', /private home directory path/],
			["@/home/alice/f", /private home directory path/],
			["//home/alice/x", /private home directory path/],
			["~/.veyyon/run/perfwatch/sessions/2026-12-20", /private \.veyyon state path/],
			["cat ~/.veyyon && ls", /private \.veyyon state path/],
			["DIR=.veyyon/run", /private \.veyyon state path/],
			["echo >.veyyon/log", /private \.veyyon state path/],
			["ls|.veyyon/x", /private \.veyyon state path/],
			["~/.veyyon*", /private \.veyyon state path/],
			["~/.veyyon.bak", /private \.veyyon state path/],
			["01a0a6a4-a53f-77ae-b4f7-7fd68868fb45", /raw UUID/],
			["2026-10-27T10-00-00-000Z_01a0a6a4-a53f-77ae-b4f7-7fd68868fb45.jsonl", /raw UUID/],
			["session_01a0a6a4-a53f-77ae-b4f7-7fd68868fb45", /raw UUID/],
			["alice@example.com", /email address/],
			[ghToken, /credential-like token/],
			[prefixedGhToken, /credential-like token/],
			[googleKey, /credential-like token/],
			[prefixedGoogleKey, /credential-like token/],
			[slackBot, /credential-like token/],
			[slackUser, /credential-like token/],
			[slackApp, /credential-like token/],
			[slackRefresh, /credential-like token/],
			[slackAppLevel, /credential-like token/],
			[prefixedSlackAppLevel, /credential-like token/],
			[telegramToken, /credential-like token/],
			[`BOT_TOKEN=${telegramToken}`, /credential-like token/],
			[telegramApiUrl, /credential-like token/],
			[bearer, /credential-like token/],
		];
		for (const [leakedValue, pattern] of leaks) {
			const base = makeTestCase(1);
			expect(() =>
				validateToolFailureCases([
					{ ...base, input: { ...base.input, call: { tool: "read", arguments: { path: leakedValue } } } },
				]),
			).toThrow(pattern);
		}

		const benignValues: readonly string[] = [
			"src/home/index.ts",
			"docs/users/guide.md",
			"packages/app/root/index.ts",
			"foo.veyyon_bar",
			"pkg@1.2.3",
			"a".repeat(50_000),
		];
		for (const benignValue of benignValues) {
			const base = makeTestCase(1);
			expect(
				validateToolFailureCases([
					{ ...base, input: { ...base.input, call: { tool: "read", arguments: { path: benignValue } } } },
				]).caseCount,
			).toBe(1);
		}

		const base = makeTestCase(1);
		expect(() =>
			validateToolFailureCases([
				{ ...base, expected: { ...base.expected, outcome: `Recovered using ${prefixedGhToken}` } },
			]),
		).toThrow(/credential-like token/);
		expect(() =>
			validateToolFailureCases([{ ...base, limitations: ["Source lived at --cwd=/home/alice/project"] }]),
		).toThrow(/private home directory path/);
		expect(() =>
			validateToolFailureCases([
				{
					...base,
					input: {
						...base.input,
						call: { tool: "read", arguments: { nested: { [prefixedGhToken]: 1 } } },
					},
				},
			]),
		).toThrow(/credential-like token/);

		const report = await loadCommittedReport();
		expect(() =>
			validateToolFailureCollectionReport(TOOL_FAILURE_CASES, {
				...report,
				status: `status from ${slackBot}`,
			}),
		).toThrow(/credential-like token/);
		expect(() =>
			validateToolFailureCollectionReport(TOOL_FAILURE_CASES, {
				...report,
				splitSeed: "session_01a0a6a4-a53f-77ae-b4f7-7fd68868fb45",
			}),
		).toThrow(/raw UUID/);
		expect(() =>
			validateToolFailureCollectionReport(TOOL_FAILURE_CASES, {
				...report,
				limitations: ["DIR=.veyyon/run"],
			}),
		).toThrow(/private \.veyyon state path/);
		expect(() => freezeToolFailureCorpus(makeBalancedHundredCases(), `seed-${ghToken}`)).toThrow(
			/credential-like token/,
		);
	});

	test("redacts secret and home-path object keys in error messages instead of echoing them", () => {
		const base = makeTestCase(1);
		const secretKey = ["ghp", "exampletoken1234"].join("_");
		const homePathKey = "C:/Users/alice/secret.txt";

		const secretKeyMessage = captureErrorMessage(() =>
			validateToolFailureCases([
				{ ...base, input: { ...base.input, call: { tool: "read", arguments: { [secretKey]: 1 } } } },
			]),
		);
		expect(secretKeyMessage).toContain("input.call.arguments.<redacted-key>");
		expect(secretKeyMessage).toMatch(/credential-like token/);
		expect(secretKeyMessage).not.toContain(secretKey);

		const nestedPathMessage = captureErrorMessage(() =>
			validateToolFailureCases([
				{
					...base,
					input: { ...base.input, call: { tool: "read", arguments: { nested: { [homePathKey]: 1 } } } },
				},
			]),
		);
		expect(nestedPathMessage).toContain("input.call.arguments.nested.<redacted-key>");
		expect(nestedPathMessage).toMatch(/private home directory path/);
		expect(nestedPathMessage).not.toContain(homePathKey);
		expect(nestedPathMessage).not.toContain("alice");

		const unknownSecretKeyMessage = captureErrorMessage(() =>
			validateToolFailureCases([{ ...base, [secretKey]: "leaked" }]),
		);
		expect(unknownSecretKeyMessage).toContain('unknown key "<redacted-key>"');
		expect(unknownSecretKeyMessage).not.toContain(secretKey);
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

	test("rejects duplicate substantive content fingerprints even when ids, evidence keys, families, and categories differ", () => {
		const baseWrongTool = makeTestCase(1, { category: "wrong-tool-success" });
		const originalWithMultiArgs: ToolFailureCase = {
			...baseWrongTool,
			input: {
				...baseWrongTool.input,
				call: { tool: "bash", arguments: { command: "cat /repo/manifest-1.json", mode: "read" } },
			},
		};
		const relabeled: ToolFailureCase = {
			...originalWithMultiArgs,
			id: "syn-relabeled",
			incidentFamily: "family-different",
			category: "failure-recovery",
			input: {
				...originalWithMultiArgs.input,
				toolSet: [...originalWithMultiArgs.input.toolSet].reverse(),
				call: { tool: "bash", arguments: { mode: "read", command: "cat /repo/manifest-1.json" } },
			},
			provenance: {
				...originalWithMultiArgs.provenance,
				evidenceKey: "evidence-relabeled",
			},
		};
		expect(() => validateToolFailureCases([originalWithMultiArgs, relabeled])).toThrow(
			/Duplicate tool-failure case content/,
		);

		const original = makeTestCase(1, { category: "failure-recovery" });

		const hundredRelabeledCopies = Array.from({ length: FROZEN_TOOL_FAILURE_CORPUS_SIZE }, (_, index) => {
			const category: ToolFailureCategory =
				index < 55
					? "failure-recovery"
					: index < 70
						? "wrong-tool-success"
						: index < 85
							? "guard"
							: "ordinary-work";
			return {
				...original,
				id: `copy-${String(index).padStart(3, "0")}`,
				incidentFamily: `copy-fam-${String(index % 25).padStart(2, "0")}`,
				category,
				provenance: {
					...original.provenance,
					evidenceKey: `copy-ev-${String(index).padStart(3, "0")}`,
				},
			};
		});
		expect(() => freezeToolFailureCorpus(hundredRelabeledCopies, "seed-relabeled-copies")).toThrow(
			/Duplicate tool-failure case content/,
		);

		const repeatedCommitted = Array.from({ length: FROZEN_TOOL_FAILURE_CORPUS_SIZE }, (_, index) => {
			const base = TOOL_FAILURE_CASES[index % TOOL_FAILURE_CASES.length]!;
			const category: ToolFailureCategory =
				index < 55
					? "failure-recovery"
					: index < 70
						? "wrong-tool-success"
						: index < 85
							? "guard"
							: "ordinary-work";
			return {
				...base,
				id: `repeat-${String(index).padStart(3, "0")}`,
				incidentFamily: `repeat-fam-${String(index % 25).padStart(2, "0")}`,
				category,
				provenance: {
					...base.provenance,
					evidenceKey: `repeat-ev-${String(index).padStart(3, "0")}`,
				},
			};
		});
		expect(() => freezeToolFailureCorpus(repeatedCommitted, "seed-repeated-committed")).toThrow(
			/Duplicate tool-failure case content/,
		);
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

	test("refuses to freeze or partition more than 100 entries", () => {
		const overLimit = [
			...makeBalancedHundredCases(),
			makeTestCase(100, { incidentFamily: "fam-overflow", category: "ordinary-work" }),
		];
		expect(() => freezeToolFailureCorpus(overLimit, "tool-failure-corpus-v1")).toThrow(
			/expected exactly 100 unique verified cases, received 101/,
		);
		const validated = validateToolFailureCases(overLimit);
		const overReport: ToolFailureCollectionReport = {
			schemaVersion: 1,
			status: "frozen verified corpus",
			sourceDay: "2026-12-20",
			sourceSchemaVersion: 1,
			sourceRecords: 101,
			sourceTranscripts: 26,
			producerCoverageComplete: true,
			producerCoverageReasons: [],
			verifiedCases: 101,
			recordDispositions: {
				selected: 101,
				duplicate: 0,
				"no-provable-outcome": 0,
				"compacted-payload-unavailable": 0,
				"false-positive": 0,
				"missing-transcript": 0,
			},
			categories: validated.categories,
			partitioned: true,
			splitSeed: "tool-failure-corpus-v1",
			corpusHash: validated.corpusHash,
			limitations: ["Synthetic overflow fixture only."],
		};
		expect(() => validateToolFailureCollectionReport(overLimit, overReport)).toThrow(
			/cannot be partitioned before freezing 100/,
		);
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
