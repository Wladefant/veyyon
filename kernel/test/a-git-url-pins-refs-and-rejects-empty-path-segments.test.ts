import { describe, expect, test } from "bun:test";
import { parseGitUrl } from "../src/loader/plugins/git-url";

describe("parseGitUrl", () => {
	const repo = "https://git.internal.example/org/plugin";

	test("pins a generic repository without including the fragment in the clone URL", () => {
		expect(parseGitUrl(`${repo}#v1.2.3`)).toMatchObject({ repo, ref: "v1.2.3", pinned: true });
	});

	test("decodes a branch name in a fragment", () => {
		expect(parseGitUrl(`${repo}#release%2Fv2`)?.ref).toBe("release/v2");
	});

	test("decodes fragments on bare hosts with the git prefix", () => {
		expect(parseGitUrl("git:git.internal.example/org/plugin#release%2Fv2")).toMatchObject({
			repo,
			ref: "release/v2",
			pinned: true,
		});
	});

	test("prefers an explicit @ref over a fragment", () => {
		expect(parseGitUrl(`${repo}@stable#other`)).toMatchObject({ repo, ref: "stable", pinned: true });
	});

	test("accepts a trailing slash after a nested GitLab project", () => {
		expect(parseGitUrl("https://gitlab.com/group/sub/plugin/")?.path).toBe("group/sub/plugin");
	});

	test.each([
		"https://github.com/user/.git",
		"https://github.com/user/.git/",
		"https://gitlab.com/group/sub/.git/",
		"https://git.internal.example/org/.git/",
		"https://github.com/user/",
		"https://git.internal.example/org//plugin/",
	])("rejects an empty repository path segment in %s", url => {
		expect(parseGitUrl(url)).toBeNull();
	});

	test("normalizes a generic project with a trailing slash after .git", () => {
		expect(parseGitUrl("https://git.internal.example/org/plugin.git/")?.path).toBe("org/plugin");
	});
});
