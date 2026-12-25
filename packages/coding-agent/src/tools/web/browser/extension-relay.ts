/**
 * Loopback relay between the Playwright Extension and puppeteer.
 *
 * The extension connects OUT to this relay over a WebSocket and offers a small allow-listed
 * `chrome.*` RPC (`chrome.debugger.attach/detach/sendCommand`, `chrome.tabs.create/remove`,
 * and optionally `chrome.tabs.query` plus `onAttached`/`onDetached`/`onUpdated`/`onReplaced`).
 * This module turns that RPC into a browser-level CDP endpoint (`Target.*` with flat sessions),
 * so puppeteer, the tab worker and every `tab.*` helper run unchanged.
 *
 * The relay never opens a CDP port on the browser. It listens on 127.0.0.1 only, accepts one
 * extension connection, exposes only tabs it created or that those tabs opened (scoped per
 * authenticated lane), and applies the policy of `extension-policy.ts` to every navigation
 * and every export-style command.
 *
 * Extension protocol: Playwright Extension 0.4.0, relay protocol version 2 (Apache-2.0).
 * `chrome.tabs.remove` does not answer on the wire, so teardown never waits for it.
 */
import * as fs from "node:fs";
import { isIPv4, isIPv6 } from "node:net";
import * as path from "node:path";
import { type } from "@veyyon/ai/utils/schema/arktype";
import { lazy, logger } from "@veyyon/utils";
import type { Server, ServerWebSocket } from "bun";
import { extensionCdpTimeout } from "./connection-relay";
import {
	checkCdpMethod,
	checkNavigation,
	EXTENSION_PROTOCOL_VERSION,
	extensionStateDir,
	generateSecret,
	instanceFileName,
	isProductionUrl,
	type PolicyDecision,
	redactSecrets,
	redactTabInventoryTitle,
	redactTabInventoryUrl,
	secretsEqual,
} from "./extension-policy";

const EXTENSION_CALL_TIMEOUT_MS = 15_000;
// A busy Chrome can reply late without losing the connection.
const FORWARDED_CDP_TIMEOUT_MS = 30_000;
const DETACH_TIMEOUT_MS = 2_000;
const DEFAULT_APPROVAL_TTL_MS = 60_000;
const MAX_APPROVAL_TTL_MS = 300_000;
const DEFAULT_CLEANUP_DEADLINE_MS = 5_000;
const DEFAULT_CLEANUP_MAX_ATTEMPTS = 2;
const CDP_ERROR_CODE = -32000;
const METHOD_NOT_FOUND_CODE = -32601;

/** Auto-attach owned by the relay: children start paused so they are gated before they run. */
const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };

/**
 * Added to every document response of a controlled tab. A sandboxed document without `allow-popups` cannot
 * open a window or tab by any path (`window.open`, also with `noopener`; `target=_blank`; `formtarget`;
 * modified clicks), so no new tab starts loading before the relay can attach to it. Every other
 * capability stays on, and `allow-same-origin` keeps cookies and storage working. The request gate still
 * judges each navigation, so `allow-top-navigation` widens nothing. `worker-src 'none'` is the gate for
 * workers: a worker or service worker cannot be paused (no `Fetch` on a worker session, a service worker is
 * never auto-attached), so Chrome refuses to start one, from any realm, `blob:`, `data:` or `srcdoc` child.
 * Local-network pages get no header (see `isSandboxedDocument`) and keep only the guard script.
 */
const POPUP_SANDBOX_POLICY =
	"sandbox allow-downloads allow-forms allow-modals allow-orientation-lock allow-pointer-lock allow-presentation allow-same-origin allow-scripts allow-storage-access-by-user-activation allow-top-navigation; worker-src 'none'";

/**
 * Runs in every document of a controlled tab so nothing opens a new tab: `window.open` returns null, forms
 * (`submit()`, `requestSubmit()`, submit events, `formtarget`), `<base target>` and links (also inside shadow
 * DOM, and ctrl/meta/shift/middle clicks) stay in the same tab, where the request gate judges them. It also
 * refuses to create a worker or register a service worker: Chrome offers no Fetch gate on either (measured
 * 2026-10-06: `Fetch.enable` is not found on a worker session, and a service worker is never auto-attached),
 * so their requests could not be judged. Best effort: a path that is not script-visible can still open a tab,
 * which the relay then removes unattached.
 */
const POPUP_GUARD_SOURCE = `(() => {
  const key = "__veyyonPopupGuard";
  if (window[key]) return;
  Object.defineProperty(window, key, { value: true });
  const keep = target => !target || ["_self", "_parent", "_top"].includes(target);
  window.open = () => null;
  const formProto = HTMLFormElement.prototype;
  const nativeSubmit = formProto.submit;
  const nativeRequestSubmit = formProto.requestSubmit;
  const fixBase = () => {
    for (const base of document.querySelectorAll("base[target]")) {
      if (!keep(base.getAttribute("target"))) base.setAttribute("target", "_self");
    }
  };
  const inPlace = form => { fixBase(); if (!keep(form.target)) form.target = "_self"; };
  formProto.submit = function () { inPlace(this); return nativeSubmit.call(this); };
  formProto.requestSubmit = function (submitter) { inPlace(this); return nativeRequestSubmit.call(this, submitter); };
  addEventListener("submit", event => {
    if (event.target instanceof HTMLFormElement) inPlace(event.target);
    const submitter = event.submitter;
    if (submitter && !keep(submitter.getAttribute("formtarget"))) submitter.setAttribute("formtarget", "_self");
  }, true);
  new MutationObserver(fixBase).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["target"] });
  document.addEventListener("DOMContentLoaded", fixBase);
  const onLink = event => {
    let link = null;
    for (const node of event.composedPath()) {
      if (node instanceof Element && node.matches("a[href],area[href]")) { link = node; break; }
    }
    if (!link) return;
    fixBase();
    if (!keep(link.getAttribute("target"))) link.setAttribute("target", "_self");
    const newTab = event.button === 1 || event.ctrlKey || event.metaKey || event.shiftKey;
    if (!newTab || (event.type === "auxclick" && event.button !== 1)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    location.href = link.href;
  };
  addEventListener("click", onLink, true);
  addEventListener("auxclick", onLink, true);
  const refuseWorker = () => Promise.reject(new DOMException("Service workers are disabled in a controlled tab.", "SecurityError"));
  if (window.ServiceWorkerContainer) {
    Object.defineProperty(ServiceWorkerContainer.prototype, "register", { value: refuseWorker, configurable: false, writable: false });
  }
  for (const name of ["Worker", "SharedWorker"]) {
    try { delete window[name]; } catch {}
  }
})();`;

export interface NavigationAudit {
	tabId: number;
	/** `scheme://host`, never the path or query, never page content. */
	origin: string;
	allowed: boolean;
	reason?: string;
}

export interface ExtensionRelayOptions {
	/** Exact consent URL parameters for the handshake tab opened by this caller. */
	bootstrap?: Omit<ConnectUrlOptions, "relayUrl">;
	/** Names the state file so several Chrome profiles do not collide. */
	instance?: string;
	/** Other secrets the caller holds (the extension token); they are scrubbed from every log line. */
	scrub?: readonly string[];
	onAudit?: (entry: NavigationAudit) => void;
}

export type TabLifecycleState = "attached" | "owned" | "cleanup-requested" | "closing" | "closed";

export type TabCleanupOutcome =
	| "closed"
	| "already-closed"
	| "retained-last-tab"
	| "retained-owner-conflict"
	| "retained-identity-unknown"
	| "retained-window-moved"
	| "retained-external-conflict"
	| "retryable-error";

export type LiveInventoryStatus = "live" | "partial" | "unavailable";

export type MetadataAccessStatus = "full" | "partial" | "metadata-denied" | "unavailable";

export interface ExtensionCapabilities {
	protocolVersion: number;
	generation: number;
	connected: boolean;
	liveInventory: "supported" | "unsupported" | "unknown";
	metadataAccess: "full" | "partial" | "metadata-denied" | "unknown";
	eventsObserved: {
		onAttached: boolean;
		onDetached: boolean;
		onUpdated: boolean;
		onReplaced: boolean;
	};
}

export interface LiveTabInventoryEntry {
	tabId: number;
	windowId?: number;
	targetId?: string;
	url: string;
	title: string;
	metadataDenied: boolean;
	tracked: boolean;
	ownership: "owned" | "attached" | "untracked";
	lifecycleState?: TabLifecycleState;
}

export interface LiveTabInventoryResult {
	status: LiveInventoryStatus;
	metadataStatus: MetadataAccessStatus;
	generation: number;
	liveQuerySupported: boolean;
	windowTabCounts: Record<number, number>;
	totalLiveTabs: number;
	hiddenForeignTabCount: number;
	tabs: LiveTabInventoryEntry[];
	reason?: string;
}

export interface TabApprovalGrantInput {
	/** Authenticated lane authorized to execute this one-shot close. */
	ownerId: string;
	/** Exact Chrome tab ID approved for removal. */
	tabId: number;
	/** Expected window ID at approval time; moving windows before close invalidates the grant. */
	expectedWindowId?: number;
	/** Grant lifetime in milliseconds (clamped to 1..300_000, default 60_000). */
	ttlMs?: number;
}

export interface TabApprovalGrant {
	readonly grantId: string;
	readonly ownerId: string;
	readonly tabId: number;
	readonly expectedWindowId?: number;
	readonly generation: number;
	readonly action: "close";
	readonly expiresAt: number;
}

export interface TabCloseResult {
	tabId: number;
	targetId?: string;
	windowId?: number;
	outcome: TabCleanupOutcome;
	reason?: string;
}

export interface TabCleanupEntry extends TabCloseResult {
	attempts: number;
}

export interface LaneCleanupOptions {
	/** Maximum total wall-clock budget for this cleanup pass (default: 5_000 ms). */
	deadlineMs?: number;
	/** Maximum attempts per candidate tab on retryable error (default: 2). */
	maxAttempts?: number;
	/** Whether to revoke the lane's CDP credentials and stop admitting new operations (default: true). */
	revokeLane?: boolean;
}

export interface LaneCleanupReceipt {
	ownerId: string;
	generation: number;
	entries: TabCleanupEntry[];
	closedCount: number;
	retainedCount: number;
	retryableCount: number;
	abortedWindowIds: number[];
	completed: boolean;
}

export interface ReconcileResult {
	generation: number;
	liveQuerySupported: boolean;
	keptTabIds: number[];
	removedStaleTabIds: number[];
	untrackedLiveCount: number;
	reason?: string;
}

interface StoredApprovalGrant extends TabApprovalGrant {
	consumed: boolean;
}

interface OwnedTab {
	tabId: number;
	windowId?: number;
	targetId: string;
	/** Chrome's id of the tab's main frame (its page target id). */
	mainFrameId: string;
	url: string;
	title: string;
	/** Authenticated lane that created (or opened via popup) this tab; undefined when ownerless. */
	ownerId?: string;
	generation: number;
	lifecycleState: TabLifecycleState;
}

interface CdpClient {
	id: number;
	ws: ServerWebSocket<SocketData>;
	ownerId?: string;
	discover: boolean;
	autoAttach: boolean;
	/** Root session id to tab id. */
	sessions: Map<string, number>;
}

interface SocketData {
	role: "extension" | "cdp";
	clientId?: number;
	ownerId?: string;
}

interface QueriedChromeTab {
	id: number;
	windowId?: number;
	url?: string;
	pendingUrl?: string;
	title?: string;
	active?: boolean;
	pinned?: boolean;
}

type QueryTabsOutcome =
	| { kind: "live"; tabs: QueriedChromeTab[]; metadataStatus: "full" | "partial" | "metadata-denied" }
	| { kind: "unsupported"; reason: string }
	| { kind: "unavailable"; reason: string }
	| { kind: "error"; reason: string };

interface PendingCall {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	timer: NodeJS.Timeout;
}

const relaySchemas = lazy(() => {
	const targetInfoSchema = type({
		targetInfo: { targetId: "string", "title?": "string", "url?": "string" },
	});
	return {
		cdpRequest: type({
			id: "number",
			method: "string",
			"params?": "Record<string, unknown>",
			"sessionId?": "string",
			"timeoutMs?": "number",
		}),
		extensionMessage: type({
			"id?": "number",
			"method?": "string",
			"params?": "unknown[]",
			"result?": "unknown",
			"error?": "unknown",
		}),
		debugSource: type({ tabId: "number", "sessionId?": "string" }),
		targetInfo: targetInfoSchema,
		targetInfoChanged: targetInfoSchema,
		responseBody: type({ body: "string", "base64Encoded?": "boolean" }),
		tab: type({
			id: "number",
			"openerTabId?": "number",
			"pendingUrl?": "string",
			"url?": "string",
			"title?": "string",
			"windowId?": "number",
		}),
		queriedTab: type({
			id: "number",
			"windowId?": "number",
			"url?": "string",
			"pendingUrl?": "string",
			"title?": "string",
			"active?": "boolean",
			"pinned?": "boolean",
		}),
		tabAttachInfo: type({
			newWindowId: "number",
			"newPosition?": "number",
		}),
		tabDetachInfo: type({
			oldWindowId: "number",
			"oldPosition?": "number",
		}),
		tabUpdateInfo: type({
			"url?": "string",
			"title?": "string",
			"status?": "string",
		}),
		tabUpdateSnapshot: type({
			"id?": "number",
			"windowId?": "number",
			"url?": "string",
			"pendingUrl?": "string",
			"title?": "string",
		}),
		requestPaused: type({
			requestId: "string",
			"frameId?": "string",
			request: { url: "string" },
			resourceType: "string",
			"responseStatusCode?": "number",
			"responseStatusText?": "string",
			"responseErrorReason?": "string",
			"responseHeaders?": [{ name: "string", value: "string" }, "[]"],
		}),
		frameNavigated: type({ frame: { "parentId?": "string", url: "string" } }),
		attached: type({
			sessionId: "string",
			"waitingForDebugger?": "boolean",
			"targetInfo?": { type: "string", "targetId?": "string" },
		}),
	};
});

function diagnosticMethod(method: string, scrub: readonly string[]): string {
	return /^[A-Za-z][A-Za-z0-9]*\.[A-Za-z][A-Za-z0-9]*$/.test(method) && method.length <= 128
		? redactSecrets(method, scrub)
		: "<invalid>";
}

function errorText(error: unknown): string {
	if (typeof error === "string") return error;
	if (error instanceof Error) return error.message;
	if (error !== null && typeof error === "object" && "message" in error && typeof error.message === "string") {
		return error.message;
	}
	return JSON.stringify(error);
}

function extractRpcErrorCode(error: unknown): number | undefined {
	if (error !== null && typeof error === "object" && "code" in error && typeof error.code === "number") {
		return error.code;
	}
	return undefined;
}

/**
 * Only explicit unsupported-method RPC responses may latch `#liveInventory = "unsupported"`.
 * Timeouts, permission errors, and malformed replies must fail conservatively as retryable errors
 * without disabling live inventory or triggering blind removal.
 */
function isUnsupportedTabsQueryError(error: unknown): boolean {
	if (!(error instanceof ExtensionRpcError)) return false;
	if (error.code === METHOD_NOT_FOUND_CODE) return true;
	const message = error.message;
	if (/\bpermission/i.test(message)) return false;
	return (
		/\b(?:unknown|unsupported)\s+(?:command|method|rpc)\b/i.test(message) ||
		/\b(?:command|method)\b[^.\n]*\b(?:not found|not supported|not implemented|unsupported|not allowed)\b/i.test(
			message,
		) ||
		/\bchrome\.tabs\.query\b[^.\n]*\b(?:not found|not supported|not implemented|unsupported|not allowed)\b/i.test(
			message,
		)
	);
}

/**
 * Loopback, private-range, link-local and `.local` hosts: the addresses Chrome's local network access check
 * protects. Only a real IP literal is range-tested, so a public name such as `10.example.com` is not local.
 */
function isLocalNetworkUrl(url: string): boolean {
	let host: string;
	try {
		host = new URL(url).hostname;
	} catch {
		return true;
	}
	const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
	if (isIPv4(bare)) {
		const [a, b] = bare.split(".").map(Number);
		return (
			a === 0 ||
			a === 10 ||
			a === 127 ||
			(a === 169 && b === 254) ||
			(a === 172 && b >= 16 && b <= 31) ||
			(a === 192 && b === 168)
		);
	}
	if (isIPv6(bare)) return /^(?:::1?|f[cd]|fe[89ab])/i.test(bare);
	return bare === "localhost" || bare.endsWith(".localhost") || bare.endsWith(".local");
}

export class ExtensionRelay {
	readonly #instance: string | undefined;
	readonly #scrub: string[];
	readonly #onAudit: ((entry: NavigationAudit) => void) | undefined;
	readonly #relaySecret = generateSecret();
	readonly #cdpSecret = generateSecret();
	readonly #controlSecret = generateSecret();
	readonly #server: Server<SocketData>;
	readonly #clients = new Map<number, CdpClient>();
	readonly #tabs = new Map<number, OwnedTab>();
	readonly #pendingBootstrapTabs = new Set<number>();
	/** Chrome's own child session ids (iframes, workers) to the tab that owns them. */
	readonly #childSessions = new Map<string, number>();
	/** Per Chrome debuggee: isolated-world creation in flight, so later commands wait for its guard. */
	readonly #worldLocks = new Map<string, Promise<void>>();
	/** Isolated worlds (`debuggee:contextId`) whose guard failed; commands on them are refused. */
	readonly #unguardedWorlds = new Set<string>();
	readonly #pending = new Map<number, PendingCall>();
	readonly #laneSecrets = new Map<string, string>();
	readonly #ownerSecrets = new Map<string, string>();
	readonly #drainingLanes = new Set<string>();
	readonly #approvalGrants = new Map<string, StoredApprovalGrant>();
	readonly #pendingRemoval = new Set<number>();
	#closeChain: Promise<void> = Promise.resolve();
	#generation = 0;
	#liveInventory: "supported" | "unsupported" | "unknown" = "unknown";
	#metadataAccess: "full" | "partial" | "metadata-denied" | "unknown" = "unknown";
	#eventsObserved = { onAttached: false, onDetached: false, onUpdated: false, onReplaced: false };
	#bootstrapUrl: string | undefined;
	#bootstrapTabId: number | undefined;
	#bootstrapReady: Promise<void> | undefined;
	#ready = false;
	#extension: ServerWebSocket<SocketData> | undefined;
	#extensionWaiters: Array<() => void> = [];
	#nextCallId = 1;
	#nextClientId = 1;
	#nextSessionId = 1;
	#closed = false;

	private constructor(opts: ExtensionRelayOptions) {
		this.#instance = opts.instance;
		this.#onAudit = opts.onAudit;
		this.#scrub = [...(opts.scrub ?? [])];
		if (opts.bootstrap) this.#scrub.push(opts.bootstrap.token);
		this.#server = Bun.serve<SocketData>({
			hostname: "127.0.0.1",
			port: 0,
			fetch: (req, server) => this.#fetch(req, server),
			websocket: {
				open: ws => this.#onOpen(ws),
				message: (ws, data) => this.#onMessage(ws, data),
				close: ws => this.#onSocketClose(ws),
			},
		});
		if (opts.bootstrap) this.#bootstrapUrl = buildConnectUrl({ ...opts.bootstrap, relayUrl: this.extensionUrl });
		this.#scrub.push(this.#relaySecret, this.#cdpSecret, this.#controlSecret);
		this.#writeStateFile();
		this.#log("extension relay listening", { port: this.port, pid: process.pid, instance: this.#instance });
	}

	static start(opts: ExtensionRelayOptions): ExtensionRelay {
		return new ExtensionRelay(opts);
	}

	get port(): number {
		const port = this.#server.port;
		if (port === undefined) throw new Error("The relay has no port.");
		return port;
	}

	/** WebSocket URL the extension connects to. Carries a secret: never log it. */
	get extensionUrl(): string {
		return `ws://127.0.0.1:${this.port}/extension/${this.#relaySecret}`;
	}

	/** Browser WebSocket endpoint for puppeteer. Carries a secret: never log it. */
	get cdpUrl(): string {
		return `ws://127.0.0.1:${this.port}/cdp/${this.#cdpSecret}`;
	}

	get extensionConnected(): boolean {
		return this.#extension !== undefined;
	}

	get tabCount(): number {
		return this.#tabs.size;
	}

	/** Monotonic connection generation; increments on every extension connect/disconnect. */
	get generation(): number {
		return this.#generation;
	}

	/** Report current protocol version, connection generation, live-inventory support, and observed events. */
	getCapabilities(): ExtensionCapabilities {
		return {
			protocolVersion: EXTENSION_PROTOCOL_VERSION,
			generation: this.#generation,
			connected: this.extensionConnected,
			liveInventory: this.#liveInventory,
			metadataAccess: this.#metadataAccess,
			eventsObserved: { ...this.#eventsObserved },
		};
	}

	/**
	 * Mint or reuse a transport-authenticated CDP endpoint bound to `ownerId`.
	 * Every tab created over this socket is stamped with `ownerId` on the relay, and foreign
	 * lanes cannot read, attach, navigate, evaluate on, or close it. Carries a secret: never log it.
	 */
	cdpUrlForLane(ownerId: string): string {
		if (ownerId.length === 0) throw new Error("Lane ownerId must be a non-empty string.");
		if (this.#drainingLanes.has(ownerId)) {
			throw new Error("Lane is shutting down and cannot open new connections.");
		}
		let secret = this.#ownerSecrets.get(ownerId);
		if (secret === undefined) {
			secret = generateSecret();
			this.#ownerSecrets.set(ownerId, secret);
			this.#laneSecrets.set(secret, ownerId);
			this.#scrub.push(secret);
		}
		return `ws://127.0.0.1:${this.port}/cdp/${secret}`;
	}

	/** Stop admitting new operations for `ownerId`, revoke its CDP secret, and drop its open sockets. */
	revokeLane(ownerId: string): void {
		if (ownerId.length === 0) return;
		this.#drainingLanes.add(ownerId);
		const secret = this.#ownerSecrets.get(ownerId);
		if (secret !== undefined) {
			this.#ownerSecrets.delete(ownerId);
			this.#laneSecrets.delete(secret);
		}
		for (const [grantId, grant] of this.#approvalGrants) {
			if (grant.ownerId === ownerId) this.#approvalGrants.delete(grantId);
		}
		for (const client of this.#clients.values()) {
			if (client.ownerId === ownerId) client.ws.close(1000, "lane closed");
		}
	}

	/** Snapshot only tabs this relay already created or adopted; never queries Chrome's other tabs. */
	getTrackedTabs(): Array<{ tabId: number; windowId?: number; targetId: string; url: string; title: string }> {
		return [...this.#tabs.values()].map(({ tabId, windowId, targetId, url, title }) => ({
			tabId,
			windowId,
			targetId,
			url,
			title,
		}));
	}

	/** Owner of a relay-tracked tab by targetId, or undefined if ownerless or untracked. */
	getTrackedTabOwner(targetId: string): string | undefined {
		return this.#tabByTargetId(targetId)?.ownerId;
	}

	/** Create a tab directly bound to an authenticated lane owner before exposing it. */
	async createTabForLane(
		ownerId: string,
		url = "about:blank",
	): Promise<{ tabId: number; targetId: string; windowId?: number }> {
		if (ownerId.length === 0) throw new Error("Lane ownerId must be a non-empty string.");
		if (this.#drainingLanes.has(ownerId)) {
			throw new Error("Lane is shutting down and cannot create tabs.");
		}
		const tab = await this.#createOwnedTarget({ url }, ownerId);
		return { tabId: tab.tabId, targetId: tab.targetId, windowId: tab.windowId };
	}

	/**
	 * Issue a short-lived, single-use close approval grant bound to the current extension generation,
	 * lane identity, exact tab ID, and optional expected window ID. Never approves a foreign lane's tab.
	 */
	issueCloseApproval(input: TabApprovalGrantInput): TabApprovalGrant {
		if (!this.extensionConnected) throw new Error("The extension is not connected.");
		if (input.ownerId.length === 0) throw new Error("Lane ownerId must be a non-empty string.");
		if (!Number.isSafeInteger(input.tabId) || input.tabId <= 0) {
			throw new Error("Approved tab ID must be a positive integer.");
		}
		const tracked = this.#tabs.get(input.tabId);
		if (tracked && tracked.ownerId !== undefined && tracked.ownerId !== input.ownerId) {
			throw new Error("Cannot approve closure of a tab owned by another lane.");
		}
		if (
			input.expectedWindowId !== undefined &&
			(!Number.isSafeInteger(input.expectedWindowId) || input.expectedWindowId <= 0)
		) {
			throw new Error("Expected window ID must be a positive integer.");
		}
		const expectedWindowId = input.expectedWindowId ?? tracked?.windowId;
		if (tracked === undefined && expectedWindowId === undefined) {
			throw new Error("Approving closure of an untracked tab requires expectedWindowId.");
		}
		const ttlMs = Math.min(MAX_APPROVAL_TTL_MS, Math.max(1, Math.floor(input.ttlMs ?? DEFAULT_APPROVAL_TTL_MS)));
		const grantId = generateSecret();
		this.#scrub.push(grantId);
		const grant: StoredApprovalGrant = {
			grantId,
			ownerId: input.ownerId,
			tabId: input.tabId,
			expectedWindowId,
			generation: this.#generation,
			action: "close",
			expiresAt: Date.now() + ttlMs,
			consumed: false,
		};
		this.#approvalGrants.set(grantId, grant);
		return {
			grantId: grant.grantId,
			ownerId: grant.ownerId,
			tabId: grant.tabId,
			expectedWindowId: grant.expectedWindowId,
			generation: grant.generation,
			action: grant.action,
			expiresAt: grant.expiresAt,
		};
	}

	/**
	 * Query live tab inventory through `chrome.tabs.query` when supported, distinguishing
	 * live, partial (tracked-only fallback), metadata-denied, unavailable, and empty results.
	 * Foreign lanes' tabs are excluded before metadata is returned; URLs and titles are redacted.
	 */
	async queryLiveInventory(ownerId?: string): Promise<LiveTabInventoryResult> {
		if (!this.extensionConnected) {
			return {
				status: "unavailable",
				metadataStatus: "unavailable",
				generation: this.#generation,
				liveQuerySupported: false,
				windowTabCounts: {},
				totalLiveTabs: 0,
				hiddenForeignTabCount: 0,
				tabs: [],
				reason: "The extension is not connected.",
			};
		}
		const queried = await this.#queryChromeTabs();
		if (queried.kind === "live") {
			this.#reconcileWithLiveTabs(queried.tabs);
			const windowTabCounts: Record<number, number> = {};
			const entries: LiveTabInventoryEntry[] = [];
			let hiddenForeignTabCount = 0;
			for (const liveTab of queried.tabs) {
				if (liveTab.windowId !== undefined) {
					windowTabCounts[liveTab.windowId] = (windowTabCounts[liveTab.windowId] ?? 0) + 1;
				}
				const tracked = this.#tabs.get(liveTab.id);
				if (tracked && tracked.ownerId !== undefined && tracked.ownerId !== ownerId) {
					hiddenForeignTabCount++;
					continue;
				}
				const rawUrl = liveTab.url ?? liveTab.pendingUrl ?? tracked?.url;
				const rawTitle = liveTab.title ?? tracked?.title;
				const metadataDenied =
					liveTab.url === undefined && liveTab.pendingUrl === undefined && liveTab.title === undefined;
				entries.push({
					tabId: liveTab.id,
					windowId: liveTab.windowId ?? tracked?.windowId,
					...(tracked === undefined ? {} : { targetId: tracked.targetId }),
					url: rawUrl === undefined ? "[metadata denied]" : redactTabInventoryUrl(rawUrl),
					title:
						metadataDenied && rawTitle === undefined ? "[metadata denied]" : redactTabInventoryTitle(rawTitle),
					metadataDenied,
					tracked: tracked !== undefined,
					ownership: tracked === undefined ? "untracked" : tracked.ownerId === undefined ? "attached" : "owned",
					...(tracked === undefined ? {} : { lifecycleState: tracked.lifecycleState }),
				});
			}
			return {
				status: "live",
				metadataStatus: queried.metadataStatus,
				generation: this.#generation,
				liveQuerySupported: true,
				windowTabCounts,
				totalLiveTabs: queried.tabs.length,
				hiddenForeignTabCount,
				tabs: entries,
			};
		}
		if (queried.kind === "unavailable") {
			return {
				status: "unavailable",
				metadataStatus: "unavailable",
				generation: this.#generation,
				liveQuerySupported: false,
				windowTabCounts: {},
				totalLiveTabs: 0,
				hiddenForeignTabCount: 0,
				tabs: [],
				reason: queried.reason,
			};
		}
		// Partial fallback: live query unsupported or temporarily failed; report only tracked tabs visible to ownerId.
		const windowTabCounts: Record<number, number> = {};
		const entries: LiveTabInventoryEntry[] = [];
		let hiddenForeignTabCount = 0;
		for (const tracked of this.#tabs.values()) {
			if (tracked.windowId !== undefined) {
				windowTabCounts[tracked.windowId] = (windowTabCounts[tracked.windowId] ?? 0) + 1;
			}
			if (tracked.ownerId !== undefined && tracked.ownerId !== ownerId) {
				hiddenForeignTabCount++;
				continue;
			}
			entries.push({
				tabId: tracked.tabId,
				windowId: tracked.windowId,
				targetId: tracked.targetId,
				url: redactTabInventoryUrl(tracked.url),
				title: redactTabInventoryTitle(tracked.title),
				metadataDenied: false,
				tracked: true,
				ownership: tracked.ownerId === undefined ? "attached" : "owned",
				lifecycleState: tracked.lifecycleState,
			});
		}
		return {
			status: "partial",
			metadataStatus: "partial",
			generation: this.#generation,
			liveQuerySupported: false,
			windowTabCounts,
			totalLiveTabs: this.#tabs.size,
			hiddenForeignTabCount,
			tabs: entries,
			reason: queried.reason,
		};
	}

	/**
	 * Reconcile tracked tabs against live `chrome.tabs.query` state. Drops stale tracked entries
	 * that no longer exist in Chrome without sending `chrome.tabs.remove`, and never claims
	 * untracked live tabs as owned.
	 */
	async reconcile(): Promise<ReconcileResult> {
		const queried = await this.#queryChromeTabs();
		if (queried.kind !== "live") {
			return {
				generation: this.#generation,
				liveQuerySupported: false,
				keptTabIds: [...this.#tabs.keys()],
				removedStaleTabIds: [],
				untrackedLiveCount: 0,
				reason: queried.reason,
			};
		}
		const { keptTabIds, removedStaleTabIds, untrackedLiveCount } = this.#reconcileWithLiveTabs(queried.tabs);
		return {
			generation: this.#generation,
			liveQuerySupported: true,
			keptTabIds,
			removedStaleTabIds,
			untrackedLiveCount,
		};
	}

	/** Close one tracked tab positively owned by `ownerId`, serialized with live window preservation. */
	async closeLaneTab(targetId: string, ownerId: string): Promise<TabCloseResult> {
		const tab = this.#tabByTargetId(targetId);
		if (!tab) {
			return { tabId: 0, targetId, outcome: "already-closed", reason: "Tab is no longer tracked." };
		}
		if (tab.ownerId !== ownerId) {
			return {
				tabId: tab.tabId,
				targetId: tab.targetId,
				windowId: tab.windowId,
				outcome: "retained-owner-conflict",
				reason: "Cannot close a tab that is not owned by this lane.",
			};
		}
		return await this.#enqueueClose(() =>
			this.#closeTabLocked(tab.tabId, {
				ownerId,
				allowOwnerless: false,
				requireLiveWindowPreservation: false,
			}),
		);
	}

	/** Consume an exact single-use approval grant, revalidate live state, and close the approved tab. */
	async closeApprovedTab(grantId: string, callerOwnerId: string): Promise<TabCloseResult> {
		const validation = this.#validateAndConsumeGrant(grantId, callerOwnerId);
		if (!validation.ok) throw new Error(validation.reason);
		const grant = validation.grant;
		const tracked = this.#tabs.get(grant.tabId);
		if (tracked && tracked.ownerId !== undefined && tracked.ownerId !== callerOwnerId) {
			return {
				tabId: grant.tabId,
				targetId: tracked.targetId,
				windowId: tracked.windowId,
				outcome: "retained-owner-conflict",
				reason: "Cannot close a tab owned by another lane.",
			};
		}
		if (tracked === undefined && grant.expectedWindowId === undefined) {
			return {
				tabId: grant.tabId,
				outcome: "retained-identity-unknown",
				reason: "Closing an untracked tab requires an expected window ID.",
			};
		}
		return await this.#enqueueClose(() =>
			this.#closeTabLocked(grant.tabId, {
				ownerId: callerOwnerId,
				expectedWindowId: grant.expectedWindowId,
				allowOwnerless: true,
				// Closing an untracked operator tab requires live window-preservation proof.
				requireLiveWindowPreservation: tracked === undefined,
			}),
		);
	}

	/**
	 * Bounded, idempotent lane-exit cleanup: stops admitting new operations for `ownerId`,
	 * processes only positively owned tabs of the current generation one by one with live
	 * re-query and last-tab preservation, and returns a per-tab receipt.
	 */
	async cleanupLaneTabs(ownerId: string, opts: LaneCleanupOptions = {}): Promise<LaneCleanupReceipt> {
		if (opts.revokeLane !== false) this.revokeLane(ownerId);
		const generation = this.#generation;
		const deadlineMs = Math.max(1, Math.floor(opts.deadlineMs ?? DEFAULT_CLEANUP_DEADLINE_MS));
		const maxAttempts = Math.max(1, Math.floor(opts.maxAttempts ?? DEFAULT_CLEANUP_MAX_ATTEMPTS));
		const deadlineAt = performance.now() + deadlineMs;
		const candidates = [...this.#tabs.values()].filter(
			tab => tab.ownerId === ownerId && tab.generation === generation,
		);
		const candidateIds = new Set(candidates.map(tab => tab.tabId));
		for (const tab of candidates) tab.lifecycleState = "cleanup-requested";

		const entries: TabCleanupEntry[] = [];
		const abortedWindows = new Set<number>();
		const externalBaselines = new Map<number, Set<number>>();

		for (const candidate of candidates) {
			if (!this.#tabs.has(candidate.tabId)) {
				entries.push({
					tabId: candidate.tabId,
					targetId: candidate.targetId,
					windowId: candidate.windowId,
					outcome: "already-closed",
					attempts: 0,
				});
				continue;
			}
			if (performance.now() >= deadlineAt) {
				candidate.lifecycleState = "owned";
				entries.push({
					tabId: candidate.tabId,
					targetId: candidate.targetId,
					windowId: candidate.windowId,
					outcome: "retryable-error",
					attempts: 0,
					reason: "Cleanup deadline exceeded.",
				});
				continue;
			}
			let lastResult: TabCloseResult | undefined;
			let attempts = 0;
			while (attempts < maxAttempts) {
				if (performance.now() >= deadlineAt) {
					lastResult = {
						tabId: candidate.tabId,
						targetId: candidate.targetId,
						windowId: candidate.windowId,
						outcome: "retryable-error",
						reason: "Cleanup deadline exceeded.",
					};
					break;
				}
				attempts++;
				const remainingMs = Math.max(1, Math.floor(deadlineAt - performance.now()));
				lastResult = await this.#enqueueClose(() =>
					this.#closeTabLocked(candidate.tabId, {
						ownerId,
						allowOwnerless: false,
						requireLiveWindowPreservation: false,
						timeoutMs: remainingMs,
						candidateIds,
						abortedWindows,
						externalBaselines,
					}),
				);
				if (lastResult.outcome !== "retryable-error") break;
			}
			const finalResult: TabCloseResult = lastResult ?? {
				tabId: candidate.tabId,
				targetId: candidate.targetId,
				windowId: candidate.windowId,
				outcome: "retryable-error",
				reason: "Cleanup did not complete.",
			};
			if (
				finalResult.outcome !== "closed" &&
				finalResult.outcome !== "already-closed" &&
				this.#tabs.has(candidate.tabId)
			) {
				candidate.lifecycleState = "owned";
			}
			entries.push({ ...finalResult, attempts });
		}

		const closedCount = entries.filter(entry => entry.outcome === "closed").length;
		const retryableCount = entries.filter(entry => entry.outcome === "retryable-error").length;
		const retainedCount = entries.filter(
			entry =>
				entry.outcome === "retained-last-tab" ||
				entry.outcome === "retained-owner-conflict" ||
				entry.outcome === "retained-identity-unknown" ||
				entry.outcome === "retained-window-moved" ||
				entry.outcome === "retained-external-conflict",
		).length;
		return {
			ownerId,
			generation,
			entries,
			closedCount,
			retainedCount,
			retryableCount,
			abortedWindowIds: [...abortedWindows].sort((a, b) => a - b),
			completed: retryableCount === 0,
		};
	}

	get closed(): boolean {
		return this.#closed;
	}

	/** Resolve once the extension has connected. */
	waitForExtension(timeoutMs: number, signal?: AbortSignal): Promise<void> {
		if (this.#ready) return Promise.resolve();
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const done = (): void => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			resolve();
		};
		const onAbort = (): void => {
			clearTimeout(timer);
			this.#extensionWaiters = this.#extensionWaiters.filter(w => w !== done);
			reject(signal?.reason instanceof Error ? signal.reason : new Error("Waiting for the extension was aborted."));
		};
		const timer = setTimeout(() => {
			this.#extensionWaiters = this.#extensionWaiters.filter(w => w !== done);
			signal?.removeEventListener("abort", onAbort);
			this.#log("extension connection wait timed out", {
				port: this.port,
				extensionConnected: this.extensionConnected,
				ready: this.#ready,
				trackedTabCount: this.#tabs.size,
			});
			reject(new Error(`The extension did not connect within ${Math.round(timeoutMs / 1000)} s.`));
		}, timeoutMs);
		this.#extensionWaiters.push(done);
		signal?.addEventListener("abort", onAbort, { once: true });
		if (signal?.aborted) onAbort();
		return promise;
	}

	/**
	 * Detach every debugger session and drop the extension. Never waits for `chrome.tabs.remove`:
	 * it does not reply. Serializes through `#enqueueClose`, preserves `#pendingRemoval` across
	 * per-tab live `tabs.query` re-queries (even when `#liveInventory` is still `"unknown"`), and
	 * enforces window preservation for both tracked tabs and pending bootstrap tabs so disconnect
	 * never closes a window's final tab. Returns how many tracked tabs were detached.
	 */
	async disconnect(): Promise<number> {
		return await this.#enqueueClose(async () => {
			const tabs = [...this.#tabs.values()];
			const pendingBootstrapTabs = [...this.#pendingBootstrapTabs];
			this.#bootstrapUrl = undefined;
			this.#bootstrapTabId = undefined;
			this.#pendingBootstrapTabs.clear();
			this.#tabs.clear();
			this.#childSessions.clear();
			this.#approvalGrants.clear();
			const candidateTabIds = [...new Set([...tabs.map(tab => tab.tabId), ...pendingBootstrapTabs])];
			if (this.extensionConnected && candidateTabIds.length > 0) {
				for (const tabId of candidateTabIds) {
					if (!this.extensionConnected) break;
					const queried = await this.#queryChromeTabs(DETACH_TIMEOUT_MS);
					if (queried.kind === "unavailable" || queried.kind === "error") {
						// Fail conservatively without blind removal when live inventory cannot be queried.
						break;
					}
					if (queried.kind === "unsupported") {
						// Removing before detach avoids losing the socket when debugger detach closes the extension group.
						this.#pendingRemoval.add(tabId);
						this.#fireAndForget("chrome.tabs.remove", [tabId]);
						continue;
					}
					const liveTab = queried.tabs.find(candidate => candidate.id === tabId);
					if (!liveTab || liveTab.windowId === undefined) continue;
					const liveInWindow = queried.tabs.filter(
						candidate => candidate.windowId === liveTab.windowId && !this.#pendingRemoval.has(candidate.id),
					);
					if (liveInWindow.length <= 1) continue;
					this.#pendingRemoval.add(tabId);
					this.#fireAndForget("chrome.tabs.remove", [tabId]);
				}
			}
			await Promise.all(
				candidateTabIds.map(tabId =>
					this.#call("chrome.debugger.detach", [{ tabId }], DETACH_TIMEOUT_MS).catch(() => undefined),
				),
			);
			this.#pendingRemoval.clear();
			for (const client of this.#clients.values()) client.ws.close(1001, "relay disconnected");
			this.#clients.clear();
			this.#extension?.close(1000, "disconnected by veyyon");
			this.#extension = undefined;
			return tabs.length;
		});
	}

	/** Disconnect, stop listening and remove the state file. */
	async close(): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		await this.disconnect();
		for (const pending of this.#pending.values()) {
			clearTimeout(pending.timer);
			pending.reject(new Error("The relay closed."));
		}
		this.#pending.clear();
		this.#server.stop(true);
		fs.rmSync(this.#stateFile(), { force: true });
	}

	#stateFile(): string {
		return path.join(extensionStateDir(), `${instanceFileName(this.#instance)}.relay.json`);
	}

	/** Lets `veyyon browser-extension status|disconnect` reach this process. Private to the user. */
	#writeStateFile(): void {
		const file = this.#stateFile();
		const state = { port: this.port, control: this.#controlSecret, pid: process.pid };
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, JSON.stringify(state), { mode: 0o600 });
	}

	#log(message: string, fields?: Record<string, unknown>): void {
		logger.debug(redactSecrets(message, this.#scrub), fields);
	}

	// ----- HTTP and WebSocket entry --------------------------------------------------------

	#hostAllowed(req: Request): boolean {
		const host = req.headers.get("host");
		if (host === null) return false;
		const port = this.port;
		return host === `127.0.0.1:${port}` || host === `localhost:${port}` || host === `[::1]:${port}`;
	}

	async #fetch(req: Request, server: Server<SocketData>): Promise<Response | undefined> {
		if (!this.#hostAllowed(req)) return new Response("forbidden", { status: 403 });
		const url = new URL(req.url);
		const parts = url.pathname.split("/").filter(Boolean);
		const origin = req.headers.get("origin");
		if (parts[0] === "extension") {
			if (origin !== null && !origin.startsWith("chrome-extension://"))
				return new Response("forbidden", { status: 403 });
			if (!secretsEqual(this.#relaySecret, parts[1])) return new Response("unauthorized", { status: 401 });
			if (this.#extension) return new Response("an extension is already connected", { status: 409 });
			if (server.upgrade(req, { data: { role: "extension" } satisfies SocketData })) return undefined;
			return new Response("expected a websocket", { status: 400 });
		}
		if (parts[0] === "cdp") {
			if (origin !== null) return new Response("forbidden", { status: 403 });
			const auth = this.#authenticateCdpSecret(parts[1]);
			if (!auth.authenticated) return new Response("unauthorized", { status: 401 });
			const data: SocketData = { role: "cdp", clientId: this.#nextClientId++, ownerId: auth.ownerId };
			if (server.upgrade(req, { data })) return undefined;
			return new Response("expected a websocket", { status: 400 });
		}
		if (parts[0] === "control") {
			if (origin !== null) return new Response("forbidden", { status: 403 });
			if (!secretsEqual(this.#controlSecret, parts[1])) return new Response("unauthorized", { status: 401 });
			if (parts[2] === "status" && req.method === "GET") {
				return Response.json({ connected: this.extensionConnected, tabs: this.tabCount });
			}
			if (parts[2] === "disconnect" && req.method === "POST") {
				const detached = await this.disconnect();
				return Response.json({ detached });
			}
		}
		return new Response("not found", { status: 404 });
	}

	#authenticateCdpSecret(token: string | undefined): { authenticated: boolean; ownerId?: string } {
		if (secretsEqual(this.#cdpSecret, token)) return { authenticated: true };
		let matchedOwner: string | undefined;
		for (const [secret, ownerId] of this.#laneSecrets) {
			if (secretsEqual(secret, token)) matchedOwner = ownerId;
		}
		if (matchedOwner !== undefined && !this.#drainingLanes.has(matchedOwner)) {
			return { authenticated: true, ownerId: matchedOwner };
		}
		return { authenticated: false };
	}

	#markReady(): void {
		this.#ready = true;
		const waiters = this.#extensionWaiters;
		this.#extensionWaiters = [];
		for (const waiter of waiters) waiter();
	}

	#onOpen(ws: ServerWebSocket<SocketData>): void {
		if (ws.data.role === "extension") {
			this.#extension = ws;
			this.#generation++;
			this.#liveInventory = "unknown";
			this.#metadataAccess = "unknown";
			this.#eventsObserved = { onAttached: false, onDetached: false, onUpdated: false, onReplaced: false };
			this.#approvalGrants.clear();
			this.#pendingRemoval.clear();
			this.#log("extension websocket accepted", { port: this.port, generation: this.#generation });
			if (this.#bootstrapUrl === undefined) this.#markReady();
			return;
		}
		const clientId = ws.data.clientId;
		this.#log("CDP websocket accepted", { port: this.port, clientId: ws.data.clientId });
		if (clientId === undefined) return;
		this.#clients.set(clientId, {
			id: clientId,
			ws,
			ownerId: ws.data.ownerId,
			discover: false,
			autoAttach: false,
			sessions: new Map(),
		});
	}

	#onSocketClose(ws: ServerWebSocket<SocketData>): void {
		if (ws.data.role === "extension") {
			if (this.#extension === ws) this.#onExtensionGone();
			this.#log("extension websocket disconnected", { port: this.port });
			return;
		}
		if (ws.data.clientId !== undefined) this.#clients.delete(ws.data.clientId);
		this.#log("CDP websocket disconnected", { port: this.port, clientId: ws.data.clientId });
	}

	/** The extension went away (idle service worker, last tab detached, user removed it). */
	#onExtensionGone(): void {
		this.#extension = undefined;
		this.#ready = false;
		this.#generation++;
		this.#liveInventory = "unknown";
		this.#metadataAccess = "unknown";
		this.#approvalGrants.clear();
		this.#pendingRemoval.clear();
		this.#tabs.clear();
		this.#childSessions.clear();
		for (const pending of this.#pending.values()) {
			clearTimeout(pending.timer);
			pending.reject(new Error("The extension disconnected."));
		}
		this.#pending.clear();
		for (const client of this.#clients.values()) client.ws.close(1001, "extension disconnected");
		this.#clients.clear();
	}

	#onMessage(ws: ServerWebSocket<SocketData>, data: string | Buffer): void {
		let raw: unknown;
		try {
			raw = JSON.parse(typeof data === "string" ? data : data.toString("utf8"));
		} catch {
			return;
		}
		if (ws.data.role === "extension") {
			const message = relaySchemas.value.extensionMessage(raw);
			if (message instanceof type.errors) return;
			this.#onExtensionMessage(message);
			return;
		}
		const request = relaySchemas.value.cdpRequest(raw);
		if (request instanceof type.errors) return;
		const client = ws.data.clientId === undefined ? undefined : this.#clients.get(ws.data.clientId);
		if (!client) return;
		void this.#handleCdp(
			client,
			request.id,
			request.method,
			request.params ?? {},
			request.sessionId,
			request.timeoutMs,
		);
	}

	// ----- Extension RPC -----------------------------------------------------------------

	#call(method: string, params: unknown[], timeoutMs = EXTENSION_CALL_TIMEOUT_MS): Promise<unknown> {
		const ws = this.#extension;
		if (!ws) return Promise.reject(new Error("The extension is not connected."));
		const id = this.#nextCallId++;
		const { promise, resolve, reject } = Promise.withResolvers<unknown>();
		const timer = setTimeout(() => {
			const debuggee = params[0];
			const cdpMethod =
				method === "chrome.debugger.sendCommand" && Array.isArray(params) && typeof params[1] === "string"
					? params[1]
					: undefined;
			this.#log("extension RPC timed out", {
				port: this.port,
				method,
				...(cdpMethod === undefined ? {} : { cdpMethod: diagnosticMethod(cdpMethod, this.#scrub) }),
				...(typeof debuggee === "object" &&
				debuggee !== null &&
				"tabId" in debuggee &&
				typeof debuggee.tabId === "number"
					? { tabId: debuggee.tabId }
					: {}),
			});
			this.#pending.delete(id);
			reject(new Error(`The extension did not answer ${method} within ${Math.round(timeoutMs / 1000)} s.`));
		}, timeoutMs);
		this.#pending.set(id, { resolve, reject, timer });
		ws.send(JSON.stringify({ id, method, params }));
		return promise;
	}

	/** Send a command and never wait for its reply (`chrome.tabs.remove` has none). */
	#fireAndForget(method: string, params: unknown[]): void {
		const ws = this.#extension;
		if (!ws) return;
		ws.send(JSON.stringify({ id: this.#nextCallId++, method, params }));
	}

	#onExtensionMessage(message: typeof relaySchemas.value.extensionMessage.infer): void {
		if (message.id !== undefined && this.#pending.has(message.id)) {
			const pending = this.#pending.get(message.id);
			this.#pending.delete(message.id);
			if (!pending) return;
			clearTimeout(pending.timer);
			if (message.error !== undefined) {
				pending.reject(new ExtensionRpcError(errorText(message.error), extractRpcErrorCode(message.error)));
			} else pending.resolve(message.result);
			return;
		}
		if (message.method === undefined) return;
		const params = message.params ?? [];
		switch (message.method) {
			case "chrome.debugger.onEvent":
				this.#onDebuggerEvent(params);
				return;
			case "chrome.debugger.onDetach": {
				const source = relaySchemas.value.debugSource(params[0]);
				if (!(source instanceof type.errors)) this.#dropTab(source.tabId);
				return;
			}
			case "chrome.tabs.onRemoved":
				if (typeof params[0] === "number") {
					this.#pendingRemoval.delete(params[0]);
					this.#dropTab(params[0]);
				}
				return;
			case "chrome.tabs.onAttached": {
				const tabId = params[0];
				const attachInfo = relaySchemas.value.tabAttachInfo(params[1]);
				if (typeof tabId !== "number" || attachInfo instanceof type.errors) return;
				this.#eventsObserved.onAttached = true;
				const tracked = this.#tabs.get(tabId);
				if (tracked) tracked.windowId = attachInfo.newWindowId;
				return;
			}
			case "chrome.tabs.onDetached": {
				const tabId = params[0];
				const detachInfo = relaySchemas.value.tabDetachInfo(params[1]);
				if (typeof tabId !== "number" || detachInfo instanceof type.errors) return;
				this.#eventsObserved.onDetached = true;
				const tracked = this.#tabs.get(tabId);
				if (tracked) tracked.windowId = undefined;
				return;
			}
			case "chrome.tabs.onUpdated": {
				const tabId = params[0];
				const changeInfo = relaySchemas.value.tabUpdateInfo(params[1]);
				if (typeof tabId !== "number" || changeInfo instanceof type.errors) return;
				this.#eventsObserved.onUpdated = true;
				const tracked = this.#tabs.get(tabId);
				if (!tracked) return;
				const snapshot = params[2] === undefined ? undefined : relaySchemas.value.tabUpdateSnapshot(params[2]);
				const validSnapshot = snapshot instanceof type.errors ? undefined : snapshot;
				if (validSnapshot?.windowId !== undefined) tracked.windowId = validSnapshot.windowId;
				if (changeInfo.url !== undefined) tracked.url = changeInfo.url;
				else if (validSnapshot?.url !== undefined) tracked.url = validSnapshot.url;
				else if (validSnapshot?.pendingUrl !== undefined) tracked.url = validSnapshot.pendingUrl;
				if (changeInfo.title !== undefined) tracked.title = changeInfo.title;
				else if (validSnapshot?.title !== undefined) tracked.title = validSnapshot.title;
				return;
			}
			case "chrome.tabs.onReplaced": {
				const addedTabId = params[0];
				const removedTabId = params[1];
				if (typeof addedTabId !== "number" || typeof removedTabId !== "number") return;
				this.#eventsObserved.onReplaced = true;
				this.#pendingRemoval.delete(removedTabId);
				// Remove the stale ownership record without claiming or closing the unverified replacement tab.
				this.#dropTab(removedTabId);
				return;
			}
			case "chrome.tabs.onCreated": {
				const tab = relaySchemas.value.tab(params[0]);
				if (tab instanceof type.errors) return;
				const landing = tab.pendingUrl ?? tab.url;
				if (this.#bootstrapUrl !== undefined && landing === this.#bootstrapUrl) {
					this.#log("extension bootstrap claimed", { port: this.port, tabId: tab.id });
					this.#bootstrapUrl = undefined;
					this.#pendingBootstrapTabs.add(tab.id);
					this.#bootstrapReady = this.#registerTab(tab.id, true, tab.windowId)
						.then(() => {
							this.#bootstrapTabId = tab.id;
							this.#markReady();
						})
						.catch(error => {
							this.#log("could not adopt connect tab", { error: errorText(error) });
							throw error;
						});
					// The session awaits this promise. An event can arrive before that await is installed.
					void this.#bootstrapReady.catch(() => undefined);
					return;
				}
				const openerTab = tab.openerTabId === undefined ? undefined : this.#tabs.get(tab.openerTabId);
				if (!openerTab) return;
				if (openerTab.ownerId !== undefined && this.#drainingLanes.has(openerTab.ownerId)) {
					this.#fireAndForget("chrome.tabs.remove", [tab.id]);
					return;
				}
				if (landing !== undefined && landing !== "") {
					const decision = checkNavigation(landing);
					if (!decision.allowed) {
						this.#audit(tab.id, landing, decision);
						this.#fireAndForget("chrome.tabs.remove", [tab.id]);
						return;
					}
				}
				void this.#registerTab(tab.id, false, tab.windowId, openerTab.ownerId).catch(error =>
					this.#log("could not adopt a popup", { error: errorText(error) }),
				);
				return;
			}
		}
	}

	#onDebuggerEvent(params: unknown[]): void {
		const source = relaySchemas.value.debugSource(params[0]);
		const method = params[1];
		if (source instanceof type.errors || typeof method !== "string") return;
		const tab = this.#tabs.get(source.tabId);
		if (!tab) return;
		const eventParams = params[2];
		if (method === "Fetch.requestPaused") {
			this.#onRequestPaused(source, eventParams);
			return;
		}
		if (method === "Target.attachedToTarget") {
			const attached = relaySchemas.value.attached(eventParams);
			if (attached instanceof type.errors) return;
			this.#childSessions.set(attached.sessionId, tab.tabId);
			void this.#gateChild(tab, source, attached, eventParams).catch(error =>
				this.#log("could not gate a child session", { error: errorText(error) }),
			);
			return;
		}
		if (method === "Target.detachedFromTarget") {
			const detached = relaySchemas.value.attached(eventParams);
			if (!(detached instanceof type.errors)) this.#childSessions.delete(detached.sessionId);
		} else if (method === "Target.targetInfoChanged") {
			const changed = relaySchemas.value.targetInfoChanged(eventParams);
			if (!(changed instanceof type.errors) && changed.targetInfo.targetId === tab.mainFrameId) {
				if (changed.targetInfo.url !== undefined) tab.url = changed.targetInfo.url;
				if (changed.targetInfo.title !== undefined) tab.title = changed.targetInfo.title;
			}
		} else if (method === "Page.frameNavigated" && source.sessionId === undefined) {
			const navigated = relaySchemas.value.frameNavigated(eventParams);
			if (!(navigated instanceof type.errors) && navigated.frame.parentId === undefined) {
				this.#onMainFrameNavigated(tab, navigated.frame.url);
			}
		}
		this.#forwardEvent(tab, source, method, eventParams);
	}

	#forwardEvent(
		tab: OwnedTab,
		source: { tabId: number; sessionId?: string },
		method: string,
		eventParams: unknown,
	): void {
		for (const client of this.#clients.values()) {
			for (const [sessionId, tabId] of client.sessions) {
				if (tabId !== tab.tabId) continue;
				this.#send(client, { sessionId: source.sessionId ?? sessionId, method, params: eventParams ?? {} });
			}
		}
	}

	/**
	 * A child target (iframe, popup frame, worker) starts paused because the relay owns auto-attach with
	 * `waitForDebuggerOnStart`. Gate it first, then resume it, then tell the client. A target that cannot
	 * be gated fails closed: it is never resumed, never shown, and never detached (a detach lets Chrome
	 * resume it). The relay asks Chrome to close it instead.
	 */
	async #gateChild(
		tab: OwnedTab,
		source: { tabId: number; sessionId?: string },
		attached: typeof relaySchemas.value.attached.infer,
		eventParams: unknown,
	): Promise<void> {
		const debuggee = { tabId: tab.tabId, sessionId: attached.sessionId };
		try {
			await this.#enableFetchGate(debuggee, !(attached.targetInfo?.type ?? "").endsWith("worker"));
			await this.#call("chrome.debugger.sendCommand", [debuggee, "Target.setAutoAttach", AUTO_ATTACH]);
		} catch (error) {
			this.#childSessions.delete(attached.sessionId);
			const targetId = attached.targetInfo?.targetId;
			if (targetId !== undefined) {
				await this.#call("chrome.debugger.sendCommand", [
					{ tabId: tab.tabId },
					"Target.closeTarget",
					{ targetId },
				]).catch(closeError => this.#log("could not close an ungated target", { error: errorText(closeError) }));
			}
			throw error;
		}
		if (attached.waitingForDebugger === true) {
			await this.#call("chrome.debugger.sendCommand", [debuggee, "Runtime.runIfWaitingForDebugger", {}]);
		}
		if (this.#tabs.has(tab.tabId)) this.#forwardEvent(tab, source, "Target.attachedToTarget", eventParams);
	}

	/**
	 * Pause every request of a debuggee so the policy runs before the request leaves, cookies included,
	 * and keep its pages from opening popups. A popup is a new tab that Chrome loads before the debugger
	 * can attach, and the extension offers no browser-level target to pause it on, so the pause cannot
	 * happen at the new tab. Two layers stop it at the source instead: the guard script, and a sandbox
	 * header (no `allow-popups`) on every document response, which Chrome enforces for paths no script sees.
	 */
	async #enableFetchGate(debuggee: { tabId: number; sessionId?: string }, hasDocuments: boolean): Promise<void> {
		await this.#call("chrome.debugger.sendCommand", [
			debuggee,
			"Fetch.enable",
			{ patterns: [{ urlPattern: "*", requestStage: "Request" }] },
		]);
		// Workers have no document: the Page and Network domains do not exist on them, so only pages and
		// frames get the popup guard and the service-worker bypass.
		if (!hasDocuments) return;
		await this.#call("chrome.debugger.sendCommand", [
			debuggee,
			"Page.addScriptToEvaluateOnNewDocument",
			{ source: POPUP_GUARD_SOURCE, runImmediately: true },
		]);
		// A service worker answers a page's requests from its own context, which the debugger gate of this
		// tab never sees. Pages go around it, so every request they make is paused and judged here.
		await this.#call("chrome.debugger.sendCommand", [debuggee, "Network.setBypassServiceWorker", { bypass: true }]);
	}

	/**
	 * Decide a paused request. Documents (top level, frames, every redirect hop) must pass the full
	 * policy. Other resources fail only when they target a production host. Fails closed on error.
	 * A document response of the main frame (second pause, asked for by the first) is let through with the popup sandbox added.
	 */
	#onRequestPaused(source: { tabId: number; sessionId?: string }, params: unknown): void {
		const paused = relaySchemas.value.requestPaused(params);
		if (paused instanceof type.errors) return;
		const debuggee = source.sessionId === undefined ? { tabId: source.tabId } : source;
		const answer = (cdpMethod: string, body: Record<string, unknown>): Promise<unknown> =>
			this.#call("chrome.debugger.sendCommand", [debuggee, cdpMethod, { requestId: paused.requestId, ...body }]);
		const failClosed = (error: unknown): void => {
			this.#log("could not answer a paused request", { error: errorText(error) });
			answer("Fetch.failRequest", { errorReason: "BlockedByClient" }).catch(() => {});
		};
		if (paused.responseStatusCode !== undefined || paused.responseErrorReason !== undefined) {
			const status = paused.responseStatusCode;
			// The request stage already judged this URL. An error or a redirect has no document to sandbox.
			if (paused.responseErrorReason !== undefined || status === undefined || (status >= 300 && status < 400)) {
				answer("Fetch.continueRequest", {}).catch(failClosed);
				return;
			}
			// The header is set by answering from the body Chrome already fetched. Chrome does not re-read
			// Content-Security-Policy from a continueResponse override (measured: popups still opened). The body
			// arrives decoded, so the encoding and length headers no longer describe it.
			const sandboxed = [
				...(paused.responseHeaders ?? []).filter(
					header =>
						!["content-encoding", "content-length", "transfer-encoding"].includes(header.name.toLowerCase()),
				),
				{ name: "Content-Security-Policy", value: POPUP_SANDBOX_POLICY },
			];
			answer("Fetch.getResponseBody", {})
				.then(body => {
					const parsed = relaySchemas.value.responseBody(body);
					if (parsed instanceof type.errors) throw new Error("no response body");
					const { body: content, base64Encoded } = parsed;
					return answer("Fetch.fulfillRequest", {
						responseCode: status,
						...(paused.responseStatusText ? { responsePhrase: paused.responseStatusText } : {}),
						responseHeaders: sandboxed,
						body: base64Encoded ? content : Buffer.from(content, "utf8").toString("base64"),
					});
				})
				.catch(failClosed);
			return;
		}
		const url = paused.request.url;
		let allowed: boolean;
		if (paused.resourceType === "Document") {
			const decision = checkNavigation(url);
			if (!decision.allowed) this.#audit(source.tabId, url, decision);
			allowed = decision.allowed;
		} else if (url.startsWith("data:") || url.startsWith("blob:")) {
			allowed = true;
		} else {
			allowed = !isProductionUrl(url);
		}
		if (!allowed) {
			answer("Fetch.failRequest", { errorReason: "BlockedByClient" }).catch(failClosed);
			return;
		}
		// Only a top-level document on a public host is sandboxed. A sub-frame inherits the flags from it, and
		// intercepting a cross-site sub-frame response makes Chrome fail that navigation. A page answered
		// through Fetch.fulfillRequest loses its address space, and Chrome's local network access check then
		// blocks it from reaching other local origins, which would break a local dev stack (frontend on one
		// port, API on another). A local-network page therefore keeps the guard script as its only popup layer.
		const isSandboxedDocument =
			paused.resourceType === "Document" &&
			source.sessionId === undefined &&
			paused.frameId !== undefined &&
			paused.frameId === this.#tabs.get(source.tabId)?.mainFrameId &&
			!isLocalNetworkUrl(url);
		answer("Fetch.continueRequest", isSandboxedDocument ? { interceptResponse: true } : {}).catch(failClosed);
	}

	/** A page can navigate itself (redirect, link, script). Catch the landing and send the tab to about:blank. */
	#onMainFrameNavigated(tab: OwnedTab, url: string): void {
		tab.url = url;
		const decision = checkNavigation(url);
		this.#audit(tab.tabId, url, decision);
		if (decision.allowed) return;
		void this.#call("chrome.debugger.sendCommand", [
			{ tabId: tab.tabId },
			"Page.navigate",
			{ url: "about:blank" },
		]).catch(error => this.#log("could not leave a refused page", { error: errorText(error) }));
	}

	#audit(tabId: number, url: string, decision: PolicyDecision): void {
		let origin = "invalid";
		try {
			origin = new URL(url).origin;
		} catch {}
		const entry: NavigationAudit = decision.allowed
			? { tabId, origin, allowed: true }
			: { tabId, origin, allowed: false, reason: decision.reason };
		logger.info(redactSecrets(`extension navigation ${entry.allowed ? "allowed" : "refused"}`, this.#scrub), {
			tabId,
			origin,
		});
		this.#onAudit?.(entry);
	}

	// ----- Live query, reconciliation, grants and serialized close --------------------------

	async #queryChromeTabs(timeoutMs = EXTENSION_CALL_TIMEOUT_MS): Promise<QueryTabsOutcome> {
		if (!this.extensionConnected) {
			return { kind: "unavailable", reason: "The extension is not connected." };
		}
		if (this.#liveInventory === "unsupported") {
			return { kind: "unsupported", reason: "The connected extension does not support chrome.tabs.query." };
		}
		let raw: unknown;
		try {
			raw = await this.#call("chrome.tabs.query", [{}], timeoutMs);
		} catch (error) {
			const reason = redactSecrets(errorText(error), this.#scrub);
			if (!this.extensionConnected) return { kind: "unavailable", reason };
			// Only explicit unsupported-method errors latch `#liveInventory = "unsupported"`, and never
			// after live inventory already succeeded on this connection generation.
			if (this.#liveInventory === "unknown" && isUnsupportedTabsQueryError(error)) {
				this.#liveInventory = "unsupported";
				return { kind: "unsupported", reason };
			}
			return { kind: "error", reason };
		}
		if (!Array.isArray(raw)) {
			const reason = "The connected extension did not return a tab array for chrome.tabs.query.";
			return { kind: "error", reason };
		}
		const tabs: QueriedChromeTab[] = [];
		for (const item of raw) {
			const parsed = relaySchemas.value.queriedTab(item);
			if (parsed instanceof type.errors) {
				const reason = "chrome.tabs.query returned a malformed tab entry.";
				return { kind: "error", reason };
			}
			tabs.push(parsed);
		}
		this.#liveInventory = "supported";
		const liveIds = new Set(tabs.map(tab => tab.id));
		for (const removingId of [...this.#pendingRemoval]) {
			if (!liveIds.has(removingId)) this.#pendingRemoval.delete(removingId);
		}
		let withMetadata = 0;
		for (const tab of tabs) {
			if (tab.url !== undefined || tab.pendingUrl !== undefined || tab.title !== undefined) withMetadata++;
		}
		const metadataStatus: "full" | "partial" | "metadata-denied" =
			tabs.length === 0
				? "full"
				: withMetadata === 0
					? "metadata-denied"
					: withMetadata === tabs.length
						? "full"
						: "partial";
		this.#metadataAccess = metadataStatus;
		return { kind: "live", tabs, metadataStatus };
	}

	#reconcileWithLiveTabs(liveTabs: readonly QueriedChromeTab[]): {
		keptTabIds: number[];
		removedStaleTabIds: number[];
		untrackedLiveCount: number;
	} {
		const liveById = new Map<number, QueriedChromeTab>();
		for (const liveTab of liveTabs) liveById.set(liveTab.id, liveTab);
		const keptTabIds: number[] = [];
		const removedStaleTabIds: number[] = [];
		for (const [tabId, tracked] of [...this.#tabs.entries()]) {
			const live = liveById.get(tabId);
			if (!live) {
				removedStaleTabIds.push(tabId);
				this.#pendingRemoval.delete(tabId);
				this.#dropTab(tabId);
				continue;
			}
			if (live.windowId !== undefined) tracked.windowId = live.windowId;
			if (live.url !== undefined) tracked.url = live.url;
			else if (live.pendingUrl !== undefined) tracked.url = live.pendingUrl;
			if (live.title !== undefined) tracked.title = live.title;
			keptTabIds.push(tabId);
		}
		let untrackedLiveCount = 0;
		for (const liveTab of liveTabs) {
			if (!this.#tabs.has(liveTab.id)) untrackedLiveCount++;
		}
		return {
			keptTabIds: keptTabIds.sort((a, b) => a - b),
			removedStaleTabIds: removedStaleTabIds.sort((a, b) => a - b),
			untrackedLiveCount,
		};
	}

	#enqueueClose<T>(operation: () => Promise<T>): Promise<T> {
		const run = this.#closeChain.then(operation);
		this.#closeChain = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	#validateAndConsumeGrant(
		grantId: string,
		callerOwnerId: string,
		expectedTabId?: number,
	): { ok: true; grant: StoredApprovalGrant } | { ok: false; reason: string } {
		const grant = this.#approvalGrants.get(grantId);
		if (!grant) return { ok: false, reason: "Approval grant is unknown." };
		if (grant.consumed) return { ok: false, reason: "Approval grant has already been used." };
		if (grant.ownerId !== callerOwnerId) return { ok: false, reason: "Approval grant belongs to another lane." };
		if (expectedTabId !== undefined && grant.tabId !== expectedTabId) {
			return { ok: false, reason: "Approval grant does not match the target tab." };
		}
		if (grant.generation !== this.#generation) {
			this.#approvalGrants.delete(grantId);
			return { ok: false, reason: "Approval grant is stale after extension reconnect." };
		}
		if (Date.now() > grant.expiresAt) {
			this.#approvalGrants.delete(grantId);
			return { ok: false, reason: "Approval grant has expired." };
		}
		grant.consumed = true;
		return { ok: true, grant };
	}

	async #closeTabLocked(
		tabId: number,
		opts: {
			ownerId?: string;
			expectedWindowId?: number;
			allowOwnerless: boolean;
			requireLiveWindowPreservation: boolean;
			timeoutMs?: number;
			candidateIds?: ReadonlySet<number>;
			abortedWindows?: Set<number>;
			externalBaselines?: Map<number, Set<number>>;
		},
	): Promise<TabCloseResult> {
		const tracked = this.#tabs.get(tabId);
		if (tracked) {
			if (tracked.ownerId !== undefined && tracked.ownerId !== opts.ownerId) {
				return {
					tabId,
					targetId: tracked.targetId,
					windowId: tracked.windowId,
					outcome: "retained-owner-conflict",
					reason: "Cannot close a tab owned by another lane.",
				};
			}
			if (tracked.ownerId === undefined && !opts.allowOwnerless) {
				return {
					tabId,
					targetId: tracked.targetId,
					windowId: tracked.windowId,
					outcome: "retained-owner-conflict",
					reason: "Cannot close an ownerless tab without an exact approval grant.",
				};
			}
		}
		if (!this.extensionConnected) {
			return {
				tabId,
				...(tracked === undefined ? {} : { targetId: tracked.targetId, windowId: tracked.windowId }),
				outcome: "retryable-error",
				reason: "The extension is not connected.",
			};
		}
		if (tracked) tracked.lifecycleState = "closing";

		const queried = await this.#queryChromeTabs(opts.timeoutMs ?? EXTENSION_CALL_TIMEOUT_MS);
		if (queried.kind === "unavailable" || queried.kind === "error") {
			if (tracked) tracked.lifecycleState = tracked.ownerId === undefined ? "attached" : "owned";
			return {
				tabId,
				...(tracked === undefined ? {} : { targetId: tracked.targetId, windowId: tracked.windowId }),
				outcome: "retryable-error",
				reason: queried.reason,
			};
		}
		if (queried.kind === "unsupported") {
			if (opts.requireLiveWindowPreservation || tracked === undefined) {
				if (tracked) tracked.lifecycleState = tracked.ownerId === undefined ? "attached" : "owned";
				return {
					tabId,
					...(tracked === undefined ? {} : { targetId: tracked.targetId, windowId: tracked.windowId }),
					outcome: "retained-identity-unknown",
					reason: "Live tabs.query is unavailable, so window preservation cannot be verified for this tab.",
				};
			}
			this.#pendingRemoval.add(tabId);
			this.#fireAndForget("chrome.tabs.remove", [tabId]);
			this.#dropTab(tabId);
			return {
				tabId,
				targetId: tracked.targetId,
				windowId: tracked.windowId,
				outcome: "closed",
			};
		}

		// Live query succeeded: revalidate target existence, current window, external changes, and last-tab constraint.
		const liveTab = queried.tabs.find(candidate => candidate.id === tabId);
		if (!liveTab) {
			this.#pendingRemoval.delete(tabId);
			this.#dropTab(tabId);
			return {
				tabId,
				...(tracked === undefined ? {} : { targetId: tracked.targetId, windowId: tracked.windowId }),
				outcome: "already-closed",
			};
		}
		if (liveTab.windowId === undefined) {
			if (tracked) tracked.lifecycleState = tracked.ownerId === undefined ? "attached" : "owned";
			return {
				tabId,
				...(tracked === undefined ? {} : { targetId: tracked.targetId }),
				outcome: "retained-identity-unknown",
				reason: "Live tab window membership is unknown.",
			};
		}
		const currentWindowId = liveTab.windowId;
		if (tracked) tracked.windowId = currentWindowId;
		if (opts.expectedWindowId !== undefined && currentWindowId !== opts.expectedWindowId) {
			if (tracked) tracked.lifecycleState = tracked.ownerId === undefined ? "attached" : "owned";
			return {
				tabId,
				...(tracked === undefined ? {} : { targetId: tracked.targetId }),
				windowId: currentWindowId,
				outcome: "retained-window-moved",
				reason: `Tab ${tabId} moved from window ${opts.expectedWindowId} to window ${currentWindowId}; revalidation refused close.`,
			};
		}

		const liveInWindow = queried.tabs.filter(
			candidate => candidate.windowId === currentWindowId && !this.#pendingRemoval.has(candidate.id),
		);
		if (opts.abortedWindows?.has(currentWindowId)) {
			if (tracked) tracked.lifecycleState = tracked.ownerId === undefined ? "attached" : "owned";
			return {
				tabId,
				...(tracked === undefined ? {} : { targetId: tracked.targetId }),
				windowId: currentWindowId,
				outcome: liveInWindow.length <= 1 ? "retained-last-tab" : "retained-external-conflict",
				reason: `Aborted remaining closes in window ${currentWindowId} after conflicting external change.`,
			};
		}
		if (opts.externalBaselines && opts.candidateIds) {
			const nonCandidateIds = new Set(
				liveInWindow.filter(candidate => !opts.candidateIds?.has(candidate.id)).map(candidate => candidate.id),
			);
			const baseline = opts.externalBaselines.get(currentWindowId);
			if (!baseline) {
				opts.externalBaselines.set(currentWindowId, nonCandidateIds);
			} else {
				const externalDisappeared = [...baseline].some(externalId => !nonCandidateIds.has(externalId));
				if (externalDisappeared) {
					opts.abortedWindows?.add(currentWindowId);
					if (tracked) tracked.lifecycleState = tracked.ownerId === undefined ? "attached" : "owned";
					return {
						tabId,
						...(tracked === undefined ? {} : { targetId: tracked.targetId }),
						windowId: currentWindowId,
						outcome: liveInWindow.length <= 1 ? "retained-last-tab" : "retained-external-conflict",
						reason: `Conflicting external change detected in window ${currentWindowId}; aborted remaining closes.`,
					};
				}
			}
		}

		if (liveInWindow.length <= 1) {
			if (tracked) tracked.lifecycleState = tracked.ownerId === undefined ? "attached" : "owned";
			return {
				tabId,
				...(tracked === undefined ? {} : { targetId: tracked.targetId }),
				windowId: currentWindowId,
				outcome: "retained-last-tab",
				reason: `Cannot close the last remaining tab in window ${currentWindowId}.`,
			};
		}

		this.#pendingRemoval.add(tabId);
		this.#fireAndForget("chrome.tabs.remove", [tabId]);
		this.#dropTab(tabId);
		return {
			tabId,
			...(tracked === undefined ? {} : { targetId: tracked.targetId }),
			windowId: currentWindowId,
			outcome: "closed",
		};
	}

	// ----- Tabs and sessions ---------------------------------------------------------------

	#canAccessTab(client: CdpClient, tab: OwnedTab): boolean {
		if (tab.ownerId === undefined) return true;
		return client.ownerId !== undefined && client.ownerId === tab.ownerId;
	}

	#canCloseTab(
		client: CdpClient,
		tab: OwnedTab,
		approvalGrantId?: string,
	): { allowed: true; expectedWindowId?: number } | { allowed: false; reason: string } {
		if (tab.ownerId !== undefined) {
			if (client.ownerId === tab.ownerId) return { allowed: true };
			return { allowed: false, reason: "Cannot close a tab owned by another lane." };
		}
		if (client.ownerId === undefined) return { allowed: true };
		if (approvalGrantId === undefined) {
			return {
				allowed: false,
				reason: "Closing an ownerless tab from an authenticated lane requires an exact approval grant.",
			};
		}
		const validated = this.#validateAndConsumeGrant(approvalGrantId, client.ownerId, tab.tabId);
		if (!validated.ok) return { allowed: false, reason: validated.reason };
		return { allowed: true, expectedWindowId: validated.grant.expectedWindowId };
	}

	async #registerTab(tabId: number, bootstrap = false, windowId?: number, ownerId?: string): Promise<OwnedTab> {
		let mainFrameId: string;
		let url = "about:blank";
		let title = "";
		try {
			await this.#call("chrome.debugger.attach", [{ tabId }, "1.3"]);
			await this.#enableFetchGate({ tabId }, true);
			await this.#call("chrome.debugger.sendCommand", [{ tabId }, "Target.setAutoAttach", AUTO_ATTACH]);
			// Chrome names a page's main frame after its target. Needed to tell its document from a sub-frame's.
			const info = relaySchemas.value.targetInfo(
				await this.#call("chrome.debugger.sendCommand", [{ tabId }, "Target.getTargetInfo", {}]),
			);
			if (info instanceof type.errors) throw new Error("Chrome did not name the main frame of the tab.");
			mainFrameId = info.targetInfo.targetId;
			if (!bootstrap) {
				url = info.targetInfo.url ?? url;
				title = info.targetInfo.title ?? title;
			}
			if (bootstrap)
				await this.#call("chrome.debugger.sendCommand", [{ tabId }, "Page.navigate", { url: "about:blank" }]);
			if (bootstrap && (this.#closed || !this.#pendingBootstrapTabs.has(tabId)))
				throw new Error("The bootstrap registration was cancelled.");
		} catch (error) {
			// Fail closed: a tab we cannot gate is never exposed. A detach alone leaves a page that has
			// already loaded running with no gate, so the tab is removed as well.
			if (!bootstrap || this.#pendingBootstrapTabs.delete(tabId)) {
				this.#fireAndForget("chrome.tabs.remove", [tabId]);
				this.#fireAndForget("chrome.debugger.detach", [{ tabId }]);
			}
			throw error;
		}
		if (bootstrap) this.#pendingBootstrapTabs.delete(tabId);
		const tab: OwnedTab = {
			tabId,
			windowId,
			targetId: `ext-${tabId}`,
			mainFrameId,
			url,
			title,
			ownerId,
			generation: this.#generation,
			lifecycleState: ownerId === undefined ? "attached" : "owned",
		};
		this.#tabs.set(tabId, tab);
		for (const client of this.#clients.values()) {
			if (!this.#canAccessTab(client, tab)) continue;
			if (client.discover)
				this.#send(client, {
					method: "Target.targetCreated",
					params: { targetInfo: this.#targetInfo(tab, false) },
				});
			if (client.autoAttach) this.#attachClient(client, tab);
		}
		return tab;
	}

	#targetInfo(tab: OwnedTab, attached: boolean): Record<string, unknown> {
		return {
			targetId: tab.targetId,
			type: "page",
			title: tab.title,
			url: tab.url,
			attached,
			canAccessOpener: false,
		};
	}

	#attachClient(client: CdpClient, tab: OwnedTab): string {
		const sessionId = `ext-s-${this.#nextSessionId++}`;
		client.sessions.set(sessionId, tab.tabId);
		this.#send(client, {
			method: "Target.attachedToTarget",
			params: { sessionId, targetInfo: this.#targetInfo(tab, true), waitingForDebugger: false },
		});
		return sessionId;
	}

	#dropTab(tabId: number): void {
		const tab = this.#tabs.get(tabId);
		if (!tab) return;
		tab.lifecycleState = "closed";
		this.#tabs.delete(tabId);
		for (const [child, owner] of this.#childSessions) if (owner === tabId) this.#childSessions.delete(child);
		for (const client of this.#clients.values()) {
			let hadSession = false;
			for (const [sessionId, owner] of client.sessions) {
				if (owner !== tabId) continue;
				hadSession = true;
				client.sessions.delete(sessionId);
				this.#send(client, { method: "Target.detachedFromTarget", params: { sessionId, targetId: tab.targetId } });
			}
			if (hadSession || this.#canAccessTab(client, tab)) {
				this.#send(client, { method: "Target.targetDestroyed", params: { targetId: tab.targetId } });
			}
		}
	}

	#tabByTargetId(targetId: unknown): OwnedTab | undefined {
		if (typeof targetId !== "string") return undefined;
		for (const tab of this.#tabs.values()) if (tab.targetId === targetId) return tab;
		return undefined;
	}

	// ----- CDP ----------------------------------------------------------------------------

	#send(client: CdpClient, message: Record<string, unknown>): void {
		client.ws.send(JSON.stringify(message));
	}

	#reply(client: CdpClient, id: number, sessionId: string | undefined, body: Record<string, unknown>): void {
		this.#send(client, { id, ...body, ...(sessionId === undefined ? {} : { sessionId }) });
	}

	async #handleCdp(
		client: CdpClient,
		id: number,
		method: string,
		params: Record<string, unknown>,
		sessionId: string | undefined,
		timeoutMs: number | undefined,
	): Promise<void> {
		try {
			const result =
				sessionId === undefined
					? await this.#browserCommand(client, method, params)
					: await this.#sessionCommand(sessionId, client, method, params, timeoutMs);
			this.#reply(client, id, sessionId, { result });
		} catch (error) {
			const mappedTabId =
				sessionId === undefined
					? undefined
					: (client.sessions.get(sessionId) ?? this.#childSessions.get(sessionId));
			const clientTabId =
				mappedTabId ??
				(method === "Target.createTarget"
					? undefined
					: typeof params.targetId === "string"
						? this.#tabByTargetId(params.targetId)?.tabId
						: undefined);
			this.#log("CDP client command failed", {
				port: this.port,
				clientId: client.id,
				...(clientTabId === undefined ? {} : { tabId: clientTabId }),
				cdpMethod: diagnosticMethod(method, this.#scrub),
			});
			const code = error instanceof UnsupportedMethod ? METHOD_NOT_FOUND_CODE : CDP_ERROR_CODE;
			this.#reply(client, id, sessionId, { error: { code, message: redactSecrets(errorText(error), this.#scrub) } });
		}
	}

	async #sessionCommand(
		sessionId: string,
		client: CdpClient,
		method: string,
		params: Record<string, unknown>,
		timeoutMs: number | undefined,
	): Promise<unknown> {
		if (client.ownerId !== undefined && this.#drainingLanes.has(client.ownerId)) {
			throw new Error("Lane is shutting down and no longer accepts commands.");
		}
		const rootTab = client.sessions.get(sessionId);
		const childTab = this.#childSessions.get(sessionId);
		const tabId = rootTab ?? childTab;
		const tab = tabId === undefined ? undefined : this.#tabs.get(tabId);
		if (tabId === undefined || !tab || !this.#canAccessTab(client, tab)) {
			throw new Error(`Session ${sessionId} is not attached.`);
		}
		// Child sessions belong to the tab's root debuggee; require the client to hold a session on that tab.
		if (rootTab === undefined && ![...client.sessions.values()].includes(tabId)) {
			throw new Error(`Session ${sessionId} is not attached.`);
		}
		// The relay owns auto-attach (it is what keeps new targets paused until they are gated). A client's
		// own call is acknowledged and ignored, so it can neither turn auto-attach off nor widen it.
		if (method === "Target.setAutoAttach") return {};
		const blocked = checkCdpMethod(method);
		if (!blocked.allowed) throw new Error(blocked.reason);
		if (method === "Page.close") {
			const approvalGrantId = typeof params.approvalGrantId === "string" ? params.approvalGrantId : undefined;
			const auth = this.#canCloseTab(client, tab, approvalGrantId);
			if (!auth.allowed) throw new Error(auth.reason);
			const closeResult = await this.#enqueueClose(() =>
				this.#closeTabLocked(tab.tabId, {
					ownerId: client.ownerId,
					expectedWindowId: auth.expectedWindowId,
					allowOwnerless: true,
					requireLiveWindowPreservation: false,
				}),
			);
			if (closeResult.outcome !== "closed" && closeResult.outcome !== "already-closed") {
				throw new Error(closeResult.reason ?? `Cannot close tab ${tab.tabId}: ${closeResult.outcome}.`);
			}
			return {};
		}
		if (method === "Page.navigate" && typeof params.url === "string") this.#checkNavigationOrThrow(tabId, params.url);
		const debuggee = rootTab !== undefined ? { tabId } : { tabId, sessionId };
		const key = rootTab !== undefined ? `${tabId}:root` : `${tabId}:${sessionId}`;
		if (method === "Page.createIsolatedWorld") {
			// Creation, guard run and the client's reply are one step. The next command of this session
			// waits for it, so a pipelined command cannot reach a world before the guard has.
			const run = (this.#worldLocks.get(key) ?? Promise.resolve()).then(() =>
				this.#createGuardedWorld(key, debuggee, method, params),
			);
			const settled = run.then(
				() => undefined,
				() => undefined,
			);
			this.#worldLocks.set(key, settled);
			void settled.then(() => {
				if (this.#worldLocks.get(key) === settled) this.#worldLocks.delete(key);
			});
			return run;
		}
		await this.#worldLocks.get(key);
		for (const field of ["contextId", "executionContextId"]) {
			if (this.#unguardedWorlds.has(`${key}:${String(params[field])}`)) {
				throw new Error("That isolated world could not be guarded and is refused.");
			}
		}
		const result = await this.#call(
			"chrome.debugger.sendCommand",
			[debuggee, method, params],
			extensionCdpTimeout(timeoutMs) ?? FORWARDED_CDP_TIMEOUT_MS,
		);
		return result ?? {};
	}

	/**
	 * An isolated world has its own `Worker` and `ServiceWorkerContainer`, which the document guard script
	 * (main world only) never reaches. Puppeteer needs these worlds for ordinary work, so run the guard in
	 * each one before the client hears its context id. If the guard fails the command fails, and the world
	 * is remembered as unguarded so no later command can use it.
	 */
	async #createGuardedWorld(
		key: string,
		debuggee: { tabId: number; sessionId?: string },
		method: string,
		params: Record<string, unknown>,
	): Promise<unknown> {
		const created = await this.#call("chrome.debugger.sendCommand", [debuggee, method, params]);
		const contextId = (created as { executionContextId?: unknown } | undefined)?.executionContextId;
		if (typeof contextId !== "number") throw new Error("Isolated world refused: no context id to guard.");
		const worldKey = `${key}:${contextId}`;
		this.#unguardedWorlds.add(worldKey);
		const guard = await this.#call("chrome.debugger.sendCommand", [
			debuggee,
			"Runtime.evaluate",
			{ expression: POPUP_GUARD_SOURCE, contextId },
		]);
		if ((guard as { exceptionDetails?: unknown } | undefined)?.exceptionDetails !== undefined) {
			throw new Error("Isolated world refused: the guard script failed in it.");
		}
		this.#unguardedWorlds.delete(worldKey);
		return created;
	}

	#checkNavigationOrThrow(tabId: number, url: string): void {
		const decision = checkNavigation(url);
		this.#audit(tabId, url, decision);
		if (!decision.allowed) throw new Error(decision.reason);
	}

	async #browserCommand(client: CdpClient, method: string, params: Record<string, unknown>): Promise<unknown> {
		switch (method) {
			case "Browser.getVersion":
				return {
					protocolVersion: "1.3",
					product: "Chrome/extension-relay",
					revision: "0",
					userAgent: "veyyon-extension-relay",
					jsVersion: "0",
				};
			case "Browser.close":
				// Never close the operator's Chrome. The caller is done; drop its socket.
				setImmediate(() => client.ws.close(1000, "closed"));
				return {};
			case "Target.getBrowserContexts":
				return { browserContextIds: [] };
			case "Target.setDiscoverTargets": {
				client.discover = params.discover === true;
				if (client.discover) {
					for (const tab of this.#tabs.values()) {
						if (!this.#canAccessTab(client, tab)) continue;
						this.#send(client, {
							method: "Target.targetCreated",
							params: { targetInfo: this.#targetInfo(tab, false) },
						});
					}
				}
				return {};
			}
			case "Target.setAutoAttach": {
				client.autoAttach = params.autoAttach === true;
				if (client.autoAttach) {
					const attachedTabs = new Set(client.sessions.values());
					for (const tab of this.#tabs.values()) {
						if (!this.#canAccessTab(client, tab)) continue;
						if (!attachedTabs.has(tab.tabId)) this.#attachClient(client, tab);
					}
				}
				return {};
			}
			case "Target.getTargets":
				return {
					targetInfos: [...this.#tabs.values()]
						.filter(tab => this.#canAccessTab(client, tab))
						.map(tab => this.#targetInfo(tab, false)),
				};
			case "Target.getTargetInfo": {
				const tab = this.#tabByTargetId(params.targetId);
				if (!tab || !this.#canAccessTab(client, tab)) throw new Error("No such target.");
				return { targetInfo: this.#targetInfo(tab, false) };
			}
			case "Target.attachToTarget": {
				const tab = this.#tabByTargetId(params.targetId);
				if (!tab || !this.#canAccessTab(client, tab)) throw new Error("No such target.");
				return { sessionId: this.#attachClient(client, tab) };
			}
			case "Target.detachFromTarget": {
				if (typeof params.sessionId === "string") client.sessions.delete(params.sessionId);
				return {};
			}
			case "Target.createTarget": {
				if (client.ownerId !== undefined && this.#drainingLanes.has(client.ownerId)) {
					throw new Error("Lane is shutting down and cannot create tabs.");
				}
				const tab = await this.#createOwnedTarget(params, client.ownerId);
				return { targetId: tab.targetId };
			}
			case "Target.closeTarget": {
				const tab = this.#tabByTargetId(params.targetId);
				if (!tab) return { success: false };
				const approvalGrantId = typeof params.approvalGrantId === "string" ? params.approvalGrantId : undefined;
				const auth = this.#canCloseTab(client, tab, approvalGrantId);
				if (!auth.allowed) throw new Error(auth.reason);
				const closeResult = await this.#enqueueClose(() =>
					this.#closeTabLocked(tab.tabId, {
						ownerId: client.ownerId,
						expectedWindowId: auth.expectedWindowId,
						allowOwnerless: true,
						requireLiveWindowPreservation: false,
					}),
				);
				if (closeResult.outcome === "closed" || closeResult.outcome === "already-closed") {
					return { success: true };
				}
				throw new Error(closeResult.reason ?? `Cannot close tab ${tab.tabId}: ${closeResult.outcome}.`);
			}
			default:
				throw new UnsupportedMethod(`${method} is not supported by the extension relay.`);
		}
	}

	async #createOwnedTarget(params: Record<string, unknown>, ownerId?: string): Promise<OwnedTab> {
		const url = typeof params.url === "string" && params.url.length > 0 ? params.url : "about:blank";
		const decision = checkNavigation(url);
		if (!decision.allowed) {
			this.#audit(0, url, decision);
			throw new Error(decision.reason);
		}
		await this.#bootstrapReady;
		let tab = this.#bootstrapTabId === undefined ? undefined : this.#tabs.get(this.#bootstrapTabId);
		this.#bootstrapTabId = undefined;
		if (tab) {
			if (ownerId !== undefined) {
				tab.ownerId = ownerId;
				tab.lifecycleState = "owned";
				// Detach any non-owner clients that attached while the bootstrap tab was unclaimed,
				// and announce it to the claiming lane's clients.
				for (const client of this.#clients.values()) {
					if (this.#canAccessTab(client, tab)) {
						const attachedTabs = new Set(client.sessions.values());
						if (client.discover) {
							this.#send(client, {
								method: "Target.targetCreated",
								params: { targetInfo: this.#targetInfo(tab, false) },
							});
						}
						if (client.autoAttach && !attachedTabs.has(tab.tabId)) this.#attachClient(client, tab);
						continue;
					}
					let hadSession = false;
					for (const [sessionId, attachedTabId] of client.sessions) {
						if (attachedTabId !== tab.tabId) continue;
						hadSession = true;
						client.sessions.delete(sessionId);
						this.#send(client, {
							method: "Target.detachedFromTarget",
							params: { sessionId, targetId: tab.targetId },
						});
					}
					if (hadSession || client.discover) {
						this.#send(client, { method: "Target.targetDestroyed", params: { targetId: tab.targetId } });
					}
				}
			}
		} else {
			const created = relaySchemas.value.tab(
				await this.#call("chrome.tabs.create", [{ url: "about:blank", active: true }]),
			);
			if (created instanceof type.errors) throw new Error("The extension returned no tab.");
			tab = await this.#registerTab(created.id, false, created.windowId, ownerId);
		}
		if (url !== "about:blank") {
			this.#audit(tab.tabId, url, decision);
			const urlBeforeNavigate = tab.url;
			const navResult = await this.#call("chrome.debugger.sendCommand", [
				{ tabId: tab.tabId },
				"Page.navigate",
				{ url },
			]);
			const hasErrorText =
				typeof navResult === "object" &&
				navResult !== null &&
				"errorText" in navResult &&
				typeof navResult.errorText === "string" &&
				navResult.errorText.length > 0;
			// Record the navigated URL when no event already moved the tab (for example,
			// extensions that reject chrome.tabs.query and emit no onUpdated/targetInfoChanged).
			if (!hasErrorText && tab.url === urlBeforeNavigate) {
				tab.url = url;
			}
		}
		return tab;
	}
}

class UnsupportedMethod extends Error {}

class ExtensionRpcError extends Error {
	readonly code: number | undefined;
	constructor(message: string, code?: number) {
		super(message);
		this.code = code;
	}
}

export interface ConnectUrlOptions {
	extensionId: string;
	protocolVersion: number;
	relayUrl: string;
	/** The extension's own token from its status page. */
	token: string;
	clientName: string;
}

/** The extension page that opens the relay connection. Carries two secrets: never log it. */
export function buildConnectUrl(opts: ConnectUrlOptions): string {
	const client = encodeURIComponent(JSON.stringify({ name: opts.clientName }));
	return (
		`chrome-extension://${opts.extensionId}/connect.html?protocolVersion=${opts.protocolVersion}` +
		`&mcpRelayUrl=${encodeURIComponent(opts.relayUrl)}&token=${encodeURIComponent(opts.token)}&client=${client}`
	);
}
