import { describe, expect, test } from "bun:test";
import { buildModel } from "@veyyon/catalog/build";
import { resolveCliModel } from "@veyyon/coding-agent/config/model-resolver";

function model(provider: string, id: string) {
	return buildModel({
		provider,
		id,
		name: id,
		api: "anthropic-messages",
		baseUrl: "https://example.invalid",
		reasoning: false,
		input: ["text"],
		contextWindow: 8192,
		maxTokens: 1024,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	});
}

const models = [
	model("anthropic", "claude-sonnet-4-5"),
	model("disabled", "foo"),
	model("disabled", "shared-id"),
	model("disabled", "only-on-disabled"),
	model("enabled", "shared-id"),
	model("gateway", "disabled/foo"),
];
const modelRegistry = {
	getAll: () => models,
	getProviderModels: (provider: string) => models.filter(entry => entry.provider === provider.toLowerCase()),
};

describe("CLI disabled providers", () => {
	for (const flags of [
		{ cliProvider: "disabled", cliModel: "foo" },
		{ cliModel: "disabled/foo" },
		{ cliModel: "only-on-disabled" },
	]) {
		test(`rejects ${flags.cliProvider ?? ""} ${flags.cliModel}`, () => {
			const result = resolveCliModel({ ...flags, modelRegistry, disabledProviders: ["disabled"] });
			expect(result.model).toBeUndefined();
			expect(result.disabledProvider).toBe("disabled");
			expect(result.error).toContain('Provider "disabled" is disabled in settings');
		});
	}

	test("rejects provider-qualified and bare CLI selectors when disabledProviders entries have whitespace and mixed case", () => {
		const qualified = resolveCliModel({
			cliModel: "anthropic/claude-sonnet-4-5",
			modelRegistry,
			disabledProviders: [" AnThRoPiC "],
		});
		expect(qualified.model).toBeUndefined();
		expect(qualified.disabledProvider).toBe("anthropic");
		expect(qualified.error).toContain('Provider "anthropic" is disabled in settings');

		const flagged = resolveCliModel({
			cliProvider: "anthropic",
			cliModel: "claude-sonnet-4-5",
			modelRegistry,
			disabledProviders: [" AnThRoPiC "],
		});
		expect(flagged.model).toBeUndefined();
		expect(flagged.disabledProvider).toBe("anthropic");

		const bare = resolveCliModel({
			cliModel: "only-on-disabled",
			modelRegistry,
			disabledProviders: ["  DiSaBlEd  "],
		});
		expect(bare.model).toBeUndefined();
		expect(bare.disabledProvider).toBe("disabled");
	});

	test("ignores whitespace-only entries in disabledProviders", () => {
		const result = resolveCliModel({
			cliModel: "shared-id",
			modelRegistry,
			disabledProviders: ["   ", "  DiSaBlEd  "],
		});
		expect(result.model?.provider).toBe("enabled");
		expect(result.error).toBeUndefined();
		expect(result.disabledProvider).toBeUndefined();
	});

	test("matches a mixed-case disabled set before selecting a shared id", () => {
		const result = resolveCliModel({
			cliModel: "shared-id",
			modelRegistry,
			disabledProviders: new Set(["DiSaBlEd"]),
		});
		expect(result.model?.provider).toBe("enabled");
		expect(result.error).toBeUndefined();
		expect(result.disabledProvider).toBeUndefined();
	});

	test("leaves unknown selectors available for extension registration", () => {
		const result = resolveCliModel({ cliModel: "missing", modelRegistry, disabledProviders: ["disabled"] });
		expect(result.disabledProvider).toBeUndefined();
		expect(result.error).toBeDefined();
	});
});
