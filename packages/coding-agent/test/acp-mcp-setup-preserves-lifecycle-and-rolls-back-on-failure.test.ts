import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentSideConnection, PromptRequest, SessionNotification } from "@agentclientprotocol/sdk";
import { Agent, type AgentTool, type StreamFn } from "@veyyon/agent-core";
import type { Model } from "@veyyon/ai";
import { AuthStorage } from "@veyyon/ai/auth-storage";
import { AssistantMessageEventStream } from "@veyyon/ai/utils/event-stream";
import { buildModel } from "@veyyon/catalog/build";
import { Effort } from "@veyyon/catalog/effort";
import { emptyUsage } from "@veyyon/catalog/models";
import { ModelRegistry } from "@veyyon/coding-agent/config/model-registry";
import { Settings } from "@veyyon/coding-agent/config/settings";
import { MCPManager } from "@veyyon/coding-agent/mcp/manager";
import { mcpOAuthCredentialId } from "@veyyon/coding-agent/mcp/oauth-flow";
import type { RuntimeMCPConfig } from "@veyyon/coding-agent/mcp/runtime-config";
import { AcpAgent } from "@veyyon/coding-agent/modes/acp/acp-agent";
import { AgentSession } from "@veyyon/coding-agent/session/agent-session";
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
// 6. `#loadManagedSession` awaited `backgroundEntry.released` before checking
//    `#sessions` when another overlapping load/resume had already reclaimed the
//    session during an active turn, stalling until the turn finished because
//    `AgentSession.waitForQuiescence()` cannot observe abort inside `waitForIdle()`.
// 7. `#forkManagedSession` left an orphaned forked transcript on disk when
//    `#registerPreparedSession` rejected during MCP setup, because `dropSession`
//    only ran before registration.
// 8. `#configureMcpServers` did not serialize `refreshMCPTools` + commit across
//    overlapping background reclaims, allowing a losing load to overwrite the
//    winner's active tools with a manager it immediately disconnected.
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
	failAfterInitializeCount?: number;
	holdRequests?: boolean;
	requestGate?: Promise<void>;
}): Promise<LoopbackMcpServer> {
	const receivedAuthHeaders: Array<string | undefined> = [];
	let toolCalls = 0;
	let deletes = 0;
	let initializeCount = 0;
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
		if (options.requestGate) {
			await options.requestGate;
		}
		const message = JSON.parse(body) as { id?: string | number; method: string };
		if (message.method === "notifications/initialized") {
			response.writeHead(202, { "mcp-session-id": sessionId }).end();
			return;
		}
		if (message.method === "initialize") {
			initializeCount++;
			if (options.failAfterInitializeCount !== undefined && initializeCount > options.failAfterInitializeCount) {
				response.writeHead(503, { "Content-Type": "text/plain" }).end("subsequent connect rejected");
				return;
			}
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
	streamFn?: StreamFn;
	mcpStartupTimeoutMs?: number;
	onRebuildSystemPrompt?: (toolNames: string[]) => Promise<void>;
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
			streamFn: options?.streamFn ?? (() => new AssistantMessageEventStream()),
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
			settings: Settings.isolated(
				options?.mcpStartupTimeoutMs !== undefined ? { "mcp.startupTimeoutMs": options.mcpStartupTimeoutMs } : {},
			),
			modelRegistry,
			toolRegistry: new Map<string, AgentTool>(),
			extensionRunner: extensionRunner as unknown as AgentSession["extensionRunner"],
			rebuildSystemPrompt: async (toolNames: string[]) => {
				if (options?.onRebuildSystemPrompt) {
					await options.onRebuildSystemPrompt(toolNames);
				}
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

interface ControlledTurn {
	readonly entered: Promise<void>;
	readonly isAborted: () => boolean;
	emitText(delta: string): void;
	finish(finalDelta?: string): void;
	abort(): void;
}

function createControlledStreamController(): {
	readonly streamFn: StreamFn;
	readonly turns: ControlledTurn[];
	readonly abortAll: () => void;
} {
	const turns: ControlledTurn[] = [];
	const streamFn: StreamFn = (_model, _context, options) => {
		const stream = new AssistantMessageEventStream();
		const entered = Promise.withResolvers<void>();
		const signal = options?.signal;
		let closed = false;
		let aborted = false;
		let textStarted = false;
		let text = "";

		const abort = (): void => {
			if (closed) return;
			closed = true;
			aborted = true;
			signal?.removeEventListener("abort", abort);
			stream.push({
				type: "error",
				reason: "aborted",
				error: { ...makeAssistantMessage(text), stopReason: "aborted" },
			});
		};

		const emitText = (delta: string): void => {
			if (closed) return;
			if (!textStarted) {
				textStarted = true;
				stream.push({ type: "text_start", contentIndex: 0, partial: makeAssistantMessage("") });
			}
			text += delta;
			stream.push({ type: "text_delta", contentIndex: 0, delta, partial: makeAssistantMessage(text) });
		};

		const finish = (finalDelta?: string): void => {
			if (closed) return;
			if (finalDelta !== undefined) {
				emitText(finalDelta);
			}
			closed = true;
			signal?.removeEventListener("abort", abort);
			if (textStarted) {
				stream.push({ type: "text_end", contentIndex: 0, content: text, partial: makeAssistantMessage(text) });
			}
			stream.push({ type: "done", reason: "stop", message: makeAssistantMessage(text) });
		};

		turns.push({
			entered: entered.promise,
			isAborted: () => aborted,
			emitText,
			finish,
			abort,
		});

		signal?.addEventListener("abort", abort, { once: true });
		queueMicrotask(() => {
			if (signal?.aborted) {
				abort();
				return;
			}
			stream.push({ type: "start", partial: makeAssistantMessage("") });
			entered.resolve();
		});
		return stream;
	};

	return {
		streamFn,
		turns,
		abortAll: () => {
			for (const turn of turns) {
				turn.abort();
			}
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

async function collectJsonlFiles(dir: string): Promise<string[]> {
	const found: string[] = [];
	const entries = await fs.readdir(dir, { withFileTypes: true });
	for (const entry of entries) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			found.push(...(await collectJsonlFiles(full)));
		} else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
			found.push(full);
		}
	}
	return found.sort();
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

		const streams = createControlledStreamController();
		const harness = await createRealSessionHarness({
			streamFn: streams.streamFn,
			runtimeMCPConfig: {
				path: "/pilot/mcp.json",
				configs: { fleet: { type: "http", url: fleet.url } },
			},
		});

		try {
			const created = await harness.agent.newSession({ cwd: harness.cwd, mcpServers: [] });
			const session = harness.sessions.find(candidate => candidate.sessionId === created.sessionId);
			if (!session) throw new Error("Expected created AgentSession");
			expect(session.agent.state.tools.map(tool => tool.name)).toEqual(["mcp__fleet_ping"]);

			const promptPromise = harness.agent.prompt({
				sessionId: created.sessionId,
				prompt: [{ type: "text", text: "background work" }],
			} as PromptRequest);
			while (streams.turns.length < 1) {
				await delay(0);
			}
			const firstTurn = streams.turns[0]!;
			await firstTurn.entered;

			const handoff = await harness.agent.extMethod("_veyyon/sessions/background", { sessionId: created.sessionId });
			expect(handoff.background).not.toBeNull();
			const updatesBeforeFailedLoads = harness.updates.length;

			// Colliding client MCP list on both loadSession and resumeSession must reject without reclaiming.
			await expect(
				harness.agent.loadSession({
					sessionId: created.sessionId,
					cwd: harness.cwd,
					mcpServers: [{ type: "http", name: "fleet", url: fleet.url, headers: [] }],
				}),
			).rejects.toThrow("conflicts");
			await expect(
				harness.agent.resumeSession({
					sessionId: created.sessionId,
					cwd: harness.cwd,
					mcpServers: [{ type: "http", name: "fleet", url: fleet.url, headers: [] }],
				}),
			).rejects.toThrow("conflicts");
			// Failing server connect must also reject without reclaiming.
			await expect(
				harness.agent.loadSession({
					sessionId: created.sessionId,
					cwd: harness.cwd,
					mcpServers: [{ type: "http", name: "broken", url: broken.url, headers: [] }],
				}),
			).rejects.toThrow();

			// Turn is still in background; emitted updates remain suppressed and background list still tracks it.
			const bgList = (await harness.agent.extMethod("_veyyon/sessions/background/list", {})) as {
				sessions: Array<{ sessionId: string }>;
			};
			expect(bgList.sessions.map(item => item.sessionId)).toEqual([created.sessionId]);

			firstTurn.emitText("must-stay-hidden");
			await delay(0);
			expect(
				harness.updates
					.slice(updatesBeforeFailedLoads)
					.filter(item => item.update.sessionUpdate === "agent_message_chunk"),
			).toEqual([]);

			// Valid resume reclaims the live real AgentSession without aborting the turn.
			await harness.agent.resumeSession({ sessionId: created.sessionId, cwd: harness.cwd, mcpServers: [] });
			const bgListAfterReclaim = (await harness.agent.extMethod("_veyyon/sessions/background/list", {})) as {
				sessions: Array<{ sessionId: string }>;
			};
			expect(bgListAfterReclaim.sessions).toEqual([]);
			expect(firstTurn.isAborted()).toBe(false);

			firstTurn.finish("finished-after-reclaim");
			const promptResult = await promptPromise;
			expect(promptResult.stopReason).toBe("end_turn");
			const postReclaimChunks = harness.updates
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

			// Second held turn: after a failed load, background cancel still finds and cancels the real session.
			const cancelPromptPromise = harness.agent.prompt({
				sessionId: created.sessionId,
				prompt: [{ type: "text", text: "background work to cancel" }],
			} as PromptRequest);
			while (streams.turns.length < 2) {
				await delay(0);
			}
			const secondTurn = streams.turns[1]!;
			await secondTurn.entered;
			await harness.agent.extMethod("_veyyon/sessions/background", { sessionId: created.sessionId });
			await expect(
				harness.agent.loadSession({
					sessionId: created.sessionId,
					cwd: harness.cwd,
					mcpServers: [{ type: "http", name: "fleet", url: fleet.url, headers: [] }],
				}),
			).rejects.toThrow("conflicts");
			await expect(
				harness.agent.extMethod("_veyyon/sessions/background/cancel", { sessionId: created.sessionId }),
			).resolves.toEqual({ sessionId: created.sessionId });
			const cancelledOutcome = await cancelPromptPromise;
			expect(cancelledOutcome.stopReason).toBe("cancelled");
			expect(secondTurn.isAborted()).toBe(true);
		} finally {
			streams.abortAll();
		}
	});

	it("does not stall an overlapping resume when another request already reclaimed a backgrounded session", async () => {
		const slowGate = Promise.withResolvers<void>();
		const slow = await startLoopbackMcpServer({ serverName: "slow", requestGate: slowGate.promise });
		const fast = await startLoopbackMcpServer({ serverName: "fast" });
		cleanupServers.push(slow, fast);

		const streams = createControlledStreamController();
		const harness = await createRealSessionHarness({ streamFn: streams.streamFn });

		try {
			const created = await harness.agent.newSession({ cwd: harness.cwd, mcpServers: [] });
			const session = harness.sessions.find(candidate => candidate.sessionId === created.sessionId);
			if (!session) throw new Error("Expected created AgentSession");

			const promptPromise = harness.agent.prompt({
				sessionId: created.sessionId,
				prompt: [{ type: "text", text: "long running turn" }],
			} as PromptRequest);
			while (streams.turns.length < 1) {
				await delay(0);
			}
			const turn = streams.turns[0]!;
			await turn.entered;

			const handoff = await harness.agent.extMethod("_veyyon/sessions/background", { sessionId: created.sessionId });
			expect(handoff.background).not.toBeNull();

			// Start slow resume first so it enters MCP setup against the backgrounded record.
			const slowResume = harness.agent.resumeSession({
				sessionId: created.sessionId,
				cwd: harness.cwd,
				mcpServers: [{ type: "http", name: "slow", url: slow.url, headers: [] }],
			});
			await slow.firstRequestSeen;

			// Fast resume reclaims the live AgentSession while the turn is still streaming.
			// Real AgentSession.waitForQuiescence() cannot observe the reclaim abort while inside waitForIdle().
			await harness.agent.resumeSession({
				sessionId: created.sessionId,
				cwd: harness.cwd,
				mcpServers: [{ type: "http", name: "fast", url: fast.url, headers: [] }],
			});
			expect(BackgroundSessions.global().list()).toEqual([]);
			expect(session.agent.state.tools.map(tool => tool.name)).toEqual(["mcp__fast_ping"]);

			// Unblock the slow resume: it must find the already-reclaimed session in `#sessions`
			// and finish immediately WITHOUT waiting for the active turn to end.
			slowGate.resolve();
			const slowFinishedInTime = Promise.withResolvers<"finished" | "timeout">();
			const timer = setTimeout(() => slowFinishedInTime.resolve("timeout"), 2_500);
			try {
				const race = await Promise.race([slowResume.then(() => "finished" as const), slowFinishedInTime.promise]);
				expect(race).toBe("finished");
			} finally {
				clearTimeout(timer);
			}
			expect(turn.isAborted()).toBe(false);
			expect(session.agent.state.tools.map(tool => tool.name)).toEqual(["mcp__slow_ping"]);

			// Only now finish the active turn and confirm it ends cleanly.
			turn.finish("turn-completed-after-overlapping-resume");
			const promptResult = await promptPromise;
			expect(promptResult.stopReason).toBe("end_turn");
		} finally {
			slowGate.resolve();
			streams.abortAll();
		}
	}, 15_000);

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

	it("honors mcp.startupTimeoutMs for slow servers while preserving timeout and abort bounds", async () => {
		// 1. Default connectServers grace window (250ms) returns before a gated server answers.
		const defaultGate = Promise.withResolvers<void>();
		const defaultDelayed = await startLoopbackMcpServer({
			serverName: "default-delayed",
			requestGate: defaultGate.promise,
		});
		cleanupServers.push(defaultDelayed);
		const defaultManager = new MCPManager(os.tmpdir());
		try {
			const defaultResult = await defaultManager.connectServers(
				{ delayed: { type: "http", url: defaultDelayed.url } },
				{},
			);
			expect(defaultResult.connectedServers).toEqual([]);
			expect(defaultResult.tools).toEqual([]);
		} finally {
			defaultGate.resolve();
			await defaultManager.disconnectAll();
		}

		// 2. Explicit startupTimeoutMs waits past 250ms so connectServers binds tools synchronously.
		const slowGate = Promise.withResolvers<void>();
		const explicitDelayed = await startLoopbackMcpServer({
			serverName: "explicit-delayed",
			requestGate: slowGate.promise,
		});
		cleanupServers.push(explicitDelayed);
		const explicitManager = new MCPManager(os.tmpdir());
		const releaseSlow = setTimeout(() => slowGate.resolve(), 400);
		try {
			const explicitResult = await explicitManager.connectServers(
				{ delayed: { type: "http", url: explicitDelayed.url } },
				{},
				undefined,
				5_000,
			);
			expect(explicitResult.connectedServers).toEqual(["delayed"]);
			expect(explicitResult.tools.map(tool => tool.name)).toEqual(["mcp__delayed_ping"]);
		} finally {
			clearTimeout(releaseSlow);
			slowGate.resolve();
			await explicitManager.disconnectAll();
		}

		// 3. ACP session/new honors mcp.startupTimeoutMs for client-declared servers slower than 250ms.
		const acpGate = Promise.withResolvers<void>();
		const acpDelayed = await startLoopbackMcpServer({ serverName: "acp-delayed", requestGate: acpGate.promise });
		cleanupServers.push(acpDelayed);
		const acpHarness = await createRealSessionHarness({ mcpStartupTimeoutMs: 5_000 });
		const releaseAcp = setTimeout(() => acpGate.resolve(), 400);
		try {
			const created = await acpHarness.agent.newSession({
				cwd: acpHarness.cwd,
				mcpServers: [{ type: "http", name: "delayed", url: acpDelayed.url, headers: [] }],
			});
			const session = acpHarness.sessions.find(candidate => candidate.sessionId === created.sessionId);
			if (!session) throw new Error("Expected created AgentSession");
			expect(session.agent.state.tools.map(tool => tool.name)).toEqual(["mcp__delayed_ping"]);
			const call = await session.agent.state.tools[0]!.execute("call-delayed-1", {}, undefined, undefined as never);
			expect(call.content[0]).toEqual({ type: "text", text: "pong-from-acp-delayed" });
		} finally {
			clearTimeout(releaseAcp);
			acpGate.resolve();
		}

		// 4. Even with a long mcp.startupTimeoutMs, per-server timeout and ACP abort bound startup promptly.
		const stalledForTimeout = await startLoopbackMcpServer({
			serverName: "stalled-wide-timeout",
			holdRequests: true,
		});
		const stalledForAbort = await startLoopbackMcpServer({ serverName: "stalled-wide-abort", holdRequests: true });
		cleanupServers.push(stalledForTimeout, stalledForAbort);

		const timeoutHarness = await createRealSessionHarness({
			mcpStartupTimeoutMs: 10_000,
			runtimeMCPConfig: {
				path: "/pilot/mcp.json",
				configs: { stalled: { type: "http", url: stalledForTimeout.url, timeout: 400 } },
			},
		});
		const timeoutStartedAt = Date.now();
		await expect(timeoutHarness.agent.newSession({ cwd: timeoutHarness.cwd, mcpServers: [] })).rejects.toThrow(
			/timed out|exceeded/i,
		);
		expect(Date.now() - timeoutStartedAt).toBeLessThan(5_000);

		const abortHarness = await createRealSessionHarness({
			mcpStartupTimeoutMs: 10_000,
			runtimeMCPConfig: {
				path: "/pilot/mcp.json",
				configs: { stalled: { type: "http", url: stalledForAbort.url, timeout: 30_000 } },
			},
		});
		const abortStart = Date.now();
		const pendingSession = abortHarness.agent.newSession({ cwd: abortHarness.cwd, mcpServers: [] });
		await stalledForAbort.firstRequestSeen;
		await delay(350);
		abortHarness.abortController.abort();
		await expect(pendingSession).rejects.toThrow(/ACP connection closed/i);
		expect(Date.now() - abortStart).toBeLessThan(5_000);
	}, 15_000);

	it("drops the unacknowledged forked transcript and suppresses session_start when session/fork fails MCP setup", async () => {
		const failingMcp = await startLoopbackMcpServer({
			serverName: "fork-fail",
			failHttpStatus: 500,
		});
		cleanupServers.push(failingMcp);

		const harness = await createRealSessionHarness({ withExtension: true });
		const source = await harness.agent.newSession({ cwd: harness.cwd, mcpServers: [] });
		const sourceSession = harness.sessions.find(candidate => candidate.sessionId === source.sessionId);
		if (!sourceSession) throw new Error("Expected source AgentSession");
		sourceSession.sessionManager.appendMessage({ role: "user", content: "keep me intact", timestamp: Date.now() });
		await sourceSession.sessionManager.flush();

		const sourceFile = sourceSession.sessionManager.getSessionFile();
		if (!sourceFile) throw new Error("Expected source session file");
		const sourceBytesBefore = await fs.readFile(sourceFile, "utf8");
		const filesBefore = await collectJsonlFiles(path.join(harness.root, "agent"));
		expect(filesBefore).toEqual([sourceFile]);
		expect(harness.extensionStartCount()).toBe(1);

		await expect(
			harness.agent.unstable_forkSession({
				sessionId: source.sessionId,
				cwd: harness.cwd,
				mcpServers: [{ type: "http", name: "broken", url: failingMcp.url, headers: [] }],
			}),
		).rejects.toThrow(/broken/i);

		expect(harness.extensionStartCount()).toBe(1);
		expect(await collectJsonlFiles(path.join(harness.root, "agent"))).toEqual([sourceFile]);
		expect(await fs.readFile(sourceFile, "utf8")).toBe(sourceBytesBefore);
		const listed = await harness.agent.listSessions({ cwd: harness.cwd });
		expect(listed.sessions.map(item => item.sessionId)).toEqual([source.sessionId]);
	}, 15_000);

	it("serializes MCP refresh and commit across overlapping background reclaims so a losing load never leaves disconnected tools", async () => {
		const alpha = await startLoopbackMcpServer({
			serverName: "alpha",
			toolName: "ping",
			toolResultText: "live-from-alpha",
			failAfterInitializeCount: 1,
		});
		const beta = await startLoopbackMcpServer({
			serverName: "beta",
			toolName: "ping",
			toolResultText: "live-from-beta",
			failAfterInitializeCount: 1,
		});
		cleanupServers.push(alpha, beta);

		const alphaRefreshEntered = Promise.withResolvers<void>();
		const alphaRefreshRelease = Promise.withResolvers<void>();
		const streams = createControlledStreamController();
		const harness = await createRealSessionHarness({
			streamFn: streams.streamFn,
			onRebuildSystemPrompt: async toolNames => {
				if (toolNames.includes("mcp__alpha_ping")) {
					alphaRefreshEntered.resolve();
					await alphaRefreshRelease.promise;
				}
			},
		});

		try {
			const created = await harness.agent.newSession({ cwd: harness.cwd, mcpServers: [] });
			const session = harness.sessions.find(candidate => candidate.sessionId === created.sessionId);
			if (!session) throw new Error("Expected created AgentSession");

			const promptPromise = harness.agent.prompt({
				sessionId: created.sessionId,
				prompt: [{ type: "text", text: "turn during concurrent reclaim" }],
			} as PromptRequest);
			while (streams.turns.length < 1) {
				await delay(0);
			}
			const turn = streams.turns[0]!;
			await turn.entered;

			const handoff = await harness.agent.extMethod("_veyyon/sessions/background", { sessionId: created.sessionId });
			expect(handoff.background).not.toBeNull();

			// Start alpha reclaim and pause inside its `refreshMCPTools` -> `rebuildSystemPrompt`.
			const alphaResume = harness.agent.resumeSession({
				sessionId: created.sessionId,
				cwd: harness.cwd,
				mcpServers: [{ type: "http", name: "alpha", url: alpha.url, headers: [] }],
			});
			await alphaRefreshEntered.promise;

			// Start beta reclaim concurrently; it connects once while alpha holds the commit lock.
			const betaResume = harness.agent.resumeSession({
				sessionId: created.sessionId,
				cwd: harness.cwd,
				mcpServers: [{ type: "http", name: "beta", url: beta.url, headers: [] }],
			});
			await beta.firstRequestSeen;
			await delay(50);

			// Release alpha's commit. With serialized commits, alpha commits cleanly, beta sees
			// `canCommit() === false` without touching active tools, disconnects its candidate
			// manager, and fails cleanly when retrying against the now-503 beta server.
			alphaRefreshRelease.resolve();
			await alphaResume;
			await expect(betaResume).rejects.toThrow(/beta/i);

			expect(BackgroundSessions.global().list()).toEqual([]);
			expect(session.agent.state.tools.map(tool => tool.name)).toEqual(["mcp__alpha_ping"]);
			const call = await session.agent.state.tools[0]!.execute("call-alpha-live", {}, undefined, undefined as never);
			expect(call.content[0]).toEqual({ type: "text", text: "live-from-alpha" });
			expect(beta.deleteCount()).toBeGreaterThanOrEqual(1);

			turn.finish("done");
			const result = await promptPromise;
			expect(result.stopReason).toBe("end_turn");
		} finally {
			alphaRefreshRelease.resolve();
			streams.abortAll();
		}
	}, 15_000);
});
