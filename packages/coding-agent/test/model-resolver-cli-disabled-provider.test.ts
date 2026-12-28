import { describe, expect, test } from "bun:test";
import type { Model } from "@veyyon/ai";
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

	test("reports all known providers disabled instead of empty registry or missing credentials", () => {
		const disabledOnlyModels = [model("disabled", "target")];
		const disabledOnlyRegistry = {
			getAll: () => disabledOnlyModels,
			getProviderModels: (provider: string) =>
				disabledOnlyModels.filter(entry => entry.provider === provider.toLowerCase()),
		};

		const result = resolveCliModel({
			cliModel: "nonexistent",
			modelRegistry: disabledOnlyRegistry,
			disabledProviders: ["disabled"],
		});

		expect(result.model).toBeUndefined();
		expect(result.disabledProvider).toBeUndefined();
		expect(result.error).toContain("No enabled providers are available: all 1 known provider(s) (disabled)");
		expect(result.error).toContain("disabled in settings");
		expect(result.error).not.toContain("registry is empty");
		expect(result.error).not.toContain("usable credentials");
		expect(result.error).not.toContain("authentication failure");
	});

	test("reports disabled provider instead of missing credentials when disabled is authenticated and enabled is unauthenticated", () => {
		const disabledTarget = model("disabled", "target");
		const enabledOther = model("enabled", "other");
		const authSplitModels = [disabledTarget, enabledOther];
		const authSplitRegistry = {
			getAll: () => authSplitModels,
			getAvailable: () => [disabledTarget],
			hasConfiguredAuth: (entry: Model) => entry.provider === "disabled",
			getProviderModels: (provider: string) =>
				authSplitModels.filter(entry => entry.provider === provider.toLowerCase()),
		};

		for (const cliModel of ["disabled/target", "target"]) {
			const result = resolveCliModel({
				cliModel,
				modelRegistry: authSplitRegistry,
				disabledProviders: ["disabled"],
			});

			expect(result.model).toBeUndefined();
			expect(result.disabledProvider).toBe("disabled");
			expect(result.error).toContain('Provider "disabled" is disabled in settings');
			expect(result.error).not.toContain("usable credentials");
			expect(result.error).not.toContain("authentication failure");
		}
	});
});
