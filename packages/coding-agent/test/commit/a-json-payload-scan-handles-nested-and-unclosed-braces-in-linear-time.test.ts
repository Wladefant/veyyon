/**
 * WHY: `parseJsonPayload` walked every `{` in the input and restarted a full
 * forward brace-matching scan from each opening brace, then sliced and called
 * `JSON.parse` on every nested `{...}` object even after an enclosing object
 * had already parsed or failed syntax validation. On responses containing
 * deeply nested wrong-shape JSON, wide reasoning traces, broken nested
 * wrappers, or unclosed `{` characters in code/prose, that turned a linear
 * parse into O(N^2) character scanning, O(D^2) substring allocations, and
 * thousands of redundant `JSON.parse` calls.
 *
 * THE CLASS THIS CLOSES: quadratic brace rescanning and repeated nested
 * `JSON.parse` invocations in `parseJsonPayload`, while preserving exact
 * extraction parity with the naive brace-by-brace specification across
 * arbitrary prose, escapes, array-index key reordering, duplicate keys,
 * cross-string braces, malformed wrappers, and shape predicates.
 *
 * WHAT THIS DOES NOT CATCH: semantically wrong values inside an object whose
 * structure satisfies the caller's predicate; downstream schema and value
 * checks own that boundary.
 */

import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { parseJsonPayload } from "../../src/commit/utils/analysis";

type ParseOutcome = { ok: true; value: unknown } | { ok: false; message: string };

/** Naive specification oracle mirroring the original brace-by-brace scan. */
function* referenceBalancedObjectsIn(text: string): Generator<string> {
	for (let start = text.indexOf("{"); start !== -1; start = text.indexOf("{", start + 1)) {
		let depth = 0;
		let inString = false;
		let escaped = false;
		for (let i = start; i < text.length; i++) {
			const ch = text[i];
			if (escaped) {
				escaped = false;
				continue;
			}
			if (inString && ch === "\\") {
				escaped = true;
				continue;
			}
			if (ch === '"') {
				inString = !inString;
				continue;
			}
			if (inString) continue;
			if (ch === "{") depth++;
			else if (ch === "}" && --depth === 0) {
				yield text.slice(start, i + 1);
				break;
			}
		}
	}
}

function referenceParseJsonPayload(text: string, isPayload?: (value: unknown) => boolean): unknown {
	let sawJson = false;
	for (const candidate of referenceBalancedObjectsIn(text.trim())) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(candidate) as unknown;
		} catch {
			continue;
		}
		sawJson = true;
		if (isPayload === undefined || isPayload(parsed)) return parsed;
	}
	throw new Error(sawJson ? "No JSON payload of the expected shape in response" : "No JSON payload found in response");
}

function captureOutcome(run: () => unknown): ParseOutcome {
	try {
		return { ok: true, value: run() };
	} catch (error) {
		return { ok: false, message: error instanceof Error ? error.message : String(error) };
	}
}

function isCommitAnalysis(value: unknown): value is { type: string; details: Array<{ text: string }> } {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const record = value as { type?: unknown; details?: unknown };
	if (typeof record.type !== "string" || !Array.isArray(record.details)) return false;
	return record.details.every(
		detail =>
			typeof detail === "object" && detail !== null && typeof (detail as { text?: unknown }).text === "string",
	);
}

function isIdObject(value: unknown): value is { id: number } {
	return (
		typeof value === "object" &&
		value !== null &&
		!Array.isArray(value) &&
		typeof (value as { id?: unknown }).id === "number"
	);
}

function isEmptyObject(value: unknown): value is Record<string, never> {
	return typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length === 0;
}

function nextRand(state: { seed: number }): number {
	state.seed = (Math.imul(state.seed, 1664525) + 1013904223) >>> 0;
	return state.seed / 0x100000000;
}

const REAL_JSON_PARSE = JSON.parse;
const activeSpies: Array<{ mockRestore(): void }> = [];

afterEach(() => {
	while (activeSpies.length > 0) {
		activeSpies.pop()?.mockRestore();
	}
});

function trackJsonParseCalls(): { calls: number; chars: number } {
	while (activeSpies.length > 0) {
		activeSpies.pop()?.mockRestore();
	}
	const stats = { calls: 0, chars: 0 };
	const spy = spyOn(JSON, "parse").mockImplementation((text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
		stats.calls += 1;
		stats.chars += String(text).length;
		return REAL_JSON_PARSE(text, reviver);
	});
	activeSpies.push(spy);
	return stats;
}

type PayloadGuard = (value: unknown) => value is unknown;

function hasCommaKey(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && "," in (value as Record<string, unknown>);
}

function isEmptyOrIdObject(value: unknown): value is Record<string, unknown> {
	return isEmptyObject(value) || isIdObject(value);
}

function isEmptyOrSingleCommaObject(value: unknown): value is Record<string, unknown> {
	return (
		typeof value === "object" &&
		value !== null &&
		!Array.isArray(value) &&
		(Object.keys(value).length === 0 ||
			("," in (value as Record<string, unknown>) && Object.keys(value).length === 1))
	);
}

function isNever(_value: unknown): _value is never {
	return false;
}

describe("parseJsonPayload parity with the naive brace-by-brace oracle", () => {
	it("matches the oracle across edge cases including numeric keys, duplicate keys, cross-string braces, and malformed wrappers", () => {
		const target = '{"type":"feat","details":[{"text":"ok"}]}';
		const cases: Array<{ name: string; text: string; predicate?: PayloadGuard }> = [
			{ name: "empty string", text: "" },
			{ name: "whitespace only", text: "   \n\t\r  " },
			{ name: "no braces", text: "plain prose without braces" },
			{ name: "bare empty object", text: "{}" },
			{ name: "padded empty object", text: "  { \n\t\r }  " },
			{ name: "two adjacent objects without predicate", text: '{"a":1}{"b":2}' },
			{
				name: "two adjacent objects with predicate selecting second",
				text: `{"a":1}${target}`,
				predicate: isCommitAnalysis,
			},
			{
				name: "nested payload inside wrong-shape wrapper",
				text: `{"wrapper":{"inner":${target}}}`,
				predicate: isCommitAnalysis,
			},
			{
				name: "out-of-order array-index keys preserve textual order",
				text: '{"b":{"id":1},"0":{"id":2},"4294967294":{"id":3}}',
				predicate: isIdObject,
			},
			{
				name: "numeric non-array-index keys preserve textual order",
				text: '{"4294967295":{"id":1},"01":{"id":2},"0":{"id":3}}',
				predicate: isIdObject,
			},
			{
				name: "nested arrays inside array-index-keyed object preserve textual order",
				text: '{"b":[1,"x",null,true,false,{"id":10},[{"id":11}]],"0":{"id":20}}',
				predicate: isIdObject,
			},
			{
				name: "__proto__ key with array-index sibling preserves textual order",
				text: '{"__proto__":{"id":1},"0":{"id":2}}',
				predicate: isIdObject,
			},
			{
				name: "duplicate object keys preserve earlier overwritten object",
				text: '{"a":{"id":1},"a":{"id":2}}',
				predicate: isIdObject,
			},
			{
				name: "duplicate key promoted from primitive to object preserves textual order",
				text: '{"a":1,"b":{"id":1},"a":{"id":2}}',
				predicate: isIdObject,
			},
			{
				name: "duplicate __proto__ keys preserve earlier overwritten object",
				text: '{"__proto__":{"id":1},"__proto__":{"id":2}}',
				predicate: isIdObject,
			},
			{
				name: "overwritten duplicate-key object preserves escapes, -0, surrogates, and arrays",
				text: '{"a":{"id":1,"s":"\\ud83d\\ude00\\b\\f\\n\\r\\t\\/\\\\\\"","n":-0,"arr":[true,false,null]},"a":{"id":2}}',
				predicate: isIdObject,
			},
			{
				name: "interleaved structural empty object precedes later nested string-interior object",
				text: '{"a":"{",":":{},",":":{",":1}}":2}',
				predicate: isEmptyOrSingleCommaObject,
			},
			{
				name: "nested string-interior valid object matches comma predicate",
				text: '{"x":["{", ":{", ":{", ":1}}}"]}',
				predicate: hasCommaKey,
			},
			{
				name: "nested string-interior failing object reports wrong shape for outer valid JSON",
				text: '{"x":["{", ":{", ":{", ":x}}}"]}',
				predicate: isCommitAnalysis,
			},
			{
				name: "empty object inside JSON string literal when predicate accepts empty object",
				text: '{"note":"see {} here"}',
				predicate: isEmptyObject,
			},
			{
				name: "padded empty object inside JSON string literal",
				text: '{"note":"see {   } here"}',
				predicate: isEmptyObject,
			},
			{
				name: "string-interior brace precedes later structural nested object",
				text: '{"note":"{}","later":{"id":1}}',
				predicate: isEmptyOrIdObject,
			},
			{
				name: "structural nested object precedes later string-interior brace",
				text: '{"first":{"id":1},"note":"{}"}',
				predicate: isEmptyOrIdObject,
			},
			{
				name: "cross-string brace span forming valid JSON inside outer object",
				text: '{"a":"{",":1}":2}',
				predicate: hasCommaKey,
			},
			{
				name: "cross-string brace span closing past outer object boundary",
				text: '{"a":"{"} ,":1}',
				predicate: hasCommaKey,
			},
			{
				name: "unclosed double quote in prose before valid payload",
				text: `{ "unclosed quote ${target}`,
				predicate: isCommitAnalysis,
			},
			{
				name: "valid payload embedded inside broken quoted wrapper",
				text: `{ "x": "quote ${target} still quote" }`,
				predicate: isCommitAnalysis,
			},
			{
				name: "escaped quote and escaped backslash before closing brace",
				text: `{"a":"\\\\\\"}"}\n${target}`,
				predicate: isCommitAnalysis,
			},
			{
				name: "backslash outside string before quote",
				text: `{\\"a\\":1} ${target}`,
				predicate: isCommitAnalysis,
			},
			{
				name: "repeated out-of-string backslash before quote with nested closing braces",
				text: '{"k":\\"{"k":\\"{"k":\\""}}}',
				predicate: isCommitAnalysis,
			},
			{
				name: "repeated out-of-string backslash before quote with single closing brace",
				text: '{"k":\\"{"k":\\"{"k":\\""}',
				predicate: isCommitAnalysis,
			},
			{
				name: "valid payload nested after out-of-string backslash quote prefix",
				text: `{"k":\\"{"k":\\" ${target}"}}`,
				predicate: isCommitAnalysis,
			},
			{
				name: "valid escaped quotes and escaped backslashes inside JSON string values",
				text: '{"k":"\\"quoted \\\\ \\"{}\\"\\"","inner":{"id":42}}',
				predicate: isIdObject,
			},
			{
				name: "broken object with valid nested object after invalid bareword",
				text: `{ bad ${target} }`,
				predicate: isCommitAnalysis,
			},
			{
				name: "broken array with valid nested object",
				text: `{ "a": [1, bad, ${target}] }`,
				predicate: isCommitAnalysis,
			},
			{
				name: "unclosed array inside broken object with valid nested object",
				text: `{ "a": [1, ${target} }`,
				predicate: isCommitAnalysis,
			},
			{
				name: "literal adjacent to nested object without comma",
				text: `{ "a": true${target} }`,
				predicate: isCommitAnalysis,
			},
			{
				name: "malformed number formats inside broken outer wrapper",
				text: `{ "a": 01, "b": 1., "c": -, "d": 1e, "e": 123foo, "f": ${target} }`,
				predicate: isCommitAnalysis,
			},
			{
				name: "valid RFC 8259 numbers and escapes",
				text: `{"nums":[0,-0,0.5,0e0,1e+10,-12.34E-5],"esc":"\\b\\f\\n\\r\\t\\/\\\\\\"\\u0041\\uD800"}\n${target}`,
				predicate: isCommitAnalysis,
			},
			{
				name: "invalid escape sequence \\q and truncated \\u12 in broken outer wrapper",
				text: `{ "bad": "\\q", "short": "\\u12", "ok": ${target} }`,
				predicate: isCommitAnalysis,
			},
			{
				name: "raw control character inside string in broken outer wrapper",
				text: `{ "raw": "line1\nline2", "ok": ${target} }`,
				predicate: isCommitAnalysis,
			},
			{
				name: "escaped unicode in key with numeric sibling preserves textual order",
				text: '{"\\u0062":{"id":1},"0":{"id":2}}',
				predicate: isIdObject,
			},
			{
				name: "wrong shape error distinguishes sawJson true vs false",
				text: '{"a":{"b":1}}',
				predicate: isCommitAnalysis,
			},
			{
				name: "only invalid brace runs reports no JSON found",
				text: '{"a": 01} {"b": bad} {unclosed',
				predicate: isCommitAnalysis,
			},
		];

		for (const item of cases) {
			const actual = captureOutcome(() =>
				item.predicate ? parseJsonPayload(item.text, item.predicate) : parseJsonPayload(item.text),
			);
			const expected = captureOutcome(() => referenceParseJsonPayload(item.text, item.predicate));
			expect(actual, item.name).toEqual(expected);
		}
	});

	it("propagates errors thrown by the caller predicate identically to the oracle", () => {
		const boom = (_value: unknown): _value is unknown => {
			throw new Error("predicate exploded");
		};
		const nestedBoom = (v: unknown): v is unknown => {
			if ("inner" in (v as Record<string, unknown>)) throw new Error("nested exploded");
			return false;
		};
		expect(() => parseJsonPayload('{"a":1}', boom)).toThrow("predicate exploded");
		expect(() => parseJsonPayload('prefix {"a":1} suffix', boom)).toThrow("predicate exploded");
		expect(() => parseJsonPayload('{"outer":{"inner":1}}', nestedBoom)).toThrow("nested exploded");
	});

	it("matches the oracle across 120 seeded synthetic documents mixing prose, quotes, nesting, and edge tokens", () => {
		const rng = { seed: 0x1441beef };
		const fragments = [
			"prose text ",
			"{not json}",
			"{ ",
			"} ",
			'"unclosed ',
			'{"k":1}',
			'{"id":1}',
			'{"id":2}',
			'{"b":{"id":3},"0":{"id":4}}',
			'{"a":{"id":5},"a":{"id":6}}',
			'{"__proto__":{"id":8},"__proto__":{"id":9}}',
			'{"a":"{",":":{},",":":{",":1}}":2}',
			'{"x":["{", ":{", ":{", ":1}}}"]}',
			'{"x":["{", ":{", ":{", ":x}}}"]}',
			'{"note":"empty {}"}',
			'{"a":"{",":1}":2}',
			'{"a":',
			", broken}",
			'{"bad":"\\u12",',
			'{"esc":"\\\\\\"}"}',
			'{"k":\\"',
			'\\""}',
			'{"type":"feat","details":[{"text":"hit"}]}',
			"```json\n",
			"\n```\n",
			'{"arr":[true,false,null,-0.5e2,{"id":7}]}',
		];
		const predicates: Array<[string, PayloadGuard | undefined]> = [
			["none", undefined],
			["analysis", isCommitAnalysis],
			["id", isIdObject],
			["empty", isEmptyObject],
		];

		for (let trial = 0; trial < 120; trial++) {
			const partCount = 3 + Math.floor(nextRand(rng) * 10);
			let doc = "";
			for (let i = 0; i < partCount; i++) {
				doc += fragments[Math.floor(nextRand(rng) * fragments.length)]!;
			}
			for (const [label, pred] of predicates) {
				const actual = captureOutcome(() => (pred ? parseJsonPayload(doc, pred) : parseJsonPayload(doc)));
				const expected = captureOutcome(() => referenceParseJsonPayload(doc, pred));
				expect(actual, `trial ${trial} (${label}): ${doc}`).toEqual(expected);
			}
		}
	});
});

describe("parseJsonPayload linear work bounds at scale", () => {
	const target = '{"type":"feat","scope":"commit","details":[{"text":"done"}],"issue_refs":["#1441"]}';

	it("parses deeply nested wrong-shape JSON once instead of re-parsing every nested level", () => {
		const input = `${'{"n":'.repeat(600)}1${"}".repeat(600)}\n${target}`;
		const stats = trackJsonParseCalls();
		const parsed = parseJsonPayload(input, isCommitAnalysis);
		expect(parsed.type).toBe("feat");
		expect(parsed.details).toEqual([{ text: "done" }]);
		expect(stats.calls).toBeLessThanOrEqual(2);
		expect(stats.chars).toBeLessThanOrEqual(input.length * 2);
	});

	it("parses wide wrong-shape JSON with thousands of nested objects once instead of per child", () => {
		const items = Array.from({ length: 1000 }, (_, i) => ({
			id: i,
			file: `src/file-${i}.ts`,
			meta: { lines: i },
		}));
		const input = `${JSON.stringify({ thinking: "trace", items })}\n${target}`;
		const stats = trackJsonParseCalls();
		const parsed = parseJsonPayload(input, isCommitAnalysis);
		expect(parsed.type).toBe("feat");
		expect(stats.calls).toBeLessThanOrEqual(2);
		expect(stats.chars).toBeLessThanOrEqual(input.length * 2);
	});

	it("avoids quadratic re-parsing on deeply nested broken JSON wrappers", () => {
		const input = `${'{"a":'.repeat(400)}${target}${", broken}".repeat(400)}`;
		const stats = trackJsonParseCalls();
		const parsed = parseJsonPayload(input, isCommitAnalysis);
		expect(parsed.type).toBe("feat");
		expect(stats.calls).toBeLessThanOrEqual(2);
		expect(stats.chars).toBeLessThanOrEqual(input.length * 2);
	});

	it("keeps deeply nested objects with array-index keys linear without re-parsing children", () => {
		const input = `${'{"x":1,"0":'.repeat(400)}1${"}".repeat(400)}\n${target}`;
		const stats = trackJsonParseCalls();
		const parsed = parseJsonPayload(input, isCommitAnalysis);
		expect(parsed.type).toBe("feat");
		expect(stats.calls).toBeLessThanOrEqual(2);
		expect(stats.chars).toBeLessThanOrEqual(input.length * 2);
	});

	it("keeps deeply nested JSON containing string-interior braces linear", () => {
		const input = `${'{"n":'.repeat(400)}"empty {} and {   }"${"}".repeat(400)}\n${target}`;
		const stats = trackJsonParseCalls();
		const parsed = parseJsonPayload(input, isCommitAnalysis);
		expect(parsed.type).toBe("feat");
		expect(stats.calls).toBeLessThanOrEqual(4);
		expect(stats.chars).toBeLessThanOrEqual(input.length * 2);
	});

	it("scans thousands of unclosed prose and quoted braces in linear time", () => {
		const codeProse = `${"function step() { const x = { active: true; // unclosed\n".repeat(2000)}\n${target}`;
		const quotedBraces = `${'{"draft": 1 '.repeat(3000)}\n${target}`;
		const stats = trackJsonParseCalls();
		const start = performance.now();
		const parsedCode = parseJsonPayload(codeProse, isCommitAnalysis);
		const parsedQuoted = parseJsonPayload(quotedBraces, isCommitAnalysis);
		const elapsedMs = performance.now() - start;
		expect(parsedCode.type).toBe("feat");
		expect(parsedQuoted.type).toBe("feat");
		expect(stats.calls).toBeLessThanOrEqual(2);
		expect(elapsedMs).toBeLessThan(500);
	});

	it("keeps deeply nested JSON with an innermost duplicate key linear and matches overwritten values", () => {
		const d = 2000;
		const primitiveDup = `${'{"a":'.repeat(d)}{"b":1,"b":2}${"}".repeat(d)}`;
		const stats = trackJsonParseCalls();
		const start = performance.now();
		expect(() => parseJsonPayload(primitiveDup, isNever)).toThrow(
			"No JSON payload of the expected shape in response",
		);
		const elapsedMs = performance.now() - start;
		expect(stats.calls).toBeLessThanOrEqual(1);
		expect(stats.chars).toBeLessThanOrEqual(primitiveDup.length * 2);
		expect(elapsedMs).toBeLessThan(500);

		const overwrittenTarget = `${'{"a":'.repeat(d)}{"b":{"id":42,"s":"\\ud83d\\ude00\\n\\t\\"\\\\","n":-0},"b":{"other":true}}${"}".repeat(d)}`;
		const stats2 = trackJsonParseCalls();
		const matched = parseJsonPayload(overwrittenTarget, isIdObject) as { id: number; s: string; n: number };
		expect(matched.id).toBe(42);
		expect(matched.s).toBe('😀\n\t"\\');
		expect(Object.is(matched.n, -0)).toBe(true);
		expect(stats2.calls).toBeLessThanOrEqual(1);
		expect(stats2.chars).toBeLessThanOrEqual(overwrittenTarget.length * 2);
	});

	it("keeps deeply nested valid and failing string-interior JSON objects linear", () => {
		const d = 2000;
		const validNested = `{"x":["{", ${'":{", '.repeat(d)}":1${"}".repeat(d + 1)}"]}`;
		const failingNested = `{"x":["{", ${'":{", '.repeat(d)}":x${"}".repeat(d + 1)}"]}`;
		const dupInsideString = `{"x":["{", ${'":{", '.repeat(d)}":1,",":2${"}".repeat(d + 1)}"]}`;

		for (const input of [validNested, failingNested, dupInsideString]) {
			const stats = trackJsonParseCalls();
			const start = performance.now();
			expect(() => parseJsonPayload(input, isNever)).toThrow("No JSON payload of the expected shape in response");
			const elapsedMs = performance.now() - start;
			expect(stats.calls).toBeLessThanOrEqual(2);
			expect(stats.chars).toBeLessThanOrEqual(input.length * 2);
			expect(elapsedMs).toBeLessThan(500);
		}
	});

	it("rejects lane-merging out-of-string backslashes in linear time while preserving escaped-quote string parity", () => {
		const d = 2000;
		const nestedCloses = `${'{"k":\\"'.repeat(d)}"${"}".repeat(d)}`;
		const singleClose = `${'{"k":\\"'.repeat(d)}"}`;
		const prosePrefixed = `Model draft output:\n${singleClose}\n${target}`;
		const escapedQuoteNested = `${'{"s":"\\"escaped \\\\\\" {text}\\"","n":'.repeat(d)}1${"}".repeat(d)}\n${target}`;

		for (const input of [nestedCloses, singleClose]) {
			const stats = trackJsonParseCalls();
			const start = performance.now();
			expect(() => parseJsonPayload(input, isNever)).toThrow("No JSON payload found in response");
			const elapsedMs = performance.now() - start;
			expect(stats.calls).toBeLessThanOrEqual(1);
			expect(stats.chars).toBeLessThanOrEqual(input.length * 2);
			expect(elapsedMs).toBeLessThan(500);
		}

		const statsProse = trackJsonParseCalls();
		const startProse = performance.now();
		const proseParsed = parseJsonPayload(prosePrefixed, isCommitAnalysis);
		const elapsedProseMs = performance.now() - startProse;
		expect(proseParsed.type).toBe("feat");
		expect(proseParsed.details).toEqual([{ text: "done" }]);
		expect(statsProse.calls).toBeLessThanOrEqual(2);
		expect(elapsedProseMs).toBeLessThan(500);

		const statsEscaped = trackJsonParseCalls();
		const startEscaped = performance.now();
		const escapedParsed = parseJsonPayload(escapedQuoteNested, isCommitAnalysis);
		const elapsedEscapedMs = performance.now() - startEscaped;
		expect(escapedParsed.type).toBe("feat");
		expect(escapedParsed.details).toEqual([{ text: "done" }]);
		expect(statsEscaped.calls).toBeLessThanOrEqual(2);
		expect(statsEscaped.chars).toBeLessThanOrEqual(escapedQuoteNested.length * 2);
		expect(elapsedEscapedMs).toBeLessThan(500);
	});
});
