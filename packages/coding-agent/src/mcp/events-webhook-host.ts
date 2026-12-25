import { type HostTelemetryOptions, traceHttpRequest } from "@veyyon/utils/request-telemetry";
import { MCP_WEBHOOK_MAX_BODY_BYTES, type MCPWebhookReceiver } from "./events-webhook";

export interface MCPWebhookHost {
	readonly port: number;
	close(): Promise<void>;
}

/** Bind only loopback; the configured HTTPS relay must preserve the callback path and raw body. */
export function startMCPWebhookHost(
	receiver: MCPWebhookReceiver,
	port: number,
	telemetry?: HostTelemetryOptions,
): MCPWebhookHost {
	if (!Number.isInteger(port) || port < 0 || port > 65535) {
		throw new Error("MCP webhook listener port must be an integer from 0 to 65535");
	}
	const handleWebhookRequest = (request: Request): Promise<Response> =>
		traceHttpRequest(
			{
				service: telemetry?.service ?? "mcp-webhook-host",
				serviceVersion: telemetry?.serviceVersion,
				environment: telemetry?.environment,
				tracerName: telemetry?.tracerName,
				tracer: telemetry?.tracer,
				onRequestComplete: telemetry?.onRequestComplete,
				// Static route template so secret callback path tokens never leak into spans or wide events.
				resolveRoute: () => ({ route: "/webhook", routeKind: "mcp_webhook" }),
			},
			request,
			() => receiver.handle(request),
		);
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port,
		maxRequestBodySize: MCP_WEBHOOK_MAX_BODY_BYTES,
		idleTimeout: 10,
		fetch: handleWebhookRequest,
		error() {
			return new Response(null, { status: 503 });
		},
	});
	server.unref();
	const boundPort = server.port;
	if (typeof boundPort !== "number" || boundPort <= 0) {
		throw new Error("Bun server failed to bind port");
	}
	return {
		port: boundPort,
		async close() {
			await server.stop(true);
		},
	};
}
