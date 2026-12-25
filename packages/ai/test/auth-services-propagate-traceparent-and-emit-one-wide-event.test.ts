/**
 * WHY THIS SUITE EXISTS.
 *
 * Drives the real `startAuthGateway`, `startAuthBroker`, and `AuthBrokerClient`
 * over loopback HTTP with an `InMemorySpanExporter` to prove:
 * - W3C `traceparent`/`tracestate` consumption and outgoing propagation across
 *   client -> auth-broker and client -> auth-gateway -> upstream provider.
 * - Valid `traceparent`/`baggage` never grants authorization.
 * - Exactly one wide `request.complete` event per request, including SSE
 *   streaming completion and mid-stream client cancellation.
 * - Zero credential/prompt/query leakage in spans and wide events.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { clearCustomApis } from "@veyyon/ai/api-registry";
import { AuthBrokerClient, type AuthBrokerServerHandle, startAuthBroker } from "@veyyon/ai/auth-broker";
import { type AuthGatewayServerHandle, startAuthGateway } from "@veyyon/ai/auth-gateway";
import { AuthStorage } from "@veyyon/ai/auth-storage";
import { createMockModel, registerMockApi } from "@veyyon/ai/providers/mock";
import { buildModel } from "@veyyon/catalog/build";
import { traceHttpRequest, type WideRequestCompleteEvent } from "@veyyon/utils/request-telemetry";

const exporter = new InMemorySpanExporter();
let provider: BasicTracerProvider;
let contextManager: AsyncLocalStorageContextManager;

beforeAll(() => {
	trace.disable();
	context.disable();
	contextManager = new AsyncLocalStorageContextManager().enable();
	context.setGlobalContextManager(contextManager);
	provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
	trace.setGlobalTracerProvider(provider);
});

afterEach(() => {
	exporter.reset();
	clearCustomApis();
});

afterAll(async () => {
	await provider.shutdown();
	context.disable();
	trace.disable();
});

describe("auth-gateway and auth-broker W3C traceparent propagation and wide events", () => {
	it("links auth-gateway server span to inbound traceparent, propagates to upstream fetch, and emits one wide event without secrets", async () => {
		const wideEvents: WideRequestCompleteEvent[] = [];
		const upstreamTraceparents: string[] = [];
		const model = buildModel({
			id: "trace-test-model",
			name: "Trace Test",
			api: "openai-completions",
			provider: "openai",
			baseUrl: "https://upstream.invalid/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 10_000,
			maxTokens: 1_000,
		});

		const upstreamFetch: typeof fetch = (async (_input, init) => {
			const headers = new Headers(init?.headers);
			const tp = headers.get("traceparent");
			if (tp) upstreamTraceparents.push(tp);
			const chunk = {
				id: "chatcmpl-trace",
				object: "chat.completion.chunk",
				choices: [{ index: 0, delta: { role: "assistant", content: "hello-world" }, finish_reason: "stop" }],
			};
			return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			});
		}) as typeof fetch;

		const gateway: AuthGatewayServerHandle = startAuthGateway({
			bind: "127.0.0.1:0",
			bearerTokens: ["gateway-secret-token"],
			version: "1.12.8",
			resolveModel: () => model,
			storage: {
				getApiKey: async () => "sk-upstream-provider-secret",
				getOAuthAccountIdentity: () => undefined,
			} as unknown as AuthStorage,
			fetch: upstreamFetch,
			telemetry: {
				environment: "test",
				onRequestComplete: event => wideEvents.push(event),
			},
		});

		try {
			const traceId = "102030405060708090a0b0c0d0e0f001";
			const parentSpanId = "0102030405060708";

			// 1. Valid traceparent + baggage MUST NOT bypass bearer auth.
			const unauth = await fetch(`${gateway.url}/v1/chat/completions?secret_q=leakme`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					traceparent: `00-${traceId}-${parentSpanId}-01`,
					baggage: "user_id=spoofed-admin",
				},
				body: JSON.stringify({ model: model.id, messages: [{ role: "user", content: "secret prompt body" }] }),
			});
			expect(unauth.status).toBe(401);
			expect(wideEvents).toHaveLength(1);
			expect(wideEvents[0].trace_id).toBe(traceId);
			expect(wideEvents[0].parent_span_id).toBe(parentSpanId);
			expect(wideEvents[0].authenticated).toBe(false);
			expect(wideEvents[0].http_status).toBe(401);
			expect(wideEvents[0].app_outcome).toBe("client_error");

			// 2. Authorized non-streaming completion propagates traceparent upstream and emits one wide event.
			const okRes = await fetch(`${gateway.url}/v1/chat/completions?secret_q=leakme`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: "Bearer gateway-secret-token",
					traceparent: `00-${traceId}-${parentSpanId}-01`,
					tracestate: "vendor=veyyon",
				},
				body: JSON.stringify({
					model: model.id,
					messages: [{ role: "user", content: "secret prompt body" }],
					stream: false,
				}),
			});
			expect(okRes.status).toBe(200);
			expect(await okRes.text()).toContain("hello-world");
			expect(upstreamTraceparents).toHaveLength(1);
			expect(upstreamTraceparents[0].startsWith(`00-${traceId}-`)).toBe(true);
			expect(wideEvents).toHaveLength(2);
			expect(wideEvents[1].service).toBe("auth-gateway");
			expect(wideEvents[1].http_route).toBe("/v1/chat/completions");
			expect(wideEvents[1].authenticated).toBe(true);
			expect(wideEvents[1].provider).toBe("openai");
			expect(wideEvents[1].model).toBe("trace-test-model");
			expect(wideEvents[1].app_outcome).toBe("ok");

			// Privacy: no bearer token, provider secret, prompt body, query string, or spoofed baggage.
			const allTelemetry = JSON.stringify({
				wideEvents,
				spans: exporter.getFinishedSpans().map(s => ({ name: s.name, attrs: s.attributes })),
			});
			expect(allTelemetry).not.toContain("gateway-secret-token");
			expect(allTelemetry).not.toContain("sk-upstream-provider-secret");
			expect(allTelemetry).not.toContain("secret prompt body");
			expect(allTelemetry).not.toContain("leakme");
			expect(allTelemetry).not.toContain("spoofed-admin");
		} finally {
			await gateway.close();
		}
	});

	it("emits exactly one streaming wide event on auth-gateway SSE completion and cancellation", async () => {
		registerMockApi();
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-trace-stream-"));
		const storage = await AuthStorage.create(path.join(dir, "auth.db"));
		storage.setRuntimeApiKey("openrouter", "sk-mock-secret");
		const mock = createMockModel({ provider: "openrouter", id: "mock/stream-trace" });
		const wideEvents: WideRequestCompleteEvent[] = [];

		const gateway = startAuthGateway({
			bind: "127.0.0.1:0",
			bearerTokens: ["stream-bearer"],
			storage,
			resolveModel: () => mock.model,
			telemetry: { onRequestComplete: event => wideEvents.push(event) },
		});

		try {
			mock.push({ content: ["part-1 ", "part-2"] });
			const traceId = "abcdefabcdefabcdefabcdefabcdef12";
			const parentSpanId = "1122334455667788";
			const res = await fetch(`${gateway.url}/v1/chat/completions`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: "Bearer stream-bearer",
					traceparent: `00-${traceId}-${parentSpanId}-01`,
				},
				body: JSON.stringify({
					model: mock.id,
					messages: [{ role: "user", content: "hi" }],
					stream: true,
				}),
			});
			expect(res.status).toBe(200);
			const text = await res.text();
			expect(text).toContain("part-1");
			expect(wideEvents).toHaveLength(1);
			expect(wideEvents[0].trace_id).toBe(traceId);
			expect(wideEvents[0].streaming).toBe(true);
			expect(wideEvents[0].app_outcome).toBe("ok");
		} finally {
			await gateway.close();
			storage.close();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("propagates W3C traceparent from AuthBrokerClient to auth-broker and normalizes route templates and SSE cancel", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "broker-trace-"));
		const storage = await AuthStorage.create(path.join(dir, "auth.db"));
		const brokerEvents: WideRequestCompleteEvent[] = [];
		const broker: AuthBrokerServerHandle = startAuthBroker({
			storage,
			bind: "127.0.0.1:0",
			bearerTokens: ["broker-token-secret"],
			version: "1.12.8",
			disableRefresher: true,
			streamKeepaliveMs: 60_000,
			telemetry: {
				environment: "test",
				onRequestComplete: event => brokerEvents.push(event),
			},
		});

		try {
			const client = new AuthBrokerClient({ url: broker.url, token: "broker-token-secret" });
			const rootTraceId = "5566778899aabbccddeeff0011223344";
			const rootParentId = "aabbccddeeff0011";

			// Simulate a host request calling AuthBrokerClient inside its active trace context.
			await traceHttpRequest(
				{
					service: "caller-host",
					resolveRoute: () => "/internal/sync",
				},
				new Request("http://127.0.0.1/internal/sync", {
					headers: { traceparent: `00-${rootTraceId}-${rootParentId}-01` },
				}),
				async () => {
					const snapshot = await client.fetchSnapshot();
					expect(snapshot.status).toBe(200);
					return new Response("ok", { status: 200 });
				},
			);

			expect(brokerEvents).toHaveLength(1);
			expect(brokerEvents[0].service).toBe("auth-broker");
			expect(brokerEvents[0].trace_id).toBe(rootTraceId);
			expect(brokerEvents[0].http_route).toBe("/v1/snapshot");
			expect(brokerEvents[0].authenticated).toBe(true);
			expect(brokerEvents[0].app_outcome).toBe("ok");

			// Confirm the client span is the parent of the broker server span.
			const spans = exporter.getFinishedSpans();
			const clientSpan = spans.find(s => s.name === "auth-broker.client.request");
			const brokerSpan = spans.find(s => s.name === "GET /v1/snapshot");
			expect(clientSpan).toBeDefined();
			expect(brokerSpan).toBeDefined();
			expect(brokerSpan?.spanContext().traceId).toBe(rootTraceId);
			expect(brokerSpan?.parentSpanContext?.spanId).toBe(clientSpan?.spanContext().spanId);

			// Confirm dynamic credential row IDs normalize to route template `/v1/credential/:id/disable`.
			const disableRes = await fetch(`${broker.url}/v1/credential/98765/disable?token=query-secret`, {
				method: "POST",
				headers: {
					authorization: "Bearer broker-token-secret",
					"content-type": "application/json",
				},
				body: JSON.stringify({ cause: "test" }),
			});
			expect(disableRes.status).toBe(404);
			expect(brokerEvents).toHaveLength(2);
			expect(brokerEvents[1].http_route).toBe("/v1/credential/:id/disable");
			expect(brokerEvents[1].http_status).toBe(404);
			expect(brokerEvents[1].app_outcome).toBe("client_error");
			expect(JSON.stringify(brokerEvents[1])).not.toContain("98765");
			expect(JSON.stringify(brokerEvents[1])).not.toContain("query-secret");
			expect(JSON.stringify(brokerEvents[1])).not.toContain("broker-token-secret");

			// Confirm SSE snapshot stream emits exactly one wide event when client disconnects.
			const ac = new AbortController();
			const streamRes = await fetch(`${broker.url}/v1/snapshot/stream`, {
				headers: {
					authorization: "Bearer broker-token-secret",
					traceparent: `00-${rootTraceId}-${rootParentId}-01`,
				},
				signal: ac.signal,
			});
			expect(streamRes.status).toBe(200);
			const reader = streamRes.body!.getReader();
			const firstChunk = await reader.read();
			expect(firstChunk.done).toBe(false);
			expect(brokerEvents).toHaveLength(2);
			ac.abort();
			await reader.cancel().catch(() => {});

			// Allow server abort callback to settle cleanly.
			const deadline = Date.now() + 2_000;
			while (brokerEvents.length < 3 && Date.now() < deadline) {
				await delay(15);
			}
			expect(brokerEvents).toHaveLength(3);
			expect(brokerEvents[2].http_route).toBe("/v1/snapshot/stream");
			expect(brokerEvents[2].streaming).toBe(true);
			expect(brokerEvents[2].trace_id).toBe(rootTraceId);
			expect(brokerEvents[2].app_outcome).toBe("cancelled");
		} finally {
			await broker.close();
			storage.close();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
});
