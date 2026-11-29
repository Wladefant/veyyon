import { describe, expect, it } from "bun:test";
import { streamAnthropic } from "@veyyon/ai/providers/anthropic";
import { streamOpenAIResponses } from "@veyyon/ai/providers/openai-responses";
import type { Context, Model } from "@veyyon/ai/types";
import { Effort } from "@veyyon/catalog/effort";
import { getBundledModel } from "@veyyon/catalog/models";

const testContext: Context = {
	messages: [{ role: "user", content: "hello", timestamp: Date.now() }],
};

function captureResponsesPayload(
	model: Model<"openai-responses">,
	options: { reasoningSummary?: "auto" | "detailed" | "concise" | null } = {},
): Promise<unknown> {
	const { promise, resolve, reject } = Promise.withResolvers<unknown>();
	const stream = streamOpenAIResponses(model, testContext, {
		apiKey: "ghu_test_copilot_token",
		reasoning: Effort.High,
		...options,
		signal: AbortSignal.abort(),
		onPayload: payload => resolve(payload),
	});
	// A failure before the request is built never reaches `onPayload`, so
	// without this the helper hangs until the test deadline and reports a
	// timeout in place of the error.
	stream.result().then(
		() => reject(new Error("the request stream ended without emitting a payload")),
		(error: unknown) => reject(error),
	);
	return promise;
}

function captureAnthropicPayload(model: Model<"anthropic-messages">): Promise<unknown> {
	const { promise, resolve, reject } = Promise.withResolvers<unknown>();
	const stream = streamAnthropic(model, testContext, {
		apiKey: "ghu_test_copilot_token",
		isOAuth: false,
		reasoning: Effort.High,
		thinkingEnabled: true,
		signal: AbortSignal.abort(),
		onPayload: payload => resolve(payload),
	});
	// A failure before the request is built never reaches `onPayload`, so
	// without this the helper hangs until the test deadline and reports a
	// timeout in place of the error.
	stream.result().then(
		() => reject(new Error("the request stream ended without emitting a payload")),
		(error: unknown) => reject(error),
	);
	return promise;
}

describe("GitHub Copilot reasoning request construction", () => {
	it("keeps reasoning controls for GPT-5.4 responses requests", async () => {
		const model = getBundledModel("github-copilot", "gpt-5.4") as Model<"openai-responses">;
		const payload = (await captureResponsesPayload(model)) as {
			include?: string[];
			reasoning?: { effort?: string; summary?: string };
		};

		expect(payload.include).toContain("reasoning.encrypted_content");
		expect(payload.reasoning).toEqual({ effort: "high", summary: "auto" });
	});
	it("defaults Copilot GPT-6.2 Sol to detailed summaries and preserves explicit choices", async () => {
		const bundled = getBundledModel("github-copilot", "gpt-5.4");
		const model = {
			...bundled,
			id: "gpt-6.2-sol",
			requestModelId: "gpt-6.2-sol",
		} as Model<"openai-responses">;
		const defaultPayload = (await captureResponsesPayload(model)) as {
			reasoning?: { effort?: string; summary?: string };
		};
		expect(defaultPayload.reasoning).toEqual({ effort: "high", summary: "detailed" });

		const explicitPayload = (await captureResponsesPayload(model, { reasoningSummary: "concise" })) as {
			reasoning?: { effort?: string; summary?: string };
		};
		expect(explicitPayload.reasoning).toEqual({ effort: "high", summary: "concise" });

		const omittedPayload = (await captureResponsesPayload(model, { reasoningSummary: null })) as {
			reasoning?: { effort?: string; summary?: string };
		};
		expect(omittedPayload.reasoning).toEqual({ effort: "high" });
	});


	it("keeps thinking controls for Claude Opus 4.6 anthropic requests", async () => {
		const model = getBundledModel("github-copilot", "claude-opus-4.6") as Model<"anthropic-messages">;
		const payload = (await captureAnthropicPayload(model)) as {
			thinking?: { type?: string };
			output_config?: { effort?: string };
			context_management?: unknown;
		};

		expect(payload.thinking).toEqual({ type: "adaptive" });
		expect(payload.output_config).toEqual({ effort: "high" });
		// The Copilot Anthropic proxy strips Anthropic betas and demotes
		// thinking blocks to text upstream — the `context_management` field
		// would have no replayed thinking to keep and risks proxy rejection
		// of an unrecognized field. The field MUST NOT be sent (#3288).
		expect(payload.context_management).toBeUndefined();
	});
});
