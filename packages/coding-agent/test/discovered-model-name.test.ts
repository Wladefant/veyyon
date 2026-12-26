import { describe, expect, test } from "bun:test";
import { discoverProxyModels } from "@veyyon/coding-agent/config/model-discovery";

describe("proxy model display names", () => {
	for (const [label, item, expected] of [
		["prefers a trimmed proxy name", { id: "gpt-5", name: "  Team GPT  " }, "Team GPT"],
		["ignores a name repeating the ID", { id: "gpt-5", name: " gpt-5 " }, "GPT-5"],
		["ignores a blank name", { id: "gpt-5", name: "   " }, "GPT-5"],
		["uses the bundled name when omitted", { id: "gpt-5" }, "GPT-5"],
		["uses the ID without a bundled match", { id: "proxy-only-782" }, "proxy-only-782"],
	] as const) {
		test(label, async () => {
			const models = await discoverProxyModels(
				{
					provider: "proxy-test",
					api: "openai-completions",
					baseUrl: "https://proxy.invalid",
					discovery: { type: "proxy" },
				},
				{
					fetch: async () => Response.json({ data: [item] }),
					getBearerApiKeyResolver: async () => undefined,
				},
			);
			expect(models[0]?.name).toBe(expected);
		});
	}
});
