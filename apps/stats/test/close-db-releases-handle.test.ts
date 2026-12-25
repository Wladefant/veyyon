import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { closeDb, getMessageCount, initDb, insertMessageStats } from "@veyyon/stats/db";
import type { MessageStats } from "@veyyon/stats/types";
import { setAgentDir, TempDir } from "@veyyon/utils";
import { captureDirOverrides, restoreDirOverrides } from "@veyyon/utils/dirs";

function makeMessage(entryId: string): MessageStats {
	return {
		sessionFile: "/tmp/close-db-handle.jsonl",
		entryId,
		folder: "/tmp/project",
		model: "claude-sonnet-4.5",
		provider: "anthropic",
		api: "anthropic-messages",
		timestamp: Date.now(),
		duration: 100,
		ttft: 20,
		stopReason: "stop",
		errorMessage: null,
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		agentType: "main",
	};
}

describe("closeDb", () => {
	it("releases WAL handles synchronously so the temp dir can be removed immediately", async () => {
		const dirOverrides = captureDirOverrides();
		const originalConfigDir = process.env.VEYYON_CONFIG_DIR;
		const originalXdgData = process.env.XDG_DATA_HOME;
		const tempDir = TempDir.createSync("@pi-stats-close-handle-");
		let removed = false;

		try {
			delete process.env.XDG_DATA_HOME;
			const configDir = path.relative(os.homedir(), tempDir.join("config"));
			process.env.VEYYON_CONFIG_DIR = configDir;
			setAgentDir(path.join(os.homedir(), configDir, "agent"));

			await initDb();
			insertMessageStats([makeMessage("m1")]);
			expect(getMessageCount()).toBe(1);

			closeDb();

			// Remove with zero retries and no forced GC: on Windows this fails with
			// EBUSY when `closeDb()` defers closing the SQLite handle until GC.
			fs.rmSync(tempDir.path(), { recursive: true, force: true });
			removed = true;
			expect(fs.existsSync(tempDir.path())).toBe(false);
		} finally {
			closeDb();
			if (originalConfigDir === undefined) delete process.env.VEYYON_CONFIG_DIR;
			else process.env.VEYYON_CONFIG_DIR = originalConfigDir;
			if (originalXdgData === undefined) delete process.env.XDG_DATA_HOME;
			else process.env.XDG_DATA_HOME = originalXdgData;
			restoreDirOverrides(dirOverrides);
			if (!removed) {
				Bun.gc(true);
				tempDir.removeSync();
			}
		}
	});
});
