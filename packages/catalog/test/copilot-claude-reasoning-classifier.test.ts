import { describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { anthropicModelSupportsThinking } from "@veyyon/catalog/identity";
import { githubCopilotModelManagerOptions } from "@veyyon/catalog/provider-models/openai-compat";

describe("anthropicModelSupportsThinking", () => {
	it.each(["claude-3.7-sonnet", "claude-sonnet-4", "claude-opus-4-6", "claude-fable-9"])(
		"recognizes thinking support for %s",
		id => {
			expect(anthropicModelSupportsThinking(id)).toBe(true);
		},
	);

	it.each(["claude-3.5-sonnet", "claude-3-haiku", "gpt-5", "gemini-2.5-pro"])(
		"rejects thinking support for %s",
		id => {
			expect(anthropicModelSupportsThinking(id)).toBe(false);
		},
	);
});

it("infers reasoning only for thinking-capable Claude models without a Copilot or global reference", async () => {
	// Keep these IDs distinct from bundled references across all providers.
	const data = [
		{ id: "claude-3.7-sonnet-test" },
		{ id: "claude-sonnet-3.5-test" },
		{ id: "claude-sonnet-3.7-test" },
		{ id: "claude-fable-9-test" },
		{ id: "claude-3.5-sonnet-test" },
		{ id: "other-chat-test" },
	];
	const options = githubCopilotModelManagerOptions({
		apiKey: randomUUID(),
		fetch: async () => Response.json({ data }),
	});
	const models = await options.fetchDynamicModels?.();
	expect(models?.map(({ id, api, reasoning }) => ({ id, api, reasoning }))).toEqual([
		{ id: "claude-3.5-sonnet-test", api: "openai-completions", reasoning: false },
		{ id: "claude-3.7-sonnet-test", api: "openai-completions", reasoning: false },
		{ id: "claude-fable-9-test", api: "anthropic-messages", reasoning: true },
		{ id: "claude-sonnet-3.5-test", api: "anthropic-messages", reasoning: false },
		{ id: "claude-sonnet-3.7-test", api: "anthropic-messages", reasoning: true },
		{ id: "other-chat-test", api: "openai-completions", reasoning: false },
	]);
});
