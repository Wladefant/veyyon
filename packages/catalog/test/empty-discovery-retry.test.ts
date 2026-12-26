import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ModelSpec } from "@veyyon/catalog/types";
import { removeSyncWithRetries } from "@veyyon/utils";
import { resolveProviderModels } from "../src/model-manager";

const providerId = "empty-discovery-test";
const served: ModelSpec<"openai-completions"> = {
	id: "served",
	name: "Served",
	provider: providerId,
	api: "openai-completions",
	baseUrl: "http://127.0.0.1:8080/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 32_768,
	maxTokens: 4_096,
};

describe("dynamic discovery cache", () => {
	let directory: string;
	let now: number;

	beforeEach(() => {
		directory = fs.mkdtempSync(path.join(os.tmpdir(), "veyyon-discovery-"));
		now = 1_000_000;
	});

	afterEach(() => removeSyncWithRetries(directory));

	async function discover(models: ModelSpec<"openai-completions">[]) {
		return resolveProviderModels(
			{
				providerId,
				staticModels: [],
				dynamicModelsAuthoritative: true,
				cacheDbPath: path.join(directory, "models.db"),
				now: () => now,
				fetchDynamicModels: async () => models,
			},
			"online-if-uncached",
		);
	}

	it("retries an empty listing at the five-minute boundary", async () => {
		expect(await discover([])).toMatchObject({ models: [], stale: true });
		now += 5 * 60_000 - 1;
		expect(await discover([served])).toMatchObject({ models: [], stale: true });
		now++;
		const recovered = await discover([served]);
		expect(recovered.models.map(model => model.id)).toEqual([served.id]);
		expect(recovered.stale).toBe(false);
	});

	it("keeps a non-empty listing beyond the short retry interval", async () => {
		await discover([served]);
		now += 6 * 60_000;
		const cached = await discover([]);
		expect(cached.models.map(model => model.id)).toEqual([served.id]);
		expect(cached.stale).toBe(false);
	});
});
