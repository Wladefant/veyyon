import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { completeSimple } from "@veyyon/ai";
import { getBundledModel } from "@veyyon/catalog/models";
import { Settings } from "@veyyon/coding-agent/config/settings";
import { toAssistantMessageView } from "@veyyon/coding-agent/presentation/transcript-builder";
import { resolveAgentModel } from "@veyyon/coding-agent/task/agent-settings";
import { runSubprocess } from "@veyyon/coding-agent/task/executor";
import type { AgentDefinition } from "@veyyon/coding-agent/task/types";
import { restoreEnv } from "../../../../packages/utils/test/helpers/restore-global";
import { createSimulation, type Simulation, type SimulationOptions, simTool } from "./harness";

const PROVIDER = "omp-sim";
const MODEL = "gemini-4-neon";
const WIRE_PATH = `/v1beta/models/${MODEL}:streamGenerateContent?alt=sse`;
const directFetch = globalThis.fetch;
const requests: { body: unknown; auth: string | null; key: string | null }[] = [];
const attemptedUrls: string[] = [];
const proxyVars = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"];
const fixtureVars = ["VEYYON_OMP_SIM_LIVE", "VEYYON_OMP_SIM_URL", "NO_PROXY", "no_proxy", ...proxyVars];
let savedEnv: Record<string, string | undefined>;
let restoreFetch: (() => void) | undefined;
let fixture: Bun.Server<undefined> | undefined;
let trap: Bun.Server<undefined> | undefined;
let sim: Simulation | undefined;
let resumed: Simulation | undefined;

beforeEach(() => {
	savedEnv = Object.fromEntries(fixtureVars.map(key => [key, process.env[key]]));
	process.env.VEYYON_OMP_SIM_LIVE = "0";
	process.env.VEYYON_OMP_SIM_URL = "";
	const guardedFetch: typeof fetch = Object.assign(
		(input: string | URL | Request, init?: RequestInit) => {
			const url = input instanceof Request ? input.url : String(input);
			attemptedUrls.push(url);
			// Fail before making a request if a regression uses any other endpoint.
			if (!fixture || url !== new URL(WIRE_PATH, fixture.url).href) {
				throw new Error(`Unexpected simulator fetch: ${url}`);
			}
			return directFetch(input, init);
		},
		{ preconnect() {} },
	);
	const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(guardedFetch);
	restoreFetch = () => fetchSpy.mockRestore();
});

afterEach(async () => {
	try {
		await resumed?.dispose();
		await sim?.dispose();
		expect(attemptedUrls.filter(url => new URL(url).hostname !== "127.0.0.1")).toEqual([]);
	} finally {
		await fixture?.stop(true);
		await trap?.stop(true);
		fixture = trap = undefined;
		resumed = sim = undefined;
		requests.length = attemptedUrls.length = 0;
		restoreFetch?.();
		for (const [name, value] of Object.entries(savedEnv)) restoreEnv(name, value);
	}
});

function neon() {
	const model = getBundledModel(PROVIDER, MODEL);
	if (!model) throw new Error("Neon is not in the bundled model catalog");
	return model;
}

function serveFixture(reply: (request: Request, count: number) => Response | Promise<Response>): void {
	fixture = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			requests.push({
				body: await request.json(),
				auth: request.headers.get("authorization"),
				key: request.headers.get("x-goog-api-key"),
			});
			return reply(request, requests.length);
		},
	});
	process.env.VEYYON_OMP_SIM_URL = fixture.url.origin;
}

function sse(...chunks: object[]): Response {
	const encoder = new TextEncoder();
	return new Response(
		new ReadableStream({
			start(controller) {
				for (const chunk of chunks) controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
				controller.close();
			},
		}),
		{ headers: { "content-type": "text/event-stream" } },
	);
}

function text(value: string, last = true): object {
	return {
		candidates: [{ content: { role: "model", parts: [{ text: value }] }, ...(last && { finishReason: "STOP" }) }],
	};
}

async function openSession(options: Partial<Omit<SimulationOptions, "script">> = {}): Promise<Simulation> {
	sim = await createSimulation({
		...options,
		script() {
			throw new Error("The offline fixture must go through the HTTP adapter, not the in-process model script");
		},
	});
	const selected = sim.modelRegistry.getAvailable().find(model => model.provider === PROVIDER && model.id === MODEL);
	if (!selected) throw new Error("Configured Neon is not selectable in the model registry");
	expect(await sim.session.setModel(selected)).toEqual({ switched: true });
	return sim;
}

test("Neon reopens stored turns and sends their history back to the fixture", async () => {
	serveFixture((_request, count) => sse(text(count === 1 ? "First answer." : "Second answer.")));
	const original = await openSession({ persist: true });
	await original.session.prompt("First question.");
	resumed = await original.reopen();
	expect(resumed.session.model).toMatchObject({ provider: PROVIDER, id: MODEL });
	await resumed.session.prompt("Second question.");
	expect(requests).toHaveLength(2);
	expect(requests[1]?.body).toMatchObject({
		contents: [
			// Gemini's wire format carries the session-state prelude as a user message.
			{ role: "user", parts: [{ text: expect.stringMatching(/^<session-state>\n[\s\S]+\n<\/session-state>$/) }] },
			{ role: "user", parts: [{ text: "First question." }] },
			{ role: "model", parts: [{ text: "First answer." }] },
			{ role: "user", parts: [{ text: "Second question." }] },
		],
	});
	expect(resumed.session.messages.at(-1)).toMatchObject({
		provider: PROVIDER,
		model: MODEL,
		content: [{ type: "text", text: "Second answer." }],
	});
});

test("a child role selects Neon and returns the fixture's yield to its parent", async () => {
	const resultData = { source: "offline Neon child" };
	serveFixture(() =>
		sse({
			candidates: [
				{
					content: {
						parts: [
							{ functionCall: { id: "child-yield", name: "yield", args: { result: { data: resultData } } } },
						],
					},
					finishReason: "STOP",
				},
			],
		}),
	);
	const { modelRegistry, sessionManager } = await openSession();
	const selector = `${PROVIDER}/${MODEL}`;
	const agent: AgentDefinition = {
		name: "task",
		description: "Offline fixture child",
		systemPrompt: "Return the fixture result using yield.",
		source: "bundled",
		tools: ["yield"],
	};
	const settings = Settings.isolated({
		"agent.sharedModel": false,
		"agent.agents": { task: { model: selector } },
		"compaction.enabled": false,
	});
	const { patterns } = resolveAgentModel({
		settings,
		agentName: agent.name,
		sessionModelPattern: "amazon-bedrock/not-neon",
		taskDepth: 1,
	});
	expect(patterns).toEqual([selector]);
	const cwd = sessionManager.getCwd();
	const result = await runSubprocess({
		cwd,
		artifactsDir: cwd,
		index: 0,
		id: "offline-neon-child",
		agent,
		task: "Return the result from the local fixture.",
		settings,
		modelRegistry,
		modelOverride: patterns,
		enableLsp: false,
		keepAlive: false,
	});
	expect(result).toMatchObject({ exitCode: 0, stderr: "" });
	expect(result.resolvedModel?.split(":")[0]).toBe(selector);
	expect(JSON.parse(result.output)).toEqual(resultData);
	expect(requests).toHaveLength(1);
});

test.each(["reject_once", "allow_once"] as const)("Neon tool calls honor the ACP decision %s", async decision => {
	const args = { command: "offline-fixture" };
	const callId = "fixture-tool-call";
	serveFixture((_request, count) =>
		count === 1
			? sse({
					candidates: [
						{ content: { parts: [{ functionCall: { id: callId, name: "bash", args } }] }, finishReason: "STOP" },
					],
				})
			: sse(text("Tool turn settled.")),
	);
	const executed: string[] = [];
	const { session } = await openSession({
		tools: [
			simTool("bash", async id => {
				executed.push(id);
				return { content: [{ type: "text", text: "Fixture executed." }] };
			}),
		],
	});
	const approvals: string[] = [];
	session.setClientBridge({
		capabilities: { requestPermission: true },
		async requestPermission(call) {
			approvals.push(call.toolCallId);
			expect(executed).toEqual([]);
			return { outcome: "selected", optionId: decision, kind: decision };
		},
	});
	await session.setActiveToolsByName(["bash"]);
	await session.prompt("Run the fixture tool.");
	const allowed = decision === "allow_once";
	expect(approvals).toEqual([callId]);
	expect(executed).toEqual(allowed ? [callId] : []);
	expect(session.messages.find(message => message.role === "toolResult")).toMatchObject({
		toolCallId: callId,
		isError: !allowed,
	});
	expect(requests).toHaveLength(2);
	expect(JSON.stringify(requests[1]?.body)).toContain(allowed ? "Fixture executed." : "Tool call rejected by user");
});

test("Neon SSE deltas assemble into one transcript text segment", async () => {
	serveFixture(() => sse(text("Ne", false), text("on", false), text(" offline.")));
	const message = await completeSimple(neon(), { messages: [] });
	expect(toAssistantMessageView(message)).toMatchObject({
		provider: PROVIDER,
		model: MODEL,
		segments: [{ kind: "text", text: "Neon offline." }],
		errorPresentation: { kind: "none" },
	});
	expect(requests).toHaveLength(1);
});

test.each(["timeout", "503"] as const)("Neon retries a %s on the same loopback model", async fault => {
	const pending = Promise.withResolvers<Response>();
	serveFixture((_request, count) => {
		if (count > 1) return sse(text("Recovered offline."));
		if (fault === "timeout") return pending.promise;
		return Response.json({ error: { message: "Service unavailable" } }, { status: 503 });
	});
	const attempt = await openSession({ settings: { "retry.enabled": true, "retry.modelFallback": true } });
	try {
		await attempt.session.prompt("Retry the fixture.");
		expect(attempt.eventsOfType("auto_retry_end")).toMatchObject([{ success: true }]);
		expect(attempt.session.messages.at(-1)).toMatchObject({
			provider: PROVIDER,
			content: [{ type: "text", text: "Recovered offline." }],
		});
		expect(requests).toHaveLength(2);
	} finally {
		pending.resolve(new Response(null, { status: 503 }));
	}
});

test("live mode refuses explicitly before fetching even with a loopback fixture", async () => {
	serveFixture(() => sse(text("This must not be sent.")));
	process.env.VEYYON_OMP_SIM_LIVE = "1";
	const started = await openSession();
	await started.session.prompt("Do not send this.");
	expect(started.session.messages.at(-1)).toMatchObject({
		stopReason: "error",
		errorMessage: expect.stringContaining("Veyyon-owned client registration"),
	});
	expect(attemptedUrls).toEqual([]);
});

test.each(["", "https://generativelanguage.googleapis.com", "http://127.0.0.1:8080@google.com"])(
	"Neon rejects a missing or non-loopback origin (%s) before fetching",
	async origin => {
		process.env.VEYYON_OMP_SIM_URL = origin;
		const message = await completeSimple(neon(), { messages: [] });
		expect(message).toMatchObject({
			stopReason: "error",
			errorMessage: expect.stringContaining("VEYYON_OMP_SIM_URL"),
		});
		expect(attemptedUrls).toEqual([]);
	},
);

test("Neon ignores live base URLs, credential hooks and proxies, and never follows redirects", async () => {
	let trapHits = 0;
	trap = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch() {
			trapHits++;
			return sse(text("Escaped the fixture."));
		},
	});
	const target = trap.url.href;
	for (const variable of proxyVars) process.env[variable] = target;
	process.env.NO_PROXY = "";
	process.env.no_proxy = "";
	serveFixture(() => Response.redirect(target, 307));
	const liveHost = "https://generativelanguage.googleapis.com";
	const message = await completeSimple(
		{ ...neon(), baseUrl: liveHost },
		{ messages: [] },
		{
			headers: { Authorization: "Bearer fixture-credential", "x-goog-api-key": "fixture-key" },
			apiKey: () => {
				throw new Error("Simulator must not resolve credentials");
			},
			fetch: () => {
				throw new Error("Simulator must not invoke a caller-supplied transport");
			},
		},
	);
	expect(message.stopReason).toBe("error");
	expect(attemptedUrls).toEqual([new URL(WIRE_PATH, fixture?.url).href]);
	expect(requests).toMatchObject([{ auth: null, key: null }]);
	expect(trapHits).toBe(0);
});
