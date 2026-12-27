import type { ArchitecturalTruthTriple, EpisodicMemoryRecord, TruthProvenance } from "./shared-memory-types";

const FORMAT = "veyyon.shared-memory";
const VERSION = 1;

function object(value: unknown): Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError("Expected an object");
	return value as Record<string, unknown>;
}

// Rebuild records in wire order and reject fields that this version would silently discard.
function exact<T extends object>(input: Record<string, unknown>, output: T): T {
	if (Object.keys(input).some(key => !Object.hasOwn(output, key))) throw new TypeError("Unexpected field");
	return output;
}

export function text(value: unknown): string {
	if (typeof value !== "string" || !value.trim() || !value.isWellFormed() || value.includes("\0")) {
		throw new TypeError("Expected nonblank Unicode text without NUL");
	}
	return value;
}

function strings(value: unknown): string[] {
	if (!Array.isArray(value)) throw new TypeError("Expected a text array");
	return Array.from(value, text);
}

export function confidence(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
		throw new RangeError("Confidence must be between 0 and 1");
	}
	return value;
}

export function timestamp(value: unknown): string {
	// Canonical UTC values compare lexicographically in both SQLite and JavaScript.
	const iso = text(value);
	const date = new Date(iso);
	if (iso.length !== 24 || !Number.isFinite(date.getTime()) || date.toISOString() !== iso) {
		throw new RangeError("Expected a UTC timestamp with milliseconds");
	}
	return iso;
}

function citation(value: unknown): TruthProvenance {
	const row = object(value);
	const kind = row.kind;
	if (kind !== "file" && kind !== "symbol" && kind !== "issue" && kind !== "pr" && kind !== "agent") {
		throw new TypeError("Invalid provenance kind");
	}
	return exact<TruthProvenance>(row, { kind, ref: text(row.ref) });
}

export function parseEpisode(value: unknown): EpisodicMemoryRecord {
	const row = object(value);
	return exact<EpisodicMemoryRecord>(row, {
		id: text(row.id),
		agentId: text(row.agentId),
		sessionId: text(row.sessionId),
		project: text(row.project),
		summary: text(row.summary),
		decisions: strings(row.decisions),
		files: strings(row.files),
		issueRefs: strings(row.issueRefs),
		outcome: text(row.outcome),
		confidence: confidence(row.confidence),
		createdAt: timestamp(row.createdAt),
		supersedesId: row.supersedesId === undefined ? undefined : text(row.supersedesId),
		tags: strings(row.tags),
	});
}

export function parseTruth(value: unknown): ArchitecturalTruthTriple {
	const row = object(value);
	const { status, provenance } = row;
	if (status !== "active" && status !== "superseded" && status !== "retracted") {
		throw new TypeError("Invalid truth status");
	}
	if ((status === "superseded") !== (row.supersededById !== undefined)) {
		throw new TypeError("Only superseded truths must name a successor");
	}
	if (!Array.isArray(provenance) || !provenance.length) throw new TypeError("Expected at least one citation");
	const createdAt = timestamp(row.createdAt);
	const updatedAt = timestamp(row.updatedAt);
	if (updatedAt < createdAt || (status !== "active" && updatedAt === createdAt)) {
		throw new RangeError("Truth revisions must advance in time");
	}
	return exact<ArchitecturalTruthTriple>(row, {
		id: text(row.id),
		project: row.project === undefined ? undefined : text(row.project),
		subject: text(row.subject),
		predicate: text(row.predicate),
		object: text(row.object),
		provenance: Array.from(provenance, citation),
		confidence: confidence(row.confidence),
		status,
		createdAt,
		updatedAt,
		supersededById: row.supersededById === undefined ? undefined : text(row.supersededById),
		tags: row.tags === undefined ? undefined : strings(row.tags),
	});
}

export function recordConflict(id: string, reason: string): Error {
	return new Error(`${reason} (record ID ${JSON.stringify(id)})`);
}

export function checkEpisodeLink(episode: EpisodicMemoryRecord, previous: EpisodicMemoryRecord | undefined): void {
	if (!previous || previous.project !== episode.project || previous.createdAt >= episode.createdAt) {
		throw recordConflict(episode.id, "An episode must supersede an earlier episode in the same project");
	}
}

export function sameClaim(a: ArchitecturalTruthTriple, b: ArchitecturalTruthTriple): boolean {
	return a.project === b.project && a.subject === b.subject && a.predicate === b.predicate;
}

function count(value: unknown): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
		throw new TypeError("Invalid record count");
	return value;
}

interface Snapshot {
	episodes: Map<string, EpisodicMemoryRecord>;
	truths: Map<string, ArchitecturalTruthTriple>;
}

function add<T extends { id: string }>(records: Map<string, T>, record: T): void {
	if (records.has(record.id)) throw recordConflict(record.id, "Duplicate ID");
	records.set(record.id, record);
}

function readLine<T>(line: string, number: number, decode: (row: Record<string, unknown>) => T): T {
	try {
		// JSON.parse keeps the last value for a duplicate key. In valid JSON each
		// colon outside a string denotes one field, including escaped key spellings.
		let fields = 0;
		const parsed: unknown = JSON.parse(line, (_key, value: unknown) => {
			if (value !== null && typeof value === "object" && !Array.isArray(value)) fields += Object.keys(value).length;
			return value;
		});
		// Scan once, even for large fields. JSON.parse has already validated the
		// escapes, so skipping the next code unit handles both \" and \\.
		let inString = false;
		for (let i = 0; i < line.length; i++) {
			const char = line[i];
			if (inString && char === "\\") i++;
			else if (char === '"') inString = !inString;
			else if (!inString && char === ":") fields--;
		}
		if (fields !== 0) throw new TypeError("Duplicate object key");
		return decode(object(parsed));
	} catch (error) {
		// JSON parser diagnostics can contain the sender's private record contents.
		const reason = error instanceof Error && !(error instanceof SyntaxError) ? error.message : "Invalid JSON";
		throw new Error(`Shared memory line ${number}: ${reason}`);
	}
}

export function parseSnapshot(source: string): Snapshot {
	const lines = source.split(/\r?\n/);
	if (lines.at(-1) === "") lines.pop();
	const header = readLine(lines[0] ?? "", 1, row => {
		if (row.format !== FORMAT || row.version !== VERSION) throw new Error("Unsupported snapshot format or version");
		return exact(row, { format: FORMAT, version: VERSION, episodes: count(row.episodes), truths: count(row.truths) });
	});
	const episodes = new Map<string, EpisodicMemoryRecord>();
	const truths = new Map<string, ArchitecturalTruthTriple>();
	for (let i = 1; i < lines.length; i++) {
		readLine(lines[i], i + 1, row => {
			const { kind, record } = exact(row, { kind: row.kind, record: row.record });
			if (kind === "episode") add(episodes, parseEpisode(record));
			else if (kind === "truth") add(truths, parseTruth(record));
			else throw new Error("Unknown record kind");
		});
	}
	if (header.episodes !== episodes.size || header.truths !== truths.size) {
		throw new Error("Shared memory line 1: record counts differ from the snapshot");
	}
	// A full snapshot must stand alone, even if a missing target exists locally.
	// Strictly increasing timestamps rule out cycles without walking each chain.
	for (const episode of episodes.values()) {
		if (episode.supersedesId !== undefined) checkEpisodeLink(episode, episodes.get(episode.supersedesId));
	}
	const active = new Set<string>();
	for (const truth of truths.values()) {
		// A stale local replay must not mask conflicting active rows in the input.
		if (truth.status === "active") {
			const key = JSON.stringify([truth.project, truth.subject, truth.predicate]);
			if (active.has(key)) throw recordConflict(truth.id, "Contradictory active truths");
			active.add(key);
		}
		if (truth.supersededById === undefined) continue;
		const next = truths.get(truth.supersededById);
		if (!next || !sameClaim(truth, next) || truth.updatedAt !== next.createdAt) {
			throw recordConflict(truth.id, "Invalid truth successor");
		}
	}
	return { episodes, truths };
}

/** Payloads have already passed the same canonical encoder on local writes and imports. */
export function encodeSnapshot(episodes: readonly string[], truths: readonly string[]): string {
	return [
		JSON.stringify({ format: FORMAT, version: VERSION, episodes: episodes.length, truths: truths.length }),
		...episodes.map(record => `{"kind":"episode","record":${record}}`),
		...truths.map(record => `{"kind":"truth","record":${record}}`),
		"",
	].join("\n");
}
