// Run each arm in a fresh process from the repository root:
// bun packages/utils/test/levenshtein.bench.ts timing
// bun packages/utils/test/levenshtein.bench.ts memory
import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { benchStats } from "../src/bench-harness";
import { damerauLevenshteinDistance, levenshteinDistance, nearestNames } from "../src/levenshtein";

const corpus = readFileSync("AGENTS.md", "utf8").replaceAll("\r\n", "\n");
const first = corpus.slice(0, 4096);
const second = corpus.slice(4096, 8192);
assert.equal(second.length, 4096);

function measure(name: string, count: number, run: () => number): void {
	const expected = run();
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
	console.log(JSON.stringify({ name, count, expected, samples, medianMs: benchStats(samples).p50 }));
}

if (process.argv[2] === "memory") {
	const startKiB = process.resourceUsage().maxRSS;
	const distance = damerauLevenshteinDistance(first, second);
	console.log({ distance, startKiB, peakKiB: process.resourceUsage().maxRSS });
} else if (process.argv[2] === "timing") {
	const dir = "packages/coding-agent/src/config/settings-domains";
	const keys = readdirSync(dir)
		.sort()
		.flatMap(file => {
			const source = readFileSync(`${dir}/${file}`, "utf8");
			return Array.from(source.matchAll(/^\t"([^"]+)": \{/gm), match => match[1]);
		});
	const typo = "tools.protectedPahts";
	const edit = `${first.slice(0, 2048)}!${first.slice(2049)}`;
	assert.equal(levenshteinDistance(first, edit), 1);
	assert.deepEqual(nearestNames(typo, keys), ["tools.protectedPaths"]);
	console.log({ keys: keys.length, suggestions: nearestNames(typo, keys) });
	measure("middle edit", 20, () => levenshteinDistance(first, edit));
	measure("unrelated", 20, () => levenshteinDistance(first, second));
	measure("settings typo", 50, () => nearestNames(typo, keys).length);
} else {
	throw new Error("Choose timing or memory");
}
