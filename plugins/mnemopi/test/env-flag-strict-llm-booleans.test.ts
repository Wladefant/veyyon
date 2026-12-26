import { describe, expect, it } from "bun:test";
import { envFlag, forceLocalLlm, hostLlmEnabled, llmEnabled } from "@veyyon/mnemopi/config";

describe("envFlag", () => {
	it("uses the default for unset or blank values", () => {
		for (const fallback of [true, false]) {
			expect(envFlag("X", fallback, {})).toBe(fallback);
			expect(envFlag("X", fallback, { X: "" })).toBe(fallback);
			expect(envFlag("X", fallback, { X: " \t " })).toBe(fallback);
		}
	});

	it("accepts truthy spellings regardless of case and surrounding whitespace", () => {
		for (const X of ["1", " true ", "YeS", " ON "]) {
			expect(envFlag("X", false, { X })).toBe(true);
		}
	});

	it("rejects falsy and unknown values even when enabled by default", () => {
		for (const X of ["0", "false", "no", "off", "disabled", "flase"]) {
			expect(envFlag("X", true, { X })).toBe(false);
		}
	});
});

it("disables LLM flags for unrecognized values", () => {
	expect(llmEnabled({ MNEMOPI_LLM_ENABLED: "disabled" })).toBe(false);
	expect(hostLlmEnabled({ MNEMOPI_HOST_LLM_ENABLED: "flase" })).toBe(false);
	expect(forceLocalLlm({ MNEMOPI_FORCE_LOCAL: "disabled" })).toBe(false);
});
