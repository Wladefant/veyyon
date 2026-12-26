import * as fs from "node:fs/promises";
import * as path from "node:path";
import { collapseWhitespace, errorMessage, privateTempDir, ptree, truncate } from "@veyyon/utils";
import { formatNumber } from "@veyyon/utils/format";
import { scopedTimeoutSignal } from "@veyyon/utils/scoped-timeout";
import { throwIfCancelled } from "../abort";
import { extractWithParallel, findParallelApiKey, getParallelExtractContent } from "../parallel";
import type { RenderResult, ScrapeServices, SpecialHandler } from "./types";
import { buildResult, formatMediaDuration, loadPage, tryParseUrl } from "./types";

interface YouTubeUrl {
	videoId: string;
	playlistId?: string;
}

const VIDEO_ID_RE = /^[a-zA-Z0-9_-]{11}$/;

/**
 * Parse YouTube URL into components
 */
function parseYouTubeUrl(url: string): YouTubeUrl | null {
	const parsed = tryParseUrl(url);
	if (!parsed) return null;
	const hostname = parsed.hostname.replace(/^www\./, "");

	// youtu.be/VIDEO_ID
	if (hostname === "youtu.be") return leadingVideoId(parsed.pathname.slice(1));
	if (hostname !== "youtube.com" && hostname !== "m.youtube.com") return null;

	// youtube.com/watch?v=VIDEO_ID
	const watchId = parsed.pathname === "/watch" ? parsed.searchParams.get("v") : null;
	if (watchId) return { videoId: watchId, playlistId: parsed.searchParams.get("list") || undefined };

	// youtube.com/v/VIDEO_ID or youtube.com/embed/VIDEO_ID
	const embedded = /^\/(v|embed)\/([a-zA-Z0-9_-]{11})/.exec(parsed.pathname);
	if (embedded) return { videoId: embedded[2] };

	// youtube.com/shorts/VIDEO_ID
	if (hostname === "youtube.com" && parsed.pathname.startsWith("/shorts/")) {
		return leadingVideoId(parsed.pathname.slice("/shorts/".length));
	}
	return null;
}

/** The video named by the first segment of `segments` when that segment is a video ID. */
function leadingVideoId(segments: string): YouTubeUrl | null {
	const videoId = segments.split("/")[0];
	return VIDEO_ID_RE.test(videoId) ? { videoId } : null;
}

/**
 * Clean VTT subtitle content to plain text
 */
function cleanVttToText(vtt: string): string {
	const lines = vtt.split("\n");
	const textLines: string[] = [];
	let lastLine = "";

	for (const line of lines) {
		// Skip WEBVTT header, timestamps, and metadata
		if (
			line.startsWith("WEBVTT") ||
			line.startsWith("Kind:") ||
			line.startsWith("Language:") ||
			line.match(/^\d{2}:\d{2}/) || // Timestamp lines
			line.match(/^[a-f0-9-]{36}$/) || // UUID cue identifiers
			line.match(/^\d+$/) || // Numeric cue identifiers
			line.includes("-->") ||
			line.trim() === ""
		) {
			continue;
		}

		// Remove inline timestamp tags like <00:00:01.520>
		let cleaned = line.replace(/<\d{2}:\d{2}:\d{2}\.\d{3}>/g, "");
		// Remove other VTT tags like <c> </c>
		cleaned = cleaned.replace(/<\/?[^>]+>/g, "");
		cleaned = cleaned.trim();

		// Skip duplicates (auto-generated captions often repeat)
		if (cleaned && cleaned !== lastLine) {
			textLines.push(cleaned);
			lastLine = cleaned;
		}
	}

	return collapseWhitespace(textLines.join(" "));
}

/** The fields of yt-dlp's `--dump-json` record the page renders. */
interface YtDlpMeta {
	title?: string;
	channel?: string;
	uploader?: string;
	description?: string;
	duration?: number;
	upload_date?: string;
	view_count?: number;
	subtitles?: Record<string, unknown[]>;
	automatic_captions?: Record<string, { ext?: string; url?: string }[]>;
}

/** Video metadata with every absent field at its empty value; `uploaded` is `YYYY-MM-DD` or empty. */
interface VideoMeta {
	title: string;
	channel: string;
	description: string;
	duration: number;
	uploaded: string;
	viewCount: number;
}

interface Transcript {
	text: string;
	source: string;
}

/**
 * Handle YouTube URLs - fetch metadata and transcript
 */
export const handleYouTube: SpecialHandler = async (
	url: string,
	timeout: number,
	userSignal?: AbortSignal,
	services?: ScrapeServices,
): Promise<RenderResult | null> => {
	throwIfCancelled(userSignal);
	const yt = parseYouTubeUrl(url);
	if (!yt) return null;

	// Scoped so the deadline timer is cleared on settle instead of staying
	// armed like a bare AbortSignal.timeout; the fence spans every fetch and
	// yt-dlp invocation in the handler.
	const handlerTimeout = scopedTimeoutSignal(timeout * 1000, userSignal);
	const signal = handlerTimeout.signal;
	try {
		const fetchedAt = new Date().toISOString();
		const notes: string[] = [];
		const videoUrl = `https://www.youtube.com/watch?v=${yt.videoId}`;

		const extracted = await extractViaParallel(url, videoUrl, fetchedAt, notes, signal, services);
		if (extracted) return extracted;

		// Ensure yt-dlp is available (auto-download if missing)
		const ytdlp = services ? await services.ensureTool("yt-dlp", { signal, silent: true }) : null;
		if (!ytdlp) {
			const cause = services ? "yt-dlp could not be installed" : "no external-tool resolver was supplied";
			return {
				url,
				finalUrl: url,
				contentType: "text/plain",
				method: "youtube-no-ytdlp",
				content: `YouTube video detected but ${cause}.`,
				fetchedAt: new Date().toISOString(),
				truncated: false,
				notes: [cause],
			};
		}

		const execOptions: ptree.ExecOptions = {
			signal,
			allowNonZero: true,
			allowAbort: true,
			stderr: "full",
			onSpawnPid: services?.spawnHook(),
		};
		const { meta, transcript } = await readVideo(ytdlp, videoUrl, execOptions, notes);

		// Only a user-initiated abort is fatal; the per-fetch time budget expiring
		// just means partial metadata/transcript, which we surface as a note.
		throwIfCancelled(userSignal);
		if (signal?.aborted) {
			notes.push("Fetch time budget exhausted; metadata/transcript may be incomplete");
		}

		const md = renderVideo(meta, yt.videoId, transcript, notes);
		return buildResult(md, { url, finalUrl: videoUrl, method: "youtube", fetchedAt, notes });
	} finally {
		handlerTimeout.cancel();
	}
};

/**
 * The video page through Parallel extract, when Parallel sits in the reader
 * chain, its key is configured and it answers with real content; otherwise
 * `null`, and yt-dlp renders the page.
 */
async function extractViaParallel(
	url: string,
	videoUrl: string,
	fetchedAt: string,
	notes: string[],
	signal: AbortSignal,
	services: ScrapeServices | undefined,
): Promise<RenderResult | null> {
	const fetchPreference = services?.fetchPreference();
	const storage = services?.credentials;
	if ((fetchPreference !== "auto" && fetchPreference !== "parallel") || !findParallelApiKey(storage)) return null;
	try {
		const parallelResult = await extractWithParallel(
			[videoUrl],
			{
				objective: "Extract the main content of this YouTube video page",
				excerpts: true,
				fullContent: false,
				signal,
			},
			storage,
		);
		const firstDocument = parallelResult.results[0];
		const content = firstDocument ? getParallelExtractContent(firstDocument) : "";
		if (content.trim().length <= 100) return null;
		return buildResult(content, {
			url,
			finalUrl: videoUrl,
			method: "parallel",
			fetchedAt,
			notes: ["Used Parallel extract for YouTube"],
		});
	} catch (error) {
		throwIfCancelled(signal);
		// Parallel extract is the better source when it works (a real transcript rather
		// than yt-dlp metadata), so its failure changes what the reader gets. yt-dlp
		// still runs, which is why this is a note and not a degrade.
		notes.push(`Parallel extract failed (${errorMessage(error)}); used yt-dlp instead`);
		return null;
	}
}

const ENGLISH_LANGUAGES = ["en", "en-US", "en-GB"];

async function readVideo(
	ytdlp: string,
	videoUrl: string,
	execOptions: ptree.ExecOptions,
	notes: string[],
): Promise<{ meta: VideoMeta; transcript: Transcript }> {
	const dir = await fs.mkdtemp(path.join(privateTempDir(), "yt-"));
	const tmpBase = path.join(dir, "video");
	try {
		// --dump-json implies simulation unless explicitly disabled. Only write the sidecar.
		const result = await ptree.exec(
			[
				ytdlp,
				"--dump-json",
				"--no-simulate",
				"--write-sub",
				"--write-auto-sub",
				"--sub-lang",
				ENGLISH_LANGUAGES.join(","),
				"--sub-format",
				"vtt",
				"--no-warnings",
				"--no-playlist",
				"--skip-download",
				"-o",
				tmpBase,
				videoUrl,
			],
			execOptions,
		);
		// A subtitle download can fail after yt-dlp has already printed valid metadata.
		let info: YtDlpMeta = {};
		if (result.stdout.trim()) {
			try {
				info = JSON.parse(result.stdout) ?? {};
			} catch (error) {
				notes.push(
					`yt-dlp metadata was not valid JSON (${errorMessage(error)}); title and channel are unavailable`,
				);
			}
		}
		const transcript = await readTranscript(info, tmpBase, execOptions.signal, notes);
		return { meta: videoMeta(info), transcript };
	} finally {
		await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

function videoMeta(meta: YtDlpMeta): VideoMeta {
	const uploadDate = meta.upload_date || "";
	return {
		title: meta.title || "YouTube Video",
		channel: meta.channel || meta.uploader || "",
		description: meta.description || "",
		duration: meta.duration || 0,
		uploaded:
			uploadDate.length === 8 ? `${uploadDate.slice(0, 4)}-${uploadDate.slice(4, 6)}-${uploadDate.slice(6, 8)}` : "",
		viewCount: meta.view_count || 0,
	};
}

async function readTranscript(
	info: YtDlpMeta,
	tmpBase: string,
	signal: AbortSignal | undefined,
	notes: string[],
): Promise<Transcript> {
	// yt-dlp writes one sidecar per language, preferring manual tracks within each language.
	const manual = ENGLISH_LANGUAGES.filter(lang => info.subtitles?.[lang]?.length);
	const readTrack = async (lang: string) => {
		const vtt = await fs.readFile(`${tmpBase}.${lang}.vtt`, "utf8").catch(() => "");
		return cleanVttToText(vtt);
	};
	for (const lang of manual) {
		const text = await readTrack(lang);
		if (text) {
			notes.push("Using manual subtitles");
			return { text, source: "manual" };
		}
	}
	for (const lang of ENGLISH_LANGUAGES) {
		const automatic = info.automatic_captions?.[lang];
		if (!Array.isArray(automatic) || !automatic.length) continue;
		let text = manual.includes(lang) ? "" : await readTrack(lang);
		// A failed manual download can leave the automatic track available only by URL.
		if (!text && manual.length) {
			const url = automatic.find(
				track => track.ext === "vtt" && track.url && tryParseUrl(track.url)?.origin === "https://www.youtube.com",
			)?.url;
			if (url) {
				const page = await loadPage(url, { signal }).catch(() => undefined);
				if (page?.ok) text = cleanVttToText(page.content);
			}
		}
		if (text) {
			notes.push("Using auto-generated captions");
			return { text, source: "auto-generated" };
		}
	}
	return { text: "", source: "" };
}

/** The page markdown; a video with no transcript adds a note saying so. */
function renderVideo(meta: VideoMeta, videoId: string, transcript: Transcript, notes: string[]): string {
	let md = `# ${meta.title}\n\n`;
	if (meta.channel) md += `**Channel:** ${meta.channel}\n`;
	if (meta.uploaded) md += `**Uploaded:** ${meta.uploaded}\n`;
	if (meta.duration > 0) md += `**Duration:** ${formatMediaDuration(meta.duration)}\n`;
	if (meta.viewCount > 0) md += `**Views:** ${formatNumber(meta.viewCount)}\n`;
	md += `**Video ID:** ${videoId}\n\n`;

	if (meta.description) {
		md += `---\n\n## Description\n\n${truncate(meta.description, 1000)}\n\n`;
	}

	if (transcript.text) {
		return `${md}---\n\n## Transcript (${transcript.source})\n\n${transcript.text}\n`;
	}
	notes.push("No subtitles/captions available");
	return `${md}---\n\n*No transcript available for this video.*\n`;
}
