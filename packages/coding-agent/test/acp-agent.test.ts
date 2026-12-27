import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { setImmediate, setTimeout } from "node:timers/promises";
import {
	type AgentSideConnection,
	type Client,
	type ClientCapabilities,
	ClientSideConnection,
	type CreateElicitationRequest,
	type CreateElicitationResponse,
	ndJsonStream,
	type PromptRequest,
	type PromptResponse,
	RequestError,
	type RequestPermissionRequest,
	type RequestPermissionResponse,
	type SessionNotification,
} from "@agentclientprotocol/sdk";
import {
	zForkSessionResponse,
	zLoadSessionResponse,
	zNewSessionResponse,
	zPromptResponse,
	zResumeSessionResponse,
	zSessionNotification,
} from "@agentclientprotocol/sdk/dist/schema/zod.gen.js";
import { Agent, type AgentMessage, type AgentTool, type AgentToolContext } from "@veyyon/agent-core";
import type { Model } from "@veyyon/ai";
import { AuthStorage } from "@veyyon/ai/auth-storage";
import { AssistantMessageEventStream } from "@veyyon/ai/utils/event-stream";
import { buildModel } from "@veyyon/catalog/build";
import { Effort } from "@veyyon/catalog/effort";
import { emptyUsage, getBundledModel } from "@veyyon/catalog/models";
import { ModelRegistry } from "@veyyon/coding-agent/config/model-registry";
// One owner for how `/fast` names the state it changes, so this suite cannot drift
// from the command the way it did when the wording became "priority tier".
import { PRIORITY_TIER_COMMAND_LABEL } from "@veyyon/coding-agent/config/service-tier";
import { type SettingPath, Settings } from "@veyyon/coding-agent/config/settings";
import { ExtensionToolWrapper } from "@veyyon/coding-agent/extensibility/extensions/wrapper";
import { resolveLocalUrlToPath } from "@veyyon/coding-agent/internal-urls";
import { MCPManager } from "@veyyon/coding-agent/mcp/manager";
import type { RuntimeMCPConfig } from "@veyyon/coding-agent/mcp/runtime-config";
import {
	ACP_BOOTSTRAP_RACE_GUARD_MS,
	AcpAgent,
	createAcpExtensionUiContext,
} from "@veyyon/coding-agent/modes/acp/acp-agent";
import { createAcpConnection } from "@veyyon/coding-agent/modes/acp/acp-mode";
import type { PlanModeState } from "@veyyon/coding-agent/plan-mode/state";
import { createAgentSession } from "@veyyon/coding-agent/sdk";
import { AgentSession } from "@veyyon/coding-agent/session/agent-session";
import type { AgentSessionEvent } from "@veyyon/coding-agent/session/agent-session-types";
import {
	BACKGROUND_LIMIT_STOP_REASON,
	type BackgroundHandoff,
	BackgroundSessions,
} from "@veyyon/coding-agent/session/background-sessions";
import { convertToLlm, SILENT_ABORT_MARKER, USER_INTERRUPT_LABEL } from "@veyyon/coding-agent/session/messages";
import { DEFAULT_STT_MODEL_KEY, STT_MODEL_OPTIONS } from "@veyyon/coding-agent/speech/stt/models";
import {
	DEFAULT_TTS_LOCAL_MODEL_KEY,
	DEFAULT_TTS_VOICE,
	TTS_LOCAL_MODELS,
	TTS_LOCAL_VOICE_OPTIONS,
} from "@veyyon/coding-agent/speech/tts/models";
import { CONFIGURED_THINKING_LEVELS, configuredThinkingLevelsForModel } from "@veyyon/coding-agent/thinking";
import type { TodoPhase } from "@veyyon/coding-agent/tools/agent/todo";
import { AUTONOMY_DESCRIPTION, AUTONOMY_LABEL } from "@veyyon/coding-agent/tools/core/approval-modes";
import { bashApprovalDecision } from "@veyyon/coding-agent/tools/shell/bash";
import { coldFieldsOf } from "@veyyon/kernel/session/session-cold-payloads";
import type { SessionEntry } from "@veyyon/kernel/session/session-entries";
import { STREAM_LOAD_THRESHOLD_BYTES } from "@veyyon/kernel/session/session-loader";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import { MemorySessionStorage } from "@veyyon/kernel/session/session-storage";
import { setAgentDir, TempDir } from "@veyyon/utils";
import { type } from "arktype";
import type { z } from "zod/v4";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

/**
 * Validate an ACP wire payload against the external `@agentclientprotocol/sdk`
 * Zod schemas. Those schemas come from the ACP protocol SDK (external boundary)
 * and cannot be expressed as ArkType, so they stay on Zod and are validated via
 * `.safeParse` directly rather than through the ArkType-only `expectAcpStructure`
 * helper in `./helpers/acp-schema`.
 */
async function appendOutOfBandEntries(
	file: string,
	cwd: string,
	write: (manager: SessionManager) => void,
): Promise<void> {
	const existing = await fsp.readFile(file, "utf8");
	const storage = new MemorySessionStorage();
	storage.writeTextSync(file, existing);
	const scratch = await SessionManager.open(file, cwd, storage, { suppressBreadcrumb: true });
	const beforeCount = scratch.getEntries().length;
	write(scratch);
	await scratch.flush();
	const updated = await storage.readText(file);
	await scratch.close();
	const oldLines = existing.split("\n").filter(line => line.length > 0);
	const newLines = updated.split("\n").filter(line => line.length > 0);
	const appended = newLines.slice(oldLines.length);
	if (appended.length < scratch.getEntries().length - beforeCount) {
		throw new Error("Expected out-of-band helper to serialize appended entries");
	}
	await fsp.appendFile(file, `${appended.join("\n")}\n`, "utf8");
}

function expectAcpStructure(schema: z.ZodType, value: unknown): void {
	const result = schema.safeParse(value);
	expect(result.success, result.success ? undefined : JSON.stringify(result.error.issues, null, 2)).toBe(true);
}

/**
 * The models an ACP client sees, each declaring the effort ladder its transport
 * exposes.
 *
 * The ladders are the point, not decoration. `reasoning: true` on its own means "this
 * model reasons and exposes no control over it": the catalog never fabricates a ladder
 * from a model id, so a spec without one makes every thinking level unsettable and
 * `setSessionConfigOption({ configId: "thinking" })` refuses with "none (this model
 * exposes no effort control)". Three cases below drive that surface, so the fixture has
 * to declare what a real thinking model declares.
 */
const TEST_MODELS: Model[] = [
	buildModel({
		id: "claude-sonnet-4-20250514",
		name: "Claude Sonnet",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://example.invalid",
		reasoning: true,
		thinking: { mode: "budget", efforts: [Effort.High, Effort.Max] },
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8_192,
	}),
	buildModel({
		id: "gpt-5.4",
		name: "GPT-5.4",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://example.invalid",
		reasoning: true,
		thinking: { mode: "effort", efforts: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh] },
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8_192,
	}),
];

function makeAssistantMessage(text: string, thinking?: string) {
	const content: Array<{ type: "text"; text: string } | { type: "thinking"; thinking: string }> = [
		{ type: "text", text },
	];
	if (thinking) {
		content.push({ type: "thinking" as const, thinking });
	}
	return {
		role: "assistant" as const,
		content,
		api: "anthropic-messages" as const,
		provider: "anthropic" as const,
		model: TEST_MODELS[0].id,
		usage: { ...emptyUsage(), input: 10, output: 5, cacheRead: 2, cacheWrite: 1, totalTokens: 18 },
		stopReason: "stop" as const,
		timestamp: Date.now(),
	};
}

class FakeAgentSession {
	sessionManager: SessionManager;
	sessionId: string;
	agent: { sessionId: string; waitForIdle: () => Promise<void>; appendMessage: (message: AgentMessage) => void };
	model: Model | undefined;
	thinkingLevel: string | undefined;
	customCommands: [] = [];
	extensionRunner = undefined;
	#streaming = false;
	#turnEnded = Promise.withResolvers<void>();
	#disposedSignal = Promise.withResolvers<void>();
	get isStreaming(): boolean {
		return this.#streaming;
	}
	set isStreaming(streaming: boolean) {
		if (streaming && !this.#streaming) this.#turnEnded = Promise.withResolvers<void>();
		if (!streaming) this.#turnEnded.resolve();
		this.#streaming = streaming;
	}
	/** Resolves once `dispose()` ran. */
	get whenDisposed(): Promise<void> {
		return this.#disposedSignal.promise;
	}
	queuedMessageCount = 0;
	systemPrompt = "system";
	disposed = false;
	fastMode = false;
	forcedToolChoice: string | undefined;
	get settings(): Settings {
		return Settings.instance;
	}
	promptCalls: string[] = [];
	customMessages: Array<{ customType: string; content: string; details?: unknown }> = [];
	customMessageOptions: Array<{ streamingBehavior?: "steer" | "followUp"; queueChipText?: string } | undefined> = [];
	skillsSettings = { enableSkillCommands: true };
	skills: Array<{ name: string; description: string; filePath: string; baseDir: string; source: string }> = [];
	planModeState: PlanModeState | undefined;
	waitForIdleCalls = 0;
	waitForIdleBlocker: (() => Promise<void>) | undefined;
	asyncJobDrain: ((options?: { timeoutMs?: number }) => Promise<boolean>) | undefined;
	#todoPhases: TodoPhase[] = [];
	#listeners = new Set<(event: AgentSessionEvent) => void>();

	constructor(
		cwd: string,
		private readonly models: Model[] = TEST_MODELS,
	) {
		this.sessionManager = SessionManager.create(cwd);
		this.sessionId = this.sessionManager.getSessionId();
		this.agent = {
			sessionId: this.sessionId,
			appendMessage: () => {},
			waitForIdle: async () => {
				await this.waitForIdle();
			},
		};
		this.model = models[0];
	}

	get sessionName(): string {
		return this.sessionManager.getHeader()?.title ?? `Session ${this.sessionId}`;
	}

	get modelRegistry(): { getApiKey: (model: Model) => Promise<string> } {
		return {
			getApiKey: async (_model: Model) => "test-key",
		};
	}

	getAvailableModels(): Model[] {
		return this.models;
	}

	getAvailableThinkingLevels(): ReadonlyArray<string> {
		return ["low", "medium", "high"];
	}

	setThinkingLevel(level: string | undefined): void {
		const isChanging = this.thinkingLevel !== level;
		this.thinkingLevel = level;
		if (isChanging) {
			for (const listener of this.#listeners) {
				listener({
					type: "thinking_level_changed",
					thinkingLevel: level,
				} as AgentSessionEvent);
			}
		}
	}

	getTodoPhases(): TodoPhase[] {
		return this.#todoPhases;
	}

	setTodoPhases(phases: TodoPhase[]): void {
		this.#todoPhases = phases;
	}

	setSlashCommands(_commands: unknown[]): void {
		// no-op for tests
	}

	async refreshExternalTurn(): Promise<readonly string[]> {
		return await this.sessionManager.refreshExternalTurn();
	}
	createDisplayMessageTransform(): (message: AgentMessage) => AgentMessage {
		return message => message;
	}
	buildDisplayMessagesForEntry(entry: SessionEntry): AgentMessage[] {
		return this.sessionManager
			.buildEntryContext(entry)
			.messages.filter(message => message.role !== "custom" || message.display);
	}
	async refreshSshTool(_options?: { activateIfAvailable?: boolean }): Promise<void> {}

	async setModel(model: Model): Promise<void> {
		this.model = model;
	}

	subscribe(listener: (event: AgentSessionEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	}

	listeners(): Array<(event: AgentSessionEvent) => void> {
		return [...this.#listeners];
	}

	async prompt(text: string): Promise<boolean> {
		this.promptCalls.push(text);
		this.isStreaming = true;
		this.sessionManager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
		const assistantMessage = makeAssistantMessage("pong");
		for (const listener of this.#listeners) {
			listener({
				type: "message_update",
				message: assistantMessage,
				assistantMessageEvent: { type: "text_delta", delta: "pong" },
			} as AgentSessionEvent);
		}
		this.sessionManager.appendMessage(assistantMessage);
		for (const listener of this.#listeners) {
			listener({
				type: "agent_end",
				messages: [assistantMessage],
			} as AgentSessionEvent);
		}
		this.isStreaming = false;
		return true;
	}

	async waitForIdle(): Promise<void> {
		this.waitForIdleCalls++;
		await this.waitForIdleBlocker?.();
	}

	/** Resolves when the running turn ends, at once when none runs, or when `signal` aborts. */
	async waitForQuiescence(signal?: AbortSignal): Promise<void> {
		if (!this.#streaming || signal?.aborted) return;
		const aborted = Promise.withResolvers<void>();
		signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
		await Promise.race([this.#turnEnded.promise, aborted.promise]);
	}

	async drainAsyncJobDeliveriesForAcp(options?: { timeoutMs?: number }): Promise<boolean> {
		return (await this.asyncJobDrain?.(options)) ?? false;
	}

	async abort(): Promise<void> {
		this.isStreaming = false;
	}

	async promptCustomMessage(
		message: { customType: string; content: string; details?: unknown },
		options?: { streamingBehavior?: "steer" | "followUp"; queueChipText?: string },
	): Promise<void> {
		this.customMessages.push(message);
		this.customMessageOptions.push(options);
		this.isStreaming = true;
		const assistantMessage = makeAssistantMessage("skill pong");
		for (const listener of this.#listeners) {
			listener({
				type: "message_update",
				message: assistantMessage,
				assistantMessageEvent: { type: "text_delta", delta: "skill pong" },
			} as AgentSessionEvent);
		}
		this.sessionManager.appendMessage(assistantMessage);
		for (const listener of this.#listeners) {
			listener({
				type: "agent_end",
				messages: [assistantMessage],
			} as AgentSessionEvent);
		}
		this.isStreaming = false;
	}

	async refreshMCPTools(_tools: unknown[]): Promise<void> {}

	getContextUsage(): undefined {
		return undefined;
	}

	async switchSession(sessionPath: string): Promise<boolean> {
		await this.sessionManager.setSessionFile(sessionPath);
		this.sessionId = this.sessionManager.getSessionId();
		this.agent.sessionId = this.sessionId;
		return true;
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		await this.sessionManager.close();
		this.#disposedSignal.resolve();
	}

	async reload(): Promise<void> {}

	async newSession(): Promise<boolean> {
		await this.sessionManager.newSession();
		this.sessionId = this.sessionManager.getSessionId();
		this.agent.sessionId = this.sessionId;
		return true;
	}

	async branch(_entryId: string): Promise<{ cancelled: boolean }> {
		return { cancelled: false };
	}

	async navigateTree(_targetId: string): Promise<{ cancelled: boolean }> {
		return { cancelled: false };
	}

	getActiveToolNames(): string[] {
		return [];
	}

	getAllToolNames(): string[] {
		return [];
	}

	setActiveToolsByName(_toolNames: string[]): void {}

	setClientBridge(_bridge: unknown): void {}

	getPlanModeState(): PlanModeState | undefined {
		return this.planModeState;
	}

	setPlanModeState(state: PlanModeState | undefined): void {
		this.planModeState = state;
	}

	standingResolveHandler: ((input: unknown) => Promise<unknown> | unknown) | undefined;

	setStandingResolveHandler(handler: ((input: unknown) => Promise<unknown> | unknown) | null): void {
		this.standingResolveHandler = handler ?? undefined;
	}

	peekStandingResolveHandler(): ((input: unknown) => Promise<unknown> | unknown) | undefined {
		return this.standingResolveHandler;
	}

	planReferencePath: string | undefined;

	setPlanReferencePath(path: string): void {
		this.planReferencePath = path;
	}

	getToolByName(_name: string): undefined {
		return undefined;
	}

	toggleFastMode(): boolean {
		this.fastMode = !this.fastMode;
		return this.fastMode;
	}

	setFastMode(enabled: boolean): boolean {
		this.fastMode = enabled;
		return true;
	}

	isFastModeEnabled(): boolean {
		return this.fastMode;
	}

	setForcedToolChoice(toolName: string): void {
		this.forcedToolChoice = toolName;
	}

	async sendCustomMessage(_message: string, _options?: unknown): Promise<void> {}

	async sendUserMessage(_content: string, _options?: unknown): Promise<void> {}

	async compact(_instructions?: string, _options?: unknown): Promise<void> {}

	async fork(): Promise<boolean> {
		await this.sessionManager.flush();
		const forked = await this.sessionManager.fork();
		if (!forked) {
			return false;
		}
		this.sessionId = this.sessionManager.getSessionId();
		this.agent.sessionId = this.sessionId;
		return true;
	}
}

function holdPromptStreaming(session: FakeAgentSession): () => void {
	let finishPrompt!: () => void;
	session.prompt = async (text: string): Promise<boolean> => {
		session.promptCalls.push(text);
		session.isStreaming = true;
		const blocker = Promise.withResolvers<void>();
		finishPrompt = blocker.resolve;
		await blocker.promise;
		const assistantMessage = makeAssistantMessage("pong");
		for (const listener of session.listeners()) {
			listener({
				type: "message_update",
				message: assistantMessage,
				assistantMessageEvent: { type: "text_delta", delta: "pong" },
			} as AgentSessionEvent);
		}
		session.sessionManager.appendMessage(assistantMessage);
		for (const listener of session.listeners()) {
			listener({
				type: "agent_end",
				messages: [assistantMessage],
			} as AgentSessionEvent);
		}
		session.isStreaming = false;
		return true;
	};
	return () => finishPrompt();
}

/** Makes a client notification boundary fail or wait, once. */
interface DeliveryFailure {
	next: Error | undefined;
	holdNext: Promise<void> | undefined;
	onHold: (() => void) | undefined;
}

interface AgentHarness {
	deliveryFailure: DeliveryFailure;
	agent: AcpAgent;
	updates: SessionNotification[];
	abortController: AbortController;
	sessions: FakeAgentSession[];
	cwdA: string;
	cwdB: string;
	findSession(sessionId: string): FakeAgentSession | undefined;
}

function getChunkMessageId(notification: SessionNotification): string | undefined {
	const update = notification.update as { messageId?: string | null };
	return typeof update.messageId === "string" ? update.messageId : undefined;
}

function expectAcpNotifications(updates: SessionNotification[]): void {
	for (const update of updates) {
		expectAcpStructure(zSessionNotification, update);
	}
}

const cleanupRoots: string[] = [];
let settingsState: SettingsTestState | undefined;

beforeEach(() => {
	// `beginSettingsTest` rather than a hand-rolled `setAgentDir(original)` restore,
	// which is what this suite used to do. `setAgentDir` also CLEARS the active
	// profile, so the hand-rolled version left the whole process on the default
	// profile: every file after this one resolved `profiles/default/...` while the
	// developer was on `work`. `scripts/test-sandbox/find-test-leaks.ts` caught it.
	settingsState = beginSettingsTest();
});

afterEach(async () => {
	restoreSettingsTestState(settingsState);
	settingsState = undefined;

	for (const root of cleanupRoots.splice(0)) {
		await fs.promises.rm(root, { recursive: true, force: true });
	}
});

async function createHarness(
	options: {
		models?: Model[];
		elicitationHandler?: (req: CreateElicitationRequest) => Promise<CreateElicitationResponse>;
		runtimeMCPConfig?: RuntimeMCPConfig;
	} = {},
): Promise<AgentHarness> {
	const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "veyyon-acp-test-"));
	cleanupRoots.push(root);
	const agentDir = path.join(root, "agent");
	const cwdA = path.join(root, "cwd-a");
	const cwdB = path.join(root, "cwd-b");
	await fs.promises.mkdir(agentDir, { recursive: true });
	await fs.promises.mkdir(cwdA, { recursive: true });
	await fs.promises.mkdir(cwdB, { recursive: true });
	setAgentDir(agentDir);
	await Settings.init({ agentDir, inMemory: true });

	const updates: SessionNotification[] = [];
	const abortController = new AbortController();
	const sessions: FakeAgentSession[] = [];
	const deliveryFailure: DeliveryFailure = { next: undefined, holdNext: undefined, onHold: undefined };
	const connection = {
		sessionUpdate: async (notification: SessionNotification) => {
			const hold = deliveryFailure.holdNext;
			if (hold) {
				deliveryFailure.holdNext = undefined;
				deliveryFailure.onHold?.();
				await hold;
			}
			const failure = deliveryFailure.next;
			if (failure) {
				deliveryFailure.next = undefined;
				throw failure;
			}
			updates.push(notification);
		},
		unstable_createElicitation: options.elicitationHandler
			? async (req: CreateElicitationRequest) => options.elicitationHandler!(req)
			: undefined,
		signal: abortController.signal,
		closed: Promise.withResolvers<void>().promise,
	} as unknown as AgentSideConnection;

	const models = options.models ?? TEST_MODELS;
	const initialSession = new FakeAgentSession(cwdA, models);
	sessions.push(initialSession);
	const factory = async (cwd: string): Promise<AgentSession> => {
		const session = new FakeAgentSession(cwd, models);
		sessions.push(session);
		return session as unknown as AgentSession;
	};

	const agent = new AcpAgent(connection, factory, initialSession as unknown as AgentSession, options.runtimeMCPConfig);
	if (options.elicitationHandler) {
		// Drive `initialize` so the agent caches `clientCapabilities.elicitation.form`
		// and `#requestAcpPlanApprovalChoice` actually goes through the elicitation.
		await agent.initialize({
			protocolVersion: 1,
			clientCapabilities: { elicitation: { form: {} } },
		} as Parameters<typeof agent.initialize>[0]);
	}

	return {
		agent,
		updates,
		deliveryFailure,
		abortController,
		sessions,
		cwdA,
		cwdB,
		findSession: (sessionId: string) => sessions.find(session => session.sessionId === sessionId),
	};
}

/**
 * Wait until `#scheduleBootstrapUpdates`'s timer has fired and the
 * session-lifetime subscription is installed. 30 ms of slack absorbs
 * `setTimeout` drift without slowing tests meaningfully.
 */
async function waitForBootstrapGuard(): Promise<void> {
	await Bun.sleep(ACP_BOOTSTRAP_RACE_GUARD_MS + 150);
}

describe("ACP agent", () => {
	it("keeps run-only MCP servers on client-list replacement and rejects shadowing before reconnecting", async () => {
		const connected: string[][] = [];
		const connect = spyOn(MCPManager.prototype, "connectServers").mockImplementation(async configs => {
			connected.push(Object.keys(configs).sort());
			return { tools: [], errors: new Map(), connectedServers: Object.keys(configs), exaApiKeys: [] };
		});
		const harness = await createHarness({
			runtimeMCPConfig: {
				path: "/pilot/mcp.json",
				configs: { fleet: { type: "stdio", command: "pilot-connector" } },
			},
		});
		try {
			const created = await harness.agent.newSession({
				cwd: harness.cwdA,
				mcpServers: [{ name: "editor", command: "editor-connector", args: [], env: [] }],
			});
			expect(connected.at(-1)).toEqual(["editor", "fleet"]);
			await harness.agent.loadSession({ sessionId: created.sessionId, cwd: harness.cwdA, mcpServers: [] });
			expect(connected.at(-1)).toEqual(["fleet"]);
			await expect(
				harness.agent.loadSession({
					sessionId: created.sessionId,
					cwd: harness.cwdA,
					mcpServers: [{ name: "fleet", command: "replacement", args: [], env: [] }],
				}),
			).rejects.toThrow("conflicts");
			expect(connected).toHaveLength(2);
			await harness.agent.newSession({ cwd: harness.cwdB, mcpServers: [] });
			expect(connected.at(-1)).toEqual(["fleet"]);
		} finally {
			harness.abortController.abort();
			connect.mockRestore();
		}
	});

	it("waits for delayed run-only stdio tools before first turns across ACP lifecycles", async () => {
		const barrierRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), "veyyon-acp-mcp-barrier-"));
		cleanupRoots.push(barrierRoot);
		const markerPath = path.join(barrierRoot, "initialize-seen");
		const releasePath = path.join(barrierRoot, "release-initialize");
		const serverScript = [
			"const fs = require('node:fs');",
			"const path = require('node:path');",
			"let pending = '';",
			"function answerInitialize(id) {",
			"  process.stdout.write(JSON.stringify({",
			"    jsonrpc: '2.0',",
			"    id,",
			"    result: {",
			"      protocolVersion: '2025-03-26',",
			"      capabilities: { tools: {} },",
			"      serverInfo: { name: 'fixture', version: '1.0.0' },",
			"    },",
			"  }) + '\\n');",
			"}",
			"function waitForInitializeRelease(id) {",
			"  const releasePath = process.env.VEYYON_TEST_MCP_INIT_RELEASE;",
			"  const watcher = fs.watch(path.dirname(releasePath), (_event, filename) => {",
			"    if (filename && filename.toString() === path.basename(releasePath) && fs.existsSync(releasePath)) {",
			"      watcher.close();",
			"      answerInitialize(id);",
			"    }",
			"  });",
			"  if (fs.existsSync(releasePath)) {",
			"    watcher.close();",
			"    answerInitialize(id);",
			"  }",
			"}",
			"process.stdin.setEncoding('utf8');",
			"process.stdin.on('data', chunk => {",
			"  pending += chunk;",
			"  let end = pending.indexOf('\\n');",
			"  while (end !== -1) {",
			"    const message = JSON.parse(pending.slice(0, end));",
			"    pending = pending.slice(end + 1);",
			"    if (message.method === 'initialize') {",
			"      fs.writeFileSync(process.env.VEYYON_TEST_MCP_INIT_MARKER, 'seen');",
			"      waitForInitializeRelease(message.id);",
			"    } else if (message.method === 'tools/list') {",
			"      process.stdout.write(JSON.stringify({",
			"        jsonrpc: '2.0',",
			"        id: message.id,",
			"        result: { tools: [{ name: 'probe', inputSchema: { type: 'object', properties: {} } }] },",
			"      }) + '\\n');",
			"    }",
			"    end = pending.indexOf('\\n');",
			"  }",
			"});",
			"process.stdin.on('end', () => process.exit(0));",
		].join("\n");
		const harness = await createHarness({
			runtimeMCPConfig: {
				path: "/pilot/mcp.json",
				configs: {
					fleet: {
						type: "stdio",
						command: process.execPath,
						args: ["-e", serverScript],
						env: {
							VEYYON_TEST_MCP_INIT_MARKER: markerPath,
							VEYYON_TEST_MCP_INIT_RELEASE: releasePath,
						},
					},
				},
			},
		});
		const toolNamesBySession = new WeakMap<FakeAgentSession, string[]>();
		const namesFrom = (tools: unknown[]): string[] =>
			tools.flatMap(tool =>
				typeof tool === "object" && tool !== null && "name" in tool && typeof tool.name === "string"
					? [tool.name]
					: [],
			);
		const refreshTools = spyOn(FakeAgentSession.prototype, "refreshMCPTools").mockImplementation(async function (
			this: FakeAgentSession,
			tools: unknown[],
		) {
			toolNamesBySession.set(this, namesFrom(tools));
		});
		const firstTurnTools: string[][] = [];
		const originalPrompt = FakeAgentSession.prototype.prompt;
		const prompt = spyOn(FakeAgentSession.prototype, "prompt").mockImplementation(async function (
			this: FakeAgentSession,
			text: string,
		) {
			firstTurnTools.push(toolNamesBySession.get(this) ?? []);
			return await originalPrompt.call(this, text);
		});
		const sessionIds: string[] = [];
		const withInitializationBarrier = async <T>(
			operation: () => Promise<T>,
			onComplete: (value: T) => void,
		): Promise<T> => {
			await fs.promises.rm(markerPath, { force: true });
			await fs.promises.rm(releasePath, { force: true });
			const markerSeen = Promise.withResolvers<void>();
			const watcher = fs.watch(barrierRoot, { persistent: false }, (_event, filename) => {
				if (filename?.toString() === path.basename(markerPath)) {
					watcher.close();
					markerSeen.resolve();
				}
			});
			let completed = false;
			const result = operation().then(value => {
				completed = true;
				onComplete(value);
				return value;
			});
			try {
				await markerSeen.promise;
				vi.advanceTimersByTime(250);
				await setImmediate();
				expect(completed).toBe(false);
				await fs.promises.writeFile(releasePath, "continue");
				return await result;
			} finally {
				watcher.close();
				if (!fs.existsSync(releasePath)) await fs.promises.writeFile(releasePath, "continue");
				await result.then(
					() => undefined,
					() => undefined,
				);
			}
		};
		const runFirstTurn = async (sessionId: string): Promise<void> => {
			const turn = firstTurnTools.length;
			const response = await harness.agent.prompt({
				sessionId,
				prompt: [{ type: "text", text: "Use the available probe tool." }],
			});
			expectAcpStructure(zPromptResponse, response);
			expect(firstTurnTools[turn]).toContain("mcp__fleet_probe");
		};

		vi.useFakeTimers();
		try {
			const created = await withInitializationBarrier(
				() => harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] }),
				value => sessionIds.push(value.sessionId),
			);
			await runFirstTurn(created.sessionId);

			await withInitializationBarrier(
				() => harness.agent.loadSession({ sessionId: created.sessionId, cwd: harness.cwdA, mcpServers: [] }),
				() => {},
			);
			await runFirstTurn(created.sessionId);

			await withInitializationBarrier(
				() => harness.agent.resumeSession({ sessionId: created.sessionId, cwd: harness.cwdA }),
				() => {},
			);
			await runFirstTurn(created.sessionId);

			const forked = await withInitializationBarrier(
				() =>
					harness.agent.unstable_forkSession({
						sessionId: created.sessionId,
						cwd: harness.cwdA,
						mcpServers: [],
					}),
				value => sessionIds.push(value.sessionId),
			);
			await runFirstTurn(forked.sessionId);
		} finally {
			try {
				await Promise.all(sessionIds.map(sessionId => harness.agent.closeSession({ sessionId })));
			} finally {
				refreshTools.mockRestore();
				prompt.mockRestore();
				harness.abortController.abort();
				vi.useRealTimers();
			}
		}
	}, 30_000);

	it("prioritizes advertised ACP models without dropping or reordering models within a provider", async () => {
		const models: Model[] = [
			getBundledModel("anthropic", "claude-sonnet-4-5")!,
			getBundledModel("anthropic", "claude-opus-5-5")!,
			getBundledModel("opencode-zen", "beam-free")!,
			getBundledModel("google-antigravity", "claude-opus-5-5")!,
			getBundledModel("openai-codex", "gpt-5.4")!,
			getBundledModel("opencode-go", "beam-free")!,
			getBundledModel("opencode-zen", "big-pickle")!,
			getBundledModel("openai", "gpt-4o-mini")!,
			getBundledModel("amazon-bedrock", "us.anthropic.claude-opus-5-5")!,
		];
		const harness = await createHarness({ models });
		try {
			const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
			const modelOption = created.configOptions?.find(option => option.id === "model");
			if (!modelOption || !("options" in modelOption)) throw new Error("Expected a model selection option");
			const advertised = modelOption.options.map(option => {
				if (!("value" in option)) throw new Error("Expected an ungrouped model selection");
				return option.value;
			});
			expect(advertised).toEqual([
				"openai-codex/gpt-5.4",
				"anthropic/claude-sonnet-4-5",
				"anthropic/claude-opus-5-5",
				"google-antigravity/claude-opus-5-5",
				"opencode-zen/beam-free",
				"opencode-go/beam-free",
				"opencode-zen/big-pickle",
				"openai/gpt-4o-mini",
				"amazon-bedrock/us.anthropic.claude-opus-5-5",
			]);
			expect(advertised).toHaveLength(models.length);
			expect(modelOption?.currentValue).toBe("anthropic/claude-sonnet-4-5");
		} finally {
			harness.abortController.abort();
		}
	});

	it("keeps a 257th current ACP model available after provider sorting", async () => {
		// T3 currently caps provider discovery at 256. This isolates Veyyon's
		// post-discovery ordering layer: it must not add a second cap or lose
		// the session's current model when that model is the 257th input.
		const codexTemplate = getBundledModel("openai-codex", "gpt-5.4");
		const currentModel = getBundledModel("openai", "gpt-4o-mini");
		if (!codexTemplate || !currentModel) throw new Error("Expected bundled ACP model fixtures");

		const codexModels: Model[] = Array.from({ length: 256 }, (_, index) => ({
			...codexTemplate,
			id: `acp-model-order-${index}`,
			name: `ACP model order ${index}`,
		}));
		const models: Model[] = [...codexModels, currentModel];
		const harness = await createHarness({ models });
		try {
			const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
			const session = harness.findSession(created.sessionId);
			if (!session) throw new Error("Expected the created ACP session to be registered");

			// The current model is deliberately the 257th input; refresh options
			// through the real ACP config-option response after selecting it.
			session.model = currentModel;
			const refreshed = await harness.agent.setSessionConfigOption({
				sessionId: created.sessionId,
				configId: "mode",
				value: "default",
			});
			const modelOption = refreshed.configOptions?.find(option => option.id === "model");
			if (!modelOption || !("options" in modelOption)) throw new Error("Expected a model selection option");
			const advertised = modelOption.options.map(option => {
				if (!("value" in option)) throw new Error("Expected an ungrouped model selection");
				return option.value;
			});

			expect(advertised).toEqual([
				...codexModels.map(model => `${model.provider}/${model.id}`),
				`${currentModel.provider}/${currentModel.id}`,
			]);
			expect(advertised).toHaveLength(257);
			expect(new Set(advertised).size).toBe(257);
			expect(modelOption.currentValue).toBe(`${currentModel.provider}/${currentModel.id}`);
		} finally {
			harness.abortController.abort();
		}
	});

	it("supports multiple live ACP sessions with model and lifecycle handlers", async () => {
		const harness = await createHarness();
		const first = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const second = await harness.agent.newSession({ cwd: harness.cwdB, mcpServers: [] });
		expectAcpStructure(zNewSessionResponse, first);
		expectAcpStructure(zNewSessionResponse, second);

		const modelOption = first.configOptions?.find(opt => opt.id === "model");
		expect(modelOption?.type).toBe("select");
		expect((modelOption as any).options?.map((opt: any) => opt.value)).toEqual(
			TEST_MODELS.map(model => `${model.provider}/${model.id}`),
		);

		await harness.agent.setSessionConfigOption({
			sessionId: first.sessionId,
			configId: "model",
			value: `${TEST_MODELS[1]!.provider}/${TEST_MODELS[1]!.id}`,
		});
		await harness.agent.setSessionConfigOption({
			sessionId: first.sessionId,
			configId: "thinking",
			value: "high",
		});
		// Both model and thinking-level changes must surface as ACP
		// `config_option_update` notifications scoped to the right session;
		// the schema check alone would still pass if either method stopped
		// emitting notifications entirely.
		const configUpdatesForFirst = harness.updates.filter(
			n => n.sessionId === first.sessionId && n.update.sessionUpdate === "config_option_update",
		);
		expect(configUpdatesForFirst.length).toBeGreaterThanOrEqual(2);
		expectAcpNotifications(harness.updates);

		const firstSession = harness.findSession(first.sessionId);
		const secondSession = harness.findSession(second.sessionId);
		expect(firstSession?.model?.id).toBe(TEST_MODELS[1]!.id);
		expect(firstSession?.thinkingLevel).toBe("high");
		expect(secondSession?.model?.id).toBe(TEST_MODELS[0]!.id);
		expect(secondSession?.thinkingLevel).toBeUndefined();

		firstSession?.sessionManager.appendMessage({ role: "user", content: "fork me", timestamp: Date.now() });
		await firstSession?.sessionManager.flush();

		const forked = await harness.agent.unstable_forkSession({
			sessionId: first.sessionId,
			cwd: harness.cwdA,
			mcpServers: [],
		});
		expectAcpStructure(zForkSessionResponse, forked);
		const forkedSession = harness.findSession(forked.sessionId);
		const forkedMessages = forkedSession?.sessionManager.buildSessionContext().messages ?? [];
		expect(forked.sessionId).not.toBe(first.sessionId);
		expect(forkedMessages.some(message => message.role === "user" && message.content === "fork me")).toBe(true);

		await harness.agent.closeSession({ sessionId: forked.sessionId });
		await expect(harness.agent.setSessionMode({ sessionId: forked.sessionId, modeId: "default" })).rejects.toThrow(
			"Unsupported ACP session",
		);

		harness.abortController.abort();
		await Bun.sleep(0);
	});

	it("advertises plan mode and emits schema-valid mode updates", async () => {
		const harness = await createHarness();
		Settings.instance.set("plan.enabled", true);

		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		expectAcpStructure(zNewSessionResponse, created);
		expect(created.modes?.availableModes.map(mode => mode.id)).toEqual(["default", "plan"]);
		const initialModeConfig = created.configOptions?.find(option => option.id === "mode") as
			| { currentValue?: unknown; options?: Array<{ value: string }> }
			| undefined;
		expect(initialModeConfig?.currentValue).toBe("default");
		expect(initialModeConfig?.options?.map(option => option.value)).toEqual(["default", "plan"]);

		await harness.agent.setSessionMode({ sessionId: created.sessionId, modeId: "plan" });

		const session = harness.findSession(created.sessionId)!;
		expect(session.planModeState).toEqual(
			expect.objectContaining({ enabled: true, planFilePath: "local://PLAN.md", workflow: "parallel" }),
		);
		const modeNotifications = harness.updates.filter(
			notification =>
				notification.sessionId === created.sessionId &&
				(notification.update.sessionUpdate === "current_mode_update" ||
					notification.update.sessionUpdate === "config_option_update"),
		);
		expectAcpNotifications(modeNotifications);
		expect(
			modeNotifications.some(
				notification =>
					notification.update.sessionUpdate === "current_mode_update" &&
					notification.update.currentModeId === "plan",
			),
		).toBe(true);
		const configNotification = modeNotifications.findLast(
			notification => notification.update.sessionUpdate === "config_option_update",
		);
		const currentModeConfig =
			configNotification?.update.sessionUpdate === "config_option_update"
				? (configNotification.update.configOptions.find(option => option.id === "mode") as
						| { currentValue?: unknown }
						| undefined)
				: undefined;
		expect(currentModeConfig?.currentValue).toBe("plan");

		// Regression for #1869: entering plan mode must wire a standing
		// resolve handler so the agent's `resolve { action: "apply" }` has a
		// gate to dispatch to instead of throwing "No pending action".
		expect(typeof session.standingResolveHandler).toBe("function");

		await harness.agent.setSessionMode({ sessionId: created.sessionId, modeId: "default" });
		expect(session.planModeState).toBeUndefined();
		expect(session.standingResolveHandler).toBeUndefined();

		harness.abortController.abort();
		await Bun.sleep(0);
	});

	it("plan-approval standing handler errors when the plan file is missing", async () => {
		const harness = await createHarness();
		Settings.instance.set("plan.enabled", true);

		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.findSession(created.sessionId)!;
		await harness.agent.setSessionMode({ sessionId: created.sessionId, modeId: "plan" });

		const handler = session.standingResolveHandler;
		expect(typeof handler).toBe("function");

		// No plan file written → handler surfaces a ToolError telling the
		// agent to write the plan before requesting approval.
		await expect(handler!({ action: "apply", reason: "Plan done.", extra: { title: "demo" } })).rejects.toThrow(
			/Plan file not found/,
		);
		// Plan mode must remain active so the agent can recover.
		expect(session.planModeState?.enabled).toBe(true);
		expect(typeof session.standingResolveHandler).toBe("function");

		harness.abortController.abort();
		await Bun.sleep(0);
	});

	it("plan-approval standing handler approves the agent-named plan and exits plan mode on apply", async () => {
		const harness = await createHarness();
		Settings.instance.set("plan.enabled", true);

		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.findSession(created.sessionId)!;
		await harness.agent.setSessionMode({ sessionId: created.sessionId, modeId: "plan" });

		const localOptions = {
			getArtifactsDir: () => session.sessionManager.getArtifactsDir(),
			getSessionId: () => session.sessionManager.getSessionId(),
		};
		cleanupRoots.push(resolveLocalUrlToPath("local://", localOptions));
		// On Windows, long artifact roots are shortened by the local:// resolver to
		// avoid MAX_PATH. Write through the same resolver the ACP handler reads from.
		const planPath = resolveLocalUrlToPath("local://words-counter-plan.md", localOptions);
		await Bun.write(planPath, "# Words Counter\n\nFile contents.");

		const updatesBefore = harness.updates.length;
		const handler = session.standingResolveHandler!;
		const result = (await handler({
			action: "apply",
			reason: "Plan complete and self-contained.",
			extra: { title: "words-counter" },
		})) as {
			content: Array<{ type: string; text: string }>;
			details: { sourceToolName: string; sourceResultDetails: { planFilePath: string; title: string } };
		};

		// Plan-approval payload is shaped for `event-controller` / ACP renderers.
		expect(result.details.sourceToolName).toBe("plan_approval");
		expect(result.details.sourceResultDetails.title).toBe("words-counter");
		expect(result.details.sourceResultDetails.planFilePath).toBe("local://words-counter-plan.md");
		expect(result.content[0]?.text).toMatch(/Plan approved/);
		// Plan file keeps its agent-chosen name — no rename.
		expect(await Bun.file(planPath).exists()).toBe(true);
		// Mode + handler are cleared; the agent regains write tools next turn.
		expect(session.planModeState).toBeUndefined();
		expect(session.standingResolveHandler).toBeUndefined();
		expect(session.planReferencePath).toBe("local://words-counter-plan.md");
		const approvalUpdates = harness.updates.slice(updatesBefore);
		// Mode-change notifications reached the client so Zed's UI and config
		// selector both reflect the approval-driven exit.
		expect(
			approvalUpdates.some(
				notification =>
					notification.update.sessionUpdate === "current_mode_update" &&
					notification.update.currentModeId === "default",
			),
		).toBe(true);
		const configUpdate = approvalUpdates.find(
			notification => notification.update.sessionUpdate === "config_option_update",
		);
		if (configUpdate?.update.sessionUpdate !== "config_option_update") {
			throw new Error("expected config_option_update after plan approval");
		}
		const modeConfig = configUpdate.update.configOptions.find(option => option.id === "mode") as
			| { currentValue?: unknown }
			| undefined;
		expect(modeConfig?.currentValue).toBe("default");

		harness.abortController.abort();
		await Bun.sleep(0);
	});

	it("plan-approval standing handler treats dismissed elicitation as refine, never approves", async () => {
		// Regression for the P1 review finding on #1870: when a form-capable
		// ACP client dismissed/cancelled the elicitation, the handler was
		// returning the dismissal as approval — silently granting write
		// access without explicit consent. Dismissal MUST fall through to
		// refine semantics: plan mode stays active, the plan file stays put,
		// and no mode/config updates are emitted.
		const harness = await createHarness({
			elicitationHandler: async () => ({ action: "cancel" }),
		});
		Settings.instance.set("plan.enabled", true);

		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.findSession(created.sessionId)!;
		await harness.agent.setSessionMode({ sessionId: created.sessionId, modeId: "plan" });

		const localOptions = {
			getArtifactsDir: () => session.sessionManager.getArtifactsDir(),
			getSessionId: () => session.sessionManager.getSessionId(),
		};
		cleanupRoots.push(resolveLocalUrlToPath("local://", localOptions));
		const planPath = resolveLocalUrlToPath("local://PLAN.md", localOptions);
		await Bun.write(planPath, "# Words Counter\n\nFile contents.");

		const updatesBefore = harness.updates.length;
		const handler = session.standingResolveHandler!;
		const result = (await handler({
			action: "apply",
			reason: "Plan complete.",
			extra: { title: "words-counter" },
		})) as { content: Array<{ type: string; text: string }> };

		expect(result.content[0]?.text).toMatch(/refinement requested/i);
		// Plan file stays put; no rename, no write-access grant.
		expect(await Bun.file(planPath).exists()).toBe(true);
		expect(await Bun.file(resolveLocalUrlToPath("local://words-counter.md", localOptions)).exists()).toBe(false);
		// Plan mode + standing handler stay active so the agent can iterate.
		expect(session.planModeState?.enabled).toBe(true);
		expect(typeof session.standingResolveHandler).toBe("function");
		expect(session.planReferencePath).toBeUndefined();
		// No mode-exit notifications were emitted.
		const postDismissUpdates = harness.updates.slice(updatesBefore);
		expect(
			postDismissUpdates.some(
				notification =>
					notification.update.sessionUpdate === "current_mode_update" &&
					notification.update.currentModeId === "default",
			),
		).toBe(false);

		harness.abortController.abort();
		await Bun.sleep(0);
	});

	it("plan-approval standing handler surfaces elicitation RPC errors without exiting plan mode", async () => {
		const rpcError = new RequestError(-32602, "Unsupported ACP elicitation form");
		const harness = await createHarness({
			elicitationHandler: async () => {
				throw rpcError;
			},
		});
		Settings.instance.set("plan.enabled", true);

		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.findSession(created.sessionId)!;
		await harness.agent.setSessionMode({ sessionId: created.sessionId, modeId: "plan" });

		const localOptions = {
			getArtifactsDir: () => session.sessionManager.getArtifactsDir(),
			getSessionId: () => session.sessionManager.getSessionId(),
		};
		cleanupRoots.push(resolveLocalUrlToPath("local://", localOptions));
		const planPath = resolveLocalUrlToPath("local://PLAN.md", localOptions);
		await fsp.mkdir(path.dirname(planPath), { recursive: true });
		await fsp.writeFile(planPath, "# Words Counter\n\nFile contents.");

		const updatesBefore = harness.updates.length;
		const handler = session.standingResolveHandler!;
		await expect(
			handler({
				action: "apply",
				reason: "Plan complete.",
				extra: { title: "words-counter" },
			}),
		).rejects.toThrow("Unsupported ACP elicitation form");

		expect(fs.existsSync(planPath)).toBe(true);
		expect(session.planModeState?.enabled).toBe(true);
		expect(typeof session.standingResolveHandler).toBe("function");
		expect(session.planReferencePath).toBeUndefined();
		const postErrorUpdates = harness.updates.slice(updatesBefore);
		expect(
			postErrorUpdates.some(
				notification =>
					notification.update.sessionUpdate === "current_mode_update" &&
					notification.update.currentModeId === "default",
			),
		).toBe(false);

		harness.abortController.abort();
		await setTimeout(0);
	});

	it("pushes config_option_update when thinking level changes internally", async () => {
		// Internal callers (slash commands, model auto-adjust, extension UI) call
		// AgentSession.setThinkingLevel directly without going through the ACP
		// setSessionConfigOption surface. Once the session-lifetime subscription
		// is installed (after the 50ms bootstrap guard so the response has
		// reached the client first), those changes must surface to clients as
		// `config_option_update` so TORTAS-style fleet views stay in sync.
		const harness = await createHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.findSession(created.sessionId)!;
		// Wait past the 50ms bootstrap timer so the lifetime subscription is
		// installed before we drive an internal thinking-level change.
		await waitForBootstrapGuard();

		const updatesBefore = harness.updates.length;
		session.setThinkingLevel("high");

		const pushedAfter = harness.updates.slice(updatesBefore);
		const configUpdates = pushedAfter.filter(
			notification =>
				notification.sessionId === created.sessionId &&
				notification.update.sessionUpdate === "config_option_update",
		);
		expect(configUpdates.length).toBeGreaterThanOrEqual(1);
		expectAcpNotifications(configUpdates);
		const firstUpdate = configUpdates[0]!.update;
		if (firstUpdate.sessionUpdate !== "config_option_update") {
			throw new Error("expected config_option_update");
		}
		const thinkingConfig = firstUpdate.configOptions.find(option => option.id === "thinking") as
			| { currentValue?: unknown }
			| undefined;
		expect(thinkingConfig?.currentValue).toBe("high");

		// Setting to the same level must not produce a redundant notification.
		const updatesBeforeRedundant = harness.updates.length;
		session.setThinkingLevel("high");
		expect(harness.updates.length).toBe(updatesBeforeRedundant);

		harness.abortController.abort();
		await Bun.sleep(0);
	});

	it("suppresses lifetime config_option_update during the bootstrap window", async () => {
		// Regression for codex review on #1060: an extension `session_start`
		// handler calling `setThinkingLevel` must not push a
		// `config_option_update` for a session id the client has not been told
		// about yet (matches Zed's `Received session notification for unknown
		// session` race that `#scheduleBootstrapUpdates` already guards).
		// The fake harness lets us simulate that pre-bootstrap window by
		// driving the change before sleeping past the 50ms guard.
		const harness = await createHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.findSession(created.sessionId)!;

		const updatesBefore = harness.updates.length;
		// Synchronously after `newSession` returns, the bootstrap timer has
		// not fired yet, so the lifetime subscription is not installed.
		session.setThinkingLevel("high");

		const beforeBootstrap = harness.updates
			.slice(updatesBefore)
			.filter(
				notification =>
					notification.sessionId === created.sessionId &&
					notification.update.sessionUpdate === "config_option_update",
			);
		expect(beforeBootstrap.length).toBe(0);

		// After the 50ms bootstrap timer fires the subscription is installed,
		// and subsequent changes do surface.
		await waitForBootstrapGuard();
		const baseline = harness.updates.length;
		session.setThinkingLevel("medium");
		const afterBootstrap = harness.updates
			.slice(baseline)
			.filter(
				notification =>
					notification.sessionId === created.sessionId &&
					notification.update.sessionUpdate === "config_option_update",
			);
		expect(afterBootstrap.length).toBeGreaterThanOrEqual(1);

		harness.abortController.abort();
		await Bun.sleep(0);
	});

	it("re-advertises commands and config options after any working-directory change", async () => {
		// `/move`, `/cwd` and the agent's `set_cwd` tool all end in one session `cwd_changed` event,
		// and only `/move` used to refresh the client: after `/cwd` or `set_cwd` an ACP client kept the
		// previous directory's command list and config options. The host reacts to the event, so every
		// path that changes the directory, present or future, refreshes the client the same way.
		const harness = await createHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.findSession(created.sessionId)!;
		await waitForBootstrapGuard();

		const before = harness.updates.length;
		for (const listener of session.listeners()) {
			listener({ type: "cwd_changed", previous: harness.cwdA, cwd: harness.cwdB } as AgentSessionEvent);
		}
		const kinds = () =>
			harness.updates
				.slice(before)
				.filter(notification => notification.sessionId === created.sessionId)
				.map(notification => notification.update.sessionUpdate);
		// The refresh reloads plugin state from disk; it ends well inside this bound or not at all.
		const deadline = Date.now() + 2_000;
		while (!kinds().includes("config_option_update") && Date.now() < deadline) await Bun.sleep(10);

		expect(kinds()).toEqual(["available_commands_update", "config_option_update"]);
		expectAcpNotifications(harness.updates.slice(before));

		harness.abortController.abort();
		await Bun.sleep(0);
	});

	it("emits a single config_option_update per setSessionConfigOption(thinking) call", async () => {
		// Client-initiated thinking changes flow through #setThinkingLevelById,
		// which fires `thinking_level_changed` and lets the lifetime subscription
		// push the notification. The ACP surface must not also push a duplicate
		// `config_option_update` of its own.
		const harness = await createHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		// Wait past the bootstrap guard so the lifetime subscription is
		// installed and the client-driven setSessionConfigOption produces
		// exactly one notification through it.
		await waitForBootstrapGuard();

		const updatesBefore = harness.updates.length;
		const response = await harness.agent.setSessionConfigOption({
			sessionId: created.sessionId,
			configId: "thinking",
			value: "high",
		});

		const configUpdates = harness.updates
			.slice(updatesBefore)
			.filter(
				notification =>
					notification.sessionId === created.sessionId &&
					notification.update.sessionUpdate === "config_option_update",
			);
		expect(configUpdates.length).toBe(1);
		expectAcpNotifications(configUpdates);

		// The response still carries the fresh configOptions tree so the caller
		// gets the new state without relying on the notification.
		const thinkingOption = response.configOptions.find(option => option.id === "thinking") as
			| { currentValue?: unknown }
			| undefined;
		expect(thinkingOption?.currentValue).toBe("high");

		harness.abortController.abort();
		await Bun.sleep(0);
	});

	it("lists static speech models for ACP mobile voice settings", async () => {
		const harness = await createHarness();
		const voices = TTS_LOCAL_VOICE_OPTIONS.map(({ value, label }) => ({ value, label }));

		const result = await harness.agent.extMethod("speech.models.list", {});

		expect(result).toEqual({
			settings: {
				speechToTextModel: "stt.modelName",
				textToSpeechModel: "tts.localModel",
				textToSpeechVoice: "tts.localVoice",
				speechVoice: "speech.voice",
			},
			defaults: {
				speechToTextModel: DEFAULT_STT_MODEL_KEY,
				textToSpeechModel: DEFAULT_TTS_LOCAL_MODEL_KEY,
				voice: DEFAULT_TTS_VOICE,
			},
			speechToText: {
				setting: "stt.modelName",
				defaultValue: DEFAULT_STT_MODEL_KEY,
				models: STT_MODEL_OPTIONS.map(({ value, label, description }) => ({ value, label, description })),
			},
			textToSpeech: {
				modelSetting: "tts.localModel",
				voiceSetting: "tts.localVoice",
				speechVoiceSetting: "speech.voice",
				defaultModel: DEFAULT_TTS_LOCAL_MODEL_KEY,
				defaultVoice: DEFAULT_TTS_VOICE,
				models: TTS_LOCAL_MODELS.map(({ key, label, description, voices: modelVoices }) => ({
					value: key,
					label,
					description,
					voices: modelVoices.map(({ id, label: voiceLabel }) => ({ value: id, label: voiceLabel })),
				})),
				voices,
			},
		});

		harness.abortController.abort();
		await Bun.sleep(0);
	});

	it("accepts Veyyon extension methods (and the legacy _omp/ prefix) and rejects unknown unprefixed methods", async () => {
		const harness = await createHarness();

		const result = await harness.agent.extMethod("_veyyon/sessions/listAll", { limit: 2 });

		expect(Array.isArray(result.sessions)).toBe(true);
		expect(typeof result.total).toBe("number");
		const legacy = await harness.agent.extMethod("_omp/sessions/listAll", { limit: 2 });
		expect(Array.isArray(legacy.sessions)).toBe(true);
		await expect(harness.agent.extMethod("veyyon/sessions/listAll", { limit: 2 })).rejects.toThrow(
			"Unknown ACP ext method",
		);

		harness.abortController.abort();
		await Bun.sleep(0);
	});

	it("replays messageIds and returns turn usage for prompts", async () => {
		const harness = await createHarness();
		const stored = new FakeAgentSession(harness.cwdA);
		harness.sessions.push(stored);
		stored.sessionManager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
		stored.sessionManager.appendMessage(makeAssistantMessage("reply", "reasoning"));
		await stored.sessionManager.ensureOnDisk();
		await stored.sessionManager.flush();

		const loaded = await harness.agent.loadSession({
			sessionId: stored.sessionId,
			cwd: harness.cwdA,
			mcpServers: [],
		});
		expectAcpStructure(zLoadSessionResponse, loaded);
		const replayChunks = harness.updates.filter(
			update =>
				update.sessionId === stored.sessionId &&
				(update.update.sessionUpdate === "user_message_chunk" ||
					update.update.sessionUpdate === "agent_message_chunk" ||
					update.update.sessionUpdate === "agent_thought_chunk"),
		);
		const replayAssistantChunks = replayChunks.filter(
			update =>
				update.update.sessionUpdate === "agent_message_chunk" ||
				update.update.sessionUpdate === "agent_thought_chunk",
		);

		expect(
			replayChunks.every(
				update => typeof getChunkMessageId(update) === "string" && getChunkMessageId(update)!.length > 0,
			),
		).toBe(true);
		expect(new Set(replayAssistantChunks.map(update => getChunkMessageId(update))).size).toBe(1);

		const live = await harness.agent.newSession({ cwd: harness.cwdB, mcpServers: [] });
		const response = await harness.agent.prompt({
			sessionId: live.sessionId,
			prompt: [{ type: "text", text: "ping" }],
		});
		expectAcpStructure(zPromptResponse, response);
		expectAcpNotifications(harness.updates);

		const liveChunks = harness.updates.filter(
			update => update.sessionId === live.sessionId && update.update.sessionUpdate === "agent_message_chunk",
		);
		expect(response.usage).toEqual({
			inputTokens: 10,
			outputTokens: 5,
			cachedReadTokens: 2,
			cachedWriteTokens: 1,
			totalTokens: 18,
		});
		expect(
			liveChunks.some(
				update => typeof getChunkMessageId(update) === "string" && getChunkMessageId(update)!.length > 0,
			),
		).toBe(true);

		harness.abortController.abort();
		await Bun.sleep(0);
	});

	/**
	 * WHY: ACP has already shown the local branch, while another CLI can append
	 * a completed turn with cumulative usage to the same file. Replay only the
	 * new turn and report only the local request's usage. This does not cover
	 * concurrent writers or partially written foreign turns.
	 */
	it("replays each completed external turn once before the next prompt", async () => {
		const harness = await createHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.findSession(created.sessionId);
		if (!session) throw new Error("ACP session was not registered");
		await harness.agent.prompt({
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "Start the conversation." }],
		});
		const file = session.sessionManager.getSessionFile();
		if (!file) throw new Error("ACP session has no transcript file");

		const appendExternalTurn = async (marker: string): Promise<void> => {
			await appendOutOfBandEntries(file, harness.cwdA, external => {
				external.appendMessage({ role: "user", content: `Store ${marker}.`, timestamp: Date.now() });
				external.appendMessage(makeAssistantMessage(`Stored ${marker}.`));
			});
		};
		const visibleText = (): string[] =>
			harness.updates.flatMap(({ sessionId, update }) =>
				sessionId === created.sessionId &&
				(update.sessionUpdate === "user_message_chunk" || update.sessionUpdate === "agent_message_chunk") &&
				update.content.type === "text"
					? [update.content.text]
					: [],
			);
		const clearUpdates = (): void => {
			harness.updates.length = 0;
		};

		const firstMarker = "EXTERNAL-FIRST";
		await appendExternalTurn(firstMarker);
		clearUpdates();
		const afterExternal = await harness.agent.prompt({
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "What did the CLI store?" }],
		});
		expect(afterExternal.usage).toEqual({
			inputTokens: 10,
			outputTokens: 5,
			cachedReadTokens: 2,
			cachedWriteTokens: 1,
			totalTokens: 18,
		});
		const firstVisible = visibleText();
		expect(firstVisible.join("\\n")).toContain(firstMarker);
		expect(firstVisible.filter(text => text.includes(firstMarker))).toHaveLength(2);

		clearUpdates();
		await harness.agent.prompt({
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "Continue without another external write." }],
		});
		expect(visibleText().some(text => text.includes(firstMarker))).toBe(false);

		const secondMarker = "EXTERNAL-SECOND";
		await appendExternalTurn(secondMarker);
		clearUpdates();
		await harness.agent.prompt({
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "What was stored next?" }],
		});
		const secondVisible = visibleText();
		expect(secondVisible.join("\\n")).toContain(secondMarker);
		expect(secondVisible.filter(text => text.includes(secondMarker))).toHaveLength(2);
		expect(secondVisible.some(text => text.includes(firstMarker))).toBe(false);

		await harness.agent.closeSession({ sessionId: created.sessionId });
		const cold = await SessionManager.open(file, harness.cwdA);
		const coldText = cold
			.buildSessionContext()
			.messages.map(message => ("content" in message && typeof message.content === "string" ? message.content : ""))
			.join("\\n");
		expect(cold.getSessionId()).toBe(created.sessionId);
		expect(coldText).toContain("What did the CLI store?");
		expect(coldText).toContain(firstMarker);
		expect(coldText).toContain(secondMarker);
		expect(cold.getSessionFile()).toBe(file);
		await cold.close();
		harness.abortController.abort();
		await Bun.sleep(0);
	});

	// WHY: an adopted external turn must stay pending until a client accepted its replay.
	// Closes: losing the replay when delivery fails after the session adopted the turn.
	it("replays an adopted external turn on the next prompt after its delivery failed", async () => {
		const harness = await createHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.findSession(created.sessionId);
		if (!session) throw new Error("ACP session was not registered");
		await harness.agent.prompt({ sessionId: created.sessionId, prompt: [{ type: "text", text: "Start." }] });
		const file = session.sessionManager.getSessionFile();
		if (!file) throw new Error("ACP session has no transcript file");

		const marker = "EXTERNAL-RETRY";
		await appendOutOfBandEntries(file, harness.cwdA, external => {
			external.appendMessage({ role: "user", content: `Store ${marker}.`, timestamp: Date.now() });
			external.appendMessage(makeAssistantMessage(`Stored ${marker}.`));
			external.appendCustomMessageEntry("visible-custom", "VISIBLE-CUSTOM-REPLAY", true);
			external.appendCustomMessageEntry("hidden-custom", "HIDDEN-CUSTOM-REPLAY", false);
		});

		harness.updates.length = 0;
		harness.deliveryFailure.next = new Error("client connection dropped");
		await expect(
			harness.agent.prompt({ sessionId: created.sessionId, prompt: [{ type: "text", text: "First try." }] }),
		).rejects.toThrow("client connection dropped");

		harness.updates.length = 0;
		await harness.agent.prompt({ sessionId: created.sessionId, prompt: [{ type: "text", text: "Second try." }] });
		const replayed = harness.updates.flatMap(({ update }) =>
			(update.sessionUpdate === "user_message_chunk" || update.sessionUpdate === "agent_message_chunk") &&
			update.content.type === "text" &&
			update.content.text.includes(marker)
				? [update.content.text]
				: [],
		);
		expect(replayed).toHaveLength(2);
		const replayContent = harness.updates.flatMap(({ update }) =>
			(update.sessionUpdate === "user_message_chunk" || update.sessionUpdate === "agent_message_chunk") &&
			update.content.type === "text"
				? [update.content.text]
				: [],
		);
		expect(replayContent.join("\n")).toContain("VISIBLE-CUSTOM-REPLAY");
		expect(replayContent.join("\n")).not.toContain("HIDDEN-CUSTOM-REPLAY");
		await harness.agent.closeSession({ sessionId: created.sessionId });
		harness.abortController.abort();
		await Bun.sleep(0);
	});
	// Load and fork search across project buckets. Resume searches one bucket.
	// None may pick a history by recency or mutate either copy.
	for (const operation of ["load", "fork", "resume"] as const) {
		for (const scenario of ["first newer", "second newer", "second unavailable", "first unavailable"] as const) {
			if (operation === "resume" && scenario.endsWith("unavailable")) continue;
			it(`rejects a stored ID during ${operation} with the ${scenario} transcript`, async () => {
				const harness = await createHarness();
				const first = new FakeAgentSession(harness.cwdA);
				const second = new FakeAgentSession(operation === "resume" ? harness.cwdA : harness.cwdB);
				harness.sessions.push(first, second);
				first.sessionManager.appendMessage({ role: "user", content: "FIRST-HISTORY", timestamp: Date.now() });
				second.sessionManager.appendMessage({ role: "user", content: "SECOND-HISTORY", timestamp: Date.now() });
				await first.sessionManager.ensureOnDisk();
				await second.sessionManager.ensureOnDisk();
				await first.sessionManager.close();
				await second.sessionManager.close();
				const firstPath = first.sessionManager.getSessionFile()!;
				const secondPath = second.sessionManager.getSessionFile()!;
				const firstBytes = fs.readFileSync(firstPath, "utf8");
				const secondBytes = fs.readFileSync(secondPath, "utf8").replace(second.sessionId, first.sessionId);
				fs.writeFileSync(secondPath, secondBytes);
				const older = new Date("2025-01-01T00:00:00Z");
				const newer = new Date("2025-01-02T00:00:00Z");
				fs.utimesSync(firstPath, older, scenario === "first newer" ? newer : older);
				fs.utimesSync(secondPath, older, scenario === "first newer" ? older : newer);
				const storedBefore = (await SessionManager.listAll()).map(session => session.path).sort();
				const updatesBefore = harness.updates.length;
				const sessionsBefore = harness.sessions.length;
				// The file can disappear after listing but before the duplicate check.
				// For both unavailable cases, the first transcript is the older candidate.
				let unavailablePath: string | undefined;
				if (scenario === "first unavailable") unavailablePath = firstPath;
				if (scenario === "second unavailable") unavailablePath = secondPath;
				const realpath = fsp.realpath;
				const canonicalize = unavailablePath === undefined ? undefined : spyOn(fsp, "realpath");
				canonicalize?.mockImplementation(
					new Proxy(realpath, {
						async apply(target, receiver, args) {
							if (args[0] === unavailablePath) {
								throw Object.assign(new Error("transcript unavailable"), { code: "ENOENT" });
							}
							return Reflect.apply(target, receiver, args);
						},
					}),
				);
				try {
					const request = {
						sessionId: first.sessionId,
						cwd: operation === "resume" ? harness.cwdA : harness.cwdB,
						mcpServers: [],
					};
					const result =
						operation === "resume"
							? harness.agent.resumeSession(request)
							: operation === "load"
								? harness.agent.loadSession(request)
								: harness.agent.unstable_forkSession(request);
					await expect(result).rejects.toMatchObject({
						message: canonicalize ? "ACP could not verify the stored session ID" : "ACP session ID is ambiguous",
					});
					expect(harness.sessions).toHaveLength(sessionsBefore);
					expect(harness.updates).toHaveLength(updatesBefore);
					expect(fs.readFileSync(firstPath, "utf8")).toBe(firstBytes);
					expect(fs.readFileSync(secondPath, "utf8")).toBe(secondBytes);
					expect((await SessionManager.listAll()).map(session => session.path).sort()).toEqual(storedBefore);
				} finally {
					canonicalize?.mockRestore();
					harness.abortController.abort();
				}
			});
		}
	}

	it("forks an already-loaded session from its own path despite a copied stored ID", async () => {
		const harness = await createHarness();
		const loadedSessionIds: string[] = [];
		try {
			const original = new FakeAgentSession(harness.cwdA);
			harness.sessions.push(original);
			original.sessionManager.appendMessage({ role: "user", content: "loaded source", timestamp: Date.now() });
			await original.sessionManager.ensureOnDisk();
			await original.sessionManager.close();
			await harness.agent.loadSession({ sessionId: original.sessionId, cwd: harness.cwdA, mcpServers: [] });
			loadedSessionIds.push(original.sessionId);

			const copy = new FakeAgentSession(harness.cwdB);
			harness.sessions.push(copy);
			copy.sessionManager.appendMessage({ role: "user", content: "copied source", timestamp: Date.now() });
			await copy.sessionManager.ensureOnDisk();
			await copy.sessionManager.close();
			const lines = fs.readFileSync(copy.sessionManager.getSessionFile()!, "utf8").split("\n");
			lines[0] = JSON.stringify({ ...JSON.parse(lines[0]!), id: original.sessionId });
			fs.writeFileSync(copy.sessionManager.getSessionFile()!, lines.join("\n"));
			fs.utimesSync(original.sessionManager.getSessionFile()!, new Date(1_000), new Date(1_000));
			const newer = new Date(Date.now() + 60_000);
			fs.utimesSync(copy.sessionManager.getSessionFile()!, newer, newer);

			const forked = await harness.agent.unstable_forkSession({
				sessionId: original.sessionId,
				cwd: harness.cwdA,
				mcpServers: [],
			});
			loadedSessionIds.push(forked.sessionId);
			const messages = harness.findSession(forked.sessionId)!.sessionManager.buildSessionContext().messages;
			expect(forked.sessionId).not.toBe(original.sessionId);
			expect(messages.some(message => message.role === "user" && message.content === "loaded source")).toBe(true);
			expect(messages.some(message => message.role === "user" && message.content === "copied source")).toBe(false);
		} finally {
			try {
				await Promise.all(loadedSessionIds.map(sessionId => harness.agent.closeSession({ sessionId })));
			} finally {
				harness.abortController.abort();
			}
		}
	});

	for (const operation of ["load", "fork"] as const) {
		for (const missingId of ["", "missing-session-id"]) {
			it(`rejects an unknown stored ID during ${operation} (${missingId ? "absent" : "empty"})`, async () => {
				const harness = await createHarness();
				try {
					const unrelated = new FakeAgentSession(harness.cwdB);
					harness.sessions.push(unrelated);
					unrelated.sessionManager.appendMessage({
						role: "user",
						content: "unrelated history",
						timestamp: Date.now(),
					});
					await unrelated.sessionManager.ensureOnDisk();
					await unrelated.sessionManager.close();
					const sessionsBefore = harness.sessions.length;
					const updatesBefore = harness.updates.length;
					const request = { sessionId: missingId, cwd: harness.cwdA, mcpServers: [] };

					await expect(
						operation === "load"
							? harness.agent.loadSession(request)
							: harness.agent.unstable_forkSession(request),
					).rejects.toMatchObject({ message: `ACP session not found: ${missingId}` });
					expect(harness.sessions).toHaveLength(sessionsBefore);
					expect(harness.updates).toHaveLength(updatesBefore);
				} finally {
					harness.abortController.abort();
				}
			});
		}
	}

	it.each(["live", "cold"] as const)("replays displayable messages from a %s compacted session", async mode => {
		const harness = await createHarness();
		const { sessionId } = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.sessions.at(-1)!;
		const manager = session.sessionManager;
		try {
			manager.appendMessage({ role: "user", content: "EARLY-USER-ORIGINAL", timestamp: Date.now() });
			manager.appendMessage(makeAssistantMessage("EARLY-ASSISTANT-ORIGINAL"));
			manager.appendCustomMessageEntry("early-visible", "EARLY-VISIBLE-CUSTOM", true);
			manager.appendCustomMessageEntry("early-hidden", "EARLY-HIDDEN-CUSTOM", false);
			const tailUserId = manager.appendMessage({
				role: "user",
				content: "TAIL-USER-ORIGINAL",
				timestamp: Date.now(),
			});
			manager.appendMessage(makeAssistantMessage("TAIL-ASSISTANT-ORIGINAL"));
			manager.appendCompaction("COMPACTION-SUMMARY", undefined, tailUserId, 1000);
			manager.appendCustomMessageEntry("late-visible", "LATE-VISIBLE-CUSTOM", true);
			manager.appendCustomMessageEntry("late-hidden", "LATE-HIDDEN-CUSTOM", false);
			manager.appendCustomMessageEntry("late-default", "LATE-DEFAULT-CUSTOM", undefined);
			await manager.ensureOnDisk();
			await manager.flush();
			const file = manager.getSessionFile();
			if (!file) throw new Error("ACP session has no transcript file");
			if (mode === "cold") {
				await harness.agent.closeSession({ sessionId });
				expect(session.disposed).toBe(true);
			}

			harness.updates.length = 0;
			await harness.agent.loadSession({ sessionId, cwd: harness.cwdA, mcpServers: [] });
			const loaded = harness.sessions.at(-1)!;
			expect(loaded.sessionId).toBe(sessionId);
			expect(loaded.sessionManager.getSessionFile()).toBe(file);
			expect(loaded === session).toBe(mode === "live");
			const replay = harness.updates.flatMap(({ update }) =>
				(update.sessionUpdate === "user_message_chunk" || update.sessionUpdate === "agent_message_chunk") &&
				update.content.type === "text"
					? [update.content.text]
					: [],
			);
			expect(replay).toEqual([
				"EARLY-USER-ORIGINAL",
				"EARLY-ASSISTANT-ORIGINAL",
				"EARLY-VISIBLE-CUSTOM",
				"TAIL-USER-ORIGINAL",
				"TAIL-ASSISTANT-ORIGINAL",
				"LATE-VISIBLE-CUSTOM",
			]);
		} finally {
			await harness.agent.closeSession({ sessionId });
			harness.abortController.abort();
		}
	});

	it("replays compacted assistant and tool content without warming it and appends the next prompt", async () => {
		const harness = await createHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		try {
			const original = harness.findSession(created.sessionId);
			if (!original) throw new Error("ACP session was not registered");
			const earlyToolCallId = "toolu_compacted_replay";
			const earlyPayload = Array.from({ length: 33 }, (_, index) => ({
				type: "text" as const,
				text: `EARLY-TOOL-PAYLOAD-${index}:${"x".repeat(256 * 1024)}`,
			}));
			const earlyDetails = { marker: "EARLY-TOOL-DETAILS", retained: true };
			original.sessionManager.appendMessage({ role: "user", content: "run the early tool", timestamp: Date.now() });
			const assistantId = original.sessionManager.appendMessage({
				role: "assistant",
				content: [
					{ type: "text", text: "EARLY-ASSISTANT-COLD" },
					{ type: "toolCall", id: earlyToolCallId, name: "inspect", arguments: { target: "early-file" } },
					{ type: "toolCall", id: "toolu_dangling", name: "inspect", arguments: {} },
				],
				api: "anthropic-messages",
				provider: "anthropic",
				model: TEST_MODELS[0].id,
				usage: { ...emptyUsage(), input: 1, output: 1, totalTokens: 2 },
				stopReason: "toolUse",
				timestamp: Date.now(),
			});
			const toolResultId = original.sessionManager.appendMessage({
				role: "toolResult",
				toolCallId: earlyToolCallId,
				toolName: "inspect",
				content: earlyPayload,
				details: earlyDetails,
				isError: false,
				timestamp: Date.now(),
			});
			const tailUserId = original.sessionManager.appendMessage({
				role: "user",
				content: "TAIL-USER-KEPT",
				timestamp: Date.now(),
			});
			original.sessionManager.appendMessage(makeAssistantMessage("TAIL-ASSISTANT-KEPT"));
			original.sessionManager.appendCompaction("compact the early turn", undefined, tailUserId, 1000);
			await original.sessionManager.ensureOnDisk();
			await original.sessionManager.flush();
			const file = original.sessionManager.getSessionFile();
			if (!file) throw new Error("ACP session has no transcript file");
			expect(fs.statSync(file).size).toBeGreaterThanOrEqual(STREAM_LOAD_THRESHOLD_BYTES);
			const jsonlFilesBefore = fs
				.readdirSync(path.dirname(file))
				.filter(name => name.endsWith(".jsonl"))
				.sort();

			await harness.agent.closeSession({ sessionId: created.sessionId });
			harness.updates.length = 0;
			await harness.agent.loadSession({ sessionId: created.sessionId, cwd: harness.cwdA, mcpServers: [] });
			const reopened = harness.sessions.at(-1);
			if (!reopened) throw new Error("cold-loaded ACP session was not registered");
			expect(reopened).not.toBe(original);
			expect(reopened.sessionManager.getSessionFile()).toBe(file);
			// Windows does not pin session file readers, so its replay starts warm.
			if (process.platform !== "win32") {
				const branch = reopened.sessionManager.getBranch();
				const assistant = branch.find(entry => entry.id === assistantId);
				const toolResult = branch.find(entry => entry.id === toolResultId);
				if (assistant?.type !== "message" || toolResult?.type !== "message") {
					throw new Error("Cold entries are missing from the reopened transcript");
				}
				expect(coldFieldsOf(toolResult.message)?.includes("content")).toBe(true);
				expect(coldFieldsOf(assistant.message)?.includes("content")).toBe(true);
			}

			const toolUpdates = harness.updates
				.filter(notification => notification.sessionId === created.sessionId)
				.map(notification => notification.update)
				.filter(update => "toolCallId" in update && update.toolCallId === earlyToolCallId);
			const start = toolUpdates.find(update => update.sessionUpdate === "tool_call");
			const completion = toolUpdates.find(
				update => update.sessionUpdate === "tool_call_update" && update.status === "completed",
			);
			if (!start || !completion)
				throw new Error("Expected both start and completion updates for the replayed tool call");
			expect(start).toEqual(
				expect.objectContaining({
					sessionUpdate: "tool_call",
					toolCallId: earlyToolCallId,
					rawInput: { target: "early-file" },
				}),
			);
			expect(completion).toEqual(
				expect.objectContaining({
					sessionUpdate: "tool_call_update",
					toolCallId: earlyToolCallId,
					rawOutput: expect.objectContaining({ content: earlyPayload, details: earlyDetails }),
				}),
			);
			const replayText = harness.updates
				.filter(notification => notification.sessionId === created.sessionId)
				.flatMap(({ update }) =>
					(update.sessionUpdate === "user_message_chunk" || update.sessionUpdate === "agent_message_chunk") &&
					update.content.type === "text"
						? [update.content.text]
						: [],
				)
				.join("\n");
			expect(replayText).toContain("EARLY-ASSISTANT-COLD");
			expect(
				harness.updates.some(({ update }) => "toolCallId" in update && update.toolCallId === "toolu_dangling"),
			).toBe(false);
			expect(replayText).toContain("TAIL-USER-KEPT");
			expect(replayText).toContain("TAIL-ASSISTANT-KEPT");
			expect(toolUpdates.indexOf(start)).toBeLessThan(toolUpdates.indexOf(completion));

			const entriesBeforePrompt = fs.statSync(file).size;

			await harness.agent.prompt({
				sessionId: created.sessionId,
				prompt: [{ type: "text", text: "continue after replay" }],
			});
			const jsonlFilesAfter = fs
				.readdirSync(path.dirname(file))
				.filter(name => name.endsWith(".jsonl"))
				.sort();
			expect(jsonlFilesAfter).toEqual(jsonlFilesBefore);
			expect(fs.statSync(file).size).toBeGreaterThan(entriesBeforePrompt);
			expect(reopened.sessionManager.getSessionFile()).toBe(file);
		} finally {
			await harness.agent.closeSession({ sessionId: created.sessionId });
			harness.abortController.abort();
		}
	});

	it("keeps cold compactions, custom messages, and todo snapshots cold during ACP replay", async () => {
		const harness = await createHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		try {
			const original = harness.findSession(created.sessionId);
			if (!original) throw new Error("ACP session was not registered");
			const bashToolCallId = "toolu_cold_bash_replay";
			const writeToolCallId = "toolu_cold_write_replay";
			const todoToolCallId = "toolu_cold_todo_replay";
			const largePayload = Array.from({ length: 33 }, (_, index) => ({
				type: "text" as const,
				text: `LARGE-PAYLOAD-${index}:${"y".repeat(256 * 1024)}`,
			}));
			const largeWriteContent = `WRITE-BODY:${"w".repeat(1024)}`;
			const visibleCustomText = `EARLY-VISIBLE-COLD:${"v".repeat(512)}`;
			const hiddenCustomText = `EARLY-HIDDEN-COLD:${"h".repeat(512)}`;
			const firstCompactionSummary = `FIRST-COMPACTION-SUMMARY:${"s".repeat(512)}`;

			original.sessionManager.appendMessage({ role: "user", content: "early turn", timestamp: Date.now() });
			original.sessionManager.appendMessage({
				role: "assistant",
				content: [
					{ type: "toolCall", id: bashToolCallId, name: "bash", arguments: { command: "echo early-cold" } },
					{
						type: "toolCall",
						id: writeToolCallId,
						name: "write",
						arguments: { path: "notes.txt", content: largeWriteContent },
					},
					{ type: "toolCall", id: todoToolCallId, name: "todo", arguments: { op: "init" } },
				],
				api: "anthropic-messages",
				provider: "anthropic",
				model: TEST_MODELS[0].id,
				usage: { ...emptyUsage(), input: 1, output: 1, totalTokens: 2 },
				stopReason: "toolUse",
				timestamp: Date.now(),
			});
			original.sessionManager.appendMessage({
				role: "toolResult",
				toolCallId: bashToolCallId,
				toolName: "bash",
				content: [{ type: "text", text: "early-cold" }],
				isError: false,
				timestamp: Date.now(),
			});
			original.sessionManager.appendMessage({
				role: "toolResult",
				toolCallId: writeToolCallId,
				toolName: "write",
				content: largePayload,
				isError: false,
				timestamp: Date.now(),
			});
			const todoResultId = original.sessionManager.appendMessage({
				role: "toolResult",
				toolCallId: todoToolCallId,
				toolName: "todo",
				content: [{ type: "text", text: "Todo initialized" }],
				details: {
					phases: [{ name: "Cold Phase", tasks: [{ content: "Keep cold todo", status: "pending" }] }],
				},
				isError: false,
				timestamp: Date.now(),
			});
			const visibleCustomId = original.sessionManager.appendCustomMessageEntry(
				"cold-visible",
				visibleCustomText,
				true,
			);
			const hiddenCustomId = original.sessionManager.appendCustomMessageEntry(
				"cold-hidden",
				hiddenCustomText,
				false,
			);
			const middleUserId = original.sessionManager.appendMessage({
				role: "user",
				content: "MIDDLE-USER-TURN",
				timestamp: Date.now(),
			});
			original.sessionManager.appendMessage(makeAssistantMessage("MIDDLE-ASSISTANT-TURN"));
			const firstCompactionId = original.sessionManager.appendCompaction(
				firstCompactionSummary,
				undefined,
				middleUserId,
				1000,
			);
			const tailUserId = original.sessionManager.appendMessage({
				role: "user",
				content: "FINAL-TAIL-USER",
				timestamp: Date.now(),
			});
			original.sessionManager.appendMessage(makeAssistantMessage("FINAL-TAIL-ASSISTANT"));
			original.sessionManager.appendCompaction("second compaction", undefined, tailUserId, 2000);
			await original.sessionManager.ensureOnDisk();
			await original.sessionManager.flush();
			const file = original.sessionManager.getSessionFile();
			if (!file) throw new Error("ACP session has no transcript file");
			expect(fs.statSync(file).size).toBeGreaterThanOrEqual(STREAM_LOAD_THRESHOLD_BYTES);

			await harness.agent.closeSession({ sessionId: created.sessionId });
			harness.updates.length = 0;
			await harness.agent.loadSession({ sessionId: created.sessionId, cwd: harness.cwdA, mcpServers: [] });

			const reopened = harness.sessions.at(-1);
			if (!reopened) throw new Error("cold-loaded ACP session was not registered");
			// Windows does not pin session file readers, so its replay starts warm.
			if (process.platform !== "win32") {
				const branch = reopened.sessionManager.getBranch();
				const firstCompaction = branch.find(entry => entry.id === firstCompactionId);
				const visibleCustom = branch.find(entry => entry.id === visibleCustomId);
				const hiddenCustom = branch.find(entry => entry.id === hiddenCustomId);
				const todoResult = branch.find(entry => entry.id === todoResultId);
				if (
					firstCompaction?.type !== "compaction" ||
					visibleCustom?.type !== "custom_message" ||
					hiddenCustom?.type !== "custom_message" ||
					todoResult?.type !== "message"
				) {
					throw new Error("Expected cold compaction, custom, and todo entries on reopened branch");
				}
				expect(coldFieldsOf(firstCompaction)?.includes("summary")).toBe(true);
				expect(coldFieldsOf(visibleCustom)?.includes("content")).toBe(true);
				expect(coldFieldsOf(hiddenCustom)?.includes("content")).toBe(true);
				expect(coldFieldsOf(todoResult.message)?.includes("details")).toBe(true);
			}

			const bashCompletion = harness.updates
				.map(notification => notification.update)
				.find(
					update =>
						update.sessionUpdate === "tool_call_update" &&
						update.toolCallId === bashToolCallId &&
						update.status === "completed",
				);
			expect(bashCompletion).toEqual(
				expect.objectContaining({
					sessionUpdate: "tool_call_update",
					toolCallId: bashToolCallId,
					content: expect.arrayContaining([
						expect.objectContaining({
							type: "content",
							content: expect.objectContaining({ type: "text", text: "$ echo early-cold" }),
						}),
					]),
				}),
			);
			expect(
				harness.updates.some(
					({ update }) =>
						update.sessionUpdate === "tool_call" &&
						update.toolCallId === writeToolCallId &&
						typeof update.rawInput === "object",
				),
			).toBe(true);
			const planUpdate = harness.updates
				.map(notification => notification.update)
				.findLast(update => update.sessionUpdate === "plan");
			expect(planUpdate).toEqual({
				sessionUpdate: "plan",
				entries: [{ content: "Keep cold todo", priority: "medium", status: "pending" }],
			});
			const replayTexts = harness.updates.flatMap(({ update }) =>
				(update.sessionUpdate === "user_message_chunk" || update.sessionUpdate === "agent_message_chunk") &&
				update.content.type === "text"
					? [update.content.text]
					: [],
			);
			expect(replayTexts).toContain(visibleCustomText);
			expect(replayTexts).not.toContain(hiddenCustomText);
			expect(replayTexts).toContain("FINAL-TAIL-USER");
			expect(replayTexts).toContain("FINAL-TAIL-ASSISTANT");
		} finally {
			await harness.agent.closeSession({ sessionId: created.sessionId });
			harness.abortController.abort();
		}
	});

	it("stops replaying and closes a cold-loaded session when replay fails or aborts", async () => {
		const harness = await createHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const original = harness.findSession(created.sessionId);
		if (!original) throw new Error("ACP session was not registered");
		original.sessionManager.appendMessage({ role: "user", content: "FIRST-MSG", timestamp: Date.now() });
		original.sessionManager.appendMessage(makeAssistantMessage("SECOND-MSG"));
		original.sessionManager.appendMessage({ role: "user", content: "THIRD-MSG", timestamp: Date.now() });
		await original.sessionManager.ensureOnDisk();
		await original.sessionManager.flush();
		await harness.agent.closeSession({ sessionId: created.sessionId });

		try {
			harness.updates.length = 0;
			harness.deliveryFailure.next = new Error("transport broken during load");
			await expect(
				harness.agent.loadSession({ sessionId: created.sessionId, cwd: harness.cwdA, mcpServers: [] }),
			).rejects.toThrow("transport broken during load");
			const failedSession = harness.sessions.at(-1);
			expect(failedSession?.disposed).toBe(true);
			await expect(
				harness.agent.prompt({
					sessionId: created.sessionId,
					prompt: [{ type: "text", text: "should not reach disposed session" }],
				}),
			).rejects.toThrow(`Unsupported ACP session: ${created.sessionId}`);

			harness.updates.length = 0;
			const held = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			harness.deliveryFailure.holdNext = release.promise;
			harness.deliveryFailure.onHold = () => held.resolve();
			const abortedLoad = harness.agent.loadSession({
				sessionId: created.sessionId,
				cwd: harness.cwdA,
				mcpServers: [],
			});
			await held.promise;
			harness.abortController.abort(new Error("client timed out"));
			release.resolve();
			await expect(abortedLoad).rejects.toThrow("client timed out");
			const abortedSession = harness.sessions.at(-1);
			expect(abortedSession?.disposed).toBe(true);
			expect(harness.updates).toHaveLength(1);
		} finally {
			harness.abortController.abort();
		}
	});

	it("preserves an already-live session when a reload fails during replay", async () => {
		const harness = await createHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const liveSession = harness.findSession(created.sessionId);
		if (!liveSession) throw new Error("ACP session was not registered");
		liveSession.sessionManager.appendMessage({ role: "user", content: "LIVE-MSG", timestamp: Date.now() });
		try {
			harness.deliveryFailure.next = new Error("transient reload failure");
			await expect(
				harness.agent.loadSession({ sessionId: created.sessionId, cwd: harness.cwdA, mcpServers: [] }),
			).rejects.toThrow("transient reload failure");
			expect(liveSession.disposed).toBe(false);
			const response = await harness.agent.prompt({
				sessionId: created.sessionId,
				prompt: [{ type: "text", text: "still works" }],
			});
			expect(response.stopReason).toBe("end_turn");
		} finally {
			await harness.agent.closeSession({ sessionId: created.sessionId });
			harness.abortController.abort();
		}
	});

	it("only acknowledges pending external entries that branch replay actually yields", async () => {
		const harness = await createHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.findSession(created.sessionId);
		if (!session) throw new Error("ACP session was not registered");
		session.sessionManager.appendMessage({ role: "user", content: "SEED-MSG", timestamp: Date.now() });
		await session.sessionManager.ensureOnDisk();
		await session.sessionManager.flush();
		const file = session.sessionManager.getSessionFile();
		if (!file) throw new Error("ACP session has no transcript file");

		let externalUserId = "";
		let externalAssistantId = "";
		let visibleCustomId = "";
		let hiddenCustomId = "";
		let compactionId = "";
		let branchSummaryId = "";
		await appendOutOfBandEntries(file, harness.cwdA, external => {
			externalUserId = external.appendMessage({
				role: "user",
				content: "EXTERNAL-REPLAYED-USER",
				timestamp: Date.now(),
			});
			externalAssistantId = external.appendMessage(makeAssistantMessage("EXTERNAL-REPLAYED-ASSISTANT"));
			visibleCustomId = external.appendCustomMessageEntry("visible-note", "EXTERNAL-VISIBLE-CUSTOM", true);
			hiddenCustomId = external.appendCustomMessageEntry("hidden-note", "EXTERNAL-HIDDEN-CUSTOM", false);
			compactionId = external.appendCompaction("EXTERNAL-COMPACTION-SUMMARY", undefined, externalUserId, 500);
			branchSummaryId = external.branchWithSummary(external.getLeafId(), "EXTERNAL-BRANCH-SUMMARY");
		});

		try {
			harness.updates.length = 0;
			await harness.agent.loadSession({ sessionId: created.sessionId, cwd: harness.cwdA, mcpServers: [] });
			const replayedTexts = harness.updates.flatMap(({ update }) =>
				(update.sessionUpdate === "user_message_chunk" || update.sessionUpdate === "agent_message_chunk") &&
				update.content.type === "text"
					? [update.content.text]
					: [],
			);
			expect(replayedTexts).toContain("EXTERNAL-REPLAYED-USER");
			expect(replayedTexts).toContain("EXTERNAL-REPLAYED-ASSISTANT");
			expect(replayedTexts).toContain("EXTERNAL-VISIBLE-CUSTOM");
			expect(replayedTexts).not.toContain("EXTERNAL-HIDDEN-CUSTOM");
			expect(replayedTexts).not.toContain("EXTERNAL-COMPACTION-SUMMARY");
			expect(replayedTexts).not.toContain("EXTERNAL-BRANCH-SUMMARY");

			const seenPendingEntryIds: string[] = [];
			const buildDisplayMessages = session.buildDisplayMessagesForEntry.bind(session);
			session.buildDisplayMessagesForEntry = entry => {
				seenPendingEntryIds.push(entry.id);
				return buildDisplayMessages(entry);
			};
			await harness.agent.prompt({
				sessionId: created.sessionId,
				prompt: [{ type: "text", text: "after load" }],
			});

			expect(seenPendingEntryIds).not.toContain(externalUserId);
			expect(seenPendingEntryIds).not.toContain(externalAssistantId);
			expect(seenPendingEntryIds).not.toContain(visibleCustomId);
			expect(seenPendingEntryIds).toEqual(expect.arrayContaining([hiddenCustomId, compactionId, branchSummaryId]));
		} finally {
			await harness.agent.closeSession({ sessionId: created.sessionId });
			harness.abortController.abort();
		}
	});

	it("loads a stored session by ID when the client cwd has changed", async () => {
		const harness = await createHarness();
		const stored = new FakeAgentSession(harness.cwdA);
		harness.sessions.push(stored);
		stored.sessionManager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
		await stored.sessionManager.ensureOnDisk();
		await stored.sessionManager.flush();

		const loaded = await harness.agent.loadSession({
			sessionId: stored.sessionId,
			cwd: harness.cwdB,
			mcpServers: [],
		});

		expectAcpStructure(zLoadSessionResponse, loaded);
		expect(harness.sessions.at(-1)?.sessionId).toBe(stored.sessionId);
		expect(harness.sessions.at(-1)?.sessionManager.getCwd()).toBe(harness.cwdA);
		await expect(
			harness.agent.loadSession({
				sessionId: stored.sessionId,
				cwd: harness.cwdB,
				mcpServers: [],
			}),
		).rejects.toThrow(`ACP session ${stored.sessionId} is already loaded for ${harness.cwdA}, not ${harness.cwdB}`);

		harness.abortController.abort();
	});

	it("opens a stored session directly in its reachable recorded cwd without appending prompt_cache_invalidated", async () => {
		const root = await TempDir.create("veyyon-acp-cross-cwd-no-mutate-");
		const agentDir = root.join("agent");
		const sessionDir = root.join("sessions");
		const cwdA = root.join("project-a");
		const cwdB = root.join("project-b");
		await fsp.mkdir(agentDir, { recursive: true });
		await fsp.mkdir(sessionDir, { recursive: true });
		await fsp.mkdir(cwdA, { recursive: true });
		await fsp.mkdir(cwdB, { recursive: true });
		await fsp.writeFile(path.join(cwdA, "AGENTS.md"), "# Project A rules\nAlways use project A conventions.\n");
		await fsp.writeFile(path.join(cwdB, "AGENTS.md"), "# Project B rules\nAlways use project B conventions.\n");
		const authStorage = await AuthStorage.create(root.join("auth.db"));
		authStorage.setRuntimeApiKey(TEST_MODELS[0].provider, "test-key");
		const abortController = new AbortController();
		const updates: SessionNotification[] = [];
		const createdCwds: string[] = [];
		const openedSessions: AgentSession[] = [];
		const connection = {
			sessionUpdate: async (notification: SessionNotification) => {
				updates.push(notification);
			},
			signal: abortController.signal,
			closed: Promise.withResolvers<void>().promise,
		} as unknown as AgentSideConnection;
		const makeRealSession = async (sessionCwd: string): Promise<AgentSession> => {
			createdCwds.push(sessionCwd);
			const { session } = await createAgentSession({
				cwd: sessionCwd,
				agentDir,
				authStorage,
				sessionManager: SessionManager.create(sessionCwd, sessionDir),
				settings: Settings.isolated({}),
				modelRegistry: new ModelRegistry(authStorage, root.join("models.yml")),
				model: TEST_MODELS[0],
				toolNames: ["read"],
				disableExtensionDiscovery: true,
				skills: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
			});
			openedSessions.push(session);
			return session;
		};
		const agent = new AcpAgent(connection, makeRealSession, undefined, undefined, sessionDir);
		try {
			await agent.initialize({
				protocolVersion: 1,
				clientCapabilities: {},
			} as Parameters<typeof agent.initialize>[0]);

			const seed = await makeRealSession(cwdA);
			seed.sessionManager.appendMessage({ role: "user", content: "PERSISTED-IN-PROJECT-A", timestamp: Date.now() });
			await seed.sessionManager.ensureOnDisk();
			await seed.sessionManager.flush();
			const sessionId = seed.sessionId;
			const sessionFile = seed.sessionManager.getSessionFile();
			if (!sessionFile) throw new Error("Expected persisted transcript file");
			await seed.dispose();

			const textBeforeLoad = await fsp.readFile(sessionFile, "utf-8");
			createdCwds.length = 0;
			updates.length = 0;

			await agent.loadSession({ sessionId, cwd: cwdB, mcpServers: [] });
			const loadedSession = openedSessions.at(-1);
			if (!loadedSession) throw new Error("Expected loaded session");
			await loadedSession.sessionManager.flush();

			expect(createdCwds).toEqual([path.resolve(cwdA)]);
			expect(loadedSession.sessionManager.getCwd()).toBe(path.resolve(cwdA));
			const textAfterLoad = await fsp.readFile(sessionFile, "utf-8");
			expect(textAfterLoad).not.toContain("prompt_cache_invalidated");
			expect(textAfterLoad).toBe(textBeforeLoad);

			// When the recorded cwd no longer exists, loadSession falls back to the client's cwd cleanly.
			await agent.closeSession({ sessionId });
			await fsp.rm(cwdA, { recursive: true, force: true });
			createdCwds.length = 0;
			await agent.loadSession({ sessionId, cwd: cwdB, mcpServers: [] });
			expect(createdCwds).toEqual([path.resolve(cwdB)]);
			expect(openedSessions.at(-1)?.sessionManager.getCwd()).toBe(path.resolve(cwdB));
			await agent.closeSession({ sessionId });
		} finally {
			abortController.abort();
			await setImmediate();
			for (const session of openedSessions) {
				await session.dispose().catch(() => {});
			}
			authStorage.close();
			await root.remove();
		}
	}, 30_000);

	it("scopes ACP listSessions, loadSession, resumeSession, forkSession, and _veyyon listing to --session-dir", async () => {
		const harness = await createHarness();
		const isolatedDir = path.join(path.dirname(harness.cwdA), "isolated-sessions");
		await fsp.mkdir(isolatedDir, { recursive: true });

		// Create a session in the default directory AND a separate isolated copy with a distinct marker.
		const defaultSession = new FakeAgentSession(harness.cwdA);
		defaultSession.sessionManager.appendMessage({ role: "user", content: "DEFAULT-DIR-ONLY", timestamp: Date.now() });
		await defaultSession.sessionManager.ensureOnDisk();
		await defaultSession.sessionManager.flush();
		const defaultFile = defaultSession.sessionManager.getSessionFile();
		if (!defaultFile) throw new Error("Expected default session file");
		const sharedSessionId = defaultSession.sessionId;
		await defaultSession.dispose();

		// Copy the session file with the SAME sessionId into isolatedDir and append a marker only in isolatedDir.
		const isolatedFile = path.join(isolatedDir, path.basename(defaultFile));
		await fsp.copyFile(defaultFile, isolatedFile);
		const isolatedWriter = await SessionManager.open(isolatedFile, isolatedDir);
		isolatedWriter.appendMessage({ role: "user", content: "ISOLATED-COPY-ONLY", timestamp: Date.now() });
		await isolatedWriter.flush();
		await isolatedWriter.close();

		const updates: SessionNotification[] = [];
		const abortController = new AbortController();
		const isolatedSessions: FakeAgentSession[] = [];
		const connection = {
			sessionUpdate: async (notification: SessionNotification) => {
				updates.push(notification);
			},
			signal: abortController.signal,
			closed: Promise.withResolvers<void>().promise,
		} as unknown as AgentSideConnection;
		const agent = new AcpAgent(
			connection,
			async cwd => {
				const session = new FakeAgentSession(cwd);
				session.sessionManager = SessionManager.create(cwd, isolatedDir);
				session.sessionId = session.sessionManager.getSessionId();
				session.agent.sessionId = session.sessionId;
				isolatedSessions.push(session);
				return session as unknown as AgentSession;
			},
			undefined,
			undefined,
			isolatedDir,
		);

		try {
			// listSessions must only see isolatedDir (and filter by cwd when given).
			const listedAll = await agent.listSessions({});
			expect(listedAll.sessions.map(session => session.sessionId)).toEqual([sharedSessionId]);
			const listedCwdA = await agent.listSessions({ cwd: harness.cwdA });
			expect(listedCwdA.sessions.map(session => session.sessionId)).toEqual([sharedSessionId]);
			const listedCwdB = await agent.listSessions({ cwd: harness.cwdB });
			expect(listedCwdB.sessions).toEqual([]);

			// _veyyon/sessions/listAll and _veyyon/chats/byCwd must also stay inside isolatedDir.
			const extAll = (await agent.extMethod("_veyyon/sessions/listAll", {})) as {
				sessions: Array<{ sessionId: string }>;
			};
			expect(extAll.sessions.map(session => session.sessionId)).toEqual([sharedSessionId]);
			const extCwdB = (await agent.extMethod("_veyyon/chats/byCwd", { cwd: harness.cwdB })) as {
				sessions: Array<{ sessionId: string }>;
			};
			expect(extCwdB.sessions).toEqual([]);

			// resumeSession refuses foreign cwd inside isolatedDir.
			await expect(agent.resumeSession({ sessionId: sharedSessionId, cwd: harness.cwdB })).rejects.toThrow(
				`ACP session not found: ${sharedSessionId}`,
			);

			// loadSession resolves the isolated copy even though defaultDir holds the same sessionId (no ambiguity error!).
			const defaultSizeBefore = fs.statSync(defaultFile).size;
			const isolatedSizeBefore = fs.statSync(isolatedFile).size;
			await agent.loadSession({ sessionId: sharedSessionId, cwd: harness.cwdB, mcpServers: [] });
			const replayedTexts = updates.flatMap(({ update }) =>
				update.sessionUpdate === "user_message_chunk" && update.content.type === "text"
					? [update.content.text]
					: [],
			);
			expect(replayedTexts).toContain("ISOLATED-COPY-ONLY");
			const loaded = isolatedSessions.at(-1);
			expect(loaded?.sessionManager.getSessionFile()).toBe(isolatedFile);

			// Follow-up prompt appends to the isolated copy only and leaves the default-dir original untouched.
			await agent.prompt({
				sessionId: sharedSessionId,
				prompt: [{ type: "text", text: "follow up on isolated copy" }],
			});
			await loaded?.sessionManager.flush();
			expect(fs.statSync(isolatedFile).size).toBeGreaterThan(isolatedSizeBefore);
			expect(fs.statSync(defaultFile).size).toBe(defaultSizeBefore);
			expect(fs.readdirSync(isolatedDir).filter(name => name.endsWith(".jsonl"))).toEqual([
				path.basename(isolatedFile),
			]);

			await agent.closeSession({ sessionId: sharedSessionId });
		} finally {
			abortController.abort();
			harness.abortController.abort();
		}
	});

	it("matches --session-dir cwd filters across equivalent symlinks and Windows drive-letter casing", async () => {
		const harness = await createHarness();
		const isolatedDir = path.join(path.dirname(harness.cwdA), "isolated-normalized-cwd");
		await fsp.mkdir(isolatedDir, { recursive: true });

		const resolvedCwdA = path.resolve(harness.cwdA);
		let aliasCwd: string;
		if (process.platform === "win32") {
			const drive = resolvedCwdA[0] ?? "C";
			const flippedDrive = drive === drive.toUpperCase() ? drive.toLowerCase() : drive.toUpperCase();
			aliasCwd = `${flippedDrive}${resolvedCwdA.slice(1)}`;
		} else {
			aliasCwd = path.join(path.dirname(resolvedCwdA), "project-a-symlink");
			await fsp.symlink(resolvedCwdA, aliasCwd, "dir");
		}
		expect(aliasCwd).not.toBe(resolvedCwdA);

		const writer = SessionManager.create(resolvedCwdA, isolatedDir);
		writer.appendMessage({ role: "user", content: "NORMALIZED-CWD-SESSION", timestamp: Date.now() });
		await writer.ensureOnDisk();
		await writer.flush();
		const sessionId = writer.getSessionId();
		await writer.close();

		const abortController = new AbortController();
		const openedSessions: FakeAgentSession[] = [];
		const connection = {
			sessionUpdate: async () => {},
			signal: abortController.signal,
			closed: Promise.withResolvers<void>().promise,
		} as unknown as AgentSideConnection;
		const agent = new AcpAgent(
			connection,
			async cwd => {
				const session = new FakeAgentSession(cwd);
				session.sessionManager = SessionManager.create(cwd, isolatedDir);
				session.sessionId = session.sessionManager.getSessionId();
				session.agent.sessionId = session.sessionId;
				openedSessions.push(session);
				return session as unknown as AgentSession;
			},
			undefined,
			undefined,
			isolatedDir,
		);

		try {
			const listed = await agent.listSessions({ cwd: aliasCwd });
			expect(listed.sessions.map(session => session.sessionId)).toEqual([sessionId]);

			const extByCwd = (await agent.extMethod("_veyyon/chats/byCwd", { cwd: aliasCwd })) as {
				sessions: Array<{ sessionId: string }>;
			};
			expect(extByCwd.sessions.map(session => session.sessionId)).toEqual([sessionId]);

			// Resuming from disk via aliasCwd succeeds, and re-resuming while active accepts aliasCwd too.
			await agent.resumeSession({ sessionId, cwd: aliasCwd });
			expect(openedSessions).toHaveLength(1);
			await agent.resumeSession({ sessionId, cwd: aliasCwd });
			expect(openedSessions).toHaveLength(1);

			await agent.closeSession({ sessionId });
		} finally {
			abortController.abort();
			harness.abortController.abort();
		}
	});

	it("disposes a freshly opened session and skips extension session_start when the connection aborts during open", async () => {
		const harness = await createHarness();
		const stored = new FakeAgentSession(harness.cwdA);
		stored.sessionManager.appendMessage({ role: "user", content: "stored", timestamp: Date.now() });
		await stored.sessionManager.ensureOnDisk();
		await stored.sessionManager.flush();
		const sessionId = stored.sessionId;
		await stored.dispose();

		const abortController = new AbortController();
		const switchEntered = Promise.withResolvers<void>();
		const releaseSwitch = Promise.withResolvers<void>();
		let sessionStartEvents = 0;
		let createdSession: FakeAgentSession | undefined;
		const connection = {
			sessionUpdate: async () => {},
			signal: abortController.signal,
			closed: Promise.withResolvers<void>().promise,
		} as unknown as AgentSideConnection;
		const agent = new AcpAgent(connection, async cwd => {
			const session = new FakeAgentSession(cwd);
			(session as unknown as { extensionRunner: unknown }).extensionRunner = {
				initialize: () => {},
				emit: async (event: { type: string }) => {
					if (event.type === "session_start") sessionStartEvents += 1;
				},
			};
			const realSwitch = session.switchSession.bind(session);
			session.switchSession = async sessionPath => {
				switchEntered.resolve();
				await releaseSwitch.promise;
				return await realSwitch(sessionPath);
			};
			createdSession = session;
			return session as unknown as AgentSession;
		});

		try {
			await agent.initialize({
				protocolVersion: 1,
				clientCapabilities: {},
			} as Parameters<typeof agent.initialize>[0]);

			const pendingLoad = agent.loadSession({ sessionId, cwd: harness.cwdA, mcpServers: [] });
			await switchEntered.promise;
			abortController.abort(new Error("client timed out during open"));
			releaseSwitch.resolve();

			await expect(pendingLoad).rejects.toThrow("client timed out during open");
			expect(createdSession?.disposed).toBe(true);
			expect(sessionStartEvents).toBe(0);
			await expect(
				agent.prompt({ sessionId, prompt: [{ type: "text", text: "after aborted open" }] }),
			).rejects.toThrow(`Unsupported ACP session: ${sessionId}`);
		} finally {
			abortController.abort();
			harness.abortController.abort();
		}
	});

	it("loads a stored session over ACP JSON-RPC after the client cwd changes", async () => {
		const harness = await createHarness();
		const stored = new FakeAgentSession(harness.cwdA);
		harness.sessions.push(stored);
		stored.sessionManager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
		await stored.sessionManager.ensureOnDisk();
		await stored.sessionManager.flush();

		const clientToAgent = new TransformStream();
		const agentToClient = new TransformStream();
		const client = {
			sessionUpdate: async () => {},
		} as unknown as Client;
		const loadedSessions: FakeAgentSession[] = [];
		const clientConnection = new ClientSideConnection(
			() => client,
			ndJsonStream(clientToAgent.writable, agentToClient.readable),
		);
		const serverConnection = createAcpConnection(
			ndJsonStream(agentToClient.writable, clientToAgent.readable),
			async cwd => {
				const session = new FakeAgentSession(cwd);
				loadedSessions.push(session);
				return session as unknown as AgentSession;
			},
		);

		try {
			await clientConnection.initialize({ protocolVersion: 1, clientCapabilities: {} });
			const loaded = await clientConnection.loadSession({
				sessionId: stored.sessionId,
				cwd: harness.cwdB,
				mcpServers: [],
			});

			expectAcpStructure(zLoadSessionResponse, loaded);
			expect(loadedSessions.at(-1)?.sessionId).toBe(stored.sessionId);
			expect(loadedSessions.at(-1)?.sessionManager.getCwd()).toBe(harness.cwdA);
		} finally {
			const closeTransport = async (writable: WritableStream<unknown>): Promise<void> => {
				for (let i = 0; i < 100 && writable.locked; i++) {
					await setImmediate();
				}
				await Promise.allSettled([writable.close()]);
			};
			await Promise.all([closeTransport(clientToAgent.writable), closeTransport(agentToClient.writable)]);
			await Promise.allSettled([clientConnection.closed, serverConnection.closed]);
			harness.abortController.abort();
		}
	});

	it("refuses to resume a cold stored session from a foreign cwd", async () => {
		const harness = await createHarness();
		const stored = new FakeAgentSession(harness.cwdA);
		harness.sessions.push(stored);
		stored.sessionManager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
		await stored.sessionManager.ensureOnDisk();
		await stored.sessionManager.flush();

		try {
			await expect(harness.agent.resumeSession({ sessionId: stored.sessionId, cwd: harness.cwdB })).rejects.toThrow(
				`ACP session not found: ${stored.sessionId}`,
			);
		} finally {
			harness.abortController.abort();
		}
	});

	it("resumes stored and already-loaded sessions without replay, but rejects a missing ID or foreign cwd", async () => {
		const harness = await createHarness();
		const stored = new FakeAgentSession(harness.cwdA);
		stored.sessionManager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
		stored.sessionManager.appendMessage(makeAssistantMessage("reply", "reasoning"));
		await stored.sessionManager.ensureOnDisk();
		await stored.sessionManager.close();

		const resumed = await harness.agent.resumeSession({ sessionId: stored.sessionId, cwd: harness.cwdA });
		expectAcpStructure(zResumeSessionResponse, resumed);
		expect(
			harness.updates.filter(
				update =>
					update.sessionId === stored.sessionId &&
					(update.update.sessionUpdate === "user_message_chunk" ||
						update.update.sessionUpdate === "agent_message_chunk"),
			),
		).toEqual([]);
		const file = stored.sessionManager.getSessionFile();
		if (!file) throw new Error("Stored session has no transcript file");
		await appendOutOfBandEntries(file, harness.cwdA, external => {
			external.appendMessage({ role: "user", content: "EXTERNAL-AFTER-RESUME", timestamp: Date.now() });
			external.appendMessage(makeAssistantMessage("external reply"));
		});
		harness.updates.length = 0;
		await harness.agent.prompt({
			sessionId: stored.sessionId,
			prompt: [{ type: "text", text: "continue" }],
		});
		const resumedReplay = harness.updates.flatMap(({ update }) =>
			(update.sessionUpdate === "user_message_chunk" || update.sessionUpdate === "agent_message_chunk") &&
			update.content.type === "text"
				? [update.content.text]
				: [],
		);
		expect(resumedReplay.join("\n")).toContain("EXTERNAL-AFTER-RESUME");
		expect(resumedReplay.join("\n")).not.toContain("hello");
		expect(resumedReplay.join("\n")).not.toContain("reasoning");

		const loaded = harness.findSession(stored.sessionId)!;
		const copy = new FakeAgentSession(harness.cwdA);
		copy.sessionManager.appendMessage({ role: "user", content: "copied history", timestamp: Date.now() });
		await copy.sessionManager.ensureOnDisk();
		await copy.sessionManager.close();
		const copyPath = copy.sessionManager.getSessionFile()!;
		const copyBytes = fs.readFileSync(copyPath, "utf8").replace(copy.sessionId, stored.sessionId);
		fs.writeFileSync(copyPath, copyBytes);

		const sessionsBefore = harness.sessions.length;
		expectAcpStructure(
			zResumeSessionResponse,
			await harness.agent.resumeSession({ sessionId: stored.sessionId, cwd: harness.cwdA }),
		);
		expect(harness.sessions).toHaveLength(sessionsBefore);
		expect(loaded.sessionManager.getSessionFile()).toBe(file);

		await expect(harness.agent.resumeSession({ sessionId: stored.sessionId, cwd: harness.cwdB })).rejects.toThrow(
			`ACP session ${stored.sessionId} is already loaded for`,
		);
		await expect(harness.agent.resumeSession({ sessionId: "no-such-session", cwd: harness.cwdA })).rejects.toThrow(
			"ACP session not found: no-such-session",
		);

		harness.abortController.abort();
		await Bun.sleep(0);
	});

	it.each([
		{ name: "without deltas", secondDelta: undefined },
		{ name: "with a second-message delta", secondDelta: "second delta" },
	])("keeps synchronous assistant messages distinct $name", async ({ secondDelta }) => {
		const harness = await createHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.findSession(created.sessionId);
		if (!session) throw new Error("session not registered");

		const firstMessage = makeAssistantMessage("first reply");
		const secondMessage = makeAssistantMessage(secondDelta ?? "second reply");
		session.prompt = async (text: string): Promise<boolean> => {
			session.promptCalls.push(text);
			session.isStreaming = true;
			for (const listener of session.listeners()) {
				listener({ type: "message_start", message: firstMessage } as AgentSessionEvent);
				listener({ type: "message_end", message: firstMessage } as AgentSessionEvent);
				listener({ type: "message_start", message: secondMessage } as AgentSessionEvent);
				if (secondDelta !== undefined) {
					listener({
						type: "message_update",
						message: secondMessage,
						assistantMessageEvent: { type: "text_delta", delta: secondDelta },
					} as AgentSessionEvent);
				}
				listener({ type: "message_end", message: secondMessage } as AgentSessionEvent);
			}
			session.sessionManager.appendMessage(firstMessage);
			session.sessionManager.appendMessage(secondMessage);
			for (const listener of session.listeners()) {
				listener({ type: "agent_end", messages: [firstMessage, secondMessage] } as AgentSessionEvent);
			}
			session.isStreaming = false;
			return true;
		};

		await harness.agent.prompt({
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "Say two replies" }],
		});

		const chunks = harness.updates.filter(
			(
				update,
			): update is SessionNotification & {
				update: Extract<SessionNotification["update"], { sessionUpdate: "agent_message_chunk" }>;
			} => update.sessionId === created.sessionId && update.update.sessionUpdate === "agent_message_chunk",
		);
		expect(chunks.map(chunk => chunk.update.content)).toEqual(
			secondDelta === undefined
				? [
						{ type: "text", text: "first reply" },
						{ type: "text", text: "second reply" },
					]
				: [
						{ type: "text", text: "first reply" },
						{ type: "text", text: "second delta" },
					],
		);
		expect(chunks.map(getChunkMessageId)).toHaveLength(2);
		expect(new Set(chunks.map(getChunkMessageId)).size).toBe(2);
		expectAcpNotifications(harness.updates);

		harness.abortController.abort();
		await setTimeout(0);
	});

	it("keeps the full T3 text in one message when message_start arrives after its first delta", async () => {
		const harness = await createHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.findSession(created.sessionId);
		if (!session) throw new Error("session not registered");

		const firstMessage = makeAssistantMessage("T3-VERIFY-20261101");
		const secondMessage = makeAssistantMessage("second answer");
		session.prompt = async (text: string): Promise<boolean> => {
			session.promptCalls.push(text);
			session.isStreaming = true;
			for (const listener of session.listeners()) {
				listener({
					type: "message_update",
					message: firstMessage,
					assistantMessageEvent: { type: "text_delta", delta: "T3-VERIFY" },
				} as AgentSessionEvent);
				listener({ type: "message_start", message: firstMessage } as AgentSessionEvent);
				listener({
					type: "message_update",
					message: firstMessage,
					assistantMessageEvent: { type: "text_delta", delta: "-20261101" },
				} as AgentSessionEvent);
				listener({ type: "message_end", message: firstMessage } as AgentSessionEvent);
				listener({
					type: "message_update",
					message: secondMessage,
					assistantMessageEvent: { type: "text_delta", delta: "second answer" },
				} as AgentSessionEvent);
				listener({ type: "message_end", message: secondMessage } as AgentSessionEvent);
			}
			session.sessionManager.appendMessage(firstMessage);
			session.sessionManager.appendMessage(secondMessage);
			for (const listener of session.listeners()) {
				listener({ type: "agent_end", messages: [firstMessage, secondMessage] } as AgentSessionEvent);
			}
			session.isStreaming = false;
			return true;
		};

		await harness.agent.prompt({
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "Say T3" }],
		});

		const chunks = harness.updates.filter(
			(
				update,
			): update is SessionNotification & {
				update: Extract<SessionNotification["update"], { sessionUpdate: "agent_message_chunk" }>;
			} => update.sessionId === created.sessionId && update.update.sessionUpdate === "agent_message_chunk",
		);
		const firstId = getChunkMessageId(chunks[0]!);
		expect(
			chunks
				.filter(chunk => getChunkMessageId(chunk) === firstId)
				.map(chunk => (chunk.update.content.type === "text" ? chunk.update.content.text : ""))
				.join(""),
		).toBe("T3-VERIFY-20261101");
		expect(chunks.filter(chunk => getChunkMessageId(chunk) === firstId).map(chunk => chunk.update.content)).toEqual([
			{ type: "text", text: "T3-VERIFY" },
			{ type: "text", text: "-20261101" },
		]);
		expect(chunks.map(chunk => getChunkMessageId(chunk))).toHaveLength(3);
		expect(chunks.map(chunk => getChunkMessageId(chunk))).toEqual([firstId, firstId, getChunkMessageId(chunks[2]!)]);
		expect(new Set(chunks.map(chunk => getChunkMessageId(chunk))).size).toBe(2);
		expect(getChunkMessageId(chunks[2]!)).not.toBe(firstId);
		expectAcpNotifications(harness.updates);

		harness.abortController.abort();
		await setTimeout(0);
	});

	it("delivers the final visible answer when agent_end overtakes the assistant message_end (#4902)", async () => {
		const harness = await createHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.findSession(created.sessionId);
		if (!session) throw new Error("session not registered");

		// Live turn as observed through the prompt subscription when the
		// fire-and-forget assistant message_end handler loses the race against
		// the agent_end flush: thinking streams, then the turn ends. No
		// text_delta and no message_end ever reach this subscriber — the final
		// text exists only on the agent_end payload.
		const assistantMessage = makeAssistantMessage("Final visible answer.", "Considering the greeting.");
		session.prompt = async (text: string): Promise<boolean> => {
			session.promptCalls.push(text);
			session.isStreaming = true;
			for (const listener of session.listeners()) {
				listener({
					type: "message_update",
					message: assistantMessage,
					assistantMessageEvent: { type: "thinking_delta", delta: "Considering the greeting." },
				} as AgentSessionEvent);
			}
			session.sessionManager.appendMessage(assistantMessage);
			for (const listener of session.listeners()) {
				listener({ type: "agent_end", messages: [assistantMessage] } as AgentSessionEvent);
			}
			session.isStreaming = false;
			return true;
		};

		const response = await harness.agent.prompt({
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "Say hello" }],
		});
		expectAcpStructure(zPromptResponse, response);
		expect(response.stopReason).toBe("end_turn");

		const chunks = harness.updates.filter(update => update.sessionId === created.sessionId);
		const thoughtChunks = chunks.filter(update => update.update.sessionUpdate === "agent_thought_chunk");
		const messageChunks = chunks.filter(update => update.update.sessionUpdate === "agent_message_chunk");
		expect(thoughtChunks).toHaveLength(1);
		// The visible answer must reach the client exactly once even though the
		// assistant message_end never arrived on this subscription.
		expect(messageChunks).toHaveLength(1);
		expect(messageChunks[0]?.update).toEqual(
			expect.objectContaining({
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: "Final visible answer." },
			}),
		);
		// Flushed answer belongs to the same live message as the thought chunk.
		expect(getChunkMessageId(messageChunks[0]!)).toBe(getChunkMessageId(thoughtChunks[0]!)!);
		expectAcpNotifications(harness.updates);

		harness.abortController.abort();
		await Bun.sleep(0);
	});

	it("does not duplicate the final answer when the assistant message_end arrives before agent_end", async () => {
		// Companion to the #4902 regression: when message_end IS delivered, its
		// fallback emission wins and the agent_end flush must stay silent.
		const harness = await createHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.findSession(created.sessionId);
		if (!session) throw new Error("session not registered");

		const assistantMessage = makeAssistantMessage("Composed offline.", "quiet planning");
		session.prompt = async (text: string): Promise<boolean> => {
			session.promptCalls.push(text);
			session.isStreaming = true;
			for (const listener of session.listeners()) {
				listener({
					type: "message_update",
					message: assistantMessage,
					assistantMessageEvent: { type: "thinking_delta", delta: "quiet planning" },
				} as AgentSessionEvent);
			}
			for (const listener of session.listeners()) {
				listener({ type: "message_end", message: assistantMessage } as AgentSessionEvent);
			}
			session.sessionManager.appendMessage(assistantMessage);
			for (const listener of session.listeners()) {
				listener({ type: "agent_end", messages: [assistantMessage] } as AgentSessionEvent);
			}
			session.isStreaming = false;
			return true;
		};

		const response = await harness.agent.prompt({
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "Say hello" }],
		});
		expectAcpStructure(zPromptResponse, response);

		const messageChunks = harness.updates.filter(
			update => update.sessionId === created.sessionId && update.update.sessionUpdate === "agent_message_chunk",
		);
		expect(messageChunks).toHaveLength(1);
		expect(messageChunks[0]?.update).toEqual(
			expect.objectContaining({
				content: { type: "text", text: "Composed offline." },
			}),
		);
		expectAcpNotifications(harness.updates);

		harness.abortController.abort();
		await Bun.sleep(0);
	});

	it("surfaces a provider error that reaches the client only via agent_end", async () => {
		// A request that fails before streaming any assistant events (e.g.
		// GitHub Copilot's HTTP 400 model_not_supported after retries) emits no
		// message_update/message_end — only agent_end carrying an empty
		// assistant message with errorMessage. The client must still see why
		// the turn ended instead of a silent stop.
		const harness = await createHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.findSession(created.sessionId);
		if (!session) throw new Error("session not registered");

		const errorText =
			"GitHub Copilot rejected this model (HTTP 400 model_not_supported) after retries. Try again in a few seconds.";
		const failedMessage = {
			...makeAssistantMessage(""),
			stopReason: "error" as const,
			errorMessage: errorText,
		};
		session.prompt = async (text: string): Promise<boolean> => {
			session.promptCalls.push(text);
			session.isStreaming = true;
			session.sessionManager.appendMessage(failedMessage);
			for (const listener of session.listeners()) {
				listener({ type: "agent_end", messages: [failedMessage] } as AgentSessionEvent);
			}
			session.isStreaming = false;
			return true;
		};

		const response = await harness.agent.prompt({
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "Say hello" }],
		});
		expectAcpStructure(zPromptResponse, response);

		const messageChunks = harness.updates.filter(
			update => update.sessionId === created.sessionId && update.update.sessionUpdate === "agent_message_chunk",
		);
		expect(messageChunks).toHaveLength(1);
		expect(messageChunks[0]?.update).toEqual(expect.objectContaining({ content: { type: "text", text: errorText } }));
		expectAcpNotifications(harness.updates);

		harness.abortController.abort();
		await Bun.sleep(0);
	});

	it("does not re-send a streamed error chunk from the agent_end fallback", async () => {
		// When the error DID stream (message_update with an `error` event maps
		// to an agent_message_chunk), the agent_end fallback must stay silent —
		// even though agent_end races the in-flight chunk delivery.
		const harness = await createHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.findSession(created.sessionId);
		if (!session) throw new Error("session not registered");

		const errorText = "upstream stream failed";
		const failedMessage = {
			...makeAssistantMessage(""),
			stopReason: "error" as const,
			errorMessage: errorText,
		};
		session.prompt = async (text: string): Promise<boolean> => {
			session.promptCalls.push(text);
			session.isStreaming = true;
			for (const listener of session.listeners()) {
				listener({
					type: "message_update",
					message: failedMessage,
					assistantMessageEvent: { type: "error", error: { errorMessage: errorText } },
				} as AgentSessionEvent);
			}
			session.sessionManager.appendMessage(failedMessage);
			for (const listener of session.listeners()) {
				listener({ type: "agent_end", messages: [failedMessage] } as AgentSessionEvent);
			}
			session.isStreaming = false;
			return true;
		};

		const response = await harness.agent.prompt({
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "Say hello" }],
		});
		expectAcpStructure(zPromptResponse, response);

		const messageChunks = harness.updates.filter(
			update => update.sessionId === created.sessionId && update.update.sessionUpdate === "agent_message_chunk",
		);
		expect(messageChunks).toHaveLength(1);
		expect(messageChunks[0]?.update).toEqual(expect.objectContaining({ content: { type: "text", text: errorText } }));
		expectAcpNotifications(harness.updates);

		harness.abortController.abort();
		await Bun.sleep(0);
	});

	it("replays assistant tool calls and matching results without duplicating the start", async () => {
		const harness = await createHarness();
		const stored = new FakeAgentSession(harness.cwdA);
		harness.sessions.push(stored);
		stored.sessionManager.appendMessage({ role: "user", content: "run tests", timestamp: Date.now() });
		stored.sessionManager.appendMessage({
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "toolu_bash_replay",
					name: "bash",
					arguments: { command: "npm test" },
				},
			],
			api: "anthropic-messages",
			provider: "anthropic",
			model: TEST_MODELS[0].id,
			usage: { ...emptyUsage(), input: 1, output: 1, totalTokens: 2 },
			stopReason: "toolUse",
			timestamp: Date.now(),
		});
		stored.sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "toolu_bash_replay",
			toolName: "bash",
			content: [{ type: "text", text: "tests passed" }],
			isError: false,
			timestamp: Date.now(),
		});
		await stored.sessionManager.ensureOnDisk();
		await stored.sessionManager.flush();

		await harness.agent.loadSession({
			sessionId: stored.sessionId,
			cwd: harness.cwdA,
			mcpServers: [],
		});

		const toolUpdates = harness.updates
			.filter(update => update.sessionId === stored.sessionId)
			.map(notification => notification.update)
			.filter(update => "toolCallId" in update && update.toolCallId === "toolu_bash_replay");
		const starts = toolUpdates.filter(update => update.sessionUpdate === "tool_call");
		const completions = toolUpdates.filter(
			update => update.sessionUpdate === "tool_call_update" && update.status === "completed",
		);

		expect(starts).toHaveLength(1);
		expect(starts[0]).toEqual(
			expect.objectContaining({
				sessionUpdate: "tool_call",
				toolCallId: "toolu_bash_replay",
				rawInput: { command: "npm test" },
			}),
		);
		expect(starts[0]).toEqual(
			expect.objectContaining({
				content: expect.arrayContaining([{ type: "content", content: { type: "text", text: "$ npm test" } }]),
			}),
		);
		expect(starts.some(update => "rawInput" in update && JSON.stringify(update.rawInput) === "{}")).toBe(false);
		expect(completions).toHaveLength(1);
		expect(completions[0]).toEqual(
			expect.objectContaining({
				content: expect.arrayContaining([{ type: "content", content: { type: "text", text: "tests passed" } }]),
			}),
		);

		harness.abortController.abort();
		await Bun.sleep(0);
	});

	it("preserves tool_use input payloads when replaying assistant tool calls", async () => {
		const harness = await createHarness();
		const stored = new FakeAgentSession(harness.cwdA);
		harness.sessions.push(stored);
		stored.sessionManager.appendMessage({ role: "user", content: "use custom tool", timestamp: Date.now() });
		stored.sessionManager.appendMessage({
			role: "assistant",
			content: [
				{
					type: "tool_use",
					id: "toolu_custom",
					name: "custom_tool",
					input: "raw custom payload",
				},
			] as unknown as Array<{ type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> }>,
			api: "openai-responses",
			provider: "openai",
			model: TEST_MODELS[1].id,
			usage: { ...emptyUsage(), input: 1, output: 1, totalTokens: 2 },
			stopReason: "toolUse",
			timestamp: Date.now(),
		});
		await stored.sessionManager.ensureOnDisk();
		await stored.sessionManager.flush();

		await harness.agent.loadSession({
			sessionId: stored.sessionId,
			cwd: harness.cwdA,
			mcpServers: [],
		});

		const start = harness.updates
			.filter(update => update.sessionId === stored.sessionId)
			.map(notification => notification.update)
			.find(update => "toolCallId" in update && update.toolCallId === "toolu_custom");

		expect(start).toEqual(
			expect.objectContaining({
				sessionUpdate: "tool_call",
				toolCallId: "toolu_custom",
				rawInput: "raw custom payload",
			}),
		);

		harness.abortController.abort();
		await Bun.sleep(0);
	});

	it("does not replay silent-abort marker as agent_message_chunk to ACP clients", async () => {
		const harness = await createHarness();
		const stored = new FakeAgentSession(harness.cwdA);
		harness.sessions.push(stored);
		stored.sessionManager.appendMessage({ role: "user", content: "start", timestamp: Date.now() });
		// Simulate a silent-abort assistant message: empty content, errorMessage = marker
		stored.sessionManager.appendMessage({
			role: "assistant",
			content: [],
			api: "anthropic-messages",
			provider: "anthropic",
			model: TEST_MODELS[0].id,
			usage: emptyUsage(),
			stopReason: "aborted",
			errorMessage: SILENT_ABORT_MARKER,
			timestamp: Date.now(),
		});
		await stored.sessionManager.ensureOnDisk();
		await stored.sessionManager.flush();

		await harness.agent.loadSession({
			sessionId: stored.sessionId,
			cwd: harness.cwdA,
			mcpServers: [],
		});
		const replayChunks = harness.updates.filter(
			update => update.sessionId === stored.sessionId && update.update.sessionUpdate === "agent_message_chunk",
		);
		// The silent-abort marker MUST NOT surface as a replayed message chunk
		const markerChunks = replayChunks.filter(
			update =>
				update.update.sessionUpdate === "agent_message_chunk" &&
				update.update.content.type === "text" &&
				update.update.content.text === SILENT_ABORT_MARKER,
		);
		expect(markerChunks).toHaveLength(0);

		harness.abortController.abort();
		await Bun.sleep(0);
	});

	it("emits ACP plan updates from live todo results", async () => {
		const harness = await createHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.findSession(created.sessionId)!;

		session.prompt = async (text: string): Promise<boolean> => {
			session.promptCalls.push(text);
			session.isStreaming = true;
			for (const listener of session.listeners()) {
				listener({
					type: "tool_execution_end",
					toolCallId: "todo_1",
					toolName: "todo",
					isError: false,
					result: {
						content: [{ type: "text", text: "updated" }],
						details: {
							phases: [
								{
									name: "Work",
									tasks: [
										{ content: "Fix bug", status: "in_progress" },
										{ content: "Run tests", status: "completed" },
									],
								},
							],
						},
					},
				} as AgentSessionEvent);
				listener({
					type: "todo_reminder",
					todos: [{ content: "Fix bug", status: "in_progress" }],
				} as AgentSessionEvent);
				listener({
					type: "tool_execution_end",
					toolCallId: "todo_empty",
					toolName: "todo",
					isError: false,
					result: {
						content: [{ type: "text", text: "cleared" }],
						details: { phases: [] },
					},
				} as AgentSessionEvent);
				listener({ type: "agent_end", messages: [] } as AgentSessionEvent);
			}
			session.isStreaming = false;
			return true;
		};

		await harness.agent.prompt({
			sessionId: created.sessionId,
			messageId: "00000000-0000-4000-8000-000000000047",
			prompt: [{ type: "text", text: "write todos" }],
		} as PromptRequest);

		expect(harness.updates.map(update => update.update).filter(update => update.sessionUpdate === "plan")).toEqual([
			{
				sessionUpdate: "plan",
				entries: [
					{ content: "Fix bug", priority: "medium", status: "in_progress" },
					{ content: "Run tests", priority: "medium", status: "completed" },
				],
			},
			{ sessionUpdate: "plan", entries: [] },
		]);
		expectAcpNotifications(harness.updates);

		harness.abortController.abort();
		await Bun.sleep(0);
	});

	it("replays todo tool results as ACP plan updates", async () => {
		const harness = await createHarness();
		const stored = new FakeAgentSession(harness.cwdA);
		harness.sessions.push(stored);
		stored.sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "todo_replay",
			toolName: "todo",
			content: [{ type: "text", text: "updated" }],
			details: {
				phases: [{ name: "Replay", tasks: [{ content: "Restore plan", status: "pending" }] }],
			},
			isError: false,
			timestamp: Date.now(),
		});
		await stored.sessionManager.ensureOnDisk();
		await stored.sessionManager.flush();

		await harness.agent.loadSession({
			sessionId: stored.sessionId,
			cwd: harness.cwdA,
			mcpServers: [],
		});

		expect(harness.updates.map(update => update.update)).toContainEqual({
			sessionUpdate: "plan",
			entries: [{ content: "Restore plan", priority: "medium", status: "pending" }],
		});
		expectAcpNotifications(harness.updates);

		harness.abortController.abort();
		await Bun.sleep(0);
	});

	it("replays the recorded clear instead of an obsolete todo result", async () => {
		const harness = await createHarness();
		const stored = new FakeAgentSession(harness.cwdA);
		harness.sessions.push(stored);
		stored.sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "todo_old",
			toolName: "todo",
			content: [{ type: "text", text: "updated" }],
			details: { phases: [{ name: "Replay", tasks: [{ content: "Removed task", status: "pending" }] }] },
			isError: false,
			timestamp: Date.now(),
		});
		stored.sessionManager.appendCustomEntry("user_todo_edit", { phases: [] });
		await stored.sessionManager.ensureOnDisk();
		await stored.sessionManager.flush();

		await harness.agent.loadSession({ sessionId: stored.sessionId, cwd: harness.cwdA, mcpServers: [] });

		expect(harness.updates.map(update => update.update).filter(update => update.sessionUpdate === "plan")).toEqual([
			{ sessionUpdate: "plan", entries: [] },
		]);
		expectAcpNotifications(harness.updates);
		harness.abortController.abort();
	});

	it("publishes the new ACP plan when a slash command clears todos", async () => {
		const harness = await createHarness();
		const { sessionId } = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.findSession(sessionId)!;
		session.setTodoPhases([{ name: "Work", tasks: [{ content: "Remove me", status: "pending" }] }]);

		await harness.agent.prompt({
			sessionId,
			prompt: [{ type: "text", text: "/todo rm" }],
		} as PromptRequest);

		expect(harness.updates.map(update => update.update).filter(update => update.sessionUpdate === "plan")).toEqual([
			{ sessionUpdate: "plan", entries: [] },
		]);
		expect(session.getTodoPhases()).toEqual([]);
		expectAcpNotifications(harness.updates);
		harness.abortController.abort();
	});

	it("advertises ACP-safe builtins and skill commands", async () => {
		const harness = await createHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.findSession(created.sessionId)!;
		const skillDir = path.join(harness.cwdA, ".skills", "sample");
		const skillPath = path.join(skillDir, "SKILL.md");
		await fs.promises.mkdir(skillDir, { recursive: true });
		await fs.promises.writeFile(skillPath, "---\ndescription: Sample skill\n---\n# Sample\nDo work.\n");
		session.skills = [
			{
				name: "sample",
				description: "Sample skill",
				filePath: skillPath,
				baseDir: skillDir,
				source: "test",
			},
		];
		await harness.agent.prompt({
			sessionId: created.sessionId,
			messageId: "00000000-0000-4000-8000-000000000004",
			prompt: [{ type: "text", text: "/reload-plugins" }],
		} as PromptRequest);

		const commandUpdates = harness.updates.filter(
			update =>
				update.sessionId === created.sessionId && update.update.sessionUpdate === "available_commands_update",
		);
		const names = commandUpdates.flatMap(update =>
			update.update.sessionUpdate === "available_commands_update"
				? update.update.availableCommands.map(command => command.name)
				: [],
		);
		expect(names).toContain("fast");
		expect(names).toContain("force");
		expect(names).toContain("skill:sample");
		expect(names).not.toContain("settings");
		expect(names).not.toContain("copy");
		expect(names).not.toContain("plan");
		expect(names).not.toContain("loop");
		expect(names).not.toContain("login");
		expect(names).not.toContain("new");
		// `handoff` is deliberately NOT here: it was promoted to textMode because the
		// operation needs no terminal (builtin-declarations.ts), and leaving it out made
		// `/compact handoff` refuse an ACP client by naming a command it could not reach.
		expect(names).not.toContain("fork");
		expect(names).not.toContain("btw");
		expect(names).not.toContain("drop");
		expect(names).not.toContain("resume");
		expect(names).not.toContain("agents");
		expect(names).not.toContain("extensions");
		expect(names).not.toContain("hotkeys");

		harness.abortController.abort();
		await Bun.sleep(0);
	});

	it("includes extension-registered commands in available_commands_update and excludes ACP-builtin collisions", async () => {
		const harness = await createHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.findSession(created.sessionId)!;

		// Extension command colliding with a custom TS command; extension wins (dispatch order).
		(session as unknown as { customCommands: unknown[] }).customCommands = [
			{ command: { name: "my-ext-cmd", description: "Custom TS version" } },
		];
		// Extension runner: unique command + one colliding with an ACP builtin
		// ("fast") + a colon-namespaced one whose prefix is a builtin
		// ("model:foo" parses as builtin `/model` with args `foo` at dispatch).
		(session as unknown as { extensionRunner: unknown }).extensionRunner = {
			getRegisteredCommands(reserved?: Set<string>) {
				return [
					{ name: "my-ext-cmd", description: "Extension command", handler: async () => {} },
					{ name: "fast", description: "Would shadow builtin", handler: async () => {} },
					{ name: "model:foo", description: "Colon-shadowed by /model", handler: async () => {} },
				].filter(cmd => !reserved?.has(cmd.name));
			},
		};

		// Drive a deterministic re-advertisement instead of sleeping through
		// the bootstrap timer: under full-suite load the 50ms guard plus the
		// awaited slash-command scan can outlive the fixed wait, leaving zero
		// command updates observed (#flake). `/reload-plugins` awaits the
		// refresh and emits an advertisement that includes the stubs above.
		await harness.agent.prompt({
			sessionId: created.sessionId,
			messageId: "00000000-0000-4000-8000-000000000005",
			prompt: [{ type: "text", text: "/reload-plugins" }],
		} as PromptRequest);

		const commandUpdates = harness.updates.filter(
			update =>
				update.sessionId === created.sessionId && update.update.sessionUpdate === "available_commands_update",
		);
		// Each update is a complete advertisement; assert on the latest one
		// (the bootstrap update may or may not have landed by now).
		const lastUpdate = commandUpdates.at(-1);
		const allCommands =
			lastUpdate?.update.sessionUpdate === "available_commands_update" ? lastUpdate.update.availableCommands : [];
		const names = allCommands.map(c => c.name);

		// Extension command must surface.
		expect(names).toContain("my-ext-cmd");
		// Extension wins the name collision: advertised description is the extension's, not the custom TS one.
		const extCmdEntry = allCommands.find(c => c.name === "my-ext-cmd");
		expect(extCmdEntry?.description).toBe("Extension command");
		// ACP builtin "fast" appears exactly once (reserved-set exclusion, no duplicate from extension).
		expect(names.filter(n => n === "fast").length).toBe(1);
		// Colon-namespaced collision with a builtin prefix is not advertised:
		// ACP would dispatch `/model:foo` to the `/model` builtin, not the extension.
		expect(names).not.toContain("model:foo");

		harness.abortController.abort();
		await Bun.sleep(0);
	});

	it("executes skill commands through custom skill messages", async () => {
		const harness = await createHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.findSession(created.sessionId);
		if (!session) throw new Error("expected ACP session to exist after newSession");
		const skillDir = path.join(harness.cwdA, ".skills", "sample");
		const skillPath = path.join(skillDir, "SKILL.md");
		await fs.promises.mkdir(skillDir, { recursive: true });
		await fs.promises.writeFile(skillPath, "---\ndescription: Sample skill\n---\n# Sample\nDo work.\n");
		session.skills = [
			{
				name: "sample",
				description: "Sample skill",
				filePath: skillPath,
				baseDir: skillDir,
				source: "test",
			},
		];

		await harness.agent.prompt({
			sessionId: created.sessionId,
			messageId: "00000000-0000-4000-8000-000000000001",
			prompt: [{ type: "text", text: "/skill:sample extra context" }],
		} as PromptRequest);

		expect(session.promptCalls).toEqual([]);
		expect(session.customMessages).toHaveLength(1);
		const customMessage = session.customMessages[0];
		if (!customMessage) throw new Error("expected ACP skill prompt custom message");
		expect(customMessage.customType).toBe("skill-prompt");
		expect(customMessage.content).toContain("# Sample\nDo work.");
		expect(customMessage.content).toContain('The user has invoked the "sample" skill');
		expect(customMessage.content).toContain(`[Skill directory: ${skillDir}]`);
		expect(customMessage.content).toMatch(/[Rr]esolve any relative paths/);
		expect(customMessage.content).toContain("User: extra context");
		expect(session.customMessageOptions[0]).toEqual({ streamingBehavior: "steer" });

		harness.abortController.abort();
		await Bun.sleep(0);
	});

	it("auto-cancels an in-progress turn and queues a new prompt when called mid-flight", async () => {
		const harness = await createHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.findSession(created.sessionId)!;

		// Block abort() until released so we can assert the second prompt waits
		let releaseAbort!: () => void;
		const abortStarted = Promise.withResolvers<void>();
		const abortRelease = new Promise<void>(resolve => {
			releaseAbort = resolve;
		});
		session.abort = async () => {
			session.isStreaming = false;
			abortStarted.resolve();
			await abortRelease;
		};

		const blockers: Array<() => void> = [];
		session.prompt = async (text: string): Promise<boolean> => {
			session.promptCalls.push(text);
			session.isStreaming = true;
			const { promise, resolve } = Promise.withResolvers<void>();
			blockers.push(resolve);
			await promise;
			const assistantMessage = makeAssistantMessage("pong");
			session.sessionManager.appendMessage(assistantMessage);
			for (const listener of session.listeners()) {
				listener({ type: "agent_end", messages: [assistantMessage] } as AgentSessionEvent);
			}
			session.isStreaming = false;
			return true;
		};

		const firstPrompt = harness.agent.prompt({
			sessionId: created.sessionId,
			messageId: "00000000-0000-4000-8000-000000000035",
			prompt: [{ type: "text", text: "long running" }],
		} as PromptRequest);
		await Bun.sleep(0);
		expect(session.promptCalls).toEqual(["long running"]);

		// Second prompt arrives mid-flight — must auto-cancel first, then queue
		const secondPrompt = harness.agent.prompt({
			sessionId: created.sessionId,
			messageId: "00000000-0000-4000-8000-000000000036",
			prompt: [{ type: "text", text: "overlap" }],
		} as PromptRequest);

		// First resolves immediately as cancelled
		const firstResponse = await firstPrompt;
		expect(firstResponse.stopReason).toBe("cancelled");

		// abort() must have been called as part of cancel cleanup
		await abortStarted.promise;

		// Second prompt must NOT start until abort cleanup completes
		await Bun.sleep(0);
		expect(session.promptCalls).toEqual(["long running"]);

		// Release abort — second session.prompt should now start
		releaseAbort();
		await Bun.sleep(0);
		expect(session.promptCalls).toEqual(["long running", "overlap"]);

		// Unblock both session.prompt calls (first is fire-and-forget, second drives the response)
		for (const resolve of blockers) resolve();
		const secondResponse = await secondPrompt;
		expect(secondResponse.stopReason).toBe("end_turn");

		harness.abortController.abort();
		await Bun.sleep(0);
	});

	it("closes the ACP session when implicit cancel cleanup times out", async () => {
		const harness = await createHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.findSession(created.sessionId)!;
		harness.agent.setCancelCleanupTimeoutForTesting(10);
		session.abort = async () => new Promise<void>(() => undefined);
		const finishPrompt = holdPromptStreaming(session);

		const firstPrompt = harness.agent.prompt({
			sessionId: created.sessionId,
			messageId: "00000000-0000-4000-8000-000000000045",
			prompt: [{ type: "text", text: "long running" }],
		} as PromptRequest);
		await Bun.sleep(0);

		// Overlapping prompt triggers the implicit cancel; abort() never resolves,
		// so cleanup times out, the queued prompt fails, and the session is closed.
		const secondPrompt = harness.agent
			.prompt({
				sessionId: created.sessionId,
				messageId: "00000000-0000-4000-8000-000000000046",
				prompt: [{ type: "text", text: "overlap" }],
			} as PromptRequest)
			.catch(error => error);

		const firstResponse = await firstPrompt;
		expect(firstResponse.stopReason).toBe("cancelled");

		const queuedError = await secondPrompt;
		expect(queuedError).toBeInstanceOf(Error);
		expect((queuedError as Error).message).toBe("ACP cancel cleanup timed out");

		// The fire-and-forget close runs off the same cleanup rejection; give it a
		// few ticks to settle before asserting.
		for (let i = 0; i < 20 && !session.disposed; i++) {
			await Bun.sleep(0);
		}
		expect(session.disposed).toBe(true);
		await expect(
			harness.agent.prompt({
				sessionId: created.sessionId,
				messageId: "00000000-0000-4000-8000-000000000047",
				prompt: [{ type: "text", text: "after stuck implicit cancel" }],
			} as PromptRequest),
		).rejects.toThrow("Unsupported ACP session");

		finishPrompt();
		harness.abortController.abort();
		await Bun.sleep(0);
	});

	it("waits for AgentSession idle cleanup after agent_end before returning", async () => {
		const harness = await createHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.findSession(created.sessionId)!;
		const { promise: idleBlocked, resolve: markIdleBlocked } = Promise.withResolvers<void>();
		const { promise: releaseIdle, resolve: unblockIdle } = Promise.withResolvers<void>();
		session.waitForIdleBlocker = async () => {
			markIdleBlocked();
			await releaseIdle;
		};

		const firstPrompt = harness.agent.prompt({
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "wait for cleanup" }],
		});
		await idleBlocked;

		try {
			const returnedBeforeIdle = await Promise.race([firstPrompt.then(() => true), Bun.sleep(0).then(() => false)]);
			expect(returnedBeforeIdle).toBe(false);
			expect(session.waitForIdleCalls).toBe(1);

			unblockIdle();
			await firstPrompt;
		} finally {
			unblockIdle();
			harness.abortController.abort();
			await Bun.sleep(0);
		}
	});

	it("drains async job deliveries before completing the ACP prompt", async () => {
		const harness = await createHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.findSession(created.sessionId)!;
		let releaseDelivery!: () => void;
		let drainCalls = 0;
		const deliveryBlocked = Promise.withResolvers<void>();
		const deliveryRelease = new Promise<void>(resolve => {
			releaseDelivery = resolve;
		});
		session.asyncJobDrain = async () => {
			drainCalls++;
			if (drainCalls > 1) return false;
			deliveryBlocked.resolve();
			await deliveryRelease;
			return true;
		};

		const prompt = harness.agent.prompt({
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "wait for async delivery" }],
		});
		await deliveryBlocked.promise;

		try {
			const returnedBeforeDelivery = await Promise.race([prompt.then(() => true), Bun.sleep(0).then(() => false)]);
			expect(returnedBeforeDelivery).toBe(false);
			expect(session.waitForIdleCalls).toBe(1);

			releaseDelivery();
			await prompt;
			expect(session.waitForIdleCalls).toBe(2);
			expect(drainCalls).toBe(2);
		} finally {
			releaseDelivery();
			harness.abortController.abort();
			await Bun.sleep(0);
		}
	});

	it("keeps async delivery follow-up updates inside the owning ACP prompt", async () => {
		const harness = await createHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.findSession(created.sessionId)!;
		let delivered = false;
		let drainCalls = 0;
		session.asyncJobDrain = async () => {
			drainCalls++;
			if (delivered) return false;
			delivered = true;
			const assistantMessage = makeAssistantMessage("async continuation");
			for (const listener of session.listeners()) {
				listener({
					type: "message_update",
					message: assistantMessage,
					assistantMessageEvent: { type: "text_delta", delta: "async continuation" },
				} as AgentSessionEvent);
			}
			return true;
		};

		await harness.agent.prompt({
			sessionId: created.sessionId,
			messageId: "00000000-0000-4000-8000-000000000048",
			prompt: [{ type: "text", text: "deliver async follow-up" }],
		} as PromptRequest);

		expect(harness.updates.some(notification => JSON.stringify(notification).includes("async continuation"))).toBe(
			true,
		);
		expect(session.waitForIdleCalls).toBe(2);
		expect(drainCalls).toBe(2);
		harness.abortController.abort();
		await Bun.sleep(0);
	});

	it("queues next prompt until AgentSession idle cleanup completes", async () => {
		const harness = await createHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.findSession(created.sessionId)!;
		const { promise: idleBlocked, resolve: markIdleBlocked } = Promise.withResolvers<void>();
		const { promise: releaseIdle, resolve: unblockIdle } = Promise.withResolvers<void>();
		session.waitForIdleBlocker = async () => {
			markIdleBlocked();
			await releaseIdle;
		};

		const firstPrompt = harness.agent.prompt({
			sessionId: created.sessionId,
			messageId: "00000000-0000-4000-8000-000000000030",
			prompt: [{ type: "text", text: "wait for cleanup" }],
		} as PromptRequest);
		await idleBlocked;

		try {
			const secondPrompt = harness.agent.prompt({
				sessionId: created.sessionId,
				messageId: "00000000-0000-4000-8000-000000000031",
				prompt: [{ type: "text", text: "after cleanup" }],
			} as PromptRequest);
			await Bun.sleep(0);
			expect(session.promptCalls).toEqual(["wait for cleanup"]);

			unblockIdle();
			await firstPrompt;
			await secondPrompt;
			expect(session.promptCalls).toEqual(["wait for cleanup", "after cleanup"]);
		} finally {
			unblockIdle();
			harness.abortController.abort();
			await Bun.sleep(0);
		}
	});

	it("serializes multiple prompts queued during idle cleanup", async () => {
		const harness = await createHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.findSession(created.sessionId)!;
		const { promise: idleBlocked, resolve: markIdleBlocked } = Promise.withResolvers<void>();
		const { promise: releaseIdle, resolve: unblockIdle } = Promise.withResolvers<void>();
		session.waitForIdleBlocker = async () => {
			markIdleBlocked();
			await releaseIdle;
		};

		const firstPrompt = harness.agent.prompt({
			sessionId: created.sessionId,
			messageId: "00000000-0000-4000-8000-000000000032",
			prompt: [{ type: "text", text: "wait for cleanup" }],
		} as PromptRequest);
		await idleBlocked;

		try {
			const secondPrompt = harness.agent.prompt({
				sessionId: created.sessionId,
				messageId: "00000000-0000-4000-8000-000000000033",
				prompt: [{ type: "text", text: "after cleanup A" }],
			} as PromptRequest);
			const thirdPrompt = harness.agent.prompt({
				sessionId: created.sessionId,
				messageId: "00000000-0000-4000-8000-000000000034",
				prompt: [{ type: "text", text: "after cleanup B" }],
			} as PromptRequest);
			await Bun.sleep(0);
			expect(session.promptCalls).toEqual(["wait for cleanup"]);

			unblockIdle();
			await firstPrompt;
			await secondPrompt;
			await thirdPrompt;
			expect(session.promptCalls).toEqual(["wait for cleanup", "after cleanup A", "after cleanup B"]);
		} finally {
			unblockIdle();
			harness.abortController.abort();
			await Bun.sleep(0);
		}
	});

	it("cancels a prompt while external history is refreshing without starting it", async () => {
		const harness = await createHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.findSession(created.sessionId)!;
		await harness.agent.prompt({ sessionId: created.sessionId, prompt: [{ type: "text", text: "initial turn" }] });
		const file = session.sessionManager.getSessionFile();
		if (!file) throw new Error("ACP session has no transcript file");
		const marker = "CANCELLED-EXTERNAL-RETRY";
		await appendOutOfBandEntries(file, harness.cwdA, external => {
			external.appendMessage({ role: "user", content: `Store ${marker}.`, timestamp: Date.now() });
			external.appendMessage(makeAssistantMessage(`Stored ${marker}.`));
		});
		harness.updates.length = 0;
		const refreshEntered = Promise.withResolvers<void>();
		const releaseRefresh = Promise.withResolvers<void>();
		const refresh = session.refreshExternalTurn.bind(session);
		session.refreshExternalTurn = async () => {
			refreshEntered.resolve();
			await releaseRefresh.promise;
			return await refresh();
		};
		try {
			const pending = harness.agent.prompt({
				sessionId: created.sessionId,
				prompt: [{ type: "text", text: "cancel before provider work" }],
			});
			await refreshEntered.promise;
			await harness.agent.cancel({ sessionId: created.sessionId });
			// The disk gate stays closed, so this liveness bound needs the real clock.
			const cancelResponseDeadlineMs = 1_000;
			const deadline = Promise.withResolvers<boolean>();
			const timer = globalThis.setTimeout(() => deadline.resolve(false), cancelResponseDeadlineMs);
			let respondedBeforePreflight: boolean;
			try {
				respondedBeforePreflight = await Promise.race([pending.then(() => true), deadline.promise]);
			} finally {
				clearTimeout(timer);
			}
			expect(respondedBeforePreflight, "cancel responded before preflight").toBe(true);
			expect((await pending).stopReason).toBe("cancelled");
			expect(session.promptCalls).toEqual(["initial turn"]);
			session.refreshExternalTurn = refresh;
			releaseRefresh.resolve();
			await harness.agent.prompt({
				sessionId: created.sessionId,
				prompt: [{ type: "text", text: "next turn" }],
			});
			const retriedText = harness.updates.flatMap(({ update }) =>
				(update.sessionUpdate === "user_message_chunk" || update.sessionUpdate === "agent_message_chunk") &&
				update.content.type === "text" &&
				update.content.text.includes(marker)
					? [update.content.text]
					: [],
			);
			expect(retriedText).toHaveLength(2);
			expect(session.promptCalls).toEqual(["initial turn", "next turn"]);
		} finally {
			releaseRefresh.resolve();
			await harness.agent.closeSession({ sessionId: created.sessionId });
			harness.abortController.abort();
		}
	});
	it("does not dispatch against an unfinished external tool turn, then adopts its completion", async () => {
		const harness = await createHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.findSession(created.sessionId)!;
		await harness.agent.prompt({ sessionId: created.sessionId, prompt: [{ type: "text", text: "seed" }] });
		const file = session.sessionManager.getSessionFile();
		if (!file) throw new Error("ACP session has no transcript file");
		const marker = "EXTERNAL-TOOL-COMPLETION";
		const toolCallId = "toolu_external_pending";
		await appendOutOfBandEntries(file, harness.cwdA, external => {
			external.appendMessage({ role: "user", content: "run external operation", timestamp: Date.now() });
			external.appendMessage({
				role: "assistant",
				content: [{ type: "toolCall", id: toolCallId, name: "bash", arguments: { command: "true" } }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: TEST_MODELS[0].id,
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: Date.now(),
			});
		});
		const before = session.promptCalls.length;
		let dispatchFollowedExternalReplay = false;
		const prompt = session.prompt.bind(session);
		session.prompt = async text => {
			if (text === "continue after completion") {
				dispatchFollowedExternalReplay = harness.updates.some(
					({ update }) =>
						update.sessionUpdate === "agent_message_chunk" &&
						update.content.type === "text" &&
						update.content.text.includes(marker),
				);
			}
			return await prompt(text);
		};
		try {
			await expect(
				harness.agent.prompt({ sessionId: created.sessionId, prompt: [{ type: "text", text: "must wait" }] }),
			).rejects.toThrow("Unfinished external session extension");
			expect(session.promptCalls).toHaveLength(before);
			await appendOutOfBandEntries(file, harness.cwdA, completed => {
				completed.appendMessage({
					role: "toolResult",
					toolCallId,
					toolName: "bash",
					content: [{ type: "text", text: marker }],
					isError: false,
					timestamp: Date.now(),
				});
				completed.appendMessage(makeAssistantMessage(`Finished ${marker}.`));
			});
			await harness.agent.prompt({
				sessionId: created.sessionId,
				prompt: [{ type: "text", text: "continue after completion" }],
			});
			expect(session.promptCalls).toHaveLength(before + 1);
			expect(dispatchFollowedExternalReplay).toBe(true);
			expect(
				harness.updates.some(
					({ update }) =>
						update.sessionUpdate === "agent_message_chunk" &&
						update.content.type === "text" &&
						update.content.text.includes(marker),
				),
			).toBe(true);
		} finally {
			await harness.agent.closeSession({ sessionId: created.sessionId });
			harness.abortController.abort();
		}
	});
	it("excludes imported usage when cancellation interrupts external replay", async () => {
		const harness = await createHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.findSession(created.sessionId)!;
		await harness.agent.prompt({ sessionId: created.sessionId, prompt: [{ type: "text", text: "initial turn" }] });
		const file = session.sessionManager.getSessionFile();
		if (!file) throw new Error("ACP session has no transcript file");
		await appendOutOfBandEntries(file, harness.cwdA, external => {
			external.appendMessage({ role: "user", content: "external usage fixture", timestamp: Date.now() });
			external.appendMessage({
				...makeAssistantMessage("external answer"),
				usage: {
					input: 100,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 100,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			});
		});
		const replayHeld = Promise.withResolvers<void>();
		const releaseReplay = Promise.withResolvers<void>();
		harness.deliveryFailure.holdNext = releaseReplay.promise;
		harness.deliveryFailure.onHold = () => replayHeld.resolve();
		session.promptCalls.length = 0;
		try {
			const pending = harness.agent.prompt({
				sessionId: created.sessionId,
				prompt: [{ type: "text", text: "cancel before dispatch" }],
			});
			await replayHeld.promise;
			await harness.agent.cancel({ sessionId: created.sessionId });
			const cancelled = await pending;
			expect(cancelled.stopReason).toBe("cancelled");
			expect(cancelled.usage).toBeUndefined();
			expect(session.promptCalls).toEqual([]);
		} finally {
			harness.deliveryFailure.onHold = undefined;
			releaseReplay.resolve();
			await harness.agent.closeSession({ sessionId: created.sessionId });
			harness.abortController.abort();
		}
	});
	it("does not replay adopted external messages twice after a cancelled refresh and full load", async () => {
		const harness = await createHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.findSession(created.sessionId);
		if (!session) throw new Error("ACP session was not registered");
		const file = session.sessionManager.getSessionFile();
		if (!file) throw new Error("ACP session has no transcript file");
		const marker = "CANCEL-THEN-LOAD-EXTERNAL";
		await appendOutOfBandEntries(file, harness.cwdA, external => {
			external.appendMessage({ role: "user", content: marker, timestamp: Date.now() });
			external.appendMessage(makeAssistantMessage(`Stored ${marker}.`));
		});
		const refreshEntered = Promise.withResolvers<void>();
		const refreshCompleted = Promise.withResolvers<void>();
		const releaseRefresh = Promise.withResolvers<void>();
		const refresh = session.refreshExternalTurn.bind(session);
		session.refreshExternalTurn = async () => {
			refreshEntered.resolve();
			await releaseRefresh.promise;
			try {
				return await refresh();
			} finally {
				refreshCompleted.resolve();
			}
		};
		try {
			const pending = harness.agent.prompt({
				sessionId: created.sessionId,
				prompt: [{ type: "text", text: "cancel during refresh" }],
			});
			await refreshEntered.promise;
			await harness.agent.cancel({ sessionId: created.sessionId });
			expect((await pending).stopReason).toBe("cancelled");
			releaseRefresh.resolve();
			await refreshCompleted.promise;
			await harness.agent.loadSession({ sessionId: created.sessionId, cwd: harness.cwdA, mcpServers: [] });
			const markerChunks = harness.updates.filter(
				({ sessionId, update }) =>
					sessionId === created.sessionId &&
					(update.sessionUpdate === "user_message_chunk" || update.sessionUpdate === "agent_message_chunk") &&
					update.content.type === "text" &&
					update.content.text.includes(marker),
			);
			expect(markerChunks).toHaveLength(2);
			await harness.agent.prompt({
				sessionId: created.sessionId,
				prompt: [{ type: "text", text: "continue after load" }],
			});
			const allMarkerChunks = harness.updates.filter(
				({ sessionId, update }) =>
					sessionId === created.sessionId &&
					(update.sessionUpdate === "user_message_chunk" || update.sessionUpdate === "agent_message_chunk") &&
					update.content.type === "text" &&
					update.content.text.includes(marker),
			);
			expect(allMarkerChunks).toHaveLength(2);
		} finally {
			releaseRefresh.resolve();
			await harness.agent.closeSession({ sessionId: created.sessionId });
			harness.abortController.abort();
		}
	});

	it("suppresses late updates after cancel and waits cleanup before the next prompt", async () => {
		const harness = await createHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.findSession(created.sessionId)!;
		let releaseAbort!: () => void;
		const abortBlocked = Promise.withResolvers<void>();
		const releaseAbortPromise = new Promise<void>(resolve => {
			releaseAbort = resolve;
		});
		session.abort = async () => {
			session.isStreaming = false;
			abortBlocked.resolve();
			await releaseAbortPromise;
		};
		const finishPrompt = holdPromptStreaming(session);
		const heldPrompt = session.prompt.bind(session);
		const secondPromptStarted = Promise.withResolvers<void>();
		session.prompt = async text => {
			const pending = heldPrompt(text);
			if (text === "after cancel") secondPromptStarted.resolve();
			return await pending;
		};

		const firstPrompt = harness.agent.prompt({
			sessionId: created.sessionId,
			messageId: "00000000-0000-4000-8000-000000000039",
			prompt: [{ type: "text", text: "cancel me" }],
		} as PromptRequest);
		await Bun.sleep(0);
		const beforeCancelUpdates = harness.updates.length;

		const cancelPrompt = harness.agent.cancel({ sessionId: created.sessionId });
		await abortBlocked.promise;
		const returnedBeforeCleanup = await Promise.race([firstPrompt.then(() => true), Bun.sleep(0).then(() => false)]);
		expect(returnedBeforeCleanup).toBe(true);
		const cancelledResponse = await firstPrompt;
		expect(cancelledResponse.stopReason).toBe("cancelled");

		for (const listener of session.listeners()) {
			listener({
				type: "message_update",
				message: makeAssistantMessage("late"),
				assistantMessageEvent: { type: "text_delta", delta: "late" },
			} as AgentSessionEvent);
		}
		expect(harness.updates).toHaveLength(beforeCancelUpdates);

		const secondPrompt = harness.agent.prompt({
			sessionId: created.sessionId,
			messageId: "00000000-0000-4000-8000-000000000040",
			prompt: [{ type: "text", text: "after cancel" }],
		} as PromptRequest);
		await Bun.sleep(0);
		expect(session.promptCalls).toEqual(["cancel me"]);

		releaseAbort();
		await cancelPrompt;
		// The held prompt replaces its resolver on entry, not when cleanup ends.
		await secondPromptStarted.promise;
		finishPrompt();
		await secondPrompt;
		expect(session.promptCalls).toEqual(["cancel me", "after cancel"]);

		harness.abortController.abort();
		await Bun.sleep(0);
	});

	it("closes the ACP session when cancel cleanup times out", async () => {
		const harness = await createHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.findSession(created.sessionId)!;
		harness.agent.setCancelCleanupTimeoutForTesting(10);
		session.abort = async () => new Promise<void>(() => undefined);
		const finishPrompt = holdPromptStreaming(session);

		const firstPrompt = harness.agent.prompt({
			sessionId: created.sessionId,
			messageId: "00000000-0000-4000-8000-000000000041",
			prompt: [{ type: "text", text: "stuck cancel" }],
		} as PromptRequest);
		await Bun.sleep(0);

		const cancelPrompt = harness.agent.cancel({ sessionId: created.sessionId });
		const returnedBeforeTimeout = await Promise.race([firstPrompt.then(() => true), Bun.sleep(0).then(() => false)]);
		expect(returnedBeforeTimeout).toBe(true);
		await expect(cancelPrompt).resolves.toBeUndefined();
		expect(session.disposed).toBe(true);
		await expect(
			harness.agent.prompt({
				sessionId: created.sessionId,
				messageId: "00000000-0000-4000-8000-000000000042",
				prompt: [{ type: "text", text: "after stuck cancel" }],
			} as PromptRequest),
		).rejects.toThrow("Unsupported ACP session");

		finishPrompt();
		harness.abortController.abort();
		await Bun.sleep(0);
	});

	it("rejects a queued prompt when cancel cleanup closes the session", async () => {
		const harness = await createHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.findSession(created.sessionId)!;
		harness.agent.setCancelCleanupTimeoutForTesting(10);
		session.abort = async () => new Promise<void>(() => undefined);
		const finishPrompt = holdPromptStreaming(session);

		const firstPrompt = harness.agent.prompt({
			sessionId: created.sessionId,
			messageId: "00000000-0000-4000-8000-000000000043",
			prompt: [{ type: "text", text: "stuck cancel before queued" }],
		} as PromptRequest);
		await Bun.sleep(0);

		const cancelPrompt = harness.agent.cancel({ sessionId: created.sessionId });
		await firstPrompt;
		const queuedPrompt = harness.agent
			.prompt({
				sessionId: created.sessionId,
				messageId: "00000000-0000-4000-8000-000000000044",
				prompt: [{ type: "text", text: "queued after stuck cancel" }],
			} as PromptRequest)
			.catch(error => error);

		await cancelPrompt;
		const queuedError = await queuedPrompt;
		expect(queuedError).toBeInstanceOf(Error);
		expect(queuedError.message).toBe("ACP cancel cleanup timed out");
		expect(session.promptCalls).toEqual(["stuck cancel before queued"]);

		finishPrompt();
		harness.abortController.abort();
		await Bun.sleep(0);
	});

	it.each(["close", "disconnect"])("rejects every queued prompt after session %s", async mode => {
		const harness = await createHarness();
		await harness.agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
		const { sessionId } = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.findSession(sessionId)!;
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		session.refreshExternalTurn = async () => {
			entered.resolve();
			await release.promise;
			return [];
		};
		const prompt = (text: string) => harness.agent.prompt({ sessionId, prompt: [{ type: "text", text }] });
		const active = Promise.allSettled([prompt("active")]);
		try {
			await entered.promise;
			const queued = Promise.allSettled([prompt("queued A"), prompt("queued B"), prompt("queued C")]);
			const closed = mode === "close" ? harness.agent.closeSession({ sessionId }) : session.whenDisposed;
			if (mode === "disconnect") harness.abortController.abort();
			release.resolve();
			await closed;

			for (const outcome of await queued) {
				expect(outcome).toMatchObject({
					status: "rejected",
					reason: { code: "ACP_SESSION_CLOSED" },
				});
			}
			expect(session.promptCalls).toEqual([]);
		} finally {
			release.resolve();
			harness.abortController.abort();
			await active;
		}
	});

	it("keeps closeSession gated while cancel cleanup is pending", async () => {
		const harness = await createHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.findSession(created.sessionId)!;
		let releaseAbort!: () => void;
		const abortBlocked = Promise.withResolvers<void>();
		const releaseAbortPromise = new Promise<void>(resolve => {
			releaseAbort = resolve;
		});
		session.abort = async () => {
			session.isStreaming = false;
			abortBlocked.resolve();
			await releaseAbortPromise;
		};
		const finishPrompt = holdPromptStreaming(session);

		const firstPrompt = harness.agent.prompt({
			sessionId: created.sessionId,
			messageId: "00000000-0000-4000-8000-000000000045",
			prompt: [{ type: "text", text: "cancel before close" }],
		} as PromptRequest);
		await Bun.sleep(0);

		const cancelPrompt = harness.agent.cancel({ sessionId: created.sessionId });
		await abortBlocked.promise;
		await firstPrompt;

		const closePrompt = harness.agent.closeSession({ sessionId: created.sessionId });
		await Bun.sleep(0);
		expect(session.disposed).toBe(false);

		releaseAbort();
		await cancelPrompt;
		await closePrompt;
		expect(session.disposed).toBe(true);

		finishPrompt();
		harness.abortController.abort();
		await Bun.sleep(0);
	});

	it("rejects fork while cancel cleanup is pending", async () => {
		const harness = await createHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.findSession(created.sessionId)!;
		let releaseAbort!: () => void;
		const abortBlocked = Promise.withResolvers<void>();
		const releaseAbortPromise = new Promise<void>(resolve => {
			releaseAbort = resolve;
		});
		session.abort = async () => {
			session.isStreaming = false;
			abortBlocked.resolve();
			await releaseAbortPromise;
		};
		const finishPrompt = holdPromptStreaming(session);

		const firstPrompt = harness.agent.prompt({
			sessionId: created.sessionId,
			messageId: "00000000-0000-4000-8000-000000000046",
			prompt: [{ type: "text", text: "cancel before fork" }],
		} as PromptRequest);
		await Bun.sleep(0);

		const cancelPrompt = harness.agent.cancel({ sessionId: created.sessionId });
		await abortBlocked.promise;
		await firstPrompt;

		await expect(
			harness.agent.unstable_forkSession({
				sessionId: created.sessionId,
				cwd: harness.cwdA,
				mcpServers: [],
			}),
		).rejects.toThrow("ACP session fork is unavailable while a prompt is in progress");

		releaseAbort();
		await cancelPrompt;
		finishPrompt();
		harness.abortController.abort();
		await Bun.sleep(0);
	});

	it("executes consumed ACP builtins without prompting the agent", async () => {
		const harness = await createHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.findSession(created.sessionId)!;

		await harness.agent.prompt({
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "/fast status" }],
		});

		const chunks = harness.updates.filter(
			update => update.sessionId === created.sessionId && update.update.sessionUpdate === "agent_message_chunk",
		);
		expect(session.promptCalls).toEqual([]);
		expect(
			chunks.some(
				update =>
					update.update.sessionUpdate === "agent_message_chunk" &&
					update.update.content.type === "text" &&
					update.update.content.text === `${PRIORITY_TIER_COMMAND_LABEL} is off.`,
			),
		).toBe(true);

		harness.abortController.abort();
		await Bun.sleep(0);
	});

	it("executes force builtins and forwards remaining prompt text", async () => {
		const harness = await createHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.findSession(created.sessionId)!;

		await harness.agent.prompt({
			sessionId: created.sessionId,
			messageId: "00000000-0000-4000-8000-000000000003",
			prompt: [{ type: "text", text: "/force read inspect package.json" }],
		} as PromptRequest);

		expect(session.forcedToolChoice).toBe("read");
		expect(session.promptCalls).toEqual(["inspect package.json"]);

		harness.abortController.abort();
		await Bun.sleep(0);
	});

	describe("ACP elicitation bridge", () => {
		const FORM_CAPABILITIES: ClientCapabilities = { elicitation: { form: {} } };

		function createElicitConnection(handler: (req: CreateElicitationRequest) => Promise<CreateElicitationResponse>): {
			connection: AgentSideConnection;
			calls: CreateElicitationRequest[];
		} {
			const calls: CreateElicitationRequest[] = [];
			const connection = {
				unstable_createElicitation: async (req: CreateElicitationRequest) => {
					calls.push(req);
					return handler(req);
				},
			} as unknown as AgentSideConnection;
			return { connection, calls };
		}

		/** Narrows `CreateElicitationRequest` to the `mode: "form"` branch; the SDK's `mode: string` catch-all arm otherwise defeats literal narrowing on `mode !== "form"`. */
		function isFormElicitation(
			request: CreateElicitationRequest,
		): request is Extract<CreateElicitationRequest, { mode: "form" }> {
			return request.mode === "form";
		}

		it("translates select to a single-property string-enum elicitation", async () => {
			const { connection, calls } = createElicitConnection(async () => ({
				action: "accept",
				content: { value: "second" },
			}));
			const ctx = createAcpExtensionUiContext(connection, () => "session-select", FORM_CAPABILITIES);

			const result = await ctx.select("Pick one", ["first", "second", "third"]);

			expect(result).toBe("second");
			expect(calls).toHaveLength(1);
			const request = calls[0]!;
			expect(request.mode).toBe("form");
			expect(request.message).toBe("Pick one");
			if (!isFormElicitation(request) || !("sessionId" in request)) {
				throw new Error("expected session-scoped form elicitation");
			}
			expect(request.sessionId).toBe("session-select");
			expect(request.requestedSchema).toEqual({
				type: "object",
				properties: { value: { type: "string", enum: ["first", "second", "third"] } },
				required: ["value"],
			});
		});

		it("translates confirm to a boolean elicitation and returns the accepted value", async () => {
			const { connection, calls } = createElicitConnection(async () => ({
				action: "accept",
				content: { value: true },
			}));
			const ctx = createAcpExtensionUiContext(connection, () => "session-confirm", FORM_CAPABILITIES);

			const result = await ctx.confirm("Proceed?", "This will overwrite the file.");

			expect(result).toBe(true);
			expect(calls).toHaveLength(1);
			const request = calls[0]!;
			if (!isFormElicitation(request)) {
				throw new Error("expected form-mode elicitation");
			}
			expect(request.message).toBe("Proceed?\n\nThis will overwrite the file.");
			expect(request.requestedSchema.properties?.value).toEqual({ type: "boolean" });
			expect(request.requestedSchema.required).toEqual(["value"]);
		});

		it("translates input to a string elicitation and surfaces the placeholder as description", async () => {
			const { connection, calls } = createElicitConnection(async () => ({
				action: "accept",
				content: { value: "claude" },
			}));
			const ctx = createAcpExtensionUiContext(connection, () => "session-input", FORM_CAPABILITIES);

			const result = await ctx.input("Your name?", "e.g. claude");

			expect(result).toBe("claude");
			expect(calls).toHaveLength(1);
			const request = calls[0]!;
			if (!isFormElicitation(request)) {
				throw new Error("expected form-mode elicitation");
			}
			expect(request.message).toBe("Your name?");
			expect(request.requestedSchema.properties?.value).toEqual({
				type: "string",
				description: "e.g. claude",
			});
		});

		it("returns undefined / false for decline and cancel actions", async () => {
			let nextAction: "decline" | "cancel" = "decline";
			const { connection } = createElicitConnection(async () => ({ action: nextAction }));
			const ctx = createAcpExtensionUiContext(connection, () => "session-cancel", FORM_CAPABILITIES);

			for (const action of ["decline", "cancel"] as const) {
				nextAction = action;
				expect(await ctx.select("X", ["a"])).toBeUndefined();
				expect(await ctx.confirm("X", "Y")).toBe(false);
				expect(await ctx.input("X")).toBeUndefined();
			}
		});

		it("falls back to the stubbed behaviour when the client does not advertise form elicitation", async () => {
			const { connection, calls } = createElicitConnection(async () => ({
				action: "accept",
				content: { value: "ignored" },
			}));
			const ctx = createAcpExtensionUiContext(connection, () => "session-nocaps", {});

			expect(await ctx.select("X", ["a"])).toBeUndefined();
			expect(await ctx.confirm("X", "Y")).toBe(false);
			expect(await ctx.input("X")).toBeUndefined();
			expect(calls).toHaveLength(0);
		});

		it("rejects select, confirm, and input with the client's JSON-RPC error instead of reporting a cancel", async () => {
			const clientError = new RequestError(-32602, "Unsupported ACP elicitation form");
			const { connection, calls } = createElicitConnection(async () => {
				throw clientError;
			});
			const ctx = createAcpExtensionUiContext(connection, () => "session-rpc-error", FORM_CAPABILITIES);

			const captureError = async (operation: Promise<unknown>): Promise<unknown> =>
				operation.then(
					() => undefined,
					(error: unknown) => error,
				);

			const selectError = await captureError(ctx.select("X", ["a"]));
			expect(selectError).toBeInstanceOf(Error);
			expect((selectError as Error).message).toContain("select elicitation");
			expect((selectError as Error).message).toContain("Unsupported ACP elicitation form");
			expect((selectError as Error).cause).toBe(clientError);

			const confirmError = await captureError(ctx.confirm("X", "Y"));
			expect(confirmError).toBeInstanceOf(Error);
			expect((confirmError as Error).message).toContain("confirm elicitation");
			expect((confirmError as Error).message).toContain("Unsupported ACP elicitation form");
			expect((confirmError as Error).cause).toBe(clientError);

			const inputError = await captureError(ctx.input("X"));
			expect(inputError).toBeInstanceOf(Error);
			expect((inputError as Error).message).toContain("input elicitation");
			expect((inputError as Error).message).toContain("Unsupported ACP elicitation form");
			expect((inputError as Error).cause).toBe(clientError);

			expect(calls).toHaveLength(3);
		});

		it("rejects elicitation calls with transport errors while preserving cause", async () => {
			const transportError = new Error("connection closed");
			const { connection, calls } = createElicitConnection(async () => {
				throw transportError;
			});
			const ctx = createAcpExtensionUiContext(connection, () => "session-throw", FORM_CAPABILITIES);

			const caught = await ctx.select("X", ["a"]).then(
				() => undefined,
				(error: unknown) => error,
			);
			expect(caught).toBeInstanceOf(Error);
			expect((caught as Error).message).toContain("ACP client failed the select elicitation: connection closed");
			expect((caught as Error).cause).toBe(transportError);
			expect(calls).toHaveLength(1);
		});

		it("drops late elicitation rejections quietly after signal abort", async () => {
			const { reject, promise: deferred } = Promise.withResolvers<CreateElicitationResponse>();
			const { connection, calls } = createElicitConnection(() => deferred);
			const ctx = createAcpExtensionUiContext(connection, () => "session-late-reject", FORM_CAPABILITIES);
			const controller = new AbortController();

			const pending = ctx.select("X", ["a"], { signal: controller.signal });
			controller.abort();
			expect(await pending).toBeUndefined();
			expect(calls).toHaveLength(1);
			reject(new RequestError(-32603, "late failure after abort"));
			await setTimeout(0);
		});

		it("skips the SDK call entirely when dialogOptions.signal is already aborted", async () => {
			const { connection, calls } = createElicitConnection(async () => ({
				action: "accept",
				content: { value: "ignored" },
			}));
			const ctx = createAcpExtensionUiContext(connection, () => "session-preabort", FORM_CAPABILITIES);
			const controller = new AbortController();
			controller.abort();

			expect(await ctx.select("X", ["a"], { signal: controller.signal })).toBeUndefined();
			expect(await ctx.confirm("X", "Y", { signal: controller.signal })).toBe(false);
			expect(await ctx.input("X", undefined, { signal: controller.signal })).toBeUndefined();
			expect(calls).toHaveLength(0);
		});

		it("resolves to the stub fallback when dialogOptions.signal aborts mid-flight", async () => {
			const { resolve, promise: never } = Promise.withResolvers<CreateElicitationResponse>();
			const { connection, calls } = createElicitConnection(() => never);
			const ctx = createAcpExtensionUiContext(connection, () => "session-midabort", FORM_CAPABILITIES);
			const controller = new AbortController();

			const pending = ctx.select("X", ["a"], { signal: controller.signal });
			controller.abort();
			expect(await pending).toBeUndefined();
			expect(calls).toHaveLength(1);
			// Resolve the never-promise so the bridge's `.then(finish)` chain settles
			// and Bun's promise tracker doesn't flag a leaked pending promise.
			resolve({ action: "decline" });
		});

		it("returns the stub fallback when the client sends a wrong-typed accept payload", async () => {
			// confirm expects a boolean; a string `value` must narrow to `false`.
			const stringForBool = createElicitConnection(async () => ({
				action: "accept",
				content: { value: "yes" },
			}));
			const boolCtx = createAcpExtensionUiContext(
				stringForBool.connection,
				() => "session-wrongtype-bool",
				FORM_CAPABILITIES,
			);
			expect(await boolCtx.confirm("Proceed?", "")).toBe(false);

			// select expects a string; a boolean `value` must narrow to `undefined`.
			const boolForString = createElicitConnection(async () => ({
				action: "accept",
				content: { value: true },
			}));
			const selectCtx = createAcpExtensionUiContext(
				boolForString.connection,
				() => "session-wrongtype-str",
				FORM_CAPABILITIES,
			);
			expect(await selectCtx.select("Pick", ["a"])).toBeUndefined();
		});

		it("returns the stub fallback when accept arrives without the expected `value` key", async () => {
			// content present but missing the `value` key — the bridge looks up
			// `response.content.value` which is `undefined`, so the typeof guard fires.
			const missingKey = createElicitConnection(async () => ({
				action: "accept",
				content: { other: "noise" } as never,
			}));
			const ctx = createAcpExtensionUiContext(missingKey.connection, () => "session-missingkey", FORM_CAPABILITIES);
			expect(await ctx.select("Pick", ["a"])).toBeUndefined();
			expect(await ctx.confirm("Proceed?", "")).toBe(false);
			expect(await ctx.input("Name?")).toBeUndefined();
		});

		it("returns the stub fallback when accept arrives with no content at all", async () => {
			// content omitted entirely — the `!response.content` guard short-circuits
			// before the per-method narrow has a chance to run.
			const noContent = createElicitConnection(async () => ({ action: "accept" }));
			const ctx = createAcpExtensionUiContext(noContent.connection, () => "session-nocontent", FORM_CAPABILITIES);
			expect(await ctx.select("Pick", ["a"])).toBeUndefined();
			expect(await ctx.confirm("Proceed?", "")).toBe(false);
			expect(await ctx.input("Name?")).toBeUndefined();
		});

		it("fires onTimeout and resolves to the stub fallback when dialogOptions.timeout expires", async () => {
			const { promise: never } = Promise.withResolvers<CreateElicitationResponse>();
			const { connection, calls } = createElicitConnection(() => never);
			const ctx = createAcpExtensionUiContext(connection, () => "session-timeout", FORM_CAPABILITIES);
			let timeoutFired = 0;
			const result = await ctx.select("Pick", ["a"], { timeout: 1, onTimeout: () => timeoutFired++ });
			expect(result).toBeUndefined();
			expect(timeoutFired).toBe(1);
			expect(calls).toHaveLength(1);
		});

		it("treats whitespace-only placeholder as absent on `input`", async () => {
			const { connection, calls } = createElicitConnection(async () => ({
				action: "accept",
				content: { value: "n" },
			}));
			const ctx = createAcpExtensionUiContext(connection, () => "session-ws-placeholder", FORM_CAPABILITIES);

			await ctx.input("Name?", "   ");

			expect(calls).toHaveLength(1);
			const request = calls[0]!;
			if (!isFormElicitation(request)) throw new Error("expected form-mode elicitation");
			expect(request.requestedSchema.properties?.value).toEqual({ type: "string" });
		});

		it("sends `message === title` on `confirm` when the message is empty (no join)", async () => {
			const { connection, calls } = createElicitConnection(async () => ({
				action: "accept",
				content: { value: true },
			}));
			const ctx = createAcpExtensionUiContext(connection, () => "session-confirm-empty", FORM_CAPABILITIES);

			await ctx.confirm("Proceed?", "");
			// Whitespace-only message must follow the same branch as empty —
			// CHANGELOG says join only when the message is non-empty.
			await ctx.confirm("Proceed?", "   ");

			expect(calls).toHaveLength(2);
			expect(calls[0]!.message).toBe("Proceed?");
			expect(calls[1]!.message).toBe("Proceed?");
		});

		it("still resolves to the stub fallback when dialogOptions.onTimeout throws", async () => {
			const { promise: never } = Promise.withResolvers<CreateElicitationResponse>();
			const { connection } = createElicitConnection(() => never);
			const ctx = createAcpExtensionUiContext(connection, () => "session-timeout-throw", FORM_CAPABILITIES);

			const result = await ctx.select("Pick", ["a"], {
				timeout: 1,
				onTimeout: () => {
					throw new Error("boom");
				},
			});

			expect(result).toBeUndefined();
		});

		it("reads the sessionId getter on every elicitation so mid-flight session changes are reflected", async () => {
			// `record.session.sessionId` mutates when an extension command calls
			// `ctx.switchSession` / `ctx.newSession`. Snapshotting it once at
			// factory time would route later elicitations to the pre-switch id.
			const { connection, calls } = createElicitConnection(async () => ({
				action: "accept",
				content: { value: "ok" },
			}));
			let currentSessionId = "session-before-switch";
			const ctx = createAcpExtensionUiContext(connection, () => currentSessionId, FORM_CAPABILITIES);

			await ctx.select("Pick", ["a"]);
			currentSessionId = "session-after-switch";
			await ctx.confirm("Continue?", "post-switch");
			await ctx.input("Name?");

			expect(calls).toHaveLength(3);
			// Each call must be a session-scoped form elicitation. Spelled as three
			// separate narrows because `mode === "form"` alone leaves both
			// `ElicitationRequestScope` and `ElicitationSessionScope` in the union —
			// only `"sessionId" in call` picks the session-scoped variant — and
			// loop-style narrows don't propagate to the assertions below.
			const [first, second, third] = calls;
			if (first?.mode !== "form" || !("sessionId" in first)) throw new Error("first call missing sessionId");
			if (second?.mode !== "form" || !("sessionId" in second)) throw new Error("second call missing sessionId");
			if (third?.mode !== "form" || !("sessionId" in third)) throw new Error("third call missing sessionId");
			expect(first.sessionId).toBe("session-before-switch");
			expect(second.sessionId).toBe("session-after-switch");
			expect(third.sessionId).toBe("session-after-switch");
		});
	});
});

/**
 * WHY THIS BLOCK EXISTS (ACP IS AN EFFORT PICKER TOO).
 *
 * The `thought_level` config option is a select an ACP client renders as a menu, so it is the same kind
 * of surface as the settings rows and the model hub's thinking strip, and it is held to the same rule:
 * the choices are the levels the model in scope declares, never a fixed ladder. Nothing here asserted
 * the option LIST before — three existing cases read `currentValue` only — which left the one screen
 * whose narrowing is invisible from inside this repo untested.
 *
 * The trap is right in the harness: `FakeAgentSession.getAvailableThinkingLevels()` returns a fixed
 * `["low", "medium", "high"]`, which is exactly the wrong source to publish from, and a build that
 * switched to it would still satisfy every other case in this file.
 */
describe("ACP publishes only the effort levels the model in scope declares", () => {
	/** Republish the config options without changing anything: setting the live mode is a no-op refresh. */
	async function republishedConfigOptions(
		harness: AgentHarness,
		sessionId: string,
		model: Model,
	): Promise<Array<{ id: string; options?: Array<{ value: string }> }>> {
		const session = harness.findSession(sessionId);
		if (!session) throw new Error("session not registered");
		session.model = model;
		const refreshed = await harness.agent.setSessionConfigOption({ sessionId, configId: "mode", value: "default" });
		return (refreshed.configOptions ?? []) as Array<{ id: string; options?: Array<{ value: string }> }>;
	}

	it("offers a declaring model exactly its own ladder, and no option at all to a model with none", async () => {
		const ladder = getBundledModel("anthropic", "claude-sonnet-4-6");
		const declared = configuredThinkingLevelsForModel(ladder);
		// A strict, non-empty subset. Without both bounds this case passes on a build that publishes the
		// whole vocabulary AND on one that publishes nothing, which are the two ways to get it wrong.
		expect(declared.length).toBeGreaterThan(0);
		expect(declared.length).toBeLessThan(CONFIGURED_THINKING_LEVELS.length);

		const harness = await createHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });

		const withLadder = await republishedConfigOptions(harness, created.sessionId, ladder);
		const thinking = withLadder.find(option => option.id === "thinking");
		expect(thinking?.options?.map(option => option.value)).toEqual([...declared]);

		// A model whose effort is baked into its id declares nothing, and an empty select whose every
		// choice would be refused is worse than no select: the option is dropped entirely.
		const noEffort = getBundledModel("cursor", "composer-1.5");
		expect(configuredThinkingLevelsForModel(noEffort)).toEqual([]);
		const withoutLadder = await republishedConfigOptions(harness, created.sessionId, noEffort);
		expect(withoutLadder.find(option => option.id === "thinking")).toBeUndefined();
		// The refresh itself still worked, so the assertion above is about thinking and not about a
		// response that came back empty.
		expect(withoutLadder.map(option => option.id)).toContain("mode");
	});

	it("refuses a level the model does not declare, naming the model and what would have worked", async () => {
		const ladder = getBundledModel("anthropic", "claude-sonnet-4-6");
		const declared = configuredThinkingLevelsForModel(ladder);
		const forbidden = CONFIGURED_THINKING_LEVELS.find(level => !declared.includes(level));
		if (!forbidden) throw new Error("this model declares the whole vocabulary, so nothing is forbidden");

		const harness = await createHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.findSession(created.sessionId);
		if (!session) throw new Error("session not registered");
		session.model = ladder;
		session.thinkingLevel = undefined;

		await expect(
			harness.agent.setSessionConfigOption({ sessionId: created.sessionId, configId: "thinking", value: forbidden }),
		).rejects.toThrow(new RegExp(`${ladder.provider}/${ladder.id}.*${forbidden}`));
		// Refused means unchanged, not "rejected and applied anyway".
		expect(session.thinkingLevel).toBeUndefined();

		// A level the model does declare still goes through, so the check is a narrowing and not a wall.
		const accepted = declared[0];
		if (accepted === undefined) throw new Error("this model declares no level to accept");
		await harness.agent.setSessionConfigOption({
			sessionId: created.sessionId,
			configId: "thinking",
			value: accepted,
		});
		expect(harness.findSession(created.sessionId)?.thinkingLevel).toBe(accepted);
	});

	it("spells out the levels that would have worked, and pushes nothing when it refuses", async () => {
		// The two things the cases above cannot see. Their regex stops at the model and the
		// level, so a build that dropped the "Accepted: …" clause stays green; and they read
		// session state only, so a build that published a `config_option_update` for a level
		// it had just refused stays green too.
		const ladder = getBundledModel("anthropic", "claude-sonnet-4-6");
		const declared = configuredThinkingLevelsForModel(ladder);
		const forbidden = CONFIGURED_THINKING_LEVELS.find(level => !declared.includes(level));
		const accepted = declared[0];
		if (!forbidden || accepted === undefined) {
			throw new Error("this model cannot show both sides of the refusal");
		}

		const harness = await createHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.findSession(created.sessionId);
		if (!session) throw new Error("session not registered");
		session.model = ladder;
		// Past the bootstrap guard the session-lifetime subscription is installed, so an
		// absent notification below means "refused", not "too early to publish".
		await waitForBootstrapGuard();
		const configUpdatesSince = (from: number): SessionNotification[] =>
			harness.updates
				.slice(from)
				.filter(
					notification =>
						notification.sessionId === created.sessionId &&
						notification.update.sessionUpdate === "config_option_update",
				);

		const acceptedFrom = harness.updates.length;
		await harness.agent.setSessionConfigOption({
			sessionId: created.sessionId,
			configId: "thinking",
			value: accepted,
		});
		expect(configUpdatesSince(acceptedFrom)).toHaveLength(1);

		const refusedFrom = harness.updates.length;
		await expect(
			harness.agent.setSessionConfigOption({ sessionId: created.sessionId, configId: "thinking", value: forbidden }),
		).rejects.toThrow(
			`${ladder.provider}/${ladder.id} does not accept thinking level ${forbidden}. Accepted: ${declared.join(", ")}`,
		);
		expect(configUpdatesSince(refusedFrom)).toEqual([]);
		expect(session.thinkingLevel).toBe(accepted);

		// A row with no effort control names that absence rather than an empty list, so a
		// client can say why the menu is missing instead of showing a blank one.
		session.model = getBundledModel("cursor", "composer-1.5");
		const noEffortFrom = harness.updates.length;
		await expect(
			harness.agent.setSessionConfigOption({ sessionId: created.sessionId, configId: "thinking", value: accepted }),
		).rejects.toThrow(
			`does not accept thinking level ${accepted}. Accepted: none (this model exposes no effort control)`,
		);
		expect(configUpdatesSince(noEffortFrom)).toEqual([]);

		harness.abortController.abort();
		await Bun.sleep(0);
	});
});

/**
 * An ACP client moves a running turn to the background, and every way it comes back out.
 *
 * WHY: backgrounding a running turn was reachable only from the terminal's `/new`.
 * `_veyyon/sessions/background` moves a streaming ACP session into the process background set.
 * The class closed here is "a background ACP session that leaves the set some way that leaks it,
 * answers its pending `session/prompt` wrongly or never, streams updates to a view the client is
 * not showing, or stays hidden after the client claimed it back". `BACKGROUND_EXITS` lists every
 * way out, and each case asserts the same facts: the pending prompt's stop reason, whether the
 * session object was disposed or re-attached, the abort reason recorded on the turn, that no
 * agent text reached the client while it was hidden, and that the background set is empty after.
 *
 * Not caught: a new way out added to `AcpAgent` without a row here (the exits are code paths, not
 * a registry a sweep can read), a load that arrives after the background set disposed a finished
 * session but before the agent released its record (the load waits for the release so two writers
 * never hold the transcript; no case holds that window open), a real `AgentSession` whose abort
 * never ends its turn (the background set bounds that), and the SDK's JSON-RPC routing above
 * `extMethod`.
 */
describe("ACP background conversations", () => {
	interface HeldTurn {
		readonly started: Promise<void>;
		finish(): void;
	}

	/** A turn that streams until `finish()`. An abort ends it with no further output, as a real one does. */
	function holdTurn(session: FakeAgentSession): HeldTurn {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		session.prompt = async (text: string): Promise<boolean> => {
			session.promptCalls.push(text);
			session.isStreaming = true;
			started.resolve();
			await release.promise;
			if (!session.isStreaming) return false;
			const assistantMessage = makeAssistantMessage("pong");
			for (const listener of session.listeners()) {
				listener({
					type: "message_update",
					message: assistantMessage,
					assistantMessageEvent: { type: "text_delta", delta: "pong" },
				} as AgentSessionEvent);
			}
			session.sessionManager.appendMessage(assistantMessage);
			for (const listener of session.listeners()) {
				listener({ type: "agent_end", messages: [assistantMessage] } as AgentSessionEvent);
			}
			session.isStreaming = false;
			return true;
		};
		return { started: started.promise, finish: () => release.resolve() };
	}

	interface RunningTurn {
		readonly sessionId: string;
		readonly session: FakeAgentSession;
		readonly turn: HeldTurn;
		readonly prompt: Promise<PromptResponse>;
		/** Reasons passed to the session's abort, in order. */
		readonly aborts: string[];
	}

	async function startTurn(harness: AgentHarness): Promise<RunningTurn> {
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.findSession(created.sessionId)!;
		const aborts: string[] = [];
		session.abort = async (options?: { reason?: string }) => {
			aborts.push(options?.reason ?? "");
			session.isStreaming = false;
		};
		const turn = holdTurn(session);
		const prompt = harness.agent.prompt({
			sessionId: created.sessionId,
			messageId: crypto.randomUUID(),
			prompt: [{ type: "text", text: "long running" }],
		} as PromptRequest);
		await turn.started;
		return { sessionId: created.sessionId, session, turn, prompt, aborts };
	}

	async function moveToBackground(harness: AgentHarness, sessionId: string): Promise<BackgroundHandoff | null> {
		const { background } = await harness.agent.extMethod("_veyyon/sessions/background", { sessionId });
		return background as BackgroundHandoff | null;
	}

	/** The agent text the client received for `sessionId` in `updates`. */
	function agentText(updates: readonly SessionNotification[], sessionId: string): string[] {
		const text: string[] = [];
		for (const notification of updates) {
			const { update } = notification;
			if (notification.sessionId !== sessionId || update.sessionUpdate !== "agent_message_chunk") continue;
			if (update.content.type === "text") text.push(update.content.text);
		}
		return text;
	}

	interface BackgroundExit {
		readonly name: string;
		/** Take the session out of the background. Resolves once it left the set. */
		exit(harness: AgentHarness, running: RunningTurn): Promise<void>;
		readonly stopReason: PromptResponse["stopReason"];
		/** The session object is attached to the client again rather than disposed. */
		readonly reattached: boolean;
		readonly abortReason: string | undefined;
		/** The connection is still open afterwards, so the transcript can be loaded from disk. */
		readonly connectionOpen: boolean;
	}

	const BACKGROUND_EXITS: readonly BackgroundExit[] = [
		{
			name: "its turn ends",
			exit: async (_harness, running) => {
				running.turn.finish();
				await running.session.whenDisposed;
			},
			stopReason: "end_turn",
			reattached: false,
			abortReason: undefined,
			connectionOpen: true,
		},
		{
			name: "the client cancels it",
			exit: async (harness, running) => {
				await expect(
					harness.agent.extMethod("_veyyon/sessions/background/cancel", { sessionId: running.sessionId }),
				).resolves.toEqual({ sessionId: running.sessionId });
				expect(running.session.disposed).toBe(true);
			},
			stopReason: "cancelled",
			reattached: false,
			abortReason: USER_INTERRUPT_LABEL,
			connectionOpen: true,
		},
		{
			name: "a newer handoff passes the limit",
			exit: async (harness, running) => {
				Settings.instance.set("session.backgroundLimit", 1);
				const newer = await startTurn(harness);
				const handoff = await moveToBackground(harness, newer.sessionId);
				expect(handoff?.displaced).toEqual([running.sessionId]);
				await running.session.whenDisposed;
				newer.turn.finish();
				await expect(newer.prompt).resolves.toMatchObject({ stopReason: "end_turn" });
				await newer.session.whenDisposed;
			},
			stopReason: "cancelled",
			reattached: false,
			abortReason: BACKGROUND_LIMIT_STOP_REASON,
			connectionOpen: true,
		},
		{
			name: "session/load claims it back",
			exit: async (harness, running) => {
				await harness.agent.loadSession({ sessionId: running.sessionId, cwd: harness.cwdA, mcpServers: [] });
			},
			stopReason: "end_turn",
			reattached: true,
			abortReason: undefined,
			connectionOpen: true,
		},
		{
			name: "session/resume claims it back",
			exit: async (harness, running) => {
				await harness.agent.resumeSession({ sessionId: running.sessionId, cwd: harness.cwdA });
			},
			stopReason: "end_turn",
			reattached: true,
			abortReason: undefined,
			connectionOpen: true,
		},
		{
			name: "the client disconnects",
			exit: async (harness, running) => {
				harness.abortController.abort();
				await running.session.whenDisposed;
			},
			stopReason: "cancelled",
			reattached: false,
			abortReason: USER_INTERRUPT_LABEL,
			connectionOpen: false,
		},
	];

	afterEach(async () => {
		const keeper = BackgroundSessions.global();
		for (const running of keeper.list()) await keeper.cancel(running.sessionId, "test teardown");
	});

	it.each(BACKGROUND_EXITS.map(exit => [exit.name, exit] as const))(
		"leaves the background when %s",
		async (_name, way) => {
			const harness = await createHarness();
			// A client initializes before anything else; that is when the agent starts watching the connection close.
			await harness.agent.initialize({ protocolVersion: 1, clientCapabilities: {} } as Parameters<
				typeof harness.agent.initialize
			>[0]);
			const running = await startTurn(harness);
			const handoff = await moveToBackground(harness, running.sessionId);
			expect(handoff).toEqual({
				sessionId: running.sessionId,
				sessionFile: running.session.sessionManager.getSessionFile(),
				streaming: true,
				displaced: [],
				message: `${running.sessionId} continues in the background`,
			});
			const hiddenFrom = harness.updates.length;
			// Output while hidden is tracked but never sent: the client is not showing this session.
			const hiddenMessage = makeAssistantMessage("hidden");
			for (const listener of running.session.listeners()) {
				listener({
					type: "message_update",
					message: hiddenMessage,
					assistantMessageEvent: { type: "text_delta", delta: "hidden" },
				} as AgentSessionEvent);
			}

			await way.exit(harness, running);
			const exitedAt = harness.updates.length;
			expect(agentText(harness.updates.slice(hiddenFrom, exitedAt), running.sessionId)).toEqual([]);
			expect(BackgroundSessions.global().size).toBe(0);

			if (way.reattached) {
				running.turn.finish();
				// Delivery resumes from the next event once the client claimed it back.
				await expect(running.prompt).resolves.toMatchObject({ stopReason: way.stopReason });
				expect(agentText(harness.updates.slice(exitedAt), running.sessionId)).toEqual(["pong"]);
			} else {
				await expect(running.prompt).resolves.toMatchObject({ stopReason: way.stopReason });
				running.turn.finish();
			}
			expect(running.session.disposed).toBe(!way.reattached);
			expect(running.aborts).toEqual(way.abortReason === undefined ? [] : [way.abortReason]);

			if (way.connectionOpen && !way.reattached) {
				// Its transcript is a stored session now: a load opens it from disk as a new session object.
				const before = harness.sessions.length;
				await harness.agent.loadSession({ sessionId: running.sessionId, cwd: harness.cwdA, mcpServers: [] });
				const reopened = harness.sessions.slice(before);
				expect(reopened.map(session => session.sessionId)).toEqual([running.sessionId]);
				expect(reopened[0]?.disposed).toBe(false);
			}
			harness.abortController.abort();
		},
	);

	it("keeps an idle session attached: nothing runs, so nothing moves", async () => {
		const harness = await createHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		await expect(moveToBackground(harness, created.sessionId)).resolves.toBeNull();
		expect(BackgroundSessions.global().size).toBe(0);
		const response = await harness.agent.prompt({
			sessionId: created.sessionId,
			messageId: crypto.randomUUID(),
			prompt: [{ type: "text", text: "still attached" }],
		} as PromptRequest);
		expect(response.stopReason).toBe("end_turn");
		expect(agentText(harness.updates, created.sessionId)).toEqual(["pong"]);
		harness.abortController.abort();
	});

	it("refuses requests for a hidden session until it is claimed back, and lists it as running", async () => {
		const harness = await createHarness();
		const running = await startTurn(harness);
		await moveToBackground(harness, running.sessionId);
		const hidden = `ACP session ${running.sessionId} is running in the background; load or resume it first`;

		await expect(
			harness.agent.prompt({
				sessionId: running.sessionId,
				messageId: crypto.randomUUID(),
				prompt: [{ type: "text", text: "too early" }],
			} as PromptRequest),
		).rejects.toThrow(hidden);
		await expect(harness.agent.setSessionMode({ sessionId: running.sessionId, modeId: "default" })).rejects.toThrow(
			hidden,
		);
		await expect(moveToBackground(harness, running.sessionId)).rejects.toThrow(hidden);
		// A load for another directory is refused before the claim, so the conversation stays where it was.
		await expect(
			harness.agent.loadSession({ sessionId: running.sessionId, cwd: harness.cwdB, mcpServers: [] }),
		).rejects.toThrow(`ACP session ${running.sessionId} is already loaded for`);

		await expect(harness.agent.extMethod("_veyyon/sessions/background/list", {})).resolves.toEqual({
			sessions: [
				{
					sessionId: running.sessionId,
					sessionFile: running.session.sessionManager.getSessionFile(),
					title: running.session.sessionManager.getSessionName(),
					detachedAt: expect.any(Number),
					streaming: true,
					stopping: false,
				},
			],
		});
		expect(running.session.promptCalls).toEqual(["long running"]);

		running.turn.finish();
		await running.session.whenDisposed;
		await expect(harness.agent.extMethod("_veyyon/sessions/background/list", {})).resolves.toEqual({ sessions: [] });
		harness.abortController.abort();
	});

	it("refuses a request that names no session or no background conversation", async () => {
		const harness = await createHarness();
		await expect(harness.agent.extMethod("_veyyon/sessions/background", {})).rejects.toThrow("sessionId required");
		await expect(harness.agent.extMethod("_veyyon/sessions/background/cancel", {})).rejects.toThrow(
			"sessionId required",
		);
		await expect(moveToBackground(harness, "no-such-session")).rejects.toThrow(
			"Unsupported ACP session: no-such-session",
		);
		await expect(
			harness.agent.extMethod("_veyyon/sessions/background/cancel", { sessionId: "no-such-session" }),
		).rejects.toThrow("No background conversation no-such-session");
		harness.abortController.abort();
	});
});

describe("ACP approval_mode config option", () => {
	interface RealApprovalHarness {
		agent: AcpAgent;
		agentDir: string;
		cwdA: string;
		updates: SessionNotification[];
		permissionRequests: RequestPermissionRequest[];
		sessions: AgentSession[];
		rawBashTools: Map<string, { executeCalls: number }>;
		abortController: AbortController;
		runActiveBash(sessionId: string, command: string): Promise<void>;
	}

	async function createRealApprovalHarness(
		options: {
			settingsOverrides?: Partial<Record<SettingPath, unknown>>;
			autoApprove?: boolean;
			persistSettings?: boolean;
		} = {},
	): Promise<RealApprovalHarness> {
		const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "veyyon-acp-approval-test-"));
		cleanupRoots.push(root);
		const agentDir = path.join(root, "agent");
		const cwdA = path.join(root, "cwd-a");
		await fs.promises.mkdir(agentDir, { recursive: true });
		await fs.promises.mkdir(cwdA, { recursive: true });
		setAgentDir(agentDir);
		const baseSettings = options.persistSettings
			? await Settings.init({ agentDir, cwd: cwdA })
			: await Settings.init({ agentDir, inMemory: true });
		if (options.settingsOverrides) {
			for (const [key, value] of Object.entries(options.settingsOverrides)) {
				baseSettings.override(key as SettingPath, value as never);
			}
		}

		const updates: SessionNotification[] = [];
		const permissionRequests: RequestPermissionRequest[] = [];
		const sessions: AgentSession[] = [];
		const rawBashTools = new Map<string, { executeCalls: number }>();
		const abortController = new AbortController();

		const connection = {
			sessionUpdate: async (notification: SessionNotification) => {
				updates.push(notification);
			},
			requestPermission: async (req: RequestPermissionRequest): Promise<RequestPermissionResponse> => {
				permissionRequests.push(req);
				return { outcome: { outcome: "selected", optionId: "allow_once" } };
			},
			signal: abortController.signal,
			closed: Promise.withResolvers<void>().promise,
		} as unknown as AgentSideConnection;

		const createSession = async (cwd: string): Promise<AgentSession> => {
			const sessionSettings = options.persistSettings
				? await baseSettings.cloneForCwd(cwd)
				: Settings.isolated(options.settingsOverrides);
			const sessionManager = SessionManager.create(cwd);
			const rawBash: AgentTool & { executeCalls: number } = {
				name: "bash",
				label: "bash",
				description: "Fake bash tool with real approval classification",
				parameters: type({ command: "string" }),
				approval: (args: unknown) => bashApprovalDecision(args, [], cwd),
				executeCalls: 0,
				async execute() {
					rawBash.executeCalls++;
					return { content: [{ type: "text" as const, text: "ok" }] };
				},
			};
			const wrappedBash = new ExtensionToolWrapper(rawBash);
			const agent = new Agent({
				getApiKey: () => "test-key",
				initialState: {
					model: TEST_MODELS[0],
					systemPrompt: ["Test"],
					tools: [wrappedBash],
					messages: [],
				},
				convertToLlm,
				streamFn: () => new AssistantMessageEventStream(),
			});
			const session = new AgentSession({
				agent,
				sessionManager,
				settings: sessionSettings,
				modelRegistry: {
					getAvailable: () => TEST_MODELS,
					getAll: () => TEST_MODELS,
					getApiKey: async () => "test-key",
				} as never,
				toolRegistry: new Map([[wrappedBash.name, wrappedBash]]),
				autoApprove: options.autoApprove,
			});
			sessions.push(session);
			rawBashTools.set(session.sessionId, rawBash);
			return session;
		};

		const agent = new AcpAgent(connection, createSession);
		await agent.initialize({
			protocolVersion: 1,
			clientCapabilities: {},
		} as Parameters<typeof agent.initialize>[0]);

		return {
			agent,
			agentDir,
			cwdA,
			updates,
			permissionRequests,
			sessions,
			rawBashTools,
			abortController,
			async runActiveBash(sessionId: string, command: string): Promise<void> {
				const session = sessions.find(candidate => candidate.sessionId === sessionId);
				if (!session) throw new Error(`Session not found: ${sessionId}`);
				const activeBash = session.agent.state.tools.find(tool => tool.name === "bash");
				if (!activeBash) throw new Error("Active bash tool not found");
				const ctx = {
					sessionManager: session.sessionManager,
					settings: session.settings,
					hasUI: false,
					autoApprove: options.autoApprove ?? false,
					planModeActive: session.getPlanModeState()?.enabled === true,
					bypassAllApprovals: session.isApprovalBypassed(),
					sessionApprovals: session.sessionToolApprovals(),
				} as unknown as AgentToolContext;
				await activeBash.execute(
					`call-${crypto.randomUUID()}`,
					{ command },
					undefined,
					undefined as never,
					ctx as never,
				);
			},
		};
	}

	it("advertises approval_mode on newSession with canonical labels and effective currentValue", async () => {
		const harness = await createRealApprovalHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		expectAcpStructure(zNewSessionResponse, created);

		const approvalOption = created.configOptions?.find(option => option.id === "approval_mode") as
			| {
					id: string;
					type: string;
					currentValue: string;
					options: Array<{ value: string; name: string; description?: string }>;
			  }
			| undefined;
		expect(approvalOption).toBeDefined();
		expect(approvalOption?.type).toBe("select");
		expect(approvalOption?.currentValue).toBe("auto");
		expect(approvalOption?.options).toEqual([
			{ value: "ask", name: AUTONOMY_LABEL.ask, description: AUTONOMY_DESCRIPTION.ask },
			{
				value: "ask-command",
				name: AUTONOMY_LABEL["ask-command"],
				description: AUTONOMY_DESCRIPTION["ask-command"],
			},
			{ value: "auto", name: AUTONOMY_LABEL.auto, description: AUTONOMY_DESCRIPTION.auto },
			{ value: "yolo", name: AUTONOMY_LABEL.yolo, description: AUTONOMY_DESCRIPTION.yolo },
		]);

		harness.abortController.abort();
		await setImmediate();

		// CLI --yolo / autoApprove surfaces currentValue === "yolo" even when stored mode is lower.
		const yoloHarness = await createRealApprovalHarness({
			autoApprove: true,
			settingsOverrides: { "tools.approvalMode": "ask" },
		});
		const yoloCreated = await yoloHarness.agent.newSession({ cwd: yoloHarness.cwdA, mcpServers: [] });
		expectAcpStructure(zNewSessionResponse, yoloCreated);
		const yoloOption = yoloCreated.configOptions?.find(option => option.id === "approval_mode") as
			| { currentValue?: string }
			| undefined;
		expect(yoloOption?.currentValue).toBe("yolo");

		yoloHarness.abortController.abort();
		await setImmediate();
	});

	it("setSessionConfigOption(approval_mode, yolo) is session-scoped, non-persisted, emits config_option_update, and suppresses Gate A & Gate B", async () => {
		const harness = await createRealApprovalHarness({ persistSettings: true });
		const first = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const second = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });

		// Before switching, default `auto` prompts Gate B for bash.
		await harness.runActiveBash(first.sessionId, "echo before");
		expect(harness.permissionRequests).toHaveLength(1);
		expect(harness.rawBashTools.get(first.sessionId)?.executeCalls).toBe(1);

		const updatesBefore = harness.updates.length;
		const response = await harness.agent.setSessionConfigOption({
			sessionId: first.sessionId,
			configId: "approval_mode",
			value: "yolo",
		});

		const updatedOption = response.configOptions.find(option => option.id === "approval_mode") as
			| { currentValue?: string }
			| undefined;
		expect(updatedOption?.currentValue).toBe("yolo");

		const configUpdates = harness.updates
			.slice(updatesBefore)
			.filter(
				notification =>
					notification.sessionId === first.sessionId &&
					notification.update.sessionUpdate === "config_option_update",
			);
		expect(configUpdates).toHaveLength(1);
		expectAcpNotifications(configUpdates);
		const emittedUpdate = configUpdates[0]?.update;
		if (emittedUpdate?.sessionUpdate !== "config_option_update") {
			throw new Error("expected config_option_update");
		}
		const emittedOption = emittedUpdate.configOptions.find(option => option.id === "approval_mode") as
			| { currentValue?: string }
			| undefined;
		expect(emittedOption?.currentValue).toBe("yolo");

		// Runtime-only and non-persisted: flushing settings must not write config.yml.
		const firstSession = harness.sessions.find(session => session.sessionId === first.sessionId)!;
		const secondSession = harness.sessions.find(session => session.sessionId === second.sessionId)!;
		expect(firstSession.settings.getSource("tools.approvalMode")).toBe("runtime");
		expect(secondSession.settings.get("tools.approvalMode")).toBe("auto");
		expect(secondSession.settings.getSource("tools.approvalMode")).toBe("default");
		await firstSession.settings.flush();
		const configPath = path.join(harness.agentDir, "config.yml");
		expect(fs.existsSync(configPath)).toBe(false);

		// Gate A and Gate B are both suppressed for session 1 under yolo.
		await harness.runActiveBash(first.sessionId, "echo under-yolo");
		expect(harness.permissionRequests).toHaveLength(1);
		expect(harness.rawBashTools.get(first.sessionId)?.executeCalls).toBe(2);

		// Sibling session 2 is unaffected and still prompts Gate B.
		await harness.runActiveBash(second.sessionId, "echo sibling");
		expect(harness.permissionRequests).toHaveLength(2);
		expect(harness.rawBashTools.get(second.sessionId)?.executeCalls).toBe(1);

		// Switching session 1 down to `ask` re-engages both Gate B and Gate A (headless `ask` refuses).
		await harness.agent.setSessionConfigOption({
			sessionId: first.sessionId,
			configId: "approval_mode",
			value: "ask",
		});
		await expect(harness.runActiveBash(first.sessionId, "echo under-ask")).rejects.toThrow(/requires approval/i);
		expect(harness.permissionRequests).toHaveLength(3);
		expect(harness.rawBashTools.get(first.sessionId)?.executeCalls).toBe(2);

		harness.abortController.abort();
		await setImmediate();
	});

	it("rejects invalid and non-string approval_mode values loudly without mutating session settings", async () => {
		const harness = await createRealApprovalHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.sessions.find(candidate => candidate.sessionId === created.sessionId)!;

		for (const invalid of ["plan", "always-ask", "write", "auto-edit", "YOLO", "", "bogus"]) {
			await expect(
				harness.agent.setSessionConfigOption({
					sessionId: created.sessionId,
					configId: "approval_mode",
					value: invalid,
				}),
			).rejects.toThrow(/Unsupported ACP approval_mode/);
		}

		await expect(
			harness.agent.setSessionConfigOption({
				sessionId: created.sessionId,
				configId: "approval_mode",
				value: true as unknown as string,
			}),
		).rejects.toThrow(/Unsupported boolean ACP config option/);

		for (const nonString of [123, null, undefined, {}]) {
			await expect(
				harness.agent.setSessionConfigOption({
					sessionId: created.sessionId,
					configId: "approval_mode",
					value: nonString as unknown as string,
				}),
			).rejects.toThrow(/expected string/);
		}

		expect(session.settings.get("tools.approvalMode")).toBe("auto");
		expect(session.settings.getSource("tools.approvalMode")).toBe("default");

		harness.abortController.abort();
		await setImmediate();
	});

	it("preserves tools.approval.<tool>: deny and critical bash guards under approval_mode yolo", async () => {
		const denyHarness = await createRealApprovalHarness({
			settingsOverrides: { "tools.approval": { bash: "deny" } },
		});
		const denySession = await denyHarness.agent.newSession({ cwd: denyHarness.cwdA, mcpServers: [] });
		await denyHarness.agent.setSessionConfigOption({
			sessionId: denySession.sessionId,
			configId: "approval_mode",
			value: "yolo",
		});

		await expect(denyHarness.runActiveBash(denySession.sessionId, "echo blocked")).rejects.toThrow(
			/blocked by user policy/i,
		);
		expect(denyHarness.rawBashTools.get(denySession.sessionId)?.executeCalls).toBe(0);
		denyHarness.abortController.abort();
		await setImmediate();

		const criticalHarness = await createRealApprovalHarness();
		const criticalSession = await criticalHarness.agent.newSession({ cwd: criticalHarness.cwdA, mcpServers: [] });
		await criticalHarness.agent.setSessionConfigOption({
			sessionId: criticalSession.sessionId,
			configId: "approval_mode",
			value: "yolo",
		});

		// Critical destructive command still stops at Gate A even under yolo.
		await expect(criticalHarness.runActiveBash(criticalSession.sessionId, "mkfs.ext4 /dev/sda1")).rejects.toThrow(
			/requires approval/i,
		);
		// Hard-denied recursive delete also stops without executing.
		await expect(criticalHarness.runActiveBash(criticalSession.sessionId, "rm -rf /")).rejects.toThrow();
		expect(criticalHarness.rawBashTools.get(criticalSession.sessionId)?.executeCalls).toBe(0);

		criticalHarness.abortController.abort();
		await setImmediate();
	});

	it("keeps Gate B engaged and blocks bash at Gate A when plan mode is active even after setting approval_mode yolo", async () => {
		const harness = await createRealApprovalHarness({
			settingsOverrides: { "plan.enabled": true },
		});
		try {
			const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
			await harness.agent.setSessionMode({ sessionId: created.sessionId, modeId: "plan" });
			await harness.agent.setSessionConfigOption({
				sessionId: created.sessionId,
				configId: "approval_mode",
				value: "yolo",
			});

			await expect(harness.runActiveBash(created.sessionId, "echo should-not-run")).rejects.toThrow(
				/Plan mode: mutating tools are blocked/i,
			);
			expect(harness.permissionRequests).toHaveLength(1);
			expect(harness.rawBashTools.get(created.sessionId)?.executeCalls).toBe(0);
		} finally {
			harness.abortController.abort();
			await setImmediate();
			await Promise.all(harness.sessions.map(session => session.dispose()));
		}
	});

	it("wires live planModeActive from createAgentSession into Gate A when ACP enters plan mode and sets approval_mode yolo", async () => {
		const root = await TempDir.create("veyyon-acp-plan-sdk-test-");
		const agentDir = root.join("agent");
		const cwd = root.join("cwd");
		await fs.promises.mkdir(agentDir, { recursive: true });
		await fs.promises.mkdir(cwd, { recursive: true });
		const authStorage = await AuthStorage.create(root.join("auth.db"));
		authStorage.setRuntimeApiKey(TEST_MODELS[0].provider, "test-key");
		const sdkPermissionRequests: RequestPermissionRequest[] = [];
		const sdkAbortController = new AbortController();
		let sdkSession: AgentSession | undefined;
		let sdkSessionId: string | undefined;
		const connection = {
			sessionUpdate: async () => {},
			requestPermission: async (req: RequestPermissionRequest): Promise<RequestPermissionResponse> => {
				sdkPermissionRequests.push(req);
				return { outcome: { outcome: "selected", optionId: "allow_once" } };
			},
			signal: sdkAbortController.signal,
			closed: Promise.withResolvers<void>().promise,
		} as unknown as AgentSideConnection;
		const sdkAgent = new AcpAgent(connection, async sessionCwd => {
			const { session } = await createAgentSession({
				cwd: sessionCwd,
				agentDir,
				authStorage,
				sessionManager: SessionManager.inMemory(sessionCwd),
				settings: Settings.isolated({ "plan.enabled": true }),
				modelRegistry: new ModelRegistry(authStorage, root.join("models.yml")),
				model: TEST_MODELS[0],
				toolNames: ["bash"],
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
			});
			sdkSession = session;
			return session;
		});
		try {
			await sdkAgent.initialize({
				protocolVersion: 1,
				clientCapabilities: {},
			} as Parameters<typeof sdkAgent.initialize>[0]);

			const sdkCreated = await sdkAgent.newSession({ cwd, mcpServers: [] });
			sdkSessionId = sdkCreated.sessionId;
			await sdkAgent.setSessionMode({ sessionId: sdkCreated.sessionId, modeId: "plan" });
			await sdkAgent.setSessionConfigOption({
				sessionId: sdkCreated.sessionId,
				configId: "approval_mode",
				value: "yolo",
			});

			const activeBash = sdkSession?.agent.state.tools.find(tool => tool.name === "bash");
			expect(activeBash).toBeDefined();
			await expect(
				activeBash!.execute(
					"call-plan-sdk",
					{ command: "echo blocked-via-sdk" },
					undefined,
					undefined as never,
					undefined as never,
				),
			).rejects.toThrow(/Plan mode: mutating tools are blocked/i);
			expect(sdkPermissionRequests).toHaveLength(1);
		} finally {
			if (sdkSessionId) {
				await sdkAgent.closeSession({ sessionId: sdkSessionId });
			}
			sdkAbortController.abort();
			await setImmediate();
			await sdkSession?.dispose();
			authStorage.close();
			await root.remove();
		}
	}, 15_000);

	it("reports yolo while /yolo on bypass is active and clears bypass when lowering approval_mode via ACP", async () => {
		const harness = await createRealApprovalHarness();
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const session = harness.sessions.find(candidate => candidate.sessionId === created.sessionId)!;

		const updatesBeforeYolo = harness.updates.length;
		await harness.agent.prompt({
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "/yolo on" }],
		});
		expect(session.isApprovalBypassed()).toBe(true);

		const yoloConfigUpdates = harness.updates
			.slice(updatesBeforeYolo)
			.filter(
				notification =>
					notification.sessionId === created.sessionId &&
					notification.update.sessionUpdate === "config_option_update",
			);
		expect(yoloConfigUpdates.length).toBeGreaterThanOrEqual(1);
		const lastYoloUpdate = yoloConfigUpdates.at(-1)?.update;
		if (lastYoloUpdate?.sessionUpdate !== "config_option_update") {
			throw new Error("expected config_option_update after /yolo on");
		}
		const yoloApprovalOption = lastYoloUpdate.configOptions.find(option => option.id === "approval_mode") as
			| { currentValue?: string }
			| undefined;
		expect(yoloApprovalOption?.currentValue).toBe("yolo");

		// Under /yolo on, ordinary bash bypasses both Gate B and Gate A.
		await harness.runActiveBash(created.sessionId, "echo under-bypass");
		expect(harness.permissionRequests).toHaveLength(0);
		expect(harness.rawBashTools.get(created.sessionId)?.executeCalls).toBe(1);

		// Lowering approval_mode to `ask` via ACP clears full bypass and re-engages both gates.
		const loweredToAsk = await harness.agent.setSessionConfigOption({
			sessionId: created.sessionId,
			configId: "approval_mode",
			value: "ask",
		});
		expect(session.isApprovalBypassed()).toBe(false);
		const askOption = loweredToAsk.configOptions.find(option => option.id === "approval_mode") as
			| { currentValue?: string }
			| undefined;
		expect(askOption?.currentValue).toBe("ask");

		await expect(harness.runActiveBash(created.sessionId, "echo after-lowering-to-ask")).rejects.toThrow(
			/requires approval/i,
		);
		expect(harness.permissionRequests).toHaveLength(1);
		expect(harness.rawBashTools.get(created.sessionId)?.executeCalls).toBe(1);

		// Lowering to `ask-command` or `auto` also clears an active /yolo bypass.
		for (const rung of ["ask-command", "auto"] as const) {
			await harness.agent.prompt({
				sessionId: created.sessionId,
				prompt: [{ type: "text", text: "/yolo on" }],
			});
			expect(session.isApprovalBypassed()).toBe(true);
			const lowered = await harness.agent.setSessionConfigOption({
				sessionId: created.sessionId,
				configId: "approval_mode",
				value: rung,
			});
			expect(session.isApprovalBypassed()).toBe(false);
			const loweredOption = lowered.configOptions.find(option => option.id === "approval_mode") as
				| { currentValue?: string }
				| undefined;
			expect(loweredOption?.currentValue).toBe(rung);
		}

		harness.abortController.abort();
		await setImmediate();
	});
});
