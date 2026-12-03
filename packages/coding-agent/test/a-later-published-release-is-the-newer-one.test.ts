/**
 * Update checks and installs must not downgrade the running fork. The release
 * catalog and rollback picker still show publication order, not version order.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { buildRollbackRows } from "../src/cli/rollback-cli";
import { getAllReleases, runAutoUpdate, runUpdateCommand } from "../src/cli/update-cli";
import { Settings } from "../src/config/settings";
import { checkForNewVersion } from "../src/main";
import { releaseTagUrl } from "./helpers/release-redirect";

const realFetch = globalThis.fetch;
let tempDir = "";

beforeEach(async () => {
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "veyyon-pubdate-test-"));
	await Settings.init({ inMemory: true });
});

afterEach(async () => {
	globalThis.fetch = realFetch;
	vi.restoreAllMocks();
	if (tempDir) {
		await fs.rm(tempDir, { recursive: true, force: true });
		tempDir = "";
	}
});

function stubGithubRedirect(version: string): void {
	globalThis.fetch = (async () =>
		new Response(null, {
			status: 302,
			headers: { location: releaseTagUrl(`v${version}`) },
		})) as unknown as typeof fetch;
}

describe("startup update check: checkForNewVersion", () => {
	it("does not offer published 1.8.5 when running 1.12.4", async () => {
		stubGithubRedirect("1.8.5");

		expect(await checkForNewVersion("1.12.4")).toBeUndefined();
	});
	it("offers the published release when running a local-tagged version", async () => {
		stubGithubRedirect("1.6.4");

		const release = await checkForNewVersion("1.6.3-local");

		expect(release).toEqual({ tag: "v1.6.4", version: "1.6.4" });
	});
	it("returns the published release when local and published versions have the same base", async () => {
		stubGithubRedirect("1.6.3");

		const release = await checkForNewVersion("1.6.3-local");

		expect(release).toEqual({ tag: "v1.6.3", version: "1.6.3" });
	});

	it("returns undefined when the latest release matches the running version", async () => {
		stubGithubRedirect("1.4.0");

		const release = await checkForNewVersion("1.4.0");

		expect(release).toBeUndefined();
	});
});

describe("auto-update: runAutoUpdate", () => {
	it("does not install published 1.8.5 over running 1.12.4", async () => {
		const installed: string[] = [];
		const outcome = await runAutoUpdate(
			"1.12.4",
			{ tag: "v1.8.5", version: "1.8.5" },
			path.join(tempDir, "auto-update.json"),
			() => "binary",
			async version => {
				installed.push(version);
				return { warnings: [] };
			},
		);

		expect(outcome.status).toBe("up-to-date");
		expect(installed).toEqual([]);
	});

	it("returns up-to-date when latest release is equal to running version", async () => {
		const installed: string[] = [];
		const outcome = await runAutoUpdate(
			"1.4.0",
			{ tag: "v1.4.0", version: "1.4.0" },
			path.join(tempDir, "auto-update.json"),
			() => "binary",
			async version => {
				installed.push(version);
				return { warnings: [] };
			},
		);

		expect(outcome.status).toBe("up-to-date");
		expect(installed).toEqual([]);
	});
});

describe("update command: runUpdateCommand", () => {
	it.each([
		{ force: false, check: true },
		{ force: true, check: true },
		{ force: false, check: false },
		{ force: true, check: false },
	])("neither advertises nor installs a downgrade (%j)", async opts => {
		const logs: string[] = [];
		spyOn(console, "log").mockImplementation((...args: unknown[]) => {
			logs.push(args.map(String).join(" "));
		});
		stubGithubRedirect("0.0.1");
		const installed: string[] = [];

		await runUpdateCommand(opts, async version => {
			installed.push(version);
		});

		expect(installed).toEqual([]);
		expect(logs.join("\n")).toContain("Latest published release: 0.0.1 (older than the installed version)");
		expect(logs.join("\n")).not.toContain("New version available");
	});
});

describe("release catalog: getAllReleases", () => {
	it("orders 0.0.1 published later above 1.4.0 published earlier", async () => {
		globalThis.fetch = (async () =>
			new Response(
				JSON.stringify([
					{ tag_name: "v1.4.0", published_at: "2026-08-01T00:00:00Z" },
					{ tag_name: "v0.0.1", published_at: "2026-09-01T00:00:00Z" },
				]),
				{ status: 200, headers: { "content-type": "application/json" } },
			)) as unknown as typeof fetch;

		const releases = await getAllReleases();

		expect(releases.map(r => r.version)).toEqual(["0.0.1", "1.4.0"]);
	});

	it("preserves API order for undated entries", async () => {
		globalThis.fetch = (async () =>
			new Response(JSON.stringify([{ tag_name: "v1.4.0" }, { tag_name: "v0.0.1" }]), {
				status: 200,
				headers: { "content-type": "application/json" },
			})) as unknown as typeof fetch;

		const releases = await getAllReleases();

		expect(releases.map(r => r.version)).toEqual(["1.4.0", "0.0.1"]);
	});
});

describe("rollback rows: buildRollbackRows", () => {
	const releases = [
		{ tag: "v0.0.1", version: "0.0.1", publishedAt: "2026-09-01T00:00:00Z" },
		{ tag: "v1.4.0", version: "1.4.0", publishedAt: "2026-08-01T00:00:00Z" },
		{ tag: "v1.3.0", version: "1.3.0", publishedAt: "2026-07-01T00:00:00Z" },
	];

	it("marks 0.0.1 newer than running 1.4.0 when its published date is later", () => {
		const rows = buildRollbackRows(releases, "1.4.0");
		const row001 = rows.find(r => r.version === "0.0.1");
		const row140 = rows.find(r => r.version === "1.4.0");
		const row130 = rows.find(r => r.version === "1.3.0");

		expect(row001?.newer).toBe(true);
		expect(row140?.newer).toBe(false);
		expect(row130?.newer).toBe(false);
	});

	it("never marks any release newer when the running version is absent from the catalog", () => {
		const rows = buildRollbackRows(releases, "2.0.0");

		for (const row of rows) {
			expect(row.newer).toBe(false);
		}
	});

	it("never marks a release newer when its publishedAt or the running version's publishedAt is missing", () => {
		const mixedReleases = [
			{ tag: "v0.0.1", version: "0.0.1" },
			{ tag: "v1.4.0", version: "1.4.0" },
		];
		const rows = buildRollbackRows(mixedReleases, "1.4.0");

		for (const row of rows) {
			expect(row.newer).toBe(false);
		}
	});
});
