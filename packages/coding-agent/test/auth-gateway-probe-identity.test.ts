import { describe, expect, it } from "bun:test";
import type { CompletionProbeInput } from "@veyyon/ai";
import { createStrictCompletionProbe } from "../src/cli/auth-gateway-cli";
import { createAssistantMessage } from "./helpers/agent-session-setup";

function input(credential: CompletionProbeInput["credential"]): CompletionProbeInput {
	return { provider: "anthropic", credentialId: 7, credential, signal: new AbortController().signal };
}

describe("strict auth gateway probes", () => {
	it("retains the serving account when retrying a different model", async () => {
		const accountId = crypto.randomUUID();
		let firstModel: string | undefined;
		const probe = createStrictCompletionProbe(async (model, _context, options) => {
			expect(options?.metadata).toStrictEqual({ accountId });
			if (!firstModel) {
				firstModel = model.id;
				return { ...createAssistantMessage(""), stopReason: "error", errorMessage: "invalid model" };
			}
			return createAssistantMessage("pong");
		});
		const result = await probe(input({ type: "oauth", accessToken: crypto.randomUUID(), accountId }));
		expect(result.ok).toBe(true);
		expect(result.modelId).not.toBe(firstModel);
	});

	it("omits metadata for unscoped OAuth and API key credentials", async () => {
		const probe = createStrictCompletionProbe(async (_model, _context, options) => {
			expect(options).not.toHaveProperty("metadata");
			return createAssistantMessage("pong");
		});
		expect((await probe(input({ type: "oauth", accessToken: crypto.randomUUID() }))).ok).toBe(true);
		expect((await probe(input({ type: "api_key", apiKey: crypto.randomUUID() }))).ok).toBe(true);
	});
});
