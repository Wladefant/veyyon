import { describe, expect, it } from "bun:test";
import type { Model } from "@veyyon/ai/types";
import { buildModel } from "@veyyon/catalog/build";
import { extractRetryHint } from "@veyyon/utils/fetch-retry";
import { GoogleApiError, ProviderResponseError } from "../src/error";
import { consumeGoogleStream } from "../src/providers/google-shared";
import type { GenerateContentResponse } from "../src/providers/google-types";
import { createInitialResponsesAssistantMessage } from "../src/providers/initial-message";
import { AssistantMessageEventStream } from "../src/utils/event-stream";

const model: Model<"google-generative-ai"> = buildModel({
	id: "gemini-3-flash",
	name: "Gemini 3 Flash",
	api: "google-generative-ai",
	provider: "google",
	baseUrl: "",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 32_000,
});

async function streamError(error: NonNullable<GenerateContentResponse["error"]>): Promise<Error> {
	async function* chunks() {
		yield { error };
	}
	try {
		await consumeGoogleStream({
			googleStream: chunks(),
			output: createInitialResponsesAssistantMessage(model.api, model.provider, model.id),
			stream: new AssistantMessageEventStream(),
			model,
			options: undefined,
		});
	} catch (cause) {
		if (cause instanceof Error) return cause;
		throw cause;
	}
	throw new Error("Expected an in-band error");
}

describe("Google stream RPC errors", () => {
	it("retains the HTTP code, RPC status, message, retry delay and quota reason", async () => {
		const error = await streamError({
			code: 429,
			status: "RESOURCE_EXHAUSTED",
			message: "Quota exceeded.",
			details: [
				{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "12s" },
				{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "QUOTA_EXCEEDED" },
			],
		});
		expect(error).toBeInstanceOf(GoogleApiError);
		expect(error).toHaveProperty("status", 429);
		expect(error.message).toContain("RESOURCE_EXHAUSTED");
		expect(error.message).toContain("Quota exceeded.");
		expect(error.message).toContain("retryDelay");
		expect(error.message).toContain("QUOTA_EXCEEDED");
		expect(extractRetryHint(undefined, error.message)).toBe(12_000);
	});

	it("formats a lone status or message without extra separators", async () => {
		expect((await streamError({ status: "INTERNAL" })).message).toBe("Google API stream error: INTERNAL");
		expect((await streamError({ message: "Failed" })).message).toBe("Google API stream error: Failed");
	});

	it("retains RPC metadata without an HTTP error code", async () => {
		for (const code of [undefined, 399]) {
			const error = await streamError({ code, status: "UNAVAILABLE", details: [{ retryDelay: "2s" }] });
			expect(error).toBeInstanceOf(ProviderResponseError);
			expect(error.message).toContain("UNAVAILABLE");
			expect(extractRetryHint(undefined, error.message)).toBe(2_000);
		}
	});

	it("bounds the combined detail", async () => {
		const error = await streamError({ status: "INTERNAL", details: ["x".repeat(50_000)] });
		expect(error.message).toContain("INTERNAL");
		expect(error.message).toContain("[truncated");
		expect(error.message.length).toBeLessThan(4200);
	});

	it("keeps the original error when details cannot be serialized", async () => {
		const circular: unknown[] = [];
		circular.push(circular);
		for (const details of [circular, [1n]]) {
			const error = await streamError({ code: 500, status: "INTERNAL", message: "Failed", details });
			expect(error).toBeInstanceOf(GoogleApiError);
			expect(error.message).toBe("Google API stream error: INTERNAL: Failed");
		}
	});
});
