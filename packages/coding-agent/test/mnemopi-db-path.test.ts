import { describe, expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@veyyon/coding-agent/config/settings";
import { loadMnemopiConfig } from "@veyyon/coding-agent/memory/mnemopi/config";

describe("configured Mnemopi database paths", () => {
	it.each([
		["~/memory/data.db", path.join(os.homedir(), "memory", "data.db")],
		["~\\memory\\data.db", path.join(os.homedir(), "memory", "data.db")],
		["~", os.homedir()],
		["C:\\memory\\data.db", "C:/memory/data.db"],
		["memory\\data.db", "memory/data.db"],
		["/var/memory/data.db", "/var/memory/data.db"],
		["memory/data.db", "memory/data.db"],
		["~otheruser/data.db", "~otheruser/data.db"],
	])("interprets %s as %s", (input, expected) => {
		const settings = Settings.isolated({ "mnemopi.scoping": "global", "mnemopi.dbPath": input });
		expect(loadMnemopiConfig(settings, "/tmp/agent").dbPath).toBe(expected);
	});
});
