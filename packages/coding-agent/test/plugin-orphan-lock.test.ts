import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getEnabledPlugins } from "@veyyon/coding-agent/extensibility/plugins/loader";

let root: string;
let modules: string;

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "veyyon-orphan-lock-"));
	modules = path.join(root, "node_modules");
	await fs.mkdir(modules);
});

afterEach(async () => {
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
