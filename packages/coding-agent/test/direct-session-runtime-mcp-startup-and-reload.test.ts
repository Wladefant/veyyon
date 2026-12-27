import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage } from "@veyyon/ai/auth-storage";
import { Settings } from "@veyyon/coding-agent/config/settings";
import { invalidate as invalidateCapabilityPath } from "@veyyon/coding-agent/discovery/capability";
import type { CustomTool, CustomToolContext } from "@veyyon/coding-agent/extensibility/custom-tools/types";
import { MCPManager } from "@veyyon/coding-agent/mcp/manager";
import { mcpOAuthCredentialId } from "@veyyon/coding-agent/mcp/oauth-flow";
import { loadRuntimeMCPConfig } from "@veyyon/coding-agent/mcp/runtime-config";
import { MCPCommandController } from "@veyyon/coding-agent/modes/terminal/controllers/mcp-command-controller";
import { openSessionMCP } from "@veyyon/coding-agent/session/factory-mcp";
import { initTheme } from "@veyyon/coding-agent/theme/theme";
import { EventBus } from "@veyyon/coding-agent/utils/event-bus";
import { AgentStorage } from "@veyyon/kernel/session/agent-storage";
import { removeSyncWithRetries, setAgentDir, setProjectDir } from "@veyyon/utils";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

// WHY: Direct sessions launched with `--mcp-config` called `startSessionMCP` ->
// `discoverAndLoadMCPTools`, which returned after `STARTUP_TOOL_WAIT_MS` (250ms)
// without waiting for slower run-only connectors. Any run-only connector slower
// than 250ms activated the session with missing tools, any failure or hang after
// 250ms silently turned into an empty tool list instead of failing fast and
// disconnecting, stdio servers that closed mid-`tools/list` and recovered via
// automatic reconnect never resolved startup (or masked repeated crashes behind
// a generic timeout), first-failure teardown left sibling wait timers and
// pending handshakes running, `/mcp unauth|reauth|add` could write run-only
// server secrets into profile `mcp.json` or tear down live MCP before collision
// checks, and `/mcp reload` dropped or resurrected disabled run-only servers.
//
// Class closed: real `loadRuntimeMCPConfig`, `openSessionMCP`, `MCPManager`,
// `MCPCommandController`, `AuthStorage`, isolated profile `agent/mcp.json`,
// loopback HTTP MCP servers, and real stdio MCP subprocesses exercise delayed
// connect, reconnect recovery, repeated-crash failure, sibling timer/handshake
// cancellation, profile non-mutation, controller refusal of run-only profile
// writes, pre-disconnect reload collision checks, stored OAuth credentials,
// non-blocking unrelated profile servers, and disable/reload/enable retention
// end-to-end.
//
// Gap left: external remote OAuth token-refresh endpoints are outside this
// local HTTP and stdio direct-factory suite.

interface LoopbackMcpServer {
	readonly url: string;
	readonly receivedAuthHeaders: Array<string | undefined>;
	readonly requestCount: () => number;
	readonly deleteCount: () => number;
	readonly firstRequestSeen: Promise<void>;
	close(): Promise<void>;
}

async function startLoopbackMcpServer(options: {
	serverName: string;
	toolName: string;
	toolResultText?: string;
	failHttpStatus?: number;
	holdRequests?: boolean;
	requestGate?: Promise<void>;
}): Promise<LoopbackMcpServer> {
	const receivedAuthHeaders: Array<string | undefined> = [];
	let requests = 0;
	let deletes = 0;
	const firstRequest = Promise.withResolvers<void>();
	const sessionId = `direct-mcp-${options.serverName}`;

	const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
		requests++;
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
		if (options.failHttpStatus) {
			response.writeHead(options.failHttpStatus, { "Content-Type": "text/plain" }).end("upstream rejected");
			return;
		}
		const message = JSON.parse(body) as { id?: number | string; method?: string };
		if (message.method === "notifications/initialized") {
			response.writeHead(202).end();
			return;
		}
		const headers = {
			"Content-Type": "application/json",
			"mcp-session-id": sessionId,
		};
		if (message.method === "initialize") {
			response.writeHead(200, headers).end(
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
			response.writeHead(200, headers).end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: message.id,
					result: {
						tools: [
							{
								name: options.toolName,
								description: `Tool from ${options.serverName}`,
								inputSchema: { type: "object", properties: {} },
							},
						],
					},
				}),
			);
			return;
		}
		if (message.method === "tools/call") {
			response.writeHead(200, headers).end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: message.id,
					result: {
						content: [{ type: "text", text: options.toolResultText ?? `ok-from-${options.serverName}` }],
					},
				}),
			);
			return;
		}
		response.writeHead(200, headers).end(
			JSON.stringify({
				jsonrpc: "2.0",
				id: message.id,
				result: {},
			}),
		);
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
		requestCount: () => requests,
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

interface DirectHarness {
	readonly root: string;
	readonly agentDir: string;
	readonly cwd: string;
	readonly profileMcpPath: string;
	readonly runtimeMcpPath: string;
	readonly settings: Settings;
	readonly authStorage: AuthStorage;
	readonly eventBus: EventBus;
}

const cleanupDirs: string[] = [];
const cleanupServers: LoopbackMcpServer[] = [];
const cleanupManagers: MCPManager[] = [];
const cleanupAuthStorages: AuthStorage[] = [];
let settingsState: SettingsTestState | undefined;
let previousManagerInstance: MCPManager | undefined;

beforeAll(() => {
	initTheme();
});

beforeEach(() => {
	settingsState = beginSettingsTest();
	AgentStorage.resetInstance();
	previousManagerInstance = MCPManager.instance();
	MCPManager.setInstance(undefined);
});

afterEach(async () => {
	for (const manager of cleanupManagers.splice(0)) {
		await manager.disconnectAll().catch(() => {});
	}
	MCPManager.setInstance(previousManagerInstance);
	previousManagerInstance = undefined;
	for (const server of cleanupServers.splice(0)) {
		await server.close();
	}
	for (const storage of cleanupAuthStorages.splice(0)) {
		storage.close();
	}
	AgentStorage.resetInstance();
	restoreSettingsTestState(settingsState);
	settingsState = undefined;
	for (const dir of cleanupDirs.splice(0)) {
		removeSyncWithRetries(dir);
	}
});

async function createDirectHarness(options: {
	profileServers?: Record<string, unknown>;
	runtimeServers: Record<string, unknown>;
}): Promise<DirectHarness> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "veyyon-direct-runtime-mcp-"));
	cleanupDirs.push(root);
	const homeDir = path.join(root, "home");
	const agentDir = path.join(root, "agent");
	const cwd = path.join(root, "cwd");
	await fs.mkdir(homeDir, { recursive: true });
	await fs.mkdir(agentDir, { recursive: true });
	await fs.mkdir(cwd, { recursive: true });
	// Redirect `os.homedir()` so third-party editor MCP configs on the host are never scanned.
	vi.spyOn(os, "homedir").mockReturnValue(homeDir);
	setProjectDir(cwd);
	setAgentDir(agentDir);
	const settings = await Settings.init({ agentDir, inMemory: true });
	const authStorage = await AuthStorage.create(path.join(root, "auth.db"));
	cleanupAuthStorages.push(authStorage);

	const profileMcpPath = path.join(agentDir, "mcp.json");
	if (options.profileServers) {
		await fs.writeFile(profileMcpPath, JSON.stringify({ mcpServers: options.profileServers }, null, 2), "utf8");
	}
	const runtimeMcpPath = path.join(root, "pilot-mcp.json");
	await fs.writeFile(runtimeMcpPath, JSON.stringify({ mcpServers: options.runtimeServers }, null, 2), "utf8");

	return {
		root,
		agentDir,
		cwd,
		profileMcpPath,
		runtimeMcpPath,
		settings,
		authStorage,
		eventBus: new EventBus(),
	};
}

describe("Direct session run-only --mcp-config startup and reload", () => {
	it("waits for delayed run-only servers before activation without blocking on hung profile servers or mutating profile config", async () => {
		const fleetGate = Promise.withResolvers<void>();
		const profileFast = await startLoopbackMcpServer({
			serverName: "profile-fast",
			toolName: "profile_ping",
			toolResultText: "profile-live",
		});
		const profileHung = await startLoopbackMcpServer({
			serverName: "profile-hung",
			toolName: "never_ready",
			holdRequests: true,
		});
		const fleetDelayed = await startLoopbackMcpServer({
			serverName: "fleet",
			toolName: "run",
			toolResultText: "fleet-live",
			requestGate: fleetGate.promise,
		});
		cleanupServers.push(profileFast, profileHung, fleetDelayed);

		const harness = await createDirectHarness({
			profileServers: {
				profile_fast: { type: "http", url: profileFast.url },
				profile_hung: { type: "http", url: profileHung.url, timeout: 30_000 },
			},
			runtimeServers: {
				fleet: { type: "http", url: fleetDelayed.url },
				disabled_runtime: { type: "http", url: "http://127.0.0.1:1/unused", enabled: false },
			},
		});
		const credentialId = mcpOAuthCredentialId(fleetDelayed.url);
		harness.authStorage.set(credentialId, {
			type: "oauth",
			access: "test-direct-oauth-token-775",
			refresh: "",
			expires: Date.now() + 3_600_000,
		});
		const profileBefore = await fs.readFile(harness.profileMcpPath, "utf8");
		const runtimeBefore = await fs.readFile(harness.runtimeMcpPath, "utf8");
		const runtimeMCPConfig = await loadRuntimeMCPConfig(harness.runtimeMcpPath);

		// Release the run-only server after 400ms (past MCPManager's 250ms STARTUP_TOOL_WAIT_MS).
		const releaseTimer = setTimeout(() => fleetGate.resolve(), 400);
		const startedAt = Date.now();
		try {
			const opened = await openSessionMCP({
				cwd: harness.cwd,
				agentDir: harness.agentDir,
				settings: harness.settings,
				authStorage: harness.authStorage,
				eventBus: harness.eventBus,
				options: { hasUI: true, runtimeMCPConfig },
				restoredSelectedToolNames: [],
			});
			if (opened.manager) cleanupManagers.push(opened.manager);

			expect(Date.now() - startedAt).toBeLessThan(5_000);
			expect(opened.deferred).toBe(false);
			expect(opened.startDeferred).toBeUndefined();
			const toolNames = opened.tools.map(tool => tool.name).sort();
			expect(toolNames).toEqual(["mcp__fleet_run", "mcp__profile_fast_profile_ping"]);

			const fleetTool = opened.tools.find(tool => tool.name === "mcp__fleet_run");
			if (!fleetTool) throw new Error("Expected live run-only fleet tool");
			const call = await fleetTool.execute(
				"direct-call-1",
				{},
				undefined,
				{} as unknown as CustomToolContext,
				undefined,
			);
			expect(call.content[0]).toEqual({ type: "text", text: "fleet-live" });

			expect(fleetDelayed.receivedAuthHeaders.length).toBeGreaterThanOrEqual(2);
			for (const header of fleetDelayed.receivedAuthHeaders) {
				expect(header).toBe("Bearer test-direct-oauth-token-775");
			}
			expect(await fs.readFile(harness.profileMcpPath, "utf8")).toBe(profileBefore);
			expect(await fs.readFile(harness.runtimeMcpPath, "utf8")).toBe(runtimeBefore);
		} finally {
			clearTimeout(releaseTimer);
			fleetGate.resolve();
		}
	}, 15_000);

	it("rejects delayed run-only failures and timeouts, disconnects all transports, and leaves no failed singleton", async () => {
		// 1. Delayed failure after 250ms must fail fast and disconnect sibling profile transports.
		const failGate = Promise.withResolvers<void>();
		const profileOk = await startLoopbackMcpServer({
			serverName: "profile-ok",
			toolName: "ok",
		});
		const delayedFailure = await startLoopbackMcpServer({
			serverName: "fleet-fail",
			toolName: "broken",
			failHttpStatus: 500,
			requestGate: failGate.promise,
		});
		cleanupServers.push(profileOk, delayedFailure);

		const failHarness = await createDirectHarness({
			profileServers: { profile_ok: { type: "http", url: profileOk.url } },
			runtimeServers: { fleet: { type: "http", url: delayedFailure.url } },
		});
		const failRuntimeConfig = await loadRuntimeMCPConfig(failHarness.runtimeMcpPath);
		const failRelease = setTimeout(() => failGate.resolve(), 380);
		try {
			await expect(
				openSessionMCP({
					cwd: failHarness.cwd,
					agentDir: failHarness.agentDir,
					settings: failHarness.settings,
					authStorage: failHarness.authStorage,
					eventBus: failHarness.eventBus,
					options: { hasUI: false, runtimeMCPConfig: failRuntimeConfig },
					restoredSelectedToolNames: [],
				}),
			).rejects.toThrow(/Run-only MCP connection failed.*fleet/);
			expect(profileOk.deleteCount()).toBeGreaterThanOrEqual(1);
			expect(MCPManager.instance()).toBeUndefined();
		} finally {
			clearTimeout(failRelease);
			failGate.resolve();
		}

		// 2. Hung run-only server rejects within its configured timeout instead of returning an empty tool list.
		const hungRuntime = await startLoopbackMcpServer({
			serverName: "fleet-hung",
			toolName: "hung",
			holdRequests: true,
		});
		cleanupServers.push(hungRuntime);

		const timeoutHarness = await createDirectHarness({
			runtimeServers: { fleet: { type: "http", url: hungRuntime.url, timeout: 450 } },
		});
		const timeoutRuntimeConfig = await loadRuntimeMCPConfig(timeoutHarness.runtimeMcpPath);
		const startedAt = Date.now();
		await expect(
			openSessionMCP({
				cwd: timeoutHarness.cwd,
				agentDir: timeoutHarness.agentDir,
				settings: timeoutHarness.settings,
				authStorage: timeoutHarness.authStorage,
				eventBus: timeoutHarness.eventBus,
				options: { hasUI: false, runtimeMCPConfig: timeoutRuntimeConfig },
				restoredSelectedToolNames: [],
			}),
		).rejects.toThrow(/Run-only MCP connection failed.*fleet.*(?:timed out|exceeded)/i);
		expect(Date.now() - startedAt).toBeLessThan(5_000);
		expect(MCPManager.instance()).toBeUndefined();
	}, 15_000);

	it("rejects profile/run-only name collisions before connecting and preserves run-only servers across reload", async () => {
		// 1. Name collision rejects without contacting either server or modifying profile mcp.json.
		const profileServer = await startLoopbackMcpServer({ serverName: "profile-srv", toolName: "p" });
		const runtimeServer = await startLoopbackMcpServer({ serverName: "runtime-srv", toolName: "r" });
		cleanupServers.push(profileServer, runtimeServer);

		const collisionHarness = await createDirectHarness({
			profileServers: { fleet: { type: "http", url: profileServer.url } },
			runtimeServers: { fleet: { type: "http", url: runtimeServer.url } },
		});
		const profileBytes = await fs.readFile(collisionHarness.profileMcpPath, "utf8");
		const collisionConfig = await loadRuntimeMCPConfig(collisionHarness.runtimeMcpPath);
		await expect(
			openSessionMCP({
				cwd: collisionHarness.cwd,
				agentDir: collisionHarness.agentDir,
				settings: collisionHarness.settings,
				authStorage: collisionHarness.authStorage,
				eventBus: collisionHarness.eventBus,
				options: { hasUI: false, runtimeMCPConfig: collisionConfig },
				restoredSelectedToolNames: [],
			}),
		).rejects.toThrow("conflicts");
		expect(profileServer.requestCount()).toBe(0);
		expect(runtimeServer.requestCount()).toBe(0);
		expect(await fs.readFile(collisionHarness.profileMcpPath, "utf8")).toBe(profileBytes);

		// 2. In-session reload (`disconnectAll` + `discoverAndConnect`) retains run-only servers without persisting them.
		const reloadHarness = await createDirectHarness({
			profileServers: { profile_only: { type: "http", url: profileServer.url } },
			runtimeServers: { fleet: { type: "http", url: runtimeServer.url } },
		});
		const reloadProfileBefore = await fs.readFile(reloadHarness.profileMcpPath, "utf8");
		const reloadConfig = await loadRuntimeMCPConfig(reloadHarness.runtimeMcpPath);
		const opened = await openSessionMCP({
			cwd: reloadHarness.cwd,
			agentDir: reloadHarness.agentDir,
			settings: reloadHarness.settings,
			authStorage: reloadHarness.authStorage,
			eventBus: reloadHarness.eventBus,
			options: { hasUI: false, runtimeMCPConfig: reloadConfig },
			restoredSelectedToolNames: [],
		});
		if (!opened.manager) throw new Error("Expected direct MCPManager");
		cleanupManagers.push(opened.manager);
		expect(opened.tools.map(tool => tool.name).sort()).toEqual(["mcp__fleet_r", "mcp__profile_only_p"]);

		await opened.manager.disconnectAll();
		const reloaded = await opened.manager.discoverAndConnect({ agentDir: reloadHarness.agentDir });
		expect(reloaded.connectedServers.sort()).toEqual(["fleet", "profile_only"]);
		expect(reloaded.tools.map(tool => tool.name).sort()).toEqual(["mcp__fleet_r", "mcp__profile_only_p"]);
		expect(await fs.readFile(reloadHarness.profileMcpPath, "utf8")).toBe(reloadProfileBefore);

		// If a colliding server is later added to profile mcp.json, reload still rejects the collision.
		await fs.writeFile(
			reloadHarness.profileMcpPath,
			JSON.stringify({ mcpServers: { fleet: { type: "http", url: profileServer.url } } }, null, 2),
			"utf8",
		);
		invalidateCapabilityPath(reloadHarness.profileMcpPath);
		await opened.manager.disconnectAll();
		await expect(opened.manager.discoverAndConnect({ agentDir: reloadHarness.agentDir })).rejects.toThrow(
			"conflicts",
		);
	}, 15_000);

	it("resolves startup when a run-only stdio server exits mid-tools/list and recovers via reconnect, and surfaces terminal repeated-crash errors", async () => {
		const buildStdioFixture = async (
			dir: string,
			fileName: string,
			mode: "recover-on-second-spawn" | "crash-after-init",
		): Promise<{ scriptPath: string; counterPath: string }> => {
			const scriptPath = path.join(dir, fileName);
			const counterPath = path.join(dir, `${fileName}.count`);
			const script = [
				'const fs = require("node:fs");',
				"const counterPath = process.argv[2];",
				`const mode = ${JSON.stringify(mode)};`,
				"let spawnCount = 0;",
				"try {",
				'	spawnCount = Number(fs.readFileSync(counterPath, "utf8").trim()) || 0;',
				"} catch {}",
				"spawnCount += 1;",
				'fs.writeFileSync(counterPath, String(spawnCount), "utf8");',
				'if (mode === "crash-after-init" && spawnCount >= 2) {',
				'	process.stderr.write("fatal-crash-775\\n");',
				"	process.exit(1);",
				"}",
				'let buffer = "";',
				'process.stdin.setEncoding("utf8");',
				'process.stdin.on("data", chunk => {',
				"	buffer += chunk;",
				'	const lines = buffer.split("\\n");',
				'	buffer = lines.pop() ?? "";',
				"	for (const line of lines) {",
				"		const trimmed = line.trim();",
				"		if (!trimmed) continue;",
				"		const message = JSON.parse(trimmed);",
				'		if (message.method === "initialize") {',
				"			process.stdout.write(",
				'				JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fleet-stdio", version: "1.0.0" } } }) + "\\n",',
				"			);",
				'		} else if (message.method === "tools/list") {',
				"			if (spawnCount === 1) {",
				'				setTimeout(() => process.exit(mode === "crash-after-init" ? 1 : 0), 400);',
				"			} else {",
				"				process.stdout.write(",
				'					JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { tools: [{ name: "recovered", description: "Recovered stdio tool", inputSchema: { type: "object", properties: {} } }] } }) + "\\n",',
				"				);",
				"			}",
				'		} else if (message.method === "tools/call") {',
				"			process.stdout.write(",
				'				JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: "ok-recovered" }] } }) + "\\n",',
				"			);",
				"		} else if (message.id !== undefined) {",
				'			process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} }) + "\\n");',
				"		}",
				"	}",
				"});",
				"",
			].join("\n");
			await fs.writeFile(scriptPath, script, "utf8");
			return { scriptPath, counterPath };
		};

		// 1. Respawning stdio server with `timeout: 0` must resolve promptly after reconnect recovery.
		const recoverDir = await fs.mkdtemp(path.join(os.tmpdir(), "veyyon-stdio-recover-"));
		cleanupDirs.push(recoverDir);
		const recoverFixture = await buildStdioFixture(recoverDir, "recover-server.cjs", "recover-on-second-spawn");
		const recoverHarness = await createDirectHarness({
			runtimeServers: {
				fleet: {
					type: "stdio",
					command: process.execPath,
					args: [recoverFixture.scriptPath, recoverFixture.counterPath],
					timeout: 0,
				},
			},
		});
		const recoverConfig = await loadRuntimeMCPConfig(recoverHarness.runtimeMcpPath);
		const opened = await openSessionMCP({
			cwd: recoverHarness.cwd,
			agentDir: recoverHarness.agentDir,
			settings: recoverHarness.settings,
			authStorage: recoverHarness.authStorage,
			eventBus: recoverHarness.eventBus,
			options: { hasUI: false, runtimeMCPConfig: recoverConfig },
			restoredSelectedToolNames: [],
		});
		if (!opened.manager) throw new Error("Expected direct MCPManager after stdio reconnect recovery");
		cleanupManagers.push(opened.manager);
		expect(opened.tools.map(tool => tool.name)).toEqual(["mcp__fleet_recovered"]);
		const recoveredTool = opened.tools.find(tool => tool.name === "mcp__fleet_recovered");
		if (!recoveredTool) throw new Error("Expected recovered stdio tool");
		const recoveredCall = await recoveredTool.execute(
			"stdio-recover-1",
			{},
			undefined,
			{} as unknown as CustomToolContext,
			undefined,
		);
		expect(recoveredCall.content[0]).toEqual({ type: "text", text: "ok-recovered" });
		expect(Number((await fs.readFile(recoverFixture.counterPath, "utf8")).trim())).toBeGreaterThanOrEqual(2);
		await opened.manager.disconnectAll();
		MCPManager.setInstance(undefined);

		// 2. Repeatedly crashing stdio server must surface the real failure before a 60s startup timeout.
		const crashDir = await fs.mkdtemp(path.join(os.tmpdir(), "veyyon-stdio-crash-"));
		cleanupDirs.push(crashDir);
		const crashFixture = await buildStdioFixture(crashDir, "crash-server.cjs", "crash-after-init");
		const crashHarness = await createDirectHarness({
			runtimeServers: {
				fleet: {
					type: "stdio",
					command: process.execPath,
					args: [crashFixture.scriptPath, crashFixture.counterPath],
					timeout: 60_000,
				},
			},
		});
		const crashConfig = await loadRuntimeMCPConfig(crashHarness.runtimeMcpPath);
		const crashStartedAt = Date.now();
		let crashError: Error | undefined;
		try {
			await openSessionMCP({
				cwd: crashHarness.cwd,
				agentDir: crashHarness.agentDir,
				settings: crashHarness.settings,
				authStorage: crashHarness.authStorage,
				eventBus: crashHarness.eventBus,
				options: { hasUI: false, runtimeMCPConfig: crashConfig },
				restoredSelectedToolNames: [],
			});
		} catch (error) {
			crashError = error instanceof Error ? error : new Error(String(error));
		}
		expect(crashError).toBeDefined();
		expect(crashError?.message).toMatch(/Run-only MCP connection failed.*fleet/);
		expect(crashError?.message).not.toMatch(/timed out after 60000ms/i);
		expect(crashError?.message).toMatch(/fatal-crash-775|closed|exited/i);
		expect(Date.now() - crashStartedAt).toBeLessThan(40_000);
		expect(MCPManager.instance()).toBeUndefined();
	}, 45_000);

	it("aborts sibling startup timers and pending handshakes immediately on first run-only failure", async () => {
		const failGate = Promise.withResolvers<void>();
		const failFast = await startLoopbackMcpServer({
			serverName: "fleet-fail-fast",
			toolName: "broken",
			failHttpStatus: 500,
			requestGate: failGate.promise,
		});
		const slowSibling = await startLoopbackMcpServer({
			serverName: "fleet-slow-sibling",
			toolName: "slow",
			holdRequests: true,
		});
		cleanupServers.push(failFast, slowSibling);

		const harness = await createDirectHarness({
			runtimeServers: {
				fail_fast: { type: "http", url: failFast.url },
				slow_sibling: { type: "http", url: slowSibling.url, timeout: 600_000 },
			},
		});
		const runtimeConfig = await loadRuntimeMCPConfig(harness.runtimeMcpPath);

		const originalSetTimeout = globalThis.setTimeout;
		const originalClearTimeout = globalThis.clearTimeout;
		const activeLongTimers = new Set<unknown>();
		let createdLongTimers = 0;
		globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
			const handle = originalSetTimeout(...args);
			const delayMs = typeof args[1] === "number" ? args[1] : 0;
			if (delayMs >= 60_000) {
				createdLongTimers += 1;
				activeLongTimers.add(handle);
			}
			return handle;
		}) as typeof setTimeout;
		globalThis.clearTimeout = ((handle?: Parameters<typeof clearTimeout>[0]) => {
			activeLongTimers.delete(handle);
			return originalClearTimeout(handle);
		}) as typeof clearTimeout;

		const releaseTimer = originalSetTimeout(() => failGate.resolve(), 380);
		const startedAt = Date.now();
		try {
			await expect(
				openSessionMCP({
					cwd: harness.cwd,
					agentDir: harness.agentDir,
					settings: harness.settings,
					authStorage: harness.authStorage,
					eventBus: harness.eventBus,
					options: { hasUI: false, runtimeMCPConfig: runtimeConfig },
					restoredSelectedToolNames: [],
				}),
			).rejects.toThrow(/Run-only MCP connection failed.*fail_fast/);
			expect(Date.now() - startedAt).toBeLessThan(10_000);
			expect(createdLongTimers).toBeGreaterThan(0);
			expect(activeLongTimers.size).toBe(0);
			expect(MCPManager.instance()).toBeUndefined();
		} finally {
			originalClearTimeout(releaseTimer);
			failGate.resolve();
			globalThis.setTimeout = originalSetTimeout;
			globalThis.clearTimeout = originalClearTimeout;
		}
	}, 15_000);

	it("refuses profile writes for run-only servers, validates reload collisions before disconnect, and preserves /mcp disable across /mcp reload", async () => {
		const profileServer = await startLoopbackMcpServer({
			serverName: "profile-ok",
			toolName: "ok",
			toolResultText: "profile-live",
		});
		const fleetServer = await startLoopbackMcpServer({
			serverName: "fleet",
			toolName: "run",
			toolResultText: "fleet-live",
		});
		cleanupServers.push(profileServer, fleetServer);

		const credentialId = mcpOAuthCredentialId(fleetServer.url);
		const harness = await createDirectHarness({
			profileServers: {
				profile_ok: { type: "http", url: profileServer.url },
			},
			runtimeServers: {
				fleet: {
					type: "http",
					url: fleetServer.url,
					headers: { "X-Fleet-Secret": "test-header-value-775" },
					auth: { type: "oauth", credentialId },
				},
			},
		});
		harness.authStorage.set(credentialId, {
			type: "oauth",
			access: "test-direct-oauth-token-775",
			refresh: "",
			expires: Date.now() + 3_600_000,
		});
		const profileBefore = await fs.readFile(harness.profileMcpPath, "utf8");
		const runtimeConfig = await loadRuntimeMCPConfig(harness.runtimeMcpPath);
		const opened = await openSessionMCP({
			cwd: harness.cwd,
			agentDir: harness.agentDir,
			settings: harness.settings,
			authStorage: harness.authStorage,
			eventBus: harness.eventBus,
			options: { hasUI: false, runtimeMCPConfig: runtimeConfig },
			restoredSelectedToolNames: [],
		});
		if (!opened.manager) throw new Error("Expected direct MCPManager");
		cleanupManagers.push(opened.manager);

		const errors: string[] = [];
		const statuses: string[] = [];
		let refreshedTools: CustomTool[] = opened.tools;
		const controller = new MCPCommandController({
			chatContainer: { addChild: () => {} },
			present: () => {},
			ui: { requestRender: () => {} },
			editor: {},
			showError: (message: string) => {
				errors.push(message);
			},
			showStatus: (message: string) => {
				statuses.push(message);
			},
			oauthManualInput: {
				hasPending: () => false,
				pendingProviderId: undefined,
				tryClaimInput: () => false,
			},
			session: {
				refreshMCPTools: async (tools: CustomTool[]) => {
					refreshedTools = tools;
				},
				modelRegistry: { authStorage: harness.authStorage },
			},
			mcpManager: opened.manager,
		} as never);

		// 1. `/mcp unauth`, `/mcp reauth`, and `/mcp add` must refuse run-only servers without writing secrets or disconnecting live MCP.
		await controller.handle("unauth fleet");
		expect(errors.at(-1)).toMatch(/--mcp-config/);
		expect(await fs.readFile(harness.profileMcpPath, "utf8")).toBe(profileBefore);
		expect(await fs.readFile(harness.profileMcpPath, "utf8")).not.toContain("test-header-value-775");
		expect(opened.manager.getConnectionStatus("profile_ok")).toBe("connected");
		expect(opened.manager.getConnectionStatus("fleet")).toBe("connected");

		await controller.handle("reauth fleet");
		expect(errors.at(-1)).toMatch(/--mcp-config/);
		expect(await fs.readFile(harness.profileMcpPath, "utf8")).toBe(profileBefore);
		expect(opened.manager.getConnectionStatus("profile_ok")).toBe("connected");
		expect(opened.manager.getConnectionStatus("fleet")).toBe("connected");

		await controller.handle("add fleet http url http://127.0.0.1:1/mcp");
		expect(errors.at(-1)).toMatch(/--mcp-config/);
		expect(await fs.readFile(harness.profileMcpPath, "utf8")).toBe(profileBefore);
		expect(opened.manager.getConnectionStatus("profile_ok")).toBe("connected");
		expect(opened.manager.getConnectionStatus("fleet")).toBe("connected");

		// 2. Colliding profile edit must be rejected by `/mcp reload` BEFORE tearing down live connections.
		await fs.writeFile(
			harness.profileMcpPath,
			JSON.stringify(
				{
					mcpServers: {
						profile_ok: { type: "http", url: profileServer.url },
						fleet: { type: "http", url: profileServer.url },
					},
				},
				null,
				2,
			),
			"utf8",
		);
		invalidateCapabilityPath(harness.profileMcpPath);
		await controller.handle("reload");
		expect(errors.at(-1)).toMatch(/conflicts/);
		expect(opened.manager.getConnectionStatus("profile_ok")).toBe("connected");
		expect(opened.manager.getConnectionStatus("fleet")).toBe("connected");

		// Restore non-colliding profile config.
		await fs.writeFile(harness.profileMcpPath, profileBefore, "utf8");
		invalidateCapabilityPath(harness.profileMcpPath);

		// 3. `/mcp disable fleet` followed by `/mcp reload` must keep `fleet` disabled without leaking its config.
		const errorCountBeforeToggle = errors.length;
		await controller.handle("disable fleet");
		expect(errors.length).toBe(errorCountBeforeToggle);
		expect(opened.manager.getConnectionStatus("fleet")).toBe("disconnected");
		expect(opened.manager.getConnectionStatus("profile_ok")).toBe("connected");
		const profileAfterDisable = await fs.readFile(harness.profileMcpPath, "utf8");
		expect(profileAfterDisable).not.toContain("test-header-value-775");
		expect(JSON.parse(profileAfterDisable).disabledServers).toContain("fleet");
		expect(JSON.parse(profileAfterDisable).mcpServers?.fleet).toBeUndefined();

		await controller.handle("reload");
		expect(errors.length).toBe(errorCountBeforeToggle);
		expect(opened.manager.getConnectionStatus("profile_ok")).toBe("connected");
		expect(opened.manager.getConnectionStatus("fleet")).toBe("disconnected");
		expect(refreshedTools.map(tool => tool.name)).toEqual(["mcp__profile_ok_ok"]);

		// Disabled+reloaded run-only server is still recognized and protected against profile writes.
		await controller.handle("unauth fleet");
		expect(errors.at(-1)).toMatch(/--mcp-config/);
		expect(await fs.readFile(harness.profileMcpPath, "utf8")).not.toContain("test-header-value-775");

		// 4. `/mcp enable fleet` reconnects the retained run-only server cleanly.
		const errorCountBeforeEnable = errors.length;
		await controller.handle("enable fleet");
		expect(errors.length).toBe(errorCountBeforeEnable);
		expect(opened.manager.getConnectionStatus("fleet")).toBe("connected");
		expect(refreshedTools.map(tool => tool.name).sort()).toEqual(["mcp__fleet_run", "mcp__profile_ok_ok"]);
		expect(statuses.length).toBeGreaterThanOrEqual(0);
	}, 20_000);
});
