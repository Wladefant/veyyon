/**
 * Benchmark: browser `:has-text()` query handler on wide and deeply nested DOM trees.
 *
 * Run each arm in a fresh process from the repository root:
 *   bun packages/coding-agent/bench/has-text.bench.ts timing
 *   bun packages/coding-agent/bench/has-text.bench.ts memory
 */

import { strict as assert } from "node:assert";
import { benchStats } from "@veyyon/utils/bench-harness";
import { parseHTML } from "linkedom";
import { hasTextQueryHandler } from "../src/tools/web/browser/has-text";

type QueryAllFn = (root: unknown, payload: string) => Iterable<{ readonly nodeName: string }>;

const fn = hasTextQueryHandler.queryAll;
if (!fn) throw new Error("hasTextQueryHandler.queryAll is missing");
const queryAll = new Function(`return (${fn.toString()});`)() as QueryAllFn;

function buildFeedDoc(rowCount: number): unknown {
	const rows = Array.from(
		{ length: rowCount },
		(_, i) => `<div class="row"><span class="label">Status item ${i}</span><button>Action ${i}</button></div>`,
	).join("");
	return parseHTML(
		`<!doctype html><html><head><title>Status item</title></head><body><main><section class="feed">${rows}<div class="footer"><button>Save</button></div></section></main></body></html>`,
	).document;
}

function buildNestedDoc(depth: number, padChars: number): unknown {
	const pad = padChars > 0 ? `${"x".repeat(padChars)} ` : "";
	let html = "<button>Save</button>";
	for (let i = 0; i < depth; i++) html = `<div class="wrap">${pad}prefix ${i} ${html}</div>`;
	return parseHTML(`<!doctype html><html><head><title>Save</title></head><body>${html}</body></html>`).document;
}

function measure(name: string, count: number, expected: number, run: () => number): void {
	assert.equal(run(), expected);
	const batch = (): number => {
		let sum = 0;
		const start = performance.now();
		for (let i = 0; i < count; i++) sum += run();
		const elapsed = performance.now() - start;
		assert.equal(sum, expected * count);
		return elapsed / count;
	};
	batch();
	batch();
	const samples = Array.from({ length: 7 }, batch);
	const rounded = samples.map(s => Number(s.toFixed(6)));
	const medianMs = Number(benchStats(samples).p50.toFixed(6));
	console.log(JSON.stringify({ name, count, expected, samples: rounded, medianMs }));
}

const mode = process.argv[2];
if (mode === "memory") {
	const nestedDoc = buildNestedDoc(1200, 64);
	const payload = JSON.stringify({ css: "*", text: "save" });
	const startKiB = process.resourceUsage().maxRSS;
	const start = performance.now();
	const matches = Array.from(queryAll(nestedDoc, payload));
	const elapsedMs = Number((performance.now() - start).toFixed(6));
	const peakKiB = process.resourceUsage().maxRSS;
	assert.equal(matches.length, 1);
	assert.equal(matches[0]?.nodeName, "BUTTON");
	console.log(
		JSON.stringify({
			matches: matches.length,
			tag: matches[0]?.nodeName,
			elapsedMs,
			startKiB,
			peakKiB,
			deltaKiB: peakKiB - startKiB,
		}),
	);
} else if (mode === "timing") {
	const feed = buildFeedDoc(2000);
	const nested = buildNestedDoc(600, 0);
	const q = (css: string, text: string) => JSON.stringify({ css, text });
	const run = (doc: unknown, payload: string) => () => Array.from(queryAll(doc, payload)).length;
	measure("wide-star-match", 2, 2000, run(feed, q("*", "status item")));
	measure("wide-div-match", 3, 2000, run(feed, q("div", "status item")));
	measure("deep-nested-match", 3, 1, run(nested, q("*", "save")));
	measure("wide-single-control", 5, 1, run(feed, q("*", "save")));
	measure("wide-zero-control", 5, 0, run(feed, q("*", "nowhere")));
} else {
	throw new Error("Choose timing or memory");
}
