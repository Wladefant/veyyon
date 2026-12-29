/**
 * WHY: `maxRetryDelayMs` documents a non-positive value as "no cap", and every retry ladder compared a
 * server hint with it directly, so `0` refused each wait a provider stated. The ladders are driven for
 * real: the Anthropic client's own loop, the Anthropic stream-level retry (both direct and registered
 * provider entry points), and the shared fetch loop the OpenAI-family providers send through.
 *
 * Not caught: an extension-registered API, which receives the raw option and owns its reading of it.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import * as AIError from "@veyyon/ai/error";
import { streamAnthropic as streamAnthropicDirect } from "@veyyon/ai/providers/anthropic";
import { AnthropicMessagesClient } from "@veyyon/ai/providers/anthropic-client";
import type { MessageCreateParamsStreaming } from "@veyyon/ai/providers/anthropic-wire";
import { streamAnthropic as streamAnthropicRegistered } from "@veyyon/ai/providers/register-builtins";
import type { Context, FetchImpl, Model } from "@veyyon/ai/types";
import { postOpenAIStream } from "@veyyon/ai/utils/openai-http";
import { buildModel } from "@veyyon/catalog/build";

const LONG_WAIT_MS = 120_000;

const params: MessageCreateParamsStreaming = {
	model: "claude-sonnet-4-5",
	messages: [{ role: "user", content: "hi" }],
	max_tokens: 64,
	stream: true,
};

const model: Model<"anthropic-messages"> = buildModel({
	id: "claude-sonnet-4-5",
	name: "Claude Sonnet 4.5",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 8_192,
});

const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 0 }] };

const OVERLOADED_BODY = JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } });

const REPLY_BODY = [
	{ type: "message_start", message: { id: "msg_1", usage: { input_tokens: 1, output_tokens: 0 } } },
	{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
	{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
	{ type: "content_block_stop", index: 0 },
	{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
	{ type: "message_stop" },
]
	.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
	.join("");

/** A 529 stating `waitMs`, then a streamed reply. */
function overloadedThenReply(waitMs: number): { fetch: FetchImpl; sent: () => number } {
	let sent = 0;
	return {
		sent: () => sent,
		fetch: async () => {
			sent++;
			return sent === 1
				? new Response(OVERLOADED_BODY, { status: 529, headers: { "retry-after-ms": String(waitMs) } })
				: new Response(REPLY_BODY, { status: 200, headers: { "content-type": "text/event-stream" } });
		},
	};
}

/** Replaces the retry timer, so a two-minute wait is recorded instead of slept. */
function recordWaits(): number[] {
	const waits: number[] = [];
	vi.spyOn(scheduler, "wait").mockImplementation(async (delay: number) => {
		waits.push(delay);
	});
	return waits;
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("the Anthropic client retry cap", () => {
	async function sendThroughOverload(maxRetryDelayMs: number | undefined, waitMs = LONG_WAIT_MS) {
		const waits = recordWaits();
		const { fetch, sent } = overloadedThenReply(waitMs);
		const client = new AnthropicMessagesClient({ apiKey: "sk-test", maxRetries: 1, fetch });
		const outcome: unknown = await client.messages
			.create(params, { maxRetryDelayMs })
			.asResponse()
			.catch((error: unknown) => error);
		return { waits, sent: sent(), refused: outcome instanceof AIError.AnthropicApiError };
	}

	for (const cap of [0, -1, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY]) {
		it(`waits out a window past the default cap when maxRetryDelayMs is ${cap}`, async () => {
			expect(await sendThroughOverload(cap)).toEqual({ waits: [LONG_WAIT_MS], sent: 2, refused: false });
		});
	}

	for (const cap of [undefined, Number.NaN]) {
		it(`surfaces a window past 60 seconds when maxRetryDelayMs is ${cap}`, async () => {
			expect(await sendThroughOverload(cap, 60_001)).toEqual({ waits: [], sent: 1, refused: true });
		});

		it(`waits out a 60-second window when maxRetryDelayMs is ${cap}`, async () => {
			expect(await sendThroughOverload(cap, 60_000)).toEqual({ waits: [60_000], sent: 2, refused: false });
		});
	}

	it("surfaces a window past a positive cap", async () => {
		expect(await sendThroughOverload(LONG_WAIT_MS - 1)).toEqual({ waits: [], sent: 1, refused: true });
	});

	it("surfaces a window no timer can hold instead of retrying at once", async () => {
		expect(await sendThroughOverload(0, 2_147_483_648)).toEqual({ waits: [], sent: 1, refused: true });
	});
});

const OVERFLOW_WAIT_MS = 2_147_483_648;

describe.each([
	["direct streamAnthropic", streamAnthropicDirect],
	["registered streamAnthropic", streamAnthropicRegistered],
] as const)("the Anthropic stream retry cap (%s)", (_label, streamFn) => {
	async function streamThroughOverload(maxRetryDelayMs: number | undefined, waitMs = LONG_WAIT_MS) {
		const { fetch, sent } = overloadedThenReply(waitMs);
		const waits: number[] = [];
		const result = await streamFn(model, context, {
			apiKey: "sk-test",
			fetch,
			maxRetryDelayMs,
			providerRetryWait: async (delayMs: number) => {
				waits.push(delayMs);
			},
		}).result();
		return { waits, sent: sent(), stopReason: result.stopReason };
	}

	for (const cap of [0, -1, Number.POSITIVE_INFINITY]) {
		it(`waits out the stated window when maxRetryDelayMs is ${cap}`, async () => {
			expect(await streamThroughOverload(cap)).toEqual({ waits: [LONG_WAIT_MS], sent: 2, stopReason: "stop" });
		});

		it(`surfaces an overflowing timer window when maxRetryDelayMs is ${cap}`, async () => {
			expect(await streamThroughOverload(cap, OVERFLOW_WAIT_MS)).toEqual({
				waits: [],
				sent: 1,
				stopReason: "error",
			});
		});
	}

	for (const cap of [undefined, Number.NaN]) {
		it(`surfaces a window past the default cap when maxRetryDelayMs is ${cap}`, async () => {
			expect(await streamThroughOverload(cap, 60_001)).toEqual({ waits: [], sent: 1, stopReason: "error" });
		});

		it(`waits out a 60-second window when maxRetryDelayMs is ${cap}`, async () => {
			expect(await streamThroughOverload(cap, 60_000)).toEqual({ waits: [60_000], sent: 2, stopReason: "stop" });
		});
	}
});

describe("the shared provider fetch retry cap", () => {
	async function postThroughOverload(maxRetryDelayMs: number | undefined) {
		const waits = recordWaits();
		const { fetch, sent } = overloadedThenReply(LONG_WAIT_MS);
		const outcome: unknown = await postOpenAIStream({
			url: "https://example.invalid/v1/chat/completions",
			headers: {},
			body: {},
			signal: new AbortController().signal,
			fetch,
			maxRetryDelayMs,
		}).catch((error: unknown) => error);
		return { waits, sent: sent(), failed: outcome instanceof Error };
	}

	it("waits out the stated window when maxRetryDelayMs is 0", async () => {
		expect(await postThroughOverload(0)).toEqual({ waits: [LONG_WAIT_MS], sent: 2, failed: false });
	});

	it("surfaces a window past the default cap when maxRetryDelayMs is absent", async () => {
		expect(await postThroughOverload(undefined)).toEqual({ waits: [], sent: 1, failed: true });
	});
});
