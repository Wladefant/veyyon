import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import { handleGitHub } from "../../src/scrapers/github";
import { scraperDegrade } from "../../src/scrapers/types";
import { requireRender } from "../helpers/scrapers";

const repo = "/repos/o/r";
const tree = `${repo}/git/trees/HEAD?recursive=1`;
const readme = `${repo}/readme`;
const run = `${repo}/actions/runs/42`;
const jobs = `${run}/jobs?per_page=100`;
const responses: Record<string, unknown> = {
	[repo]: { full_name: "o/r", stargazers_count: 1, forks_count: 2, open_issues_count: 3 },
	[tree]: { tree: [{ path: "index.ts", type: "blob" }] },
	[readme]: { encoding: "base64", content: Buffer.from("Welcome").toString("base64") },
	[run]: { name: "Build", run_number: 7, status: "completed", conclusion: "success" },
	[jobs]: { jobs: [] },
};

afterEach(() => {
	vi.restoreAllMocks();
});

/** Hold every response until we have recorded which requests started without waiting for metadata. */
async function render(path: string, endpoints: string[], missing?: string) {
	const barrier = Promise.withResolvers<void>();
	const started: string[] = [];
	const serve = async (input: string | URL | Request) => {
		const url = new URL(input instanceof Request ? input.url : input);
		const endpoint = url.pathname + url.search;
		started.push(endpoint);
		await barrier.promise;
		if (endpoint === missing || !Object.hasOwn(responses, endpoint)) return new Response(null, { status: 404 });
		return Response.json(responses[endpoint]);
	};
	spyOn(globalThis, "fetch").mockImplementation(Object.assign(serve, { preconnect: globalThis.fetch.preconnect }));
	const pending = handleGitHub(`https://github.com/o/r${path}`, 10);
	const initial = [...started];
	barrier.resolve();
	const result = await pending;
	expect(initial.sort()).toEqual(endpoints.sort());
	return result;
}

describe("GitHub repository requests start together", () => {
	it("discards files and README when metadata fails", async () => {
		expect(await render("", [repo, tree, readme], repo)).toEqual(
			scraperDegrade("github", "GitHub API requests failed"),
		);
	});

	it("keeps the README when the tree fails", async () => {
		const { content } = requireRender(await render("", [repo, tree, readme], tree));
		expect(content).toContain("# o/r");
		expect(content).toContain("Welcome");
		expect(content).not.toContain("## Files");
	});

	it("keeps files when the README fails", async () => {
		const { content } = requireRender(await render("", [repo, tree, readme], readme));
		expect(content).toContain("# o/r");
		expect(content).toContain("index.ts");
		expect(content).not.toContain("## README");
	});
});

describe("GitHub Actions run and jobs requests start together", () => {
	it("discards jobs when the run fails", async () => {
		expect(await render("/actions/runs/42", [run, jobs], run)).toEqual(
			scraperDegrade("github", "GitHub API requests failed"),
		);
	});

	it("keeps the run when jobs fail", async () => {
		const { content } = requireRender(await render("/actions/runs/42", [run, jobs], jobs));
		expect(content).toContain("# Build");
		expect(content).not.toContain("## Jobs");
	});
});
