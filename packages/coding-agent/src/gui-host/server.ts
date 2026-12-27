import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as path from "node:path";
import type { AuthStorage } from "@veyyon/ai";
import { errorMessage, getAgentDir, logger } from "@veyyon/utils";
import {
	type HostActionOutcome,
	type HostTelemetryOptions,
	recordRequestContext,
	traceHostAction,
} from "@veyyon/utils/request-telemetry";
import { discoverAuthStorage } from "../session/auth-broker-config";
import { currentImageDisplayProbe, setImageDisplayProbe } from "../session/image-visibility";
import { allActionHandlers } from "./actions";
import { activeCwd, refuseTerminalOwnedSession, writeSessionList } from "./actions/active-session";
import type { ActionContext, ReplyHelper } from "./actions/types";
import { FrameDecoder, MAX_FRAME_BYTES, writeFrame } from "./frames";
import { PresentationLedger } from "./presentation";
import { buildCapabilitiesSnapshot, mapActionToErrorScope } from "./session-bridge";
import { assertUnixPathFits, guiHostSocketPath } from "./socket-path";
import {
	authenticateIncomingTcpSocket,
	DEFAULT_TCP_AUTH_TIMEOUT_MS,
	generateTcpAuthToken,
	isValidTcpAuthToken,
} from "./tcp-auth";
import { type ClientSessionState, disposeClientState } from "./turns";
import {
	type BackendError,
	GUI_HOST_PROTOCOL_VERSION,
	getActionTag,
	type HostAction,
	type HostActionTag,
	type SnapshotSection,
	snapshotSectionTag,
} from "./wire";
import { republishWorkspace } from "./workspace-republish";

export class SocketInUseError extends Error {
	readonly code = "EADDRINUSE";
	constructor(socketPath: string) {
		super(`Unix socket ${socketPath} is already in use by another active server`);
		this.name = "SocketInUseError";
	}
}

export interface GuiHostServerOptions {
	endpoint?: string;
	cwd?: string;
	agentDir?: string;
	/**
	 * The credential store every action reads and writes. Default: the
	 * profile's store through `discoverAuthStorage`, which follows credential
	 * sharing to the machine-wide one. A test passes its own so a key it seeds
	 * never lands there.
	 */
	authStorage?: AuthStorage;
	/** Optional host request tracing and wide-event configuration. */
	telemetry?: HostTelemetryOptions;
	/**
	 * Optional 256-bit lowercase hex token authenticating TCP clients.
	 *
	 * Ignored for Unix domain sockets. When omitted for a TCP listener, a fresh
	 * per-start CSPRNG token is generated automatically.
	 */
	authToken?: string;
	/** Timeout in milliseconds for a TCP client to send its initial auth frame. */
	tcpAuthTimeoutMs?: number;
}

interface ParsedEndpoint {
	type: "unix" | "tcp";
	path?: string;
	host?: string;
	port?: number;
	formatted: string;
}

/**
 * Parse an endpoint string in `unix:<path>` or `tcp:<host>:<port>` format.
 *
 * When no scheme is provided, defaults to `tcp:127.0.0.1:0` on Windows
 * (`win32`) where libuv AF_UNIX listeners do not accept filesystem socket
 * paths, and to the profile Unix domain socket on Unix platforms.
 */
export function parseEndpoint(
	written: string,
	defaultAgentDir?: string,
	platform: string = process.platform,
): ParsedEndpoint {
	if (written.startsWith("unix:")) {
		const socketPath = written.slice(5);
		if (socketPath.trim().length === 0) {
			throw new Error("Unix endpoint path must not be empty");
		}
		const resolved = path.resolve(socketPath);
		assertUnixPathFits(resolved, platform);
		return {
			type: "unix",
			path: resolved,
			formatted: `unix:${resolved}`,
		};
	}

	if (written.startsWith("tcp:")) {
		const authority = written.slice(4);
		let rawHost: string;
		let portStr: string;
		if (authority.startsWith("[")) {
			const closingBracket = authority.indexOf("]");
			if (closingBracket === -1 || authority[closingBracket + 1] !== ":") {
				throw new Error(`TCP endpoint must specify a port (e.g. tcp:127.0.0.1:7654): '${written}'`);
			}
			rawHost = authority.slice(1, closingBracket);
			portStr = authority.slice(closingBracket + 2);
		} else {
			const colonIndex = authority.lastIndexOf(":");
			if (colonIndex === -1) {
				throw new Error(`TCP endpoint must specify a port (e.g. tcp:127.0.0.1:7654): '${written}'`);
			}
			rawHost = authority.slice(0, colonIndex);
			portStr = authority.slice(colonIndex + 1);
		}
		const host = rawHost || "127.0.0.1";
		const port = Number.parseInt(portStr, 10);
		if (Number.isNaN(port) || port < 0 || port > 65535) {
			throw new Error(`Invalid TCP port number: '${portStr}'`);
		}
		const formattedHost = host.includes(":") ? `[${host}]` : host;
		return {
			type: "tcp",
			host,
			port,
			formatted: `tcp:${formattedHost}:${port}`,
		};
	}

	if (platform === "win32") {
		return {
			type: "tcp",
			host: "127.0.0.1",
			port: 0,
			formatted: "tcp:127.0.0.1:0",
		};
	}

	// Default fallback to unix socket if no scheme was provided
	const resolvedAgentDir = defaultAgentDir ?? getAgentDir();
	const defaultSocketPath = guiHostSocketPath(resolvedAgentDir, { platform });
	return {
		type: "unix",
		path: defaultSocketPath,
		formatted: `unix:${defaultSocketPath}`,
	};
}

/**
 * GUI host engine server speaking the desktop JSON wire protocol.
 */
export class GuiHostServer {
	#parsedEndpoint: ParsedEndpoint;
	#server: net.Server | null = null;
	#clients = new Set<net.Socket>();
	#clientStates = new Map<net.Socket, ClientSessionState>();
	#cwd: string;
	#agentDir: string;
	#authStorage: Promise<AuthStorage> | null;
	#closeCall?: Promise<void>;
	#pendingDisposals = new Set<Promise<void>>();
	/**
	 * What answered the image-display probe before this server installed its
	 * own, so closing a server inside a process that also runs a terminal
	 * front end hands the answer back rather than leaving none.
	 */
	#priorImageProbe: (() => boolean) | undefined;
	#installedImageProbe = false;
	#telemetry?: HostTelemetryOptions;
	#authToken: string | null = null;
	#tcpAuthTimeoutMs: number;

	constructor(options: GuiHostServerOptions = {}) {
		this.#cwd = options.cwd ?? process.cwd();
		this.#agentDir = options.agentDir ?? getAgentDir();
		this.#authStorage = options.authStorage ? Promise.resolve(options.authStorage) : null;
		this.#parsedEndpoint = parseEndpoint(options.endpoint ?? "", this.#agentDir);
		this.#telemetry = options.telemetry;
		this.#tcpAuthTimeoutMs = options.tcpAuthTimeoutMs ?? DEFAULT_TCP_AUTH_TIMEOUT_MS;
		if (this.#parsedEndpoint.type === "tcp") {
			if (options.authToken !== undefined) {
				if (!isValidTcpAuthToken(options.authToken)) {
					throw new Error("GUI host TCP auth token must be a 64-character lowercase hexadecimal string");
				}
				this.#authToken = options.authToken;
			} else {
				this.#authToken = generateTcpAuthToken();
			}
		}
	}

	/** Per-start 256-bit hex authentication token for TCP listeners; `undefined` on Unix sockets. */
	get authToken(): string | undefined {
		return this.#authToken ?? undefined;
	}

	/**
	 * One store for the server's lifetime. A discovery that failed is not
	 * cached, so the next action retries it rather than inheriting the failure.
	 */
	#resolveAuthStorage(): Promise<AuthStorage> {
		if (!this.#authStorage) {
			this.#authStorage = discoverAuthStorage(this.#agentDir).catch(error => {
				this.#authStorage = null;
				throw error;
			});
		}
		return this.#authStorage;
	}

	get endpoint(): string {
		if (this.#parsedEndpoint.type === "tcp" && this.#server?.listening) {
			const addr = this.#server.address();
			if (addr && typeof addr === "object") {
				const host = this.#parsedEndpoint.host ?? "127.0.0.1";
				const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
				return `tcp:${formattedHost}:${addr.port}`;
			}
		}
		return this.#parsedEndpoint.formatted;
	}

	async start(): Promise<void> {
		if (this.#parsedEndpoint.type === "unix" && this.#parsedEndpoint.path) {
			await this.#prepareUnixSocket(this.#parsedEndpoint.path);
		}

		const { promise, resolve, reject } = Promise.withResolvers<void>();

		this.#server = net.createServer(socket => {
			this.#handleConnection(socket);
		});

		this.#server.on("error", error => {
			if (!this.#server?.listening) {
				reject(error);
			} else {
				logger.error("GUI host server error", { error: error.message });
			}
		});

		if (this.#parsedEndpoint.type === "unix" && this.#parsedEndpoint.path) {
			this.#server.listen(this.#parsedEndpoint.path, () => {
				resolve();
			});
		} else if (this.#parsedEndpoint.type === "tcp" && typeof this.#parsedEndpoint.port === "number") {
			this.#server.listen(this.#parsedEndpoint.port, this.#parsedEndpoint.host ?? "127.0.0.1", () => {
				resolve();
			});
		}

		await promise;

		// A tool result carrying a picture states to the model whether the user
		// saw it, and the client decides that. The desktop decodes the payload
		// and draws it in the window, so this host answers yes; an uninstalled
		// probe means no, which told every desktop session's model that a
		// screenshot it had just taken never reached the screen.
		this.#priorImageProbe = currentImageDisplayProbe();
		this.#installedImageProbe = true;
		setImageDisplayProbe(() => true);
	}

	async #prepareUnixSocket(socketPath: string): Promise<void> {
		await fs.mkdir(path.dirname(socketPath), { recursive: true });

		let exists = false;
		try {
			await fs.access(socketPath);
			exists = true;
		} catch {
			exists = false;
		}

		if (!exists) {
			return;
		}

		const isLive = await new Promise<boolean>(resolve => {
			const probe = net.createConnection(socketPath);
			probe.on("connect", () => {
				probe.destroy();
				resolve(true);
			});
			probe.on("error", () => {
				probe.destroy();
				resolve(false);
			});
		});

		if (isLive) {
			throw new SocketInUseError(socketPath);
		}

		try {
			await fs.unlink(socketPath);
		} catch (error) {
			if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
				return;
			}
			throw error;
		}
	}

	#handleConnection(socket: net.Socket): void {
		this.#clients.add(socket);

		if (this.#authToken !== null) {
			let authenticated = false;
			const cancelAuth = authenticateIncomingTcpSocket(
				socket,
				this.#authToken,
				this.#tcpAuthTimeoutMs,
				leftover => {
					authenticated = true;
					this.#initializeAuthenticatedClient(socket, leftover);
				},
				() => {
					this.#clients.delete(socket);
				},
			);
			const onPreAuthClose = (): void => {
				if (authenticated) return;
				cancelAuth();
				this.#clients.delete(socket);
			};
			socket.once("close", onPreAuthClose);
			socket.once("error", onPreAuthClose);
			return;
		}

		this.#initializeAuthenticatedClient(socket);
	}

	#initializeAuthenticatedClient(socket: net.Socket, initialData?: Buffer): void {
		if (socket.destroyed) {
			this.#clients.delete(socket);
			return;
		}
		const clientState: ClientSessionState = {
			revision: 0,
			presentationLedger: new PresentationLedger(),
		};
		// A turn's own frames carry no status, so the index is what tells the
		// rail a turn ended. It is re-stated for the connection rather than for
		// a request, because the turn that ends may have no request in flight.
		clientState.refreshSessionList = async () => {
			if (socket.destroyed) return;
			try {
				await writeSessionList(socket, clientState, activeCwd(clientState, this.#cwd), this.#agentDir);
			} catch (error) {
				logger.warn("GUI host could not re-state the session index", { error: errorMessage(error) });
			}
		};
		clientState.republishWorkspace = () => republishWorkspace(socket, clientState, activeCwd(clientState, this.#cwd));
		this.#clientStates.set(socket, clientState);
		// 1. Write greeting frame first
		writeFrame(socket, {
			ConnectionChanged: {
				Connected: {
					endpoint: this.endpoint,
					protocol: GUI_HOST_PROTOCOL_VERSION,
				},
			},
		});

		// 2. Write capabilities snapshot
		writeFrame(socket, {
			Snapshot: {
				Capabilities: buildCapabilitiesSnapshot(),
			},
		});

		// 3. Attach frame decoder
		const decoder = new FrameDecoder(
			socket,
			frame => {
				void this.#handleFrame(socket, clientState, frame);
			},
			error => {
				logger.debug("GUI host client connection closed on error", { error: error.message });
			},
		);

		socket.on("close", () => {
			decoder.detach();
			this.#cleanupClient(socket);
		});

		socket.on("error", () => {
			decoder.detach();
			this.#cleanupClient(socket);
		});

		if (initialData && initialData.length > 0) {
			decoder.feed(initialData);
		}
	}

	#cleanupClient(socket: net.Socket): void {
		this.#clients.delete(socket);
		const state = this.#clientStates.get(socket);
		if (state) {
			state.closed = true;
			state.interactions?.cancelAll();
			const disposal = disposeClientState(state).catch(error => {
				logger.error("GUI host could not dispose client state", { error: errorMessage(error) });
			});
			this.#pendingDisposals.add(disposal);
			void disposal.then(() => this.#pendingDisposals.delete(disposal));
			this.#clientStates.delete(socket);
		}
	}

	async #handleFrame(socket: net.Socket, clientState: ClientSessionState, rawFrame: unknown): Promise<void> {
		if (clientState.closed) return;
		if (!rawFrame || typeof rawFrame !== "object" || !("id" in rawFrame) || typeof rawFrame.id !== "number") {
			logger.warn("GUI host received invalid request frame structure", { frame: rawFrame });
			return;
		}

		const requestId = rawFrame.id;
		const action = "action" in rawFrame ? (rawFrame.action as HostAction) : "";
		const actionTag = getActionTag(action);
		const traceparent =
			"traceparent" in rawFrame && typeof rawFrame.traceparent === "string" ? rawFrame.traceparent : undefined;
		const tracestate =
			"tracestate" in rawFrame && typeof rawFrame.tracestate === "string" ? rawFrame.tracestate : undefined;

		await traceHostAction(
			{
				service: this.#telemetry?.service ?? "veyyon-gui-host",
				serviceVersion: this.#telemetry?.serviceVersion,
				environment: this.#telemetry?.environment,
				tracerName: this.#telemetry?.tracerName,
				tracer: this.#telemetry?.tracer,
				onRequestComplete: this.#telemetry?.onRequestComplete,
				action: actionTag,
				requestId: String(requestId),
				traceparent,
				tracestate,
			},
			async (): Promise<HostActionOutcome> => {
				const sessionId = clientState.sessionManager?.getSessionId() ?? clientState.agentSession?.sessionId;
				if (sessionId) recordRequestContext({ sessionId });
				try {
					return await this.#dispatchAction(socket, clientState, requestId, action, actionTag);
				} catch (error) {
					logger.error("GUI host error executing action", { action: actionTag, error });
					const backendError: BackendError = {
						scope: mapActionToErrorScope(actionTag),
						code: "ACTION_FAILED",
						message: errorMessage(error),
						retryable: false,
						request: requestId,
						occurred_at_ms: Date.now(),
					};
					writeFrame(socket, { RequestFailed: { request: requestId, error: backendError } });
					return { status: 500, outcome: "error", errorType: "ACTION_FAILED" };
				}
			},
		);
	}

	async #dispatchAction(
		socket: net.Socket,
		clientState: ClientSessionState,
		requestId: number,
		action: HostAction,
		actionTag: string,
	): Promise<HostActionOutcome> {
		// A request has one outcome. A handler that fails partway and then
		// reports success -- which a refused snapshot makes reachable, since
		// the handler that asked for it carries on -- would otherwise send the
		// window both, and the second erases the reason for the first.
		let settled = false;
		let outcome: HostActionOutcome = { status: 200, outcome: "ok" };
		const failure: ReplyHelper["failure"] = err => {
			if (settled) return;
			settled = true;
			const code = err.code ?? "ACTION_FAILED";
			outcome = { status: code === "UNIMPLEMENTED_ACTION" ? 404 : 400, outcome: "client_error", errorType: code };
			const error: BackendError = {
				scope: err.scope,
				code,
				message: err.message,
				retryable: err.retryable ?? false,
				request: requestId,
				occurred_at_ms: err.occurred_at_ms ?? Date.now(),
			};
			writeFrame(socket, { RequestFailed: { request: requestId, error } });
		};
		const reply: ReplyHelper = {
			success: () => {
				if (settled) return;
				settled = true;
				outcome = { status: 200, outcome: "ok" };
				writeFrame(socket, { RequestSucceeded: { request: requestId } });
			},
			failure,
			// A view the host built too large to send is refused by `writeFrame`
			// rather than sent and fatal to the window's decoder. The request
			// that asked for it fails instead, so the pane states a reason
			// rather than waiting on a snapshot that will never arrive.
			snapshot: (section: SnapshotSection) => {
				if (writeFrame(socket, { Snapshot: section })) return;
				failure({
					scope: mapActionToErrorScope(actionTag),
					code: "SNAPSHOT_TOO_LARGE",
					message: `This host built a '${snapshotSectionTag(section)}' view too large to send (over ${MAX_FRAME_BYTES} bytes)`,
					retryable: false,
				});
			},
		};

		const handler = allActionHandlers[actionTag as HostActionTag];
		if (!handler) {
			reply.failure({
				scope: mapActionToErrorScope(actionTag),
				code: "UNIMPLEMENTED_ACTION",
				message: `Action '${actionTag}' is not implemented by this host`,
				retryable: false,
			});
			return outcome;
		}

		let payload: unknown;
		if (typeof action === "object" && action !== null && actionTag in action) {
			payload = (action as Record<string, unknown>)[actionTag];
		}

		const initialCwd = this.#cwd;
		const ctx: ActionContext = {
			socket,
			clientState,
			get cwd() {
				return activeCwd(clientState, initialCwd);
			},
			agentDir: this.#agentDir,
			authStorage: () => this.#resolveAuthStorage(),
			requestId,
			actionTag: actionTag as HostActionTag,
			reply,
		};

		if (await refuseTerminalOwnedSession(ctx, payload)) return outcome;
		await handler(ctx, payload as never);

		const sessionId = clientState.sessionManager?.getSessionId() ?? clientState.agentSession?.sessionId;
		if (sessionId) recordRequestContext({ sessionId });

		if (actionTag === "Shutdown") {
			void this.close();
		}
		return outcome;
	}

	close(): Promise<void> {
		if (!this.#closeCall) this.#closeCall = this.#close();
		return this.#closeCall;
	}

	async #close(): Promise<void> {
		for (const client of this.#clients) {
			this.#cleanupClient(client);
			client.destroy();
		}
		this.#clients.clear();

		if (this.#installedImageProbe) {
			setImageDisplayProbe(this.#priorImageProbe);
			this.#priorImageProbe = undefined;
			this.#installedImageProbe = false;
		}

		if (this.#server) {
			const { promise, resolve } = Promise.withResolvers<void>();
			this.#server.close(() => {
				resolve();
			});
			await promise;
			this.#server = null;
		}

		await Promise.all(this.#pendingDisposals);

		if (this.#parsedEndpoint.type === "unix" && this.#parsedEndpoint.path) {
			try {
				await fs.unlink(this.#parsedEndpoint.path);
			} catch {
				// Ignore
			}
		}
	}
}

/**
 * Start a GUI host server on the given options.
 */
export async function startGuiHostServer(options: GuiHostServerOptions = {}): Promise<GuiHostServer> {
	const server = new GuiHostServer(options);
	await server.start();
	return server;
}
