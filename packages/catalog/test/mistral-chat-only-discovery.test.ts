import { describe, expect, test } from "bun:test";
import { mistralModelManagerOptions } from "@veyyon/catalog/provider-models/openai-compat";

async function discover(data: unknown[], baseUrl?: string) {
	const options = mistralModelManagerOptions({
		apiKey: crypto.randomUUID(),
		baseUrl,
		fetch: async () => Response.json({ data }),
	});
	return options.fetchDynamicModels?.();
}

describe("Mistral model discovery", () => {
	test("requires explicit chat support when capabilities are supplied", async () => {
		const excluded = ["mistral-embed", "mistral-ocr-latest", "mistral-moderation-latest", "voxtral-mini"];
		const models = await discover([
			...excluded.map(id => ({ id, capabilities: { completion_chat: false } })),
			{ id: "missing-chat", capabilities: {} },
			{
				id: "chat",
				capabilities: { completion_chat: true, vision: true, reasoning: true },
				max_context_length: 96000,
			},
		]);
		expect(models).toMatchObject([{ id: "chat", input: ["text", "image"], reasoning: true, contextWindow: 96000 }]);
	});

	test("retains bundled vision and reasoning when the listing omits them", async () => {
		const models = await discover([
			{ id: "magistral-medium-latest", capabilities: { completion_chat: true }, max_context_length: 64000 },
		]);
		expect(models).toMatchObject([{ input: ["text", "image"], reasoning: true, contextWindow: 64000 }]);
	});

	test("keeps gateway models without a capability record", async () => {
		const models = await discover(
			[{ id: "gateway-chat" }, { id: "gateway-other", capabilities: null }],
			"https://gateway.example/v1",
		);
		expect(models?.map(model => model.id)).toEqual(["gateway-chat", "gateway-other"]);
	});
});
