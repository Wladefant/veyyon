import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ScrapeServices } from "../../src/scrapers/types";
import { handleYouTube } from "../../src/scrapers/youtube";
import { asRender } from "../helpers/scrapers";

/** Drive the combined metadata and subtitle command with a fixture executable. */
const FAKE_YTDLP = `#!/usr/bin/env bash
set -u
tracks=$(cat "$(dirname "$0")/tracks")
out=""
while [ $# -gt 0 ]; do
	if [ "$1" = "-o" ]; then shift; out=$1; fi
	shift
done
has() { case " $tracks " in *" $1 "*) return 0 ;; *) return 1 ;; esac; }
manual='{}'
auto='{}'
if has list-manual; then
	manual='{"fr":[{}]}'
	if has write-manual; then manual='{"en":[{}]}'; fi
fi
if has list-auto; then auto='{"en":[{}]}'; fi
printf '{"title":"Fixture video","channel":"Fixture channel","duration":61,"upload_date":"20240102","view_count":950,"subtitles":%s,"automatic_captions":%s}\\n' "$manual" "$auto"
if has write-manual; then
	printf '%s\\n' WEBVTT '' '00:00:00.000 --> 00:00:01.000' 'Manual line one' '' \\
		'00:00:01.000 --> 00:00:02.000' 'Manual line two' > "$out.en.vtt"
elif has write-auto; then
	printf '%s\\n' WEBVTT '' '00:00:00.000 --> 00:00:01.000' 'Auto line one' > "$out.en.vtt"
fi
`;

describe("a YouTube transcript prefers manual subtitles over auto captions", () => {
	let toolDir: string;
	let services: ScrapeServices;

	beforeEach(async () => {
		toolDir = await fs.mkdtemp(path.join(os.tmpdir(), "veyyon-fake-ytdlp-"));
		const ytdlp = path.join(toolDir, "yt-dlp");
		await fs.writeFile(ytdlp, FAKE_YTDLP, { mode: 0o755 });
		services = {
			credentials: null,
			convertDocument: async () => ({ content: "", ok: false, error: "not used here" }),
			ensureTool: async () => ytdlp,
			spawnHook: () => undefined,
			fetchPreference: () => "native",
		};
	});

	afterEach(async () => {
		await fs.rm(toolDir, { recursive: true, force: true });
	});

	async function scrape(tracks: string): Promise<{ content: string; notes: string[] }> {
		await fs.writeFile(path.join(toolDir, "tracks"), tracks);
		const result = asRender(await handleYouTube("https://youtu.be/dQw4w9WgXcQ", 30, undefined, services));
		if (!result) throw new Error("expected a YouTube render");
		expect(result.method).toBe("youtube");
		return { content: result.content, notes: result.notes };
	}

	it("downloads the manual track when yt-dlp lists one and states it as the source", async () => {
		const { content, notes } = await scrape("list-manual write-manual list-auto write-auto");

		expect(content).toContain("# Fixture video\n\n**Channel:** Fixture channel\n**Uploaded:** 2024-01-02\n");
		expect(content).toContain("**Video ID:** dQw4w9WgXcQ");
		expect(content).toContain("## Transcript (manual)\n\nManual line one Manual line two");
		expect(notes).toContain("Using manual subtitles");
		expect(notes).not.toContain("Using auto-generated captions");
	});

	it("downloads the auto-generated track when no manual track is listed", async () => {
		const { content, notes } = await scrape("list-auto write-auto");

		expect(content).toContain("## Transcript (auto-generated)\n\nAuto line one");
		expect(notes).toContain("Using auto-generated captions");
		expect(notes).not.toContain("Using manual subtitles");
	});

	it("falls back to the auto-generated track when the listed manual track cannot be downloaded", async () => {
		const { content, notes } = await scrape("list-manual list-auto write-auto");

		expect(content).toContain("## Transcript (auto-generated)\n\nAuto line one");
		expect(content).not.toContain("Manual line");
		expect(notes).toContain("Using auto-generated captions");
		expect(notes).not.toContain("Using manual subtitles");
	});

	it("reports the missing transcript when neither track is listed", async () => {
		const { content, notes } = await scrape("");

		expect(content).toContain("*No transcript available for this video.*");
		expect(content).not.toContain("## Transcript");
		expect(notes).toContain("No subtitles/captions available");
	});
});
