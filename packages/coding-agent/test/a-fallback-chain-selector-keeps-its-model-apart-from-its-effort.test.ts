/**
 * WHY THIS EXISTS. `retry.fallbackChains` is keyed by two different things that look alike as text:
 * the name `default` (the default model's chain) and a model selector (`anthropic/claude-sonnet-4`,
 * optionally with an effort suffix). Everything downstream of the chain depends on telling them
 * apart and on separating a selector's model from its effort: the chain key decides whether a
 * fallback follows the default model or one specific model, and the BASE selector is what cooldown and
 * pinning state is keyed by. Two selectors that name one model at two efforts must collapse to one
 * base, or the same model accumulates a second, independent cooldown entry and a model that was
 * stood down keeps being retried at another effort.
 *
 * WHAT IT DOES NOT CATCH. Which chain the retry policy picks when several keys match, and the
 * cooldown and revert policy, which live with the retry policy itself. Nor does it pin how
 * `parseModelString` resolves a `:` that could be either an effort suffix or part of a model id;
 * that ambiguity belongs to the parser this module calls.
 */
import { describe, expect, it } from "bun:test";
import { ThinkingLevel } from "@veyyon/agent-core";
import type { Model } from "@veyyon/ai";
import {
	findRetryFallbackCandidates,
	formatRetryFallbackBaseSelector,
	formatRetryFallbackSelector,
	isRetryFallbackModelKey,
	isRetryFallbackWildcardKey,
	parseRetryFallbackSelector,
	type RetryFallbackChainSource,
	resolveRetryFallbackKey,
} from "@veyyon/coding-agent/session/agent-session-retry-fallback";

function model(provider: string, id: string): Model {
	return {
		id,
		name: id,
		provider,
		api: "openai-completions",
		baseUrl: "https://example.invalid/v1",
		contextWindow: 128_000,
		maxTokens: 8192,
		cost: { input: 0, output: 0 },
	} as Model;
}

describe("a fallback chain key says whether it follows the default or a model", () => {
	it("reads a name with no slash as a name, which is not a selector", () => {
		for (const name of ["default", "fast", "backup"]) {
			expect(isRetryFallbackModelKey(name)).toBe(false);
			expect(isRetryFallbackWildcardKey(name)).toBe(false);
			// The pairing is the point: a named key must not also parse as a model selector, or one
			// key would be read as both and the chain would follow the wrong thing.
			expect(parseRetryFallbackSelector(name)).toBeUndefined();
		}
	});

	it("reads a slashed key as a model, and only a trailing /* as a wildcard", () => {
		expect(isRetryFallbackModelKey("anthropic/claude-sonnet-4")).toBe(true);
		expect(isRetryFallbackWildcardKey("anthropic/claude-sonnet-4")).toBe(false);

		expect(isRetryFallbackModelKey("anthropic/*")).toBe(true);
		expect(isRetryFallbackWildcardKey("anthropic/*")).toBe(true);
	});

	it("does not read a star anywhere else as a wildcard", () => {
		// `endsWith("/*")` is the rule; a star inside the id is part of the id.
		expect(isRetryFallbackWildcardKey("anthropic/*-sonnet")).toBe(false);
	});
});

describe("a fallback chain selector keeps its model apart from its effort", () => {
	it("refuses a selector that names nothing", () => {
		expect(parseRetryFallbackSelector("")).toBeUndefined();
		expect(parseRetryFallbackSelector("   ")).toBeUndefined();
		expect(parseRetryFallbackSelector("not a model")).toBeUndefined();
	});

	it("parses a bare model selector with no effort", () => {
		const parsed = parseRetryFallbackSelector("anthropic/claude-sonnet-4");
		expect(parsed).toEqual({
			raw: "anthropic/claude-sonnet-4",
			provider: "anthropic",
			id: "claude-sonnet-4",
			thinkingLevel: undefined,
		});
	});

	it("splits a trailing effort suffix off the model id", () => {
		const parsed = parseRetryFallbackSelector("anthropic/claude-sonnet-4:high");
		expect(parsed?.provider).toBe("anthropic");
		// The id must NOT keep the suffix, or the fallback would name a model that does not exist.
		expect(parsed?.id).toBe("claude-sonnet-4");
		expect(parsed?.thinkingLevel).toBe(ThinkingLevel.High);
	});

	it("carries the trimmed text as raw, so one selector keys one entry", () => {
		// State is keyed by `raw`. Untrimmed text would key a second entry for the same selector.
		expect(parseRetryFallbackSelector("  anthropic/claude-sonnet-4  ")?.raw).toBe("anthropic/claude-sonnet-4");
	});

	it("collapses every effort of one model onto a single base selector", () => {
		const plain = parseRetryFallbackSelector("anthropic/claude-sonnet-4");
		const high = parseRetryFallbackSelector("anthropic/claude-sonnet-4:high");
		const max = parseRetryFallbackSelector("anthropic/claude-sonnet-4:max");
		if (!plain || !high || !max) throw new Error("expected all three selectors to parse");

		const base = "anthropic/claude-sonnet-4";
		expect(formatRetryFallbackBaseSelector(plain)).toBe(base);
		expect(formatRetryFallbackBaseSelector(high)).toBe(base);
		expect(formatRetryFallbackBaseSelector(max)).toBe(base);
	});

	it("keeps two different models on two different base selectors", () => {
		const one = parseRetryFallbackSelector("anthropic/claude-sonnet-4:high");
		const two = parseRetryFallbackSelector("anthropic/claude-opus-4:high");
		if (!one || !two) throw new Error("expected both selectors to parse");

		expect(formatRetryFallbackBaseSelector(one)).not.toBe(formatRetryFallbackBaseSelector(two));
	});

	it("parses a wildcard key as the literal star id", () => {
		const parsed = parseRetryFallbackSelector("anthropic/*");
		expect(parsed?.provider).toBe("anthropic");
		expect(parsed?.id).toBe("*");
		expect(formatRetryFallbackBaseSelector(parsed!)).toBe("anthropic/*");
	});

	it("refuses every shape that names a provider without a model", () => {
		expect(parseRetryFallbackSelector("/")).toBeUndefined();
		expect(parseRetryFallbackSelector("/claude-sonnet-4")).toBeUndefined();
		expect(parseRetryFallbackSelector("anthropic")).toBeUndefined();
		expect(parseRetryFallbackSelector("anthropic/")).toBeUndefined();
		expect(parseRetryFallbackSelector("anthropic/:high")).toBeUndefined();
		expect(parseRetryFallbackSelector("anthropic/:max")).toBeUndefined();
	});

	it("round-trips a formatted model back through the parse it came from", () => {
		const formatted = formatRetryFallbackSelector(model("openai", "gpt-4o-mini"), undefined);
		const parsed = parseRetryFallbackSelector(formatted);

		expect(parsed?.provider).toBe("openai");
		expect(parsed?.id).toBe("gpt-4o-mini");
		expect(formatRetryFallbackBaseSelector({ ...parsed!, raw: formatted })).toBe("openai/gpt-4o-mini");
	});

	it("carries an effort through format and back through parse", () => {
		const formatted = formatRetryFallbackSelector(model("anthropic", "claude-sonnet-4"), ThinkingLevel.High);
		const parsed = parseRetryFallbackSelector(formatted);

		expect(parsed?.thinkingLevel).toBe(ThinkingLevel.High);
		expect(formatRetryFallbackBaseSelector(parsed!)).toBe("anthropic/claude-sonnet-4");
	});

	it("consults the model lookup a caller supplies when the id itself carries a slash", () => {
		const known = model("openrouter", "meta-llama/llama-3.1-70b");
		const lookup = {
			find(provider: string, id: string): Model | undefined {
				return provider === "openrouter" && id === "meta-llama/llama-3.1-70b" ? known : undefined;
			},
		};

		const parsed = parseRetryFallbackSelector("openrouter/meta-llama/llama-3.1-70b", lookup);

		expect(parsed?.provider).toBe("openrouter");
		expect(parsed?.id).toBe("meta-llama/llama-3.1-70b");
	});
});

describe("fallback chain canonicalization and deduplication by catalog identity", () => {
	const canonicalPrimary = model("anthropic", "claude-sonnet-5-5");
	const secondary = model("openai", "gpt-4o-mini");
	const tertiary = model("google", "gemini-2.5-pro");
	const allModels = [canonicalPrimary, secondary, tertiary];
	const aliases = new Map<string, Model>([["anthropic/claude-sonnet-5.5", canonicalPrimary]]);

	const catalogLookup = {
		find(provider: string, id: string): Model | undefined {
			return allModels.find(m => m.provider === provider && m.id === id) ?? aliases.get(`${provider}/${id}`);
		},
		getAll(): readonly Model[] {
			return allModels;
		},
	};

	function chainSource(
		chains: Record<string, string[]>,
		activeModel: Model | undefined = canonicalPrimary,
		defaultModel?: string,
	): RetryFallbackChainSource {
		return {
			chains,
			defaultModel: () => defaultModel,
			models: catalogLookup,
			activeModel,
		};
	}

	it("canonicalizes selector ids via modelLookup while preserving raw text", () => {
		const parsed = parseRetryFallbackSelector("anthropic/claude-sonnet-5.5:high", catalogLookup);
		expect(parsed).toEqual({
			raw: "anthropic/claude-sonnet-5.5:high",
			provider: "anthropic",
			id: "claude-sonnet-5-5",
			thinkingLevel: ThinkingLevel.High,
		});
		expect(formatRetryFallbackBaseSelector(parsed!)).toBe("anthropic/claude-sonnet-5-5");
	});

	it("falls back to the parsed id when modelLookup finds no catalog match", () => {
		const parsed = parseRetryFallbackSelector("anthropic/unknown-alias:low", catalogLookup);
		expect(parsed).toEqual({
			raw: "anthropic/unknown-alias:low",
			provider: "anthropic",
			id: "unknown-alias",
			thinkingLevel: ThinkingLevel.Low,
		});
	});

	it("deduplicates chain entries by canonical catalog identity across aliases and effort suffixes", () => {
		const source = chainSource(
			{
				"openai/gpt-4o-mini": [
					"anthropic/claude-sonnet-5.5",
					"anthropic/claude-sonnet-5-5",
					"anthropic/claude-sonnet-5.5:high",
					"google/gemini-2.5-pro",
					"google/gemini-2.5-pro:low",
				],
			},
			secondary,
		);

		const candidates = findRetryFallbackCandidates(source, "openai/gpt-4o-mini", "openai/gpt-4o-mini");
		expect(candidates.map(candidate => formatRetryFallbackBaseSelector(candidate))).toEqual([
			"anthropic/claude-sonnet-5-5",
			"google/gemini-2.5-pro",
		]);
		expect(candidates.map(candidate => candidate.raw)).toEqual([
			"anthropic/claude-sonnet-5.5",
			"google/gemini-2.5-pro",
		]);
	});

	it("skips self-retry when a model-keyed or wildcard chain repeats the active model via alias", () => {
		const modelKeySource = chainSource({
			"anthropic/claude-sonnet-5-5": ["anthropic/claude-sonnet-5.5", "openai/gpt-4o-mini"],
		});
		expect(
			findRetryFallbackCandidates(modelKeySource, "anthropic/claude-sonnet-5-5", "anthropic/claude-sonnet-5-5").map(
				candidate => formatRetryFallbackBaseSelector(candidate),
			),
		).toEqual(["openai/gpt-4o-mini"]);

		const wildcardSource = chainSource({
			"anthropic/*": ["anthropic/claude-sonnet-5.5", "openai/gpt-4o-mini"],
		});
		expect(
			findRetryFallbackCandidates(wildcardSource, "anthropic/*", "anthropic/claude-sonnet-5-5").map(candidate =>
				formatRetryFallbackBaseSelector(candidate),
			),
		).toEqual(["openai/gpt-4o-mini"]);
	});

	it("matches an alias-keyed chain for the canonical active model and skips self-retry", () => {
		const source = chainSource({
			"anthropic/claude-sonnet-5.5": ["anthropic/claude-sonnet-5-5", "openai/gpt-4o-mini"],
		});
		const key = resolveRetryFallbackKey(source, "anthropic/claude-sonnet-5-5");
		expect(key).toBe("anthropic/claude-sonnet-5.5");
		expect(
			findRetryFallbackCandidates(source, key!, "anthropic/claude-sonnet-5-5").map(candidate =>
				formatRetryFallbackBaseSelector(candidate),
			),
		).toEqual(["openai/gpt-4o-mini"]);
	});

	it("advances past a canonicalized alias entry when the active model is already on that model", () => {
		const source = chainSource({
			"openai/gpt-4o-mini": ["anthropic/claude-sonnet-5.5", "google/gemini-2.5-pro"],
		});
		expect(
			findRetryFallbackCandidates(source, "openai/gpt-4o-mini", "anthropic/claude-sonnet-5-5").map(candidate =>
				formatRetryFallbackBaseSelector(candidate),
			),
		).toEqual(["google/gemini-2.5-pro"]);
	});

	it("returns no candidates when a chain only repeats the active model via alias", () => {
		const source = chainSource({
			"anthropic/claude-sonnet-5-5": ["anthropic/claude-sonnet-5.5"],
		});
		expect(findRetryFallbackCandidates(source, "anthropic/claude-sonnet-5-5", "anthropic/claude-sonnet-5-5")).toEqual(
			[],
		);
	});
});
