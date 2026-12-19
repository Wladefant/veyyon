import { clampLow } from "./math";

// One 32-row block at a time. Only the code units in that block need clearing.
const matchMask = new Int32Array(0x10000);

/**
 * Exact Levenshtein distance over UTF-16 code units (an astral character counts twice).
 * Myers' bit-parallel recurrence processes 32 pattern positions per word. Scan the text
 * once per word, carrying one signed delta per column between words. This avoids
 * retaining a table proportional to pattern length times alphabet size.
 */
export function levenshteinDistance(a: string, b: string): number {
	if (a === b) return 0;
	let start = 0;
	let endA = a.length;
	let endB = b.length;
	while (start < endA && start < endB && a.charCodeAt(start) === b.charCodeAt(start)) start++;
	while (endA > start && endB > start && a.charCodeAt(endA - 1) === b.charCodeAt(endB - 1)) {
		endA--;
		endB--;
	}
	if (start === endA || start === endB) return Math.abs(endA - endB);

	// Fit the shorter side into one word where possible. Otherwise put it on
	// the column axis to bound temporary storage by the shorter unmatched span.
	const single = Math.min(endA, endB) - start <= 32;
	const patternIsA = single ? endA <= endB : endA >= endB;
	const pattern = patternIsA ? a : b;
	const text = patternIsA ? b : a;
	const m = (patternIsA ? endA : endB) - start;
	const n = (patternIsA ? endB : endA) - start;
	const deltas = single ? undefined : new Int8Array(n);

	let score = 0;
	for (let base = 0; base < m; base += 32) {
		const stop = Math.min(m, base + 32);
		for (let i = base; i < stop; i++) matchMask[pattern.charCodeAt(start + i)] |= 1 << (i - base);
		// Column zero costs one deletion per row. Only the last real row
		// contributes a horizontal delta, even in a partial final word.
		score = stop;
		const top = stop - base - 1;
		let pv = -1;
		let mv = 0;
		for (let j = 0; j < n; j++) {
			const hin = base === 0 || !deltas ? 1 : deltas[j];
			const mask = matchMask[text.charCodeAt(start + j)];
			const xv = mask | mv;
			const eq = mask | (hin >>> 31);
			const xh = (((eq & pv) + pv) ^ pv) | eq;
			let ph = mv | ~(xh | pv);
			let mh = pv & xh;
			const hout = ((ph >>> top) & 1) - ((mh >>> top) & 1);
			if (deltas) deltas[j] = hout;
			score += hout;
			ph = (ph << 1) | Number(hin > 0);
			mh = (mh << 1) | (hin >>> 31);
			pv = mh | ~(xv | ph);
			mv = ph & xv;
		}
		for (let i = base; i < stop; i++) matchMask[pattern.charCodeAt(start + i)] = 0;
	}
	return score;
}

/**
 * Edit distance that counts a transposition as ONE edit (Damerau-Levenshtein).
 *
 * The metric for typo suggestion, and the reason it is separate from
 * {@link levenshteinDistance}: the typos a person makes are overwhelmingly
 * transpositions (`raed` for `read`, `wriet` for `write`), and plain
 * Levenshtein charges a swap two edits, which puts it outside any budget tight
 * enough to be useful on a short name. Suggestion quality collapses without
 * this.
 *
 * The two metrics are both kept on purpose. {@link levenshteinDistance} is the
 * edit tool's fuzzy-match hot path, where the number feeds an acceptance
 * threshold rather than a message, and it runs bit-parallel in O(n * ceil(m / 32)).
 * The adjacent-transposition rule needs just the two previous rows.
 */
export function damerauLevenshteinDistance(a: string, b: string): number {
	if (a === b) return 0;
	if (a.length < b.length) return damerauLevenshteinDistance(b, a);
	if (b.length === 0) return a.length;
	return scoreWithSwaps(a, b, a.length, new Uint32Array(3 * (b.length + 1)));
}

/**
 * For a bounded search, no path within budget leaves |i - j| <= budget.
 * Store that diagonal strip with a sentinel on each side. Its origin moves
 * right once per row, so column j in the previous row is one slot to the right.
 * For an exact score the rows span b and their origin stays at zero.
 */
function scoreWithSwaps(a: string, b: string, budget: number, rows: Uint32Array): number {
	const width = rows.length / 3;
	const shift = budget < Math.max(a.length, b.length) ? 1 : 0;
	const origin = shift ? budget + 1 : 0;
	const miss = budget + 1;
	let older = 2 * width;
	let prev = 0;
	let curr = width;
	if (shift) rows.fill(miss);
	for (let j = 0; j <= Math.min(b.length, budget); j++) rows[origin + j] = j;
	for (let i = 1; i <= a.length; i++) {
		const offset = origin - i * shift;
		if (i <= budget) rows[curr + offset] = i;
		let best = i;
		const end = Math.min(b.length, i + budget);
		for (let j = Math.max(1, i - budget); j <= end; j++) {
			const k = offset + j;
			const above = prev + k + shift;
			let cost = Math.min(
				rows[above] + 1,
				rows[curr + k - 1] + 1,
				rows[above - 1] + Number(a.charCodeAt(i - 1) !== b.charCodeAt(j - 1)),
			);
			if (
				i > 1 &&
				j > 1 &&
				a.charCodeAt(i - 1) === b.charCodeAt(j - 2) &&
				a.charCodeAt(i - 2) === b.charCodeAt(j - 1)
			) {
				cost = Math.min(cost, rows[older + k - 2 + 2 * shift] + 1);
			}
			rows[curr + k] = cost;
			best = Math.min(best, cost);
		}
		// A swap can skip a row, but a swap within budget also puts its
		// intermediate substitution within budget on this row.
		if (best > budget) return miss;
		const spare = older;
		older = prev;
		prev = curr;
		curr = spare;
	}
	return rows[prev + origin + b.length - a.length * shift];
}

/**
 * Candidate names close enough to `typed` to be worth suggesting, best first.
 *
 * The one owner of "what did they probably mean?". Every surface that rejects a
 * name a human typed wants to answer that question, and each one deriving its
 * own threshold is how they disagree: a key that earns a suggestion from the
 * config CLI and silence from a rule loader, for no reason anyone chose.
 *
 * Matching is case-insensitive and runs in three tiers, so a certain answer is
 * never buried under a merely plausible one: an exact match, then a substring
 * containment, then edit distance. Within the distance tier, closer wins and
 * ties break alphabetically, so the same input always produces the same list.
 *
 * Distance is {@link damerauLevenshteinDistance}, so a transposition costs one
 * edit rather than two. That matters more than it sounds: `raed` for `read` is
 * the single most common way a short name is mistyped, and under plain
 * Levenshtein it sits outside every budget tight enough to be useful.
 *
 * The distance budget scales with the input. One edit in a four-character name
 * is a typo; one edit in a thirty-character path could be a genuinely different
 * name, so longer inputs get a little more room and never more than three,
 * which is the point where suggestions become noise a reader has to filter.
 *
 * Returns at most `limit` names, deduplicated across tiers.
 */
export function nearestNames(typed: string, candidates: Iterable<string>, limit = 5): string[] {
	const needle = typed.trim().toLowerCase();
	if (needle.length === 0) return [];

	const budget = clampLow(Math.floor(needle.length / 4), 1, 3);
	const rows = new Uint32Array(3 * (2 * budget + 3));
	// Exact matches go straight into the result. Append the lower tiers only after the scan.
	const out: string[] = [];
	const contained: string[] = [];
	const near: { name: string; distance: number }[] = [];
	const seen = new Set<string>();
	for (const name of candidates) {
		if (out.length >= limit || seen.has(name)) continue;
		const lower = name.toLowerCase();
		if (lower === needle) out.push(name);
		else if (lower.includes(needle)) {
			if (out.length + contained.length >= limit) continue;
			contained.push(name);
		} else {
			if (out.length + contained.length >= limit || Math.abs(lower.length - needle.length) > budget) continue;
			const distance = scoreWithSwaps(needle, lower, budget, rows);
			if (distance > budget) continue;
			near.push({ name, distance });
		}
		seen.add(name);
	}
	for (const name of contained) {
		if (out.length >= limit) return out;
		out.push(name);
	}
	if (out.length >= limit) return out;
	near.sort((a, b) => a.distance - b.distance || a.name.localeCompare(b.name));
	for (const entry of near) {
		if (out.length >= limit) break;
		out.push(entry.name);
	}
	return out;
}
