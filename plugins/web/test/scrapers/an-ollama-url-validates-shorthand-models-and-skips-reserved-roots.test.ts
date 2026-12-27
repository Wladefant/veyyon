import { expect, it, spyOn } from "bun:test";
import { handleOllama } from "../../src/scrapers/ollama";
import * as scraperTypes from "../../src/scrapers/types";
import { requireRender } from "../helpers/scrapers";

async function scrape(path: string, listing: unknown) {
	const loader = spyOn(scraperTypes, "loadPage").mockImplementation(async url => {
		const api = url === "https://ollama.com/api/tags";
		const ok = !api || listing !== null;
		return {
			content: api ? JSON.stringify(listing) : '<meta name="description" content="Model page">',
			contentType: api ? "application/json" : "text/html",
			finalUrl: url,
			ok,
			status: ok ? 200 : 503,
		};
	});
	try {
		return await handleOllama(`https://ollama.com/${path}`, 1000);
	} finally {
		loader.mockRestore();
	}
}

const listing = { models: [{ name: "llama3:8b" }, { model: "llama3:latest" }] };

it("skips reserved roots even without a listing", async () => {
	for (const path of [
		"pricing/team",
		"account/billing",
		"Pricing",
		"ACCOUNT",
		"library",
		"Library/foo",
		"%70ricing",
		"%70ricing/team",
		"%61ccount",
		"%ZZ",
	]) {
		expect(await scrape(path, null)).toBeNull();
	}
});

it("loads the library page for listed shorthand models and exact tags", async () => {
	for (const path of ["llama3", "llama3:8b", "llama3:latest"]) {
		const result = requireRender(await scrape(path, listing));
		expect(result.finalUrl).toBe("https://ollama.com/library/llama3");
		expect(result.content).toContain("**Model:** llama3");
		if (path.includes(":")) expect(result.content).toContain(`**Tag:** ${path}`);
	}
});

it("rejects unknown shorthand names and tags when the listing is available", async () => {
	expect(await scrape("not-a-model", listing)).toBeNull();
	expect(await scrape("llama3:bogus", listing)).toBeNull();
	expect(await scrape("llama3", { models: [] })).toBeNull();
});

it("uses the page for shorthand when the listing is unavailable", async () => {
	for (const response of [null, { models: {} }]) {
		expect(requireRender(await scrape("llama3", response)).content).toContain("Model page");
	}
});

it("renders library and namespaced pages independently of the listing", async () => {
	for (const path of ["library/llama3", "ns/custom-model"]) {
		for (const response of [{ models: [] }, null]) {
			const result = requireRender(await scrape(path, response));
			expect(result.finalUrl).toBe(`https://ollama.com/${path}`);
			expect(result.content).toContain("Model page");
		}
	}
});
