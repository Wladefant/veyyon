import { PROVIDER_SECRET_FAMILIES, redactProviderSecrets } from "@veyyon/ai/error/error-body";
import { stringifyJsonSafe } from "@veyyon/utils/json";
import { sanitizeText } from "@veyyon/utils/sanitize-text";
import { sanitizeJsonValue } from "../eval/json-sanitizer";
import { currentProducerSecretOwner } from "./producer-owner";

// Hold a complete record before publishing it: a pipe can split a credential at any byte.
// This is accidental-disclosure protection, not a sandbox against encoded or arbitrary exfiltration.
const MAX_RECORD_CHARS = 64 * 1024;
// Local shell capture can scan wider records before spilling them to disk.
const MAX_SHELL_CAPTURE_RECORD_CHARS = 256 * 1024;
const MAX_SCALAR_CHARS = 16 * 1024 * 1024;
const MAX_PENDING_LOOKBEHIND_CHARS = 1024 * 1024;
const MAX_DIRECT_SANITIZE_CHARS = 4 * 1024 * 1024;
export const BLOCKED_OUTPUT_RECORD = "[credential output withheld]";
export const OVERSIZED_OUTPUT_RECORD = "[line over 65,536 chars, not scanned]";
const CREDENTIAL_RECORD =
	/(?<boundary>^|[\s"'{,.?-])(?<mdOpen>\*\*|\*|__|_|`)?["']?(?<key>(?:[A-Za-z0-9]+[_-])*(?:auth|token|secret|password|passwd|pin|cookie|credentials?|authorization|api[_-]?key|private[_-]?key|access[_-]?key)(?:[_-][A-Za-z0-9]+)*)["']?(?:(?:\k<mdOpen>|\*\*|\*|__|_|`)[ \t]*(?:[=:]|\s{2,})|[ \t]*(?:[=:]|\s{2,})(?:\k<mdOpen>|\*\*|\*|__|_|`)?)/i;
const CREDENTIAL_KEY_PREFIX =
	/(?:^|\s+export\s+|[?.,{"'-])(?<mdOpen>\*\*|\*|__|_|`)?(?:[A-Za-z0-9]+[_-])*(?:tok(?:en)?|sec(?:ret)?|pass(?:wd|word)?|pin|cookie|credentials?|authori[sz]ation|api[_-]?(?:k(?:e(?:y)?)?)?|private[_-]?k(?:e(?:y)?)?|access[_-]?k(?:e(?:y)?)?)(?:[_-][A-Za-z0-9]*)?$/i;

// Two ordinary assignments remain useful; a bulk run is an inventory even when
// none of its names says "secret". Hold the prefix until that decision is known.
const ENV_ASSIGNMENT = /^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*=/;
const ENV_MAP_KEY = /^(?:[A-Z_][A-Z0-9_]*|Path|SystemRoot|ComSpec)$/;
const ENV_TABLE_HEADER = /^\s*Name\s+Value\s*$/im;

/** A defs() entry names a variable and its shape, never the variable's value. */
const DEFINITION_SHAPE =
	/^(?:str|string|bool|boolean|int|float|number|bigint|symbol|undefined|null|NoneType|function|module|object(?:\(\d+ keys\))?|Array\(\d+\)|(?:list|tuple|dict|set|frozenset|bytes|bytearray)\(\d+\))(?=$|\r?\n|["'](?:\s*[,)\]]|\s*$)|(?<sourceDelimiter>[ \t]*[,;}]))/;

const PEM_BLOCK = /-----BEGIN ([A-Z ]*PRIVATE KEY)-----[\s\S]*?-----END \1-----/g;
const PEM_START = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const EXTRA_PREFIXED_KEY = /\b(?:github_pat_[A-Za-z0-9_]{22,}|figd_[A-Za-z0-9_-]{16,})/g;
const REDACTION_MARKER = /^(?:\[REDACTED\]|<redacted(?: credential| \d+ chars)?>|#[A-Za-z0-9_]+#)(?=[ \t]*(?:\r?\n|$))/;
const JSON_REDACTION_MARKER = /^(?:\[REDACTED\]|<redacted(?: credential| \d+ chars)?>|#[A-Za-z0-9_]+#)[ \t]*$/;
const NUMERIC_METADATA_KEY = /[_-](?:count|length|size|limit|ttl)$/i;
const NUMERIC_METADATA_VALUE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?n?(?=[ \t]*(?:\r?\n|$|[,;}\]]))/;
const PERSIST_CREDENTIALS_BOOLEAN = /^(?:false|true)(?=[ \t]*(?:\r?\n|$|[,}\]]|(?:\\r)?\\n))/;
const PERSIST_CREDENTIALS_LABEL = /(?:^|[^A-Za-z0-9_-])["']?persist-credentials["']?[ \t]*:[ \t]*$/i;
const EMPTY_CREDENTIAL_VALUE_AT_EOF = /^[ \t]*(?:\r?\n[ \t]*)?$/;
const SOURCE_COMMIT_PIN = /^[ \t]*(?:-[ \t]+)?Source $/i;
const MARKDOWN_COMMIT_LINK =
	/^\[(?:pinned )?source commit\]\(https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/commit\/[a-f0-9]{40}\)(?:\.[ \t]+This PR head is `[a-f0-9]{40}`\.)?(?=[ \t]*(?:\r?\n|$))/i;
const BARE_PROVIDER_SECRET_FAMILIES = PROVIDER_SECRET_FAMILIES.filter(family => !family.name.startsWith("labelled-"));

const MD_AUTH_COLON_SUFFIX = /\b(authori[sz]ation):[ \t]*(\*\*|\*|__|_|`)/gi;
const CREDENTIAL_RECORD_GLOBAL = new RegExp(CREDENTIAL_RECORD.source, "gi");

function allLinesWithinRecordLimit(text: string): boolean {
	let lineStart = 0;
	while (lineStart < text.length) {
		const newline = text.indexOf("\n", lineStart);
		const end = newline < 0 ? text.length : newline;
		const sepLen = newline < 0 ? 0 : 1;
		if (end - lineStart + sepLen > MAX_RECORD_CHARS) return false;
		if (newline < 0) break;
		lineStart = newline + 1;
	}
	return true;
}

function pickSentinel(text: string): string | null {
	for (let code = 0xe000; code <= 0xe0ff; code++) {
		const candidate = String.fromCharCode(code);
		if (!text.includes(candidate)) {
			return candidate;
		}
	}
	return null;
}

function wrapRedact(redact: (text: string) => string): (text: string) => string {
	return (text: string): string => {
		const direct = redact(text);
		if (
			/authori[sz]ation/i.test(text) &&
			text.split("\n").some(isAuthorizationHeading) &&
			direct === redactProviderSecrets(text)
		) {
			const sentinel = pickSentinel(text);
			if (!sentinel) return BLOCKED_OUTPUT_RECORD;
			// Provider header patterns cross newlines. The continuation classifier,
			// not that header pattern, owns the record after a Markdown label.
			const protectedText = text
				.split("\n")
				.map(record => (isAuthorizationHeading(record) ? record.replace(":", sentinel) : record))
				.join("\n");
			return redact(protectedText).replaceAll(sentinel, ":");
		}
		if (!text.includes(":*") && !text.includes(":_") && !text.includes(":`")) {
			return direct;
		}
		if (direct !== redactProviderSecrets(text)) {
			return direct;
		}
		const sentinel = pickSentinel(text);
		if (!sentinel) {
			return direct;
		}
		const swapped = text.replace(MD_AUTH_COLON_SUFFIX, (_match, auth, md) => `${auth}${sentinel}${md}:`);
		const redacted = redact(swapped);
		const restoreRegex = new RegExp(`\\b(authori[sz]ation)${sentinel}(\\*\\*|\\*|__|_|\`):`, "gi");
		const restored = redacted.replace(restoreRegex, "$1:$2");
		return restored.includes(sentinel) ? BLOCKED_OUTPUT_RECORD : restored;
	};
}

function knownCredentialLength(text: string): number {
	if (text.startsWith("-----BEGIN ")) {
		PEM_BLOCK.lastIndex = 0;
		const pem = PEM_BLOCK.exec(text);
		if (pem?.index === 0) return pem[0].length;
	}
	const redacted = redactProviderSecrets(text);
	const bearer = /^(Bearer[ \t]+)<redacted (\d+) chars>/i.exec(redacted);
	if (bearer) return bearer[1]!.length + Number(bearer[2]);
	const marker = text.startsWith("<redacted ") || redacted === text ? null : /^<redacted (\d+) chars>/.exec(redacted);
	if (marker) return Number(marker[1]);
	EXTRA_PREFIXED_KEY.lastIndex = 0;
	const extra = EXTRA_PREFIXED_KEY.exec(text);
	return extra?.index === 0 ? extra[0].length : 0;
}

function isAuthorizationHeading(record: string): boolean {
	return (
		/\bauthori[sz]ation(?:[ \t]*(?:\*\*|\*|__|_|`))?:[ \t]*(?:\*\*|\*|__|_|`)?[ \t]*\r?$/i.test(record) &&
		/^[ \t]*(?:#{1,6}[ \t]+|[-*+][ \t]+|(?:\*\*|\*|__|_|`))/.test(record)
	);
}

function isAuthorizationContinuation(record: string): boolean {
	const value = record.trim();
	// Blank records and new Markdown sections end the one-record context.
	if (!value || /^(?:#{1,6}[ \t]+|[-*+][ \t]+)/.test(value)) return false;
	return true;
}

function classifyCredentialText(text: string, rawRedact?: (text: string) => string): string {
	const redact = rawRedact ? wrapRedact(rawRedact) : undefined;
	const { stripped, toOriginal } = text.includes("^[[")
		? stripCaretCsiWithMap(text)
		: { stripped: text, toOriginal: null };
	CREDENTIAL_RECORD_GLOBAL.lastIndex = 0;
	const labels = CREDENTIAL_RECORD_GLOBAL;
	const spans: { start: number; valueStart: number; end: number }[] = [];
	let authorizationHeading = false;
	let offset = 0;
	for (const record of stripped.split("\n")) {
		if (authorizationHeading && isAuthorizationContinuation(record)) {
			spans.push({
				start: toOriginal ? toOriginal[offset] : offset,
				valueStart: toOriginal ? toOriginal[offset] : offset,
				end: toOriginal ? toOriginal[offset + record.length] : offset + record.length,
			});
		}
		authorizationHeading = isAuthorizationHeading(record);
		offset += record.length + 1;
	}
	for (let match = labels.exec(stripped); match; match = labels.exec(stripped)) {
		const start = labels.lastIndex + /^[ \t]*/.exec(stripped.slice(labels.lastIndex))![0].length;
		const tail = stripped.slice(start);
		// A source pin linking a commit is revision metadata, not a parent PIN.
		const sourceLineStart = stripped.lastIndexOf("\n", match.index) + 1;
		if (
			match.groups!.key.toLowerCase() === "pin" &&
			SOURCE_COMMIT_PIN.test(stripped.slice(sourceLineStart, match.index + match.groups!.boundary.length)) &&
			MARKDOWN_COMMIT_LINK.test(tail)
		)
			continue;
		const escapedBreak = stripped.lastIndexOf("\\n", match.index);
		const logicalLineStart = Math.max(sourceLineStart, escapedBreak >= 0 ? escapedBreak + 2 : 0);
		if (
			PERSIST_CREDENTIALS_LABEL.test(stripped.slice(logicalLineStart, start)) &&
			PERSIST_CREDENTIALS_BOOLEAN.test(tail)
		)
			continue;
		if (match.groups!.key.toLowerCase() === "persist-credentials" && PERSIST_CREDENTIALS_BOOLEAN.test(tail)) continue;
		const shape = match[0].includes(":") ? DEFINITION_SHAPE.exec(tail) : null;
		const sourceType = /\b(?:type|interface)\s+[A-Za-z_$][\w$]*[^;\n]*[={]/.test(stripped.slice(0, match.index));
		if (shape && (!shape.groups?.sourceDelimiter || sourceType)) continue;
		const preceding = stripped.slice(0, match.index);
		const isAuth = /authori[sz]ation/i.test(match.groups!.key);
		const lineStart = Math.max(0, preceding.lastIndexOf("\n") + 1);
		const lineBefore = preceding.slice(lineStart) + match.groups!.boundary;
		const isHeading = /^[ \t]*#{1,6}[ \t]+/.test(lineBefore);
		const hasEmptyTail = !tail || /^[ \t]*(?:\r?\n|$)/.test(tail);
		if ((isHeading || match.groups?.mdOpen || (isAuth && /^[ \t]*[-*+][ \t]+/.test(lineBefore))) && hasEmptyTail) {
			continue;
		}
		if (isAuth) {
			const compoundLabel = /^[ \t]*(?:[-*+][ \t]+)?(?<outerMd>\*\*|\*|__|_|`)[^*_`\n]+[ \t]+$/.exec(lineBefore);
			if (compoundLabel) {
				const outerMd = compoundLabel.groups!.outerMd;
				const closedAfterColon = tail.startsWith(outerMd);
				const closedBeforeColon = match[0].includes(outerMd);
				if (closedAfterColon || closedBeforeColon) {
					const effectiveTail = (closedAfterColon ? tail.slice(outerMd.length) : tail).replace(/^[ \t]*/, "");
					const effectiveEmpty = !effectiveTail || /^(?:\r?\n|$)/.test(effectiveTail);
					if (effectiveEmpty) {
						continue;
					}
				}
			}
		}
		// A key with no value at end-of-output contains no credential to redact.
		if (EMPTY_CREDENTIAL_VALUE_AT_EOF.test(tail)) continue;
		const boundaryLength = match.groups!.boundary.length;
		if (match[0].slice(boundaryLength).includes("\n") || !tail || /^[ \t]*(?:\r?\n|$)/.test(tail)) {
			return BLOCKED_OUTPUT_RECORD;
		}
		if (NUMERIC_METADATA_KEY.test(match.groups!.key) && NUMERIC_METADATA_VALUE.test(tail)) continue;
		if (REDACTION_MARKER.test(tail)) continue;
		if (/^[{[|>]/.test(tail)) return BLOCKED_OUTPUT_RECORD;
		const quoted = isQuote(tail[0]);
		const quoteEnd = quoted ? quotedEnd(tail, 0) : -1;
		if (quoted && quoteEnd === tail.length) return BLOCKED_OUTPUT_RECORD;
		// Unknown unquoted values extend through their physical record.
		const newline = tail.indexOf("\n");
		const knownLength = quoted ? 0 : knownCredentialLength(tail);
		if (!quoted && !knownLength && PEM_START.test(tail)) return BLOCKED_OUTPUT_RECORD;
		const end = quoted ? start + quoteEnd : start + (knownLength || (newline < 0 ? tail.length : newline));
		const rawStart = match.index + boundaryLength;
		const rawValueStart = start + (quoted ? 1 : 0);
		spans.push({
			start: toOriginal ? toOriginal[rawStart] : rawStart,
			valueStart: toOriginal ? toOriginal[rawValueStart] : rawValueStart,
			end: toOriginal ? toOriginal[end] : end,
		});
		labels.lastIndex = Math.max(end + (quoted ? 1 : 0), start + 1);
	}
	PEM_BLOCK.lastIndex = 0;
	for (const pem of stripped.matchAll(PEM_BLOCK)) {
		spans.push({
			start: toOriginal ? toOriginal[pem.index] : pem.index,
			valueStart: toOriginal ? toOriginal[pem.index] : pem.index,
			end: toOriginal ? toOriginal[pem.index + pem[0].length] : pem.index + pem[0].length,
		});
	}
	spans.sort((left, right) => left.start - right.start);
	let count = 0;
	for (const span of spans) {
		const previous = spans[count - 1];
		if (previous && span.start < previous.end) {
			if (span.end > previous.end) {
				previous.end = span.end;
			}
		} else {
			spans[count++] = span;
		}
	}
	spans.length = count;
	let result = "";
	let rawProjection = "";
	let normalizedProjection = "";
	let cursor = 0;
	let index = 0;
	let sensitive = false;
	while (cursor < text.length || index < spans.length) {
		const span = spans[index];
		const end = sensitive ? span.end : (span?.start ?? text.length);
		const fragment = text.slice(cursor, end);
		if (redact) {
			const owned = redact(fragment);
			const normalized = redact(sanitizeText(owned));
			rawProjection += owned;
			normalizedProjection += normalized;
			if (sensitive) {
				const prefix = redact(sanitizeText(redact(text.slice(span.start, span.valueStart))));
				// A contextual owner may change the label as well as its value.
				result += normalized.startsWith(prefix) ? `${prefix}[REDACTED]` : "[REDACTED]";
			} else {
				result += normalized;
			}
		} else {
			result += sensitive ? `${text.slice(span.start, span.valueStart)}[REDACTED]` : fragment;
		}
		cursor = end;
		if (sensitive) {
			index++;
			sensitive = false;
		} else {
			sensitive = span !== undefined;
		}
	}
	if (!redact) return PEM_START.test(result) ? BLOCKED_OUTPUT_RECORD : result;
	const owned = redact(text);
	// Masking must not split a registered literal or change its owner context.
	if (rawProjection === owned && normalizedProjection === redact(sanitizeText(owned))) {
		return PEM_START.test(result) ? BLOCKED_OUTPUT_RECORD : result;
	}
	// A replacement crossing a span boundary is safe only when one complete
	// replacement covers every original credential byte. Reclassification alone
	// cannot prove this: an owner can remove just a PEM header or a label.
	const marker = /(?:#[A-Za-z0-9_]+#|<redacted \d+ chars>|\[REDACTED\])/g;
	const replacement = marker.exec(owned);
	if (!replacement || marker.exec(owned)) return BLOCKED_OUTPUT_RECORD;
	const prefix = owned.slice(0, replacement.index);
	const suffix = owned.slice(replacement.index + replacement[0].length);
	const replacementEnd = text.length - suffix.length;
	if (
		!text.startsWith(prefix) ||
		!text.endsWith(suffix) ||
		replacementEnd < prefix.length ||
		spans.some(span => span.valueStart < prefix.length || span.end > replacementEnd)
	) {
		return BLOCKED_OUTPUT_RECORD;
	}
	return PEM_START.test(owned) ? BLOCKED_OUTPUT_RECORD : sanitizeText(owned);
}

function isQuote(character: string): boolean {
	return character === '"' || character === "'" || character === "`";
}

function quotedEnd(text: string, start: number): number {
	const quote = text[start];
	for (let index = start + 1; index < text.length; index++) {
		if (text[index] === "\\") index++;
		else if (text[index] === quote) return index;
	}
	return text.length;
}

const PRINTED_ANSI_SGR = /^\^\[\[[0-9;]*m/;

// `gh run view --log-failed` spells ESC as `^[`. Its complete CSI brackets
// are display notation, not the start of a JSON or util.inspect container.
const CARET_CSI = /\^\[\[[0-?]*[ !#-&(-/]*[@-Z\\^_`a-z|~]/y;

function caretCsiLength(text: string, start: number): number {
	if (text[start] !== "^") return 0;
	CARET_CSI.lastIndex = start;
	return CARET_CSI.exec(text)?.[0].length ?? 0;
}

function stripCaretCsi(text: string): string {
	if (!text.includes("^[[")) return text;
	let stripped = "";
	for (let index = 0; index < text.length; index++) {
		const escapedCsi = caretCsiLength(text, index);
		if (escapedCsi) {
			index += escapedCsi - 1;
			continue;
		}
		stripped += text[index];
	}
	return stripped;
}

function stripCaretCsiWithMap(text: string): { stripped: string; toOriginal: number[] } {
	let stripped = "";
	const toOriginal: number[] = [];
	for (let index = 0; index < text.length; index++) {
		const escapedCsi = caretCsiLength(text, index);
		if (escapedCsi) {
			index += escapedCsi - 1;
			continue;
		}
		toOriginal.push(index);
		stripped += text[index];
	}
	toOriginal.push(text.length);
	return { stripped, toOriginal };
}

function structuredStart(text: string, skipInlineCode = false): number {
	// Only a complete scalar record owns its quotes. Quotes in raw labels must
	// not consume delimiters belonging to a later structured argument.
	if (!text.includes("{") && !text.includes("[")) return -1;
	let seenNonWhitespace = false;
	for (let start = 0; start < text.length; start++) {
		const escapedCsi = caretCsiLength(text, start);
		if (escapedCsi) {
			start += escapedCsi - 1;
			continue;
		}
		const character = text[start];
		// Inline suggestions can contain unmatched braces; inventory scanning still examines their contents.
		if (skipInlineCode && character === "`") {
			const end = quotedEnd(text, start);
			if (end < text.length && !text.slice(start, end).includes("\n")) {
				start = end;
				seenNonWhitespace = true;
				continue;
			}
		}
		if (character === "^") {
			const sgr = PRINTED_ANSI_SGR.exec(text.slice(start));
			if (sgr) {
				start += sgr[0].length - 1;
				seenNonWhitespace = true;
				continue;
			}
		}
		if (character === '"' && !seenNonWhitespace) {
			const end = quotedEnd(text, start);
			const lineEnd = text.indexOf("\n", end);
			const remainder = text.slice(end + 1, lineEnd < 0 ? text.length : lineEnd);
			if (end < text.length && !remainder.trim()) {
				start = end;
				seenNonWhitespace = true;
				continue;
			}
		}
		if (character === "{") return start;
		if (character === "[") {
			// Runtime severity prefixes and bracketed labels are not arrays.
			const label = /^\[[A-Za-z_][^\n[\]{}]*\]/.exec(text.slice(start));
			if (label) {
				start += label[0].length - 1;
				seenNonWhitespace = true;
				continue;
			}
			return start;
		}
		if (!seenNonWhitespace && !/\s/.test(character)) seenNonWhitespace = true;
	}
	return -1;
}

function hasInventoryKeys(text: string): boolean {
	const start = structuredStart(text);
	const scanStart = start >= 0 ? start : text.search(/\S/);
	const containers: string[] = [];
	let expectingKey = false;
	let keys = 0;
	for (let index = Math.max(scanStart, 0); index < text.length; index++) {
		const code = text.charCodeAt(index);
		const character = text[index];
		if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || (code > 0x7f && /\s/.test(character))) {
			continue;
		}
		const escapedCsi = caretCsiLength(text, index);
		if (escapedCsi) {
			index += escapedCsi - 1;
			continue;
		}
		if (character === "{" || character === "[") {
			containers.push(character);
			expectingKey = character === "{";
		} else if (character === "}" || character === "]") {
			containers.pop();
			expectingKey = false;
		} else if (character === ",") {
			expectingKey = containers.at(-1) === "{";
		} else {
			const tokenStart = index;
			const quoted = isQuote(character);
			if (quoted) index = quotedEnd(text, index);
			else {
				while (index + 1 < text.length) {
					const nextCode = text.charCodeAt(index + 1);
					if (
						(nextCode >= 48 && nextCode <= 57) ||
						(nextCode >= 65 && nextCode <= 90) ||
						(nextCode >= 97 && nextCode <= 122) ||
						nextCode === 95 ||
						nextCode === 36
					) {
						index++;
					} else {
						break;
					}
				}
			}
			if (expectingKey) {
				const name = text.slice(tokenStart + (quoted ? 1 : 0), index + (quoted ? 0 : 1));
				let next = index + 1;
				while (next < text.length && /\s/.test(text[next])) next++;
				if (text[next] === ":" && ENV_MAP_KEY.test(name) && ++keys >= 3) return true;
			}
			expectingKey = false;
		}
	}
	return false;
}

function isInventory(text: string): boolean {
	const plain = stripCaretCsi(text);
	if (ENV_TABLE_HEADER.test(plain)) return true;
	let assignments = 0;
	for (const line of plain.split("\n")) {
		if (!line.trim()) continue;
		assignments = ENV_ASSIGNMENT.test(line) ? assignments + 1 : 0;
		if (assignments >= 3) return true;
	}
	return hasInventoryKeys(plain);
}

// util.inspect prints a RegExp bare (`{ pattern: /\{/ }`), so a delimiter it escapes or
// holds in a class is not structure. Only a value position that closes on its own line
// counts; any other slash is ordinary text, so a lone path segment cannot hide a brace.
const REGEX_LITERAL = /\/(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\[])+\/[dgimsuvy]*/y;
const REGEX_VALUE_START = ":,[{>";

/** Characters after `start` that a RegExp literal opening there covers, or 0. */
function regexLiteralLength(line: string, start: number, depth: number): number {
	let previous = start - 1;
	while (previous >= 0 && (line[previous] === " " || line[previous] === "\t")) previous--;
	// Console arguments are flattened with spaces, so later RegExp arguments may
	// follow a scalar or another RegExp; the complete-literal check below still
	// rejects a lone slash or division operator.
	const consoleArgument = depth === 0 && previous < start - 1;
	if (previous >= 0 && !REGEX_VALUE_START.includes(line[previous]) && !consoleArgument) return 0;
	REGEX_LITERAL.lastIndex = start;
	const match = REGEX_LITERAL.exec(line);
	if (!match) return 0;
	const end = start + match[0].length;
	if (consoleArgument && end < line.length && line[end] !== " " && line[end] !== "\t") return 0;
	return match[0].length - 1;
}

function classifyJsonStringScalar(text: string, first: number): "scalar" | "oversized" | "not-scalar" {
	let inString = true;
	let escaped = false;
	let trailingWhitespace = 0;
	for (let index = first + 1; index < text.length; index++) {
		const code = text.charCodeAt(index);
		if (inString) {
			if (escaped) {
				escaped = false;
			} else if (code === 0x5c) {
				escaped = true;
			} else if (code === 0x22) {
				inString = false;
			} else if (code < 0x20) {
				return "not-scalar";
			}
		} else if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
			trailingWhitespace++;
			if (trailingWhitespace > MAX_RECORD_CHARS) return "not-scalar";
		} else {
			return "not-scalar";
		}
	}
	if (inString) return text.length > MAX_SCALAR_CHARS ? "oversized" : "not-scalar";
	return text.length > MAX_SCALAR_CHARS ? "oversized" : "scalar";
}

export function hasOversizedLine(text: string, maxChars = MAX_RECORD_CHARS): boolean {
	if (text.length <= maxChars) return false;
	let lineStart = 0;
	while (lineStart <= text.length) {
		const newline = text.indexOf("\n", lineStart);
		const end = newline < 0 ? text.length : newline;
		if (end - lineStart > maxChars) return true;
		if (newline < 0) break;
		lineStart = newline + 1;
	}
	return false;
}

type EnvAssignmentState =
	| "ws0"
	| "e"
	| "ex"
	| "exp"
	| "expo"
	| "expor"
	| "export"
	| "export_ws"
	| "ident"
	| "matched"
	| "rejected";

function isWhitespaceCode(code: number): boolean {
	if (
		code === 0x20 ||
		code === 0x09 ||
		code === 0x0d ||
		code === 0x0a ||
		code === 0x0b ||
		code === 0x0c ||
		code === 0xa0
	) {
		return true;
	}
	return code >= 0x1680 && /\s/.test(String.fromCharCode(code));
}

function isIdentStartCode(code: number): boolean {
	return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x5f;
}

function isIdentContinueCode(code: number): boolean {
	return isIdentStartCode(code) || (code >= 0x30 && code <= 0x39);
}

function advanceEnvAssignmentState(state: EnvAssignmentState, segment: string): EnvAssignmentState {
	if (state === "matched" || state === "rejected") return state;
	const sanitized = sanitizeText(segment);
	let current = state;
	for (let index = 0; index < sanitized.length; index++) {
		const code = sanitized.charCodeAt(index);
		switch (current) {
			case "ws0":
				if (isWhitespaceCode(code)) break;
				if (code === 0x65) current = "e";
				else if (isIdentStartCode(code)) current = "ident";
				else return "rejected";
				break;
			case "e":
				if (code === 0x78) current = "ex";
				else if (code === 0x3d) return "matched";
				else if (isIdentContinueCode(code)) current = "ident";
				else return "rejected";
				break;
			case "ex":
				if (code === 0x70) current = "exp";
				else if (code === 0x3d) return "matched";
				else if (isIdentContinueCode(code)) current = "ident";
				else return "rejected";
				break;
			case "exp":
				if (code === 0x6f) current = "expo";
				else if (code === 0x3d) return "matched";
				else if (isIdentContinueCode(code)) current = "ident";
				else return "rejected";
				break;
			case "expo":
				if (code === 0x72) current = "expor";
				else if (code === 0x3d) return "matched";
				else if (isIdentContinueCode(code)) current = "ident";
				else return "rejected";
				break;
			case "expor":
				if (code === 0x74) current = "export";
				else if (code === 0x3d) return "matched";
				else if (isIdentContinueCode(code)) current = "ident";
				else return "rejected";
				break;
			case "export":
				if (isWhitespaceCode(code)) current = "export_ws";
				else if (code === 0x3d) return "matched";
				else if (isIdentContinueCode(code)) current = "ident";
				else return "rejected";
				break;
			case "export_ws":
				if (isWhitespaceCode(code)) break;
				if (isIdentStartCode(code)) current = "ident";
				else return "rejected";
				break;
			case "ident":
				if (code === 0x3d) return "matched";
				if (!isIdentContinueCode(code)) return "rejected";
				break;
		}
	}
	return current;
}

function boundedScalarTail(parts: string[], tailSegment: string, maxChars: number): string {
	let remaining = maxChars;
	const chunks: string[] = [];
	if (tailSegment.length >= remaining) return tailSegment.slice(-remaining);
	if (tailSegment) {
		chunks.push(tailSegment);
		remaining -= tailSegment.length;
	}
	for (let index = parts.length - 1; index >= 0 && remaining > 0; index--) {
		const part = parts[index];
		if (part.length >= remaining) {
			chunks.push(part.slice(-remaining));
			remaining = 0;
		} else if (part) {
			chunks.push(part);
			remaining -= part.length;
		}
	}
	return chunks.reverse().join("");
}
function appendBoundedTail(existing: string, addition: string, maxChars: number): string {
	if (addition.length >= maxChars) return addition.slice(-maxChars);
	const total = existing.length + addition.length;
	if (total <= maxChars) return existing + addition;
	return existing.slice(total - maxChars) + addition;
}

/** A bounded prefix of already-screened JSON that states how much was left out. */
function summarizeOversizedJson(serialized: string, maxChars: number): string {
	const marker = `…[${serialized.length} chars total, rest not shown]`;
	return serialized.slice(0, maxChars - marker.length) + marker;
}

/** Keep JSON structure and primitive metadata out of the text-record grammar. */
export function sanitizeProducerJson(
	value: unknown,
	guard: Pick<ProducerOutputGuard, "sanitize">,
	maxChars = MAX_RECORD_CHARS,
): unknown {
	const safe = sanitizeJsonValue(value, text => guard.sanitize(text), {
		cycles: "mark",
		transformValue: (nested, key) => {
			if (key !== undefined && CREDENTIAL_RECORD.test(`${stripCaretCsi(key)}=`)) {
				if (typeof nested === "number" || typeof nested === "bigint") {
					if (!NUMERIC_METADATA_KEY.test(key)) return "[REDACTED]";
				} else if (typeof nested === "string") {
					if (JSON_REDACTION_MARKER.test(nested)) return nested;
					if (NUMERIC_METADATA_KEY.test(key) && NUMERIC_METADATA_VALUE.exec(nested)?.[0] === nested) return nested;
					return "[REDACTED]";
				} else if (nested !== null && typeof nested !== "boolean" && nested !== undefined) {
					if (/^(?:auth|authorization)$/i.test(key)) return "[REDACTED]";
					return BLOCKED_OUTPUT_RECORD;
				}
			}
			if (typeof nested === "bigint") return `${nested}n`;
			if (typeof nested === "function" || typeof nested === "symbol") return JSON.parse(stringifyJsonSafe(nested));
			return nested;
		},
	});
	const serialized = JSON.stringify(safe);
	if (typeof serialized !== "string" || isInventory(sanitizeText(serialized))) return BLOCKED_OUTPUT_RECORD;
	if (serialized.length <= maxChars) return safe;
	// Screening that changed nothing lets a bounded prefix through; a record it changed stays withheld.
	let unchanged = false;
	try {
		unchanged = JSON.stringify(value) === serialized;
	} catch {
		// A value JSON cannot encode was changed by screening.
	}
	if (!unchanged) return OVERSIZED_OUTPUT_RECORD;
	return summarizeOversizedJson(serialized, maxChars);
}

/** Filters text before a producer can stream, retain, minimize, or persist it. */
export class ProducerOutputGuard {
	#pending = "";
	#recordLength = 0;
	#droppingLabel = OVERSIZED_OUTPUT_RECORD;
	#dropping = false;
	#droppingAssignmentState: EnvAssignmentState = "ws0";
	#droppingPartOfCandidate = false;
	#oversizedPending = false;
	#oversizedPendingAssignmentState: EnvAssignmentState = "ws0";
	#withholding = false;
	#candidate = "";
	#assignments = 0;
	#candidateOversized = false;
	#candidateEndsWithNewline = false;
	#structured = false;
	#depth = 0;
	#quote = "";
	#escaped = false;
	#authorizationHeading = false;
	#scalarProbe = "";
	#scalarParts: string[] | null = null;
	#scalarLength = 0;
	#scalarState: "undecided" | "in_string" | "after_string" | "records" = "undecided";
	#scalarEscaped = false;
	#scalarTrailingWhitespace = 0;
	#scalarHasNewline = false;
	readonly #redact: ((text: string) => string) | undefined;
	readonly #pendingPrefixLength: ((text: string) => number) | undefined;

	constructor(
		redact?: (text: string) => string,
		pendingPrefixLength?: (text: string) => number,
		private readonly maxRecordChars = MAX_RECORD_CHARS,
	) {
		const owner = currentProducerSecretOwner();
		const rawRedact = redact ?? owner?.redact;
		this.#redact = rawRedact ? wrapRedact(rawRedact) : undefined;
		this.#pendingPrefixLength = pendingPrefixLength ?? owner?.pendingPrefixLength;
	}

	static forShellCapture(redact?: (text: string) => string): ProducerOutputGuard {
		return new ProducerOutputGuard(redact, undefined, MAX_SHELL_CAPTURE_RECORD_CHARS);
	}

	sanitize(text: string): string {
		return this.#sanitize(text, true);
	}

	#sanitize(text: string, allowJsonStringScalar: boolean): string {
		try {
			const first = allowJsonStringScalar ? text.search(/\S/) : -1;
			if (first >= 0 && text[first] === '"') {
				const scalarKind = classifyJsonStringScalar(text, first);
				if (scalarKind === "oversized") return OVERSIZED_OUTPUT_RECORD;
				if (scalarKind === "scalar") {
					try {
						const value: unknown = JSON.parse(text);
						if (typeof value === "string") {
							if (hasOversizedLine(text, this.maxRecordChars)) {
								if (value.length > MAX_DIRECT_SANITIZE_CHARS) return OVERSIZED_OUTPUT_RECORD;
								const screened = this.#jsonStringScanner().sanitize(value);
								if (screened !== value || isInventory(sanitizeText(text))) return OVERSIZED_OUTPUT_RECORD;
								return summarizeOversizedJson(text.trim(), this.maxRecordChars);
							}
							const safe = this.sanitize(value);
							return safe === value ? text : text.slice(0, first) + JSON.stringify(safe);
						}
					} catch {
						// A non-JSON quoted log remains ordinary producer text.
					}
				}
			}
			const original = sanitizeText(text);
			if (isInventory(original)) return BLOCKED_OUTPUT_RECORD;
			if (/^\s*[{[]/.test(text) && text.length <= MAX_DIRECT_SANITIZE_CHARS) {
				const structured = this.#sanitizeJsonRecord(text, original);
				if (structured !== undefined) return structured;
			}
			if (hasOversizedLine(original, this.maxRecordChars)) return this.#sanitizeOversizedRecords(text);
			if (text.length > MAX_DIRECT_SANITIZE_CHARS) return this.#sanitizeOversizedRecords(text);
			// Classify labels before an owner can rename them. Normalization must not
			// reveal a label that was missed while retaining raw literal secret bytes.
			const classified = classifyCredentialText(text);
			const originalClassified = original === text ? classified : classifyCredentialText(original);
			if (classified === BLOCKED_OUTPUT_RECORD || sanitizeText(classified) !== originalClassified)
				return BLOCKED_OUTPUT_RECORD;
			const filtered = this.#redact ? classifyCredentialText(text, this.#redact) : classified;
			if (filtered === BLOCKED_OUTPUT_RECORD) return filtered;
			const sanitized = sanitizeText(filtered);
			const normalized = this.#redact?.(sanitized) ?? sanitized;
			if (isInventory(normalized)) return BLOCKED_OUTPUT_RECORD;
			if (hasOversizedLine(normalized, this.maxRecordChars)) return OVERSIZED_OUTPUT_RECORD;
			let redacted = normalized;
			for (const family of BARE_PROVIDER_SECRET_FAMILIES) redacted = family.redact(redacted);
			return redacted.replace(EXTRA_PREFIXED_KEY, "[REDACTED]");
		} catch {
			return BLOCKED_OUTPUT_RECORD;
		}
	}

	/** Screen a complete JSON record in one pass; undefined when the text is not JSON. */
	#sanitizeJsonRecord(text: string, original: string): string | undefined {
		let value: unknown;
		try {
			value = JSON.parse(text);
		} catch {
			// util.inspect records are not JSON; the bounded record guard owns them.
			return undefined;
		}
		const safe = sanitizeProducerJson(value, this.#jsonStringScanner(), this.maxRecordChars);
		if (typeof safe === "string") return safe;
		const serialized = JSON.stringify(safe);
		return serialized === JSON.stringify(value) ? original : serialized;
	}

	#jsonStringScanner(): ProducerOutputGuard {
		// The complete record is in hand; inspect each string without the line cap.
		return new ProducerOutputGuard(
			this.#redact ? value => this.#redact!(value) : undefined,
			this.#pendingPrefixLength ? value => this.#pendingPrefixLength!(value) : undefined,
			Infinity,
		);
	}

	#screenOversizedJsonRecord(text: string): string | undefined {
		if (
			text.length <= this.maxRecordChars ||
			text.length > MAX_DIRECT_SANITIZE_CHARS ||
			!/^\s*[{[]/.test(text)
		) {
			return undefined;
		}
		try {
			const original = sanitizeText(text);
			if (isInventory(original)) return BLOCKED_OUTPUT_RECORD;
			if (this.#pendingPrefixLength?.(original)) return OVERSIZED_OUTPUT_RECORD;
			const result = this.#sanitizeJsonRecord(text, original);
			return result !== undefined && result.length > this.maxRecordChars ? OVERSIZED_OUTPUT_RECORD : result;
		} catch {
			return BLOCKED_OUTPUT_RECORD;
		}
	}

	// Scan records separately so a dropped long line cannot hide later diagnostics.
	#sanitizeOversizedRecords(text: string): string {
		const guard = new ProducerOutputGuard(
			this.#redact ? value => this.#redact!(value) : undefined,
			this.#pendingPrefixLength ? value => this.#pendingPrefixLength!(value) : undefined,
			this.maxRecordChars,
		);
		return guard.#pushRecords(text) + guard.#finishRecords();
	}

	/** Validate a separate, complete payload without reopening this producer stream. */
	sanitizeComplete(text: string): string {
		const oversizedJson = this.#screenOversizedJsonRecord(text);
		if (oversizedJson !== undefined) return oversizedJson;
		const sanitized = this.sanitize(text);
		if (sanitized === BLOCKED_OUTPUT_RECORD || sanitized === OVERSIZED_OUTPUT_RECORD) return sanitized;
		const guard = new ProducerOutputGuard(
			value => this.#redact?.(value) ?? value,
			value => this.#pendingPrefixLength?.(value) ?? 0,
			this.maxRecordChars,
		);
		return guard.push(text) + guard.finish();
	}

	#block(label = BLOCKED_OUTPUT_RECORD): string {
		this.#withholding = true;
		this.#pending = "";
		this.#scalarParts = null;
		this.#scalarLength = 0;
		this.#scalarProbe = "";
		this.#recordLength = 0;
		this.#scalarState = "records";
		this.#scalarEscaped = false;
		this.#scalarTrailingWhitespace = 0;
		this.#scalarHasNewline = false;
		this.#candidate = "";
		this.#candidateOversized = false;
		this.#candidateEndsWithNewline = false;
		this.#dropping = false;
		this.#oversizedPending = false;
		this.#droppingPartOfCandidate = false;
		this.#droppingAssignmentState = "ws0";
		this.#oversizedPendingAssignmentState = "ws0";
		return label;
	}

	#holdOversizedCandidateLine(newline: string): void {
		const entry = `${OVERSIZED_OUTPUT_RECORD}${newline}`;
		if (!this.#candidateOversized && this.#candidate.length + entry.length > this.maxRecordChars) {
			this.#candidate = "";
			this.#candidateOversized = true;
		}
		if (!this.#candidateOversized) this.#candidate += entry;
		this.#candidateEndsWithNewline = newline.length > 0;
	}

	#consumeCompletedOversizedLine(state: EnvAssignmentState, newline: string, output: string[]): boolean {
		if (state === "ws0") {
			if (this.#assignments > 0 && !this.#structured) this.#holdOversizedCandidateLine(newline);
			return false;
		}
		if (state === "matched") {
			this.#assignments++;
			if (this.#assignments >= 3) {
				output.push(this.#block(BLOCKED_OUTPUT_RECORD) + newline);
				return true;
			}
			if (!this.#structured) this.#holdOversizedCandidateLine(newline);
			return false;
		}
		this.#assignments = 0;
		if (!this.#structured && (this.#candidate || this.#candidateOversized)) {
			const flushed = this.#flushCandidate();
			if (flushed) output.push(flushed);
		}
		return false;
	}

	#consumeBufferedOversizedPrefix(
		buffered: string,
		output: string[],
	): { blocked: boolean; currentLineState: EnvAssignmentState } {
		const sanitized = sanitizeText(buffered);
		const lastBreak = sanitized.lastIndexOf("\n");
		if (lastBreak < 0) return { blocked: false, currentLineState: advanceEnvAssignmentState("ws0", sanitized) };
		for (const line of sanitized.slice(0, lastBreak).split("\n")) {
			if (this.#consumeCompletedOversizedLine(advanceEnvAssignmentState("ws0", line), "\n", output)) {
				return { blocked: true, currentLineState: "ws0" };
			}
		}
		return {
			blocked: false,
			currentLineState: advanceEnvAssignmentState("ws0", sanitized.slice(lastBreak + 1)),
		};
	}
	#flushCandidate(): string {
		const candidate = this.#candidate;
		const oversized = this.#candidateOversized;
		const endsWithNewline = this.#candidateEndsWithNewline;
		this.#candidate = "";
		this.#candidateOversized = false;
		this.#candidateEndsWithNewline = false;
		this.#assignments = 0;
		this.#structured = false;
		this.#depth = 0;
		this.#quote = "";
		this.#escaped = false;
		if (oversized) return `${OVERSIZED_OUTPUT_RECORD}${endsWithNewline ? "\n" : ""}`;
		if (candidate.length > this.maxRecordChars) {
			const safe = this.#screenOversizedJsonRecord(candidate) ?? OVERSIZED_OUTPUT_RECORD;
			const screened = safe === BLOCKED_OUTPUT_RECORD ? this.#block(safe) : safe;
			return screened + (endsWithNewline && !screened.endsWith("\n") ? "\n" : "");
		}
		const filtered = this.#sanitize(candidate, false);
		return filtered === BLOCKED_OUTPUT_RECORD || filtered === OVERSIZED_OUTPUT_RECORD
			? this.#block(filtered)
			: filtered;
	}

	// A logging label can precede the object. Ignore its quotes and braces before tracking delimiters.
	#scanStructuredLine(line: string): void {
		let start = 0;
		if (!this.#structured) {
			start = structuredStart(line, true);
			if (start < 0) return;
			this.#structured = true;
		}
		for (let index = start; index < line.length; index++) {
			const character = line[index];
			if (!this.#quote && character === "^") {
				const escapedCsi = caretCsiLength(line, index);
				if (escapedCsi) {
					index += escapedCsi - 1;
					continue;
				}
			}
			if (this.#escaped) this.#escaped = false;
			else if (this.#quote) {
				if (character === "\\") this.#escaped = true;
				else if (character === this.#quote) this.#quote = "";
			} else if (isQuote(character)) this.#quote = character;
			else if (character === "/") index += regexLiteralLength(line, index, this.#depth);
			else if (character === "{" || character === "[") this.#depth++;
			else if (character === "}" || character === "]") this.#depth--;
		}
		if (this.#depth <= 0) {
			this.#structured = false;
			this.#depth = 0;
			this.#quote = "";
			this.#escaped = false;
		}
	}

	#record(record: string, newline: string): string {
		if (this.#candidateOversized && this.#structured) {
			for (const line of sanitizeText(record).split("\n")) {
				const plainLine = stripCaretCsi(line);
				if (plainLine.trim()) {
					this.#assignments = ENV_ASSIGNMENT.test(plainLine) ? this.#assignments + 1 : 0;
					if (this.#assignments >= 3) return this.#block() + newline;
				}
				this.#scanStructuredLine(line);
			}
			this.#candidateEndsWithNewline = newline.length > 0;
			return this.#structured ? "" : this.#flushCandidate();
		}
		const plainRecord = stripCaretCsi(record);
		const continuation = this.#authorizationHeading && isAuthorizationContinuation(plainRecord);
		this.#authorizationHeading = isAuthorizationHeading(plainRecord);
		if (continuation) {
			// Replace only this record; unrelated output must not enter withholding.
			return this.#flushCandidate() + BLOCKED_OUTPUT_RECORD + newline;
		}
		const emptyLabel = CREDENTIAL_RECORD.exec(record);
		if (
			emptyLabel &&
			!emptyLabel.groups?.mdOpen &&
			!isAuthorizationHeading(record) &&
			!record.slice(emptyLabel.index + emptyLabel[0].length).trim()
		) {
			return this.#block() + newline;
		}
		const normalized = sanitizeText(record);
		const safe = this.#sanitize(record + newline, false);
		if (safe === BLOCKED_OUTPUT_RECORD || safe === OVERSIZED_OUTPUT_RECORD) return this.#block(safe) + newline;
		// A registered literal can hold several physical records together. Classify every
		// raw line, but keep the group intact until redaction can see the complete literal.
		const lines = normalized.split("\n");
		const plainLines = lines.map(stripCaretCsi);
		const assignment = plainLines.some(line => ENV_ASSIGNMENT.test(line));
		const separator = this.#candidate.length > 0 && !plainLines.some(line => line.trim());
		let prefix = "";
		if (this.#candidateOversized && !this.#structured && !assignment) prefix = this.#flushCandidate();
		else if (this.#candidate && !this.#structured && !assignment && !separator) prefix = this.#flushCandidate();
		if (this.#withholding) return prefix;
		const structured = this.#structured || lines.some(line => structuredStart(line, true) >= 0);
		if (structured || assignment || separator) {
			const candidateCap =
				structured && /^\s*[{[]/.test(this.#candidate || record)
					? Math.max(MAX_DIRECT_SANITIZE_CHARS, this.maxRecordChars)
					: this.maxRecordChars;
			if (
				!this.#candidateOversized &&
				this.#candidate.length + record.length + newline.length > candidateCap
			) {
				this.#candidate = "";
				this.#candidateOversized = true;
			}
			if (!this.#candidateOversized) this.#candidate += record + newline;
			this.#candidateEndsWithNewline = newline.length > 0;
			for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
				const line = lines[lineIndex];
				const plainLine = plainLines[lineIndex];
				if (plainLine.trim()) {
					this.#assignments = ENV_ASSIGNMENT.test(plainLine) ? this.#assignments + 1 : 0;
					if (this.#assignments >= 3) return prefix + this.#block() + newline;
				}
				this.#scanStructuredLine(line);
			}
			return prefix + (this.#structured || this.#assignments > 0 ? "" : this.#flushCandidate());
		}
		return prefix + safe;
	}

	push(chunk: string): string {
		if (this.#withholding) return "";
		if (this.#scalarState === "records") return this.#pushRecords(chunk);
		if (this.#scalarState === "in_string" || this.#scalarState === "after_string") {
			return this.#advanceScalarProbe(chunk, 0);
		}
		const probe = this.#scalarProbe + chunk;
		const first = probe.search(/\S/);
		if (first < 0) {
			if (probe.length > MAX_RECORD_CHARS) {
				this.#scalarProbe = "";
				this.#scalarState = "records";
				return this.#pushRecords(probe);
			}
			this.#scalarProbe = probe;
			return "";
		}
		this.#scalarProbe = "";
		if (probe[first] !== '"') {
			this.#scalarState = "records";
			return this.#pushRecords(probe);
		}
		this.#scalarState = "in_string";
		this.#scalarEscaped = false;
		this.#scalarTrailingWhitespace = 0;
		this.#scalarParts = [];
		this.#scalarLength = 0;
		this.#scalarHasNewline = false;
		return this.#advanceScalarProbe(probe, first + 1);
	}

	#advanceScalarProbe(segment: string, scanStart: number): string {
		for (let index = scanStart; index < segment.length; index++) {
			const code = segment.charCodeAt(index);
			if (this.#scalarState === "in_string") {
				if (this.#scalarEscaped) {
					this.#scalarEscaped = false;
				} else if (code === 0x5c) {
					this.#scalarEscaped = true;
				} else if (code === 0x22) {
					this.#scalarState = "after_string";
				} else if (code < 0x20) {
					return this.#abandonScalarToRecords(segment);
				}
			} else if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
				if (code === 0x0a) this.#scalarHasNewline = true;
				this.#scalarTrailingWhitespace++;
				if (this.#scalarTrailingWhitespace > MAX_RECORD_CHARS) {
					return this.#abandonScalarToRecords(segment);
				}
			} else {
				return this.#abandonScalarToRecords(segment);
			}
			if (this.#scalarLength + index + 1 > MAX_SCALAR_CHARS) {
				return this.#overflowScalarToDropping(segment, index);
			}
		}
		if (segment.length > MAX_SCALAR_CHARS - this.#scalarLength) {
			return this.#overflowScalarToDropping(segment, segment.length);
		}
		this.#scalarLength += segment.length;
		if (segment) this.#scalarParts!.push(segment);
		return "";
	}

	#overflowScalarToDropping(segment: string, overflowIndex: number): string {
		const parts = this.#scalarParts ?? [];
		const prefixSegment = segment.slice(0, overflowIndex);
		let tail = "";
		let pendingPrefix = 0;
		try {
			tail = boundedScalarTail(parts, prefixSegment, MAX_PENDING_LOOKBEHIND_CHARS);
			pendingPrefix = this.#pendingPrefixLength?.(sanitizeText(tail)) ?? 0;
		} catch {
			return this.#block(OVERSIZED_OUTPUT_RECORD);
		}
		if (pendingPrefix > 0) {
			return this.#block(OVERSIZED_OUTPUT_RECORD);
		}
		const hasNewline = this.#scalarHasNewline;
		const afterTail = hasNewline ? boundedScalarTail(parts, prefixSegment, MAX_RECORD_CHARS + 1) : "";
		this.#scalarParts = null;
		this.#scalarLength = 0;
		this.#scalarTrailingWhitespace = 0;
		this.#scalarEscaped = false;
		this.#scalarHasNewline = false;
		this.#scalarState = "records";
		if (hasNewline) {
			const firstNewline = afterTail.indexOf("\n");
			if (firstNewline >= 0) {
				const remainder = afterTail.slice(firstNewline + 1) + segment.slice(overflowIndex);
				return `${OVERSIZED_OUTPUT_RECORD}\n${this.#pushRecords(remainder)}`;
			}
		}
		this.#dropping = true;
		this.#droppingLabel = OVERSIZED_OUTPUT_RECORD;
		this.#droppingAssignmentState = "rejected";
		this.#droppingPartOfCandidate = false;
		this.#pending = this.#pendingPrefixLength ? tail : "";
		return this.#pushRecords(segment.slice(overflowIndex));
	}

	#abandonScalarToRecords(segment: string): string {
		const parts = this.#scalarParts ?? [];
		this.#scalarParts = null;
		this.#scalarLength = 0;
		this.#scalarTrailingWhitespace = 0;
		this.#scalarEscaped = false;
		this.#scalarHasNewline = false;
		this.#scalarState = "records";
		const output: string[] = [];
		for (const part of parts) {
			const flushed = this.#pushRecords(part);
			if (flushed) output.push(flushed);
			if (this.#withholding) return output.join("");
		}
		const tail = this.#pushRecords(segment);
		if (tail) output.push(tail);
		return output.join("");
	}

	#pushRecords(chunk: string): string {
		if (this.#withholding) return "";
		const output: string[] = [];
		let batchChecked = false;
		let offset = 0;
		while (offset < chunk.length) {
			if (
				!batchChecked &&
				!this.#redact &&
				!this.#pendingPrefixLength &&
				!this.#dropping &&
				!this.#oversizedPending &&
				!this.#structured &&
				this.#assignments === 0 &&
				!this.#candidate &&
				!this.#candidateOversized &&
				!this.#authorizationHeading &&
				this.#pending === ""
			) {
				batchChecked = true;
				const lastNl = chunk.lastIndexOf("\n");
				if (lastNl >= offset) {
					const batch = offset === 0 && lastNl === chunk.length - 1 ? chunk : chunk.slice(offset, lastNl + 1);
					if (
						batch.length <= MAX_DIRECT_SANITIZE_CHARS &&
						(batch.length <= MAX_RECORD_CHARS || allLinesWithinRecordLimit(batch)) &&
						// Decimal records cannot contain labels, structured data or built-in
						// secret prefixes. Owner-supplied filters still take the record path.
						!/[^0-9\n]/.test(batch)
					) {
						output.push(batch);
						offset = lastNl + 1;
						continue;
					}
				}
			}
			const newline = chunk.indexOf("\n", offset);
			const end = newline < 0 ? chunk.length : newline;
			const separator = newline < 0 ? "" : "\n";
			const segment = chunk.slice(offset, end);
			let scannedDroppedSegment = false;
			if (this.#dropping) {
				this.#droppingAssignmentState = advanceEnvAssignmentState(this.#droppingAssignmentState, segment);
				if (this.#pendingPrefixLength) {
					this.#pending = appendBoundedTail(this.#pending, segment + separator, MAX_PENDING_LOOKBEHIND_CHARS);
				}
			} else {
				const segmentLength = end - offset;
				if (this.#oversizedPending) {
					this.#oversizedPendingAssignmentState = advanceEnvAssignmentState(
						this.#oversizedPendingAssignmentState,
						segment,
					);
					if (this.#pending.length + segmentLength + separator.length > MAX_PENDING_LOOKBEHIND_CHARS) {
						const room = Math.max(0, MAX_PENDING_LOOKBEHIND_CHARS - this.#pending.length);
						const bounded = sanitizeText(this.#pending + segment.slice(0, room));
						let pendingPrefix = 0;
						try {
							pendingPrefix = this.#pendingPrefixLength?.(bounded) ?? 0;
						} catch {
							this.#block();
							break;
						}
						if (pendingPrefix > 0) {
							output.push(this.#block(OVERSIZED_OUTPUT_RECORD));
							break;
						}
						this.#droppingPartOfCandidate = this.#structured;
						if (this.#structured) {
							this.#candidate = "";
							this.#candidateOversized = true;
						}
						for (const line of this.#pending.split("\n")) this.#scanStructuredLine(line);
						this.#scanStructuredLine(segment);
						this.#pending = this.#pendingPrefixLength
							? appendBoundedTail(this.#pending, segment + separator, MAX_PENDING_LOOKBEHIND_CHARS)
							: "";
						this.#oversizedPending = false;
						this.#dropping = true;
						this.#droppingLabel = OVERSIZED_OUTPUT_RECORD;
						this.#droppingAssignmentState = this.#oversizedPendingAssignmentState;
						this.#oversizedPendingAssignmentState = "ws0";
						scannedDroppedSegment = true;
					} else {
						this.#pending += segment + separator;
						this.#recordLength += segmentLength;
					}
				} else if (
					this.#recordLength + segmentLength + separator.length > this.maxRecordChars ||
					this.#pending.length + segmentLength + separator.length > this.maxRecordChars
				) {
					if (
						!this.#structured &&
						!this.#candidate &&
						!this.#candidateOversized &&
						!this.#authorizationHeading &&
						this.#assignments === 0 &&
						this.#pending.length + segment.length <= MAX_DIRECT_SANITIZE_CHARS &&
						/^\s*[{[]/.test(this.#pending || segment) &&
						this.#acceptOversizedJsonLine(segment, separator, output)
					) {
						if (newline < 0 || this.#withholding) break;
						offset = newline + 1;
						continue;
					}
					const buffered = this.#pending;
					const prospective = buffered + segment + separator;
					let pendingPrefix = 0;
					try {
						pendingPrefix = this.#pendingPrefixLength?.(sanitizeText(prospective)) ?? 0;
					} catch {
						this.#block();
						break;
					}
					const hasStructure =
						this.#structured || prospective.split("\n").some(line => structuredStart(line) >= 0);
					const consumed = this.#consumeBufferedOversizedPrefix(buffered, output);
					if (consumed.blocked) break;
					if (pendingPrefix > 0 && !hasStructure && prospective.length <= MAX_PENDING_LOOKBEHIND_CHARS) {
						this.#pending = prospective;
						this.#recordLength += segmentLength;
						this.#oversizedPending = true;
						this.#oversizedPendingAssignmentState = advanceEnvAssignmentState(consumed.currentLineState, segment);
					} else {
						this.#droppingPartOfCandidate = this.#structured;
						this.#pending = this.#pendingPrefixLength
							? appendBoundedTail(buffered, segment + separator, MAX_PENDING_LOOKBEHIND_CHARS)
							: "";
						this.#dropping = true;
						this.#droppingLabel = OVERSIZED_OUTPUT_RECORD;
						this.#droppingAssignmentState = advanceEnvAssignmentState(consumed.currentLineState, segment);
						if (this.#structured) {
							this.#candidate = "";
							this.#candidateOversized = true;
						}
						for (const line of buffered.split("\n")) this.#scanStructuredLine(line);
						this.#scanStructuredLine(segment);
						scannedDroppedSegment = true;
					}
				} else {
					this.#pending += segment + separator;
					this.#recordLength += segmentLength;
				}
			}
			if (this.#dropping && !scannedDroppedSegment) this.#scanStructuredLine(segment);
			if (newline < 0) break;
			this.#recordLength = 0;
			if (this.#oversizedPending) {
				const sanitized = sanitizeText(this.#pending);
				let pendingPrefix = 0;
				try {
					pendingPrefix = this.#pendingPrefixLength?.(sanitized) ?? 0;
				} catch {
					this.#block();
					break;
				}
				if (pendingPrefix > 0) {
					if (pendingPrefix > MAX_PENDING_LOOKBEHIND_CHARS) {
						output.push(this.#block(OVERSIZED_OUTPUT_RECORD));
						break;
					}
					if (this.#consumeCompletedOversizedLine(this.#oversizedPendingAssignmentState, "\n", output)) break;
					this.#oversizedPendingAssignmentState = "ws0";
					this.#pending = sanitized.slice(-pendingPrefix);
					offset = newline + 1;
					continue;
				}
				const lineState = this.#oversizedPendingAssignmentState;
				const wasAssignment = lineState === "matched";
				this.#pending = "";
				this.#oversizedPending = false;
				this.#oversizedPendingAssignmentState = "ws0";
				if (this.#consumeCompletedOversizedLine(lineState, "\n", output)) break;
				if (this.#structured) {
					for (const line of sanitized.split("\n")) this.#scanStructuredLine(line);
					if (!this.#structured) {
						const flushed = this.#flushCandidate();
						if (flushed) output.push(flushed);
					}
				} else if (!wasAssignment) {
					output.push(`${OVERSIZED_OUTPUT_RECORD}\n`);
				}
				offset = newline + 1;
				continue;
			}
			if (this.#dropping) {
				const lineState = this.#droppingAssignmentState;
				const wasAssignment = lineState === "matched";
				const partOfCandidate = this.#droppingPartOfCandidate;
				let pendingPrefix = 0;
				let sanitizedPending = "";
				if (this.#pendingPrefixLength && this.#pending) {
					try {
						sanitizedPending = sanitizeText(this.#pending);
						pendingPrefix = this.#pendingPrefixLength(sanitizedPending);
					} catch {
						output.push(this.#block(this.#droppingLabel));
						break;
					}
				}
				if (pendingPrefix > 0) {
					if (pendingPrefix > MAX_PENDING_LOOKBEHIND_CHARS) {
						output.push(this.#block(this.#droppingLabel));
						break;
					}
					this.#dropping = false;
					this.#droppingLabel = OVERSIZED_OUTPUT_RECORD;
					this.#droppingAssignmentState = "ws0";
					this.#droppingPartOfCandidate = false;
					if (partOfCandidate && !this.#structured) this.#candidateEndsWithNewline = true;
					if (this.#consumeCompletedOversizedLine(lineState, "\n", output)) break;
					if (this.#structured) {
						this.#candidate = "";
						this.#candidateOversized = true;
						this.#candidateEndsWithNewline = true;
					}
					this.#pending = sanitizedPending.slice(-pendingPrefix);
					this.#oversizedPending = true;
					this.#oversizedPendingAssignmentState = "ws0";
					offset = newline + 1;
					continue;
				}
				this.#pending = "";
				this.#dropping = false;
				this.#droppingLabel = OVERSIZED_OUTPUT_RECORD;
				this.#droppingAssignmentState = "ws0";
				this.#droppingPartOfCandidate = false;
				if (partOfCandidate && !this.#structured) this.#candidateEndsWithNewline = true;
				if (this.#consumeCompletedOversizedLine(lineState, "\n", output)) break;
				if (this.#structured) {
					this.#candidate = "";
					this.#candidateOversized = true;
					this.#candidateEndsWithNewline = true;
				} else if (!partOfCandidate && !wasAssignment) {
					output.push(`${OVERSIZED_OUTPUT_RECORD}\n`);
				}
				offset = newline + 1;
				continue;
			}
			let pendingPrefix = 0;
			try {
				pendingPrefix = this.#pendingPrefixLength?.(sanitizeText(this.#pending)) ?? 0;
			} catch {
				this.#block();
				break;
			}
			if (pendingPrefix > 0) {
				offset = newline + 1;
				continue;
			}
			const record = this.#record(this.#pending.slice(0, -1), "\n");
			output.push(record);
			if (this.#withholding) break;
			this.#pending = "";
			this.#dropping = false;
			offset = newline + 1;
		}
		return output.join("");
	}

	#acceptOversizedJsonLine(segment: string, separator: string, output: string[]): boolean {
		const text = this.#pending + segment;
		if (!separator) {
			this.#pending = text;
			this.#recordLength += segment.length;
			return true;
		}
		try {
			if (this.#pendingPrefixLength?.(sanitizeText(text + separator))) return false;
		} catch {
			output.push(this.#block());
			return true;
		}
		const safe = this.#screenOversizedJsonRecord(text);
		if (safe === undefined) return false;
		this.#pending = "";
		this.#recordLength = 0;
		const result = safe === BLOCKED_OUTPUT_RECORD ? this.#block(safe) : safe;
		output.push(result + separator);
		return true;
	}

	finish(): string {
		if (this.#scalarState === "in_string" || this.#scalarState === "after_string") {
			const serialized = this.#scalarParts!.join("");
			this.#scalarParts = null;
			this.#scalarLength = 0;
			this.#scalarTrailingWhitespace = 0;
			this.#scalarEscaped = false;
			this.#scalarState = "records";
			this.#scalarHasNewline = false;
			return this.sanitize(serialized);
		}
		if (this.#scalarState === "undecided") {
			const probe = this.#scalarProbe;
			this.#scalarProbe = "";
			this.#scalarState = "records";
			return probe ? this.#pushRecords(probe) + this.#finishRecords() : this.#finishRecords();
		}
		return this.#finishRecords();
	}

	#finishRecords(): string {
		if (this.#withholding) return "";
		if (this.#oversizedPending) {
			const lineState = this.#oversizedPendingAssignmentState;
			const wasAssignment = lineState === "matched";
			this.#pending = "";
			this.#recordLength = 0;
			this.#oversizedPending = false;
			this.#oversizedPendingAssignmentState = "ws0";
			const output: string[] = [];
			if (this.#consumeCompletedOversizedLine(lineState, "", output)) return output.join("");
			if (!this.#structured && (this.#candidate || this.#candidateOversized)) {
				const flushed = this.#flushCandidate();
				if (flushed) output.push(flushed);
			}
			if (!wasAssignment) output.push(OVERSIZED_OUTPUT_RECORD);
			return output.join("");
		}
		if (!this.#dropping && CREDENTIAL_KEY_PREFIX.test(stripCaretCsi(this.#pending))) {
			return "";
		}
		let pendingPrefix = 0;
		if (!this.#dropping) {
			try {
				pendingPrefix = this.#pendingPrefixLength?.(sanitizeText(this.#pending)) ?? 0;
			} catch {
				this.#block();
				return "";
			}
		}
		if (this.#dropping) {
			const lineState = this.#droppingAssignmentState;
			const label = this.#droppingLabel;
			const wasAssignment = lineState === "matched";
			const partOfCandidate = this.#droppingPartOfCandidate;
			this.#pending = "";
			this.#recordLength = 0;
			this.#dropping = false;
			this.#droppingLabel = OVERSIZED_OUTPUT_RECORD;
			this.#droppingAssignmentState = "ws0";
			this.#droppingPartOfCandidate = false;
			if (partOfCandidate) {
				this.#candidate = "";
				this.#candidateOversized = false;
				this.#candidateEndsWithNewline = false;
			}
			const output: string[] = [];
			if (this.#consumeCompletedOversizedLine(lineState, "", output)) return output.join("");
			if (this.#structured && this.#depth > 0) return output.join("") + this.#block(label);
			if (!this.#structured && (this.#candidate || this.#candidateOversized)) {
				const flushed = this.#flushCandidate();
				if (flushed) output.push(flushed);
			}
			if (partOfCandidate || !wasAssignment) output.push(this.#block(label));
			else this.#withholding = true;
			return output.join("");
		}
		if (this.#pending.length > this.maxRecordChars && /^\s*[{[]/.test(this.#pending)) {
			const safe =
				!this.#structured && !this.#candidate && !pendingPrefix
					? this.#screenOversizedJsonRecord(this.#pending)
					: undefined;
			return this.#block(safe ?? OVERSIZED_OUTPUT_RECORD);
		}
		const text = this.#record(this.#pending, "");
		this.#pending = "";
		this.#recordLength = 0;
		this.#dropping = false;
		this.#droppingLabel = OVERSIZED_OUTPUT_RECORD;
		this.#droppingAssignmentState = "ws0";
		if (!this.#withholding && this.#structured && this.#depth > 0) return text + this.#block();
		const output = text + (this.#withholding ? "" : this.#flushCandidate());
		if (pendingPrefix > 0) this.#withholding = true;
		return output;
	}

	reset(): void {
		this.#pending = "";
		this.#recordLength = 0;
		this.#dropping = false;
		this.#droppingLabel = OVERSIZED_OUTPUT_RECORD;
		this.#droppingAssignmentState = "ws0";
		this.#droppingPartOfCandidate = false;
		this.#oversizedPending = false;
		this.#oversizedPendingAssignmentState = "ws0";
		this.#withholding = false;
		this.#candidate = "";
		this.#candidateOversized = false;
		this.#candidateEndsWithNewline = false;
		this.#assignments = 0;
		this.#structured = false;
		this.#depth = 0;
		this.#quote = "";
		this.#escaped = false;
		this.#authorizationHeading = false;
		this.#scalarProbe = "";
		this.#scalarParts = null;
		this.#scalarLength = 0;
		this.#scalarState = "undecided";
		this.#scalarEscaped = false;
		this.#scalarTrailingWhitespace = 0;
		this.#scalarHasNewline = false;
	}
}
