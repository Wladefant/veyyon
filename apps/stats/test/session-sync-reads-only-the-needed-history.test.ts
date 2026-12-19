// WHY: an incremental sync used to decode every historical payload even for a user-only
// append. Bound decoded bytes and compare all projections against a whole-file replay.
// The separate benchmark covers process RSS and the SQLite path.
import { expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import { parseSessionFile } from "@veyyon/stats/parser";
import { installStatsTestIsolation } from "./helpers/temp-agent";

const isolation = installStatsTestIsolation("stats-history-");
const priority = '{"type":"service_tier_change","serviceTier":"priority"}';
const reset = '{"type":"service_tier_change","serviceTier":null}';
const user = '{"type":"message","id":"u","message":{"role":"user","content":"Résumé 🐾"}}';
const tool =
	'{"type":"message","id":"t","message":{"role":"toolResult","toolCallId":"c","content":[{"type":"text","text":"ok"}]}}';
function reply(id: string) {
	return JSON.stringify({
		type: "message",
		id,
		parentId: "u",
		message: {
			role: "assistant",
			model: "gpt-5.4",
			api: "openai-responses",
			provider: "openai",
			usage: { input: 1 },
			content: [{ type: "toolCall", id: "c", name: "read", arguments: { path: "src" } }],
		},
	});
}

it("bounds text decoding for an append after large unrelated payloads", async () => {
	const file = isolation.current()!.join("history.jsonl");
	const prefix = `${priority}\n${JSON.stringify({ type: "custom", data: "a".repeat(1024 * 1024) })}\n`;
	for (const tail of [user, tool, reply("a"), `${reset}\n${reply("b")}`, '{"type":']) {
		await fs.writeFile(file, prefix + tail);
		const decode = vi.spyOn(TextDecoder.prototype, "decode");
		try {
			const rows = await parseSessionFile(file, Buffer.byteLength(prefix));
			expect(rows.newOffset).toBe(Buffer.byteLength(prefix) + (tail.endsWith(":") ? 0 : Buffer.byteLength(tail)));
			const bytes = decode.mock.calls.reduce((sum, [input]) => sum + (input?.byteLength ?? 0), 0);
			expect(bytes).toBeLessThan(4096);
		} finally {
			decode.mockRestore();
		}
	}
});

it("matches every projected row across escaped tiers, resets, false positives and incomplete tails", async () => {
	const file = isolation.current()!.join("tiers.jsonl");
	const escaped = '{"t\\u0079pe":"servic\\u0065_tier_change","serviceTier":"priority"}';
	const noise = [
		'{"type":"custom","data":{"type":"service_tier_change","serviceTier":null}}',
		'{"type":"service_tier_change","serviceTier":null,"type":"custom"}',
		'{"type":"service_tier_change",',
		'{"type":"message","message":{"role":"user","content":"service_tier_change"}}',
	].join("\r\n");
	const tail = [user, reply("one"), tool, reset, reply("two"), priority, reply("three")].join("\r\n");
	for (const [history, first] of [
		[escaped, 1],
		[`${priority}\n${reset}`, 0],
		[`${reset}\n${priority}`, 1],
		[`${priority}\n{"type":"service_tier_change"}`, 0],
		["", 0],
	] as const) {
		const prefix = `${history}\r\n${noise}\r\n`;
		for (const ending of ["", "\r\n" + '{"type":']) {
			await fs.writeFile(file, prefix + tail + ending);
			const whole = await parseSessionFile(file);
			const resumed = await parseSessionFile(file, Buffer.byteLength(prefix));
			expect(resumed).toEqual(whole);
			expect(resumed.stats.map(row => row.usage.premiumRequests)).toEqual([first, 0, 1]);
		}
	}
});

it("accepts a prefix ending without LF and clamps stale offsets after truncation", async () => {
	const file = isolation.current()!.join("short.jsonl");
	await fs.writeFile(file, `${priority}\n${reply("one")}`);
	expect((await parseSessionFile(file, priority.length)).stats[0]?.usage.premiumRequests).toBe(1);
	await fs.writeFile(file, user);
	expect(await parseSessionFile(file, 9999)).toEqual({
		stats: [],
		userStats: [],
		userLinks: [],
		toolCalls: [],
		toolResults: [],
		newOffset: Buffer.byteLength(user),
	});
	await fs.unlink(file);
	expect((await parseSessionFile(file, 9999)).newOffset).toBe(9999);
});

it("keeps a tier marker across a read boundary and a multi-megabyte line intact", async () => {
	const file = isolation.current()!.join("boundary.jsonl");
	const padding = JSON.stringify({ type: "custom", text: "x".repeat(16 * 1024 * 1024 - 48) });
	const history = `${[padding, priority, JSON.stringify({ type: "custom", text: "y".repeat(17 * 1024 * 1024) })].join("\r\n")}\r\n`;
	const tail = [reply("a"), tool, reset, reply("b")].join("\n");
	await fs.writeFile(file, history + tail);
	const whole = await parseSessionFile(file);
	expect(whole.newOffset).toBe(Buffer.byteLength(history + tail));
	expect(whole.stats.map(row => row.usage.premiumRequests)).toEqual([1, 0]);
	expect(await parseSessionFile(file, Buffer.byteLength(history))).toEqual(whole);
});
