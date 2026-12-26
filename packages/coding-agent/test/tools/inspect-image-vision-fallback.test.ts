import { describe, expect, it } from "bun:test";
import { buildModel } from "@veyyon/catalog/build";
import { Settings } from "@veyyon/coding-agent/config/settings";
import type { ToolSession } from "@veyyon/coding-agent/tools";
import { InspectImageTool } from "@veyyon/coding-agent/tools/fs/inspect-image";

const text = buildModel({
	id: "text-only",
	name: "Text",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://example.invalid",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8192,
	maxTokens: 1024,
});
const image: typeof text = { ...text, id: "image", input: ["text", "image"] };
const preferred = { ...image, id: "preferred" };

function inspect(models: (typeof text)[], defaultModel = text, active = text, vision?: typeof text) {
	const settings = Settings.isolated();
	settings.setDefaultModel(`${defaultModel.provider}/${defaultModel.id}`);
	if (vision)
		settings.set("agent.helpers", {
			...settings.get("agent.helpers"),
			vision: { model: `${vision.provider}/${vision.id}` },
		});
	const tool = new InspectImageTool({
		cwd: process.cwd(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getActiveModelString: () => `${active.provider}/${active.id}`,
		settings,
		// The credential error identifies the selected model before file or network access.
		modelRegistry: {
			getAvailable: () => models,
			getApiKey: async () => undefined,
		} as unknown as NonNullable<ToolSession["modelRegistry"]>,
	});
	return tool.execute("inspect", { path: "image.png", question: "What is shown?" });
}

describe("inspect_image model selection", () => {
	it("skips a text-only default and active model", async () => {
		await expect(inspect([text, image])).rejects.toThrow("No API key available for openai/image.");
	});

	it("skips an exact text-only default before considering fuzzy vision siblings", async () => {
		const gpt4 = { ...text, id: "gpt-4" };
		const gpt4o = { ...image, id: "gpt-4o" };
		const sonnet: typeof text = { ...image, provider: "anthropic", id: "claude-sonnet-4" };
		await expect(inspect([gpt4, gpt4o, sonnet], gpt4, sonnet)).rejects.toThrow(
			"No API key available for anthropic/claude-sonnet-4.",
		);
	});

	it("prefers the explicit vision helper over the default and active model", async () => {
		await expect(inspect([image, preferred], image, image, preferred)).rejects.toThrow(
			"No API key available for openai/preferred.",
		);
	});

	it("prefers an image-capable active model over registry order", async () => {
		await expect(inspect([text, image, preferred], text, preferred)).rejects.toThrow(
			"No API key available for openai/preferred.",
		);
	});

	it("reports the configuration problem when only text models are available", async () => {
		await expect(inspect([text])).rejects.toThrow("openai/text-only does not support image input");
	});
});
