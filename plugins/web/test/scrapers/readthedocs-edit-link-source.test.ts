import { describe, expect, it } from "bun:test";
import { tryParseJson } from "@veyyon/utils";
import { readthedocsDeclaration } from "../../src/scrapers/declarations/documentation";
import { loadFailure, scraperDegrade } from "../../src/scrapers/types";

const page = "https://requests.readthedocs.io/en/latest/";

async function scrape(links: string) {
	const requests: string[] = [];
	const result = await readthedocsDeclaration.fetch(readthedocsDeclaration.match(new URL(page))!, {
		url: page,
		timeout: 10,
		fetchedAt: new Date().toISOString(),
		tryParseJson,
		loadFailure,
		scraperDegrade,
		async loadPage(url) {
			requests.push(url);
			const html = url === page;
			return {
				ok: true,
				status: 200,
				finalUrl: url,
				contentType: html ? "text/html" : "text/plain",
				content: html ? `<html><body><main><h1>Page heading</h1>${links}</main></body></html>` : "Raw document",
			};
		},
	});
	if (!result || typeof result === "string" || !("content" in result)) throw new Error("Expected rendered page");
	return { requests, result };
}

describe("Read the Docs page source", () => {
	for (const [label, href] of [
		["open source", "https://github.com/org/repo"],
		["view source example", "https://github.com/org/repo/blob/main/example.py"],
		["credit", "https://github.com/org/repo/blob/main/credits.rst"],
		["Edit on GitHub", "https://github.com/org/repo"],
		["Edit this page", "https://github.com.example.org/org/repo/blob/main/index.rst"],
		["View page source", "https://github.com/org/repo?next=/blob/main/index.rst"],
		["Edit on GitHub", "https://github.com/org/repo/edit/main/"],
	] as const) {
		it(`keeps the HTML for ${label} linking to ${href}`, async () => {
			const { requests, result } = await scrape(`<a href="${href}">${label}</a>`);
			expect(requests).toEqual([page]);
			expect(result.contentType).toBe("text/markdown");
			expect(result.content).toContain("# Page heading");
		});
	}

	for (const [label, repo, action] of [
		["Edit on GitHub", "https://github.com/psf/requests", "blob"],
		["Edit on GitLab", "https://gitlab.com/group/project/-", "edit"],
		["Edit this page", "https://github.com/psf/requests", "edit"],
		["View page source", "https://gitlab.com/group/subgroup/project/-", "blob"],
	] as const) {
		it(`fetches the document for ${label}`, async () => {
			const { requests, result } = await scrape(
				`<a href="https://github.com/org/repo/blob/main/example.py">view source example</a>
				<a href="${repo}/${action}/main/docs/index.rst">${label}</a>`,
			);
			expect(requests).toEqual([page, `${repo}/raw/main/docs/index.rst`]);
			expect(result.contentType).toBe("text/plain");
			expect(result.content).toContain("Raw document");
		});
	}
});
