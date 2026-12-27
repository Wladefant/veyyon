/**
 * A message from an MCP server reaches the same route whichever transport carried it.
 *
 * WHY THIS SUITE EXISTS. The stdio, Streamable HTTP and legacy SSE transports each classified a
 * server's messages with their own copy of the same branches, and the copies drifted:
 * - a method with a null id violates JSON-RPC 2.0 / MCP (requests carry a string or number id;
 *   notifications omit id) and must be rejected on every transport rather than routed as a
 *   notification or server request;
 * - an error naming no request (`"id": null`, a parse error) failed the in-flight request over
 *   stdio and SSE, and over Streamable HTTP was dropped, so the request waited for its stream to
 *   end and reported that the server never answered;
 * - a frame that is not a JSON-RPC message was logged over stdio (and non-JSON-RPC objects were
 *   dropped silently over stdio and SSE), while Streamable HTTP used a separate warning string
 *   without server or classification fields. All three must log the same redacted warning without
 *   echoing raw frame bytes or peer error text.
 *
 * WHAT CLASS THIS CLOSES. Every kind of message the router distinguishes, on every transport, driven
 * through the real transport against a real server: a subprocess for stdio and a local HTTP server
 * for the other two. The transport table is keyed by the config's `type` union, so a new transport
 * type fails the type check until it has a harness here.
 *
 * WHAT IT DOES NOT CATCH. Messages on the Streamable HTTP GET stream are covered for a mixed batch
 * of unreadable frames and errors naming no request; the other kinds share that stream's routes with the response stream driven
 * here. A response whose id names no in-flight request is not driven.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout } from "node:timers/promises";
import { HttpTransport } from "@veyyon/coding-agent/mcp/transports/http";
import { LegacySseTransport } from "@veyyon/coding-agent/mcp/transports/sse";
import { StdioTransport } from "@veyyon/coding-agent/mcp/transports/stdio";
import type { MCPServerConfig, MCPTransport } from "@veyyon/coding-agent/mcp/types";
import { logger } from "@veyyon/utils";

/** Bounds every wait, so a message that never arrives fails the test instead of hanging it. */
const DEADLINE_MS = 3_000;
const query = "?api_key=secret-token-123";
const encoder = new TextEncoder();

/** The placeholder a server replaces with the id of the `probe` request that carried the frames. */
const PROBE_ID = "$ID";
const DONE = { jsonrpc: "2.0", id: PROBE_ID, result: { done: true } };
const NOTE = { jsonrpc: "2.0", method: "test/note", params: { n: 1 } };
const ASK = { jsonrpc: "2.0", id: "server-ask-1", method: "test/ask", params: { q: 1 } };
const PARSE_ERROR = { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } };
const IGNORED = "Ignored an unreadable message from an MCP server";
const UNATTRIBUTABLE = "MCP server reported an error it could not attribute to a request";

/** One connected transport and what its server and its owner observed. */
interface Wire {
	transport: MCPTransport;
	/** How a log line names this server. */
	server: string;
	/** Notifications the transport delivered to `onNotification`. */
	notifications: Array<[string, unknown]>;
	/** Replies to server requests that reached the server. */
	answers: unknown[];
}

type Harness = () => Promise<Wire>;

/** Every frame of a `probe` request's params, with the placeholder replaced by the request's id. */
function framesOf(probe: { id: string | number; params: { frames: unknown[] } }): unknown[] {
	return JSON.parse(JSON.stringify(probe.params.frames).replaceAll(`"${PROBE_ID}"`, JSON.stringify(probe.id)));
}

const opened: Array<() => Promise<void>> = [];

function observe(transport: MCPTransport, server: string): Wire {
	const wire: Wire = { transport, server, notifications: [], answers: [] };
	transport.onNotification = (method, params) => void wire.notifications.push([method, params]);
	return wire;
}

/**
 * A subprocess that writes each frame of a `probe` request to stdout, and reports each reply it is
 * sent as a `test/answered` notification, which is the only way a subprocess has to show it.
 */
const STDIO_SERVER = `
for await (const line of console) {
	const message = JSON.parse(line);
	if (message.method === "probe") {
		const frames = JSON.parse(JSON.stringify(message.params.frames).replaceAll('"${PROBE_ID}"', JSON.stringify(message.id)));
		for (const frame of frames) process.stdout.write(JSON.stringify(frame) + "\\n");
	} else if (message.method === undefined) {
		process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "test/answered", params: { answer: message } }) + "\\n");
	}
}`;

async function overStdio(): Promise<Wire> {
	const transport = new StdioTransport({
		type: "stdio",
		command: process.execPath,
		args: ["-e", STDIO_SERVER],
		timeout: DEADLINE_MS,
	});
	const wire = observe(transport, process.execPath);
	transport.onNotification = (method, params) => {
		if (method === "test/answered") wire.answers.push((params as { answer: unknown }).answer);
		else wire.notifications.push([method, params]);
	};
	opened.push(() => transport.close());
	await transport.connect();
	return wire;
}

/** Streamable HTTP: the frames are the SSE response to the `probe` POST. */
async function overStreamableHttp(): Promise<Wire> {
	const answers: unknown[] = [];
	const server = Bun.serve({
		port: 0,
		async fetch(req) {
			const body = (await req.json()) as Record<string, unknown>;
			if (body.method === "probe") {
				const events = framesOf(body as never).map(frame => `data: ${JSON.stringify(frame)}\n\n`);
				return new Response(events.join(""), { headers: { "Content-Type": "text/event-stream" } });
			}
			if (body.method === undefined) answers.push(body);
			return new Response(null, { status: 202 });
		},
	});
	const url = `http://127.0.0.1:${server.port}/mcp`;
	const transport = new HttpTransport({ type: "http", url: url + query, timeout: DEADLINE_MS });
	opened.push(async () => {
		await transport.close();
		server.stop(true);
	});
	await transport.connect();
	const wire = observe(transport, url);
	wire.answers = answers;
	return wire;
}

/** Legacy HTTP+SSE: the frames arrive on the event stream once the `probe` POST is received. */
async function overLegacySse(): Promise<Wire> {
	const answers: unknown[] = [];
	let events: ReadableStreamDefaultController<Uint8Array> | undefined;
	const server = Bun.serve({
		port: 0,
		async fetch(req) {
			if (req.method === "GET") {
				const stream = new ReadableStream<Uint8Array>({
					start(controller) {
						events = controller;
						controller.enqueue(encoder.encode("event: endpoint\ndata: /mcp/messages\n\n"));
					},
				});
				return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
			}
			const body = (await req.json()) as Record<string, unknown>;
			if (body.method === "probe") {
				for (const frame of framesOf(body as never)) {
					events?.enqueue(encoder.encode(`event: message\ndata: ${JSON.stringify(frame)}\n\n`));
				}
			} else if (body.method === undefined) {
				answers.push(body);
			}
			return new Response(null, { status: 202 });
		},
	});
	const url = `http://127.0.0.1:${server.port}/mcp/sse`;
	const transport = new LegacySseTransport({ type: "sse", url: url + query, timeout: DEADLINE_MS });
	opened.push(async () => {
		await transport.close();
		server.stop(true);
	});
	await transport.connect();
	const wire = observe(transport, url);
	wire.answers = answers;
	return wire;
}

/** One harness per MCP server type; a type added to the config union fails the type check here. */
const HARNESSES: Record<NonNullable<MCPServerConfig["type"]>, Harness> = {
	stdio: overStdio,
	http: overStreamableHttp,
	sse: overLegacySse,
};

async function until(condition: () => boolean): Promise<void> {
	const deadline = Date.now() + DEADLINE_MS;
	while (!condition() && Date.now() < deadline) await setTimeout(5);
}

let warnings: Array<{ message: string; fields: Record<string, unknown> }>;

beforeEach(() => {
	warnings = [];
	vi.spyOn(logger, "warn").mockImplementation((message: string, fields?: Record<string, unknown>) => {
		warnings.push({ message, fields: fields ?? {} });
	});
});

afterEach(async () => {
	while (opened.length > 0) await opened.pop()?.();
	vi.restoreAllMocks();
});

describe.each(Object.entries(HARNESSES))("a server message over %s", (_type, open) => {
	const probe = (wire: Wire, frames: unknown[]) => wire.transport.request("probe", { frames });

	it("delivers a notification to onNotification", async () => {
		const wire = await open();
		expect(await probe(wire, [NOTE, DONE])).toEqual({ done: true });
		expect(wire.notifications).toEqual([["test/note", { n: 1 }]]);
	});

	it("rejects a method with a null id without delivering it as a notification or server request", async () => {
		const wire = await open();
		const requests: Array<[string, unknown]> = [];
		wire.transport.onRequest = async (method, params) => {
			requests.push([method, params]);
			return { ok: true };
		};
		expect(await probe(wire, [{ ...NOTE, id: null }, DONE])).toEqual({ done: true });
		expect(wire.notifications).toEqual([]);
		expect(requests).toEqual([]);
		expect(wire.answers).toEqual([]);
		const ignored = warnings.filter(warning => warning.message === IGNORED);
		expect(ignored.map(({ fields }) => [fields.server, fields.failureType])).toEqual([[wire.server, "envelope"]]);
		expect(ignored[0]?.fields.line).toBeUndefined();
		expect(ignored[0]?.fields.error).toBeUndefined();
		expect(JSON.stringify(ignored[0])).not.toContain("test/note");
	});

	it("answers a server request back to the server", async () => {
		const wire = await open();
		wire.transport.onRequest = async (method, params) => ({ echo: method, params });
		expect(await probe(wire, [ASK, DONE])).toEqual({ done: true });
		await until(() => wire.answers.length > 0);
		expect(wire.answers).toEqual([
			{ jsonrpc: "2.0", id: "server-ask-1", result: { echo: "test/ask", params: { q: 1 } } },
		]);
	});

	it("bounds batch warnings and keeps URL queries out of log fields", async () => {
		const wire = await open();
		const batch = [...Array(128).fill({}), ...Array(128).fill(PARSE_ERROR)];
		await expect(probe(wire, [batch])).rejects.toThrow("MCP error -32700: Parse error");
		expect(warnings.filter(w => w.message === IGNORED).map(w => w.fields.server)).toEqual([wire.server]);
		expect(warnings.filter(w => w.message === UNATTRIBUTABLE).map(w => w.fields.server)).toEqual([wire.server]);
		expect(JSON.stringify(warnings)).not.toContain("secret-token-123");
	});

	it("routes every member of a batch", async () => {
		const wire = await open();
		expect(await probe(wire, [[NOTE, DONE]])).toEqual({ done: true });
		expect(wire.notifications).toEqual([["test/note", { n: 1 }]]);
	});

	it("fails the in-flight request with the code and message of an error naming no request", async () => {
		const wire = await open();
		await expect(probe(wire, [PARSE_ERROR])).rejects.toThrow("MCP error -32700: Parse error");
		const reported = warnings.filter(warning => warning.message === UNATTRIBUTABLE);
		expect(reported).toHaveLength(1);
		expect(reported[0]?.fields).toEqual({
			server: wire.server,
			code: -32700,
			failedRequests: 1,
		});
		expect(JSON.stringify(reported[0])).not.toContain("Parse error");
	});

	it("logs a frame that is not a JSON-RPC message without leaking its payload, naming the server, and reads on", async () => {
		const wire = await open();
		const scalarSecret = "PRIVATE_UNREADABLE_SCALAR_PAYLOAD";
		const objectSecret = "PRIVATE_UNREADABLE_OBJECT_PAYLOAD";
		expect(await probe(wire, [scalarSecret, { jsonrpc: "2.0", secret: objectSecret }, DONE])).toEqual({
			done: true,
		});
		const ignored = warnings.filter(warning => warning.message === IGNORED);
		expect(ignored.map(({ fields }) => [fields.server, fields.failureType])).toEqual([
			[wire.server, "type"],
			[wire.server, "envelope"],
		]);
		for (const entry of ignored) {
			expect(entry.fields.line).toBeUndefined();
			expect(entry.fields.error).toBeUndefined();
			expect(String(entry.fields.fix)).toContain("hangs");
			expect(JSON.stringify(entry)).not.toContain(scalarSecret);
			expect(JSON.stringify(entry)).not.toContain(objectSecret);
		}
	});
});

async function responseTransport(contentType: string, body: string): Promise<HttpTransport> {
	const server = createServer((req, res) => {
		req.resume();
		res.writeHead(200, { "Content-Type": contentType });
		res.end(body);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Missing test server address");
	const url = `http://127.0.0.1:${address.port}/mcp`;
	const transport = new HttpTransport({ type: "http", url: url + query, timeout: DEADLINE_MS });
	opened.push(async () => {
		await transport.close();
		server.close();
		server.closeAllConnections();
	});
	await transport.connect();
	return transport;
}

it("bounds GET SSE warnings per category and strips the URL query", async () => {
	const batch = [{}, {}, ...Array(254).fill(PARSE_ERROR)];
	const transport = await responseTransport("text/event-stream", `data: ${JSON.stringify(batch)}\n\n`);
	const errors: string[] = [];
	transport.onError = error => void errors.push(error.message);
	await transport.startSSEListener();
	await until(() => errors.length > 0);
	expect(errors).toEqual(["MCP error -32700: Parse error"]);
	expect(warnings.filter(w => w.message === IGNORED)).toHaveLength(1);
	expect(warnings.filter(w => w.message === UNATTRIBUTABLE).map(w => w.fields)).toEqual([
		{ server: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/), code: -32700, failedRequests: 0 },
	]);
	expect(JSON.stringify(warnings)).not.toContain("Parse error");
	expect(JSON.stringify(warnings)).not.toContain("secret-token-123");
});

it("rejects a POST SSE batch above 256 members before routing any member", async () => {
	const wire = await overStreamableHttp();
	const frames = [[NOTE, DONE, ...Array(255).fill({})]];
	await expect(wire.transport.request("probe", { frames })).rejects.toThrow("256-member limit");
	expect(wire.notifications).toEqual([]);
});

it("rejects an unattributable POST JSON response", async () => {
	const transport = await responseTransport("application/json", JSON.stringify(PARSE_ERROR));
	await expect(transport.request("probe", {})).rejects.toThrow("MCP error -32700: Parse error");
	expect(warnings.filter(w => w.message === UNATTRIBUTABLE).map(w => w.fields.failedRequests)).toEqual([1]);
	expect(JSON.stringify(warnings)).not.toContain("Parse error");
	expect(JSON.stringify(warnings)).not.toContain("secret-token-123");
});

it.each(["application/json", "text/event-stream"])("rejects streamRequest parse errors over %s", async contentType => {
	const json = JSON.stringify(PARSE_ERROR);
	const sse = contentType === "text/event-stream";
	const transport = await responseTransport(contentType, sse ? `data: bad\n\ndata: [{},{},${json}]\n\n` : json);
	const stream = transport.streamRequest("probe", {}, () => {});
	await expect(stream.done).rejects.toThrow("MCP error -32700: Parse error");
	expect(warnings.filter(w => w.message === UNATTRIBUTABLE).map(w => w.fields.failedRequests)).toEqual([1]);
	expect(warnings.filter(w => w.message === IGNORED).map(w => w.fields.failureType)).toEqual(
		sse ? ["syntax", "envelope"] : [],
	);
	expect(JSON.stringify(warnings)).not.toContain("secret-token-123");
	expect(JSON.stringify(warnings)).not.toContain("Parse error");
});
