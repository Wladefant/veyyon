import { expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ModelSpec } from "@veyyon/catalog/types";
import { removeSyncWithRetries } from "@veyyon/utils";
import { resolveProviderModels } from "../src/model-manager";

const providerId = "policy-test";
function model(id: string): ModelSpec<"openai-completions"> {
	return {
		id,
		name: id,
		provider: providerId,
		api: "openai-completions",
		baseUrl: "https://example.invalid/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 32768,
		maxTokens: 4096,
	};
}

for (const staticModels of [[], [model("static")]]) {
	for (const policy of ["dynamicModelsAuthoritative", "enrichOnly"] as const) {
		for (const initial of [false, true]) {
			it(`refreshes SQLite after ${policy} changes from ${initial} with ${staticModels.length} static models`, async () => {
				const directory = fs.mkdtempSync(path.join(os.tmpdir(), "catalog-policy-"));
				let requests = 0;
				async function load(enabled: boolean) {
					const result = await resolveProviderModels({
						providerId,
						staticModels,
						cacheDbPath: path.join(directory, "models.db"),
						dynamicModelsAuthoritative: policy === "dynamicModelsAuthoritative" && enabled,
						modelsDev: {
							enrichOnly: policy === "enrichOnly" && enabled,
							fetch: async () => [model("overlay")],
							map: payload => payload,
						},
						fetchDynamicModels: async () => [model(`served-${++requests}`)],
					});
					return result.models.map(row => row.id).sort();
				}
				try {
					const first = await load(initial);
					expect(await load(initial)).toEqual(first);
					expect(requests).toBe(1);
					const expected = ["served-2"];
					if (initial) expected.push("overlay");
					if (initial || policy === "enrichOnly") expected.push(...staticModels.map(row => row.id));
					expect(await load(!initial)).toEqual(expected.sort());
					expect(await load(!initial)).toEqual(expected.sort());
					expect(requests).toBe(2);
				} finally {
					removeSyncWithRetries(directory);
				}
			});
		}
	}
}
