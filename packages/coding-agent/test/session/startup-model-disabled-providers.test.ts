import { describe, expect, test } from "bun:test";
import type { Api, Model } from "@veyyon/ai";
import { buildModel } from "@veyyon/catalog/build";
import type { SessionManager } from "@veyyon/kernel/session/session-manager";
import type { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { type StartupModelInputs, StartupModelSelection } from "../../src/session/startup-model";

function makeModel(provider: string, id: string): Model<Api> {
	return buildModel({
		provider,
		id,
		name: id,
		api: "openai-completions",
		baseUrl: "https://example.invalid",
		reasoning: false,
		input: ["text"],
		contextWindow: 128000,
		maxTokens: 8192,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	});
}

interface StubRegistryOptions {
	initialModels: readonly Model<Api>[];
	discoveredModels?: readonly Model<Api>[];
	apiKeys?: Readonly<Record<string, string | undefined>>;
}

function createStubRegistry(options: StubRegistryOptions) {
	let currentModels: Model<Api>[] = [...options.initialModels];
	let refreshCalls = 0;

	const modelRegistry = {
		getAll: () => currentModels,
		getAvailable: () =>
			options.apiKeys
				? currentModels.filter(model => options.apiKeys?.[model.provider] !== undefined)
				: currentModels,
		getProviders: () => [...new Set(currentModels.map(model => model.provider))],
		getError: () => undefined,
		find: (provider: string, id: string) =>
			currentModels.find(model => model.provider === provider && model.id === id),
		hasConfiguredAuth: (model: Model<Api>) =>
			options.apiKeys ? options.apiKeys[model.provider] !== undefined : true,
		hasConcreteAuth: (provider: string) => (options.apiKeys ? options.apiKeys[provider] !== undefined : true),
		getApiKey: async (model: Model<Api>) => (options.apiKeys ? options.apiKeys[model.provider] : "fake-key"),
		getDiscoverableProviders: () => [],
		refresh: async () => {
			refreshCalls += 1;
			if (options.discoveredModels) {
				currentModels = [...currentModels, ...options.discoveredModels];
			}
		},
		refreshProvider: async () => {},
		refreshSelectedModelMetadata: async (model: Model<Api>) => model,
	} as unknown as ModelRegistry;

	return {
		modelRegistry,
		getRefreshCalls: () => refreshCalls,
	};
}

async function resolveDeferred(params: {
	modelPattern: string | string[];
	disabledProviders?: string[];
	modelPatternAuthFallback?: string;
	modelPatternFallbackChain?: boolean;
	registry: StubRegistryOptions;
}) {
	const settings = Settings.isolated({
		disabledProviders: params.disabledProviders ?? [],
	});
	const { modelRegistry, getRefreshCalls } = createStubRegistry(params.registry);
	const sessionManager = {
		getLastModelChangeRole: () => undefined,
	} as unknown as SessionManager;

	const selection = await StartupModelSelection.begin({
		options: {
			modelPattern: params.modelPattern,
			modelPatternAuthFallback: params.modelPatternAuthFallback,
			modelPatternFallbackChain: params.modelPatternFallbackChain,
		},
		settings,
		modelRegistry,
		sessionManager,
		existingSession: {} as StartupModelInputs["existingSession"],
		hasExistingSession: false,
		hasThinkingEntry: false,
	});
	await selection.completeAfterExtensions();
	return { selection, settings, getRefreshCalls };
}

describe("StartupModelSelection deferred disabled provider filtering", () => {
	test("blocks exact provider/model deferred pattern for a disabled provider", async () => {
		const { selection } = await resolveDeferred({
			modelPattern: "disabled-provider/target-model",
			disabledProviders: ["disabled-provider"],
			registry: {
				initialModels: [
					makeModel("disabled-provider", "target-model"),
					makeModel("enabled-provider", "other-model"),
				],
			},
		});

		expect(selection.model).toBeUndefined();
		expect(selection.fallbackMessage).toContain('Model "disabled-provider/target-model" not found');
		expect(selection.fallbackMessage).not.toContain("auth-broker login disabled-provider");
	});

	test("normalizes mixed case and surrounding whitespace in disabledProviders", async () => {
		const { selection } = await resolveDeferred({
			modelPattern: "shared-model",
			disabledProviders: ["  DiSaBlEd-Provider \t"],
			registry: {
				initialModels: [
					makeModel("disabled-provider", "shared-model"),
					makeModel("enabled-provider", "shared-model"),
				],
			},
		});

		expect(selection.model?.provider).toBe("enabled-provider");
		expect(selection.model?.id).toBe("shared-model");
		expect(selection.fallbackMessage).toBeUndefined();
	});

	test("filters disabled providers from provider-scoped and bare fuzzy deferred patterns", async () => {
		const blocked = await resolveDeferred({
			modelPattern: "disabled-provider/alp",
			disabledProviders: ["disabled-provider"],
			registry: {
				initialModels: [makeModel("disabled-provider", "alpha"), makeModel("enabled-provider", "beta")],
			},
		});
		expect(blocked.selection.model).toBeUndefined();
		expect(blocked.selection.fallbackMessage).toBeDefined();

		const enabledScoped = await resolveDeferred({
			modelPattern: "enabled-provider/bet",
			disabledProviders: ["disabled-provider"],
			registry: {
				initialModels: [makeModel("disabled-provider", "alpha"), makeModel("enabled-provider", "beta")],
			},
		});
		expect(enabledScoped.selection.model?.provider).toBe("enabled-provider");
		expect(enabledScoped.selection.model?.id).toBe("beta");
		expect(enabledScoped.selection.fallbackMessage).toBeUndefined();

		const fuzzy = await resolveDeferred({
			modelPattern: "target",
			disabledProviders: ["disabled-provider"],
			registry: {
				initialModels: [
					makeModel("disabled-provider", "target-alpha"),
					makeModel("enabled-provider", "target-beta"),
				],
			},
		});
		expect(fuzzy.selection.model?.provider).toBe("enabled-provider");
		expect(fuzzy.selection.model?.id).toBe("target-beta");
		expect(fuzzy.selection.fallbackMessage).toBeUndefined();
	});

	test("skips disabled providers in deferred chains and omits them from installed fallback chains", async () => {
		const { selection, settings } = await resolveDeferred({
			modelPattern:
				"disabled-provider/first,enabled-provider/second,disabled-provider/third,enabled-provider/fourth",
			disabledProviders: ["DISABLED-PROVIDER"],
			modelPatternFallbackChain: true,
			registry: {
				initialModels: [
					makeModel("disabled-provider", "first"),
					makeModel("enabled-provider", "second"),
					makeModel("disabled-provider", "third"),
					makeModel("enabled-provider", "fourth"),
				],
			},
		});

		expect(selection.model?.provider).toBe("enabled-provider");
		expect(selection.model?.id).toBe("second");
		expect(selection.modelPatternFallbackKey).toBe("enabled-provider/second");
		expect(settings.get("retry.fallbackChains")["enabled-provider/second"]).toEqual(["enabled-provider/fourth"]);
	});

	test("does not fall back via modelPatternAuthFallback to a disabled provider", async () => {
		const blockedFallback = await resolveDeferred({
			modelPattern: "unauthed-provider/primary-model",
			modelPatternAuthFallback: "disabled-provider/fallback-model",
			disabledProviders: ["disabled-provider"],
			registry: {
				initialModels: [
					makeModel("unauthed-provider", "primary-model"),
					makeModel("disabled-provider", "fallback-model"),
				],
				apiKeys: {
					"unauthed-provider": undefined,
					"disabled-provider": "disabled-key",
				},
			},
		});

		expect(blockedFallback.selection.model?.provider).toBe("unauthed-provider");
		expect(blockedFallback.selection.model?.id).toBe("primary-model");

		const allowedFallback = await resolveDeferred({
			modelPattern: "unauthed-provider/primary-model",
			modelPatternAuthFallback: "enabled-provider/fallback-model",
			disabledProviders: ["disabled-provider"],
			registry: {
				initialModels: [
					makeModel("unauthed-provider", "primary-model"),
					makeModel("disabled-provider", "fallback-model"),
					makeModel("enabled-provider", "fallback-model"),
				],
				apiKeys: {
					"unauthed-provider": undefined,
					"disabled-provider": "disabled-key",
					"enabled-provider": "enabled-key",
				},
			},
		});

		expect(allowedFallback.selection.model?.provider).toBe("enabled-provider");
		expect(allowedFallback.selection.model?.id).toBe("fallback-model");
	});

	test("triggers discovery when only a disabled provider matches pre-refresh and filters newly discovered disabled models", async () => {
		const resolvedFromEnabledDiscovery = await resolveDeferred({
			modelPattern: "shared-model",
			disabledProviders: ["disabled-provider"],
			registry: {
				initialModels: [makeModel("disabled-provider", "shared-model")],
				discoveredModels: [makeModel("enabled-provider", "shared-model")],
			},
		});

		expect(resolvedFromEnabledDiscovery.getRefreshCalls()).toBe(1);
		expect(resolvedFromEnabledDiscovery.selection.model?.provider).toBe("enabled-provider");
		expect(resolvedFromEnabledDiscovery.selection.model?.id).toBe("shared-model");

		const blockedAfterDiscovery = await resolveDeferred({
			modelPattern: "disabled-provider/late-model",
			disabledProviders: ["disabled-provider"],
			registry: {
				initialModels: [makeModel("enabled-provider", "other-model")],
				discoveredModels: [makeModel("disabled-provider", "late-model")],
			},
		});

		expect(blockedAfterDiscovery.getRefreshCalls()).toBe(1);
		expect(blockedAfterDiscovery.selection.model).toBeUndefined();
		expect(blockedAfterDiscovery.selection.fallbackMessage).toBeDefined();
	});

	test("continues resolving enabled providers normally when disabledProviders is empty or unrelated", async () => {
		const { selection, getRefreshCalls } = await resolveDeferred({
			modelPattern: "enabled-provider/target-model",
			disabledProviders: ["unrelated-provider"],
			registry: {
				initialModels: [makeModel("enabled-provider", "target-model")],
			},
		});

		expect(getRefreshCalls()).toBe(0);
		expect(selection.model?.provider).toBe("enabled-provider");
		expect(selection.model?.id).toBe("target-model");
		expect(selection.fallbackMessage).toBeUndefined();
	});
});
