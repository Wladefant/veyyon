import { isAbortError, logger, readSseEvents, Snowflake } from "@veyyon/utils";
import { isRecord } from "@veyyon/utils/type-guards";
import { FrameDiagnostics, isUnattributableError, rejectAllPending } from "../incoming-message";
import { JSON_RPC_POST_HEADERS, redactUrlForLog } from "../json-rpc";
import { createMCPTimeout, getNeverAbortSignal, type MCPTimeoutOperation, resolveMCPTimeoutMs } from "../timeout";
import type {
	JsonRpcError,
	JsonRpcMessage,
	JsonRpcNotification,
	JsonRpcRequest,
	MCPRequestOptions,
	MCPSseServerConfig,
	MCPTransport,
	ServerRequestResponse,
} from "../types";
import { answerServerRequest } from "../types";
import { deliverServerResponse, type JsonRpcPostTarget, MAX_HTTP_SSE_BATCH_MEMBERS, postJsonRpc } from "./http";
import { mcpHttpFailure } from "./http-failure";
import {
	describeMCPTarget,
	mcpEmptyResponseBodyMessage,
	mcpNotConnectedMessage,
	mcpStreamClosedMessage,
	mcpTimeoutMessage,
} from "./transport-failure";

interface PendingLegacySseRequest {
	resolve: (value: unknown) => void;
	reject: (reason?: unknown) => void;
	operation: MCPTimeoutOperation;
	abortHandler?: () => void;
}

type LegacySseResponseEnvelope = { jsonrpc: "2.0"; result: unknown } | { jsonrpc: "2.0"; error: JsonRpcError };

function isValidLegacySseResponseEnvelope(envelope: Record<string, unknown>): envelope is LegacySseResponseEnvelope {
	if (envelope.jsonrpc !== "2.0") return false;
	const hasResult = Object.hasOwn(envelope, "result");
	const hasError = Object.hasOwn(envelope, "error");
	if (hasResult === hasError) return false;
	if (!hasError) return true;
	return (
		isRecord(envelope.error) &&
		typeof envelope.error.code === "number" &&
		Number.isSafeInteger(envelope.error.code) &&
		typeof envelope.error.message === "string"
	);
}

/** Legacy MCP HTTP+SSE transport from protocol revision 2024-11-05. */
export class LegacySseTransport implements MCPTransport {
	#connected = false;
	#endpointUrl: string | null = null;
	#sseConnection: AbortController | null = null;
	#pending = new Map<string | number, PendingLegacySseRequest>();
	#requestController = new AbortController();
	#config: MCPSseServerConfig;

	onClose?: () => void;
	onError?: (error: Error) => void;
	onNotification?: (method: string, params: unknown) => void;
	onRequest?: (method: string, params: unknown) => Promise<unknown>;
	/** Called on 401/403 to attempt token refresh. Returns updated headers or null. */
	onAuthError?: () => Promise<Record<string, string> | null>;

	readonly #postTarget: JsonRpcPostTarget = {
		serverUrl: () => redactUrlForLog(this.#config.url),
		headers: () => ({ ...JSON_RPC_POST_HEADERS, ...this.#config.headers }),
		authRefresh: () => this.onAuthError,
		adoptHeaders: headers => {
			// Replaced rather than merged into, so the caller's config object is never written.
			this.#config = { ...this.#config, headers };
		},
	};

	constructor(config: MCPSseServerConfig) {
		this.#config = config;
	}

	get connected(): boolean {
		return this.#connected;
	}

	get url(): string {
		return this.#config.url;
	}

	async connect(): Promise<void> {
		if (this.#connected) return;
		if (this.#sseConnection) return;
		if (this.#requestController.signal.aborted) this.#requestController = new AbortController();

		const connection = new AbortController();
		const timeout = resolveMCPTimeoutMs(this.#config.timeout);
		const operation = createMCPTimeout(timeout, connection.signal);
		const endpointReady = Promise.withResolvers<void>();
		this.#sseConnection = connection;

		try {
			const response = await fetch(this.#config.url, {
				method: "GET",
				headers: {
					Accept: "text/event-stream",
					...this.#config.headers,
				},
				signal: operation.signal,
			});

			if (!response.ok) throw await mcpHttpFailure(redactUrlForLog(this.#config.url), response);
			if (!response.body) {
				throw new Error(mcpEmptyResponseBodyMessage({ url: redactUrlForLog(this.#config.url) }));
			}

			void this.#readSSEStream(response.body, operation, endpointReady).finally(() => {
				const wasConnected = this.#connected;
				if (this.#sseConnection === connection) {
					this.#sseConnection = null;
					this.#connected = false;
					this.#endpointUrl = null;
				}
				if (wasConnected) this.onClose?.();
			});
			await endpointReady.promise;
		} catch (error) {
			operation.clear();
			if (this.#sseConnection === connection) this.#sseConnection = null;
			connection.abort();
			if (operation.isTimeoutAbort(error)) {
				throw new Error(
					mcpTimeoutMessage(
						{ url: redactUrlForLog(this.#config.url) },
						"the legacy SSE handshake (its `endpoint` event)",
						timeout,
					),
				);
			}
			throw error;
		}
	}

	async #readSSEStream(
		body: ReadableStream<Uint8Array>,
		operation: MCPTimeoutOperation,
		endpointReady: PromiseWithResolvers<void>,
	): Promise<void> {
		const signal = operation.signal ?? getNeverAbortSignal();
		let endpointReceived = false;
		try {
			for await (const event of readSseEvents(body, signal)) {
				if (event.event === "endpoint") {
					if (!this.#endpointUrl) {
						const endpointUrl = new URL(event.data, this.#config.url);
						const configuredUrl = new URL(this.#config.url);
						if (endpointUrl.origin !== configuredUrl.origin) {
							// The remedy must not be "trust the new origin". This branch is
							// the defence against a server redirecting our Authorization
							// header to somewhere else, so a message that said "point the
							// url at ${endpointUrl.origin}" would talk the operator into
							// performing the attack by hand.
							throw new Error(
								`${describeMCPTarget({ url: redactUrlForLog(this.#config.url) })} advertised its message endpoint on a different origin: expected ${configuredUrl.origin}, received ${endpointUrl.origin}. Refusing it, because POSTing there would send this server's credentials to an origin you did not configure. Fix: do not point the config at ${endpointUrl.origin} to make this go away. Check this server's \`url\` in your MCP config, and if its operator has genuinely moved the server, verify the new origin with them before changing it.`,
							);
						}
						this.#endpointUrl = endpointUrl.href;
						this.#connected = true;
						endpointReceived = true;
						operation.clear();
						endpointReady.resolve();
					}
					continue;
				}
				if (event.data === "" || event.data === "[DONE]") continue;

				let payload: unknown;
				try {
					payload = JSON.parse(event.data) as unknown;
				} catch (error) {
					if (error instanceof SyntaxError) {
						throw new Error(
							`${describeMCPTarget({ url: redactUrlForLog(this.#config.url) })} sent a legacy SSE message that is not JSON. Fix: this is a bug in the server; check its own logs. If the server is behind a proxy, the proxy may be rewriting the event stream.`,
						);
					}
					throw error;
				}

				if (Array.isArray(payload) && payload.length > MAX_HTTP_SSE_BATCH_MEMBERS) {
					throw new Error("MCP legacy SSE batch exceeds the 256-member limit");
				}
				this.#dispatchMessage(payload);
			}
			if (!endpointReceived) {
				endpointReady.reject(
					new Error(
						`${describeMCPTarget({ url: redactUrlForLog(this.#config.url) })} opened an SSE stream but never sent the \`endpoint\` event the legacy HTTP+SSE protocol requires, so there is no address to POST requests to. Fix: this server is probably not a legacy SSE server. Change its \`type\` to \`"http"\` in your MCP config, or run \`/mcp test <name>\` to see what it does answer.`,
					),
				);
			}
		} catch (error) {
			if (!endpointReceived) {
				endpointReady.reject(error);
			} else if (error instanceof Error && !isAbortError(error)) {
				logger.debug("Legacy SSE stream error", { url: redactUrlForLog(this.#config.url) });
				this.onError?.(error);
				this.#rejectPending(error);
			}
		} finally {
			operation.clear();
			if (endpointReceived) {
				this.#rejectPending(
					new Error(mcpStreamClosedMessage({ url: redactUrlForLog(this.#config.url) }, "its SSE stream ended")),
				);
			}
		}
	}

	#dispatchMessage(payload: unknown): void {
		const diagnostics = new FrameDiagnostics(redactUrlForLog(this.#config.url));
		const members = Array.isArray(payload) ? payload : [payload];
		for (const member of members) {
			this.#dispatchMessageMember(member, diagnostics);
		}
	}

	#dispatchMessageMember(payload: unknown, diagnostics: FrameDiagnostics): void {
		if (Array.isArray(payload) || payload === null || typeof payload !== "object") {
			diagnostics.ignore("type");
			return;
		}
		const message = payload as JsonRpcMessage;
		if ("method" in message) {
			const params = message.params;
			if (
				message.jsonrpc !== "2.0" ||
				typeof message.method !== "string" ||
				(params !== undefined && (params === null || typeof params !== "object" || Array.isArray(params))) ||
				("id" in message && typeof message.id !== "string" && typeof message.id !== "number") ||
				"result" in message ||
				"error" in message
			) {
				diagnostics.ignore("envelope");
				return;
			}
		}
		// An error the server could not attribute to a request (`"id": null`), which the spec
		// requires for a parse error. `this.#pending.get(null)` misses, so it used to fall past
		// every branch below and be dropped, and each caller waited out its timeout and reported
		// that the server had not answered. The connection cannot parse what we send, so every
		// request on it is dead.
		if (isUnattributableError(message)) {
			const error = message.error;
			const failed = rejectAllPending(this.#pending, error, request => {
				request.operation.clear();
				if (request.abortHandler) request.operation.signal?.removeEventListener("abort", request.abortHandler);
			});
			const reported = diagnostics.unattributable(error, failed);
			if (reported) this.onError?.(reported);
			return;
		}
		const envelope = payload as Record<string, unknown>;
		if (
			!("method" in envelope) &&
			"id" in envelope &&
			(typeof envelope.id === "string" || typeof envelope.id === "number")
		) {
			const responseId = envelope.id;
			const pending = this.#pending.get(responseId);
			if (pending) {
				this.#pending.delete(responseId);
				pending.operation.clear();
				if (pending.abortHandler) pending.operation.signal?.removeEventListener("abort", pending.abortHandler);
				if (!isValidLegacySseResponseEnvelope(envelope)) {
					pending.reject(new Error("MCP legacy SSE server returned an invalid JSON-RPC response envelope"));
					return;
				}
				if ("error" in envelope) {
					const error = envelope.error;
					pending.reject(new Error(`MCP error ${error.code}: ${error.message}`));
				} else {
					pending.resolve(envelope.result);
				}
				return;
			}
			if (!isValidLegacySseResponseEnvelope(envelope)) {
				diagnostics.ignore("envelope");
			}
			return;
		}
		if ("method" in message && "id" in message && message.id != null) {
			void answerServerRequest(this.onRequest, message as JsonRpcRequest).then(body =>
				this.#sendServerResponse(body, diagnostics),
			);
			return;
		}
		if ("method" in message && !("id" in message)) {
			this.onNotification?.(message.method, message.params);
			return;
		}
		diagnostics.ignore("envelope");
	}

	async request<T = unknown>(
		method: string,
		params?: Record<string, unknown>,
		options?: MCPRequestOptions,
	): Promise<T> {
		if (!this.#connected || !this.#endpointUrl) {
			throw new Error(mcpNotConnectedMessage({ url: redactUrlForLog(this.#config.url) }, `request "${method}"`));
		}

		const id = Snowflake.next();
		const body: JsonRpcRequest = { jsonrpc: "2.0", id, method, params: params ?? {} };
		const timeout = options?.timeoutMs ?? resolveMCPTimeoutMs(this.#config.timeout);
		const signal = options?.signal
			? AbortSignal.any([options.signal, this.#requestController.signal])
			: this.#requestController.signal;
		const operation = createMCPTimeout(timeout, signal);
		const deferred = Promise.withResolvers<unknown>();
		// Observe the response promise synchronously so a stream-close rejection
		// from `#rejectPending` that lands while `request()` is still awaiting the
		// POST round-trip is never flagged as an unhandled rejection. The real
		// `await deferred.promise` below still receives and propagates the error.
		void deferred.promise.catch(() => undefined);
		const pending: PendingLegacySseRequest = {
			resolve: deferred.resolve,
			reject: deferred.reject,
			operation,
		};
		if (operation.signal) {
			pending.abortHandler = () => {
				this.#pending.delete(id);
				operation.clear();
				deferred.reject(
					operation.signal?.reason instanceof Error
						? operation.signal.reason
						: new DOMException("MCP request was aborted", "AbortError"),
				);
			};
			operation.signal.addEventListener("abort", pending.abortHandler, { once: true });
		}
		this.#pending.set(id, pending);

		try {
			const response = await this.#postJson(body, operation.signal);
			await response.body?.cancel();
			return (await deferred.promise) as T;
		} catch (error) {
			this.#pending.delete(id);
			this.#release(pending);
			if (operation.isTimeoutAbort(error)) {
				throw new Error(
					mcpTimeoutMessage({ url: redactUrlForLog(this.#config.url) }, `request "${method}"`, timeout),
				);
			}
			throw error;
		}
	}

	async notify(method: string, params?: Record<string, unknown>): Promise<void> {
		if (!this.#connected || !this.#endpointUrl) {
			throw new Error(
				mcpNotConnectedMessage({ url: redactUrlForLog(this.#config.url) }, `notification "${method}"`),
			);
		}

		const timeout = resolveMCPTimeoutMs(this.#config.timeout);
		const operation = createMCPTimeout(timeout, this.#requestController.signal);
		try {
			const notification: JsonRpcNotification = { jsonrpc: "2.0", method, params: params ?? {} };
			const response = await this.#postJson(notification, operation.signal);
			operation.clear();
			await response.body?.cancel();
		} catch (error) {
			operation.clear();
			if (operation.isTimeoutAbort(error)) {
				throw new Error(
					mcpTimeoutMessage({ url: redactUrlForLog(this.#config.url) }, `notification "${method}"`, timeout),
				);
			}
			throw error;
		}
	}

	/** POST one JSON-RPC message to the endpoint the server announced; see {@link postJsonRpc}. */
	async #postJson(body: JsonRpcMessage, signal?: AbortSignal): Promise<Response> {
		const endpointUrl = this.#endpointUrl;
		if (!endpointUrl) throw new Error(mcpNotConnectedMessage({ url: redactUrlForLog(this.#config.url) }, "POST"));
		return postJsonRpc(this.#postTarget, endpointUrl, body, signal);
	}

	/**
	 * POST a JSON-RPC response back to the server.
	 *
	 * Same contract, and same fix, as the streamable-HTTP transport: a dropped
	 * reply leaves the server waiting on an answer we computed and discarded, so
	 * the undelivered reply is reported rather than swallowed (Law 10).
	 */
	async #sendServerResponse(body: ServerRequestResponse, diagnostics: FrameDiagnostics): Promise<void> {
		const endpointUrl = this.#endpointUrl;
		if (!this.#connected || !endpointUrl) return;
		await deliverServerResponse(
			this.#postTarget,
			endpointUrl,
			body,
			resolveMCPTimeoutMs(this.#config.timeout),
			diagnostics,
		);
	}

	#release(pending: PendingLegacySseRequest): void {
		pending.operation.clear();
		if (pending.abortHandler) pending.operation.signal?.removeEventListener("abort", pending.abortHandler);
	}

	#rejectPending(error: Error): void {
		this.#requestController.abort(error);
		for (const [id, pending] of this.#pending) {
			this.#pending.delete(id);
			this.#release(pending);
			pending.reject(error);
		}
	}

	async close(): Promise<void> {
		if (!this.#connected && !this.#sseConnection) return;
		const wasConnected = this.#connected;
		this.#connected = false;
		this.#endpointUrl = null;
		if (this.#sseConnection) {
			this.#sseConnection.abort();
			this.#sseConnection = null;
		}
		this.#rejectPending(
			new Error(
				`${describeMCPTarget({ url: redactUrlForLog(this.#config.url) })} was disconnected by this client while requests were still in flight, so they failed. Fix: if you did not expect this, run \`/mcp reconnect <name>\` and retry; \`/mcp list\` gives the name.`,
			),
		);
		if (wasConnected) this.onClose?.();
		this.onClose = undefined;
	}
}

/** Create and connect a legacy HTTP+SSE transport. */
export async function createSseTransport(config: MCPSseServerConfig): Promise<LegacySseTransport> {
	const transport = new LegacySseTransport(config);
	await transport.connect();
	return transport;
}
