import { describe, expect, it } from "bun:test";
import { getBundledModels } from "../src/models";
import { syntheticModelManagerOptions } from "../src/provider-models/openai-compat";

async function discoverInput(entry: Record<string, unknown>) {
	const options = syntheticModelManagerOptions({
		apiKey: crypto.randomUUID(),
		fetch: async () => Response.json({ data: [{ id: "unknown-synthetic-model", ...entry }] }),
	});
	const models = await options.fetchDynamicModels?.();
	return models?.[0]?.input;
}

describe("Synthetic input modalities", () => {
	it("discovers image input without a vision flag or bundled reference", async () => {
		expect(await discoverInput({ input_modalities: ["text", "image"] })).toEqual(["text", "image"]);
	});

	it("keeps text-only models text-only", async () => {
		expect(await discoverInput({ input_modalities: ["text"] })).toEqual(["text"]);
	});

	it("preserves bundled image input when modalities are absent", async () => {
		const reference = getBundledModels("synthetic").find(
			model => model.input.includes("image") && !model.input.includes("video"),
		);
		if (!reference) throw new Error("Expected a bundled Synthetic image model");
		expect(await discoverInput({ id: reference.id })).toEqual(["text", "image"]);
	});

	it("combines case-insensitive wire video input with the vision flag", async () => {
		expect(await discoverInput({ input_modalities: ["ViDeO"], supports_vision: true })).toEqual([
			"text",
			"image",
			"video",
		]);
	});

	it("ignores malformed modality lists in full", async () => {
		for (const value of [null, "image", [123, "IMAGE"], ["image", false]]) {
			expect(await discoverInput({ input_modalities: value })).toEqual(["text"]);
		}
	});
});
