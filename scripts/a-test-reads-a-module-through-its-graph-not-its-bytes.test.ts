/**
 * A test that reads a `.ts` module out of a package's `src` asks a query about it, never a matcher
 * against its bytes.
 *
 * WHAT THIS CLOSES. Twenty-five suites in this repository enforced a one-owner or one-edge invariant
 * by matching the implementation's own formatting: `expect(source).toContain('import { getEnvApiKey }
 * from "./env-api-key";')`, `expect(owner).toMatch(/^export function parse\(/m)`. Both directions
 * fail. The assertion goes red on a reflow, a rename or a formatter release, which is noise a lane
 * fixes by widening the pattern; and it stays green on the defect it exists to catch, because a
 * second module declaring the same name, a longer route to the same import, or a signature quoted in
 * a doc comment all satisfy a byte match. One suite here asserted that phase two imports the `.env`
 * parser under an alias and passed for years while `env.ts` declared a `parseEnvFile` of its own.
 *
 * WHAT REPLACES IT. `@veyyon/utils/module-reach` answers what a module imports and what it reaches;
 * `@veyyon/utils/source-declarations` answers which module declares a name or a value. Both parse,
 * both ignore comments, and both take the whole candidate set rather than one file, so two owners and
 * no owner are single failures. A claim neither can express is a claim about behaviour, and the
 * behaviour is reachable: construct the thing and drive it.
 *
 * SCOPE, stated so the fence is visible. Only `.ts` and `.tsx` under a package's `src` count. A test
 * that reads a `.json`, `.css`, `.html` or `.md` asset and asserts on its text is asserting the bytes
 * that ship, which is behaviour. A test that reads a file its own subject WROTE — an applied patch, a
 * generated bundle, a rendered book page — is reading output, not source. Neither is in scope here.
 *
 * WHAT IT DOES NOT CATCH, and two of these are in the tree today. A census over the source rather than
 * a match against it: `[...SOURCE.matchAll(/"app\.[a-z.]+":\s*\["[a-z+]+"/g)]` asserted empty, which is
 * a claim about a literal table's SHAPE and has no query to replace it, and a `split("\n").filter(...)`
 * that reports which lines are not re-exports. Byte matching through an indirection this does not
 * follow: a helper in another module that returns source text, or a path assembled at run time from
 * values not visible here, such as a loop variable naming the file. Reads through `fs.readFile`,
 * `fs.readFileSync` and `Bun.file`, awaited or not, are all followed. The allowlist below is empty,
 * so the shapes it does see are all converted; it may only shrink.
 */

import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ts } from "ts-morph";
import { typeScriptMemberTopLevels } from "./workspace-layout";

const REPO_ROOT = path.resolve(import.meta.dir, "..");

/** Matchers that read the subject as text rather than asking it a question. */
const TEXT_MATCHERS = new Set([
	"toContain",
	"toMatch",
	"toStartWith",
	"toEndWith",
	"toInclude",
	"toIncludeRepeated",
	"toContainEqual",
]);

/**
 * Sites that still match module bytes, as `<repo-relative file>:<line>`.
 *
 * SHRINK ONLY. Each row is a conversion nobody has done yet, not a licensed exception: convert it to
 * a query from `module-reach.ts` or `source-declarations.ts`, replace it with a behavioural
 * assertion, or delete the assertion, then delete the row. A new row means a test went back to
 * matching formatting, which is what this gate exists to refuse.
 */
const ALLOWED: readonly string[] = [];

interface CandidateTestFile {
	readonly file: string;
	readonly text: string;
}

/** Whether `child` is `parent` or a descendant of `parent`. */
function isInside(parent: string, child: string): boolean {
	const rel = path.relative(parent, child);
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Every test file under `root` that could hold one of these assertions, along with its source text
 * so callers do not read the same file twice.
 *
 * Parsing all 1,400 test files costs more than the whole scripts bucket, so a file reaches the parser
 * only when its text holds a read and the word `src`. A matcher is not part of the filter: the
 * boolean spelling of a scan (`expect(source.includes(...)).toBe(true)`) carries no text matcher at
 * all, and dropping those files is how a filter turns a gate into a decoration.
 *
 * A file git ignores is not part of the repository and is never read: a scratch checkout or a cache
 * of cloned projects under a member is another tree's suites. Prune `node_modules` and ignored
 * directories before descending so large untracked trees never enter the walk.
 */
function candidateTestFiles(
	root: string,
	ignored: (relative: string) => boolean,
	relPrefix: string,
): CandidateTestFile[] {
	const found: CandidateTestFile[] = [];
	const walk = (dir: string, relDir: string): void => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const rel = relDir === "" ? entry.name : `${relDir}/${entry.name}`;
			const checkRel = relPrefix === "" ? rel : `${relPrefix}/${rel}`;
			if (entry.isDirectory()) {
				if (entry.name === "node_modules" || ignored(`${checkRel}/`)) continue;
				walk(path.join(dir, entry.name), rel);
				continue;
			}
			if (!entry.isFile()) continue;
			if (!entry.name.endsWith(".test.ts") && !entry.name.endsWith(".test.tsx")) continue;
			if (ignored(checkRel)) continue;
			const file = path.join(dir, entry.name);
			const text = fs.readFileSync(file, "utf-8");
			if (!/readFileSync|readFile\(|Bun\.file\(/.test(text)) continue;
			if (!text.includes("src")) continue;
			found.push({ file, text });
		}
	};
	walk(root, "");
	return found.sort((a, b) => a.file.localeCompare(b.file));
}

function testFiles(root: string): string[] {
	return candidateTestFiles(root, gitIgnoredUnder(root), "").map(entry => entry.file);
}

/**
 * Whether git ignores a path relative to `root`, decided from one listing of the ignored entries
 * under it. An ignored directory is listed once, so the listing stays short whatever the directory
 * holds. Nothing is ignored when `root` is outside a work tree.
 */
function gitIgnoredUnder(root: string): (relative: string) => boolean {
	const run = spawnSync(
		"git",
		["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory", "--", "."],
		{
			cwd: root,
			encoding: "utf-8",
			maxBuffer: 64 * 1024 * 1024,
		},
	);
	if (run.status !== 0) {
		if (run.stderr.includes("not a git repository")) return () => false;
		throw new Error(`git ls-files failed under ${root} (status ${run.status}): ${run.stderr || run.error}`);
	}
	const entries = run.stdout.split("\0").filter(Boolean);
	const directories = entries.filter(entry => entry.endsWith("/"));
	const files = new Set(entries.filter(entry => !entry.endsWith("/")));
	return relative => {
		const posix = relative.split(path.sep).join("/");
		if (files.has(posix)) return true;
		const withSlash = posix.endsWith("/") ? posix : `${posix}/`;
		return directories.some(directory => withSlash.startsWith(directory));
	};
}

/** The string fragments a path expression is built from, following top-level consts in the same file. */
function pathFragments(
	node: ts.Node,
	seen: Set<string>,
	source: ts.SourceFile,
	topLevelVars: ReadonlyMap<string, ts.VariableDeclaration>,
): string[] {
	if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return [node.text];
	if (ts.isIdentifier(node)) {
		const name = node.text;
		if (seen.has(name)) return [];
		seen.add(name);
		const initializer = topLevelVars.get(name)?.initializer;
		return initializer ? pathFragments(initializer, seen, source, topLevelVars) : [];
	}
	const fragments: string[] = [];
	ts.forEachChild(node, child => {
		fragments.push(...pathFragments(child, seen, source, topLevelVars));
	});
	return fragments;
}

/** Whether `call` reads a `.ts`/`.tsx` module out of a package's `src`, or opens a `Bun.file` handle on one. */
function readsAModule(
	call: ts.Node,
	source: ts.SourceFile,
	topLevelVars: ReadonlyMap<string, ts.VariableDeclaration>,
): boolean {
	if (!ts.isCallExpression(call)) return false;
	const callee = call.expression.getText(source);
	if (!/(^|\.)readFileSync$|(^|\.)readFile$|^Bun\.file$/.test(callee)) return false;
	const target = call.arguments[0];
	if (target === undefined) return false;
	const fragments = pathFragments(target, new Set(), source, topLevelVars);
	const joined = fragments.join("/");
	return /\.tsx?($|["'])/.test(joined) && /(^|\/|\.\.)src(\/|$)/.test(joined);
}

/** Whether the expression handed to `expect` is module source rather than an answer about it. */
function isModuleSource(
	node: ts.Node,
	locals: ReadonlyMap<string, boolean>,
	source: ts.SourceFile,
	topLevelVars: ReadonlyMap<string, ts.VariableDeclaration>,
): boolean {
	if (ts.isCallExpression(node)) {
		const name = node.expression.getText(source).split(".").at(-1) ?? "";
		if (readsAModule(node, source, topLevelVars)) return true;
		// A helper in the same file that reads for its caller: `read("env.ts")`.
		if (locals.get(name) === true) return true;
		// `read(...).toLowerCase()`, `source.split("\n")`: the receiver decides.
		const receiver = ts.isPropertyAccessExpression(node.expression) ? node.expression.expression : undefined;
		return receiver === undefined ? false : isModuleSource(receiver, locals, source, topLevelVars);
	}
	if (ts.isPropertyAccessExpression(node)) return isModuleSource(node.expression, locals, source, topLevelVars);
	if (ts.isIdentifier(node)) return locals.get(node.text) === true;
	if (ts.isParenthesizedExpression(node)) return isModuleSource(node.expression, locals, source, topLevelVars);
	// `await fs.readFile(...)`, `await Bun.file(...).text()`: the awaited value is the source.
	if (ts.isAwaitExpression(node)) return isModuleSource(node.expression, locals, source, topLevelVars);
	return false;
}

/** Whether any `return` inside `fn` hands back module source. */
function functionReturnsModuleSource(
	fn: ts.FunctionDeclaration,
	locals: ReadonlyMap<string, boolean>,
	source: ts.SourceFile,
	topLevelVars: ReadonlyMap<string, ts.VariableDeclaration>,
): boolean {
	let reads = false;
	const scan = (node: ts.Node): void => {
		if (reads) return;
		if (ts.isReturnStatement(node) && node.expression !== undefined) {
			if (isModuleSource(node.expression, locals, source, topLevelVars)) {
				reads = true;
				return;
			}
		}
		ts.forEachChild(node, scan);
	};
	scan(fn);
	return reads;
}

/**
 * String scans that turn module bytes into a value some other matcher then checks.
 *
 * `expect(source.includes("import x")).toBe(true)` is the same assertion as `toContain`, spelled so a
 * matcher list alone would miss it.
 */
const STRING_SCANS = new Set(["includes", "match", "matchAll", "search", "indexOf", "startsWith", "endsWith"]);

/** Whether `node` is `<something>.includes(...)`-shaped, one of the scans that reads text. */
function isStringScan(node: ts.Node): boolean {
	if (!ts.isCallExpression(node)) return false;
	const callee = node.expression;
	return ts.isPropertyAccessExpression(callee) && STRING_SCANS.has(callee.name.text);
}

/** The lines of `source` where a matcher decides a module's bytes. */
function byteMatchLines(source: ts.SourceFile): number[] {
	const topLevelVars = new Map<string, ts.VariableDeclaration>();
	for (const statement of source.statements) {
		if (!ts.isVariableStatement(statement)) continue;
		for (const declaration of statement.declarationList.declarations) {
			const name = declaration.name.getText(source);
			if (!topLevelVars.has(name)) topLevelVars.set(name, declaration);
		}
	}

	const declarations: ts.VariableDeclaration[] = [];
	const functions: ts.FunctionDeclaration[] = [];
	const expectCalls: Array<{ readonly call: ts.CallExpression; readonly hasTextMatcher: boolean }> = [];
	const ancestors: ts.Node[] = [];

	const collect = (node: ts.Node): void => {
		if (ts.isVariableDeclaration(node)) {
			declarations.push(node);
		} else if (ts.isFunctionDeclaration(node)) {
			functions.push(node);
		} else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "expect") {
			let hasTextMatcher = false;
			for (let index = ancestors.length - 1; index >= 0; index -= 1) {
				const ancestor = ancestors[index];
				if (ts.isPropertyAccessExpression(ancestor) && TEXT_MATCHERS.has(ancestor.name.text)) {
					hasTextMatcher = true;
					break;
				}
			}
			expectCalls.push({ call: node, hasTextMatcher });
		}
		ancestors.push(node);
		ts.forEachChild(node, collect);
		ancestors.pop();
	};
	collect(source);

	// Every name in `source` bound to module source, directly or through another such name, at any depth:
	// two passes so a variable may be declared after the helper that reads for it.
	const locals = new Map<string, boolean>();
	for (let round = 0; round < 2; round += 1) {
		for (const declaration of declarations) {
			const initializer = declaration.initializer;
			if (initializer && isModuleSource(initializer, locals, source, topLevelVars)) {
				locals.set(declaration.name.getText(source), true);
			}
		}
		for (const fn of functions) {
			const name = fn.name?.text;
			if (name && functionReturnsModuleSource(fn, locals, source, topLevelVars)) {
				locals.set(name, true);
			}
		}
	}

	const lines: number[] = [];
	for (const { call, hasTextMatcher } of expectCalls) {
		const subject = call.arguments[0];
		if (subject === undefined || !isModuleSource(subject, locals, source, topLevelVars)) continue;
		// Either the matcher reads the text, or the subject already scanned it and any matcher will do.
		if (hasTextMatcher || isStringScan(subject)) {
			lines.push(source.getLineAndCharacterOfPosition(call.getStart(source)).line + 1);
		}
	}
	return lines;
}

/** Every `expect(<module source>).toContain(...)`-shaped site under `roots`, relative to `base`. */
function byteMatchSites(roots: readonly string[], base: string): string[] {
	const sharedIgnored = roots.every(root => isInside(base, root)) ? gitIgnoredUnder(base) : undefined;
	const sites: string[] = [];
	for (const root of roots) {
		const ignored = sharedIgnored ?? gitIgnoredUnder(root);
		const relPrefix = sharedIgnored ? path.relative(base, root).split(path.sep).join("/") : "";
		for (const { file, text } of candidateTestFiles(root, ignored, relPrefix)) {
			const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false);
			for (const line of byteMatchLines(source)) sites.push(`${path.relative(base, file)}:${line}`);
		}
	}
	return [...new Set(sites)].sort();
}

/**
 * Every directory the sweep opens: the top-level directories holding TypeScript workspace members, plus `scripts/`.
 * Naming `packages/` alone left the suites under any other root — `contracts/wire/test` holds
 * eight — free to grep source bytes, and the gate reported the absence as a pass. The root view
 * was in turn blind to literal paths (`natives/bridge/bindings`, `clients/python/veybot/web`), which
 * `typeScriptMemberTopLevels()` now reaches.
 */
function sweptRoots(): string[] {
	return [...typeScriptMemberTopLevels().map(root => path.join(REPO_ROOT, root)), path.join(REPO_ROOT, "scripts")];
}

/** The path roots every control fixture names, so a fixture is one or two lines of its own shape. */
const PRELUDE = [
	'const SRC = path.join(import.meta.dir, "../src");',
	'const DOCS = path.join(import.meta.dir, "../docs");',
];

/** Whether the detector calls `lines` a byte match, decided the same way the sweep decides a file. */
function flagsAByteMatch(lines: readonly string[]): boolean {
	const file = ts.createSourceFile("probe.test.ts", [...PRELUDE, ...lines].join("\n"), ts.ScriptTarget.Latest, false);
	return byteMatchLines(file).length > 0;
}

/** A suite that reads a module's bytes and asserts on them, the shape the gate rejects, at line 3. */
const OFFENDER = [
	'const SRC = path.join(import.meta.dir, "../src");',
	'const source = fs.readFileSync(path.join(SRC, "env.ts"), "utf-8");',
	'expect(source).toContain("export function parseEnvFile");',
].join("\n");

describe("an invariant about a module is read from the module graph", () => {
	/**
	 * The gate. Pinned by exact equality, so a conversion shrinks the list and a regression cannot
	 * hide inside a count.
	 */
	it("matches no module's source bytes outside the recorded remainder", () => {
		expect(byteMatchSites(sweptRoots(), REPO_ROOT)).toEqual([...ALLOWED]);
	});

	// And the roots the sweep opens are every one the workspace declares. A root nobody walked
	// contributes no candidate, so the recorded remainder above stays empty by absence.
	it("opens every root the workspace declares", () => {
		const opened = sweptRoots().map(root => path.relative(REPO_ROOT, root));
		expect(opened).toEqual([...typeScriptMemberTopLevels(), "scripts"]);
		expect(opened).toContain("contracts");

		// And the walk under that root reaches real suites, so the root is opened, not merely listed.
		expect(testFiles(path.join(REPO_ROOT, "contracts")).length).toBeGreaterThan(0);
	});

	/**
	 * Anti-vacuity, and it is the arm the gate needs most. The list above is empty, so a sweep that
	 * reached no file, a prefilter that dropped everything, or a path that stopped resolving all read
	 * as a pass. This plants one offender and one innocent file in a tree of its own and sweeps THAT,
	 * through the same function, so the whole path — the walk, the filter, the parse, the reported
	 * `file:line` — is exercised against a known answer.
	 */
	it("reports a planted byte match, and only it", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "byte-match-sweep-"));
		try {
			fs.writeFileSync(path.join(root, "offender.test.ts"), OFFENDER);
			fs.writeFileSync(
				path.join(root, "innocent.test.ts"),
				[
					'const SRC = path.join(import.meta.dir, "../src");',
					'const source = fs.readFileSync(path.join(SRC, "env.ts"), "utf-8");',
					'expect(moduleSpecifiersIn(source)).toContain("./dirs");',
				].join("\n"),
			);

			expect(byteMatchSites([root], root)).toEqual(["offender.test.ts:3"]);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	// A gitignored scratch tree under a member holds suites that are not the repository's. The same
	// offender planted there is skipped, and the tracked one beside it is still reported.
	it("skips a planted byte match in a file git ignores", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "byte-match-ignored-"));
		try {
			expect(spawnSync("git", ["init", "-q"], { cwd: root }).status).toBe(0);
			fs.writeFileSync(path.join(root, ".gitignore"), ".scratch/\n");
			fs.mkdirSync(path.join(root, ".scratch"));
			fs.writeFileSync(path.join(root, ".scratch", "offender.test.ts"), OFFENDER);
			fs.writeFileSync(path.join(root, "offender.test.ts"), OFFENDER);

			expect(byteMatchSites([root], root)).toEqual(["offender.test.ts:3"]);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	/**
	 * The control. A gate over a dataflow rule is worth what its detector is worth, so the detector
	 * decides source it is handed rather than the tree, one fixture per shape it has to tell apart.
	 * `PRELUDE` supplies the two path roots every fixture names.
	 */
	it.each([
		[
			"a read stored in a const",
			['const source = fs.readFileSync(path.join(SRC, "env.ts"), "utf-8");', 'expect(source).toContain("x");'],
			true,
		],
		[
			"a read inlined in the expect",
			['expect(fs.readFileSync(path.join(SRC, "env.ts"), "utf-8")).toContain("x");'],
			true,
		],
		[
			"a read through a helper",
			[
				"function read() {",
				"\treturn fs.readFileSync(SRC + '/env.ts', 'utf-8');",
				"}",
				'expect(read()).toContain("x");',
			],
			true,
		],
		[
			"a read a chain lowercased first",
			[
				'const source = fs.readFileSync(path.join(SRC, "env.ts"), "utf-8");',
				'expect(source.toLowerCase()).toContain("x");',
			],
			true,
		],
		[
			"a scan spelled as a boolean",
			[
				'const source = fs.readFileSync(path.join(SRC, "env.ts"), "utf-8");',
				'expect(source.includes("import { x }")).toBe(true);',
			],
			true,
		],
		[
			"a scan spelled as a regex match",
			[
				'const source = fs.readFileSync(path.join(SRC, "env.ts"), "utf-8");',
				"expect(source.match(/export function/)).not.toBeNull();",
			],
			true,
		],
		[
			"a read stored inside a test body",
			[
				'it("reads", async () => {',
				'\tconst source = await fs.readFile(path.join(SRC, "env.ts"), "utf-8");',
				'\texpect(source).not.toContain("x");',
				"});",
			],
			true,
		],
		[
			"an awaited async read",
			['const source = await fs.readFile(path.join(SRC, "env.ts"), "utf-8");', 'expect(source).toContain("x");'],
			true,
		],
		[
			"a Bun.file read",
			['const source = await Bun.file(path.join(SRC, "env.ts")).text();', 'expect(source).toContain("x");'],
			true,
		],
		[
			"a Bun.file read through an async helper",
			[
				"async function read() {",
				"\treturn await Bun.file(new URL('../src/env.ts', import.meta.url)).text();",
				"}",
				'expect(await read()).toContain("x");',
			],
			true,
		],
		[
			"a Bun.file read of a css asset",
			['const source = await Bun.file(path.join(SRC, "tokens.css")).text();', 'expect(source).toContain("x");'],
			false,
		],
		[
			"a css asset",
			['const source = fs.readFileSync(path.join(SRC, "tokens.css"), "utf-8");', 'expect(source).toContain("x");'],
			false,
		],
		[
			"a file outside src",
			['const source = fs.readFileSync(path.join(DOCS, "guide.ts"), "utf-8");', 'expect(source).toContain("x");'],
			false,
		],
		[
			"a query's answer",
			[
				'const source = fs.readFileSync(path.join(SRC, "env.ts"), "utf-8");',
				'expect(moduleSpecifiersIn(source)).toContain("./dirs");',
			],
			false,
		],
		[
			"a read asserted by identity rather than by text",
			[
				'const source = fs.readFileSync(path.join(SRC, "env.ts"), "utf-8");',
				"expect(source.length).toBeGreaterThan(0);",
			],
			false,
		],
	])("tells %s from the rest", (_why, lines, expected) => {
		expect(flagsAByteMatch(lines)).toBe(expected);
	});
});
