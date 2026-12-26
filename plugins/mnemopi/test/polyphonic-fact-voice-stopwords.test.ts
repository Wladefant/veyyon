import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { PolyphonicRecallEngine } from "@veyyon/mnemopi/core/polyphonic-recall";

describe("factVoice subject matching", () => {
	let engine: PolyphonicRecallEngine;

	beforeEach(() => {
		engine = new PolyphonicRecallEngine();
		const now = new Date().toISOString();
		for (const subject of [
			"What",
			"About",
			"The",
			"When",
			"They",
			"Were",
			"Does",
			"Alice",
			"Self-hosted",
			"Zürich",
		]) {
			engine.db.run(
				`INSERT INTO consolidated_facts
					(id, subject, predicate, object, confidence, mention_count, first_seen, last_seen, sources_json, veracity)
					VALUES (?, ?, 'uses', 'tools', 0.9, 2, ?, ?, ?, 'likely_true')`,
				[subject, subject, now, now, JSON.stringify([subject])],
			);
		}
	});

	afterEach(() => engine.close());

	it.each(["what about the", "when they were"])("ignores stopword subjects in '%s'", query => {
		expect(engine.factVoice(query)).toEqual([]);
	});

	it("recalls only Alice from a mixed question", () => {
		expect(engine.factVoice("what does Alice use").map(result => result.memoryId)).toEqual(["Alice"]);
	});

	it.each(["Self-hosted", "Zürich"])("preserves the subject %s", subject => {
		expect(engine.factVoice(subject).map(result => result.memoryId)).toEqual([subject]);
	});
});
