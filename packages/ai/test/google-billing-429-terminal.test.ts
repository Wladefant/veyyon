import { describe, expect, it } from "bun:test";
import { GoogleApiError, isProviderRetryableError } from "@veyyon/ai/error";
import { matchesUsageLimitText, parseRateLimitReason } from "@veyyon/ai/error/rate-limit";
import { streamGoogle } from "@veyyon/ai/providers/google";
import type { Context, Model } from "@veyyon/ai/types";
import { buildModel } from "@veyyon/catalog/build";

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

const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 1 }] };

const details = [
	{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "SPENDING_CAP", domain: "googleapis.com" },
];

async function googleError(code: number, message: string, status: string): Promise<string> {
	const result = await streamGoogle(model, context, {
		apiKey: crypto.randomUUID(),
		fetch: async () => Response.json({ error: { code, message, status, details } }, { status: code }),
	}).result();
	expect(result.stopReason).toBe("error");
	return result.errorMessage ?? "";
}

describe("Google billing limits", () => {
	it("retains the billing reason alongside a generic throttle message", async () => {
		const message = "Resource has been exhausted (e.g. check quota).";
		const status = "RESOURCE_EXHAUSTED";
		const error = await googleError(429, message, status);
		expect(error).toBe(`Google API error (429): ${message} ${JSON.stringify({ error: { status, details } })}`);
		expect(parseRateLimitReason(error)).toBe("QUOTA_EXHAUSTED");
		expect(isProviderRetryableError(new GoogleApiError(error, 429))).toBe(false);
	});

	it("bounds the message alone on a bad request", async () => {
		const error = await googleError(400, "x".repeat(5000), "INVALID_ARGUMENT");
		expect(error).toBe(`Google API error (400): ${"x".repeat(4096)} [truncated, 5000 chars total]`);
	});

	it("distinguishes a spending cap from transient capacity", () => {
		for (const terminal of [
			"monthly spending cap",
			"spend_limit_exceeded",
			"spending_limit_exceeded",
			"SPENDING_LIMIT_EXCEEDED",
			"SPENDING_CAP_EXCEEDED",
			"SPENDING_CAP_REACHED",
			"spending limits exceeded",
		]) {
			expect(parseRateLimitReason(terminal)).toBe("QUOTA_EXHAUSTED");
			expect(matchesUsageLimitText(terminal)).toBe(true);
		}
		const transient = "spending capacity exceeded";
		expect(parseRateLimitReason(transient)).toBe("MODEL_CAPACITY_EXHAUSTED");
		expect(matchesUsageLimitText(transient)).toBe(false);
		expect(isProviderRetryableError(new GoogleApiError(transient, 429))).toBe(true);
	});
});
