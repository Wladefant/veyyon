#!/usr/bin/env bun
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import * as readline from "node:readline";

type Request = {
	id?: string | number;
	method: string;
	params?: Record<string, unknown>;
};

const EXPECTED_QUERY = "specific orchid lookup";
const EMPTY_EXTERNAL_ID_QUERY = "empty external id fallback";
const NOTE_ID = "notes/orchid";
const NOTE_TEXT = "The account stores orchid seeds in the north shed.";
const SPACED_NOTE_ID = "notes/my orchid note";
const SPACED_NOTE_TEXT = "Spaced orchid note content.";
const FALLBACK_NOTE_TITLE = "fallback-title-note";
const FALLBACK_NOTE_TEXT = "Fallback title note content.";
const FAIL_WRITE_MARKER = "__FAIL_WRITE_NOTE__";

const REQUIRED_ENV: ReadonlyArray<readonly [string, string]> = [
	["BASIC_MEMORY_FORCE_LOCAL", "true"],
	["BASIC_MEMORY_SEMANTIC_SEARCH_ENABLED", "false"],
	["BASIC_MEMORY_RERANKER_ENABLED", "false"],
	["BASIC_MEMORY_AUTO_UPDATE", "false"],
	["BASIC_MEMORY_INDEX_CHANGES", "false"],
	["BASIC_MEMORY_SKIP_INITIALIZATION_SYNC", "true"],
	["BASIC_MEMORY_ENSURE_FRONTMATTER_ON_SYNC", "false"],
];

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateLaunchContract(): { project: string } | { error: string } {
	const args = process.argv.slice(2);
	if (args.includes("--local")) {
		return { error: "Unsupported --local flag passed to Basic Memory 0.23.2 fixture" };
	}
	const projectFlag = args.indexOf("--project");
	const project = projectFlag >= 0 ? args[projectFlag + 1]?.trim() : "";
	if (!project) {
		return { error: "Missing required --project <name> argument" };
	}
	for (const [key, expected] of REQUIRED_ENV) {
		if (process.env[key] !== expected) {
			return { error: `Expected ${key}=${expected}, received ${process.env[key] ?? "<unset>"}` };
		}
	}
	return { project };
}

function vaultRoot(): string | null {
	const configDir = process.env.BASIC_MEMORY_CONFIG_DIR?.trim();
	return configDir ? join(configDir, "fixture-vault") : null;
}

function collectMarkdownFiles(dir: string): string[] {
	if (!existsSync(dir)) return [];
	const files: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			files.push(...collectMarkdownFiles(full));
		} else if (entry.isFile() && entry.name.endsWith(".md")) {
			files.push(full);
		}
	}
	return files;
}

function normalizeSlash(value: string): string {
	return value.split(sep).join("/");
}

function readStoredNote(identifier: string): string | null {
	const root = vaultRoot();
	if (!root) return null;
	for (const file of collectMarkdownFiles(root)) {
		const relNoExt = normalizeSlash(relative(root, file)).replace(/\.md$/i, "");
		const title = relNoExt.split("/").at(-1) ?? relNoExt;
		if (identifier === relNoExt || identifier === title) {
			return readFileSync(file, "utf8");
		}
	}
	return null;
}

function searchStoredNotes(
	query: string,
	pageSize: number,
): Array<{ title: string; external_id: string; file_path: string }> {
	const root = vaultRoot();
	if (!root) return [];
	const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return [];
	const hits: Array<{ title: string; external_id: string; file_path: string }> = [];
	for (const file of collectMarkdownFiles(root)) {
		const rel = normalizeSlash(relative(root, file));
		const relNoExt = rel.replace(/\.md$/i, "");
		const title = relNoExt.split("/").at(-1) ?? relNoExt;
		const content = readFileSync(file, "utf8");
		const haystack = `${title}\n${content}`.toLowerCase();
		if (tokens.every(token => haystack.includes(token))) {
			hits.push({ title, external_id: relNoExt, file_path: rel });
			if (hits.length >= pageSize) break;
		}
	}
	return hits;
}

function reply(id: string | number, result: unknown): void {
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}

function replyError(id: string | number, code: number, message: string): void {
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } })}\n`);
}

function toolResult(value: unknown): { content: { type: "text"; text: string }[] } {
	return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

function toolError(message: string): { isError: true; content: { type: "text"; text: string }[] } {
	return { isError: true, content: [{ type: "text", text: message }] };
}

const contract = validateLaunchContract();

function handle(request: Request): void {
	if (request.id === undefined || request.id === null) return;
	if ("error" in contract) {
		replyError(request.id, -32602, contract.error);
		return;
	}
	switch (request.method) {
		case "initialize":
			reply(request.id, {
				protocolVersion: "2025-03-26",
				capabilities: { tools: {} },
				serverInfo: { name: "basic-memory-test-fixture", version: "0.23.2" },
			});
			return;
		case "tools/list":
			reply(request.id, {
				tools: ["search_notes", "read_note", "write_note"].map(name => ({
					name,
					description: `Test fixture ${name}`,
					inputSchema: { type: "object", properties: {}, additionalProperties: true },
				})),
			});
			return;
		case "tools/call": {
			const name = request.params?.name;
			const args = request.params?.arguments;
			if (typeof name !== "string" || !isRecord(args)) {
				reply(request.id, toolError("Invalid tool call"));
				return;
			}
			if (args.project !== contract.project) {
				reply(request.id, toolError(`Project mismatch: expected ${contract.project}`));
				return;
			}
			if (name === "search_notes") {
				const query = typeof args.query === "string" ? args.query : "";
				const pageSize = typeof args.page_size === "number" ? args.page_size : 10;
				if (query === EXPECTED_QUERY) {
					reply(
						request.id,
						toolResult({ results: [{ title: "orchid", external_id: NOTE_ID, file_path: NOTE_ID }] }),
					);
					return;
				}
				if (query === EMPTY_EXTERNAL_ID_QUERY) {
					reply(
						request.id,
						toolResult({
							results: [
								{ title: FALLBACK_NOTE_TITLE, external_id: "", file_path: `notes/${FALLBACK_NOTE_TITLE}.md` },
							],
						}),
					);
					return;
				}
				reply(request.id, toolResult({ results: searchStoredNotes(query, pageSize) }));
				return;
			}
			if (name === "read_note") {
				const identifier = typeof args.identifier === "string" ? args.identifier : "";
				if (identifier === NOTE_ID) {
					reply(request.id, toolResult({ content: NOTE_TEXT }));
					return;
				}
				if (identifier === SPACED_NOTE_ID) {
					reply(request.id, toolResult({ content: SPACED_NOTE_TEXT }));
					return;
				}
				if (identifier === FALLBACK_NOTE_TITLE) {
					reply(request.id, toolResult({ content: FALLBACK_NOTE_TEXT }));
					return;
				}
				const stored = readStoredNote(identifier);
				if (stored !== null) {
					reply(request.id, toolResult({ content: stored }));
					return;
				}
				reply(request.id, toolError(`Note not found: ${identifier}`));
				return;
			}
			if (name === "write_note") {
				const title = typeof args.title === "string" ? args.title : "";
				const content = typeof args.content === "string" ? args.content : "";
				const directory = typeof args.directory === "string" ? args.directory : "";
				if (!title || !content || !directory) {
					reply(request.id, toolError("write_note requires title, content, and directory"));
					return;
				}
				if (content.includes(FAIL_WRITE_MARKER)) {
					reply(request.id, toolError("Simulated fixture write_note failure"));
					return;
				}
				const root = vaultRoot();
				if (!root) {
					reply(request.id, toolError("Fixture write_note requires BASIC_MEMORY_CONFIG_DIR"));
					return;
				}
				const resolvedRoot = resolve(root);
				const target = resolve(resolvedRoot, directory, `${title}.md`);
				if (!target.startsWith(`${resolvedRoot}${sep}`)) {
					reply(request.id, toolError("Fixture write_note path escapes vault root"));
					return;
				}
				mkdirSync(dirname(target), { recursive: true });
				writeFileSync(target, content, "utf8");
				reply(
					request.id,
					toolResult({ permalink: `${directory}/${title}`, file_path: `${directory}/${title}.md` }),
				);
				return;
			}
			reply(request.id, toolError(`Unsupported fixture tool call: ${name}`));
			return;
		}
		default:
			replyError(request.id, -32601, `Unsupported fixture method: ${request.method}`);
	}
}

const input = readline.createInterface({ input: process.stdin });
input.on("line", line => {
	const trimmed = line.trim();
	if (!trimmed) return;
	let request: Request;
	try {
		request = JSON.parse(trimmed) as Request;
	} catch {
		return;
	}
	handle(request);
});
