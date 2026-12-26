import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { Mnemopi } from "@veyyon/mnemopi/core/memory";
import { withMnemopiRuntimeOptions } from "@veyyon/mnemopi/core/runtime-options";
import { useMnemopiTestEnv } from "./setup";

useMnemopiTestEnv();

describe("background embedding writes", () => {
	for (const kind of ["plain", "custom", "episodic"] as const) {
		it(`keeps only current ${kind} embeddings when the provider returns`, async () => {
			const db = new Database(":memory:");
			const memory = new Mnemopi({
				db,
				embeddings: {
					async *provider(texts: readonly string[]) {
						yield texts.map(() => [1, 0]);
					},
				},
			});
			try {
				const store = (text: string) => {
					if (kind === "episodic") {
						return withMnemopiRuntimeOptions(memory.runtimeOptions, () =>
							memory.beam.consolidateToEpisodic(text, []),
						);
					}
					return memory.remember(text, kind === "custom" ? { embedText: `projection of ${text}` } : {});
				};
				const live = store("launch checklist");
				const retired = store("migration plan");
				const removed = store("deployment notes");
				const changed = store("incident summary");

				// Mutate synchronously before the pending provider calls can resume.
				const table = kind === "episodic" ? "episodic_memory" : "working_memory";
				const column = kind === "custom" ? "embed_text" : "content";
				db.prepare(`UPDATE ${table} SET superseded_by = ? WHERE id = ?`).run(live, retired);
				db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(removed);
				db.prepare(`UPDATE ${table} SET ${column} = 'revised summary' WHERE id = ?`).run(changed);
				db.prepare(
					"INSERT INTO memory_embeddings (memory_id, embedding_json, model) VALUES (?, '[0,1]', 'newer')",
				).run(changed);

				await memory.flushExtractions();
				const vector = db.query("SELECT embedding_json FROM memory_embeddings WHERE memory_id = ?");
				expect(vector.get(live)).toEqual({ embedding_json: "[1,0]" });
				expect(vector.get(retired)).toBeNull();
				expect(vector.get(removed)).toBeNull();
				expect(vector.get(changed)).toEqual({ embedding_json: "[0,1]" });
			} finally {
				memory.close();
			}
		});
	}
});
