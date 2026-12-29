import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { Agent, AgentBusyError } from "@veyyon/agent-core";
import type { ApiKeyResolveContext, AssistantMessage, Context, ToolCall } from "@veyyon/ai";
import { unregisterCustomApis } from "@veyyon/ai/api-registry";
import { AuthStorage } from "@veyyon/ai/auth-storage";
import * as envApiKeyModule from "@veyyon/ai/env-api-key";
import { createMockModel, type MockResponse, registerMockApi } from "@veyyon/ai/providers/mock";
import * as aiStream from "@veyyon/ai/stream";
import { AssistantMessageEventStream } from "@veyyon/ai/utils/event-stream";
import { emptyUsage, getBundledModel } from "@veyyon/catalog/models";
import { ModelRegistry } from "@veyyon/coding-agent/config/model-registry";
import { Settings } from "@veyyon/coding-agent/config/settings";
import { AgentSession } from "@veyyon/coding-agent/session/agent-session";
import type { AgentSessionEvent } from "@veyyon/coding-agent/session/agent-session-types";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import { TempDir } from "@veyyon/utils";
import { requireBundledModel } from "../../agent/test/helpers";

type AutoRetryEndEvent = Extract<AgentSessionEvent, { type: "auto_retry_end" }>;
type AutoRetryStartEvent = Extract<AgentSessionEvent, { type: "auto_retry_start" }>;

const RETRY_CAP_MOCK_API_SOURCE = "agent-session-retry-cap-test";

function lastAssistant(session: AgentSession): AssistantMessage {
	const message = session.agent.state.messages.at(-1);
	if (message?.role !== "assistant") {
		throw new Error("Expected trailing assistant message");
	}
	return message as AssistantMessage;
}

function resolveInitialApiKey(
	apiKey: string | ((ctx: ApiKeyResolveContext) => string | Promise<string | undefined> | undefined) | undefined,
): string {
	const resolved = typeof apiKey === "function" ? apiKey({ lastChance: false, error: undefined }) : apiKey;
	if (typeof resolved !== "string") {
		throw new Error("Expected API key to be resolved before streaming");
	}
	return resolved;
}

/**
 * Contract: when the provider asks us to wait longer than `retry.maxDelayMs`
 * and we have no credential/model fallback to switch to, the auto-retry
 * loop MUST fail fast — preserving the terminal error message in agent
 * state and skipping the long sleep entirely.
 *
 * Without this defense, an Anthropic `429 rate_limit_error` with
 * `retry-after-ms=11180000` (≈3 hours) pinned an agent in the retry
 * sleep, leaving the parent task tool stuck on the review phase for hours
 * (see GitHub issue #607).
 */
describe("AgentSession retry delay cap", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-retry-cap-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		// A live env var now overrides a stored static api_key; these tests rotate stored Anthropic
		// credentials, so neutralize env resolution (ignores every provider's ambient env key).
		vi.spyOn(envApiKeyModule, "getEnvApiKey").mockReturnValue(undefined);
		authStorage.setRuntimeApiKey("anthropic", "anthropic-test-key");
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
	});

	afterEach(async () => {
		if (session) {
			await session.dispose();
			session = undefined;
		}
		unregisterCustomApis(RETRY_CAP_MOCK_API_SOURCE);
		vi.restoreAllMocks();
		authStorage.close();
		tempDir.removeSync();
	});

	/**
	 * Re-create the storage and the registry with account movement ON, and return the storage so a
	 * test reads the same instance the registry holds.
	 *
	 * `AuthStorageOptions.loadBalancing` defaults to OFF, matching the `accounts.loadBalancing`
	 * setting: off means a session waits out the window of the account it was told to use instead of
	 * spending a sibling nobody offered. The three tests that call this are ABOUT the move between
	 * siblings, so they have to ask for it; a rotation assertion resting on an ambient default is
	 * describing whatever the default happens to be, not the behavior it names.
	 */
	async function withAccountMovement(): Promise<AuthStorage> {
		authStorage.close();
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "balanced-auth.db"), { loadBalancing: true });
		authStorage.setRuntimeApiKey("anthropic", "anthropic-test-key");
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
		return authStorage;
	}

	it("bails immediately when retry-after exceeds retry.maxDelayMs", async () => {
		const model = requireBundledModel("anthropic", "claude-sonnet-4-5");

		// 11.18M ms == ~3.1 hours, matching the report on the original incident.
		const rateLimitError =
			'429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."}} retry-after-ms=11180000';

		const mock = createMockModel({ handler: () => ({ throw: rateLimitError }) });
		const requestedModels: string[] = [];
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			streamFn: (requestedModel, context, options) => {
				requestedModels.push(`${requestedModel.provider}/${requestedModel.id}`);
				return mock.stream(requestedModel, context, options);
			},
		});

		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.maxDelayMs": 100,
		});
		settings.setDefaultModel(`${model.provider}/${model.id}`);

		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
		});

		// Spy after construction so the constructor's no-op work isn't intercepted.
		const waitSpy = vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const retryStartEvents: AutoRetryStartEvent[] = [];
		const retryEndEvents: AutoRetryEndEvent[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start") retryStartEvents.push(event);
			if (event.type === "auto_retry_end") retryEndEvents.push(event);
		});

		await session.prompt("Trigger rate limit with long retry-after");
		await session.waitForIdle();

		// Only one model call: the auto-retry MUST NOT loop into a fresh attempt
		// because the cap fired before scheduler.wait was even reached.
		expect(requestedModels).toEqual([`${model.provider}/${model.id}`]);
		expect(retryStartEvents).toHaveLength(0);
		expect(retryEndEvents).toHaveLength(1);
		expect(retryEndEvents[0]).toMatchObject({ success: false });
		expect(retryEndEvents[0].finalError).toContain(
			"Provider requested a 3h6m wait, longer than retry.maxDelayMs (100ms)",
		);
		// No multi-hour (or any) sleep — the cap path skips scheduler.wait entirely.
		for (const call of waitSpy.mock.calls) {
			expect(call[0]).toBeLessThanOrEqual(100);
		}

		// The terminal error stays as the last assistant message so the caller
		// (interactive UI, parent task tool, SDK consumer) can act on it.
		const last = lastAssistant(session);
		expect(last.stopReason).toBe("error");
		expect(last.errorMessage).toContain("rate_limit_error");
		expect(session.isRetrying).toBe(false);
	});

	it("auto-retries OpenAI Responses stream_read_error instead of stopping the conversation", async () => {
		const model = requireBundledModel("openai", "gpt-5");
		authStorage.setRuntimeApiKey("openai", "openai-test-key");

		const mock = createMockModel({
			responses: [
				{ throw: "Error Code stream_read_error: stream_read_error" },
				{ content: ["recovered after stream read retry"], stopReason: "stop" },
			],
		});
		const agent = new Agent({
			getApiKey: requestedModel => `${requestedModel.provider}-test-key`,
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			streamFn: (requestedModel, context, options) => mock.stream(requestedModel, context, options),
		});

		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.maxDelayMs": 5_000,
			"retry.maxRetries": 1,
			"retry.modelFallback": false,
		});
		settings.setDefaultModel(`${model.provider}/${model.id}`);

		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
		});

		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const retryStartEvents: AutoRetryStartEvent[] = [];
		const retryEndEvents: AutoRetryEndEvent[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start") retryStartEvents.push(event);
			if (event.type === "auto_retry_end") retryEndEvents.push(event);
		});

		await session.prompt("Trigger stream read retry");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(2);
		expect(retryStartEvents).toHaveLength(1);
		expect(retryEndEvents).toHaveLength(1);
		expect(retryEndEvents[0]).toMatchObject({ success: true });
		const last = lastAssistant(session);
		expect(last.stopReason).toBe("stop");
		expect(last.content).toContainEqual({ type: "text", text: "recovered after stream read retry" });
	});

	it("rolls through four sibling credentials inside one AgentSession prompt before delay-cap retry", async () => {
		await withAccountMovement();
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		const fallbackModel = getBundledModel("openai", "gpt-5");
		if (!model || !fallbackModel) {
			throw new Error("Expected bundled primary and fallback test models to exist");
		}
		const providerSessionId = "retry-four-credential-session-3";

		registerMockApi(RETRY_CAP_MOCK_API_SOURCE);
		authStorage.removeRuntimeApiKey("anthropic");
		authStorage.setRuntimeApiKey("openai", "openai-fallback-key");
		await authStorage.set("anthropic", [
			{ type: "api_key", key: "anthropic-key-A" },
			{ type: "api_key", key: "anthropic-key-B" },
			{ type: "api_key", key: "anthropic-key-C" },
			{ type: "api_key", key: "anthropic-key-D" },
		]);

		const rateLimitError =
			'429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."}} retry-after-ms=11180000';
		const requestedKeys: string[] = [];
		const mock = createMockModel({
			id: model.id,
			provider: model.provider,
			handler: (_context, options) => {
				const apiKey = typeof options?.apiKey === "string" ? options.apiKey : undefined;
				if (!apiKey) {
					throw new Error("Expected streamSimple to pass a resolved string API key");
				}
				requestedKeys.push(apiKey);
				// Succeed only once the fourth distinct sibling is attempted; the
				// session-hash start index is arbitrary, so the repro must not pin
				// which credential comes first — only that all four are rolled through.
				return new Set(requestedKeys).size >= 4
					? { content: ["recovered on fourth credential"], stopReason: "stop" }
					: { throw: rateLimitError };
			},
		});
		const requestedModels: string[] = [];
		const agent = new Agent({
			getApiKey: model => modelRegistry.resolver(model, providerSessionId),
			sessionId: providerSessionId,
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			streamFn: (requestedModel, context, options) => {
				requestedModels.push(`${requestedModel.provider}/${requestedModel.id}`);
				return aiStream.streamSimple(mock.model, context, options);
			},
		});

		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 1,
			"retry.maxDelayMs": 1,
			"retry.maxRetries": 0,
			"retry.modelFallback": true,
			"retry.fallbackChains": {
				default: [`${fallbackModel.provider}/${fallbackModel.id}`],
			},
		});
		settings.setDefaultModel(`${model.provider}/${model.id}`);

		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
			providerSessionId,
		});

		const retryStartEvents: AutoRetryStartEvent[] = [];
		const retryEndEvents: AutoRetryEndEvent[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start") retryStartEvents.push(event);
			if (event.type === "auto_retry_end") retryEndEvents.push(event);
		});

		await session.prompt("Trigger account rate limit with long retry-after");
		await session.waitForIdle();

		expect(requestedModels).toEqual([`${model.provider}/${model.id}`]);
		expect(requestedKeys).toHaveLength(4);
		expect(new Set(requestedKeys).size).toBe(4);
		expect(mock.calls).toHaveLength(4);
		expect(retryStartEvents).toHaveLength(0);
		expect(retryEndEvents).toHaveLength(0);
		expect(session.model?.provider).toBe(model.provider);
		expect(session.model?.id).toBe(model.id);
		for (const call of mock.calls) {
			expect(call.context.messages.filter(message => message.role === "user")).toHaveLength(1);
		}
		expect(session.agent.state.messages.filter(message => message.role === "user")).toHaveLength(1);
		expect(
			session.agent.state.messages.some(
				message => message.role === "custom" && "customType" in message && message.customType === "irc:incoming",
			),
		).toBe(false);
		const last = lastAssistant(session);
		expect(last.stopReason).toBe("stop");
		expect(last.content).toContainEqual({ type: "text", text: "recovered on fourth credential" });
	});

	// The mocked boundary is the provider stream, after its own reconnect ladder.
	// A Codex close after reasoning can still be safe for the session to replay.
	const codexClose = (code: number): MockResponse => ({
		content: [{ type: "thinking", thinking: "Reasoning before the disconnect" }],
		stopReason: "error",
		errorMessage: `websocket closed (${code})`,
	});
	const recovered: MockResponse = { content: ["Recovered"] };

	it.each([
		{ name: "1000", responses: [codexClose(1000), recovered], order: ["primary", "primary"] },
		{ name: "1006", responses: [codexClose(1006), recovered], order: ["primary", "primary"] },
		{ name: "1012", responses: [codexClose(1012), recovered], order: ["primary", "primary"] },
		{
			name: "repeated eligible closes exhaust primary retries before fallback",
			responses: [codexClose(1006), codexClose(1012), codexClose(1006), recovered],
			order: ["primary", "primary", "primary", "fallback"],
		},
		{
			name: "a policy close uses fallback",
			responses: [codexClose(1008), recovered],
			order: ["primary", "fallback"],
		},
		{
			name: "another provider keeps its primary on a transient close",
			responses: [codexClose(1006), recovered],
			order: ["primary", "primary"],
			otherProvider: true,
		},
		{
			name: "zero retry budget uses fallback",
			responses: [codexClose(1006), recovered],
			order: ["primary", "fallback"],
			maxRetries: 0,
		},
		{
			name: "a first retry beyond the delay cap uses fallback",
			responses: [codexClose(1006), recovered],
			order: ["primary", "fallback"],
			baseDelayMs: 2000,
			maxDelayMs: 1000,
		},
		{
			name: "visible output blocks replay",
			responses: [{ ...codexClose(1006), content: ["Already shown"] }],
			order: ["primary"],
		},
	])(
		"handles Codex WebSocket failure: $name",
		async ({ responses, order, otherProvider, maxRetries, baseDelayMs, maxDelayMs }) => {
			const primary = otherProvider
				? requireBundledModel("openai", "gpt-5")
				: requireBundledModel("openai-codex", "gpt-5.6-sol");
			const fallback = requireBundledModel("openai-codex", "gpt-5.5");
			authStorage.setRuntimeApiKey("openai", "openai-test-key");
			authStorage.setRuntimeApiKey("openai-codex", "codex-test-key");
			const selector = `${primary.provider}/${primary.id}`;
			const fallbackSelector = `${fallback.provider}/${fallback.id}`;
			const requested: string[] = [];
			const mock = createMockModel({ responses });
			const agent = new Agent({
				initialState: { model: primary, systemPrompt: ["Test"], tools: [], messages: [] },
				streamFn: (model, context, options) => {
					requested.push(`${model.provider}/${model.id}`);
					return mock.stream(model, context, options);
				},
			});
			const settings = Settings.isolated({
				"compaction.enabled": false,
				"retry.enabled": true,
				"retry.baseDelayMs": baseDelayMs ?? 1,
				"retry.maxDelayMs": maxDelayMs ?? 100,
				"retry.maxRetries": maxRetries ?? 2,
				"retry.modelFallback": true,
				"retry.fallbackChains": { default: [fallbackSelector] },
			});
			settings.setDefaultModel(selector);
			session = new AgentSession({ agent, sessionManager: SessionManager.inMemory(), settings, modelRegistry });

			await session.prompt("Answer after a transient failure");
			await session.waitForIdle();

			expect(requested).toEqual(order.map(target => (target === "primary" ? selector : fallbackSelector)));
			const final = lastAssistant(session);
			if (order.length === 1) {
				expect(final.stopReason).toBe("error");
				expect(final.content).toContainEqual({ type: "text", text: "Already shown" });
			} else {
				expect(final.stopReason).toBe("stop");
				expect(final.content).toContainEqual({ type: "text", text: "Recovered" });
			}
		},
	);

	it("switches same-provider credentials before model fallback on ChatGPT usage limits", async () => {
		await withAccountMovement();
		const primaryModel = getBundledModel("anthropic", "claude-sonnet-4-5");
		const fallbackModel = getBundledModel("openai", "gpt-5.5");
		if (!primaryModel || !fallbackModel) {
			throw new Error("Expected bundled primary and fallback test models to exist");
		}

		authStorage.removeRuntimeApiKey("anthropic");
		authStorage.setRuntimeApiKey("openai", "openai-fallback-key");
		await authStorage.set("anthropic", [
			{ type: "api_key", key: "anthropic-key-1" },
			{ type: "api_key", key: "anthropic-key-2" },
		]);

		const usageLimitError = "Error: You have hit your ChatGPT usage limit (k12 plan). Try again in ~231 min.";
		const mock = createMockModel();
		const requestedModels: string[] = [];
		const requestedKeys: string[] = [];
		let agent!: Agent;
		agent = new Agent({
			getApiKey: model => modelRegistry.resolver(model, agent.sessionId),
			initialState: {
				model: primaryModel,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			streamFn: (requestedModel, context, options) => {
				requestedModels.push(`${requestedModel.provider}/${requestedModel.id}`);
				const apiKey = resolveInitialApiKey(options?.apiKey);
				requestedKeys.push(apiKey);
				if (requestedKeys.length === 1) {
					mock.push({ throw: usageLimitError });
				} else {
					mock.push({ content: ["recovered after sibling account"] });
				}
				return mock.stream(requestedModel, context, options);
			},
		});

		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.maxDelayMs": 100,
			"retry.maxRetries": 1,
			"retry.modelFallback": true,
			"retry.fallbackChains": {
				default: [`${fallbackModel.provider}/${fallbackModel.id}`],
			},
		});
		settings.setDefaultModel(`${primaryModel.provider}/${primaryModel.id}`);

		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
		});

		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		await session.prompt("Trigger k12 usage limit");
		await session.waitForIdle();

		expect(requestedModels).toEqual([
			`${primaryModel.provider}/${primaryModel.id}`,
			`${primaryModel.provider}/${primaryModel.id}`,
		]);
		expect([...requestedKeys].sort()).toEqual(["anthropic-key-1", "anthropic-key-2"]);
		const last = lastAssistant(session);
		expect(last.stopReason).toBe("stop");
		expect(last.content).toContainEqual({ type: "text", text: "recovered after sibling account" });
	});

	it("waits for the earliest sibling unblock instead of failing the delay cap", async () => {
		await withAccountMovement();
		// Regression: with every sibling credential momentarily blocked (e.g. a
		// short post-401 or usage-probe block), a usage-limit 429 with a
		// multi-hour retry-after used to adopt the full provider wait and trip
		// the fail-fast cap ("gave up after 1 attempt") — even though a sibling
		// would have been usable seconds later. The retry delay must track the
		// earliest sibling unblock, not the provider window.
		const model = requireBundledModel("anthropic", "claude-sonnet-4-5");

		authStorage.removeRuntimeApiKey("anthropic");
		await authStorage.set("anthropic", [
			{ type: "api_key", key: "anthropic-key-1" },
			{ type: "api_key", key: "anthropic-key-2" },
		]);

		// Another session holds one credential and parks it for 2s — the test
		// session lands on the sibling.
		await modelRegistry.getApiKeyForProvider("anthropic", "other-session");
		const blocked = await authStorage.markUsageLimitReached("anthropic", "other-session", { retryAfterMs: 2_000 });
		expect(blocked.switched).toBe(true);

		const rateLimitError =
			'429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."}} retry-after-ms=11180000';
		const mock = createMockModel();
		let attempts = 0;
		let agent!: Agent;
		agent = new Agent({
			getApiKey: model => modelRegistry.resolver(model, agent.sessionId),
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			streamFn: (requestedModel, context, options) => {
				attempts += 1;
				mock.push(attempts === 1 ? { throw: rateLimitError } : { content: ["recovered after sibling unblock"] });
				return mock.stream(requestedModel, context, options);
			},
		});

		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.maxDelayMs": 5_000,
			"retry.maxRetries": 1,
		});
		settings.setDefaultModel(`${model.provider}/${model.id}`);

		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
		});

		const waitSpy = vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const retryStartEvents: AutoRetryStartEvent[] = [];
		const retryEndEvents: AutoRetryEndEvent[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start") retryStartEvents.push(event);
			if (event.type === "auto_retry_end") retryEndEvents.push(event);
		});

		await session.prompt("Trigger account rate limit while the sibling is briefly blocked");
		await session.waitForIdle();

		expect(attempts).toBe(2);
		expect(retryStartEvents).toHaveLength(1);
		// ~2s sibling block + 1s buffer — NOT the provider's 11180s window and
		// NOT the fail-fast bail (which would emit zero start events).
		expect(retryStartEvents[0].delayMs).toBeGreaterThanOrEqual(1_000);
		expect(retryStartEvents[0].delayMs).toBeLessThanOrEqual(3_000);
		expect(retryEndEvents).toHaveLength(1);
		expect(retryEndEvents[0]).toMatchObject({ success: true, attempt: 1 });
		for (const call of waitSpy.mock.calls) {
			expect(call[0]).toBeLessThanOrEqual(5_000);
		}
		const last = lastAssistant(session);
		expect(last.stopReason).toBe("stop");
		expect(last.content).toContainEqual({ type: "text", text: "recovered after sibling unblock" });
	});

	it("still retries normally when the delay is under retry.maxDelayMs", async () => {
		// Sanity check: a small retry-after MUST still go through the retry
		// loop so we don't regress the existing transient-error recovery.
		const model = requireBundledModel("anthropic", "claude-sonnet-4-5");

		const mock = createMockModel({
			responses: [
				{ throw: "503 service unavailable: overloaded_error retry-after-ms=50" },
				{ content: ["recovered after short backoff"] },
			],
		});
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			streamFn: mock.stream,
		});

		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.maxDelayMs": 5_000,
		});
		settings.setDefaultModel(`${model.provider}/${model.id}`);

		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
		});

		const waitSpy = vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const retryStartEvents: AutoRetryStartEvent[] = [];
		const retryEndEvents: AutoRetryEndEvent[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start") retryStartEvents.push(event);
			if (event.type === "auto_retry_end") retryEndEvents.push(event);
		});

		await session.prompt("Trigger transient with short retry-after");
		await session.waitForIdle();

		expect(retryStartEvents).toHaveLength(1);
		expect(retryStartEvents[0].delayMs).toBeLessThanOrEqual(5_000);
		expect(retryEndEvents).toHaveLength(1);
		expect(retryEndEvents[0]).toMatchObject({ success: true });
		expect(waitSpy).toHaveBeenCalled();
		const last = lastAssistant(session);
		expect(last.stopReason).toBe("stop");
	});

	/**
	 * A transport that dies after streaming a complete tool call has applied
	 * nothing: the agent loop reaches `tool.execute()` only on the runnable-stop
	 * branch, so an `error` stop pairs every retained call with a never-ran
	 * placeholder. Retrying it replays a batch where no side effect happened,
	 * which is the difference between a transport fault and a dead turn.
	 *
	 * The unsafe half is the row below: a call answered by a result that is not a
	 * never-ran placeholder ran by definition, and replaying it could double-apply
	 * the write.
	 */
	it("retries a timeout that killed a complete write tool call before it ran", async () => {
		const model = requireBundledModel("anthropic", "claude-sonnet-4-5");

		let streamCalls = 0;
		const requestContexts: Context[] = [];
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			streamFn: (requestedModel, context) => {
				streamCalls += 1;
				requestContexts.push(context);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					const partial: AssistantMessage = {
						role: "assistant",
						content: [],
						api: requestedModel.api,
						provider: requestedModel.provider,
						model: requestedModel.id,
						usage: emptyUsage(),
						stopReason: "stop",
						timestamp: Date.now(),
					};
					const toolCall: ToolCall = {
						type: "toolCall",
						id: `tc-write-${streamCalls}`,
						name: "write",
						arguments: { path: "doc/report.md", content: "large report chunk" },
					};
					partial.content.push(toolCall);
					stream.push({ type: "start", partial });
					stream.push({ type: "toolcall_start", contentIndex: 0, partial });
					stream.push({
						type: "toolcall_delta",
						contentIndex: 0,
						delta: JSON.stringify(toolCall.arguments),
						partial,
					});
					stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial });
					stream.push({
						type: "error",
						reason: "error",
						error: {
							...partial,
							stopReason: "error",
							errorMessage: "The operation timed out.",
							duration: 1000,
						},
					});
				});
				return stream;
			},
		});

		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.maxDelayMs": 5_000,
			"retry.maxRetries": 1,
		});
		settings.setDefaultModel(`${model.provider}/${model.id}`);

		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
		});

		const retryStartEvents: AutoRetryStartEvent[] = [];
		const retryEndEvents: AutoRetryEndEvent[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start") retryStartEvents.push(event);
			if (event.type === "auto_retry_end") retryEndEvents.push(event);
		});

		await session.prompt("Write a large report");
		await session.waitForIdle();

		// One retry, then the cap: the second death is final.
		expect(streamCalls).toBe(2);
		expect(retryStartEvents).toHaveLength(1);
		expect(retryEndEvents).toHaveLength(1);
		// The retry replays the prompt, not the dead turn. That turn sits behind
		// the never-ran placeholder the loop pairs with its call, so it is found
		// past the placeholder and both leave the replayed context together. The
		// provider conversion renames call ids, so the replay is read by role and
		// the agent's own context by id.
		expect((requestContexts[1]?.messages ?? []).map(message => message.role)).toEqual(["user"]);
		const deadCallIds = session.agent.state.messages.flatMap(message =>
			message.role === "assistant"
				? message.content.flatMap(block => (block.type === "toolCall" ? [block.id] : []))
				: message.role === "toolResult"
					? [message.toolCallId]
					: [],
		);
		expect(deadCallIds).toEqual(["tc-write-2", "tc-write-2"]);
		const lastError = [...session.agent.state.messages]
			.reverse()
			.find((message): message is AssistantMessage => message.role === "assistant");
		expect(lastError?.stopReason).toBe("error");
		expect(lastError?.errorMessage).toBe("The operation timed out.");
	});

	it("continues, rather than replays, a timeout whose tool call already carries a real result", async () => {
		const model = requireBundledModel("anthropic", "claude-sonnet-4-5");

		let streamCalls = 0;
		const requestContexts: Context[] = [];
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			streamFn: (requestedModel, context) => {
				streamCalls += 1;
				requestContexts.push(context);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					const partial: AssistantMessage = {
						role: "assistant",
						content: [],
						api: requestedModel.api,
						provider: requestedModel.provider,
						model: requestedModel.id,
						usage: emptyUsage(),
						stopReason: "stop",
						timestamp: Date.now(),
					};
					if (streamCalls > 1) {
						const recovered = { type: "text" as const, text: "carried on from the write" };
						partial.content.push(recovered);
						stream.push({ type: "start", partial });
						stream.push({ type: "text_start", contentIndex: 0, partial });
						stream.push({ type: "text_delta", contentIndex: 0, delta: recovered.text, partial });
						stream.push({ type: "text_end", contentIndex: 0, content: recovered.text, partial });
						stream.push({
							type: "done",
							reason: "stop",
							message: { ...partial, stopReason: "stop", duration: 1000 },
						});
						return;
					}
					const toolCall: ToolCall = {
						type: "toolCall",
						id: "tc-write-ran",
						name: "write",
						arguments: { path: "doc/report.md", content: "large report chunk" },
					};
					partial.content.push(toolCall);
					stream.push({ type: "start", partial });
					stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial });
					stream.push({
						type: "error",
						reason: "error",
						error: {
							...partial,
							stopReason: "error",
							errorMessage: "The operation timed out.",
							duration: 1000,
						},
					});
				});
				return stream;
			},
		});

		// A result for the batch's call that is NOT a never-ran placeholder: the
		// write applied, so replaying the batch could apply it twice.
		agent.appendMessage({
			role: "toolResult",
			toolCallId: "tc-write-ran",
			toolName: "write",
			content: [{ type: "text", text: "wrote doc/report.md" }],
			isError: false,
			timestamp: Date.now(),
		});

		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.maxDelayMs": 5_000,
			"retry.maxRetries": 1,
		});
		settings.setDefaultModel(`${model.provider}/${model.id}`);

		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
		});

		const retryStartEvents: AutoRetryStartEvent[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start") retryStartEvents.push(event);
		});

		await session.prompt("Write a large report");
		await session.waitForIdle();

		// Two requests, and the second is a CONTINUATION, not a replay: a replay
		// could apply the write twice, so replay safety refuses the retry, but the
		// batch is fully answered and only the model's next step is missing. The
		// stream dying there is what Cursor's exec channel produces after its last
		// call returns, and ending the turn stopped the session dead.
		expect(streamCalls).toBe(2);
		expect(retryStartEvents.map(event => event.mode)).toEqual(["continue"]);
		expect(session.operatorNotices.all().map(notice => notice.source)).toContain("unreplayable-batch");
		// A retry discards the dead turn; a continuation sends it.
		const continued = requestContexts[1]?.messages ?? [];
		expect(
			continued.some(message => message.role === "assistant" && message.errorMessage === "The operation timed out."),
		).toBe(true);
		const last = [...session.agent.state.messages]
			.reverse()
			.find((message): message is AssistantMessage => message.role === "assistant");
		expect(last?.stopReason).toBe("stop");
	});

	it("retries a transient socket close after partial text and thinking", async () => {
		const model = requireBundledModel("anthropic", "claude-sonnet-4-5");

		let streamCalls = 0;
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			streamFn: requestedModel => {
				streamCalls += 1;
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					const partial: AssistantMessage = {
						role: "assistant",
						content: [],
						api: requestedModel.api,
						provider: requestedModel.provider,
						model: requestedModel.id,
						usage: emptyUsage(),
						stopReason: "stop",
						timestamp: Date.now(),
					};

					if (streamCalls === 1) {
						const thinking = { type: "thinking" as const, thinking: "partial thought" };
						// No visible text: a committed text block makes the failed turn
						// replay-unsafe (hasReplayUnsafeOutput), which would
						// correctly suppress this retry. The delay-cap contract under test
						// needs a replay-safe partial turn, so only thinking plus an
						// incomplete (never toolcall_end'd) tool call is emitted.
						const toolCall: ToolCall = {
							type: "toolCall",
							id: "tc-incomplete",
							name: "bash",
							arguments: { command: "bun probe-archive3.ts" },
						};
						partial.content.push(thinking, toolCall);
						stream.push({ type: "start", partial });
						stream.push({ type: "thinking_start", contentIndex: 0, partial });
						stream.push({ type: "thinking_delta", contentIndex: 0, delta: thinking.thinking, partial });
						stream.push({ type: "thinking_end", contentIndex: 0, content: thinking.thinking, partial });
						stream.push({ type: "toolcall_start", contentIndex: 1, partial });
						stream.push({
							type: "toolcall_delta",
							contentIndex: 1,
							delta: JSON.stringify(toolCall.arguments),
							partial,
						});
						stream.push({
							type: "error",
							reason: "error",
							error: {
								...partial,
								stopReason: "error",
								errorMessage:
									"The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()",
								duration: 1000,
							},
						});
						return;
					}

					const recovered = { type: "text" as const, text: "recovered after partial socket close" };
					partial.content.push(recovered);
					stream.push({ type: "start", partial });
					stream.push({ type: "text_start", contentIndex: 0, partial });
					stream.push({ type: "text_delta", contentIndex: 0, delta: recovered.text, partial });
					stream.push({ type: "text_end", contentIndex: 0, content: recovered.text, partial });
					stream.push({
						type: "done",
						reason: "stop",
						message: {
							...partial,
							stopReason: "stop",
							duration: 1000,
						},
					});
				});
				return stream;
			},
		});

		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.maxDelayMs": 5_000,
		});
		settings.setDefaultModel(`${model.provider}/${model.id}`);

		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
		});

		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const retryStartEvents: AutoRetryStartEvent[] = [];
		const retryEndEvents: AutoRetryEndEvent[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start") retryStartEvents.push(event);
			if (event.type === "auto_retry_end") retryEndEvents.push(event);
		});

		await session.prompt("Trigger partial socket close");
		await session.waitForIdle();

		expect(streamCalls).toBe(2);
		expect(retryStartEvents).toHaveLength(1);
		expect(retryEndEvents).toHaveLength(1);
		expect(retryEndEvents[0]).toMatchObject({ success: true });
		const last = lastAssistant(session);
		expect(last.stopReason).toBe("stop");
		expect(last.content).toContainEqual({ type: "text", text: "recovered after partial socket close" });
	});

	it("retries on Bun HTTP/2 stream reset errors", async () => {
		// Regression: Bun's fetch surfaces HTTP/2 RST_STREAM as `Error: HTTP2StreamReset
		// fetching "<url>". For more information, pass \`verbose: true\` ...`. The verbatim
		// message contains no "503", "overloaded", or "network error" hooks, so without the
		// dedicated HTTP2(StreamReset|RefusedStream|EnhanceYourCalm) carveout the assistant
		// turn fails terminally even though the underlying condition is transient.
		const model = requireBundledModel("anthropic", "claude-sonnet-4-5");

		const mock = createMockModel({
			responses: [
				{
					throw: 'HTTP2StreamReset fetching "https://chatgpt.com/backend-api/codex/responses". For more information, pass `verbose: true` in the second argument to fetch()',
				},
				{ content: ["recovered after stream reset"] },
			],
		});
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			streamFn: mock.stream,
		});

		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.maxDelayMs": 5_000,
		});
		settings.setDefaultModel(`${model.provider}/${model.id}`);

		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
		});

		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const retryStartEvents: AutoRetryStartEvent[] = [];
		const retryEndEvents: AutoRetryEndEvent[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start") retryStartEvents.push(event);
			if (event.type === "auto_retry_end") retryEndEvents.push(event);
		});

		await session.prompt("Trigger HTTP/2 stream reset");
		await session.waitForIdle();

		expect(retryStartEvents).toHaveLength(1);
		expect(retryEndEvents).toHaveLength(1);
		expect(retryEndEvents[0]).toMatchObject({ success: true });
		const last = lastAssistant(session);
		expect(last.stopReason).toBe("stop");
	});
	it("retries generic upstream_error gateway failures", async () => {
		const model = requireBundledModel("anthropic", "claude-sonnet-4-5");

		const mock = createMockModel({
			responses: [
				{ throw: "upstream_error: Upstream request failed" },
				{ content: ["recovered after generic gateway upstream error"] },
			],
		});
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			streamFn: mock.stream,
		});

		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.maxDelayMs": 5_000,
			"retry.maxRetries": 1,
		});
		settings.setDefaultModel(`${model.provider}/${model.id}`);

		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
		});

		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const retryStartEvents: AutoRetryStartEvent[] = [];
		const retryEndEvents: AutoRetryEndEvent[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start") retryStartEvents.push(event);
			if (event.type === "auto_retry_end") retryEndEvents.push(event);
		});

		await session.prompt("Trigger generic upstream_error");
		await session.waitForIdle();

		expect(retryStartEvents).toHaveLength(1);
		expect(retryEndEvents).toHaveLength(1);
		expect(retryEndEvents[0]).toMatchObject({ success: true, attempt: 1 });
		const last = lastAssistant(session);
		expect(last.stopReason).toBe("stop");
		expect(last.content).toContainEqual({ type: "text", text: "recovered after generic gateway upstream error" });
	});

	it("retries empty reasonless aborted turns", async () => {
		const model = requireBundledModel("anthropic", "claude-sonnet-4-5");

		const mock = createMockModel({
			responses: [
				{ stopReason: "aborted", errorMessage: "Request was aborted" },
				{ content: ["recovered after empty reasonless abort"] },
			],
		});
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			streamFn: mock.stream,
		});

		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.maxDelayMs": 5_000,
			"retry.maxRetries": 1,
			"retry.modelFallback": true,
		});
		settings.setDefaultModel(`${model.provider}/${model.id}`);

		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
		});

		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const retryStartEvents: AutoRetryStartEvent[] = [];
		const retryEndEvents: AutoRetryEndEvent[] = [];
		const fallbackEvents: Array<Extract<AgentSessionEvent, { type: "retry_fallback_applied" }>> = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start") retryStartEvents.push(event);
			if (event.type === "auto_retry_end") retryEndEvents.push(event);
			if (event.type === "retry_fallback_applied") fallbackEvents.push(event);
		});

		await session.prompt("Trigger empty aborted turn");
		await session.waitForIdle();

		expect(retryStartEvents).toHaveLength(1);
		expect(retryEndEvents).toHaveLength(1);
		expect(retryEndEvents[0]).toMatchObject({ success: true, attempt: 1 });
		expect(fallbackEvents).toHaveLength(0);
		const last = lastAssistant(session);
		expect(last.stopReason).toBe("stop");
		expect(last.content).toContainEqual({ type: "text", text: "recovered after empty reasonless abort" });
	});

	it("stops retrying after two consecutive generic aborts even when maxRetries is higher", async () => {
		const model = requireBundledModel("anthropic", "claude-sonnet-4-5");

		const mock = createMockModel({
			responses: [
				{ stopReason: "aborted", errorMessage: "Request was aborted" },
				{ stopReason: "aborted", errorMessage: "Request was aborted" },
				{ stopReason: "aborted", errorMessage: "Request was aborted" },
				{ content: ["unused success"] },
			],
		});
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			streamFn: mock.stream,
		});

		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.maxDelayMs": 5_000,
			"retry.maxRetries": 5,
			"retry.modelFallback": true,
		});
		settings.setDefaultModel(`${model.provider}/${model.id}`);

		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
		});

		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const retryStartEvents: AutoRetryStartEvent[] = [];
		const retryEndEvents: AutoRetryEndEvent[] = [];
		const fallbackEvents: Array<Extract<AgentSessionEvent, { type: "retry_fallback_applied" }>> = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start") retryStartEvents.push(event);
			if (event.type === "auto_retry_end") retryEndEvents.push(event);
			if (event.type === "retry_fallback_applied") fallbackEvents.push(event);
		});

		await session.prompt("Trigger consecutive generic aborts");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(3);
		expect(retryStartEvents).toHaveLength(2);
		expect(retryEndEvents).toHaveLength(1);
		expect(retryEndEvents[0]).toMatchObject({
			success: false,
			attempt: 2,
			finalError: "Request was aborted",
		});
		expect(fallbackEvents).toHaveLength(0);
		const last = lastAssistant(session);
		expect(last.stopReason).toBe("aborted");
		expect(last.errorMessage).toBe("Request was aborted");
		expect(session.isRetrying).toBe(false);
	});

	it("resets the consecutive generic abort streak on an intervening non-abort retryable error", async () => {
		const model = requireBundledModel("anthropic", "claude-sonnet-4-5");

		const mock = createMockModel({
			responses: [
				{ stopReason: "aborted", errorMessage: "Request was aborted" },
				{ stopReason: "aborted", errorMessage: "Request was aborted" },
				{ throw: "503 service unavailable: overloaded_error" },
				{ stopReason: "aborted", errorMessage: "Request was aborted" },
				{ stopReason: "aborted", errorMessage: "Request was aborted" },
				{ content: ["recovered after reset streak"] },
			],
		});
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			streamFn: mock.stream,
		});

		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.maxDelayMs": 5_000,
			"retry.maxRetries": 5,
		});
		settings.setDefaultModel(`${model.provider}/${model.id}`);

		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
		});

		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const retryStartEvents: AutoRetryStartEvent[] = [];
		const retryEndEvents: AutoRetryEndEvent[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start") retryStartEvents.push(event);
			if (event.type === "auto_retry_end") retryEndEvents.push(event);
		});

		await session.prompt("Trigger generic aborts separated by a 503");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(6);
		expect(retryStartEvents).toHaveLength(5);
		expect(retryEndEvents).toHaveLength(1);
		expect(retryEndEvents[0]).toMatchObject({ success: true, attempt: 5 });
		const last = lastAssistant(session);
		expect(last.stopReason).toBe("stop");
		expect(last.content).toContainEqual({ type: "text", text: "recovered after reset streak" });
	});

	it("resets the consecutive generic abort streak after recovery", async () => {
		const model = requireBundledModel("anthropic", "claude-sonnet-4-5");

		const mock = createMockModel({
			responses: [
				{ stopReason: "aborted", errorMessage: "Request was aborted" },
				{ stopReason: "aborted", errorMessage: "Request was aborted" },
				{ content: ["first recovery"] },
				{ stopReason: "aborted", errorMessage: "Request was aborted" },
				{ stopReason: "aborted", errorMessage: "Request was aborted" },
				{ content: ["second recovery"] },
			],
		});
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			streamFn: mock.stream,
		});

		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.maxDelayMs": 5_000,
			"retry.maxRetries": 5,
		});
		settings.setDefaultModel(`${model.provider}/${model.id}`);

		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
		});

		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const retryStartEvents: AutoRetryStartEvent[] = [];
		const retryEndEvents: AutoRetryEndEvent[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start") retryStartEvents.push(event);
			if (event.type === "auto_retry_end") retryEndEvents.push(event);
		});

		await session.prompt("First prompt with generic aborts");
		await session.waitForIdle();
		await session.prompt("Second prompt with generic aborts");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(6);
		expect(retryStartEvents).toHaveLength(4);
		expect(retryEndEvents).toHaveLength(2);
		expect(retryEndEvents[0]).toMatchObject({ success: true, attempt: 2 });
		expect(retryEndEvents[1]).toMatchObject({ success: true, attempt: 2 });
		const last = lastAssistant(session);
		expect(last.stopReason).toBe("stop");
		expect(last.content).toContainEqual({ type: "text", text: "second recovery" });
	});

	it("does not retry reasonless aborted turns that have partial content", async () => {
		const model = requireBundledModel("anthropic", "claude-sonnet-4-5");

		const mock = createMockModel({
			responses: [{ content: ["partial"], stopReason: "aborted", errorMessage: "Request was aborted" }],
		});
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			streamFn: mock.stream,
		});

		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.maxDelayMs": 5_000,
			"retry.maxRetries": 1,
		});
		settings.setDefaultModel(`${model.provider}/${model.id}`);

		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
		});

		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const retryStartEvents: AutoRetryStartEvent[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start") retryStartEvents.push(event);
		});

		await session.prompt("Trigger partial aborted turn");
		await session.waitForIdle();

		expect(retryStartEvents).toHaveLength(0);
		const last = lastAssistant(session);
		expect(last.stopReason).toBe("aborted");
		expect(last.content).toContainEqual({ type: "text", text: "partial" });
	});

	it("does not auto-retry empty reasonless aborts once the session is disposing", async () => {
		const model = requireBundledModel("anthropic", "claude-sonnet-4-5");

		// A dispose-driven abort produces the same empty/reason-less shape as a
		// transient provider abort. It MUST settle the turn instead of entering
		// auto-retry: a retry here schedules a continuation that the disposed guard
		// skips without resolving #retryPromise, hanging prompt() during shutdown.
		const mock = createMockModel({
			responses: [
				{ stopReason: "aborted", errorMessage: "Request was aborted" },
				{ content: ["should not be reached after dispose"] },
			],
		});
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			streamFn: mock.stream,
		});

		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.maxDelayMs": 5_000,
			"retry.maxRetries": 1,
		});
		settings.setDefaultModel(`${model.provider}/${model.id}`);

		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
		});

		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const retryStartEvents: AutoRetryStartEvent[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start") retryStartEvents.push(event);
		});

		// Enter the disposing window before the empty abort lands. Without the
		// #isDisposed guard this prompt would hang on an orphaned retry promise.
		session.beginDispose();
		await session.prompt("Trigger empty aborted turn while disposing");
		await session.waitForIdle();

		expect(retryStartEvents).toHaveLength(0);
		// No retry continuation fired, so the second scripted response is untouched.
		expect(mock.calls).toHaveLength(1);
		const last = lastAssistant(session);
		expect(last.stopReason).toBe("aborted");
	});

	it.each(["disposal during credential lookup", "prompt during abort cleanup"])(
		"does not start a provider request after %s",
		async scenario => {
			const model = requireBundledModel("anthropic", "claude-sonnet-4-5");
			const mock = createMockModel({ responses: [{ content: ["unexpected provider request"] }] });
			const agent = new Agent({
				getApiKey: () => "anthropic-test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
				streamFn: mock.stream,
			});
			const settings = Settings.isolated({ "compaction.enabled": false });
			settings.setDefaultModel(`${model.provider}/${model.id}`);
			session = new AgentSession({ agent, sessionManager: SessionManager.inMemory(), settings, modelRegistry });

			const blocked = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			if (scenario === "disposal during credential lookup") {
				vi.spyOn(modelRegistry, "getApiKey").mockImplementationOnce(async () => {
					blocked.resolve();
					await release.promise;
					return "anthropic-test-key";
				});
				const prompt = session.prompt("Do not start this turn");
				await blocked.promise;
				session.beginDispose();
				release.resolve();
				await prompt;
			} else {
				vi.spyOn(agent, "waitForIdle").mockImplementationOnce(() => {
					blocked.resolve();
					return release.promise;
				});
				const abort = session.abort();
				try {
					await blocked.promise;
					await expect(session.prompt("Do not start this turn")).rejects.toBeInstanceOf(AgentBusyError);
				} finally {
					release.resolve();
					await abort;
				}
			}
			expect(mock.calls).toHaveLength(0);
		},
	);

	it("defaults 502 auto-retry to ten capped backoff attempts", async () => {
		const model = requireBundledModel("anthropic", "claude-sonnet-4-5");

		const mock = createMockModel();
		let attempts = 0;
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			streamFn: (requestedModel, context, options) => {
				attempts += 1;
				mock.push(
					attempts <= 10
						? { throw: "502 Bad Gateway upstream_error" }
						: { content: ["recovered after default 502 retry budget"] },
				);
				return mock.stream(requestedModel, context, options);
			},
		});

		const settings = Settings.isolated({ "compaction.enabled": false });
		settings.setDefaultModel(`${model.provider}/${model.id}`);

		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
		});

		vi.spyOn(Math, "random").mockReturnValue(0);
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const retryStartEvents: AutoRetryStartEvent[] = [];
		const retryEndEvents: AutoRetryEndEvent[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start") retryStartEvents.push(event);
			if (event.type === "auto_retry_end") retryEndEvents.push(event);
		});

		await session.prompt("Trigger repeated 502s");
		await session.waitForIdle();

		expect(attempts).toBe(11);
		expect(retryStartEvents).toHaveLength(10);
		expect(retryStartEvents.map(event => event.maxAttempts)).toEqual(new Array(10).fill(10));
		expect(retryStartEvents.map(event => event.delayMs)).toEqual([
			500, 1000, 2000, 4000, 8000, 8000, 8000, 8000, 8000, 8000,
		]);
		expect(retryEndEvents).toHaveLength(1);
		expect(retryEndEvents[0]).toMatchObject({ success: true, attempt: 10 });
		const last = lastAssistant(session);
		expect(last.stopReason).toBe("stop");
		expect(last.content).toContainEqual({ type: "text", text: "recovered after default 502 retry budget" });
	});

	it("caps repeated OpenRouter stream closes after streamed thinking at one retry", async () => {
		const model = requireBundledModel("openrouter", "~google/gemini-flash-latest");
		authStorage.setRuntimeApiKey("openrouter", "openrouter-test-key");

		const mock = createMockModel({
			provider: "openrouter",
			responses: [
				{
					content: [{ type: "thinking", thinking: "reasoning attempt 1" }],
					stopReason: "error",
					errorMessage: "server_error: stream closed with reason: error",
				},
				{
					content: [{ type: "thinking", thinking: "reasoning attempt 2" }],
					stopReason: "error",
					errorMessage: "server_error: stream closed with reason: error",
				},
				{ content: ["must remain unused"] },
			],
		});
		const agent = new Agent({
			getApiKey: requestedModel => `${requestedModel.provider}-test-key`,
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			streamFn: (requestedModel, context, options) => mock.stream(requestedModel, context, options),
		});

		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.maxRetries": 10,
			"retry.modelFallback": false,
		});
		settings.setDefaultModel(`${model.provider}/${model.id}`);
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
		});

		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const retryStartEvents: AutoRetryStartEvent[] = [];
		const retryEndEvents: AutoRetryEndEvent[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start") retryStartEvents.push(event);
			if (event.type === "auto_retry_end") retryEndEvents.push(event);
		});

		await session.prompt("Trigger OpenRouter reasoning transition failure");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(2);
		expect(retryStartEvents).toHaveLength(1);
		expect(retryStartEvents[0]).toMatchObject({ attempt: 1, maxAttempts: 1 });
		expect(retryEndEvents).toHaveLength(1);
		expect(retryEndEvents[0]).toMatchObject({ success: false, attempt: 1 });
		expect(lastAssistant(session).errorMessage).toBe("server_error: stream closed with reason: error");
		expect(session.isRetrying).toBe(false);
	});

	it("performs zero retries for OpenRouter thinking stream closes when retry.maxRetries is 0", async () => {
		const model = requireBundledModel("openrouter", "~google/gemini-flash-latest");
		authStorage.setRuntimeApiKey("openrouter", "openrouter-test-key");

		const mock = createMockModel({
			provider: "openrouter",
			responses: [
				{
					content: [{ type: "thinking", thinking: "reasoning attempt 1" }],
					stopReason: "error",
					errorMessage: "server_error: stream closed with reason: error",
				},
				{ content: ["must remain unused"] },
			],
		});
		const agent = new Agent({
			getApiKey: requestedModel => `${requestedModel.provider}-test-key`,
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			streamFn: (requestedModel, context, options) => mock.stream(requestedModel, context, options),
		});

		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.maxRetries": 0,
			"retry.modelFallback": false,
		});
		settings.setDefaultModel(`${model.provider}/${model.id}`);
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
		});

		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const retryStartEvents: AutoRetryStartEvent[] = [];
		const retryEndEvents: AutoRetryEndEvent[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start") retryStartEvents.push(event);
			if (event.type === "auto_retry_end") retryEndEvents.push(event);
		});

		await session.prompt("Trigger OpenRouter reasoning transition failure with zero budget");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(1);
		expect(retryStartEvents).toHaveLength(0);
		expect(retryEndEvents).toHaveLength(1);
		expect(retryEndEvents[0]).toMatchObject({ success: false, attempt: 0 });
		expect(lastAssistant(session).errorMessage).toBe("server_error: stream closed with reason: error");
		expect(session.isRetrying).toBe(false);
	});

	it.each([
		{ label: "whitespace-only thinking", content: [{ type: "thinking" as const, thinking: "   \n\t  " }] },
		{ label: "no thinking content", content: [] },
	])("preserves full retry.maxRetries for OpenRouter stream closes with $label", async ({ content }) => {
		const model = requireBundledModel("openrouter", "~google/gemini-flash-latest");
		authStorage.setRuntimeApiKey("openrouter", "openrouter-test-key");

		const mock = createMockModel({
			provider: "openrouter",
			responses: [
				{
					content,
					stopReason: "error",
					errorMessage: "server_error: stream closed with reason: error",
				},
				{
					content,
					stopReason: "error",
					errorMessage: "server_error: stream closed with reason: error",
				},
				{
					content,
					stopReason: "error",
					errorMessage: "server_error: stream closed with reason: error",
				},
				{ content: ["recovered on third retry"] },
			],
		});
		const agent = new Agent({
			getApiKey: requestedModel => `${requestedModel.provider}-test-key`,
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			streamFn: (requestedModel, context, options) => mock.stream(requestedModel, context, options),
		});

		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.maxRetries": 3,
			"retry.modelFallback": false,
		});
		settings.setDefaultModel(`${model.provider}/${model.id}`);
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
		});

		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const retryStartEvents: AutoRetryStartEvent[] = [];
		const retryEndEvents: AutoRetryEndEvent[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start") retryStartEvents.push(event);
			if (event.type === "auto_retry_end") retryEndEvents.push(event);
		});

		await session.prompt("Trigger OpenRouter stream close without non-empty thinking");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(4);
		expect(retryStartEvents).toHaveLength(3);
		expect(retryStartEvents.map(event => event.maxAttempts)).toEqual([3, 3, 3]);
		expect(retryEndEvents).toHaveLength(1);
		expect(retryEndEvents[0]).toMatchObject({ success: true, attempt: 3 });
		expect(lastAssistant(session).stopReason).toBe("stop");
		expect(lastAssistant(session).content).toContainEqual({ type: "text", text: "recovered on third retry" });
	});

	it("preserves full retry.maxRetries for non-OpenRouter stream closes after streamed thinking", async () => {
		const model = requireBundledModel("anthropic", "claude-sonnet-4-5");

		const mock = createMockModel({
			provider: "anthropic",
			responses: [
				{
					content: [{ type: "thinking", thinking: "reasoning attempt 1" }],
					stopReason: "error",
					errorMessage: "server_error: stream closed with reason: error",
				},
				{
					content: [{ type: "thinking", thinking: "reasoning attempt 2" }],
					stopReason: "error",
					errorMessage: "server_error: stream closed with reason: error",
				},
				{
					content: [{ type: "thinking", thinking: "reasoning attempt 3" }],
					stopReason: "error",
					errorMessage: "server_error: stream closed with reason: error",
				},
				{ content: ["recovered on third retry"] },
			],
		});
		const agent = new Agent({
			getApiKey: requestedModel => `${requestedModel.provider}-test-key`,
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			streamFn: (requestedModel, context, options) => mock.stream(requestedModel, context, options),
		});

		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.maxRetries": 3,
			"retry.modelFallback": false,
		});
		settings.setDefaultModel(`${model.provider}/${model.id}`);
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
		});

		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const retryStartEvents: AutoRetryStartEvent[] = [];
		const retryEndEvents: AutoRetryEndEvent[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start") retryStartEvents.push(event);
			if (event.type === "auto_retry_end") retryEndEvents.push(event);
		});

		await session.prompt("Trigger non-OpenRouter thinking stream close");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(4);
		expect(retryStartEvents).toHaveLength(3);
		expect(retryStartEvents.map(event => event.maxAttempts)).toEqual([3, 3, 3]);
		expect(retryEndEvents).toHaveLength(1);
		expect(retryEndEvents[0]).toMatchObject({ success: true, attempt: 3 });
		expect(lastAssistant(session).stopReason).toBe("stop");
		expect(lastAssistant(session).content).toContainEqual({ type: "text", text: "recovered on third retry" });
	});
});
