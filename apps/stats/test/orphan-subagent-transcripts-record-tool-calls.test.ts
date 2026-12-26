/**
 * WHY: spawned subagents whose parent session has no file (or direct in-process `runSubprocess`
 * runs without `artifactsDir`) write durable transcripts directly under `getSessionsDir()` using
 * `ORPHAN_AGENT_TRANSCRIPT_PREFIX` (`orphan-task-<id>.jsonl` and
 * `orphan-task-<snowflake>/<id>.jsonl`). `apps/stats` previously:
 *   1. Listed only subdirectories of `getSessionsDir()`, silently dropping top-level
 *      `orphan-task-<id>.jsonl` transcripts so their tool calls and messages never reached
 *      `stats.db`.
 *   2. Classified `orphan-task-*` transcripts as `"main"` instead of `"subagent"` because they sit
 *      at depth <= 2 relative to `getSessionsDir()`.
 *
 * THE CLASS THIS CLOSES: subagent transcripts written under the orphan-task layout being invisible
 * to stats sync, left misattributed as main sessions across DB upgrades, or causing arbitrary
 * unrelated root-level `.jsonl` files (or hidden scratch directories/files) at the sessions root
 * to be ingested.
 *
 * WHAT IT DOES NOT CATCH: transcripts written outside `getSessionsDir()` via an external custom
 * `--session-dir` path.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { emptyUsage } from "@veyyon/catalog/models";
import { syncAllSessions } from "@veyyon/stats/aggregator";
import { closeDb, getFileOffset, getStatsByAgentType, getToolStats, initDb } from "@veyyon/stats/db";
import { classifyAgentType, listAllSessionFiles } from "@veyyon/stats/parser";
import { getSessionsDir } from "@veyyon/utils";
import { ORPHAN_AGENT_TRANSCRIPT_PREFIX } from "@veyyon/utils/session-file";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("@veyyon-stats-orphan-subagent-");

async function writeTranscript(filePath: string, toolCallId: string, toolName: string): Promise<void> {
	await fs.mkdir(path.dirname(filePath), { recursive: true });
	const ts = "2026-12-26T10:00:00.000Z";
	const entries = [
		{
			type: "session",
			version: 3,
			id: `sess-${toolCallId}`,
			timestamp: ts,
			cwd: "/repo",
		},
		{
			type: "message",
			id: `asst-${toolCallId}`,
			parentId: null,
			timestamp: ts,
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: toolCallId, name: toolName, arguments: { path: "src/app.ts" } }],
				api: "openai-responses",
				provider: "openai",
				model: "gpt-5.4",
				usage: { ...emptyUsage(), input: 100, output: 20, totalTokens: 120 },
				stopReason: "toolUse",
				timestamp: Date.parse(ts),
			},
		},
		{
			type: "message",
			id: `tr-${toolCallId}`,
			parentId: `asst-${toolCallId}`,
			timestamp: ts,
			message: {
				role: "toolResult",
				toolCallId,
				toolName,
				isError: false,
				content: [{ type: "text", text: "ok" }],
				timestamp: Date.parse(ts),
			},
		},
	];
	await fs.writeFile(filePath, `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`, "utf8");
}

describe("orphan subagent transcripts in stats", () => {
	it("classifies both orphan-task layouts as subagent while preserving main and advisor", () => {
		const root = getSessionsDir();
		expect(classifyAgentType(path.join(root, `${ORPHAN_AGENT_TRANSCRIPT_PREFIX}lane-1.jsonl`))).toBe("subagent");
		expect(classifyAgentType(path.join(root, `${ORPHAN_AGENT_TRANSCRIPT_PREFIX}999`, "lane-2.jsonl"))).toBe(
			"subagent",
		);
		expect(classifyAgentType(path.join(root, `${ORPHAN_AGENT_TRANSCRIPT_PREFIX}999`, "__advisor.jsonl"))).toBe(
			"advisor",
		);
		expect(classifyAgentType(path.join(root, "--repo", "main-session.jsonl"))).toBe("main");
	});

	it("discovers and records tool calls from root-level and directory-level orphan transcripts", async () => {
		const root = getSessionsDir();
		const rootOrphan = path.join(root, `${ORPHAN_AGENT_TRANSCRIPT_PREFIX}direct-lane.jsonl`);
		const dirOrphan = path.join(root, `${ORPHAN_AGENT_TRANSCRIPT_PREFIX}batch-1`, "nested-lane.jsonl");
		const unrelatedRootFile = path.join(root, "backup.jsonl");
		const hiddenScratchFile = path.join(root, ".scratch.jsonl");
		const hiddenScratchDirFile = path.join(root, ".gc-compress-1", "ignored.jsonl");

		await writeTranscript(rootOrphan, "call-root-orphan", "read");
		await writeTranscript(dirOrphan, "call-dir-orphan", "edit");
		await writeTranscript(unrelatedRootFile, "call-unrelated-root", "write");
		await writeTranscript(hiddenScratchFile, "call-hidden-file", "bash");
		await writeTranscript(hiddenScratchDirFile, "call-hidden-dir", "grep");

		const discovered = (await listAllSessionFiles()).sort();
		expect(discovered).toEqual([dirOrphan, rootOrphan].sort());

		await syncAllSessions({ workers: 1 });

		const toolStats = getToolStats();
		const byTool = new Map(toolStats.map(row => [row.tool, row]));
		expect(byTool.get("read")?.calls).toBe(1);
		expect(byTool.get("read")?.resultChars).toBe(2);
		expect(byTool.get("edit")?.calls).toBe(1);
		expect(byTool.get("edit")?.resultChars).toBe(2);
		expect(byTool.has("write")).toBe(false);
		expect(byTool.has("bash")).toBe(false);
		expect(byTool.has("grep")).toBe(false);

		const byAgentType = getStatsByAgentType();
		expect(byAgentType).toHaveLength(1);
		expect(byAgentType[0]?.agentType).toBe("subagent");
		expect(byAgentType[0]?.totalRequests).toBe(2);
	});

	it("reclassifies previously indexed orphan-task rows from main to subagent on DB upgrade", async () => {
		const root = getSessionsDir();
		const dirOrphan = path.join(root, `${ORPHAN_AGENT_TRANSCRIPT_PREFIX}999`, "lane.jsonl");
		await writeTranscript(dirOrphan, "call-upgrade-orphan", "read");

		await syncAllSessions({ workers: 1 });

		// Simulate a pre-upgrade v1 database where the unchanged orphan-task file was already
		// indexed with agent_type = 'main' and an end-of-file offset so incremental sync skips it.
		const legacy = await initDb();
		legacy.run("DELETE FROM meta WHERE key = 'agent_type_v2'");
		legacy.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('agent_type_v1', 'complete')");
		legacy.prepare("UPDATE messages SET agent_type = 'main' WHERE session_file = ?").run(dirOrphan);
		legacy.prepare("UPDATE tool_calls SET agent_type = 'main' WHERE session_file = ?").run(dirOrphan);
		expect(getStatsByAgentType().map(row => row.agentType)).toEqual(["main"]);
		const savedOffset = getFileOffset(dirOrphan);
		expect(savedOffset).not.toBeNull();
		closeDb();

		const upgraded = await initDb();
		expect(upgraded.query("SELECT value FROM meta WHERE key = 'agent_type_v2'").get()).toEqual({ value: "complete" });
		expect(getFileOffset(dirOrphan)).toEqual(savedOffset);

		// Incremental sync skips the unchanged file, yet existing rows are already reclassified.
		await syncAllSessions({ workers: 1 });

		const byAgentType = getStatsByAgentType();
		expect(byAgentType).toHaveLength(1);
		expect(byAgentType[0]?.agentType).toBe("subagent");
		expect(byAgentType[0]?.totalRequests).toBe(1);

		const toolCallAgentTypes = upgraded
			.query("SELECT agent_type FROM tool_calls WHERE session_file = ?")
			.all(dirOrphan) as { agent_type: string }[];
		expect(toolCallAgentTypes).toEqual([{ agent_type: "subagent" }]);
	});
});
