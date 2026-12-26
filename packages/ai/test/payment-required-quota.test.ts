import { describe, expect, it } from "bun:test";
import { isUsageLimit } from "@veyyon/ai/error/flags";

describe("payment-required quota failures", () => {
	it("recognizes HTTP 402 without a response body", () => {
		expect(isUsageLimit({ status: 402 })).toBe(true);
		expect(isUsageLimit("HTTP 402")).toBe(true);
	});

	it("recognizes payment wording without a status", () => {
		for (const message of ["Payment Required", "PAYMENT_REQUIRED", "payment-required"]) {
			expect(isUsageLimit(message)).toBe(true);
		}
	});

	it("ignores incidental numbers, unrelated payment errors and throttling", () => {
		for (const message of [
			"Processed 402 tokens",
			"Payment service unavailable",
			"prepayment required",
			"payment requirements",
			"429 Too Many Requests",
		]) {
			expect(isUsageLimit(message)).toBe(false);
		}
		expect(isUsageLimit({ status: 403 })).toBe(false);
	});
});
