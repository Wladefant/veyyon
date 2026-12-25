/**
 * WHY THIS SUITE EXISTS.
 *
 * Host request tracing and wide `request.complete` events are an observability
 * boundary that must hold under concurrency, streaming, cancellation, hostile
 * inputs, and exporter failures without leaking secrets or breaking business
 * contracts. This suite drives `@veyyon/utils/request-telemetry` against a real
 * OpenTelemetry SDK (`BasicTracerProvider` + `AsyncLocalStorageContextManager` +
 * `InMemorySpanExporter`) and `@veyyon/utils/logger`.
 *
 * Gap it leaves: live OTLP collector ingestion and post-deploy production query
 * verification require an operator-approved collector and deploy.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { context, type Tracer, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
	BasicTracerProvider,
	InMemorySpanExporter,
	type ReadableSpan,
	SimpleSpanProcessor,
	type SpanExporter,
} from "@opentelemetry/sdk-trace-base";
import * as logger from "@veyyon/utils/logger";
import {
	extractTraceContextFromHeaders,
	formatTraceparent,
	getActiveTraceContext,
	injectTraceHeaders,
	parseTraceparent,
	recordRequestContext,
	sanitizeRouteTemplate,
	sanitizeTracestate,
	traceAsyncOperation,
	traceHostAction,
	traceHttpRequest,
	type WideRequestCompleteEvent,
} from "@veyyon/utils/request-telemetry";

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
});

afterAll(async () => {
	await provider.shutdown();
	context.disable();
	trace.disable();
});

describe("W3C traceparent and tracestate parsing", () => {
	it("parses valid version-00 and future-version traceparents and formats version-00", () => {
		const valid = parseTraceparent("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01");
		expect(valid).toEqual({
			traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
			spanId: "00f067aa0ba902b7",
			traceFlags: 1,
			isRemote: true,
		});
		expect(formatTraceparent(valid!)).toBe("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01");

		const future = parseTraceparent("01-4BF92F3577B34DA6A3CE929D0E0E4736-00F067AA0BA902B7-00-extra");
		expect(future).toEqual({
			traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
			spanId: "00f067aa0ba902b7",
			traceFlags: 0,
			isRemote: true,
		});
	});

	it("rejects malformed, version-ff, trailing-v00, and all-zero traceparent values", () => {
		const invalid = [
			"",
			"not-a-traceparent",
			"ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
			"00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01-trailing",
			"00-00000000000000000000000000000000-00f067aa0ba902b7-01",
			"00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01",
			"00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01\r\nX-Injected: 1",
		];
		for (const raw of invalid) {
			expect(parseTraceparent(raw)).toBeUndefined();
		}
	});

	it("sanitizes tracestate and drops it when traceparent is missing or invalid", () => {
		expect(sanitizeTracestate("rojo=00f067aa0ba902b7, congo=t61rcWkgMzE")).toBe(
			"rojo=00f067aa0ba902b7,congo=t61rcWkgMzE",
		);
		expect(sanitizeTracestate("bad\r\nheader=1")).toBeUndefined();
		expect(sanitizeTracestate(`k=${"a".repeat(600)}`)).toBeUndefined();

		const headersWithoutParent = new Headers({ tracestate: "vendor=1" });
		expect(extractTraceContextFromHeaders(headersWithoutParent)).toBeUndefined();

		const headersWithParent = new Headers({
			traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
			tracestate: "vendor=abc",
		});
		expect(extractTraceContextFromHeaders(headersWithParent)?.traceState).toBe("vendor=abc");
	});

	it("deduplicates mixed-case traceparent and tracestate keys when injecting into plain objects", () => {
		const explicitCtx = {
			traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
			spanId: "00f067aa0ba902b7",
			traceFlags: 1,
			traceState: "vendor=fresh",
		};
		const input = {
			Authorization: "Bearer internal",
			"X-Custom": "keep-me",
			Traceparent: "00-11111111111111111111111111111111-aaaaaaaaaaaaaaaa-01",
			TRACEPARENT: "00-22222222222222222222222222222222-bbbbbbbbbbbbbbbb-01",
			Tracestate: "vendor=stale",
			TRACESTATE: "other=stale",
		};
		const injected = injectTraceHeaders(input, explicitCtx);
		expect(injected).toEqual({
			Authorization: "Bearer internal",
			"X-Custom": "keep-me",
			traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
			tracestate: "vendor=fresh",
		});
		expect(Object.keys(injected).filter(k => k.toLowerCase() === "traceparent")).toEqual(["traceparent"]);
		expect(Object.keys(injected).filter(k => k.toLowerCase() === "tracestate")).toEqual(["tracestate"]);
		// Caller input object is not mutated.
		expect(input.Traceparent).toBe("00-11111111111111111111111111111111-aaaaaaaaaaaaaaaa-01");

		// When the injected context has no tracestate, stale mixed-case tracestate headers are also removed.
		const withoutState = injectTraceHeaders(
			{
				Authorization: "Bearer internal",
				Traceparent: "00-11111111111111111111111111111111-aaaaaaaaaaaaaaaa-01",
				Tracestate: "vendor=stale",
			},
			{
				traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
				spanId: "00f067aa0ba902b7",
				traceFlags: 1,
			},
		);
		expect(withoutState).toEqual({
			Authorization: "Bearer internal",
			traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
		});
	});
});

describe("traceHttpRequest propagation, isolation, privacy, and once-only wide events", () => {
	it("propagates inbound W3C traceparent, isolates concurrent requests, and emits one request.complete event", async () => {
		const events: WideRequestCompleteEvent[] = [];
		const traceA = "11111111111111111111111111111111";
		const parentA = "aaaaaaaaaaaaaaaa";
		const traceB = "22222222222222222222222222222222";
		const parentB = "bbbbbbbbbbbbbbbb";

		const runRequest = (traceId: string, parentSpanId: string, userId: string, delayMs: number) => {
			const req = new Request("http://127.0.0.1/v1/items/99?token=secret-query-token", {
				method: "POST",
				headers: {
					traceparent: `00-${traceId}-${parentSpanId}-01`,
					tracestate: `tenant=${userId}`,
					baggage: "user_id=spoofed-from-baggage,admin=true",
				},
			});
			return traceHttpRequest(
				{
					service: "test-host",
					serviceVersion: "1.2.3",
					environment: "test",
					resolveRoute: () => ({ route: "/v1/items/:id", routeKind: "items" }),
					onRequestComplete: event => events.push(event),
				},
				req,
				async () => {
					await delay(delayMs);
					recordRequestContext({ authenticated: true, userId, workspaceId: "ws-1", businessId: "biz-1" });
					const outgoing = injectTraceHeaders({ Authorization: "Bearer internal" });
					return Response.json({
						outgoingTraceparent: outgoing.traceparent,
						outgoingTracestate: outgoing.tracestate,
					});
				},
			);
		};

		const [resA, resB] = await Promise.all([
			runRequest(traceA, parentA, "user-a", 15),
			runRequest(traceB, parentB, "user-b", 5),
		]);

		const bodyA = (await resA.json()) as { outgoingTraceparent: string; outgoingTracestate: string };
		const bodyB = (await resB.json()) as { outgoingTraceparent: string; outgoingTracestate: string };

		expect(bodyA.outgoingTraceparent.startsWith(`00-${traceA}-`)).toBe(true);
		expect(bodyA.outgoingTracestate).toBe("tenant=user-a");
		expect(bodyB.outgoingTraceparent.startsWith(`00-${traceB}-`)).toBe(true);
		expect(bodyB.outgoingTracestate).toBe("tenant=user-b");

		expect(events).toHaveLength(2);
		const eventA = events.find(e => e.trace_id === traceA);
		const eventB = events.find(e => e.trace_id === traceB);
		expect(eventA).toBeDefined();
		expect(eventB).toBeDefined();
		expect(eventA?.parent_span_id).toBe(parentA);
		expect(eventA?.user_id).toBe("user-a");
		expect(eventA?.workspace_id).toBe("ws-1");
		expect(eventA?.business_id).toBe("biz-1");
		expect(eventA?.http_route).toBe("/v1/items/:id");
		expect(eventA?.http_status).toBe(200);
		expect(eventA?.app_outcome).toBe("ok");
		expect(eventA?.streaming).toBe(false);
		expect(eventA?.service).toBe("test-host");
		expect(eventA?.service_version).toBe("1.2.3");
		expect(eventA?.environment).toBe("test");
		expect(eventA?.duration_ms).toBeGreaterThanOrEqual(0);
		expect(eventB?.parent_span_id).toBe(parentB);
		expect(eventB?.user_id).toBe("user-b");

		// Privacy: no query token, no spoofed baggage, no bearer secret anywhere in spans or wide events.
		const spans = exporter.getFinishedSpans();
		expect(spans).toHaveLength(2);
		const serialized = JSON.stringify({ events, spans: spans.map(s => ({ name: s.name, attrs: s.attributes })) });
		expect(serialized).not.toContain("secret-query-token");
		expect(serialized).not.toContain("spoofed-from-baggage");
		expect(serialized).not.toContain("Bearer internal");
	});

	it("strips query parameters from route templates and drops secret-shaped business IDs", async () => {
		const events: WideRequestCompleteEvent[] = [];
		const req = new Request("http://127.0.0.1/secret/path?api_key=sk-1234567890abcdef", {
			method: "GET",
			headers: { authorization: "Bearer top-secret-bearer" },
		});

		await traceHttpRequest(
			{
				service: "privacy-host",
				resolveRoute: () => "/v1/search?api_key=sk-1234567890abcdef#frag",
				onRequestComplete: event => events.push(event),
			},
			req,
			() => {
				recordRequestContext({
					userId: "sk-live-secret-token-value",
					sessionId: "sess-safe-42",
				});
				return new Response("sensitive-response-body", { status: 200 });
			},
		);

		expect(sanitizeRouteTemplate("/a/b?secret=1#hash")).toBe("/a/b");
		expect(events).toHaveLength(1);
		expect(events[0].http_route).toBe("/v1/search");
		expect(events[0].user_id).toBeUndefined();
		expect(events[0].session_id).toBe("sess-safe-42");
		const serialized = JSON.stringify(events[0]);
		expect(serialized).not.toContain("sk-1234567890abcdef");
		expect(serialized).not.toContain("top-secret-bearer");
		expect(serialized).not.toContain("sensitive-response-body");
	});

	it("preserves exact thrown errors without leaking error messages or stacks into wide events", async () => {
		const events: WideRequestCompleteEvent[] = [];
		class UpstreamFailure extends Error {
			constructor(message: string) {
				super(message);
				this.name = "UpstreamFailure";
			}
		}
		const boom = new UpstreamFailure("secret-db-password-in-error-message");
		const req = new Request("http://127.0.0.1/v1/fail", { method: "POST" });

		let caught: unknown;
		try {
			await traceHttpRequest(
				{
					service: "error-host",
					resolveRoute: () => "/v1/fail",
					onRequestComplete: event => events.push(event),
				},
				req,
				async () => {
					throw boom;
				},
			);
		} catch (error) {
			caught = error;
		}

		expect(caught).toBe(boom);
		expect(events).toHaveLength(1);
		expect(events[0].http_status).toBe(500);
		expect(events[0].app_outcome).toBe("error");
		expect(events[0].error_type).toBe("UpstreamFailure");
		expect(JSON.stringify(events[0])).not.toContain("secret-db-password-in-error-message");
	});

	it("emits exactly one wide event when a streaming SSE response finishes, cancels, or errors", async () => {
		const encoder = new TextEncoder();

		// 1. Streaming EOF
		const eofEvents: WideRequestCompleteEvent[] = [];
		const eofRes = await traceHttpRequest(
			{
				service: "stream-host",
				resolveRoute: () => "/v1/stream",
				onRequestComplete: event => eofEvents.push(event),
			},
			new Request("http://127.0.0.1/v1/stream"),
			() =>
				new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(encoder.encode("data: one\n\n"));
							controller.enqueue(encoder.encode("data: two\n\n"));
							controller.close();
						},
					}),
					{ status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } },
				),
		);
		expect(eofEvents).toHaveLength(0);
		expect(await eofRes.text()).toBe("data: one\n\ndata: two\n\n");
		expect(eofEvents).toHaveLength(1);
		expect(eofEvents[0].streaming).toBe(true);
		expect(eofEvents[0].app_outcome).toBe("ok");

		// 2. Streaming client cancellation
		const cancelEvents: WideRequestCompleteEvent[] = [];
		let upstreamCancelled = false;
		const cancelRes = await traceHttpRequest(
			{
				service: "stream-host",
				resolveRoute: () => "/v1/stream",
				onRequestComplete: event => cancelEvents.push(event),
			},
			new Request("http://127.0.0.1/v1/stream"),
			() =>
				new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(encoder.encode("data: chunk1\n\n"));
						},
						cancel() {
							upstreamCancelled = true;
						},
					}),
					{ status: 200, headers: { "content-type": "text/event-stream" } },
				),
		);
		const cancelReader = cancelRes.body!.getReader();
		const first = await cancelReader.read();
		expect(first.done).toBe(false);
		expect(cancelEvents).toHaveLength(0);
		await cancelReader.cancel("client-stop");
		expect(upstreamCancelled).toBe(true);
		expect(cancelEvents).toHaveLength(1);
		expect(cancelEvents[0].streaming).toBe(true);
		expect(cancelEvents[0].http_status).toBe(499);
		expect(cancelEvents[0].app_outcome).toBe("cancelled");

		// 3. Streaming upstream error
		const errEvents: WideRequestCompleteEvent[] = [];
		const streamErr = new TypeError("secret-stream-failure-text");
		const errRes = await traceHttpRequest(
			{
				service: "stream-host",
				resolveRoute: () => "/v1/stream",
				onRequestComplete: event => errEvents.push(event),
			},
			new Request("http://127.0.0.1/v1/stream"),
			() =>
				new Response(
					new ReadableStream<Uint8Array>({
						pull(controller) {
							controller.error(streamErr);
						},
					}),
					{ status: 200, headers: { "content-type": "text/event-stream" } },
				),
		);
		await expect(errRes.text()).rejects.toThrow("secret-stream-failure-text");
		expect(errEvents).toHaveLength(1);
		expect(errEvents[0].streaming).toBe(true);
		expect(errEvents[0].app_outcome).toBe("error");
		expect(errEvents[0].error_type).toBe("TypeError");
		expect(JSON.stringify(errEvents[0])).not.toContain("secret-stream-failure-text");
	});

	it("isolates failing span exporters, throwing tracers, and throwing sinks from business operations", async () => {
		const throwingExporter: SpanExporter = {
			export(_spans: ReadableSpan[], _cb) {
				throw new Error("exporter down");
			},
			async shutdown() {},
		};
		const failingProvider = new BasicTracerProvider({
			spanProcessors: [new SimpleSpanProcessor(throwingExporter)],
		});
		const throwingTracer: Tracer = {
			startSpan() {
				throw new Error("tracer broken");
			},
			startActiveSpan() {
				throw new Error("tracer broken");
			},
		};

		try {
			const resFromFailingExporter = await traceHttpRequest(
				{
					service: "resilient-host",
					tracer: failingProvider.getTracer("failing-exporter"),
					resolveRoute: () => "/v1/ok",
					onRequestComplete: () => {
						throw new Error("sink broken");
					},
				},
				new Request("http://127.0.0.1/v1/ok"),
				() => Response.json({ ok: true }),
			);
			expect(resFromFailingExporter.status).toBe(200);
			expect(await resFromFailingExporter.json()).toEqual({ ok: true });

			const resFromThrowingTracer = await traceHttpRequest(
				{
					service: "resilient-host",
					tracer: throwingTracer,
					resolveRoute: () => "/v1/ok",
				},
				new Request("http://127.0.0.1/v1/ok"),
				() => Response.json({ stillOk: true }),
			);
			expect(resFromThrowingTracer.status).toBe(200);
			expect(await resFromThrowingTracer.json()).toEqual({ stillOk: true });
		} finally {
			await failingProvider.shutdown();
		}
	});

	it("writes one structured request.complete JSON record to the shared logger", async () => {
		const logDir = await fs.mkdtemp(path.join(os.tmpdir(), "veyyon-wide-event-log-"));
		logger.setTransports({ file: logDir, console: false });
		try {
			const traceId = "abcdef0123456789abcdef0123456789";
			const parentSpanId = "1234567890abcdef";
			const res = await traceHttpRequest(
				{
					service: "logged-host",
					serviceVersion: "2.0.0",
					resolveRoute: () => "/v1/healthz",
				},
				new Request("http://127.0.0.1/v1/healthz", {
					headers: { traceparent: `00-${traceId}-${parentSpanId}-01` },
				}),
				() => Response.json({ ok: true }),
			);
			expect(res.status).toBe(200);
			const files = await fs.readdir(logDir);
			expect(files.length).toBeGreaterThan(0);
			const content = await fs.readFile(path.join(logDir, files[0]), "utf8");
			const lines = content
				.trim()
				.split("\n")
				.map(line => JSON.parse(line) as Record<string, unknown>);
			const wideEvents = lines.filter(line => line.message === "request.complete");
			expect(wideEvents).toHaveLength(1);
			expect(wideEvents[0].trace_id).toBe(traceId);
			expect(wideEvents[0].parent_span_id).toBe(parentSpanId);
			expect(wideEvents[0].http_route).toBe("/v1/healthz");
			expect(wideEvents[0].http_status).toBe(200);
			expect(wideEvents[0].app_outcome).toBe("ok");
		} finally {
			logger.setTransports({ file: true, console: false });
			await fs.rm(logDir, { recursive: true, force: true });
		}
	});
});

describe("traceAsyncOperation and traceHostAction", () => {
	it("preserves this binding, return value, thrown errors, and child span linkage", async () => {
		class Service {
			readonly #prefix: string;
			constructor(prefix: string) {
				this.#prefix = prefix;
			}

			compute = traceAsyncOperation(
				"service.compute",
				{ kind: "internal", attributes: (value: number) => ({ "app.input": value }) },
				async function (this: Service, value: number): Promise<string> {
					const active = getActiveTraceContext();
					return `${this.#prefix}:${value}:${active?.traceId ?? "none"}`;
				},
			);

			fail = traceAsyncOperation(
				"service.fail",
				{ kind: "internal" },
				async function (this: Service, err: Error): Promise<never> {
					throw err;
				},
			);
		}

		const svc = new Service("ok");
		const events: WideRequestCompleteEvent[] = [];
		const incomingTraceId = "fedcba9876543210fedcba9876543210";
		const incomingParentId = "0123456789abcdef";

		const result = await traceHostAction(
			{
				service: "action-host",
				action: "Compute",
				requestId: "req-7",
				traceparent: `00-${incomingTraceId}-${incomingParentId}-01`,
				onRequestComplete: event => events.push(event),
			},
			async () => {
				const answer = await svc.compute(42);
				expect(answer).toBe(`ok:42:${incomingTraceId}`);
				return { status: 200 };
			},
		);

		expect(result.status).toBe(200);
		expect(events).toHaveLength(1);
		expect(events[0].trace_id).toBe(incomingTraceId);
		expect(events[0].parent_span_id).toBe(incomingParentId);
		expect(events[0].action).toBe("Compute");
		expect(events[0].request_id).toBe("req-7");

		const spans = exporter.getFinishedSpans();
		const actionSpan = spans.find(s => s.name === "ACTION /action/Compute");
		const childSpan = spans.find(s => s.name === "service.compute");
		expect(actionSpan).toBeDefined();
		expect(childSpan).toBeDefined();
		expect(childSpan?.spanContext().traceId).toBe(incomingTraceId);
		expect(childSpan?.parentSpanContext?.spanId).toBe(actionSpan?.spanContext().spanId);

		const exactError = new RangeError("exact-error-ref");
		let thrown: unknown;
		try {
			await svc.fail(exactError);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBe(exactError);
	});
});
