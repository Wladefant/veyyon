import { YAML } from "bun";
import { truncate } from "./format";
import * as logger from "./logger";
import { kebabToCamel } from "./string-case";

function stripHtmlComments(content: string): string {
	return content.replace(/<!--[\s\S]*?-->/g, "");
}

function findClosingFence(content: string, start: number, normalize: boolean): number {
	if (!normalize) return content.indexOf("\n---", start);

	const marker = /\n---|<!--/g;
	marker.lastIndex = start;
	for (let match = marker.exec(content); match; match = marker.exec(content)) {
		if (match[0] === "\n---") return match.index;
		const end = content.indexOf("-->", marker.lastIndex);
		if (end === -1) return content.indexOf("\n---", marker.lastIndex);
		marker.lastIndex = end + 3;
	}
	return -1;
}

/** Recursively normalize object keys from kebab-case to camelCase */
function normalizeKeys<T>(obj: T): T {
	if (obj === null || typeof obj !== "object") return obj;
	return (Array.isArray(obj) ? normalizeArrayKeys(obj) : normalizeRecordKeys(obj as Record<string, unknown>)) as T;
}

/** `items` with every element's keys normalized; `items` itself when no element changed. */
function normalizeArrayKeys(items: unknown[]): unknown[] {
	let changed = false;
	const out: unknown[] = new Array(items.length);
	for (let i = 0; i < items.length; i++) {
		const v = items[i];
		const nv = normalizeKeys(v);
		out[i] = nv;
		if (nv !== v) changed = true;
	}
	return changed ? out : items;
}

/** `record` with kebab-case keys in camelCase at every depth; `record` itself when no key or value changed. */
function normalizeRecordKeys(record: Record<string, unknown>): Record<string, unknown> {
	let changed = false;
	const result: Record<string, unknown> = {};
	for (const key of Object.keys(record)) {
		const value = record[key];
		const nk = key.includes("-") ? kebabToCamel(key) : key;
		const nv = normalizeKeys(value);
		result[nk] = nv;
		if (nk !== key || nv !== value) changed = true;
	}
	return changed ? result : record;
}

const PLAIN_SCALAR_KEY_VALUE = /^(\s*[A-Za-z_][\w-]*:\s+)(\S.*?)(\s*)$/;
const FLOW_OR_EXPLICIT_VALUE_START = new Set(['"', "'", "[", "{", "|", ">", "!", "&", "*", "#"]);

function quoteAmbiguousPlainScalars(metadata: string): string | undefined {
	let changed = false;
	const lines = metadata.split("\n").map(line => {
		const match = line.match(PLAIN_SCALAR_KEY_VALUE);
		if (!match) return line;
		const [, prefix, rawValue, suffix] = match;
		const value = rawValue.trimEnd();
		if (!value.includes(": ")) return line;
		if (FLOW_OR_EXPLICIT_VALUE_START.has(value[0])) return line;
		changed = true;
		return `${prefix}${JSON.stringify(value)}${suffix}`;
	});
	return changed ? lines.join("\n") : undefined;
}

function parseYamlRecord(metadata: string): Record<string, unknown> | null {
	const loaded = YAML.parse(metadata.replaceAll("\t", "  "));
	if (loaded === null || loaded === undefined) return null;
	if (typeof loaded !== "object" || Array.isArray(loaded)) return null;
	return loaded as Record<string, unknown>;
}

const KEY_VALUE_LINE = /^([\w-]+):\s*(.*)$/;

/**
 * Report the YAML failure `error` at `level`, thrown as a `FrontmatterError` at
 * `fatal`, then read `metadata` as plain `key: value` lines over `frontmatter`.
 */
function keyValueFrontmatter(
	metadata: string,
	frontmatter: Record<string, unknown>,
	error: unknown,
	source: unknown,
	level: "off" | "warn" | "fatal",
): Record<string, unknown> {
	const err = new FrontmatterError(error instanceof Error ? error : new Error(`YAML: ${error}`), source);
	if (level === "warn" || level === "fatal") {
		logger.warn("Failed to parse YAML frontmatter", { err: err.toString() });
	}
	if (level === "fatal") {
		throw err;
	}
	for (const line of metadata.split("\n")) {
		const match = line.match(KEY_VALUE_LINE);
		if (match) {
			frontmatter[match[1]] = match[2].trim();
		}
	}
	return normalizeKeys(frontmatter);
}

/**
 * A parse failure that records the input it failed on. `toString` prints the message, the source
 * and the cause's stack, falling back to the error's own stack.
 */
export class SourcedParseError extends Error {
	constructor(
		message: string,
		cause: Error,
		readonly source?: unknown,
	) {
		super(message, { cause });
	}

	toString(): string {
		const details: string[] = [this.message];
		if (this.source !== undefined) {
			details.push(`Source: ${JSON.stringify(this.source)}`);
		}
		if (this.cause && typeof this.cause === "object" && "stack" in this.cause && this.cause.stack) {
			details.push(`Stack:\n${this.cause.stack}`);
		} else if (this.stack) {
			details.push(`Stack:\n${this.stack}`);
		}
		return details.join("\n\n");
	}
}

export class FrontmatterError extends SourcedParseError {
	constructor(error: Error, source?: unknown) {
		super(`Failed to parse YAML frontmatter (${source}): ${error.message}`, error, source);
		this.name = "FrontmatterError";
	}
}

export interface FrontmatterOptions {
	/** Source of the content (alias: source) */
	location?: unknown;
	/** Source of the content (alias for location) */
	source?: unknown;
	/** Fallback frontmatter values */
	fallback?: Record<string, unknown>;
	/** Normalize line endings and ignore HTML comments in frontmatter */
	normalize?: boolean;
	/** Level of error handling */
	level?: "off" | "warn" | "fatal";
}

/**
 * Parse YAML frontmatter from markdown content
 * Returns { frontmatter, body } where body has frontmatter stripped
 */
export function parseFrontmatter(
	content: string,
	options?: FrontmatterOptions,
): { frontmatter: Record<string, unknown>; body: string } {
	const { location, source, fallback, normalize = true, level = "warn" } = options ?? {};
	const loc = location ?? source;
	const frontmatter: Record<string, unknown> = { ...fallback };

	const normalized = normalize ? content.replace(/\r\n?/g, "\n") : content;
	let start = 0;
	while (normalize && normalized.startsWith("<!--", start)) {
		const end = normalized.indexOf("-->", start + 4);
		if (end === -1) break;
		start = end + 3;
		while (/\s/.test(normalized.charAt(start))) start++;
	}
	if (!normalized.startsWith("---", start)) {
		return { frontmatter, body: normalized };
	}

	const endIndex = findClosingFence(normalized, start + 3, normalize);
	if (endIndex === -1) {
		return { frontmatter, body: normalized };
	}

	const rawMetadata = normalized.slice(start + 4, endIndex);
	const metadata = normalize ? stripHtmlComments(rawMetadata) : rawMetadata;
	const body = normalized.slice(endIndex + 4).trim();

	try {
		const loaded = parseYamlRecord(metadata);
		return { frontmatter: normalizeKeys({ ...frontmatter, ...loaded }), body };
	} catch (error) {
		const quotedMetadata = quoteAmbiguousPlainScalars(metadata);
		if (quotedMetadata) {
			try {
				const loaded = parseYamlRecord(quotedMetadata);
				return { frontmatter: normalizeKeys({ ...frontmatter, ...loaded }), body };
			} catch {
				// Fall through to the existing warning + simple key/value fallback.
			}
		}

		const errorSource = loc ?? `Inline '${truncate(content, 64)}'`;
		return { frontmatter: keyValueFrontmatter(metadata, frontmatter, error, errorSource, level), body };
	}
}
