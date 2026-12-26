import { describe, expect, it } from "bun:test";
import { ProviderHttpError } from "@veyyon/ai/error";
import {
	validateAnthropicCompatibleApiKey,
	validateApiKeyAgainstModelsEndpoint,
	validateOpenAICompatibleApiKey,
} from "@veyyon/ai/registry/api-key-validation";

for (const validate of [
	validateOpenAICompatibleApiKey,
	validateAnthropicCompatibleApiKey,
	validateApiKeyAgainstModelsEndpoint,
]) {
	describe(validate.name, () => {
		for (const status of [401, 403, 429, 500]) {
			it(`preserves HTTP ${status} and headers while redacting the echoed key`, async () => {
				const apiKey = crypto.randomUUID();
				const response = Response.json(
					{ error: { message: `Rejected Bearer ${apiKey}` } },
					{ status, headers: { "Retry-After": "30", "X-Request-Id": "probe" } },
				);
				const error: unknown = await validate({
					provider: "example",
					apiKey,
					baseUrl: "https://example.invalid/v1",
					modelsUrl: "https://example.invalid/v1/models",
					model: "probe",
					fetch: async () => response,
				}).catch((reason: unknown) => reason);

				expect(error).toBeInstanceOf(ProviderHttpError);
				if (!(error instanceof ProviderHttpError)) throw error;
				expect(error.status).toBe(status);
				expect(error.headers?.get("retry-after")).toBe("30");
				expect(error.headers?.get("x-request-id")).toBe("probe");
				expect(error.message).toContain(`example API key validation failed (${status}): Rejected Bearer <redacted`);
				expect(error.message).not.toContain(apiKey);
			});
		}
	});
}
