import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { reconcileEmbeddingModel } from "@veyyon/mnemopi/core/beam/store";
import { Mnemopi } from "@veyyon/mnemopi/core/memory";
import { withMnemopiRuntimeOptions } from "@veyyon/mnemopi/core/runtime-options";
import { useMnemopiTestEnv } from "./setup";

useMnemopiTestEnv();

const OLD_MODEL = "BAAI/bge-small-en-v1.5";
const NEW_MODEL = "intfloat/multilingual-e5-large";

function snapshot(db: Database) {
	return {
		rows: db.query("SELECT * FROM memory_embeddings ORDER BY memory_id").all(),
		binary: db.query("SELECT id, hex(binary_vector) AS bytes FROM episodic_memory ORDER BY id").all(),
		index: db.query("SELECT rowid, embedding FROM vec_episodes ORDER BY rowid").all(),
	};
}

describe("embedding model rebuild", () => {
	for (const scenario of ["failure", "short response", "shutdown", "rollback", "success"]) {
		it(`preserves stored vectors until commit during ${scenario}`, async () => {
			const db = new Database(":memory:");
			let calls = 0;
			let during: unknown;
			const memory = new Mnemopi({
				db,
				reconcile: false,
				embeddings: {
					model: NEW_MODEL,
					async *provider(texts: readonly string[]) {
						// One probe and one successful batch precede the interruption.
						if (++calls === 3) {
							during = snapshot(db);
							if (scenario === "failure") throw new Error("provider unavailable");
							if (scenario === "short response") return;
							if (scenario === "shutdown") memory.close();
							if (scenario === "success") {
								db.run("DELETE FROM episodic_memory WHERE id = 'removed'");
								db.run("UPDATE episodic_memory SET superseded_by = 'live' WHERE id = 'retired'");
								db.run("UPDATE episodic_memory SET content = 'edited' WHERE id IN ('changed','updated')");
								db.query(
									"UPDATE memory_embeddings SET model = ?, embedding_json = '[0,1]' WHERE memory_id = 'updated'",
								).run(NEW_MODEL);
								db.run("UPDATE episodic_memory SET binary_vector = x'02' WHERE id = 'updated'");
							}
						}
						yield texts.map(() => [1, 0]);
					},
				},
			});
			try {
				db.run("CREATE TABLE vec_episodes (embedding TEXT)");
				for (const id of ["live", "changed", "updated", "removed", "retired"]) {
					db.query(`INSERT INTO episodic_memory (id, content, source, timestamp, session_id, binary_vector)
						VALUES (?, ?, 'test', '2026-01-01', 'default', x'01')`).run(id, id);
					db.query("INSERT INTO memory_embeddings (memory_id, embedding_json, model) VALUES (?, '[1,1]', ?)").run(
						id,
						OLD_MODEL,
					);
					db.query(
						"INSERT INTO vec_episodes(rowid, embedding) SELECT rowid, id FROM episodic_memory WHERE id = ?",
					).run(id);
				}
				if (scenario === "rollback") {
					db.run(
						"CREATE TRIGGER reject_insert BEFORE INSERT ON memory_embeddings BEGIN SELECT RAISE(ABORT, 'write failed'); END",
					);
				}
				const before = snapshot(db);
				withMnemopiRuntimeOptions(memory.runtimeOptions, () => reconcileEmbeddingModel(memory.beam, 0.5));
				await memory.flushExtractions();
				expect(during).toEqual(before);
				expect(memory.beam.pendingExtractions.size).toBe(0);
				if (scenario !== "success") {
					expect(calls).toBe(scenario === "rollback" ? 6 : 3);
					expect(snapshot(db)).toEqual(before);
					return;
				}
				expect(
					db.query("SELECT memory_id, model, embedding_json FROM memory_embeddings ORDER BY memory_id").all(),
				).toEqual([
					{ memory_id: "live", model: NEW_MODEL, embedding_json: "[1,0]" },
					{ memory_id: "updated", model: NEW_MODEL, embedding_json: "[0,1]" },
				]);
				expect(
					db
						.query("SELECT id, hex(binary_vector) AS bytes FROM episodic_memory WHERE binary_vector IS NOT NULL")
						.all(),
				).toEqual([{ id: "updated", bytes: "02" }]);
				expect(db.query("SELECT embedding FROM vec_episodes ORDER BY embedding").all()).toEqual([
					{ embedding: "updated" },
				]);
			} finally {
				memory.close();
				db.close();
			}
		});
	}
});
