import { describe, expect, it } from "bun:test";
import { parseChunkUsage, streamOpenAICompletions } from "@veyyon/ai/providers/openai-completions";
import { applyOpenRouterReportedCost } from "@veyyon/ai/providers/openai-shared";
import type { Context, FetchImpl, Model, Usage } from "@veyyon/ai/types";
import { buildModel } from "@veyyon/catalog/build";
import { calculateCost, discardAttemptUsage, emptyUsage } from "@veyyon/catalog/models";
import { sseResponse } from "./helpers/fetch-mock";

const OPENROUTER_MODEL: Model<"openai-completions"> = buildModel({
	id: "deepseek/deepseek-v4-flash",
	name: "DeepSeek V4 Flash",
	api: "openai-completions",
	provider: "openrouter",
	baseUrl: "https://openrouter.ai/api/v1",
	reasoning: true,
	input: ["text"],
	cost: { input: 0.098, output: 0.196, cacheRead: 0.02, cacheWrite: 0 },
	contextWindow: 1_048_576,
	maxTokens: 384_000,
});

const UNPRICED_OPENROUTER_MODEL: Model<"openai-completions"> = buildModel({
	id: "openrouter/unpriced-model",
	name: "Unpriced OpenRouter Model",
	api: "openai-completions",
	provider: "openrouter",
	baseUrl: "https://openrouter.ai/api/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 8_192,
});

const OPENAI_MODEL: Model<"openai-completions"> = buildModel({
	id: "gpt-5",
	name: "GPT-5",
	api: "openai-completions",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	reasoning: true,
	input: ["text"],
	cost: { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 },
	contextWindow: 400_000,
	maxTokens: 128_000,
});

function baseContext(): Context {
	return { messages: [{ role: "user", content: "ping", timestamp: 0 }] };
}

function usageWithTokens(tokens: Partial<Pick<Usage, "input" | "output" | "cacheRead" | "cacheWrite">>): Usage {
	const usage = emptyUsage();
	usage.input = tokens.input ?? 0;
	usage.output = tokens.output ?? 0;
	usage.cacheRead = tokens.cacheRead ?? 0;
	usage.cacheWrite = tokens.cacheWrite ?? 0;
	usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
	return usage;
}

describe("OpenRouter reported usage cost reconciliation", () => {
	it("overrides catalog estimates with OpenRouter's reported charge and scales component buckets proportionally", () => {
		const rawUsage = {
			prompt_tokens: 1_200_000,
			completion_tokens: 100_000,
			prompt_tokens_details: { cached_tokens: 200_000 },
			cost: 0.42,
		};
		const catalogBaseline = usageWithTokens({ input: 1_000_000, output: 100_000, cacheRead: 200_000 });
		calculateCost(OPENROUTER_MODEL, catalogBaseline);

		const usage = parseChunkUsage(rawUsage, OPENROUTER_MODEL, undefined);

		expect(usage.cost.total).toBe(0.42);
		const componentSum = usage.cost.input + usage.cost.output + usage.cost.cacheRead + usage.cost.cacheWrite;
		expect(componentSum).toBeCloseTo(0.42, 12);
		expect(usage.cost.input / usage.cost.output).toBeCloseTo(
			catalogBaseline.cost.input / catalogBaseline.cost.output,
			12,
		);
		expect(usage.cost.cacheRead / usage.cost.input).toBeCloseTo(
			catalogBaseline.cost.cacheRead / catalogBaseline.cost.input,
			12,
		);
	});

	it("accepts a zero reported cost for free or zero-billed OpenRouter models without negative zero", () => {
		for (const zero of [0, -0]) {
			const usage = parseChunkUsage(
				{
					prompt_tokens: 1_000_000,
					completion_tokens: 100_000,
					cost: zero,
				},
				OPENROUTER_MODEL,
				undefined,
			);

			expect(Object.is(usage.cost.total, 0)).toBe(true);
			expect(Object.is(usage.cost.input, 0)).toBe(true);
			expect(Object.is(usage.cost.output, 0)).toBe(true);
			expect(Object.is(usage.cost.cacheRead, 0)).toBe(true);
			expect(Object.is(usage.cost.cacheWrite, 0)).toBe(true);
		}
	});

	it("assigns reported cost to input when catalog pricing is unavailable", () => {
		const usage = parseChunkUsage(
			{
				prompt_tokens: 500_000,
				completion_tokens: 50_000,
				cost: 0.175,
			},
			UNPRICED_OPENROUTER_MODEL,
			undefined,
		);

		expect(usage.cost.total).toBe(0.175);
		expect(usage.cost.input).toBe(0.175);
		expect(usage.cost.output).toBe(0);
		expect(usage.cost.cacheRead).toBe(0);
		expect(usage.cost.cacheWrite).toBe(0);
	});

	it("ignores usage.cost for non-OpenRouter providers and retains catalog calculation", () => {
		const expected = usageWithTokens({ input: 1_000_000, output: 100_000 });
		calculateCost(OPENAI_MODEL, expected);

		for (const reported of [0.01, 0]) {
			const usage = parseChunkUsage(
				{
					prompt_tokens: 1_000_000,
					completion_tokens: 100_000,
					cost: reported,
				},
				OPENAI_MODEL,
				undefined,
			);

			expect(usage.cost).toEqual(expected.cost);
		}
	});

	it("falls back to catalog calculation when usage.cost is absent, malformed, negative, NaN, or non-finite", () => {
		const expected = usageWithTokens({ input: 1_000_000, output: 100_000 });
		calculateCost(OPENROUTER_MODEL, expected);

		const invalidValues: unknown[] = [
			undefined,
			null,
			-0.01,
			-1,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			Number.NEGATIVE_INFINITY,
			"0.42",
			true,
			{ amount: 0.42 },
		];

		for (const cost of invalidValues) {
			const rawUsage =
				cost === undefined
					? { prompt_tokens: 1_000_000, completion_tokens: 100_000 }
					: {
							prompt_tokens: 1_000_000,
							completion_tokens: 100_000,
							cost,
						};
			const usage = parseChunkUsage(rawUsage, OPENROUTER_MODEL, undefined);

			expect(usage.cost).toEqual(expected.cost);
		}
	});

	it("preserves carried discarded-attempt spend when reconciling OpenRouter reported cost", () => {
		const usage = usageWithTokens({ input: 1_000_000, output: 100_000 });
		discardAttemptUsage(OPENROUTER_MODEL, usageWithTokens({ input: 500_000 }), usage);
		calculateCost(OPENROUTER_MODEL, usage);
		const discardedCost = usage.discarded?.cost ?? 0;

		applyOpenRouterReportedCost(OPENROUTER_MODEL, usage, { cost: 0.42 });

		expect(discardedCost).toBeGreaterThan(0);
		expect(usage.cost.input + usage.cost.output + usage.cost.cacheRead + usage.cost.cacheWrite).toBeCloseTo(0.42, 12);
		expect(usage.cost.total).toBeCloseTo(0.42 + discardedCost, 12);
	});

	it("reconciles reported cost end to end on an OpenRouter Chat Completions SSE stream", async () => {
		const fetchImpl: FetchImpl = () =>
			Promise.resolve(
				sseResponse([
					{
						id: "gen-openrouter-cost",
						object: "chat.completion.chunk",
						created: 0,
						model: OPENROUTER_MODEL.id,
						choices: [{ index: 0, delta: { content: "pong" } }],
					},
					{
						id: "gen-openrouter-cost",
						object: "chat.completion.chunk",
						created: 0,
						model: OPENROUTER_MODEL.id,
						choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
						usage: {
							prompt_tokens: 1_000_000,
							completion_tokens: 100_000,
							total_tokens: 1_100_000,
							cost: 0.73,
						},
					},
					"[DONE]",
				]),
			);

		const result = await streamOpenAICompletions(OPENROUTER_MODEL, baseContext(), {
			apiKey: "test-key",
			fetch: fetchImpl,
		}).result();

		expect(result.stopReason).toBe("stop");
		expect(result.usage.cost.total).toBe(0.73);
		expect(
			result.usage.cost.input +
				result.usage.cost.output +
				result.usage.cost.cacheRead +
				result.usage.cost.cacheWrite,
		).toBeCloseTo(0.73, 12);
	});

	it("preserves an authoritative zero-billed OpenRouter attempt across empty-completion retries", async () => {
		let attempt = 0;
		const fetchImpl: FetchImpl = () => {
			attempt += 1;
			if (attempt === 1) {
				return Promise.resolve(
					sseResponse([
						{
							id: "gen-openrouter-empty",
							object: "chat.completion.chunk",
							created: 0,
							model: OPENROUTER_MODEL.id,
							choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
							usage: {
								prompt_tokens: 1_000_000,
								completion_tokens: 0,
								total_tokens: 1_000_000,
								cost: 0,
							},
						},
						"[DONE]",
					]),
				);
			}
			return Promise.resolve(
				sseResponse([
					{
						id: "gen-openrouter-retry",
						object: "chat.completion.chunk",
						created: 0,
						model: OPENROUTER_MODEL.id,
						choices: [{ index: 0, delta: { content: "pong" } }],
					},
					{
						id: "gen-openrouter-retry",
						object: "chat.completion.chunk",
						created: 0,
						model: OPENROUTER_MODEL.id,
						choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
						usage: {
							prompt_tokens: 1_000_000,
							completion_tokens: 100_000,
							total_tokens: 1_100_000,
							cost: 0.42,
						},
					},
					"[DONE]",
				]),
			);
		};

		const result = await streamOpenAICompletions(OPENROUTER_MODEL, baseContext(), {
			apiKey: "test-key",
			fetch: fetchImpl,
			providerRetryWait: async () => {},
		}).result();

		expect(attempt).toBe(2);
		expect(result.stopReason).toBe("stop");
		expect(result.usage.discarded?.attempts).toBe(1);
		expect(result.usage.discarded?.input).toBe(1_000_000);
		expect(result.usage.discarded?.cost).toBe(0);
		expect(result.usage.cost.total).toBe(0.42);
	});

	it("preserves a positive OpenRouter charge on a zero-token empty completion across retries", async () => {
		let attempt = 0;
		const fetchImpl: FetchImpl = () => {
			attempt += 1;
			if (attempt === 1) {
				return Promise.resolve(
					sseResponse([
						{
							id: "gen-openrouter-zero-token-charge",
							object: "chat.completion.chunk",
							created: 0,
							model: OPENROUTER_MODEL.id,
							choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
							usage: {
								prompt_tokens: 0,
								completion_tokens: 0,
								total_tokens: 0,
								cost: 0.12,
							},
						},
						"[DONE]",
					]),
				);
			}
			return Promise.resolve(
				sseResponse([
					{
						id: "gen-openrouter-retry",
						object: "chat.completion.chunk",
						created: 0,
						model: OPENROUTER_MODEL.id,
						choices: [{ index: 0, delta: { content: "pong" } }],
					},
					{
						id: "gen-openrouter-retry",
						object: "chat.completion.chunk",
						created: 0,
						model: OPENROUTER_MODEL.id,
						choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
						usage: {
							prompt_tokens: 1_000_000,
							completion_tokens: 100_000,
							total_tokens: 1_100_000,
							cost: 0.42,
						},
					},
					"[DONE]",
				]),
			);
		};

		const result = await streamOpenAICompletions(OPENROUTER_MODEL, baseContext(), {
			apiKey: "test-key",
			fetch: fetchImpl,
			providerRetryWait: async () => {},
		}).result();

		expect(attempt).toBe(2);
		expect(result.stopReason).toBe("stop");
		expect(result.usage.discarded?.attempts).toBe(1);
		expect(result.usage.discarded?.input).toBe(0);
		expect(result.usage.discarded?.output).toBe(0);
		expect(result.usage.discarded?.cost).toBe(0.12);
		expect(result.usage.cost.total).toBe(0.54);
	});

	it("scales subnormal estimated cost components without overflowing to Infinity or NaN", () => {
		const usage = usageWithTokens({ input: 1 });
		usage.cost = { input: 1e-320, output: 0, cacheRead: 0, cacheWrite: 0, total: 1e-320 };

		applyOpenRouterReportedCost(OPENROUTER_MODEL, usage, { cost: 0.42 });

		expect([usage.cost.input, usage.cost.output, usage.cost.cacheRead, usage.cost.cacheWrite]).toEqual([
			0.42, 0, 0, 0,
		]);
		expect(Number.isFinite(usage.cost.input)).toBe(true);
		expect(Number.isFinite(usage.cost.output)).toBe(true);
		expect(Number.isFinite(usage.cost.cacheRead)).toBe(true);
		expect(Number.isFinite(usage.cost.cacheWrite)).toBe(true);
		expect(usage.cost.input + usage.cost.output + usage.cost.cacheRead + usage.cost.cacheWrite).toBe(0.42);
		expect(usage.cost.total).toBe(0.42);
	});
});
