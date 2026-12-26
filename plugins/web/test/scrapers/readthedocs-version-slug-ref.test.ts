import { describe, expect, it } from "bun:test";
import { tryParseJson } from "@veyyon/utils";
import { readthedocsDeclaration } from "../../src/scrapers/declarations/documentation";
import { loadFailure, scraperDegrade } from "../../src/scrapers/types";

const site = "https://project.readthedocs.io";
const github = "https://github.com/org/project";
const gitlab = "https://gitlab.com/group/subgroup/project/-";

async function checkSource(page: string, href: string, raw: string | null, finalUrl = page) {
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
				finalUrl: html ? finalUrl : url,
				contentType: html ? "text/html" : "text/plain",
				content: html ? `<main><h1>Rendered guide</h1><a href="${href}">Edit this page</a></main>` : "Raw guide",
			};
		},
	});
	expect(requests).toEqual(raw ? [page, raw] : [page]);
	if (!result || typeof result === "string" || !("content" in result)) throw new Error("Expected documentation");
	expect(result.contentType).toBe(raw ? "text/plain" : "text/markdown");
	expect(result.content).toContain(raw ? "Raw guide" : "# Rendered guide");
}

describe("Read the Docs source version", () => {
	for (const [slug, repo, action, ref, matches] of [
		["v1.4.2", github, "blob", "v1.4.2", true],
		["v1.4.2", github, "blob", "main", false],
		["stable", github, "blob", "main", false],
		["stable", github, "edit", "stable", true],
		["latest", github, "blob", "main", true],
		["latest", github, "edit", "master", true],
		["latest", github, "blob", "latest", true],
		["latest", github, "blob", "dev", false],
		["v1.4.2", gitlab, "blob", "v1.4.2", true],
		["v1.4.2", gitlab, "blob", "main", false],
		["v1.4.2", gitlab, "edit", "%761.4.2", true],
		["%761.4.2", github, "edit", "v1.4.2", true],
		["v1.4.2", github, "edit", "%ZZ", false],
		["%ZZ", github, "blob", "%ZZ", false],
	] as const) {
		it(`${slug} ${matches ? "uses" : "skips"} ${repo}/${action}/${ref}`, async () => {
			await checkSource(
				`${site}/en/${slug}/guide.html`,
				`${repo}/${action}/${ref}/guide.rst`,
				matches ? `${repo}/raw/${ref}/guide.rst` : null,
			);
		});
	}

	it("uses the version after a redirect", async () => {
		await checkSource(
			`${site}/`,
			`${github}/blob/v1.4.2/guide.rst`,
			`${github}/raw/v1.4.2/guide.rst`,
			`${site}/en/v1.4.2/`,
		);
	});

	it("uses the requested version when the final URL is empty", async () => {
		await checkSource(`${site}/en/stable/`, `${github}/edit/stable/guide.rst`, `${github}/raw/stable/guide.rst`, "");
	});

	it("keeps rendered content without a version slug", async () => {
		await checkSource(`${site}/en/`, `${github}/blob/main/guide.rst`, null);
		await checkSource(`${site}/en/latest/`, `${github}/blob/main/guide.rst`, null, "https://docs.example.org/guide/");
	});
});
