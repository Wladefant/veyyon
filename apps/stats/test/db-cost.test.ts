import { Database } from "bun:sqlite";
import { describe, expect, it, spyOn } from "bun:test";
import { emptyUsage, getBundledModel } from "@veyyon/catalog/models";
import { closeDb, getRecentRequests, initDb, insertMessageStats } from "@veyyon/stats/db";
import type { MessageStats } from "@veyyon/stats/types";
import { getStatsDbPath } from "@veyyon/utils";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("@pi-stats-db-");

function createCodexGptStats(entryId: string): MessageStats {
	return {
		sessionFile: "/tmp/session.jsonl",
		entryId,
		folder: "/tmp/project",
		model: "gpt-5.4",
		provider: "openai-codex",
		api: "openai-codex-responses",
		timestamp: Date.now(),
		duration: 1000,
		ttft: 100,
		stopReason: "stop",
		errorMessage: null,
		usage: { ...emptyUsage(), input: 1000, output: 500, cacheRead: 200, totalTokens: 1700 },
		agentType: "main",
	};
}

function expectedCodexGptCost() {
	const cost = getBundledModel("openai-codex", "gpt-5.4").cost;
	const input = (cost.input / 1_000_000) * 1000;
	const output = (cost.output / 1_000_000) * 500;
	const cacheRead = (cost.cacheRead / 1_000_000) * 200;
	return {
		input,
		output,
		cacheRead,
		total: input + output + cacheRead,
	};
}

function seedZeroCostCodexGptRow(database: Database, entryId: string, timestamp: number): void {
	database
		.prepare(`
			INSERT INTO messages (
				session_file, entry_id, folder, model, provider, api, timestamp,
				duration, ttft, stop_reason, error_message,
				input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens, premium_requests,
				cost_input, cost_output, cost_cache_read, cost_cache_write, cost_total
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`)
		.run(
			"/tmp/session.jsonl",
			entryId,
			"/tmp/project",
			"gpt-5.4",
			"openai-codex",
			"openai-codex-responses",
			timestamp,
			1000,
			100,
			"stop",
			null,
			1000,
			500,
			200,
			0,
			1700,
			0,
			0,
			0,
			0,
			0,
			0,
		);
}

describe("stats GPT cost correction", () => {
	it("stores catalog-derived cost when OpenAI Codex session usage has zero cost", async () => {
		await initDb();

		insertMessageStats([createCodexGptStats("inserted")]);

		const expected = expectedCodexGptCost();
		const request = getRecentRequests(1)[0];
		expect(expected.total).toBeGreaterThan(0);
		expect(request?.usage.cost.input).toBeCloseTo(expected.input, 8);
		expect(request?.usage.cost.output).toBeCloseTo(expected.output, 8);
		expect(request?.usage.cost.cacheRead).toBeCloseTo(expected.cacheRead, 8);
		expect(request?.usage.cost.total).toBeCloseTo(expected.total, 8);
	});

	it("backfills existing zero-cost OpenAI Codex GPT rows on database init", async () => {
		await initDb();
		closeDb();

		const database = new Database(getStatsDbPath());
		seedZeroCostCodexGptRow(database, "backfilled", Date.now());
		database.close();

		await initDb();

		const request = getRecentRequests(1)[0];
		expect(request?.usage.cost.total).toBeCloseTo(expectedCodexGptCost().total, 8);
	});

	it("seeks by timestamp and repairs only in-window zero-cost rows when initDb receives a cutoff", async () => {
		await initDb();
		closeDb();

		const now = Date.now();
		const cutoff = now - 60_000;
		const database = new Database(getStatsDbPath());
		seedZeroCostCodexGptRow(database, "old-zero-cost", cutoff - 1_000);
		seedZeroCostCodexGptRow(database, "recent-zero-cost", now);
		database.close();

		const prepare = spyOn(Database.prototype, "prepare");
		let db: Database;
		let repairSql: string | undefined;
		try {
			db = await initDb(cutoff);
			const sqls = prepare.mock.calls.map(([sql]) => sql).filter((sql): sql is string => typeof sql === "string");
			repairSql = sqls.find(sql => /SELECT\b[\s\S]*\bFROM\s+messages\b[\s\S]*\bcost_total\s*=\s*0\b/i.test(sql));
		} finally {
			prepare.mockRestore();
		}

		expect(repairSql).toBeDefined();
		const plan = db
			.query<{ detail: string }, number[]>(`EXPLAIN QUERY PLAN ${repairSql}`)
			.all(...(repairSql!.includes("?") ? [cutoff] : []));
		expect(plan.map(row => row.detail).join("\n")).toMatch(
			/SEARCH messages USING INDEX idx_messages_timestamp \(timestamp>\?\)/,
		);

		const requests = getRecentRequests(10);
		const recent = requests.find(r => r.entryId === "recent-zero-cost");
		const old = requests.find(r => r.entryId === "old-zero-cost");
		expect(recent?.usage.cost.total).toBeCloseTo(expectedCodexGptCost().total, 8);
		expect(old?.usage.cost.total).toBe(0);

		// A later dashboard read on the same connection still repairs its older rows.
		await initDb();
		expect(getRecentRequests(10).find(r => r.entryId === "old-zero-cost")?.usage.cost.total).toBeCloseTo(
			expectedCodexGptCost().total,
			8,
		);
	});
});
