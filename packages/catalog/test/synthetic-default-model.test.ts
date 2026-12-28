import { describe, expect, it } from "bun:test";
import { getBundledModel, getBundledModels } from "@veyyon/catalog/models";
import { DEFAULT_MODEL_PER_PROVIDER, PROVIDER_DESCRIPTORS } from "@veyyon/catalog/provider-models";

describe("Synthetic default model", () => {
	it("points at a bundled Synthetic catalog model instead of retired hf:zai-org/GLM-5.1", () => {
		const descriptor = PROVIDER_DESCRIPTORS.find(entry => entry.providerId === "synthetic");
		expect(descriptor).toBeDefined();
		if (!descriptor) throw new Error("Expected synthetic provider descriptor");

		expect(descriptor.defaultModel).toBe("hf:zai-org/GLM-5.3");
		expect(descriptor.defaultModel).not.toBe("hf:zai-org/GLM-5.1");
		expect(DEFAULT_MODEL_PER_PROVIDER.synthetic).toBe(descriptor.defaultModel);

		const bundledModels = getBundledModels("synthetic");
		expect(bundledModels.some(model => model.id === descriptor.defaultModel)).toBe(true);
		expect(getBundledModel("synthetic", descriptor.defaultModel)?.id).toBe(descriptor.defaultModel);
	});

	it("keeps every bundled provider descriptor defaultModel present in models.json", () => {
		const missing: string[] = [];
		for (const descriptor of PROVIDER_DESCRIPTORS) {
			const bundledModels = getBundledModels(descriptor.providerId);
			if (bundledModels.length === 0) continue;
			if (!bundledModels.some(model => model.id === descriptor.defaultModel)) {
				missing.push(`${descriptor.providerId}: ${descriptor.defaultModel}`);
			}
		}
		expect(missing).toEqual([]);
	});
});
