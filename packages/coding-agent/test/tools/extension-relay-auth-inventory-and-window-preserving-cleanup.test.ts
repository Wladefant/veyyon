/**
 * WHY: PR #660 added tool-layer tab ownership checks but left #538 open across four classes of
 * defects on the headless relay/bridge:
 * 1. Raw CDP routes (`Target.closeTarget`, `Page.close`, `Target.getTargets`, `Target.attachToTarget`,
 *    and relay-global `#childSessions` iframe/worker commands) bypassed lane ownership checks.
 * 2. The relay lacked `chrome.tabs.query`, `chrome.tabs.onAttached`, `chrome.tabs.onDetached`,
 *    `chrome.tabs.onUpdated`, and `chrome.tabs.onReplaced` RPC handling, so it could not distinguish
 *    live/partial/metadata-denied/unavailable/empty inventory, detect cross-window moves, preserve
 *    the last tab per window, or reconcile stale/replaced/reconnect records.
 * 3. Approval grants were not single-use, generation-bound, expiry-bound, or window-revalidated.
 * 4. URL path segments, encoded values, fragments, and page titles passed through inventory
 *    unredacted.
 *
 * Driven through the production `ExtensionRelay`, `BrowserTool`, and `tab-supervisor` over real
 * loopback WebSockets; only the external Chrome extension wire endpoint is simulated.
 *
 * GAP: Real installed Chrome extension packaging/permissions and live operator Chrome before/after
 * process-tree RAM measurements are outside headless relay tests and remain verified separately.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ToolSession } from "@veyyon/coding-agent/sdk";
import { BrowserTool } from "@veyyon/coding-agent/tools/web/browser";
import { ExtensionRelay } from "@veyyon/coding-agent/tools/web/browser/extension-relay";
import type { PuppeteerBrowserHandle } from "@veyyon/coding-agent/tools/web/browser/registry";
import type { TabWorkerInbound, TabWorkerOutbound } from "@veyyon/coding-agent/tools/web/browser/tab-protocol";
import {
	getTabsMapForTest,
	type TabSession,
	type WorkerTabSession,
} from "@veyyon/coding-agent/tools/web/browser/tab-supervisor";
import { setAgentDir } from "@veyyon/utils";
import type { Browser } from "puppeteer-core";
import { makeToolSessionAt } from "../helpers/tool-session";

interface RecordedCall {
	method: string;
	params: unknown[];
}

interface SimulatedTab {
	id: number;
	windowId?: number;
	url?: string;
	title?: string;
}

interface Closable {
	close(): void;
}

/** Simulates a Chrome extension over WebSocket with optional `chrome.tabs.query` and live tab table. */
class LiveFakeExtension implements Closable {
	readonly calls: RecordedCall[] = [];
	readonly liveTabs = new Map<number, SimulatedTab>();
	queryMode: "full" | "metadata-denied" | "unsupported" | "error" = "full";
	queryError = "tabs permission revoked";
	onQuery?: (callIndex: number) => void;
	#queryCount = 0;
	#nextTabId: number;
	#defaultWindowId: number;
	readonly #ws: WebSocket;

	private constructor(ws: WebSocket, firstTabId: number, defaultWindowId: number) {
		this.#ws = ws;
		this.#nextTabId = firstTabId;
		this.#defaultWindowId = defaultWindowId;
		ws.onmessage = event => this.#onMessage(String(event.data));
	}

	static async connect(url: string, firstTabId = 100, defaultWindowId = 1): Promise<LiveFakeExtension> {
		const ws = new WebSocket(url);
		const opened = Promise.withResolvers<void>();
		ws.onopen = () => opened.resolve();
		ws.onerror = () => opened.reject(new Error("extension socket failed"));
		await opened.promise;
		return new LiveFakeExtension(ws, firstTabId, defaultWindowId);
	}

	get open(): boolean {
		return this.#ws.readyState === WebSocket.OPEN;
	}

	addLiveTab(tab: SimulatedTab): void {
		this.liveTabs.set(tab.id, { ...tab });
	}

	moveLiveTab(tabId: number, newWindowId: number): void {
		const existing = this.liveTabs.get(tabId);
		const oldWindowId = existing?.windowId;
		if (oldWindowId !== undefined) {
			this.emit("chrome.tabs.onDetached", [tabId, { oldWindowId, oldPosition: 0 }]);
		}
		if (existing) existing.windowId = newWindowId;
		this.emit("chrome.tabs.onAttached", [tabId, { newWindowId, newPosition: 0 }]);
	}

	emit(method: string, params: unknown[]): void {
		this.#ws.send(JSON.stringify({ method, params }));
	}

	callsOf(method: string): RecordedCall[] {
		return this.calls.filter(call => call.method === method);
	}

	removedTabIds(): number[] {
		return this.callsOf("chrome.tabs.remove")
			.map(call => call.params[0])
			.filter((id): id is number => typeof id === "number");
	}

	#onMessage(text: string): void {
		const message: { id: number; method: string; params: unknown[] } = JSON.parse(text);
		this.calls.push({ method: message.method, params: message.params });
		if (message.method === "chrome.tabs.remove") {
			const removedId = message.params[0];
			if (typeof removedId === "number") this.liveTabs.delete(removedId);
			return;
		}
		if (message.method === "chrome.tabs.query") {
			this.#queryCount++;
			this.onQuery?.(this.#queryCount);
			if (this.queryMode === "unsupported") {
				this.#ws.send(
					JSON.stringify({ id: message.id, error: { message: "Command chrome.tabs.query not allowed" } }),
				);
				return;
			}
			if (this.queryMode === "error") {
				this.#ws.send(JSON.stringify({ id: message.id, error: { message: this.queryError } }));
				return;
			}
			const rows = [...this.liveTabs.values()].map(tab =>
				this.queryMode === "metadata-denied"
					? { id: tab.id, ...(tab.windowId === undefined ? {} : { windowId: tab.windowId }) }
					: { ...tab },
			);
			this.#ws.send(JSON.stringify({ id: message.id, result: rows }));
			return;
		}
		let result: unknown = {};
		if (message.method === "chrome.tabs.create") {
			const id = this.#nextTabId++;
			const created: SimulatedTab = {
				id,
				windowId: this.#defaultWindowId,
				url: "about:blank",
				title: "",
			};
			this.liveTabs.set(id, created);
			result = { id, windowId: created.windowId, url: created.url, title: created.title };
		} else if (message.method === "chrome.debugger.sendCommand") {
			const cdpMethod = message.params[1];
			const debuggee = message.params[0] as { tabId?: number };
			if (cdpMethod === "Target.getTargetInfo") {
				const live = debuggee.tabId === undefined ? undefined : this.liveTabs.get(debuggee.tabId);
				result = {
					targetInfo: {
						targetId: `frame-${debuggee.tabId ?? 0}`,
						url: live?.url ?? "about:blank",
						title: live?.title ?? "",
					},
				};
			} else if (cdpMethod === "Page.navigate") {
				const navParams = message.params[2] as { url?: string } | undefined;
				if (debuggee.tabId !== undefined && typeof navParams?.url === "string") {
					const live = this.liveTabs.get(debuggee.tabId);
					if (live) live.url = navParams.url;
				}
			} else if (cdpMethod === "Runtime.evaluate") {
				result = { result: { type: "string", value: "ok" } };
			}
		}
		this.#ws.send(JSON.stringify({ id: message.id, result }));
	}

	close(): void {
		this.#ws.close();
	}
}

interface CdpMessage {
	id?: number;
	method?: string;
	params?: Record<string, unknown>;
	result?: Record<string, unknown>;
	error?: { code: number; message: string };
	sessionId?: string;
}

class CdpTestClient implements Closable {
	readonly events: CdpMessage[] = [];
	readonly #ws: WebSocket;
	readonly #pending = new Map<number, (message: CdpMessage) => void>();
	#nextId = 1;

	private constructor(ws: WebSocket) {
		this.#ws = ws;
		ws.onmessage = event => {
			const message: CdpMessage = JSON.parse(String(event.data));
			const resolve = message.id === undefined ? undefined : this.#pending.get(message.id);
			if (resolve && message.id !== undefined) {
				this.#pending.delete(message.id);
				resolve(message);
			} else {
				this.events.push(message);
			}
		};
	}

	static async connect(url: string): Promise<CdpTestClient> {
		const ws = new WebSocket(url);
		const opened = Promise.withResolvers<void>();
		ws.onopen = () => opened.resolve();
		ws.onerror = () => opened.reject(new Error("cdp socket failed"));
		await opened.promise;
		return new CdpTestClient(ws);
	}

	get closed(): boolean {
		return this.#ws.readyState === WebSocket.CLOSED || this.#ws.readyState === WebSocket.CLOSING;
	}

	send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<CdpMessage> {
		const id = this.#nextId++;
		const { promise, resolve } = Promise.withResolvers<CdpMessage>();
		this.#pending.set(id, resolve);
		this.#ws.send(JSON.stringify({ id, method, params, sessionId }));
		return promise;
	}

	close(): void {
		this.#ws.close();
	}
}

class FakeTabWorker {
	readonly mode = "inline" as const;
	readonly #handlers = new Set<(msg: TabWorkerOutbound) => void>();

	send(msg: TabWorkerInbound): void {
		if (msg.type !== "close") return;
		setImmediate(() => {
			for (const handler of [...this.#handlers]) handler({ type: "closed" });
		});
	}

	onMessage(handler: (msg: TabWorkerOutbound) => void): () => void {
		this.#handlers.add(handler);
		return () => {
			this.#handlers.delete(handler);
		};
	}

	onError(): () => void {
		return () => undefined;
	}

	async terminate(): Promise<void> {}
}

let dir: string;
const relays: ExtensionRelay[] = [];
const closables: Closable[] = [];
const seededTabNames: string[] = [];
const tabMap = getTabsMapForTest() as Map<string, TabSession>;

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "veyyon-ext-538-"));
	setAgentDir(dir);
});

afterEach(async () => {
	for (const name of seededTabNames.splice(0)) tabMap.delete(name);
	for (const item of closables.splice(0)) item.close();
	for (const relay of relays.splice(0)) await relay.close();
	fs.rmSync(dir, { recursive: true, force: true });
});

async function until(check: () => boolean, label: string): Promise<void> {
	const deadline = Date.now() + 3000;
	while (!check()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
		const next = Promise.withResolvers<void>();
		setImmediate(() => next.resolve());
		await next.promise;
	}
}

async function startLiveRelay(instance = "test-538"): Promise<{ relay: ExtensionRelay; ext: LiveFakeExtension }> {
	const relay = ExtensionRelay.start({ instance });
	relays.push(relay);
	const ext = await LiveFakeExtension.connect(relay.extensionUrl, 100, 1);
	closables.push(ext);
	await relay.waitForExtension(2000);
	// Always keep an operator tab in window 1 unless a test specifically removes it.
	ext.addLiveTab({
		id: 900,
		windowId: 1,
		url: "https://operator.example.com/private/SYNTH_OP_PATH?token=SYNTH_OP_QUERY#SYNTH_OP_FRAG",
		title: "Operator Private Doc — SYNTH_OP_TITLE",
	});
	return { relay, ext };
}

function makeToolSession(sessionId?: string): ToolSession {
	return makeToolSessionAt(dir, {
		hasUI: true,
		getSessionSpawns: () => "*",
		getSessionId: () => sessionId ?? null,
	});
}

describe("all-route transport-bound lane authentication on ExtensionRelay", () => {
	test("blocks foreign lanes and unscoped clients from reading, attaching, evaluating, hijacking child sessions, or closing another lane's tab", async () => {
		const { relay, ext } = await startLiveRelay();
		const laneA = await CdpTestClient.connect(relay.cdpUrlForLane("lane-A"));
		const laneB = await CdpTestClient.connect(relay.cdpUrlForLane("lane-B"));
		const unscoped = await CdpTestClient.connect(relay.cdpUrl);
		closables.push(laneA, laneB, unscoped);

		await laneA.send("Target.setDiscoverTargets", { discover: true });
		await laneA.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
		await laneB.send("Target.setDiscoverTargets", { discover: true });
		await laneB.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
		await unscoped.send("Target.setDiscoverTargets", { discover: true });
		await unscoped.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });

		const created = await laneA.send("Target.createTarget", { url: "https://staging.example.com/secret-lane-a" });
		const targetId = String(created.result?.targetId);
		expect(targetId).toBe("ext-100");
		const laneASessionId = String(
			laneA.events.find(event => event.method === "Target.attachedToTarget")?.params?.sessionId,
		);

		// A popup opened by Lane A inherits Lane A's ownership.
		ext.addLiveTab({ id: 101, windowId: 1, url: "https://staging.example.com/popup", title: "Popup" });
		ext.emit("chrome.tabs.onCreated", [{ id: 101, windowId: 1, openerTabId: 100 }]);
		await until(() => relay.tabCount === 2, "lane A popup adoption");

		// A child iframe attaches to Lane A's tab.
		ext.emit("chrome.debugger.onEvent", [
			{ tabId: 100 },
			"Target.attachedToTarget",
			{ sessionId: "child-iframe-a", waitingForDebugger: true, targetInfo: { type: "iframe", targetId: "if-1" } },
		]);
		await until(
			() =>
				laneA.events.some(
					event => event.method === "Target.attachedToTarget" && event.params?.sessionId === "child-iframe-a",
				),
			"child iframe attached to lane A",
		);

		// Foreign lane B and unscoped client saw ZERO Target.targetCreated or Target.attachedToTarget events.
		expect(laneB.events).toEqual([]);
		expect(unscoped.events).toEqual([]);

		// Target.getTargets hides Lane A's tabs from Lane B and unscoped clients.
		expect((await laneA.send("Target.getTargets")).result?.targetInfos).toHaveLength(2);
		expect((await laneB.send("Target.getTargets")).result?.targetInfos).toEqual([]);
		expect((await unscoped.send("Target.getTargets")).result?.targetInfos).toEqual([]);

		const cdpCallsBeforeForeignAttempts = ext.callsOf("chrome.debugger.sendCommand").length;

		// Foreign lane B and unscoped client are refused on every read, attach, child-session, and destructive route.
		for (const caller of [laneB, unscoped]) {
			expect((await caller.send("Target.getTargetInfo", { targetId })).error?.message).toContain("No such target");
			expect((await caller.send("Target.attachToTarget", { targetId, flatten: true })).error?.message).toContain(
				"No such target",
			);
			expect((await caller.send("Target.closeTarget", { targetId })).error?.message).toContain(
				"owned by another lane",
			);
			expect((await caller.send("Target.closeTarget", { targetId: "ext-101" })).error?.message).toContain(
				"owned by another lane",
			);
			expect(
				(await caller.send("Runtime.evaluate", { expression: "document.cookie" }, "child-iframe-a")).error?.message,
			).toContain("not attached");
			expect(
				(await caller.send("Page.navigate", { url: "https://evil.example/" }, "child-iframe-a")).error?.message,
			).toContain("not attached");
			expect((await caller.send("Page.close", {}, "child-iframe-a")).error?.message).toContain("not attached");
			expect((await caller.send("Page.close", {}, laneASessionId)).error?.message).toContain("not attached");
		}

		// Zero destructive or forwarded commands reached Chrome from foreign attempts.
		expect(ext.removedTabIds()).toEqual([]);
		expect(ext.callsOf("chrome.debugger.sendCommand")).toHaveLength(cdpCallsBeforeForeignAttempts);

		// Lane A itself can still close its own tab via Page.close (and window 1 retains operator tab 900).
		const pageCloseReply = await laneA.send("Page.close", {}, laneASessionId);
		expect(pageCloseReply.error).toBeUndefined();
		expect(ext.removedTabIds()).toEqual([100]);
	});

	test("authenticated lane cannot close an ownerless tab through Target.closeTarget or Page.close without an exact approval grant", async () => {
		const { relay, ext } = await startLiveRelay();
		const unscoped = await CdpTestClient.connect(relay.cdpUrl);
		const laneA = await CdpTestClient.connect(relay.cdpUrlForLane("lane-A"));
		closables.push(unscoped, laneA);

		// Unscoped client creates an ownerless tracked tab (tab 100 in window 1, alongside operator tab 900).
		const created = await unscoped.send("Target.createTarget", { url: "about:blank" });
		const targetId = String(created.result?.targetId);
		const attached = await laneA.send("Target.attachToTarget", { targetId, flatten: true });
		const sessionId = String(attached.result?.sessionId);

		const closeWithoutGrant = await laneA.send("Target.closeTarget", { targetId });
		expect(closeWithoutGrant.error?.message).toContain("exact approval grant");
		const pageCloseWithoutGrant = await laneA.send("Page.close", {}, sessionId);
		expect(pageCloseWithoutGrant.error?.message).toContain("exact approval grant");
		expect(ext.removedTabIds()).toEqual([]);

		// Issuing a single-use approval grant allows closing that exact ownerless tab once.
		const grant = relay.issueCloseApproval({ ownerId: "lane-A", tabId: 100, expectedWindowId: 1 });
		const closeWithGrant = await laneA.send("Target.closeTarget", { targetId, approvalGrantId: grant.grantId });
		expect(closeWithGrant.error).toBeUndefined();
		expect(closeWithGrant.result?.success).toBe(true);
		expect(ext.removedTabIds()).toEqual([100]);
	});

	test("revoking a lane disconnects its open CDP sockets and rejects new connections with 401", async () => {
		const { relay } = await startLiveRelay();
		const laneUrl = relay.cdpUrlForLane("lane-A");
		const laneA = await CdpTestClient.connect(laneUrl);
		closables.push(laneA);

		relay.revokeLane("lane-A");
		await until(() => laneA.closed, "revoked lane CDP socket closed");

		const reconnect = await fetch(laneUrl.replace(/^ws:/, "http:"));
		expect(reconnect.status).toBe(401);
		expect(() => relay.cdpUrlForLane("lane-A")).toThrow("shutting down");
	});
});

describe("exact single-use generation-bound approval grants", () => {
	test("rejects foreign-tab issuance, replay, wrong lane, expiry, window move, and post-reconnect stale grants", async () => {
		const { relay, ext } = await startLiveRelay();
		await relay.createTabForLane("lane-B", "about:blank"); // tab 100 owned by lane-B
		ext.addLiveTab({ id: 901, windowId: 1, url: "https://operator.example.com/a", title: "Op A" });
		ext.addLiveTab({ id: 902, windowId: 1, url: "https://operator.example.com/b", title: "Op B" });

		// Cannot issue an approval grant for another lane's tab.
		expect(() => relay.issueCloseApproval({ ownerId: "lane-A", tabId: 100 })).toThrow("owned by another lane");

		// Wrong lane cannot use Lane A's grant.
		const wrongLaneGrant = relay.issueCloseApproval({ ownerId: "lane-A", tabId: 901, expectedWindowId: 1 });
		await expect(relay.closeApprovedTab(wrongLaneGrant.grantId, "lane-B")).rejects.toThrow("belongs to another lane");

		// Valid single-use grant closes exact approved untracked operator tab 901, leaving 900 and 902 open.
		const closed = await relay.closeApprovedTab(wrongLaneGrant.grantId, "lane-A");
		expect(closed.outcome).toBe("closed");
		expect(ext.removedTabIds()).toEqual([901]);
		// Replaying the consumed grant is rejected.
		await expect(relay.closeApprovedTab(wrongLaneGrant.grantId, "lane-A")).rejects.toThrow("already been used");

		// Expired grant is rejected.
		const expiredGrant = relay.issueCloseApproval({ ownerId: "lane-A", tabId: 902, expectedWindowId: 1, ttlMs: 1 });
		await delay(15);
		await expect(relay.closeApprovedTab(expiredGrant.grantId, "lane-A")).rejects.toThrow("expired");

		// Moving the approved tab between windows before close refuses removal.
		const moveGrant = relay.issueCloseApproval({ ownerId: "lane-A", tabId: 902, expectedWindowId: 1 });
		ext.addLiveTab({ id: 950, windowId: 2, url: "https://operator.example.com/w2", title: "W2" });
		ext.moveLiveTab(902, 2);
		const movedResult = await relay.closeApprovedTab(moveGrant.grantId, "lane-A");
		expect(movedResult.outcome).toBe("retained-window-moved");
		expect(movedResult.windowId).toBe(2);
		expect(ext.removedTabIds()).toEqual([901]);

		// Extension disconnect + reconnect bumps generation, invalidates old grants, and treats live tabs as unowned.
		const generationBefore = relay.generation;
		const staleGrant = relay.issueCloseApproval({ ownerId: "lane-A", tabId: 902, expectedWindowId: 2 });
		ext.close();
		await until(() => !relay.extensionConnected, "extension disconnected");
		const reconnected = await LiveFakeExtension.connect(relay.extensionUrl, 300, 1);
		closables.push(reconnected);
		await relay.waitForExtension(2000);
		reconnected.addLiveTab({ id: 100, windowId: 1, url: "about:blank", title: "" });
		reconnected.addLiveTab({ id: 902, windowId: 2, url: "https://operator.example.com/b", title: "Op B" });

		expect(relay.generation).toBeGreaterThan(generationBefore);
		await expect(relay.closeApprovedTab(staleGrant.grantId, "lane-A")).rejects.toThrow(/unknown|stale/);
		// Unreconciled tab 100 after reconnect is NOT re-claimed as owned by lane-B.
		const inv = await relay.queryLiveInventory("lane-B");
		expect(inv.tabs.find(row => row.tabId === 100)?.ownership).toBe("untracked");
		expect(relay.getTrackedTabOwner("ext-100")).toBeUndefined();
	});
});

describe("tabs.query, onAttached, onDetached, onUpdated, onReplaced, inventory coverage, and redaction", () => {
	test("updates windowId, url, and title on lifecycle events and drops replaced tabs without claiming the replacement", async () => {
		const { relay, ext } = await startLiveRelay();
		await relay.createTabForLane("lane-A", "about:blank"); // tab 100, window 1

		ext.moveLiveTab(100, 4);
		ext.emit("chrome.tabs.onUpdated", [
			100,
			{
				url: "https://docs.example.com/customer/SYNTH_SECRET_PATH?code=SYNTH_CODE#SYNTH_HASH",
				title: "SYNTH_TITLE",
			},
			{ id: 100, windowId: 4 },
		]);
		await until(() => relay.getTrackedTabs()[0]?.windowId === 4, "onAttached window update");

		const caps = relay.getCapabilities();
		expect(caps.eventsObserved.onAttached).toBe(true);
		expect(caps.eventsObserved.onDetached).toBe(true);
		expect(caps.eventsObserved.onUpdated).toBe(true);

		// Raw tracked metadata reflects live events, while inventory redacts path/query/fragment/title completely.
		const inv = await relay.queryLiveInventory("lane-A");
		const ownedRow = inv.tabs.find(row => row.tabId === 100);
		expect(ownedRow).toMatchObject({
			tabId: 100,
			windowId: 4,
			url: "https://docs.example.com",
			title: "[redacted]",
			ownership: "owned",
		});
		const serialized = JSON.stringify(inv);
		for (const secret of [
			"SYNTH_SECRET_PATH",
			"SYNTH_CODE",
			"SYNTH_HASH",
			"SYNTH_TITLE",
			"SYNTH_OP_PATH",
			"SYNTH_OP_QUERY",
			"SYNTH_OP_FRAG",
			"SYNTH_OP_TITLE",
		]) {
			expect(serialized).not.toContain(secret);
		}

		// chrome.tabs.onReplaced drops stale tab 100 without claiming or closing replacement tab 444.
		ext.addLiveTab({ id: 444, windowId: 4, url: "https://docs.example.com/new", title: "Replaced" });
		ext.emit("chrome.tabs.onReplaced", [444, 100]);
		await until(() => relay.tabCount === 0, "replaced tab dropped");
		expect(relay.getCapabilities().eventsObserved.onReplaced).toBe(true);
		expect(ext.removedTabIds()).toEqual([]);
		expect(relay.getTrackedTabOwner("ext-444")).toBeUndefined();
	});

	test("distinguishes live full, metadata-denied, empty, partial (unsupported tabs.query), and unavailable inventory states", async () => {
		const { relay, ext } = await startLiveRelay();
		await relay.createTabForLane("lane-A", "https://lane-a.example.com/private/A"); // 100
		await relay.createTabForLane("lane-B", "https://lane-b.example.com/private/B"); // 101

		// 1. Live full inventory: hides foreign lane B, reports accurate window counts and hidden count.
		const full = await relay.queryLiveInventory("lane-A");
		expect(full.status).toBe("live");
		expect(full.metadataStatus).toBe("full");
		expect(full.liveQuerySupported).toBe(true);
		expect(full.totalLiveTabs).toBe(3);
		expect(full.hiddenForeignTabCount).toBe(1);
		expect(full.windowTabCounts).toEqual({ 1: 3 });
		expect(full.tabs.map(t => t.tabId).sort((a, b) => a - b)).toEqual([100, 900]);
		expect(JSON.stringify(full)).not.toContain("lane-b.example.com");

		// 2. Metadata-denied live inventory (missing tabs permission: id/windowId only, no url/title).
		ext.queryMode = "metadata-denied";
		const denied = await relay.queryLiveInventory("lane-A");
		expect(denied.status).toBe("live");
		expect(denied.metadataStatus).toBe("metadata-denied");
		expect(denied.tabs.find(t => t.tabId === 900)).toMatchObject({
			tabId: 900,
			windowId: 1,
			url: "[metadata denied]",
			title: "[metadata denied]",
			metadataDenied: true,
			ownership: "untracked",
		});

		// 3. Empty live inventory (browser reports 0 tabs -> reconcile drops stale tracked entries without remove).
		ext.queryMode = "full";
		ext.liveTabs.clear();
		const empty = await relay.queryLiveInventory("lane-A");
		expect(empty.status).toBe("live");
		expect(empty.totalLiveTabs).toBe(0);
		expect(empty.tabs).toEqual([]);
		expect(relay.tabCount).toBe(0);
		expect(ext.removedTabIds()).toEqual([]);

		// 4. Partial inventory on a fresh relay whose extension rejects chrome.tabs.query (Playwright 0.4.0 shape).
		const partialRelay = ExtensionRelay.start({ instance: "test-partial" });
		relays.push(partialRelay);
		const legacyExt = await LiveFakeExtension.connect(partialRelay.extensionUrl, 200, 3);
		closables.push(legacyExt);
		await partialRelay.waitForExtension(2000);
		legacyExt.queryMode = "unsupported";
		await partialRelay.createTabForLane("lane-A", "https://a.example.com/path");
		const partial = await partialRelay.queryLiveInventory("lane-A");
		expect(partial.status).toBe("partial");
		expect(partial.metadataStatus).toBe("partial");
		expect(partial.liveQuerySupported).toBe(false);
		expect(partial.tabs).toHaveLength(1);
		expect(partial.tabs[0]?.url).toBe("https://a.example.com");

		// 5. Unavailable when extension disconnects.
		legacyExt.close();
		await until(() => !partialRelay.extensionConnected, "legacy extension disconnected");
		const unavailable = await partialRelay.queryLiveInventory("lane-A");
		expect(unavailable.status).toBe("unavailable");
		expect(unavailable.metadataStatus).toBe("unavailable");
		expect(unavailable.tabs).toEqual([]);
	});

	test("reconcile removes stale tracked tabs without closing them and leaves untracked live tabs unowned", async () => {
		const { relay, ext } = await startLiveRelay();
		await relay.createTabForLane("lane-A", "about:blank"); // 100
		await relay.createTabForLane("lane-A", "about:blank"); // 101
		// Simulate operator closing tab 100 without onRemoved reaching the relay.
		ext.liveTabs.delete(100);

		const reconciled = await relay.reconcile();
		expect(reconciled.liveQuerySupported).toBe(true);
		expect(reconciled.removedStaleTabIds).toEqual([100]);
		expect(reconciled.keptTabIds).toEqual([101]);
		expect(reconciled.untrackedLiveCount).toBe(1); // operator tab 900
		expect(ext.removedTabIds()).toEqual([]);
	});
});

describe("window preservation, simultaneous closes, external conflicts, and bounded lane cleanup", () => {
	test("simultaneous agent closes in a 2-tab window serialize and preserve 1 live tab", async () => {
		const { relay, ext } = await startLiveRelay();
		// Remove operator tab 900 so window 1 has ONLY the two owned tabs 100 and 101.
		ext.liveTabs.delete(900);
		const first = await relay.createTabForLane("lane-A", "about:blank"); // 100
		const second = await relay.createTabForLane("lane-A", "about:blank"); // 101

		const [res1, res2] = await Promise.all([
			relay.closeLaneTab(first.targetId, "lane-A"),
			relay.closeLaneTab(second.targetId, "lane-A"),
		]);

		const outcomes = [res1.outcome, res2.outcome].sort();
		expect(outcomes).toEqual(["closed", "retained-last-tab"]);
		expect(ext.liveTabs.size).toBe(1);
		expect(ext.removedTabIds()).toHaveLength(1);
	});

	test("moving an owned tab into a 1-tab window causes live revalidation to retain it on close and disconnect", async () => {
		const { relay, ext } = await startLiveRelay();
		const created = await relay.createTabForLane("lane-A", "about:blank"); // 100 in window 1 (with 900)
		// Move tab 100 to window 2 where it is the sole tab.
		ext.moveLiveTab(created.tabId, 2);

		const res = await relay.closeLaneTab(created.targetId, "lane-A");
		expect(res.outcome).toBe("retained-last-tab");
		expect(res.windowId).toBe(2);
		expect(ext.removedTabIds()).toEqual([]);

		// Even relay.disconnect() preserves the last tab in window 2 when live query is active.
		await relay.disconnect();
		expect(ext.removedTabIds()).toEqual([]);
		expect(ext.callsOf("chrome.debugger.detach").map(c => c.params)).toContainEqual([{ tabId: 100 }]);
	});

	test("aborts remaining closes in a window when an external human close removes the surviving tab mid-cleanup", async () => {
		const { relay, ext } = await startLiveRelay();
		await relay.createTabForLane("lane-A", "about:blank"); // 100 in window 1 (with 900)
		await relay.createTabForLane("lane-A", "about:blank"); // 101 in window 1 (with 900)
		// Between the first and second tabs.query during cleanup, the operator closes tab 900.
		ext.onQuery = callIndex => {
			if (callIndex === 2) ext.liveTabs.delete(900);
		};

		const receipt = await relay.cleanupLaneTabs("lane-A");
		expect(receipt.closedCount).toBe(1);
		expect(receipt.retainedCount).toBe(1);
		expect(receipt.abortedWindowIds).toEqual([1]);
		expect(receipt.entries.map(e => e.outcome)).toEqual(["closed", "retained-last-tab"]);
		expect(ext.liveTabs.size).toBe(1);
	});

	test("permission revocation mid-session fails conservatively as retryable-error without blind removal", async () => {
		const { relay, ext } = await startLiveRelay();
		await relay.createTabForLane("lane-A", "about:blank"); // 100
		// Establish live query support first.
		expect((await relay.queryLiveInventory("lane-A")).liveQuerySupported).toBe(true);

		// Now revoke permission mid-session so chrome.tabs.query errors.
		ext.queryMode = "error";
		const receipt = await relay.cleanupLaneTabs("lane-A", { maxAttempts: 2, deadlineMs: 1_000 });
		expect(receipt.completed).toBe(false);
		expect(receipt.closedCount).toBe(0);
		expect(receipt.retryableCount).toBe(1);
		expect(receipt.entries[0]?.outcome).toBe("retryable-error");
		expect(receipt.entries[0]?.attempts).toBe(2);
		expect(ext.removedTabIds()).toEqual([]);
		expect(relay.tabCount).toBe(1);

		// Once permission is restored, retrying cleanup succeeds cleanly and idempotently.
		ext.queryMode = "full";
		const retry = await relay.cleanupLaneTabs("lane-A");
		expect(retry.completed).toBe(true);
		expect(retry.closedCount).toBe(1);
		expect(ext.removedTabIds()).toEqual([100]);
		const repeat = await relay.cleanupLaneTabs("lane-A");
		expect(repeat.entries).toEqual([]);
		expect(repeat.closedCount).toBe(0);
		expect(ext.removedTabIds()).toEqual([100]);
	});

	test("BrowserTool inventory surfaces redacted live output, hides foreign tabs, and leaks zero synthetic secrets", async () => {
		const { relay, ext } = await startLiveRelay();
		const laneATab = await relay.createTabForLane(
			"session-A",
			"https://app.example.com/secret/SYNTH_A_PATH?api_key=SYNTH_A_KEY&q=%53%59%4E%54%48_A_ENC#SYNTH_A_FRAG",
		);
		const laneBTab = await relay.createTabForLane(
			"session-B",
			"https://secret-b.example.com/private/SYNTH_B_PATH?token=SYNTH_B_TOKEN",
		);
		const liveA = ext.liveTabs.get(laneATab.tabId);
		if (liveA) liveA.title = "Doc Title SYNTH_A_TITLE";
		const liveB = ext.liveTabs.get(laneBTab.tabId);
		if (liveB) liveB.title = "Foreign Title SYNTH_B_TITLE";

		const browserHandle: PuppeteerBrowserHandle = {
			key: "extension:test-538",
			kind: { kind: "extension", instanceId: "test-538" },
			browser: { connected: true, disconnect: () => undefined, targets: () => [] } as unknown as Browser,
			relay,
			refCount: 2,
			ownerSessionId: "session-A",
		};
		const seed = (name: string, targetId: string, ownerSessionId: string): void => {
			const tab: WorkerTabSession = {
				name,
				backend: "worker",
				kindTag: "extension",
				browser: browserHandle,
				targetId,
				state: "alive",
				info: { url: "about:blank", viewport: { width: 800, height: 600 }, targetId },
				pending: new Map(),
				ownerSessionId,
				worker: new FakeTabWorker(),
			};
			tabMap.set(name, tab);
			seededTabNames.push(name);
		};
		seed("lane-a-named", laneATab.targetId, "session-A");
		seed("lane-b-named", laneBTab.targetId, "session-B");

		const tool = new BrowserTool(makeToolSession("session-A"));
		const result = await tool.execute("inv-1", { action: "inventory" });
		const text = result.content
			.filter((entry): entry is { type: "text"; text: string } => entry.type === "text")
			.map(entry => entry.text)
			.join("\n");
		const parsed = JSON.parse(text) as {
			status: string;
			metadata_status: string;
			live_query_supported: boolean;
			total_live_tabs: number;
			hidden_foreign_tab_count: number;
			window_tab_counts: Record<string, number>;
			tabs: Array<{ tab_id: number; name?: string; url: string; title: string; ownership: string }>;
		};

		expect(parsed.status).toBe("live");
		expect(parsed.metadata_status).toBe("full");
		expect(parsed.live_query_supported).toBe(true);
		expect(parsed.total_live_tabs).toBe(3);
		expect(parsed.hidden_foreign_tab_count).toBe(1);
		expect(parsed.window_tab_counts).toEqual({ "1": 3 });
		expect(parsed.tabs.find(row => row.tab_id === laneATab.tabId)).toMatchObject({
			tab_id: laneATab.tabId,
			name: "lane-a-named",
			url: "https://app.example.com",
			title: "[redacted]",
			ownership: "owned",
		});
		expect(parsed.tabs.some(row => row.tab_id === laneBTab.tabId)).toBe(false);

		for (const secret of [
			"SYNTH_A_PATH",
			"SYNTH_A_KEY",
			"SYNTH_A_ENC",
			"SYNTH_A_FRAG",
			"SYNTH_A_TITLE",
			"SYNTH_B_PATH",
			"SYNTH_B_TOKEN",
			"SYNTH_B_TITLE",
			"lane-b-named",
			"secret-b.example.com",
			"SYNTH_OP_PATH",
			"SYNTH_OP_QUERY",
			"SYNTH_OP_FRAG",
			"SYNTH_OP_TITLE",
		]) {
			expect(text).not.toContain(secret);
		}
	});
});
