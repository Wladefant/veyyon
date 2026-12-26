import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { spotifyDeclaration, vimeoDeclaration } from "../../src/scrapers/declarations/media";
import { createMediaHandler } from "../../src/scrapers/engine/media";
import * as scraperTypes from "../../src/scrapers/types";

const spotify = createMediaHandler(spotifyDeclaration);
const vimeo = createMediaHandler(vimeoDeclaration);
const track = "https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT";
const video = "https://vimeo.com/76979871";
const config = "https://player.vimeo.com/video/76979871/config";

function page(finalUrl: string, content: string): scraperTypes.LoadPageResult {
	return {
		finalUrl,
		content,
		ok: true,
		status: 200,
		contentType: finalUrl === track ? "text/html" : "application/json",
	};
}

describe("parallel media requests", () => {
	let restore: () => void;
	afterEach(() => restore());

	function startPair(site: "spotify" | "vimeo") {
		const oEmbed = Promise.withResolvers<scraperTypes.LoadPageResult>();
		const extra = Promise.withResolvers<scraperTypes.LoadPageResult>();
		const isTrack = site === "spotify";
		const endpoint = isTrack
			? `https://open.spotify.com/oembed?url=${encodeURIComponent(track)}`
			: `https://vimeo.com/api/oembed.json?url=${encodeURIComponent(video)}`;
		const secondary = isTrack ? track : config;
		const started = new Set<string>();
		const spy = spyOn(scraperTypes, "loadPage").mockImplementation(url => {
			started.add(url);
			return url === endpoint ? oEmbed.promise : extra.promise;
		});
		restore = () => spy.mockRestore();
		const result = isTrack ? spotify(track, 10) : vimeo(video, 10);
		expect(started).toEqual(new Set([endpoint, secondary]));
		return { result, oEmbed, extra, endpoint };
	}

	it("keeps Spotify notes in oEmbed order when the page arrives first", async () => {
		const { result, oEmbed, extra, endpoint } = startPair("spotify");
		extra.resolve(page(track, '<meta property="og:title" content="Track">'));
		await extra.promise;
		oEmbed.resolve(page(endpoint, '{"title":"Track"}'));
		expect(await result).toMatchObject({
			notes: ["Retrieved metadata via Spotify oEmbed API", "Parsed Open Graph metadata from page HTML"],
		});
	});

	it("renders Vimeo metadata when config fails first", async () => {
		const { result, oEmbed, extra, endpoint } = startPair("vimeo");
		extra.reject(new Error("config unavailable"));
		oEmbed.resolve(
			page(
				endpoint,
				JSON.stringify({
					title: "The Mountain",
					author_name: "TSO",
					author_url: "https://vimeo.com/tso",
					duration: 184,
					thumbnail_url: "https://i.vimeocdn.com/video/149847259.jpg",
				}),
			),
		);
		expect(await result).toMatchObject({ content: expect.stringContaining("# The Mountain") });
	});

	it("degrades on Vimeo oEmbed failure and handles a later config rejection", async () => {
		const { result, oEmbed, extra } = startPair("vimeo");
		oEmbed.reject(new Error("oEmbed unavailable"));
		expect(await result).toEqual(scraperTypes.scraperDegrade("vimeo", "oEmbed unavailable"));
		extra.reject(new Error("late config failure"));
	});

	it("propagates cancellation from Vimeo config", async () => {
		const { result, oEmbed, extra } = startPair("vimeo");
		const abort = new DOMException("cancelled", "AbortError");
		extra.reject(abort);
		await expect(result).rejects.toBe(abort);
		oEmbed.reject(abort);
	});
});
