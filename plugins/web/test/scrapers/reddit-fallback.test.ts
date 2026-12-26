import { describe, expect, it } from "bun:test";
import { tryParseJson } from "@veyyon/utils";
import { isCancellation } from "@veyyon/utils/abortable";
import { redditDeclaration } from "../../src/scrapers/declarations/discussions";
import { loadFailure, scraperDegrade } from "../../src/scrapers/types";

const www = "https://www.reddit.com/r/typescript";
const old = "https://old.reddit.com/r/typescript";
const listing = JSON.stringify({
	data: {
		children: [
			{ kind: "t3", data: { title: "A post", subreddit: "typescript", author: "alice", score: 5, num_comments: 2 } },
		],
	},
});
const feed = `<feed xmlns="http://www.w3.org/2005/Atom"><entry>
<title>News &amp; notes</title><author><name>/u/alice</name><uri>https://reddit.com/u/alice</uri></author>
<link href="https://reddit.com/comments/abc"/>
<content type="html">&lt;p&gt;Hello &lt;strong&gt;world&lt;/strong&gt;&lt;/p&gt;</content>
</entry></feed>`;

async function scrape(base: string, replies: (number | string)[], abort = false) {
	const url = `${base}/`;
	const requests: string[] = [];
	const controller = new AbortController();
	const result = await redditDeclaration.fetch(
		{ id: new URL(url).pathname, parsedUrl: new URL(url) },
		{
			url,
			timeout: 10,
			signal: controller.signal,
			fetchedAt: new Date().toISOString(),
			tryParseJson,
			loadFailure,
			scraperDegrade,
			loadPage: async target => {
				requests.push(target);
				if (abort) controller.abort();
				const reply = replies.shift();
				if (reply === undefined) throw new Error(`Unexpected request to ${target}`);
				return {
					finalUrl: target,
					contentType: target.endsWith(".rss") ? "application/atom+xml" : "application/json",
					ok: typeof reply === "string",
					status: typeof reply === "number" ? reply : 200,
					content: typeof reply === "string" ? reply : "",
				};
			},
		},
	);
	return { requests, result };
}

describe("Reddit fallback", () => {
	it("retries a forbidden JSON request on old Reddit", async () => {
		const { requests, result } = await scrape(www, [403, listing]);
		expect(requests).toEqual([`${www}.json`, `${old}.json`]);
		expect(result).toMatchObject({
			content: expect.stringContaining("A post"),
			notes: [expect.stringContaining("old.reddit.com")],
		});
	});
	it("renders Atom entries when both JSON hosts rate limit", async () => {
		const { requests, result } = await scrape(www, [429, 429, feed]);
		expect(requests).toEqual([`${www}.json`, `${old}.json`, `${old}.rss`]);
		expect(result).toMatchObject({
			url: `${www}/`,
			method: "reddit",
			notes: [expect.stringContaining("RSS")],
			content: expect.stringContaining(
				"[News & notes](https://reddit.com/comments/abc)\n\n/u/alice\n\nHello **world**",
			),
		});
	});
	it("does not retry the same old Reddit URL", async () => {
		const { requests, result } = await scrape(old, [403, feed]);
		expect(requests).toEqual([`${old}.json`, `${old}.rss`]);
		expect(result).toMatchObject({ method: "reddit" });
	});
	it("continues after malformed JSON and an empty listing", async () => {
		const { result } = await scrape(www, ["<html/>", '{"data":{"children":[]}}', feed]);
		expect(result).toMatchObject({ notes: [expect.stringContaining("RSS")] });
	});
	it("retries malformed listing children on old Reddit and then RSS", async () => {
		const malformed = '{"data":{"children":[null,{"kind":"t3"}]}}';
		const { requests, result } = await scrape(www, [malformed, malformed, feed]);
		expect(requests).toEqual([`${www}.json`, `${old}.json`, `${old}.rss`]);
		expect(result).toMatchObject({ notes: [expect.stringContaining("RSS")] });
	});
	it("keeps the homepage slash before each suffix", async () => {
		const { requests } = await scrape("https://www.reddit.com", [403, 403, feed]);
		expect(requests).toEqual([
			"https://www.reddit.com/.json",
			"https://old.reddit.com/.json",
			"https://old.reddit.com/.rss",
		]);
	});
	it("renders a single plain heading for a non-HTTP feed link", async () => {
		const xml = `<rss><item><title>Two\nlines</title><link>javascript:void(0)</link></item></rss>`;
		const { result } = await scrape(old, [403, xml]);
		expect(result).toMatchObject({ content: "## Two lines" });
	});
	it("propagates cancellation during the primary request", async () => {
		let cancelled = false;
		try {
			await scrape(www, [listing], true);
		} catch (error) {
			cancelled = isCancellation(error);
		}
		expect(cancelled).toBe(true);
	});
	it("degrades after every endpoint fails", async () => {
		const { requests, result } = await scrape(www, [403, 429, 503]);
		expect(requests).toEqual([`${www}.json`, `${old}.json`, `${old}.rss`]);
		expect(result).toEqual(scraperDegrade("reddit", loadFailure({ status: 503 })));
	});
});
