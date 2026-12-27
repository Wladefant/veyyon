// WHY: Telegram messages reached a large busy session minutes late and the daemon reported them as
// failed (Wladefant/veyyon#505). The terminal must acknowledge a delivery at once, before the work
// that can block, and must never convert the whole journal again for a new leaf.
import { afterEach, expect, spyOn, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { ColdEntryPayloads, coldFieldsOf } from "@veyyon/kernel/session/session-cold-payloads";
import type { SessionEntry, SessionMessageEntry } from "@veyyon/kernel/session/session-entries";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import * as utils from "@veyyon/utils";
import {
	serveTerminalControl,
	type TerminalControlTarget,
	type TerminalDeliveryOptions,
	TerminalNotReadyError,
	type TerminalOwner,
} from "../src/launch/terminal-control";
import { startTerminalControl } from "../src/launch/terminal-control-session";
import { withdrawTerminalSteering } from "../src/session/terminal-input";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

async function readOwner(root: string): Promise<TerminalOwner> {
	const directory = path.join(root, "run", "terminals");
	const file = (await fs.readdir(directory)).find(name => name.endsWith(".json"))!;
	return JSON.parse(await fs.readFile(path.join(directory, file), "utf8"));
}

/** One request on a fresh connection. Resolves with the response frame and every event frame before it. */
async function rpc(owner: TerminalOwner, op: string, payload: Record<string, unknown> = {}, bound = 5_000) {
	const done = Promise.withResolvers<{ response: Record<string, any>; events: Record<string, any>[] }>();
	const socket = net.createConnection(owner.endpoint);
	const events: Record<string, any>[] = [];
	// Bound real OS socket failure; named-pipe I/O cannot be driven by a fake clock.
	const timer = setTimeout(() => done.reject(new Error(`${op} exceeded bound`)), bound);
	let buffer = "";
	socket.setEncoding("utf8");
	socket.on("connect", () =>
		socket.write(
			`${JSON.stringify({ version: 1, id: "r", token: owner.token, sessionId: owner.sessionId, op, ...payload })}\n`,
		),
	);
	socket.on("data", chunk => {
		buffer += chunk;
		for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
			const frame = JSON.parse(buffer.slice(0, newline));
			buffer = buffer.slice(newline + 1);
			if (frame.event) events.push(frame.event);
			else done.resolve({ response: frame, events });
		}
	});
	socket.on("error", done.reject);
	try {
		return await done.promise;
	} finally {
		clearTimeout(timer);
		socket.destroy();
	}
}

/** A connection that keeps its frames, for tests that need several requests on one socket. */
function connect(owner: TerminalOwner) {
	const socket = net.createConnection(owner.endpoint);
	cleanup.push(() => {
		socket.destroy();
	});
	const frames: Record<string, any>[] = [];
	const waiters: Array<{
		match: (frame: Record<string, any>) => boolean;
		done: (frame: Record<string, any>) => void;
	}> = [];
	let buffer = "";
	socket.setEncoding("utf8");
	socket.on("data", chunk => {
		buffer += chunk;
		for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
			const frame = JSON.parse(buffer.slice(0, newline));
			buffer = buffer.slice(newline + 1);
			frames.push(frame);
			for (const waiter of waiters.splice(0)) {
				if (waiter.match(frame)) waiter.done(frame);
				else waiters.push(waiter);
			}
		}
	});
	return {
		send(request: Record<string, unknown>) {
			socket.write(
				`${JSON.stringify({ version: 1, token: owner.token, sessionId: owner.sessionId, ...request })}\n`,
			);
		},
		sendBatch(requests: Record<string, unknown>[]) {
			const payload = requests
				.map(request => JSON.stringify({ version: 1, token: owner.token, sessionId: owner.sessionId, ...request }))
				.join("\n");
			socket.write(`${payload}\n`);
		},
		/** Resolves with the first frame, seen or future, that matches. Bounded against a dead socket. */
		next(match: (frame: Record<string, any>) => boolean): Promise<Record<string, any>> {
			const seen = frames.find(match);
			if (seen) return Promise.resolve(seen);
			const { promise, resolve, reject } = Promise.withResolvers<Record<string, any>>();
			const timer = setTimeout(() => reject(new Error("no matching frame")), 5_000);
			waiters.push({
				match,
				done: frame => {
					clearTimeout(timer);
					resolve(frame);
				},
			});
			return promise;
		},
		frames,
	};
}

async function serve(
	deliver: TerminalControlTarget["deliver"],
	sessionId: () => string = () => "busy",
	options: {
		idle?: () => boolean;
		reserveExit?: () => void;
		shutdown?: () => void;
		abort?: () => Promise<boolean>;
	} = {},
) {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "terminal-ack-"));
	cleanup.push(() => fs.rm(root, { recursive: true, force: true }));
	const close = await serveTerminalControl(
		{
			identity: () => ({ sessionId: sessionId(), cwd: root, sessionFile: path.join(root, "busy.jsonl") }),
			deliver,
			isIdle: options.idle ?? (() => true),
			shutdown: async () => options.shutdown?.(),
			reserveExit: options.reserveExit ?? (() => {}),
			abort: options.abort ?? (async () => false),
			history: () => [],
			subscribe: () => () => {},
		},
		root,
	);
	cleanup.push(close);
	return readOwner(root);
}

test("scheduler delivery requires an ID before either kind of acceptance", async () => {
	const delivered: Array<{ text: string; provenance: unknown }> = [];
	const owner = await serve(async (text, _mode, options) => {
		delivered.push({ text, provenance: options?.provenance });
		return "started";
	});
	for (const ack of [false, true]) {
		for (const messageId of [undefined, null, 5, "", " padded", "control\n", "x".repeat(129)]) {
			const { response } = await rpc(owner, "deliver", {
				text: "scheduler notice",
				mode: "auto",
				origin: "scheduler",
				messageId,
				ack,
			});
			expect(response).toMatchObject({ ok: false });
		}
	}
	const messageId = "phone-throughput-0e34ee84534449da9e7812d206895331";
	const answer = await rpc(owner, "deliver", {
		text: "[operator-answer question=q1 event=e1] scheduled text",
		mode: "auto",
		origin: "scheduler",
		messageId,
		ack: true,
	});
	expect(answer.response).toMatchObject({ ok: false });
	expect(delivered).toEqual([]);
	const { response } = await rpc(owner, "deliver", { text: "scheduler notice", mode: "auto" });
	expect(response).toMatchObject({ ok: true, result: "started" });
	expect(delivered).toEqual([{ text: "scheduler notice", provenance: undefined }]);
	const accepted = await rpc(owner, "deliver", {
		text: "scheduler notice",
		mode: "auto",
		origin: "scheduler",
		messageId,
	});
	expect(accepted.response).toMatchObject({ ok: true, result: "started" });
	expect(delivered.at(-1)).toEqual({
		text: "scheduler notice",
		provenance: { version: 1, origin: "scheduler", messageId, targetSessionId: owner.sessionId },
	});
});

test("idleExit refuses queued work and reserves delivery before flushing the accepted exit", async () => {
	const gate = Promise.withResolvers<void>();
	let exited = false;
	const delivered: string[] = [];
	const owner = await serve(
		async text => {
			await gate.promise;
			delivered.push(text);
			return "started";
		},
		() => "idle-exit",
		{ shutdown: () => (exited = true) },
	);
	const pending = await rpc(owner, "deliver", { text: "working", mode: "auto", ack: true, messageId: "work-1" });
	expect(pending.response.result).toMatchObject({ accepted: true, messageId: "work-1", state: "pending" });
	const ping = (await rpc(owner, "ping")).response.result;
	expect(ping.capabilities).toContain("deliver-ack");
	expect(ping.capabilities).toContain("idle-exit");
	expect(ping.version).toEqual(expect.any(String));
	expect(ping.argv).toEqual(process.argv);
	expect((await rpc(owner, "idleExit")).response.result).toMatchObject({ accepted: false, reason: "busy" });
	gate.resolve();
	let state = "pending";
	for (let attempt = 0; attempt < 50 && state !== "delivered"; attempt++)
		state = (await rpc(owner, "deliveryStatus", { messageId: "work-1" })).response.result.state;
	expect(state).toBe("delivered");

	const exit = await rpc(owner, "idleExit");
	expect(exit.response.result).toMatchObject({
		accepted: true,
		version: expect.any(String),
		argv: process.argv,
	});
	expect((await rpc(owner, "idleExit")).response.result).toMatchObject({ accepted: false, reason: "busy" });
	expect(exit.response.result.argv).toEqual(process.argv);
	expect(owner.capabilities).toContain("idle-exit");
	expect(exited).toBe(true);
	const prompt = await rpc(owner, "deliver", { text: "too late", mode: "auto", ack: true, messageId: "late-1" });
	expect(prompt.response).toMatchObject({ ok: false });
	expect(delivered).toEqual(["working"]);
});
test("idleExit refuses a busy session without aborting or blocking its next prompt", async () => {
	let exited = false;
	const delivered: string[] = [];
	const owner = await serve(
		async text => {
			delivered.push(text);
			return "answered";
		},
		() => "busy-session",
		{ idle: () => false, shutdown: () => (exited = true) },
	);
	expect((await rpc(owner, "idleExit")).response.result).toMatchObject({ accepted: false, reason: "busy" });
	expect((await rpc(owner, "deliver", { text: "still accepted", mode: "auto" })).response.result).toBe("answered");
	expect(delivered).toEqual(["still accepted"]);
	expect(exited).toBe(false);
});

test("a prompt racing idleExit is delivered or refused, never acknowledged and lost", async () => {
	let exited = false;
	const delivered: string[] = [];
	const owner = await serve(
		async text => {
			delivered.push(text);
			return "answered";
		},
		() => "race",
		{ shutdown: () => (exited = true) },
	);
	const [exit, prompt] = await Promise.all([
		rpc(owner, "idleExit"),
		rpc(owner, "deliver", { text: "during restart", mode: "auto" }),
	]);
	if (exit.response.result.accepted) {
		expect(prompt.response.ok).toBe(false);
		expect(exited).toBe(true);
		expect(delivered).toEqual([]);
	} else {
		expect(exit.response.result).toMatchObject({ accepted: false, reason: "busy" });
		expect(prompt.response).toMatchObject({ ok: true, result: "answered" });
		expect(delivered).toEqual(["during restart"]);
		expect(exited).toBe(false);
	}
});

test("an acked delivery is answered within 1 s while the terminal is stuck, then runs once, in order", async () => {
	const gate = Promise.withResolvers<void>();
	const delivered: string[] = [];
	const owner = await serve(async text => {
		await gate.promise;
		delivered.push(text);
		return "queued";
	});

	const started = performance.now();
	const first = await rpc(owner, "deliver", { text: "one", mode: "auto", ack: true, messageId: "m-1" });
	expect(performance.now() - started).toBeLessThan(1_000);
	expect(first.response).toMatchObject({ ok: true, result: { accepted: true, messageId: "m-1", state: "pending" } });
	expect(delivered).toEqual([]);

	// The pipe answers other requests while the delivery is stuck.
	expect((await rpc(owner, "deliveryStatus", { messageId: "m-1" })).response.result).toEqual({ state: "pending" });
	expect((await rpc(owner, "ping")).response.result.capabilities).toContain("deliver-ack");

	// A retry with the same id is answered at once and never enqueues the message again.
	const retry = await rpc(owner, "deliver", { text: "one", mode: "auto", ack: true, messageId: "m-1" });
	expect(retry.response.result).toMatchObject({ accepted: true, messageId: "m-1", state: "pending" });
	await rpc(owner, "deliver", { text: "two", mode: "auto", ack: true, messageId: "m-2" });

	gate.resolve();
	// The chain settles on microtasks once the gate opens; a few round trips are enough.
	let state = "pending";
	for (let attempt = 0; attempt < 50 && state !== "delivered"; attempt++) {
		state = (await rpc(owner, "deliveryStatus", { messageId: "m-2" })).response.result.state;
	}
	expect(state).toBe("delivered");
	expect(delivered).toEqual(["one", "two"]);
	expect((await rpc(owner, "deliveryStatus", { messageId: "m-1" })).response.result).toEqual({
		state: "delivered",
		outcome: "queued",
	});
	expect((await rpc(owner, "deliveryStatus", { messageId: "never-sent" })).response.result).toEqual({
		state: "unknown",
	});
});

test("the requesting socket hears the final outcome of an acked delivery, including a failure", async () => {
	const owner = await serve(async () => {
		throw new Error("Terminal is shutting down");
	});
	const done = Promise.withResolvers<Record<string, any>>();
	const socket = net.createConnection(owner.endpoint);
	cleanup.push(() => {
		socket.destroy();
	});
	// Bound real OS socket failure; named-pipe I/O cannot be driven by a fake clock.
	const timer = setTimeout(() => done.reject(new Error("no delivery event")), 5_000);
	let buffer = "";
	socket.setEncoding("utf8");
	socket.on("connect", () =>
		socket.write(
			`${JSON.stringify({ version: 1, id: "r", token: owner.token, sessionId: owner.sessionId, op: "deliver", text: "x", mode: "auto", ack: true, messageId: "m-f" })}\n`,
		),
	);
	socket.on("data", chunk => {
		buffer += chunk;
		for (const line of buffer.split("\n")) {
			if (!line) continue;
			const frame = JSON.parse(line);
			if (frame.event?.kind === "delivery") done.resolve(frame.event);
		}
	});
	const event = await done.promise.finally(() => clearTimeout(timer));
	expect(event).toMatchObject({ messageId: "m-f", state: "failed" });
	expect(event.error).toContain("shutting down");
});

test("a request without ack keeps the original reply, and a bad message id is refused", async () => {
	const owner = await serve(async () => "started");
	expect((await rpc(owner, "deliver", { text: "legacy", mode: "auto" })).response).toMatchObject({
		ok: true,
		result: "started",
	});
	expect((await rpc(owner, "deliver", { text: "x", mode: "auto", ack: true })).response.ok).toBe(false);
	expect((await rpc(owner, "deliver", { text: "x", mode: "auto", ack: true, messageId: "" })).response.ok).toBe(false);
});

test("replays accepted unconsumed Telegram steering in order after reopening its journal", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "terminal-steer-recovery-"));
	cleanup.push(() => fs.rm(root, { recursive: true, force: true }));
	spyOn(utils, "getConfigRootDir").mockReturnValue(root);
	let manager = SessionManager.create(root, root);
	cleanup.push(() => manager.close());
	const steered: Array<{ text: string; provenance: TerminalDeliveryOptions["provenance"] }> = [];
	let refuseSteer = true;
	const mode = {
		get sessionManager() {
			return manager;
		},
		session: {
			isStreaming: true,
			steer: async (text: string, _images: unknown, _attachments: unknown, options?: TerminalDeliveryOptions) => {
				if (refuseSteer && text.startsWith("steer 2\n")) throw new Error("Queue unavailable");
				steered.push({ text, provenance: options?.provenance });
			},
		},
		isShuttingDown: false,
		isInitialized: true,
	};
	const start = async () => {
		const close = await startTerminalControl(mode as never);
		cleanup.push(close);
		return { close, owner: await readOwner(root) };
	};
	const deliveries = ["a", "b", "c", "d"].map((letter, i) => {
		const messageId = `telegram-${letter.repeat(64)}`;
		return { messageId, text: `steer ${i + 1}\n[telegram-delivery id=${messageId}]` };
	});
	const first = await start();
	for (const delivery of deliveries) {
		const result = (await rpc(first.owner, "deliver", { ...delivery, mode: "steer" })).response;
		expect(result).toMatchObject({ ok: true, result: delivery === deliveries[1] ? "queued" : "steered" });
	}
	expect(steered.map(entry => entry.text)).toEqual([deliveries[0].text, deliveries[2].text, deliveries[3].text]);
	manager.appendMessage({ role: "user", content: deliveries[0].text, timestamp: Date.now() });
	withdrawTerminalSteering(manager, [deliveries[3]]);
	await manager.ensureOnDisk();
	const file = manager.getSessionFile()!;
	await manager.close();
	first.close();
	steered.length = 0;
	refuseSteer = false;
	manager = await SessionManager.open(file, undefined, undefined, { suppressBreadcrumb: true });
	const reopened = await start();
	expect(steered).toEqual(
		deliveries.slice(1, 3).map(({ text, messageId }) => ({
			text,
			provenance: { version: 1, origin: "terminal", messageId, targetSessionId: first.owner.sessionId },
		})),
	);
	const retry = await rpc(reopened.owner, "deliver", { ...deliveries[1], mode: "steer" });
	expect(retry.response).toMatchObject({ ok: true, result: "duplicate" });
	const withdrawnRetry = await rpc(reopened.owner, "deliver", { ...deliveries[3], mode: "steer" });
	expect(withdrawnRetry.response).toMatchObject({ ok: true, result: "duplicate" });
	expect(steered).toHaveLength(2);
});

test("history converts only new entries on a leaf change, and the frame stays bounded", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "terminal-history-"));
	cleanup.push(() => fs.rm(root, { recursive: true, force: true }));
	const BASE = 20_000;
	const journal: Array<{ id: string; type: string; message: { role: string; content: unknown[] } }> = [];
	let issued = 0;
	const add = (n: number) => {
		for (let i = 0; i < n; i++) {
			const id = `e${issued++}`;
			journal.push({ id, type: "message", message: { role: "assistant", content: [{ type: "text", text: id }] } });
		}
	};
	add(BASE);
	let conversions = 0;
	const mockMode = {
		sessionManager: {
			getSessionId: () => "big",
			getLeafId: () => journal.at(-1)?.id ?? null,
			getCwd: () => root,
			getSessionFile: () => path.join(root, "big.jsonl"),
			getEntries: () => journal.slice(),
		},
		session: {
			isStreaming: false,
			displayAssistantContent: (content: unknown[]) => {
				conversions++;
				return content;
			},
		},
		isShuttingDown: false,
		isInitialized: true,
	};
	spyOn(utils, "getConfigRootDir").mockReturnValue(root);
	cleanup.push(await startTerminalControl(mockMode as never));
	const owner = await readOwner(root);

	const first = await rpc(owner, "subscribe");
	expect(conversions).toBe(BASE);
	const historyFrames = first.events.filter(event => event.kind === "history");
	const firstEntries = historyFrames.flatMap(event => event.entries);
	expect(firstEntries).toHaveLength(1_000);
	expect(firstEntries.at(-1).entryId).toBe(`e${BASE - 1}`);
	for (const frame of historyFrames) {
		expect(frame.entries.length).toBeLessThanOrEqual(100);
		expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThan(1024 * 1024);
	}

	for (let step = 0; step < 50; step++) {
		add(1);
		const next = await rpc(owner, "subscribe");
		expect(
			next.events
				.filter(event => event.kind === "history")
				.flatMap(event => event.entries)
				.at(-1).entryId,
		).toBe(`e${BASE + step}`);
	}
	// Old code converted every assistant entry on each of the 51 leaf changes: 1,020,000 calls.
	expect(conversions).toBe(BASE + 50);

	// A journal rewritten under the cursor is converted again in full, once.
	journal.splice(0, 10);
	add(1);
	const rebuilt = await rpc(owner, "subscribe");
	expect(
		rebuilt.events
			.filter(event => event.kind === "history")
			.flatMap(event => event.entries)
			.at(-1).entryId,
	).toBe(`e${BASE + 50}`);
	expect(conversions).toBe(BASE + 50 + journal.length);
});

test("history reads a cold assistant payload transiently and preserves its text", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "terminal-cold-history-"));
	cleanup.push(async () => fs.rm(root, { recursive: true, force: true }));
	const userLine = JSON.stringify({
		type: "message",
		id: "cold-user",
		parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		message: { role: "user", content: [{ type: "text", text: "u".repeat(16_384) }] },
	});
	const toolResultLine = JSON.stringify({
		type: "message",
		id: "cold-tool-result",
		parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		message: {
			role: "toolResult",
			toolCallId: "tool-1",
			toolName: "inspect",
			details: { output: "z".repeat(16_384) },
		},
	});
	const yieldLine = JSON.stringify({
		type: "message",
		id: "cold-yield-result",
		parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		message: {
			role: "toolResult",
			toolCallId: "yield-1",
			toolName: "yield",
			isError: false,
			details: { output: "q".repeat(16_384) },
		},
	});
	const line = JSON.stringify({
		type: "message",
		id: "cold-assistant",
		parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		message: {
			role: "assistant",
			content: [
				{ type: "text", text: "Visible historical answer" },
				{ type: "toolCall", id: "tool-1", name: "inspect", arguments: { detail: "x".repeat(16_384) } },
				{ type: "thinking", thinking: "y".repeat(16_384) },
			],
		},
	});
	const postYieldLine = JSON.stringify({
		type: "message",
		id: "cold-after-yield",
		parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		message: { role: "assistant", content: [{ type: "text", text: "After successful yield" }] },
	});
	const userOffset = 0;
	const toolResultOffset = Buffer.byteLength(userLine) + 1;
	const assistantOffset = toolResultOffset + Buffer.byteLength(toolResultLine) + 1;
	const yieldOffset = assistantOffset + Buffer.byteLength(line) + 1;
	const postYieldOffset = yieldOffset + Buffer.byteLength(yieldLine) + 1;
	const lines = new Map([
		[userOffset, userLine],
		[toolResultOffset, toolResultLine],
		[assistantOffset, line],
		[yieldOffset, yieldLine],
		[postYieldOffset, postYieldLine],
	]);
	const reads = new Map<number, number>();
	const payloads = new ColdEntryPayloads();
	const reader = {
		identity: "terminal-history-test",
		read: (offset: number, length: number) => {
			reads.set(offset, (reads.get(offset) ?? 0) + 1);
			return lines.get(offset)?.slice(0, length) ?? "";
		},
		scanLines: (from: number, _headBytes: number, visit: (head: string, offset: number, length: number) => void) => {
			for (const [offset, value] of lines) if (offset >= from) visit(value, offset, Buffer.byteLength(value));
			return postYieldOffset + Buffer.byteLength(postYieldLine);
		},
		close: () => {},
	};
	expect(
		payloads.pin(
			reader.identity,
			() => reader,
			text => JSON.parse(text) as SessionEntry,
		),
	).toBe(true);
	const userEntry = JSON.parse(userLine) as SessionMessageEntry;
	const toolResultEntry = JSON.parse(toolResultLine) as SessionMessageEntry;
	const entry = JSON.parse(line) as SessionMessageEntry;
	const yieldEntry = JSON.parse(yieldLine) as SessionMessageEntry;
	const postYieldEntry = JSON.parse(postYieldLine) as SessionMessageEntry;
	expect(payloads.cool(userEntry, userOffset, Buffer.byteLength(userLine))).toBe(true);
	expect(payloads.cool(toolResultEntry, toolResultOffset, Buffer.byteLength(toolResultLine))).toBe(true);
	expect(payloads.cool(entry, assistantOffset, Buffer.byteLength(line))).toBe(true);
	expect(payloads.cool(yieldEntry, yieldOffset, Buffer.byteLength(yieldLine))).toBe(true);
	expect(payloads.cool(postYieldEntry, postYieldOffset, Buffer.byteLength(postYieldLine))).toBe(true);
	const coldUserMessage = userEntry.message as unknown as object;
	const coldToolResultMessage = toolResultEntry.message as unknown as object;
	const coldMessage = entry.message as unknown as object;
	const coldYieldMessage = yieldEntry.message as unknown as object;
	const coldPostYieldMessage = postYieldEntry.message as unknown as object;
	expect(coldFieldsOf(coldUserMessage)).toEqual(["content"]);
	expect(coldFieldsOf(coldToolResultMessage)).toEqual(["details"]);
	expect(coldFieldsOf(coldMessage)).toEqual(["content"]);
	expect(coldFieldsOf(coldYieldMessage)).toEqual(["details"]);
	expect(coldFieldsOf(coldPostYieldMessage)).toEqual(["content"]);
	const warmEntry = {
		type: "message",
		id: "warm-assistant",
		parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		message: { role: "assistant", content: [{ type: "text", text: "Warm historical answer" }] },
	} as unknown as SessionMessageEntry;

	const journal = [warmEntry, userEntry, toolResultEntry, entry, yieldEntry, postYieldEntry];
	const mockMode = {
		sessionManager: {
			getSessionId: () => "cold",
			getLeafId: () => entry.id,
			getCwd: () => root,
			getSessionFile: () => path.join(root, "cold.jsonl"),
			getEntries: () => journal,
		},
		session: {
			isStreaming: false,
			displayAssistantContent: (content: unknown[]) => content,
		},
		isShuttingDown: false,
		isInitialized: true,
	};
	spyOn(utils, "getConfigRootDir").mockReturnValue(root);
	cleanup.push(await startTerminalControl(mockMode as never));
	const owner = await readOwner(root);
	const response = await rpc(owner, "subscribe");
	expect(
		response.events
			.filter(event => event.kind === "history")
			.flatMap(event => event.entries)
			.map(({ entryId, text, turn }) => ({ entryId, text, turn })),
	).toEqual([
		{
			entryId: warmEntry.id,
			text: "Warm historical answer",
			turn: { hasOperatorMessage: false, hasSubstantiveToolCall: false, toolNames: [], isMain: true },
		},
		{
			entryId: entry.id,
			text: "Visible historical answer",
			turn: { hasOperatorMessage: true, hasSubstantiveToolCall: true, toolNames: ["inspect"], isMain: true },
		},
		{
			entryId: "cold-after-yield",
			text: "After successful yield",
			turn: { hasOperatorMessage: false, hasSubstantiveToolCall: false, toolNames: [], isMain: true },
		},
	]);
	expect(coldFieldsOf(coldUserMessage)).toEqual(["content"]);
	expect(coldFieldsOf(coldToolResultMessage)).toEqual(["details"]);
	expect(coldFieldsOf(coldMessage)).toEqual(["content"]);
	expect(coldFieldsOf(coldYieldMessage)).toEqual(["details"]);
	expect(coldFieldsOf(coldPostYieldMessage)).toEqual(["content"]);
	expect(coldFieldsOf(warmEntry.message as unknown as object)).toBeUndefined();
	expect(reads.get(userOffset) ?? 0).toBe(0);
	expect(reads.get(toolResultOffset) ?? 0).toBe(0);
	expect(reads.get(assistantOffset) ?? 0).toBe(1);
	expect(reads.get(yieldOffset) ?? 0).toBe(1);
	expect(reads.get(postYieldOffset) ?? 0).toBe(1);
});

const settle = async () => {
	for (let i = 0; i < 50; i++) await Promise.resolve();
};

test("an acked message is never delivered to a session that replaced the one it was accepted for", async () => {
	const gate = Promise.withResolvers<void>();
	let current = "busy";
	const delivered: string[] = [];
	const owner = await serve(
		async text => {
			if (text === "one") await gate.promise;
			delivered.push(text);
			return "started";
		},
		() => current,
	);
	const client = connect(owner);
	client.send({ id: "a", op: "deliver", text: "one", mode: "auto", ack: true, messageId: "m-1" });
	client.send({ id: "b", op: "deliver", text: "two", mode: "auto", ack: true, messageId: "m-2" });
	await client.next(frame => frame.id === "b");
	// /new: the terminal now holds another session. "one" is already running; "two" must not follow it.
	current = "other";
	gate.resolve();
	await settle();
	expect(delivered).toEqual(["one"]);
});

test("a not-ready terminal is retried on the chain, so the second message still arrives", async () => {
	let attempts = 0;
	const owner = await serve(async () => {
		attempts++;
		if (attempts < 3) throw new TerminalNotReadyError("Terminal is not ready for input; delivery not accepted");
		return "started";
	});
	const client = connect(owner);
	client.send({ id: "a", op: "deliver", text: "x", mode: "auto", ack: true, messageId: "m-r" });
	expect(await client.next(frame => frame.event?.kind === "delivery")).toMatchObject({
		event: { messageId: "m-r", state: "delivered", outcome: "started" },
	});
	expect(attempts).toBe(3);
});

test("a plain deliver shares the ordered chain, and an acked one never waits behind it", async () => {
	const gate = Promise.withResolvers<void>();
	const delivered: string[] = [];
	const owner = await serve(async text => {
		if (text === "one") await gate.promise;
		delivered.push(text);
		return "started";
	});
	const client = connect(owner);
	client.send({ id: "a", op: "deliver", text: "one", mode: "auto", ack: true, messageId: "m-1" });
	await client.next(frame => frame.id === "a");
	client.send({ id: "plain", op: "deliver", text: "legacy", mode: "auto" });
	// The plain deliver is stuck behind "one". An acked deliver on the same socket is still answered at once.
	client.send({ id: "b", op: "deliver", text: "two", mode: "auto", ack: true, messageId: "m-2" });
	expect(await client.next(frame => frame.id === "b")).toMatchObject({ ok: true, result: { state: "pending" } });
	expect(client.frames.some(frame => frame.id === "plain")).toBe(false);
	gate.resolve();
	expect(await client.next(frame => frame.id === "plain")).toMatchObject({ ok: true, result: "started" });
	await client.next(frame => frame.event?.messageId === "m-2" && frame.event?.state === "delivered");
	// Both later messages ran on the same chain, after "one" and one at a time.
	expect(delivered[0]).toBe("one");
	expect([...delivered].sort()).toEqual(["legacy", "one", "two"]);
});

test("the terminal refuses a delivery with busy when too many are pending", async () => {
	const gate = Promise.withResolvers<void>();
	const owner = await serve(async () => {
		await gate.promise;
		return "queued";
	});
	const client = connect(owner);
	for (let i = 0; i < 64; i++) {
		client.send({ id: `a${i}`, op: "deliver", text: "x", mode: "auto", ack: true, messageId: `m-${i}` });
	}
	await client.next(frame => frame.id === "a63");
	expect(client.frames.every(frame => frame.ok === true)).toBe(true);
	client.send({ id: "over", op: "deliver", text: "x", mode: "auto", ack: true, messageId: "m-over" });
	const refused = await client.next(frame => frame.id === "over");
	expect(refused.ok).toBe(false);
	expect(refused.error).toContain("busy");
	// The refused id is not remembered as pending.
	client.send({ id: "st", op: "deliveryStatus", messageId: "m-over" });
	expect((await client.next(frame => frame.id === "st")).result).toEqual({ state: "unknown" });
	gate.resolve();
	await client.next(frame => frame.event?.messageId === "m-63" && frame.event?.state === "delivered");
});

test("capacity replies over a socket whose plain delivery is still running", async () => {
	const gate = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	const owner = await serve(async () => {
		started.resolve();
		await gate.promise;
		return "started";
	});
	try {
		expect((await rpc(owner, "deliveryCapacity")).response).toMatchObject({
			ok: true,
			result: { limit: 64, available: 64 },
		});
		expect(owner.capabilities).toContain("delivery-readback");
		const client = connect(owner);
		client.send({ id: "slow", op: "deliver", text: "slow", mode: "auto" });
		await started.promise;
		client.send({ id: "capacity", op: "deliveryCapacity" });
		expect(await client.next(frame => frame.id === "capacity")).toMatchObject({
			ok: true,
			result: { limit: 64, available: 63 },
		});
		expect(client.frames.some(frame => frame.id === "slow")).toBe(false);
		gate.resolve();
		await client.next(frame => frame.id === "slow");
		expect((await rpc(owner, "deliveryCapacity")).response.result).toEqual({ limit: 64, available: 64 });
	} finally {
		gate.resolve();
	}
}, 10_000);

test("a saturated route recovers in order on reconnect and reads back each durable input once", async () => {
	const gate = Promise.withResolvers<void>();
	const queued: string[] = [];
	const owner = await serve(async text => {
		await gate.promise;
		if (text.startsWith("input ")) queued.push(text);
		return "queued";
	});
	const other = await serve(
		async () => "started",
		() => "other",
	);
	const inputs = Array.from({ length: 68 }, (_, index) => {
		const messageId = `telegram-${index.toString(16).padStart(64, "0")}`;
		return { messageId, text: `input ${index} reçu\n[telegram-delivery id=${messageId}]`, mode: "auto", ack: true };
	});
	const deliver = async (input: (typeof inputs)[number]) => (await rpc(owner, "deliver", input)).response;
	const status = async (messageId: string) => (await rpc(owner, "deliveryStatus", { messageId })).response.result;
	const settleRoute = async (input: (typeof inputs)[number]) => {
		for (let attempt = 0; attempt < 50; attempt++) {
			if ((await status(input.messageId)).state === "delivered") return;
		}
		throw new Error("Delivery did not settle");
	};
	const entry = (text: string) => JSON.stringify({ type: "message", message: { role: "user", content: text } });
	try {
		// Each RPC closes its connection. The original IDs must survive without those sockets.
		for (const input of inputs.slice(0, 64)) {
			expect(await deliver(input)).toMatchObject({ ok: true, result: { state: "pending" } });
		}
		expect((await rpc(owner, "deliveryCapacity")).response.result).toEqual({ limit: 64, available: 0 });
		expect(await status(inputs[0].messageId)).toEqual({ state: "pending" });
		for (const input of inputs.slice(64)) {
			expect(await deliver(input)).toMatchObject({ ok: false, error: expect.stringContaining("busy") });
		}
		expect((await rpc(other, "deliver", { text: "unaffected", mode: "auto" })).response.result).toBe("started");
		expect(await deliver(inputs[0])).toMatchObject({ ok: true, result: { state: "pending" } });
		gate.resolve();
		await settleRoute(inputs[63]);
		expect(await status(inputs[0].messageId)).toEqual({ state: "delivered", outcome: "queued" });
		for (const input of inputs.slice(64)) expect((await deliver(input)).ok).toBe(true);
		await settleRoute(inputs[67]);
		expect((await rpc(owner, "deliveryCapacity")).response.result).toEqual({ limit: 64, available: 64 });

		// Unconsumed durable IDs must survive eviction from the terminal's 256 recent RPCs.
		const churn = connect(owner);
		for (let index = 0; index < 256; index++) {
			const id = `churn-${index}`;
			churn.send({ id, op: "deliver", text: "untracked fixture input", mode: "auto", messageId: id });
			expect(await churn.next(frame => frame.id === id)).toMatchObject({ ok: true, result: "queued" });
		}
		expect(await status(inputs[0].messageId)).toEqual({ state: "delivered", outcome: "queued" });
		expect(await deliver(inputs[0])).toMatchObject({ ok: true, result: { state: "delivered", outcome: "queued" } });
		expect(queued).toEqual(inputs.map(input => input.text));

		// The trailing record does not count until its newline is on disk.
		await fs.writeFile(owner.sessionFile, queued.map(entry).join("\n"));
		expect(await status(inputs[67].messageId)).toEqual({ state: "delivered", outcome: "queued" });
		await fs.appendFile(owner.sessionFile, "\n");
		for (const input of inputs) {
			expect(await status(input.messageId)).toMatchObject({ state: "delivered", consumed: true });
			expect(await deliver(input)).toMatchObject({ ok: true, result: { state: "delivered", consumed: true } });
		}
		expect(queued).toEqual(inputs.map(input => input.text));
		const journal = (await fs.readFile(owner.sessionFile, "utf8")).trimEnd().split("\n");
		expect(journal.map(line => JSON.parse(line).message.content)).toEqual(inputs.map(input => input.text));
	} finally {
		gate.resolve();
	}
}, 20_000);

test("the ack is written before a delivery that blocks the event loop starts", async () => {
	const owner = await serve(async () => {
		const until = performance.now() + 200;
		while (performance.now() < until) {
			// Synchronous block, like the session-file rewrite on a large session.
		}
		return "started";
	});
	const client = connect(owner);
	client.send({ id: "a", op: "deliver", text: "x", mode: "auto", ack: true, messageId: "m-s" });
	const ack = await client.next(frame => frame.id === "a");
	expect(ack.result).toMatchObject({ accepted: true, state: "pending" });
	// The ack frame precedes the delivery outcome on the wire.
	await client.next(frame => frame.event?.messageId === "m-s" && frame.event?.state === "delivered");
	expect(client.frames.findIndex(frame => frame.id === "a")).toBeLessThan(
		client.frames.findIndex(frame => frame.event?.kind === "delivery"),
	);
});

test("arms the steering stall timer only while accepted steering is pending", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "terminal-steer-timer-"));
	cleanup.push(() => fs.rm(root, { recursive: true, force: true }));
	const configDirSpy = spyOn(utils, "getConfigRootDir").mockReturnValue(root);
	vi.useFakeTimers({ now: new Date("2026-07-22T10:00:00Z") });
	let manager = SessionManager.create(root, root);
	let closeFirst: (() => void) | undefined;
	let closeReopened: (() => void) | undefined;
	const notices: Array<{ level: string; message: string }> = [];
	const mode = {
		get sessionManager() {
			return manager;
		},
		session: {
			isStreaming: true,
			isCompacting: false,
			isRetrying: false,
			hasPostPromptWork: false,
			heartbeatPhase: "waiting",
			steer: async () => {},
			followUp: async () => {},
			emitNotice: (level: string, message: string) => {
				notices.push({ level, message });
			},
		},
		isShuttingDown: false,
		isInitialized: true,
	};
	try {
		closeFirst = await startTerminalControl(mode as never);
		expect(vi.getTimerCount()).toBe(0);

		const owner = await readOwner(root);
		const firstId = `telegram-${"1".repeat(64)}`;
		const firstText = `first steer\n[telegram-delivery id=${firstId}]`;
		const firstReply = (await rpc(owner, "deliver", { messageId: firstId, text: firstText, mode: "steer" })).response;
		expect(firstReply).toMatchObject({ ok: true, result: "steered" });

		vi.advanceTimersByTime(60_000);
		expect(notices).toEqual([{ level: "warning", message: `Steering ${firstId} has not reached a turn: waiting.` }]);

		manager.appendMessage({ role: "user", content: firstText, timestamp: Date.now() });
		vi.advanceTimersByTime(60_000);
		for (let pumps = 0; vi.getTimerCount() > 0 && pumps < 200; pumps++) {
			await fs.stat(root);
		}
		expect(vi.getTimerCount()).toBe(0);

		const secondId = `telegram-${"2".repeat(64)}`;
		const secondText = `second steer\n[telegram-delivery id=${secondId}]`;
		const secondReply = (await rpc(owner, "deliver", { messageId: secondId, text: secondText, mode: "steer" }))
			.response;
		expect(secondReply).toMatchObject({ ok: true, result: "steered" });
		await manager.ensureOnDisk();
		const file = manager.getSessionFile()!;
		closeFirst();
		closeFirst = undefined;
		await manager.close();

		notices.length = 0;
		manager = await SessionManager.open(file, undefined, undefined, { suppressBreadcrumb: true });
		closeReopened = await startTerminalControl(mode as never);
		expect(vi.getTimerCount()).toBe(1);

		vi.advanceTimersByTime(60_000);
		expect(notices).toEqual([{ level: "warning", message: `Steering ${secondId} has not reached a turn: waiting.` }]);

		manager.appendMessage({ role: "user", content: secondText, timestamp: Date.now() });
		vi.advanceTimersByTime(60_000);
		expect(vi.getTimerCount()).toBe(0);
	} finally {
		closeReopened?.();
		closeFirst?.();
		vi.useRealTimers();
		configDirSpy.mockRestore();
		await manager.close();
	}
});

test("keeps the steering stall timer armed when recovery fails or steering persistence throws", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "terminal-steer-recover-fail-"));
	cleanup.push(() => fs.rm(root, { recursive: true, force: true }));
	const configDirSpy = spyOn(utils, "getConfigRootDir").mockReturnValue(root);
	vi.useFakeTimers({ now: new Date("2026-07-22T10:00:00Z") });
	const openedManagers: SessionManager[] = [];
	const closeHandles: Array<() => void> = [];
	let manager!: SessionManager;
	const notices: Array<{ level: string; message: string }> = [];
	const steered: string[] = [];
	const mode = {
		get sessionManager() {
			return manager;
		},
		session: {
			isStreaming: true,
			isCompacting: false,
			isRetrying: false,
			hasPostPromptWork: false,
			heartbeatPhase: "waiting",
			steer: async (text: string) => {
				steered.push(text);
			},
			followUp: async () => {},
			emitNotice: (level: string, message: string) => {
				notices.push({ level, message });
			},
		},
		isShuttingDown: false,
		isInitialized: true,
	};
	const createPersistedPendingFile = async (messageId: string, text: string) => {
		await fs.rm(path.join(root, "run", "terminals"), { recursive: true, force: true });
		const seed = SessionManager.create(root, root);
		openedManagers.push(seed);
		manager = seed;
		const closeSeed = await startTerminalControl(mode as never);
		closeHandles.push(closeSeed);
		const owner = await readOwner(root);
		const reply = (await rpc(owner, "deliver", { messageId, text, mode: "steer" })).response;
		expect(reply).toMatchObject({ ok: true, result: "steered" });
		await seed.ensureOnDisk();
		const file = seed.getSessionFile()!;
		closeSeed();
		closeHandles.pop();
		await seed.close();
		await fs.rm(path.join(root, "run", "terminals"), { recursive: true, force: true });
		for (let pumps = 0; vi.getTimerCount() > 0 && pumps < 200; pumps++) {
			await fs.stat(root);
		}
		steered.length = 0;
		notices.length = 0;
		return file;
	};
	try {
		// 1. Stale journal during recover(): assertReplayJournalCurrent rejects, timer stays armed and alerts.
		const staleId = `telegram-${"a".repeat(64)}`;
		const staleText = `stale recover\n[telegram-delivery id=${staleId}]`;
		const staleFile = await createPersistedPendingFile(staleId, staleText);
		manager = await SessionManager.open(staleFile, undefined, undefined, { suppressBreadcrumb: true });
		openedManagers.push(manager);
		await fs.appendFile(
			staleFile,
			`${JSON.stringify({
				type: "custom",
				id: "foreign-stale",
				parentId: null,
				timestamp: new Date().toISOString(),
				customType: "foreign:marker",
				data: {},
			})}\n`,
		);
		const closeStale = await startTerminalControl(mode as never);
		closeHandles.push(closeStale);
		expect(steered).toEqual([]);
		expect(vi.getTimerCount()).toBe(1);
		vi.advanceTimersByTime(60_000);
		expect(notices).toEqual([{ level: "warning", message: `Steering ${staleId} has not reached a turn: waiting.` }]);
		closeStale();
		closeHandles.pop();
		expect(vi.getTimerCount()).toBe(0);

		// 2. Failing second refresh() during recover(): timer stays armed and alerts once reads recover.
		const rereadId = `telegram-${"b".repeat(64)}`;
		const rereadText = `reread fail\n[telegram-delivery id=${rereadId}]`;
		const rereadFile = await createPersistedPendingFile(rereadId, rereadText);
		manager = await SessionManager.open(rereadFile, undefined, undefined, { suppressBreadcrumb: true });
		openedManagers.push(manager);
		let assertCalls = 0;
		let failNextRead = false;
		const realAssert = manager.assertReplayJournalCurrent.bind(manager);
		const realGetEntries = manager.getEntries.bind(manager);
		spyOn(manager, "assertReplayJournalCurrent").mockImplementation(async () => {
			await realAssert();
			assertCalls++;
			// Call 1 belongs to OperatorAnswerInbox.recover(); call 2 belongs to steering.recover().
			if (assertCalls === 2) failNextRead = true;
		});
		spyOn(manager, "getEntries").mockImplementation(() => {
			if (failNextRead) {
				failNextRead = false;
				throw new Error("transient journal read failure");
			}
			return realGetEntries();
		});
		const closeReread = await startTerminalControl(mode as never);
		closeHandles.push(closeReread);
		expect(steered).toEqual([]);
		expect(vi.getTimerCount()).toBe(1);
		vi.advanceTimersByTime(60_000);
		expect(notices).toEqual([{ level: "warning", message: `Steering ${rereadId} has not reached a turn: waiting.` }]);
		closeReread();
		closeHandles.pop();
		expect(vi.getTimerCount()).toBe(0);

		// 3. Draining during recover()'s journal verification disarms immediately without waiting 60s.
		const drainedId = `telegram-${"c".repeat(64)}`;
		const drainedText = `drained during recover\n[telegram-delivery id=${drainedId}]`;
		const drainedFile = await createPersistedPendingFile(drainedId, drainedText);
		manager = await SessionManager.open(drainedFile, undefined, undefined, { suppressBreadcrumb: true });
		openedManagers.push(manager);
		let drainAssertCalls = 0;
		const drainRealAssert = manager.assertReplayJournalCurrent.bind(manager);
		spyOn(manager, "assertReplayJournalCurrent").mockImplementation(async () => {
			await drainRealAssert();
			drainAssertCalls++;
			if (drainAssertCalls === 2) {
				manager.appendMessage({ role: "user", content: drainedText, timestamp: Date.now() });
			}
		});
		const closeDrained = await startTerminalControl(mode as never);
		closeHandles.push(closeDrained);
		expect(steered).toEqual([]);
		expect(vi.getTimerCount()).toBe(0);
		closeDrained();
		closeHandles.pop();
		await fs.rm(path.join(root, "run", "terminals"), { recursive: true, force: true });

		// 4. Failed persist in record(): timer is armed before ensureOnDisk/sync and alerts on stall.
		notices.length = 0;
		manager = SessionManager.create(root, root);
		openedManagers.push(manager);
		const closePersist = await startTerminalControl(mode as never);
		closeHandles.push(closePersist);
		expect(vi.getTimerCount()).toBe(0);
		spyOn(manager, "sync").mockRejectedValueOnce(new Error("disk full"));
		const persistOwner = await readOwner(root);
		const persistFailId = `telegram-${"d".repeat(64)}`;
		const persistFailText = `persist fail\n[telegram-delivery id=${persistFailId}]`;
		const persistReply = (
			await rpc(persistOwner, "deliver", { messageId: persistFailId, text: persistFailText, mode: "steer" })
		).response;
		expect(persistReply).toMatchObject({ ok: false, error: "Error: Terminal could not persist steering" });
		for (let pumps = 0; vi.getTimerCount() > 1 && pumps < 200; pumps++) {
			await fs.stat(root);
		}
		expect(vi.getTimerCount()).toBe(1);
		vi.advanceTimersByTime(60_000);
		expect(notices).toEqual([
			{ level: "warning", message: `Steering ${persistFailId} has not reached a turn: waiting.` },
		]);
		manager.appendMessage({ role: "user", content: persistFailText, timestamp: Date.now() });
		vi.advanceTimersByTime(60_000);
		expect(vi.getTimerCount()).toBe(0);
		closePersist();
		closeHandles.pop();
	} finally {
		for (const close of closeHandles.splice(0).reverse()) close();
		vi.useRealTimers();
		configDirSpy.mockRestore();
		for (const opened of openedManagers) await opened.close();
	}
});

test("keeps the steering stall timer armed across an A -> B -> A session switch and alerts once A returns", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "terminal-steer-switch-"));
	cleanup.push(() => fs.rm(root, { recursive: true, force: true }));
	const configDirSpy = spyOn(utils, "getConfigRootDir").mockReturnValue(root);
	vi.useFakeTimers({ now: new Date("2026-07-22T10:00:00Z") });
	const managerA = SessionManager.create(root, root);
	const managerB = SessionManager.create(root, root);
	let activeManager = managerA;
	let closeControl: (() => void) | undefined;
	const notices: Array<{ level: string; message: string }> = [];
	const mode = {
		get sessionManager() {
			return activeManager;
		},
		session: {
			isStreaming: true,
			isCompacting: false,
			isRetrying: false,
			hasPostPromptWork: false,
			heartbeatPhase: "waiting",
			steer: async () => {},
			followUp: async () => {},
			emitNotice: (level: string, message: string) => {
				notices.push({ level, message });
			},
		},
		isShuttingDown: false,
		isInitialized: true,
	};
	try {
		closeControl = await startTerminalControl(mode as never);
		expect(vi.getTimerCount()).toBe(0);

		const owner = await readOwner(root);
		const idA = `telegram-${"e".repeat(64)}`;
		const textA = `session A steer\n[telegram-delivery id=${idA}]`;
		const reply = (await rpc(owner, "deliver", { messageId: idA, text: textA, mode: "steer" })).response;
		expect(reply).toMatchObject({ ok: true, result: "steered" });
		for (let pumps = 0; vi.getTimerCount() > 1 && pumps < 200; pumps++) {
			await fs.stat(root);
		}
		expect(vi.getTimerCount()).toBe(1);

		// Switch away to session B: ticks must neither alert on B nor disarm A's stall timer.
		activeManager = managerB;
		vi.advanceTimersByTime(60_000);
		expect(notices).toEqual([]);
		expect(vi.getTimerCount()).toBe(1);
		vi.advanceTimersByTime(60_000);
		expect(notices).toEqual([]);
		expect(vi.getTimerCount()).toBe(1);

		// Return to session A: the still-armed timer raises A's stall alert on the next tick.
		activeManager = managerA;
		vi.advanceTimersByTime(60_000);
		expect(notices).toEqual([{ level: "warning", message: `Steering ${idA} has not reached a turn: waiting.` }]);

		managerA.appendMessage({ role: "user", content: textA, timestamp: Date.now() });
		vi.advanceTimersByTime(60_000);
		expect(vi.getTimerCount()).toBe(0);
	} finally {
		closeControl?.();
		vi.useRealTimers();
		configDirSpy.mockRestore();
		await managerB.close();
		await managerA.close();
	}
});

test("abort bypasses a blocked non-ack delivery on the same socket", async () => {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let aborted = false;
	const owner = await serve(
		async () => {
			entered.resolve();
			await release.promise;
			return "queued";
		},
		() => "stalled",
		{
			abort: async () => {
				aborted = true;
				return true;
			},
		},
	);
	const client = connect(owner);
	try {
		client.send({ id: "slow-deliver", op: "deliver", text: "queued input", mode: "steer" });
		await entered.promise;
		client.send({ id: "stop", op: "abort" });
		const abortReply = await client.next(frame => frame.id === "stop");
		expect(abortReply).toMatchObject({ ok: true, result: true });
		expect(aborted).toBe(true);
		release.resolve();
		const deliverReply = await client.next(frame => frame.id === "slow-deliver");
		expect(deliverReply).toMatchObject({ ok: true, result: "queued" });
	} finally {
		release.resolve();
	}
});

test("abort stays ordered behind an unstarted non-ack delivery in the same batch while idle", async () => {
	const order: string[] = [];
	let running = false;
	const owner = await serve(
		async () => {
			order.push("deliver");
			running = true;
			return "started";
		},
		() => "idle-batch",
		{
			idle: () => !running,
			abort: async () => {
				order.push("abort");
				const wasRunning = running;
				running = false;
				return wasRunning;
			},
		},
	);
	const client = connect(owner);
	client.sendBatch([
		{ id: "d1", op: "deliver", text: "start turn", mode: "auto" },
		{ id: "a1", op: "abort" },
	]);
	const deliverReply = await client.next(frame => frame.id === "d1");
	const abortReply = await client.next(frame => frame.id === "a1");
	expect(deliverReply).toMatchObject({ ok: true, result: "started" });
	expect(abortReply).toMatchObject({ ok: true, result: true });
	expect(order).toEqual(["deliver", "abort"]);
});

test("abort preempts a batched non-ack delivery while the terminal is busy or compacting", async () => {
	const releaseDeliver = Promise.withResolvers<void>();
	let busy = true;
	const owner = await serve(
		async () => {
			await releaseDeliver.promise;
			return "queued";
		},
		() => "compacting-batch",
		{
			idle: () => !busy,
			abort: async () => {
				busy = false;
				return true;
			},
		},
	);
	const client = connect(owner);
	try {
		client.sendBatch([
			{ id: "d1", op: "deliver", text: "steer during compaction", mode: "steer" },
			{ id: "a1", op: "abort" },
		]);
		const abortReply = await client.next(frame => frame.id === "a1");
		expect(abortReply).toMatchObject({ ok: true, result: true });
		expect(busy).toBe(false);
		releaseDeliver.resolve();
		const deliverReply = await client.next(frame => frame.id === "d1");
		expect(deliverReply).toMatchObject({ ok: true, result: "queued" });
	} finally {
		releaseDeliver.resolve();
	}
});
