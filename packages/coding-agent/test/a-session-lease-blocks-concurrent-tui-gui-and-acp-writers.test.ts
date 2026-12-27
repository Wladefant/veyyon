/**
 * WHY: `terminal-ownership.ts` only discovered live terminal records, leaving
 * GUI, ACP, and early-startup TUI writers free to open and mutate the same
 * session journal concurrently (Refs #1197).
 *
 * CLASS CLOSED: cross-host session-lifetime exclusivity across TUI
 * (`createSessionManager`), GUI (`startGuiHostServer`), and ACP (`AcpAgent`),
 * including simultaneous contenders and unaffected read-only access
 * (`ListSessions`, `SearchSessions`, `PreviewSessionTranscript`, ACP
 * `listSessions`, and HTML `exportFromFile`).
 *
 * WHAT THIS DOES NOT CATCH: cross-process SIGKILL crash recovery and PID-reuse
 * reaping, which are driven in
 * `kernel/test/a-cross-host-session-lease-refuses-concurrent-writers.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentSideConnection, ClientCapabilities, SessionNotification } from "@agentclientprotocol/sdk";
import { Agent, type AgentMessage } from "@veyyon/agent-core";
import type { Model } from "@veyyon/ai";
import { AuthStorage } from "@veyyon/ai/auth-storage";
import { closeModelCache } from "@veyyon/catalog/model-cache";
import { type Args, parseArgs } from "@veyyon/coding-agent/cli/args";
import { deletePickedSession } from "@veyyon/coding-agent/cli/session-picker";
import { ModelRegistry } from "@veyyon/coding-agent/config/model-registry";
import { Settings } from "@veyyon/coding-agent/config/settings";
import { exportFromFile } from "@veyyon/coding-agent/export/html";
import { ExtensionRuntime, loadExtensionFromFactory } from "@veyyon/coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@veyyon/coding-agent/extensibility/extensions/runner";
import { createSessionManager, runRootCommand } from "@veyyon/coding-agent/main";
import { AcpAgent } from "@veyyon/coding-agent/modes/acp/acp-agent";
import { SessionSelectorComponent } from "@veyyon/coding-agent/modes/terminal/components/selectors/session-selector";
import {
	SelectorController,
	type SelectorControllerContext,
} from "@veyyon/coding-agent/modes/terminal/controllers/selector-controller";
import { SessionFlows } from "@veyyon/coding-agent/modes/terminal/controllers/session-flows";
import { AgentSession } from "@veyyon/coding-agent/session/agent-session";
import { convertToLlm } from "@veyyon/coding-agent/session/messages";
import type { SwitchSessionOptions } from "@veyyon/coding-agent/session/runtime/session-switch";
import { initTheme } from "@veyyon/coding-agent/theme/theme";
import { EventBus } from "@veyyon/coding-agent/utils/event-bus";
import { AgentStorage } from "@veyyon/kernel/session/agent-storage";
import type { SessionEntry } from "@veyyon/kernel/session/session-entries";
import { acquireSessionLease, acquireSessionLeaseSync, SessionLeaseError } from "@veyyon/kernel/session/session-lease";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import { computeDefaultSessionDir } from "@veyyon/kernel/session/session-paths";
import { FileSessionStorage } from "@veyyon/kernel/session/session-storage";
import type { Component } from "@veyyon/tui";
import { getProjectDir, setAgentDir, setProjectDir, TempDir } from "@veyyon/utils";
import { setTransports } from "@veyyon/utils/logger";
import { requireBundledModel } from "../../agent/test/helpers";
import { type GuiHostServer, startGuiHostServer } from "../src/gui-host";
import { type RequestFrame, TestSocketClient } from "./gui-host/test-client";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

function makeAssistantMessage(text: string) {
	return {
		role: "assistant" as const,
		content: [{ type: "text" as const, text }],
		api: "openai-chat" as const,
		provider: "openai",
		model: "gpt-4o-mini",
		stopReason: "stop" as const,
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	};
}

class MinimalAcpSession {
	readonly sessionManager: SessionManager;
	sessionId: string;
	readonly agent: { sessionId: string; waitForIdle: () => Promise<void>; appendMessage: (m: AgentMessage) => void };
	model = undefined;
	thinkingLevel = undefined;
	customCommands = [];
	extensionRunner = undefined;
	isStreaming = false;
	queuedMessageCount = 0;
	systemPrompt = "system";
	skillsSettings = { enableSkillCommands: false };
	skills: Array<{ name: string; description: string; filePath: string; baseDir: string; source: string }> = [];

	constructor(cwd: string, sessionDir: string) {
		this.sessionManager = SessionManager.create(cwd, sessionDir);
		this.sessionId = this.sessionManager.getSessionId();
		this.agent = {
			sessionId: this.sessionId,
			waitForIdle: async () => {},
			appendMessage: () => {},
		};
	}

	get sessionName(): string {
		return this.sessionManager.getHeader()?.title ?? `Session ${this.sessionId}`;
	}

	get settings(): Settings {
		return Settings.instance;
	}

	getAvailableModels(): Model[] {
		return [];
	}

	getAvailableThinkingLevels(): ReadonlyArray<string> {
		return [];
	}

	getTodoPhases(): [] {
		return [];
	}

	setSlashCommands(_commands: unknown[]): void {}

	createDisplayMessageTransform(): (message: AgentMessage) => AgentMessage {
		return message => message;
	}

	buildDisplayMessagesForEntry(entry: SessionEntry): AgentMessage[] {
		return this.sessionManager
			.buildEntryContext(entry)
			.messages.filter(message => message.role !== "custom" || message.display);
	}

	subscribe(): () => void {
		return () => {};
	}

	setClientBridge(): void {}

	async refreshExternalTurn(): Promise<readonly string[]> {
		return await this.sessionManager.refreshExternalTurn();
	}

	async refreshMCPTools(_tools: unknown[]): Promise<void> {}

	async refreshSshTool(_options?: { activateIfAvailable?: boolean }): Promise<void> {}

	getContextUsage(): undefined {
		return undefined;
	}

	async waitForQuiescence(): Promise<void> {}

	async drainAsyncJobDeliveriesForAcp(): Promise<boolean> {
		return false;
	}

	lastSwitchOptions: SwitchSessionOptions | undefined;

	async switchSession(sessionPath: string, options?: SwitchSessionOptions): Promise<boolean> {
		this.lastSwitchOptions = options;
		await this.sessionManager.setSessionFile(sessionPath);
		this.sessionId = this.sessionManager.getSessionId();
		this.agent.sessionId = this.sessionId;
		return true;
	}

	async dispose(): Promise<void> {
		await this.sessionManager.close();
	}

	getActiveToolNames(): string[] {
		return [];
	}

	getAllToolNames(): string[] {
		return [];
	}

	getPlanModeState(): undefined {
		return undefined;
	}
}

function createAcpHost(sessionDir: string): {
	agent: AcpAgent;
	abortController: AbortController;
	updates: SessionNotification[];
} {
	const abortController = new AbortController();
	const updates: SessionNotification[] = [];
	const connection = {
		signal: abortController.signal,
		closed: Promise.withResolvers<void>().promise,
		sessionUpdate: async (notification: SessionNotification) => {
			updates.push(notification);
		},
	} as unknown as AgentSideConnection;
	const agent = new AcpAgent(connection, async cwd => {
		return new MinimalAcpSession(cwd, sessionDir) as unknown as AgentSession;
	});
	return { agent, abortController, updates };
}

function tuiResumeArgs(sessionPath: string, sessionDir: string): Args {
	return {
		resume: sessionPath,
		sessionDir,
		messages: [],
		fileArgs: [],
		unknownFlags: new Map(),
		unrecognizedFlags: [],
	};
}

describe("cross-host session-lifetime exclusive lease across TUI, GUI, and ACP", () => {
	let tempDirHandle: TempDir | undefined;
	let tempDir: string;
	let sessionDir: string;
	let server: GuiHostServer | null = null;
	let settingsState: SettingsTestState;
	const clients: TestSocketClient[] = [];
	const acpControllers: AbortController[] = [];

	beforeEach(async () => {
		tempDirHandle = TempDir.createSync("@veyyon-cross-host-lease-");
		tempDir = tempDirHandle.path();
		settingsState = beginSettingsTest();
		setAgentDir(tempDir);
		await Settings.init({ agentDir: tempDir, inMemory: true });
		sessionDir = computeDefaultSessionDir(tempDir, new FileSessionStorage(), path.join(tempDir, "sessions"));
		await fs.mkdir(sessionDir, { recursive: true });
	});

	afterEach(async () => {
		for (const controller of acpControllers.splice(0)) controller.abort();
		for (const client of clients.splice(0)) client.destroy();
		if (server) {
			await server.close();
			server = null;
		}
		setTransports({ file: false, console: false });
		AgentStorage.resetInstance();
		closeModelCache();
		restoreSettingsTestState(settingsState);
		tempDirHandle?.removeSync();
		tempDirHandle = undefined;
	});

	async function seedSession(): Promise<{ sessionId: string; sessionFile: string }> {
		const sm = SessionManager.create(tempDir, sessionDir);
		sm.appendMessage({ role: "user", content: "seeded prompt", timestamp: 1 });
		sm.appendMessage(makeAssistantMessage("seeded reply"));
		await sm.flush();
		const sessionId = sm.getSessionId();
		const sessionFile = sm.getSessionFile()!;
		await sm.close();
		return { sessionId, sessionFile };
	}

	async function connectGuiClient(): Promise<TestSocketClient> {
		if (!server) {
			server = await startGuiHostServer({ endpoint: "tcp:127.0.0.1:0", cwd: tempDir, agentDir: tempDir });
		}
		const client = await TestSocketClient.connect(server.endpoint, server.authToken);
		clients.push(client);
		await client.nextFrame();
		await client.nextFrame();
		return client;
	}

	it("blocks GUI open/rename/delete while TUI holds the lease, then allows GUI once TUI closes", async () => {
		const { sessionId, sessionFile } = await seedSession();
		const before = await fs.readFile(sessionFile, "utf8");
		const client = await connectGuiClient();

		// TUI opens the session before any terminal control registry exists.
		const tui = await createSessionManager(tuiResumeArgs(sessionFile, sessionDir), tempDir);
		expect(tui).toBeDefined();
		try {
			const openRes = (await client.request(1, { OpenSession: { session: sessionId } })) as {
				outcome: RequestFrame;
			};
			expect(openRes.outcome.RequestFailed?.error.message).toContain("already held by another active writer");

			const renameRes = (await client.request(2, {
				RenameSession: { session: sessionId, title: "Should Fail" },
			})) as { outcome: RequestFrame };
			expect(renameRes.outcome.RequestFailed?.error.message).toContain("already held by another active writer");

			const deleteRes = (await client.request(3, { DeleteSession: { session: sessionId } })) as {
				outcome: RequestFrame;
			};
			expect(deleteRes.outcome.RequestFailed?.error.message).toContain("already held by another active writer");

			// Read-only GUI and HTML export paths stay unaffected.
			const listed = await client.request(4, "ListSessions");
			expect(listed.outcome).toEqual({ RequestSucceeded: { request: 4 } });

			const searched = await client.request(5, { SearchSessions: { query: "seeded" } });
			expect(searched.outcome).toEqual({ RequestSucceeded: { request: 5 } });

			const previewed = await client.request(6, { PreviewSessionTranscript: { session: sessionId } });
			expect(previewed.outcome).toEqual({ RequestSucceeded: { request: 6 } });

			const exportedPath = path.join(tempDir, "export.html");
			expect(await exportFromFile(sessionFile, { outputPath: exportedPath })).toBe(exportedPath);
			expect(await fs.readFile(sessionFile, "utf8")).toBe(before);
		} finally {
			await tui!.close();
		}

		// After TUI releases the lease, GUI opens and renames cleanly.
		const openAfter = await client.request(7, { OpenSession: { session: sessionId } });
		expect(openAfter.outcome).toEqual({ RequestSucceeded: { request: 7 } });
	});

	it("blocks TUI and ACP while GUI holds the lease, and releases it when the GUI client disconnects", async () => {
		const { sessionId, sessionFile } = await seedSession();
		const guiClient = await connectGuiClient();
		const acp = createAcpHost(sessionDir);
		acpControllers.push(acp.abortController);
		await acp.agent.initialize({ protocolVersion: 1, clientCapabilities: {} as ClientCapabilities });

		const opened = await guiClient.request(1, { OpenSession: { session: sessionId } });
		expect(opened.outcome).toEqual({ RequestSucceeded: { request: 1 } });

		// TUI contender is refused while GUI holds the session.
		await expect(createSessionManager(tuiResumeArgs(sessionFile, sessionDir), tempDir)).rejects.toThrow(
			SessionLeaseError,
		);

		// ACP contender is refused while GUI holds the session.
		await expect(acp.agent.loadSession({ sessionId, cwd: tempDir, mcpServers: [] })).rejects.toThrow(
			SessionLeaseError,
		);
		await expect(acp.agent.resumeSession({ sessionId, cwd: tempDir })).rejects.toThrow(SessionLeaseError);
		expect(acp.updates).toEqual([]);

		// Read-only ACP listing remains unaffected.
		const acpList = await acp.agent.listSessions({ cwd: tempDir });
		expect(acpList.sessions.some(session => session.sessionId === sessionId)).toBe(true);

		// Closing the GUI host tears down the client state and releases the lease.
		guiClient.destroy();
		await server!.close();
		server = null;

		const resumed = await acp.agent.loadSession({ sessionId, cwd: tempDir, mcpServers: [] });
		expect(resumed).toBeDefined();
		const replayedText = acp.updates.flatMap(({ update }) =>
			(update.sessionUpdate === "user_message_chunk" || update.sessionUpdate === "agent_message_chunk") &&
			update.content.type === "text"
				? [update.content.text]
				: [],
		);
		expect(replayedText).toContain("seeded prompt");
		expect(replayedText).toContain("seeded reply");
		await acp.agent.closeSession({ sessionId });
	});

	it("admits exactly one winner when TUI and ACP race simultaneously against the same session", async () => {
		const { sessionId, sessionFile } = await seedSession();
		const acp = createAcpHost(sessionDir);
		acpControllers.push(acp.abortController);
		await acp.agent.initialize({ protocolVersion: 1, clientCapabilities: {} as ClientCapabilities });

		const [tuiOutcome, acpOutcome] = await Promise.allSettled([
			createSessionManager(tuiResumeArgs(sessionFile, sessionDir), tempDir),
			acp.agent.loadSession({ sessionId, cwd: tempDir, mcpServers: [] }),
		]);

		try {
			const succeeded = [tuiOutcome, acpOutcome].filter(outcome => outcome.status === "fulfilled");
			const failed = [tuiOutcome, acpOutcome].filter(
				(outcome): outcome is PromiseRejectedResult => outcome.status === "rejected",
			);
			expect(succeeded).toHaveLength(1);
			expect(failed).toHaveLength(1);
			expect(failed[0]!.reason).toBeInstanceOf(SessionLeaseError);
		} finally {
			if (tuiOutcome.status === "fulfilled" && tuiOutcome.value) {
				await tuiOutcome.value.close();
			}
			await acp.agent.closeSession({ sessionId });
		}
	});

	it("releases the acquired writer lease when runRootCommand fails during session creation before handoff", async () => {
		const { sessionId, sessionFile } = await seedSession();
		const originalProjectDir = getProjectDir();
		const authStorage = await AuthStorage.create(path.join(tempDir, "auth.db"));
		const argv = ["--resume", sessionId, "--session-dir", sessionDir, "--print", "hello"];
		const parsed = parseArgs(argv);
		parsed.noExtensions = true;
		parsed.noSkills = true;
		parsed.noRules = true;
		parsed.noTools = true;
		parsed.noLsp = true;
		parsed.sessionDir = sessionDir;

		try {
			setProjectDir(tempDir);
			await expect(
				runRootCommand(parsed, argv, {
					discoverAuthStorage: async () => authStorage,
					readPipedInput: async () => undefined,
					settings: Settings.isolated({}),
					createAgentSession: async () => {
						throw new Error("simulated pre-handoff session creation failure");
					},
				}),
			).rejects.toThrow("simulated pre-handoff session creation failure");

			// The lease opened during launch must be released on pre-handoff failure.
			const reclaimed = await acquireSessionLease(sessionFile);
			await reclaimed.release();
		} finally {
			authStorage.close();
			setProjectDir(originalProjectDir);
		}
	}, 15_000);

	it("maintains continuous lease ownership across ACP fork publication and session activation", async () => {
		const { sessionId, sessionFile } = await seedSession();
		const sourceHolder = await SessionManager.open(sessionFile, sessionDir, undefined, {
			suppressBreadcrumb: true,
			writerLease: true,
		});
		const abortController = new AbortController();
		acpControllers.push(abortController);
		let leaseHeldBeforeSwitch = false;
		let forkedFilePath: string | undefined;
		let observedSwitchOptions: SwitchSessionOptions | undefined;
		let observedForkedHeaderCacheKey: string | undefined;

		const connection = {
			signal: abortController.signal,
			closed: Promise.withResolvers<void>().promise,
			sessionUpdate: async () => {},
		} as unknown as AgentSideConnection;
		const agent = new AcpAgent(connection, async cwd => {
			const session = new MinimalAcpSession(cwd, sessionDir);
			const originalSwitch = session.switchSession.bind(session);
			session.switchSession = async (targetPath: string, options?: SwitchSessionOptions) => {
				forkedFilePath = targetPath;
				observedSwitchOptions = options;
				// Before switchSession calls setSessionFile, the forked file must ALREADY
				// be continuously leased so no contender can slip into the handoff gap.
				try {
					const probe = await acquireSessionLease(targetPath);
					await probe.release();
					leaseHeldBeforeSwitch = false;
				} catch (error) {
					leaseHeldBeforeSwitch = error instanceof SessionLeaseError;
				}
				const ok = await originalSwitch(targetPath, options);
				observedForkedHeaderCacheKey = session.sessionManager.getHeader()?.providerPromptCacheKey;
				return ok;
			};
			return session as unknown as AgentSession;
		});

		try {
			await agent.initialize({ protocolVersion: 1, clientCapabilities: {} as ClientCapabilities });
			const forked = await agent.unstable_forkSession({ sessionId, cwd: tempDir, mcpServers: [] });
			expect(forked.sessionId).not.toBe(sessionId);
			expect(forkedFilePath).toBeDefined();
			expect(leaseHeldBeforeSwitch).toBe(true);
			expect(observedSwitchOptions).toEqual({ reason: "fork", previousSessionFile: sessionFile });
			expect(observedForkedHeaderCacheKey).toBe(sessionId);

			// Forked session continues holding its writer lease until closed.
			await expect(acquireSessionLease(forkedFilePath!)).rejects.toThrow(SessionLeaseError);
			await agent.closeSession({ sessionId: forked.sessionId });

			const afterClose = await acquireSessionLease(forkedFilePath!);
			await afterClose.release();
		} finally {
			await sourceHolder.close();
		}
	});

	it("preserves the original error, agent state, and continuous source lease on partial SessionSwitch rollback", async () => {
		const sessionA = await seedSession();
		const sessionB = await seedSession();
		const authStorage = await AuthStorage.create(path.join(tempDir, "switch-rollback-auth.db"));
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(authStorage);
		const model = requireBundledModel("anthropic", "claude-sonnet-4-5");
		const manager = await SessionManager.open(sessionA.sessionFile, sessionDir, undefined, {
			suppressBreadcrumb: true,
			writerLease: true,
		});
		const runtime = new ExtensionRuntime();
		let sourceStillLeasedMidSwitch = false;
		const beforeSwitchReasons: string[] = [];
		const switchEvents: Array<{ reason: string; previousSessionFile: string | undefined }> = [];

		const extension = await loadExtensionFromFactory(
			pi => {
				pi.on("session_before_switch", async event => {
					beforeSwitchReasons.push(event.reason);
					return undefined;
				});
				pi.on("session_switch", async event => {
					switchEvents.push({ reason: event.reason, previousSessionFile: event.previousSessionFile });
				});
			},
			tempDir,
			new EventBus(),
			runtime,
			"switch-rollback-guard",
		);
		const extensionRunner = new ExtensionRunner([extension], runtime, tempDir, manager, modelRegistry);
		const agent = new Agent({
			initialState: { systemPrompt: ["test"], model, thinkingLevel: undefined, tools: [] },
			convertToLlm,
		});
		const agentSession = new AgentSession({
			agent,
			sessionManager: manager,
			settings: Settings.isolated({}),
			modelRegistry,
			extensionRunner,
		});

		const originalBuildContext = agentSession.buildDisplaySessionContext.bind(agentSession);
		let failOnce = true;
		agentSession.buildDisplaySessionContext = () => {
			if (failOnce) {
				failOnce = false;
				// At this point `setSessionFile(sessionB)` already succeeded. Session A's lease
				// must STILL be held by the switch transaction so another writer cannot steal A.
				try {
					const probe = acquireSessionLeaseSync(sessionA.sessionFile);
					probe.releaseSync();
					sourceStillLeasedMidSwitch = false;
				} catch (error) {
					sourceStillLeasedMidSwitch = error instanceof SessionLeaseError;
				}
				throw new Error("simulated mid-switch failure");
			}
			return originalBuildContext();
		};

		try {
			await expect(agentSession.switchSession(sessionB.sessionFile)).rejects.toThrow("simulated mid-switch failure");
			expect(sourceStillLeasedMidSwitch).toBe(true);
			// Rollback kept A active with A's continuous lease and released B cleanly.
			expect(manager.getSessionFile()).toBe(sessionA.sessionFile);
			expect(manager.hasWriterLease()).toBe(true);
			await expect(acquireSessionLease(sessionA.sessionFile)).rejects.toThrow(SessionLeaseError);
			const probeB = await acquireSessionLease(sessionB.sessionFile);
			await probeB.release();

			// Also verify fork-attributed switch emits reason: "fork" and preserves previousSessionFile.
			beforeSwitchReasons.length = 0;
			switchEvents.length = 0;
			const switched = await agentSession.switchSession(sessionB.sessionFile, {
				reason: "fork",
				previousSessionFile: sessionA.sessionFile,
			});
			expect(switched).toBe(true);
			expect(beforeSwitchReasons).toEqual(["fork"]);
			expect(switchEvents).toEqual([{ reason: "fork", previousSessionFile: sessionA.sessionFile }]);
		} finally {
			await agentSession.dispose();
			authStorage.close();
		}
	}, 15_000);

	it("guards TUI session-flows deletion and standalone CLI picker deletion against active leases", async () => {
		await initTheme();
		const activeSeed = await seedSession();
		const otherSeed = await seedSession();
		const otherArtifacts = otherSeed.sessionFile.slice(0, -".jsonl".length);
		await fs.mkdir(otherArtifacts, { recursive: true });
		await fs.writeFile(path.join(otherArtifacts, "note.txt"), "keep me", "utf8");

		const activeArtifacts = activeSeed.sessionFile.slice(0, -".jsonl".length);
		await fs.mkdir(activeArtifacts, { recursive: true });
		await fs.writeFile(path.join(activeArtifacts, "active.txt"), "active artifact", "utf8");

		// External writer (GUI/ACP) holds a lease on otherSeed.
		const externalHolder = await SessionManager.open(otherSeed.sessionFile, sessionDir, undefined, {
			suppressBreadcrumb: true,
			writerLease: true,
		});
		// TUI holds its own writer lease on activeSeed.
		const tuiManager = await SessionManager.open(activeSeed.sessionFile, sessionDir, undefined, {
			suppressBreadcrumb: true,
			writerLease: true,
		});

		try {
			// 1. Standalone CLI session picker refuses deleting the leased session.
			await expect(deletePickedSession(otherSeed.sessionFile)).rejects.toThrow(SessionLeaseError);
			expect(await fs.readFile(otherSeed.sessionFile, "utf8")).toContain("seeded reply");
			expect(await fs.readFile(path.join(otherArtifacts, "note.txt"), "utf8")).toBe("keep me");

			// 2. TUI SessionFlows picker onDelete refuses deleting the leased session.
			const log: string[] = [];
			const overlays: Component[] = [];
			const ctx = {
				sessionManager: tuiManager,
				historyStorage: undefined,
				ui: {
					showOverlay: (component: Component) => {
						overlays.push(component);
						return { hide: () => {} };
					},
					setFocus: () => {},
					requestRender: () => {},
					terminal: { rows: 40 },
				},
				session: {
					newSession: async () => {
						await tuiManager.newSession();
						return true;
					},
					switchSession: async (targetPath: string) => {
						await tuiManager.setSessionFile(targetPath);
						return true;
					},
				},
				shutdown: async () => {},
				attachMainSession: () => {},
				applyCwdChange: async () => {},
				clearTransientSessionUi: () => {},
				statusLine: { invalidate: () => {}, resetActiveTime: () => {} },
				updateEditorBorderColor: () => {},
				renderInitialMessages: () => {},
				reloadTodos: async () => {},
				showStatus: (message: string) => log.push(`status ${message}`),
				showError: (message: string) => log.push(`error ${message}`),
				showHookConfirm: async () => true,
				editorContainer: { clear: () => {}, addChild: () => {} },
				editor: {},
			} as unknown as SelectorControllerContext;
			const controller = new SelectorController(ctx);
			const flows = new SessionFlows(ctx, controller);

			// 2. TUI SessionFlows picker deletion (`onDelete` -> `deleteSession`) refuses
			// deleting a session held by another active writer and keeps file + artifacts intact.
			await expect(flows.deleteSession(otherSeed.sessionFile)).rejects.toThrow(
				/already held by another active writer/,
			);
			expect(await fs.readFile(otherSeed.sessionFile, "utf8")).toContain("seeded reply");
			expect(await fs.readFile(path.join(otherArtifacts, "note.txt"), "utf8")).toBe("keep me");
			// The picker modal still opens cleanly with the refused session intact.
			await controller.showSessionSelector();
			const selector = overlays[0] as SessionSelectorComponent;
			expect(selector).toBeInstanceOf(SessionSelectorComponent);
			const listed = await SessionManager.list(tempDir, sessionDir);
			expect(listed.some(s => path.resolve(s.path) === path.resolve(otherSeed.sessionFile))).toBe(true);

			// 3. TUI /session delete refuses deleting a session held by another active writer
			// (e.g. a non-leased manager whose file another host leased) and reports the error.
			const nonLeasedLog: string[] = [];
			const nonLeasedManager = await SessionManager.open(otherSeed.sessionFile, sessionDir, undefined, {
				suppressBreadcrumb: true,
			});
			try {
				const nonLeasedCtx = {
					...ctx,
					sessionManager: nonLeasedManager,
					session: {
						newSession: async () => {
							await nonLeasedManager.newSession();
							return true;
						},
						switchSession: async (targetPath: string) => {
							await nonLeasedManager.setSessionFile(targetPath);
							return true;
						},
					},
					showStatus: (message: string) => nonLeasedLog.push(`status ${message}`),
					showError: (message: string) => nonLeasedLog.push(`error ${message}`),
				} as unknown as SelectorControllerContext;
				const nonLeasedController = new SelectorController(nonLeasedCtx);
				await nonLeasedController.handleSessionDeleteCommand();
				expect(nonLeasedLog.some(line => line.includes("already held by another active writer"))).toBe(true);
				expect(nonLeasedLog).not.toContain("status Session deleted");
				expect(await fs.readFile(otherSeed.sessionFile, "utf8")).toContain("seeded reply");
				expect(await fs.readFile(path.join(otherArtifacts, "note.txt"), "utf8")).toBe("keep me");
			} finally {
				await nonLeasedManager.close();
			}

			// 4. TUI /session delete on its own active leased session detaches (releasing its own lease)
			// and deletes cleanly without self-deadlocking.
			await controller.handleSessionDeleteCommand();
			expect(log).toContain("status Session deleted");
			await expect(fs.access(activeSeed.sessionFile)).rejects.toThrow();
			await expect(fs.access(activeArtifacts)).rejects.toThrow();

			// 5. Once external writer closes, CLI picker deletion succeeds cleanly.
			await externalHolder.close();
			expect(await deletePickedSession(otherSeed.sessionFile)).toBe(true);
			await expect(fs.access(otherSeed.sessionFile)).rejects.toThrow();
			await expect(fs.access(otherArtifacts)).rejects.toThrow();
		} finally {
			await externalHolder.close();
			await tuiManager.close();
		}
	}, 15_000);

	it("preserves the current GUI session and its lease when OpenSession fails on a leased target without a live AgentSession", async () => {
		const sessionA = await seedSession();
		const sessionB = await seedSession();
		const guiClient = await connectGuiClient();

		// Open session A in GUI (no live AgentSession yet — only a SessionManager).
		const openA = await guiClient.request(1, { OpenSession: { session: sessionA.sessionId } });
		expect(openA.outcome).toEqual({ RequestSucceeded: { request: 1 } });
		await expect(acquireSessionLease(sessionA.sessionFile)).rejects.toThrow(SessionLeaseError);

		// Another writer holds session B.
		const holderB = await SessionManager.open(sessionB.sessionFile, sessionDir, undefined, {
			suppressBreadcrumb: true,
			writerLease: true,
		});
		try {
			const openB = (await guiClient.request(2, { OpenSession: { session: sessionB.sessionId } })) as {
				outcome: RequestFrame;
			};
			expect(openB.outcome.RequestFailed?.error.message).toContain("already held by another active writer");

			// GUI must STILL hold session A's lease instead of leaving the client with no session.
			await expect(acquireSessionLease(sessionA.sessionFile)).rejects.toThrow(SessionLeaseError);
		} finally {
			await holderB.close();
		}
	});

	it("fails explicitly on --continue when the recent session is leased, while autoResume falls back cleanly to a fresh session", async () => {
		const { sessionFile } = await seedSession();
		const holder = await SessionManager.open(sessionFile, sessionDir, undefined, {
			suppressBreadcrumb: true,
			writerLease: true,
		});
		const autoResumeSettings = {
			get: (key: string) => (key === "autoResume" ? true : undefined),
		} as unknown as Settings;
		try {
			// Explicit --continue must fail loudly with SessionLeaseError.
			const continueArgs: Args = {
				continue: true,
				sessionDir,
				messages: [],
				fileArgs: [],
				unknownFlags: new Map(),
				unrecognizedFlags: [],
			};
			await expect(createSessionManager(continueArgs, tempDir, autoResumeSettings)).rejects.toThrow(
				SessionLeaseError,
			);

			// Implicit autoResume (second terminal opened in same project with no --continue flag)
			// must cleanly start a fresh session (returning undefined) without mutating the leased one.
			const bareArgs: Args = {
				messages: [],
				fileArgs: [],
				unknownFlags: new Map(),
				unrecognizedFlags: [],
			};
			const resolved = await createSessionManager(bareArgs, tempDir, autoResumeSettings);
			expect(resolved).toBeUndefined();
			expect(bareArgs.continue).toBeUndefined();
			await expect(acquireSessionLease(sessionFile)).rejects.toThrow(SessionLeaseError);
		} finally {
			await holder.close();
		}
	});
});
