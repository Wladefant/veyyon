import { afterEach, beforeEach, describe, expect, spyOn, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import * as vm from "node:vm";
import {
	extensionCdpTimeout,
	openConnectionRelay,
	PortTransport,
} from "@veyyon/coding-agent/tools/web/browser/connection-relay";
import { writeExtensionToken } from "@veyyon/coding-agent/tools/web/browser/extension-policy";
import {
	buildConnectUrl,
	type ConnectUrlOptions,
	ExtensionRelay,
	type NavigationAudit,
} from "@veyyon/coding-agent/tools/web/browser/extension-relay";
import { EXTENSION_SETUP_HINT, openExtensionSession } from "@veyyon/coding-agent/tools/web/browser/extension-session";
import { logger, setAgentDir } from "@veyyon/utils";
import { Connection } from "puppeteer-core";

const EXTENSION_TOKEN = "extension-token-SECRET-0123456789";

interface Recorded {
	method: string;
	params: unknown[];
}

/** Speaks the Playwright Extension wire protocol: JSON RPC in, `chrome.*` events out. */
const MAIN_FRAME_ID = "main-frame";

class FakeExtension {
	readonly calls: Recorded[] = [];
	#nextTab = 100;
	readonly #failing = new Set<string>();
	readonly #delayed = new Map<string, () => Promise<void>>();

	delayNext(cdpMethod: string): { received: Promise<void>; release: () => void } {
		const received = Promise.withResolvers<void>();
		const reply = Promise.withResolvers<void>();
		this.#delayed.set(cdpMethod, () => {
			received.resolve();
			return reply.promise;
		});
		return { received: received.promise, release: () => reply.resolve() };
	}

	/** Make the next `chrome.debugger.sendCommand` of this CDP method fail once. */
	failNext(cdpMethod: string): void {
		this.#failing.add(cdpMethod);
	}
	readonly #ws: WebSocket;

	private constructor(ws: WebSocket) {
		this.#ws = ws;
		ws.onmessage = event => void this.#onMessage(String(event.data));
	}

	static async connect(url: string): Promise<FakeExtension> {
		const ws = new WebSocket(url);
		const opened = Promise.withResolvers<void>();
		ws.onopen = () => opened.resolve();
		ws.onerror = () => opened.reject(new Error("extension socket failed"));
		await opened.promise;
		return new FakeExtension(ws);
	}

	get open(): boolean {
		return this.#ws.readyState === WebSocket.OPEN;
	}

	emit(method: string, params: unknown[]): void {
		this.#ws.send(JSON.stringify({ method, params }));
	}

	async #onMessage(text: string): Promise<void> {
		const message: { id: number; method: string; params: unknown[] } = JSON.parse(text);
		this.calls.push({ method: message.method, params: message.params });
		// chrome.tabs.remove never answers on the real extension.
		if (message.method === "chrome.tabs.remove") return;
		if (message.method === "chrome.tabs.query") {
			this.#ws.send(JSON.stringify({ id: message.id, error: { message: "Command chrome.tabs.query not allowed" } }));
			return;
		}
		const target = message.method === "chrome.debugger.sendCommand" ? String(message.params[1]) : "";
		const delayed = this.#delayed.get(target);
		if (delayed) {
			this.#delayed.delete(target);
			await delayed();
			if (!this.open) return;
		}
		if (this.#failing.delete(target)) {
			this.#ws.send(JSON.stringify({ id: message.id, error: { message: `${target} refused by the fake` } }));
			return;
		}
		let result: unknown = {};
		if (message.method === "chrome.tabs.create") result = { id: this.#nextTab++, windowId: 7 };
		if (target === "Fetch.getResponseBody") result = { body: "<h1>hi</h1>", base64Encoded: false };
		if (target === "Target.getTargetInfo")
			result = { targetInfo: { targetId: MAIN_FRAME_ID, title: "Example title", url: "https://example.com/" } };
		if (target === "Page.createIsolatedWorld") result = { executionContextId: 77 };
		if (target === "Runtime.evaluate") result = { result: { type: "number", value: 2 } };
		this.#ws.send(JSON.stringify({ id: message.id, result }));
	}

	callsOf(method: string): Recorded[] {
		return this.calls.filter(call => call.method === method);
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

class CdpTestClient {
	readonly events: CdpMessage[] = [];
	#nextId = 1;
	readonly #pending = new Map<number, (message: CdpMessage) => void>();
	readonly #ws: WebSocket;

	private constructor(ws: WebSocket) {
		this.#ws = ws;
		ws.onmessage = event => {
			const message: CdpMessage = JSON.parse(String(event.data));
			const resolve = message.id === undefined ? undefined : this.#pending.get(message.id);
			if (resolve && message.id !== undefined) {
				this.#pending.delete(message.id);
				resolve(message);
			} else this.events.push(message);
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

	send(
		method: string,
		params: Record<string, unknown> = {},
		sessionId?: string,
		timeoutMs?: number,
	): Promise<CdpMessage> {
		const id = this.#nextId++;
		const { promise, resolve } = Promise.withResolvers<CdpMessage>();
		this.#pending.set(id, resolve);
		this.#ws.send(JSON.stringify({ id, method, params, sessionId, timeoutMs }));
		return promise;
	}

	get closed(): boolean {
		return this.#ws.readyState === WebSocket.CLOSED || this.#ws.readyState === WebSocket.CLOSING;
	}

	close(): void {
		this.#ws.close();
	}
}

/** One HTTP request with a hand-written Host header; fetch will not let a test lie about it. */
function rawHttp(port: number, host: string, requestPath: string): Promise<string> {
	return new Promise<string>((resolve, reject) => {
		const socket = net.connect(port, "127.0.0.1", () => {
			socket.write(`GET ${requestPath} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
		});
		let data = "";
		socket.on("data", chunk => {
			data += chunk.toString("utf8");
		});
		socket.on("end", () => resolve(data));
		socket.on("error", reject);
	});
}

async function until(check: () => boolean, label: string): Promise<void> {
	const deadline = Date.now() + 3000;
	while (!check()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
		await new Promise<void>(resolve => setImmediate(resolve));
	}
}

let dir: string;
let relay: ExtensionRelay | undefined;
const audits: NavigationAudit[] = [];

function startRelay(): ExtensionRelay {
	relay = ExtensionRelay.start({ instance: "test", scrub: [EXTENSION_TOKEN], onAudit: entry => audits.push(entry) });
	return relay;
}

/** Relay with a connected extension and a CDP client that already auto-attaches. */
async function connected(): Promise<{ r: ExtensionRelay; ext: FakeExtension; cdp: CdpTestClient }> {
	const r = startRelay();
	const ext = await FakeExtension.connect(r.extensionUrl);
	await r.waitForExtension(2000);
	const cdp = await CdpTestClient.connect(r.cdpUrl);
	await cdp.send("Target.setDiscoverTargets", { discover: true });
	await cdp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
	return { r, ext, cdp };
}

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "veyyon-ext-relay-"));
	setAgentDir(dir);
	audits.length = 0;
});
describe("owned connect bootstrap", () => {
	test("reuses the exact welcome tab and closes it without touching unrelated tabs", async () => {
		const bootstrap = {
			extensionId: "mmlmfjhmonkocbjadbfplnigmagldckm",
			protocolVersion: 2,
			token: EXTENSION_TOKEN,
			clientName: "veyyon",
		};
		relay = ExtensionRelay.start({ instance: "test", bootstrap });
		const ext = await FakeExtension.connect(relay.extensionUrl);
		const url = buildConnectUrl({ ...bootstrap, relayUrl: relay.extensionUrl });
		ext.emit("chrome.tabs.onCreated", [{ id: 41, url: `${url}&unrelated=1` }]);
		ext.emit("chrome.tabs.onCreated", [{ id: 42, url }]);
		await relay.waitForExtension(2000);
		const cdp = await CdpTestClient.connect(relay.cdpUrl);
		await until(() => relay!.tabCount === 1, "welcome bootstrap ownership");
		const created = await cdp.send("Target.createTarget", { url: "about:blank" });
		expect(created.result?.targetId).toBe("ext-42");
		expect(ext.callsOf("chrome.tabs.create")).toHaveLength(0);
		expect(ext.callsOf("chrome.debugger.sendCommand")).toContainEqual({
			method: "chrome.debugger.sendCommand",
			params: [{ tabId: 42 }, "Page.navigate", { url: "about:blank" }],
		});
		await cdp.send("Target.closeTarget", { targetId: "ext-42" });
		await until(() => ext.callsOf("chrome.tabs.remove").length === 1, "owned bootstrap removal");
		expect(ext.callsOf("chrome.tabs.remove")[0]?.params).toEqual([42]);
		cdp.close();
		ext.close();
	});

	test.each([
		{
			label: "token",
			mutate: (base: ConnectUrlOptions): ConnectUrlOptions => ({ ...base, token: "wrong-extension-token" }),
		},
		{
			label: "endpoint",
			mutate: (base: ConnectUrlOptions): ConnectUrlOptions => ({
				...base,
				relayUrl: base.relayUrl.replace(/\/[^/]+$/, "/wrong-relay-secret"),
			}),
		},
		{
			label: "protocolVersion",
			mutate: (base: ConnectUrlOptions): ConnectUrlOptions => ({
				...base,
				protocolVersion: base.protocolVersion + 1,
			}),
		},
		{
			label: "extensionId",
			mutate: (base: ConnectUrlOptions): ConnectUrlOptions => ({
				...base,
				extensionId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
			}),
		},
		{
			label: "clientName",
			mutate: (base: ConnectUrlOptions): ConnectUrlOptions => ({
				...base,
				clientName: "other-client",
			}),
		},
	])("rejects connect URL with wrong $label without reusing or removing unrelated tabs", async ({ mutate }) => {
		const bootstrap = {
			extensionId: "mmlmfjhmonkocbjadbfplnigmagldckm",
			protocolVersion: 2,
			token: EXTENSION_TOKEN,
			clientName: "veyyon",
		};
		relay = ExtensionRelay.start({ instance: "test", bootstrap });
		const r = relay;
		const ext = await FakeExtension.connect(r.extensionUrl);
		const exactOptions: ConnectUrlOptions = { ...bootstrap, relayUrl: r.extensionUrl };
		const exactUrl = buildConnectUrl(exactOptions);
		const mismatchedUrl = buildConnectUrl(mutate(exactOptions));
		expect(mismatchedUrl).not.toBe(exactUrl);

		ext.emit("chrome.tabs.onCreated", [{ id: 41, url: mismatchedUrl }]);
		await expect(r.waitForExtension(50)).rejects.toThrow("did not connect");
		expect(r.tabCount).toBe(0);
		expect(r.getTrackedTabs()).toEqual([]);
		expect(ext.callsOf("chrome.debugger.attach")).toHaveLength(0);
		expect(ext.callsOf("chrome.tabs.remove")).toHaveLength(0);
		expect(ext.callsOf("chrome.tabs.create")).toHaveLength(0);

		ext.emit("chrome.tabs.onCreated", [{ id: 42, url: exactUrl }]);
		await r.waitForExtension(2000);
		const cdp = await CdpTestClient.connect(r.cdpUrl);
		await until(() => r.tabCount === 1, "exact bootstrap ownership");
		const created = await cdp.send("Target.createTarget", { url: "about:blank" });
		expect(created.result?.targetId).toBe("ext-42");
		expect(ext.callsOf("chrome.tabs.create")).toHaveLength(0);
		expect(ext.callsOf("chrome.debugger.attach").map(call => call.params[0])).toEqual([{ tabId: 42 }]);
		await cdp.send("Target.closeTarget", { targetId: "ext-42" });
		await until(() => ext.callsOf("chrome.tabs.remove").length === 1, "exact bootstrap removal");
		expect(ext.callsOf("chrome.tabs.remove").map(call => call.params)).toEqual([[42]]);
		cdp.close();
		ext.close();
	});

	test("fails closed and removes the bootstrap tab when Fetch.enable errors during registration", async () => {
		const bootstrap = {
			extensionId: "mmlmfjhmonkocbjadbfplnigmagldckm",
			protocolVersion: 2,
			token: EXTENSION_TOKEN,
			clientName: "veyyon",
		};
		relay = ExtensionRelay.start({ instance: "test", bootstrap });
		const r = relay;
		const ext = await FakeExtension.connect(r.extensionUrl);
		const cdp = await CdpTestClient.connect(r.cdpUrl);
		await cdp.send("Target.setDiscoverTargets", { discover: true });
		await cdp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
		ext.failNext("Fetch.enable");
		const url = buildConnectUrl({ ...bootstrap, relayUrl: r.extensionUrl });
		ext.emit("chrome.tabs.onCreated", [{ id: 41, url: `${url}&unrelated=1` }]);
		ext.emit("chrome.tabs.onCreated", [{ id: 42, url }]);
		await until(() => ext.callsOf("chrome.tabs.remove").length === 1, "failed bootstrap tab removal");
		await until(() => ext.callsOf("chrome.debugger.detach").length === 1, "failed bootstrap tab detach");
		expect(ext.callsOf("chrome.tabs.remove").map(call => call.params)).toEqual([[42]]);
		expect(ext.callsOf("chrome.debugger.detach").map(call => call.params)).toEqual([[{ tabId: 42 }]]);
		const removal = ext.calls.findIndex(call => call.method === "chrome.tabs.remove");
		const detach = ext.calls.findIndex(call => call.method === "chrome.debugger.detach");
		expect(removal).toBeLessThan(detach);
		expect(r.tabCount).toBe(0);
		expect(r.getTrackedTabs()).toEqual([]);
		expect(ext.callsOf("chrome.tabs.create")).toHaveLength(0);
		expect(ext.callsOf("chrome.debugger.sendCommand").map(call => call.params[1])).toEqual(["Fetch.enable"]);
		expect(cdp.events.some(event => event.params?.targetInfo !== undefined)).toBe(false);
		expect(cdp.events.some(event => event.method === "Target.attachedToTarget")).toBe(false);
		await expect(r.waitForExtension(50)).rejects.toThrow("did not connect");
		const createReply = await cdp.send("Target.createTarget", { url: "about:blank" });
		expect(createReply.error?.message).toContain("Fetch.enable refused by the fake");
		expect(r.tabCount).toBe(0);
		expect(ext.callsOf("chrome.tabs.create")).toHaveLength(0);
		expect(ext.callsOf("chrome.debugger.attach").map(call => call.params[0])).toEqual([{ tabId: 42 }]);
		await r.close();
		await until(() => !ext.open, "extension transport closure");
		expect(ext.callsOf("chrome.tabs.remove").map(call => call.params)).toEqual([[42]]);
		cdp.close();
	});

	for (const failure of ["cancellation", "timeout"] as const) {
		test(`removes only the pending bootstrap tab on ${failure} during registration`, async () => {
			const bootstrap = {
				extensionId: "mmlmfjhmonkocbjadbfplnigmagldckm",
				protocolVersion: 2,
				token: EXTENSION_TOKEN,
				clientName: "veyyon",
			};
			relay = ExtensionRelay.start({ instance: "test", bootstrap });
			const r = relay;
			const ext = await FakeExtension.connect(r.extensionUrl);
			const { release } = ext.delayNext("Fetch.enable");
			const url = buildConnectUrl({ ...bootstrap, relayUrl: r.extensionUrl });
			ext.emit("chrome.tabs.onCreated", [{ id: 41, url: `${url}&unrelated=1` }]);
			ext.emit("chrome.tabs.onCreated", [{ id: 42, url }]);
			await until(
				() => ext.callsOf("chrome.debugger.sendCommand").some(call => call.params[1] === "Fetch.enable"),
				"delayed bootstrap gate",
			);
			const controller = new AbortController();
			const waiting = r.waitForExtension(failure === "timeout" ? 20 : 2000, controller.signal);
			if (failure === "cancellation") controller.abort(new Error("bootstrap cancelled"));
			await expect(waiting).rejects.toThrow(
				failure === "cancellation" ? "bootstrap cancelled" : "The extension did not connect",
			);
			await r.close();
			await until(() => !ext.open, "extension transport closure");
			expect(ext.callsOf("chrome.tabs.remove").map(call => call.params)).toEqual([[42]]);
			const removal = ext.calls.findIndex(call => call.method === "chrome.tabs.remove");
			const detach = ext.calls.findIndex(call => call.method === "chrome.debugger.detach");
			expect(detach === -1 || removal < detach).toBe(true);
			release();
			await new Promise<void>(resolve => setImmediate(resolve));
			expect(r.tabCount).toBe(0);
			expect(r.closed).toBe(true);
		});
	}

	test("removes a tab before detaching its last debugger session", async () => {
		const { ext, cdp } = await connected();
		const created = await cdp.send("Target.createTarget", { url: "about:blank" });
		await cdp.send("Target.closeTarget", { targetId: created.result?.targetId });
		await until(() => ext.callsOf("chrome.tabs.remove").length === 1, "tab removal");
		const removal = ext.calls.findIndex(call => call.method === "chrome.tabs.remove");
		const detach = ext.calls.findIndex(call => call.method === "chrome.debugger.detach");
		expect(detach === -1 || removal < detach).toBe(true);
		cdp.close();
		ext.close();
	});
});

afterEach(async () => {
	await relay?.close();
	relay = undefined;
	fs.rmSync(dir, { recursive: true, force: true });
});

describe("connection rules", () => {
	test("listens on 127.0.0.1 and refuses a foreign Host header", async () => {
		const r = startRelay();
		expect(r.extensionUrl.startsWith("ws://127.0.0.1:")).toBe(true);
		expect(r.cdpUrl.startsWith("ws://127.0.0.1:")).toBe(true);
		const reply = await rawHttp(r.port, "evil.example", "/cdp/anything");
		expect(reply.startsWith("HTTP/1.1 403")).toBe(true);
		const own = await rawHttp(r.port, `127.0.0.1:${r.port}`, "/cdp/anything");
		expect(own.startsWith("HTTP/1.1 401")).toBe(true);
	});

	test("a wrong or missing secret is refused on every endpoint", async () => {
		const r = startRelay();
		const base = `http://127.0.0.1:${r.port}`;
		expect((await fetch(`${base}/extension/wrong`)).status).toBe(401);
		expect((await fetch(`${base}/extension/`)).status).toBe(401);
		expect((await fetch(`${base}/cdp/wrong`)).status).toBe(401);
		expect((await fetch(`${base}/control/wrong/status`)).status).toBe(401);
		expect((await fetch(`${base}/extension/x`, { headers: { origin: "https://polysimulator.com" } })).status).toBe(
			403,
		);
	});

	test("a second extension is rejected while one is connected", async () => {
		const r = startRelay();
		const first = await FakeExtension.connect(r.extensionUrl);
		await r.waitForExtension(2000);
		const second = await fetch(r.extensionUrl.replace(/^ws:/, "http:"));
		expect(second.status).toBe(409);
		expect(first.open).toBe(true);
	});

	test("waitForExtension times out with a clear message", async () => {
		const r = startRelay();
		await expect(r.waitForExtension(50)).rejects.toThrow("did not connect");
	});

	test("the connect URL names the protocol and carries both secrets", () => {
		const url = buildConnectUrl({
			extensionId: "abc",
			protocolVersion: 2,
			relayUrl: "ws://127.0.0.1:1/extension/r",
			token: "tok",
			clientName: "veyyon",
		});
		expect(url).toBe(
			"chrome-extension://abc/connect.html?protocolVersion=2&mcpRelayUrl=ws%3A%2F%2F127.0.0.1%3A1%2Fextension%2Fr&token=tok&client=%7B%22name%22%3A%22veyyon%22%7D",
		);
	});
});

describe("CDP over the extension RPC", () => {
	test("createTarget makes a tab, attaches the debugger and announces the session", async () => {
		const { ext, cdp } = await connected();
		const created = await cdp.send("Target.createTarget", { url: "about:blank" });
		const targetId = created.result?.targetId;
		expect(typeof targetId).toBe("string");
		expect(ext.callsOf("chrome.tabs.create")).toHaveLength(1);
		expect(ext.callsOf("chrome.debugger.attach")[0]?.params).toEqual([{ tabId: 100 }, "1.3"]);
		const attached = cdp.events.find(event => event.method === "Target.attachedToTarget");
		expect(attached?.params?.targetInfo).toMatchObject({ targetId, type: "page" });
		const targets = await cdp.send("Target.getTargets");
		expect(targets.result?.targetInfos).toHaveLength(1);
	});

	test("session commands reach chrome.debugger.sendCommand for the right tab", async () => {
		const { ext, cdp } = await connected();
		await cdp.send("Target.createTarget", { url: "about:blank" });
		const sessionId = String(cdp.events.find(event => event.method === "Target.attachedToTarget")?.params?.sessionId);
		const evaluated = await cdp.send("Runtime.evaluate", { expression: "1+1" }, sessionId);
		expect(evaluated.error).toBeUndefined();
		expect(evaluated.sessionId).toBe(sessionId);
		expect(ext.callsOf("chrome.debugger.sendCommand").at(-1)?.params).toEqual([
			{ tabId: 100 },
			"Runtime.evaluate",
			{ expression: "1+1" },
		]);
	});

	test("accepts a CDP reply after the old 15 s deadline without sending the command again", async () => {
		const { ext, cdp } = await connected();
		await cdp.send("Target.createTarget", { url: "about:blank" });
		const sessionId = String(cdp.events.find(event => event.method === "Target.attachedToTarget")?.params?.sessionId);
		const { received, release } = ext.delayNext("Runtime.evaluate");

		vi.useFakeTimers();
		try {
			const reply = cdp.send("Runtime.evaluate", { expression: "1+1" }, sessionId);
			await received;
			vi.advanceTimersByTime(20_000);
			release();
			expect(await reply).toMatchObject({ sessionId, result: {} });
			expect(
				ext.callsOf("chrome.debugger.sendCommand").filter(call => call.params[1] === "Runtime.evaluate"),
			).toHaveLength(1);
		} finally {
			release();
			vi.useRealTimers();
		}
	});

	test.each([
		{ timeoutMs: 60_000, advanceMs: 45_000, expires: false },
		{ timeoutMs: 5_000, advanceMs: 5_000, expires: true },
		{ timeoutMs: 180_000, advanceMs: 120_000, expires: true },
		{ timeoutMs: undefined, advanceMs: 30_000, expires: true },
	])(
		"uses a bounded caller deadline of $timeoutMs ms for a forwarded CDP call",
		async ({ timeoutMs, advanceMs, expires }) => {
			const { ext, cdp } = await connected();
			await cdp.send("Target.createTarget", { url: "about:blank" });
			const sessionId = String(
				cdp.events.find(event => event.method === "Target.attachedToTarget")?.params?.sessionId,
			);
			const { received, release } = ext.delayNext("Runtime.evaluate");

			vi.useFakeTimers();
			try {
				const reply = cdp.send("Runtime.evaluate", { expression: "1+1" }, sessionId, timeoutMs);
				await received;
				vi.advanceTimersByTime(advanceMs);
				release();
				if (expires) {
					expect((await reply).error?.message).toContain(`within ${advanceMs / 1000} s`);
				} else {
					expect(await reply).toMatchObject({ sessionId, result: {} });
				}
			} finally {
				release();
				vi.useRealTimers();
			}
		},
	);

	test("Puppeteer sends the run budget and per-call override through the worker port", async () => {
		const { r, ext } = await connected();
		const bridge = openConnectionRelay(r.cdpUrl);
		let deadlineMs: number | undefined;
		const transport = new PortTransport(bridge.port, timeoutMs => extensionCdpTimeout(timeoutMs, deadlineMs));
		let connection: Connection | undefined;
		try {
			await bridge.opened;
			connection = new Connection("", transport);
			const { targetId } = await connection.send("Target.createTarget", { url: "about:blank" });
			const { sessionId } = await connection.send("Target.attachToTarget", { targetId, flatten: true });
			const session = connection.session(sessionId);
			if (!session) throw new Error("Puppeteer did not attach to the tab");

			vi.useFakeTimers();
			for (const timeout of [undefined, 60_000]) {
				deadlineMs = performance.now() + 75_000;
				const { received, release } = ext.delayNext("Runtime.evaluate");
				try {
					const reply = session.send(
						"Runtime.evaluate",
						{ expression: "1+1" },
						timeout === undefined ? undefined : { timeout },
					);
					void reply.catch(() => undefined);
					await received;
					vi.advanceTimersByTime(timeout ?? 45_000);
					release();
					if (timeout === undefined) expect(await reply).toEqual({ result: { type: "number", value: 2 } });
					else await expect(reply).rejects.toThrow("timed out");
				} finally {
					release();
				}
			}

			const now = spyOn(performance, "now").mockReturnValue(100);
			try {
				for (const offset of [-1, 0, 0.5]) {
					deadlineMs = 100 + offset;
					await expect(session.send("Runtime.evaluate", { expression: "1+1" })).rejects.toThrow(
						"deadline expired before the CDP command was sent",
					);
				}
			} finally {
				now.mockRestore();
			}
			expect(
				ext.callsOf("chrome.debugger.sendCommand").filter(call => call.params[1] === "Runtime.evaluate"),
			).toHaveLength(2);
		} finally {
			vi.useRealTimers();
			connection?.dispose();
			bridge.close();
		}
	});

	test("debugger events reach the session of the tab they came from", async () => {
		const { ext, cdp } = await connected();
		await cdp.send("Target.createTarget", { url: "about:blank" });
		const sessionId = String(cdp.events.find(event => event.method === "Target.attachedToTarget")?.params?.sessionId);
		ext.emit("chrome.debugger.onEvent", [{ tabId: 100 }, "Page.loadEventFired", { timestamp: 1 }]);
		ext.emit("chrome.debugger.onEvent", [{ tabId: 999 }, "Page.loadEventFired", { timestamp: 2 }]);
		await until(() => cdp.events.some(event => event.method === "Page.loadEventFired"), "the event");
		const fired = cdp.events.filter(event => event.method === "Page.loadEventFired");
		expect(fired).toHaveLength(1);
		expect(fired[0]).toMatchObject({ sessionId, params: { timestamp: 1 } });
	});

	test("closeTarget removes the tab without detaching first or waiting for the removal reply", async () => {
		const { ext, cdp } = await connected();
		const created = await cdp.send("Target.createTarget", { url: "about:blank" });
		const started = performance.now();
		const closed = await cdp.send("Target.closeTarget", { targetId: created.result?.targetId });
		expect(closed.result?.success).toBe(true);
		expect(performance.now() - started).toBeLessThan(1500);
		expect(ext.callsOf("chrome.debugger.detach")).toHaveLength(0);
		await until(() => ext.callsOf("chrome.tabs.remove").length === 1, "the tab removal");
		expect(ext.callsOf("chrome.tabs.remove")[0]?.params).toEqual([100]);
		expect((await cdp.send("Target.getTargets")).result?.targetInfos).toHaveLength(0);
	});

	test("Browser.close never closes the operator's Chrome", async () => {
		const { ext, cdp } = await connected();
		await cdp.send("Browser.close");
		await until(() => cdp.closed, "the client socket to close");
		expect(ext.callsOf("chrome.tabs.remove")).toHaveLength(0);
		expect(ext.open).toBe(true);
	});

	test("inventory exposes only relay-created or adopted tabs with their known metadata", async () => {
		const { r, ext, cdp } = await connected();
		await cdp.send("Target.createTarget", { url: "about:blank" });
		ext.emit("chrome.tabs.onCreated", [{ id: 555, windowId: 8, openerTabId: 12345 }]);
		ext.emit("chrome.tabs.onCreated", [{ id: 556, windowId: 7, openerTabId: 100 }]);
		await until(() => ext.callsOf("chrome.debugger.attach").length === 2, "the popup attach");
		await until(() => r.tabCount === 2, "both relay tabs");

		expect(r.getTrackedTabs()).toEqual([
			{
				tabId: 100,
				windowId: 7,
				targetId: "ext-100",
				url: "https://example.com/",
				title: "Example title",
			},
			{
				tabId: 556,
				windowId: 7,
				targetId: "ext-556",
				url: "https://example.com/",
				title: "Example title",
			},
		]);
	});

	test("a popup opened by an owned tab is adopted; a tab the user opened is not", async () => {
		const { ext, cdp } = await connected();
		await cdp.send("Target.createTarget", { url: "about:blank" });
		ext.emit("chrome.tabs.onCreated", [{ id: 555, openerTabId: 12345 }]);
		ext.emit("chrome.tabs.onCreated", [{ id: 556, openerTabId: 100 }]);
		await until(() => ext.callsOf("chrome.debugger.attach").length === 2, "the popup attach");
		expect(ext.callsOf("chrome.debugger.attach")[1]?.params).toEqual([{ tabId: 556 }, "1.3"]);
		await until(
			() => cdp.events.filter(event => event.method === "Target.attachedToTarget").length === 2,
			"the popup session",
		);
	});
});

describe("policy at the relay", () => {
	test("a non-listed origin opens and reaches Chrome", async () => {
		const { ext, cdp } = await connected();
		const opened = await cdp.send("Target.createTarget", { url: "https://bank.example.net/login?user=me" });
		expect(opened.error).toBeUndefined();
		expect(ext.callsOf("chrome.tabs.create")).toHaveLength(1);
		expect(audits).toEqual([{ tabId: 100, origin: "https://bank.example.net", allowed: true }]);
	});

	test("Page.navigate refuses production and permits other origins", async () => {
		const { ext, cdp } = await connected();
		await cdp.send("Target.createTarget", { url: "about:blank" });
		const sessionId = String(cdp.events.find(event => event.method === "Target.attachedToTarget")?.params?.sessionId);
		const refused = await cdp.send("Page.navigate", { url: "https://polysimulator.com/" }, sessionId);
		expect(refused.error?.message).toContain("production host");
		const sent = ext.callsOf("chrome.debugger.sendCommand").filter(call => call.params[1] === "Page.navigate");
		expect(sent).toHaveLength(0);
		const allowed = await cdp.send("Page.navigate", { url: "https://staging.example.com/app" }, sessionId);
		expect(allowed.error).toBeUndefined();
		expect(audits.map(entry => [entry.origin, entry.allowed])).toEqual([
			["https://polysimulator.com", false],
			["https://staging.example.com", true],
		]);
	});

	test("production hosts remain refused", async () => {
		const { cdp } = await connected();
		const refused = await cdp.send("Target.createTarget", { url: "https://zaraprptkegxqpvnsubu.supabase.co/" });
		expect(refused.error?.message).toContain("production host");
	});

	test("data-exporting commands are blocked", async () => {
		const { ext, cdp } = await connected();
		await cdp.send("Target.createTarget", { url: "about:blank" });
		const sessionId = String(cdp.events.find(event => event.method === "Target.attachedToTarget")?.params?.sessionId);
		for (const method of ["Page.printToPDF", "Network.getAllCookies", "Storage.getCookies"]) {
			const reply = await cdp.send(method, {}, sessionId);
			expect(reply.error?.message).toMatch(/blocked|allowlist/);
		}
		const exposed = ext
			.callsOf("chrome.debugger.sendCommand")
			.filter(
				call =>
					![
						"Fetch.enable",
						"Target.setAutoAttach",
						"Target.getTargetInfo",
						"Page.addScriptToEvaluateOnNewDocument",
						"Network.setBypassServiceWorker",
					].includes(String(call.params[1])),
			);
		expect(exposed).toHaveLength(0);
	});

	test("a client cannot undo the relay's guard script, CSP sandbox or service-worker bypass", async () => {
		const { ext, cdp } = await connected();
		await cdp.send("Target.createTarget", { url: "about:blank" });
		const sessionId = String(cdp.events.find(event => event.method === "Target.attachedToTarget")?.params?.sessionId);
		const before = ext.callsOf("chrome.debugger.sendCommand").length;
		for (const method of [
			"Page.setBypassCSP",
			"Page.removeScriptToEvaluateOnNewDocument",
			"Page.addScriptToEvaluateOnNewDocument",
			"Network.setBypassServiceWorker",
		]) {
			const reply = await cdp.send(method, {}, sessionId);
			expect(reply.error?.message).toMatch(/blocked|allowlist/);
		}
		expect(ext.callsOf("chrome.debugger.sendCommand")).toHaveLength(before);
	});

	test("an isolated world gets the guard script before the client hears its context id", async () => {
		const { ext, cdp } = await connected();
		await cdp.send("Target.createTarget", { url: "about:blank" });
		const sessionId = String(cdp.events.find(event => event.method === "Target.attachedToTarget")?.params?.sessionId);
		const reply = await cdp.send("Page.createIsolatedWorld", { frameId: "f", worldName: "w" }, sessionId);
		expect(reply.result).toMatchObject({ executionContextId: 77 });
		const calls = ext.callsOf("chrome.debugger.sendCommand").map(call => call.params);
		const created = calls.findIndex(params => params[1] === "Page.createIsolatedWorld");
		const guarded = calls.findIndex(params => params[1] === "Runtime.evaluate");
		expect(created).toBeGreaterThanOrEqual(0);
		expect(guarded).toBeGreaterThan(created);
		expect(calls[guarded][2]).toMatchObject({ contextId: 77 });
		expect(String((calls[guarded][2] as { expression: string }).expression)).toContain("ServiceWorkerContainer");
	});

	test("an isolated world the relay cannot guard is refused", async () => {
		const { ext, cdp } = await connected();
		await cdp.send("Target.createTarget", { url: "about:blank" });
		const sessionId = String(cdp.events.find(event => event.method === "Target.attachedToTarget")?.params?.sessionId);
		ext.failNext("Runtime.evaluate");
		// Pipelined: the client names the next context id before the guard has finished.
		const [reply, early] = await Promise.all([
			cdp.send("Page.createIsolatedWorld", { frameId: "f" }, sessionId),
			cdp.send("Runtime.evaluate", { expression: "1", contextId: 77 }, sessionId),
		]);
		expect(reply.error).toBeDefined();
		expect(early.error?.message).toContain("could not be guarded");
		const later = await cdp.send(
			"Runtime.callFunctionOn",
			{ executionContextId: 77, functionDeclaration: "()=>1" },
			sessionId,
		);
		expect(later.error?.message).toContain("could not be guarded");
		const evaluated = ext
			.callsOf("chrome.debugger.sendCommand")
			.filter(
				call =>
					call.params[1] === "Runtime.evaluate" && (call.params[2] as { contextId?: number }).contextId === 77,
			);
		expect(evaluated).toHaveLength(1);
	});

	test("a second root session cannot use an isolated world the relay failed to guard", async () => {
		const { ext, cdp } = await connected();
		const target = await cdp.send("Target.createTarget", { url: "about:blank" });
		const firstSessionId = String(
			cdp.events.find(event => event.method === "Target.attachedToTarget")?.params?.sessionId,
		);
		ext.failNext("Runtime.evaluate");
		const created = await cdp.send("Page.createIsolatedWorld", { frameId: "f" }, firstSessionId);
		expect(created.error).toBeDefined();
		const attached = await cdp.send("Target.attachToTarget", {
			targetId: String(target.result?.targetId),
			flatten: true,
		});
		const secondSessionId = String(attached.result?.sessionId);
		const evaluated = await cdp.send("Runtime.evaluate", { expression: "1", contextId: 77 }, secondSessionId);
		expect(evaluated.error?.message).toContain("could not be guarded");
		const clientEvaluations = ext
			.callsOf("chrome.debugger.sendCommand")
			.filter(
				call =>
					call.params[1] === "Runtime.evaluate" &&
					call.params[2] !== null &&
					typeof call.params[2] === "object" &&
					"contextId" in call.params[2] &&
					call.params[2].contextId === 77,
			);
		expect(clientEvaluations).toHaveLength(1);
	});

	test("the popup guard sent to every tab covers forms, base target and shadow-DOM links", async () => {
		const { ext, cdp } = await connected();
		await cdp.send("Target.createTarget", { url: "about:blank" });
		const injected = ext
			.callsOf("chrome.debugger.sendCommand")
			.find(call => call.params[1] === "Page.addScriptToEvaluateOnNewDocument");
		expect(injected).toBeDefined();
		const source = String((injected?.params[2] as { source: string } | undefined)?.source);
		for (const needle of [
			"formProto.submit =",
			"formProto.requestSubmit =",
			'"submit"',
			"formtarget",
			"base[target]",
			"composedPath()",
			'"auxclick"',
			"ctrlKey",
		]) {
			expect(source).toContain(needle);
		}
		expect(injected?.params[2]).toMatchObject({ runImmediately: true });
	});

	test("a page that lands on a refused origin is sent back to about:blank", async () => {
		const { ext, cdp } = await connected();
		await cdp.send("Target.createTarget", { url: "about:blank" });
		ext.emit("chrome.debugger.onEvent", [
			{ tabId: 100 },
			"Page.frameNavigated",
			{ frame: { id: "f", url: "https://polysimulator.com/landing" } },
		]);
		await until(
			() => ext.callsOf("chrome.debugger.sendCommand").some(call => call.params[1] === "Page.navigate"),
			"the corrective navigation",
		);
		expect(
			ext.callsOf("chrome.debugger.sendCommand").find(call => call.params[1] === "Page.navigate")?.params,
		).toEqual([{ tabId: 100 }, "Page.navigate", { url: "about:blank" }]);
		expect(audits.at(-1)).toMatchObject({ origin: "https://polysimulator.com", allowed: false });
	});

	test("every owned tab is gated with Fetch.enable before the client can see it", async () => {
		const { ext, cdp } = await connected();
		await cdp.send("Target.createTarget", { url: "about:blank" });
		const gate = ext.callsOf("chrome.debugger.sendCommand").find(call => call.params[1] === "Fetch.enable");
		expect(gate?.params[0]).toEqual({ tabId: 100 });
		const sentOrder = ext.calls.map(call => call.method);
		expect(sentOrder.indexOf("chrome.debugger.attach")).toBeLessThan(
			ext.calls.findIndex(call => call.params[1] === "Fetch.enable"),
		);
	});

	test("the gate pauses every request; a document response is asked for per request, not by a standing pattern", async () => {
		const { ext, cdp } = await connected();
		await cdp.send("Target.createTarget", { url: "about:blank" });
		const gate = ext.callsOf("chrome.debugger.sendCommand").find(call => call.params[1] === "Fetch.enable");
		expect(gate?.params[2]).toEqual({ patterns: [{ urlPattern: "*", requestStage: "Request" }] });
	});

	test("only a public top-level document asks for its response; sub-frames and local pages do not", async () => {
		const { ext, cdp } = await connected();
		await cdp.send("Target.createTarget", { url: "about:blank" });
		const paused = (requestId: string, url: string, frameId: string) =>
			ext.emit("chrome.debugger.onEvent", [
				{ tabId: 100 },
				"Fetch.requestPaused",
				{ requestId, request: { url }, resourceType: "Document", frameId },
			]);
		paused("m1", "https://staging.example.com/app", MAIN_FRAME_ID);
		paused("m2", "https://staging.example.com/frame", "child-frame");
		paused("m3", "http://localhost:3000/", MAIN_FRAME_ID);
		await until(
			() =>
				ext.callsOf("chrome.debugger.sendCommand").filter(call => call.params[1] === "Fetch.continueRequest")
					.length === 3,
			"three continues",
		);
		const byId = new Map(
			ext
				.callsOf("chrome.debugger.sendCommand")
				.filter(call => call.params[1] === "Fetch.continueRequest")
				.map(call => [
					String(Reflect.get(call.params[2] as object, "requestId")),
					Reflect.get(call.params[2] as object, "interceptResponse"),
				]),
		);
		expect(byId.get("m1")).toBe(true);
		expect(byId.get("m2")).toBeUndefined();
		expect(byId.get("m3")).toBeUndefined();
	});

	test("public hosts that merely start like a private range are still sandboxed", async () => {
		const hosts = ["10.example.com", "192.168.evil.test", "172.16.attacker.io", "169.254.example.org"];
		const privates = ["10.1.2.3", "192.168.1.5", "172.20.0.1", "169.254.1.1"];
		const { ext, cdp } = await connected();
		await cdp.send("Target.createTarget", { url: "about:blank" });
		for (const [index, host] of hosts.entries()) {
			ext.emit("chrome.debugger.onEvent", [
				{ tabId: 100 },
				"Fetch.requestPaused",
				{
					requestId: `p${index}`,
					request: { url: `https://${host}/` },
					resourceType: "Document",
					frameId: MAIN_FRAME_ID,
				},
			]);
		}
		await until(
			() =>
				ext.callsOf("chrome.debugger.sendCommand").filter(call => call.params[1] === "Fetch.continueRequest")
					.length === hosts.length,
			"public continues",
		);
		for (const call of ext
			.callsOf("chrome.debugger.sendCommand")
			.filter(c => c.params[1] === "Fetch.continueRequest")) {
			expect(Reflect.get(call.params[2] as object, "interceptResponse")).toBe(true);
		}
		const before = ext.callsOf("chrome.debugger.sendCommand").length;
		for (const [index, host] of privates.entries()) {
			ext.emit("chrome.debugger.onEvent", [
				{ tabId: 100 },
				"Fetch.requestPaused",
				{
					requestId: `q${index}`,
					request: { url: `http://${host}/` },
					resourceType: "Document",
					frameId: MAIN_FRAME_ID,
				},
			]);
		}
		await until(
			() => ext.callsOf("chrome.debugger.sendCommand").length >= before + privates.length,
			"private continues",
		);
		const rest = ext.callsOf("chrome.debugger.sendCommand").slice(before);
		for (const call of rest.filter(c => c.params[1] === "Fetch.continueRequest")) {
			expect(Reflect.get(call.params[2] as object, "interceptResponse")).toBeUndefined();
		}
	});

	test("a document response is resent with a sandbox that has no allow-popups and no stale encoding headers", async () => {
		const { ext, cdp } = await connected();
		await cdp.send("Target.createTarget", { url: "about:blank" });
		ext.emit("chrome.debugger.onEvent", [
			{ tabId: 100 },
			"Fetch.requestPaused",
			{
				requestId: "d1",
				request: { url: "https://staging.example.com/app" },
				resourceType: "Document",
				responseStatusCode: 200,
				responseStatusText: "OK",
				responseHeaders: [
					{ name: "Content-Type", value: "text/html" },
					{ name: "Content-Encoding", value: "gzip" },
					{ name: "Content-Length", value: "99" },
				],
			},
		]);
		await until(
			() => ext.callsOf("chrome.debugger.sendCommand").some(call => call.params[1] === "Fetch.fulfillRequest"),
			"the sandboxed fulfilment",
		);
		const sent = ext.callsOf("chrome.debugger.sendCommand");
		expect(sent.some(call => call.params[1] === "Fetch.getResponseBody")).toBe(true);
		const fulfilled = sent.find(call => call.params[1] === "Fetch.fulfillRequest")?.params[2] as {
			requestId: string;
			responseCode: number;
			responseHeaders: { name: string; value: string }[];
			body: string;
		};
		expect(fulfilled.requestId).toBe("d1");
		expect(fulfilled.responseCode).toBe(200);
		expect(Buffer.from(fulfilled.body, "base64").toString("utf8")).toBe("<h1>hi</h1>");
		const names = fulfilled.responseHeaders.map(header => header.name.toLowerCase());
		expect(names).toContain("content-type");
		expect(names).not.toContain("content-encoding");
		expect(names).not.toContain("content-length");
		const csp = fulfilled.responseHeaders.find(header => header.name === "Content-Security-Policy")?.value ?? "";
		expect(csp.startsWith("sandbox ")).toBe(true);
		expect(csp).not.toContain("allow-popups");
		expect(csp).toContain("allow-same-origin");
		expect(csp).toContain("allow-scripts");
		expect(csp).toContain("worker-src 'none'");
	});

	test("a redirect response is continued without a body fetch", async () => {
		const { ext, cdp } = await connected();
		await cdp.send("Target.createTarget", { url: "about:blank" });
		ext.emit("chrome.debugger.onEvent", [
			{ tabId: 100 },
			"Fetch.requestPaused",
			{
				requestId: "d2",
				request: { url: "https://staging.example.com/old" },
				resourceType: "Document",
				responseStatusCode: 302,
				responseHeaders: [{ name: "Location", value: "https://staging.example.com/new" }],
			},
		]);
		await until(
			() => ext.callsOf("chrome.debugger.sendCommand").some(call => call.params[1] === "Fetch.continueRequest"),
			"the continue",
		);
		expect(ext.callsOf("chrome.debugger.sendCommand").some(call => call.params[1] === "Fetch.getResponseBody")).toBe(
			false,
		);
	});

	test("a refused document request, including a redirect hop, is failed before it is sent", async () => {
		const { ext, cdp } = await connected();
		await cdp.send("Target.createTarget", { url: "about:blank" });
		const paused = (requestId: string, url: string, resourceType: string) =>
			ext.emit("chrome.debugger.onEvent", [
				{ tabId: 100 },
				"Fetch.requestPaused",
				{ requestId, request: { url }, resourceType },
			]);
		paused("r1", "https://staging.example.com/app", "Document");
		paused("r2", "https://polysimulator.com/landing", "Document");
		paused("r3", "https://app.polysimulator.com./", "Document");
		paused("r4", "https://zaraprptkegxqpvnsubu.supabase.co/rest/v1/x", "Fetch");
		paused("r5", "https://cdn.example.net/logo.png", "Image");
		await until(
			() =>
				ext
					.callsOf("chrome.debugger.sendCommand")
					.filter(call => String(call.params[1]).startsWith("Fetch.") && call.params[1] !== "Fetch.enable")
					.length === 5,
			"five answers",
		);
		const answers = new Map(
			ext
				.callsOf("chrome.debugger.sendCommand")
				.filter(call => String(call.params[1]).startsWith("Fetch.") && call.params[1] !== "Fetch.enable")
				.map(call => [String((call.params[2] as { requestId: string }).requestId), String(call.params[1])]),
		);
		expect(Object.fromEntries(answers)).toEqual({
			r1: "Fetch.continueRequest",
			r2: "Fetch.failRequest",
			r3: "Fetch.failRequest",
			r4: "Fetch.failRequest",
			r5: "Fetch.continueRequest",
		});
		expect(cdp.events.some(event => event.method === "Fetch.requestPaused")).toBe(false);
	});

	test("a client cannot switch the gate off", async () => {
		const { ext, cdp } = await connected();
		await cdp.send("Target.createTarget", { url: "about:blank" });
		const sessionId = String(cdp.events.find(event => event.method === "Target.attachedToTarget")?.params?.sessionId);
		const before = ext.callsOf("chrome.debugger.sendCommand").length;
		for (const method of ["Fetch.disable", "Fetch.enable", "Target.createTarget", "Browser.setDownloadBehavior"]) {
			const reply = await cdp.send(method, {}, sessionId);
			expect(reply.error?.message).toContain("allowlist");
		}
		expect(ext.callsOf("chrome.debugger.sendCommand")).toHaveLength(before);
	});

	test("a popup whose first URL is refused is closed; a user tab with no owned opener is left alone", async () => {
		const { ext, cdp } = await connected();
		await cdp.send("Target.createTarget", { url: "about:blank" });
		ext.emit("chrome.tabs.onCreated", [{ id: 600, openerTabId: 100, pendingUrl: "https://polysimulator.com/" }]);
		ext.emit("chrome.tabs.onCreated", [{ id: 601, pendingUrl: "chrome://newtab/" }]);
		await until(() => ext.callsOf("chrome.tabs.remove").length > 0, "the popup removal");
		expect(ext.callsOf("chrome.tabs.remove").map(call => call.params)).toEqual([[600]]);
		expect(ext.callsOf("chrome.debugger.attach").map(call => call.params[0])).toEqual([{ tabId: 100 }]);
	});

	test("the relay owns auto-attach: the root is paused-on-start, a client call is ignored", async () => {
		const { ext, cdp } = await connected();
		await cdp.send("Target.createTarget", { url: "about:blank" });
		const sessionId = String(cdp.events.find(event => event.method === "Target.attachedToTarget")?.params?.sessionId);
		const owned = ext
			.callsOf("chrome.debugger.sendCommand")
			.filter(call => call.params[1] === "Target.setAutoAttach");
		expect(owned.map(call => call.params)).toEqual([
			[{ tabId: 100 }, "Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }],
		]);
		const reply = await cdp.send("Target.setAutoAttach", { autoAttach: false }, sessionId);
		expect(reply.error).toBeUndefined();
		expect(
			ext.callsOf("chrome.debugger.sendCommand").filter(call => call.params[1] === "Target.setAutoAttach"),
		).toHaveLength(1);
	});

	test("a child frame is gated and resumed before the client hears about it; its early request is judged", async () => {
		const { ext, cdp } = await connected();
		await cdp.send("Target.createTarget", { url: "about:blank" });
		ext.emit("chrome.debugger.onEvent", [
			{ tabId: 100 },
			"Target.attachedToTarget",
			{ sessionId: "child-1", waitingForDebugger: true, targetInfo: { type: "iframe" } },
		]);
		await until(
			() =>
				cdp.events.some(
					event => event.method === "Target.attachedToTarget" && event.params?.sessionId === "child-1",
				),
			"the child announcement",
		);
		const childCalls = ext
			.callsOf("chrome.debugger.sendCommand")
			.filter(call => (call.params[0] as { sessionId?: string }).sessionId === "child-1")
			.map(call => call.params[1]);
		expect(childCalls).toEqual([
			"Fetch.enable",
			"Page.addScriptToEvaluateOnNewDocument",
			"Network.setBypassServiceWorker",
			"Target.setAutoAttach",
			"Runtime.runIfWaitingForDebugger",
		]);
		expect(cdp.events.length).toBeGreaterThan(0);
		// The child asks for a refused document the moment it runs.
		ext.emit("chrome.debugger.onEvent", [
			{ tabId: 100, sessionId: "child-1" },
			"Fetch.requestPaused",
			{ requestId: "c1", request: { url: "https://polysimulator.com/" }, resourceType: "Document" },
		]);
		await until(
			() => ext.callsOf("chrome.debugger.sendCommand").some(call => call.params[1] === "Fetch.failRequest"),
			"the child's request answer",
		);
		const failed = ext.callsOf("chrome.debugger.sendCommand").find(call => call.params[1] === "Fetch.failRequest");
		expect(failed?.params[0]).toEqual({ tabId: 100, sessionId: "child-1" });
	});

	test("a child that cannot be gated fails closed: closed, never resumed, never detached, never announced", async () => {
		for (const type of ["iframe", "page", "service_worker"]) {
			const { ext, cdp } = await connected();
			await cdp.send("Target.createTarget", { url: "about:blank" });
			ext.failNext("Fetch.enable");
			ext.emit("chrome.debugger.onEvent", [
				{ tabId: 100 },
				"Target.attachedToTarget",
				{ sessionId: "child-2", waitingForDebugger: true, targetInfo: { type, targetId: "T-2" } },
			]);
			await until(
				() => ext.callsOf("chrome.debugger.sendCommand").some(call => call.params[1] === "Target.closeTarget"),
				`the close for ${type}`,
			);
			const methods = ext.callsOf("chrome.debugger.sendCommand").map(call => call.params[1]);
			expect(methods).not.toContain("Runtime.runIfWaitingForDebugger");
			expect(methods).not.toContain("Target.detachFromTarget");
			expect(cdp.events.some(event => event.params?.sessionId === "child-2")).toBe(false);
		}
	});

	test("a worker that cannot be gated fails closed like a frame, and a gated worker gets no document commands", async () => {
		for (const workerType of ["worker", "shared_worker", "service_worker"]) {
			const { ext, cdp } = await connected();
			await cdp.send("Target.createTarget", { url: "about:blank" });
			const before = ext.calls.length;
			ext.failNext("Fetch.enable");
			ext.emit("chrome.debugger.onEvent", [
				{ tabId: 100 },
				"Target.attachedToTarget",
				{ sessionId: "worker-1", waitingForDebugger: true, targetInfo: { type: workerType, targetId: "W-1" } },
			]);
			await until(
				() => ext.callsOf("chrome.debugger.sendCommand").some(call => call.params[1] === "Target.closeTarget"),
				`the close for ${workerType}`,
			);
			const methods = ext.calls.slice(before).map(call => String(call.params[1]));
			expect(methods).not.toContain("Runtime.runIfWaitingForDebugger");
			expect(methods).not.toContain("Target.detachFromTarget");
			expect(methods).not.toContain("chrome.debugger.detach");
			expect(cdp.events.some(event => event.params?.sessionId === "worker-1")).toBe(false);
			await relay?.close();
			relay = undefined;
		}
		const { ext, cdp } = await connected();
		await cdp.send("Target.createTarget", { url: "about:blank" });
		ext.emit("chrome.debugger.onEvent", [
			{ tabId: 100 },
			"Target.attachedToTarget",
			{ sessionId: "worker-2", waitingForDebugger: true, targetInfo: { type: "worker", targetId: "W-2" } },
		]);
		await until(
			() =>
				ext
					.callsOf("chrome.debugger.sendCommand")
					.some(call => call.params[1] === "Runtime.runIfWaitingForDebugger"),
			"the worker resume",
		);
		const onWorker = ext
			.callsOf("chrome.debugger.sendCommand")
			.filter(call => JSON.stringify(call.params[0]) === JSON.stringify({ tabId: 100, sessionId: "worker-2" }))
			.map(call => call.params[1]);
		expect(onWorker).toEqual(["Fetch.enable", "Target.setAutoAttach", "Runtime.runIfWaitingForDebugger"]);
	});

	test("a tab that cannot be gated is removed, not just detached, so an ungated page does not keep running", async () => {
		const { ext, cdp } = await connected();
		ext.failNext("Fetch.enable");
		const reply = await cdp.send("Target.createTarget", { url: "about:blank" });
		expect(reply.error).toBeDefined();
		await until(() => ext.callsOf("chrome.tabs.remove").length > 0, "the tab removal");
		expect(ext.callsOf("chrome.tabs.remove")[0]?.params).toEqual([100]);
		expect(ext.callsOf("chrome.debugger.detach")[0]?.params).toEqual([{ tabId: 100 }]);
	});

	test("an adopted popup that cannot be gated is removed", async () => {
		const { ext, cdp } = await connected();
		await cdp.send("Target.createTarget", { url: "about:blank" });
		ext.failNext("Page.addScriptToEvaluateOnNewDocument");
		ext.emit("chrome.tabs.onCreated", [{ id: 200, openerTabId: 100, pendingUrl: "https://staging.example.com/" }]);
		await until(() => ext.callsOf("chrome.tabs.remove").some(call => call.params[0] === 200), "the popup removal");
	});

	test("the guard script refuses service workers through the prototype too, and removes the worker constructors", async () => {
		const { ext, cdp } = await connected();
		await cdp.send("Target.createTarget", { url: "about:blank" });
		const injected = ext
			.callsOf("chrome.debugger.sendCommand")
			.find(call => call.params[1] === "Page.addScriptToEvaluateOnNewDocument");
		const source = String((injected?.params[2] as { source: string } | undefined)?.source);
		class ServiceWorkerContainer {
			register(): Promise<string> {
				return Promise.resolve("native register reached");
			}
		}
		class Stub {
			observe(): void {}
		}
		const page: Record<string, unknown> = {
			DOMException,
			ServiceWorkerContainer,
			HTMLFormElement: Stub,
			Element: Stub,
			MutationObserver: Stub,
			Worker: class {},
			SharedWorker: class {},
			navigator: { serviceWorker: new ServiceWorkerContainer() },
			document: { querySelectorAll: () => [], addEventListener: () => {} },
			addEventListener: () => {},
		};
		page.window = page;
		vm.runInNewContext(source, page);
		const container = (page.navigator as { serviceWorker: ServiceWorkerContainer }).serviceWorker;
		await expect(container.register()).rejects.toMatchObject({ name: "SecurityError" });
		await expect(ServiceWorkerContainer.prototype.register.call(container)).rejects.toMatchObject({
			name: "SecurityError",
		});
		expect(vm.runInNewContext("typeof Worker + typeof SharedWorker", page)).toBe("undefinedundefined");
	});

	test("a client cannot undo the service worker bypass", async () => {
		const { ext, cdp } = await connected();
		await cdp.send("Target.createTarget", { url: "about:blank" });
		const sessionId = String(cdp.events.find(event => event.method === "Target.attachedToTarget")?.params?.sessionId);
		const before = ext.callsOf("chrome.debugger.sendCommand").length;
		const reply = await cdp.send("Network.setBypassServiceWorker", { bypass: false }, sessionId);
		expect(reply.error).toBeDefined();
		expect(ext.callsOf("chrome.debugger.sendCommand")).toHaveLength(before);
	});

	test("pages bypass service workers; a tab that refuses the bypass is removed", async () => {
		const { ext, cdp } = await connected();
		await cdp.send("Target.createTarget", { url: "about:blank" });
		const bypass = ext
			.callsOf("chrome.debugger.sendCommand")
			.find(call => call.params[1] === "Network.setBypassServiceWorker");
		expect(bypass?.params).toEqual([{ tabId: 100 }, "Network.setBypassServiceWorker", { bypass: true }]);
		ext.failNext("Network.setBypassServiceWorker");
		const refused = await cdp.send("Target.createTarget", { url: "about:blank" });
		expect(refused.error).toBeDefined();
		await until(
			() => ext.callsOf("chrome.tabs.remove").some(call => call.params[0] === 101),
			"the removal of the ungated tab",
		);
	});
});

describe("disconnect", () => {
	test("detaches every debugger session, drops the extension and the client, and returns fast", async () => {
		const { r, ext, cdp } = await connected();
		await cdp.send("Target.createTarget", { url: "about:blank" });
		await cdp.send("Target.createTarget", { url: "about:blank" });
		expect(r.tabCount).toBe(2);
		const started = performance.now();
		const detached = await r.disconnect();
		expect(detached).toBe(2);
		expect(performance.now() - started).toBeLessThan(1500);
		expect(ext.callsOf("chrome.debugger.detach").map(call => call.params)).toEqual([
			[{ tabId: 100 }],
			[{ tabId: 101 }],
		]);
		await until(() => ext.callsOf("chrome.tabs.remove").length === 2, "both tab removals");
		await until(() => cdp.closed, "the CDP client to close");
		await until(() => !ext.open, "the extension socket to close");
		expect(r.tabCount).toBe(0);
		expect(r.extensionConnected).toBe(false);
	});

	test("the control endpoint reports status and disconnects", async () => {
		const { r, ext, cdp } = await connected();
		await cdp.send("Target.createTarget", { url: "about:blank" });
		const stateFile = path.join(dir, "browser-extension", "test.relay.json");
		const state: { port: number; control: string } = JSON.parse(fs.readFileSync(stateFile, "utf8"));
		const base = `http://127.0.0.1:${state.port}/control/${state.control}`;
		expect(await (await fetch(`${base}/status`)).json()).toEqual({ connected: true, tabs: 1 });
		expect(await (await fetch(`${base}/disconnect`, { method: "POST" })).json()).toEqual({ detached: 1 });
		expect(ext.callsOf("chrome.debugger.detach")).toHaveLength(1);
		expect(r.tabCount).toBe(0);
	});

	test("close removes the state file", async () => {
		const r = startRelay();
		const stateFile = path.join(dir, "browser-extension", "test.relay.json");
		expect(fs.existsSync(stateFile)).toBe(true);
		await r.close();
		expect(fs.existsSync(stateFile)).toBe(false);
	});

	test("an extension that goes away closes the CDP clients", async () => {
		const { ext, cdp } = await connected();
		ext.close();
		await until(() => cdp.closed, "the CDP client to close");
	});
});

describe("secrets stay out of logs", () => {
	test("no secret appears in any log line across a full run", async () => {
		const lines: string[] = [];
		const record = (...args: unknown[]): void => {
			lines.push(JSON.stringify(args));
		};
		const spies = [
			spyOn(logger, "debug").mockImplementation(record),
			spyOn(logger, "info").mockImplementation(record),
			spyOn(logger, "warn").mockImplementation(record),
			spyOn(logger, "error").mockImplementation(record),
		];
		try {
			const { r, cdp } = await connected();
			await cdp.send("Target.createTarget", { url: "https://evil.example/path?token=1" });
			await cdp.send("Target.createTarget", { url: "https://staging.example.com/" });
			await cdp.send("Nonsense.method");
			const secrets = [EXTENSION_TOKEN, r.extensionUrl.split("/").at(-1), r.cdpUrl.split("/").at(-1)];
			await r.disconnect();
			const joined = lines.join("\n");
			expect(lines.length).toBeGreaterThan(0);
			for (const secret of secrets) expect(joined).not.toContain(String(secret));
			expect(joined).not.toContain("token=1");
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
	});
	describe("diagnostic metadata", () => {
		test("logs relay lifecycle, bootstrap claim, and client command without sensitive values", async () => {
			const lines: string[] = [];
			const record = (...args: unknown[]): void => {
				lines.push(JSON.stringify(args));
			};
			const spies = [
				spyOn(logger, "debug").mockImplementation(record),
				spyOn(logger, "info").mockImplementation(record),
			];
			try {
				const bootstrap = {
					extensionId: "mmlmfjhmonkocbjadbfplnigmagldckm",
					protocolVersion: 2,
					token: EXTENSION_TOKEN,
					clientName: "veyyon",
				};
				relay = ExtensionRelay.start({ instance: "Profile 7", bootstrap });
				const url = buildConnectUrl({ ...bootstrap, relayUrl: relay.extensionUrl });
				const ext = await FakeExtension.connect(relay.extensionUrl);
				ext.emit("chrome.tabs.onCreated", [{ id: 41, url }]);
				await relay.waitForExtension(2000);
				const cdp = await CdpTestClient.connect(relay.cdpUrl);
				const hostileMethod = `Nonsense.${EXTENSION_TOKEN}`;
				const rejected = await cdp.send(hostileMethod);
				expect(rejected.error?.code).toBe(-32601);
				await cdp.send("Target.createTarget", { url: "about:blank" });
				const sessionId = String(
					cdp.events.find(event => event.method === "Target.attachedToTarget")?.params?.sessionId,
				);
				ext.failNext("Runtime.evaluate");
				expect(
					(await cdp.send("Runtime.evaluate", { expression: "private-expression" }, sessionId)).error,
				).toBeDefined();
				const joined = lines.join("\n");
				expect(joined).toContain('"port":');
				expect(joined).toContain('"cdpMethod":"Runtime.evaluate"');
				expect(joined).toContain('"instance":"Profile 7"');
				expect(joined).toContain('"tabId":41');
				expect(joined).toContain("extension bootstrap claimed");
				expect(joined).toContain('"clientId":1');
				expect(joined).toContain('"cdpMethod":"<invalid>"');
				expect(joined).not.toContain(hostileMethod);
				expect(joined).not.toContain(url);
				expect(joined).not.toContain(relay.extensionUrl);
				expect(joined).not.toContain(EXTENSION_TOKEN);
				expect(joined).not.toContain("private-expression");
				await cdp.close();
				await ext.close();
			} finally {
				for (const spy of spies) spy.mockRestore();
			}
		});

		test("timeout log names the method without the secret it carries", async () => {
			const lines: string[] = [];
			const record = (...args: unknown[]): void => {
				lines.push(JSON.stringify(args));
			};
			const spies = [
				spyOn(logger, "debug").mockImplementation(record),
				spyOn(logger, "info").mockImplementation(record),
			];
			const realSetTimeout = globalThis.setTimeout;
			let timers: { mockRestore(): void } | undefined;
			try {
				const token = "TimeoutSentinel0123456789";
				const bootstrap = {
					extensionId: "mmlmfjhmonkocbjadbfplnigmagldckm",
					protocolVersion: 2,
					token,
					clientName: "veyyon",
				};
				relay = ExtensionRelay.start({ instance: "Profile 8", bootstrap });
				const url = buildConnectUrl({ ...bootstrap, relayUrl: relay.extensionUrl });
				const ext = await FakeExtension.connect(relay.extensionUrl);
				ext.emit("chrome.tabs.onCreated", [{ id: 51, url }]);
				await relay.waitForExtension(2000);
				const cdp = await CdpTestClient.connect(relay.cdpUrl);
				await cdp.send("Target.setDiscoverTargets", { discover: true });
				await cdp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
				await cdp.send("Target.createTarget", { url: "about:blank" });
				await until(() => cdp.events.some(event => event.method === "Target.attachedToTarget"), "session attach");
				const sessionId = String(
					cdp.events.find(event => event.method === "Target.attachedToTarget")?.params?.sessionId,
				);
				// Fire the stalled command's timer immediately instead of waiting 30 s.
				const method = `Runtime.${token}`;
				const { release } = ext.delayNext(method);
				timers = spyOn(globalThis, "setTimeout").mockImplementation(((handler: () => void, ms?: number) =>
					realSetTimeout(handler, ms === 30_000 ? 0 : ms)) as typeof setTimeout);
				const reply = await cdp.send(method, {}, sessionId).finally(() => {
					timers?.mockRestore();
					release();
				});
				expect(reply.error?.message).toContain("did not answer chrome.debugger.sendCommand within 30 s");
				const joined = lines.join("\n");
				expect(joined).toContain("extension RPC timed out");
				expect(joined).not.toContain(token);
				await cdp.close();
				await ext.close();
			} finally {
				for (const spy of spies) spy.mockRestore();
				timers?.mockRestore();
			}
		});
	});
});

describe("openExtensionSession", () => {
	test("refuses before starting a relay when no token is stored", async () => {
		await expect(openExtensionSession({ kind: "extension" })).rejects.toThrow(EXTENSION_SETUP_HINT);
	});

	test("gives Chrome a connect URL with the stored token and the relay the extension dials", async () => {
		writeExtensionToken(undefined, EXTENSION_TOKEN);
		let connectUrl = "";
		const session = await openExtensionSession(
			{ kind: "extension" },
			{
				timeoutMs: 2000,
				launchConnect: async url => {
					connectUrl = url;
					const ext = await FakeExtension.connect(new URL(url).searchParams.get("mcpRelayUrl") ?? "");
					ext.emit("chrome.tabs.onCreated", [{ id: 42, url }]);
				},
			},
		);
		relay = session;
		const sent = new URL(connectUrl);
		expect(sent.searchParams.get("token")).toBe(EXTENSION_TOKEN);
		expect(sent.searchParams.get("mcpRelayUrl")).toBe(session.extensionUrl);
		expect(session.extensionConnected).toBe(true);
		expect(session.tabCount).toBe(1);
	});

	test("a connect page that never reaches the relay fails at the timeout", async () => {
		writeExtensionToken(undefined, EXTENSION_TOKEN);
		await expect(
			openExtensionSession({ kind: "extension" }, { timeoutMs: 20, launchConnect: async () => {} }),
		).rejects.toThrow("Could not connect to the Chrome extension");
	});
});
