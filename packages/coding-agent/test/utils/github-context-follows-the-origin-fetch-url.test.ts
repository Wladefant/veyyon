// A child must not get App commands for a different repository than Git will fetch.
// Exercise local URL selection and rewriting, not connectivity or access permissions.
import { expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { githubOriginRepository } from "@veyyon/coding-agent/utils/git";
import { useTempDirs } from "../helpers/temp-dirs";

const makeTempDir = useTempDirs();

function originFixture() {
	const cwd = makeTempDir("task-origin-");
	const git = (...args: string[]) => execFileSync("git", args, { cwd, windowsHide: true });
	git("init", "-q");
	git("remote", "add", "origin", "https://github.com/example-owner/first.git");
	return { cwd, git };
}

it("selects the first origin fetch URL even when more URLs are configured", async () => {
	const { cwd, git } = originFixture();
	git("remote", "set-url", "--add", "origin", "https://github.com/example-owner/second.git");
	expect((await githubOriginRepository(cwd))?.repository).toBe("example-owner/first");
});

it("uses the GitHub repository selected by a fetch URL rewrite", async () => {
	const { cwd, git } = originFixture();
	git("config", "url.git@github.com:mirror-owner/.insteadOf", "https://github.com/example-owner/");
	expect((await githubOriginRepository(cwd))?.repository).toBe("mirror-owner/first");
});

it("omits GitHub context when Git rewrites origin to another host", async () => {
	const { cwd, git } = originFixture();
	git("config", "url.https://example.invalid/.insteadOf", "https://github.com/example-owner/");
	expect(await githubOriginRepository(cwd)).toBeUndefined();
});
