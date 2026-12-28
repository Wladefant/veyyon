/**
 * Snapshot exchange must preserve every citation and revision between independent
 * databases. Large strings must survive export, and independent withdrawals must
 * converge. A genuine fork must roll back earlier writes. Transport is out of scope.
 */
import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { SharedMemoryStore } from "@veyyon/mnemopi/core/shared-memory";
import { parseSnapshot } from "@veyyon/mnemopi/core/shared-memory-jsonl";
import type { ArchitecturalTruthTriple, EpisodicMemoryRecord } from "@veyyon/mnemopi/core/shared-memory-types";
import { episode, FIRST, LAST, NEXT, replacement, truth } from "./helpers/shared-memory";

const header = { format: "veyyon.shared-memory", version: 1, episodes: 0, truths: 0 };

function snapshot(episodes: readonly unknown[], truths: readonly unknown[]): string {
	return [
		{ ...header, episodes: episodes.length, truths: truths.length },
		...episodes.map(record => ({ kind: "episode", record })),
		...truths.map(record => ({ kind: "truth", record })),
	]
		.map(value => JSON.stringify(value))
		.join("\n");
}

function withHistory(store: SharedMemoryStore): void {
	store.recordTruth(truth());
	store.recordEpisode(episode({ id: "z" }));
	store.recordEpisode(episode({ id: "a", supersedesId: "z", createdAt: NEXT, files: [], decisions: [] }));
	store.recordTruth(replacement(), { supersedesId: "t1" });
	store.retractTruth("t2", LAST);
	store.recordTruth(truth({ id: "global", project: undefined, tags: undefined, confidence: 0.12345678901234568 }));
}

describe("versioned shared memory JSONL", () => {
	it("has a version even for an empty bank and detects truncated exports", () => {
		using db = new Database(":memory:");
		const store = new SharedMemoryStore(db);
		expect(store.exportJsonl()).toBe(`${JSON.stringify(header)}\n`);
		store.importJsonl(store.exportJsonl());
		withHistory(store);
		const bytes = store.exportJsonl();
		expect(() => store.importJsonl(bytes.split("\n").slice(0, -2).join("\n"))).toThrow();
		expect(store.exportJsonl()).toBe(bytes);
	});

	it("round trips all history independent of line order and remains byte-stable on retries", () => {
		using source = new Database(":memory:");
		using target = new Database(":memory:");
		const a = new SharedMemoryStore(source);
		const b = new SharedMemoryStore(target);
		withHistory(a);
		const bytes = a.exportJsonl();
		const [first, ...lines] = bytes.trimEnd().split("\n");
		expect(JSON.parse(first)).toEqual({ ...header, episodes: 2, truths: 3 });
		expect(lines.map(line => JSON.parse(line).record.id)).toEqual(["a", "z", "global", "t1", "t2"]);
		b.importJsonl([first, ...lines.reverse()].join("\r\n"));
		expect(b.exportJsonl()).toBe(bytes);
		expect(b.recallEpisodes({ includeHistory: true })).toEqual(a.recallEpisodes({ includeHistory: true }));
		expect(b.queryTruths({ includeHistory: true })).toEqual(a.queryTruths({ includeHistory: true }));
		expect(b.queryTruths().map(row => row.id)).toEqual(["global"]);
		const before = target.query("SELECT total_changes() AS n").get();
		b.importJsonl(bytes);
		expect(target.query("SELECT total_changes() AS n").get()).toEqual(before);
		expect(b.exportJsonl()).toBe(bytes);
	});

	it("round trips the reported 1,867,776-character summary through two banks", () => {
		using source = new Database(":memory:");
		using target = new Database(":memory:");
		const a = new SharedMemoryStore(source);
		const b = new SharedMemoryStore(target);
		const note = episode({ summary: "a".repeat(1_867_776) });
		a.recordEpisode(note);
		const bytes = a.exportJsonl();
		b.importJsonl(bytes);
		expect(b.recallEpisodes()).toEqual([note]);
		expect(b.exportJsonl()).toBe(bytes);
	});

	it("detects a nested duplicate key after a long string containing escaped quotes, colons and backslashes", () => {
		const ref = `path\\": {"ref": "quoted"}:${"x".repeat(2_000_000)}\\\\`;
		const fact = truth({
			provenance: [
				{ kind: "file", ref },
				{ kind: "symbol", ref: "Cache.open" },
			],
		});
		const valid = snapshot([], [fact]);
		const duplicate = valid.replace('"ref":"Cache.open"', '"ref":"other","\\u0072ef":"Cache.open"');
		expect(() => parseSnapshot(duplicate)).toThrow(/line 2: Duplicate object key/);
		expect(parseSnapshot(valid).truths.get(fact.id)).toEqual(fact);
	});

	it("advances known facts and keeps unrelated rows and newer local history on stale replay", () => {
		using source = new Database(":memory:");
		using target = new Database(":memory:");
		const a = new SharedMemoryStore(source);
		const b = new SharedMemoryStore(target);
		a.recordTruth(truth());
		const early = a.exportJsonl();
		b.recordEpisode(episode());
		b.importJsonl(early);
		a.recordTruth(replacement(), { supersedesId: "t1" });
		b.importJsonl(a.exportJsonl());
		expect(b.queryTruths()).toEqual([replacement()]);
		a.retractTruth("t2", LAST);
		b.importJsonl(a.exportJsonl());
		const latest = b.exportJsonl();
		b.importJsonl(early);
		expect(b.queryTruths()).toEqual([]);
		expect(b.recallEpisodes()).toEqual([episode()]);
		expect(b.exportJsonl()).toBe(latest);
		expect(() => b.importJsonl(snapshot([], [truth(), replacement()]))).toThrow();
		expect(b.exportJsonl()).toBe(latest);
	});

	it("converges on the later independent retraction in both directions and exchanges unrelated facts", () => {
		using left = new Database(":memory:");
		using right = new Database(":memory:");
		const a = new SharedMemoryStore(left);
		const b = new SharedMemoryStore(right);
		a.recordTruth(truth());
		b.importJsonl(a.exportJsonl());
		a.retractTruth("t1", NEXT);
		b.retractTruth("t1", LAST);
		const local = truth({ id: "a", subject: "queue" });
		const remote = truth({ id: "b", subject: "storage" });
		a.recordTruth(local);
		b.recordTruth(remote);
		const february = a.exportJsonl();
		const march = b.exportJsonl();

		a.importJsonl(march);
		b.importJsonl(february);
		const merged = a.exportJsonl();
		expect(b.exportJsonl()).toBe(merged);
		for (const [db, store] of [
			[left, a],
			[right, b],
		] as const) {
			expect(store.queryTruths()).toEqual([local, remote]);
			expect(store.queryTruths({ subject: "cache", includeHistory: true })).toEqual([
				truth({ status: "retracted", updatedAt: LAST }),
			]);
			const before = db.query("SELECT total_changes() AS n").get();
			store.importJsonl(february);
			store.importJsonl(march);
			store.importJsonl(merged);
			store.retractTruth("t1", LAST);
			expect(() => store.retractTruth("t1", NEXT)).toThrow(/"t1"/);
			expect(db.query("SELECT total_changes() AS n").get()).toEqual(before);
			expect(store.exportJsonl()).toBe(merged);
		}
	});

	it("rolls back a compatible retraction and an episode when a different truth forks", () => {
		using db = new Database(":memory:");
		const store = new SharedMemoryStore(db);
		const unrelated = truth({ id: "other", subject: "queue", status: "retracted", updatedAt: NEXT });
		const withdrawn = truth({ status: "retracted", updatedAt: NEXT });
		store.importJsonl(snapshot([], [unrelated, withdrawn]));
		const before = store.exportJsonl();
		const later = { ...withdrawn, updatedAt: LAST };
		for (const fork of [
			[{ ...later, object: "different" }],
			[{ ...later, provenance: [{ kind: "issue", ref: "editor#99" }] }],
			[{ ...later, confidence: 0.1 }],
			[{ ...later, tags: [] }],
			[{ ...withdrawn, confidence: 0.1 }],
			[{ ...withdrawn, confidence: 0.1, updatedAt: "2026-01-15T00:00:00.000Z" }],
			[truth({ updatedAt: LAST, confidence: 0.2 })],
			[truth({ status: "superseded", updatedAt: NEXT, supersededById: "t2" }), replacement()],
		]) {
			const batch = snapshot([episode()], [{ ...unrelated, updatedAt: LAST }, ...fork]);
			expect(() => store.importJsonl(batch)).toThrow(/"t1"/);
			expect(store.exportJsonl()).toBe(before);
		}
	});

	it("rejects malformed, ambiguous or stale envelopes with a line number", () => {
		const good = JSON.stringify({ ...header, episodes: 1 });
		const entry = JSON.stringify({ kind: "episode", record: episode() });
		for (const text of [
			"",
			"null",
			"{",
			"[]",
			JSON.stringify({ ...header, version: 0 }),
			JSON.stringify({ ...header, format: "elsewhere" }),
			JSON.stringify({ ...header, extra: true }),
			JSON.stringify({ ...header, episodes: "0" }),
			JSON.stringify({ ...header, truths: -1 }),
			`${good}\n\n${entry}`,
			`${good}\n${entry}\n\n`,
			`${good}\nnull`,
			`${good}\n{`,
			`${good}\n${JSON.stringify({ kind: "unknown", record: episode() })}`,
			`${good}\n${JSON.stringify({ kind: "episode", record: episode(), extra: true })}`,
			snapshot([episode(), episode()], []),
			snapshot([], [truth(), truth()]),
		])
			expect(() => parseSnapshot(text)).toThrow(/line [0-9]+/);
	});

	it("rejects duplicate object keys even when escaped, without mistaking quoted data for keys", () => {
		using db = new Database(":memory:");
		const store = new SharedMemoryStore(db);
		const note = episode({ summary: 'A literal "id": "x", a colon: and a backslash \\' });
		const valid = snapshot([note], [truth()]);
		for (const ambiguous of [
			valid.replace('"version":1', '"version":0,"version":1'),
			valid.replace('"id":"e1"', '"id":"other","\\u0069d":"e1"'),
			valid.replace('"kind":"file"', '"kind":"symbol","kind":"file"'),
		])
			expect(() => store.importJsonl(ambiguous)).toThrow(/Duplicate object key/);
		expect(store.recallEpisodes()).toEqual([]);
		store.importJsonl(valid);
		expect(store.recallEpisodes()).toEqual([note]);
	});

	it("rejects invalid fields on both direct writes and import without committing a valid prefix", () => {
		using db = new Database(":memory:");
		const store = new SharedMemoryStore(db);
		store.recordEpisode(episode({ id: "local" }));
		const before = store.exportJsonl();
		for (const invalid of [
			{ id: "" },
			{ sessionId: " " },
			{ agentId: null },
			{ summary: " " },
			{ project: "\u0000" },
			{ files: ["valid", 1] },
			{ decisions: [{}] },
			{ outcome: undefined },
			{ tags: "one" },
			{ issueRefs: [null] },
			{ confidence: -0.01 },
			{ confidence: "0.9" },
			{ extra: true },
			{ createdAt: "2026-02-31T00:00:00.000Z" },
			{ supersedesId: null },
		]) {
			const record = { ...episode(), ...invalid };
			expect(() => store.recordEpisode(record as EpisodicMemoryRecord)).toThrow();
			expect(() => store.importJsonl(snapshot([record], [truth()]))).toThrow(/line 2/);
		}
		for (const invalid of [
			{ subject: "" },
			{ predicate: null },
			{ object: 1 },
			{ id: "\ud800" },
			{ tags: [0] },
			{ provenance: [] },
			{ provenance: [{ kind: "url", ref: "issue" }] },
			{ provenance: [{ kind: "file", ref: " " }] },
			{ provenance: [{ kind: "pr", ref: "pr", unknown: 1 }] },
			{ confidence: 1.1 },
			{ confidence: NaN },
			{ updatedAt: "2026-01-01" },
			{ createdAt: NEXT },
			{ status: "expired" },
			{ status: "superseded" },
			{ supersededById: "t2" },
		]) {
			const record = { ...truth(), ...invalid };
			expect(() => store.recordTruth(record as ArchitecturalTruthTriple)).toThrow();
			expect(() => store.importJsonl(snapshot([episode()], [record]))).toThrow(/line 3/);
		}
		expect(() => store.importJsonl(`${snapshot([episode()], [truth()])}\n{`)).toThrow(/line 4/);
		expect(store.exportJsonl()).toBe(before);
	});

	it("rejects dangling, cyclic, branching and unrelated revisions even in a well-shaped batch", () => {
		using db = new Database(":memory:");
		const store = new SharedMemoryStore(db);
		const previous = truth({ status: "superseded", supersededById: "t2", updatedAt: NEXT });
		const newer = episode({ id: "e2", supersedesId: "e1", createdAt: NEXT });
		for (const text of [
			snapshot([newer], []),
			snapshot([newer, episode({ supersedesId: "e2" })], []),
			snapshot([episode(), newer, { ...newer, id: "fork" }], []),
			snapshot([episode(), { ...newer, project: "other" }], []),
			snapshot([], [previous]),
			snapshot([], [previous, { ...replacement(), status: "superseded", supersededById: "t1", updatedAt: LAST }]),
			snapshot([], [previous, { ...previous, id: "fork" }, replacement()]),
			snapshot([], [previous, { ...replacement(), subject: "other" }]),
			snapshot([], [previous, { ...replacement(), project: "other" }]),
			snapshot([], [previous, { ...replacement(), createdAt: FIRST }]),
			snapshot([], [truth(), replacement()]),
		]) {
			expect(() => store.importJsonl(text)).toThrow();
			expect(store.exportJsonl()).toBe(`${JSON.stringify(header)}\n`);
		}
	});

	it("identifies the incoming record when two revisions claim the same link", () => {
		using db = new Database(":memory:");
		const store = new SharedMemoryStore(db);
		store.recordEpisode(episode());
		store.recordEpisode(episode({ id: "local", supersedesId: "e1", createdAt: NEXT }));
		store.recordTruth(truth());
		store.recordTruth(replacement(), { supersedesId: "t1" });
		const before = store.exportJsonl();
		const branch = episode({ id: "peer", supersedesId: "e1", createdAt: LAST });
		const predecessor = truth({ id: "other", status: "superseded", supersededById: "t2", updatedAt: NEXT });
		const alternate = { ...replacement(), id: "t3" };
		const divergent = { ...predecessor, id: "t1", supersededById: alternate.id };
		expect(() => store.importJsonl(snapshot([episode(), branch], []))).toThrow(/"peer"/);
		expect(() => store.importJsonl(snapshot([], [predecessor, replacement()]))).toThrow(/"other"/);
		expect(() => store.importJsonl(snapshot([], [divergent, alternate]))).toThrow(/"t1"/);
		expect(store.exportJsonl()).toBe(before);
	});

	it("rolls back earlier writes when a later row conflicts with a local ID or active truth", () => {
		using db = new Database(":memory:");
		const store = new SharedMemoryStore(db);
		store.recordTruth(truth());
		store.recordEpisode(episode({ id: "local" }));
		const before = store.exportJsonl();
		for (const [id, text] of [
			["local", snapshot([episode(), episode({ id: "local", summary: "other" })], [])],
			["t1", snapshot([episode()], [truth({ object: "different", updatedAt: NEXT })])],
			["t1", snapshot([episode()], [truth({ confidence: 0.5 })])],
			["t2", snapshot([episode()], [replacement()])],
		] as const) {
			expect(() => store.importJsonl(text)).toThrow(JSON.stringify(id));
			expect(store.exportJsonl()).toBe(before);
		}
	});

	it("exchanges everything else in both directions once a forked truth is excluded", () => {
		using left = new Database(":memory:");
		using right = new Database(":memory:");
		const a = new SharedMemoryStore(left);
		const b = new SharedMemoryStore(right);
		a.recordTruth(truth());
		b.importJsonl(a.exportJsonl());
		const revised = { confidence: 0.4, updatedAt: NEXT };
		a.recordTruth(truth(revised));
		a.retractTruth("t1", LAST);
		b.retractTruth("t1", LAST);
		const local = truth({ id: "a", subject: "queue" });
		const remote = truth({ id: "b", subject: "storage" });
		a.recordTruth(local);
		b.recordTruth(remote);
		a.recordEpisode(episode({ id: "left" }));
		b.recordEpisode(episode({ id: "right" }));
		const fullA = a.exportJsonl();
		const fullB = b.exportJsonl();
		expect(() => a.importJsonl(fullB)).toThrow(/"t1"/);
		expect(() => b.importJsonl(fullA)).toThrow(/"t1"/);
		expect(a.exportJsonl()).toBe(fullA);
		expect(b.exportJsonl()).toBe(fullB);

		const fromA = a.exportJsonlExcluding(["t1"]);
		const fromB = b.exportJsonlExcluding(["t1"]);
		for (const { jsonl, excludedTruthIds } of [fromA, fromB]) {
			expect(excludedTruthIds).toEqual(["t1"]);
			expect(JSON.parse(jsonl.split("\n")[0])).toEqual({ ...header, episodes: 1, truths: 1 });
		}
		// Excluding only reads the sender.
		expect(a.exportJsonl()).toBe(fullA);
		expect(b.exportJsonl()).toBe(fullB);

		a.importJsonl(fromB.jsonl);
		b.importJsonl(fromA.jsonl);
		for (const store of [a, b]) {
			expect(store.queryTruths()).toEqual([local, remote]);
			expect(store.recallEpisodes().map(row => row.id)).toEqual(["left", "right"]);
		}
		const history = { subject: "cache", includeHistory: true };
		expect(a.queryTruths(history)).toEqual([truth({ ...revised, status: "retracted", updatedAt: LAST })]);
		expect(b.queryTruths(history)).toEqual([truth({ status: "retracted", updatedAt: LAST })]);
		expect(a.exportJsonlExcluding(["t1"]).jsonl).toBe(b.exportJsonlExcluding(["t1"]).jsonl);
	});

	it("omits the whole revision chain whichever of its records is named", () => {
		using db = new Database(":memory:");
		using peer = new Database(":memory:");
		const store = new SharedMemoryStore(db);
		const receiver = new SharedMemoryStore(peer);
		store.recordTruth(truth());
		store.recordTruth(replacement(), { supersedesId: "t1" });
		const newest = truth({ id: "t3", object: "shared", createdAt: LAST, updatedAt: LAST });
		store.recordTruth(newest, { supersedesId: "t2" });
		const unrelated = truth({ id: "other", subject: "queue" });
		store.recordTruth(unrelated);
		store.recordEpisode(episode());
		for (const named of [["t1"], ["t2"], ["t3"], ["t3", "t1", "t3"]]) {
			const { jsonl, excludedTruthIds } = store.exportJsonlExcluding(named);
			expect(excludedTruthIds).toEqual(["t1", "t2", "t3"]);
			const parsed = parseSnapshot(jsonl);
			expect([...parsed.truths.keys()]).toEqual(["other"]);
			expect([...parsed.episodes.keys()]).toEqual(["e1"]);
		}
		receiver.importJsonl(store.exportJsonlExcluding(["t2"]).jsonl);
		expect(receiver.queryTruths({ includeHistory: true })).toEqual([unrelated]);
		expect(store.exportJsonlExcluding(["other"]).excludedTruthIds).toEqual(["other"]);
		expect(store.exportJsonlExcluding([])).toEqual({ jsonl: store.exportJsonl(), excludedTruthIds: [] });
		for (const unknown of ["missing", "e1"]) {
			expect(() => store.exportJsonlExcluding(["t1", unknown])).toThrow(`Unknown truth ID (record ID "${unknown}")`);
		}
	});
});
