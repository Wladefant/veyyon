/**
 * Behavioral coverage for `veyyon plugin upgrade` across marketplace, npm, and
 * git-installed plugins.
 *
 * Drives `runPluginCommand({ action: "upgrade", ... })` against isolated temp
 * directories for both the marketplace registries (user + project scopes) and
 * the npm/git plugin store, stubbing only path getters, `Bun.spawn` for `bun`
 * commands, stdio capture, and `process.exit`.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { runPluginCommand } from "@veyyon/coding-agent/cli/plugin-cli";
import { PluginManager } from "@veyyon/coding-agent/extensibility/plugins";
import { initTheme } from "@veyyon/coding-agent/theme/theme";
import * as piUtils from "@veyyon/utils";
import { removeWithRetries } from "@veyyon/utils";
import type { Subprocess } from "bun";

const realBunSpawn = Bun.spawn;

function textStream(text: string): ReadableStream<Uint8Array> {
	const body = new Response(text).body;
	if (!body) throw new Error("Failed to create response stream");
	return body;
}

function emptyStream(): ReadableStream<Uint8Array> {
	return textStream("");
}

function mockBunSpawn(handle: (cmd: string[]) => Subprocess): void {
	vi.spyOn(Bun, "spawn").mockImplementation(((first: unknown, options?: unknown) => {
		if (!Array.isArray(first) || first[0] !== "bun") {
			return (realBunSpawn as unknown as (cmd: unknown, options?: unknown) => Subprocess)(first, options);
		}
		return handle(first as string[]);
	}) as typeof Bun.spawn);
}

interface MarketplaceFixture {
	readonly name: string;
	readonly srcDir: string;
	readonly catalogPath: string;
}

describe("plugin upgrade handles marketplace, npm, and git plugins", () => {
	let tmpRoot: string;
	let configRoot: string;
	let pluginsDir: string;
	let pluginsNodeModules: string;
	let pluginsPkgJson: string;
	let pluginsLockfile: string;
	let projectDir: string;
	let out: string[];
	let err: string[];

	async function writeMarketplacePlugin(marketSrc: string, pluginName: string, version: string): Promise<void> {
		const pluginDir = path.join(marketSrc, "plugins", pluginName);
		await fs.mkdir(path.join(pluginDir, ".claude-plugin"), { recursive: true });
		await fs.writeFile(
			path.join(pluginDir, "package.json"),
			JSON.stringify({ name: pluginName, version, veyyon: { extensions: [] } }),
		);
		await fs.writeFile(
			path.join(pluginDir, ".claude-plugin", "plugin.json"),
			JSON.stringify({ name: pluginName, version }),
		);
	}

	async function writeMarketplaceCatalog(
		fixture: MarketplaceFixture,
		plugins: Array<{ name: string; version: string }>,
	): Promise<void> {
		const catalog = JSON.stringify({
			name: fixture.name,
			owner: { name: "Test Author", email: "test@example.com" },
			plugins: plugins.map(p => ({ name: p.name, source: `./plugins/${p.name}`, version: p.version })),
		});
		await fs.mkdir(path.join(fixture.srcDir, ".claude-plugin"), { recursive: true });
		await fs.writeFile(path.join(fixture.srcDir, ".claude-plugin", "marketplace.json"), catalog);
		await fs.mkdir(path.dirname(fixture.catalogPath), { recursive: true });
		await fs.writeFile(fixture.catalogPath, catalog);
	}

	async function seedMarketplaces(
		specs: Array<{ name: string; plugins: Array<{ name: string; version: string }> }>,
	): Promise<MarketplaceFixture[]> {
		const fixtures: MarketplaceFixture[] = [];
		const entries: Array<Record<string, string>> = [];
		for (const spec of specs) {
			const srcDir = path.join(tmpRoot, `market-${spec.name}`);
			const catalogPath = path.join(pluginsDir, "cache", "marketplaces", spec.name, "marketplace.json");
			const fixture: MarketplaceFixture = { name: spec.name, srcDir, catalogPath };
			for (const plugin of spec.plugins) {
				await writeMarketplacePlugin(srcDir, plugin.name, plugin.version);
			}
			await writeMarketplaceCatalog(fixture, spec.plugins);
			fixtures.push(fixture);
			entries.push({
				name: spec.name,
				sourceType: "local",
				sourceUri: srcDir,
				catalogPath,
				addedAt: "2026-01-01T00:00:00.000Z",
				updatedAt: "2026-01-01T00:00:00.000Z",
			});
		}
		await fs.writeFile(
			path.join(configRoot, "marketplaces.json"),
			JSON.stringify({ version: 1, marketplaces: entries }, null, 2),
		);
		return fixtures;
	}

	beforeAll(async () => {
		await initTheme();
	});

	beforeEach(async () => {
		tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "veyyon-plugin-upgrade-"));
		configRoot = path.join(tmpRoot, "config");
		pluginsDir = path.join(tmpRoot, "plugins");
		pluginsNodeModules = path.join(pluginsDir, "node_modules");
		pluginsPkgJson = path.join(pluginsDir, "package.json");
		pluginsLockfile = path.join(tmpRoot, "veyyon-plugins.lock.json");
		projectDir = path.join(tmpRoot, "project");

		await fs.mkdir(configRoot, { recursive: true });
		await fs.mkdir(pluginsNodeModules, { recursive: true });
		await fs.mkdir(projectDir, { recursive: true });

		vi.spyOn(piUtils, "getConfigRootDir").mockReturnValue(configRoot);
		vi.spyOn(piUtils, "getPluginsDir").mockReturnValue(pluginsDir);
		vi.spyOn(piUtils, "getPluginsNodeModules").mockReturnValue(pluginsNodeModules);
		vi.spyOn(piUtils, "getPluginsPackageJson").mockReturnValue(pluginsPkgJson);
		vi.spyOn(piUtils, "getPluginsLockfile").mockReturnValue(pluginsLockfile);
		vi.spyOn(piUtils, "getProjectDir").mockReturnValue(projectDir);
		vi.spyOn(piUtils, "getProjectPluginOverridesPath").mockReturnValue(path.join(tmpRoot, "plugin-overrides.json"));

		out = [];
		err = [];
		vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
			out.push(stripVTControlCharacters(args.join(" ")));
		});
		vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
			err.push(stripVTControlCharacters(args.join(" ")));
		});
		vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
			throw new Error(`process.exit(${code}): ${err.join(" | ")}`);
		}) as (code?: number) => never);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await removeWithRetries(tmpRoot);
	});

	test("upgrades a git-installed plugin by bare name with --json and preserves disabled state", async () => {
		await fs.writeFile(
			pluginsPkgJson,
			JSON.stringify(
				{ name: "veyyon-plugins", private: true, dependencies: { "ida-mcp": "github:HexRaysSA/ida-mcp#latest" } },
				null,
				2,
			),
		);
		const seedDir = path.join(pluginsNodeModules, "ida-mcp");
		await fs.mkdir(seedDir, { recursive: true });
		await fs.writeFile(path.join(seedDir, "package.json"), JSON.stringify({ name: "ida-mcp", version: "1.0.0" }));
		await fs.writeFile(
			pluginsLockfile,
			JSON.stringify({
				plugins: { "ida-mcp": { version: "1.0.0", enabledFeatures: ["disasm"], enabled: false } },
				settings: {},
			}),
		);
		const cacheDir = path.join(tmpRoot, "bun-cache");
		await fs.mkdir(cacheDir);

		const spawned: string[][] = [];
		mockBunSpawn(cmd => {
			spawned.push([...cmd]);
			const stdout = cmd[1] === "pm" ? textStream(`${cacheDir}\n`) : emptyStream();
			const prepare =
				cmd[1] === "update"
					? fs.writeFile(
							path.join(seedDir, "package.json"),
							JSON.stringify({
								name: "ida-mcp",
								version: "2.1.0",
								veyyon: { features: { disasm: {}, decompile: {} } },
							}),
						)
					: Promise.resolve();
			return { pid: 1, stdout, stderr: emptyStream(), exited: prepare.then(() => 0) } as Subprocess;
		});

		await runPluginCommand({ action: "upgrade", args: ["ida-mcp"], flags: { json: true, force: true } });

		expect(spawned).toEqual([
			["bun", "install", "github:HexRaysSA/ida-mcp#latest"],
			["bun", "pm", "cache"],
			["bun", "update", "ida-mcp"],
		]);
		expect(JSON.parse(out.join("\n"))).toEqual({
			upgraded: "ida-mcp",
			from: "1.0.0",
			to: "2.1.0",
		});
		const lock = JSON.parse(await fs.readFile(pluginsLockfile, "utf8"));
		expect(lock.plugins["ida-mcp"]).toEqual({
			version: "2.1.0",
			enabledFeatures: ["disasm"],
			enabled: false,
		});
	});

	test("upgrades a scoped npm plugin by name and warns when --scope project is passed", async () => {
		await fs.writeFile(
			pluginsPkgJson,
			JSON.stringify({ name: "veyyon-plugins", private: true, dependencies: { "@acme/exa": "^1.0.0" } }, null, 2),
		);
		const seedDir = path.join(pluginsNodeModules, "@acme", "exa");
		await fs.mkdir(seedDir, { recursive: true });
		await fs.writeFile(path.join(seedDir, "package.json"), JSON.stringify({ name: "@acme/exa", version: "1.0.0" }));
		await fs.writeFile(
			pluginsLockfile,
			JSON.stringify({
				plugins: { "@acme/exa": { version: "1.0.0", enabledFeatures: null, enabled: true } },
				settings: {},
			}),
		);

		const spawned: string[][] = [];
		mockBunSpawn(cmd => {
			spawned.push([...cmd]);
			const prepare = fs.writeFile(
				path.join(seedDir, "package.json"),
				JSON.stringify({ name: "@acme/exa", version: "1.2.0" }),
			);
			return { pid: 1, stdout: emptyStream(), stderr: emptyStream(), exited: prepare.then(() => 0) } as Subprocess;
		});

		await runPluginCommand({ action: "upgrade", args: ["@acme/exa"], flags: { scope: "project" } });

		expect(spawned).toEqual([["bun", "install", "@acme/exa"]]);
		expect(err.join("\n")).toContain("--scope is only supported for marketplace plugins");
		expect(out.join("\n")).toContain("Upgraded @acme/exa from 1.0.0 to 1.2.0");
	});

	test("resolves a bare marketplace plugin name and honors --scope and --json", async () => {
		const [mkt] = await seedMarketplaces([{ name: "official", plugins: [{ name: "hello", version: "1.0.0" }] }]);
		await runPluginCommand({ action: "install", args: ["hello@official"], flags: { scope: "user" } });
		await runPluginCommand({ action: "install", args: ["hello@official"], flags: { scope: "project" } });
		out = [];
		err = [];

		await writeMarketplacePlugin(mkt.srcDir, "hello", "1.5.0");
		await writeMarketplaceCatalog(mkt, [{ name: "hello", version: "1.5.0" }]);

		await runPluginCommand({ action: "upgrade", args: ["hello"], flags: { scope: "project", json: true } });

		expect(JSON.parse(out.join("\n"))).toEqual({
			upgraded: "hello@official",
			scope: "project",
			version: "1.5.0",
		});

		out = [];
		await runPluginCommand({ action: "upgrade", args: ["hello@official"], flags: { json: true } });
		expect(JSON.parse(out.join("\n"))).toEqual({
			upgraded: "hello@official",
			entries: [
				{ scope: "project", version: "1.5.0" },
				{ scope: "user", version: "1.5.0" },
			],
		});
	});

	test("reports ambiguity for a bare name installed from multiple marketplaces and disambiguates with --scope", async () => {
		const [mktA, mktB] = await seedMarketplaces([
			{ name: "market-a", plugins: [{ name: "shared", version: "1.0.0" }] },
			{ name: "market-b", plugins: [{ name: "shared", version: "1.0.0" }] },
		]);
		await runPluginCommand({ action: "install", args: ["shared@market-a"], flags: { scope: "user" } });
		await runPluginCommand({ action: "install", args: ["shared@market-b"], flags: { scope: "project" } });
		out = [];
		err = [];

		await expect(runPluginCommand({ action: "upgrade", args: ["shared"], flags: {} })).rejects.toThrow(
			"process.exit(1)",
		);
		expect(err.join("\n")).toContain("shared is installed from 2 marketplaces");
		expect(err.join("\n")).toContain("shared@market-a");
		expect(err.join("\n")).toContain("shared@market-b");

		out = [];
		err = [];
		await writeMarketplacePlugin(mktB.srcDir, "shared", "2.0.0");
		await writeMarketplaceCatalog(mktB, [{ name: "shared", version: "2.0.0" }]);
		await writeMarketplacePlugin(mktA.srcDir, "shared", "1.1.0");
		await writeMarketplaceCatalog(mktA, [{ name: "shared", version: "1.1.0" }]);

		await runPluginCommand({ action: "upgrade", args: ["shared"], flags: { scope: "project", json: true } });
		expect(JSON.parse(out.join("\n"))).toEqual({
			upgraded: "shared@market-b",
			scope: "project",
			version: "2.0.0",
		});
	});

	test("fails clearly when upgrading a missing plugin or a locally linked plugin", async () => {
		await expect(runPluginCommand({ action: "upgrade", args: ["ghost-plugin"], flags: {} })).rejects.toThrow(
			"process.exit(1)",
		);
		expect(err.join("\n")).toContain("Failed to upgrade ghost-plugin: ghost-plugin is not installed");

		await fs.writeFile(
			pluginsLockfile,
			JSON.stringify({
				plugins: { "local-dev": { version: "0.1.0", enabledFeatures: null, enabled: true } },
				settings: {},
			}),
		);
		err = [];

		await expect(runPluginCommand({ action: "upgrade", args: ["local-dev"], flags: {} })).rejects.toThrow(
			"process.exit(1)",
		);
		expect(err.join("\n")).toContain("local-dev is linked from a local path");
	});

	test("upgrade-all upgrades marketplace, npm, and git plugins together while skipping linked plugins", async () => {
		const [mkt] = await seedMarketplaces([{ name: "official", plugins: [{ name: "hello", version: "1.0.0" }] }]);
		await runPluginCommand({ action: "install", args: ["hello@official"], flags: { scope: "user" } });
		await writeMarketplacePlugin(mkt.srcDir, "hello", "1.1.0");
		await writeMarketplaceCatalog(mkt, [{ name: "hello", version: "1.1.0" }]);

		await fs.writeFile(
			pluginsLockfile,
			JSON.stringify({
				plugins: { "local-dev": { version: "0.1.0", enabledFeatures: null, enabled: true } },
				settings: {},
			}),
		);

		await fs.writeFile(
			pluginsPkgJson,
			JSON.stringify(
				{
					name: "veyyon-plugins",
					private: true,
					dependencies: {
						"@acme/npm-plug": "^1.0.0",
						"git-plug": "github:acme/git-plug#main",
						"local-dep": "file:../local-dep",
						"local-rel": "../local-rel",
					},
				},
				null,
				2,
			),
		);
		const npmDir = path.join(pluginsNodeModules, "@acme", "npm-plug");
		const gitDir = path.join(pluginsNodeModules, "git-plug");
		await fs.mkdir(npmDir, { recursive: true });
		await fs.mkdir(gitDir, { recursive: true });
		await fs.writeFile(
			path.join(npmDir, "package.json"),
			JSON.stringify({ name: "@acme/npm-plug", version: "1.0.0" }),
		);
		await fs.writeFile(path.join(gitDir, "package.json"), JSON.stringify({ name: "git-plug", version: "0.5.0" }));
		const cacheDir = path.join(tmpRoot, "bun-cache");
		await fs.mkdir(cacheDir);

		mockBunSpawn(cmd => {
			if (cmd[1] === "pm") {
				return {
					pid: 1,
					stdout: textStream(`${cacheDir}\n`),
					stderr: emptyStream(),
					exited: Promise.resolve(0),
				} as Subprocess;
			}
			if (cmd[1] === "install" && cmd[2] === "@acme/npm-plug") {
				const prepare = fs.writeFile(
					path.join(npmDir, "package.json"),
					JSON.stringify({ name: "@acme/npm-plug", version: "1.3.0" }),
				);
				return {
					pid: 1,
					stdout: emptyStream(),
					stderr: emptyStream(),
					exited: prepare.then(() => 0),
				} as Subprocess;
			}
			if (cmd[1] === "update" && cmd[2] === "git-plug") {
				const prepare = fs.writeFile(
					path.join(gitDir, "package.json"),
					JSON.stringify({ name: "git-plug", version: "0.6.0" }),
				);
				return {
					pid: 1,
					stdout: emptyStream(),
					stderr: emptyStream(),
					exited: prepare.then(() => 0),
				} as Subprocess;
			}
			return { pid: 1, stdout: emptyStream(), stderr: emptyStream(), exited: Promise.resolve(0) } as Subprocess;
		});

		out = [];
		err = [];
		await runPluginCommand({ action: "upgrade", args: [], flags: { json: true } });

		expect(JSON.parse(out.join("\n"))).toEqual({
			marketplace: [{ pluginId: "hello@official", scope: "user", from: "1.0.0", to: "1.1.0" }],
			npm: [
				{ name: "@acme/npm-plug", from: "1.0.0", to: "1.3.0" },
				{ name: "git-plug", from: "0.5.0", to: "0.6.0" },
			],
			failed: [],
		});
	});

	test("upgrade-all reports failing npm/git upgrades in text and --json, attempts remaining upgrades, and exits non-zero", async () => {
		await fs.writeFile(
			pluginsPkgJson,
			JSON.stringify(
				{
					name: "veyyon-plugins",
					private: true,
					dependencies: {
						"broken-plug": "^1.0.0",
						"@acme/good-plug": "^1.0.0",
					},
				},
				null,
				2,
			),
		);
		const brokenDir = path.join(pluginsNodeModules, "broken-plug");
		const goodDir = path.join(pluginsNodeModules, "@acme", "good-plug");
		await fs.mkdir(brokenDir, { recursive: true });
		await fs.mkdir(goodDir, { recursive: true });
		await fs.writeFile(
			path.join(brokenDir, "package.json"),
			JSON.stringify({ name: "broken-plug", version: "1.0.0" }),
		);
		await fs.writeFile(
			path.join(goodDir, "package.json"),
			JSON.stringify({ name: "@acme/good-plug", version: "1.0.0" }),
		);

		mockBunSpawn(cmd => {
			if (cmd[1] === "install" && cmd[2] === "broken-plug") {
				return {
					pid: 1,
					stdout: emptyStream(),
					stderr: textStream("registry 503 unavailable"),
					exited: Promise.resolve(1),
				} as Subprocess;
			}
			if (cmd[1] === "install" && cmd[2] === "@acme/good-plug") {
				const prepare = fs.writeFile(
					path.join(goodDir, "package.json"),
					JSON.stringify({ name: "@acme/good-plug", version: "1.4.0" }),
				);
				return {
					pid: 1,
					stdout: emptyStream(),
					stderr: emptyStream(),
					exited: prepare.then(() => 0),
				} as Subprocess;
			}
			return { pid: 1, stdout: emptyStream(), stderr: emptyStream(), exited: Promise.resolve(0) } as Subprocess;
		});

		// Text mode: prints healthy upgrade + failure, never "All plugins are up to date.", exits 1.
		out = [];
		err = [];
		await expect(runPluginCommand({ action: "upgrade", args: [], flags: {} })).rejects.toThrow("process.exit(1)");
		expect(out.join("\n")).toContain("@acme/good-plug: 1.0.0 -> 1.4.0");
		expect(out.join("\n")).not.toContain("All plugins are up to date.");
		expect(err.join("\n")).toContain("broken-plug: failed");
		expect(err.join("\n")).toContain("registry 503 unavailable");

		// Reset good-plug to 1.0.0 and verify --json mode reports both successes and failures and exits 1.
		await fs.writeFile(
			path.join(goodDir, "package.json"),
			JSON.stringify({ name: "@acme/good-plug", version: "1.0.0" }),
		);
		out = [];
		err = [];
		await expect(runPluginCommand({ action: "upgrade", args: [], flags: { json: true } })).rejects.toThrow(
			"process.exit(1)",
		);
		const parsed = JSON.parse(out.join("\n")) as {
			marketplace: unknown[];
			npm: Array<{ name: string; from: string | null; to: string }>;
			failed: Array<{ source: string; name: string; error: string }>;
		};
		expect(parsed.marketplace).toEqual([]);
		expect(parsed.npm).toEqual([{ name: "@acme/good-plug", from: "1.0.0", to: "1.4.0" }]);
		expect(parsed.failed).toHaveLength(1);
		expect(parsed.failed[0]?.source).toBe("npm");
		expect(parsed.failed[0]?.name).toBe("broken-plug");
		expect(parsed.failed[0]?.error).toContain("registry 503 unavailable");

		// When the only installed plugin fails (0 succeeded, 1 failed), text mode still exits 1 and never says up to date.
		await fs.writeFile(
			pluginsPkgJson,
			JSON.stringify({ name: "veyyon-plugins", private: true, dependencies: { "broken-plug": "^1.0.0" } }, null, 2),
		);
		out = [];
		err = [];
		await expect(runPluginCommand({ action: "upgrade", args: [], flags: {} })).rejects.toThrow("process.exit(1)");
		expect(out.join("\n")).not.toContain("All plugins are up to date.");
		expect(err.join("\n")).toContain("broken-plug: failed");
	});

	test("upgrade-all reports marketplace failures alongside npm upgrades and exits non-zero", async () => {
		const [mkt] = await seedMarketplaces([{ name: "official", plugins: [{ name: "broken", version: "1.0.0" }] }]);
		await runPluginCommand({ action: "install", args: ["broken@official"], flags: { scope: "user" } });
		// Bump catalog version but delete the plugin source directory so the marketplace upgrade fails.
		await writeMarketplaceCatalog(mkt, [{ name: "broken", version: "2.0.0" }]);
		await fs.rm(path.join(mkt.srcDir, "plugins", "broken"), { recursive: true, force: true });

		await fs.writeFile(
			pluginsPkgJson,
			JSON.stringify(
				{ name: "veyyon-plugins", private: true, dependencies: { "@acme/healthy": "^1.0.0" } },
				null,
				2,
			),
		);
		const healthyDir = path.join(pluginsNodeModules, "@acme", "healthy");
		await fs.mkdir(healthyDir, { recursive: true });
		await fs.writeFile(
			path.join(healthyDir, "package.json"),
			JSON.stringify({ name: "@acme/healthy", version: "1.0.0" }),
		);

		mockBunSpawn(cmd => {
			if (cmd[1] === "install" && cmd[2] === "@acme/healthy") {
				const prepare = fs.writeFile(
					path.join(healthyDir, "package.json"),
					JSON.stringify({ name: "@acme/healthy", version: "1.2.0" }),
				);
				return {
					pid: 1,
					stdout: emptyStream(),
					stderr: emptyStream(),
					exited: prepare.then(() => 0),
				} as Subprocess;
			}
			return { pid: 1, stdout: emptyStream(), stderr: emptyStream(), exited: Promise.resolve(0) } as Subprocess;
		});

		out = [];
		err = [];
		await expect(runPluginCommand({ action: "upgrade", args: [], flags: { json: true } })).rejects.toThrow(
			"process.exit(1)",
		);
		const parsed = JSON.parse(out.join("\n")) as {
			marketplace: unknown[];
			npm: Array<{ name: string; from: string | null; to: string }>;
			failed: Array<{ source: string; name: string; scope?: string; error: string }>;
		};
		expect(parsed.marketplace).toEqual([]);
		expect(parsed.npm).toEqual([{ name: "@acme/healthy", from: "1.0.0", to: "1.2.0" }]);
		expect(parsed.failed).toHaveLength(1);
		expect(parsed.failed[0]).toMatchObject({
			source: "marketplace",
			name: "broken@official",
			scope: "user",
		});
		expect(parsed.failed[0]?.error.length).toBeGreaterThan(0);
	});

	test("upgrade-all records missing marketplace catalog errors, continues upgrading other plugins, and exits non-zero", async () => {
		const [officialMkt] = await seedMarketplaces([
			{ name: "official", plugins: [{ name: "hello", version: "1.0.0" }] },
		]);
		await runPluginCommand({ action: "install", args: ["hello@official"], flags: { scope: "user" } });
		await fs.rm(officialMkt.catalogPath, { force: true });

		// Text mode: must fail non-zero and must NOT report "All plugins are up to date."
		out = [];
		err = [];
		await expect(runPluginCommand({ action: "upgrade", args: [], flags: {} })).rejects.toThrow("process.exit(1)");
		expect(out.join("\n")).not.toContain("All plugins are up to date.");
		expect(err.join("\n")).toContain("hello@official (user): failed");
		expect(err.join("\n")).toContain("not on disk");

		// JSON mode: failed is non-empty and exits 1.
		out = [];
		err = [];
		await expect(runPluginCommand({ action: "upgrade", args: [], flags: { json: true } })).rejects.toThrow(
			"process.exit(1)",
		);
		const missingOnly = JSON.parse(out.join("\n")) as {
			marketplace: unknown[];
			npm: unknown[];
			failed: Array<{ source: string; name: string; scope?: string; error: string }>;
		};
		expect(missingOnly.marketplace).toEqual([]);
		expect(missingOnly.npm).toEqual([]);
		expect(missingOnly.failed).toHaveLength(1);
		expect(missingOnly.failed[0]).toMatchObject({
			source: "marketplace",
			name: "hello@official",
			scope: "user",
		});
		expect(missingOnly.failed[0]?.error).toContain("not on disk");

		// With a second healthy marketplace plugin installed, the healthy plugin still upgrades while
		// the unreadable catalog failure is recorded in failed.
		const [officialAgain, healthyMkt] = await seedMarketplaces([
			{ name: "official", plugins: [{ name: "hello", version: "1.0.0" }] },
			{ name: "healthy", plugins: [{ name: "good", version: "1.0.0" }] },
		]);
		await runPluginCommand({ action: "install", args: ["good@healthy"], flags: { scope: "user" } });
		await writeMarketplacePlugin(healthyMkt.srcDir, "good", "1.2.0");
		await writeMarketplaceCatalog(healthyMkt, [{ name: "good", version: "1.2.0" }]);
		await fs.rm(officialAgain.catalogPath, { force: true });

		out = [];
		err = [];
		await expect(runPluginCommand({ action: "upgrade", args: [], flags: { json: true } })).rejects.toThrow(
			"process.exit(1)",
		);
		const mixed = JSON.parse(out.join("\n")) as {
			marketplace: Array<{ pluginId: string; scope: string; from: string; to: string }>;
			npm: unknown[];
			failed: Array<{ source: string; name: string; scope?: string; error: string }>;
		};
		expect(mixed.marketplace).toEqual([{ pluginId: "good@healthy", scope: "user", from: "1.0.0", to: "1.2.0" }]);
		expect(mixed.failed).toHaveLength(1);
		expect(mixed.failed[0]).toMatchObject({
			source: "marketplace",
			name: "hello@official",
			scope: "user",
		});
		expect(mixed.failed[0]?.error).toContain("not on disk");
	});

	test("upgrade-all skips unsupported dependency specifiers while named upgrade still rejects them", async () => {
		await fs.writeFile(
			pluginsPkgJson,
			JSON.stringify(
				{ name: "veyyon-plugins", private: true, dependencies: { alias: "npm:other-pkg@^1.0.0" } },
				null,
				2,
			),
		);
		const spawned: string[][] = [];
		mockBunSpawn(cmd => {
			spawned.push([...cmd]);
			return { pid: 1, stdout: emptyStream(), stderr: emptyStream(), exited: Promise.resolve(0) } as Subprocess;
		});

		const manager = new PluginManager(tmpRoot);
		const report = await manager.upgradeAll();
		expect(report).toEqual({ upgraded: [], failed: [] });
		await expect(manager.upgrade("alias")).rejects.toThrow(/unsupported dependency specifier/);

		out = [];
		err = [];
		await runPluginCommand({ action: "upgrade", args: [], flags: { json: true } });
		expect(JSON.parse(out.join("\n"))).toEqual({ marketplace: [], npm: [], failed: [] });

		out = [];
		err = [];
		await expect(runPluginCommand({ action: "upgrade", args: ["alias"], flags: {} })).rejects.toThrow(
			"process.exit(1)",
		);
		expect(err.join("\n")).toContain("unsupported dependency specifier");
		expect(spawned).toEqual([]);
	});

	test("upgrade-all reports up to date when no plugins are installed", async () => {
		await runPluginCommand({ action: "upgrade", args: [], flags: {} });
		expect(out).toEqual(["All plugins are up to date."]);
	});
});
