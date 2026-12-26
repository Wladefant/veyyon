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
 * to stats sync or misattributed as main sessions, while still skipping hidden scratch directories
 * and hidden files at the sessions root.
 *
 * WHAT IT DOES NOT CATCH: transcripts written outside `getSessionsDir()` via an external custom
 * `--session-dir` path.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { emptyUsage } from "@veyyon/catalog/models";
import { syncAllSessions } from "@veyyon/stats/aggregator";
import { getStatsByAgentType, getToolStats } from "@veyyon/stats/db";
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
		const hiddenScratchFile = path.join(root, ".scratch.jsonl");
		const hiddenScratchDirFile = path.join(root, ".gc-compress-1", "ignored.jsonl");

		await writeTranscript(rootOrphan, "call-root-orphan", "read");
		await writeTranscript(dirOrphan, "call-dir-orphan", "edit");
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
		expect(byTool.has("bash")).toBe(false);
		expect(byTool.has("grep")).toBe(false);

		const byAgentType = getStatsByAgentType();
		expect(byAgentType).toHaveLength(1);
		expect(byAgentType[0]?.agentType).toBe("subagent");
		expect(byAgentType[0]?.totalRequests).toBe(2);
	});
});
