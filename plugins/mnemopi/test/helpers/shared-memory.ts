import type { ArchitecturalTruthTriple, EpisodicMemoryRecord } from "@veyyon/mnemopi";

export const FIRST = "2026-01-01T00:00:00.000Z";
export const NEXT = "2026-02-01T00:00:00.000Z";
export const LAST = "2026-03-01T00:00:00.000Z";

export function episode(overrides: Partial<EpisodicMemoryRecord> = {}): EpisodicMemoryRecord {
	return {
		id: "e1",
		agentId: "reviewer",
		sessionId: "session-a",
		project: "editor",
		summary: "Reviewed the cache.\nRésumé 🗂",
		decisions: ["Keep it local", "Use SQLite"],
		files: ["src/cache.ts", "src/index.ts"],
		issueRefs: ["editor#42", "tools#84"],
		outcome: "accepted",
		confidence: 0.9,
		createdAt: FIRST,
		tags: ["storage", "offline"],
		...overrides,
	};
}

export function truth(overrides: Partial<ArchitecturalTruthTriple> = {}): ArchitecturalTruthTriple {
	return {
		id: "t1",
		project: "editor",
		subject: "cache",
		predicate: "scope",
		object: "local",
		provenance: [
			{ kind: "file", ref: "src/cache.ts" },
			{ kind: "symbol", ref: "Cache.open" },
			{ kind: "issue", ref: "editor#42" },
			{ kind: "pr", ref: "editor#123" },
			{ kind: "agent", ref: "reviewer" },
		],
		confidence: 0.9,
		status: "active",
		createdAt: FIRST,
		updatedAt: FIRST,
		tags: ["storage"],
		...overrides,
	};
}

export function replacement(): ArchitecturalTruthTriple {
	return truth({ id: "t2", object: "per-session", createdAt: NEXT, updatedAt: NEXT });
}
