import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { emptyUsage } from "@veyyon/catalog/models";
import { syncAllSessions } from "@veyyon/stats/aggregator";
import { closeDb, getFileOffset, initDb } from "@veyyon/stats/db";
import { getSessionsDir } from "@veyyon/utils";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("stats-tool-backfill-");

it("replays v1 history once and counts only errors from tools that ran", async () => {
	const dir = path.join(getSessionsDir(), "--tmp--tool-backfill");
	await fs.mkdir(dir, { recursive: true });
	const file = path.join(dir, "session.jsonl");
	const timestamp = "2026-06-24T10:00:00.000Z";
	const ids = ["synthetic", "executed"];
	const entries = [
		{
			type: "message",
			id: "turn",
			parentId: null,
			timestamp,
			message: {
				role: "assistant",
				content: ids.map(id => ({ type: "toolCall", id, name: "read", arguments: {} })),
				api: "openai-responses",
				provider: "openai",
				model: "gpt-5.4",
				usage: { ...emptyUsage(), input: 1, totalTokens: 1 },
				stopReason: "toolUse",
				timestamp: Date.parse(timestamp),
			},
		},
		...ids.map(id => ({
			type: "message",
			id: `result-${id}`,
			parentId: id === "synthetic" ? "turn" : "result-synthetic",
			timestamp,
			message: {
				role: "toolResult",
				toolCallId: id,
				toolName: "read",
				isError: true,
				details: id === "synthetic" ? { __synthetic: true, executed: false } : undefined,
				content: [{ type: "text", text: id }],
				timestamp: Date.parse(timestamp),
			},
		})),
	];
	await fs.writeFile(file, `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`);
	await syncAllSessions();

	// Recreate the old classification while retaining the end-of-file offset.
	const legacy = await initDb();
	legacy.run("DELETE FROM meta WHERE key = 'tool_calls_v2'");
	legacy.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('tool_calls_v1', 'pending')");
	legacy.run("UPDATE tool_calls SET is_error = 1");
	const errors = "SELECT tool_call_id, is_error FROM tool_calls ORDER BY tool_call_id";
	expect(legacy.query(errors).all()).toEqual([
		{ tool_call_id: "executed", is_error: 1 },
		{ tool_call_id: "synthetic", is_error: 1 },
	]);
	expect(getFileOffset(file)).not.toBeNull();
	closeDb();

	const migrated = await initDb();
	expect(migrated.query(errors).all()).toEqual([]);
	expect(getFileOffset(file)).toBeNull();
	expect(migrated.query("SELECT value FROM meta WHERE key = 'tool_calls_v2'").get()).toEqual({ value: "pending" });

	await syncAllSessions();
	const expected = [
		{ tool_call_id: "executed", is_error: 1 },
		{ tool_call_id: "synthetic", is_error: 0 },
	];
	expect(migrated.query(errors).all()).toEqual(expected);
	const offset = getFileOffset(file);
	expect(offset).not.toBeNull();
	closeDb();

	const reopened = await initDb();
	expect(reopened.query(errors).all()).toEqual(expected);
	expect(getFileOffset(file)).toEqual(offset);
});
