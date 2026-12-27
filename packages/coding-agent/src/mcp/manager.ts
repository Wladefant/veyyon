/**
 * MCP Server Manager.
 *
 * Discovers, connects to, and manages MCP servers.
 * Handles tool loading and lifecycle.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import * as url from "node:url";
import type { TSchema } from "@veyyon/ai";
import { type AuthStorage, REMOTE_REFRESH_SENTINEL } from "@veyyon/ai/auth-storage";
// The owner, not the barrel: classifying an OAuth failure is a string test that
// belongs to the flag it decides, and `error/flags.ts` is where that flag lives.
import { isDefinitiveOAuthFailure } from "@veyyon/ai/error/flags";
import { errorMessage, logger, reportFault, settleWithin } from "@veyyon/utils";
import { describeConfigEnvReference } from "../config/config-value-resolution";
import { invalidateConfigValue, resolveConfigValue } from "../config/resolve-config-value";
import { FOREIGN_PROVIDER_IDS } from "../discovery/capability";
import type { SourceMeta } from "../discovery/capability/types";
import type { CustomTool } from "../extensibility/custom-tools/types";
import {
	classifyMcpAuthFailure,
	MCPAuthRequiredError,
	type MCPAuthResolution,
	MCPBrokerRedactedRefreshError,
	MCPUnresolvedEnvReferenceError,
} from "./auth-failure";
import {
	closeTransportDetached,
	connectToServer,
	disconnectServer,
	getPrompt,
	listEvents,
	listPrompts,
	listResources,
	listResourceTemplates,
	listTools,
	pollEvents,
	readResource,
	serverSupportsPrompts,
	serverSupportsResources,
	subscribeToEvents,
	subscribeToResources,
	unsubscribeFromEvents,
	unsubscribeFromResources,
} from "./client";
import { type LoadMCPConfigsResult, loadAllMCPConfigs, validateServerConfig } from "./config";
import { hasMcpConfigCommands, mcpConfigCommandValues } from "./config-commands";
import {
	createWebhookReceiver,
	type MCPWebhookControl,
	type MCPWebhookMessage,
	type MCPWebhookRegistration,
	webhookRegistrationKey,
} from "./events-webhook";
import { startMCPWebhookHost } from "./events-webhook-host";
import { mcpManagerInstance, setMcpManagerInstance } from "./manager-instance";
import {
	lookupMcpOAuthCredential,
	type MCPOAuthCredentialLookup,
	resolveMcpOAuthRefreshTarget,
} from "./oauth-credentials";
import { type MCPStoredOAuthCredential, refreshMCPOAuthToken } from "./oauth-flow";
import { mergeRuntimeMCPConfig, type RuntimeMCPConfig } from "./runtime-config";
import { MCP_CONFIG_STATUS_LABEL, type McpConnectionStatusEvent } from "./startup-events";
import { DeferredMCPTool, MCPTool, type MCPToolDetails } from "./tool-bridge";
import type { MCPToolCache } from "./tool-cache";
import { describeMCPServerTarget } from "./transports/transport-failure";
import {
	isMCPEventsEnabled,
	type MCPEventCallback,
	type MCPEventDescriptor,
	type MCPEventOccurrence,
	type MCPGetPromptResult,
	MCPNotificationMethods,
	type MCPPrompt,
	type MCPRequestOptions,
	type MCPResource,
	type MCPResourceReadResult,
	type MCPResourceTemplate,
	type MCPServerConfig,
	type MCPServerConnection,
	type MCPServerEventSubscriptionConfig,
	type MCPStreamRequest,
	type MCPToolDefinition,
	type MCPTransport,
} from "./types";
import { findUnresolvedEventSubscriptionPlaceholder } from "./unresolved-placeholder";

type ActiveMCPEventSubscription = {
	controller: AbortController;
	serverName: string;
	key: string;
	timer?: Timer;
	stream?: MCPStreamRequest;
	streamProcessing?: Promise<void>;
	streamFailed?: boolean;
	cursor: string | null;
	lifecycle?: Promise<void>;
	seen: Set<string>;
	mode?: MCPServerEventSubscriptionConfig["mode"];
	connection?: MCPServerConnection;
	config?: MCPServerEventSubscriptionConfig;
	webhookId?: string;
	webhookPath?: string;
	webhookPort?: number;
	/** Pending challenge route identity, scoped to this subscription's attempt. */
	webhookVerificationRoute?: { secret: string };
	unsubscribe?: Promise<void>;
};

type MCPEventControlCallback = (
	serverName: string,
	subscriptionKey: string,
	message: MCPWebhookControl,
) => void | "queued" | "duplicate" | Promise<void | "queued" | "duplicate">;

const MCP_EVENT_STREAM_HEARTBEAT_TIMEOUT_MS = 60_000;

type ToolLoadResult = {
	connection: MCPServerConnection;
	serverTools: MCPToolDefinition[];
};

interface AuthRefreshableMCPTransport extends MCPTransport {
	onAuthError?: () => Promise<Record<string, string> | null>;
}

function isAuthRefreshableMCPTransport(transport: MCPTransport): transport is AuthRefreshableMCPTransport {
	return "onAuthError" in transport;
}
type TrackedPromise<T> = {
	promise: Promise<T>;
	status: "pending" | "fulfilled" | "rejected";
	value?: T;
	reason?: unknown;
};

function waitForMCPEventDelay(ms: number, signal: AbortSignal, onTimer: (timer: Timer) => void): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	if (signal.aborted) {
		resolve();
		return promise;
	}
	const abort = () => {
		clearTimeout(timer);
		signal.removeEventListener("abort", abort);
		resolve();
	};
	const timer = setTimeout(() => {
		signal.removeEventListener("abort", abort);
		onTimer(timer);
		resolve();
	}, ms);
	signal.addEventListener("abort", abort, { once: true });
	onTimer(timer);
	return promise;
}

function isMCPEventOccurrence(value: unknown): value is MCPEventOccurrence {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const event = value as Partial<MCPEventOccurrence>;
	return (
		typeof event.eventId === "string" &&
		event.eventId.length > 0 &&
		typeof event.name === "string" &&
		event.name.length > 0 &&
		typeof event.timestamp === "string" &&
		/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(event.timestamp) &&
		Number.isFinite(Date.parse(event.timestamp)) &&
		(event.cursor === undefined || event.cursor === null || typeof event.cursor === "string") &&
		event.data !== undefined
	);
}

function mcpErrorCode(error: unknown): number | undefined {
	if (!error || typeof error !== "object") return undefined;
	if ("code" in error && typeof error.code === "number") return error.code;
	const match = error instanceof Error ? /^MCP error (-?\d+):/.exec(error.message) : null;
	return match ? Number(match[1]) : undefined;
}

function isWebhookControlMessage(message: MCPWebhookMessage): message is MCPWebhookControl {
	return "type" in message && (message.type === "gap" || message.type === "terminated");
}

/**
 * How long startup waits for MCP connections before serving cached tools.
 *
 * This is a grace window, NOT a timeout: connections that have not settled by
 * the time it elapses keep running, and their real tool lists replace the
 * cached ones as they arrive. It exists only so a slow server cannot hold the
 * first prompt hostage. It was called `STARTUP_TIMEOUT_MS`, which read as "an
 * MCP server gets 250 ms to start or it is dropped" — alarming, wrong, and
 * indistinguishable by name from the eval kernels' genuine 10 s startup
 * timeouts, which do abort.
 */
const STARTUP_TOOL_WAIT_MS = 250;

/**
 * Per-server reconnect-storm circuit breaker.
 *
 * `transport.onClose` (wired in {@link MCPManager.connectServers} and
 * {@link MCPManager.#connectAndWireServer}) fires `reconnectServer` on every
 * clean process exit, so a stdio MCP server that completes the
 * `initialize` + `tools/list` handshake and then exits will pull the agent
 * into a fork loop with no rate limit. That pathology shipped in issue #1592
 * (a `php`-shebang MCP fork-bombing macOS, parented directly to the agent's
 * `bun` PID via shebang exec).
 *
 * We keep the sliding window short — older crashes age out so a single
 * transient failure stays cheap — but cap the burst tightly enough that the
 * agent never spawns more than `RECONNECT_BURST_LIMIT * #doReconnect retries`
 * (≤ 25) processes per stuck server per window. Manual `/mcp reconnect`
 * resets the window so users can recover after fixing the underlying
 * misconfiguration.
 */
const RECONNECT_BURST_WINDOW_MS = 30_000;
const RECONNECT_BURST_LIMIT = 5;

function trackPromise<T>(promise: Promise<T>): TrackedPromise<T> {
	const tracked: TrackedPromise<T> = { promise, status: "pending" };
	promise.then(
		value => {
			tracked.status = "fulfilled";
			tracked.value = value;
		},
		reason => {
			tracked.status = "rejected";
			tracked.reason = reason;
		},
	);
	return tracked;
}

/**
 * Stable, total ordering on MCP tools by name.
 *
 * Anthropic prompt caching keys on byte-identical tool definitions: any reorder
 * of the tools array invalidates the tools cache breakpoint and forces a full
 * prefix rebuild on the next request. MCP servers connect/reconnect at arbitrary
 * times, so the natural "insertion order" of `#tools` is non-deterministic.
 * Sorting after every mutation makes the array bytes independent of connection
 * sequence.
 */
export function sortMCPToolsByName<T extends { name: string }>(tools: T[]): T[] {
	tools.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	return tools;
}

export function resolveSubscriptionPostAction(
	notificationsEnabled: boolean,
	currentEpoch: number,
	subscriptionEpoch: number,
): "rollback" | "ignore" | "apply" {
	if (!notificationsEnabled) return "rollback";
	if (currentEpoch !== subscriptionEpoch) return "ignore";
	return "apply";
}
/** Result of loading MCP tools */
export interface MCPLoadResult {
	/** Loaded tools as CustomTool instances */
	tools: CustomTool<TSchema, MCPToolDetails>[];
	/** Connection errors by server name */
	errors: Map<string, string>;
	/** Connected server names */
	connectedServers: string[];
	/** Extracted Exa API keys from filtered MCP servers */
	exaApiKeys: string[];
}

/** Options for discovering and connecting to MCP servers */
export interface MCPDiscoverOptions {
	/** Operator-selected run-only servers, added after ordinary profile filters. */
	runtimeConfig?: RuntimeMCPConfig;
	/** Whether to filter out Exa MCP servers (default: true) */
	filterExa?: boolean;
	/** Whether to filter out browser MCP servers when builtin browser tool is enabled (default: false) */
	filterBrowser?: boolean;
	/**
	 * WHICH profile owns the user-scope `mcp.json`. Default: the process-active
	 * profile. A session rooted in another agent dir passes that dir so its MCP
	 * servers come from the same profile as its rules, commands and skills.
	 */
	agentDir?: string;
	/** Called when MCP server connection state changes. */
	onStatus?: (event: McpConnectionStatusEvent) => void;
}

/** Startup readiness snapshot for one server tracked by {@link MCPManager}. */
export type MCPServerStartupReadiness =
	| { status: "ready" }
	| { status: "pending" }
	| { status: "failed"; error: string };

/**
 * MCP Server Manager.
 *
 * Manages connections to MCP servers and provides tools to the agent.
 */
export class MCPManager {
	/**
	 * Process-global instance shared by internal URL protocol handlers and tools.
	 *
	 * The slot itself lives in `./manager-instance`, which imports nothing, so a reader that only needs
	 * to know whether a manager exists does not have to import this class and its 870 modules. These
	 * three static methods stay as the public API and delegate, so there is one slot and no caller
	 * changed. See the note at the top of that module.
	 */
	static instance(): MCPManager | undefined {
		return mcpManagerInstance();
	}

	/** Install or clear the process-global instance. */
	static setInstance(value: MCPManager | undefined): void {
		setMcpManagerInstance(value);
	}

	/** Reset the process-global instance. Test-only. */
	static resetForTests(): void {
		setMcpManagerInstance(undefined);
	}

	#connections = new Map<string, MCPServerConnection>();
	// A single-server disconnect can await event drain and transport close while
	// its connection is still indexed. Retired transport identity must never
	// publish a late tools/list reply, even if close subsequently rejects.
	#retiredToolConnections = new WeakSet<MCPServerConnection>();
	/** Session CPU budget hook, set by the owning session: spawned stdio server pids join the session's budget group. */
	#adoptSpawnedPid: ((pid: number) => void) | undefined;
	/** Session CPU budget gate: refuse a new stdio server while the group is saturated or uncreated. */
	#gateSpawn: ((what: string) => Promise<void>) | undefined;
	/**
	 * Subscribers that need connection-status transitions observed AFTER startup
	 * has settled: a transport that drops, the reconnect that follows it, a
	 * reconnect that runs out of attempts, and the crash breaker suspending a
	 * server.
	 *
	 * Startup's own connecting/connected/failed sequence stays on the `onStatus`
	 * option of {@link connectServers}: the caller awaiting that load receives it
	 * directly, and it is the only party that exists before the manager does. A
	 * surface that subscribes later holds no such result, so without this set it
	 * kept painting whatever startup said — a dropped transport left the boot
	 * health reading "mcp 3/3" while the server was gone and its tools failed.
	 * `/mcp list` escaped that only because it pulls {@link getConnectionStatus}
	 * at paint time (upstream `be76c2939d56`, the reconnect half).
	 */
	#connectionStatusListeners = new Set<(event: McpConnectionStatusEvent) => void>();

	/** Wire the session CPU budget hook for stdio server spawns. */
	setSpawnAdoption(adopt: ((pid: number) => void) | undefined): void {
		this.#adoptSpawnedPid = adopt;
	}

	/** Wire the session CPU budget gate for stdio server spawns. */
	setSpawnGate(gate: ((what: string) => Promise<void>) | undefined): void {
		this.#gateSpawn = gate;
	}

	/**
	 * Subscribe to the live transitions described on
	 * `#connectionStatusListeners`. Returns the unsubscribe, so a subscriber that
	 * outlives one session detaches on dispose. A listener that throws is logged
	 * and does not stop the others: one broken surface must not silence MCP
	 * health for the rest.
	 */
	addConnectionStatusListener(listener: (event: McpConnectionStatusEvent) => void): () => void {
		this.#connectionStatusListeners.add(listener);
		return () => {
			this.#connectionStatusListeners.delete(listener);
		};
	}

	#emitConnectionStatus(event: McpConnectionStatusEvent): void {
		for (const listener of this.#connectionStatusListeners) {
			try {
				listener(event);
			} catch (error) {
				logger.debug("MCP connection status listener threw", { error });
			}
		}
	}

	/**
	 * Read both hooks once. A connection attempt outlives the read, and
	 * `setSpawnGate(undefined)` between the two would leave a closure calling a
	 * field that is no longer a function.
	 */
	#stdioSpawnHooks(): {
		onSpawnPid?: (pid: number) => void;
		beforeSpawn?: () => Promise<void>;
	} {
		const adopt = this.#adoptSpawnedPid;
		const gate = this.#gateSpawn;
		return {
			...(adopt ? { onSpawnPid: adopt } : {}),
			...(gate ? { beforeSpawn: () => gate("an MCP stdio server") } : {}),
		};
	}
	#onEventControl?: MCPEventControlCallback;
	#webhookRegistrations = new Map<string, MCPWebhookRegistration>();
	#webhookVerificationRoutes = new Map<string, { secret: string }>();
	#webhookSubscriptions = new Map<string, { serverName: string; key: string }>();
	#webhookHosts = new Map<number, { close(): void | Promise<void> }>();
	#webhookPortById = new Map<string, number>();
	#webhookReceiver = createWebhookReceiver({
		registrationKey: webhookRegistrationKey,
		registrations: this.#webhookRegistrations,
		verificationRoutes: this.#webhookVerificationRoutes,
		accept: async (subscriptionId, message) => {
			const target = this.#webhookSubscriptions.get(subscriptionId);
			const subscription = target ? this.#activeEvents.get(target.key) : undefined;
			if (!target || !subscription) throw new Error("MCP webhook subscription is not active");
			if (isWebhookControlMessage(message)) {
				const outcome = await this.#recordEventControl(target.serverName, target.key, message);
				// Control acceptance may finish after this subscription is explicitly stopped.
				// Preserve its acknowledgement, but never publish an old cursor or resubscribe.
				if (subscription.controller.signal.aborted || this.#activeEvents.get(target.key) !== subscription) {
					return outcome;
				}
				if (message.type === "gap") {
					await this.#recordEventCursor(subscription, message.cursor ?? null);
				} else if (message.error.code === -32024) {
					this.#stopEvent(target.key, subscription, false);
				} else if ([-32023, -32026, -32011, -32012, -32015].includes(message.error.code)) {
					this.#stopEvent(target.key, subscription, false);
					void this.#refreshEventDescriptors(target.serverName);
				}
				return outcome;
			}
			return (await this.#deliverEvent(target.serverName, target.key, subscription, message))
				? "queued"
				: "duplicate";
		},
	});
	#onEventCursor?: (serverName: string, subscriptionKey: string, cursor: string | null) => void | Promise<void>;
	#eventCursorProvider?: (serverName: string, subscriptionKey: string) => string | null | undefined;
	#onEvent?: MCPEventCallback;
	#activeEvents = new Map<string, ActiveMCPEventSubscription>();
	// Key-based webhook unsubscribe blocks only that canonical subscription,
	// not independent poll/push feeds or unrelated webhook callbacks.
	#eventConsumerStopBarriers = new Map<string, Promise<void>>();
	// While disconnectServer drains an old callback, do not re-enroll on the
	// connection still awaiting closure. Other servers may keep delivering.
	#eventServerDisconnects = new Map<string, Promise<void>>();
	// A callback's server can be disconnected independently of the global
	// event consumer. A new connection reuses the name but never its authority.
	#eventServerDisconnectEpochs = new Map<string, number>();
	// During active event callbacks, track only awaited cross-server disconnect
	// edges. Two callbacks can otherwise await each other's streamProcessing
	// forever. Per-edge refcounts preserve independent same-server callbacks.
	#eventCrossDisconnectWaits = new Map<string, Map<string, Map<{ active: boolean }, number>>>();
	// Callback function equality is insufficient across clear/re-enable cycles.
	#eventConsumerRevision = 0;
	// Auxiliary writers have independent custody: a cursor/control/provider
	// replacement must not abort unrelated event-discovery startups, but must
	// fence an older callback that resumes after an external setter.
	#eventCursorWriterRevision = 0;
	#eventControlWriterRevision = 0;
	#eventCursorProviderRevision = 0;
	// Identify a callback requesting shutdown from inside its own in-flight stream.
	// Otherwise awaiting streamProcessing/lifecycle in stopEvents self-deadlocks.
	#eventCallbackContext = new AsyncLocalStorage<{
		active: boolean;
		consumerRevision: number;
		serverName: string;
		disconnectEpoch: number;
		cursorWriterRevision: number;
		controlWriterRevision: number;
		cursorProviderRevision: number;
	}>();

	#eventCallbackIsObsolete(): boolean {
		const scope = this.#eventCallbackContext.getStore();
		return Boolean(
			scope?.active &&
				(scope.consumerRevision !== this.#eventConsumerRevision ||
					scope.disconnectEpoch !== (this.#eventServerDisconnectEpochs.get(scope.serverName) ?? 0)),
		);
	}

	// Configuration is owned only by an actually active, current callback.
	// An async descendant inherits a present ALS scope after that callback
	// completes; treating its inactive scope as "external" would let it steal a
	// newer cursor/control/provider writer. Shutdown/drain deliberately keeps
	// the separate active-only #eventCallbackIsObsolete rule.
	#eventCallbackCannotConfigure(): boolean {
		const scope = this.#eventCallbackContext.getStore();
		return (scope !== undefined && !scope.active) || this.#eventCallbackIsObsolete();
	}

	// AsyncLocalStorage outlives the handler in detached timers/promises. Track
	// the *actual* callback lifetime so later external stop still drains work.
	async #withEventCallback<T>(serverName: string, handler: () => T | Promise<T>): Promise<T> {
		const scope = {
			active: true,
			consumerRevision: this.#eventConsumerRevision,
			serverName,
			disconnectEpoch: this.#eventServerDisconnectEpochs.get(serverName) ?? 0,
			cursorWriterRevision: this.#eventCursorWriterRevision,
			controlWriterRevision: this.#eventControlWriterRevision,
			cursorProviderRevision: this.#eventCursorProviderRevision,
		};
		return this.#eventCallbackContext.run(scope, async () => {
			try {
				return await handler();
			} finally {
				scope.active = false;
			}
		});
	}
	#eventStartupControllers = new Map<string, AbortController>();
	#eventStartupPromises = new Map<string, Promise<void>>();

	#tools: CustomTool<TSchema, MCPToolDetails>[] = [];
	#pendingConnections = new Map<string, Promise<MCPServerConnection>>();
	#pendingToolLoads = new Map<string, Promise<ToolLoadResult>>();
	/** Abort controllers for in-flight initial connects, tool loads, and reconnect attempts. */
	#pendingConnectControllers = new Map<string, AbortController>();
	/** An initial tools/list superseded by a newer notification must never publish or enter the startup snapshot. */
	#supersededInitialToolLoads = new WeakSet<Promise<ToolLoadResult>>();
	/** Connections whose initial or recovered tool list completed and published to `#tools`. */
	#readyConnections = new WeakSet<MCPServerConnection>();
	#sources = new Map<string, SourceMeta>();
	// Last connection failure per server, retained so `/mcp list` can show *why*
	// a server is not connected instead of a bare "not connected". Cleared when
	// the server later connects. This is what lets the noisy startup banner shrink
	// to a count without hiding the error (the detail lives in `/mcp list`).
	#lastErrors = new Map<string, string>();
	#eventSubscriptionFailures = new Map<string, string>();

	#authStorage: AuthStorage | null = null;
	/** Run-only `--mcp-config` servers retained across in-session reloads without persisting to profile config. */
	#runtimeConfig: RuntimeMCPConfig | undefined;
	#onNotification?: (serverName: string, method: string, params: unknown) => void;
	#onToolsChanged?: (tools: CustomTool<TSchema, MCPToolDetails>[]) => void;
	#onResourcesChanged?: (serverName: string, uri: string) => void;
	#onPromptsChanged?: (serverName: string) => void;
	#notificationsEnabled = false;
	#notificationsEpoch = 0;
	#subscribedResources = new Map<string, Set<string>>();
	/** Per-connection tools/list single flight; one later notification requests one fresh pass. */
	#pendingToolRefreshes = new Map<
		string,
		{ connection: MCPServerConnection; again: boolean; promise: Promise<void> }
	>();
	#pendingResourceRefresh = new Map<string, { connection: MCPServerConnection; promise: Promise<void> }>();
	#pendingReconnections = new Map<string, Promise<MCPServerConnection | null>>();
	#serverConfigs = new Map<string, MCPServerConfig>();
	/**
	 * Timestamps of recent `reconnectServer` invocations per server, used by the
	 * crash-storm circuit breaker.
	 */
	#reconnectHistory = new Map<string, number[]>();
	/** Monotonic epoch incremented on disconnectAll to invalidate stale reconnections. */
	#epoch = 0;
	/** Active bulk teardowns gate NEW starts until every closing snapshot is settled. */
	#bulkDisconnectCount = 0;
	/** One promise per explicitly retiring server; same-name callers join that teardown. */
	#activeDisconnects = new Map<string, Promise<void>>();

	constructor(
		private cwd: string,
		private toolCache: MCPToolCache | null = null,
	) {}

	/**
	 * Set a callback to receive all server notifications.
	 */
	setOnNotification(handler: (serverName: string, method: string, params: unknown) => void): void {
		this.#onNotification = handler;
	}

	setOnEvent(handler: MCPEventCallback | undefined): void {
		const callbackScope = this.#eventCallbackContext.getStore();
		// A callback started under a previous consumer must not undo a newer
		// external clear/replacement. In particular, its late re-enable would
		// wait on the previous callback's drain and deadlock that same callback.
		if (this.#eventCallbackCannotConfigure()) return;
		this.#eventConsumerRevision++;
		// A callback intentionally clearing and re-enabling its OWN handler is
		// still a valid synchronous configuration sequence.
		if (callbackScope?.active) callbackScope.consumerRevision = this.#eventConsumerRevision;
		this.#onEvent = handler;
		if (handler) {
			for (const [serverName, connection] of this.#connections) {
				const config = this.#serverConfigs.get(serverName);
				if (config?.events) void this.#startConfiguredEvents(serverName, connection, config.events);
			}
		} else {
			for (const controller of this.#eventStartupControllers.values()) controller.abort();
			this.#eventStartupControllers.clear();
			// Clearing the event consumer must also revoke live subscriptions.
			// Otherwise their streams keep running against an absent handler.
			const active = [...this.#activeEvents.entries()];
			// A callback may clear and re-enable its own handler, then await the
			// replacement startup. Do not make that startup await the old callback's
			// lifecycle: it would depend on itself. Detached descendants have an
			// inactive callback scope and retain the normal external drain.
			const fromEventCallback = this.#eventCallbackContext.getStore()?.active === true;
			for (const [key, subscription] of active) this.#stopEvent(key, subscription);
			// The setter remains synchronous; consume teardown rejections and
			// report failures without exposing transport diagnostics or credentials.
			// Stop all active feeds immediately, but carry each asynchronous
			// teardown only on that feed's key. A second clear chains its own
			// same-key cleanup without losing the previous unsubscribe.
			for (const [key, subscription] of active) {
				const previousStop = this.#eventConsumerStopBarriers.get(key);
				const stopBarrier = Promise.allSettled(
					[
						previousStop,
						subscription.stream?.done,
						// Keep remote/webhook teardown ordered by key, but do not
						// join the caller's in-flight callback chain on re-enrollment.
						fromEventCallback ? undefined : subscription.streamProcessing,
						fromEventCallback ? undefined : subscription.lifecycle,
						subscription.unsubscribe,
					].filter(Boolean),
				).then(results => {
					const failed = results.filter(result => result.status === "rejected").length;
					if (failed > 0) logger.warn("MCP event handler removal cleanup failed", { failed });
				});
				this.#eventConsumerStopBarriers.set(key, stopBarrier);
				void stopBarrier.then(() => {
					if (this.#eventConsumerStopBarriers.get(key) === stopBarrier) {
						this.#eventConsumerStopBarriers.delete(key);
					}
				});
			}
		}
	}

	setOnEventCursor(
		handler:
			| ((serverName: string, subscriptionKey: string, cursor: string | null) => void | Promise<void>)
			| undefined,
	): void {
		// An obsolete or disconnected server's callback cannot replace the
		// successor's cursor writer. External and current setters remain valid.
		if (this.#eventCallbackCannotConfigure()) return;
		const scope = this.#eventCallbackContext.getStore();
		if (scope?.active && scope.cursorWriterRevision !== this.#eventCursorWriterRevision) return;
		this.#eventCursorWriterRevision++;
		if (scope?.active) scope.cursorWriterRevision = this.#eventCursorWriterRevision;
		this.#onEventCursor = handler;
	}
	setEventCursorProvider(
		provider: ((serverName: string, subscriptionKey: string) => string | null | undefined) | undefined,
	): void {
		// Obsolete and disconnected callbacks cannot change the resume authority.
		if (this.#eventCallbackCannotConfigure()) return;
		const scope = this.#eventCallbackContext.getStore();
		if (scope?.active && scope.cursorProviderRevision !== this.#eventCursorProviderRevision) return;
		this.#eventCursorProviderRevision++;
		if (scope?.active) scope.cursorProviderRevision = this.#eventCursorProviderRevision;
		this.#eventCursorProvider = provider;
	}

	setOnEventControl(handler: MCPEventControlCallback | undefined): void {
		// A stale or disconnected event callback cannot capture a successor's control.
		if (this.#eventCallbackCannotConfigure()) return;
		const scope = this.#eventCallbackContext.getStore();
		if (scope?.active && scope.controlWriterRevision !== this.#eventControlWriterRevision) return;
		this.#eventControlWriterRevision++;
		if (scope?.active) scope.controlWriterRevision = this.#eventControlWriterRevision;
		this.#onEventControl = handler;
	}

	/** Promise of the current background event startup for this server, if in flight. */
	getEventStartupPromise(serverName: string): Promise<void> | undefined {
		return this.#eventStartupPromises.get(serverName);
	}

	/** Number of active event subscriptions for this server, or across all servers if omitted. */
	getActiveEventSubscriptionCount(serverName?: string): number {
		if (serverName === undefined) return this.#activeEvents.size;
		let count = 0;
		for (const key of this.#activeEvents.keys()) {
			if (key.startsWith(`${serverName}\0`)) count++;
		}
		return count;
	}

	async #stopServerEvents(serverName: string): Promise<void> {
		this.#eventStartupControllers.get(serverName)?.abort();
		this.#eventStartupControllers.delete(serverName);
		const matching = [...this.#activeEvents.entries()].filter(([key]) => key.startsWith(`${serverName}\0`));
		// Concurrent event callbacks may both request stop: skipping only the
		// caller's own stream can still deadlock while each awaits the other.
		const scope = this.#eventCallbackContext.getStore();
		// A callback of B is independent of A's drain, even while B requests it.
		const fromEventCallback = scope?.active === true && scope.serverName === serverName;
		for (const [key, subscription] of matching) this.#stopEvent(key, subscription);
		await Promise.allSettled(
			matching
				.flatMap(([, subscription]) => [
					subscription.stream?.done,
					fromEventCallback ? undefined : subscription.streamProcessing,
					fromEventCallback ? undefined : subscription.lifecycle,
					subscription.unsubscribe,
				])
				.filter(Boolean),
		);
	}

	async stopEvents(): Promise<void> {
		const scope = this.#eventCallbackContext.getStore();
		// An inactive detached callback must drain like an external caller when
		// it still owns this consumer, but it cannot revoke a successor installed
		// after its original callback ended. A genuinely external caller has no
		// inherited scope; active current callbacks can still stop/restart.
		if (
			scope !== undefined &&
			(scope.consumerRevision !== this.#eventConsumerRevision ||
				scope.disconnectEpoch !== (this.#eventServerDisconnectEpochs.get(scope.serverName) ?? 0))
		)
			return;
		// An external stop invalidates callbacks already in flight. Otherwise
		// they may re-enable a subscription while this stop drains only the old
		// snapshot, leaving the replacement running after stopEvents settles.
		this.#eventConsumerRevision++;
		// A callback deliberately stopping its own consumer may still install
		// a successor after its own stop; only superseded callbacks lose custody.
		if (scope?.active) scope.consumerRevision = this.#eventConsumerRevision;
		for (const controller of this.#eventStartupControllers.values()) controller.abort();
		this.#eventStartupControllers.clear();
		const active = [...this.#activeEvents.entries()];
		// Concurrent event callbacks may both request stop: skipping only the
		// caller's own stream can still deadlock while each awaits the other.
		const fromEventCallback = this.#eventCallbackContext.getStore()?.active === true;
		for (const [key, subscription] of active) this.#stopEvent(key, subscription);
		// A newer external consumer can start while this stop awaits remote
		// webhook unsubscribe. Keep each retired key's cleanup as an enrollment
		// barrier: otherwise its late tuple-unsubscribe can delete the successor.
		const stopBarriers = active.map(([key, subscription]) => {
			const previousStop = this.#eventConsumerStopBarriers.get(key);
			const stopBarrier = Promise.allSettled(
				[
					previousStop,
					subscription.stream?.done,
					fromEventCallback ? undefined : subscription.streamProcessing,
					fromEventCallback ? undefined : subscription.lifecycle,
					subscription.unsubscribe,
				].filter(Boolean),
			).then(results => {
				const failed = results.filter(result => result.status === "rejected").length;
				if (failed > 0) logger.warn("MCP event stop cleanup failed", { failed });
			});
			this.#eventConsumerStopBarriers.set(key, stopBarrier);
			void stopBarrier.then(() => {
				if (this.#eventConsumerStopBarriers.get(key) === stopBarrier) {
					this.#eventConsumerStopBarriers.delete(key);
				}
			});
			return stopBarrier;
		});
		await Promise.allSettled(stopBarriers);
		// Do not close a newly enrolled consumer's shared local webhook listener
		// just because the earlier stop has now finished draining its snapshot.
		for (const [port] of this.#webhookHosts) {
			await this.#closeUnusedWebhookHost(port);
		}
	}

	async #startConfiguredEvents(
		serverName: string,
		connection: MCPServerConnection,
		config: MCPServerConfig["events"],
	): Promise<void> {
		const consumerRevision = this.#eventConsumerRevision;
		if (
			this.#eventServerDisconnects.has(serverName) ||
			!this.#onEvent ||
			!isMCPEventsEnabled(config) ||
			!connection.capabilities.events
		)
			return;
		const eventsConfig = config;
		this.#eventStartupControllers.get(serverName)?.abort();
		const validSubscriptions: MCPServerEventSubscriptionConfig[] = [];
		for (let index = 0; index < eventsConfig.subscriptions.length; index++) {
			const requested = eventsConfig.subscriptions[index];
			const key = this.#eventKey(serverName, requested);
			const unresolved = findUnresolvedEventSubscriptionPlaceholder(requested, index);
			if (unresolved) {
				const reason = `The ${unresolved.field} for MCP server "${serverName}" still contains \${${unresolved.variable}}, because that environment variable is not set, so the event subscription was not started. Fix: export ${unresolved.variable}, or write a default in the config as \${${unresolved.variable}:-value}.`;
				this.#eventSubscriptionFailures.set(key, reason);
				logger.warn("MCP event subscription failed", {
					path: `mcp:${serverName}`,
					event: requested.name,
					field: unresolved.field,
					environmentVariable: unresolved.variable,
					reason,
				});
				const active = this.#activeEvents.get(key);
				if (active) this.#stopEvent(key, active);
				continue;
			}
			this.#eventSubscriptionFailures.delete(key);
			validSubscriptions.push(requested);
		}
		if (validSubscriptions.length === 0) return;
		const controller = new AbortController();
		this.#eventStartupControllers.set(serverName, controller);
		const promise = (async () => {
			let descriptors: MCPEventDescriptor[];
			try {
				descriptors = await listEvents(connection, { signal: controller.signal });
			} catch (error) {
				if (controller.signal.aborted) return;
				logger.warn("Failed to list MCP event types", { path: `mcp:${serverName}`, error: errorMessage(error) });
				return;
			} finally {
				if (this.#eventStartupControllers.get(serverName) === controller) {
					this.#eventStartupControllers.delete(serverName);
				}
			}
			if (
				controller.signal.aborted ||
				this.#eventServerDisconnects.has(serverName) ||
				consumerRevision !== this.#eventConsumerRevision ||
				!this.#onEvent ||
				this.#connections.get(serverName) !== connection
			) {
				return;
			}
			const byName = new Map(descriptors.map(descriptor => [descriptor.name, descriptor]));
			// An old key-based unsubscribe may be held while other keys need
			// to enroll. Independent launches must not inherit that latency.
			await Promise.all(
				validSubscriptions.map(async requested => {
					const key = this.#eventKey(serverName, requested);
					const stopBarrier = this.#eventConsumerStopBarriers.get(key);
					if (stopBarrier) await stopBarrier;
					if (
						controller.signal.aborted ||
						this.#eventServerDisconnects.has(serverName) ||
						consumerRevision !== this.#eventConsumerRevision ||
						!this.#onEvent ||
						this.#connections.get(serverName) !== connection
					) {
						return;
					}
					const descriptor = byName.get(requested.name);
					if (!descriptor?.delivery.includes(requested.mode)) {
						const active = this.#activeEvents.get(key);
						if (active) this.#stopEvent(key, active);
						return;
					}
					if (requested.mode === "push" && !connection.transport.streamRequest) {
						logger.warn("Configured MCP event push mode is unsupported by this transport", {
							path: `mcp:${serverName}`,
							event: requested.name,
						});
						return;
					}
					if (this.#activeEvents.has(key)) return;
					const subscription: ActiveMCPEventSubscription = {
						controller: new AbortController(),
						serverName,
						key,
						seen: new Set(),
						mode: requested.mode,
						connection,
						config: requested,
						cursor: this.#eventCursorProvider?.(serverName, key) ?? null,
					};
					this.#activeEvents.set(key, subscription);
					if (requested.mode === "poll") {
						subscription.lifecycle = this.#pollEventLoop(serverName, connection, requested, key, subscription);
					} else if (requested.mode === "push") {
						this.#startEventStream(serverName, connection, requested, key, subscription);
					} else {
						subscription.lifecycle = this.#subscribeWebhook(serverName, connection, requested, key, subscription);
					}
				}),
			);
		})();
		this.#eventStartupPromises.set(serverName, promise);
		try {
			await promise;
		} finally {
			if (this.#eventStartupPromises.get(serverName) === promise) {
				this.#eventStartupPromises.delete(serverName);
			}
		}
	}

	async #subscribeWebhook(
		serverName: string,
		connection: MCPServerConnection,
		requested: MCPServerEventSubscriptionConfig,
		key: string,
		subscription: ActiveMCPEventSubscription,
	): Promise<void> {
		const webhook = requested.webhook;
		if (!webhook || subscription.controller.signal.aborted) return;
		const reference = webhook.secretRef;
		if (!/^\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\})$/.test(reference)) {
			const reason = "MCP webhook secretRef must be an explicit environment reference";
			this.#eventSubscriptionFailures.set(key, reason);
			logger.error(reason, { path: `mcp:${serverName}` });
			this.#stopEvent(key, subscription, false);
			return;
		}
		let secret: string | undefined;
		try {
			secret = await resolveConfigValue(reference, `MCP webhook signing secret for ${serverName}`);
		} catch (error) {
			logger.warn("Failed to resolve MCP webhook secret reference", {
				path: `mcp:${serverName}`,
				error: errorMessage(error),
			});
			this.#stopEvent(key, subscription, false);
			return;
		}
		if (
			subscription.controller.signal.aborted ||
			!this.#activeEvents.has(key) ||
			this.#connections.get(serverName) !== connection
		) {
			return;
		}
		if (!secret) {
			const variable = describeConfigEnvReference(reference)?.variable ?? reference;
			const reason = `Environment variable "${variable}" for MCP event "${requested.name}" on server "${serverName}" is unset or empty.`;
			this.#eventSubscriptionFailures.set(key, reason);
			logger.warn("MCP event subscription failed", {
				path: `mcp:${serverName}`,
				event: requested.name,
				environmentVariable: variable,
				reason,
			});
			this.#stopEvent(key, subscription, false);
			return;
		}
		this.#eventSubscriptionFailures.delete(key);
		// A rejected callback has no remote registration. Leave a failed
		// diagnostic, never a phantom active feed that cannot receive events.
		const refuseCallback = (reason: string): void => {
			logger.error(reason, { path: `mcp:${serverName}` });
			this.#eventSubscriptionFailures.set(key, reason);
			this.#stopEvent(key, subscription, false);
		};
		let callback: URL;
		try {
			callback = new URL(webhook.callbackUrl);
		} catch {
			refuseCallback("MCP webhook callback URL is invalid");
			return;
		}
		if (
			callback.protocol !== "https:" ||
			callback.username !== "" ||
			callback.password !== "" ||
			callback.hash !== ""
		) {
			refuseCallback("MCP webhook callback must use HTTPS without embedded credentials or a fragment");
			return;
		}
		const path = callback.pathname;
		// Same-subscription refresh may reuse its existing callback path.
		// The registry is keyed by scoped id, never the raw remote id.
		const ownRegistrationKey = subscription.webhookId
			? webhookRegistrationKey(path, subscription.webhookId)
			: undefined;
		if (
			[...this.#webhookRegistrations].some(
				([registrationKey, registration]) =>
					registrationKey !== ownRegistrationKey && registration.callbackPath === path,
			) ||
			this.#webhookVerificationRoutes.has(path)
		) {
			refuseCallback("MCP webhook callback path must be unique within this session");
			return;
		}
		const port = webhook.listenPort;
		subscription.webhookPath = path;
		subscription.webhookPort = port;
		// A retired subscribe can finish after a different canonical event key
		// has reserved this same callback path. Only its own pending route may
		// be removed by cancellation, an RPC failure, or a successful renewal.
		const verificationRoute = { secret };
		subscription.webhookVerificationRoute = verificationRoute;
		this.#webhookVerificationRoutes.set(path, verificationRoute);
		const clearVerificationRoute = (): void => {
			if (this.#webhookVerificationRoutes.get(path) === verificationRoute) {
				this.#webhookVerificationRoutes.delete(path);
			}
			if (subscription.webhookVerificationRoute === verificationRoute) {
				subscription.webhookVerificationRoute = undefined;
			}
		};
		try {
			if (!this.#webhookHosts.has(port)) {
				this.#webhookHosts.set(port, startMCPWebhookHost(this.#webhookReceiver, port));
			}
			const result = await subscribeToEvents(
				connection,
				requested.name,
				requested.arguments ?? {},
				{ url: webhook.callbackUrl, secret },
				subscription.cursor,
				1_800_000,
				{ signal: subscription.controller.signal },
			);
			if (
				subscription.controller.signal.aborted ||
				!this.#activeEvents.has(key) ||
				this.#connections.get(serverName) !== connection
			) {
				clearVerificationRoute();
				subscription.unsubscribe = unsubscribeFromEvents(
					connection,
					requested.name,
					requested.arguments ?? {},
					webhook.callbackUrl,
				)
					.catch(error => {
						logger.warn("Failed to clean up canceled MCP webhook subscription", {
							path: `mcp:${serverName}`,
							event: requested.name,
							error: errorMessage(error),
						});
					})
					.then(() => this.#closeUnusedWebhookHost(port));
				await subscription.unsubscribe;
				return;
			}
			if (subscription.webhookId) {
				const previousKey = webhookRegistrationKey(path, subscription.webhookId);
				this.#webhookRegistrations.delete(previousKey);
				this.#webhookSubscriptions.delete(previousKey);
				this.#webhookPortById.delete(previousKey);
			}
			subscription.webhookId = result.id;
			// Remote ids are unique only within the issuing server; the verified
			// callback path names the owner inside this shared local receiver.
			const registrationKey = webhookRegistrationKey(path, result.id);
			this.#webhookRegistrations.set(registrationKey, { secret, name: requested.name, callbackPath: path });
			this.#webhookSubscriptions.set(registrationKey, { serverName, key });
			this.#webhookPortById.set(registrationKey, port);
			clearVerificationRoute();
			if (result.truncated) {
				await this.#recordEventControl(serverName, key, {
					type: "gap",
					messageId: `subscribe:${key}:${result.cursor ?? "null"}`,
					cursor: result.cursor ?? null,
				});
			}
			// A stop during durable gap acceptance must not commit the old watermark.
			if (
				subscription.controller.signal.aborted ||
				this.#activeEvents.get(key) !== subscription ||
				this.#connections.get(serverName) !== connection
			)
				return;
			await this.#recordEventCursor(subscription, result.cursor ?? null);
			if (
				subscription.controller.signal.aborted ||
				!this.#activeEvents.has(key) ||
				this.#connections.get(serverName) !== connection
			) {
				return;
			}
			if (result.refreshBefore !== null) {
				const refreshAt = Date.parse(result.refreshBefore) - Date.now() - 60_000;
				subscription.timer = setTimeout(
					() => {
						if (
							!subscription.controller.signal.aborted &&
							this.#activeEvents.get(key) === subscription &&
							this.#connections.get(serverName) === connection
						) {
							subscription.lifecycle = this.#subscribeWebhook(
								serverName,
								connection,
								requested,
								key,
								subscription,
							);
						}
					},
					Math.max(1_000, refreshAt),
				);
			}
		} catch (error) {
			clearVerificationRoute();
			this.#closeUnusedWebhookHost(port);
			logger.warn("MCP webhook subscription failed", {
				path: `mcp:${serverName}`,
				event: requested.name,
				error: errorMessage(error),
			});
			if (
				!subscription.controller.signal.aborted &&
				this.#activeEvents.has(key) &&
				this.#connections.get(serverName) === connection &&
				subscription.webhookId
			) {
				this.#scheduleWebhookRetry(serverName, connection, requested, key, subscription);
			} else {
				this.#stopEvent(key, subscription);
			}
		}
	}
	#scheduleWebhookRetry(
		serverName: string,
		connection: MCPServerConnection,
		requested: MCPServerEventSubscriptionConfig,
		key: string,
		subscription: ActiveMCPEventSubscription,
	): void {
		if (
			subscription.controller.signal.aborted ||
			!this.#activeEvents.has(key) ||
			this.#connections.get(serverName) !== connection
		)
			return;
		subscription.timer = setTimeout(() => {
			if (
				!subscription.controller.signal.aborted &&
				this.#activeEvents.get(key) === subscription &&
				this.#connections.get(serverName) === connection
			) {
				subscription.lifecycle = this.#subscribeWebhook(serverName, connection, requested, key, subscription);
			}
		}, 5_000);
	}

	async #refreshEventDescriptors(serverName: string): Promise<void> {
		const connection = this.#connections.get(serverName);
		const config = this.#serverConfigs.get(serverName);
		if (!connection || !config?.events || !this.#onEvent) return;
		await this.#startConfiguredEvents(serverName, connection, config.events);
	}

	async #recordEventCursor(subscription: ActiveMCPEventSubscription, cursor: string | null): Promise<void> {
		const handler = this.#onEventCursor;
		if (!handler) throw new Error("MCP event cursor callback is not configured");
		await this.#withEventCallback(subscription.serverName, () =>
			handler(subscription.serverName, subscription.key, cursor),
		);
		subscription.cursor = cursor;
	}

	async #recordEventControl(
		serverName: string,
		key: string,
		control: MCPWebhookControl,
	): Promise<"queued" | "duplicate"> {
		const handler = this.#onEventControl;
		if (!handler) throw new Error("MCP event control callback is not configured");
		const subscription = this.#activeEvents.get(key);
		const outcome = await (subscription
			? this.#withEventCallback(serverName, () => handler(serverName, key, control))
			: handler(serverName, key, control));
		return outcome === "duplicate" ? "duplicate" : "queued";
	}

	#eventKey(serverName: string, subscription: MCPServerEventSubscriptionConfig): string {
		return `${serverName}\0${subscription.name}\0${JSON.stringify(subscription.arguments ?? {})}`;
	}
	async #deliverEvent(
		serverName: string,
		key: string,
		subscription: ActiveMCPEventSubscription,
		event: MCPEventOccurrence,
		cursor?: string | null,
		commitOccurrenceCursor = true,
	): Promise<boolean> {
		if (subscription.controller.signal.aborted || this.#activeEvents.get(key) !== subscription) return false;
		if (!isMCPEventOccurrence(event) || event.name !== subscription.config?.name) {
			logger.warn("Skipping invalid MCP event occurrence", {
				path: `mcp:${serverName}`,
				event: (event as unknown as Record<string, unknown>)?.name,
			});
			return false;
		}
		if (!this.#onEvent) throw new Error("MCP event callback is not configured");
		const hasEventCursor = event.cursor !== undefined || cursor !== undefined;
		const eventCursor =
			event.cursor !== undefined ? event.cursor : cursor !== undefined ? cursor : subscription.cursor;
		if (subscription.seen.has(event.eventId)) return false;
		const deliveryEvent = { ...event, cursor: eventCursor };
		const outcome = await this.#withEventCallback(serverName, () => this.#onEvent!(serverName, deliveryEvent, key));
		// An in-flight handler may settle after stop or replacement. Its cursor must stay replayable.
		if (subscription.controller.signal.aborted || this.#activeEvents.get(key) !== subscription) {
			// Delivery already reached the owning journal. Keep the accepted/duplicate
			// acknowledgement honest even though the stopped cursor must not advance.
			return outcome !== "duplicate";
		}
		if (commitOccurrenceCursor && hasEventCursor) await this.#recordEventCursor(subscription, eventCursor);
		subscription.seen.add(event.eventId);
		if (subscription.seen.size > 10_000) subscription.seen.delete(subscription.seen.values().next().value!);
		return outcome !== "duplicate";
	}
	async #pollEventLoop(
		serverName: string,
		connection: MCPServerConnection,
		requested: MCPServerEventSubscriptionConfig,
		key: string,
		subscription: ActiveMCPEventSubscription,
	): Promise<void> {
		const isCurrent = () => !subscription.controller.signal.aborted && this.#activeEvents.get(key) === subscription;
		while (isCurrent()) {
			const previousCursor = subscription.cursor;
			try {
				const result = await pollEvents(connection, requested.name, requested.arguments ?? {}, previousCursor, {
					signal: subscription.controller.signal,
				});
				for (const event of result.events) {
					if (!isCurrent()) return;
					await this.#deliverEvent(serverName, key, subscription, event, undefined, false);
				}
				// Stopping while an occurrence is being persisted must not acknowledge the
				// rest of its page: those undelivered events must remain replayable.
				if (!isCurrent()) return;
				if (result.truncated) {
					await this.#recordEventControl(serverName, key, {
						type: "gap",
						messageId: `poll:${key}:${result.cursor ?? "null"}`,
						cursor: result.cursor ?? null,
					});
				}
				if (!isCurrent()) return;
				await this.#recordEventCursor(subscription, result.cursor ?? null);
				if (result.hasMore) continue;
				const delay = Math.max(1_000, Number.isFinite(result.nextPollMs) ? result.nextPollMs! : 30_000);
				await waitForMCPEventDelay(delay, subscription.controller.signal, timer => {
					subscription.timer = timer;
				});
				subscription.timer = undefined;
			} catch (error) {
				if (subscription.controller.signal.aborted) continue;
				const code = mcpErrorCode(error);
				if (code === -32024) {
					this.#stopEvent(key, subscription);
				} else if ([-32023, -32026, -32011, -32012, -32015].includes(code ?? 0)) {
					this.#stopEvent(key, subscription);
					void this.#refreshEventDescriptors(serverName);
				} else {
					logger.warn("MCP event poll failed", {
						path: `mcp:${serverName}`,
						event: requested.name,
						error: errorMessage(error),
					});
					await waitForMCPEventDelay(5_000, subscription.controller.signal, timer => {
						subscription.timer = timer;
					});
					subscription.timer = undefined;
				}
			}
		}
	}

	#startEventStream(
		serverName: string,
		connection: MCPServerConnection,
		requested: MCPServerEventSubscriptionConfig,
		key: string,
		subscription: ActiveMCPEventSubscription,
	): void {
		const streamRequest = connection.transport.streamRequest;
		if (!streamRequest) {
			this.#stopEvent(key, subscription, false);
			logger.warn("Configured MCP event push mode is unsupported by this transport", {
				path: `mcp:${serverName}`,
				event: requested.name,
			});
			return;
		}
		const isCurrent = () => !subscription.controller.signal.aborted && this.#activeEvents.get(key) === subscription;
		let streamId: string | number | undefined;
		subscription.streamProcessing = Promise.resolve();
		subscription.streamFailed = false;
		const stream = streamRequest.call(
			connection.transport,
			"events/stream",
			{ name: requested.name, arguments: requested.arguments ?? {}, cursor: subscription.cursor },
			notification => {
				if (!("method" in notification)) return;
				const params = notification.params;
				const value = params && typeof params === "object" ? (params as Record<string, unknown>) : undefined;
				const metadata = value?._meta as Record<string, unknown> | undefined;
				const notificationId = metadata?.["io.modelcontextprotocol/subscriptionId"];
				if (streamId === undefined || notificationId !== streamId) {
					if (notification.method === "notifications/events/list_changed" && notificationId === undefined) {
						this.#handleServerNotification(serverName, notification.method, params);
					}
					return;
				}
				if (!notification.method.startsWith("notifications/events/")) return;
				this.#armStreamHeartbeat(subscription);
				subscription.streamProcessing = subscription
					.streamProcessing!.then(async () => {
						if (subscription.streamFailed || !isCurrent()) return;
						if (!value) throw new Error("MCP event stream frame has no params");
						const rawCursor = value.cursor;
						if (rawCursor !== undefined && rawCursor !== null && typeof rawCursor !== "string") {
							throw new Error("MCP event stream frame has an invalid cursor");
						}
						const cursor = rawCursor === undefined ? undefined : rawCursor;
						const controlMessageId = `push:${key}:${notification.method}:${cursor ?? "null"}:${String((value.error as { code?: unknown } | undefined)?.code ?? "")}`;
						if (notification.method === "notifications/events/event") {
							if (!isMCPEventOccurrence(value) || value.name !== requested.name) {
								// Throwing here would cancel the stream and reopen it at the same cursor; the server would
								// resend this frame and the subscription would never move past it. Drop it as poll mode does.
								logger.warn("Skipping invalid MCP event occurrence", {
									path: `mcp:${serverName}`,
									event: value.name,
								});
								if (cursor !== undefined && isCurrent()) await this.#recordEventCursor(subscription, cursor);
								return;
							}
							await this.#deliverEvent(serverName, key, subscription, value, cursor);
						} else if (
							notification.method === "notifications/events/active" ||
							notification.method === "notifications/events/heartbeat"
						) {
							if (notification.method === "notifications/events/active" && value.truncated === true) {
								await this.#recordEventControl(serverName, key, {
									type: "gap",
									messageId: controlMessageId,
									...(cursor !== undefined ? { cursor } : {}),
								});
							}
							if (cursor !== undefined && isCurrent()) await this.#recordEventCursor(subscription, cursor);
						} else if (notification.method === "notifications/events/gap") {
							await this.#recordEventControl(serverName, key, {
								type: "gap",
								messageId: controlMessageId,
								...(cursor !== undefined ? { cursor } : {}),
							});
							if (cursor !== undefined && isCurrent()) await this.#recordEventCursor(subscription, cursor);
						} else if (notification.method === "notifications/events/error") {
							const error = value.error as { code?: unknown } | undefined;
							logger.warn("MCP event stream reported a transient error", {
								path: `mcp:${serverName}`,
								event: requested.name,
								code: typeof error?.code === "number" ? error.code : undefined,
							});
						} else if (notification.method === "notifications/events/list_changed") {
							await this.#refreshEventDescriptors(serverName);
						} else if (notification.method === "notifications/events/terminated") {
							const error = value.error as
								| { code?: number; message?: string; data?: Record<string, unknown> }
								| undefined;
							const code = error?.code;
							await this.#recordEventControl(serverName, key, {
								type: "terminated",
								messageId: controlMessageId,
								error: {
									code: typeof code === "number" ? code : 0,
									message: typeof error?.message === "string" ? error.message : "MCP event stream terminated",
									...(error?.data ? { data: error.data } : {}),
								},
							});
							// A terminated control may finish after a user stop; never silently
							// revive a subscription that shutdown already removed.
							if (!isCurrent()) return;
							this.#stopEvent(key, subscription, false);
							if (code !== -32024 && [-32023, -32026, -32011, -32012, -32015].includes(code ?? 0)) {
								void this.#refreshEventDescriptors(serverName);
							}
						}
					})
					.catch(error => {
						subscription.streamFailed = true;
						logger.warn("Failed to persist MCP event stream frame", {
							path: `mcp:${serverName}`,
							event: requested.name,
							error: errorMessage(error),
						});
						subscription.stream?.cancel();
					});
			},
			{
				signal: subscription.controller.signal,
				timeoutMs: 0,
				onRequestId: id => {
					streamId = id;
				},
			},
		);
		subscription.stream = stream;
		this.#armStreamHeartbeat(subscription);
		const finish = async (error?: unknown): Promise<void> => {
			await subscription.streamProcessing;
			if (subscription.controller.signal.aborted) return;
			const code = error === undefined ? undefined : mcpErrorCode(error);
			if (code === -32024) {
				this.#stopEvent(key, subscription);
				return;
			}
			if (code !== undefined && [-32023, -32026, -32011, -32012, -32015].includes(code)) {
				this.#stopEvent(key, subscription, false);
				void this.#refreshEventDescriptors(serverName);
				return;
			}
			if (error !== undefined) {
				logger.warn("MCP event stream ended", {
					path: `mcp:${serverName}`,
					event: requested.name,
					error: errorMessage(error),
				});
			}
			this.#scheduleStreamRestart(serverName, connection, requested, key, subscription);
		};
		void stream.done.then(
			() => finish(),
			error => finish(error),
		);
	}
	#armStreamHeartbeat(subscription: ActiveMCPEventSubscription): void {
		clearTimeout(subscription.timer);
		subscription.timer = setTimeout(() => {
			if (!subscription.controller.signal.aborted) subscription.stream?.cancel();
		}, MCP_EVENT_STREAM_HEARTBEAT_TIMEOUT_MS);
	}

	#scheduleStreamRestart(
		serverName: string,
		connection: MCPServerConnection,
		requested: MCPServerEventSubscriptionConfig,
		key: string,
		subscription: ActiveMCPEventSubscription,
	): void {
		if (subscription.controller.signal.aborted || !this.#activeEvents.has(key)) return;
		clearTimeout(subscription.timer);
		subscription.timer = setTimeout(() => {
			if (!subscription.controller.signal.aborted && this.#activeEvents.has(key)) {
				this.#startEventStream(serverName, connection, requested, key, subscription);
			}
		}, 5_000);
	}
	#stopEvent(key: string, subscription: ActiveMCPEventSubscription, unsubscribeWebhook = true): void {
		if (this.#activeEvents.get(key) !== subscription) return;
		this.#activeEvents.delete(key);
		clearTimeout(subscription.timer);
		subscription.controller.abort();
		subscription.stream?.cancel();
		const id = subscription.webhookId;
		const port = subscription.webhookPort;
		if (
			subscription.webhookPath &&
			subscription.webhookVerificationRoute &&
			this.#webhookVerificationRoutes.get(subscription.webhookPath) === subscription.webhookVerificationRoute
		) {
			this.#webhookVerificationRoutes.delete(subscription.webhookPath);
		}
		subscription.webhookVerificationRoute = undefined;
		if (id && subscription.webhookPath) {
			const registrationKey = webhookRegistrationKey(subscription.webhookPath, id);
			this.#webhookRegistrations.delete(registrationKey);
			this.#webhookSubscriptions.delete(registrationKey);
			this.#webhookPortById.delete(registrationKey);
		}
		const closeHost = port === undefined ? undefined : () => this.#closeUnusedWebhookHost(port);
		if (id && unsubscribeWebhook && subscription.connection && subscription.config?.webhook) {
			subscription.unsubscribe = unsubscribeFromEvents(
				subscription.connection,
				subscription.config.name,
				subscription.config.arguments ?? {},
				subscription.config.webhook.callbackUrl,
			)
				.catch(error => {
					logger.warn("Failed to unsubscribe MCP webhook", {
						path: `mcp:${subscription.connection?.name ?? "unknown"}`,
						event: subscription.config?.name,
						error: errorMessage(error),
					});
				})
				.then(closeHost);
		} else if (closeHost) {
			subscription.unsubscribe = closeHost();
		}
	}

	async #closeUnusedWebhookHost(port: number): Promise<void> {
		if (
			[...this.#webhookPortById.values()].includes(port) ||
			[...this.#activeEvents.values()].some(subscription => subscription.webhookPort === port)
		)
			return;
		const host = this.#webhookHosts.get(port);
		if (!host) return;
		this.#webhookHosts.delete(port);
		await host.close();
	}

	/**
	 * Set a callback to fire when any server's tools change.
	 */
	setOnToolsChanged(handler: (tools: CustomTool<TSchema, MCPToolDetails>[]) => void): void {
		this.#onToolsChanged = handler;
	}

	/**
	 * Set a callback to fire when any server's resources change.
	 */
	setOnResourcesChanged(handler: (serverName: string, uri: string) => void): void {
		this.#onResourcesChanged = handler;
	}

	/**
	 * Set a callback to fire when any server's prompts change.
	 */
	setOnPromptsChanged(handler: (serverName: string) => void): void {
		this.#onPromptsChanged = handler;
		// Fire immediately for servers that already have prompts loaded
		for (const [name, connection] of this.#connections) {
			if (connection.prompts?.length) {
				handler(name);
			}
		}
	}

	#subscribeAndTrack(name: string, connection: MCPServerConnection, uris: string[], notificationEpoch: number): void {
		void subscribeToResources(connection, uris)
			.then(() => {
				const action = resolveSubscriptionPostAction(
					this.#notificationsEnabled,
					this.#notificationsEpoch,
					notificationEpoch,
				);
				if (action === "rollback") {
					void unsubscribeFromResources(connection, uris).catch(error => {
						logger.debug("Failed to rollback stale MCP resource subscription", {
							path: `mcp:${name}`,
							error,
						});
					});
					return;
				}
				if (action === "ignore") {
					return;
				}
				this.#subscribedResources.set(name, new Set(uris));
			})
			.catch(error => {
				logger.debug("Failed to subscribe to MCP resources", { path: `mcp:${name}`, error });
			});
	}

	setNotificationsEnabled(enabled: boolean): void {
		const wasEnabled = this.#notificationsEnabled;
		this.#notificationsEnabled = enabled;
		if (enabled === wasEnabled) return;

		this.#notificationsEpoch += 1;
		const notificationEpoch = this.#notificationsEpoch;

		if (enabled) {
			// Subscribe to all connected servers that support it
			for (const [name, connection] of this.#connections) {
				if (connection.capabilities.resources?.subscribe && connection.resources) {
					const uris = connection.resources.map(r => r.uri);
					this.#subscribeAndTrack(name, connection, uris, notificationEpoch);
				}
			}
			return;
		}

		// Unsubscribe from all servers
		for (const [name, connection] of this.#connections) {
			const uris = this.#subscribedResources.get(name);
			if (uris && uris.size > 0) {
				void unsubscribeFromResources(connection, Array.from(uris)).catch(error => {
					logger.debug("Failed to unsubscribe MCP resources", { path: `mcp:${name}`, error });
				});
			}
		}
		this.#subscribedResources.clear();
	}

	/**
	 * Set the auth storage for resolving OAuth credentials.
	 */
	setAuthStorage(authStorage: AuthStorage): void {
		this.#authStorage = authStorage;
	}

	/** True when `name` is owned by the run-only `--mcp-config` file for this manager. */
	isRuntimeServer(name: string): boolean {
		return (
			(this.#runtimeConfig !== undefined && Object.hasOwn(this.#runtimeConfig.configs, name)) ||
			this.getSource(name)?.provider === "runtime"
		);
	}

	/** Return the retained run-only server entry for `name`, if configured via `--mcp-config`. */
	getRuntimeServer(name: string): { config: MCPServerConfig; source: SourceMeta } | undefined {
		if (!this.#runtimeConfig || !Object.hasOwn(this.#runtimeConfig.configs, name)) return undefined;
		return {
			config: this.#runtimeConfig.configs[name],
			source: {
				provider: "runtime",
				providerName: "Run-only MCP configuration",
				path: this.#runtimeConfig.path,
				level: "user",
			},
		};
	}

	/**
	 * Load and merge profile + run-only MCP configs without connecting or mutating live servers.
	 * Shared by `discoverAndConnect` and `validateDiscovery` so reload validates before teardown.
	 */
	async #resolveDiscoveryConfigs(options?: MCPDiscoverOptions): Promise<{
		configs: Record<string, MCPServerConfig>;
		sources: Record<string, SourceMeta>;
		exaApiKeys: string[];
		warnings: string[];
	}> {
		const hasExplicitRuntime = options !== undefined && "runtimeConfig" in options;
		let loadedConfigs: LoadMCPConfigsResult;
		try {
			loadedConfigs = await loadAllMCPConfigs(this.cwd, {
				filterExa: options?.filterExa,
				filterBrowser: options?.filterBrowser,
				agentDir: options?.agentDir,
			});
		} catch (error) {
			const message = errorMessage(error);
			options?.onStatus?.({ type: "failed", serverName: MCP_CONFIG_STATUS_LABEL, error: message });
			throw error;
		}
		const effectiveRuntime = hasExplicitRuntime ? options.runtimeConfig : this.#runtimeConfig;
		// On reload (reusing the retained run-only config without an explicit startup override),
		// respect `disabledServers` so `/mcp disable <name>` survives `/mcp reload`.
		const disabledServers = loadedConfigs.disabledServers;
		const runtimeForMerge =
			effectiveRuntime && !hasExplicitRuntime && disabledServers && disabledServers.size > 0
				? {
						path: effectiveRuntime.path,
						configs: Object.fromEntries(
							Object.entries(effectiveRuntime.configs).filter(([name]) => !disabledServers.has(name)),
						),
					}
				: effectiveRuntime;
		const { configs, sources } = mergeRuntimeMCPConfig(loadedConfigs.configs, loadedConfigs.sources, runtimeForMerge);
		return {
			configs,
			sources,
			exaApiKeys: loadedConfigs.exaApiKeys,
			warnings: loadedConfigs.warnings,
		};
	}

	/**
	 * Validate MCP discovery and run-only name collisions before a destructive reload disconnects
	 * currently healthy servers.
	 */
	async validateDiscovery(options?: MCPDiscoverOptions): Promise<void> {
		await this.#resolveDiscoveryConfigs(options);
	}

	/**
	 * Discover and connect to every MCP server the capability system reports.
	 * Returns tools and any connection errors.
	 */
	async discoverAndConnect(options?: MCPDiscoverOptions): Promise<MCPLoadResult> {
		const { configs, sources, exaApiKeys, warnings } = await this.#resolveDiscoveryConfigs(options);
		if (options && "runtimeConfig" in options) {
			this.#runtimeConfig = options.runtimeConfig;
		}
		const result = await this.connectServers(configs, sources, options?.onStatus);
		result.exaApiKeys = exaApiKeys;
		// AFTER `connectServers`, not before: its `connecting` event resets the
		// subscriber's failed-server map, so a warning emitted first is wiped
		// before anyone renders it.
		//
		// A config the loader could not read produces no server name at all, so
		// the per-server failure path above can never speak for it and the boot
		// health zone would report a clean start with the user's servers simply
		// gone. Reported under the same pseudo-server label the whole-load
		// failure already uses.
		for (const warning of warnings) {
			this.#lastErrors.set(MCP_CONFIG_STATUS_LABEL, warning);
			options?.onStatus?.({ type: "failed", serverName: MCP_CONFIG_STATUS_LABEL, error: warning });
		}
		return result;
	}

	/**
	 * Connect to specific MCP servers.
	 * Connections are made in parallel for faster startup.
	 */
	async connectServers(
		configs: Record<string, MCPServerConfig>,
		sources: Record<string, SourceMeta>,
		onStatus?: (event: McpConnectionStatusEvent) => void,
		startupTimeoutMs?: number,
	): Promise<MCPLoadResult> {
		// A NEW connection started after teardown increments #epoch would capture
		// that new epoch and escape the stale-start guard. Refuse admission until
		// every overlapping bulk teardown has finished closing its snapshot.
		if (this.#bulkDisconnectCount > 0) {
			throw new Error("MCP connect refused: bulk disconnect is in progress");
		}
		// A startup batch captures the teardown epoch before asynchronous
		// initialization and optional cached-tool reads may yield.
		const startupEpoch = this.#epoch;
		type ConnectionTask = {
			name: string;
			config: MCPServerConfig;
			tracked: TrackedPromise<ToolLoadResult>;
			toolsPromise: Promise<ToolLoadResult>;
		};

		const errors = new Map<string, string>();
		const connectedServers = new Set<string>();
		const allTools: CustomTool<TSchema, MCPToolDetails>[] = [];
		const reportedErrors = new Set<string>();
		let allowBackgroundLogging = false;
		const statusServerNames: string[] = [];
		const validationFailures: Array<{ name: string; message: string }> = [];

		// Prepare connection tasks
		const connectionTasks: ConnectionTask[] = [];

		for (const [name, config] of Object.entries(configs)) {
			// A closing transport is still in #connections until DELETE resolves.
			// Never report it as a fresh successful explicit connection.
			if (this.#activeDisconnects.has(name)) {
				const message = `MCP server "${name}" disconnect is in progress`;
				errors.set(name, message);
				validationFailures.push({ name, message });
				reportedErrors.add(name);
				statusServerNames.push(name);
				continue;
			}
			if (sources[name]) {
				this.#sources.set(name, sources[name]);
				const existing = this.#connections.get(name);
				if (existing) {
					existing._source = sources[name];
				}
			}

			// Skip if already connected
			if (this.#connections.has(name)) {
				connectedServers.add(name);
				continue;
			}

			if (
				this.#pendingConnections.has(name) ||
				this.#pendingToolLoads.has(name) ||
				this.#pendingReconnections.has(name)
			) {
				continue;
			}

			statusServerNames.push(name);

			// Validate config
			const validationErrors = validateServerConfig(name, config);
			if (validationErrors.length > 0) {
				const message = validationErrors.join("; ");
				errors.set(name, message);
				validationFailures.push({ name, message });
				reportedErrors.add(name);
				continue;
			}

			// Save config early so reconnection works even if the initial connect times out
			// and falls back to cached/deferred tools.
			this.#serverConfigs.set(name, config);
			// Bulk disconnect invalidates every pending initial handshake, even
			// while another connected server's close is still being awaited.
			const initialConnectionEpoch = this.#epoch;
			const connectAbort = new AbortController();
			this.#pendingConnectControllers.set(name, connectAbort);

			// Resolve auth config before connecting, but do so per-server in parallel.
			const connectionPromise = this.#openConnection(name, config, connectAbort.signal).then(
				connection => {
					// Initial handshake completion is NOT permission to re-enroll
					// after an explicit disconnect revoked this exact pending
					// attempt. Otherwise a late success resurrects #serverConfigs,
					// starts events and leaves the transport untracked/unclosable.
					if (
						this.#pendingConnections.get(name) !== connectionPromise ||
						!this.#serverConfigs.has(name) ||
						this.#epoch !== initialConnectionEpoch
					) {
						closeTransportDetached(connection.transport, name, "initial-connect-revoked");
						throw new Error("MCP initial connection was withdrawn before completion");
					}
					// Store original config (without resolved tokens) to keep
					// cache keys stable and avoid leaking rotating credentials.
					connection.config = config;
					this.#serverConfigs.set(name, config);
					if (config.events) void this.#startConfiguredEvents(name, connection, config.events);
					if (sources[name]) {
						connection._source = sources[name];
					}
					if (this.#pendingConnections.get(name) === connectionPromise) {
						this.#pendingConnections.delete(name);
						this.#connections.set(name, connection);
					}

					this.#wireTransport(name, config, connection);

					return connection;
				},
				error => {
					if (this.#pendingConnections.get(name) === connectionPromise) {
						this.#pendingConnections.delete(name);
					}
					throw error;
				},
			);
			this.#pendingConnections.set(name, connectionPromise);

			const toolsPromise = connectionPromise.then(async connection => {
				const serverTools = await listTools(connection, { signal: connectAbort.signal });
				return { connection, serverTools };
			});
			this.#pendingToolLoads.set(name, toolsPromise);

			const tracked = trackPromise(toolsPromise);
			connectionTasks.push({ name, config, tracked, toolsPromise });

			void toolsPromise
				.then(async ({ connection, serverTools }) => {
					if (this.#pendingConnectControllers.get(name) === connectAbort) {
						this.#pendingConnectControllers.delete(name);
					}
					if (this.#pendingToolLoads.get(name) !== toolsPromise) return;
					this.#pendingToolLoads.delete(name);
					// A newer refresh owns the tool catalog, but the original
					// handshake still owns connection-status and resource/prompt setup.
					if (!this.#supersededInitialToolLoads.has(toolsPromise)) {
						const reconnect = () => this.reconnectServer(name);
						const customTools = MCPTool.fromTools(connection, serverTools, reconnect);
						this.#replaceServerTools(name, customTools);
						this.#onToolsChanged?.(this.#tools);
						void this.toolCache?.set(name, config, serverTools);
					}

					this.#readyConnections.add(connection);
					this.#lastErrors.delete(name);
					onStatus?.({ type: "connected", serverName: name });
					await this.#loadServerResourcesAndPrompts(name, connection);
				})
				.catch(error => {
					if (this.#pendingConnectControllers.get(name) === connectAbort) {
						this.#pendingConnectControllers.delete(name);
					}
					if (this.#pendingToolLoads.get(name) !== toolsPromise) return;
					this.#pendingToolLoads.delete(name);
					if (this.#pendingReconnections.has(name)) {
						// Transport closed mid-tools/list and automatic reconnect is already in flight;
						// `#doReconnect` emits the final connected/failed status once recovery settles.
						return;
					}
					if (this.#supersededInitialToolLoads.has(toolsPromise)) {
						// The newer refresh owns the final tool list. If the initial
						// request fails, keep its live handshake status pending until
						// the queued replacement finishes instead of reporting stale
						// failure or leaving the session stuck at "connecting".
						void connectionPromise
							.then(connection => {
								const settleRecovery = async (recoveryError?: unknown): Promise<void> => {
									if (
										this.#connections.get(name) !== connection ||
										this.#retiredToolConnections.has(connection)
									) {
										return;
									}
									if (connection.tools !== undefined) {
										this.#readyConnections.add(connection);
										this.#lastErrors.delete(name);
										onStatus?.({ type: "connected", serverName: name });
										await this.#loadServerResourcesAndPrompts(name, connection);
									} else {
										const message = errorMessage(recoveryError ?? error);
										this.#lastErrors.set(name, message);
										onStatus?.({
											type: "failed",
											serverName: name,
											error: message,
											foreign: this.#isForeignServer(name),
										});
									}
								};
								const refresh = this.#pendingToolRefreshes.get(name);
								const finished =
									refresh && refresh.connection === connection
										? refresh.promise.then(
												() => settleRecovery(),
												recoveryError => settleRecovery(recoveryError),
											)
										: settleRecovery();
								void finished.catch(recoveryError => {
									logger.warn("MCP superseded startup status recovery failed", {
										path: `mcp:${name}`,
										error: errorMessage(recoveryError),
									});
								});
							})
							.catch(() => {
								// No handshake to recover after connection failure.
							});
						return;
					}
					const message = errorMessage(error);
					this.#lastErrors.set(name, message);
					onStatus?.({ type: "failed", serverName: name, error: message, foreign: this.#isForeignServer(name) });
					if (!allowBackgroundLogging || reportedErrors.has(name)) return;
					logger.error("MCP tool load failed", { path: `mcp:${name}`, error: message });
				});
		}

		// Notify about servers we're connecting to, including configs that fail fast.
		if (statusServerNames.length > 0 && onStatus) {
			onStatus({ type: "connecting", serverNames: statusServerNames });
			for (const { name, message } of validationFailures) {
				this.#lastErrors.set(name, message);
				onStatus({ type: "failed", serverName: name, error: message, foreign: this.#isForeignServer(name) });
			}
		}

		if (connectionTasks.length > 0) {
			const waitMs =
				startupTimeoutMs !== undefined && Number.isFinite(startupTimeoutMs) && startupTimeoutMs >= 0
					? startupTimeoutMs
					: STARTUP_TOOL_WAIT_MS;
			await settleWithin(Promise.allSettled(connectionTasks.map(task => task.tracked.promise)), waitMs, undefined);

			const cachedTools = new Map<string, MCPToolDefinition[]>();
			const pendingTasks = connectionTasks.filter(task => task.tracked.status === "pending");

			if (pendingTasks.length > 0 && this.toolCache) {
				await Promise.all(
					pendingTasks.map(async task => {
						const cached = await this.toolCache?.get(task.name, task.config);
						if (cached) {
							cachedTools.set(task.name, cached);
						}
					}),
				);
			}

			// Pending tasks without cached tools used to be awaited synchronously here,
			// which gated the entire UI on the slowest server's per-request timeout
			// (issue #2100: a single unresponsive MCP server blocked startup for the
			// full 30 s `VEYYON_MCP_TIMEOUT_MS`). Leave them in flight — the background
			// `void toolsPromise.then(...)` chain above registers their tools and
			// fires `#onToolsChanged` once the connect finishes, or logs the failure
			// after `allowBackgroundLogging` flips below.

			for (const task of connectionTasks) {
				const { name } = task;
				// A later live refresh owns this catalog, but the original
				// transport is still connected and belongs in the startup summary.
				if (this.#supersededInitialToolLoads.has(task.toolsPromise)) {
					const live = this.#connections.get(name);
					// The newer refresh may already have published, but an explicit
					// disconnect can retire that connection before this startup
					// aggregator runs. Never re-expose tools after retirement.
					if (live && !this.#retiredToolConnections.has(live)) {
						connectedServers.add(name);
						for (const tool of this.#tools) {
							if (tool.mcpServerName === name) allTools.push(tool);
						}
					}
					continue;
				}
				if (task.tracked.status === "fulfilled") {
					const value = task.tracked.value;
					if (!value) continue;
					const { connection, serverTools } = value;
					if (
						this.#connections.get(name) !== connection ||
						this.#activeDisconnects.has(name) ||
						this.#retiredToolConnections.has(connection)
					)
						continue;
					this.#readyConnections.add(connection);
					connectedServers.add(name);
					const reconnect = () => this.reconnectServer(name);
					const mcpTools = MCPTool.fromTools(connection, connection.tools ?? serverTools, reconnect);
					for (let ti = 0; ti < mcpTools.length; ti++) allTools.push(mcpTools[ti]!);
				} else if (task.tracked.status === "rejected") {
					const live = this.#connections.get(name);
					if (
						live &&
						!this.#activeDisconnects.has(name) &&
						!this.#retiredToolConnections.has(live) &&
						this.#readyConnections.has(live)
					) {
						connectedServers.add(name);
						for (const tool of this.#tools) {
							if (tool.mcpServerName === name) allTools.push(tool);
						}
					} else if (!this.#pendingReconnections.has(name)) {
						const message = errorMessage(task.tracked.reason);
						errors.set(name, message);
						reportedErrors.add(name);
					}
				} else {
					const cached = cachedTools.get(name);
					// A revoked pending load must not be resurrected from cache.
					if (
						cached &&
						this.#pendingToolLoads.get(name) === task.toolsPromise &&
						this.#serverConfigs.has(name) &&
						!this.#activeDisconnects.has(name)
					) {
						const source = this.#sources.get(name);
						const reconnect = () => this.reconnectServer(name);
						const deferred = DeferredMCPTool.fromTools(
							name,
							cached,
							() => this.waitForConnection(name),
							source,
							reconnect,
						);
						for (let ti = 0; ti < deferred.length; ti++) allTools.push(deferred[ti]!);
					}
				}
			}
		}

		// A pending cached-tool lookup can finish after disconnectAll has
		// already cleared all live tools. Never republish the old fulfilled list
		// or report an already-closed startup server as still connected.
		if (this.#epoch !== startupEpoch) {
			return { tools: [], errors, connectedServers: [], exaApiKeys: [] };
		}
		// Existing connections added before another task awaited cache can also
		// have been explicitly retired without changing the bulk epoch.
		for (const name of connectedServers) {
			if (!this.#connections.has(name) || this.#activeDisconnects.has(name)) connectedServers.delete(name);
		}

		// This call can include only a new subset of servers. Its allTools
		// array contains only this batch, while #tools also owns tools from
		// previously connected peers. Replacing the entire registry would
		// silently drop every peer not in the current connection request (and
		// an already-connected-only request would empty it).
		//
		// Replace exact server owners represented in the current batch, while
		// preserving other peers and any already-published background tools.
		// Server ownership comes from MCPTool / DeferredMCPTool metadata, not
		// the sanitized name prefix (which is not collision-free).
		const replacingOwners = new Set(
			allTools.map(tool => tool.mcpServerName).filter((name): name is string => name !== undefined),
		);
		const fullCatalog = this.#tools.filter(tool => !replacingOwners.has(tool.mcpServerName ?? ""));
		fullCatalog.push(...allTools);
		// Stable sort by name so the order is independent of connection completion.
		// See `sortMCPToolsByName` for the cache-stability rationale.
		sortMCPToolsByName(fullCatalog);
		this.#tools = fullCatalog;
		allowBackgroundLogging = true;

		return {
			tools: fullCatalog,
			errors,
			connectedServers: Array.from(connectedServers),
			exaApiKeys: [], // Will be populated by discoverAndConnect
		};
	}

	#replaceServerTools(name: string, tools: CustomTool<TSchema, MCPToolDetails>[]): void {
		// Both MCPTool and DeferredMCPTool carry their exact originating server.
		// Name-prefix matching would also erase a healthy sibling: "alpha"
		// owns mcp__alpha_*, but "alpha_beta" tools share that string prefix.
		this.#tools = this.#tools.filter(tool => tool.mcpServerName !== name);
		for (let ti = 0; ti < tools.length; ti++) this.#tools.push(tools[ti]!);
		// Stable sort by name so reconnect order does not perturb the array.
		// See `sortMCPToolsByName` for the cache-stability rationale.
		sortMCPToolsByName(this.#tools);
	}

	#triggerNotificationRefresh(serverName: string, kind: "tools" | "resources" | "prompts"): void {
		const refresh = (() => {
			switch (kind) {
				case "tools":
					return this.refreshServerTools(serverName);
				case "resources":
					return this.refreshServerResources(serverName);
				case "prompts":
					return this.refreshServerPrompts(serverName);
			}
		})();
		void refresh.catch(error => {
			logger.debug("Failed MCP notification refresh", { path: `mcp:${serverName}`, kind, error });
		});
	}
	#handleServerNotification(serverName: string, method: string, params: unknown): void {
		logger.debug("MCP notification received", { path: `mcp:${serverName}`, method });
		switch (method) {
			case MCPNotificationMethods.TOOLS_LIST_CHANGED:
				this.#triggerNotificationRefresh(serverName, "tools");
				break;
			case MCPNotificationMethods.RESOURCES_LIST_CHANGED:
				this.#triggerNotificationRefresh(serverName, "resources");
				break;
			case MCPNotificationMethods.RESOURCES_UPDATED: {
				const uri = (params as { uri?: string })?.uri;
				const subscribed = this.#subscribedResources.get(serverName);
				if (uri && subscribed?.has(uri)) {
					this.#onResourcesChanged?.(serverName, uri);
				}
				break;
			}
			case MCPNotificationMethods.PROMPTS_LIST_CHANGED:
				this.#triggerNotificationRefresh(serverName, "prompts");
				break;
			case "notifications/events/list_changed":
				void this.#refreshEventDescriptors(serverName);
				break;
			default:
				break;
		}

		this.#onNotification?.(serverName, method, params);
	}

	/** Handle server-to-client JSON-RPC requests (e.g. ping, roots/list). */
	async #handleServerRequest(method: string, _params: unknown): Promise<unknown> {
		switch (method) {
			case "ping":
				return {};
			case "roots/list":
				return this.#getRoots();
			default:
				throw Object.assign(
					new Error(
						`This MCP client does not implement the server-to-client request "${method}". It answers "ping" and "roots/list" only. Fix: nothing for the operator to do; the server should treat -32601 as "unsupported" and continue. If it does not, report the method name to the server's maintainer.`,
					),
					{ code: -32601 },
				);
		}
	}

	#getRoots(): { roots: Array<{ uri: string; name: string }> } {
		return {
			roots: [
				{
					uri: url.pathToFileURL(this.cwd).href,
					name: path.basename(this.cwd),
				},
			],
		};
	}

	/**
	 * Get all loaded tools.
	 */
	getTools(): CustomTool<TSchema, MCPToolDetails>[] {
		return this.#tools;
	}

	/**
	 * Get a specific connection.
	 */
	getConnection(name: string): MCPServerConnection | undefined {
		return this.#connections.get(name);
	}

	/**
	 * Get current connection status for a server.
	 */
	getConnectionStatus(name: string): "connected" | "connecting" | "disconnected" {
		if (this.#activeDisconnects.has(name)) return "disconnected";
		if (this.#connections.has(name)) return "connected";
		if (
			this.#pendingConnections.has(name) ||
			this.#pendingToolLoads.has(name) ||
			this.#pendingReconnections.has(name)
		)
			return "connecting";
		return "disconnected";
	}

	/**
	 * Startup readiness for `name`: distinguishes a transport that only answered `initialize`
	 * from one whose initial or reconnected tool load has finished publishing to `#tools`.
	 */
	getStartupReadiness(name: string): MCPServerStartupReadiness {
		const connection = this.#connections.get(name);
		if (!this.#activeDisconnects.has(name) && connection && this.#readyConnections.has(connection)) {
			return { status: "ready" };
		}
		if (
			this.#pendingConnections.has(name) ||
			this.#pendingToolLoads.has(name) ||
			this.#pendingReconnections.has(name)
		) {
			return { status: "pending" };
		}
		return {
			status: "failed",
			error: this.#lastErrors.get(name) ?? `MCP server "${name}" disconnected before startup completed`,
		};
	}

	/**
	 * The last connection failure for a server, if it failed and has not since
	 * reconnected. Lets `/mcp list` explain a "not connected" server instead of
	 * leaving the operator to guess — the detail the compact startup banner omits.
	 */
	getLastError(name: string): string | undefined {
		if (this.#connections.has(name)) return undefined;
		return this.#lastErrors.get(name);
	}

	/** The failure state for one configured event subscription, independent of transport health. */
	getEventSubscriptionStatus(
		serverName: string,
		subscription: MCPServerEventSubscriptionConfig,
	): Readonly<{ status: "failed"; reason: string }> | undefined {
		const reason = this.#eventSubscriptionFailures.get(this.#eventKey(serverName, subscription));
		return reason === undefined ? undefined : { status: "failed", reason };
	}

	/**
	 * Get the source metadata for a server.
	 */
	getSource(name: string): SourceMeta | undefined {
		return this.#sources.get(name) ?? this.#connections.get(name)?._source;
	}

	/** True when the server was imported from another tool's config (Claude Code, Codex, …). */
	#isForeignServer(name: string): boolean {
		const provider = this.getSource(name)?.provider;
		return provider !== undefined && FOREIGN_PROVIDER_IDS.has(provider);
	}

	/**
	 * Get the preserved (pre-auth) config for a known server — whether currently
	 * connected or merely discovered (a connect was attempted but may have failed,
	 * e.g. an OAuth server that has not been authorized yet). Mirrors the
	 * reconnect lookup at {@link reconnectServer} so callers like `/mcp reauth`
	 * can recover a discovered server's config without re-reading config files.
	 */
	getServerConfig(name: string): MCPServerConfig | undefined {
		return this.#connections.get(name)?.config ?? this.#serverConfigs.get(name);
	}

	/**
	 * Wait for a connection to complete (or fail).
	 */
	async waitForConnection(name: string): Promise<MCPServerConnection> {
		if (this.#activeDisconnects.has(name)) throw new Error(`MCP server "${name}" disconnect is in progress`);
		const connection = this.#connections.get(name);
		if (connection) return connection;
		const pending = this.#pendingConnections.get(name);
		if (pending) return pending;
		// If a reconnection is in flight, wait for it to complete
		const reconnecting = this.#pendingReconnections.get(name);
		if (reconnecting) {
			const result = await reconnecting;
			if (result) return result;
		}
		throw new Error(
			`MCP server "${name}" is not connected, and no connection or reconnection to it is in flight. Fix: run \`/mcp list\` to check the name and whether the server is enabled, then \`/mcp reconnect ${name}\`. \`/mcp test ${name}\` reports why the connection fails.`,
		);
	}

	/**
	 * Resolve auth and shell-command substitutions in config before connecting.
	 * Pass `oauth: false` to skip OAuth credential injection (used by reauth's
	 * unauthenticated probe, which must observe the server's bare 401).
	 */
	async prepareConfig(config: MCPServerConfig, options?: { oauth?: boolean }): Promise<MCPServerConfig> {
		return this.#resolveAuthConfig(config, options);
	}

	/**
	 * Get all connected server names.
	 */
	getConnectedServers(): string[] {
		return Array.from(this.#connections.keys()).filter(name => !this.#activeDisconnects.has(name));
	}

	/**
	 * Get all known server names (connected, connecting, or discovered).
	 */
	getAllServerNames(): string[] {
		const names = new Set<string>(this.#sources.keys());
		for (const name of this.#connections.keys()) names.add(name);
		for (const name of this.#pendingConnections.keys()) names.add(name);
		return Array.from(names);
	}

	#eventDisconnectCanReach(from: string, target: string, visited = new Set<string>()): boolean {
		if (from === target) return true;
		if (visited.has(from)) return false;
		visited.add(from);
		for (const [next, callbackCounts] of this.#eventCrossDisconnectWaits.get(from) ?? []) {
			// A detached child's asynchronous disconnect may still be pending
			// after its original callback returned. It is no longer a live
			// streamProcessing wait edge and cannot cause a reciprocal deadlock.
			const isLiveWait = Array.from(callbackCounts).some(([callback, count]) => callback.active && count > 0);
			if (isLiveWait && this.#eventDisconnectCanReach(next, target, visited)) return true;
		}
		return false;
	}

	#withEventCrossServerWait<T>(name: string, operation: () => Promise<T>): Promise<T> {
		const scope = this.#eventCallbackContext.getStore();
		if (!scope?.active || scope.serverName === name) return operation();
		const origin = scope.serverName;
		// Both a disconnect and a reconnect drain the target's active event
		// handler. Preserve one-direction B-awaits-A, but explicitly reject a
		// reciprocal wait instead of indefinitely awaiting JavaScript callbacks.
		if (this.#eventDisconnectCanReach(name, origin)) {
			return Promise.reject(new Error("cyclic MCP event disconnect/reconnect request rejected"));
		}
		const edges = this.#eventCrossDisconnectWaits.get(origin) ?? new Map<string, Map<{ active: boolean }, number>>();
		const callbackCounts = edges.get(name) ?? new Map<{ active: boolean }, number>();
		callbackCounts.set(scope, (callbackCounts.get(scope) ?? 0) + 1);
		edges.set(name, callbackCounts);
		this.#eventCrossDisconnectWaits.set(origin, edges);
		return operation().finally(() => {
			const count = callbackCounts.get(scope) ?? 0;
			if (count <= 1) callbackCounts.delete(scope);
			else callbackCounts.set(scope, count - 1);
			if (callbackCounts.size === 0) edges.delete(name);
			if (edges.size === 0) this.#eventCrossDisconnectWaits.delete(origin);
		});
	}

	/**
	 * Disconnect from a specific server.
	 */
	disconnectServer(name: string): Promise<void> {
		return this.#withEventCrossServerWait(name, () => this.#disconnectServerWithDedup(name));
	}

	#disconnectServerWithDedup(name: string): Promise<void> {
		const existing = this.#activeDisconnects.get(name) ?? this.#eventServerDisconnects.get(name);
		if (existing) {
			const scope = this.#eventCallbackContext.getStore();
			// An A callback cannot await the external A teardown that is awaiting
			// that callback. Only this exact server-origin path returns early;
			// unrelated B callbacks still await the real A disconnect outcome.
			if (scope?.active && scope.serverName === name) return Promise.resolve();
			return existing;
		}
		// Revoke A's callback authority before the first async drain yields,
		// without revoking unrelated B's shared event consumer.
		this.#eventServerDisconnectEpochs.set(name, (this.#eventServerDisconnectEpochs.get(name) ?? 0) + 1);
		const completion = Promise.withResolvers<void>();
		const disconnect = completion.promise;
		this.#activeDisconnects.set(name, disconnect);
		this.#eventServerDisconnects.set(name, disconnect);
		void (async () => {
			try {
				await this.#disconnectServerOnce(name);
				completion.resolve();
			} catch (error) {
				completion.reject(error);
			} finally {
				if (this.#activeDisconnects.get(name) === disconnect) this.#activeDisconnects.delete(name);
				if (this.#eventServerDisconnects.get(name) === disconnect) this.#eventServerDisconnects.delete(name);
			}
		})();
		return disconnect;
	}

	async #disconnectServerOnce(name: string): Promise<void> {
		const connection = this.#connections.get(name);
		if (connection) this.#retiredToolConnections.add(connection);
		this.#pendingConnections.delete(name);
		this.#pendingToolLoads.delete(name);
		const pendingController = this.#pendingConnectControllers.get(name);
		if (pendingController) {
			this.#pendingConnectControllers.delete(name);
			pendingController.abort();
		}
		await this.#stopServerEvents(name);
		this.#pendingReconnections.delete(name);
		this.#sources.delete(name);
		this.#serverConfigs.delete(name);
		this.#pendingResourceRefresh.delete(name);
		this.#reconnectHistory.delete(name);

		const subscribedUris = this.#subscribedResources.get(name);
		if (subscribedUris && subscribedUris.size > 0 && connection) {
			// The connection is disconnected a few lines below, which drops every subscription with it, so an
			// unsubscribe that fails costs nothing: it is a courtesy to the server, not state we still need.
			void unsubscribeFromResources(connection, Array.from(subscribedUris)).catch(() => {});
		}
		this.#subscribedResources.delete(name);

		let failedClose: { error: unknown } | undefined;
		if (connection) {
			// Detach onClose to prevent spurious reconnect from close().
			connection.transport.onClose = undefined;
			try {
				await disconnectServer(connection);
			} catch (error) {
				// A rejected DELETE is not permission to hand the closing
				// transport to the next explicit connection request.
				failedClose = { error };
			} finally {
				if (this.#connections.get(name) === connection) this.#connections.delete(name);
			}
		}

		// Remove tools using the exact server identity that minted them.
		// Tool-name prefixes overlap for distinct names ("alpha", "alpha_beta"),
		// so a prefix filter can silently erase a healthy sibling. Match the
		// notification gate to the very same exact owner predicate.
		const hadTools = this.#tools.some(tool => tool.mcpServerName === name);
		this.#tools = this.#tools.filter(tool => tool.mcpServerName !== name);
		if (hadTools) this.#onToolsChanged?.(this.#tools);

		// Notify prompt consumers so stale commands are cleared
		if (connection?.prompts?.length) this.#onPromptsChanged?.(name);
		// A rejected transport close can leave an SSE listener or child process
		// running even after the registry is drained. Keep a per-name, sanitized
		// diagnostic for an operator querying a disconnected server; never keep
		// the peer's potentially private exception text in persistent state.
		// The explicit caller still receives its original exception.
		if (failedClose) {
			this.#lastErrors.set(name, "MCP transport close unconfirmed; verify the server before reconnecting");
			throw failedClose.error;
		}
	}

	/**
	 * Disconnect from all servers.
	 */
	async disconnectAll(): Promise<void> {
		this.#bulkDisconnectCount++;
		try {
			// The epoch invalidates in-flight work that began before shutdown.
			// The bulk admission gate stays set until all per-name cleanup finishes.
			this.#epoch++;
			this.#pendingConnections.clear();
			this.#pendingToolLoads.clear();
			const pendingControllers = Array.from(this.#pendingConnectControllers.values());
			this.#pendingConnectControllers.clear();
			for (const controller of pendingControllers) {
				controller.abort();
			}
			await this.stopEvents();
			// Detach callbacks before shutdown to avoid transport-close reconnects.
			for (const conn of this.#connections.values()) {
				conn.transport.onClose = undefined;
			}
			// The public per-name disconnect promise covers BOTH transport close
			// and registry/tool/config cleanup. A raw close promise could resolve
			// while an unrelated B close was held, falsely reporting A complete.
			// Reuse already-started per-name promises, then synchronously enroll
			// each remaining name so bulk→single and single→bulk join exactly once.
			const alreadyClosing = Array.from(this.#activeDisconnects.values());
			const closing = Array.from(this.#connections.keys())
				.filter(name => !this.#activeDisconnects.has(name))
				.map(name => this.disconnectServer(name));
			const outcomes = await Promise.allSettled([...alreadyClosing, ...closing]);
			const failedCloses = outcomes.filter(outcome => outcome.status === "rejected").length;
			if (failedCloses > 0) {
				// Transport errors may include endpoints or credentials: only report
				// the aggregate count, never raw exceptions or untrusted server names.
				logger.warn("MCP bulk disconnect did not close every server cleanly", {
					path: "mcp:disconnectAll",
					failedCloses,
				});
			}

			this.#pendingConnections.clear();
			this.#pendingToolLoads.clear();
			this.#pendingReconnections.clear();
			this.#pendingResourceRefresh.clear();
			this.#sources.clear();
			this.#serverConfigs.clear();
			this.#connections.clear();
			this.#tools = [];
			this.#subscribedResources.clear();
			this.#reconnectHistory.clear();
		} finally {
			this.#bulkDisconnectCount--;
		}
	}

	/**
	 * Reconnect to a server after a connection failure.
	 *
	 * Tears down the stale connection, re-resolves auth, establishes a new
	 * connection, reloads tools, and notifies consumers. Concurrent calls for
	 * the same server share one reconnection attempt. Returns the new
	 * connection, or `null` if reconnection failed or the per-server crash
	 * burst limit (see {@link RECONNECT_BURST_LIMIT}) is exceeded.
	 *
	 * @param options.manual - When `true`, resets the crash-burst window so a
	 *   user-driven retry (e.g. `/mcp reconnect`) is never blocked by an
	 *   earlier storm. Defaults to `false`; the transport `onClose` callback
	 *   and the per-tool-call retry path in `tool-bridge` MUST NOT set it.
	 */
	async reconnectServer(name: string, options?: { manual?: boolean }): Promise<MCPServerConnection | null> {
		return this.#withEventCrossServerWait(name, () => this.#reconnectServerWithDedup(name, options));
	}

	async #reconnectServerWithDedup(name: string, options?: { manual?: boolean }): Promise<MCPServerConnection | null> {
		if (this.#bulkDisconnectCount > 0 || this.#activeDisconnects.has(name)) return null;
		if (options?.manual) {
			this.#reconnectHistory.delete(name);
			// An operator-driven reconnect is the recovery step after rotating a secret, so this
			// server's `!command` credentials are re-read rather than re-sent. An automatic
			// reconnect deliberately does not: a dropped transport says nothing about the
			// credential, and re-running a password-manager command per reconnect turns a
			// restarting server into a stream of unlock prompts.
			this.invalidateCommandCredentials(name);
		}

		const pending = this.#pendingReconnections.get(name);
		if (pending) {
			const scope = this.#eventCallbackContext.getStore();
			// An external reconnect may be draining this exact callback. It cannot
			// await a promise that is in turn waiting for the callback to return.
			if (scope?.active && scope.serverName === name) {
				throw new Error("An MCP event callback cannot await its server's in-flight reconnect");
			}
			return pending;
		}

		if (this.#tripReconnectBreaker(name)) {
			// A suspended transport is no longer an event-feed owner. Without
			// this drain, manual recovery has no oldConnection to retire, and
			// the stale key prevents the replacement from enrolling events.
			this.#eventServerDisconnectEpochs.set(name, (this.#eventServerDisconnectEpochs.get(name) ?? 0) + 1);
			await this.#stopServerEvents(name);
			return null;
		}

		const attempt = this.#doReconnect(name);
		this.#pendingReconnections.set(name, attempt);
		return attempt.finally(() => this.#pendingReconnections.delete(name));
	}

	/**
	 * Drop the cached output of the `!command` credentials of one server, or of every configured
	 * server when no name is given, and report how many commands were dropped.
	 *
	 * The whole-manager form is what `/mcp reload` needs: the operator re-read the config files
	 * precisely because something about them changed, and a credential minted by a command is
	 * exactly what a reload cannot see has rotated. It is scoped to MCP configs, so a `!command`
	 * that resolves a provider API key elsewhere keeps its cached value.
	 */
	invalidateCommandCredentials(name?: string): number {
		const configs =
			name === undefined
				? Array.from(this.#serverConfigs.values())
				: [this.#connections.get(name)?.config ?? this.#serverConfigs.get(name)].filter(
						(config): config is MCPServerConfig => config !== undefined,
					);
		const commands = new Set<string>();
		for (const config of configs) {
			for (const value of mcpConfigCommandValues(config)) commands.add(value);
		}
		for (const command of commands) invalidateConfigValue(command);
		return commands.size;
	}

	/**
	 * Reconnect after the transport of `connection` closed. A close that lands while a
	 * reconnection is still settling can belong to the connection that reconnection is
	 * about to return, as when the event stream of a streamable-HTTP server ends while
	 * the tool list is in flight. Joining the pending reconnection drops that close and
	 * leaves the closed connection registered as connected, so this waits for the
	 * reconnection to settle and reconnects only when the closed connection is still the
	 * registered one. The close of a superseded or torn-down connection starts nothing.
	 */
	async #reconnectAfterClose(name: string, connection: MCPServerConnection): Promise<void> {
		const pending = this.#pendingReconnections.get(name);
		if (pending) await pending;
		if (this.#connections.get(name) !== connection) return;
		await this.reconnectServer(name);
	}

	/**
	 * Record a reconnect attempt against the per-server crash window and report
	 * whether the circuit breaker is now open. Sliding window: entries older
	 * than {@link RECONNECT_BURST_WINDOW_MS} are pruned before the new
	 * timestamp is appended, so a single transient failure ages out cheaply
	 * but repeated rapid crashes accumulate until the limit is hit.
	 */
	#tripReconnectBreaker(name: string): boolean {
		const now = Date.now();
		const previous = this.#reconnectHistory.get(name) ?? [];
		const recent = previous.filter(ts => now - ts < RECONNECT_BURST_WINDOW_MS);
		recent.push(now);
		this.#reconnectHistory.set(name, recent);

		if (recent.length > RECONNECT_BURST_LIMIT) {
			logger.error("MCP server crashed too many times; suspending automatic reconnects", {
				path: `mcp:${name}`,
				crashes: recent.length,
				windowMs: RECONNECT_BURST_WINDOW_MS,
			});
			// The file log was the only record: the server's tools stayed listed, every
			// call to them failed, and nothing on the surface said the server was gone.
			reportFault({
				source: "mcp",
				text:
					`MCP server "${name}" exited ${recent.length} times in ${RECONNECT_BURST_WINDOW_MS / 1000}s, so automatic ` +
					"reconnects are suspended and its tools fail until it is reconnected. " +
					`Fix: check the server's own output, then run /mcp reconnect ${name}.`,
				context: { server: name, crashes: recent.length, windowMs: RECONNECT_BURST_WINDOW_MS },
			});
			// `getLastError` is what `/mcp list` shows beside a server that is not
			// connected, so the suspension is recorded there as well: the boot-health
			// zone counts failures and points at that list for the reason.
			const suspension =
				`suspended after ${recent.length} crashes in ${RECONNECT_BURST_WINDOW_MS / 1000}s; ` +
				`run /mcp reconnect ${name} once the server is fixed`;
			this.#lastErrors.set(name, suspension);
			this.#emitConnectionStatus({
				type: "failed",
				serverName: name,
				error: suspension,
				foreign: this.#isForeignServer(name),
			});
			// Tear down the stale connection so `getConnectionStatus()` no
			// longer reports it as "connected" and `waitForConnection()` does
			// not hand a closed transport to callers. Tools stay registered
			// in `#tools` — the user can recover with `/mcp reconnect <name>`
			// once they've fixed the underlying misconfiguration. Mirrors the
			// teardown in `#doReconnect`: detach `onClose` first so the
			// transport's own `close()` cannot re-arm this path.
			const stale = this.#connections.get(name);
			if (stale) {
				stale.transport.onClose = undefined;
				void stale.transport.close().catch(() => {});
				this.#connections.delete(name);
			}
			this.#pendingConnections.delete(name);
			this.#pendingToolLoads.delete(name);
			return true;
		}
		return false;
	}

	async #doReconnect(name: string): Promise<MCPServerConnection | null> {
		const oldConnection = this.#connections.get(name);
		const config = oldConnection?.config ?? this.#serverConfigs.get(name);
		const source = this.#sources.get(name) ?? oldConnection?._source;
		if (!config) return null;

		logger.debug("MCP reconnecting", { path: `mcp:${name}` });

		// Close the old transport without removing tools or notifying consumers.
		// Tools stay available (stale) while we establish the new connection.
		// Fire-and-forget: don't await the close — HttpTransport.close() sends a
		// DELETE with config.timeout (30s default), and blocking here delays the
		// reconnect loop by that amount on every server restart.
		const reconnectEpoch = this.#epoch;
		if (oldConnection) {
			// Explicit /mcp reconnect must retire this server's old feed, just as
			// an unexpected transport close does. Remove the stale connection before
			// awaiting its callback drain so an external handler change cannot start
			// new events against a transport being replaced.
			this.#eventServerDisconnectEpochs.set(name, (this.#eventServerDisconnectEpochs.get(name) ?? 0) + 1);
			// Detach first: stream cancellation during the drain may itself close
			// this transport. Its stale onClose must never start another reconnect.
			oldConnection.transport.onClose = undefined;
			this.#connections.delete(name);
			await this.#stopServerEvents(name);
			// Keep transport close detached: the HTTP DELETE may take its full
			// request timeout and does not belong on the reconnect critical path.
			closeTransportDetached(oldConnection.transport, name, "reconnect-replaced");
		}
		this.#pendingConnections.delete(name);
		this.#pendingToolLoads.delete(name);
		const reconnectAbort = new AbortController();
		this.#pendingConnectControllers.set(name, reconnectAbort);

		// Retry with backoff — the server may still be starting up.
		const delays = [500, 1000, 2000, 4000];
		try {
			for (let attempt = 0; attempt <= delays.length; attempt++) {
				if (this.#epoch !== reconnectEpoch || reconnectAbort.signal.aborted) {
					logger.debug("MCP reconnect aborted before attempt after configuration changed", {
						path: `mcp:${name}`,
						storedEpoch: reconnectEpoch,
						currentEpoch: this.#epoch,
					});
					return null;
				}
				try {
					const connection = await this.#connectAndWireServer(
						name,
						config,
						source,
						reconnectEpoch,
						reconnectAbort.signal,
					);
					this.#readyConnections.add(connection);
					logger.debug("MCP reconnected", { path: `mcp:${name}`, tools: connection.tools?.length ?? 0 });
					this.#emitConnectionStatus({ type: "connected", serverName: name });
					return connection;
				} catch (error) {
					if (this.#epoch !== reconnectEpoch || reconnectAbort.signal.aborted) {
						logger.debug("MCP reconnect aborted after configuration changed", {
							path: `mcp:${name}`,
							storedEpoch: reconnectEpoch,
							currentEpoch: this.#epoch,
						});
						return null;
					}

					const msg = errorMessage(error);
					if (attempt < delays.length) {
						logger.debug("MCP reconnect attempt failed, retrying", {
							path: `mcp:${name}`,
							attempt: attempt + 1,
							error: msg,
						});
						try {
							await delay(delays[attempt], undefined, { signal: reconnectAbort.signal });
						} catch {
							return null;
						}
					} else {
						logger.error("MCP reconnect failed after retries", { path: `mcp:${name}`, error: msg });
						this.#lastErrors.set(name, msg);
						this.#emitConnectionStatus({
							type: "failed",
							serverName: name,
							error: msg,
							foreign: this.#isForeignServer(name),
						});
						// Don't remove stale tools — keep them in the registry so they
						// remain selected. Calls will fail with MCP errors, which
						// triggers the tool-level reconnect, or the user can run
						// /mcp reconnect <name> manually.
						reportFault({
							source: "mcp",
							text:
								`MCP server "${name}" closed its connection and could not be reconnected after ${delays.length + 1} attempts: ` +
								`${msg} Its tools stay listed and fail until it is back. Fix: run /mcp reconnect ${name} once the server starts again.`,
							context: { server: name, attempts: delays.length + 1, error: msg },
						});
					}
				}
			}
			return null;
		} finally {
			if (this.#pendingConnectControllers.get(name) === reconnectAbort) {
				this.#pendingConnectControllers.delete(name);
			}
		}
	}

	/** Resolve a server's credentials and open its connection, routing its notifications and requests here. */
	async #openConnection(name: string, config: MCPServerConfig, signal?: AbortSignal): Promise<MCPServerConnection> {
		const resolvedConfig = await this.#resolveAuthConfig(config);
		return connectToServer(name, resolvedConfig, {
			signal,
			onNotification: (method, params) => {
				this.#handleServerNotification(name, method, params);
			},
			onRequest: (method, params) => {
				return this.#handleServerRequest(method, params);
			},
			...this.#stdioSpawnHooks(),
		});
	}

	/**
	 * Wire a live connection's transport, on every path that opens one.
	 *
	 * An HTTP-like transport refreshes its credential on a 401 when the server has one to refresh: a
	 * resolvable managed OAuth credential (definition-only configs get Bearer injection too and need the
	 * same mid-session refresh), or a `!command` header, which mints or reads its token on demand.
	 * Without the hook a rotated token meant 401s until the process restarted, because nothing re-ran the
	 * command. Every transport reconnects when it closes (server restart, network interruption).
	 */
	#wireTransport(name: string, config: MCPServerConfig, connection: MCPServerConnection): void {
		if (
			isAuthRefreshableMCPTransport(connection.transport) &&
			(lookupMcpOAuthCredential(this.#authStorage, config) || hasMcpConfigCommands(config))
		) {
			connection.transport.onAuthError = async () => {
				const refreshed = await this.#resolveAuthConfig(config, { forceRefresh: true, refreshCommands: true });
				if (refreshed.type === "http" || refreshed.type === "sse") {
					return refreshed.headers ?? null;
				}
				return null;
			};
		}
		connection.transport.onClose = () => {
			logger.debug("MCP transport lost, triggering reconnect", { path: `mcp:${name}` });
			void this.#reconnectAfterClose(name, connection);
		};
	}

	/** Establish a new connection to a server, wire handlers, load tools. */
	async #connectAndWireServer(
		name: string,
		config: MCPServerConfig,
		source: SourceMeta | undefined,
		reconnectEpoch: number,
		signal?: AbortSignal,
	): Promise<MCPServerConnection> {
		const connection = await this.#openConnection(name, config, signal);

		connection.config = config;
		if (source) connection._source = source;

		// Bail out if the server was disconnected or the manager was reset
		// while we were connecting (e.g. /mcp reload called disconnectAll).
		if (!this.#serverConfigs.has(name) || this.#epoch !== reconnectEpoch) {
			closeTransportDetached(connection.transport, name, "reconnect-superseded");
			throw new Error(
				`MCP server "${name}" was removed or disabled while it was reconnecting, so the new connection was dropped rather than left orphaned. Fix: if you did not intend that, run \`/mcp enable ${name}\` and then \`/mcp reconnect ${name}\`; \`/mcp list\` shows the current state.`,
			);
		}

		this.#connections.set(name, connection);

		this.#wireTransport(name, config, connection);
		try {
			const serverTools = await listTools(connection, { signal });
			const reconnect = () => this.reconnectServer(name);
			const customTools = MCPTool.fromTools(connection, serverTools, reconnect);
			void this.toolCache?.set(name, config, serverTools);
			this.#replaceServerTools(name, customTools);
			this.#onToolsChanged?.(this.#tools);
			void this.#loadServerResourcesAndPrompts(name, connection);
			if (config.events) void this.#startConfiguredEvents(name, connection, config.events);
			return connection;
		} catch (error) {
			// Clean up the connection to avoid zombie transports
			connection.transport.onClose = undefined;
			closeTransportDetached(connection.transport, name, "reconnect-tool-list-failed");
			this.#connections.delete(name);
			throw error;
		}
	}

	/**
	 * Best-effort loading of resources, resource subscriptions, and prompts.
	 * Shared between initial connection and reconnection.
	 */
	async #loadServerResourcesAndPrompts(name: string, connection: MCPServerConnection): Promise<void> {
		if (serverSupportsResources(connection.capabilities)) {
			try {
				const [resources] = await Promise.all([listResources(connection), listResourceTemplates(connection)]);

				if (this.#notificationsEnabled && connection.capabilities.resources?.subscribe) {
					const uris = resources.map(r => r.uri);
					const notificationEpoch = this.#notificationsEpoch;
					this.#subscribeAndTrack(name, connection, uris, notificationEpoch);
				}
			} catch (error) {
				logger.debug("Failed to load MCP resources", { path: `mcp:${name}`, error });
			}
		}

		if (serverSupportsPrompts(connection.capabilities)) {
			try {
				await listPrompts(connection);
				this.#onPromptsChanged?.(name);
			} catch (error) {
				logger.debug("Failed to load MCP prompts", { path: `mcp:${name}`, error });
			}
		}
	}

	/**
	 * Refresh tools from a specific server.
	 */
	refreshServerTools(name: string): Promise<void> {
		const connection = this.#connections.get(name);
		if (!connection || this.#retiredToolConnections.has(connection)) return Promise.resolve();

		// Each tools/list reply writes connection.tools inside client.ts before
		// manager-level stale checks can run. Serialize requests for the SAME
		// live connection; a second notification schedules a newer pass instead
		// of letting a slow old response roll the catalog backwards.
		const initialToolLoad = this.#pendingToolLoads.get(name);
		// The first discovery request also writes connection.tools in client.ts.
		// Mark it obsolete before yielding, and let it finish before the fresh
		// request starts. This prevents either cache or registry from going back
		// to an older initial snapshot when a notification arrives mid-startup.
		if (initialToolLoad) this.#supersededInitialToolLoads.add(initialToolLoad);
		const active = this.#pendingToolRefreshes.get(name);
		if (active?.connection === connection) {
			active.again = true;
			return active.promise;
		}

		const completion = Promise.withResolvers<void>();
		const state = { connection, again: false, promise: completion.promise };
		this.#pendingToolRefreshes.set(name, state);
		void (async () => {
			try {
				// The startup tools/list request is outside the refresh-only
				// single-flight map. Drain it before querying fresh tools. A failed
				// initial request does not prevent a later notification recovery.
				if (initialToolLoad) {
					try {
						await initialToolLoad;
					} catch {
						// The queued refresh is still eligible to recover this live connection.
					}
				}
				do {
					state.again = false;
					if (this.#retiredToolConnections.has(connection) || this.#connections.get(name) !== connection) break;
					const epoch = this.#epoch;

					// A transport response may still fail while a newer change is
					// queued; allow the later request to recover a live connection.
					connection.tools = undefined;
					let serverTools: MCPToolDefinition[];
					try {
						serverTools = await listTools(connection);
					} catch (error) {
						if (state.again) continue;
						throw error;
					}

					// A completed response is not permission to publish after
					// explicit retirement, reconnect or bulk reset.
					if (
						this.#retiredToolConnections.has(connection) ||
						this.#connections.get(name) !== connection ||
						this.#epoch !== epoch
					)
						break;
					// A newer notification arrived while this response was pending:
					// do not publish an already-superseded catalog even briefly.
					if (state.again) continue;
					const reconnect = () => this.reconnectServer(name);
					const customTools = MCPTool.fromTools(connection, serverTools, reconnect);
					void this.toolCache?.set(name, connection.config, serverTools);
					this.#replaceServerTools(name, customTools);
					this.#onToolsChanged?.(this.#tools);
				} while (state.again);
				completion.resolve();
			} catch (error) {
				completion.reject(error);
			} finally {
				if (this.#pendingToolRefreshes.get(name) === state) this.#pendingToolRefreshes.delete(name);
			}
		})();
		return completion.promise;
	}

	/**
	 * Refresh tools from all servers.
	 */
	async refreshAllTools(): Promise<void> {
		const promises = Array.from(this.#connections.keys()).map(name => this.refreshServerTools(name));
		await Promise.allSettled(promises);
	}

	/**
	 * Refresh resources from a specific server.
	 */
	async refreshServerResources(name: string): Promise<void> {
		const connection = this.#connections.get(name);
		if (!connection || !serverSupportsResources(connection.capabilities)) return;

		const existing = this.#pendingResourceRefresh.get(name);
		if (existing && existing.connection === connection) return existing.promise;

		const doRefresh = async (): Promise<void> => {
			// Clear cached resources
			connection.resources = undefined;
			connection.resourceTemplates = undefined;

			// Reload
			const [resources] = await Promise.all([listResources(connection), listResourceTemplates(connection)]);
			if (this.#notificationsEnabled && connection.capabilities.resources?.subscribe) {
				const newUris = new Set(resources.map(r => r.uri));
				const oldUris = this.#subscribedResources.get(name);
				const notificationEpoch = this.#notificationsEpoch;

				// Unsubscribe URIs that were removed
				if (oldUris) {
					const removed = Array.from(oldUris).filter(uri => !newUris.has(uri));
					if (removed.length > 0) {
						try {
							await unsubscribeFromResources(connection, removed);
						} catch (error) {
							logger.debug("Failed to unsubscribe stale MCP resources", { path: `mcp:${name}`, error });
						}
					}
				}

				// Subscribe to the current set and update tracking atomically
				try {
					const allUris = Array.from(newUris);
					await subscribeToResources(connection, allUris);
					const action = resolveSubscriptionPostAction(
						this.#notificationsEnabled,
						this.#notificationsEpoch,
						notificationEpoch,
					);
					if (action === "rollback") {
						await unsubscribeFromResources(connection, allUris).catch(error => {
							logger.debug("Failed to rollback stale MCP resource subscription", { path: `mcp:${name}`, error });
						});
						return;
					}
					if (action === "ignore") {
						return;
					}
					this.#subscribedResources.set(name, newUris);
				} catch (error) {
					logger.debug("Failed to re-subscribe to MCP resources", { path: `mcp:${name}`, error });
				}
			}
		};

		const promise = doRefresh().finally(() => {
			const pending = this.#pendingResourceRefresh.get(name);
			if (pending?.promise === promise) {
				this.#pendingResourceRefresh.delete(name);
			}
		});
		this.#pendingResourceRefresh.set(name, { connection, promise });
		return promise;
	}

	/**
	 * Refresh prompts from a specific server.
	 */
	async refreshServerPrompts(name: string): Promise<void> {
		const connection = this.#connections.get(name);
		if (!connection || !serverSupportsPrompts(connection.capabilities)) return;

		connection.prompts = undefined;
		await listPrompts(connection);

		this.#onPromptsChanged?.(name);
	}

	/**
	 * Get resources and templates for a specific server.
	 */
	getServerResources(name: string): { resources: MCPResource[]; templates: MCPResourceTemplate[] } | undefined {
		const connection = this.#connections.get(name);
		if (!connection) return undefined;
		return {
			resources: connection.resources ?? [],
			templates: connection.resourceTemplates ?? [],
		};
	}

	/**
	 * Read a specific resource from a server.
	 */
	async readServerResource(
		name: string,
		uri: string,
		options?: MCPRequestOptions,
	): Promise<MCPResourceReadResult | undefined> {
		const connection = this.#connections.get(name);
		if (!connection) return undefined;
		return readResource(connection, uri, options);
	}

	/**
	 * Get prompts for a specific server.
	 */
	getServerPrompts(name: string): MCPPrompt[] | undefined {
		const connection = this.#connections.get(name);
		if (!connection) return undefined;
		return connection.prompts ?? [];
	}

	/**
	 * Get a specific prompt from a server.
	 */
	async executePrompt(
		name: string,
		promptName: string,
		args?: Record<string, string>,
		options?: MCPRequestOptions,
	): Promise<MCPGetPromptResult | undefined> {
		const connection = this.#connections.get(name);
		if (!connection) return undefined;
		return getPrompt(connection, promptName, args, options);
	}

	/**
	 * Get all server instructions (for system prompt injection).
	 */
	getServerInstructions(): Map<string, string> {
		const instructions = new Map<string, string>();
		for (const [name, connection] of this.#connections) {
			if (connection.instructions) {
				instructions.set(name, connection.instructions);
			}
		}
		return instructions;
	}

	/**
	 * Get notification state for display.
	 */
	getNotificationState(): { enabled: boolean; subscriptions: Map<string, ReadonlySet<string>> } {
		return {
			enabled: this.#notificationsEnabled,
			subscriptions: this.#subscribedResources as Map<string, ReadonlySet<string>>,
		};
	}

	/**
	 * Resolve OAuth credentials and shell commands in config.
	 * `oauth: false` skips credential injection (reauth's unauthenticated probe);
	 * `forceRefresh` bypasses the expiry buffer (401/403 auth-error hook);
	 * `refreshCommands` drops the cached output of this server's `!command` values first, so a
	 * rotated or revoked credential is re-read instead of re-sent. That is the difference between
	 * a 401 the operator can recover from without restarting and one that repeats forever: the
	 * cache key is the command text, which does not change when the secret behind it does.
	 *
	 * Throws `MCPAuthRequiredError` when a stored credential was found and could not be
	 * presented — revoked, broker-held and expired, or unreadable. The connection is not
	 * attempted at all in that state: an anonymous request earns the server's 401 instead
	 * of the credential's own diagnosis, and enough of them earn a lockout. See
	 * `auth-failure.ts`.
	 */
	async #resolveAuthConfig(
		config: MCPServerConfig,
		opts?: { forceRefresh?: boolean; oauth?: boolean; refreshCommands?: boolean },
	): Promise<MCPServerConfig> {
		if (opts?.refreshCommands) {
			for (const value of mcpConfigCommandValues(config)) invalidateConfigValue(value);
		}
		let resolved: MCPServerConfig = { ...config };

		const lookup: MCPOAuthCredentialLookup | undefined =
			opts?.oauth !== false ? lookupMcpOAuthCredential(this.#authStorage, config) : undefined;
		if (lookup && this.#authStorage) {
			const { credentialId } = lookup;
			const observed: MCPStoredOAuthCredential = lookup.credential;
			// A credential that cannot be presented is not a reason to send an anonymous
			// request. `outcome` carries either the credential to inject or the reason the
			// connection is refused; see `auth-failure.ts` for why each reason differs.
			let outcome: MCPAuthResolution;
			try {
				const REFRESH_BUFFER_MS = 5 * 60_000;
				const refreshResult = await this.#authStorage.refreshStoredOAuthCredential<MCPStoredOAuthCredential>(
					credentialId,
					{
						observedCredential: observed,
						credentialFromRow: row => row,
						forceRefresh: opts?.forceRefresh,
						refreshSkewMs: REFRESH_BUFFER_MS,
						canRefresh: current => {
							return Boolean(current.refresh && resolveMcpOAuthRefreshTarget(current, config).tokenUrl);
						},
						refresh: (current, signal) => {
							if (current.refresh === REMOTE_REFRESH_SENTINEL) {
								throw new MCPBrokerRedactedRefreshError(describeMCPServerTarget(config));
							}
							const target = resolveMcpOAuthRefreshTarget(current, config);
							if (!current.refresh || !target.tokenUrl) {
								throw new Error(
									`The stored OAuth credential for ${describeMCPServerTarget(config)} has no refresh token or no token endpoint, so it cannot be refreshed and will stay expired. Fix: run \`/mcp reauth <name>\` to authorize again; \`/mcp list\` gives the server's name.`,
								);
							}
							return refreshMCPOAuthToken(
								target.tokenUrl,
								current.refresh,
								target.clientId,
								target.clientSecret,
								target.resource,
								{
									authorizationUrl: target.authorizationUrl,
									stripSameOriginResource: target.resourceIsFallback,
									signal,
								},
							);
						},
						mergeRefreshedCredential: (current, refreshed) => {
							const target = resolveMcpOAuthRefreshTarget(current, config);
							return {
								...current,
								...refreshed,
								tokenUrl: target.tokenUrl,
								clientId: target.clientId,
								clientSecret: target.clientSecret,
								resource: target.resourceIsFallback ? undefined : target.resource,
								authorizationUrl: target.authorizationUrl,
							};
						},
						isDefinitiveFailure: error => isDefinitiveOAuthFailure(errorMessage(error)),
						disabledCause: error => `oauth refresh failed: ${errorMessage(error)}`,
						keepCredentialOnRefreshFailure: error => !(error instanceof MCPBrokerRedactedRefreshError),
						onRefreshFailure: refreshError => {
							if (refreshError instanceof MCPBrokerRedactedRefreshError) return;
							logger.warn("MCP OAuth refresh failed, using existing token", {
								credentialId,
								error: refreshError,
							});
						},
					},
				);
				if (refreshResult.removed) {
					logger.warn("MCP OAuth refresh failed definitively; cleared credential", { credentialId });
				}
				outcome = refreshResult.credential
					? { kind: "credential", credential: refreshResult.credential, brokerRedacted: false }
					: { kind: "failure", reason: "revoked" };
			} catch (error) {
				logger.warn("Failed to resolve OAuth credential", { credentialId, error });
				outcome = classifyMcpAuthFailure(error, observed, Date.now());
			}

			if (outcome.kind === "failure") {
				throw new MCPAuthRequiredError(outcome.reason, describeMCPServerTarget(config), {
					cause: outcome.cause,
				});
			}
			if (outcome.brokerRedacted) {
				// The access token still works, so the session continues; the operator is
				// told once, here, rather than at the 401 this will become when it expires.
				logger.warn("MCP OAuth refresh token is broker-held; using the unexpired access token", {
					credentialId,
				});
			}
			const credential = outcome.credential;
			if (resolved.type === "http" || resolved.type === "sse") {
				resolved = {
					...resolved,
					headers: {
						...resolved.headers,
						Authorization: `Bearer ${credential.access}`,
					},
				};
			} else {
				resolved = {
					...resolved,
					env: {
						...resolved.env,
						OAUTH_ACCESS_TOKEN: credential.access,
					},
				};
			}
		}

		const requireResolved = async (key: string, value: string, describedAs: string): Promise<string | undefined> => {
			const present = await resolveConfigValue(value, `${describedAs} "${key}"`);
			if (present) return present;
			const reference = describeConfigEnvReference(value);
			if (!reference) return undefined;
			// An unresolved REFERENCE is fatal: proceeding means dialling the server with
			// the variable's own name as the credential. A failed `!command` is not
			// handled here — it has its own back-off and report, and its key is skipped.
			throw new MCPUnresolvedEnvReferenceError({
				variable: reference.variable,
				empty: process.env[reference.variable] !== undefined,
				describedAs: `${describedAs} "${key}"`,
				target: describeMCPServerTarget(config),
			});
		};

		if (resolved.type !== "http" && resolved.type !== "sse") {
			if (resolved.env) {
				const nextEnv: Record<string, string> = {};
				for (const [key, value] of Object.entries(resolved.env)) {
					const resolvedValue = await requireResolved(key, value, "environment variable");
					if (resolvedValue) nextEnv[key] = resolvedValue;
				}
				resolved = { ...resolved, env: nextEnv };
			}
		} else {
			if (resolved.headers) {
				const nextHeaders: Record<string, string> = {};
				for (const [key, value] of Object.entries(resolved.headers)) {
					const resolvedValue = await requireResolved(key, value, "header");
					if (resolvedValue) nextHeaders[key] = resolvedValue;
				}
				resolved = { ...resolved, headers: nextHeaders };
			}
		}

		return resolved;
	}
}

/**
 * Create an MCP manager and discover servers.
 * Convenience function for quick setup.
 */
export async function createMCPManager(
	cwd: string,
	options?: MCPDiscoverOptions,
): Promise<{
	manager: MCPManager;
	result: MCPLoadResult;
}> {
	const manager = new MCPManager(cwd);
	const result = await manager.discoverAndConnect(options);
	return { manager, result };
}
