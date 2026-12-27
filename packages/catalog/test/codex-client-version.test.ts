/**
 * WHY: The Codex backend silently gates `/codex/models` and `/responses` on the caller's client
 * version. `CODEX_CLIENT_VERSION` stayed at `0.169.0`, below GPT-6.3 Astra's `0.177.1` requirement,
 * so discovery omitted `gpt-6.3-astra` with no error.
 *
 * Class closed: Codex discovery and requests share one runtime-resolved version backed by an
 * offline floor >= `0.177.1`, an atomic disk cache, an explicit env override, and background npm
 * refresh, while keeping discovery authoritative when the backend omits a model.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fetchCodexModels } from "@veyyon/catalog/discovery/codex";
import { CODEX_CLIENT_VERSION } from "@veyyon/catalog/wire/codex";
import {
	__awaitCodexClientVersionRefreshForTests,
	__resetCodexClientVersionCacheForTests,
	getCodexClientVersion,
	getCodexClientVersionInfo,
} from "@veyyon/catalog/wire/codex-version";
import { compareSemver } from "@veyyon/utils/semver";

const ASTRA_MIN_VERSION = "0.177.1";
const ENV_KEY = "VEYYON_AI_CODEX_CLIENT_VERSION";

function versionGatedCodexFetch(
	seen: Array<{ queryVersion: string | null; headerVersion: string | null }>,
	options: { minAstraVersion?: string; omitAstra?: boolean } = {},
): typeof fetch {
	const minAstraVersion = options.minAstraVersion ?? ASTRA_MIN_VERSION;
	return Object.assign(
		async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
			const queryVersion = url.searchParams.get("client_version");
			const headerVersion = new Headers(init?.headers).get("version");
			seen.push({ queryVersion, headerVersion });
			const models: Array<Record<string, unknown>> = [
				{
					slug: "gpt-6.1-sol",
					display_name: "GPT-6.1 Sol",
					context_window: 272_000,
					default_reasoning_level: "medium",
					supported_reasoning_levels: ["low", "medium", "high"],
					input_modalities: ["text", "image"],
					supported_in_api: true,
				},
			];
			if (
				!options.omitAstra &&
				queryVersion !== null &&
				/^\d+\.\d+\.\d+$/.test(queryVersion) &&
				compareSemver(queryVersion, minAstraVersion) >= 0
			) {
				models.push({
					slug: "gpt-6.3-astra",
					display_name: "GPT-6.3 Astra",
					context_window: 272_000,
					default_reasoning_level: "medium",
					supported_reasoning_levels: ["low", "medium", "high", "xhigh", "max"],
					input_modalities: ["text", "image"],
					supported_in_api: true,
				});
			}
			return new Response(JSON.stringify({ models }));
		},
		{ preconnect() {} },
	);
}

describe("Codex client version resolver", () => {
	let tempDir: string;
	let cachePath: string;
	const savedEnv = process.env[ENV_KEY];

	beforeEach(() => {
		delete process.env[ENV_KEY];
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "veyyon-codex-version-"));
		cachePath = path.join(tempDir, "cache", "codex-client-version.json");
		__resetCodexClientVersionCacheForTests();
	});

	afterEach(() => {
		vi.useRealTimers();
		if (savedEnv === undefined) {
			delete process.env[ENV_KEY];
		} else {
			process.env[ENV_KEY] = savedEnv;
		}
		__resetCodexClientVersionCacheForTests();
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	it("sets the offline floor at or above GPT-6.3 Astra's required version", () => {
		expect(compareSemver(CODEX_CLIENT_VERSION, ASTRA_MIN_VERSION)).toBeGreaterThanOrEqual(0);
		expect(getCodexClientVersionInfo()).toEqual({ version: CODEX_CLIENT_VERSION, source: "pin" });
		expect(getCodexClientVersion()).toBe(CODEX_CLIENT_VERSION);
	});

	it("adopts a newer disk record, holds it steady mid-process, and refreshes stale records for the next launch", async () => {
		let nowMs = 24 * 60 * 60 * 1000;
		const fetchCalls: string[] = [];
		fs.mkdirSync(path.dirname(cachePath), { recursive: true });
		fs.writeFileSync(cachePath, JSON.stringify({ version: "0.181.2", checkedAt: 0 }));

		__resetCodexClientVersionCacheForTests({
			cachePath,
			allowDynamic: true,
			now: () => nowMs,
			fetchFn: Object.assign(
				async (input: string | URL | Request) => {
					fetchCalls.push(String(input));
					return Response.json({ version: "0.182.0" });
				},
				{ preconnect() {} },
			),
		});

		expect(getCodexClientVersionInfo()).toEqual({ version: "0.181.2", source: "cache" });
		await __awaitCodexClientVersionRefreshForTests();
		expect(fetchCalls).toEqual(["https://registry.npmjs.org/@openai/codex/latest"]);
		// Process keeps the initial resolved version so cache namespaces never drift mid-process.
		expect(getCodexClientVersionInfo()).toEqual({ version: "0.181.2", source: "cache" });
		expect(JSON.parse(fs.readFileSync(cachePath, "utf-8"))).toEqual({
			version: "0.182.0",
			checkedAt: nowMs,
		});

		// The next process starts with the refreshed record and skips refetching while fresh.
		nowMs += 60_000;
		__resetCodexClientVersionCacheForTests({
			cachePath,
			allowDynamic: true,
			now: () => nowMs,
			fetchFn: Object.assign(
				async () => {
					fetchCalls.push("unexpected");
					return Response.json({ version: "0.999.0" });
				},
				{ preconnect() {} },
			),
		});
		expect(getCodexClientVersionInfo()).toEqual({ version: "0.182.0", source: "cache" });
		await __awaitCodexClientVersionRefreshForTests();
		expect(fetchCalls).toHaveLength(1);
	});

	it("floors older or malformed disk records to the pin and ignores failed or downgrading refreshes", async () => {
		fs.mkdirSync(path.dirname(cachePath), { recursive: true });
		fs.writeFileSync(cachePath, JSON.stringify({ version: "0.169.0", checkedAt: 0 }));

		__resetCodexClientVersionCacheForTests({
			cachePath,
			allowDynamic: true,
			now: () => 10_000_000,
			fetchFn: Object.assign(async () => Response.json({ version: "0.170.0" }), { preconnect() {} }),
		});
		expect(getCodexClientVersionInfo()).toEqual({ version: CODEX_CLIENT_VERSION, source: "pin" });
		await __awaitCodexClientVersionRefreshForTests();
		// Downgrading npm payload must not overwrite the cache record.
		expect(JSON.parse(fs.readFileSync(cachePath, "utf-8"))).toEqual({ version: "0.169.0", checkedAt: 0 });

		fs.writeFileSync(cachePath, "{not-json");
		__resetCodexClientVersionCacheForTests({
			cachePath,
			allowDynamic: true,
			now: () => 10_000_000,
			fetchFn: Object.assign(async () => new Response("error", { status: 503 }), { preconnect() {} }),
		});
		expect(getCodexClientVersionInfo()).toEqual({ version: CODEX_CLIENT_VERSION, source: "pin" });
		await __awaitCodexClientVersionRefreshForTests();
		expect(fs.readFileSync(cachePath, "utf-8")).toBe("{not-json");
	});

	it("honors VEYYON_AI_CODEX_CLIENT_VERSION without touching disk or network, and ignores invalid values", async () => {
		let fetched = false;
		__resetCodexClientVersionCacheForTests({
			cachePath,
			allowDynamic: true,
			fetchFn: Object.assign(
				async () => {
					fetched = true;
					return Response.json({ version: "0.999.0" });
				},
				{ preconnect() {} },
			),
		});

		process.env[ENV_KEY] = "0.178.4";
		expect(getCodexClientVersionInfo()).toEqual({ version: "0.178.4", source: "env" });
		await __awaitCodexClientVersionRefreshForTests();
		expect(fetched).toBe(false);

		process.env[ENV_KEY] = "not-a-semver";
		expect(getCodexClientVersionInfo()).toEqual({ version: CODEX_CLIENT_VERSION, source: "pin" });
	});

	it("discovers gpt-6.3-astra against a version-gated backend and stays authoritative when omitted", async () => {
		const seen: Array<{ queryVersion: string | null; headerVersion: string | null }> = [];

		process.env[ENV_KEY] = "0.169.0";
		const oldResult = await fetchCodexModels({
			accessToken: "test-token",
			fetchFn: versionGatedCodexFetch(seen),
		});
		expect(oldResult?.models.map(model => model.id)).toEqual(["gpt-6.1-sol"]);

		delete process.env[ENV_KEY];
		const currentResult = await fetchCodexModels({
			accessToken: "test-token",
			fetchFn: versionGatedCodexFetch(seen),
		});
		expect(currentResult?.models.map(model => model.id)).toEqual(["gpt-6.1-sol", "gpt-6.3-astra"]);

		const omittedResult = await fetchCodexModels({
			accessToken: "test-token",
			fetchFn: versionGatedCodexFetch(seen, { omitAstra: true }),
		});
		expect(omittedResult?.models.map(model => model.id)).toEqual(["gpt-6.1-sol"]);

		expect(seen).toEqual([
			{ queryVersion: "0.169.0", headerVersion: "0.169.0" },
			{ queryVersion: CODEX_CLIENT_VERSION, headerVersion: CODEX_CLIENT_VERSION },
			{ queryVersion: CODEX_CLIENT_VERSION, headerVersion: CODEX_CLIENT_VERSION },
		]);
	});

	it("clears the refresh timeout timer on settle and aborts stalled fetches at the deadline", async () => {
		vi.useFakeTimers();
		let settledSignal: AbortSignal | undefined;
		__resetCodexClientVersionCacheForTests({
			cachePath,
			allowDynamic: true,
			now: () => 10_000_000,
			fetchFn: Object.assign(
				async (_input: string | URL | Request, init?: RequestInit) => {
					settledSignal = init?.signal ?? undefined;
					expect(vi.getTimerCount()).toBe(1);
					return new Response("unavailable", { status: 503 });
				},
				{ preconnect() {} },
			),
		});
		expect(getCodexClientVersionInfo()).toEqual({ version: CODEX_CLIENT_VERSION, source: "pin" });
		await __awaitCodexClientVersionRefreshForTests();
		expect(vi.getTimerCount()).toBe(0);
		vi.advanceTimersByTime(10_000);
		expect(settledSignal?.aborted).toBe(false);

		const started = Promise.withResolvers<void>();
		let stalledSignal: AbortSignal | undefined;
		__resetCodexClientVersionCacheForTests({
			cachePath,
			allowDynamic: true,
			now: () => 10_000_000,
			fetchFn: Object.assign(
				async (_input: string | URL | Request, init?: RequestInit) => {
					stalledSignal = init?.signal ?? undefined;
					started.resolve();
					const pending = Promise.withResolvers<Response>();
					init?.signal?.addEventListener("abort", () => pending.reject(init.signal?.reason), { once: true });
					return pending.promise;
				},
				{ preconnect() {} },
			),
		});
		getCodexClientVersionInfo();
		await started.promise;
		expect(vi.getTimerCount()).toBe(1);
		vi.advanceTimersByTime(4_999);
		expect(stalledSignal?.aborted).toBe(false);
		vi.advanceTimersByTime(1);
		await __awaitCodexClientVersionRefreshForTests();
		expect(stalledSignal?.aborted).toBe(true);
		expect((stalledSignal?.reason as Error | undefined)?.name).toBe("TimeoutError");
		expect(vi.getTimerCount()).toBe(0);
	});
});
