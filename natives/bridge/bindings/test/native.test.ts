import { beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
	AstMatchStrictness,
	astEdit,
	astMatch,
	blockRangeAt,
	executeShell,
	FileType,
	fuzzyFind,
	type GlobMatch,
	GrepOutputMode,
	getSupportedLanguages,
	glob,
	grep,
	highlightCode,
	htmlToMarkdown,
	invalidateFsScanCache,
	listWorkspace,
	MacOSPowerAssertion,
	matchesKey,
	Process,
	ProcessStatus,
	PtySession,
	parseKey,
	summarizeCode,
	supportsLanguage,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "../native/index.js";

let testDir: string;

async function setupFixtures() {
	testDir = await fs.mkdtemp(path.join(os.tmpdir(), "natives-test-"));

	await fs.writeFile(
		path.join(testDir, "file1.ts"),
		`export function hello() {
    // TODO: implement
    return "hello";
}
`,
	);

	await fs.writeFile(
		path.join(testDir, "file2.ts"),
		`export function world() {
    // FIXME: fix this
    return "world";
}
`,
	);

	await fs.writeFile(
		path.join(testDir, "readme.md"),
		`# Test README

This is a test file.
`,
	);

	await fs.writeFile(path.join(testDir, "history-search.ts"), "export const historySearch = true;\n");
}

async function cleanupFixtures() {
	await fs.rm(testDir, { recursive: true, force: true });
}

function canCreateFifo() {
	return process.platform !== "win32" && Boolean(Bun.which("mkfifo"));
}

async function createFifo(fifoPath: string) {
	const process = Bun.spawn(["mkfifo", fifoPath], {
		stdout: "pipe",
		stderr: "pipe",
	});
	const exitCode = await process.exited;
	if (exitCode === 0) {
		return;
	}

	throw new Error(await new Response(process.stderr).text());
}

describe("veyyon-natives", () => {
	beforeAll(async () => {
		await setupFixtures();
		return async () => {
			await cleanupFixtures();
		};
	});

	describe("summarize", () => {
		it("summarizes TypeScript function bodies", async () => {
			const result = await summarizeCode({
				path: "fixture.ts",
				code: "export function greet(name: string): string {\n\tconst clean = name.trim();\n\tconst label = clean || 'world';\n\treturn label.toUpperCase();\n}\n",
			});

			expect(result.parsed).toBe(true);
			expect(result.elided).toBe(true);
			expect(result.segments.map(segment => segment.kind)).toEqual(["kept", "elided", "kept"]);
			expect(result.segments[0].text).toBe("export function greet(name: string): string {");
			expect(result.segments[1].startLine).toBe(2);
			expect(result.segments[1].endLine).toBe(4);
			expect(result.segments[2].text).toBe("}");
		});

		it("summarizes Rust and Python bodies while preserving boundary lines", async () => {
			const rust = await summarizeCode({
				path: "fixture.rs",
				code: 'impl Greeter {\n\tfn greet(&self) -> String {\n\t\tlet name = "world";\n\t\tlet label = name.to_uppercase();\n\t\tformat!("hello {label}")\n\t}\n}\n',
			});
			const python = await summarizeCode({
				path: "fixture.py",
				code: "class Greeter:\n    def greet(self, name: str) -> str:\n        clean = name.strip()\n        label = clean or 'world'\n        return f'hello {label}'\n",
			});

			expect(rust.elided).toBe(true);
			expect(rust.segments.map(segment => segment.text ?? "...").join("\n")).toContain("impl Greeter {\n...\n}");
			expect(python.elided).toBe(true);
			expect(python.segments[0].text).toContain("def greet");
			expect(python.segments.at(-1)?.text).toContain("return");
		});

		it("summarizes Emacs Lisp function bodies through native inference", async () => {
			for (const path of ["fixture.el", ".emacs"]) {
				const result = await summarizeCode({
					path,
					code: '(defun greet (name)\n  "Doc."\n  (let ((message (format "Hello %s" name)))\n    (message "%s" message)\n    message)\n)\n',
				});

				expect(result.parsed).toBe(true);
				expect(result.elided).toBe(true);
				expect(result.language).toBe("emacs-lisp");
				expect(result.segments.map(segment => segment.kind)).toEqual(["kept", "elided", "kept"]);
			}
		});

		it("summarizes multiline literals and block comments", async () => {
			const result = await summarizeCode({
				path: "fixture.ts",
				code: "/*\n * line 1\n * line 2\n * line 3\n * line 4\n */\nexport const config = {\n\ta: 1,\n\tb: 2,\n\tc: 3,\n};\n",
			});

			expect(result.elided).toBe(true);
			expect(result.segments.filter(segment => segment.kind === "elided")).toHaveLength(2);
			expect(result.segments.map(segment => segment.text ?? "...").join("\n")).toContain("...\n */");
			expect(result.segments.map(segment => segment.text ?? "...").join("\n")).toContain(
				"export const config = {\n...\n};",
			);
		});

		it("falls back for unsupported or empty input", async () => {
			const unsupported = await summarizeCode({ path: "fixture.txt", code: "plain text\nwith lines\n" });
			const empty = await summarizeCode({ path: "fixture.ts", code: "" });

			expect(unsupported.parsed).toBe(false);
			expect(unsupported.segments).toHaveLength(1);
			expect(unsupported.segments[0].text).toBe("plain text\nwith lines\n");
			expect(empty.parsed).toBe(false);
			expect(empty.segments).toHaveLength(0);
		});

		it("turns the event loop while it summarizes a large source on the thread pool", async () => {
			// WHY: the read tool summarizes every whole-file read of parseable code, and the parse
			// scans the whole source: 68 ms of an 18,000-line TypeScript read, during which the
			// terminal took no keystroke and drew no frame, and four such reads in one batch queued
			// behind each other. A synchronous native call finishes before a queued `setImmediate`
			// runs, so it reads as zero turns; a parse on the thread pool lets the loop turn.
			// What it does not catch: a parse fast enough to finish before the loop's first check
			// phase would also read as zero turns, so the source is sized to take tens of ms.
			const lines: string[] = [];
			for (let n = 0; lines.length < 40_000; n++) {
				lines.push(
					`export function unit${n}(value: number): number {`,
					`\tconst a = value + ${n};`,
					"\treturn a;",
					"}",
				);
			}
			let turns = 0;
			let pending = true;
			const tick = () => {
				if (!pending) return;
				turns++;
				setImmediate(tick);
			};
			setImmediate(tick);
			const result = await Promise.resolve()
				.then(() => summarizeCode({ path: "large.ts", code: `${lines.join("\n")}\n` }))
				.finally(() => {
					pending = false;
				});

			expect(result.parsed).toBe(true);
			expect(result.segments.filter(segment => segment.kind === "elided")).toHaveLength(10_000);
			expect(turns).toBeGreaterThan(0);
		});

		it("respects minBodyLines", async () => {
			const code = "function small() {\n\treturn 1;\n}\n";
			expect((await summarizeCode({ path: "fixture.ts", code })).elided).toBe(false);
			expect((await summarizeCode({ path: "fixture.ts", code, minBodyLines: 3 })).elided).toBe(true);
		});
	});

	describe("blockRangeAt", () => {
		it("resolves Emacs Lisp macro-style top-level forms", () => {
			const range = blockRangeAt({
				path: "init.el",
				code: '(ert-deftest ogent-zen-test ()\n  "Doc."\n  (should t))\n',
				line: 1,
			});

			expect(range).toEqual({ startLine: 1, endLine: 3 });
		});

		it("does not resolve a bare Emacs Lisp closing paren as a block", () => {
			const range = blockRangeAt({
				path: "init.el",
				code: '(defun greet (name)\n  "Doc."\n  (message "Hello %s" name)\n)\n',
				line: 4,
			});

			expect(range).toBeNull();
		});
	});

	describe("highlightCode", () => {
		const colors = {
			comment: "<c>",
			keyword: "<k>",
			function: "<f>",
			variable: "<v>",
			string: "<s>",
			number: "<n>",
			type: "<t>",
			operator: "<o>",
			punctuation: "<p>",
		};

		it("recognizes Emacs Lisp aliases", () => {
			expect(supportsLanguage("emacs-lisp")).toBe(true);
			expect(supportsLanguage("elisp")).toBe(true);
		});

		it("highlights Julia via the vendored syntax", () => {
			// Julia is not in syntect's defaults; its syntax is vendored and folded
			// into the set. Assert it is actually present, not merely aliased — an
			// alias alone would let supportsLanguage report true while highlightCode
			// returns the source unchanged.
			expect(getSupportedLanguages()).toContain("Julia");
			expect(supportsLanguage("julia")).toBe(true);
			expect(supportsLanguage("jl")).toBe(true);

			const out = highlightCode("function f(x)\n  return x + 1  # add\nend\n", "julia", colors);
			// Real highlighting wraps tokens in the supplied color sentinels.
			expect(out).toContain("<k>function");
			expect(out).toContain("<n>1");
			expect(out).toContain("<c> add");
		});

		it("stops a Markdown table-row match at the retry budget the addon sets on load", () => {
			// The Markdown grammar tests every line for a table row with a pattern that
			// repeats a group inside a repeated group. On a prose line holding a pipe
			// and many inline code spans one match attempt takes millions of retries:
			// at Oniguruma's default budget of 10,000,000 it completes, colours the
			// pipe as a table cell separator and costs tens of milliseconds per line.
			// The addon bounds every match at 1,000,000 retries when it loads, where
			// the attempt fails and the line stays a paragraph. This catches a lost or
			// raised bound; it cannot see a lower one, which also leaves a paragraph.
			const line =
				"2024-01-02 | `GET /api/v1/items/14` [first-reader] → 200 (`event_log:7825`); same path " +
				"[second-reader] and [anonymous-reader] → 403 `api_rest_invalid_reader` (`event_log:7826`, `event_log:7827`)";
			const out = highlightCode(line, "md", colors);
			expect(out).toContain("<p>`");
			expect(out).not.toContain("<p>|");
		});

		it("stops a YAML implicit-key search at the retry budget the addon sets on load", () => {
			// The YAML grammar looks ahead for an implicit mapping key by scanning to the
			// line end from every start position of a search, so a value line holding a
			// colon costs time quadratic in its length. Under Oniguruma's default of no
			// search budget this 16,000-character line takes about 1.6 s; the addon caps
			// a search at 1,000,000 retries when it loads, where it takes about 5 ms and
			// colours the line the same. The bound sits 50 times above the capped cost
			// and 6 times below the uncapped one.
			const source = `info:\n  value: a:b${"x".repeat(16_000)}\n`;
			const started = performance.now();
			const out = highlightCode(source, "yaml", colors);
			const elapsed = performance.now() - started;
			expect(out).toContain("xxxx");
			expect(elapsed).toBeLessThan(250);
		});
	});

	describe("keys", () => {
		it("matches Ghostty's super+alt Backspace Kitty wire", () => {
			const ghosttyOptionBackspace = "\x1b[127;11u";

			expect(matchesKey(ghosttyOptionBackspace, "super+alt+backspace", true)).toBe(true);
			expect(matchesKey(ghosttyOptionBackspace, "alt+super+backspace", true)).toBe(true);
			expect(matchesKey(ghosttyOptionBackspace, "alt+backspace", true)).toBe(false);
			expect(parseKey(ghosttyOptionBackspace, true)).toBe("alt+super+backspace");
		});
	});

	describe("grep", () => {
		it("should find patterns in files", async () => {
			const result = await grep({
				pattern: "TODO",
				path: testDir,
			});

			expect(result.totalMatches).toBe(1);
			expect(result.matches.length).toBe(1);
			expect(result.matches[0].line).toContain("TODO");
		});

		it("should handle literal function-call text with parentheses", async () => {
			const result = await grep({
				pattern: "hello(",
				path: testDir,
			});

			expect(result.totalMatches).toBe(1);
			expect(result.matches).toHaveLength(1);
			expect(result.matches[0].line).toContain("hello()");
		});

		it("should respect glob patterns", async () => {
			const result = await grep({
				pattern: "test",
				path: testDir,
				glob: "*.md",
				ignoreCase: true,
			});

			expect(result.totalMatches).toBe(2); // "Test" in title + "test" in body
		});

		it("should return filesWithMatches mode", async () => {
			const result = await grep({
				pattern: "return",
				path: testDir,
				mode: GrepOutputMode.FilesWithMatches,
			});

			expect(result.filesWithMatches).toBeGreaterThan(0);
		});

		it("counts files instead of line matches in filesWithMatches mode", async () => {
			const scopedDir = await fs.mkdtemp(path.join(os.tmpdir(), "natives-grep-files-"));
			try {
				await fs.writeFile(path.join(scopedDir, "one.ts"), "return 1;\nreturn 2;\n");
				await fs.writeFile(path.join(scopedDir, "two.ts"), "return 3;\n");

				const result = await grep({
					pattern: "return",
					path: scopedDir,
					mode: GrepOutputMode.FilesWithMatches,
				});

				expect(result.totalMatches).toBe(2);
				expect(result.filesWithMatches).toBe(2);
				expect(result.matches.map(match => path.basename(match.path)).sort()).toEqual(["one.ts", "two.ts"]);
			} finally {
				await fs.rm(scopedDir, { recursive: true, force: true });
			}
		});

		it("should treat unknown grep type filter as a strict extension filter", async () => {
			const result = await grep({
				pattern: "return",
				path: testDir,
				type: "definitelynotatype",
			});

			expect(result.totalMatches).toBe(0);
			expect(result.filesWithMatches).toBe(0);
		});

		it("should respect .gitignore by default and allow opting out", async () => {
			const scopedDir = path.join(testDir, "grep-gitignore-case");
			await fs.mkdir(scopedDir, { recursive: true });
			await fs.mkdir(path.join(scopedDir, ".git"), { recursive: true });
			await fs.writeFile(path.join(scopedDir, ".gitignore"), "ignored.ts\n");
			await fs.writeFile(path.join(scopedDir, "ignored.ts"), 'export const ignoredToken = "IGNORE_ME_TOKEN";\n');

			const defaultResult = await grep({
				pattern: "IGNORE_ME_TOKEN",
				path: scopedDir,
			});

			expect(defaultResult.totalMatches).toBe(0);
			expect(defaultResult.filesWithMatches).toBe(0);

			const includeIgnoredResult = await grep({
				pattern: "IGNORE_ME_TOKEN",
				path: scopedDir,
				gitignore: false,
			});

			expect(includeIgnoredResult.totalMatches).toBe(1);
			expect(includeIgnoredResult.matches.some(match => match.path.endsWith("ignored.ts"))).toBe(true);
		});

		it("should keep hidden filtering when gitignore is disabled", async () => {
			const scopedDir = path.join(testDir, "grep-hidden-gitignore-case");
			await fs.mkdir(scopedDir, { recursive: true });
			await fs.mkdir(path.join(scopedDir, ".git"), { recursive: true });
			await fs.writeFile(path.join(scopedDir, ".gitignore"), ".hidden-ignored.ts\n");
			await fs.writeFile(
				path.join(scopedDir, ".hidden-ignored.ts"),
				'export const hiddenIgnoredToken = "HIDDEN_IGNORE_TOKEN";\n',
			);

			const hiddenExcluded = await grep({
				pattern: "HIDDEN_IGNORE_TOKEN",
				path: scopedDir,
				gitignore: false,
				hidden: false,
			});

			expect(hiddenExcluded.totalMatches).toBe(0);

			const hiddenIncluded = await grep({
				pattern: "HIDDEN_IGNORE_TOKEN",
				path: scopedDir,
				gitignore: false,
				hidden: true,
			});

			expect(hiddenIncluded.totalMatches).toBe(1);
			expect(hiddenIncluded.matches.some(match => match.path.endsWith(".hidden-ignored.ts"))).toBe(true);
		});

		it("returns what it found with timedOut set when timeoutMs passes, instead of failing", async () => {
			const passed = await grep({ pattern: "TODO", path: testDir, timeoutMs: 0 });
			expect(passed.timedOut).toBe(true);
			expect(passed.matches).toEqual([]);
			expect(passed.filesSearched).toBe(0);

			const beaten = await grep({ pattern: "TODO", path: testDir, timeoutMs: 60_000 });
			const unbounded = await grep({ pattern: "TODO", path: testDir });
			expect(beaten.timedOut).toBeUndefined();
			expect(unbounded.timedOut).toBeUndefined();
			expect(beaten.matches).toEqual(unbounded.matches);
			expect(beaten.matches).toHaveLength(1);
		});

		it("should skip FIFOs when searching a directory", async () => {
			if (!canCreateFifo()) {
				return;
			}

			const scopedDir = path.join(testDir, "grep-fifo-directory-case");
			const filePath = path.join(scopedDir, "match.txt");
			const fifoPath = path.join(scopedDir, "ignored.fifo");
			await fs.mkdir(scopedDir, { recursive: true });

			try {
				await fs.writeFile(filePath, "FIFO_TOKEN in regular file\n");
				await createFifo(fifoPath);

				const outcome = await Promise.race([
					grep({
						pattern: "FIFO_TOKEN",
						path: scopedDir,
						gitignore: false,
					}).then(result => ({ kind: "done" as const, result })),
					Bun.sleep(2000).then(() => ({ kind: "timeout" as const })),
				]);

				expect(outcome.kind).toBe("done");
				if (outcome.kind !== "done") {
					return;
				}

				expect(outcome.result.totalMatches).toBe(1);
				expect(outcome.result.matches).toHaveLength(1);
				expect(outcome.result.matches[0].path.endsWith("match.txt")).toBe(true);
				expect(outcome.result.matches.some(match => match.path.endsWith("ignored.fifo"))).toBe(false);
			} finally {
				await fs.rm(scopedDir, { recursive: true, force: true });
			}
		});

		it("should return no matches for a FIFO path", async () => {
			if (!canCreateFifo()) {
				return;
			}

			const scopedDir = path.join(testDir, "grep-fifo-direct-path-case");
			const fifoPath = path.join(scopedDir, "direct.fifo");
			await fs.mkdir(scopedDir, { recursive: true });

			try {
				await createFifo(fifoPath);

				const outcome = await Promise.race([
					grep({
						pattern: "FIFO_TOKEN",
						path: fifoPath,
						gitignore: false,
					}).then(result => ({ kind: "done" as const, result })),
					Bun.sleep(2000).then(() => ({ kind: "timeout" as const })),
				]);

				expect(outcome.kind).toBe("done");
				if (outcome.kind !== "done") {
					return;
				}

				expect(outcome.result.totalMatches).toBe(0);
				expect(outcome.result.filesWithMatches).toBe(0);
				expect(outcome.result.matches).toHaveLength(0);
			} finally {
				await fs.rm(scopedDir, { recursive: true, force: true });
			}
		});
	});
	describe("fuzzyFind", () => {
		it("should match abbreviated fuzzy queries across separators", async () => {
			const result = await fuzzyFind({
				query: "histsr",
				path: testDir,
				hidden: true,
				gitignore: true,
				maxResults: 20,
			});

			expect(result.matches.some(match => match.path === "history-search.ts")).toBe(true);
		});
	});

	describe("find", () => {
		it("should find files matching pattern", async () => {
			const result = await glob({
				pattern: "*.ts",
				path: testDir,
			});

			expect(result.totalMatches).toBe(3);
			expect(result.matches.every((m: GlobMatch) => m.path.endsWith(".ts"))).toBe(true);
		});

		it("should filter by file type", async () => {
			const result = await glob({
				pattern: "*",
				path: testDir,
				fileType: FileType.File,
			});

			expect(result.totalMatches).toBe(4);
		});

		it("should invalidate scan cache when invalidateFsScanCache receives a relative path", async () => {
			await glob({ pattern: "*.ts", path: testDir, cache: true });
			const newFile = path.join(testDir, "newly-added.ts");
			await fs.writeFile(newFile, "export const newer = true;\n");

			const relativePath = path.relative(process.cwd(), newFile);
			invalidateFsScanCache(relativePath);

			const result = await glob({ pattern: "newly-added.ts", path: testDir, cache: true });
			expect(result.matches.some(match => match.path === "newly-added.ts")).toBe(true);
		});

		it("should avoid scan work when maxResults is zero", async () => {
			const result = await glob({
				pattern: "**/*",
				path: testDir,
				maxResults: 0,
			});

			expect(result.totalMatches).toBe(0);
			expect(result.matches).toHaveLength(0);
		});

		it("returns what it found with timedOut set when timeoutMs passes, instead of failing", async () => {
			const passed = await glob({ pattern: "**/*", path: testDir, timeoutMs: 0 });
			expect(passed.timedOut).toBe(true);
			expect(passed.matches).toEqual([]);

			const beaten = await glob({ pattern: "*.ts", path: testDir, timeoutMs: 60_000 });
			const unbounded = await glob({ pattern: "*.ts", path: testDir });
			expect(beaten.timedOut).toBe(false);
			expect(unbounded.timedOut).toBe(false);
			expect(beaten.matches.map(match => match.path).sort()).toEqual(
				unbounded.matches.map(match => match.path).sort(),
			);
		});

		it("should stream sorted callbacks for entries admitted to the bounded top-n heap", async () => {
			const scopedDir = await fs.mkdtemp(path.join(os.tmpdir(), "natives-glob-limit-"));
			try {
				const fileCount = 40;
				const maxResults = 5;
				const baseMs = Date.now() - fileCount * 2_000;
				for (let i = 0; i < fileCount; i++) {
					const filePath = path.join(scopedDir, `file-${String(i).padStart(2, "0")}.txt`);
					await fs.writeFile(filePath, `${i}\n`);
					const mtime = new Date(baseMs + i * 1_000);
					await fs.utimes(filePath, mtime, mtime);
				}

				const streamed: GlobMatch[] = [];
				const result = await glob(
					{
						pattern: "**/*",
						path: scopedDir,
						hidden: true,
						gitignore: false,
						sortByMtime: true,
						maxResults,
					},
					(error, match) => {
						if (error) throw error;
						if (match?.path) streamed.push(match);
					},
				);

				await Bun.sleep(10);
				expect(result.matches).toHaveLength(maxResults);
				expect(streamed.length).toBeGreaterThan(0);
				expect(streamed.length).toBeLessThanOrEqual(fileCount);

				const latestByPath = new Map<string, number>();
				for (const match of streamed) {
					const previous = latestByPath.get(match.path) ?? -Infinity;
					latestByPath.set(match.path, Math.max(previous, match.mtime ?? 0));
				}
				const reconstructed = [...latestByPath.entries()]
					.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
					.slice(0, maxResults)
					.map(([entryPath]) => entryPath)
					.sort();
				expect(reconstructed).toEqual(result.matches.map(match => match.path).sort());
			} finally {
				await fs.rm(scopedDir, { recursive: true, force: true });
			}
		});

		it("should fast-recheck empty cached results when threshold is reached", async () => {
			const fileName = "cache-empty-recheck-target.txt";
			const filePath = path.join(testDir, fileName);
			await fs.rm(filePath, { force: true });
			invalidateFsScanCache();
			const first = await glob({ pattern: fileName, path: testDir, hidden: true, gitignore: true, cache: true });
			expect(first.totalMatches).toBe(0);
			await fs.writeFile(filePath, "created after empty cached query\n");
			await Bun.sleep(250);
			const second = await glob({ pattern: fileName, path: testDir, hidden: true, gitignore: true, cache: true });
			expect(second.totalMatches).toBe(1);
		});
	});

	describe("listWorkspace", () => {
		it("returns tree entries and gitignored AGENTS.md files outside ignored directories", async () => {
			const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "natives-workspace-"));
			try {
				await fs.writeFile(path.join(workspaceDir, ".gitignore"), "ignored.txt\nsrc/AGENTS.md\nignored-dir/\n");
				await fs.writeFile(path.join(workspaceDir, "kept.ts"), "export const kept = true;\n");
				await fs.writeFile(path.join(workspaceDir, "ignored.txt"), "ignored\n");
				await fs.mkdir(path.join(workspaceDir, "src"), { recursive: true });
				await fs.writeFile(path.join(workspaceDir, "src", "AGENTS.md"), "src rules\n");
				await fs.writeFile(path.join(workspaceDir, "src", "main.ts"), "export const main = true;\n");
				await fs.mkdir(path.join(workspaceDir, "ignored-dir"), { recursive: true });
				await fs.writeFile(path.join(workspaceDir, "ignored-dir", "AGENTS.md"), "ignored rules\n");

				const result = await listWorkspace({
					path: workspaceDir,
					maxDepth: 3,
					gitignore: true,
					hidden: false,
					collectAgentsMd: true,
				});
				const entryPaths = result.entries.map(entry => entry.path);

				expect(result.truncated).toBe(false);
				expect(entryPaths).toContain("kept.ts");
				expect(entryPaths).toContain("src");
				expect(entryPaths).toContain("src/AGENTS.md");
				expect(entryPaths).toContain("src/main.ts");
				expect(entryPaths).not.toContain("ignored.txt");
				expect(entryPaths).not.toContain("ignored-dir");
				expect(entryPaths).not.toContain("ignored-dir/AGENTS.md");
				expect(result.agentsMdFiles).toEqual(["src/AGENTS.md"]);
			} finally {
				await fs.rm(workspaceDir, { recursive: true, force: true });
			}
		});

		it("keeps excluded-name files while pruning directories and finding ignored rules beyond tree depth", async () => {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), "workspace-pruning-"));
			try {
				await fs.writeFile(path.join(root, ".gitignore"), "**/AGENTS.md\nignored/\n");
				for (const directory of ["src/a/b/c/d", "build/nested", ".DS_Store/nested", "ignored/nested"]) {
					await fs.mkdir(path.join(root, directory), { recursive: true });
				}
				for (const directory of [
					"src",
					"src/a/b/c",
					"src/a/b/c/d",
					"build/nested",
					".DS_Store/nested",
					"ignored/nested",
				]) {
					await fs.writeFile(path.join(root, directory, "AGENTS.md"), "rules");
				}
				await fs.writeFile(path.join(root, "dist"), "ordinary file");
				const result = await listWorkspace({ path: root, maxDepth: 1, hidden: true, collectAgentsMd: true });
				expect(result.entries.map(entry => entry.path)).toEqual([".gitignore", "dist", "src"]);
				expect(result.agentsMdFiles).toEqual(["src/AGENTS.md", "src/a/b/c/AGENTS.md"]);
				expect(result.truncated).toBe(false);
				const disabled = await listWorkspace({ path: root, maxDepth: 0, collectAgentsMd: false });
				expect(disabled).toEqual({ entries: [], agentsMdFiles: [], truncated: false });
			} finally {
				await fs.rm(root, { recursive: true, force: true });
			}
		});

		it("caps directory rules lexically without counting duplicate discoveries as truncation", async () => {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), "workspace-rules-cap-"));
			try {
				const paths = Array.from({ length: 200 }, (_, index) => `${String(index).padStart(3, "0")}/AGENTS.md`);
				for (const relative of paths.toReversed()) {
					await fs.mkdir(path.dirname(path.join(root, relative)), { recursive: true });
					await fs.writeFile(path.join(root, relative), "rules");
				}
				const exact = await listWorkspace({ path: root, maxDepth: 2, collectAgentsMd: true });
				expect(exact.agentsMdFiles).toEqual(paths);
				expect(exact.entries.filter(entry => entry.path.endsWith("/AGENTS.md")).map(entry => entry.path)).toEqual(
					paths,
				);
				const firstRulesStat = await fs.stat(path.join(root, paths[0]!));
				expect(exact.entries.find(entry => entry.path === paths[0])?.mtime).toBe(
					Math.trunc(firstRulesStat.mtimeMs),
				);
				expect(exact.truncated).toBe(false);
				await fs.mkdir(path.join(root, "zzz"), { recursive: true });
				await fs.writeFile(path.join(root, "zzz/AGENTS.md"), "overflow");
				const overflow = await listWorkspace({ path: root, maxDepth: 0, collectAgentsMd: true });
				expect(overflow.entries).toEqual([]);
				expect(overflow.agentsMdFiles).toEqual(paths);
				expect(overflow.truncated).toBe(true);
			} finally {
				await fs.rm(root, { recursive: true, force: true });
			}
		});

		it.skipIf(process.platform === "win32")(
			"finds file symlink rules without traversing directory symlinks",
			async () => {
				const root = await fs.mkdtemp(path.join(os.tmpdir(), "workspace-symlinks-"));
				try {
					await fs.mkdir(path.join(root, "source"), { recursive: true });
					await fs.writeFile(path.join(root, "source/rules.txt"), "rules");
					await fs.symlink("rules.txt", path.join(root, "source/AGENTS.md"));
					await fs.symlink("source", path.join(root, "linked"));
					const result = await listWorkspace({ path: root, maxDepth: 3, collectAgentsMd: true });
					expect(result.entries.map(entry => entry.path)).toEqual([
						"linked",
						"source",
						"source/AGENTS.md",
						"source/rules.txt",
					]);
					expect(result.agentsMdFiles).toEqual(["source/AGENTS.md"]);
					expect(result.entries.find(entry => entry.path === "source/AGENTS.md")?.fileType).toBe(FileType.Symlink);
				} finally {
					await fs.rm(root, { recursive: true, force: true });
				}
			},
		);
	});

	describe("text tab width", () => {
		it("uses default tab width and supports explicit overrides", () => {
			expect(visibleWidth("a\tb", 3)).toBe(5);
			expect(visibleWidth("a\tb", 4)).toBe(6);
			expect(visibleWidth("a\tb", 2)).toBe(4);
		});

		it("applies explicit tab width in truncate and wrap", () => {
			expect(truncateToWidth("\tfoo", 6, undefined, false, 4)).toBe("\tf…");
			expect(wrapTextWithAnsi("\tfoo", 4, 4)).toEqual(["\t", "foo"]);
		});

		it("pads without burying the napi NUL terminator mid-string", () => {
			// The pad branch copies the raw UTF-16 buffer, which carries a trailing
			// NUL; padding after it puts "\0" mid-string where the trailing-NUL
			// strip cannot reach (surfaced as "abc\x00   " on every padded TUI row).
			expect(truncateToWidth("abc", 10, undefined, true, 8)).toBe("abc       ");
			expect(truncateToWidth("ab\x1b[31mcd\x1b[0m", 10, undefined, true, 8)).toBe("ab\x1b[31mcd\x1b[0m      ");
			// Exact fit and truncation paths stay byte-clean too.
			expect(truncateToWidth("abcde", 5, undefined, true, 8)).toBe("abcde");
			expect(truncateToWidth("abcdefghijklm", 10, undefined, true, 8)).toBe("abcdefghi…");
		});
	});

	describe("pty", () => {
		it("passes executable arguments without shell quoting", async () => {
			const scriptPath = path.join(testDir, "pty-argv.ts");
			const expected = ["argument with spaces", 'quote"inside', "backslash\\end"];
			await Bun.write(scriptPath, 'process.stdout.write(JSON.stringify(process.argv.slice(2)) + "\\n");\n');
			const session = new PtySession();
			let output = "";
			let callbackError: Error | null = null;
			const result = await session.startArgv(
				{
					application: process.execPath,
					args: [scriptPath, ...expected],
					cwd: testDir,
					timeoutMs: 5_000,
					cols: 80,
					rows: 24,
				},
				(error, chunk) => {
					callbackError = error;
					output += chunk;
				},
			);

			expect(callbackError).toBeNull();
			expect(result.exitCode).toBe(0);
			expect(result.timedOut).toBeFalse();
			expect(JSON.parse(output.trim())).toEqual(expected);
		});

		it("publishes a stable handle for the spawned child while it runs and retains it after the run ends", async () => {
			const scriptPath = path.join(testDir, "pty-pid.ts");
			await Bun.write(scriptPath, "process.stdout.write(`PID:${process.pid}\\n`);\nsetInterval(() => {}, 1000);\n");
			const session = new PtySession();
			expect("process" in session).toBeTrue();
			const initialProcess = "process" in session ? session.process : undefined;
			expect(initialProcess).toBeNull();

			const announced = Promise.withResolvers<number>();
			let output = "";
			const run = session.startArgv(
				{
					application: process.execPath,
					args: [scriptPath],
					cwd: testDir,
					timeoutMs: 10_000,
					cols: 80,
					rows: 24,
				},
				(error, chunk) => {
					if (error) {
						announced.reject(error);
						return;
					}
					output += chunk;
					const match = /PID:(\d+)\r?\n/.exec(output);
					if (match) announced.resolve(Number(match[1]));
				},
			);
			run.then(
				() => announced.reject(new Error(`PTY run ended before the child announced its PID: ${output}`)),
				error => announced.reject(error),
			);

			const childPid = await announced.promise;
			const root = "process" in session ? session.process : undefined;
			expect(root).toBeInstanceOf(Process);
			if (!(root instanceof Process)) throw new Error("PTY session did not publish a stable process handle");
			expect(root.pid).toBe(childPid);
			expect(root.status()).toBe(ProcessStatus.Running);
			expect(session.process).toBe(root);

			let overlappingError: unknown;
			try {
				await session.startArgv(
					{
						application: process.execPath,
						args: [scriptPath],
						cwd: testDir,
						timeoutMs: 10_000,
						cols: 80,
						rows: 24,
					},
					undefined,
				);
			} catch (error) {
				overlappingError = error;
			}
			expect(overlappingError).toBeInstanceOf(Error);
			expect((overlappingError as Error).message).toContain("PTY session already running");
			expect(session.process).toBe(root);

			session.kill();
			const result = await run;
			expect(result.cancelled).toBeTrue();
			const retainedProcess = "process" in session ? session.process : undefined;
			expect(retainedProcess).toBe(root);

			// Process handles settle asynchronously after PTY completion; wait on the handle, not a reused PID.
			const exitDeadline = Date.now() + 5_000;
			while (root.status() === "running" && Date.now() < exitDeadline) await Bun.sleep(25);
			expect(root.status()).toBe(ProcessStatus.Exited);

			const secondAnnounced = Promise.withResolvers<number>();
			let secondOutput = "";
			const secondRun = session.startArgv(
				{
					application: process.execPath,
					args: [scriptPath],
					cwd: testDir,
					timeoutMs: 10_000,
					cols: 80,
					rows: 24,
				},
				(error, chunk) => {
					if (error) {
						secondAnnounced.reject(error);
						return;
					}
					secondOutput += chunk;
					const match = /PID:(\d+)\r?\n/.exec(secondOutput);
					if (match) secondAnnounced.resolve(Number(match[1]));
				},
			);
			expect(session.process).not.toBe(root);
			secondRun.then(
				() => secondAnnounced.reject(new Error(`Second PTY run ended before announcing its PID: ${secondOutput}`)),
				error => secondAnnounced.reject(error),
			);

			const secondChildPid = await secondAnnounced.promise;
			const secondRoot = session.process;
			expect(secondRoot).toBeInstanceOf(Process);
			if (!(secondRoot instanceof Process))
				throw new Error("Second PTY run did not publish a stable process handle");
			expect(secondRoot).not.toBe(root);
			expect(secondRoot.pid).toBe(secondChildPid);
			expect(secondRoot.status()).toBe(ProcessStatus.Running);
			expect(session.process).toBe(secondRoot);

			session.kill();
			const secondResult = await secondRun;
			expect(secondResult.cancelled).toBeTrue();
			expect(session.process).toBe(secondRoot);

			const secondExitDeadline = Date.now() + 5_000;
			while (secondRoot.status() === ProcessStatus.Running && Date.now() < secondExitDeadline) await delay(25);
			expect(secondRoot.status()).toBe(ProcessStatus.Exited);
		});

		it("should time out detached background workloads without hanging", async () => {
			if (process.platform === "win32" || !Bun.which("bash")) {
				return;
			}

			const session = new PtySession();
			const started = Date.now();
			try {
				const outcome = await Promise.race([
					session
						.start(
							{
								command: 'bash -lc "set -m; sleep 30 & disown; sleep 30"',
								cwd: testDir,
								timeoutMs: 150,
								cols: 120,
								rows: 40,
							},
							undefined,
						)
						.then(result => ({ kind: "done" as const, result })),
					Bun.sleep(4000).then(() => ({ kind: "hang" as const })),
				]);

				expect(outcome.kind).toBe("done");
				if (outcome.kind !== "done") {
					return;
				}

				expect(outcome.result.timedOut).toBe(true);
				expect(Date.now() - started).toBeLessThan(4000);
			} finally {
				try {
					session.kill();
				} catch {}
			}
		});
	});

	describe("shell", () => {
		it("should time out background workloads without leaving delayed writers behind", async () => {
			if (process.platform === "win32") {
				return;
			}

			const markerPath = path.join(testDir, "shell-timeout-marker.txt");
			const markerEscaped = markerPath.replace(/'/g, "'\\''");
			await fs.rm(markerPath, { force: true });

			const result = await executeShell({
				command: `{ sleep 0.15; echo done > '${markerEscaped}'; } & sleep 10`,
				cwd: testDir,
				timeoutMs: 50,
			});

			expect(result.timedOut).toBe(true);

			await Bun.sleep(500);
			expect(await Bun.file(markerPath).exists()).toBe(false);
		});

		it("should SIGKILL workloads that ignore SIGTERM on timeout", async () => {
			if (process.platform === "win32") {
				return;
			}

			const markerPath = path.join(testDir, "shell-timeout-sigkill-marker.txt");
			const markerEscaped = markerPath.replace(/'/g, "'\\''");
			await fs.rm(markerPath, { force: true });

			const result = await executeShell({
				command: `trap '' TERM; sleep 0.3; echo done > '${markerEscaped}'`,
				cwd: testDir,
				timeoutMs: 50,
			});

			expect(result.timedOut).toBe(true);

			await Bun.sleep(600);
			expect(await Bun.file(markerPath).exists()).toBe(false);
		});
	});
	describe("htmlToMarkdown", () => {
		it("should convert basic HTML to markdown", async () => {
			const html = "<h1>Hello World</h1><p>This is a paragraph.</p>";
			const markdown = await htmlToMarkdown(html);

			expect(markdown).toContain("# Hello World");
			expect(markdown).toContain("This is a paragraph.");
		});

		it("should handle links", async () => {
			const html = '<p>Visit <a href="https://example.com">Example</a> for more info.</p>';
			const markdown = await htmlToMarkdown(html);

			expect(markdown).toContain("[Example](https://example.com)");
		});

		it("should handle lists", async () => {
			const html = "<ul><li>Item 1</li><li>Item 2</li><li>Item 3</li></ul>";
			const markdown = await htmlToMarkdown(html);

			expect(markdown).toContain("- Item 1");
			expect(markdown).toContain("- Item 2");
			expect(markdown).toContain("- Item 3");
		});

		it("should handle code blocks", async () => {
			const html = "<pre><code>const x = 42;</code></pre>";
			const markdown = await htmlToMarkdown(html);

			expect(markdown).toContain("const x = 42;");
		});

		it("should skip images when option is set", async () => {
			const html = '<p>Text with <img src="image.jpg" alt="pic"> image</p>';
			const withImages = await htmlToMarkdown(html);
			const withoutImages = await htmlToMarkdown(html, { skipImages: true });

			expect(withImages).toContain("pic");
			expect(withoutImages).not.toContain("pic");
		});

		it("should clean content when option is set", async () => {
			const html = "<nav>Navigation</nav><main><p>Main content</p></main><footer>Footer</footer>";
			const cleaned = await htmlToMarkdown(html, { cleanContent: true });

			expect(cleaned).toContain("Main content");
			// Navigation/footer may or may not be removed depending on preprocessing
		});
	});

	describe("MacOSPowerAssertion", () => {
		it("should create a stoppable power assertion handle", () => {
			const assertion = MacOSPowerAssertion.start({ reason: "veyyon-natives test" });
			assertion.stop();
			assertion.stop();
		});
	});

	describe("astMatch", () => {
		it("matches a pattern against an in-memory source string", async () => {
			const result = await astMatch({
				source: 'function greet() {\n\tconsole.log("hi");\n}',
				lang: "ts",
				patterns: ["console.log($MSG)"],
				strictness: AstMatchStrictness.Smart,
				includeMeta: true,
			});
			expect(result.totalMatches).toBe(1);
			expect(result.matches[0]?.text).toBe('console.log("hi")');
			expect(result.matches[0]?.metaVariables?.MSG).toBe('"hi"');
		});

		it("binds a multi capture to the source it spans", async () => {
			const result = await astMatch({
				source: "foo(a, b);",
				lang: "ts",
				patterns: ["foo($$$ARGS)"],
				includeMeta: true,
			});
			expect(result.matches[0]?.metaVariables?.ARGS).toBe("[a, b]");
		});

		it("enforces metavariable equality within a pattern", async () => {
			const same = await astMatch({
				source: "if (x) clearTimeout(x);",
				lang: "ts",
				patterns: ["if ($X) clearTimeout($X)"],
			});
			const diff = await astMatch({
				source: "if (x) clearTimeout(y);",
				lang: "ts",
				patterns: ["if ($X) clearTimeout($X)"],
			});
			expect(same.totalMatches).toBe(1);
			expect(diff.totalMatches).toBe(0);
		});

		it("matches Emacs Lisp patterns with public aliases and metavariables", async () => {
			const match = await astMatch({
				source: ["(defun greet (name)", '  (message "Hello %s" name)', ")"].join("\n"),
				lang: "emacs-lisp",
				patterns: ["(defun $NAME $$$BODY)"],
				includeMeta: true,
			});

			expect(match.parseErrors).toBeUndefined();
			expect(match.totalMatches).toBe(1);
			expect(match.matches[0]?.metaVariables?.NAME).toBe("greet");
		});

		it("rewrites Emacs Lisp source with astEdit aliases", async () => {
			const filePath = path.join(testDir, "emacs-ast-edit.el");
			await fs.writeFile(filePath, '(defun greet (name)\n  (message "Hello %s" name))\n');

			const result = await astEdit({
				path: filePath,
				lang: "elisp",
				rewrites: {
					"(message $FORMAT $ARG)": "(format-message $FORMAT $ARG)",
				},
				dryRun: false,
			});

			expect(result.applied).toBe(true);
			expect(result.parseErrors).toBeUndefined();
			expect(result.totalReplacements).toBe(1);
			expect(await Bun.file(filePath).text()).toBe('(defun greet (name)\n  (format-message "Hello %s" name))\n');
		});

		it("reports parse errors for incomplete source without throwing", async () => {
			const result = await astMatch({ source: "console.log(", lang: "ts", patterns: ["console.log($A)"] });
			expect(result.totalMatches).toBe(0);
			expect(result.parseErrors?.length).toBeGreaterThan(0);
		});

		it("rejects an empty language", async () => {
			await expect(astMatch({ source: "const a = 1;", lang: "  ", patterns: ["const $A = $B"] })).rejects.toThrow();
		});
	});
});
