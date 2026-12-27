/**
 * WHY THIS SUITE EXISTS.
 *
 * Drives the real `GuiHostServer` (desktop JSON-over-socket host) and
 * `startMCPWebhookHost` (HTTP loopback webhook host) against an
 * `InMemorySpanExporter` to prove W3C `traceparent` linkage, safe route
 * normalization (never leaking secret webhook paths), and once-only
 * `request.complete` wide events at coding-agent host boundaries.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as net from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { FrameDecoder, writeFrame } from "@veyyon/coding-agent/gui-host/frames";
import { startGuiHostServer } from "@veyyon/coding-agent/gui-host/server";
import {
	createTcpAuthFrame,
	TCP_AUTH_PROTOCOL_VERSION,
	verifyTcpServerProof,
} from "@veyyon/coding-agent/gui-host/tcp-auth";
import { startMCPWebhookHost } from "@veyyon/coding-agent/mcp/events-webhook-host";
import type { WideRequestCompleteEvent } from "@veyyon/utils/request-telemetry";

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

describe("coding-agent host boundaries trace requests and emit wide events", () => {
	it("links GuiHostServer action frames to inbound W3C traceparent and emits one request.complete event", async () => {
		const events: WideRequestCompleteEvent[] = [];
		const server = await startGuiHostServer({
			endpoint: "tcp:127.0.0.1:0",
			telemetry: {
				environment: "test",
				onRequestComplete: event => events.push(event),
			},
		});

		const [, host, portStr] = server.endpoint.split(":");
		const socket = net.createConnection({ host, port: Number.parseInt(portStr, 10) });
		const challengeReady = Promise.withResolvers<string>();
		const ackReady = Promise.withResolvers<string>();
		const replyDone = Promise.withResolvers<unknown>();
		const decoder = new FrameDecoder(
			socket,
			frame => {
				if (frame && typeof frame === "object") {
					const record = frame as Record<string, unknown>;
					if (record.type === "tcp_auth_challenge" && typeof record.nonce === "string") {
						challengeReady.resolve(record.nonce);
						return;
					}
					if (record.type === "tcp_auth_ok" && typeof record.proof === "string") {
						ackReady.resolve(record.proof);
						return;
					}
					if ("RequestSucceeded" in record || "RequestFailed" in record) {
						replyDone.resolve(record);
					}
				}
			},
			() => {},
		);

		const connected = Promise.withResolvers<void>();
		socket.once("connect", () => connected.resolve());
		try {
			await connected.promise;
			const serverNonce = await challengeReady.promise;
			const { nonce: clientNonce, frame: authFrame } = createTcpAuthFrame(server.authToken!, serverNonce);
			writeFrame(socket, authFrame);
			const serverProof = await ackReady.promise;
			expect(authFrame.version).toBe(TCP_AUTH_PROTOCOL_VERSION);
			expect(verifyTcpServerProof(server.authToken!, serverNonce, clientNonce, serverProof)).toBe(true);
			const traceId = "77889900112233445566778899001122";
			const parentSpanId = "9988776655443322";
			writeFrame(socket, {
				id: 17,
				action: "NonExistentActionForTraceCheck",
				traceparent: `00-${traceId}-${parentSpanId}-01`,
				tracestate: "desktop=gpui",
			});

			const reply = (await replyDone.promise) as { RequestFailed?: { request: number; error: { code: string } } };
			expect(reply.RequestFailed?.request).toBe(17);
			expect(reply.RequestFailed?.error.code).toBe("UNIMPLEMENTED_ACTION");

			const deadline = Date.now() + 2_000;
			while (events.length < 1 && Date.now() < deadline) {
				await delay(10);
			}

			expect(events).toHaveLength(1);
			expect(events[0].service).toBe("veyyon-gui-host");
			expect(events[0].trace_id).toBe(traceId);
			expect(events[0].parent_span_id).toBe(parentSpanId);
			expect(events[0].http_route).toBe("/action/NonExistentActionForTraceCheck");
			expect(events[0].action).toBe("NonExistentActionForTraceCheck");
			expect(events[0].request_id).toBe("17");
			expect(events[0].http_status).toBe(404);
			expect(events[0].app_outcome).toBe("client_error");
			expect(events[0].error_type).toBe("UNIMPLEMENTED_ACTION");

			const actionSpan = exporter
				.getFinishedSpans()
				.find(s => s.name === "ACTION /action/NonExistentActionForTraceCheck");
			expect(actionSpan).toBeDefined();
			expect(actionSpan?.spanContext().traceId).toBe(traceId);
			expect(actionSpan?.parentSpanContext?.spanId).toBe(parentSpanId);
		} finally {
			decoder.detach();
			socket.destroy();
			await server.close();
		}
	});

	it("traces MCP webhook requests without leaking secret callback path tokens into spans or wide events", async () => {
		const events: WideRequestCompleteEvent[] = [];
		const host = startMCPWebhookHost(
			{
				handle: async () => new Response("accepted", { status: 202 }),
			} as unknown as Parameters<typeof startMCPWebhookHost>[0],
			0,
			{
				environment: "test",
				onRequestComplete: event => events.push(event),
			},
		);

		try {
			const traceId = "aa11bb22cc33dd44ee55ff6600112233";
			const parentSpanId = "1234abcd5678ef90";
			const res = await fetch(`http://127.0.0.1:${host.port}/secret-callback-token-xyz?sig=secret-sig`, {
				method: "POST",
				headers: {
					traceparent: `00-${traceId}-${parentSpanId}-01`,
				},
				body: JSON.stringify({ secretPayload: "do-not-log" }),
			});
			expect(res.status).toBe(202);
			expect(events).toHaveLength(1);
			expect(events[0].service).toBe("mcp-webhook-host");
			expect(events[0].trace_id).toBe(traceId);
			expect(events[0].parent_span_id).toBe(parentSpanId);
			expect(events[0].http_route).toBe("/webhook");
			expect(events[0].http_status).toBe(202);
			expect(events[0].app_outcome).toBe("ok");

			const dumped = JSON.stringify({
				events,
				spans: exporter.getFinishedSpans().map(s => ({ name: s.name, attrs: s.attributes })),
			});
			expect(dumped).not.toContain("secret-callback-token-xyz");
			expect(dumped).not.toContain("secret-sig");
			expect(dumped).not.toContain("do-not-log");
		} finally {
			await host.close();
		}
	});
});
