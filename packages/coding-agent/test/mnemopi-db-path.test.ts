import { describe, expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@veyyon/coding-agent/config/settings";
import { loadMnemopiConfig } from "@veyyon/coding-agent/memory/mnemopi/config";
import { getMemoriesDir } from "@veyyon/utils";

describe("configured Mnemopi database paths", () => {
	const agentDir = path.join(os.tmpdir(), "agent");
	const extended = "\\\\?\\C:\\memory\\data.db";

	it.each([
		[" ~/memory/data.db ", path.join(os.homedir(), "memory", "data.db")],
		["~\\memory\\data.db", path.join(os.homedir(), "memory", "data.db")],
		["~", os.homedir()],
		["~otheruser/data.db", "~otheruser/data.db"],
		[extended, process.platform === "win32" ? "C:\\memory\\data.db" : extended],
		["C:\\memory\\data.db", "C:\\memory\\data.db"],
		["memory\\data.db", "memory\\data.db"],
		[
			"/tmp/my\\dir/mnemopi.db",
			process.platform === "win32" ? "\\tmp\\my\\dir\\mnemopi.db" : "/tmp/my\\dir/mnemopi.db",
		],
		["memory/data.db", path.join("memory", "data.db")],
		["~/link/../data.db", [os.homedir(), "link", "..", "data.db"].join(path.sep)],
	])("interprets %s as %s", (input, expected) => {
		const settings = Settings.isolated({ "mnemopi.scoping": "global", "mnemopi.dbPath": input });
		expect(loadMnemopiConfig(settings, agentDir).dbPath).toBe(expected);
	});

	it.each([undefined, "   "])("uses the agent memories directory for %p", input => {
		const settings = Settings.isolated({
			"mnemopi.scoping": "global",
			...(input === undefined ? {} : { "mnemopi.dbPath": input }),
		});
		expect(loadMnemopiConfig(settings, agentDir).dbPath).toBe(
			path.join(getMemoriesDir(agentDir), "mnemopi", "mnemopi.db"),
		);
	});
});
