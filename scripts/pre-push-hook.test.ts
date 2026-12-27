/**
 * Contract tests for `.githooks/pre-push`.
 *
 * The hook is the last thing standing between a tree that does not typecheck
 * and a red `main`. It has to refuse a broken tree, allow a good one, stay out
 * of the way for a branch deletion, and above all fail closed when it cannot
 * run at all: a hook that silently exits 0 when its tool is missing is worse
 * than no hook, because everyone believes they are covered.
 *
 * Each test drives the real script through bash with a stubbed PATH, so what is
 * asserted is the shipped file's behaviour rather than a reimplementation of it.
 */
import { describe, expect, it } from "bun:test";
import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import { isEnoent, pathExistsOrThrow, TempDir } from "@veyyon/utils";

const execFileAsync = promisify(execFile);

async function readOptionalTrimmed(filePath: string): Promise<string> {
	try {
		return (await fs.readFile(filePath, "utf8")).trim();
	} catch (err) {
		if (isEnoent(err)) return "";
		throw err;
	}
}

const HOOK = path.join(import.meta.dir, "..", ".githooks", "pre-push");
const ZERO = "0".repeat(40);
const DOCS_WORKFLOW = path.join(import.meta.dir, "..", ".github", "workflows", "docs.yml");
/** Replaced with the temp repo's real HEAD, which the hook must be able to check out. */
const SHA = "__SHA__";

interface HookRun {
	exitCode: number;
	stderr: string;
	stdout: string;
	/** Whether the stub recorded a `bun run check:ts` invocation. */
	ranCheck: boolean;
	/** True when the check ran somewhere other than the repo's own directory. */
	checkedInWorktree: boolean;
	/**
	 * Where `node_modules/@veyyon/pkg` actually resolved during the check. The
	 * whole point of the worktree is that this lands inside it, not in the repo.
	 */
	workspaceLinkTarget: string;
	/** Worktrees still registered after the hook exited; must always be empty. */
	leftoverWorktrees: string[];
	/** The temp repo the hook ran in, so a test can assert a path is NOT inside it. */
	repoRoot: string;
	/** Value of MSYS observed by a stub `ln` (when recorded to binDir/ln-msys.log). */
	lnMsysEnv: string;
	/** Recorded `git worktree remove` invocations when a test wraps `git`. */
	gitWorktreeRemoveLog: string;
	/** Recorded `cmd` junction invocations when a test wraps `cmd`. */
	cmdMklinkLog: string;
	/** Recorded `powershell.exe` junction invocations when a test wraps `powershell.exe`. */
	psJunctionLog: string;
	/** Where `node_modules/.bin` resolved during the check, when `withSharedBin` is set. */
	binLinkTarget: string;
	/** Where `node_modules/dep` resolved during the check, when `withDepPackage` is set. */
	depLinkTarget: string;
	/** Contents of `node_modules/dep/index.ts` read during the check, when `withDepPackage` is set. */
	depContent: string;
	/** Where `node_modules/..double-dot` resolved during the check, when `withDoubleDotEntry` is set. */
	doubleDotLinkTarget: string;
	/** Contents of main checkout `node_modules/..double-dot/sentinel.txt` right after the hook exits, or null if absent. */
	doubleDotSentinelContent: string | null;
	/** Whether a `PWNED` entry was created in the repo root or parent temp directory. */
	pwnedExists: boolean;
	/** Raw target of main checkout `node_modules/@veyyon/pkg` before and after running the hook. */
	mainWorkspaceLinkBefore: string;
	mainWorkspaceLinkAfter: string;
	/** Whether `node_modules/@veyyon/wip` existed inside the throwaway checkout. */
	wipLinkExists: boolean;
	/** Contents of `packages/pkg/index.ts` in the temp repo right after the hook exits, or null if absent. */
	pkgIndexContent: string | null;
	/** Contents of external worktree sentinel file right after the hook exits, or null if unused/absent. */
	externalSentinelContent: string | null;
	/** Where `node_modules/argot` resolved during the check, when `unscopedWorkspaceMode` is set. */
	unscopedLinkTarget: string;
	/** Contents of `node_modules/argot/index.ts` read during the check, when `unscopedWorkspaceMode` is set. */
	unscopedContent: string;
	/** Whether `node_modules/unscoped-wip` existed inside the throwaway checkout. */
	unscopedWipExists: boolean;
	/** Where `node_modules/chalk` resolved during the check, when `withBunIsolatedStoreDep` is set. */
	isolatedStoreDepTarget: string;
	/** Where `node_modules/@acme/extpkg` resolved during the check, when `withCustomScopedWorkspace` is set. */
	customScopedLinkTarget: string;
	/** Where `node_modules/@acme/thirdparty` resolved during the check, when `withCustomScopedWorkspace` is set. */
	customScopedThirdPartyTarget: string;
	/** Raw target of main checkout `node_modules/argot` before and after running the hook. */
	mainUnscopedLinkBefore: string;
	mainUnscopedLinkAfter: string;
	/** Contents of external unscoped worktree sentinel file after the hook exits, or null if unused/absent. */
	externalUnscopedSentinelContent: string | null;
}

/**
 * Run the hook with a fake `bun` on PATH that exits with `bunExit`, feeding
 * `stdin` the ref lines git would supply.
 *
 * The temp repo gets one real commit, because the hook checks out each pushed
 * sha into a throwaway worktree rather than reading the working tree. Callers
 * that need a pushable sha use the `sha` handed to the stdin builder.
 */
async function runHook(options: {
	stdin: string;
	bunExit?: number;
	withBun?: boolean;
	env?: Record<string, string>;
	/** Leave uncommitted and untracked files behind before the hook runs. */
	dirty?: boolean;
	/**
	 * Commit a handbook book artifact into the repository to test tracked output refusal,
	 * commit handbook source changes to test mdbook build requirements,
	 * or create a merge commit introducing handbook source changes.
	 */
	handbook?: "tracked-book" | "source-change" | "merge-source-change";
	/**
	 * Stub mdbook behavior on PATH:
	 * - undefined / "missing": no mdbook binary on PATH
	 * - "success": mdbook stub that builds the book mdbook's own shape — a root
	 *   page and a page one directory down, whose stylesheets sit in `book/css/`
	 *   and are loaded through `../css/` — with every referenced asset present
	 * - "missing-assets": mdbook stub whose root page references a content-hashed
	 *   asset that was never written
	 * - "nested-assets-missing": mdbook stub whose nested page references one
	 * - "failing": mdbook stub that exits with error code 1
	 */
	mdbook?: "missing" | "success" | "missing-assets" | "nested-assets-missing" | "failing";
	/** Extra stub executables written into `binDir` (takes precedence over `systemBin`). */
	extraBins?: Record<string, string>;
	/** How `node_modules/@veyyon/pkg` is set up in the main temp repository. */
	workspaceLinkMode?:
		| "relative"
		| "external-absolute"
		| "external-relative"
		| "plain-dir"
		| "committed-escaping-symlink";
	/** Place the git repository at `<tempRoot>/<repoParentSubdir>/repo` to test special characters in parent paths. */
	repoParentSubdir?: string;
	/** Create a decoy sibling repository at `<tempRoot>/<siblingDecoySubdir>/repo` (e.g. `ab` next to `a^b`). */
	siblingDecoySubdir?: string;
	/** Add a third-party `node_modules/dep/index.ts` directory to observe third-party junction isolation. */
	withDepPackage?: boolean;
	/** Add a `node_modules/..double-dot` directory to exercise the `..?*` dotfile glob on link and teardown. */
	withDoubleDotEntry?: boolean;
	/** Add a shared `node_modules/.bin/tsgo` entry to assert third-party bins stay separate from `@veyyon/*`. */
	withSharedBin?: boolean;
	/** Add an uncommitted `packages/wip` directory and `@veyyon/wip` link absent from HEAD. */
	withUncommittedWipPackage?: boolean;
	/** How an unscoped declared workspace package (`plugins/argot`, name `"argot"`) is linked in `node_modules/argot`. */
	unscopedWorkspaceMode?:
		| "relative"
		| "external-absolute"
		| "external-relative"
		| "plain-dir"
		| "committed-escaping-symlink";
	/** Add an uncommitted unscoped workspace package (`plugins/unscoped-wip`) absent from HEAD. */
	withUncommittedUnscopedWip?: boolean;
	/** Add a Bun isolated-store third-party link `node_modules/chalk -> .bun/chalk@5/node_modules/chalk`. */
	withBunIsolatedStoreDep?: boolean;
	/** Add a declared non-@veyyon scoped workspace (`scopes/extpkg`, name `"@acme/extpkg"`) beside a third-party `@acme/thirdparty`. */
	withCustomScopedWorkspace?: boolean;
}): Promise<HookRun> {
	using dir = TempDir.createSync("veyyon-hooktest-");
	using externalDir = TempDir.createSync("veyyon-hooktest-ext-");
	// TempDir.path() is relative to the process cwd. The hook runs as a child
	// with its own cwd and reads PATH, and a relative PATH entry resolves against
	// that child's cwd, so the stub would be invisible and every case would take
	// the "bun is not on PATH" branch instead of the one under test.
	const tempBase = path.resolve(dir.path());
	const root = options.repoParentSubdir ? path.join(tempBase, options.repoParentSubdir, "repo") : tempBase;
	await fs.mkdir(root, { recursive: true });
	const externalRoot = path.resolve(externalDir.path());
	if (options.siblingDecoySubdir) {
		const siblingRepo = path.join(tempBase, options.siblingDecoySubdir, "repo");
		await fs.mkdir(path.join(siblingRepo, "packages", "pkg"), { recursive: true });
		await fs.writeFile(path.join(siblingRepo, "packages", "pkg", "index.ts"), "export const wrongSibling = true;\n");
		await fs.mkdir(path.join(siblingRepo, "node_modules", "dep"), { recursive: true });
		await fs.writeFile(
			path.join(siblingRepo, "node_modules", "dep", "index.ts"),
			"export const wrongSibling = true;\n",
		);
	}
	const binDir = path.join(tempBase, "bin");
	await fs.mkdir(binDir, { recursive: true });
	const systemBin = path.join(tempBase, "system-bin");
	await fs.mkdir(systemBin, { recursive: true });
	const UTILS = [
		"git",
		"bash",
		"sh",
		"rm",
		"rmdir",
		"mkdir",
		"ln",
		"readlink",
		"grep",
		"tr",
		"sort",
		"sed",
		"cat",
		"dirname",
		"mktemp",
		"chmod",
		"basename",
		"env",
		"which",
		"head",
		"tail",
		"wc",
	];
	for (const util of UTILS) {
		for (const candidate of [`/usr/bin/${util}`, `/bin/${util}`]) {
			try {
				await fs.access(candidate);
				await fs.symlink(candidate, path.join(systemBin, util));
				break;
			} catch {}
		}
	}
	const marker = path.join(tempBase, "check-ran");
	const linkMarker = path.join(tempBase, "workspace-link");
	const binLinkMarker = path.join(tempBase, "bin-link");
	const depLinkMarker = path.join(tempBase, "dep-link");
	const depContentMarker = path.join(tempBase, "dep-content");
	const doubleDotLinkMarker = path.join(tempBase, "double-dot-link");
	const wipLinkMarker = path.join(tempBase, "wip-link-exists");
	const unscopedLinkMarker = path.join(tempBase, "unscoped-link");
	const unscopedContentMarker = path.join(tempBase, "unscoped-content");
	const unscopedWipMarker = path.join(tempBase, "unscoped-wip-exists");
	const isolatedStoreDepMarker = path.join(tempBase, "isolated-store-dep-link");
	const customScopedLinkMarker = path.join(tempBase, "custom-scoped-link");
	const customScopedThirdPartyMarker = path.join(tempBase, "custom-scoped-thirdparty-link");
	if (options.withBun !== false) {
		await fs.writeFile(
			path.join(binDir, "bun"),
			`#!/usr/bin/env bash\nif [ "$1" = "run" ] && [ "$2" = "check:ts" ]; then\n  pwd > ${JSON.stringify(marker)}\n  readlink -f node_modules/@veyyon/pkg > ${JSON.stringify(linkMarker)} 2>/dev/null || true\n  readlink -f node_modules/.bin > ${JSON.stringify(binLinkMarker)} 2>/dev/null || true\n  readlink -f node_modules/dep > ${JSON.stringify(depLinkMarker)} 2>/dev/null || true\n  cat node_modules/dep/index.ts > ${JSON.stringify(depContentMarker)} 2>/dev/null || true\n  readlink -f node_modules/..double-dot > ${JSON.stringify(doubleDotLinkMarker)} 2>/dev/null || true\n  readlink -f node_modules/argot > ${JSON.stringify(unscopedLinkMarker)} 2>/dev/null || true\n  cat node_modules/argot/index.ts > ${JSON.stringify(unscopedContentMarker)} 2>/dev/null || true\n  readlink -f node_modules/chalk > ${JSON.stringify(isolatedStoreDepMarker)} 2>/dev/null || true\n  readlink -f node_modules/@acme/extpkg > ${JSON.stringify(customScopedLinkMarker)} 2>/dev/null || true\n  readlink -f node_modules/@acme/thirdparty > ${JSON.stringify(customScopedThirdPartyMarker)} 2>/dev/null || true\n  if [ -L node_modules/@veyyon/wip ] || [ -e node_modules/@veyyon/wip ]; then\n    printf 'yes\\n' > ${JSON.stringify(wipLinkMarker)}\n  fi\n  if [ -L node_modules/unscoped-wip ] || [ -e node_modules/unscoped-wip ]; then\n    printf 'yes\\n' > ${JSON.stringify(unscopedWipMarker)}\n  fi\nfi\nexit ${options.bunExit ?? 0}\n`,
		);
		await fs.chmod(path.join(binDir, "bun"), 0o755);
	}
	if (options.extraBins) {
		for (const [name, content] of Object.entries(options.extraBins)) {
			const binPath = path.join(binDir, name);
			await Bun.write(binPath, content);
			await Bun.$`chmod +x ${binPath}`.quiet();
		}
	}
	// mdbook's own layout: the root page loads a stylesheet out of `book/css/`,
	// a page one directory down loads the same file through `../css/`, and the
	// search index sits at the book root under a content-hashed name. A stub
	// that emits only a root page cannot tell a check that resolves a reference
	// against the page from one that resolves it against the book root.
	const rootPage =
		'<html><head><script src="searchindex-12345678.js"></script><link rel="stylesheet" href="css/chrome-abcdef01.css"></head><body>built</body></html>';
	const nestedPage =
		'<html><head><script src="../searchindex-12345678.js"></script><link rel="stylesheet" href="../css/chrome-abcdef01.css"></head><body>built</body></html>';
	const nestedAbsent = nestedPage.replace("chrome-abcdef01", "general-0badc0de");
	const mdbookStub = (body: string) =>
		`#!/usr/bin/env bash\nif [ "$1" = "build" ]; then\n  book="$2/book"\n  mkdir -p "$book/css" "$book/desktop"\n${body}  exit 0\nfi\nexit 0\n`;
	const writes = {
		root: `  echo '${rootPage}' > "$book/index.html"\n`,
		nested: `  echo '${nestedPage}' > "$book/desktop/surfaces.html"\n`,
		absent: `  echo '${nestedAbsent}' > "$book/desktop/surfaces.html"\n`,
		search: `  echo '/* search */' > "$book/searchindex-12345678.js"\n`,
		chrome: `  echo '/* chrome */' > "$book/css/chrome-abcdef01.css"\n`,
	};
	const stubs: Record<string, string> = {
		// Every reference resolves, from both depths.
		success: writes.root + writes.nested + writes.search + writes.chrome,
		// The root page's search index was never written.
		"missing-assets": writes.root + writes.chrome,
		// The nested page loads a stylesheet that was never written, through
		// the `../css/` prefix a check resolving against the book root reads as
		// a path outside the book.
		"nested-assets-missing": writes.root + writes.absent + writes.search + writes.chrome,
	};
	const stub = options.mdbook === undefined ? undefined : stubs[options.mdbook];
	if (stub !== undefined) {
		await Bun.write(path.join(binDir, "mdbook"), mdbookStub(stub));
		await Bun.$`chmod +x ${path.join(binDir, "mdbook")}`.quiet();
	} else if (options.mdbook === "failing") {
		await Bun.write(
			path.join(binDir, "mdbook"),
			`#!/usr/bin/env bash\necho "mdbook: failed to parse book.toml" >&2\nexit 1\n`,
		);
		await Bun.$`chmod +x ${path.join(binDir, "mdbook")}`.quiet();
	}
	// A real repo with a real commit: the hook checks out the pushed sha, so
	// there has to be something to check out.
	await Bun.$`git init -q -b main ${root}`.quiet();
	await Bun.write(path.join(root, "seed.txt"), "seed\n");
	await Bun.$`git -C ${root} config user.email t@t`.quiet();
	await Bun.$`git -C ${root} config user.name t`.quiet();
	await Bun.$`git -C ${root} add seed.txt`.quiet();
	await Bun.$`git -C ${root} commit -qm seed`.quiet();
	// A workspace layout: a package plus the RELATIVE link bun installs for it.
	// The relative link is the whole hazard, so it is reproduced exactly rather
	// than approximated with an absolute one.
	await fs.mkdir(path.join(root, "node_modules", "@veyyon"), { recursive: true });
	const workspaceLinkPath = path.join(root, "node_modules", "@veyyon", "pkg");
	const externalPkgDir = path.join(externalRoot, "packages", "pkg");
	const externalSentinelPath = path.join(externalPkgDir, "index.ts");
	const linkMode = options.workspaceLinkMode ?? "relative";
	if (linkMode === "committed-escaping-symlink") {
		await fs.mkdir(externalPkgDir, { recursive: true });
		await fs.writeFile(externalSentinelPath, "export const external = 2;\n");
		await fs.mkdir(path.join(root, "packages"), { recursive: true });
		await fs.symlink(externalPkgDir, path.join(root, "packages", "pkg"));
		await fs.symlink("../../packages/pkg", workspaceLinkPath);
	} else {
		await fs.mkdir(path.join(root, "packages", "pkg"), { recursive: true });
		await fs.writeFile(path.join(root, "packages", "pkg", "index.ts"), "export const committed = 1;\n");
		if (linkMode === "relative") {
			await fs.symlink("../../packages/pkg", workspaceLinkPath);
		} else if (linkMode === "external-absolute") {
			await fs.mkdir(externalPkgDir, { recursive: true });
			await fs.writeFile(externalSentinelPath, "export const external = 2;\n");
			await fs.symlink(externalPkgDir, workspaceLinkPath);
		} else if (linkMode === "external-relative") {
			await fs.mkdir(externalPkgDir, { recursive: true });
			await fs.writeFile(externalSentinelPath, "export const external = 2;\n");
			const relEscape = path.relative(path.join(root, "node_modules", "@veyyon"), externalPkgDir);
			await fs.symlink(relEscape, workspaceLinkPath);
		} else {
			await fs.mkdir(workspaceLinkPath, { recursive: true });
			await fs.writeFile(path.join(workspaceLinkPath, "index.ts"), "export const deepCopied = 3;\n");
		}
	}
	if (options.withSharedBin) {
		await fs.mkdir(path.join(root, "node_modules", ".bin"), { recursive: true });
		await fs.writeFile(path.join(root, "node_modules", ".bin", "tsgo"), "#!/usr/bin/env bash\nexit 0\n");
	}
	if (options.withDepPackage) {
		await fs.mkdir(path.join(root, "node_modules", "dep"), { recursive: true });
		await fs.writeFile(path.join(root, "node_modules", "dep", "index.ts"), "export const realDep = 1;\n");
	}
	const doubleDotSentinelPath = path.join(root, "node_modules", "..double-dot", "sentinel.txt");
	if (options.withDoubleDotEntry) {
		await fs.mkdir(path.join(root, "node_modules", "..double-dot"), { recursive: true });
		await fs.writeFile(doubleDotSentinelPath, "double-dot-intact\n");
	}
	const unscopedLinkPath = path.join(root, "node_modules", "argot");
	const externalArgotDir = path.join(externalRoot, "plugins", "argot");
	const externalArgotSentinelPath = path.join(externalArgotDir, "index.ts");
	const gitAddPaths: string[] = [];
	if (options.unscopedWorkspaceMode || options.withCustomScopedWorkspace) {
		const workspacePatterns = ["packages/*"];
		if (options.unscopedWorkspaceMode) workspacePatterns.push("plugins/*");
		if (options.withCustomScopedWorkspace) workspacePatterns.push("scopes/*");
		await fs.writeFile(
			path.join(root, "package.json"),
			`${JSON.stringify({ name: "root", workspaces: { packages: workspacePatterns } }, null, 2)}\n`,
		);
		gitAddPaths.push("package.json");
	}
	if (options.unscopedWorkspaceMode) {
		const mode = options.unscopedWorkspaceMode;
		if (mode === "committed-escaping-symlink") {
			await fs.mkdir(externalArgotDir, { recursive: true });
			await fs.writeFile(path.join(externalArgotDir, "package.json"), '{\n  "name": "argot"\n}\n');
			await fs.writeFile(externalArgotSentinelPath, "export const externalArgot = 2;\n");
			await fs.mkdir(path.join(root, "plugins"), { recursive: true });
			await fs.symlink(externalArgotDir, path.join(root, "plugins", "argot"));
			await fs.symlink("../plugins/argot", unscopedLinkPath);
			gitAddPaths.push("plugins/argot");
		} else {
			await fs.mkdir(path.join(root, "plugins", "argot"), { recursive: true });
			await fs.writeFile(path.join(root, "plugins", "argot", "package.json"), '{\n  "name": "argot"\n}\n');
			await fs.writeFile(path.join(root, "plugins", "argot", "index.ts"), "export const argotCommitted = 1;\n");
			gitAddPaths.push("plugins/argot/package.json", "plugins/argot/index.ts");
			if (mode === "relative") {
				await fs.symlink("../plugins/argot", unscopedLinkPath);
			} else if (mode === "external-absolute") {
				await fs.mkdir(externalArgotDir, { recursive: true });
				await fs.writeFile(externalArgotSentinelPath, "export const externalArgot = 2;\n");
				await fs.symlink(externalArgotDir, unscopedLinkPath);
			} else if (mode === "external-relative") {
				await fs.mkdir(externalArgotDir, { recursive: true });
				await fs.writeFile(externalArgotSentinelPath, "export const externalArgot = 2;\n");
				const relEscape = path.relative(path.join(root, "node_modules"), externalArgotDir);
				await fs.symlink(relEscape, unscopedLinkPath);
			} else {
				await fs.mkdir(unscopedLinkPath, { recursive: true });
				await fs.writeFile(path.join(unscopedLinkPath, "index.ts"), "export const deepCopiedArgot = 3;\n");
			}
		}
	}
	if (options.withBunIsolatedStoreDep) {
		const storePkgDir = path.join(root, "node_modules", ".bun", "chalk@5", "node_modules", "chalk");
		await fs.mkdir(storePkgDir, { recursive: true });
		await fs.writeFile(path.join(storePkgDir, "index.js"), "export const chalk = true;\n");
		await fs.symlink(".bun/chalk@5/node_modules/chalk", path.join(root, "node_modules", "chalk"));
	}
	if (options.withCustomScopedWorkspace) {
		await fs.mkdir(path.join(root, "scopes", "extpkg"), { recursive: true });
		await fs.writeFile(path.join(root, "scopes", "extpkg", "package.json"), '{\n  "name": "@acme/extpkg"\n}\n');
		await fs.writeFile(path.join(root, "scopes", "extpkg", "index.ts"), "export const extpkg = 1;\n");
		await fs.mkdir(path.join(root, "node_modules", "@acme", "thirdparty"), { recursive: true });
		await fs.writeFile(
			path.join(root, "node_modules", "@acme", "thirdparty", "index.js"),
			"export const thirdparty = 1;\n",
		);
		await fs.symlink("../../scopes/extpkg", path.join(root, "node_modules", "@acme", "extpkg"));
		gitAddPaths.push("scopes/extpkg/package.json", "scopes/extpkg/index.ts");
	}
	if (linkMode === "committed-escaping-symlink") {
		await execFileAsync("git", ["-C", root, "add", "packages/pkg", ...gitAddPaths]);
	} else {
		await execFileAsync("git", ["-C", root, "add", "packages/pkg/index.ts", ...gitAddPaths]);
	}
	await execFileAsync("git", ["-C", root, "commit", "-qm", "workspace"]);
	if (options.withUncommittedWipPackage) {
		await fs.mkdir(path.join(root, "packages", "wip"), { recursive: true });
		await fs.writeFile(path.join(root, "packages", "wip", "index.ts"), "export const uncommitted = 4;\n");
		await fs.symlink("../../packages/wip", path.join(root, "node_modules", "@veyyon", "wip"));
	}
	if (options.withUncommittedUnscopedWip) {
		await fs.mkdir(path.join(root, "plugins", "unscoped-wip"), { recursive: true });
		await fs.writeFile(
			path.join(root, "plugins", "unscoped-wip", "package.json"),
			'{\n  "name": "unscoped-wip"\n}\n',
		);
		await fs.writeFile(path.join(root, "plugins", "unscoped-wip", "index.ts"), "export const wip = 5;\n");
		await fs.symlink("../plugins/unscoped-wip", path.join(root, "node_modules", "unscoped-wip"));
	}
	const mainWorkspaceLinkBefore = await fs.readlink(workspaceLinkPath).catch(() => "");
	const mainUnscopedLinkBefore = await fs.readlink(unscopedLinkPath).catch(() => "");
	if (options.handbook === "tracked-book") {
		const book = path.join(root, "docs", "handbook", "book");
		await Bun.write(path.join(book, "index.html"), "<html><body>generated book</body></html>\n");
		await Bun.$`git -C ${root} add docs/handbook/book`.quiet();
		await Bun.$`git -C ${root} commit -qm handbook`.quiet();
	} else if (options.handbook === "source-change") {
		const src = path.join(root, "docs", "handbook", "src");
		await fs.mkdir(src, { recursive: true });
		await Bun.write(path.join(src, "chapter.md"), "# Chapter\n");
		await Bun.$`git -C ${root} add docs/handbook/src/chapter.md`.quiet();
		await Bun.$`git -C ${root} commit -qm "docs: chapter"`.quiet();
	} else if (options.handbook === "merge-source-change") {
		await Bun.$`git -C ${root} checkout -q -b docs-branch`.quiet();
		const src = path.join(root, "docs", "handbook", "src");
		await fs.mkdir(src, { recursive: true });
		await Bun.write(path.join(src, "merged-chapter.md"), "# Merged Chapter\n");
		await Bun.$`git -C ${root} add docs/handbook/src/merged-chapter.md`.quiet();
		await Bun.$`git -C ${root} commit -qm "docs: add merged chapter"`.quiet();
		await Bun.$`git -C ${root} checkout -q main`.quiet();
		await Bun.write(path.join(root, "seed.txt"), "main branch advance\n");
		await Bun.$`git -C ${root} add seed.txt`.quiet();
		await Bun.$`git -C ${root} commit -qm "main advance"`.quiet();
		await Bun.$`git -C ${root} merge --no-ff -qm "Merge docs-branch into main" docs-branch`.quiet();
	}
	const head = (await Bun.$`git -C ${root} rev-parse HEAD`.text()).trim();
	if (options.dirty) {
		await fs.writeFile(path.join(root, "seed.txt"), "locally edited, never committed\n");
		await fs.writeFile(path.join(root, "untracked.ts"), "export const brokenWorkInProgress = 1;\n");
		if (options.unscopedWorkspaceMode === "relative") {
			await fs.writeFile(path.join(root, "plugins", "argot", "index.ts"), "export const argotDirty = 999;\n");
		}
	}

	const proc = Bun.spawn(["/usr/bin/bash", HOOK], {
		cwd: root,
		stdin: new TextEncoder().encode(options.stdin.replaceAll("__SHA__", head)),
		stdout: "pipe",
		stderr: "pipe",
		env: {
			...process.env,
			// `withBun: false` drops the stub and leaves a PATH that still has git
			// and coreutils but no bun (bun installs to ~/.bun/bin), which is how
			// the missing-tool branch is reached without breaking the shell itself.
			PATH: options.withBun === false ? systemBin : `${binDir}:${systemBin}`,
			...options.env,
		},
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	const ranCheck = await Bun.file(marker).exists();
	const checkedIn = ranCheck ? (await Bun.file(marker).text()).trim() : "";
	const workspaceLinkTarget = (await Bun.file(linkMarker).exists()) ? (await Bun.file(linkMarker).text()).trim() : "";
	const binLinkTarget = await readOptionalTrimmed(binLinkMarker);
	const depLinkTarget = await readOptionalTrimmed(depLinkMarker);
	const depContent = await readOptionalTrimmed(depContentMarker);
	const doubleDotLinkTarget = await readOptionalTrimmed(doubleDotLinkMarker);
	const wipLinkExists = await pathExistsOrThrow(wipLinkMarker);
	const unscopedLinkTarget = await readOptionalTrimmed(unscopedLinkMarker);
	const unscopedContent = await readOptionalTrimmed(unscopedContentMarker);
	const unscopedWipExists = await pathExistsOrThrow(unscopedWipMarker);
	const isolatedStoreDepTarget = await readOptionalTrimmed(isolatedStoreDepMarker);
	const customScopedLinkTarget = await readOptionalTrimmed(customScopedLinkMarker);
	const customScopedThirdPartyTarget = await readOptionalTrimmed(customScopedThirdPartyMarker);
	const lnMsysLog = path.join(binDir, "ln-msys.log");
	const lnMsysEnv = (await Bun.file(lnMsysLog).exists()) ? (await Bun.file(lnMsysLog).text()).trim() : "";
	const removeLog = path.join(binDir, "git-worktree-remove.log");
	const gitWorktreeRemoveLog = (await Bun.file(removeLog).exists()) ? (await Bun.file(removeLog).text()).trim() : "";
	const mklinkLog = path.join(binDir, "cmd-mklink.log");
	const cmdMklinkLog = await readOptionalTrimmed(mklinkLog);
	const psJunctionLogPath = path.join(binDir, "ps-junction.log");
	const psJunctionLog = await readOptionalTrimmed(psJunctionLogPath);
	const pwnedExists =
		(await pathExistsOrThrow(path.join(root, "PWNED"))) || (await pathExistsOrThrow(path.join(tempBase, "PWNED")));
	const mainWorkspaceLinkAfter = await fs.readlink(workspaceLinkPath).catch(() => "");
	const mainUnscopedLinkAfter = await fs.readlink(unscopedLinkPath).catch(() => "");
	const worktrees = (await Bun.$`git -C ${root} worktree list`.text())
		.split("\n")
		.filter(Boolean)
		.map(line => line.split(" ")[0] ?? "")
		.filter(p => p !== root && p !== "");
	// Read before `using dir` disposes `root` on return.
	const pkgIndexContent = await fs.readFile(path.join(root, "packages", "pkg", "index.ts"), "utf8").catch(() => null);
	const externalSentinelContent = await fs.readFile(externalSentinelPath, "utf8").catch(() => null);
	const externalUnscopedSentinelContent = await fs.readFile(externalArgotSentinelPath, "utf8").catch(() => null);
	const doubleDotSentinelContent = await fs.readFile(doubleDotSentinelPath, "utf8").catch(() => null);
	// Remove any throwaway worktree left behind by a fail-closed refusal test so `/tmp` stays clean.
	for (const wt of worktrees) {
		if (path.basename(wt).startsWith("veyyon-prepush-")) {
			await fs.rm(wt, { recursive: true, force: true }).catch(() => {});
		}
	}
	return {
		exitCode,
		stdout,
		stderr,
		ranCheck,
		checkedInWorktree: ranCheck && checkedIn !== root,
		workspaceLinkTarget,
		leftoverWorktrees: worktrees,
		repoRoot: root,
		lnMsysEnv,
		gitWorktreeRemoveLog,
		cmdMklinkLog,
		psJunctionLog,
		binLinkTarget,
		depLinkTarget,
		depContent,
		doubleDotLinkTarget,
		doubleDotSentinelContent,
		pwnedExists,
		mainWorkspaceLinkBefore,
		mainWorkspaceLinkAfter,
		wipLinkExists,
		pkgIndexContent,
		externalSentinelContent,
		unscopedLinkTarget,
		unscopedContent,
		unscopedWipExists,
		isolatedStoreDepTarget,
		customScopedLinkTarget,
		customScopedThirdPartyTarget,
		mainUnscopedLinkBefore,
		mainUnscopedLinkAfter,
		externalUnscopedSentinelContent,
	};
}

describe("pre-push hook", () => {
	/** The whole point: a tree that fails check:ts must not reach the remote. */
	it("refuses the push when check:ts fails", async () => {
		const run = await runHook({ stdin: `refs/heads/main ${SHA} refs/heads/main ${SHA}\n`, bunExit: 1 });
		expect(run.ranCheck).toBe(true);
		expect(run.exitCode).not.toBe(0);
	});

	/**
	 * The refusal has to say what to do next. A hook that blocks a push without
	 * naming its own bypass gets deleted by the first person it inconveniences.
	 */
	it("names the bypass and the blast radius when it refuses", async () => {
		const run = await runHook({ stdin: `refs/heads/main ${SHA} refs/heads/main ${SHA}\n`, bunExit: 1 });
		expect(run.stderr).toContain("git push --no-verify");
		expect(run.stderr).toContain("every");
	});

	/** A passing tree must push with no interference. */
	it("allows the push when check:ts passes", async () => {
		const run = await runHook({ stdin: `refs/heads/main ${SHA} refs/heads/main ${SHA}\n`, bunExit: 0 });
		expect(run.ranCheck).toBe(true);
		expect(run.exitCode).toBe(0);
	});

	/**
	 * Deleting a remote branch pushes the all-zero sha and carries no tree, so
	 * there is nothing to typecheck. Running the gate there would spend 40s to
	 * check a tree the push is not sending.
	 */
	it("skips the check entirely for a branch deletion", async () => {
		const run = await runHook({ stdin: `(delete) ${ZERO} refs/heads/gone ${SHA}\n`, bunExit: 1 });
		expect(run.ranCheck).toBe(false);
		expect(run.exitCode).toBe(0);
	});

	/**
	 * A push that deletes one branch and updates another still has a tree going
	 * out, so the deletion must not excuse the rest of the push.
	 */
	it("still checks when a deletion is mixed with a real update", async () => {
		const run = await runHook({
			stdin: `(delete) ${ZERO} refs/heads/gone ${SHA}\nrefs/heads/main ${SHA} refs/heads/main ${SHA}\n`,
			bunExit: 1,
		});
		expect(run.ranCheck).toBe(true);
		expect(run.exitCode).not.toBe(0);
	});

	/**
	 * Fails closed, the single most important property here. With bun missing the
	 * hook cannot know whether the tree is sound, and exiting 0 would hand back a
	 * false all-clear on every machine where the toolchain is not set up.
	 */
	it("refuses rather than waving the push through when bun is missing", async () => {
		const run = await runHook({ stdin: `refs/heads/main ${SHA} refs/heads/main ${SHA}\n`, withBun: false });
		expect(run.exitCode).not.toBe(0);
		expect(run.stderr).toContain("bun is not on PATH");
		expect(run.stderr).toContain("VEYYON_SKIP_PREPUSH=1");
	});

	/** The documented escape hatch has to actually work, and say that it fired. */
	it("honours VEYYON_SKIP_PREPUSH=1 and says so", async () => {
		const run = await runHook({
			stdin: `refs/heads/main ${SHA} refs/heads/main ${SHA}\n`,
			bunExit: 1,
			env: { VEYYON_SKIP_PREPUSH: "1" },
		});
		expect(run.ranCheck).toBe(false);
		expect(run.exitCode).toBe(0);
		expect(run.stderr).toContain("skipped");
	});

	/** An empty stdin (no refs at all) is not a reason to run a 40s gate. */
	it("does nothing when git supplies no refs", async () => {
		const run = await runHook({ stdin: "", bunExit: 1 });
		expect(run.ranCheck).toBe(false);
		expect(run.exitCode).toBe(0);
	});
	/**
	 * The bug this hook shipped with, caught on its own first push. The canonical
	 * tree here is dirty essentially all the time, and the first version
	 * typechecked the WORKING TREE, so an untracked half-written test blocked a
	 * push whose commits were perfectly sound. A hook that blocks pushes over
	 * files that are not going anywhere gets disabled within a day, which is
	 * worse than having none. The commit is what CI will judge, so the commit is
	 * what this checks.
	 */
	it("ignores uncommitted and untracked work, checking the pushed commit instead", async () => {
		const run = await runHook({
			stdin: `refs/heads/main ${SHA} refs/heads/main ${SHA}\n`,
			bunExit: 0,
			dirty: true,
		});
		expect(run.exitCode).toBe(0);
		expect(run.ranCheck).toBe(true);
		// The check ran somewhere other than the dirty tree.
		expect(run.checkedInWorktree).toBe(true);
	});

	/**
	 * The defect that made the hook lie, found when it blocked a push over an
	 * error that existed only in an uncommitted file.
	 *
	 * The first version linked node_modules as a single symlink. Workspace
	 * packages are linked RELATIVELY (`@veyyon/pkg -> ../../packages/pkg`), and a
	 * relative link resolves against the directory it really lives in, which
	 * through a symlinked node_modules is the main repo. So every cross-package
	 * import was typechecked against the WORKING TREE while the hook reported it
	 * had checked the commit: a half-finished edit could fail a sound push, and a
	 * broken commit could pass because its fix was sitting uncommitted on disk.
	 *
	 * A hook that reports a check it did not perform is worse than no hook, so
	 * this asserts the resolved path, not merely that the link exists.
	 */
	it("resolves workspace packages inside the checkout, not in the working tree", async () => {
		const run = await runHook({
			stdin: `refs/heads/main ${SHA} refs/heads/main ${SHA}\n`,
			bunExit: 0,
			dirty: true,
		});
		expect(run.exitCode).toBe(0);
		expect(run.ranCheck).toBe(true);
		// The link resolved somewhere, that somewhere is a package directory, and it
		// is NOT the one in the repo. The last assertion is the whole test: with the
		// old single-symlink node_modules the relative link resolved right back into
		// the working tree and every other assertion here still passed.
		expect(run.workspaceLinkTarget).not.toBe("");
		expect(run.workspaceLinkTarget).toEndWith("/packages/pkg");
		expect(run.workspaceLinkTarget).not.toBe(path.join(run.repoRoot, "packages", "pkg"));
		expect(run.workspaceLinkTarget).toContain("veyyon-prepush-");
	});

	/** The throwaway checkout must not survive the hook, clean run or refusal. */
	it("removes its temporary worktree afterwards, including when it refuses", async () => {
		const pass = await runHook({ stdin: `refs/heads/main ${SHA} refs/heads/main ${SHA}\n`, bunExit: 0 });
		expect(pass.leftoverWorktrees).toEqual([]);
		const fail = await runHook({ stdin: `refs/heads/main ${SHA} refs/heads/main ${SHA}\n`, bunExit: 1 });
		expect(fail.leftoverWorktrees).toEqual([]);
	});

	/**
	 * docs/handbook/book is a gitignored build output. A commit must not track
	 * generated book files.
	 */
	it("refuses a commit that tracks generated docs/handbook/book files", async () => {
		const run = await runHook({
			stdin: `refs/heads/main ${SHA} refs/heads/main ${SHA}\n`,
			bunExit: 0,
			handbook: "tracked-book",
		});
		expect(run.exitCode).not.toBe(0);
		expect(run.stderr).toContain("docs/handbook/book");
		expect(run.leftoverWorktrees).toEqual([]);
	});

	/**
	 * When handbook sources change, pre-push requires mdbook to build and verify them.
	 */
	it("refuses a commit changing handbook sources when mdbook is missing", async () => {
		const docsWorkflow = await Bun.file(DOCS_WORKFLOW).text();
		const expectedMdbookVersion = docsWorkflow.match(/mdbook[- ]v(\d+\.\d+\.\d+)/)?.[1];
		expect(expectedMdbookVersion).toBeDefined();

		const run = await runHook({
			stdin: `refs/heads/main ${SHA} refs/heads/main ${SHA}\n`,
			bunExit: 0,
			handbook: "source-change",
		});
		expect(run.exitCode).not.toBe(0);
		expect(run.stderr).toContain("changes handbook sources, but 'mdbook' is not on PATH");
		expect(run.stderr).toContain(`Install mdbook v${expectedMdbookVersion}`);
		expect(run.leftoverWorktrees).toEqual([]);
	});

	/**
	 * Merge commits changing handbook sources must also be detected via git diff-tree -m
	 * and require mdbook verification.
	 */
	it("refuses a merge commit changing handbook sources when mdbook is missing", async () => {
		const docsWorkflow = await Bun.file(DOCS_WORKFLOW).text();
		const expectedMdbookVersion = docsWorkflow.match(/mdbook[- ]v(\d+\.\d+\.\d+)/)?.[1];
		expect(expectedMdbookVersion).toBeDefined();

		const run = await runHook({
			stdin: `refs/heads/main ${SHA} refs/heads/main ${SHA}\n`,
			bunExit: 0,
			handbook: "merge-source-change",
		});
		expect(run.exitCode).not.toBe(0);
		expect(run.stderr).toContain("changes handbook sources, but 'mdbook' is not on PATH");
		expect(run.stderr).toContain(`Install mdbook v${expectedMdbookVersion}`);
		expect(run.leftoverWorktrees).toEqual([]);
	});

	/**
	 * When mdbook build fails (e.g. invalid syntax or configuration), pre-push must refuse.
	 */
	it("refuses a commit changing handbook sources when mdbook build fails", async () => {
		const run = await runHook({
			stdin: `refs/heads/main ${SHA} refs/heads/main ${SHA}\n`,
			bunExit: 0,
			handbook: "source-change",
			mdbook: "failing",
		});
		expect(run.exitCode).not.toBe(0);
		expect(run.stderr).toContain("fails 'mdbook build docs/handbook'");
		expect(run.leftoverWorktrees).toEqual([]);
	});

	/**
	 * When mdbook builds pages that reference missing content-hashed assets (*-[0-9a-f]{8}.(js|css)),
	 * pre-push must refuse to prevent shipping broken search index or style assets.
	 */
	it("refuses a commit when built handbook pages reference missing content-hashed assets", async () => {
		const run = await runHook({
			stdin: `refs/heads/main ${SHA} refs/heads/main ${SHA}\n`,
			bunExit: 0,
			handbook: "source-change",
			mdbook: "missing-assets",
		});
		expect(run.exitCode).not.toBe(0);
		expect(run.stderr).toContain("generates handbook pages that load missing assets");
		expect(run.stderr).toContain("searchindex-12345678.js");
		expect(run.leftoverWorktrees).toEqual([]);
	});

	/**
	 * A page one directory down loads its stylesheets through `../css/`, which
	 * resolves inside the book from that page and outside it from the book root.
	 * Resolving against the root reported every nested page's stylesheets absent
	 * and refused every commit that edits one, so the reference has to be
	 * resolved against the page that carries it — while a nested reference that
	 * really is absent is still refused, and named.
	 */
	it("refuses a nested handbook page that references a missing asset through ../", async () => {
		const run = await runHook({
			stdin: `refs/heads/main ${SHA} refs/heads/main ${SHA}\n`,
			bunExit: 0,
			handbook: "source-change",
			mdbook: "nested-assets-missing",
		});
		expect(run.exitCode).not.toBe(0);
		expect(run.stderr).toContain("generates handbook pages that load missing assets");
		expect(run.stderr).toContain("../css/general-0badc0de.css");
		expect(run.stderr).not.toContain("chrome-abcdef01.css");
		expect(run.leftoverWorktrees).toEqual([]);
	});

	/**
	 * When handbook sources change and mdbook builds cleanly with all assets present,
	 * the push is allowed.
	 */
	it("allows a commit changing handbook sources when mdbook builds complete assets", async () => {
		const run = await runHook({
			stdin: `refs/heads/main ${SHA} refs/heads/main ${SHA}\n`,
			bunExit: 0,
			handbook: "source-change",
			mdbook: "success",
		});
		expect(run.exitCode).toBe(0);
		expect(run.stderr).not.toContain("REFUSED");
		expect(run.leftoverWorktrees).toEqual([]);
	});

	/** A clean commit that does not track generated handbook files goes through. */
	it("allows a commit that does not track generated handbook files", async () => {
		const run = await runHook({
			stdin: `refs/heads/main ${SHA} refs/heads/main ${SHA}\n`,
			bunExit: 0,
		});
		expect(run.exitCode).toBe(0);
		expect(run.stderr).not.toContain("docs/handbook/book");
	});

	/**
	 * On Windows/MSYS2, bare `ln -s` silently deep-copies directories unless
	 * `MSYS=winsymlinks:nativestrict` is set. The hook must pass
	 * `winsymlinks:nativestrict` and fail closed if native linking is unavailable.
	 */
	it("enforces MSYS=winsymlinks:nativestrict on Windows/MSYS and fails closed when linking is unavailable", async () => {
		const run = await runHook({
			stdin: `refs/heads/main ${SHA} refs/heads/main ${SHA}\n`,
			bunExit: 0,
			env: { MSYSTEM: "MINGW64", OS: "Windows_NT" },
			extraBins: {
				ln: `#!/usr/bin/env bash\nprintf '%s\\n' "MSYS=\${MSYS:-}" > "\${0%/*}/ln-msys.log"\nexit 1\n`,
			},
		});
		expect(run.exitCode).not.toBe(0);
		expect(run.lnMsysEnv).toContain("MSYS=winsymlinks:nativestrict");
		expect(run.stderr).toContain("without MSYS deep-copy");
		expect(run.leftoverWorktrees).toEqual([]);
	});

	/**
	 * NTFS junctions store absolute paths, so `readlink` on Windows returns
	 * `<repoRoot>/packages/pkg` instead of `../../packages/pkg`. The hook must
	 * still rewrite those workspace links to point inside the checkout.
	 */
	it("rewrites absolute repo-root workspace links into the throwaway checkout on Windows/MSYS", async () => {
		const run = await runHook({
			stdin: `refs/heads/main ${SHA} refs/heads/main ${SHA}\n`,
			bunExit: 0,
			env: { MSYSTEM: "MINGW64", OS: "Windows_NT" },
			extraBins: {
				readlink: `#!/usr/bin/env bash\nif [ "\${1:-}" = "-f" ]; then\n  PATH=/usr/bin:/bin exec readlink "$@"\nfi\nprintf '%s\\n' "$(pwd)/packages/pkg"\n`,
			},
		});
		expect(run.exitCode).toBe(0);
		expect(run.workspaceLinkTarget).toContain("veyyon-prepush-");
		expect(run.workspaceLinkTarget).toEndWith("/packages/pkg");
		expect(run.workspaceLinkTarget).not.toBe(path.join(run.repoRoot, "packages", "pkg"));
		expect(run.leftoverWorktrees).toEqual([]);
	});

	/**
	 * If unlinking any `node_modules` directory or junction fails during teardown,
	 * the hook MUST fail closed and MUST NOT invoke `git worktree remove --force`,
	 * because forced removal can recurse through a surviving junction into a shared
	 * target directory.
	 */
	it("fails closed without calling git worktree remove when node_modules unlink fails", async () => {
		const run = await runHook({
			stdin: `refs/heads/main ${SHA} refs/heads/main ${SHA}\n`,
			bunExit: 0,
			extraBins: {
				rmdir: `#!/usr/bin/env bash\ncase "$*" in\n  */node_modules*) echo "rmdir: simulated lock on $*" >&2; exit 1 ;;\nesac\nPATH=/usr/bin:/bin exec rmdir "$@"\n`,
				git: `#!/usr/bin/env bash\ncase " $* " in\n  *" worktree remove "*) printf '%s\\n' "$*" >> "\${0%/*}/git-worktree-remove.log" ;;\nesac\nPATH=/usr/bin:/bin exec git "$@"\n`,
			},
		});
		expect(run.exitCode).not.toBe(0);
		expect(run.stderr).toContain("REFUSED to remove worktree");
		expect(run.gitWorktreeRemoveLog).toBe("");
		expect(run.leftoverWorktrees).toHaveLength(1);
		expect(run.pkgIndexContent).toBe("export const committed = 1;\n");
	});

	/**
	 * On Windows/MSYS, `git rev-parse --show-toplevel` returns a drive-letter path
	 * (`C:/...`) while `readlink` on an NTFS junction returns an MSYS POSIX path
	 * (`/c/...` or `/tmp/...`) or a different-cased Windows path. Both sides must be
	 * canonicalized before matching so `@veyyon/*` rewrites inside the throwaway
	 * worktree while shared `.bin` tools stay separate and main links stay intact.
	 */
	it("normalizes mismatched MSYS/Windows repo_root and readlink formats while separating shared .bin", async () => {
		const cygpathStub = [
			"#!/usr/bin/env bash",
			'mode="$1"',
			'val="$2"',
			String.raw`val=$(printf '%s' "$val" | tr '\\' '/')`,
			'case "$mode" in',
			"  -m)",
			'    case "$val" in',
			`      /c/*) printf 'C:/%s\\n' "\${val#/c/}" ;;`,
			`      [A-Za-z]:/*) printf '%s\\n' "$val" ;;`,
			`      /*) printf 'C:%s\\n' "$val" ;;`,
			`      *) printf '%s\\n' "$val" ;;`,
			"    esac",
			"    ;;",
			"  -u)",
			'    case "$val" in',
			"      [A-Za-z]:/*)",
			`        drive=$(printf '%s' "\${val%%:*}" | tr '[:upper:]' '[:lower:]')`,
			`        printf '/%s/%s\\n' "$drive" "\${val#?:/}"`,
			"        ;;",
			`      *) printf '%s\\n' "$val" ;;`,
			"    esac",
			"    ;;",
			"  *) exit 1 ;;",
			"esac",
			"",
		].join("\n");
		const readlinkStub = [
			"#!/usr/bin/env bash",
			`if [ "\${1:-}" = "-f" ]; then`,
			'  PATH=/usr/bin:/bin exec readlink "$@"',
			"fi",
			"upper=$(pwd | tr '[:lower:]' '[:upper:]')",
			`printf '/c%s/packages/pkg\\n' "$upper"`,
			"",
		].join("\n");
		const run = await runHook({
			stdin: `refs/heads/main ${SHA} refs/heads/main ${SHA}\n`,
			bunExit: 0,
			withSharedBin: true,
			env: { MSYSTEM: "MINGW64", OS: "Windows_NT" },
			extraBins: {
				cygpath: cygpathStub,
				readlink: readlinkStub,
			},
		});
		expect(run.exitCode).toBe(0);
		expect(run.workspaceLinkTarget).toContain("veyyon-prepush-");
		expect(run.workspaceLinkTarget).toEndWith("/packages/pkg");
		expect(run.workspaceLinkTarget).not.toBe(path.join(run.repoRoot, "packages", "pkg"));
		expect(run.binLinkTarget).toBe(path.join(run.repoRoot, "node_modules", ".bin"));
		expect(run.mainWorkspaceLinkAfter).toBe(run.mainWorkspaceLinkBefore);
		expect(run.leftoverWorktrees).toEqual([]);
	});

	/**
	 * Backslash and Win32 extended-length (`\\?\`) junction targets must still
	 * resolve inside the throwaway worktree even without `cygpath` on PATH.
	 */
	it("rewrites Win32 extended-length backslash workspace targets into the throwaway checkout", async () => {
		const readlinkStub = [
			"#!/usr/bin/env bash",
			`if [ "\${1:-}" = "-f" ]; then`,
			'  PATH=/usr/bin:/bin exec readlink "$@"',
			"fi",
			String.raw`bs=$(pwd | tr '/' '\\')`,
			String.raw`printf '%s\n' '\\?\'"$bs"'\packages\pkg'`,
			"",
		].join("\n");
		const run = await runHook({
			stdin: `refs/heads/main ${SHA} refs/heads/main ${SHA}\n`,
			bunExit: 0,
			env: { MSYSTEM: "MINGW64", OS: "Windows_NT" },
			extraBins: {
				readlink: readlinkStub,
			},
		});
		expect(run.exitCode).toBe(0);
		expect(run.workspaceLinkTarget).toContain("veyyon-prepush-");
		expect(run.workspaceLinkTarget).toEndWith("/packages/pkg");
		expect(run.workspaceLinkTarget).not.toBe(path.join(run.repoRoot, "packages", "pkg"));
		expect(run.leftoverWorktrees).toEqual([]);
	});

	/**
	 * Without `MSYS_NO_PATHCONV=1` / `MSYS2_ARG_CONV_EXCL='*'`, MSYS2 rewrites the
	 * `/J` flag in `cmd //c mklink /J` into a Git installation path, breaking the
	 * NTFS junction fallback on Windows hosts without Developer Mode.
	 */
	it("disables MSYS path conversion and passes /c mklink /J on the Windows junction fallback", async () => {
		const cygpathStub = [
			"#!/usr/bin/env bash",
			'case "$1" in',
			`  -w|-m) printf 'W:%s\\n' "$2" ;;`,
			`  -u) printf '%s\\n' "\${2#W:}" ;;`,
			"  *) exit 1 ;;",
			"esac",
			"",
		].join("\n");
		const cmdStub = [
			"#!/usr/bin/env bash",
			`printf 'PATHCONV=%s EXCL=%s ARGS=%s\\n' "\${MSYS_NO_PATHCONV:-}" "\${MSYS2_ARG_CONV_EXCL:-}" "$*" >> "\${0%/*}/cmd-mklink.log"`,
			`if [ "\${MSYS_NO_PATHCONV:-}" != "1" ] || [ "\${MSYS2_ARG_CONV_EXCL:-}" != "*" ]; then`,
			"  exit 1",
			"fi",
			`if [ "\${1:-}" != "/c" ] || [ "\${2:-}" != "mklink" ] || [ "\${3:-}" != "/J" ]; then`,
			"  exit 1",
			"fi",
			`dst="\${4#W:}"`,
			`src="\${5#W:}"`,
			'PATH=/usr/bin:/bin exec ln -sfn "$src" "$dst"',
			"",
		].join("\n");
		const run = await runHook({
			stdin: `refs/heads/main ${SHA} refs/heads/main ${SHA}\n`,
			bunExit: 0,
			env: { MSYSTEM: "MINGW64", OS: "Windows_NT" },
			extraBins: {
				ln: "#!/usr/bin/env bash\nexit 1\n",
				cygpath: cygpathStub,
				cmd: cmdStub,
			},
		});
		expect(run.exitCode).toBe(0);
		expect(run.cmdMklinkLog).toContain("PATHCONV=1 EXCL=* ARGS=/c mklink /J");
		expect(run.workspaceLinkTarget).toContain("veyyon-prepush-");
		expect(run.workspaceLinkTarget).toEndWith("/packages/pkg");
		expect(run.leftoverWorktrees).toEqual([]);
	});

	/**
	 * Cross-worktree leakage (Refs #1118): if a main checkout's `node_modules/@veyyon/*`
	 * link points to another worktree outside the repository, the hook must fail closed
	 * rather than propagating the leaked link into the throwaway checkout.
	 */
	it("refuses cross-worktree absolute @veyyon links pointing outside the repository", async () => {
		const run = await runHook({
			stdin: `refs/heads/main ${SHA} refs/heads/main ${SHA}\n`,
			bunExit: 0,
			workspaceLinkMode: "external-absolute",
		});
		expect(run.exitCode).not.toBe(0);
		expect(run.ranCheck).toBe(false);
		expect(run.stderr).toContain("REFUSED");
		expect(run.stderr).toContain("resolves outside");
		expect(run.leftoverWorktrees).toEqual([]);
		expect(run.externalSentinelContent).toBe("export const external = 2;\n");
		expect(run.mainWorkspaceLinkAfter).toBe(run.mainWorkspaceLinkBefore);
	});

	/**
	 * Relative traversal (`../../../other-wt/...`) and plain copied `@veyyon/*`
	 * directories must both fail closed instead of leaking outside the worktree.
	 */
	it("refuses relative traversal escapes and non-link @veyyon workspace directories", async () => {
		const relEscape = await runHook({
			stdin: `refs/heads/main ${SHA} refs/heads/main ${SHA}\n`,
			bunExit: 0,
			workspaceLinkMode: "external-relative",
		});
		expect(relEscape.exitCode).not.toBe(0);
		expect(relEscape.ranCheck).toBe(false);
		expect(relEscape.stderr).toContain("REFUSED");
		expect(relEscape.stderr).toContain("resolves outside");
		expect(relEscape.leftoverWorktrees).toEqual([]);
		expect(relEscape.externalSentinelContent).toBe("export const external = 2;\n");

		const plainDir = await runHook({
			stdin: `refs/heads/main ${SHA} refs/heads/main ${SHA}\n`,
			bunExit: 0,
			workspaceLinkMode: "plain-dir",
		});
		expect(plainDir.exitCode).not.toBe(0);
		expect(plainDir.ranCheck).toBe(false);
		expect(plainDir.stderr).toContain("REFUSED");
		expect(plainDir.stderr).toContain("not a link");
		expect(plainDir.leftoverWorktrees).toEqual([]);
	});

	/**
	 * An uncommitted workspace package linked in the dirty working tree does not
	 * exist in an older pushed commit and must be skipped cleanly rather than
	 * creating a dangling link or failing Windows junction creation, while
	 * printing a clear stderr notice so downstream missing-module errors are
	 * immediately explainable.
	 */
	it("skips uncommitted @veyyon links whose target does not exist in the pushed commit", async () => {
		const run = await runHook({
			stdin: `refs/heads/main ${SHA} refs/heads/main ${SHA}\n`,
			bunExit: 0,
			withUncommittedWipPackage: true,
		});
		expect(run.exitCode).toBe(0);
		expect(run.wipLinkExists).toBe(false);
		expect(run.stderr).toContain("skipping @veyyon/wip -> packages/wip");
		expect(run.workspaceLinkTarget).toContain("veyyon-prepush-");
		expect(run.workspaceLinkTarget).toEndWith("/packages/pkg");
		expect(run.leftoverWorktrees).toEqual([]);
	});

	/**
	 * On Windows junction fallback (`ln` failing), paths containing `cmd.exe`
	 * shell metacharacters like `^` (`a^b` with a sibling `ab/repo`) must never
	 * be parsed by `cmd /c mklink /J`: prefer `powershell.exe` with env-var paths,
	 * and when PowerShell is unavailable refuse BEFORE invoking `cmd`.
	 */
	it("isolates a^b without reading sibling ab/repo via PowerShell and refuses cmd fallback on ^", async () => {
		const cygpathStub = [
			"#!/usr/bin/env bash",
			'case "$1" in',
			`  -w|-m) printf 'W:%s\\n' "$2" ;;`,
			`  -u) printf '%s\\n' "\${2#W:}" ;;`,
			"  *) exit 1 ;;",
			"esac",
			"",
		].join("\n");
		const powershellStub = [
			"#!/usr/bin/env bash",
			`printf 'PATHCONV=%s EXCL=%s DST=%s SRC=%s\\n' "\${MSYS_NO_PATHCONV:-}" "\${MSYS2_ARG_CONV_EXCL:-}" "\${VEYYON_JUNC_DST:-}" "\${VEYYON_JUNC_SRC:-}" >> "\${0%/*}/ps-junction.log"`,
			`if [ "\${MSYS_NO_PATHCONV:-}" != "1" ] || [ "\${MSYS2_ARG_CONV_EXCL:-}" != "*" ]; then`,
			"  exit 1",
			"fi",
			`if [ -z "\${VEYYON_JUNC_DST:-}" ] || [ -z "\${VEYYON_JUNC_SRC:-}" ]; then`,
			"  exit 1",
			"fi",
			'case "$*" in',
			'  *"$VEYYON_JUNC_DST"* | *"$VEYYON_JUNC_SRC"*) exit 1 ;;',
			"esac",
			`dst="\${VEYYON_JUNC_DST#W:}"`,
			`src="\${VEYYON_JUNC_SRC#W:}"`,
			'PATH=/usr/bin:/bin exec ln -sfn "$src" "$dst"',
			"",
		].join("\n");
		// Faithfully reproduces cmd.exe stripping unescaped `^` characters from paths.
		const cmdCaretStub = [
			"#!/usr/bin/env bash",
			`printf 'ARGS=%s\\n' "$*" >> "\${0%/*}/cmd-mklink.log"`,
			`dst="\${4#W:}"`,
			`src="\${5#W:}"`,
			`dst="\${dst//^/}"`,
			`src="\${src//^/}"`,
			'PATH=/usr/bin:/bin exec ln -sfn "$src" "$dst"',
			"",
		].join("\n");

		const viaPs = await runHook({
			stdin: `refs/heads/main ${SHA} refs/heads/main ${SHA}\n`,
			bunExit: 0,
			repoParentSubdir: "a^b",
			siblingDecoySubdir: "ab",
			withDepPackage: true,
			env: { MSYSTEM: "MINGW64", OS: "Windows_NT" },
			extraBins: {
				ln: "#!/usr/bin/env bash\nexit 1\n",
				cygpath: cygpathStub,
				"powershell.exe": powershellStub,
				cmd: cmdCaretStub,
			},
		});
		expect(viaPs.exitCode).toBe(0);
		expect(viaPs.ranCheck).toBe(true);
		expect(viaPs.cmdMklinkLog).toBe("");
		expect(viaPs.psJunctionLog).toContain("a^b");
		expect(viaPs.depContent).toBe("export const realDep = 1;");
		expect(viaPs.depLinkTarget).toBe(path.join(viaPs.repoRoot, "node_modules", "dep"));
		expect(viaPs.depLinkTarget).not.toContain("/ab/repo");
		expect(viaPs.workspaceLinkTarget).toContain("veyyon-prepush-");
		expect(viaPs.workspaceLinkTarget).toEndWith("/packages/pkg");
		expect(viaPs.leftoverWorktrees).toEqual([]);

		const cmdOnly = await runHook({
			stdin: `refs/heads/main ${SHA} refs/heads/main ${SHA}\n`,
			bunExit: 0,
			repoParentSubdir: "a^b",
			siblingDecoySubdir: "ab",
			withDepPackage: true,
			env: { MSYSTEM: "MINGW64", OS: "Windows_NT" },
			extraBins: {
				ln: "#!/usr/bin/env bash\nexit 1\n",
				cygpath: cygpathStub,
				cmd: cmdCaretStub,
			},
		});
		expect(cmdOnly.exitCode).not.toBe(0);
		expect(cmdOnly.ranCheck).toBe(false);
		expect(cmdOnly.cmdMklinkLog).toBe("");
		expect(cmdOnly.stderr).toContain("REFUSED");
		expect(cmdOnly.stderr).toContain("metacharacters");
		expect(cmdOnly.stderr).not.toContain("Enable Windows Developer Mode");
		expect(cmdOnly.leftoverWorktrees).toEqual([]);
	});

	/**
	 * Paths containing command-chaining metacharacters like `x&md,PWNED&y` must
	 * never execute embedded commands through `cmd /c mklink /J`: PowerShell
	 * junction creation isolates safely without invoking `cmd`, and without
	 * PowerShell the hook refuses before invoking `cmd`.
	 */
	it("never executes embedded commands on x&md,PWNED&y paths during junction fallback", async () => {
		const cygpathStub = [
			"#!/usr/bin/env bash",
			'case "$1" in',
			`  -w|-m) printf 'W:%s\\n' "$2" ;;`,
			`  -u) printf '%s\\n' "\${2#W:}" ;;`,
			"  *) exit 1 ;;",
			"esac",
			"",
		].join("\n");
		const powershellStub = [
			"#!/usr/bin/env bash",
			`printf 'DST=%s SRC=%s\\n' "\${VEYYON_JUNC_DST:-}" "\${VEYYON_JUNC_SRC:-}" >> "\${0%/*}/ps-junction.log"`,
			`if [ -z "\${VEYYON_JUNC_DST:-}" ] || [ -z "\${VEYYON_JUNC_SRC:-}" ]; then`,
			"  exit 1",
			"fi",
			'case "$*" in',
			'  *"$VEYYON_JUNC_DST"* | *"$VEYYON_JUNC_SRC"*) exit 1 ;;',
			"esac",
			`dst="\${VEYYON_JUNC_DST#W:}"`,
			`src="\${VEYYON_JUNC_SRC#W:}"`,
			'PATH=/usr/bin:/bin exec ln -sfn "$src" "$dst"',
			"",
		].join("\n");
		// Faithfully reproduces cmd.exe executing `&md,PWNED&` as `md PWNED` in cwd.
		const cmdInjectStub = [
			"#!/usr/bin/env bash",
			`printf 'ARGS=%s\\n' "$*" >> "\${0%/*}/cmd-mklink.log"`,
			'case "$*" in',
			'  *"&md,PWNED&"*) mkdir -p PWNED ;;',
			"esac",
			"exit 1",
			"",
		].join("\n");

		const viaPs = await runHook({
			stdin: `refs/heads/main ${SHA} refs/heads/main ${SHA}\n`,
			bunExit: 0,
			repoParentSubdir: "x&md,PWNED&y",
			withDepPackage: true,
			env: { MSYSTEM: "MINGW64", OS: "Windows_NT" },
			extraBins: {
				ln: "#!/usr/bin/env bash\nexit 1\n",
				cygpath: cygpathStub,
				"powershell.exe": powershellStub,
				cmd: cmdInjectStub,
			},
		});
		expect(viaPs.exitCode).toBe(0);
		expect(viaPs.ranCheck).toBe(true);
		expect(viaPs.cmdMklinkLog).toBe("");
		expect(viaPs.pwnedExists).toBe(false);
		expect(viaPs.depContent).toBe("export const realDep = 1;");
		expect(viaPs.workspaceLinkTarget).toContain("veyyon-prepush-");
		expect(viaPs.workspaceLinkTarget).toEndWith("/packages/pkg");
		expect(viaPs.leftoverWorktrees).toEqual([]);

		const cmdOnly = await runHook({
			stdin: `refs/heads/main ${SHA} refs/heads/main ${SHA}\n`,
			bunExit: 0,
			repoParentSubdir: "x&md,PWNED&y",
			withDepPackage: true,
			env: { MSYSTEM: "MINGW64", OS: "Windows_NT" },
			extraBins: {
				ln: "#!/usr/bin/env bash\nexit 1\n",
				cygpath: cygpathStub,
				cmd: cmdInjectStub,
			},
		});
		expect(cmdOnly.exitCode).not.toBe(0);
		expect(cmdOnly.ranCheck).toBe(false);
		expect(cmdOnly.cmdMklinkLog).toBe("");
		expect(cmdOnly.pwnedExists).toBe(false);
		expect(cmdOnly.stderr).toContain("REFUSED");
		expect(cmdOnly.stderr).toContain("metacharacters");
		expect(cmdOnly.stderr).not.toContain("Enable Windows Developer Mode");
		expect(cmdOnly.leftoverWorktrees).toEqual([]);
	});

	/**
	 * Post-link containment verification (`verify_worktree_workspace_links`) must
	 * refuse if a checked-out `@veyyon/*` target resolves outside the throwaway
	 * worktree (e.g. a committed symlink escaping the checkout) even after the
	 * initial `node_modules/@veyyon/*` link target passed relative-path validation.
	 */
	it("refuses via post-link verification when a checked-out workspace package escapes the worktree", async () => {
		const run = await runHook({
			stdin: `refs/heads/main ${SHA} refs/heads/main ${SHA}\n`,
			bunExit: 0,
			workspaceLinkMode: "committed-escaping-symlink",
		});
		expect(run.exitCode).not.toBe(0);
		expect(run.ranCheck).toBe(false);
		expect(run.stderr).toContain("REFUSED");
		expect(run.stderr).toContain("Worktree workspace link");
		expect(run.stderr).toContain("resolves outside");
		expect(run.externalSentinelContent).toBe("export const external = 2;\n");
		expect(run.leftoverWorktrees).toEqual([]);
	});

	/**
	 * Entries starting with two dots (`..double-dot`) are missed by `.[!.]*` and
	 * covered only by `..?*` in both `link_node_modules` and `unlink_node_modules`.
	 */
	it("links and unlinks double-dot node_modules entries via the ..?* glob", async () => {
		const run = await runHook({
			stdin: `refs/heads/main ${SHA} refs/heads/main ${SHA}\n`,
			bunExit: 0,
			withDoubleDotEntry: true,
		});
		expect(run.exitCode).toBe(0);
		expect(run.ranCheck).toBe(true);
		expect(run.doubleDotLinkTarget).toBe(path.join(run.repoRoot, "node_modules", "..double-dot"));
		expect(run.doubleDotSentinelContent).toBe("double-dot-intact\n");
		expect(run.leftoverWorktrees).toEqual([]);
	});

	/**
	 * Unscoped workspace members (such as `plugins/argot`, package name `"argot"`,
	 * and `clients/python/veybot/web`, package name `"veybot-web"`) live directly
	 * under `node_modules/<name>` rather than `node_modules/@veyyon/*`. The hook
	 * must rewrite them inside the throwaway checkout so dirty working-tree edits
	 * never leak, while keeping `.bin` and Bun `.bun/*` isolated-store links shared
	 * and skipping uncommitted unscoped workspace packages absent from HEAD.
	 */
	it("isolates unscoped workspace packages inside the checkout while keeping shared .bin and .bun store links", async () => {
		const run = await runHook({
			stdin: `refs/heads/main ${SHA} refs/heads/main ${SHA}\n`,
			bunExit: 0,
			dirty: true,
			withSharedBin: true,
			withBunIsolatedStoreDep: true,
			unscopedWorkspaceMode: "relative",
			withUncommittedUnscopedWip: true,
		});
		expect(run.exitCode).toBe(0);
		expect(run.ranCheck).toBe(true);
		expect(run.unscopedLinkTarget).toContain("veyyon-prepush-");
		expect(run.unscopedLinkTarget).toEndWith("/plugins/argot");
		expect(run.unscopedLinkTarget).not.toBe(path.join(run.repoRoot, "plugins", "argot"));
		expect(run.unscopedContent).toBe("export const argotCommitted = 1;");
		expect(run.binLinkTarget).toBe(path.join(run.repoRoot, "node_modules", ".bin"));
		expect(run.isolatedStoreDepTarget).toBe(
			path.join(run.repoRoot, "node_modules", ".bun", "chalk@5", "node_modules", "chalk"),
		);
		expect(run.unscopedWipExists).toBe(false);
		expect(run.stderr).toContain("skipping unscoped-wip -> plugins/unscoped-wip");
		expect(run.mainUnscopedLinkAfter).toBe(run.mainUnscopedLinkBefore);
		expect(run.leftoverWorktrees).toEqual([]);
	});

	/**
	 * On Windows/MSYS, NTFS junctions for both unscoped workspace packages and
	 * third-party `.bun` store entries return absolute paths from `readlink`. The
	 * hook must isolate unscoped workspace links inside the throwaway checkout
	 * while keeping `node_modules/.bun/*` links pointing at the shared store.
	 */
	it("isolates Windows/MSYS absolute unscoped workspace links while keeping .bun store junctions shared", async () => {
		const cygpathStub = [
			"#!/usr/bin/env bash",
			'mode="$1"',
			'val="$2"',
			String.raw`val=$(printf '%s' "$val" | tr '\\' '/')`,
			'case "$mode" in',
			"  -m)",
			'    case "$val" in',
			`      /c/*) printf 'C:/%s\\n' "\${val#/c/}" ;;`,
			`      [A-Za-z]:/*) printf '%s\\n' "$val" ;;`,
			`      /*) printf 'C:%s\\n' "$val" ;;`,
			`      *) printf '%s\\n' "$val" ;;`,
			"    esac",
			"    ;;",
			"  -u)",
			'    case "$val" in',
			"      [A-Za-z]:/*)",
			`        drive=$(printf '%s' "\${val%%:*}" | tr '[:upper:]' '[:lower:]')`,
			`        printf '/%s/%s\\n' "$drive" "\${val#?:/}"`,
			"        ;;",
			`      *) printf '%s\\n' "$val" ;;`,
			"    esac",
			"    ;;",
			"  *) exit 1 ;;",
			"esac",
			"",
		].join("\n");
		const readlinkStub = [
			"#!/usr/bin/env bash",
			`if [ "\${1:-}" = "-f" ]; then`,
			'  PATH=/usr/bin:/bin exec readlink "$@"',
			"fi",
			"upper=$(pwd | tr '[:lower:]' '[:upper:]')",
			`case "\${1:-}" in`,
			`  */node_modules/argot) printf '/c%s/plugins/argot\\n' "$upper" ;;`,
			`  */node_modules/chalk) printf '/c%s/node_modules/.bun/chalk@5/node_modules/chalk\\n' "$upper" ;;`,
			`  */node_modules/@veyyon/pkg) printf '/c%s/packages/pkg\\n' "$upper" ;;`,
			'  *) PATH=/usr/bin:/bin exec readlink "$@" ;;',
			"esac",
			"",
		].join("\n");
		const run = await runHook({
			stdin: `refs/heads/main ${SHA} refs/heads/main ${SHA}\n`,
			bunExit: 0,
			unscopedWorkspaceMode: "relative",
			withBunIsolatedStoreDep: true,
			env: { MSYSTEM: "MINGW64", OS: "Windows_NT" },
			extraBins: {
				cygpath: cygpathStub,
				readlink: readlinkStub,
			},
		});
		expect(run.exitCode).toBe(0);
		expect(run.unscopedLinkTarget).toContain("veyyon-prepush-");
		expect(run.unscopedLinkTarget).toEndWith("/plugins/argot");
		expect(run.unscopedLinkTarget).not.toBe(path.join(run.repoRoot, "plugins", "argot"));
		expect(run.workspaceLinkTarget).toContain("veyyon-prepush-");
		expect(run.workspaceLinkTarget).toEndWith("/packages/pkg");
		expect(run.isolatedStoreDepTarget).toBe(
			path.join(run.repoRoot, "node_modules", ".bun", "chalk@5", "node_modules", "chalk"),
		);
		expect(run.leftoverWorktrees).toEqual([]);
	});

	/**
	 * Cross-worktree leakage (Refs #1118) for unscoped workspace packages: an
	 * external absolute link, relative traversal escape, or plain non-link directory
	 * at `node_modules/argot` must fail closed without running `check:ts` or
	 * mutating either the external sentinel or the main checkout link.
	 */
	it("refuses poisoned external absolute, relative traversal, and plain-dir unscoped workspace links", async () => {
		const extAbs = await runHook({
			stdin: `refs/heads/main ${SHA} refs/heads/main ${SHA}\n`,
			bunExit: 0,
			unscopedWorkspaceMode: "external-absolute",
		});
		expect(extAbs.exitCode).not.toBe(0);
		expect(extAbs.ranCheck).toBe(false);
		expect(extAbs.stderr).toContain("REFUSED");
		expect(extAbs.stderr).toContain("resolves outside");
		expect(extAbs.externalUnscopedSentinelContent).toBe("export const externalArgot = 2;\n");
		expect(extAbs.mainUnscopedLinkAfter).toBe(extAbs.mainUnscopedLinkBefore);
		expect(extAbs.leftoverWorktrees).toEqual([]);

		const extRel = await runHook({
			stdin: `refs/heads/main ${SHA} refs/heads/main ${SHA}\n`,
			bunExit: 0,
			unscopedWorkspaceMode: "external-relative",
		});
		expect(extRel.exitCode).not.toBe(0);
		expect(extRel.ranCheck).toBe(false);
		expect(extRel.stderr).toContain("REFUSED");
		expect(extRel.stderr).toContain("resolves outside");
		expect(extRel.externalUnscopedSentinelContent).toBe("export const externalArgot = 2;\n");
		expect(extRel.leftoverWorktrees).toEqual([]);

		const plainDir = await runHook({
			stdin: `refs/heads/main ${SHA} refs/heads/main ${SHA}\n`,
			bunExit: 0,
			unscopedWorkspaceMode: "plain-dir",
		});
		expect(plainDir.exitCode).not.toBe(0);
		expect(plainDir.ranCheck).toBe(false);
		expect(plainDir.stderr).toContain("REFUSED");
		expect(plainDir.stderr).toContain("not a link");
		expect(plainDir.leftoverWorktrees).toEqual([]);
	});

	/**
	 * Post-link containment verification must also refuse when an unscoped
	 * workspace member is itself a committed symlink escaping the throwaway worktree.
	 */
	it("refuses via post-link verification when a committed unscoped workspace package escapes the worktree", async () => {
		const run = await runHook({
			stdin: `refs/heads/main ${SHA} refs/heads/main ${SHA}\n`,
			bunExit: 0,
			unscopedWorkspaceMode: "committed-escaping-symlink",
		});
		expect(run.exitCode).not.toBe(0);
		expect(run.ranCheck).toBe(false);
		expect(run.stderr).toContain("REFUSED");
		expect(run.stderr).toContain("Worktree workspace link");
		expect(run.stderr).toContain("resolves outside");
		expect(run.externalUnscopedSentinelContent).toBe("export const externalArgot = 2;\n");
		expect(run.leftoverWorktrees).toEqual([]);
	});

	/**
	 * A declared workspace package under a non-@veyyon scope (`@acme/extpkg`)
	 * must isolate into the throwaway worktree while keeping third-party siblings
	 * under `@acme` shared and tearing down the created scope directory cleanly.
	 */
	it("isolates declared non-@veyyon scoped workspace packages alongside third-party siblings", async () => {
		const run = await runHook({
			stdin: `refs/heads/main ${SHA} refs/heads/main ${SHA}\n`,
			bunExit: 0,
			withCustomScopedWorkspace: true,
		});
		expect(run.exitCode).toBe(0);
		expect(run.ranCheck).toBe(true);
		expect(run.customScopedLinkTarget).toContain("veyyon-prepush-");
		expect(run.customScopedLinkTarget).toEndWith("/scopes/extpkg");
		expect(run.customScopedThirdPartyTarget).toBe(path.join(run.repoRoot, "node_modules", "@acme", "thirdparty"));
		expect(run.leftoverWorktrees).toEqual([]);
	});
});
