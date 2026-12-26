import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { initBeam } from "@veyyon/mnemopi/core/beam/schema";
import { invalidate } from "@veyyon/mnemopi/core/beam/store";
import type { BeamMemoryState } from "@veyyon/mnemopi/core/beam/types";
import { openDatabase } from "@veyyon/mnemopi/db";

let beam: BeamMemoryState;
const cache = new Set<string>();

beforeEach(() => {
	const db = openDatabase(":memory:");
	initBeam(db);
	cache.add("query");
	const caches = { timestampParse: new Map(), extractionBuffer: [], queryCache: { invalidate: () => cache.clear() } };
	beam = {
		db,
		dbPath: ":memory:",
		sessionId: "a",
		authorId: "author",
		authorType: "user",
		channelId: "channel",
		useCloud: false,
		pluginManager: null,
		annotations: null,
		triples: null,
		episodicGraph: null,
		veracityConsolidator: null,
		caches,
		config: {
			workingMemoryLimit: 1000,
			workingMemoryTtlHours: 24,
			recencyHalflifeHours: 72,
			vecWeight: 0.5,
			ftsWeight: 0.3,
			importanceWeight: 0.2,
			useCloud: false,
			localLlmEnabled: false,
			maxEpisodeChars: 100_000,
		},
	};
	db.run(
		"INSERT INTO working_memory (id, content, session_id, scope) VALUES ('wm-1', 'one', 'a', 'session'), ('wm-2', 'two', 'a', 'session'), ('wm-%_', 'literal', 'a', 'session')",
	);
});

afterEach(() => beam.db.close());

function summary(id: string, sources: string, session = "a", scope = "session", until: string | null = null) {
	beam.db
		.prepare(
			"INSERT INTO episodic_memory (id, content, summary_of, session_id, scope, valid_until) VALUES (?, 'summary', ?, ?, ?, ?)",
		)
		.run(id, sources, session, scope, until);
}

function expiry(id: string) {
	return beam.db.prepare("SELECT valid_until FROM episodic_memory WHERE id = ?").get(id);
}

describe("beam store invalidation", () => {
	it("retires the source and its summary together and clears cached queries", () => {
		summary("both", "wm-1,wm-2");
		expect(invalidate(beam, "wm-1")).toBe(true);
		const source = beam.db.prepare("SELECT valid_until FROM working_memory WHERE id = 'wm-1'").get();
		expect(source).toEqual({ valid_until: expect.any(String) });
		expect(expiry("both")).toEqual(source);
		expect(cache.size).toBe(0);
	});

	it("matches complete source IDs literally", () => {
		summary("longer", "wm-10,wm-11");
		summary("literal", "wm-2,wm-%_");
		invalidate(beam, "wm-1");
		invalidate(beam, "wm-%_");
		expect(expiry("longer")).toEqual({ valid_until: null });
		expect(expiry("literal")).toEqual({ valid_until: expect.any(String) });
	});

	it("retires a future-dated summary while preserving an earlier retirement time", () => {
		const earlier = "2024-01-01T00:00:00Z";
		summary("old", "wm-1", "a", "session", earlier);
		summary("active", "wm-1", "a", "session", "2099-01-01T00:00:00Z");
		expect(invalidate(beam, "wm-1")).toBe(true);
		const source = beam.db.prepare("SELECT valid_until FROM working_memory WHERE id = 'wm-1'").get();
		expect(expiry("active")).toEqual(source);
		expect(expiry("old")).toEqual({ valid_until: earlier });
	});

	it("skips the summary cascade for an empty working memory ID", () => {
		beam.db.run("INSERT INTO working_memory (id, content, session_id, scope) VALUES ('', 'empty', 'a', 'session')");
		beam.db.run(
			"INSERT INTO episodic_memory (id, content, session_id, scope) VALUES ('plain', 'episode', 'a', 'session')",
		);
		summary("unrelated", "wm-2,");
		expect(invalidate(beam, "")).toBe(true);
		expect(expiry("plain")).toEqual({ valid_until: null });
		expect(expiry("unrelated")).toEqual({ valid_until: null });
	});

	it("reaches only global summaries in another session", () => {
		summary("private", "wm-1", "b");
		summary("shared", "wm-1", "b", "global");
		invalidate(beam, "wm-1");
		expect(expiry("private")).toEqual({ valid_until: null });
		expect(expiry("shared")).toEqual({ valid_until: expect.any(String) });
	});

	it("clears cached queries on direct episodic invalidation and leaves them on a miss", () => {
		summary("episode", "wm-1");
		expect(invalidate(beam, "missing")).toBe(false);
		expect(cache.size).toBe(1);
		expect(invalidate(beam, "episode")).toBe(true);
		expect(cache.size).toBe(0);
	});
});
