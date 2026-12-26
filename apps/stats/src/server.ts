import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent, privateTempDir } from "@veyyon/utils";
import { type HostTelemetryOptions, type ResolvedHttpRoute, traceHttpRequest } from "@veyyon/utils/request-telemetry";
import { $ } from "bun";
import {
	getBehaviorDashboardStats,
	getCostDashboardStats,
	getDashboardStats,
	getModelDashboardStats,
	getOverviewStats,
	getRecentErrors,
	getRecentRequests,
	getRequestDetails,
	getToolDashboardStats,
	getTotalMessageCount,
	syncAllSessions,
} from "./aggregator";
import { closeDb } from "./db";
import { decodeEmbeddedClientArchive } from "./embedded-client";
import embeddedClientArchiveTxt from "./embedded-client.generated.txt";

const EMBEDDED_CLIENT_ARCHIVE = decodeEmbeddedClientArchive(embeddedClientArchiveTxt);

const CLIENT_DIR = path.join(import.meta.dir, "client");
const STATIC_DIR = path.join(import.meta.dir, "..", "dist", "client");
const IS_BUN_COMPILED =
	Boolean(process.env.VEYYON_COMPILED || Bun.env.VEYYON_COMPILED) ||
	import.meta.url.includes("$bunfs") ||
	import.meta.url.includes("~BUN") ||
	import.meta.url.includes("%7EBUN");
// The prepacked bundle (coding-agent dist/cli.js) constant-folds
// process.env.VEYYON_BUNDLED at build time. Like compiled binaries, it ships no
// dashboard sources or prebuilt dist/client next to the bundle, so the
// embedded archive is the only viable asset source.
const IS_PREBUILT = IS_BUN_COMPILED || Boolean(process.env.VEYYON_BUNDLED || Bun.env.VEYYON_BUNDLED);
const USE_EMBEDDED_CLIENT = EMBEDDED_CLIENT_ARCHIVE !== null || IS_PREBUILT;

// The extracted dashboard is served to the browser, so it is extracted into the user's private temp directory:
// under a shared name another account could place its own `index.html` there first.
const EMBEDDED_CLIENT_SUBDIR = "stats-client";
let embeddedClientDirPromise: Promise<string> | null = null;

function sanitizeArchivePath(archivePath: string): string | null {
	const normalized = archivePath.replaceAll("\\", "/").replace(/^\.\//, "");
	if (!normalized || normalized === ".") return null;
	if (normalized.includes("..") || path.isAbsolute(normalized)) return null;
	return normalized;
}

async function extractEmbeddedClientArchive(archiveBytes: Buffer, outputDir: string): Promise<void> {
	const archive = new Bun.Archive(archiveBytes);
	const files = await archive.files();
	const extractRoot = path.resolve(outputDir);

	for (const [archivePath, file] of files) {
		const sanitizedPath = sanitizeArchivePath(archivePath);
		if (!sanitizedPath) continue;
		const destinationPath = path.resolve(extractRoot, sanitizedPath);
		if (!destinationPath.startsWith(extractRoot + path.sep)) {
			throw new Error(`Archive entry escapes extraction directory: ${archivePath}`);
		}
		await Bun.write(destinationPath, file);
	}
}

async function getEmbeddedClientDir(): Promise<string> {
	if (!USE_EMBEDDED_CLIENT) return STATIC_DIR;
	if (embeddedClientDirPromise) return embeddedClientDirPromise;

	if (!EMBEDDED_CLIENT_ARCHIVE) {
		throw new Error(
			"Embedded stats client bundle missing. Rebuild the veyyon binary or npm bundle with embedded stats assets.",
		);
	}

	embeddedClientDirPromise = (async () => {
		const bundleHash = Bun.hash(EMBEDDED_CLIENT_ARCHIVE).toString(16);
		const outputDir = path.join(privateTempDir(), EMBEDDED_CLIENT_SUBDIR, bundleHash);
		const markerPath = path.join(outputDir, "index.html");
		try {
			const marker = await fs.stat(markerPath);
			if (marker.isFile()) return outputDir;
		} catch {}

		await fs.rm(outputDir, { recursive: true, force: true });
		await fs.mkdir(outputDir, { recursive: true });
		await extractEmbeddedClientArchive(EMBEDDED_CLIENT_ARCHIVE, outputDir);
		return outputDir;
	})();

	return embeddedClientDirPromise;
}

async function getLatestMtime(dir: string): Promise<number> {
	let entries: Dirent[];
	try {
		entries = await fs.readdir(dir, { withFileTypes: true });
	} catch (err) {
		// Tolerate missing source trees (e.g. installs without the dashboard
		// sources); the caller falls back to prebuilt assets or a clear build
		// failure instead of crashing on the scan.
		if (isEnoent(err)) return 0;
		throw err;
	}

	const promises = [];
	for (const entry of entries) {
		const fullPath = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			promises.push(getLatestMtime(fullPath));
		} else if (entry.isFile()) {
			promises.push(fs.stat(fullPath).then(stats => stats.mtimeMs));
		}
	}

	let latest = 0;
	await Promise.allSettled(promises).then(results => {
		for (const result of results) {
			if (result.status === "fulfilled") {
				latest = Math.max(latest, result.value);
			}
		}
	});
	return latest;
}

const ensureClientBuild = async () => {
	if (USE_EMBEDDED_CLIENT) return;
	const indexPath = path.join(STATIC_DIR, "index.html");
	const cssPath = path.join(STATIC_DIR, "styles.css");
	const clientSourceMtime = await getLatestMtime(CLIENT_DIR);
	const tailwindConfigPath = path.join(import.meta.dir, "..", "tailwind.config.js");
	let tailwindConfigMtime = 0;
	try {
		const tailwindConfigStats = await fs.stat(tailwindConfigPath);
		tailwindConfigMtime = tailwindConfigStats.mtimeMs;
	} catch {}
	const sourceMtime = Math.max(clientSourceMtime, tailwindConfigMtime);
	let shouldBuild = true;
	try {
		const [indexStats, cssStats] = await Promise.all([fs.stat(indexPath), fs.stat(cssPath)]);
		if (
			indexStats.isFile() &&
			cssStats.isFile() &&
			indexStats.mtimeMs >= sourceMtime &&
			cssStats.mtimeMs >= sourceMtime
		) {
			shouldBuild = false;
		}
	} catch {
		shouldBuild = true;
	}

	if (!shouldBuild) return;

	await fs.rm(STATIC_DIR, { recursive: true, force: true });

	console.log("Building stats client...");
	const packageRoot = path.join(import.meta.dir, "..");
	const buildResult = await $`bun run build.ts`.cwd(packageRoot).quiet().nothrow();
	if (buildResult.exitCode !== 0) {
		const output = buildResult.text().trim();
		const details = output ? `\n${output}` : "";
		throw new Error(`Failed to build stats client (exit ${buildResult.exitCode})${details}`);
	}
};

/** One JSON read per stats route; every one takes the `range` query and answers the whole value. */
const RANGE_READS: Record<string, (range: string | null) => Promise<unknown>> = {
	"/api/stats": getDashboardStats,
	"/api/stats/overview": getOverviewStats,
	"/api/stats/model-dashboard": getModelDashboardStats,
	"/api/stats/costs": getCostDashboardStats,
	"/api/stats/behavior": getBehaviorDashboardStats,
	"/api/stats/tools": getToolDashboardStats,
	"/api/stats/models": async range => (await getDashboardStats(range)).byModel,
	"/api/stats/folders": async range => (await getDashboardStats(range)).byFolder,
	"/api/stats/timeseries": async range => (await getDashboardStats(range)).timeSeries,
};

/** The two `limit`-bounded reads, the only routes that read a second query parameter. */
const LIMIT_READS: Record<string, (limit: number | undefined) => Promise<unknown>> = {
	"/api/stats/recent": getRecentRequests,
	"/api/stats/errors": getRecentErrors,
};

/**
 * Handle API requests.
 */
async function handleApi(req: Request): Promise<Response> {
	const url = new URL(req.url);
	const path = url.pathname;

	// Stats reads are DB-only; explicit /api/sync does the expensive session scan.
	const rangeRead = Object.hasOwn(RANGE_READS, path) ? RANGE_READS[path] : undefined;
	if (rangeRead) return Response.json(await rangeRead(url.searchParams.get("range")));

	const limitRead = Object.hasOwn(LIMIT_READS, path) ? LIMIT_READS[path] : undefined;
	if (limitRead) {
		const limit = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
		return Response.json(await limitRead(Number.isNaN(limit) ? undefined : limit));
	}

	if (path.startsWith("/api/request/")) return handleRequestDetails(path);

	if (path === "/api/sync") {
		const result = await syncAllSessions();
		const count = await getTotalMessageCount();
		return Response.json({ ...result, totalMessages: count });
	}

	return new Response("Not Found", { status: 404 });
}

/** `GET /api/request/<id>`: the stored request whose id is the last path segment. */
async function handleRequestDetails(path: string): Promise<Response> {
	const parsedId = Number.parseInt(path.slice(path.lastIndexOf("/") + 1), 10);
	if (Number.isNaN(parsedId)) return new Response("Bad Request", { status: 400 });
	const details = await getRequestDetails(parsedId);
	if (!details) return new Response("Not Found", { status: 404 });
	return Response.json(details);
}

function withinRoot(root: string, candidate: string): boolean {
	return candidate === root || candidate.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

async function serveStaticFile(root: string, candidate: string): Promise<Response | undefined> {
	try {
		const file = await fs.realpath(candidate);
		if (!withinRoot(root, file)) return new Response("Forbidden", { status: 403 });
		if ((await fs.stat(file)).isFile()) return new Response(Bun.file(file));
		return new Response("Not Found", { status: 404 });
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
}

export async function handleStatic(staticDir: string, requestPath: string): Promise<Response> {
	let decoded: string;
	try {
		decoded = decodeURIComponent(requestPath);
	} catch {
		return new Response("Bad Request", { status: 400 });
	}
	if (decoded.includes("\0")) return new Response("Bad Request", { status: 400 });

	const root = await fs.realpath(path.resolve(staticDir));
	const relativePath = decoded.replaceAll("\\", "/").replace(/^\/+/, "");
	const candidate = path.resolve(root, relativePath);
	if (!withinRoot(root, candidate)) return new Response("Forbidden", { status: 403 });

	if (candidate !== root) {
		const response = await serveStaticFile(root, candidate);
		if (response) return response;
	}
	// The SPA entry point must pass the same checks as a requested asset.
	return (await serveStaticFile(root, path.join(root, "index.html"))) ?? new Response("Not Found", { status: 404 });
}

function resolveStatsRoute(pathname: string): ResolvedHttpRoute {
	if (Object.hasOwn(RANGE_READS, pathname) || Object.hasOwn(LIMIT_READS, pathname)) {
		return { route: pathname, routeKind: "stats_api" };
	}
	if (pathname.startsWith("/api/request/")) return { route: "/api/request/:id", routeKind: "request_details" };
	if (pathname === "/api/sync") return { route: "/api/sync", routeKind: "sync" };
	if (pathname.startsWith("/api/")) return { route: "/api/*", routeKind: "not_found" };
	return { route: "/*", routeKind: "static" };
}

/**
 * Start the HTTP server.
 */
export async function startServer(
	port = 3847,
	telemetry?: HostTelemetryOptions,
): Promise<{ port: number; stop: (closeActiveConnections?: boolean) => void }> {
	await ensureClientBuild();

	const handleStatsRequest = (req: Request): Promise<Response> =>
		traceHttpRequest(
			{
				service: telemetry?.service ?? "veyyon-stats",
				serviceVersion: telemetry?.serviceVersion,
				environment: telemetry?.environment,
				tracerName: telemetry?.tracerName,
				tracer: telemetry?.tracer,
				onRequestComplete: telemetry?.onRequestComplete,
				resolveRoute: (_request, url) => resolveStatsRoute(url.pathname),
			},
			req,
			async () => {
				const url = new URL(req.url);
				const path = url.pathname;

				// CORS headers for local development
				const corsHeaders = {
					"Access-Control-Allow-Origin": "*",
					"Access-Control-Allow-Methods": "GET, POST, OPTIONS",
					"Access-Control-Allow-Headers": "Content-Type, traceparent, tracestate",
				};

				if (req.method === "OPTIONS") {
					return new Response(null, { headers: corsHeaders });
				}

				try {
					let response: Response;

					if (path.startsWith("/api/")) {
						response = await handleApi(req);
					} else {
						response = await handleStatic(await getEmbeddedClientDir(), path);
					}

					// Add CORS headers to all responses
					const headers = new Headers(response.headers);
					for (const [key, value] of Object.entries(corsHeaders)) {
						headers.set(key, value);
					}

					return new Response(response.body, {
						status: response.status,
						headers,
					});
				} catch (error) {
					console.error("Server error:", error);
					return Response.json(
						{ error: error instanceof Error ? error.message : "Unknown error" },
						{ status: 500, headers: corsHeaders },
					);
				}
			},
		);

	const server = Bun.serve({
		port,
		fetch: handleStatsRequest,
	});

	return {
		port: server.port ?? port,
		stop: (closeActiveConnections = true) => {
			server.stop(closeActiveConnections);
			closeDb();
		},
	};
}
