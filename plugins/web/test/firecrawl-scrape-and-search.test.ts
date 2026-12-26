import { describe, expect, it } from "bun:test";
import type { FetchImpl } from "@veyyon/ai";
import type { CredentialStore } from "../src/credentials";
import {
	findFirecrawlApiKey,
	normalizeFirecrawlScrapeUrl,
	normalizeFirecrawlSearchUrl,
	scrapeWithFirecrawl,
} from "../src/firecrawl";

describe("normalizeFirecrawlScrapeUrl", () => {
	it("defaults to api.firecrawl.dev v1 scrape URL", () => {
		expect(normalizeFirecrawlScrapeUrl()).toBe("https://api.firecrawl.dev/v1/scrape");
	});

	it("appends /v1/scrape to a base domain", () => {
		expect(normalizeFirecrawlScrapeUrl("https://firecrawl.wladefant.de")).toBe(
			"https://firecrawl.wladefant.de/v1/scrape",
		);
	});

	it("preserves existing /v1/scrape or /v2/scrape path", () => {
		expect(normalizeFirecrawlScrapeUrl("https://custom.firecrawl.io/v1/scrape")).toBe(
			"https://custom.firecrawl.io/v1/scrape",
		);
		expect(normalizeFirecrawlScrapeUrl("https://api.firecrawl.dev/v2/scrape/")).toBe(
			"https://api.firecrawl.dev/v2/scrape",
		);
	});

	it("appends /scrape when /v1 or /v2 base is provided", () => {
		expect(normalizeFirecrawlScrapeUrl("https://firecrawl.local/v1")).toBe("https://firecrawl.local/v1/scrape");
	});
});

describe("normalizeFirecrawlSearchUrl", () => {
	it("uses /v2/search for api.firecrawl.dev", () => {
		expect(normalizeFirecrawlSearchUrl("https://api.firecrawl.dev")).toBe("https://api.firecrawl.dev/v2/search");
	});

	it("uses /v1/search for self-hosted instances without version", () => {
		expect(normalizeFirecrawlSearchUrl("https://firecrawl.wladefant.de")).toBe(
			"https://firecrawl.wladefant.de/v1/search",
		);
	});

	it("preserves explicit version paths", () => {
		expect(normalizeFirecrawlSearchUrl("https://firecrawl.wladefant.de/v1/search")).toBe(
			"https://firecrawl.wladefant.de/v1/search",
		);
	});
});

describe("findFirecrawlApiKey", () => {
	it("prefers explicitly configured key", () => {
		expect(findFirecrawlApiKey(null, "fc_test_123")).toBe("fc_test_123");
	});

	it("falls back to credential storage when available", () => {
		const mockStorage: CredentialStore = {
			listAuthCredentials: (provider?: string) =>
				provider === "firecrawl" ? [{ credential: { type: "api_key", key: "stored_token" } }] : [],
		};
		expect(findFirecrawlApiKey(mockStorage, undefined)).toBe("stored_token");
	});
});

describe("scrapeWithFirecrawl", () => {
	it("parses successful markdown response", async () => {
		const mockFetch = async () =>
			new Response(
				JSON.stringify({
					success: true,
					data: {
						markdown: "# Example Title\n\nExample content from page.",
					},
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);

		const result = await scrapeWithFirecrawl("https://example.com", {
			apiKey: "fc_test",
			fetch: mockFetch as unknown as FetchImpl,
		});

		expect(result.success).toBe(true);
		expect(result.markdown).toBe("# Example Title\n\nExample content from page.");
	});

	for (const status of [408, 429, 503]) {
		it(`retries HTTP ${status} after releasing the response body`, async () => {
			let attempts = 0;
			let cancelled = false;
			const result = await scrapeWithFirecrawl("https://example.com", {
				fetch: async () => {
					if (++attempts === 1) {
						const body = new ReadableStream<Uint8Array>({
							cancel() {
								cancelled = true;
							},
						});
						return new Response(body, { status });
					}
					expect(cancelled).toBe(true);
					return Response.json({ markdown: "Recovered" });
				},
			});
			expect(result.markdown).toBe("Recovered");
			expect(attempts).toBe(2);
		});
	}

	for (const status of [400, 401, 403, 404, 429]) {
		it(`limits attempts for persistent HTTP ${status}`, async () => {
			let attempts = 0;
			const result = await scrapeWithFirecrawl("https://example.com", {
				fetch: async () => {
					attempts++;
					return new Response(null, { status });
				},
			});
			expect(result.success).toBe(false);
			expect(result.error).toContain(String(status));
			expect(attempts).toBe(status === 429 ? 3 : 1);
		});
	}

	it("waits for a Retry-After within the budget", async () => {
		let attempts = 0;
		const start = performance.now();
		const result = await scrapeWithFirecrawl("https://example.com", {
			fetch: async () => {
				if (++attempts === 1) return new Response(null, { status: 429, headers: { "Retry-After": "1" } });
				return Response.json({ markdown: "Recovered" });
			},
		});
		expect(result.success).toBe(true);
		expect(performance.now() - start).toBeGreaterThanOrEqual(950);
	});

	for (const format of ["seconds", "HTTP-date"]) {
		it(`stops immediately when Retry-After in ${format} exceeds two seconds`, async () => {
			const retryAfter = format === "seconds" ? "60" : new Date(Date.now() + 60_000).toUTCString();
			let attempts = 0;
			const result = await scrapeWithFirecrawl("https://example.com", {
				fetch: async () => {
					attempts++;
					return new Response(null, { status: 429, headers: { "Retry-After": retryAfter } });
				},
			});
			expect(result.error).toContain("429");
			expect(attempts).toBe(1);
		}, 1_000);
	}

	it("aborts during the retry delay without another request", async () => {
		const controller = new AbortController();
		let attempts = 0;
		const pending = scrapeWithFirecrawl("https://example.com", {
			signal: controller.signal,
			fetch: async () => {
				attempts++;
				setTimeout(() => controller.abort(), 25);
				return new Response(null, { status: 503, headers: { "Retry-After": "2" } });
			},
		});
		await expect(pending).rejects.toMatchObject({ name: "AbortError" });
		expect(attempts).toBe(1);
	}, 1_000);
});
