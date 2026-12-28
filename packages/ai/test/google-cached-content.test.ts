/**
 * WHY: both GenerateContent backends answer HTTP 400 when a request that names a context cache also
 * carries `systemInstruction`, `tools` or `toolConfig`, because those are immutable fields of the
 * cache itself. These tests read the serialized wire body, so they fail if the cache reference is
 * lost or if any cache-owned field travels next to it. They do not contact Google: whether a given
 * cache exists, is unexpired, or matches the model stays the caller's concern.
 */
import { describe, expect, it } from "bun:test";
import { streamGoogle } from "@veyyon/ai/providers/google";
import type { GoogleSharedStreamOptions } from "@veyyon/ai/providers/google-shared";
import { streamGoogleVertex } from "@veyyon/ai/providers/google-vertex";
import type { AssistantMessage, Context, FetchImpl, Model, Tool } from "@veyyon/ai/types";
import type { AssistantMessageEventStream } from "@veyyon/ai/utils/event-stream";
import { buildModel } from "@veyyon/catalog/build";

const GEMINI_CACHE = "cachedContents/corpus-abc";
const VERTEX_CACHE = "projects/demo-project/locations/us-central1/cachedContents/corpus-abc";

const tool: Tool = {
	name: "lookup",
	description: "Lookup a fact",
	parameters: { type: "object", properties: {}, additionalProperties: false } as never,
};

const context: Context = {
	systemPrompt: ["stable system instruction"],
	messages: [{ role: "user", content: "use the cache", timestamp: 1 }],
	tools: [tool],
};

const modelSpec = {
	id: "gemini-2.5-flash",
	name: "Gemini 2.5 Flash",
	reasoning: true,
	input: ["text" as const],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 32_000,
};

const geminiModel: Model<"google-generative-ai"> = buildModel({
	...modelSpec,
	api: "google-generative-ai",
	provider: "google",
	baseUrl: "https://generativelanguage.googleapis.com/v1beta",
});

const vertexModel: Model<"google-vertex"> = buildModel({
	...modelSpec,
	api: "google-vertex",
	provider: "google-vertex",
	baseUrl: "",
});

interface Exchange {
	urls: string[];
	body: Record<string, unknown>;
	message: AssistantMessage;
}

type Send = (options: GoogleSharedStreamOptions) => Promise<Exchange>;

function sender(open: (options: GoogleSharedStreamOptions) => AssistantMessageEventStream): Send {
	return async options => {
		const urls: string[] = [];
		const bodies: Record<string, unknown>[] = [];
		const fetch: FetchImpl = async (input, init) => {
			urls.push(input instanceof Request ? input.url : String(input));
			bodies.push(JSON.parse(String(init?.body)));
			const chunk = {
				candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }],
				usageMetadata: {
					promptTokenCount: 100,
					cachedContentTokenCount: 80,
					candidatesTokenCount: 5,
					totalTokenCount: 105,
				},
			};
			return new Response(`data: ${JSON.stringify(chunk)}\n\n`, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			});
		};
		const message = await open({ ...options, apiKey: "test-key", fetch }).result();
		return { urls, body: bodies[0] ?? {}, message };
	};
}

const backends: { name: string; cache: string; send: Send }[] = [
	{
		name: "Gemini API",
		cache: GEMINI_CACHE,
		send: sender(options => streamGoogle(geminiModel, context, options)),
	},
	{
		name: "Vertex AI",
		cache: VERTEX_CACHE,
		send: sender(options => streamGoogleVertex(vertexModel, context, { ...options, location: "us-central1" })),
	},
];

describe.each(backends)("caller-owned cachedContent on $name", ({ cache, send }) => {
	it("references the cache without the fields the cache already owns", async () => {
		const { urls, body } = await send({ cachedContent: cache, toolChoice: "any" });

		expect(body.cachedContent).toBe(cache);
		expect(Object.keys(body)).not.toContain("systemInstruction");
		expect(Object.keys(body)).not.toContain("tools");
		expect(Object.keys(body)).not.toContain("toolConfig");
		// One generation call and no cache create, refresh or delete.
		expect(urls).toHaveLength(1);
		expect(urls[0]).toContain("/models/gemini-2.5-flash:streamGenerateContent");
	});

	it("keeps the messages and the generation settings of the request", async () => {
		const options: GoogleSharedStreamOptions = {
			temperature: 0.2,
			maxTokens: 64,
			thinking: { enabled: true, budgetTokens: 128 },
		};
		const cached = await send({ ...options, cachedContent: cache });
		const plain = await send(options);

		expect(cached.body.contents).toEqual([{ role: "user", parts: [{ text: "use the cache" }] }]);
		expect(cached.body.generationConfig).toEqual({
			temperature: 0.2,
			maxOutputTokens: 64,
			thinkingConfig: { includeThoughts: true, thinkingBudget: 128 },
		});
		expect(cached.body.safetySettings).toEqual(plain.body.safetySettings);
	});

	it("trims whitespace around the resource name", async () => {
		const { body } = await send({ cachedContent: `  ${cache}\n` });
		expect(body.cachedContent).toBe(cache);
	});

	it.each([undefined, "", "   ", "\t\n"])("sends the full uncached request for %j", async cachedContent => {
		const { body } = await send({ cachedContent, toolChoice: "any" });

		expect(Object.keys(body)).not.toContain("cachedContent");
		expect(body.systemInstruction).toEqual({ parts: [{ text: "stable system instruction" }] });
		expect(body.tools).toEqual([{ functionDeclarations: [expect.objectContaining({ name: "lookup" })] }]);
		expect(body.toolConfig).toEqual({ functionCallingConfig: { mode: "ANY" } });
	});

	it("reports cached tokens as cache reads without counting them as input", async () => {
		const { message } = await send({ cachedContent: cache });
		expect(message.stopReason).toBe("stop");
		expect(message.usage).toMatchObject({ input: 20, cacheRead: 80, cacheWrite: 0, output: 5, totalTokens: 105 });
	});
});
