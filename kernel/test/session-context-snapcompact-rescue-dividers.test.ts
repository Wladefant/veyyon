import { describe, expect, it } from "bun:test";
import { buildSessionContext } from "../src/session/session-context";
import type { CompactionEntry } from "../src/session/session-entries";

const original: CompactionEntry = {
	type: "compaction",
	id: "original",
	parentId: null,
	timestamp: "2026-01-01T00:00:00Z",
	summary: "Original",
	firstKeptEntryId: "kept",
	tokensBefore: 188_789,
};
const replacement = { ...original, id: "replacement", parentId: original.id, summary: "Replacement" };
const oversized = { ...original, method: "snapcompact" };
const rescue = { ...replacement, method: "snapcompact" };

function transcript(...entries: CompactionEntry[]) {
	return buildSessionContext(entries, undefined, undefined, { transcript: true }).messages;
}

describe("whole transcript compaction dividers", () => {
	it("shows only the rebuilt archive after frame rescue", () => {
		expect(transcript(oversized, rescue)).toMatchObject([
			{ role: "compactionSummary", summary: "Replacement", tokensBefore: 188_789 },
		]);
	});

	it("keeps ordinary dividers and distinct snapcompact spans", () => {
		for (const entries of [
			[original, replacement],
			[original, rescue],
			[oversized, replacement],
			[oversized, { ...rescue, firstKeptEntryId: "other" }],
			[oversized, { ...rescue, tokensBefore: 190_000 }],
		]) {
			expect(transcript(...entries)).toMatchObject([
				{ role: "compactionSummary", summary: "Original" },
				{ role: "compactionSummary", summary: "Replacement" },
			]);
		}
	});
});
