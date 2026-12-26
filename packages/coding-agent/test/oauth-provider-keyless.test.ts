import { describe, expect, it } from "bun:test";
import { type ProviderValidationConfig, validateProviderConfiguration } from "../src/config/models-config";

const provider: ProviderValidationConfig = {
	api: "openai-completions",
	baseUrl: "https://example.test/v1",
	models: [{ id: "custom" }],
};

describe("custom models without an API key", () => {
	for (const auth of ["oauth", "none"] as const) {
		it(`accepts auth: ${auth} in the models file`, () => {
			expect(() => validateProviderConfiguration("example", { ...provider, auth }, "models-config")).not.toThrow();
		});
	}

	for (const auth of [undefined, "apiKey"] as const) {
		it(`requires a key for ${auth ?? "default"} authentication`, () => {
			expect(() => validateProviderConfiguration("example", { ...provider, auth }, "models-config")).toThrow(
				'"apiKey" is required when defining custom models',
			);
		});
	}

	it("requires configured OAuth for keyless runtime registration", () => {
		const config = { ...provider, auth: "oauth" as const };
		expect(() => validateProviderConfiguration("example", config, "runtime-register")).toThrow(
			'"apiKey" or "oauth" is required',
		);
		expect(() =>
			validateProviderConfiguration("example", { ...config, oauthConfigured: true }, "runtime-register"),
		).not.toThrow();
	});
});
