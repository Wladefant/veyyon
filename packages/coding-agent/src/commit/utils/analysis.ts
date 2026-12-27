import type { AssistantMessage, ToolCall } from "@veyyon/ai";
import type { ChangelogCategory, ConventionalAnalysis, ConventionalDetail } from "../types";

export function extractToolCall(message: AssistantMessage, name: string): ToolCall | undefined {
	return message.content.find(content => content.type === "toolCall" && content.name === name) as ToolCall | undefined;
}

export function extractTextContent(message: AssistantMessage): string {
	return message.content
		.filter(content => content.type === "text")
		.map(content => content.text)
		.join("")
		.trim();
}

const CODE_TAB = 0x09;
const CODE_LF = 0x0a;
const CODE_CR = 0x0d;
const CODE_SPACE = 0x20;
const CODE_QUOTE = 0x22;
const CODE_PLUS = 0x2b;
const CODE_COMMA = 0x2c;
const CODE_MINUS = 0x2d;
const CODE_DOT = 0x2e;
const CODE_SLASH = 0x2f;
const CODE_ZERO = 0x30;
const CODE_ONE = 0x31;
const CODE_NINE = 0x39;
const CODE_COLON = 0x3a;
const CODE_UPPER_A = 0x41;
const CODE_UPPER_E = 0x45;
const CODE_UPPER_F = 0x46;
const CODE_LBRACKET = 0x5b;
const CODE_BACKSLASH = 0x5c;
const CODE_RBRACKET = 0x5d;
const CODE_LOWER_A = 0x61;
const CODE_LOWER_B = 0x62;
const CODE_LOWER_E = 0x65;
const CODE_LOWER_F = 0x66;
const CODE_LOWER_N = 0x6e;
const CODE_LOWER_R = 0x72;
const CODE_LOWER_T = 0x74;
const CODE_LOWER_U = 0x75;
const CODE_LBRACE = 0x7b;
const CODE_RBRACE = 0x7d;

const FRAME_OBJECT = 0;
const FRAME_ARRAY = 1;

const STATE_EXPECT_FIRST_OR_END = 0;
const STATE_EXPECT_COLON = 1;
const STATE_EXPECT_VALUE = 2;
const STATE_EXPECT_COMMA_OR_END = 3;
const STATE_EXPECT_KEY = 4;

interface BraceTable {
	readonly starts: number[];
	readonly ends: number[];
}

interface OrderedObjectsResult {
	readonly objects: Record<string, unknown>[];
	readonly offsets: number[];
}

interface ValidatorFrame {
	readonly kind: typeof FRAME_OBJECT | typeof FRAME_ARRAY;
	readonly start: number;
	state: number;
	valid: boolean;
}

type TextualWalkFrame =
	| {
			readonly kind: "object";
			readonly value: Record<string, unknown>;
			nextKey: string | undefined;
			expectingKey: boolean;
	  }
	| {
			readonly kind: "array";
			readonly value: unknown[];
			index: number;
	  };

type BuildFrame =
	| {
			readonly kind: "object";
			readonly value: Record<string, unknown>;
			nextKey: string | undefined;
			expectingKey: boolean;
	  }
	| {
			readonly kind: "array";
			readonly value: unknown[];
	  };

type NestedSearchResult =
	| { readonly status: "matched"; readonly value: unknown }
	| { readonly status: "exhausted" }
	| { readonly status: "deferred" };

function isJsonWhitespace(code: number): boolean {
	return code === CODE_SPACE || code === CODE_TAB || code === CODE_LF || code === CODE_CR;
}

function isHexDigit(code: number): boolean {
	return (
		(code >= CODE_ZERO && code <= CODE_NINE) ||
		(code >= CODE_UPPER_A && code <= CODE_UPPER_F) ||
		(code >= CODE_LOWER_A && code <= CODE_LOWER_F)
	);
}

function hexValue(code: number): number {
	if (code <= CODE_NINE) return code - CODE_ZERO;
	if (code <= CODE_UPPER_F) return code - CODE_UPPER_A + 10;
	return code - CODE_LOWER_A + 10;
}

function isJsonDelimiter(code: number): boolean {
	return (
		isJsonWhitespace(code) ||
		code === CODE_COMMA ||
		code === CODE_RBRACE ||
		code === CODE_RBRACKET ||
		code === CODE_COLON ||
		code === CODE_LBRACE ||
		code === CODE_LBRACKET ||
		code === CODE_QUOTE
	);
}

/** Decode the body of a validated RFC 8259 JSON string literal without invoking `JSON.parse`. */
function decodeJsonString(text: string, contentStart: number, contentEnd: number): string {
	let out = "";
	let chunkStart = contentStart;
	for (let i = contentStart; i < contentEnd; i++) {
		if (text.charCodeAt(i) !== CODE_BACKSLASH) continue;
		if (i > chunkStart) out += text.slice(chunkStart, i);
		const esc = text.charCodeAt(i + 1);
		if (esc === CODE_LOWER_U) {
			const codeUnit =
				(hexValue(text.charCodeAt(i + 2)) << 12) |
				(hexValue(text.charCodeAt(i + 3)) << 8) |
				(hexValue(text.charCodeAt(i + 4)) << 4) |
				hexValue(text.charCodeAt(i + 5));
			out += String.fromCharCode(codeUnit);
			i += 5;
		} else {
			switch (esc) {
				case CODE_QUOTE:
					out += '"';
					break;
				case CODE_BACKSLASH:
					out += "\\";
					break;
				case CODE_SLASH:
					out += "/";
					break;
				case CODE_LOWER_B:
					out += "\b";
					break;
				case CODE_LOWER_F:
					out += "\f";
					break;
				case CODE_LOWER_N:
					out += "\n";
					break;
				case CODE_LOWER_R:
					out += "\r";
					break;
				case CODE_LOWER_T:
					out += "\t";
					break;
				default:
					out += String.fromCharCode(esc);
			}
			i += 1;
		}
		chunkStart = i + 1;
	}
	if (chunkStart < contentEnd) out += text.slice(chunkStart, contentEnd);
	return out;
}

/** Match ECMA-262 `JSON.parse`'s `CreateDataProperty` semantics, including own `"__proto__"`. */
function setJsonProperty(target: Record<string, unknown>, key: string, value: unknown): void {
	if (key === "__proto__") {
		Object.defineProperty(target, key, {
			value,
			writable: true,
			enumerable: true,
			configurable: true,
		});
	} else {
		target[key] = value;
	}
}

/**
 * True when `key` is an ECMA-262 array index (`0` .. `2^32 - 2`), which
 * `Object.keys` orders ahead of non-index string keys regardless of JSON source
 * order.
 */
function isArrayIndexKey(key: string): boolean {
	const len = key.length;
	if (len === 0 || len > 10) return false;
	const first = key.charCodeAt(0);
	if (first === CODE_ZERO) return len === 1;
	if (first < CODE_ONE || first > CODE_NINE) return false;
	let value = first - CODE_ZERO;
	for (let i = 1; i < len; i++) {
		const c = key.charCodeAt(i);
		if (c < CODE_ZERO || c > CODE_NINE) return false;
		value = value * 10 + (c - CODE_ZERO);
	}
	return value <= 0xfffffffe;
}

/**
 * True when `text[start..end]` starts like an RFC 8259 JSON object: `{` plus
 * optional JSON whitespace followed by either the matching `}` or a first
 * double-quoted key followed by `:`. Has zero false negatives on valid JSON
 * objects and scans each key at most once across the entire input.
 */
function looksLikeJsonObjectStart(text: string, start: number, end: number): boolean {
	let i = start + 1;
	while (i < end && isJsonWhitespace(text.charCodeAt(i))) i++;
	const code = text.charCodeAt(i);
	if (code === CODE_RBRACE) return i === end;
	if (code !== CODE_QUOTE) return false;
	i++;
	while (i < end) {
		const c = text.charCodeAt(i);
		if (c === CODE_BACKSLASH) {
			i += 2;
			continue;
		}
		if (c === CODE_QUOTE) {
			i++;
			while (i < end && isJsonWhitespace(text.charCodeAt(i))) i++;
			return i < end && text.charCodeAt(i) === CODE_COLON;
		}
		if (c < CODE_SPACE) return false;
		i++;
	}
	return false;
}

function hasPossibleObjectOpen(text: string, braceIndex: number): boolean {
	let i = braceIndex + 1;
	while (i < text.length && isJsonWhitespace(text.charCodeAt(i))) i++;
	if (i >= text.length) return false;
	const code = text.charCodeAt(i);
	return code === CODE_RBRACE || code === CODE_QUOTE;
}

/** Find the matching `}` for a single opening `{` at `start`, ignoring braces inside JSON strings. */
function findClosingBrace(text: string, start: number): number {
	let depth = 0;
	let inString = false;
	const len = text.length;
	for (let i = start; i < len; i++) {
		const c = text.charCodeAt(i);
		if (inString) {
			if (c === CODE_QUOTE) {
				inString = false;
			} else if (c === CODE_BACKSLASH) {
				i++;
			}
			continue;
		}
		if (c === CODE_QUOTE) {
			inString = true;
		} else if (c === CODE_LBRACE) {
			depth++;
		} else if (c === CODE_RBRACE && --depth === 0) {
			return i;
		}
	}
	return -1;
}

/**
 * Single backward O(N) pass computing the exact matching `}` for every `{` at
 * or after `fromIndex` under the 3-state string/escape automaton:
 *   state 0 = outside string
 *   state 1 = inside string, not escaped
 *   state 2 = inside string, escaped
 *
 * Each state tracks both the slot index of the next unmatched `}` and the
 * index of the next out-of-string `\` along its suffix trajectory. A span
 * containing an out-of-string `\` can never be valid JSON and is the only way
 * state-0 and state-1/2 lanes can merge at a subsequent `"`, so dropping those
 * spans keeps emitted candidates on disjoint parity lanes in linear time.
 */
function matchBalancedBraces(text: string, fromIndex: number): BraceTable {
	const closePos: number[] = [];
	const nextAfterClose: number[] = [];
	const starts: number[] = [];
	const ends: number[] = [];
	let nc0 = -1;
	let nc1 = -1;
	let nc2 = -1;
	let bs0 = text.length;
	let bs1 = text.length;
	let bs2 = text.length;

	for (let i = text.length - 1; i >= fromIndex; i--) {
		const c = text.charCodeAt(i);
		if (c !== CODE_QUOTE && c !== CODE_BACKSLASH && c !== CODE_LBRACE && c !== CODE_RBRACE) {
			nc2 = nc1;
			bs2 = bs1;
			continue;
		}
		const newNc2 = nc1;
		const newNc1 = c === CODE_BACKSLASH ? nc2 : c === CODE_QUOTE ? nc0 : nc1;
		const newBs2 = bs1;
		const newBs1 = c === CODE_BACKSLASH ? bs2 : c === CODE_QUOTE ? bs0 : bs1;
		bs0 = c === CODE_BACKSLASH ? i : c === CODE_QUOTE ? bs1 : bs0;
		bs1 = newBs1;
		bs2 = newBs2;
		let newNc0 = nc0;
		if (c === CODE_QUOTE) {
			newNc0 = nc1;
		} else if (c === CODE_RBRACE) {
			const slot = closePos.length;
			closePos.push(i);
			nextAfterClose.push(nc0);
			newNc0 = slot;
		} else if (c === CODE_LBRACE) {
			if (nc0 !== -1) {
				const closeIndex = closePos[nc0]!;
				newNc0 = nextAfterClose[nc0]!;
				if (bs0 > closeIndex && looksLikeJsonObjectStart(text, i, closeIndex)) {
					starts.push(i);
					ends.push(closeIndex);
				}
			} else {
				newNc0 = -1;
			}
		}
		nc0 = newNc0;
		nc1 = newNc1;
		nc2 = newNc2;
	}

	starts.reverse();
	ends.reverse();
	return { starts, ends };
}

/**
 * Walk a valid, duplicate-free JSON object span `[start, end]` in source order
 * and collect its already-parsed objects and `{` offsets in exact textual
 * order, immune to JS integer-key reordering.
 */
function collectObjectsInTextualOrder(
	text: string,
	start: number,
	end: number,
	root: Record<string, unknown>,
): OrderedObjectsResult {
	const objects: Record<string, unknown>[] = [root];
	const offsets: number[] = [start];
	const stack: TextualWalkFrame[] = [{ kind: "object", value: root, nextKey: undefined, expectingKey: true }];
	let i = start + 1;

	while (i <= end && stack.length > 0) {
		while (i <= end && isJsonWhitespace(text.charCodeAt(i))) i++;
		if (i > end) break;
		const c = text.charCodeAt(i);
		const top = stack[stack.length - 1]!;

		if (c === CODE_RBRACE || c === CODE_RBRACKET) {
			stack.pop();
			i++;
			continue;
		}
		if (c === CODE_COMMA) {
			if (top.kind === "object") top.expectingKey = true;
			i++;
			continue;
		}
		if (c === CODE_COLON) {
			if (top.kind === "object") top.expectingKey = false;
			i++;
			continue;
		}
		if (c === CODE_QUOTE) {
			const quoteStart = i;
			let hasEscape = false;
			i++;
			while (i <= end) {
				const sc = text.charCodeAt(i);
				if (sc === CODE_BACKSLASH) {
					hasEscape = true;
					i += 2;
					continue;
				}
				if (sc === CODE_QUOTE) break;
				i++;
			}
			const quoteEnd = i;
			i++;
			if (top.kind === "object" && top.expectingKey) {
				top.nextKey = hasEscape
					? decodeJsonString(text, quoteStart + 1, quoteEnd)
					: text.slice(quoteStart + 1, quoteEnd);
				top.expectingKey = false;
			} else if (top.kind === "array") {
				top.index++;
			}
			continue;
		}
		if (c === CODE_LBRACE) {
			const child = (top.kind === "object" ? top.value[top.nextKey!] : top.value[top.index++]) as Record<
				string,
				unknown
			>;
			objects.push(child);
			offsets.push(i);
			stack.push({ kind: "object", value: child, nextKey: undefined, expectingKey: true });
			i++;
			continue;
		}
		if (c === CODE_LBRACKET) {
			const child = (top.kind === "object" ? top.value[top.nextKey!] : top.value[top.index++]) as unknown[];
			stack.push({ kind: "array", value: child, index: 0 });
			i++;
			continue;
		}
		// Primitive literal (`true`, `false`, `null`, or JSON number).
		while (i <= end && !isJsonDelimiter(text.charCodeAt(i))) i++;
		if (top.kind === "array") top.index++;
	}

	return { objects, offsets };
}

function attachBuiltValue(frame: BuildFrame, value: unknown): void {
	if (frame.kind === "object") {
		setJsonProperty(frame.value, frame.nextKey!, value);
	} else {
		frame.value.push(value);
	}
}

/**
 * Single iterative O(N) pass over an already-validated JSON object span
 * `[start, end]` that contains duplicate keys. Builds every nested object in
 * exact textual `{` order — retaining overwritten duplicate-key object values
 * in `objects` while applying last-write-wins on each parent — without
 * re-invoking `JSON.parse` on ancestor or sibling spans.
 */
function parseValidSpanObjectsInTextualOrder(text: string, start: number, end: number): OrderedObjectsResult {
	const root: Record<string, unknown> = {};
	const objects: Record<string, unknown>[] = [root];
	const offsets: number[] = [start];
	const stack: BuildFrame[] = [{ kind: "object", value: root, nextKey: undefined, expectingKey: true }];
	let i = start + 1;

	while (i <= end && stack.length > 0) {
		while (i <= end && isJsonWhitespace(text.charCodeAt(i))) i++;
		if (i > end) break;
		const c = text.charCodeAt(i);
		const top = stack[stack.length - 1]!;

		if (c === CODE_RBRACE || c === CODE_RBRACKET) {
			stack.pop();
			i++;
			continue;
		}
		if (c === CODE_COMMA) {
			if (top.kind === "object") top.expectingKey = true;
			i++;
			continue;
		}
		if (c === CODE_COLON) {
			if (top.kind === "object") top.expectingKey = false;
			i++;
			continue;
		}
		if (c === CODE_QUOTE) {
			const quoteStart = i;
			let hasEscape = false;
			i++;
			while (i <= end) {
				const sc = text.charCodeAt(i);
				if (sc === CODE_BACKSLASH) {
					hasEscape = true;
					i += 2;
					continue;
				}
				if (sc === CODE_QUOTE) break;
				i++;
			}
			const quoteEnd = i;
			i++;
			const decoded = hasEscape
				? decodeJsonString(text, quoteStart + 1, quoteEnd)
				: text.slice(quoteStart + 1, quoteEnd);
			if (top.kind === "object" && top.expectingKey) {
				top.nextKey = decoded;
				top.expectingKey = false;
			} else {
				attachBuiltValue(top, decoded);
			}
			continue;
		}
		if (c === CODE_LBRACE) {
			const child: Record<string, unknown> = {};
			attachBuiltValue(top, child);
			objects.push(child);
			offsets.push(i);
			stack.push({ kind: "object", value: child, nextKey: undefined, expectingKey: true });
			i++;
			continue;
		}
		if (c === CODE_LBRACKET) {
			const child: unknown[] = [];
			attachBuiltValue(top, child);
			stack.push({ kind: "array", value: child });
			i++;
			continue;
		}
		if (c === CODE_LOWER_T) {
			attachBuiltValue(top, true);
			i += 4;
			continue;
		}
		if (c === CODE_LOWER_F) {
			attachBuiltValue(top, false);
			i += 5;
			continue;
		}
		if (c === CODE_LOWER_N) {
			attachBuiltValue(top, null);
			i += 4;
			continue;
		}
		const numStart = i;
		while (i <= end && !isJsonDelimiter(text.charCodeAt(i))) i++;
		attachBuiltValue(top, Number(text.slice(numStart, i)));
	}

	return { objects, offsets };
}

/** Collect exact structural `{` offsets (outside strings) for a valid JSON span `[start, end]`. */
function collectStructuralBraceOffsets(text: string, start: number, end: number): number[] {
	let inString = false;
	const offsets: number[] = [];
	for (let i = start; i <= end; i++) {
		const c = text.charCodeAt(i);
		if (inString) {
			if (c === CODE_QUOTE) {
				inString = false;
			} else if (c === CODE_BACKSLASH) {
				i++;
			}
			continue;
		}
		if (c === CODE_QUOTE) {
			inString = true;
		} else if (c === CODE_LBRACE) {
			offsets.push(i);
		}
	}
	return offsets;
}

/**
 * Inspect nested objects inside an already-parsed JSON object `[start, end]`
 * without re-slicing or re-parsing nested JSON spans.
 *
 * When no string-interior brace candidates exist inside `[start, end]`, tests
 * all nested objects directly in textual order and reports `"matched"` or
 * `"exhausted"` so the caller can skip past `end`. When string-interior brace
 * candidates exist, caches every nested structural object in `parsedByStart`
 * and returns `"deferred"` so the main loop evaluates structural and
 * string-interior candidates together in exact ascending character order with
 * full parsed-object reuse and linear invalid-span marking on both parity lanes.
 */
function inspectParsedSpan(
	text: string,
	start: number,
	end: number,
	parsed: Record<string, unknown>,
	isPayload: (value: unknown) => boolean,
	parsedByStart: Map<number, Record<string, unknown>>,
): NestedSearchResult {
	if (end - start <= 1) return { status: "exhausted" };

	let inString = false;
	let colonCount = 0;
	let structuralBraceCount = 0;
	let hasStringBraceCandidate = false;
	for (let i = start; i <= end; i++) {
		const c = text.charCodeAt(i);
		if (inString) {
			if (c === CODE_QUOTE) {
				inString = false;
			} else if (c === CODE_BACKSLASH) {
				i++;
			} else if (!hasStringBraceCandidate && c === CODE_LBRACE && hasPossibleObjectOpen(text, i)) {
				hasStringBraceCandidate = true;
			}
			continue;
		}
		if (c === CODE_QUOTE) {
			inString = true;
		} else if (c === CODE_COLON) {
			colonCount++;
		} else if (c === CODE_LBRACE) {
			structuralBraceCount++;
		}
	}

	if (structuralBraceCount === 1) {
		return hasStringBraceCandidate ? { status: "deferred" } : { status: "exhausted" };
	}

	const objects: Record<string, unknown>[] = [];
	let totalKeys = 0;
	let hasArrayIndexMultiKey = false;
	const dfsStack: unknown[] = [parsed];
	const childBuf: unknown[] = [];

	while (dfsStack.length > 0) {
		const current = dfsStack.pop();
		if (Array.isArray(current)) {
			for (let k = current.length - 1; k >= 0; k--) {
				const item = current[k];
				if (typeof item === "object" && item !== null) dfsStack.push(item);
			}
		} else if (typeof current === "object" && current !== null) {
			const record = current as Record<string, unknown>;
			objects.push(record);
			let keyCount = 0;
			let firstKey = "";
			const childStart = childBuf.length;
			for (const key in record) {
				if (keyCount === 0) firstKey = key;
				keyCount++;
				const child = record[key];
				if (typeof child === "object" && child !== null) childBuf.push(child);
			}
			totalKeys += keyCount;
			if (!hasArrayIndexMultiKey && keyCount >= 2 && isArrayIndexKey(firstKey)) {
				hasArrayIndexMultiKey = true;
			}
			for (let k = childBuf.length - 1; k >= childStart; k--) {
				dfsStack.push(childBuf[k]!);
			}
			childBuf.length = childStart;
		}
	}

	let orderedObjects: Record<string, unknown>[];
	let structuralOffsets: number[] | undefined;

	if (totalKeys !== colonCount) {
		const rebuilt = parseValidSpanObjectsInTextualOrder(text, start, end);
		orderedObjects = rebuilt.objects;
		structuralOffsets = rebuilt.offsets;
	} else if (hasArrayIndexMultiKey) {
		const ordered = collectObjectsInTextualOrder(text, start, end, parsed);
		orderedObjects = ordered.objects;
		structuralOffsets = ordered.offsets;
	} else {
		orderedObjects = objects;
	}

	if (!hasStringBraceCandidate) {
		for (let k = 1; k < orderedObjects.length; k++) {
			const candidate = orderedObjects[k]!;
			if (isPayload(candidate)) return { status: "matched", value: candidate };
		}
		return { status: "exhausted" };
	}

	const offsets = structuralOffsets ?? collectStructuralBraceOffsets(text, start, end);
	for (let k = 1; k < orderedObjects.length; k++) {
		const offset = offsets[k]!;
		if (!parsedByStart.has(offset)) {
			parsedByStart.set(offset, orderedObjects[k]!);
		}
	}
	return { status: "deferred" };
}

function acceptValidatorValue(frame: ValidatorFrame): void {
	if (frame.kind === FRAME_OBJECT) {
		if (frame.state === STATE_EXPECT_VALUE) frame.state = STATE_EXPECT_COMMA_OR_END;
		else frame.valid = false;
	} else {
		if (frame.state === STATE_EXPECT_FIRST_OR_END || frame.state === STATE_EXPECT_VALUE) {
			frame.state = STATE_EXPECT_COMMA_OR_END;
		} else {
			frame.valid = false;
		}
	}
}

/**
 * Single linear RFC 8259 grammar pass over a balanced `{...}` span `[start, end]`
 * that failed `JSON.parse`. Records every State-0 `{` inside `[start, end]`
 * whose JSON syntax is invalid so nested broken wrappers do not trigger O(D^2)
 * failing `JSON.parse` calls, while leaving valid nested objects and State-1
 * string-interior `{` positions untouched.
 */
function markInvalidState0Objects(
	text: string,
	start: number,
	end: number,
	invalidStarts: Set<number>,
	validatedStarts: Set<number>,
): void {
	const stack: ValidatorFrame[] = [];
	let i = start;

	while (i <= end) {
		while (i <= end && isJsonWhitespace(text.charCodeAt(i))) i++;
		if (i > end) break;
		const ch = text.charCodeAt(i);

		if (ch === CODE_LBRACE) {
			if (stack.length > 0) acceptValidatorValue(stack[stack.length - 1]!);
			validatedStarts.add(i);
			stack.push({ kind: FRAME_OBJECT, start: i, state: STATE_EXPECT_FIRST_OR_END, valid: true });
			i++;
			continue;
		}

		if (stack.length === 0) {
			i++;
			continue;
		}

		const top = stack[stack.length - 1]!;

		if (ch === CODE_RBRACE) {
			let poppedUnclosedArray = false;
			while (stack.length > 0 && stack[stack.length - 1]!.kind === FRAME_ARRAY) {
				stack.pop();
				poppedUnclosedArray = true;
			}
			const frame = stack.pop();
			if (frame) {
				const isValid =
					!poppedUnclosedArray &&
					frame.valid &&
					(frame.state === STATE_EXPECT_FIRST_OR_END || frame.state === STATE_EXPECT_COMMA_OR_END);
				if (!isValid) {
					invalidStarts.add(frame.start);
					if (stack.length > 0) stack[stack.length - 1]!.valid = false;
				}
			}
			i++;
			continue;
		}

		if (ch === CODE_LBRACKET) {
			acceptValidatorValue(top);
			stack.push({ kind: FRAME_ARRAY, start: i, state: STATE_EXPECT_FIRST_OR_END, valid: true });
			i++;
			continue;
		}

		if (ch === CODE_RBRACKET) {
			if (top.kind === FRAME_ARRAY) {
				stack.pop();
				const isValid =
					top.valid && (top.state === STATE_EXPECT_FIRST_OR_END || top.state === STATE_EXPECT_COMMA_OR_END);
				if (!isValid && stack.length > 0) stack[stack.length - 1]!.valid = false;
			} else {
				top.valid = false;
			}
			i++;
			continue;
		}

		if (ch === CODE_QUOTE) {
			let strValid = true;
			i++;
			while (i <= end) {
				const sc = text.charCodeAt(i);
				if (sc === CODE_BACKSLASH) {
					if (i + 1 > end) {
						strValid = false;
						i++;
						break;
					}
					const esc = text.charCodeAt(i + 1);
					i += 2;
					if (esc === CODE_LOWER_U) {
						if (
							i + 4 > end ||
							!isHexDigit(text.charCodeAt(i)) ||
							!isHexDigit(text.charCodeAt(i + 1)) ||
							!isHexDigit(text.charCodeAt(i + 2)) ||
							!isHexDigit(text.charCodeAt(i + 3))
						) {
							strValid = false;
						}
					} else if (
						esc !== CODE_QUOTE &&
						esc !== CODE_BACKSLASH &&
						esc !== CODE_SLASH &&
						esc !== CODE_LOWER_B &&
						esc !== CODE_LOWER_F &&
						esc !== CODE_LOWER_N &&
						esc !== CODE_LOWER_R &&
						esc !== CODE_LOWER_T
					) {
						strValid = false;
					}
					continue;
				}
				if (sc === CODE_QUOTE) {
					i++;
					break;
				}
				if (sc < CODE_SPACE) strValid = false;
				i++;
			}
			if (top.kind === FRAME_OBJECT && (top.state === STATE_EXPECT_FIRST_OR_END || top.state === STATE_EXPECT_KEY)) {
				if (!strValid) top.valid = false;
				top.state = STATE_EXPECT_COLON;
			} else {
				acceptValidatorValue(top);
				if (!strValid) top.valid = false;
			}
			continue;
		}

		if (ch === CODE_COLON) {
			if (top.kind === FRAME_OBJECT && top.state === STATE_EXPECT_COLON) {
				top.state = STATE_EXPECT_VALUE;
			} else {
				top.valid = false;
			}
			i++;
			continue;
		}

		if (ch === CODE_COMMA) {
			if (top.state === STATE_EXPECT_COMMA_OR_END) {
				top.state = top.kind === FRAME_OBJECT ? STATE_EXPECT_KEY : STATE_EXPECT_VALUE;
			} else {
				top.valid = false;
			}
			i++;
			continue;
		}

		if (ch === CODE_MINUS || (ch >= CODE_ZERO && ch <= CODE_NINE)) {
			let numValid = true;
			if (ch === CODE_MINUS) i++;
			if (i > end) {
				numValid = false;
			} else {
				const firstDigit = text.charCodeAt(i);
				if (firstDigit === CODE_ZERO) {
					i++;
					if (i <= end && text.charCodeAt(i) >= CODE_ZERO && text.charCodeAt(i) <= CODE_NINE) {
						numValid = false;
						while (i <= end && text.charCodeAt(i) >= CODE_ZERO && text.charCodeAt(i) <= CODE_NINE) i++;
					}
				} else if (firstDigit >= CODE_ONE && firstDigit <= CODE_NINE) {
					i++;
					while (i <= end && text.charCodeAt(i) >= CODE_ZERO && text.charCodeAt(i) <= CODE_NINE) i++;
				} else {
					numValid = false;
				}
			}
			if (i <= end && text.charCodeAt(i) === CODE_DOT) {
				i++;
				const fracStart = i;
				while (i <= end && text.charCodeAt(i) >= CODE_ZERO && text.charCodeAt(i) <= CODE_NINE) i++;
				if (i === fracStart) numValid = false;
			}
			if (i <= end && (text.charCodeAt(i) === CODE_LOWER_E || text.charCodeAt(i) === CODE_UPPER_E)) {
				i++;
				if (i <= end && (text.charCodeAt(i) === CODE_PLUS || text.charCodeAt(i) === CODE_MINUS)) i++;
				const expStart = i;
				while (i <= end && text.charCodeAt(i) >= CODE_ZERO && text.charCodeAt(i) <= CODE_NINE) i++;
				if (i === expStart) numValid = false;
			}
			if (i <= end && !isJsonDelimiter(text.charCodeAt(i))) {
				numValid = false;
				while (i <= end && !isJsonDelimiter(text.charCodeAt(i))) i++;
			}
			acceptValidatorValue(top);
			if (!numValid) top.valid = false;
			continue;
		}

		if (
			ch === CODE_LOWER_T &&
			text.startsWith("true", i) &&
			(i + 4 > end || isJsonDelimiter(text.charCodeAt(i + 4)))
		) {
			acceptValidatorValue(top);
			i += 4;
			continue;
		}
		if (
			ch === CODE_LOWER_F &&
			text.startsWith("false", i) &&
			(i + 5 > end || isJsonDelimiter(text.charCodeAt(i + 5)))
		) {
			acceptValidatorValue(top);
			i += 5;
			continue;
		}
		if (
			ch === CODE_LOWER_N &&
			text.startsWith("null", i) &&
			(i + 4 > end || isJsonDelimiter(text.charCodeAt(i + 4)))
		) {
			acceptValidatorValue(top);
			i += 4;
			continue;
		}

		top.valid = false;
		i++;
		while (i <= end && !isJsonDelimiter(text.charCodeAt(i))) i++;
	}
}

/**
 * The first JSON object in `text`, whatever surrounds it.
 *
 * A model asked for JSON answers with prose around it, a fenced block, or a
 * brace run that is not JSON at all. Every one of those used to reach
 * `JSON.parse` unguarded and raise a `SyntaxError` at the caller.
 */
export function parseJsonPayload<T>(text: string, isPayload: (value: unknown) => value is T): T;
export function parseJsonPayload(text: string): unknown;
export function parseJsonPayload(text: string, isPayload?: (value: unknown) => boolean): unknown {
	const trimmed = text.trim();
	const firstBrace = trimmed.indexOf("{");
	if (firstBrace === -1) {
		throw new Error("No JSON payload found in response");
	}

	let sawJson = false;
	let skipUntil = -1;
	let tableFrom = firstBrace;
	const invalidStarts = new Set<number>();
	const validatedStarts = new Set<number>();
	const parsedByStart = new Map<number, Record<string, unknown>>();

	// Optimistic single scan for the first brace (covers bare JSON, fenced blocks,
	// and leading wrong-shape JSON without parsing trailing objects twice or
	// allocating a full brace table on the happy path).
	if (hasPossibleObjectOpen(trimmed, firstBrace)) {
		const firstEnd = findClosingBrace(trimmed, firstBrace);
		if (firstEnd !== -1 && looksLikeJsonObjectStart(trimmed, firstBrace, firstEnd)) {
			const firstSlice =
				firstBrace === 0 && firstEnd === trimmed.length - 1 ? trimmed : trimmed.slice(firstBrace, firstEnd + 1);
			let firstParsed: unknown;
			let firstOk = false;
			try {
				firstParsed = JSON.parse(firstSlice) as unknown;
				firstOk = true;
			} catch {
				// First brace run failed JSON.parse; validate State-0 inner objects once
				// so nested broken wrappers skip redundant failing parses in the main scan.
				invalidStarts.add(firstBrace);
				const innerBrace = trimmed.indexOf("{", firstBrace + 1);
				if (innerBrace !== -1 && innerBrace < firstEnd) {
					markInvalidState0Objects(trimmed, firstBrace, firstEnd, invalidStarts, validatedStarts);
				}
			}
			if (firstOk) {
				sawJson = true;
				if (isPayload === undefined || isPayload(firstParsed)) return firstParsed;
				const nested = inspectParsedSpan(
					trimmed,
					firstBrace,
					firstEnd,
					firstParsed as Record<string, unknown>,
					isPayload,
					parsedByStart,
				);
				if (nested.status === "matched") return nested.value;
				if (nested.status === "exhausted") {
					skipUntil = firstEnd;
					const nextBrace = trimmed.indexOf("{", firstEnd + 1);
					if (nextBrace === -1) {
						throw new Error("No JSON payload of the expected shape in response");
					}
					tableFrom = nextBrace;
				} else {
					skipUntil = firstBrace;
				}
			}
		} else if (firstEnd === -1) {
			// The very first brace is unclosed; skip past it into the full backward table.
			skipUntil = firstBrace;
		}
	}

	const table = matchBalancedBraces(trimmed, tableFrom);

	for (let idx = 0; idx < table.starts.length; idx++) {
		const start = table.starts[idx]!;
		if (start <= skipUntil || invalidStarts.has(start)) continue;
		const cached = parsedByStart.get(start);
		if (cached !== undefined) {
			parsedByStart.delete(start);
			sawJson = true;
			if (isPayload === undefined || isPayload(cached)) return cached;
			continue;
		}
		const end = table.ends[idx]!;
		let parsed: unknown;
		try {
			parsed = JSON.parse(trimmed.slice(start, end + 1)) as unknown;
		} catch {
			if (idx + 1 < table.starts.length && table.starts[idx + 1]! < end && !validatedStarts.has(start)) {
				markInvalidState0Objects(trimmed, start, end, invalidStarts, validatedStarts);
			}
			continue;
		}
		sawJson = true;
		if (isPayload === undefined || isPayload(parsed)) return parsed;
		const nested = inspectParsedSpan(
			trimmed,
			start,
			end,
			parsed as Record<string, unknown>,
			isPayload,
			parsedByStart,
		);
		if (nested.status === "matched") return nested.value;
		if (nested.status === "exhausted" && end > skipUntil) {
			skipUntil = end;
		}
	}

	throw new Error(sawJson ? "No JSON payload of the expected shape in response" : "No JSON payload found in response");
}

export function normalizeAnalysis(parsed: {
	type: ConventionalAnalysis["type"];
	scope: string | null;
	details: Array<{ text: string; changelog_category?: ChangelogCategory; user_visible?: boolean }>;
	issue_refs: string[];
}): ConventionalAnalysis {
	return {
		type: parsed.type,
		scope: parsed.scope?.trim() || null,
		// Detail shaping has a single owner in normalizeDetails; do not re-inline
		// the trim / user_visible->changelogCategory gate here or the two copies
		// can drift.
		details: normalizeDetails(parsed.details),
		issueRefs: parsed.issue_refs ?? [],
	};
}

export function normalizeDetails(
	details: Array<{
		text: string;
		changelog_category?: ConventionalDetail["changelogCategory"];
		user_visible?: boolean;
	}>,
): ConventionalDetail[] {
	return details.map(detail => ({
		text: detail.text.trim(),
		changelogCategory: detail.user_visible ? detail.changelog_category : undefined,
		userVisible: detail.user_visible ?? false,
	}));
}
