/**
 * What a message from an MCP server is, and the shared classification and redacted diagnostic
 * helpers every transport uses.
 *
 * WHY THIS EXISTS. The stdio, Streamable HTTP and legacy SSE transports each classified a
 * server's messages with their own copy of the same branches, and the copies drifted: one read a
 * batch and another did not, one logged a frame it could not read and two dropped or renamed it,
 * and only two of the three reported an error the server could not attribute to a request.
 *
 * JSON-RPC 2.0 requires `"id": null` on an error found before the request's id could be read: a
 * parse error, an invalid envelope. A dispatcher that tests `message.id != null` matches such a
 * reply to neither a response nor a server request, and it has no `method`, so it was dropped
 * without a word. The caller's promise then sat until its timeout and reported that the server had
 * not answered, when the server had answered and named the problem. Veyyon's own memory server
 * emits exactly this shape (`err(null, -32700, "Parse error")` in `@veyyon/mnemopi`). A connection
 * that cannot parse what we send is broken for every request on it, not one, so an unattributable
 * error fails ALL of them with the server's own code and message.
 *
 * By contrast, a method-bearing frame carrying `"id": null` violates JSON-RPC 2.0 / MCP (requests
 * require a string or number `id`; notifications omit `id`) and is rejected with a redacted warning.
 * Neither unreadable frames nor unattributable peer error text are written to persistent logs.
 */
import { logger } from "@veyyon/utils";
import { isRecord } from "@veyyon/utils/type-guards";
import type { JsonRpcError, JsonRpcMessage, JsonRpcRequest, JsonRpcResponse } from "./types";

/** Static classification logged when a transport ignores an unreadable or invalid server frame. */
export type IgnoredMessageFailureType = "syntax" | "type" | "envelope" | "handler";

/** One in-flight request, as each transport's pending map holds it. */
export interface RejectablePendingRequest {
	reject(error: Error): void;
}

/** A response that names the request it answers. */
export type AttributedResponse = JsonRpcResponse & { id: string | number };

/** What a transport does with each kind of message its server sends. */
export interface IncomingMessageRoutes {
	/** The server as a log line identifies it: its URL or its command. */
	server(): string;
	/** A response to a request this client sent. */
	response(response: AttributedResponse): void;
	/** A request the server sends this client, which the transport answers. */
	serverRequest(request: JsonRpcRequest): void;
	/** A message with a method and no id to answer to. */
	notification(method: string, params: unknown): void;
	/** An error that names no request; see {@link isUnattributableError}. */
	unattributableError(error: JsonRpcError): void;
}

/**
 * The message is a valid JSON-RPC 2.0 error response that names no request (`"id": null`).
 *
 * Requires `jsonrpc: "2.0"`, no `method`, no `result`, and a well-formed `error` object rather than
 * accepting any null-id frame: a null id with a `result` or `method` is malformed, not an error
 * report.
 */
export function isUnattributableError(
	message: JsonRpcMessage,
): message is JsonRpcResponse & { id: null; error: JsonRpcError } {
	if (
		!("id" in message) ||
		message.id !== null ||
		"method" in message ||
		"result" in message ||
		!("error" in message) ||
		!isRecord(message.error)
	) {
		return false;
	}
	return (
		message.jsonrpc === "2.0" &&
		typeof message.error.code === "number" &&
		Number.isSafeInteger(message.error.code) &&
		typeof message.error.message === "string"
	);
}

/** The operator-facing text for a JSON-RPC error, in the one format every transport uses. */
export function describeJsonRpcError(error: { code: number; message: string }): string {
	return `MCP error ${error.code}: ${error.message}`;
}

/**
 * Fail every in-flight request with the server's error, and empty the map.
 *
 * @returns how many requests were failed, so a caller can log something truthful. Zero is a real
 *   outcome, not a no-op to hide: a server that reports a parse error while nothing is in flight
 *   still told us the connection is broken.
 */
export function rejectAllPending<TRequest extends RejectablePendingRequest>(
	pending: Map<string | number, TRequest>,
	error: { code: number; message: string },
	onEach?: (request: TRequest) => void,
): number {
	const failed = Array.from(pending.values());
	pending.clear();
	for (const request of failed) {
		onEach?.(request);
		request.reject(new Error(describeJsonRpcError(error)));
	}
	return failed.length;
}

/**
 * Log an unattributable error without peer-controlled text and return the error a transport passes
 * to callers or `onError`.
 *
 * @param failedRequests how many in-flight requests the error failed, from {@link rejectAllPending}.
 */
export function reportUnattributableError(server: string, error: JsonRpcError, failedRequests: number): Error {
	// An unattributable parse/invalid-envelope error can echo private request bytes in the peer's
	// message. Persist only a validated numeric code and the failed-request count, never peer text.
	logger.warn("MCP server reported an error it could not attribute to a request", {
		server,
		code: typeof error.code === "number" && Number.isSafeInteger(error.code) ? error.code : null,
		failedRequests,
	});
	return new Error(describeJsonRpcError(error));
}

/**
 * Hand each message of one frame from a server to the route for its kind.
 *
 * A flat batch routes each member in order; nested arrays and non-objects are ignored as `"type"`.
 * A valid method-bearing frame is a server request when it carries a string or number `id` and a
 * notification only when `id` is omitted; a method-bearing frame with `"id": null` or malformed
 * envelope fields is rejected through {@link reportIgnoredMessage}.
 */
export function routeIncomingMessage(frame: unknown, routes: IncomingMessageRoutes): void {
	const members = Array.isArray(frame) ? frame : [frame];
	for (const member of members) {
		if (Array.isArray(member) || !isRecord(member)) {
			reportIgnoredMessage(routes.server(), "type");
			continue;
		}
		const message = member as unknown as JsonRpcMessage;
		if ("method" in member) {
			const params = member.params;
			if (
				member.jsonrpc !== "2.0" ||
				typeof member.method !== "string" ||
				(params !== undefined && !isRecord(params)) ||
				("id" in member && typeof member.id !== "string" && typeof member.id !== "number") ||
				"result" in member ||
				"error" in member
			) {
				reportIgnoredMessage(routes.server(), "envelope");
				continue;
			}
			if ("id" in member) routes.serverRequest(message as JsonRpcRequest);
			else routes.notification(member.method, member.params);
			continue;
		}
		if (isUnattributableError(message)) {
			routes.unattributableError(message.error);
			continue;
		}
		if (typeof member.id === "string" || typeof member.id === "number") {
			routes.response(message as AttributedResponse);
			continue;
		}
		reportIgnoredMessage(routes.server(), "envelope");
	}
}

/**
 * Log a message from a server that no route acted on, without writing raw frame bytes to logs.
 *
 * A dropped message may have been the response a request is waiting for, so the report names the
 * server, records a static failure classification, and connects it to the hang the operator sees.
 */
export function reportIgnoredMessage(server: string, failureType: IgnoredMessageFailureType): void {
	logger.warn("Ignored an unreadable message from an MCP server", {
		server,
		failureType,
		fix: "If a tool call from this server hangs, this is likely why. Check the server's own logs.",
	});
}

/** Keep the first diagnostic of each kind per wire frame, even for large flat batches. */
export class FrameDiagnostics {
	#ignored = false;
	#reported = false;
	deliveryReported = false;

	constructor(readonly server: string) {}

	ignore(failureType: IgnoredMessageFailureType): void {
		if (this.#ignored) return;
		this.#ignored = true;
		reportIgnoredMessage(this.server, failureType);
	}

	unattributable(error: JsonRpcError, failedRequests: number): Error | undefined {
		if (this.#reported) return;
		this.#reported = true;
		return reportUnattributableError(this.server, error, failedRequests);
	}
}
