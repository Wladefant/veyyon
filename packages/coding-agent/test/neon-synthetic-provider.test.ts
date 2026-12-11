import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { AuthStorage } from "@veyyon/ai/auth-storage";
import { ModelRegistry } from "@veyyon/coding-agent/config/model-registry";
import { Settings } from "@veyyon/coding-agent/config/settings";
import { createAgentSession } from "@veyyon/coding-agent/sdk";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import { TempDir } from "@veyyon/utils";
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
			const chunk = {
				modelVersion: MODEL,
				candidates: [{ content: { role: "model", parts: [{ text: "synthetic Neon answer" }] }, finishReason: "STOP" }],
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
});

afterEach(async () => {
	await issuer.stop(true);
	auth.close();
	temp.removeSync();
	if (previousEnv === undefined) delete process.env[ENV];
	else process.env[ENV] = previousEnv;
});

function optIn(overrides?: Record<string, string>): void {
	process.env[ENV] = JSON.stringify({ ...registration, ...overrides });
}

function login() {
	const cancel = new AbortController();
	const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(3_000)]);
	return auth.login(PROVIDER, {
		onAuth({ url }) {
			void fetch(url, { signal }).then(response => {
				if (!response.ok) cancel.abort(new Error("Synthetic authorization failed"));
			}).catch(error => cancel.abort(error));
		},
		onPrompt: async () => { throw new Error("Synthetic OAuth must not ask for a key or code"); },
		signal,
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
			expect(session.sessionManager.getEntries()).toEqual(expect.arrayContaining([
				expect.objectContaining({ type: "model_change", model: SELECTOR }),
				expect.objectContaining({ type: "message", message: expect.objectContaining({ provider: PROVIDER }) }),
			]));
			expect(inferenceRequests).toBe(1);
		} finally {
			await session.dispose();
		}
	});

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
