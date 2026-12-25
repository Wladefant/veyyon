import { describe, expect, it } from "bun:test";
import { streamGoogle } from "@veyyon/ai/providers/google";
import { streamGoogleGeminiCli } from "@veyyon/ai/providers/google-gemini-cli";
import { streamGoogleGenAI } from "@veyyon/ai/providers/google-shared";
import { streamGoogleVertex } from "@veyyon/ai/providers/google-vertex";
import type { AssistantMessageEvent, Context, FetchImpl, Model } from "@veyyon/ai/types";
import { buildModel } from "@veyyon/catalog/build";
import { sseResponse } from "./helpers/fetch-mock";

// A Gemini turn that finishes with `finishReason: STOP` but carries only an empty text part —
// the well-known "empty response" failure. Delivered as-is, the agent receives a blank message
// and silently halts, so the provider must retry instead of surfacing it.

/** Top-level `candidates` shape (public Generative Language + Vertex). */
function genaiChunk(text: string): Record<string, unknown> {
	return {
		candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }],
		usageMetadata: { promptTokenCount: 10, candidatesTokenCount: text ? 5 : 0, totalTokenCount: 15 },
	};
}

/** `{ response: { candidates } }` envelope (Cloud Code Assist: google-gemini-cli / antigravity). */
function ccaChunk(text: string): Record<string, unknown> {
	return { response: genaiChunk(text) };
}
function ccaThinkingOnlyChunk(thinking: string): Record<string, unknown> {
	return {
		response: {
			candidates: [
				{
					content: {
						parts: [{ thought: true, text: thinking }],
					},
					finishReason: "STOP",
				},
			],
			usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
		},
	};
}

async function drain(stream: AsyncIterable<AssistantMessageEvent>) {
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	return { events, starts: events.filter(e => e.type === "start").length };
}

function textOf(message: { content: Array<{ type: string; text?: string }> }): string {
	return message.content
		.filter(b => b.type === "text")
		.map(b => b.text ?? "")
		.join("");
}

const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 1 }] };

const genaiModel: Model<"google-generative-ai"> = buildModel({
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

const vertexModel: Model<"google-vertex"> = buildModel({
	id: "gemini-3-flash",
	name: "Gemini 3 Flash (Vertex)",
	api: "google-vertex",
	provider: "google",
	baseUrl: "",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 32_000,
});

const cliModel: Model<"google-gemini-cli"> = buildModel({
	id: "gemini-3-flash",
	name: "Gemini 3 Flash (CCA)",
	api: "google-gemini-cli",
	provider: "google-gemini-cli",
	baseUrl: "https://example.com",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 32_000,
});

const ANTIGRAVITY_DAILY_ENDPOINT = "https://daily-cloudcode-pa.googleapis.com";
const ANTIGRAVITY_SANDBOX_ENDPOINT = "https://daily-cloudcode-pa.sandbox.googleapis.com";

const antigravityModel: Model<"google-gemini-cli"> = buildModel({
	...cliModel,
	provider: "google-antigravity",
	baseUrl: ANTIGRAVITY_DAILY_ENDPOINT,
});

function withResponseUrl(response: Response, endpoint: string): Response {
	Object.defineProperty(response, "url", { value: `${endpoint}/v1internal:streamGenerateContent?alt=sse` });
	return response;
}

function endpointFromInput(input: Parameters<FetchImpl>[0]): string {
	const url = input instanceof Request ? input.url : input.toString();
	return url.startsWith(ANTIGRAVITY_SANDBOX_ENDPOINT) ? ANTIGRAVITY_SANDBOX_ENDPOINT : ANTIGRAVITY_DAILY_ENDPOINT;
}

describe("Google empty-response retry (public + Vertex path)", () => {
	it("retries a STOP-with-empty-text response and delivers the real follow-up content", async () => {
		let calls = 0;
		const fetchMock: FetchImpl = async () => {
			calls += 1;
			return calls === 1 ? sseResponse([genaiChunk("")]) : sseResponse([genaiChunk("Hello!")]);
		};

		const stream = streamGoogle(genaiModel, context, { apiKey: "k", fetch: fetchMock });
		const { events, starts } = await drain(stream);
		const result = await stream.result();

		expect(calls).toBe(2); // one empty attempt + one successful retry
		expect(starts).toBe(1); // exactly one start across the retry — no duplicate partials
		expect(result.stopReason).toBe("stop");
		expect(textOf(result)).toBe("Hello!");
		void events;
	});

	it("surfaces an error after exhausting retries when every attempt is empty", async () => {
		let calls = 0;
		const fetchMock: FetchImpl = async () => {
			calls += 1;
			return sseResponse([genaiChunk("")]);
		};

		const stream = streamGoogle(genaiModel, context, { apiKey: "k", fetch: fetchMock });
		const result = await stream.result();

		expect(calls).toBe(3); // MAX_EMPTY_STREAM_RETRIES (2) + 1 initial attempt
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("empty response");
	});

	/**
	 * Regression: empty-response retries used to hide every physical HTTP response from
	 * `onResponse`, making request ids and rate-limit headers disappear even though the
	 * same final payload was dispatched twice. The payload hook must finish before the
	 * first fetch, and each response must be announced before its SSE frame is observed.
	 */
	it("announces each empty-response attempt in exact payload, response, and SSE order", async () => {
		const order: string[] = [];
		const bodies: unknown[] = [];
		let calls = 0;
		const fetchMock: FetchImpl = async (_input, init) => {
			calls += 1;
			order.push(`fetch:${calls}`);
			bodies.push(JSON.parse(String(init?.body)));
			const response = sseResponse([genaiChunk(calls === 1 ? "" : "Done")]);
			response.headers.set("x-request-id", `request-${calls}`);
			return response;
		};

		const stream = streamGoogle(genaiModel, context, {
			apiKey: "k",
			fetch: fetchMock,
			onPayload: async payload => {
				order.push("payload");
				return {
					...(payload as Record<string, unknown>),
					contents: [{ role: "user", parts: [{ text: "hooked request" }] }],
				};
			},
			onResponse: response => {
				order.push(`response:${response.requestId}`);
			},
			onSseEvent: () => {
				order.push(`sse:${calls}`);
			},
		});
		const result = await stream.result();

		expect(result.stopReason).toBe("stop");
		expect(order).toEqual([
			"payload",
			"fetch:1",
			"response:request-1",
			"sse:1",
			"fetch:2",
			"response:request-2",
			"sse:2",
		]);
		expect(bodies).toEqual([
			{ contents: [{ role: "user", parts: [{ text: "hooked request" }] }] },
			{ contents: [{ role: "user", parts: [{ text: "hooked request" }] }] },
		]);
	});

	/**
	 * Regression: the regional-to-global Vertex fallback is two physical attempts.
	 * Both responses must reach `onResponse`, including the retry-triggering 404,
	 * and each callback must precede observation of the successful SSE frame.
	 */
	it("announces both regional fallback responses before streaming the global response", async () => {
		const order: string[] = [];
		const fetchMock: FetchImpl = async input => {
			const url = String(input);
			order.push(`fetch:${url}`);
			if (url === "https://regional.example/stream") {
				return new Response('{"error":{"message":"not regional"}}', {
					status: 404,
					headers: { "x-request-id": "regional-request" },
				});
			}
			const response = sseResponse([genaiChunk("global")]);
			response.headers.set("x-request-id", "global-request");
			return response;
		};
		const stream = streamGoogleGenAI({
			model: genaiModel,
			api: "google-generative-ai",
			options: {
				fetch: fetchMock,
				onResponse: response => {
					order.push(`response:${response.status}:${response.requestId}`);
				},
				onSseEvent: () => {
					order.push("sse");
				},
			},
			prepare: () => ({
				params: { model: "gemini-2.5-pro", contents: [{ role: "user", parts: [{ text: "hi" }] }] },
				url: "https://regional.example/stream",
				fallbackUrl: "https://global.example/stream",
				headers: {},
			}),
		});
		const result = await stream.result();

		expect(result.stopReason).toBe("stop");
		expect(order).toEqual([
			"fetch:https://regional.example/stream",
			"response:404:regional-request",
			"fetch:https://global.example/stream",
			"response:200:global-request",
			"sse",
		]);
	});

	/**
	 * Regression: response-hook failures occur after headers but before any body
	 * consumption. They must win over a superficially successful SSE body, fire once,
	 * and prevent raw SSE callbacks from reporting data that was never consumed.
	 */
	it("stops before SSE consumption when the response hook rejects", async () => {
		const order: string[] = [];
		const stream = streamGoogle(genaiModel, context, {
			apiKey: "k",
			fetch: async () => {
				order.push("fetch");
				return sseResponse([genaiChunk("must not stream")]);
			},
			onResponse: async () => {
				order.push("response");
				throw new Error("response observer rejected");
			},
			onSseEvent: () => {
				order.push("sse");
			},
		});
		const result = await stream.result();

		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("response observer rejected");
		expect(order).toEqual(["fetch", "response"]);
	});

	it("filters out empty text parts at stream end but preserves terminal thought signatures", async () => {
		const chunks = [
			{ candidates: [{ content: { parts: [{ text: "Hello" }] } }] },
			{
				candidates: [
					{ content: { parts: [{ text: "", thoughtSignature: "terminal-sig" }] }, finishReason: "STOP" },
				],
			},
		];

		const fetchMock: FetchImpl = async input => {
			const url = input instanceof Request ? input.url : input.toString();
			if (url.includes("oauth2.googleapis.com/token") || url.includes("metadata.google.internal")) {
				return new Response(JSON.stringify({ access_token: "token", expires_in: 3600 }));
			}
			return sseResponse([...chunks]);
		};

		const stream = streamGoogleVertex(vertexModel, context, {
			project: "project",
			location: "location",
			fetch: fetchMock,
		});
		const { events } = await drain(stream);
		const result = await stream.result();

		expect(result.stopReason).toBe("stop");
		expect(result.content).toHaveLength(1);
		expect(result.content[0]).toEqual({
			type: "text",
			text: "Hello",
			textSignature: "terminal-sig",
		});

		const textStartEvents = events.filter(e => e.type === "text_start");
		expect(textStartEvents).toHaveLength(1);
		expect(textStartEvents[0].contentIndex).toBe(0);

		const textDeltaEvents = events.filter(e => e.type === "text_delta");
		expect(textDeltaEvents).toHaveLength(1);
		expect(textDeltaEvents[0].delta).toBe("Hello");

		const textEndEvents = events.filter(e => e.type === "text_end");
		expect(textEndEvents).toHaveLength(1);
		expect(textEndEvents[0].content).toBe("Hello");
	});

	it("does not coalesce function-call thought signatures into the preceding Vertex text block", async () => {
		const chunks = [
			{ candidates: [{ content: { parts: [{ text: "Hello" }] } }] },
			{
				candidates: [
					{
						content: {
							parts: [
								{
									functionCall: { name: "lookup", args: { q: "x" }, id: "call_1" },
									thoughtSignature: "function-call-sig",
								},
							],
						},
						finishReason: "STOP",
					},
				],
			},
		];

		const fetchMock: FetchImpl = async input => {
			const url = input instanceof Request ? input.url : input.toString();
			if (url.includes("oauth2.googleapis.com/token") || url.includes("metadata.google.internal")) {
				return new Response(JSON.stringify({ access_token: "token", expires_in: 3600 }));
			}
			return sseResponse([...chunks]);
		};

		const stream = streamGoogleVertex(vertexModel, context, {
			project: "project",
			location: "location",
			fetch: fetchMock,
		});
		const result = await stream.result();

		expect(result.stopReason).toBe("toolUse");
		expect(result.content).toHaveLength(2);
		expect(result.content[0]).toEqual({ type: "text", text: "Hello" });
		expect(result.content[1]).toMatchObject({
			type: "toolCall",
			id: "call_1",
			name: "lookup",
			arguments: { q: "x" },
			thoughtSignature: "function-call-sig",
		});
	});
});

describe("Google empty-response retry (Cloud Code Assist path)", () => {
	it("retries a STOP-with-empty-text response (the reported gemini-3-flash hang)", async () => {
		let calls = 0;
		const fetchMock: FetchImpl = async () => {
			calls += 1;
			// Cloud Code Assist re-fetches `response.url` on retry; synthetic Responses default it to "".
			const response = calls === 1 ? sseResponse([ccaChunk("")]) : sseResponse([ccaChunk("Done.")]);
			Object.defineProperty(response, "url", { value: "https://example.com/v1internal:streamGenerateContent" });
			return response;
		};

		const stream = streamGoogleGeminiCli(cliModel, context, {
			apiKey: JSON.stringify({ token: "token", projectId: "proj-123" }),
			fetch: fetchMock,
		});
		const { events, starts } = await drain(stream);
		const result = await stream.result();

		expect(calls).toBe(2);
		expect(starts).toBe(1); // the empty attempt must not leave a dangling duplicate start
		expect(result.stopReason).toBe("stop");
		expect(textOf(result)).toBe("Done.");
		void events;
	});

	it("retries a STOP turn whose only content was a discarded planning leak", async () => {
		let calls = 0;
		const fetchMock: FetchImpl = async () => {
			calls += 1;
			const response =
				calls === 1
					? sseResponse([ccaChunk('{"thought":"plan before answering"}')])
					: sseResponse([ccaChunk("Recovered answer.")]);
			Object.defineProperty(response, "url", { value: "https://example.com/v1internal:streamGenerateContent" });
			return response;
		};

		const stream = streamGoogleGeminiCli(cliModel, context, {
			apiKey: JSON.stringify({ token: "token", projectId: "proj-123" }),
			fetch: fetchMock,
		});
		const { starts } = await drain(stream);
		const result = await stream.result();

		expect(calls).toBe(2);
		expect(starts).toBe(1);
		expect(result.stopReason).toBe("stop");
		expect(textOf(result)).toBe("Recovered answer.");
	});

	it("does not retry when a discarded planning leak is followed by meaningful text", async () => {
		let calls = 0;
		const fetchMock: FetchImpl = async () => {
			calls += 1;
			const response = sseResponse([ccaChunk('{"thought":"plan before answering"}Final answer.')]);
			Object.defineProperty(response, "url", { value: "https://example.com/v1internal:streamGenerateContent" });
			return response;
		};

		const stream = streamGoogleGeminiCli(cliModel, context, {
			apiKey: JSON.stringify({ token: "token", projectId: "proj-123" }),
			fetch: fetchMock,
		});
		const { starts } = await drain(stream);
		const result = await stream.result();

		expect(calls).toBe(1);
		expect(starts).toBe(1);
		expect(result.stopReason).toBe("stop");
		expect(textOf(result)).toBe("Final answer.");
	});

	it("does not coalesce function-call thought signatures into the preceding text block", async () => {
		const chunks = [
			{ response: { candidates: [{ content: { parts: [{ text: "Done" }] } }] } },
			{
				response: {
					candidates: [
						{
							content: {
								parts: [
									{
										functionCall: { name: "lookup", args: { q: "x" }, id: "call_1" },
										thoughtSignature: "function-call-sig",
									},
								],
							},
							finishReason: "STOP",
						},
					],
				},
			},
		];

		const fetchMock: FetchImpl = async () => {
			const response = sseResponse([...chunks]);
			Object.defineProperty(response, "url", { value: "https://example.com/v1internal:streamGenerateContent" });
			return response;
		};

		const stream = streamGoogleGeminiCli(cliModel, context, {
			apiKey: JSON.stringify({ token: "token", projectId: "proj-123" }),
			fetch: fetchMock,
		});
		const result = await stream.result();

		expect(result.stopReason).toBe("toolUse");
		expect(result.content).toHaveLength(2);
		expect(result.content[0]).toEqual({ type: "text", text: "Done" });
		expect(result.content[1]).toMatchObject({
			type: "toolCall",
			id: "call_1",
			name: "lookup",
			arguments: { q: "x" },
			thoughtSignature: "function-call-sig",
		});
	});

	it("does not retry if finishReason is SAFETY and bubbles up the error", async () => {
		let calls = 0;
		const fetchMock: FetchImpl = async () => {
			calls += 1;
			const response = sseResponse([
				{
					response: {
						candidates: [{ content: { parts: [] }, finishReason: "SAFETY" }],
					},
				},
			]);
			Object.defineProperty(response, "url", { value: "https://example.com/v1internal:streamGenerateContent" });
			return response;
		};

		const stream = streamGoogleGeminiCli(cliModel, context, {
			apiKey: JSON.stringify({ token: "token", projectId: "proj-123" }),
			fetch: fetchMock,
		});

		await drain(stream);
		const result = await stream.result();

		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("Provider finish_reason: SAFETY");
		expect(calls).toBe(1);
	});
	it("surfaces thought-only STOP immediately for session-level final-output recovery", async () => {
		let calls = 0;
		const fetchMock: FetchImpl = async () => {
			calls += 1;
			const response = sseResponse([ccaThinkingOnlyChunk("The task is complete, but I omitted the final answer.")]);
			Object.defineProperty(response, "url", { value: "https://example.com/v1internal:streamGenerateContent" });
			return response;
		};

		const stream = streamGoogleGeminiCli(antigravityModel, context, {
			apiKey: JSON.stringify({ token: "token", projectId: "proj-123" }),
			antigravityEndpointMode: "auto",
			fetch: fetchMock,
		});
		const { events } = await drain(stream);
		const result = await stream.result();

		expect(calls).toBe(1);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("thought-only response without final output");
		expect(result.content).toEqual([
			{
				type: "thinking",
				thinking: "The task is complete, but I omitted the final answer.",
			},
		]);
		expect(events.some(e => e.type === "thinking_start")).toBe(true);
		expect(events.some(e => e.type === "thinking_end")).toBe(true);
	});

	it("fails over to the sandbox endpoint after daily returns only empty successful streams", async () => {
		const requestedEndpoints: string[] = [];
		const fetchMock: FetchImpl = async input => {
			const endpoint = endpointFromInput(input);
			requestedEndpoints.push(endpoint);
			const response =
				endpoint === ANTIGRAVITY_SANDBOX_ENDPOINT
					? sseResponse([ccaChunk("Recovered.")])
					: sseResponse([ccaChunk("")]);
			return withResponseUrl(response, endpoint);
		};

		const stream = streamGoogleGeminiCli(antigravityModel, context, {
			apiKey: JSON.stringify({ token: "token", projectId: "proj-123" }),
			antigravityEndpointMode: "auto",
			fetch: fetchMock,
		});
		const { starts } = await drain(stream);
		const result = await stream.result();

		expect(requestedEndpoints).toEqual([
			ANTIGRAVITY_DAILY_ENDPOINT,
			ANTIGRAVITY_DAILY_ENDPOINT,
			ANTIGRAVITY_DAILY_ENDPOINT,
			ANTIGRAVITY_SANDBOX_ENDPOINT,
		]);
		expect(starts).toBe(1);
		expect(result.stopReason).toBe("stop");
		expect(textOf(result)).toBe("Recovered.");
	});

	it("retains marker-less sandbox text as incomplete after empty daily responses", async () => {
		const requestedEndpoints: string[] = [];
		const fetchMock: FetchImpl = async input => {
			const endpoint = endpointFromInput(input);
			requestedEndpoints.push(endpoint);
			const response =
				endpoint === ANTIGRAVITY_SANDBOX_ENDPOINT
					? sseResponse([{ response: { candidates: [{ content: { parts: [{ text: "Partial." }] } }] } }])
					: sseResponse([ccaChunk("")]);
			return withResponseUrl(response, endpoint);
		};

		const stream = streamGoogleGeminiCli(antigravityModel, context, {
			apiKey: JSON.stringify({ token: "token", projectId: "proj-123" }),
			antigravityEndpointMode: "auto",
			fetch: fetchMock,
		});
		const { starts } = await drain(stream);
		const result = await stream.result();

		expect(requestedEndpoints).toEqual([
			ANTIGRAVITY_DAILY_ENDPOINT,
			ANTIGRAVITY_DAILY_ENDPOINT,
			ANTIGRAVITY_DAILY_ENDPOINT,
			ANTIGRAVITY_SANDBOX_ENDPOINT,
		]);
		expect(starts).toBe(1);
		expect(textOf(result)).toBe("Partial.");
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("without a finish reason");
	});

	for (const { mode, endpoint } of [
		{ mode: "production", endpoint: ANTIGRAVITY_DAILY_ENDPOINT },
		{ mode: "sandbox", endpoint: ANTIGRAVITY_SANDBOX_ENDPOINT },
	] as const) {
		it(`keeps empty-response retries on the selected ${mode} endpoint`, async () => {
			const requestedEndpoints: string[] = [];
			const fetchMock: FetchImpl = async input => {
				const requestedEndpoint = endpointFromInput(input);
				requestedEndpoints.push(requestedEndpoint);
				return withResponseUrl(sseResponse([ccaChunk("")]), requestedEndpoint);
			};

			const stream = streamGoogleGeminiCli(antigravityModel, context, {
				apiKey: JSON.stringify({ token: "token", projectId: "proj-123" }),
				antigravityEndpointMode: mode,
				fetch: fetchMock,
			});
			const result = await stream.result();

			expect(requestedEndpoints).toEqual([endpoint, endpoint, endpoint]);
			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toContain("empty response");
		});
	}

	for (const { name, chunk, errorText } of [
		{
			name: "SAFETY finish",
			chunk: { response: { candidates: [{ content: { parts: [] }, finishReason: "SAFETY" }] } },
			errorText: "SAFETY",
		},
		{
			name: "MALFORMED_FUNCTION_CALL finish",
			chunk: {
				response: { candidates: [{ content: { parts: [] }, finishReason: "MALFORMED_FUNCTION_CALL" }] },
			},
			errorText: "MALFORMED_FUNCTION_CALL",
		},
		{
			name: "PROHIBITED_CONTENT block",
			chunk: {
				response: {
					candidates: [],
					promptFeedback: { blockReason: "PROHIBITED_CONTENT", blockReasonMessage: "policy blocked" },
				},
			},
			errorText: "PROHIBITED_CONTENT",
		},
	] as const) {
		it(`does not fail over after a terminal ${name}`, async () => {
			const requestedEndpoints: string[] = [];
			const fetchMock: FetchImpl = async input => {
				const endpoint = endpointFromInput(input);
				requestedEndpoints.push(endpoint);
				return withResponseUrl(sseResponse([chunk]), endpoint);
			};

			const stream = streamGoogleGeminiCli(antigravityModel, context, {
				apiKey: JSON.stringify({ token: "token", projectId: "proj-123" }),
				antigravityEndpointMode: "auto",
				fetch: fetchMock,
			});
			const result = await stream.result();

			expect(requestedEndpoints).toEqual([ANTIGRAVITY_DAILY_ENDPOINT]);
			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toContain(errorText);
		});
	}

	it("does not fail over after an account-verification HTTP 403", async () => {
		const requestedEndpoints: string[] = [];
		const fetchMock: FetchImpl = async input => {
			const endpoint = endpointFromInput(input);
			requestedEndpoints.push(endpoint);
			return new Response(
				JSON.stringify({
					error: {
						code: 403,
						status: "PERMISSION_DENIED",
						details: [
							{
								"@type": "type.googleapis.com/google.rpc.ErrorInfo",
								reason: "VALIDATION_REQUIRED",
								metadata: { validation_url: "https://accounts.google.com/verify" },
							},
						],
					},
				}),
				{ status: 403 },
			);
		};

		const stream = streamGoogleGeminiCli(antigravityModel, context, {
			apiKey: JSON.stringify({ token: "token", projectId: "proj-123" }),
			antigravityEndpointMode: "auto",
			fetch: fetchMock,
		});
		const result = await stream.result();

		expect(requestedEndpoints).toEqual([ANTIGRAVITY_DAILY_ENDPOINT]);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("Account verification required");
	});

	it("does not fail over after partial output has started", async () => {
		const requestedEndpoints: string[] = [];
		const fetchMock: FetchImpl = async input => {
			const endpoint = endpointFromInput(input);
			requestedEndpoints.push(endpoint);
			return withResponseUrl(
				sseResponse([{ response: { candidates: [{ content: { parts: [{ text: "partial" }] } }] } }]),
				endpoint,
			);
		};

		const stream = streamGoogleGeminiCli(antigravityModel, context, {
			apiKey: JSON.stringify({ token: "token", projectId: "proj-123" }),
			antigravityEndpointMode: "auto",
			fetch: fetchMock,
		});
		const { starts } = await drain(stream);
		const result = await stream.result();

		expect(requestedEndpoints).toEqual([ANTIGRAVITY_DAILY_ENDPOINT]);
		expect(starts).toBe(1);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("without a finish reason");
		expect(textOf(result)).toBe("partial");
	});
});
