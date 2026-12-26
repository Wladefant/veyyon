import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { clearCache } from "@veyyon/coding-agent/discovery/capability/fs";
import { loadAllMCPConfigs } from "@veyyon/coding-agent/mcp/config";
import { readDisabledServers, readEnabledServers } from "@veyyon/coding-agent/mcp/config-writer";
import { removeWithRetries, setAgentDir } from "@veyyon/utils";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";

describe("user MCP toggle lists", () => {
	let state: SettingsTestState;
	let home: string;
	let file: string;

	beforeEach(async () => {
		state = beginSettingsTest();
		home = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-toggle-"));
		process.env.HOME = home;
		vi.spyOn(os, "homedir").mockReturnValue(home);
		const agentDir = path.join(home, "agent");
		await fs.mkdir(agentDir);
		setAgentDir(agentDir);
		file = path.join(agentDir, "mcp.json");
		clearCache();
	});

	afterEach(async () => {
		clearCache();
		restoreSettingsTestState(state);
		await removeWithRetries(home);
	});

	for (const content of ["null", "[]", '"hello"', "123", '{"mcpServers":']) {
		it(`keeps sibling servers and ignores toggles for ${content}`, async () => {
			await fs.writeFile(file, content);
			await fs.writeFile(
				path.join(path.dirname(file), ".mcp.json"),
				JSON.stringify({ mcpServers: { notes: { command: "notes-server" } } }),
			);

			expect(await readDisabledServers(file)).toEqual([]);
			expect(await readEnabledServers(file)).toEqual([]);
			const { configs } = await loadAllMCPConfigs(home);
			expect(configs.notes).toMatchObject({ command: "notes-server" });
		});
	}

	it("retains only strings in each list in their original order", async () => {
		await fs.writeFile(
			file,
			JSON.stringify({
				disabledServers: ["z", null, 2, {}, "a"],
				enabledServers: [false, "b", ["nested"], "c"],
			}),
		);

		expect(await readDisabledServers(file)).toEqual(["z", "a"]);
		expect(await readEnabledServers(file)).toEqual(["b", "c"]);
	});
});
