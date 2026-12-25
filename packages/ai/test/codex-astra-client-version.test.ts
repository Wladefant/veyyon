/**
 * WHY: Every Codex transport path (SSE, WebSocket, prewarm, and direct compaction requests) must
 * share the single runtime-resolved client version from `@veyyon/catalog/wire/codex-version` and
 * send the bare model ID (`gpt-6.3-astra`) rather than a provider-prefixed selector.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import {
	createOpenAICodexDirectRequest,
	prewarmOpenAICodexResponses,
	streamOpenAICodexResponses,
} from "@veyyon/ai/providers/openai-codex-responses";
import type { FetchImpl, ProviderSessionState } from "@veyyon/ai/types";
import { CODEX_CLIENT_VERSION } from "@veyyon/catalog/wire/codex";
import { __resetCodexClientVersionCacheForTests } from "@veyyon/catalog/wire/codex-version";
import * as piUtils from "@veyyon/utils";
import { createCodexModel, createCodexTestContext, createCodexTestToken } from "./helpers";

const ENV_KEY = "VEYYON_AI_CODEX_CLIENT_VERSION";
const TEST_INSTALLATION_ID = "00000000-0000-4000-8000-000000000002";

const COMPLETED_EVENTS = [
	{
		type: "response.output_item.added",
		item: { id: "msg_1", type: "message", role: "assistant", content: [] },
	},
	{
		type: "response.output_text.delta",
		item_id: "msg_1",
		output_index: 0,
		content_index: 0,
		delta: "OK",
	},
	{
		type: "response.output_item.done",
		item: { id: "msg_1", type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] },
	},
	{
		type: "response.completed",
		response: {
			id: "resp_1",
			status: "completed",
			model: "gpt-6.3-astra",
			usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
		},
	},
];

function createSseResponse(events: Array<Record<string, unknown>>): Response {
	const body = `${events.map(event => `data: ${JSON.stringify(event)}`).join("\n\n")}\n\n`;
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function readHeader(headers: unknown, name: string): string | null {
	if (!headers) return null;
	if (headers instanceof Headers) return headers.get(name);
	if (typeof headers !== "object") return null;
	const target = name.toLowerCase();
	for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
		if (key.toLowerCase() === target && typeof value === "string") return value;
	}
	return null;
}

describe("Codex GPT-6.3 Astra wire model and effective client version", () => {
	const savedWs = globalThis.WebSocket;
	const savedEnv = process.env[ENV_KEY];

	beforeEach(() => {
		delete process.env[ENV_KEY];
		__resetCodexClientVersionCacheForTests();
		vi.spyOn(piUtils, "getInstallId").mockReturnValue(TEST_INSTALLATION_ID);
	});

	afterEach(() => {
		globalThis.WebSocket = savedWs;
		if (savedEnv === undefined) {
			delete process.env[ENV_KEY];
		} else {
			process.env[ENV_KEY] = savedEnv;
		}
		__resetCodexClientVersionCacheForTests();
		vi.restoreAllMocks();
	});

	it("sends bare gpt-6.3-astra and effective client version over SSE and honors env override", async () => {
		const captured: Array<{ version: string | null; model: unknown }> = [];
		const fetchMock: FetchImpl = Object.assign(
			async (input: string | URL | Request, init?: RequestInit) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				if (!url.endsWith("/responses")) {
					return new Response("not found", { status: 404 });
				}
				const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
				captured.push({ version: new Headers(init?.headers).get("version"), model: parsed.model });
				return createSseResponse(COMPLETED_EVENTS);
			},
			{ preconnect() {} },
		);

		const model = createCodexModel("gpt-6.3-astra");
		const first = await streamOpenAICodexResponses(model, createCodexTestContext(), {
			apiKey: createCodexTestToken(),
			fetch: fetchMock,
		}).result();
		expect(first.stopReason).toBe("stop");

		process.env[ENV_KEY] = "0.181.0";
		const second = await streamOpenAICodexResponses(model, createCodexTestContext(), {
			apiKey: createCodexTestToken(),
			fetch: fetchMock,
		}).result();
		expect(second.stopReason).toBe("stop");

		expect(captured).toEqual([
			{ version: CODEX_CLIENT_VERSION, model: "gpt-6.3-astra" },
			{ version: "0.181.0", model: "gpt-6.3-astra" },
		]);
	});

	it("sends bare gpt-6.3-astra and effective client version over WebSocket and prewarm", async () => {
		const handshakes: Array<{ version: string | null; routingHint: string | null }> = [];
		const frames: Array<Record<string, unknown>> = [];

		class MockCodexWs {
			static readonly OPEN = 1;
			readyState = 0;
			onopen: ((event: Event) => void) | null = null;
			onmessage: ((event: MessageEvent) => void) | null = null;
			onclose: ((event: Event) => void) | null = null;
			onerror: ((event: Event) => void) | null = null;
			constructor(_url: string | URL, opts?: { headers?: unknown }) {
				handshakes.push({
					version: readHeader(opts?.headers, "version"),
					routingHint: readHeader(opts?.headers, "x-codex-routing-hint"),
				});
				queueMicrotask(() => {
					this.readyState = 1;
					this.onopen?.(new Event("open"));
				});
			}
			send(data: string) {
				frames.push(JSON.parse(data) as Record<string, unknown>);
				queueMicrotask(() => {
					for (const event of COMPLETED_EVENTS) {
						this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(event) }));
					}
				});
			}
			close(code = 1000) {
				this.readyState = 3;
				this.onclose?.(new CloseEvent("close", { code }));
			}
		}

		globalThis.WebSocket = MockCodexWs as unknown as typeof WebSocket;

		const providerSessionState = new Map<string, ProviderSessionState>();
		const model = createCodexModel("gpt-6.3-astra", { preferWebsockets: true });
		const apiKey = createCodexTestToken();

		await prewarmOpenAICodexResponses(model, {
			apiKey,
			sessionId: "sess-astra-ws",
			providerSessionState,
			preferWebsockets: true,
		});

		const result = await streamOpenAICodexResponses(model, createCodexTestContext(), {
			apiKey,
			sessionId: "sess-astra-ws",
			providerSessionState,
			preferWebsockets: true,
		}).result();

		expect(result.stopReason).toBe("stop");
		expect(handshakes).toEqual([{ version: CODEX_CLIENT_VERSION, routingHint: "model=gpt-6.3-astra" }]);
		expect(frames[0]?.model).toBe("gpt-6.3-astra");
	});

	it("sends the effective client version on direct Codex requests", () => {
		const model = createCodexModel("gpt-6.3-astra");
		const token = createCodexTestToken();

		const defaultReq = createOpenAICodexDirectRequest({
			model,
			accessToken: token,
			requestKind: "compaction",
			sessionId: "sess-astra-direct",
		});
		expect(readHeader(defaultReq.headers, "version")).toBe(CODEX_CLIENT_VERSION);

		process.env[ENV_KEY] = "0.181.5";
		const overriddenReq = createOpenAICodexDirectRequest({
			model,
			accessToken: token,
			requestKind: "compaction",
			sessionId: "sess-astra-direct",
		});
		expect(readHeader(overriddenReq.headers, "version")).toBe("0.181.5");
	});
});
