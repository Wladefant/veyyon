import { expect, it } from "bun:test";
import * as prompt from "@veyyon/utils/prompt";
import { agentPrompts } from "../../src/prompts/agent/rows";

function githubCommands(repositoryContext?: string): string[] {
	const task = prompt.render(agentPrompts["agent/user-prompt"].text, {
		assignment: "Check review status.",
		repositoryContext,
	});
	return Array.from(task.matchAll(/`python ~\/\.veyyon\/workflows\/([^`]+)`/g), match => match[1]!);
}

it("projects comment identities and review states one page at a time", () => {
	const commands = githubCommands("example/project");
	const reader = "github_ci_read.py get 'repos/example/project";
	expect(commands).toContain(`${reader}/issues/N/comments?page=1' --field id,html_url --records`);
	expect(commands).toContain(`${reader}/pulls/N/comments?page=1' --field id,html_url --records`);
	expect(commands).toContain(`${reader}/pulls/N/reviews?page=1' --field id,state,html_url --records`);
});

it("scopes both the App and PR search to the origin and limits the returned metadata", () => {
	const commands = githubCommands("example/project");
	expect(commands).toContain(
		"gh_app.py --repo example/project -- gh search prs N --repo example/project --limit 10 --json number,state,url,updatedAt",
	);
	expect(commands.join("\n")).not.toContain("search/issues");
});

it("omits GitHub App commands without a verified origin", () => {
	expect(githubCommands()).toEqual([]);
});
