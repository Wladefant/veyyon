import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentSideConnection, PromptRequest, SessionNotification } from "@agentclientprotocol/sdk";
import { Agent, type AgentTool } from "@veyyon/agent-core";
import type { Model } from "@veyyon/ai";
import { AuthStorage } from "@veyyon/ai/auth-storage";
import { AssistantMessageEventStream } from "@veyyon/ai/utils/event-stream";
import { buildModel } from "@veyyon/catalog/build";
import { Effort } from "@veyyon/catalog/effort";
import { emptyUsage } from "@veyyon/catalog/models";
import { ModelRegistry } from "@veyyon/coding-agent/config/model-registry";
import { Settings } from "@veyyon/coding-agent/config/settings";
import { mcpOAuthCredentialId } from "@veyyon/coding-agent/mcp/oauth-flow";
import type { RuntimeMCPConfig } from "@veyyon/coding-agent/mcp/runtime-config";
import { AcpAgent } from "@veyyon/coding-agent/modes/acp/acp-agent";
import { AgentSession } from "@veyyon/coding-agent/session/agent-session";
import type { AgentSessionEvent } from "@veyyon/coding-agent/session/agent-session-types";
import { BackgroundSessions } from "@veyyon/coding-agent/session/background-sessions";
import { convertToLlm } from "@veyyon/coding-agent/session/messages";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import { setAgentDir } from "@veyyon/utils";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

// WHY: Five live ACP MCP lifecycle defects were left open on #775:
// 1. `#registerPreparedSession` ran extension `session_start` hooks before
//    `#configureMcpServers`, so rejected MCP setups still fired extension side effects.
// 2. `#createNewSessionRecord` called `ensureOnDisk()` before MCP setup, leaving
//    discoverable ghost transcripts on disk when `session/new` rejected.
// 3. `#loadManagedSession` reclaimed a backgrounded turn before `#configureMcpServers`,
//    so a colliding or failing load/resume dropped background ownership and leaked
//    live `sessionUpdate` notifications.
// 4. `#configureMcpServers` disconnected the previous live `MCPManager` before
//    `refreshMCPTools` succeeded, and `ToolActivation.refreshMCPTools` mutated the
//    tool registry/selection without rolling back if `rebuildSystemPrompt` threw.
// 5. `#configureMcpServers` did not attach `AuthStorage` to the ACP `MCPManager`
//    and waited on `status.promise` without a deadline or connection-abort fence.
//
// Class closed: real `AcpAgent`, `AgentSession`, `ToolActivation`, `AuthStorage`,
// `BackgroundSessions`, and loopback HTTP MCP servers exercise every setup,
// failure, rollback, auth, timeout, and abort boundary end-to-end.
//
// Gap left: stdio subprocess transport OAuth/restart behavior and external
// production OAuth token-refresh servers are outside this loopback HTTP suite.

const TEST_MODEL: Model = buildModel({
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
});

interface LoopbackMcpServer {
	readonly url: string;
	readonly receivedAuthHeaders: Array<string | undefined>;
	readonly toolCallCount: () => number;
	readonly deleteCount: () => number;
	readonly firstRequestSeen: Promise<void>;
	close(): Promise<void>;
}

async function startLoopbackMcpServer(options: {
	serverName: string;
	toolName?: string;
	toolResultText?: string;
	failHttpStatus?: number;
	holdRequests?: boolean;
}): Promise<LoopbackMcpServer> {
	const receivedAuthHeaders: Array<string | undefined> = [];
	let toolCalls = 0;
	let deletes = 0;
	const firstRequest = Promise.withResolvers<void>();
	const sessionId = `mcp-session-${options.serverName}`;

	const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
		firstRequest.resolve();
		if (request.url !== "/mcp") {
			response.writeHead(404).end();
			return;
		}
		if (request.method === "DELETE") {
			deletes++;
			response.writeHead(200).end();
			return;
		}
		if (request.method !== "POST") {
			response.writeHead(405).end();
			return;
		}
		receivedAuthHeaders.push(
			typeof request.headers.authorization === "string" ? request.headers.authorization : undefined,
		);
		if (options.failHttpStatus) {
			response.writeHead(options.failHttpStatus, { "Content-Type": "text/plain" }).end("upstream rejected");
			return;
		}
		let body = "";
		for await (const chunk of request) {
			body += Buffer.from(chunk).toString("utf8");
			if (body.length > 65_536) {
				response.writeHead(413).end();
				return;
			}
		}
		if (options.holdRequests) {
			return;
		}
		const message = JSON.parse(body) as { id?: string | number; method: string };
		if (message.method === "notifications/initialized") {
			response.writeHead(202, { "mcp-session-id": sessionId }).end();
			return;
		}
		if (message.method === "initialize") {
			response.writeHead(200, { "Content-Type": "application/json", "mcp-session-id": sessionId });
			response.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: message.id,
					result: {
						protocolVersion: "2025-03-26",
						capabilities: { tools: {} },
						serverInfo: { name: options.serverName, version: "1.0.0" },
					},
				}),
			);
			return;
		}
		if (message.method === "tools/list") {
			response.writeHead(200, { "Content-Type": "application/json", "mcp-session-id": sessionId });
			response.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: message.id,
					result: {
						tools: [
							{
								name: options.toolName ?? "ping",
								description: `Ping tool on ${options.serverName}`,
								inputSchema: { type: "object", properties: {} },
							},
						],
					},
				}),
			);
			return;
		}
		if (message.method === "tools/call") {
			toolCalls++;
			response.writeHead(200, { "Content-Type": "application/json", "mcp-session-id": sessionId });
			response.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: message.id,
					result: {
						content: [{ type: "text", text: options.toolResultText ?? `pong-from-${options.serverName}` }],
					},
				}),
			);
			return;
		}
		response.writeHead(400).end();
	};

	const server = createServer((req, res) => {
		void handle(req, res).catch(() => {
			if (!res.headersSent) res.writeHead(500).end();
			else res.end();
		});
	});
	const listening = Promise.withResolvers<void>();
	server.once("error", listening.reject);
	server.listen(0, "127.0.0.1", listening.resolve);
	await listening.promise;
	const address = server.address();
	if (!address || typeof address === "string") {
		throw new Error("Loopback MCP server failed to bind a TCP port");
	}
	return {
		url: `http://127.0.0.1:${address.port}/mcp`,
		receivedAuthHeaders,
		toolCallCount: () => toolCalls,
		deleteCount: () => deletes,
		firstRequestSeen: firstRequest.promise,
		async close(): Promise<void> {
			server.closeAllConnections();
			const stopped = Promise.withResolvers<void>();
			server.close(error => (error ? stopped.reject(error) : stopped.resolve()));
			await stopped.promise;
		},
	};
}

interface RealSessionHarness {
	readonly root: string;
	readonly cwd: string;
	readonly agent: AcpAgent;
	readonly sessions: AgentSession[];
	readonly updates: SessionNotification[];
	readonly abortController: AbortController;
	readonly authStorage: AuthStorage;
	readonly extensionStartCount: () => number;
	readonly extensionMessages: () => string[];
	setRebuildFailure(error: Error | undefined): void;
}

const cleanupDirs: string[] = [];
const cleanupServers: LoopbackMcpServer[] = [];
const cleanupAuthStorages: AuthStorage[] = [];
const cleanupAborts: AbortController[] = [];
let settingsState: SettingsTestState | undefined;

beforeEach(() => {
	settingsState = beginSettingsTest();
});

afterEach(async () => {
	const keeper = BackgroundSessions.global();
	for (const running of keeper.list()) {
		await keeper.cancel(running.sessionId, "test teardown");
	}
	for (const controller of cleanupAborts.splice(0)) {
		controller.abort();
	}
	await delay(0);
	for (const server of cleanupServers.splice(0)) {
		await server.close();
	}
	for (const storage of cleanupAuthStorages.splice(0)) {
		storage.close();
	}
	restoreSettingsTestState(settingsState);
	settingsState = undefined;
	for (const dir of cleanupDirs.splice(0)) {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

async function createRealSessionHarness(options?: {
	runtimeMCPConfig?: RuntimeMCPConfig;
	withExtension?: boolean;
}): Promise<RealSessionHarness> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "veyyon-acp-mcp-775-"));
	cleanupDirs.push(root);
	const agentDir = path.join(root, "agent");
	const cwd = path.join(root, "cwd");
	await fs.mkdir(agentDir, { recursive: true });
	await fs.mkdir(cwd, { recursive: true });
	setAgentDir(agentDir);
	await Settings.init({ agentDir, inMemory: true });

	const authStorage = await AuthStorage.create(path.join(root, "auth.db"));
	cleanupAuthStorages.push(authStorage);
	authStorage.setRuntimeApiKey(TEST_MODEL.provider, "test-api-key");

	const updates: SessionNotification[] = [];
	const abortController = new AbortController();
	cleanupAborts.push(abortController);
	const sessions: AgentSession[] = [];
	let rebuildFailure: Error | undefined;
	let startCount = 0;
	const extensionMessages: string[] = [];

	const connection = {
		sessionUpdate: async (notification: SessionNotification) => {
			updates.push(notification);
		},
		signal: abortController.signal,
		closed: Promise.withResolvers<void>().promise,
	} as unknown as AgentSideConnection;

	const createSession = async (sessionCwd: string): Promise<AgentSession> => {
		const sessionManager = SessionManager.create(sessionCwd);
		const modelRegistry = new ModelRegistry(authStorage, path.join(root, "models.yml"));
		const agent = new Agent({
			getApiKey: () => "test-api-key",
			initialState: {
				model: TEST_MODEL,
				systemPrompt: ["Base system prompt"],
				tools: [],
				messages: [],
			},
			convertToLlm,
			streamFn: () => new AssistantMessageEventStream(),
		});

		let extensionSendMessage: ((message: { customType: string; content: string }) => void) | undefined;
		const extensionRunner = options?.withExtension
			? {
					initialize(actions: { sendMessage: (message: { customType: string; content: string }) => void }) {
						extensionSendMessage = actions.sendMessage;
					},
					async emit(event: { type: string }) {
						if (event.type === "session_start") {
							startCount++;
							extensionMessages.push(`started:${sessionManager.getSessionId()}`);
							extensionSendMessage?.({ customType: "ext_boot", content: "extension booted" });
						}
					},
					hasHandlers: () => false,
					getRegisteredCommands: () => [],
				}
			: undefined;

		const session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated(),
			modelRegistry,
			toolRegistry: new Map<string, AgentTool>(),
			extensionRunner: extensionRunner as unknown as AgentSession["extensionRunner"],
			rebuildSystemPrompt: async (toolNames: string[]) => {
				if (rebuildFailure) {
					throw rebuildFailure;
				}
				return { systemPrompt: [`Tools: ${toolNames.join(",")}`] };
			},
		});
		sessions.push(session);
		return session;
	};

	const agent = new AcpAgent(connection, createSession, undefined, options?.runtimeMCPConfig);
	await agent.initialize({
		protocolVersion: 1,
		clientCapabilities: {},
	} as Parameters<typeof agent.initialize>[0]);

	return {
		root,
		cwd,
		agent,
		sessions,
		updates,
		abortController,
		authStorage,
		extensionStartCount: () => startCount,
		extensionMessages: () => extensionMessages.slice(),
		setRebuildFailure: error => {
			rebuildFailure = error;
		},
	};
}

function makeAssistantMessage(text: string) {
	return {
		role: "assistant" as const,
		content: [{ type: "text" as const, text }],
		api: "anthropic-messages" as const,
		provider: "anthropic" as const,
		model: TEST_MODEL.id,
		usage: { ...emptyUsage(), input: 10, output: 5, totalTokens: 15 },
		stopReason: "stop" as const,
		timestamp: Date.now(),
	};
}

describe("ACP MCP setup preserves lifecycle boundaries and rolls back on failure", () => {
	it("never runs extension session_start or writes ghost transcripts when MCP setup fails", async () => {
		const failingServer = await startLoopbackMcpServer({ serverName: "broken", failHttpStatus: 500 });
		cleanupServers.push(failingServer);
		const healthyServer = await startLoopbackMcpServer({ serverName: "fleet" });
		cleanupServers.push(healthyServer);

		const harness = await createRealSessionHarness({
			withExtension: true,
			runtimeMCPConfig: {
				path: "/pilot/mcp.json",
				configs: { fleet: { type: "http", url: healthyServer.url } },
			},
		});

		// 1. Duplicate client MCP names reject before persisting or running session_start.
		await expect(
			harness.agent.newSession({
				cwd: harness.cwd,
				mcpServers: [
					{ type: "http", name: "dup", url: healthyServer.url, headers: [] },
					{ type: "http", name: "dup", url: healthyServer.url, headers: [] },
				],
			}),
		).rejects.toThrow("Duplicate ACP MCP server name: dup");

		// 2. Run-only collision rejects before persisting or running session_start.
		await expect(
			harness.agent.newSession({
				cwd: harness.cwd,
				mcpServers: [{ type: "http", name: "fleet", url: healthyServer.url, headers: [] }],
			}),
		).rejects.toThrow("conflicts");

		// 3. Runtime MCP connect failure rejects before persisting or running session_start.
		await expect(
			harness.agent.newSession({
				cwd: harness.cwd,
				mcpServers: [{ type: "http", name: "broken", url: failingServer.url, headers: [] }],
			}),
		).rejects.toThrow();

		expect(harness.extensionStartCount()).toBe(0);
		expect(harness.extensionMessages()).toEqual([]);
		const listedBeforeSuccess = await harness.agent.listSessions({ cwd: harness.cwd });
		expect(listedBeforeSuccess.sessions).toEqual([]);

		// 4. Valid newSession persists immediately, lists cleanly, and runs session_start once.
		const created = await harness.agent.newSession({ cwd: harness.cwd, mcpServers: [] });
		expect(harness.extensionStartCount()).toBe(1);
		const listedAfterSuccess = await harness.agent.listSessions({ cwd: harness.cwd });
		expect(listedAfterSuccess.sessions.map(session => session.sessionId)).toEqual([created.sessionId]);

		// 5. A later rejected newSession neither deletes the accepted session nor emits session_start.
		await expect(
			harness.agent.newSession({
				cwd: harness.cwd,
				mcpServers: [{ type: "http", name: "fleet", url: healthyServer.url, headers: [] }],
			}),
		).rejects.toThrow("conflicts");
		expect(harness.extensionStartCount()).toBe(1);
		const listedAfterLaterFailure = await harness.agent.listSessions({ cwd: harness.cwd });
		expect(listedAfterLaterFailure.sessions.map(session => session.sessionId)).toEqual([created.sessionId]);

		// 6. Stored loadSession and forkSession with invalid MCP also do not emit session_start.
		await harness.agent.closeSession({ sessionId: created.sessionId });
		await expect(
			harness.agent.loadSession({
				sessionId: created.sessionId,
				cwd: harness.cwd,
				mcpServers: [{ type: "http", name: "broken", url: failingServer.url, headers: [] }],
			}),
		).rejects.toThrow();
		await expect(
			harness.agent.unstable_forkSession({
				sessionId: created.sessionId,
				cwd: harness.cwd,
				mcpServers: [{ type: "http", name: "fleet", url: healthyServer.url, headers: [] }],
			}),
		).rejects.toThrow("conflicts");
		expect(harness.extensionStartCount()).toBe(1);
	});

	it("preserves the previous live MCP manager and active tools when refreshMCPTools fails", async () => {
		const alpha = await startLoopbackMcpServer({ serverName: "alpha", toolName: "ping" });
		const beta = await startLoopbackMcpServer({ serverName: "beta", toolName: "ping" });
		cleanupServers.push(alpha, beta);

		const harness = await createRealSessionHarness();
		const created = await harness.agent.newSession({
			cwd: harness.cwd,
			mcpServers: [{ type: "http", name: "alpha", url: alpha.url, headers: [] }],
		});
		const session = harness.sessions.find(candidate => candidate.sessionId === created.sessionId);
		if (!session) throw new Error("Expected created AgentSession");

		expect(session.agent.state.tools.map(tool => tool.name)).toEqual(["mcp__alpha_ping"]);
		const alphaBefore = await session.agent.state.tools[0]!.execute(
			"call-alpha-1",
			{},
			undefined,
			undefined as never,
		);
		expect(alphaBefore.content[0]).toEqual({ type: "text", text: "pong-from-alpha" });
		expect(alpha.deleteCount()).toBe(0);

		// Inject a real rebuildSystemPrompt failure inside ToolActivation.refreshMCPTools.
		harness.setRebuildFailure(new Error("simulated prompt rebuild failure"));

		// Replacement with beta rejects: alpha stays connected & callable, beta is disconnected & absent.
		await expect(
			harness.agent.loadSession({
				sessionId: created.sessionId,
				cwd: harness.cwd,
				mcpServers: [{ type: "http", name: "beta", url: beta.url, headers: [] }],
			}),
		).rejects.toThrow("simulated prompt rebuild failure");

		expect(alpha.deleteCount()).toBe(0);
		expect(beta.deleteCount()).toBeGreaterThanOrEqual(1);
		expect(session.agent.state.tools.map(tool => tool.name)).toEqual(["mcp__alpha_ping"]);
		expect(session.getAllToolNames()).toEqual(["mcp__alpha_ping"]);
		const alphaAfterBetaFail = await session.agent.state.tools[0]!.execute(
			"call-alpha-2",
			{},
			undefined,
			undefined as never,
		);
		expect(alphaAfterBetaFail.content[0]).toEqual({ type: "text", text: "pong-from-alpha" });

		// Replacement with an empty client list also rolls back when refreshMCPTools throws.
		await expect(
			harness.agent.loadSession({
				sessionId: created.sessionId,
				cwd: harness.cwd,
				mcpServers: [],
			}),
		).rejects.toThrow("simulated prompt rebuild failure");
		expect(alpha.deleteCount()).toBe(0);
		expect(session.agent.state.tools.map(tool => tool.name)).toEqual(["mcp__alpha_ping"]);

		// Once rebuildSystemPrompt recovers, replacement succeeds, adopts beta, and disconnects alpha once.
		harness.setRebuildFailure(undefined);
		await harness.agent.loadSession({
			sessionId: created.sessionId,
			cwd: harness.cwd,
			mcpServers: [{ type: "http", name: "beta", url: beta.url, headers: [] }],
		});
		expect(alpha.deleteCount()).toBe(1);
		expect(session.agent.state.tools.map(tool => tool.name)).toEqual(["mcp__beta_ping"]);
		const betaAfterSuccess = await session.agent.state.tools[0]!.execute(
			"call-beta-1",
			{},
			undefined,
			undefined as never,
		);
		expect(betaAfterSuccess.content[0]).toEqual({ type: "text", text: "pong-from-beta" });
	});

	it("keeps a backgrounded turn hidden and cancellable when load or resume fails MCP validation or connect", async () => {
		const fleet = await startLoopbackMcpServer({ serverName: "fleet" });
		const broken = await startLoopbackMcpServer({ serverName: "broken", failHttpStatus: 500 });
		cleanupServers.push(fleet, broken);

		const root = await fs.mkdtemp(path.join(os.tmpdir(), "veyyon-acp-bg-mcp-775-"));
		cleanupDirs.push(root);
		const agentDir = path.join(root, "agent");
		const cwd = path.join(root, "cwd");
		await fs.mkdir(agentDir, { recursive: true });
		await fs.mkdir(cwd, { recursive: true });
		setAgentDir(agentDir);
		await Settings.init({ agentDir, inMemory: true });

		const updates: SessionNotification[] = [];
		const abortController = new AbortController();
		cleanupAborts.push(abortController);
		const turnEntered = Promise.withResolvers<void>();
		const turnRelease = Promise.withResolvers<void>();
		const listeners = new Set<(event: AgentSessionEvent) => void>();
		const sessionManager = SessionManager.create(cwd);
		let streaming = false;
		let turnEnded = Promise.withResolvers<void>();
		let abortedReason: string | undefined;

		const fakeSession = {
			sessionManager,
			sessionId: sessionManager.getSessionId(),
			agent: { sessionId: sessionManager.getSessionId(), waitForIdle: async () => {}, appendMessage: () => {} },
			model: TEST_MODEL,
			thinkingLevel: undefined,
			customCommands: [],
			extensionRunner: undefined,
			settings: Settings.isolated(),
			get isStreaming(): boolean {
				return streaming;
			},
			get sessionName(): string {
				return `Session ${sessionManager.getSessionId()}`;
			},
			modelRegistry: { getApiKey: async () => "test-key" },
			getAvailableModels: () => [TEST_MODEL],
			getAvailableThinkingLevels: () => ["high"],
			getTodoPhases: () => [],
			setSlashCommands: () => {},
			refreshExternalTurn: async () => [],
			refreshMCPTools: async () => {},
			getContextUsage: () => undefined,
			getActiveToolNames: () => [],
			getAllToolNames: () => [],
			setActiveToolsByName: () => {},
			setClientBridge: () => {},
			getPlanModeState: () => undefined,
			drainAsyncJobDeliveriesForAcp: async () => false,
			subscribe(listener: (event: AgentSessionEvent) => void): () => void {
				listeners.add(listener);
				return () => {
					listeners.delete(listener);
				};
			},
			async prompt(): Promise<boolean> {
				streaming = true;
				turnEnded = Promise.withResolvers<void>();
				turnEntered.resolve();
				await turnRelease.promise;
				const msg = makeAssistantMessage("finished-after-reclaim");
				for (const listener of listeners) {
					listener({
						type: "message_update",
						message: msg,
						assistantMessageEvent: { type: "text_delta", delta: "finished-after-reclaim" },
					} as AgentSessionEvent);
				}
				sessionManager.appendMessage(msg);
				for (const listener of listeners) {
					listener({ type: "agent_end", messages: [msg] } as AgentSessionEvent);
				}
				streaming = false;
				turnEnded.resolve();
				return true;
			},
			async waitForQuiescence(signal?: AbortSignal): Promise<void> {
				if (!streaming || signal?.aborted) return;
				const aborted = Promise.withResolvers<void>();
				signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
				await Promise.race([turnEnded.promise, aborted.promise]);
			},
			async abort(opts?: { reason?: string }): Promise<void> {
				abortedReason = opts?.reason;
				streaming = false;
				turnEnded.resolve();
			},
			async dispose(): Promise<void> {
				await sessionManager.close();
			},
		};

		const connection = {
			sessionUpdate: async (notification: SessionNotification) => {
				updates.push(notification);
			},
			signal: abortController.signal,
			closed: Promise.withResolvers<void>().promise,
		} as unknown as AgentSideConnection;

		const agent = new AcpAgent(connection, async () => fakeSession as unknown as AgentSession, undefined, {
			path: "/pilot/mcp.json",
			configs: { fleet: { type: "http", url: fleet.url } },
		});
		await agent.initialize({
			protocolVersion: 1,
			clientCapabilities: {},
		} as Parameters<typeof agent.initialize>[0]);

		const created = await agent.newSession({ cwd, mcpServers: [] });
		const promptPromise = agent.prompt({
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "background work" }],
		} as PromptRequest);
		await turnEntered.promise;

		const handoff = await agent.extMethod("_veyyon/sessions/background", { sessionId: created.sessionId });
		expect(handoff.background).not.toBeNull();
		const updatesBeforeFailedLoads = updates.length;

		// Colliding client MCP list on both loadSession and resumeSession must reject without reclaiming.
		await expect(
			agent.loadSession({
				sessionId: created.sessionId,
				cwd,
				mcpServers: [{ type: "http", name: "fleet", url: fleet.url, headers: [] }],
			}),
		).rejects.toThrow("conflicts");
		await expect(
			agent.resumeSession({
				sessionId: created.sessionId,
				cwd,
				mcpServers: [{ type: "http", name: "fleet", url: fleet.url, headers: [] }],
			}),
		).rejects.toThrow("conflicts");
		// Failing server connect must also reject without reclaiming.
		await expect(
			agent.loadSession({
				sessionId: created.sessionId,
				cwd,
				mcpServers: [{ type: "http", name: "broken", url: broken.url, headers: [] }],
			}),
		).rejects.toThrow();

		// Turn is still in background; emitted updates remain suppressed and background list still tracks it.
		const bgList = (await agent.extMethod("_veyyon/sessions/background/list", {})) as {
			sessions: Array<{ sessionId: string }>;
		};
		expect(bgList.sessions.map(item => item.sessionId)).toEqual([created.sessionId]);

		const hiddenMessage = makeAssistantMessage("must-stay-hidden");
		for (const listener of listeners) {
			listener({
				type: "message_update",
				message: hiddenMessage,
				assistantMessageEvent: { type: "text_delta", delta: "must-stay-hidden" },
			} as AgentSessionEvent);
		}
		await delay(0);
		expect(updates.slice(updatesBeforeFailedLoads)).toEqual([]);

		// Background cancel still reaches the hidden session when not reclaimed; or valid resume reclaims once.
		await agent.resumeSession({ sessionId: created.sessionId, cwd, mcpServers: [] });
		const bgListAfterReclaim = (await agent.extMethod("_veyyon/sessions/background/list", {})) as {
			sessions: Array<{ sessionId: string }>;
		};
		expect(bgListAfterReclaim.sessions).toEqual([]);
		expect(abortedReason).toBeUndefined();

		turnRelease.resolve();
		const promptResult = await promptPromise;
		expect(promptResult.stopReason).toBe("end_turn");
		const postReclaimChunks = updates
			.slice(updatesBeforeFailedLoads)
			.filter(
				item =>
					item.sessionId === created.sessionId &&
					item.update.sessionUpdate === "agent_message_chunk" &&
					item.update.content.type === "text",
			)
			.map(item =>
				item.update.sessionUpdate === "agent_message_chunk" && item.update.content.type === "text"
					? item.update.content.text
					: "",
			);
		expect(postReclaimChunks).toEqual(["finished-after-reclaim"]);

		// Second held turn: after a failed load, background cancel still finds and cancels the session.
		const cancelTurnEntered = Promise.withResolvers<void>();
		const cancelTurnRelease = Promise.withResolvers<void>();
		fakeSession.prompt = async (): Promise<boolean> => {
			streaming = true;
			turnEnded = Promise.withResolvers<void>();
			cancelTurnEntered.resolve();
			await cancelTurnRelease.promise;
			streaming = false;
			turnEnded.resolve();
			return true;
		};
		const cancelPromptPromise = agent.prompt({
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "background work to cancel" }],
		} as PromptRequest);
		await cancelTurnEntered.promise;
		await agent.extMethod("_veyyon/sessions/background", { sessionId: created.sessionId });
		await expect(
			agent.loadSession({
				sessionId: created.sessionId,
				cwd,
				mcpServers: [{ type: "http", name: "fleet", url: fleet.url, headers: [] }],
			}),
		).rejects.toThrow("conflicts");
		await expect(
			agent.extMethod("_veyyon/sessions/background/cancel", { sessionId: created.sessionId }),
		).resolves.toEqual({ sessionId: created.sessionId });
		cancelTurnRelease.resolve();
		const cancelledOutcome = await cancelPromptPromise;
		expect(cancelledOutcome.stopReason).toBe("cancelled");
		expect(abortedReason).toBeDefined();
	});

	it("attaches the session AuthStorage to ACP MCPManager so stored OAuth credentials authorize HTTP servers", async () => {
		const oauthServer = await startLoopbackMcpServer({ serverName: "oauthsrv", toolName: "whoami" });
		cleanupServers.push(oauthServer);

		const harness = await createRealSessionHarness({
			runtimeMCPConfig: {
				path: "/pilot/mcp.json",
				configs: { oauthsrv: { type: "http", url: oauthServer.url } },
			},
		});
		const credentialId = mcpOAuthCredentialId(oauthServer.url);
		harness.authStorage.set(credentialId, {
			type: "oauth",
			access: "test-acp-oauth-token-775",
			refresh: "",
			expires: Date.now() + 3_600_000,
		});

		const created = await harness.agent.newSession({ cwd: harness.cwd, mcpServers: [] });
		const session = harness.sessions.find(candidate => candidate.sessionId === created.sessionId);
		if (!session) throw new Error("Expected created AgentSession");

		expect(session.agent.state.tools.map(tool => tool.name)).toEqual(["mcp__oauthsrv_whoami"]);
		expect(oauthServer.receivedAuthHeaders.length).toBeGreaterThanOrEqual(2);
		for (const header of oauthServer.receivedAuthHeaders) {
			expect(header).toBe("Bearer test-acp-oauth-token-775");
		}
	});

	it("bounds ACP MCP connector startup waits by server timeout and connection abort", async () => {
		const stalledForTimeout = await startLoopbackMcpServer({ serverName: "stalled-timeout", holdRequests: true });
		const stalledForAbort = await startLoopbackMcpServer({ serverName: "stalled-abort", holdRequests: true });
		cleanupServers.push(stalledForTimeout, stalledForAbort);

		// 1. Per-server timeout bounds startup wait instead of hanging indefinitely.
		const timeoutHarness = await createRealSessionHarness({
			runtimeMCPConfig: {
				path: "/pilot/mcp.json",
				configs: { stalled: { type: "http", url: stalledForTimeout.url, timeout: 400 } },
			},
		});
		const startedAt = Date.now();
		await expect(timeoutHarness.agent.newSession({ cwd: timeoutHarness.cwd, mcpServers: [] })).rejects.toThrow(
			/timed out|exceeded/i,
		);
		expect(Date.now() - startedAt).toBeLessThan(5_000);

		// 2. Aborting the ACP connection while waiting for a slow connector cancels promptly.
		const abortHarness = await createRealSessionHarness({
			runtimeMCPConfig: {
				path: "/pilot/mcp.json",
				configs: { stalled: { type: "http", url: stalledForAbort.url, timeout: 30_000 } },
			},
		});
		const abortStart = Date.now();
		const pendingSession = abortHarness.agent.newSession({ cwd: abortHarness.cwd, mcpServers: [] });
		await stalledForAbort.firstRequestSeen;
		// Wait past MCPManager's 250ms initial startup grace so AcpAgent is awaiting status.promise.
		await delay(350);
		abortHarness.abortController.abort();
		await expect(pendingSession).rejects.toThrow(/ACP connection closed/i);
		expect(Date.now() - abortStart).toBeLessThan(5_000);
	}, 15_000);
});
