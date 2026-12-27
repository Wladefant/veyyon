import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Literal path keeps this CLI regression in the existing script-test graph ("scripts/ovh-related-tests.mjs").
const selector = resolve(dirname(fileURLToPath(import.meta.url)), "ovh-related-tests.mjs");
const repoRoot = resolve(dirname(selector), "..");

interface SelectorRunOptions {
	cwd?: string;
	extraArgs?: string[];
	execPath?: string;
}

function runSelector(changedFiles: string[], options: SelectorRunOptions = {}): string {
	const cwd = options.cwd ?? repoRoot;
	const extraArgs = options.extraArgs ?? [];
	const changedPath = join(mkdtempSync(join(tmpdir(), "ovh-selector-changed-")), "changed.json");
	try {
		writeFileSync(changedPath, JSON.stringify(changedFiles));
		const executable = options.execPath ?? process.execPath ?? "node";
		return execFileSync(executable, [selector, "--dry-run", "--changed-files", changedPath, ...extraArgs], {
			cwd,
			encoding: "utf8",
			timeout: 120000,
			windowsHide: true,
			env: {
				...process.env,
				NODE_PATH: resolve(repoRoot, "node_modules"),
			},
		});
	} finally {
		rmSync(dirname(changedPath), { recursive: true, force: true });
	}
}

function parseSelectedTests(output: string): string[] {
	const match = output.match(/Selected related tests \((\d+)\):\n([\s\S]*?)(?:\n\(none\))?$/);
	if (!match?.[2]) return [];
	return match[2]
		.split("\n")
		.map(line => line.trim())
		.filter(line => Boolean(line) && line !== "(none)");
}

function createGitFixture(files: Record<string, string>): { fixtureDir: string; cleanup: () => void } {
	const fixtureDir = mkdtempSync(join(tmpdir(), "ovh-selector-fixture-"));
	try {
		for (const [relPath, content] of Object.entries(files)) {
			const fullPath = join(fixtureDir, relPath);
			mkdirSync(dirname(fullPath), { recursive: true });
			writeFileSync(fullPath, content, "utf8");
		}
		const gitOpts = { cwd: fixtureDir, encoding: "utf8" as const, timeout: 30000, windowsHide: true };
		execFileSync("git", ["init"], gitOpts);
		execFileSync("git", ["config", "user.name", "fixture-test"], gitOpts);
		execFileSync("git", ["config", "user.email", "fixture@example.com"], gitOpts);
		execFileSync("git", ["config", "core.autocrlf", "false"], gitOpts);
		execFileSync("git", ["add", "-A"], gitOpts);
		execFileSync("git", ["commit", "-m", "fixture init"], gitOpts);
		return {
			fixtureDir,
			cleanup: () => rmSync(fixtureDir, { recursive: true, force: true }),
		};
	} catch (err) {
		rmSync(fixtureDir, { recursive: true, force: true });
		throw err;
	}
}

interface SelectorDecision {
	root: string;
	reachedTests: number;
	mode: string;
	selectedTests: number;
}

interface SelectorReport {
	changed: string[];
	decisions: SelectorDecision[];
	selected: string[];
	reachedByRoot: Record<string, string[]>;
}

interface CachedSelectorRun {
	output: string;
	report: SelectorReport;
}

function runSelectorWithReport(changedFiles: string[], options: SelectorRunOptions = {}): CachedSelectorRun {
	const cwd = options.cwd ?? repoRoot;
	const extraArgs = options.extraArgs ?? [];
	const tempDir = mkdtempSync(join(tmpdir(), "ovh-selector-changed-"));
	const changedPath = join(tempDir, "changed.json");
	const reportPath = join(tempDir, "report.json");
	try {
		writeFileSync(changedPath, JSON.stringify(changedFiles));
		const executable = options.execPath ?? process.execPath ?? "node";
		const output = execFileSync(
			executable,
			[selector, "--dry-run", "--changed-files", changedPath, "--report-json", reportPath, ...extraArgs],
			{
				cwd,
				encoding: "utf8",
				timeout: 120000,
				windowsHide: true,
				env: {
					...process.env,
					NODE_PATH: resolve(repoRoot, "node_modules"),
				},
			},
		);
		const report: SelectorReport = JSON.parse(readFileSync(reportPath, "utf8"));
		return { output, report };
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
}

const REAL_REPO_SETTINGS_FILE = "packages/coding-agent/src/config/settings.ts";
const REAL_REPO_CHANGED_TEST = "scripts/ovh-test-shards.test.ts";
const REAL_REPO_ROOT_CHANGELOG = "CHANGELOG.md";
const REAL_REPO_MEMBER_CHANGELOG = "packages/coding-agent/CHANGELOG.md";
const REAL_REPO_WIRE_CHANGELOG = "contracts/wire/CHANGELOG.md";
const REAL_REPO_GENERATED_SETTINGS_DOC = "docs/handbook/src/reference/settings-reference.md";
const REAL_REPO_RUNTIME_PROMPT = "packages/coding-agent/src/prompts/agent/user-prompt.md";

let cachedRealRepoRun: CachedSelectorRun | undefined;

function getRealRepoSelection(): CachedSelectorRun {
	if (!cachedRealRepoRun) {
		cachedRealRepoRun = runSelectorWithReport([
			REAL_REPO_SETTINGS_FILE,
			REAL_REPO_CHANGED_TEST,
			REAL_REPO_ROOT_CHANGELOG,
			REAL_REPO_MEMBER_CHANGELOG,
			REAL_REPO_WIRE_CHANGELOG,
			REAL_REPO_GENERATED_SETTINGS_DOC,
			REAL_REPO_RUNTIME_PROMPT,
		]);
	}
	return cachedRealRepoRun;
}

function selectedTestsForRoots(report: SelectorReport, roots: string[]): string[] {
	const selected = new Set<string>();
	for (const root of roots) {
		for (const test of report.reachedByRoot[root] ?? []) {
			selected.add(test);
		}
	}
	return [...selected].sort();
}

describe("OVH related-test selector", () => {
	it("keeps coding-agent settings dependencies when the same change touches changelogs", () => {
		const { output, report } = getRealRepoSelection();
		const selectedTests = selectedTestsForRoots(report, [
			REAL_REPO_SETTINGS_FILE,
			REAL_REPO_CHANGED_TEST,
			REAL_REPO_ROOT_CHANGELOG,
			REAL_REPO_MEMBER_CHANGELOG,
			REAL_REPO_WIRE_CHANGELOG,
		]);
		const count = selectedTests.length;

		// Reaches full transitive related graph without falling back to owning-package (old fallback selected 3423 tests)
		expect(report.selected).toEqual(parseSelectedTests(output));
		expect(count).toBeGreaterThan(0);
		expect(count).toBeLessThan(3423);
		expect(output).not.toContain("owning-package:");
		expect(output).toContain(": transitive;");
		expect(selectedTests).toContain("packages/coding-agent/test/config-hot-reload.test.ts");
		expect(selectedTests).toContain(REAL_REPO_CHANGED_TEST);
		expect(output).toContain(`${REAL_REPO_ROOT_CHANGELOG}: transitive; transitive tests=0; selected=0`);
		expect(output).toContain(`${REAL_REPO_MEMBER_CHANGELOG}: transitive; transitive tests=6; selected=6`);
		expect(output).toContain(`${REAL_REPO_WIRE_CHANGELOG}: transitive; transitive tests=5; selected=5`);
		expect(selectedTests).toContain("scripts/changelog-version-headings-are-unique.test.ts");
		expect(selectedTests).toContain("scripts/release-changelog.test.ts");
		expect(selectedTests).toContain("apps/site/deploy.test.ts");
	}, 120000);

	it("keeps the real generated settings reference and runtime prompt consumers", () => {
		const { report } = getRealRepoSelection();
		const generatedSelected = report.reachedByRoot[REAL_REPO_GENERATED_SETTINGS_DOC] ?? [];
		const promptSelected = report.reachedByRoot[REAL_REPO_RUNTIME_PROMPT] ?? [];
		expect(generatedSelected).toContain("scripts/gen-settings-reference.test.ts");
		expect(generatedSelected).toContain("scripts/a-generated-doc-says-so-on-its-first-line.test.ts");
		expect(promptSelected).toContain("packages/coding-agent/test/tools/tool-prompt-budget.test.ts");
	}, 120000);

	describe("git fixture regressions", () => {
		let fixtureDir: string;
		let cleanupFixture: () => void;

		beforeAll(() => {
			const fixture = createGitFixture({
				"package.json": JSON.stringify({ name: "fixture-root", private: true }),
				"tsconfig.json": JSON.stringify({
					compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext" },
				}),
				"CHANGELOG.md": "# Changelog\n",
				"docs/CHANGELOG.md": "# Documentation history\n",
				"docs/example-package.json": JSON.stringify({ name: "example-package" }),
				"scripts/docs-history.test.ts":
					'import { readFileSync } from "node:fs";\nexport const history = readFileSync("docs/CHANGELOG.md", "utf8");\n',
				"packages/pkg-a/CHANGELOG.md": "# Package changelog\n",
				"packages/pkg-a/src/doc-references.ts":
					'export const paths = ["CHANGELOG.md", "packages/pkg-a/CHANGELOG.md"];\n',
				"packages/pkg-a/test/doc-reference-consumer.test.ts":
					'import { paths } from "../src/doc-references.js";\nexport const references = paths;\n',
				"packages/pkg-a/package.json": JSON.stringify({ name: "@fixture/pkg-a", version: "1.0.0" }),
				"packages/pkg-a/test/fixtures/server.ts": "export const fixture = true;\n",
				"packages/pkg-b/test/fixtures/server.ts": "export const fixture = false;\n",
				"packages/pkg-a/test/server-consumer.test.ts":
					'import * as path from "node:path";\nexport const fixture = path.join(import.meta.dir, "fixtures", "server.ts");\n',
				"packages/pkg-a/test/fixtures/dirname-server.ts": "export type DirnameReport = { ok: boolean };\n",
				"packages/pkg-b/test/fixtures/dirname-server.ts": "export const other = false;\n",
				"packages/pkg-a/test/dirname-server-consumer.test.ts":
					'import * as path from "node:path";\nimport type { DirnameReport } from "./fixtures/dirname-server.js";\nexport const fixture = path.join(import.meta.dirname, "fixtures", "dirname-server.ts");\nexport const report: DirnameReport = { ok: true };\n',
				"packages/pkg-a/test/fixtures/resolved-server.py": "print('ok')\n",
				"packages/pkg-a/test/sub/resolved-server-consumer.test.ts":
					'import * as path from "node:path";\nexport const fixture = path.resolve(import.meta.dir, "..", "fixtures", "resolved-server.py");\n',
				"packages/pkg-a/test/fixtures/single-arg.ts": "export const single = true;\n",
				"packages/pkg-a/test/single-arg-consumer.test.ts":
					'import { join } from "node:path";\nexport const fixture = join(import.meta.dirname, "fixtures/single-arg.ts");\n',
				"packages/pkg-a/test/fixtures/dunder-server.ts": "export const dunder = true;\n",
				"packages/pkg-a/test/dunder-server-consumer.test.ts":
					'import { resolve as resolvePath } from "node:path";\nexport const fixture = resolvePath(__dirname, "fixtures/dunder-server.ts");\n',
				"packages/pkg-a/test/fixtures/url-server.ts": "export const urlFixture = true;\n",
				"packages/pkg-a/test/url-server-consumer.test.ts":
					'import { dirname, resolve } from "node:path";\nimport { fileURLToPath } from "node:url";\nexport const fixture = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures", "url-server.ts");\n',
				"packages/pkg-a/test/fixtures/abs-only.ts": "export const absOnly = true;\n",
				"packages/pkg-a/test/fixtures/escape-only.ts": "export const escapeOnly = true;\n",
				"packages/pkg-a/test/fixtures/non-path.ts": "export const nonPath = true;\n",
				"packages/pkg-a/test/path-negative-controls.test.ts":
					'import * as path from "node:path";\nexport const abs = path.resolve(import.meta.dirname, "/fixtures", "abs-only.ts");\nexport const escaped = path.join(import.meta.dirname, "..", "..", "..", "..", "packages", "pkg-a", "test", "fixtures", "escape-only.ts");\n',
				"packages/pkg-a/test/non-path-resolve.test.ts":
					'import { join } from "node:path";\nconst resolve = (...parts: string[]) => parts.join("/");\nexport const joined = join(import.meta.dirname, "other");\nexport const fixture = resolve(import.meta.dirname, "fixtures", "non-path.ts");\n',
				"packages/pkg-a/src/mod-a.ts": 'export const a = "alpha";\n',
				"packages/pkg-a/src/mod-b.ts": 'console.log("barrel side effect");\nexport const b = "beta";\n',
				"packages/pkg-a/src/types.ts": "export type SharedType = { value: string };\n",
				"packages/pkg-a/src/index.ts":
					'export { a } from "./mod-a.js";\nexport { b } from "./mod-b.js";\nexport type { SharedType } from "./types.js";\n',
				"packages/pkg-a/test/consumer-a.test.ts": 'import { a } from "../src/index.js";\nexport const testA = a;\n',
				"packages/pkg-a/test/direct-a.test.ts": 'import { a } from "../src/mod-a.js";\nexport const directA = a;\n',
				"packages/pkg-a/test/same-pkg-type-consumer.test.ts":
					'import type { SharedType } from "../src/types.js";\nexport const localVal: SharedType = { value: "pkg-a" };\n',
				"packages/pkg-a/test/unrelated.test.ts": "export const standalone = 123;\n",
				"packages/pkg-b/package.json": JSON.stringify({ name: "@fixture/pkg-b", version: "1.0.0" }),
				"packages/pkg-b/test/foreign-type-consumer.test.ts":
					'import type { SharedType } from "../../pkg-a/src/types.js";\nexport const foreignVal: SharedType = { value: "pkg-b" };\n',
				"packages/pkg-b/test/foreign-barrel-type-consumer.test.ts":
					'import type { SharedType } from "../../pkg-a/src/index.js";\nexport const foreignVal: SharedType = { value: "pkg-b" };\n',
				"packages/pkg-b/test/foreign-barrel-binding-consumer.test.ts":
					'import { SharedType } from "../../pkg-a/src/index.js";\nexport const foreignVal: SharedType = { value: "pkg-b" };\n',
			});
			fixtureDir = fixture.fixtureDir;
			cleanupFixture = fixture.cleanup;
		});

		afterAll(() => {
			cleanupFixture?.();
		});

		it.each(["CHANGELOG.md", "packages/pkg-a/CHANGELOG.md"])(
			"does not follow incidental references to %s through source imports",
			file => {
				expect(parseSelectedTests(runSelector([file], { cwd: fixtureDir }))).toEqual([]);
			},
		);

		it("keeps ordinary changelog readers when a sibling only looks like a package manifest", () => {
			const output = runSelector(["docs/CHANGELOG.md"], { cwd: fixtureDir });
			expect(parseSelectedTests(output)).toEqual(["scripts/docs-history.test.ts"]);
		});

		it("selects the consumer of a split fixture path relative to its test file", () => {
			const output = runSelector(["packages/pkg-a/test/fixtures/server.ts"], { cwd: fixtureDir });
			expect(parseSelectedTests(output)).toEqual(["packages/pkg-a/test/server-consumer.test.ts"]);
		});

		it("does not select the consumer for an equally named fixture in another package", () => {
			const output = runSelector(["packages/pkg-b/test/fixtures/server.ts"], { cwd: fixtureDir });
			expect(parseSelectedTests(output)).toEqual([]);
		});

		it("selects import.meta.dirname split fixture consumers even when their only static import is type-only under --typecheck-planned", () => {
			const output = runSelector(["packages/pkg-a/test/fixtures/dirname-server.ts"], {
				cwd: fixtureDir,
				extraArgs: ["--typecheck-planned"],
			});
			expect(parseSelectedTests(output)).toEqual(["packages/pkg-a/test/dirname-server-consumer.test.ts"]);
			const otherPackage = runSelector(["packages/pkg-b/test/fixtures/dirname-server.ts"], {
				cwd: fixtureDir,
				extraArgs: ["--typecheck-planned"],
			});
			expect(parseSelectedTests(otherPackage)).toEqual([]);
		});

		it("selects path.resolve, 2-arg join, __dirname, and fileURLToPath(import.meta.url) fixture consumers", () => {
			expect(
				parseSelectedTests(runSelector(["packages/pkg-a/test/fixtures/resolved-server.py"], { cwd: fixtureDir })),
			).toEqual(["packages/pkg-a/test/sub/resolved-server-consumer.test.ts"]);
			expect(
				parseSelectedTests(runSelector(["packages/pkg-a/test/fixtures/single-arg.ts"], { cwd: fixtureDir })),
			).toEqual(["packages/pkg-a/test/single-arg-consumer.test.ts"]);
			expect(
				parseSelectedTests(runSelector(["packages/pkg-a/test/fixtures/dunder-server.ts"], { cwd: fixtureDir })),
			).toEqual(["packages/pkg-a/test/dunder-server-consumer.test.ts"]);
			expect(
				parseSelectedTests(runSelector(["packages/pkg-a/test/fixtures/url-server.ts"], { cwd: fixtureDir })),
			).toEqual(["packages/pkg-a/test/url-server-consumer.test.ts"]);
		});

		it("does not link absolute path.resolve segments, out-of-repo joins, or non-path resolve helpers when node:path is imported", () => {
			expect(
				parseSelectedTests(runSelector(["packages/pkg-a/test/fixtures/abs-only.ts"], { cwd: fixtureDir })),
			).toEqual([]);
			expect(
				parseSelectedTests(runSelector(["packages/pkg-a/test/fixtures/escape-only.ts"], { cwd: fixtureDir })),
			).toEqual([]);
			expect(
				parseSelectedTests(runSelector(["packages/pkg-a/test/fixtures/non-path.ts"], { cwd: fixtureDir })),
			).toEqual([]);
		});

		it("retains consumer when importing a value re-exported by a barrel from changed module", () => {
			const output = runSelector(["packages/pkg-a/src/mod-a.ts"], { cwd: fixtureDir });
			const selected = parseSelectedTests(output);
			expect(selected).toContain("packages/pkg-a/test/consumer-a.test.ts");
			expect(selected).toContain("packages/pkg-a/test/direct-a.test.ts");
			expect(selected).not.toContain("packages/pkg-a/test/unrelated.test.ts");
		});

		it("retains consumer importing from barrel when a side-effectful sibling module changes without purity proof", () => {
			const output = runSelector(["packages/pkg-a/src/mod-b.ts"], { cwd: fixtureDir });
			const selected = parseSelectedTests(output);
			expect(selected).toContain("packages/pkg-a/test/consumer-a.test.ts");
			expect(selected).not.toContain("packages/pkg-a/test/direct-a.test.ts");
			expect(selected).not.toContain("packages/pkg-a/test/unrelated.test.ts");
		});

		it("retains type-only imports by default, but excludes them with --typecheck-planned within the owning changed package", () => {
			const outputDefault = runSelector(["packages/pkg-a/src/types.ts"], { cwd: fixtureDir });
			const selectedDefault = parseSelectedTests(outputDefault);
			expect(selectedDefault).toContain("packages/pkg-a/test/same-pkg-type-consumer.test.ts");

			const outputTypecheck = runSelector(["packages/pkg-a/src/types.ts"], {
				cwd: fixtureDir,
				extraArgs: ["--typecheck-planned"],
			});
			const selectedTypecheck = parseSelectedTests(outputTypecheck);
			expect(selectedTypecheck).not.toContain("packages/pkg-a/test/same-pkg-type-consumer.test.ts");
		});

		it("retains type-only imports from foreign packages even when --typecheck-planned is passed", () => {
			const output = runSelector(["packages/pkg-a/src/types.ts"], {
				cwd: fixtureDir,
				extraArgs: ["--typecheck-planned"],
			});
			const selected = parseSelectedTests(output);
			expect(selected).toContain("packages/pkg-b/test/foreign-type-consumer.test.ts");
			expect(selected).toContain("packages/pkg-b/test/foreign-barrel-type-consumer.test.ts");
			expect(selected).toContain("packages/pkg-b/test/foreign-barrel-binding-consumer.test.ts");
		});
	});
});
