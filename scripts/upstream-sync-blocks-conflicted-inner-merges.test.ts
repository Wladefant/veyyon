/**
 * WHY: A tip-only `git merge-tree origin/main upstream/main` check can pass cleanly when
 * `upstream/main` wraps a conflicted inner integration merge inside a clean outer merge (the
 * historical `231aed44` / PR 988 shape). This suite drives `buildSyncPlan`,
 * `findInnerMergeConflicts`, `mergeTree`, `shouldOpenSync`, and `run` against real temporary
 * git repositories to verify that conflicted inner merges block automated sync PR creation while
 * clean inner merges (including on top of already-merged historical conflicts) pass.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadPolicy } from "./upstream-radar";
import type { OmpClass } from "./upstream-status";
import {
	buildSyncPlan,
	findInnerMergeConflicts,
	mergeTree,
	type Ports,
	run,
	type SyncPlan,
	shouldOpenSync,
} from "./upstream-sync";

const HEADER =
	"upstream_sha12\tdate\tsubject\tarea\tverdict\timpact\thigh_risk_review\tcluster\tdepends_on\tconfidence\treason";
const POLICY = loadPolicy();

const tempRepos: string[] = [];

afterEach(() => {
	while (tempRepos.length > 0) {
		const dir = tempRepos.pop();
		if (dir) fs.rmSync(dir, { recursive: true, force: true });
	}
});

interface FixtureRepo {
	root: string;
	git: (args: readonly string[], allowFailure?: boolean) => string;
	write: (relPath: string, content: string) => void;
	commit: (message: string, files: Record<string, string>) => string;
}

function createFixtureRepo(): FixtureRepo {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "veyyon-upstream-sync-inner-merge-"));
	tempRepos.push(root);
	const gitConfig = path.join(root, ".fixture-gitconfig");
	fs.writeFileSync(gitConfig, "", "utf8");
	const env: NodeJS.ProcessEnv = {
		...process.env,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: gitConfig,
		GIT_TERMINAL_PROMPT: "0",
		GIT_AUTHOR_NAME: "Fixture",
		GIT_AUTHOR_EMAIL: "fixture@example.invalid",
		GIT_COMMITTER_NAME: "Fixture",
		GIT_COMMITTER_EMAIL: "fixture@example.invalid",
	};

	const git = (args: readonly string[], allowFailure = false): string => {
		try {
			return execFileSync("git", [...args], {
				cwd: root,
				env,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "pipe"],
			}).trim();
		} catch (error) {
			if (allowFailure) {
				const err = error as { stdout?: string };
				return (err.stdout ?? "").trim();
			}
			throw error;
		}
	};

	const write = (relPath: string, content: string): void => {
		const fullPath = path.join(root, relPath);
		fs.mkdirSync(path.dirname(fullPath), { recursive: true });
		fs.writeFileSync(fullPath, content, "utf8");
	};

	const commit = (message: string, files: Record<string, string>): string => {
		for (const [relPath, content] of Object.entries(files)) {
			write(relPath, content);
		}
		git(["add", ...Object.keys(files)]);
		git(["commit", "-m", message]);
		return git(["rev-parse", "HEAD"]);
	};

	git(["init", "--initial-branch=main"]);
	return { root, git, write, commit };
}

function syncPorts(plan: SyncPlan | null): { ports: Ports; state: { syncsOpened: number } } {
	const state = { syncsOpened: 0 };
	const tip = "0".repeat(40);
	const ports: Ports = {
		readData: async () => ({ tsv: `${HEADER}\n`, state: { ompWatermark: tip, updated: "2026-12-01" }, parent: "p" }),
		facts: async () => [],
		tip: async () => tip,
		classes: async () => new Map<string, OmpClass>(),
		forkPaths: async () => new Set<string>(),
		digestExists: async () => false,
		postDigest: async () => "comment-1",
		writeData: async () => "data-1",
		syncPlan: async () => plan,
		syncExisting: async () => ({ openPr: null, branchExists: false }),
		openSync: async () => {
			state.syncsOpened++;
			return "https://github.com/Wladefant/veyyon/pull/9999";
		},
	};
	return { ports, state };
}

describe("upstream-sync inner integration merge guard", () => {
	it("catches a conflicted inner integration merge even when the outer merge and tips are clean", async () => {
		const repo = createFixtureRepo();
		const targetFile = "packages/coding-agent/src/session/agent-session.ts";
		const base = repo.commit("base: initial session pipeline", {
			[targetFile]: [
				'import { normalizeModelContextImages } from "./images";',
				"",
				"export function preparePrompt(text: string): string {",
				"\treturn normalizeModelContextImages(text);",
				"}",
				"",
			].join("\n"),
			"README.md": "initial\n",
		});

		// Fork main advances on an unrelated file, so origin/main..upstream/main tips merge cleanly.
		repo.git(["checkout", "-b", "fork-main", base]);
		repo.commit("fork: independent note", { "fork-note.txt": "fork-only change\n" });
		repo.git(["update-ref", "refs/remotes/origin/main", "HEAD"]);

		// Upstream integration branch has two conflicting sides on targetFile (231aed44 shape).
		repo.git(["checkout", "-b", "fast/integrate-all", base]);
		const sideOne = repo.commit("side 1: remove image helper import", {
			[targetFile]: [
				'import { sanitizePrompt } from "./sanitize";',
				"",
				"export function preparePrompt(text: string): string {",
				"\treturn sanitizePrompt(text);",
				"}",
				"",
			].join("\n"),
		});

		repo.git(["checkout", "-b", "upstream-refactor", base]);
		const sideTwo = repo.commit("side 2: keep image helper call with trim", {
			[targetFile]: [
				'import { normalizeModelContextImages } from "./images";',
				"",
				"export function preparePrompt(text: string): string {",
				"\treturn normalizeModelContextImages(text.trim());",
				"}",
				"",
			].join("\n"),
		});

		// Inner integration merge conflicts on targetFile and gets resolved manually (mixed-side).
		repo.git(["checkout", "fast/integrate-all"]);
		repo.git(["merge", "--no-ff", "--no-commit", "upstream-refactor"], true);
		repo.write(
			targetFile,
			[
				'import { sanitizePrompt } from "./sanitize";',
				"",
				"export function preparePrompt(text: string): string {",
				"\treturn normalizeModelContextImages(sanitizePrompt(text));",
				"}",
				"",
			].join("\n"),
		);
		repo.git(["add", targetFile]);
		repo.git(["commit", "-m", "Merge upstream-refactor into fast/integrate-all"]);
		const innerMergeSha = repo.git(["rev-parse", "HEAD"]);

		// Outer PR merge onto upstream/main is completely clean (PR 988 shape).
		repo.git(["checkout", "-b", "upstream-main", base]);
		repo.commit("upstream: unrelated doc update", { "README.md": "updated docs\n" });
		repo.git(["merge", "--no-ff", "fast/integrate-all", "-m", "Merge pull request #988 from fast/integrate-all"]);
		const outerMergeSha = repo.git(["rev-parse", "HEAD"]);
		repo.git(["update-ref", "refs/remotes/upstream/main", outerMergeSha]);

		// Tip-only merge-tree sees zero conflicts.
		const tipMerge = await mergeTree("origin/main", "upstream/main", { cwd: repo.root });
		expect(tipMerge.conflicts).toEqual([]);

		// Full sync plan catches the conflicted inner integration merge and ignores the clean outer merge.
		const plan = await buildSyncPlan("origin/main", "upstream/main", { cwd: repo.root });
		expect(plan).not.toBeNull();
		expect(plan?.conflicts).toEqual([]);
		expect(plan?.innerMergeConflicts).toEqual([
			{
				sha: innerMergeSha,
				subject: "Merge upstream-refactor into fast/integrate-all",
				parents: [sideOne, sideTwo],
				conflicts: [targetFile],
			},
		]);
		expect(shouldOpenSync(plan, { openPr: null, branchExists: false })).toBe(false);

		const { ports, state } = syncPorts(plan);
		const outcome = await run(ports, POLICY, true);
		expect(state.syncsOpened).toBe(0);
		expect(outcome.sync).toContain("1 inner merge conflicted");
		expect(outcome.sync).toContain(innerMergeSha.slice(0, 12));
		expect(outcome.sync).toContain(targetFile);
		expect(outcome.sync).toContain("resolve by hand");
	});

	it("accepts a clean control with clean inner merges and ignores historical conflicts already in base", async () => {
		const repo = createFixtureRepo();
		const historicalFile = "packages/coding-agent/src/legacy.ts";
		const ancestor = repo.commit("root: initial commit", {
			[historicalFile]: "export const version = 1;\n",
			"alpha.ts": "export const alpha = 1;\n",
			"beta.ts": "export const beta = 1;\n",
		});

		// Historical conflicted merge ALREADY present before origin/main must not block future clean syncs.
		repo.git(["checkout", "-b", "hist-a", ancestor]);
		repo.commit("hist-a: bump version to 2", { [historicalFile]: "export const version = 2;\n" });
		repo.git(["checkout", "-b", "hist-b", ancestor]);
		repo.commit("hist-b: bump version to 3", { [historicalFile]: "export const version = 3;\n" });
		repo.git(["checkout", "hist-a"]);
		repo.git(["merge", "--no-ff", "--no-commit", "hist-b"], true);
		repo.write(historicalFile, "export const version = 4;\n");
		repo.git(["add", historicalFile]);
		repo.git(["commit", "-m", "Merge historical conflict into shared base"]);
		const sharedBase = repo.git(["rev-parse", "HEAD"]);

		// Fork advances on an independent file.
		repo.git(["checkout", "-b", "fork-main", sharedBase]);
		repo.commit("fork: local adjustment", { "fork-local.ts": "export const local = true;\n" });
		repo.git(["update-ref", "refs/remotes/origin/main", "HEAD"]);

		// Upstream performs a clean inner integration merge (disjoint files) wrapped by a clean outer merge.
		repo.git(["checkout", "-b", "clean-integrate", sharedBase]);
		repo.commit("inner side 1: touch alpha", { "alpha.ts": "export const alpha = 2;\n" });
		repo.git(["checkout", "-b", "clean-side-2", sharedBase]);
		repo.commit("inner side 2: touch beta", { "beta.ts": "export const beta = 2;\n" });
		repo.git(["checkout", "clean-integrate"]);
		repo.git(["merge", "--no-ff", "clean-side-2", "-m", "Merge clean-side-2 into clean-integrate"]);

		repo.git(["checkout", "-b", "upstream-main", sharedBase]);
		repo.commit("upstream: docs tweak", { "CHANGELOG.md": "## Unreleased\n" });
		repo.git(["merge", "--no-ff", "clean-integrate", "-m", "Merge clean-integrate into upstream/main"]);
		repo.git(["update-ref", "refs/remotes/upstream/main", "HEAD"]);

		const plan = await buildSyncPlan("origin/main", "upstream/main", { cwd: repo.root });
		expect(plan).not.toBeNull();
		expect(plan?.conflicts).toEqual([]);
		expect(plan?.innerMergeConflicts).toEqual([]);
		expect(shouldOpenSync(plan, { openPr: null, branchExists: false })).toBe(true);

		const { ports, state } = syncPorts(plan);
		const outcome = await run(ports, POLICY, true);
		expect(state.syncsOpened).toBe(1);
		expect(outcome.sync).toContain("sync PR opened:");
	});

	it("catches a conflicted inner merge even when upstream is a fast-forward ahead of origin/main", async () => {
		const repo = createFixtureRepo();
		const sharedFile = "shared.ts";
		const base = repo.commit("base", { [sharedFile]: "export const value = 'base';\n" });
		repo.git(["update-ref", "refs/remotes/origin/main", base]);

		repo.git(["checkout", "-b", "branch-a", base]);
		repo.commit("branch-a", { [sharedFile]: "export const value = 'a';\n" });
		repo.git(["checkout", "-b", "branch-b", base]);
		repo.commit("branch-b", { [sharedFile]: "export const value = 'b';\n" });

		repo.git(["checkout", "branch-a"]);
		repo.git(["merge", "--no-ff", "--no-commit", "branch-b"], true);
		repo.write(sharedFile, "export const value = 'ab';\n");
		repo.git(["add", sharedFile]);
		repo.git(["commit", "-m", "Merge branch-b into branch-a"]);
		const innerMergeSha = repo.git(["rev-parse", "HEAD"]);
		repo.git(["update-ref", "refs/remotes/upstream/main", innerMergeSha]);

		const plan = await buildSyncPlan("origin/main", "upstream/main", { cwd: repo.root });
		expect(plan).not.toBeNull();
		expect(plan?.ahead).toBe(0);
		expect(plan?.conflicts).toEqual([]);
		expect(plan?.innerMergeConflicts).toHaveLength(1);
		expect(plan?.innerMergeConflicts?.[0]?.sha).toBe(innerMergeSha);
		expect(plan?.innerMergeConflicts?.[0]?.conflicts).toEqual([sharedFile]);
		expect(shouldOpenSync(plan, { openPr: null, branchExists: false })).toBe(false);
	});

	it("catches conflicting parent pairs in an octopus inner merge", async () => {
		const repo = createFixtureRepo();
		const sharedFile = "octopus.ts";
		const base = repo.commit("base", {
			[sharedFile]: "export const mode = 0;\n",
			"extra.ts": "export const x = 0;\n",
		});
		repo.git(["update-ref", "refs/remotes/origin/main", base]);

		repo.git(["checkout", "-b", "p1", base]);
		const p1 = repo.commit("p1", { [sharedFile]: "export const mode = 1;\n" });
		repo.git(["checkout", "-b", "p2", base]);
		const p2 = repo.commit("p2", { "extra.ts": "export const x = 2;\n" });
		repo.git(["checkout", "-b", "p3", base]);
		const p3 = repo.commit("p3", { [sharedFile]: "export const mode = 3;\n" });

		// Construct a synthetic 3-parent octopus merge commit where p1 and p3 conflict on sharedFile.
		const tree = repo.git(["rev-parse", `${p1}^{tree}`]);
		const octopusSha = repo.git(["commit-tree", tree, "-p", p1, "-p", p2, "-p", p3, "-m", "Merge p1, p2, and p3"]);
		repo.git(["update-ref", "refs/remotes/upstream/main", octopusSha]);

		const conflicts = await findInnerMergeConflicts("origin/main", "upstream/main", { cwd: repo.root });
		expect(conflicts).toEqual([
			{
				sha: octopusSha,
				subject: "Merge p1, p2, and p3",
				parents: [p1, p2, p3],
				conflicts: [sharedFile],
			},
		]);
	});
});
