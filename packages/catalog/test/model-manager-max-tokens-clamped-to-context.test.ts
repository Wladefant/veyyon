import { expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { closeModelCache } from "../src/model-cache";
import { createModelManager } from "../src/model-manager";
import type { ModelSpec } from "../src/types";

const canonical: ModelSpec<"openai-responses"> = {
	id: "test-model",
	provider: "test-provider",
	api: "openai-responses",
	name: "Test model",
	baseUrl: "https://example.invalid/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 64_000,
};

for (const [
	contextWindow,
	maxTokens,
	fallback,
	expected,
	expectedContext = contextWindow ?? canonical.contextWindow,
] of [
	[32_768, null, 64_000, 32_768],
	// Non-positive output limits reject the entire dynamic row, retaining both static limits.
	[32_768, 0, 64_000, 64_000, 200_000],
	[32_768, -1, 64_000, 64_000, 200_000],
	[32_768, 4096, 64_000, 32_768],
	[128_000, null, 16_384, 16_384],
	[32_768, 8_192, 64_000, 8_192],
	[32_768, 64_000, 64_000, 64_000],
	[null, null, 64_000, 64_000],
] as const) {
	it(`refreshes context ${contextWindow} and output ${maxTokens} with fallback ${fallback} to ${expectedContext}/${expected}`, async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "veyyon-merge-limits-"));
		try {
			const manager = createModelManager({
				providerId: canonical.provider,
				staticModels: [{ ...canonical, maxTokens: fallback }],
				modelsDev: { fetch: async () => ({}), map: () => [] },
				fetchDynamicModels: async () => [{ ...canonical, contextWindow, maxTokens }],
				cacheDbPath: path.join(dir, "models.db"),
			});
			const { models } = await manager.refresh("online");
			expect(models[0]).toMatchObject({
				contextWindow: expectedContext,
				maxTokens: expected,
			});
		} finally {
			closeModelCache();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
}
