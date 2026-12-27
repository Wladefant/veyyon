/**
 * WHY: `agentLoop` resolves the initial API key and its durable `credentialId` via
 * `resolveApiKeyOnce` before opening a turn stream, then seeds `options.apiKey` for `streamFn`.
 * Real `streamSimple` stamps `usage.credentialId` onto finalized messages, whereas a custom
 * `streamFn` (such as a mock or direct provider stream) does not. Without preserving the
 * pre-stream `credentialId` on finalized turns that performed no post-seed auth retry, outer
 * retry recovery receives an unattributed refusal and refuses to guess a sticky account.
 */
import { describe, expect, it } from "bun:test";
import { agentLoop } from "@veyyon/agent-core/agent-loop";
import type { AgentContext, AgentLoopConfig, StreamFn } from "@veyyon/agent-core/types";
import type { ApiKeyResolver, AssistantMessage } from "@veyyon/ai";
import { isApiKeyResolver } from "@veyyon/ai/auth-retry";
import { createMockModel, type MockResponse } from "@veyyon/ai/providers/mock";
import { createUserMessage, identityConverter } from "./helpers";

async function runSingleTurn(options: {
	response: MockResponse;
	getApiKey: AgentLoopConfig["getApiKey"];
	wrapStream?: (base: StreamFn) => StreamFn;
}): Promise<AssistantMessage> {
	const mock = createMockModel({ responses: [options.response] });
	const baseStream: StreamFn = (model, context, streamOptions) => mock.stream(model, context, streamOptions);
	const streamFn = options.wrapStream ? options.wrapStream(baseStream) : baseStream;
	const config: AgentLoopConfig = {
		model: mock.model,
		convertToLlm: identityConverter,
		getApiKey: options.getApiKey,
	};
	const context: AgentContext = { systemPrompt: [""], messages: [], tools: [] };
	const messages = await agentLoop([createUserMessage("go")], context, config, undefined, streamFn).result();
	const assistant = messages.findLast((message): message is AssistantMessage => message.role === "assistant");
	if (!assistant) throw new Error("Expected assistant message from single-turn loop");
	return assistant;
}

describe("a turn keeps its selected credential identity", () => {
	it("stamps the pre-stream credential id on a custom streamFn error when no post-seed retry ran", async () => {
		const resolver: ApiKeyResolver = ctx => {
			ctx.onCredentialSelected?.("42");
			return "key-42";
		};
		const assistant = await runSingleTurn({
			response: { throw: "429 QUOTA_EXHAUSTED" },
			getApiKey: () => resolver,
		});
		expect(assistant.stopReason).toBe("error");
		expect(assistant.usage.credentialId).toBe("42");
	});

	it("still stamps the pre-stream credential id when streamFn consumes only the initial seed", async () => {
		let seenKey: string | undefined;
		const resolver: ApiKeyResolver = ctx => {
			ctx.onCredentialSelected?.("42");
			return "key-42";
		};
		const assistant = await runSingleTurn({
			response: { throw: "429 QUOTA_EXHAUSTED" },
			getApiKey: () => resolver,
			wrapStream: base => (model, context, streamOptions) => {
				if (isApiKeyResolver(streamOptions?.apiKey)) {
					const resolved = streamOptions.apiKey({ lastChance: false, error: undefined });
					if (typeof resolved === "string") seenKey = resolved;
				}
				return base(model, context, streamOptions);
			},
		});
		expect(seenKey).toBe("key-42");
		expect(assistant.usage.credentialId).toBe("42");
	});

	it("does not overwrite a credential identity already recorded by streamFn", async () => {
		const resolver: ApiKeyResolver = ctx => {
			ctx.onCredentialSelected?.("42");
			return "key-42";
		};
		const assistant = await runSingleTurn({
			response: {
				stopReason: "error",
				errorMessage: "429 QUOTA_EXHAUSTED",
				usage: { credentialId: "99" },
			},
			getApiKey: () => resolver,
		});
		expect(assistant.usage.credentialId).toBe("99");
	});

	it("does not stamp the pre-rotation credential id after a post-seed auth retry ran", async () => {
		const resolver: ApiKeyResolver = ctx => {
			if (ctx.error === undefined) {
				ctx.onCredentialSelected?.("42");
				return "key-42";
			}
			// Simulate fallback to an unstored/env key with no credential id callback.
			return "env-fallback-key";
		};
		const assistant = await runSingleTurn({
			response: { throw: "429 QUOTA_EXHAUSTED" },
			getApiKey: () => resolver,
			wrapStream: base => (model, context, streamOptions) => {
				if (isApiKeyResolver(streamOptions?.apiKey)) {
					void streamOptions.apiKey({ lastChance: false, error: undefined });
					void streamOptions.apiKey({ lastChance: true, error: new Error("429") });
				}
				return base(model, context, streamOptions);
			},
		});
		expect(assistant.usage.credentialId).toBeUndefined();
	});

	it("leaves credential identity undefined for a static API key", async () => {
		const assistant = await runSingleTurn({
			response: { throw: "429 QUOTA_EXHAUSTED" },
			getApiKey: () => "static-key",
		});
		expect(assistant.usage.credentialId).toBeUndefined();
	});
});
