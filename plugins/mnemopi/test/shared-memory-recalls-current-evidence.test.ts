/**
 * Shared recall must keep another agent's evidence across bank opens without
 * reviving old decisions or replacing a contradictory claim by accident.
 * These exercise real SQLite handles. Snapshot validation has its own suite.
 */
import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Mnemopi } from "@veyyon/mnemopi";
import { SharedMemoryStore } from "@veyyon/mnemopi/core/shared-memory";
import { removeWithRetries } from "@veyyon/utils/temp";
import { episode, FIRST, LAST, NEXT, replacement, truth } from "./helpers/shared-memory";

// Finish the callback before cleanup so SQLite can release its file handles on Windows.
async function withBankFile(check: (dbPath: string) => void): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "shared-bank-"));
	try {
		check(join(dir, "memory.db"));
	} finally {
		await removeWithRetries(dir);
	}
}

describe("shared memory in a Mnemopi bank", () => {
	it("retains cross-agent evidence across reopen and leaves text memories separate", async () => {
		await withBankFile(dbPath => {
			const writer = new Mnemopi({ dbPath, noEmbeddings: true, sessionId: "session-a" });
			let id: string;
			try {
				id = writer.remember("Separate note", { extract: false });
				writer.shared.recordEpisode(episode());
				writer.shared.recordTruth(truth());
			} finally {
				writer.close();
			}
			const reader = new Mnemopi({ dbPath, noEmbeddings: true, sessionId: "session-b" });
			try {
				expect(reader.shared.recallEpisodes()).toEqual([episode()]);
				expect(reader.shared.queryTruths()).toEqual([truth()]);
				expect(reader.get(id)).toMatchObject({ content: "Separate note" });
				expect(reader.getStats().total_memories).toBe(1);
				expect(reader.getStats().beam.triples.total).toBe(0);
			} finally {
				reader.close();
			}
		});
	});

	it("shares the caller's connection and leaves ownership with the caller", () => {
		using db = new Database(":memory:", { strict: true });
		const memory = new Mnemopi({ db, noEmbeddings: true });
		try {
			memory.shared.recordEpisode(episode());
			memory.shared.recordTruth(truth());
		} finally {
			memory.close();
		}
		const other = new SharedMemoryStore(db);
		expect(other.recallEpisodes()).toEqual([episode()]);
		expect(other.queryTruths()).toEqual([truth()]);
	});

	it("deduplicates retries and ranks by confidence, recency and ID before limiting", () => {
		using db = new Database(":memory:");
		const store = new SharedMemoryStore(db);
		const older = episode();
		const recent = episode({ id: "z", agentId: "worker", sessionId: "b", createdAt: NEXT });
		const tie = episode({ id: "a", createdAt: NEXT });
		const weak = episode({ id: "weak", confidence: 0, createdAt: LAST });
		const other = episode({ id: "other", project: "other", confidence: 1 });
		for (const item of [recent, weak, other, older, tie, older]) store.recordEpisode(item);
		expect(store.recallEpisodes()).toEqual([other, tie, recent, older, weak]);
		expect(store.recallEpisodes({ project: "editor", limit: 2 })).toEqual([tie, recent]);
		expect(store.recallEpisodes({ since: NEXT, minConfidence: 0.9, agentId: "worker", sessionId: "b" })).toEqual([
			recent,
		]);
		expect(store.recallEpisodes({ project: "editor", tag: "offline", issueRef: "tools#84", since: LAST })).toEqual([
			weak,
		]);
		expect(store.recallEpisodes({ tag: "off" })).toEqual([]);
		expect(store.recallEpisodes({ issueRef: "editor#4" })).toEqual([]);
		expect(store.recallEpisodes({ limit: 0 })).toEqual([]);
	});

	it("edits a current episode without changing its identity or creating another row", () => {
		using db = new Database(":memory:");
		const store = new SharedMemoryStore(db);
		store.recordEpisode(episode());
		const edited = episode({ summary: "Review complete", files: [], outcome: "verified", confidence: 1 });
		store.recordEpisode(edited);
		for (const change of [
			{ project: "other" },
			{ agentId: "worker" },
			{ sessionId: "session-b" },
			{ createdAt: NEXT },
		]) {
			expect(() => store.recordEpisode({ ...edited, ...change })).toThrow();
		}
		expect(store.recallEpisodes({ includeHistory: true })).toEqual([edited]);
	});

	it("keeps a single forward chain of episodes per project, even through filter changes", () => {
		using db = new Database(":memory:");
		const store = new SharedMemoryStore(db);
		store.recordEpisode(episode());
		const newer = episode({ id: "e2", supersedesId: "e1", tags: [], createdAt: NEXT, agentId: "worker" });
		store.recordEpisode(newer);
		store.recordEpisode(newer);
		expect(store.recallEpisodes({ tag: "offline" })).toEqual([]);
		expect(store.recallEpisodes()).toEqual([newer]);
		expect(store.recallEpisodes({ includeHistory: true })).toEqual([newer, episode()]);
		for (const invalid of [
			episode({ id: "fork", supersedesId: "e1", createdAt: LAST }),
			episode({ id: "back", supersedesId: "e2" }),
			episode({ id: "cross", supersedesId: "e2", project: "other", createdAt: LAST }),
			episode({ id: "lost", supersedesId: "absent", createdAt: LAST }),
			episode({ id: "loop", supersedesId: "loop" }),
			episode({ summary: "rewritten history" }),
		])
			expect(() => store.recordEpisode(invalid)).toThrow();
		expect(store.recallEpisodes({ includeHistory: true })).toEqual([newer, episode()]);
		const edited = { ...newer, summary: "Review complete" };
		store.recordEpisode(edited);
		expect(store.recallEpisodes({ includeHistory: true })).toEqual([edited, episode()]);
	});

	it("matches exact graph scope and provenance, and ranks by update time", () => {
		using db = new Database(":memory:");
		const store = new SharedMemoryStore(db);
		const local = truth();
		const other = truth({ id: "alpha", project: "other", updatedAt: NEXT });
		const global = truth({ id: "global", project: undefined, tags: undefined, updatedAt: NEXT });
		const weak = truth({ id: "weak", subject: "db", confidence: 0.5, updatedAt: LAST });
		const prOnly = truth({ id: "pr", predicate: "policy", provenance: [{ kind: "pr", ref: "editor#42" }] });
		for (const item of [weak, global, other, local, prOnly, local]) store.recordTruth(item);
		expect(store.queryTruths({ subject: "cache", predicate: "scope" }).map(row => row.id)).toEqual([
			"alpha",
			"global",
			"t1",
		]);
		expect(
			store.queryTruths({ project: "editor", issueRef: "editor#42", tag: "storage", minConfidence: 0.9 }),
		).toEqual([local]);
		expect(store.queryTruths({ since: NEXT, limit: 2 }).map(row => row.id)).toEqual(["alpha", "global"]);
		expect(store.queryTruths({ subject: "cache' OR 1=1 --" })).toEqual([]);
		expect(store.queryTruths({ project: "editor", predicate: "policy" })).toEqual([prOnly]);
		expect(store.queryTruths({ tag: "stor" })).toEqual([]);
		expect(store.queryTruths({ issueRef: "editor#4" })).toEqual([]);
	});

	it("updates evidence under a stable ID but requires an explicit newer replacement for contradictions", () => {
		using db = new Database(":memory:");
		const store = new SharedMemoryStore(db);
		store.recordTruth(truth());
		const revised = truth({ updatedAt: NEXT, confidence: 1, provenance: [{ kind: "agent", ref: "worker" }] });
		store.recordTruth(revised);
		expect(store.queryTruths()).toEqual([revised]);
		for (const invalid of [
			truth(),
			truth({ updatedAt: NEXT, confidence: 0.1 }),
			truth({ updatedAt: LAST, object: "global" }),
			truth({ updatedAt: LAST, subject: "other" }),
			truth({ updatedAt: LAST, project: "other" }),
			replacement(),
			truth({ id: "duplicate" }),
		])
			expect(() => store.recordTruth(invalid)).toThrow();
		expect(() => store.recordTruth(replacement(), { supersedesId: revised.id })).toThrow();
		expect(store.queryTruths({ includeHistory: true })).toEqual([revised]);
	});

	it("links the retired truth atomically and never revives it on a retry or retraction", () => {
		using db = new Database(":memory:");
		const store = new SharedMemoryStore(db);
		store.recordTruth(truth());
		const newer = replacement();
		for (const invalid of [
			{ ...newer, project: "other" },
			{ ...newer, predicate: "owner" },
			{ ...newer, subject: "other" },
			{ ...newer, id: "t1" },
		])
			expect(() => store.recordTruth(invalid, { supersedesId: "t1" })).toThrow();
		expect(() => store.recordTruth(newer, { supersedesId: "missing" })).toThrow();
		expect(store.queryTruths()).toEqual([truth()]);
		store.recordTruth(newer, { supersedesId: "t1" });
		store.recordTruth(newer, { supersedesId: "t1" });
		const old = truth({ status: "superseded", supersededById: "t2", updatedAt: NEXT });
		expect(store.queryTruths()).toEqual([newer]);
		expect(store.queryTruths({ includeHistory: true })).toEqual([old, newer]);
		expect(() => store.recordTruth(truth())).toThrow();
		expect(() => store.retractTruth("t1", LAST)).toThrow();
		expect(() => store.retractTruth("t2", FIRST)).toThrow();
		store.retractTruth("t2", LAST);
		store.retractTruth("t2", LAST);
		expect(store.queryTruths()).toEqual([]);
		expect(store.queryTruths({ includeHistory: true })).toEqual([
			{ ...newer, status: "retracted", updatedAt: LAST },
			old,
		]);
		expect(() => store.recordTruth(newer)).toThrow();
		expect(() => store.recordTruth(newer, { supersedesId: "t1" })).toThrow(/"t2"/);
		expect(() => store.retractTruth("unknown", LAST)).toThrow();
	});

	it("restores the predecessor when SQLite rejects the successor inside an outer transaction", () => {
		using db = new Database(":memory:");
		const store = new SharedMemoryStore(db);
		store.recordTruth(truth());
		db.exec(`CREATE TEMP TRIGGER reject_successor BEFORE INSERT ON architectural_truths
			WHEN json_extract(NEW.payload, '$.id') = 't2'
			BEGIN SELECT RAISE(ABORT, 'successor rejected'); END`);
		db.transaction(() => {
			expect(() => store.recordTruth(replacement(), { supersedesId: "t1" })).toThrow(/successor rejected/);
			store.recordEpisode(episode());
		})();
		expect(store.queryTruths({ includeHistory: true })).toEqual([truth()]);
		expect(store.recallEpisodes()).toEqual([episode()]);
	});

	it("keeps a reader's snapshot consistent across another connection's replacement", async () => {
		await withBankFile(path => {
			using first = new Database(path, { create: true });
			first.exec("PRAGMA journal_mode=WAL");
			const writer = new SharedMemoryStore(first);
			writer.recordTruth(truth());
			using second = new Database(path);
			const reader = new SharedMemoryStore(second);
			second.transaction(() => {
				const before = reader.exportJsonl();
				writer.recordTruth(replacement(), { supersedesId: "t1" });
				expect(reader.queryTruths()).toEqual([truth()]);
				expect(reader.exportJsonl()).toBe(before);
			})();
			expect(reader.queryTruths()).toEqual([replacement()]);
			expect(reader.exportJsonl()).toBe(writer.exportJsonl());
		});
	});

	it("rejects unsafe query bounds instead of widening the results", () => {
		using db = new Database(":memory:");
		const store = new SharedMemoryStore(db);
		for (const options of [
			{ limit: -1 },
			{ limit: 0.1 },
			{ limit: Infinity },
			{ minConfidence: NaN },
			{ minConfidence: 1.1 },
			{ since: "yesterday" },
		]) {
			expect(() => store.recallEpisodes(options)).toThrow();
			expect(() => store.queryTruths(options)).toThrow();
		}
	});
});
