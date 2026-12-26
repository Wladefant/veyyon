import { describe, expect, it } from "bun:test";
import type { AuthStorage } from "@veyyon/ai";
import { searchDuckDuckGo } from "@veyyon/coding-agent/tools/web/search/providers/duckduckgo";

function row(href: string, classes = "result"): string {
	return `<div class="${classes}"><a class="result__a" href="${href}">Result</a></div>`;
}

async function sources(...rows: string[]) {
	const response = await searchDuckDuckGo({
		query: "example",
		authStorage: {} as AuthStorage,
		systemPrompt: "",
		fetch: async () => new Response(rows.join("")),
	});
	return response.sources.map(source => source.url);
}

describe("DuckDuckGo search sources", () => {
	it("skips sponsored rows even when their links point directly to advertisers", async () => {
		const urls = await sources(
			row("//duckduckgo.com/y.js?ad_domain=example.com&amp;click=1", "result result--ad results_links"),
			row("https://example.com/sponsored", "result result--ad"),
			row("https://example.com/offer", "badge--ad result"),
			row("//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Farticle", "result results_links"),
		);
		expect(urls).toEqual(["https://example.com/article"]);
	});

	it("rejects ad redirects before and after unwrapping unmarked rows", async () => {
		const urls = await sources(
			row("https://duckduckgo.com/y.js?click=1"),
			row("//duckduckgo.com/l/?uddg=https%3A%2F%2Fduckduckgo.com%2Fy.js%3Fclick%3D2"),
			row("//links.duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com&amp;ad_domain=example.com"),
			row("https://duckduckgo.com/l/?ad_provider=example"),
		);
		expect(urls).toEqual([]);
	});

	it("preserves organic links on DuckDuckGo and unrelated hosts", async () => {
		const urls = [
			"https://example.com/y.js",
			"https://duckduckgo.com/about",
			"https://notduckduckgo.com/?ad_domain=x",
		];
		expect(await sources(...urls.map(url => row(url)))).toEqual(urls);
	});
});
