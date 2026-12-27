/**
 * Runtime-resolved OpenAI Codex client version.
 *
 * The ChatGPT Codex backend gates `/codex/models` and `/responses` on the client version
 * without rejecting old clients (see {@link CODEX_CLIENT_VERSION}), so a stale pin
 * silently hides new SKUs such as `gpt-6.3-astra`. The effective version tracks the
 * `latest` npm dist-tag of `@openai/codex`:
 *
 * - The first read in a process loads the cached version record
 *   (`<profile>/cache/codex-client-version.json`) synchronously and holds that value
 *   for the rest of the process. Because the version keys the model-cache namespace,
 *   it must not move mid-process.
 * - When the record is missing or older than {@link REFRESH_INTERVAL_MS}, a background
 *   refresh rewrites it atomically; the next process starts with the new version.
 * - Disk and network values never drop below the offline floor {@link CODEX_CLIENT_VERSION}.
 *
 * `VEYYON_AI_CODEX_CLIENT_VERSION` pins a valid `x.y.z` version explicitly and disables
 * both the disk cache and background refresh. Under test runtimes (`BUN_ENV=test` or
 * `NODE_ENV=test`), dynamic disk/network resolution is disabled unless explicitly enabled
 * by test configuration.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { atomicWriteFile } from "@veyyon/utils/atomic-write";
import { getModelReferenceCachePath } from "@veyyon/utils/dirs";
import * as logger from "@veyyon/utils/logger";
import { withScopedTimeoutSignal } from "@veyyon/utils/scoped-timeout";
import { compareSemver } from "@veyyon/utils/semver";
import { CODEX_CLIENT_VERSION } from "./codex";

const NPM_LATEST_URL = "https://registry.npmjs.org/@openai/codex/latest";
const REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 5_000;
const SEMVER_PATTERN = /^(\d+)\.(\d+)\.(\d+)$/;

/** Where the effective Codex client version came from. */
export type CodexClientVersionSource = "env" | "cache" | "pin";

/** Non-sensitive diagnostic view of the effective Codex client version. */
export interface CodexClientVersionInfo {
	readonly version: string;
	readonly source: CodexClientVersionSource;
}

interface VersionRecord {
	version: string;
	checkedAt: number;
}

interface ResolverTestOverrides {
	cachePath?: string;
	fetchFn?: typeof fetch;
	now?: () => number;
	allowDynamic?: boolean;
}

let resolvedInfo: CodexClientVersionInfo | null = null;
let refreshStarted = false;
let refreshInFlight: Promise<void> | null = null;
let testOverrides: ResolverTestOverrides | null = null;

function defaultCachePath(): string {
	return path.join(path.dirname(getModelReferenceCachePath()), "codex-client-version.json");
}

function activeCachePath(): string {
	return testOverrides?.cachePath ?? defaultCachePath();
}

function activeNow(): number {
	return testOverrides?.now ? testOverrides.now() : Date.now();
}

function activeFetch(): typeof fetch {
	return testOverrides?.fetchFn ?? globalThis.fetch;
}

function readEnvOverride(): string | undefined {
	const raw = process.env.VEYYON_AI_CODEX_CLIENT_VERSION?.trim();
	if (!raw) return undefined;
	if (!SEMVER_PATTERN.test(raw)) {
		logger.debug("ignoring invalid VEYYON_AI_CODEX_CLIENT_VERSION override", { value: raw });
		return undefined;
	}
	return raw;
}

function isDynamicResolutionDisabled(): boolean {
	if (readEnvOverride() !== undefined) return true;
	if (testOverrides?.allowDynamic === true) return false;
	return process.env.BUN_ENV === "test" || process.env.NODE_ENV === "test";
}

function resolveFromCandidate(candidate: string | undefined): CodexClientVersionInfo {
	if (!candidate || !SEMVER_PATTERN.test(candidate)) {
		return { version: CODEX_CLIENT_VERSION, source: "pin" };
	}
	if (compareSemver(candidate, CODEX_CLIENT_VERSION) > 0) {
		return { version: candidate, source: "cache" };
	}
	return { version: CODEX_CLIENT_VERSION, source: "pin" };
}

function readRecord(cachePath: string): VersionRecord | null {
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(cachePath, "utf-8"));
		if (typeof parsed !== "object" || parsed === null) return null;
		const version = Reflect.get(parsed, "version");
		const checkedAt = Reflect.get(parsed, "checkedAt");
		if (typeof version !== "string" || !SEMVER_PATTERN.test(version)) return null;
		if (typeof checkedAt !== "number" || !Number.isFinite(checkedAt)) return null;
		return { version, checkedAt };
	} catch {
		return null;
	}
}

async function refreshRecord(cachePath: string): Promise<void> {
	try {
		const data: unknown = await withScopedTimeoutSignal(FETCH_TIMEOUT_MS, async signal => {
			const response = await activeFetch()(NPM_LATEST_URL, {
				headers: { Accept: "application/json" },
				signal,
			});
			if (!response.ok) return undefined;
			return await response.json();
		});
		const version = typeof data === "object" && data !== null ? Reflect.get(data, "version") : undefined;
		if (typeof version !== "string" || !SEMVER_PATTERN.test(version)) return;
		if (compareSemver(version, CODEX_CLIENT_VERSION) < 0) return;
		const record: VersionRecord = { version, checkedAt: activeNow() };
		fs.mkdirSync(path.dirname(cachePath), { recursive: true });
		await atomicWriteFile(cachePath, JSON.stringify(record), { fsync: false });
	} catch (error) {
		logger.debug("codex client version refresh failed", { error: String(error) });
	}
}

/**
 * Effective Codex client version and its source (`env`, `cache`, or `pin`).
 * Contains no credentials or account identifiers, so it is safe for diagnostics.
 */
export function getCodexClientVersionInfo(): CodexClientVersionInfo {
	const override = readEnvOverride();
	if (override !== undefined) {
		return { version: override, source: "env" };
	}
	if (resolvedInfo !== null) {
		return resolvedInfo;
	}
	if (isDynamicResolutionDisabled()) {
		resolvedInfo = { version: CODEX_CLIENT_VERSION, source: "pin" };
		logger.debug("codex client version resolved", { version: resolvedInfo.version, source: resolvedInfo.source });
		return resolvedInfo;
	}
	const cachePath = activeCachePath();
	const record = readRecord(cachePath);
	resolvedInfo = resolveFromCandidate(record?.version);
	logger.debug("codex client version resolved", { version: resolvedInfo.version, source: resolvedInfo.source });
	if (!refreshStarted && (!record || activeNow() - record.checkedAt > REFRESH_INTERVAL_MS)) {
		refreshStarted = true;
		refreshInFlight = refreshRecord(cachePath);
	}
	return resolvedInfo;
}

/**
 * Effective Codex client version to send on discovery/request wires and to key the model cache:
 * `VEYYON_AI_CODEX_CLIENT_VERSION` -> cached npm release (when newer than pin) -> {@link CODEX_CLIENT_VERSION}.
 * Stable for the lifetime of the process unless overridden by env.
 */
export function getCodexClientVersion(): string {
	return getCodexClientVersionInfo().version;
}

/** Test-only: reset memoized version state and optionally inject test overrides. */
export function __resetCodexClientVersionCacheForTests(overrides?: ResolverTestOverrides): void {
	resolvedInfo = null;
	refreshStarted = false;
	refreshInFlight = null;
	testOverrides = overrides ?? null;
}

/** Test-only: wait for any background npm version refresh started by the last read. */
export function __awaitCodexClientVersionRefreshForTests(): Promise<void> {
	return refreshInFlight ?? Promise.resolve();
}
