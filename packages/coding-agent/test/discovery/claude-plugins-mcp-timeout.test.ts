import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@veyyon/coding-agent/config/settings";
import {
	captureRegistryForTests,
	initializeWithSettings,
	restoreRegistryForTests,
} from "@veyyon/coding-agent/discovery/capability";
import { clearCache } from "@veyyon/coding-agent/discovery/capability/fs";
import { pluginMCPTimeout } from "@veyyon/coding-agent/discovery/claude-plugins";
import { clearClaudePluginRootsCache } from "@veyyon/coding-agent/discovery/helpers";
import { loadAllMCPConfigs } from "@veyyon/coding-agent/mcp/config";
import { logger, removeWithRetries } from "@veyyon/utils";

test("NaN uses the default plugin timeout and identifies the source", () => {
	// JSON has no NaN literal.
	const warnings: string[] = [];
	expect(pluginMCPTimeout(Number.NaN, "sample", "/plugin/.mcp.json", warnings)).toBeUndefined();
	expect(warnings).toHaveLength(1);
	expect(warnings[0]).toContain("sample");
	expect(warnings[0]).toContain("/plugin/.mcp.json");
});

test("MCP loading returns and logs each invalid Claude plugin timeout", async () => {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "plugin-timeout-"));
	const registry = path.join(home, ".claude", "plugins");
	const plugin = path.join(home, "plugin");
	const manifest = path.join(plugin, ".mcp.json");
	const snapshot = captureRegistryForTests();
	const homedir = spyOn(os, "homedir").mockReturnValue(home);
	const warn = spyOn(logger, "warn").mockImplementation(() => {});
	try {
		initializeWithSettings(Settings.isolated({ "discovery.importForeignConfig": true }));
		clearClaudePluginRootsCache();
		clearCache();
		await fs.mkdir(registry, { recursive: true });
		await fs.mkdir(plugin);
		await fs.writeFile(
			path.join(registry, "installed_plugins.json"),
			JSON.stringify({
				version: 2,
				plugins: { "demo@market": [{ scope: "user", installPath: plugin }] },
			}),
		);
		// 1e999 is valid JSON and parses to Infinity.
		await fs.writeFile(
			manifest,
			`{
			"zero": {"command":"tool","timeout":0},
			"negative": {"command":"tool","timeout":-1},
			"short": {"command":"tool","timeout":600},
			"below": {"command":"tool","timeout":999},
			"overflow": {"command":"tool","timeout":1e999},
			"text": {"command":"tool","timeout":"600"},
			"boundary": {"command":"tool","timeout":1000},
			"long": {"command":"tool","timeout":30000},
			"absent": {"command":"tool"}
		}`,
		);
		const { configs, warnings } = await loadAllMCPConfigs(home, { agentDir: path.join(home, "agent") });
		const invalid = ["zero", "negative", "short", "below", "overflow", "text"];
		expect(warnings).toHaveLength(invalid.length);
		for (const name of invalid) {
			expect(configs[`demo:${name}`].timeout).toBeUndefined();
			const warning = warnings.find(message => message.includes(`"${name}"`));
			if (!warning) throw new Error(`Missing timeout warning for ${name}`);
			expect(warning).toContain(manifest);
			expect(warning).toContain("timeout");
			expect(warn.mock.calls).toContainEqual([warning]);
		}
		expect(configs["demo:boundary"].timeout).toBe(1000);
		expect(configs["demo:long"].timeout).toBe(30000);
		expect(configs["demo:absent"].timeout).toBeUndefined();
	} finally {
		warn.mockRestore();
		homedir.mockRestore();
		restoreRegistryForTests(snapshot);
		clearClaudePluginRootsCache();
		clearCache();
		await removeWithRetries(home);
	}
});
