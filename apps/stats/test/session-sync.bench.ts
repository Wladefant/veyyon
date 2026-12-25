// Run from the repository root. See session-sync.bench.md for the paired protocol.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getSessionsDir, getStatsDbPath } from "@veyyon/utils";
import { getDashboardStats, syncAllSessions } from "../src/aggregator";
import { closeDb, getFileOffset, initDb, setFileOffset } from "../src/db";
import { parseSessionFile } from "../src/parser";

const mode = process.argv[2];
const home = process.env.STATS_BENCH_HOME;
if (!home) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "stats-bench-"));
	try {
		const seed = fs
			.readFileSync(
				"proof/docker/seed-sessions/2026-08-14T09-00-00-000Z_0198ab00-7c31-7000-9d0e-4a1f2b6c8e20.jsonl",
				"utf8",
			)
			.trim()
			.split(/\r?\n/);
		const source = fs.readFileSync("kernel/src/session/session-manager.ts", "utf8").replaceAll("\r\n", "\n");
		const fixture = path.join(root, "history");
		fs.writeFileSync(fixture, `${seed[0]}\n{"type":"service_tier_change","serviceTier":"priority"}\n`);
		for (let i = 0; fs.statSync(fixture).size < 16 * 1024 * 1024; i++) {
			const text = source.slice((i % 16) * 8192, ((i % 16) + 1) * 8192);
			const tool = {
				type: "message",
				id: `tool-${i}`,
				message: { role: "toolResult", toolCallId: `c-${i}`, content: [{ type: "text", text }] },
			};
			fs.appendFileSync(fixture, `${seed[2].replace("0198ab02", `assistant-${i}`)}\n${JSON.stringify(tool)}\n`);
		}
		fs.writeFileSync(path.join(root, "user"), `${seed[1]}\n`);
		fs.writeFileSync(
			path.join(root, "assistant"),
			`${seed[2].replace("local", "openai").replace("qwen2.5-1.5b", "gpt-5.4")}\n`,
		);
		const arms = ["incremental", "full", "dashboard"];
		if (process.env.AUDIT_SOURCE) arms.push("local");
		for (let pair = 0; pair < 10; pair++) {
			for (const arm of arms) {
				let reference: string | undefined;
				for (const revision of pair % 2 === 0 ? ["base", "head"] : ["head", "base"]) {
					const script =
						revision === "base"
							? "node_modules/bench1441/base/apps/stats/test/session-sync.bench.ts"
							: import.meta.filename;
					const guest = fs.mkdtempSync(path.join(root, "home-"));
					const env = { ...process.env, HOME: guest, USERPROFILE: guest, STATS_BENCH_HOME: guest };
					const raw = execFileSync(process.execPath, [script, arm], { encoding: "utf8", env });
					const result = JSON.parse(raw);
					process.stdout.write(`${JSON.stringify({ pair, arm, revision, ...result })}\n`);
					reference ??= result.hash;
					assert.equal(result.hash, reference);
				}
			}
		}
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
} else {
	assert.ok(getStatsDbPath().startsWith(home + path.sep) && getSessionsDir().startsWith(home + path.sep));
	const root = path.dirname(home);
	const dir = path.join(getSessionsDir(), "--repo");
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, "session.jsonl");
	const offset = fs.statSync(path.join(root, "history")).size;
	const measurements: Record<string, number> = {};
	const digest = createHash("sha256");
	async function measure<T>(name: string, run: () => Promise<T>, check: (value: T) => void, prepare?: () => void) {
		for (let i = 0; i < 3; i++) {
			prepare?.();
			const before = performance.now();
			const value = await run();
			const elapsed = performance.now() - before;
			check(value);
			if (i === 2) {
				measurements[name] = Number(elapsed.toFixed(5));
				digest.update(JSON.stringify(value).replaceAll(JSON.stringify(file).slice(1, -1), "FILE"));
			}
		}
	}
	function stage(ending: string) {
		fs.copyFileSync(path.join(root, "history"), file);
		fs.appendFileSync(file, fs.readFileSync(path.join(root, ending)));
	}
	if (mode === "local") {
		const local = process.env.AUDIT_SOURCE!;
		assert.equal(fs.statSync(local).size, 83014359);
		await measure(
			"real",
			() => parseSessionFile(local, 83014118),
			r => {
				assert.equal(r.newOffset, 83014359);
				assert.equal(r.userStats.length, 1);
			},
		);
	} else if (mode === "full") {
		stage("user");
		await measure(
			"full",
			() => parseSessionFile(file),
			r => {
				assert.equal(r.stats.length, r.toolResults.length);
				assert.ok(r.stats.length > 1000);
				assert.equal(r.newOffset, fs.statSync(file).size);
			},
		);
	} else if (mode === "incremental") {
		fs.copyFileSync(path.join(root, "assistant"), file);
		await measure(
			"short",
			() => parseSessionFile(file),
			r => assert.equal(r.stats.length, 1),
		);
		stage("user");
		await measure(
			"user",
			() => parseSessionFile(file, offset),
			r => assert.equal(r.userStats.length, 1),
		);
		stage("assistant");
		await measure(
			"assistant",
			() => parseSessionFile(file, offset),
			r => assert.equal(r.stats[0]?.usage.premiumRequests, 1),
		);
	} else {
		assert.equal(mode, "dashboard");
		fs.copyFileSync(path.join(root, "history"), file);
		const db = await initDb();
		const initial = await syncAllSessions({ workers: 1 });
		assert.ok(initial.processed > 1000);
		fs.appendFileSync(file, fs.readFileSync(path.join(root, "user")));
		await measure(
			"sync",
			async () => {
				const synced = await syncAllSessions({ workers: 1 });
				const dashboard = await getDashboardStats("all");
				return { synced, overall: dashboard.overall, offset: getFileOffset(file)?.offset };
			},
			r => {
				assert.deepEqual(r.synced, { processed: 1, files: 1 });
				assert.equal(r.offset, fs.statSync(file).size);
				assert.equal(r.overall.totalRequests, initial.processed);
			},
			() => {
				db.run("DELETE FROM user_messages");
				setFileOffset(file, offset, 0);
			},
		);
		closeDb();
	}
	process.stdout.write(
		JSON.stringify({
			...measurements,
			offset,
			rss: process.resourceUsage().maxRSS,
			hash: digest.digest("hex").slice(0, 16),
		}),
	);
}
