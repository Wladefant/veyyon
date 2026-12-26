import { afterEach, expect, it, spyOn, vi } from "bun:test";
import { handleGitHub } from "../../src/scrapers/github";
import { requireRender } from "../helpers/scrapers";

afterEach(() => {
	vi.restoreAllMocks();
});

async function render(path: string, fields: Record<string, unknown>, comments: unknown[] = []) {
	const issue = {
		number: 7,
		title: "Example",
		user: { login: "ada" },
		labels: [],
		comments: comments.length,
		created_at: "2026-01-01",
		updated_at: "2026-01-02",
		...fields,
	};
	const serve = async (input: string | URL | Request) => {
		const url = new URL(input instanceof Request ? input.url : input);
		return Response.json(url.pathname.endsWith("/comments") ? comments : issue);
	};
	spyOn(globalThis, "fetch").mockImplementation(Object.assign(serve, { preconnect: globalThis.fetch.preconnect }));
	return requireRender(await handleGitHub(`https://github.com/o/r/${path}/7`, 10)).content;
}

for (const [path, fields, expected] of [
	["pull", { state: "closed", merged: true }, "merged"],
	["pull", { state: "closed", merged: false }, "closed"],
	["pull", { state: "open", merged: false }, "open"],
	["issues", { state: "closed" }, "closed"],
	["issues", { state: "closed", merged: true }, "closed"],
] as const) {
	it(`renders ${path} ${JSON.stringify(fields)} as ${expected}`, async () => {
		expect(await render(path, fields)).toContain(`**#7** · ${expected} · opened by @ada`);
	});
}

for (const path of ["pull", "issues"]) {
	it(`renders deleted ${path} and comment authors as @ghost`, async () => {
		const content = await render(path, { state: "open", user: null }, [
			{ user: null, created_at: "2026-01-03", body: "Still here" },
		]);
		expect(content).toContain("opened by @ghost");
		expect(content).toContain("### @ghost · 2026-01-03\n\nStill here");
	});
}
