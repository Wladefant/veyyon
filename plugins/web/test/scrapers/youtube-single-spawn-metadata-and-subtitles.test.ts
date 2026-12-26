import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as types from "../../src/scrapers/types";
import { handleYouTube } from "../../src/scrapers/youtube";
import { asRender } from "../helpers/scrapers";

const FAKE_YTDLP = `#!/usr/bin/env bash
set -eu
dir=$(dirname "$0")
echo "$*" >> "$dir/calls"
while [ $# -gt 0 ]; do
	if [ "$1" = "-o" ]; then shift; out=$1; fi
	shift
done
echo "$out" > "$dir/output"
cat "$dir/meta"
if [ -f "$dir/failed" ]; then exit 1; fi
for lang in en en-US en-GB; do
	if [ -f "$dir/$lang" ]; then cp "$dir/$lang" "$out.$lang.vtt"; fi
done
`;

async function scrape(metadata: string, tracks: Record<string, string> = {}, failed = false) {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "yt-single-"));
	try {
		const tool = path.join(dir, "yt-dlp");
		await fs.writeFile(tool, FAKE_YTDLP, { mode: 0o755 });
		await fs.writeFile(path.join(dir, "meta"), metadata);
		for (const [lang, text] of Object.entries(tracks)) {
			await fs.writeFile(path.join(dir, lang), `WEBVTT\n\n${text}\n`);
		}
		if (failed) await fs.writeFile(path.join(dir, "failed"), "");
		const result = asRender(
			await handleYouTube("https://youtu.be/dQw4w9WgXcQ", 30, undefined, {
				credentials: null,
				convertDocument: async () => ({ content: "", ok: false, error: "unused" }),
				ensureTool: async () => tool,
				spawnHook: () => undefined,
				fetchPreference: () => "native",
			}),
		);
		const calls = (await fs.readFile(path.join(dir, "calls"), "utf8")).trim().split("\n");
		expect(calls).toHaveLength(1);
		for (const flag of [
			"--dump-json",
			"--no-simulate",
			"--write-sub",
			"--write-auto-sub",
			"--skip-download",
			"--sub-lang en,en-US,en-GB",
			"--sub-format vtt",
		]) {
			expect(calls[0]).toContain(flag);
		}
		const output = (await fs.readFile(path.join(dir, "output"), "utf8")).trim();
		expect(await fs.stat(path.dirname(output)).catch(() => undefined)).toBeUndefined();
		if (!result) throw new Error("expected YouTube render");
		return result;
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}

describe("YouTube uses one yt-dlp invocation for metadata and subtitles", () => {
	it("prefers manual subtitles when both tracks exist", async () => {
		const result = await scrape('{"title":"Demo","subtitles":{"en":[{}]},"automatic_captions":{"en":[{}]}}', {
			en: "Manual",
		});
		expect(result.content).toContain("# Demo");
		expect(result.content).toContain("## Transcript (manual)\n\nManual");
		expect(result.notes).toEqual(["Using manual subtitles"]);
	});

	for (const lang of ["en-US", "en-GB"]) {
		it(`prefers manual ${lang} subtitles over automatic en captions`, async () => {
			const result = await scrape(
				JSON.stringify({ subtitles: { [lang]: [{}] }, automatic_captions: { en: [{}] } }),
				{ en: "Auto", [lang]: "Regional" },
			);
			expect(result.content).toContain("## Transcript (manual)\n\nRegional");
			expect(result.notes).toEqual(["Using manual subtitles"]);
		});
	}

	it("uses automatic captions in the absence of manual subtitles", async () => {
		const result = await scrape('{"automatic_captions":{"en":[{}]}}', { en: "Auto" });
		expect(result.content).toContain("## Transcript (auto-generated)\n\nAuto");
		expect(result.notes).toEqual(["Using auto-generated captions"]);
	});

	it("keeps the metadata and reads the automatic VTT when the manual download fails", async () => {
		const url = "https://www.youtube.com/api/timedtext?lang=en";
		const page = spyOn(types, "loadPage").mockResolvedValue({
			ok: true,
			content: "WEBVTT\n\nFallback",
			contentType: "text/vtt",
			finalUrl: url,
		});
		try {
			const result = await scrape(
				JSON.stringify({
					title: "Demo",
					subtitles: { en: [{}] },
					automatic_captions: {
						en: [{ ext: "vtt" }, { ext: "vtt", url: "https://example.org/" }, { ext: "vtt", url }],
					},
				}),
				undefined,
				true,
			);
			expect(page.mock.calls.map(call => call[0])).toEqual([url]);
			expect(result.content).toContain("# Demo");
			expect(result.content).toContain("## Transcript (auto-generated)\n\nFallback");
			expect(result.notes).toEqual(["Using auto-generated captions"]);
		} finally {
			page.mockRestore();
		}
	});

	it("reports no subtitles", async () => {
		const result = await scrape('{"title":"Demo"}');
		expect(result.notes).toEqual(["No subtitles/captions available"]);
	});

	it("keeps the fallback title and diagnostic for invalid JSON", async () => {
		const result = await scrape("invalid");
		expect(result.content).toContain("# YouTube Video");
		expect(result.notes[0]).toContain("yt-dlp metadata was not valid JSON");
		expect(result.notes).toContain("No subtitles/captions available");
	});
});
