/**
 * Benchmark: `parseJsonPayload` on nested wrong-shape JSON, unclosed brace prose,
 * broken nested wrappers, and valid control responses.
 *
 * Run each arm in a fresh process from the repository root:
 *   bun packages/coding-agent/bench/parse-json-payload.bench.ts timing
 *   bun packages/coding-agent/bench/parse-json-payload.bench.ts memory
 */

import { strict as assert } from "node:assert";
import { benchStats } from "@veyyon/utils/bench-harness";
import { parseJsonPayload } from "../src/commit/utils/analysis";

interface CommitPayload {
	type: string;
	details: Array<{ text: string }>;
}

function isCommitPayload(value: unknown): value is CommitPayload {
	if (typeof value !== "object" || value === null) return false;
	const record = value as { type?: unknown; details?: unknown };
	if (typeof record.type !== "string" || !Array.isArray(record.details)) return false;
	return record.details.every(
		detail =>
			typeof detail === "object" && detail !== null && typeof (detail as { text?: unknown }).text === "string",
	);
}

const TARGET_JSON = JSON.stringify({
	type: "feat",
	scope: "commit",
	details: [{ text: "replace quadratic brace scan" }],
	issue_refs: ["#1441"],
});

function buildDeepNestedWrongShape(depth: number): string {
	return `${'{"n":'.repeat(depth)}1${"}".repeat(depth)}\n${TARGET_JSON}`;
}

function buildWideWrongShape(itemCount: number): string {
	const items = Array.from({ length: itemCount }, (_, i) => ({
		id: i,
		path: `src/module-${i}.ts`,
		meta: { lines: i + 1, touched: i % 2 === 0 },
	}));
	return `${JSON.stringify({ thinking: "inspecting changed files", items })}\n${TARGET_JSON}`;
}

function buildUnclosedCodeProse(repeatCount: number): string {
	return `${"function step() { const state = { active: true; // unclosed\n".repeat(repeatCount)}\n${TARGET_JSON}`;
}

function buildUnclosedQuotedBraces(repeatCount: number): string {
	return `${'{"draft": 1 '.repeat(repeatCount)}\n${TARGET_JSON}`;
}

function buildBrokenNestedWrapper(depth: number): string {
	return `${'{"a":'.repeat(depth)}${TARGET_JSON}${", broken}".repeat(depth)}`;
}

function buildDeepNestedDuplicateKey(depth: number): string {
	return `${'{"a":'.repeat(depth)}{"b":1,"b":2}${"}".repeat(depth)}\n${TARGET_JSON}`;
}

function buildNestedStringInterior(depth: number, leaf: string): string {
	return `{"x":["{", ${'":{", '.repeat(depth)}":${leaf}${"}".repeat(depth + 1)}"]}\n${TARGET_JSON}`;
}

function buildLaneMergeBackslash(depth: number): string {
	return `${'{"k":\\"'.repeat(depth)}"${"}".repeat(depth)}\n${TARGET_JSON}`;
}

function buildValidDetailsPayload(detailCount: number): string {
	return JSON.stringify({
		type: "feat",
		scope: "commit",
		details: Array.from({ length: detailCount }, (_, i) => ({
			text: `update handler ${i} with {braces} and "quotes"`,
		})),
		issue_refs: ["#1441"],
	});
}

function measure(name: string, count: number, expectedDetails: number, input: string): void {
	const verify = (): number => {
		const parsed = parseJsonPayload(input, isCommitPayload);
		assert.equal(parsed.type, "feat");
		return parsed.details.length;
	};
	assert.equal(verify(), expectedDetails);
	const batch = (): number => {
		let sum = 0;
		const start = performance.now();
		for (let i = 0; i < count; i++) sum += verify();
		const elapsed = performance.now() - start;
		assert.equal(sum, expectedDetails * count);
		return elapsed / count;
	};
	batch();
	batch();
	const samples = Array.from({ length: 7 }, batch);
	const rounded = samples.map(s => Number(s.toFixed(6)));
	const medianMs = Number(benchStats(samples).p50.toFixed(6));
	console.log(JSON.stringify({ name, chars: input.length, count, expectedDetails, samples: rounded, medianMs }));
}

const mode = process.argv[2];
if (mode === "memory") {
	const input = buildDeepNestedWrongShape(2500);
	const startKiB = process.resourceUsage().maxRSS;
	const start = performance.now();
	const parsed = parseJsonPayload(input, isCommitPayload);
	const elapsedMs = Number((performance.now() - start).toFixed(6));
	const peakKiB = process.resourceUsage().maxRSS;
	assert.equal(parsed.type, "feat");
	assert.equal(parsed.details.length, 1);
	console.log(
		JSON.stringify({
			chars: input.length,
			type: parsed.type,
			details: parsed.details.length,
			elapsedMs,
			startKiB,
			peakKiB,
			deltaKiB: peakKiB - startKiB,
		}),
	);
} else if (mode === "timing") {
	const bareValid = buildValidDetailsPayload(2000);
	const fencedValid = `Here is the structured analysis:\n\`\`\`json\n${bareValid}\n\`\`\`\nEnd of response.`;
	measure("deep-nested-wrong-shape", 2, 1, buildDeepNestedWrongShape(1000));
	measure("wide-wrong-shape", 3, 1, buildWideWrongShape(3000));
	measure("unclosed-code-prose", 1, 1, buildUnclosedCodeProse(2000));
	measure("unclosed-quoted-braces", 2, 1, buildUnclosedQuotedBraces(2000));
	measure("broken-nested-wrapper", 2, 1, buildBrokenNestedWrapper(800));
	measure("deep-nested-duplicate-key", 2, 1, buildDeepNestedDuplicateKey(1000));
	measure("nested-string-interior-valid", 2, 1, buildNestedStringInterior(1000, "1"));
	measure("nested-string-interior-fail", 2, 1, buildNestedStringInterior(1000, "x"));
	measure("lane-merge-backslash", 2, 1, buildLaneMergeBackslash(2000));
	measure("bare-valid-control", 20, 2000, bareValid);
	measure("fenced-prose-control", 20, 2000, fencedValid);
} else {
	throw new Error("Choose timing or memory");
}
