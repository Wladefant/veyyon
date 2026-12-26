import { afterEach, beforeEach, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { runPluginCommand } from "@veyyon/coding-agent/cli/plugin-cli";
import {
	resolvePluginSource,
	validatePluginSource,
} from "@veyyon/coding-agent/extensibility/plugins/marketplace/source-resolver";
import * as utils from "@veyyon/utils";

let root: string;
let market: string;

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "marketplace-validation-"));
	market = path.join(root, "market");
	await fs.mkdir(path.join(market, "plugins", "sample"), { recursive: true });
	await fs.mkdir(path.join(root, "outside"));
});

afterEach(async () => {
	vi.restoreAllMocks();
	await utils.removeWithRetries(root);
});

test("preview and install resolve a relative source under the catalog pluginRoot", async () => {
	const entry = { name: "sample", source: "./sample" };
	const context = { marketplaceClonePath: market, catalogMetadata: { pluginRoot: "plugins" }, tmpDir: root };
	const dir = path.join(market, "plugins", "sample");
	expect(await validatePluginSource(entry, context)).toBe(dir);
	expect(await resolvePluginSource(entry, context)).toEqual({ dir });
});

test("preview and install reject traversal, absolute paths and symlink escapes", async () => {
	await fs.symlink(path.join(root, "outside"), path.join(market, "linked"), "junction");
	const context = { marketplaceClonePath: market, tmpDir: root };
	for (const source of ["../outside", "./../outside", path.join(root, "outside"), "./linked"]) {
		const entry = { name: "sample", source };
		const reason = /must start with|outside marketplace root/;
		await expect(validatePluginSource(entry, context)).rejects.toThrow(reason);
		await expect(resolvePluginSource(entry, context)).rejects.toThrow(reason);
	}
});

test("git subdirectories are checked before cloning", async () => {
	for (const subdir of ["../outside", "..\\outside", "/absolute", "C:\\absolute"]) {
		const source = { source: "git-subdir", url: "owner/repo", path: subdir } as const;
		await expect(validatePluginSource({ name: "sample", source }, {})).rejects.toThrow(
			"escapes the cloned repository",
		);
	}
});

test("install --dry-run rejects an escaping catalog source without changing disk state", async () => {
	const plugins = path.join(root, "plugins");
	await fs.mkdir(path.join(plugins, "node_modules"), { recursive: true });
	vi.spyOn(utils, "getConfigRootDir").mockReturnValue(root);
	vi.spyOn(utils, "getProjectDir").mockReturnValue(root);
	vi.spyOn(utils, "getPluginsDir").mockReturnValue(plugins);
	vi.spyOn(utils, "getPluginsNodeModules").mockReturnValue(path.join(plugins, "node_modules"));
	vi.spyOn(utils, "getPluginsPackageJson").mockReturnValue(path.join(plugins, "package.json"));
	vi.spyOn(utils, "getPluginsLockfile").mockReturnValue(path.join(root, "plugins.lock.json"));
	vi.spyOn(utils, "getProjectPluginOverridesPath").mockReturnValue(path.join(root, "overrides.json"));
	const catalogPath = path.join(market, "marketplace.json");
	const registryPath = path.join(root, "marketplaces.json");
	const catalog = JSON.stringify({
		name: "market",
		owner: { name: "Test" },
		plugins: [{ name: "sample", source: "./../outside" }],
	});
	const date = "2026-01-01T00:00:00Z";
	const registry = JSON.stringify({
		version: 1,
		marketplaces: [
			{ name: "market", sourceType: "local", sourceUri: market, catalogPath, addedAt: date, updatedAt: date },
		],
	});
	await fs.writeFile(catalogPath, catalog);
	await fs.writeFile(registryPath, registry);
	const before = (await fs.readdir(root, { recursive: true })).sort();
	await expect(
		runPluginCommand({ action: "install", args: ["sample@market"], flags: { dryRun: true } }),
	).rejects.toThrow("outside marketplace root");
	expect((await fs.readdir(root, { recursive: true })).sort()).toEqual(before);
	expect(await fs.readFile(registryPath, "utf8")).toBe(registry);
	expect(await fs.readFile(catalogPath, "utf8")).toBe(catalog);
});
