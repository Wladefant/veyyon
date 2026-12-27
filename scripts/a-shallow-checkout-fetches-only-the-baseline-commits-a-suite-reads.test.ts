/**
 * WHY: CI checks out one commit deep, so a suite that reads an approved commit from the object store
 * finds it only after `bun scripts/git-baseline.ts --fetch`. The class is a baseline read a shallow
 * checkout cannot satisfy: a commit missing from `BASELINE_COMMITS` is rejected before any reader
 * runs, a listed commit is fetched without the history behind it, a full checkout stays full, and a
 * repository that already holds the commit fetches nothing.
 *
 * Not covered: the fetch goes to a local `file://` origin, so a server that rejects a fetch by commit
 * id, as a host with `uploadpack.allowReachableSHA1InWant` off would, is outside this suite.
 */
import { afterAll, describe, expect, it } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	BASELINE_COMMITS,
	fetchBaselineCommits,
	listMissingBaselineBlobs,
	readGitFileText,
	readGitTree,
} from "./git-baseline";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-baseline-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@test", ...args], {
		cwd,
		encoding: "utf-8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

function has(repo: string, commit: string): boolean {
	return spawnSync("git", ["cat-file", "-e", `${commit}^{commit}`], { cwd: repo }).status === 0;
}

const origin = path.join(root, "origin");
fs.mkdirSync(origin);
git(origin, "init", "-q");

function commitFile(name: string): string {
	fs.writeFileSync(path.join(origin, `${name}.txt`), name);
	git(origin, "add", `${name}.txt`);
	git(origin, "commit", "-q", "-m", name);
	return git(origin, "rev-parse", "HEAD");
}

// base <- baseline <- tip: the baseline commit has history behind it and a commit after it.
const base = commitFile("base");
const baseline = commitFile("baseline");
commitFile("tip");

function clone(name: string, ...flags: string[]): string {
	const dir = path.join(root, name);
	git(root, "clone", "-q", ...flags, `file://${origin}`, dir);
	return dir;
}

describe("a shallow checkout fetches only the baseline commits a suite reads", () => {
	it("fetches a listed commit one deep, and fetches nothing once it is present", () => {
		const shallow = clone("shallow", "--depth=1");
		expect(has(shallow, baseline)).toBe(false);

		expect(fetchBaselineCommits(shallow, [baseline])).toEqual([baseline]);
		expect(git(shallow, "show", `${baseline}:baseline.txt`)).toBe("baseline");
		expect(has(shallow, base)).toBe(false);

		expect(fetchBaselineCommits(shallow, [baseline])).toEqual([]);
	});

	it("keeps a full checkout full when it fetches a commit it lacks", () => {
		const full = clone("full");
		const later = commitFile("later");
		expect(has(full, later)).toBe(false);

		expect(fetchBaselineCommits(full, [later])).toEqual([later]);
		expect(has(full, later)).toBe(true);
		expect(git(full, "rev-parse", "--is-shallow-repository")).toBe("false");
	});

	it("rejects a commit missing from BASELINE_COMMITS before reading it", () => {
		expect(() => readGitTree(baseline, origin)).toThrow(/is not listed in BASELINE_COMMITS/);
		expect(() => readGitFileText("baseline.txt", baseline, origin)).toThrow(/is not listed in BASELINE_COMMITS/);
	});

	it("names the fetch command when a listed commit is absent from a shallow checkout", () => {
		const shallow = clone("shallow-missing", "--depth=1");
		expect(() => readGitTree(BASELINE_COMMITS.oracleSnapshot, shallow)).toThrow(
			/run 'bun scripts\/git-baseline\.ts --fetch'/,
		);
	});

	it("exits 2 with the usage line on an unknown argument", () => {
		const result = spawnSync(process.execPath, [path.join(import.meta.dirname, "git-baseline.ts"), "--fetch-all"], {
			encoding: "utf-8",
		});
		expect(result.status).toBe(2);
		expect(result.stderr).toBe("Usage: bun scripts/git-baseline.ts --fetch\n");
	});

	it("hydrates missing blobs in a partial (blob:none) checkout so offline reads succeed", () => {
		const partialOrigin = path.join(root, "partial-origin");
		fs.mkdirSync(partialOrigin);
		git(partialOrigin, "init", "-q");
		git(partialOrigin, "config", "uploadpack.allowFilter", "true");
		git(partialOrigin, "config", "uploadpack.allowAnySHA1InWant", "true");

		fs.writeFileSync(path.join(partialOrigin, "baseline.txt"), "baseline-v1");
		fs.writeFileSync(path.join(partialOrigin, "other.txt"), "other-v1");
		git(partialOrigin, "add", "baseline.txt", "other.txt");
		git(partialOrigin, "commit", "-q", "-m", "v1");
		const v1 = git(partialOrigin, "rev-parse", "HEAD");

		fs.writeFileSync(path.join(partialOrigin, "baseline.txt"), "baseline-v2");
		fs.writeFileSync(path.join(partialOrigin, "other.txt"), "other-v2");
		git(partialOrigin, "add", "baseline.txt", "other.txt");
		git(partialOrigin, "commit", "-q", "-m", "v2");

		const partial = path.join(root, "partial-runner");
		fs.mkdirSync(partial);
		const originUrl = `file://${partialOrigin.replaceAll("\\", "/")}`;
		git(partial, "init", "-q");
		git(partial, "remote", "add", "origin", originUrl);
		// Simulate actions/checkout with filter: blob:none followed by a plain fetch without filter.
		git(
			partial,
			"-c",
			"protocol.version=2",
			"fetch",
			"--no-tags",
			"--filter=blob:none",
			"origin",
			"+refs/heads/*:refs/remotes/origin/*",
		);
		const defaultBranch = git(partialOrigin, "branch", "--show-current");
		git(partial, "checkout", "--force", `origin/${defaultBranch}`);
		git(partial, "-c", "protocol.version=2", "fetch", "--no-tags", "origin", "+refs/heads/*:refs/remotes/origin/*");

		expect(has(partial, v1)).toBe(true);
		expect(listMissingBaselineBlobs(partial, v1, ["baseline.txt"])).toHaveLength(1);
		expect(listMissingBaselineBlobs(partial, v1, ["other.txt"])).toHaveLength(1);
		expect(listMissingBaselineBlobs(partial, v1)).toHaveLength(2);

		// Point origin at an unreachable URL to verify historical blobs cannot be read offline before hydration.
		const deadUrl = `file://${path.join(root, "offline-origin").replaceAll("\\", "/")}`;
		git(partial, "remote", "set-url", "origin", deadUrl);
		const offlineBefore = spawnSync("git", ["show", `${v1}:baseline.txt`], {
			cwd: partial,
			encoding: "utf-8",
		});
		expect(offlineBefore.status).not.toBe(0);

		// Restore origin and hydrate via fetchBaselineCommits.
		git(partial, "remote", "set-url", "origin", originUrl);
		expect(fetchBaselineCommits(partial, [v1])).toEqual([v1]);
		expect(listMissingBaselineBlobs(partial, v1)).toEqual([]);
		expect(fetchBaselineCommits(partial, [v1])).toEqual([]);

		// Break origin again and verify offline reads now succeed.
		git(partial, "remote", "set-url", "origin", deadUrl);
		expect(git(partial, "show", `${v1}:baseline.txt`)).toBe("baseline-v1");
		expect(git(partial, "show", `${v1}:other.txt`)).toBe("other-v1");
	});

	it("hydrates missing blobs from a bitmap-indexed bare origin even when another branch tip holds the same blob", () => {
		const bareOrigin = path.join(root, "bitmap-origin.git");
		const seedWork = path.join(root, "bitmap-seed");
		git(root, "init", "--bare", "-q", bareOrigin);
		git(bareOrigin, "config", "uploadpack.allowFilter", "true");
		git(bareOrigin, "config", "uploadpack.allowAnySHA1InWant", "true");

		const bareUrl = `file://${bareOrigin.replaceAll("\\", "/")}`;
		git(root, "clone", "-q", bareUrl, seedWork);

		fs.mkdirSync(path.join(seedWork, "dir"), { recursive: true });
		fs.writeFileSync(path.join(seedWork, "dir", "shared.txt"), "shared-v1");
		fs.writeFileSync(path.join(seedWork, "dir", "unchanged.txt"), "unchanged-v1");
		fs.writeFileSync(path.join(seedWork, "unrelated.txt"), "unrelated-v1");
		git(seedWork, "add", ".");
		git(seedWork, "commit", "-q", "-m", "v1");

		// v2 modifies only unrelated.txt so dir/shared.txt and dir/unchanged.txt are TREESAME vs v1.
		fs.writeFileSync(path.join(seedWork, "unrelated.txt"), "unrelated-v2");
		git(seedWork, "add", "unrelated.txt");
		git(seedWork, "commit", "-q", "-m", "v2");
		const v2 = git(seedWork, "rev-parse", "HEAD");

		// Keep another branch tip referencing the same blobs while the default branch advances.
		git(seedWork, "branch", "other-tip", v2);
		fs.writeFileSync(path.join(seedWork, "dir", "shared.txt"), "shared-v3");
		fs.rmSync(path.join(seedWork, "dir", "unchanged.txt"));
		git(seedWork, "add", "-A");
		git(seedWork, "commit", "-q", "-m", "v3");
		git(seedWork, "push", "-q", "origin", "--all");

		// Build reachability bitmaps so default fetch negotiation omits blobs reachable from origin/other-tip.
		git(bareOrigin, "repack", "-ad", "--write-bitmap-index", "-q");
		const packFiles = fs.readdirSync(path.join(bareOrigin, "objects", "pack"));
		expect(packFiles.some(file => file.endsWith(".bitmap"))).toBe(true);

		const partial = path.join(root, "bitmap-partial");
		git(root, "clone", "-q", "--filter=blob:none", bareUrl, partial);

		const sharedOid = git(partial, "rev-parse", `${v2}:dir/shared.txt`);
		const unchangedOid = git(partial, "rev-parse", `${v2}:dir/unchanged.txt`);
		const expectedMissing = [sharedOid, unchangedOid].sort();

		// Path-narrowed missing check works on TREESAME/deleted paths and never triggers promisor fetches.
		const missingLive = listMissingBaselineBlobs(partial, v2, ["dir/shared.txt", "dir/unchanged.txt"]).sort();
		expect(missingLive).toEqual(expectedMissing);

		const deadUrl = `file://${path.join(root, "bitmap-offline-origin").replaceAll("\\", "/")}`;
		git(partial, "remote", "set-url", "origin", deadUrl);
		const missingOffline = listMissingBaselineBlobs(partial, v2, ["dir/shared.txt", "dir/unchanged.txt"]).sort();
		expect(missingOffline).toEqual(expectedMissing);
		const offlineBefore = spawnSync("git", ["show", `${v2}:dir/shared.txt`], {
			cwd: partial,
			encoding: "utf-8",
		});
		expect(offlineBefore.status).not.toBe(0);

		// Restore origin: verify default negotiation fails against bitmaps, then fetchBaselineCommits succeeds with noop.
		git(partial, "remote", "set-url", "origin", bareUrl);
		const withoutNoop = spawnSync(
			"git",
			[
				"-c",
				"protocol.version=2",
				"fetch",
				"--no-tags",
				"--no-write-fetch-head",
				"--no-auto-gc",
				"origin",
				sharedOid,
			],
			{ cwd: partial, encoding: "utf-8" },
		);
		expect(withoutNoop.status).not.toBe(0);

		expect(fetchBaselineCommits(partial, [v2])).toEqual([v2]);
		expect(listMissingBaselineBlobs(partial, v2, ["dir/shared.txt", "dir/unchanged.txt"])).toEqual([]);
		expect(fetchBaselineCommits(partial, [v2])).toEqual([]);

		// Break origin again and confirm both hydrated blobs are readable offline.
		git(partial, "remote", "set-url", "origin", deadUrl);
		expect(git(partial, "show", `${v2}:dir/shared.txt`)).toBe("shared-v1");
		expect(git(partial, "show", `${v2}:dir/unchanged.txt`)).toBe("unchanged-v1");
	});
});
