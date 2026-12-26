import { describe, expect, it } from "bun:test";
import { BeamMemory } from "@veyyon/mnemopi/core/beam";
import { recallEnhanced } from "@veyyon/mnemopi/core/beam/recall";
import { currentEmbeddingModel } from "@veyyon/mnemopi/core/embeddings";
import { PolyphonicRecallEngine } from "@veyyon/mnemopi/core/polyphonic-recall";
import { useMnemopiTestEnv } from "./setup";

useMnemopiTestEnv();

describe("dense recall excludes stale model vectors", () => {
	for (const table of ["working_memory", "episodic_memory"]) {
		for (const readOnly of [false, true]) {
			it(`scores only the active model in ${table} (read-only: ${readOnly})`, async () => {
				const beam = new BeamMemory({ dbPath: ":memory:" });
				try {
					const engine = new PolyphonicRecallEngine({ db: beam.db });
					const model = currentEmbeddingModel().trim();
					for (const [id, stamp] of [
						["active", model],
						["stale", `${model}-old`],
						["unknown", null],
					] as const) {
						beam.db.run(
							`INSERT INTO ${table} (id, content, source, timestamp, importance) VALUES (?, ?, 'test', datetime('now'), 0.5)`,
							[id, `stored sample ${id}`],
						);
						beam.db.run(
							"INSERT INTO memory_embeddings (memory_id, embedding_json, model) VALUES (?, '[1,0]', ?)",
							[id, stamp],
						);
					}
					if (readOnly) beam.db.run("PRAGMA query_only = ON");

					// No lexical overlap, so only dense recall can supply candidates.
					const results = await recallEnhanced(beam, "quartz", 10, {
						queryEmbedding: [1, 0],
						updateRecallCounts: !readOnly,
						useSynonyms: false,
						useMmr: false,
					});
					expect(results.map(result => result.id)).toEqual(["active"]);
					expect(engine.vectorVoice([1, 0]).map(result => result.memoryId)).toEqual(["active"]);
				} finally {
					beam.close();
				}
			});
		}
	}
});
