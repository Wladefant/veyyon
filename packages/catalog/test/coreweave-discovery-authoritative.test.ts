import { describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeSyncWithRetries } from "@veyyon/utils";
import { createModelManager } from "../src/model-manager";
import { getBundledModels } from "../src/models";
import { PROVIDER_DESCRIPTORS } from "../src/provider-models/descriptors";

const descriptor = PROVIDER_DESCRIPTORS.find(provider => provider.providerId === "coreweave");
if (!descriptor) throw new Error("Missing CoreWeave descriptor");

describe("CoreWeave discovery", () => {
	const coreweave = descriptor;
	async function refresh(response: Response) {
		const directory = mkdtempSync(join(tmpdir(), "coreweave-"));
		try {
			const options = coreweave.createModelManagerOptions({
				apiKey: randomUUID(),
				fetch: async () => response,
			});
			const manager = createModelManager({
				...options,
				cacheDbPath: join(directory, "models.db"),
				modelsDev: { fetch: async () => null, map: () => [] },
			});
			const result = await manager.refresh("online");
			return result.models.map(model => model.id).sort();
		} finally {
			removeSyncWithRetries(directory);
		}
	}

	it("publishes only live IDs after non-empty discovery", async () => {
		expect(coreweave.dynamicModelsAuthoritative).toBe(true);
		expect(await refresh(Response.json({ data: [{ id: "org/live" }] }))).toEqual(["org/live"]);
	});

	it.each([200, 503])("keeps the bundled catalog for an empty or unavailable listing (HTTP %i)", async status => {
		const bundled = getBundledModels("coreweave")
			.map(model => model.id)
			.sort();
		expect(bundled.length).toBeGreaterThan(0);
		expect(await refresh(Response.json({ data: [] }, { status }))).toEqual(bundled);
	});
});
