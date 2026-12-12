/**
 * Adapted from oh-my-pi d1666eedaad5, packages/catalog/src/wire/codex-version.ts.
 * Discovery and requests share one version for the process. A refresh during
 * online discovery takes effect on the next launch, never halfway through a turn.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteJson } from "@veyyon/utils/atomic-write";
import { getAgentDir } from "@veyyon/utils/dirs";
import { isBunTestRuntime } from "@veyyon/utils/env";
import { compareSemver, isReleaseVersion } from "@veyyon/utils/semver";
import { type FetchImpl, wrapFetchForExtraCa } from "@veyyon/utils/tls-fetch";
import { isRecord } from "@veyyon/utils/type-guards";
import { CODEX_CLIENT_VERSION } from "./codex";

const REFRESH_MS = 6 * 60 * 60 * 1000;

function stableVersion(data: unknown): string | undefined {
	if (!isRecord(data) || typeof data.version !== "string" || !isReleaseVersion(data.version)) return;
	return data.version;
}

/** One cache per profile. No network activity for offline catalog reads. */
export class CodexClientVersion {
	readonly version: string = CODEX_CLIENT_VERSION;
	readonly #file: string;
	#refresh?: Promise<void>;

	constructor(file: string) {
		this.#file = file;
		try {
			const record: unknown = JSON.parse(readFileSync(file, "utf8"));
			const version = stableVersion(record);
			if (!version || !isRecord(record) || typeof record.checkedAt !== "number") return;
			const age = Date.now() - record.checkedAt;
			if (age < 0 || !Number.isFinite(age) || compareSemver(version, CODEX_CLIENT_VERSION) < 0) return;
			this.version = version;
			if (age < REFRESH_MS) this.#refresh = Promise.resolve();
		} catch {
			// A missing or unreadable cache leaves the bundled version in force.
		}
	}

	refresh(fetchLatest: FetchImpl): Promise<void> {
		this.#refresh ??= this.#checkLatest(fetchLatest);
		return this.#refresh;
	}

	async #checkLatest(fetchLatest: FetchImpl): Promise<void> {
		try {
			const response = await fetchLatest("https://registry.npmjs.org/@openai/codex/latest", {
				signal: AbortSignal.timeout(5000),
				redirect: "error",
			});
			if (!response.ok) return;
			const version = stableVersion(await response.json());
			if (!version || compareSemver(version, this.version) < 0) return;
			await atomicWriteJson(this.#file, { version, checkedAt: Date.now() });
		} catch {
			// Registry availability and cache writes must never block Codex.
		}
	}
}

let current: CodexClientVersion | undefined;

export function getCodexClientVersion(): string {
	if (isBunTestRuntime()) return CODEX_CLIENT_VERSION;
	current ??= new CodexClientVersion(join(getAgentDir(), "cache", "codex-client-version.json"));
	return current.version;
}

/** Use a separate public request, never the provider's fetch wrapper or headers. */
export function refreshCodexClientVersion(): void {
	if (!current || isBunTestRuntime()) return;
	void current.refresh(wrapFetchForExtraCa(fetch));
}
