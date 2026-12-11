import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { AuthStorage } from "@veyyon/ai/auth-storage";
import { ModelRegistry } from "@veyyon/coding-agent/config/model-registry";
import { Settings } from "@veyyon/coding-agent/config/settings";
import { ExtensionRunner } from "@veyyon/coding-agent/extensibility/extensions/runner";
import type {
	ExtensionActions,
	ExtensionContextActions,
	ExtensionRuntime,
	ExtensionUIContext,
} from "@veyyon/coding-agent/extensibility/extensions/types";
import { createUsageRowBlock } from "@veyyon/coding-agent/modes/terminal/components/transcript/usage-row";
import { AgentRegistry } from "@veyyon/coding-agent/registry/agent-registry";
import { createAgentSession } from "@veyyon/coding-agent/sdk";
import type { AgentSession } from "@veyyon/coding-agent/session/agent-session";
import { runSubprocess } from "@veyyon/coding-agent/task/executor";
import { YIELD_TOOL_NAME } from "@veyyon/coding-agent/task/subprocess-tool-registry";
import { initTheme } from "@veyyon/coding-agent/theme/theme";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import { TempDir } from "@veyyon/utils";
import { asGlobalFetch } from "./helpers/fetch-mock";
import { useIsolatedAgentDir } from "./helpers/isolated-agent-dir";

useIsolatedAgentDir();

const ENV = "VEYYON_NEON_SYNTHETIC_REGISTRATION";
const PROVIDER = "google-ai-ultra-neon";
const MODEL = "gemini-4-neon";
const SELECTOR = `${PROVIDER}/${MODEL}`;
const TOKEN = "synthetic-neon-bearer";
const SCOPE = "neon.inference";
const ACCOUNT = "fixture-account";

let temp: TempDir;
let auth: AuthStorage;
let issuer: Bun.Server<unknown>;
let previousEnv: string | undefined;
let tokenOverrides: Record<string, unknown>;
let inferenceHeaders: Record<string, string>;
let inferenceStatus: number;
let tokenRequests: number;
let inferenceRequests: number;
let challenge: string | null;
let registration: Record<string, string>;
let respond: (body: string) => unknown[];
let requests: string[];
let escapedRequests: string[];

const textPart = { text: "synthetic Neon answer" };
const approvedWrite = { path: "approved.txt", content: "written by Veyyon" };

function installNetworkBoundary(): void {
	const loopbackFetch = globalThis.fetch;
	vi.spyOn(globalThis, "fetch").mockImplementation(asGlobalFetch(async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.origin !== issuer.url.origin) {
			escapedRequests.push(url.origin);
			throw new Error("Non-fixture network request blocked");
		}
		return loopbackFetch(input, init);
	}));
}

beforeEach(async () => {
	previousEnv = process.env[ENV];
	delete process.env[ENV];
	temp = TempDir.createSync("neon-synthetic-");
	auth = await AuthStorage.create(path.join(temp.path(), "auth.db"));
	tokenOverrides = {};
	inferenceHeaders = { "x-veyyon-app": "veyyon", "x-veyyon-account": ACCOUNT, "x-veyyon-model": MODEL };
	inferenceStatus = 200;
	tokenRequests = 0;
	inferenceRequests = 0;
	challenge = null;
	respond = () => [textPart];
	requests = [];
	escapedRequests = [];
	issuer = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			if (url.pathname === "/authorize") {
				challenge = url.searchParams.get("code_challenge");
				if (!challenge || url.searchParams.get("code_challenge_method") !== "S256" ||
					url.searchParams.get("client_id") !== registration.clientId || url.searchParams.get("scope") !== SCOPE ||
					url.searchParams.get("redirect_uri") !== registration.redirectUri) return new Response(null, { status: 400 });
				const callback = new URL(registration.redirectUri!);
				callback.searchParams.set("state", url.searchParams.get("state") ?? "");
				callback.searchParams.set("code", "fixture-code");
				return Response.redirect(callback.toString());
			}
			if (url.pathname === "/token") {
				tokenRequests++;
				const form = new URLSearchParams(await request.text());
				const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(form.get("code_verifier") ?? ""));
				if (Buffer.from(digest).toString("base64url") !== challenge ||
					form.get("grant_type") !== "authorization_code" || form.get("code") !== "fixture-code" ||
					form.get("client_id") !== registration.clientId || form.get("redirect_uri") !== registration.redirectUri) {
					return new Response(null, { status: 400 });
				}
				return Response.json({
					app_id: "veyyon", client_id: registration.clientId, account_id: ACCOUNT, model: MODEL,
					scope: SCOPE, token_type: "Bearer", access_token: TOKEN, expires_in: 300, ...tokenOverrides,
				});
			}
			if (url.pathname !== "/inference") return new Response(null, { status: 404 });
			inferenceRequests++;
			if (request.headers.get("authorization") !== `Bearer ${TOKEN}` || request.headers.has("x-goog-api-key")) {
				return new Response(null, { status: 401 });
			}
			if (inferenceStatus !== 200) return new Response(null, { status: inferenceStatus });
			const body = await request.text();
			requests.push(body);
			const chunk = {
				modelVersion: MODEL,
				candidates: [{ content: { role: "model", parts: respond(body) }, finishReason: "STOP" }],
				usageMetadata: { promptTokenCount: 17, candidatesTokenCount: 5, totalTokenCount: 22 },
			};
			return new Response(`data: ${JSON.stringify(chunk)}\n\n`, {
				headers: { "content-type": "text/event-stream", ...inferenceHeaders },
			});
		},
	});
	const callbackReservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
	registration = {
		appId: "veyyon",
		clientId: "synthetic-veyyon-desktop",
		accountId: ACCOUNT,
		scope: SCOPE,
		authorizationUrl: new URL("/authorize", issuer.url).href,
		tokenUrl: new URL("/token", issuer.url).href,
		inferenceUrl: new URL("/inference", issuer.url).href,
		redirectUri: new URL("/callback", callbackReservation.url).href,
	};
	await callbackReservation.stop(true);
	installNetworkBoundary();
});

afterEach(async () => {
	vi.restoreAllMocks();
	await issuer.stop(true);
	auth.close();
	temp.removeSync();
	if (previousEnv === undefined) delete process.env[ENV];
	else process.env[ENV] = previousEnv;
	expect(escapedRequests).toEqual([]);
});

function optIn(overrides?: Record<string, string>): void {
	process.env[ENV] = JSON.stringify({ ...registration, ...overrides });
}

function login() {
	return auth.login(PROVIDER, {
		onAuth() { throw new Error("Synthetic OAuth must not open a browser"); },
		onPrompt: async () => { throw new Error("Synthetic OAuth must not ask for a key or code"); },
		signal: AbortSignal.timeout(3_000),
	});
}

function modelRegistry(): ModelRegistry {
	return new ModelRegistry(auth, path.join(temp.path(), "models.yml"));
}

async function startSession(registry: ModelRegistry, settings: Settings, modelPattern = SELECTOR) {
	return (await createAgentSession({
		cwd: temp.path(), agentDir: temp.path(), authStorage: auth, modelRegistry: registry,
		settings, sessionManager: SessionManager.inMemory(), modelPattern,
		disableExtensionDiscovery: true, enableMCP: false, enableLsp: false,
		skills: [], contextFiles: [], promptTemplates: [], slashCommands: [],
	})).session;
}

describe("loopback-only native Neon study", () => {
	test("does not offer Neon or open OAuth without a registration", async () => {
		expect(modelRegistry().find(PROVIDER, MODEL)).toBeUndefined();
		await expect(login()).rejects.toThrow("VEYYON_NEON_SYNTHETIC_REGISTRATION");
		expect(tokenRequests).toBe(0);
	});

	test.each([
		["app identity", { appId: "some-other-app" }],
		["non-loopback endpoint", { inferenceUrl: "https://example.invalid/inference" }],
	])("rejects %s before opening OAuth", async (_label, overrides) => {
		optIn(overrides);
		expect(modelRegistry().find(PROVIDER, MODEL)).toBeUndefined();
		await expect(login()).rejects.toThrow("Invalid synthetic Neon registration");
		expect(tokenRequests).toBe(0);
	});

	test.each([
		["app_id", "not-veyyon"], ["client_id", "not-the-issued-client"],
		["account_id", "another-account"], ["model", "another-model"],
	])("rejects a token bound to another %s", async (field, value) => {
		optIn();
		tokenOverrides[field] = value;
		await expect(login()).rejects.toThrow("Neon OAuth grant does not match the registration");
		expect(tokenRequests).toBe(1);
		expect(auth.hasOAuth(PROVIDER)).toBe(false);
	});

	test("uses the native model switch without saving Neon as the default; records actual usage", async () => {
		optIn();
		await login();
		const registry = modelRegistry();
		const model = registry.getAvailable().find(row => row.provider === PROVIDER);
		expect(model?.id).toBe(MODEL);
		if (!model) throw new Error("Neon model missing");
		const settings = Settings.isolated({ "compaction.enabled": false, defaultModel: "anthropic/claude-sonnet-4-5" });
		auth.setRuntimeApiKey("anthropic", "synthetic-no-request");
		const session = await startSession(registry, settings, "anthropic/claude-sonnet-4-5");
		try {
			await session.setModel(model, "default", { selector: SELECTOR, persist: true });
			expect(settings.get("defaultModel")).toBe("anthropic/claude-sonnet-4-5");
			await session.prompt("Give the synthetic answer");
			const message = session.agent.state.messages.at(-1);
			expect(message).toMatchObject({
				role: "assistant", provider: PROVIDER, model: MODEL, stopReason: "stop",
				content: [{ type: "text", text: "synthetic Neon answer" }],
				usage: { input: 17, output: 5, totalTokens: 22 },
			});
			if (message?.role !== "assistant") throw new Error("Neon assistant message missing");
			await initTheme();
			const usageRow = createUsageRowBlock(message.usage, message.duration, message.ttft)
				.render(120)
				.map(stripVTControlCharacters)
				.join(" ");
			expect(usageRow).toMatch(/\b17\b.*\b5\b/);
			expect(session.sessionManager.getEntries()).toEqual(expect.arrayContaining([
				expect.objectContaining({ type: "model_change", model: SELECTOR }),
				expect.objectContaining({ type: "message", message: expect.objectContaining({ provider: PROVIDER }) }),
			]));
			expect(inferenceRequests).toBe(1);
		} finally {
			await session.dispose();
		}
	});

	test.each(["Approve", "Deny"] as const)("runs a native Neon task with a root %s decision", async answer => {
		optIn();
		await login();
		const registry = modelRegistry();
		const rootId = crypto.randomUUID();
		const childId = `neon-child-${crypto.randomUUID()}`;
		const agents = AgentRegistry.global();
		const cards: string[] = [];
		const target = Bun.file(path.join(temp.path(), approvedWrite.path));
		const ui = {
			async select(body: string) {
				cards.push(body);
				expect(await target.exists()).toBe(false);
				return answer;
			},
		} as unknown as ExtensionUIContext;
		const runner = new ExtensionRunner([], {} as ExtensionRuntime, temp.path(), SessionManager.inMemory(), registry);
		runner.initialize({} as ExtensionActions, {} as ExtensionContextActions, undefined, ui);
		agents.register({
			id: rootId, displayName: "Root", kind: "main", scope: rootId,
			session: { extensionRunner: runner } as AgentSession,
		});
		agents.register({ id: childId, displayName: childId, kind: "sub", parentId: rootId, session: null });
		respond = () => [{
			functionCall: requests.length === 1
				? { name: "write", args: approvedWrite }
				: { name: YIELD_TOOL_NAME, args: { result: { data: "Neon child finished" } } },
		}];
		try {
			const result = await runSubprocess({
				cwd: temp.path(),
				agent: { name: "task", description: "Synthetic task", systemPrompt: "Use the supplied tools.",
					source: "bundled", tools: ["write", YIELD_TOOL_NAME] },
				task: "Write the fixture file and return the result.",
				index: 0,
				id: childId,
				parentAgentId: rootId,
				modelOverride: SELECTOR,
				authStorage: auth,
				modelRegistry: registry,
				settings: Settings.isolated({ "compaction.enabled": false, "tools.approvalMode": "ask" }),
				artifactsDir: temp.path(),
				enableLsp: false,
				keepAlive: false,
				maxRuntimeMs: 15_000,
			});
			expect(result.exitCode).toBe(0);
			expect(cards).toHaveLength(1);
			expect(cards[0]).toContain("`write`");
			expect(cards[0]).toContain(childId);
			expect(requests).toHaveLength(2);
			expect(JSON.parse(requests[0]!).tools[0].functionDeclarations).toEqual(expect.arrayContaining([
				expect.objectContaining({ name: "write" }),
			]));
			expect(requests[1]).toContain('"functionResponse"');
			if (answer === "Approve") {
				expect(await target.text()).toContain(approvedWrite.content);
				expect(requests[1]).not.toContain("Tool call denied by user");
			} else {
				expect(await target.exists()).toBe(false);
				expect(requests[1]).toContain("Tool call denied by user");
			}
		} finally {
			agents.unregister(childId);
			agents.unregister(rootId);
		}
	}, 20_000);

	test.each(["x-veyyon-app", "x-veyyon-account", "x-veyyon-model"])("does not expose output for mismatched %s", async header => {
		optIn();
		await login();
		inferenceHeaders[header] = "wrong";
		const session = await startSession(modelRegistry(), Settings.isolated({ "compaction.enabled": false }));
		try {
			await session.prompt("Reject mismatched output");
			expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "error", content: [] });
			expect(inferenceRequests).toBe(1);
		} finally {
			await session.dispose();
		}
	});

	test("ends a quota-rejected turn after one request even with retries and fallback enabled", async () => {
		optIn();
		await login();
		inferenceStatus = 429;
		const settings = Settings.isolated({
			"compaction.enabled": false, "retry.enabled": true, "retry.modelFallback": true, "retry.maxRetries": 2,
			"retry.fallbackChains": { default: [SELECTOR, "anthropic/claude-sonnet-4-5"] },
		});
		const session = await startSession(modelRegistry(), settings);
		try {
			await session.prompt("Quota must stop this turn");
			expect(session.model?.provider).toBe(PROVIDER);
			expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "error", errorStatus: 429 });
			expect(inferenceRequests).toBe(1);
		} finally {
			await session.dispose();
		}
	});
});
