import type { Database } from "bun:sqlite";
import {
	checkEpisodeLink,
	confidence,
	encodeSnapshot,
	parseEpisode,
	parseSnapshot,
	parseTruth,
	recordConflict,
	sameClaim,
	text,
	timestamp,
} from "./shared-memory-jsonl";
import type {
	ArchitecturalTruthTriple,
	EpisodeQuery,
	EpisodicMemoryRecord,
	SelectiveExport,
	TruthQuery,
} from "./shared-memory-types";

// The canonical payload is also the wire record. Generated columns keep search
// indexes and uniqueness constraints in sync without rewriting JSON in SQLite.
const SCHEMA = `
	CREATE TABLE IF NOT EXISTS shared_episodes (
		payload TEXT NOT NULL CHECK (json_valid(payload)),
		id TEXT AS (json_extract(payload, '$.id')) NOT NULL UNIQUE,
		project TEXT AS (json_extract(payload, '$.project')) NOT NULL,
		confidence REAL AS (json_extract(payload, '$.confidence')) NOT NULL,
		created_at TEXT AS (json_extract(payload, '$.createdAt')) NOT NULL,
		supersedes_id TEXT AS (json_extract(payload, '$.supersedesId')) UNIQUE
	);
	CREATE INDEX IF NOT EXISTS shared_episodes_recall ON shared_episodes(project, confidence DESC, created_at DESC, id);
	CREATE TABLE IF NOT EXISTS architectural_truths (
		payload TEXT NOT NULL CHECK (json_valid(payload)),
		id TEXT AS (json_extract(payload, '$.id')) NOT NULL UNIQUE,
		project TEXT AS (coalesce(json_extract(payload, '$.project'), '')) NOT NULL,
		subject TEXT AS (json_extract(payload, '$.subject')) NOT NULL,
		predicate TEXT AS (json_extract(payload, '$.predicate')) NOT NULL,
		status TEXT AS (json_extract(payload, '$.status')) NOT NULL,
		confidence REAL AS (json_extract(payload, '$.confidence')) NOT NULL,
		updated_at TEXT AS (json_extract(payload, '$.updatedAt')) NOT NULL,
		successor_id TEXT AS (json_extract(payload, '$.supersededById')) UNIQUE
	);
	CREATE UNIQUE INDEX IF NOT EXISTS active_architectural_truth
		ON architectural_truths(project, subject, predicate) WHERE status = 'active';
	CREATE INDEX IF NOT EXISTS architectural_truths_recall
		ON architectural_truths(project, confidence DESC, updated_at DESC, id);
`;

interface Payload {
	payload: string;
}

type Table = "shared_episodes" | "architectural_truths";

function selectRecords(db: Database, table: Table, options: EpisodeQuery & TruthQuery): Payload[] {
	const episodes = table === "shared_episodes";
	const time = episodes ? "created_at" : "updated_at";
	const conditions: string[] = [];
	const values: (string | number)[] = [];
	function match(condition: string, value: string | undefined): void {
		if (value === undefined) return;
		conditions.push(condition);
		values.push(text(value));
	}

	if (options.includeHistory !== true) {
		conditions.push(
			episodes
				? "NOT EXISTS (SELECT 1 FROM shared_episodes newer WHERE newer.supersedes_id = r.id)"
				: "status = 'active'",
		);
	}
	match("project = ?", options.project);
	match("EXISTS (SELECT 1 FROM json_each(r.payload, '$.tags') WHERE value = ?)", options.tag);
	if (episodes) {
		match("json_extract(payload, '$.agentId') = ?", options.agentId);
		match("json_extract(payload, '$.sessionId') = ?", options.sessionId);
		match("EXISTS (SELECT 1 FROM json_each(r.payload, '$.issueRefs') WHERE value = ?)", options.issueRef);
	} else {
		match("subject = ?", options.subject);
		match("predicate = ?", options.predicate);
		match("json_extract(payload, '$.object') = ?", options.object);
		match(
			`EXISTS (SELECT 1 FROM json_each(r.payload, '$.provenance')
			WHERE json_extract(value, '$.kind') = 'issue' AND json_extract(value, '$.ref') = ?)`,
			options.issueRef,
		);
	}
	if (options.since !== undefined) {
		conditions.push(`${time} >= ?`);
		values.push(timestamp(options.since));
	}
	if (options.minConfidence !== undefined) {
		conditions.push("confidence >= ?");
		values.push(confidence(options.minConfidence));
	}
	if (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 0)) {
		throw new RangeError("Limit must be a nonnegative integer");
	}
	const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
	using statement = db.prepare<Payload, (string | number)[]>(
		`SELECT payload FROM ${table} r ${where} ORDER BY confidence DESC, ${time} DESC, id LIMIT ?`,
	);
	return statement.all(...values, options.limit ?? -1);
}

/** Shares the bank's connection. The caller retains ownership of its lifetime. */
export class SharedMemoryStore {
	readonly #db: Database;

	constructor(db: Database) {
		this.#db = db;
		db.exec(SCHEMA);
	}

	recordEpisode(input: EpisodicMemoryRecord): void {
		const episode = parseEpisode(input);
		this.#db
			.transaction(() => {
				if (episode.supersedesId !== undefined) checkEpisodeLink(episode, this.#episode(episode.supersedesId));
				this.#putEpisode(episode, false);
			})
			.immediate();
	}

	#episode(id: string): EpisodicMemoryRecord | undefined {
		const row = this.#db.query<Payload, [string]>("SELECT payload FROM shared_episodes WHERE id = ?").get(id);
		return row ? JSON.parse(row.payload) : undefined;
	}

	#putEpisode(episode: EpisodicMemoryRecord, importing: boolean): void {
		const current = this.#episode(episode.id);
		const payload = JSON.stringify(episode);
		if (current) {
			if (JSON.stringify(current) === payload) return;
			// Episodes have no revision clock. A peer can only revise a shared copy
			// with a new ID, never by choosing a winner based on arrival order.
			if (
				importing ||
				current.project !== episode.project ||
				current.agentId !== episode.agentId ||
				current.sessionId !== episode.sessionId ||
				current.createdAt !== episode.createdAt ||
				current.supersedesId !== episode.supersedesId ||
				this.#db.query("SELECT 1 FROM shared_episodes WHERE supersedes_id = ?").get(episode.id)
			) {
				throw recordConflict(episode.id, "Conflicting episode ID or historical revision");
			}
		}
		const result = this.#db
			.query(`INSERT INTO shared_episodes (payload) VALUES (?)
			ON CONFLICT(id) DO UPDATE SET payload = excluded.payload
			ON CONFLICT(supersedes_id) DO NOTHING`)
			.run(payload);
		if (!result.changes) throw recordConflict(episode.id, "Conflicting episode successor");
	}

	recallEpisodes(query: EpisodeQuery = {}): EpisodicMemoryRecord[] {
		return selectRecords(this.#db, "shared_episodes", query).map(row => JSON.parse(row.payload));
	}

	recordTruth(input: ArchitecturalTruthTriple, options: { readonly supersedesId?: string } = {}): void {
		const truth = parseTruth(input);
		if (truth.status !== "active") throw new Error("Only active truths can be recorded directly");
		this.#db
			.transaction(() => {
				if (options.supersedesId !== undefined) {
					const old = this.#truth(text(options.supersedesId));
					if (!old || !sameClaim(old, truth) || old.id === truth.id)
						throw recordConflict(truth.id, "Unrelated truth predecessor");
					// A repeated replacement already has this link. Never retarget it.
					if (old.supersededById !== truth.id) {
						if (old.status !== "active" || old.updatedAt >= truth.createdAt || this.#truth(truth.id)) {
							throw recordConflict(truth.id, "A replacement requires a new ID and a newer fact");
						}
						this.#saveTruth({
							...old,
							status: "superseded",
							updatedAt: truth.createdAt,
							supersededById: truth.id,
						});
					}
				}
				this.#putTruth(truth, false);
			})
			.immediate();
	}

	retractTruth(id: string, updatedAt: string): void {
		this.#db
			.transaction(() => {
				const truth = this.#truth(text(id));
				if (!truth) throw recordConflict(id, "Unknown truth ID");
				if (truth.status === "retracted" && truth.updatedAt === updatedAt) return;
				if (truth.status !== "active" || timestamp(updatedAt) <= truth.updatedAt)
					throw recordConflict(id, "Invalid truth retraction");
				this.#saveTruth({ ...truth, status: "retracted", updatedAt });
			})
			.immediate();
	}

	#truth(id: string): ArchitecturalTruthTriple | undefined {
		const row = this.#db.query<Payload, [string]>("SELECT payload FROM architectural_truths WHERE id = ?").get(id);
		return row ? JSON.parse(row.payload) : undefined;
	}

	#putTruth(truth: ArchitecturalTruthTriple, importing: boolean): void {
		const current = this.#truth(truth.id);
		if (current) {
			// Independent withdrawals can differ only in time. Compare the entire
			// canonical record so divergent evidence still aborts the transaction.
			const bothRetracted = importing && current.status === "retracted" && truth.status === "retracted";
			const comparable = bothRetracted ? { ...current, updatedAt: truth.updatedAt } : current;
			if (JSON.stringify(comparable) === JSON.stringify(truth)) {
				if (bothRetracted && truth.updatedAt > current.updatedAt) this.#saveTruth(truth);
				return;
			}
			if (!sameClaim(current, truth) || current.object !== truth.object || current.createdAt !== truth.createdAt) {
				throw recordConflict(truth.id, "Conflicting truth ID");
			}
			if (importing && truth.status === "active" && truth.updatedAt < current.updatedAt) return;
			if (current.status !== "active" || truth.updatedAt <= current.updatedAt) {
				throw recordConflict(truth.id, "Conflicting or stale truth revision");
			}
		}
		this.#saveTruth(truth);
	}

	#saveTruth(truth: ArchitecturalTruthTriple): void {
		const result = this.#db
			.query(`INSERT INTO architectural_truths (payload) VALUES (?)
			ON CONFLICT(successor_id) DO NOTHING
			ON CONFLICT(id) DO UPDATE SET payload = excluded.payload
			ON CONFLICT(project, subject, predicate) WHERE status = 'active' DO NOTHING`)
			.run(JSON.stringify(parseTruth(truth)));
		if (!result.changes) {
			if (truth.supersededById !== undefined) throw recordConflict(truth.id, "Conflicting truth predecessor");
			throw recordConflict(truth.id, "Conflicting active truth. Specify supersedesId to replace it.");
		}
	}

	queryTruths(query: TruthQuery = {}): ArchitecturalTruthTriple[] {
		return selectRecords(this.#db, "architectural_truths", query).map(row => JSON.parse(row.payload));
	}

	exportJsonl(): string {
		return this.#db.transaction(() => this.#encode([]))();
	}

	/**
	 * Export without the named truths and every revision linked to them, so that
	 * the rest can still be exchanged while banks disagree. The bank is unchanged.
	 */
	exportJsonlExcluding(truthIds: readonly string[]): SelectiveExport {
		return this.#db.transaction(() => {
			for (const id of truthIds) if (!this.#truth(text(id))) throw recordConflict(id, "Unknown truth ID");
			// Follow successor links both ways: a partial chain would not import.
			const excludedTruthIds = this.#db
				.query<{ id: string }, [string]>(`WITH RECURSIVE linked(id) AS (
					SELECT value FROM json_each(?)
					UNION
					SELECT other.id FROM linked
					JOIN architectural_truths named ON named.id = linked.id
					JOIN architectural_truths other ON other.id = named.successor_id OR other.successor_id = named.id
				) SELECT id FROM linked ORDER BY id`)
				.all(JSON.stringify(truthIds))
				.map(row => row.id);
			return { jsonl: this.#encode(excludedTruthIds), excludedTruthIds };
		})();
	}

	#encode(excludedTruthIds: readonly string[]): string {
		const read = (table: Table, excluded: readonly string[]) =>
			this.#db
				.query<Payload, [string]>(
					`SELECT payload FROM ${table} WHERE id NOT IN (SELECT value FROM json_each(?)) ORDER BY id`,
				)
				.all(JSON.stringify(excluded))
				.map(row => row.payload);
		return encodeSnapshot(read("shared_episodes", []), read("architectural_truths", excludedTruthIds));
	}

	importJsonl(source: string): void {
		const { episodes, truths } = parseSnapshot(source);
		this.#db
			.transaction(() => {
				for (const episode of episodes.values()) this.#putEpisode(episode, true);
				// Release the predecessor's active slot before installing its successor,
				// regardless of the sender's ID ordering.
				for (const truth of truths.values()) if (truth.status !== "active") this.#putTruth(truth, true);
				for (const truth of truths.values()) if (truth.status === "active") this.#putTruth(truth, true);
			})
			.immediate();
	}
}
