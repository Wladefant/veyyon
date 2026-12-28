/** Stable IDs are scoped to a bank and record kind. Timestamps are UTC ISO strings with milliseconds. */
export interface EpisodicMemoryRecord {
	readonly id: string;
	readonly agentId: string;
	readonly sessionId: string;
	readonly project: string;
	readonly summary: string;
	readonly decisions: readonly string[];
	readonly files: readonly string[];
	readonly issueRefs: readonly string[];
	readonly outcome: string;
	readonly confidence: number;
	readonly createdAt: string;
	readonly supersedesId?: string;
	readonly tags: readonly string[];
}

export interface TruthProvenance {
	readonly kind: "file" | "symbol" | "issue" | "pr" | "agent";
	readonly ref: string;
}

export interface ArchitecturalTruthTriple {
	readonly id: string;
	/** Absent for bank-wide truths. */
	readonly project?: string;
	readonly subject: string;
	readonly predicate: string;
	readonly object: string;
	readonly provenance: readonly TruthProvenance[];
	readonly confidence: number;
	readonly status: "active" | "superseded" | "retracted";
	readonly createdAt: string;
	readonly updatedAt: string;
	readonly supersededById?: string;
	readonly tags?: readonly string[];
}

export interface SelectiveExport {
	/** A version 1 snapshot whose header counts only the records it contains. */
	readonly jsonl: string;
	/** Every truth left out, including linked revisions, in ascending ID order. */
	readonly excludedTruthIds: readonly string[];
}

interface SharedQuery {
	readonly project?: string;
	readonly tag?: string;
	readonly issueRef?: string;
	readonly minConfidence?: number;
	/** Inclusive lower bound on episode creation or truth update. */
	readonly since?: string;
	readonly limit?: number;
	readonly includeHistory?: boolean;
}

export interface EpisodeQuery extends SharedQuery {
	readonly agentId?: string;
	readonly sessionId?: string;
}

export interface TruthQuery extends SharedQuery {
	readonly subject?: string;
	readonly predicate?: string;
	readonly object?: string;
}
