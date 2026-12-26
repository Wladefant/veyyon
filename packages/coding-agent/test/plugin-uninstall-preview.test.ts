import { afterEach, beforeAll, beforeEach, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { runPluginCommand } from "@veyyon/coding-agent/cli/plugin-cli";
import { PluginManager } from "@veyyon/coding-agent/extensibility/plugins/manager";
import { initTheme } from "@veyyon/coding-agent/theme/theme";
import * as utils from "@veyyon/utils";
import { CONFIG_DIR_NAME } from "@veyyon/utils/config-root";

const id = "sample@market";
let root: string;
let registry: string;
let lock: string;
let cached: string;
let output: string[];
let errors: string[];

function installed(scope: "user" | "project"): string {
	const date = "2026-01-01T00:00:00Z";
	const entry = { scope, installPath: cached, version: "1.0.0", installedAt: date, lastUpdated: date };
	return JSON.stringify({ version: 2, plugins: { [id]: [entry] } });
}

beforeAll(async () => {
	await initTheme();
});

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "veyyon-uninstall-"));
	const plugins = path.join(root, "plugins");
	const modules = path.join(plugins, "node_modules");
	registry = path.join(plugins, "installed_plugins.json");
	lock = path.join(root, "plugins.lock.json");
	cached = path.join(plugins, "cache", "sample");
	await fs.mkdir(cached, { recursive: true });
	await fs.mkdir(modules);
	await fs.writeFile(path.join(cached, "index.js"), "export {};");
	await fs.writeFile(registry, installed("user"));
	vi.spyOn(utils, "getProjectDir").mockReturnValue(root);
	vi.spyOn(utils, "getConfigRootDir").mockReturnValue(root);
	vi.spyOn(utils, "getPluginsDir").mockReturnValue(plugins);
	vi.spyOn(utils, "getPluginsNodeModules").mockReturnValue(modules);
	vi.spyOn(utils, "getPluginsPackageJson").mockReturnValue(path.join(plugins, "package.json"));
	vi.spyOn(utils, "getPluginsLockfile").mockReturnValue(lock);
	vi.spyOn(utils, "getProjectPluginOverridesPath").mockReturnValue(path.join(root, "overrides.json"));
	output = [];
	errors = [];
	vi.spyOn(console, "log").mockImplementation((line: string) => {
		output.push(stripVTControlCharacters(line));
	});
	vi.spyOn(console, "error").mockImplementation((line: string) => {
		errors.push(stripVTControlCharacters(line));
	});
	vi.spyOn(process, "exit").mockImplementation(code => {
		throw new Error(`exit ${code}`);
	});
});

afterEach(async () => {
	vi.restoreAllMocks();
	await utils.removeWithRetries(root);
});

test("JSON previews preserve the linked plugin, runtime configuration, registry and cached files", async () => {
	const source = path.join(root, "src");
	await fs.mkdir(source);
	await fs.writeFile(
		path.join(source, "package.json"),
		JSON.stringify({ name: "linked", version: "1.0.0", veyyon: { version: "1.0.0" } }),
	);
	await new PluginManager(root).link(source);
	const config = await fs.readFile(lock, "utf8");
	const link = path.join(root, "plugins", "node_modules", "linked");
	const target = await fs.readlink(link);

	await runPluginCommand({ action: "uninstall", args: ["linked", id], flags: { dryRun: true, json: true } });

	expect(output.map(line => JSON.parse(line))).toEqual([
		{ dryRun: true, action: "uninstall", name: "linked" },
		{ dryRun: true, action: "uninstall", name: id },
	]);
	expect(await fs.readlink(link)).toBe(target);
	expect(await fs.readFile(lock, "utf8")).toBe(config);
	expect(await fs.readFile(registry, "utf8")).toBe(installed("user"));
	expect(await fs.readFile(path.join(cached, "index.js"), "utf8")).toBe("export {};");
});

for (const [name, reason] of [
	["never-installed", "is not installed"],
	["missing@market", "is not installed"],
	["../escape", "is not a valid npm package name"],
] as const) {
	test(`dry-run rejects ${name} without printing a preview or creating files`, async () => {
		const before = (await fs.readdir(root, { recursive: true })).sort();
		await expect(runPluginCommand({ action: "uninstall", args: [name], flags: { dryRun: true } })).rejects.toThrow(
			"exit 1",
		);
		expect(errors.join(" ")).toContain(reason);
		expect(output).toEqual([]);
		expect((await fs.readdir(root, { recursive: true })).sort()).toEqual(before);
	});
}

test("a missing scope fails before printing a preview", async () => {
	await expect(
		runPluginCommand({ action: "uninstall", args: [id], flags: { dryRun: true, scope: "project" } }),
	).rejects.toThrow("exit 1");
	expect(errors.join(" ")).toContain("not installed in project scope");
	expect(output).toEqual([]);
	expect(await fs.readFile(registry, "utf8")).toBe(installed("user"));
});

test("a dual install requires a scope and previews the selected copy without removing either", async () => {
	const project = path.join(root, CONFIG_DIR_NAME, "plugins", "installed_plugins.json");
	await fs.mkdir(path.dirname(project), { recursive: true });
	await fs.writeFile(project, installed("project"));
	await expect(runPluginCommand({ action: "uninstall", args: [id], flags: { dryRun: true } })).rejects.toThrow(
		"exit 1",
	);
	expect(errors.join(" ")).toContain("both user and project scope");
	expect(output).toEqual([]);
	await runPluginCommand({ action: "uninstall", args: [id], flags: { dryRun: true, scope: "project" } });
	expect(output).toEqual([`[dry-run] Would uninstall ${id}`]);
	expect(await fs.readFile(project, "utf8")).toBe(installed("project"));
	expect(await fs.readFile(registry, "utf8")).toBe(installed("user"));
});
