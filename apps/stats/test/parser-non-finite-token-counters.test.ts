import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { emptyUsage } from "@veyyon/catalog/models";
import { initDb, insertMessageStats } from "@veyyon/stats/db";
import { parseSessionFile, rowUsage } from "@veyyon/stats/parser";
import { installStatsTestIsolation } from "./helpers/temp-agent";

const isolation = installStatsTestIsolation("@stats-counts-");
const model = { provider: "anthropic", api: "anthropic-messages", id: "claude-fable-5" };
const counts = { input: 1, output: 2, cacheRead: 4, cacheWrite: 8, totalTokens: 20 };

// JSON cannot encode NaN. Exercise the same normalization directly with each counter invalid in isolation.
for (const value of [Infinity, -Infinity, NaN]) {
	for (const complete of [true, false]) {
		it(`treats ${value} as absent in ${complete ? "complete" : "partial"} usage`, () => {
			const raw = complete ? { ...emptyUsage(), ...counts } : { ...counts, cacheWrite: undefined };
			for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) {
				const usage = rowUsage({ ...raw, [key]: value }, model, undefined);
				expect(usage[key]).toBe(0);
				expect(usage.totalTokens).toBe(20);
			}
			const usage = rowUsage({ ...raw, totalTokens: value }, model, undefined);
			expect(usage.totalTokens).toBe(complete ? 15 : 7);
		});
	}
}

it("supplies missing cost and preserves a finite recorded total", () => {
	expect(rowUsage(counts, model, undefined)).toMatchObject({ ...counts, cost: emptyUsage().cost });
});

it("stores finite counts and rebuilt totals from overflowing JSON numbers in SQLite", async () => {
	const file = isolation.current()!.join("session.jsonl");
	const entry = JSON.stringify({
		type: "message",
		id: "overflow",
		timestamp: "2026-07-12T00:00:00.000Z",
		message: {
			role: "assistant",
			provider: model.provider,
			api: model.api,
			model: model.id,
			content: [],
			stopReason: "stop",
			usage: { ...emptyUsage(), ...counts, input: "positive", cacheWrite: "negative", totalTokens: "positive" },
		},
	});
	await fs.writeFile(file, `${entry.replaceAll('"positive"', "1e999").replace('"negative"', "-1e999")}\n`);
	const { stats } = await parseSessionFile(file);
	expect(stats).toHaveLength(1);
	const db = await initDb();
	expect(insertMessageStats(stats)).toBe(1);
	expect(
		db
			.query("SELECT input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens FROM messages")
			.values(),
	).toEqual([[0, 2, 4, 0, 6]]);
});
