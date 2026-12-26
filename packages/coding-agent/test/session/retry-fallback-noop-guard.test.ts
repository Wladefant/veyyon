import { expect, test } from "bun:test";
import { Agent, ThinkingLevel } from "@veyyon/agent-core";
import type { Model } from "@veyyon/ai";
import { buildModel } from "@veyyon/catalog/build";
import { Effort } from "@veyyon/catalog/effort";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import type { ModelRegistry } from "../../src/config/model-registry";
import { formatModelStringWithRouting } from "../../src/config/model-resolver";
import { Settings } from "../../src/config/settings";
import { formatRetryFallbackSelector } from "../../src/session/agent-session-retry-fallback";
import { RetryFallback } from "../../src/session/runtime/retry-fallback";
import { AUTO_THINKING, type ConfiguredThinkingLevel } from "../../src/thinking";

const primary = buildModel({
	id: "z-ai/glm-4.7",
	name: "GLM 4.7",
	api: "openai-completions",
	provider: "openrouter",
	baseUrl: "https://openrouter.ai/api/v1",
	reasoning: true,
	thinking: { mode: "budget", efforts: [Effort.Low, Effort.High] },
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 32000,
	maxTokens: 8192,
});
const models: Model[] = [primary, { ...primary, id: "backup", name: "Backup" }];
const alias = "openrouter/glm-4.7";

async function attempt(entries: string[], level: ConfiguredThinkingLevel = ThinkingLevel.High) {
	const changes: string[] = [];
	const levels: (ConfiguredThinkingLevel | undefined)[] = [];
	const events: string[] = [];
	const modelRegistry = {
		find: (provider: string, id: string) => models.find(model => model.provider === provider && model.id === id),
		getAvailable: () => models,
		normalizeSuppressedSelector: (value: string) => value,
		isSelectorSuppressed: () => false,
		getApiKey: async () => crypto.randomUUID(),
	} as unknown as ModelRegistry;
	const thinkingLevel = level === AUTO_THINKING ? ThinkingLevel.High : level;
	const retry = new RetryFallback(
		{
			agent: new Agent(),
			sessionManager: SessionManager.inMemory(),
			sessionId: "retry-test",
			settings: Settings.isolated({ "retry.fallbackChains": { "openrouter/*": entries } }),
			modelRegistry,
			model: primary,
			thinkingLevel,
			configuredThinkingLevel: () => level,
			setThinkingLevel: next => {
				levels.push(next);
			},
		},
		{
			classify: () => 0,
			setModelWithProviderSessionReset: model => {
				changes.push(formatModelStringWithRouting(model));
			},
			emitSessionEvent: async event => {
				if (event.type === "retry_fallback_applied") events.push(event.to);
			},
		},
	);
	const applied = await retry.tryChain(formatRetryFallbackSelector(primary, thinkingLevel));
	return { applied, changes, levels, events };
}

test("a fuzzy override matching the failing model advances to the next candidate", async () => {
	expect(await attempt([alias, "openrouter/backup"])).toEqual({
		applied: true,
		changes: ["openrouter/backup"],
		levels: [ThinkingLevel.High],
		events: ["openrouter/backup"],
	});
});

test("effort above the model ceiling leaves the active level unchanged", async () => {
	expect(await attempt([`${alias}:xhigh`])).toEqual({ applied: false, changes: [], levels: [], events: [] });
});

test("a different upstream remains eligible", async () => {
	const route = "openrouter/z-ai/glm-4.7@cerebras";
	expect((await attempt([route])).changes).toEqual([route]);
});

test("a lower supported effort remains eligible on the same model", async () => {
	const result = await attempt([`${alias}:low`]);
	expect(result.changes).toEqual(["openrouter/z-ai/glm-4.7"]);
	expect(result.levels).toEqual([ThinkingLevel.Low]);
});

test("inherited auto stays distinct from a concrete level", async () => {
	expect((await attempt([alias], AUTO_THINKING)).applied).toBe(false);
	expect((await attempt([`${alias}:high`], AUTO_THINKING)).levels).toEqual([ThinkingLevel.High]);
});
