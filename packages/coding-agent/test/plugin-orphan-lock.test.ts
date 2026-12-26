import { afterEach, beforeEach, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getEnabledPlugins } from "@veyyon/coding-agent/extensibility/plugins/loader";
import { PluginManager } from "@veyyon/coding-agent/extensibility/plugins/manager";
import * as utils from "@veyyon/utils";

let root: string;
let modules: string;

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "veyyon-orphan-lock-"));
	modules = path.join(root, "node_modules");
	await fs.mkdir(modules);
	vi.spyOn(utils, "getPluginsDir").mockReturnValue(root);
	vi.spyOn(utils, "getPluginsNodeModules").mockReturnValue(modules);
	vi.spyOn(utils, "getPluginsPackageJson").mockReturnValue(path.join(root, "package.json"));
	vi.spyOn(utils, "getPluginsLockfile").mockReturnValue(path.join(root, "veyyon-plugins.lock.json"));
	vi.spyOn(utils, "getProjectPluginOverridesPath").mockReturnValue(path.join(root, "plugin-overrides.json"));
});

afterEach(async () => {
	vi.restoreAllMocks();
	await fs.rm(root, { recursive: true, force: true });
});

async function install(dir: string, name: string) {
	await fs.mkdir(dir, { recursive: true });
	await fs.writeFile(
		path.join(dir, "package.json"),
		JSON.stringify({ name, version: "1.0.0", veyyon: { extensions: ["index.js"] } }),
	);
}

async function discover(name: string) {
	const plugins = { [name]: { enabled: true, version: "1.0.0", enabledFeatures: null } };
	await fs.writeFile(path.join(root, "veyyon-plugins.lock.json"), JSON.stringify({ plugins }));
	const enabled = await getEnabledPlugins(root, { home: root, pluginsRoot: root, agentDir: root });
	return enabled.map(plugin => plugin.name);
}

test("a stale lock entry cannot revive a removed plugin alongside a declared dependency", async () => {
	await install(path.join(modules, "removed"), "removed");
	await install(path.join(modules, "kept"), "kept");
	await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ dependencies: { kept: "1.0.0" } }));
	expect(await discover("removed")).toEqual(["kept"]);
});

test("a lockfile link works without a root package manifest", async () => {
	const target = path.join(root, "local");
	await install(target, "linked");
	await fs.symlink(target, path.join(modules, "linked"), process.platform === "win32" ? "junction" : "dir");
	expect(await discover("linked")).toEqual(["linked"]);
});

test("a stale lock entry is removable without treating a hoisted package as installed", async () => {
	const dir = path.join(modules, "removed");
	await install(dir, "removed");
	expect(await discover("removed")).toEqual([]);
	const manager = new PluginManager(root);
	expect(await manager.list()).toEqual([]);
	const checks = await manager.doctor();
	expect(checks.find(check => check.name === "package_manifest")?.message).toContain("no plugins installed");
	expect(checks.find(check => check.name === "plugin:removed")).toBeUndefined();
	expect(checks.find(check => check.name === "orphan:removed")?.status).toBe("warning");

	await manager.uninstall("removed");
	const lock = JSON.parse(await fs.readFile(path.join(root, "veyyon-plugins.lock.json"), "utf8"));
	expect(lock.plugins).not.toHaveProperty("removed");
	expect(await fs.stat(path.join(dir, "package.json"))).toBeDefined();
});
