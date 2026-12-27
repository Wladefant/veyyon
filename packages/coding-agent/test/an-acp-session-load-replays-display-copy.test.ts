/**
 * WHY: ACP `session/load` full history replay streamed raw stored messages straight from
 * `readBranchMessagesForReplay` into client notifications, bypassing `DisplayCopy`. Live turns
 * (`DisplayCopy.streamUpdate` / `DisplayCopy.assistantContent`) and pending-external replay
 * (`AgentSession.buildDisplayMessagesForEntry`) both restore display-permitted secret placeholders
 * first and expand Argot `§handle` tokens second, while withholding non-display secrets and
 * leaving operator-authored text literal. Full `session/load` therefore emitted raw `#HASH#`
 * restorable placeholders and raw `§handle` tokens in replayed assistant prose, thinking, and tool
 * arguments.
 *
 * THE CLASS THIS CLOSES: a replay surface that forgets the canonical display copy, applies the two
 * transforms in the wrong order, leaks a withheld credential into notifications, rewrites literal
 * user/custom text, breaks pending-external once-on-success acknowledgment across display
 * transformation, or emits hidden custom messages.
 *
 * WHAT IT DOES NOT CATCH: cold-payload memory-warming behavior on large Linux transcripts (covered
 * by `acp-agent.test.ts`) and streamed live `message_update` deltas (covered by
 * `argot-stream-event-display.test.ts`).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import type { AgentSideConnection, SessionNotification } from "@agentclientprotocol/sdk";
import { Agent } from "@veyyon/agent-core";
import type { AssistantMessage, Model } from "@veyyon/ai";
import { AuthStorage } from "@veyyon/ai/auth-storage";
import { createMockModel } from "@veyyon/ai/providers/mock";
import { emptyUsage } from "@veyyon/catalog/models";
import { ModelRegistry } from "@veyyon/coding-agent/config/model-registry";
import { Settings } from "@veyyon/coding-agent/config/settings";
import { AcpAgent } from "@veyyon/coding-agent/modes/acp/acp-agent";
import { SecretObfuscator } from "@veyyon/coding-agent/secrets/obfuscator";
import { AgentSession } from "@veyyon/coding-agent/session/agent-session";
import { convertToLlm } from "@veyyon/coding-agent/session/messages";
import { AgentStorage } from "@veyyon/kernel/session/agent-storage";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import { MemorySessionStorage } from "@veyyon/kernel/session/session-storage";
import { setAgentDir, TempDir } from "@veyyon/utils";
import { ArgotSession, type Vocabulary } from "argot";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

const DISPLAY_MATCH = "tok_disp_AbCdEf012345";
const WRAPPED_HANDLE_MATCH = "wrap_ref_0001_§svc";
const WITHHELD_SECRET = "SYNTHETIC_WITHHELD_TOKEN_4815";
const SVC_HANDLE = "§svc";
const SVC_EXPANSION = "the checkout service";
const CFG_HANDLE = "§cfg";
const CFG_EXPANSION = "config/runtime.yml";
const TEST_PLACEHOLDER_KEY = Buffer.alloc(32, 0x42);

interface RealReplayHarness {
	readonly root: TempDir;
	readonly cwd: string;
	readonly agent: AcpAgent;
	readonly sessions: AgentSession[];
	readonly updates: SessionNotification[];
	readonly abortController: AbortController;
	readonly displayPlaceholder: string;
	readonly wrappedHandlePlaceholder: string;
	readonly withheldPlaceholder: string;
	setFailOnUpdate(matcher: ((notification: SessionNotification) => boolean) | undefined, error?: Error): void;
}

function buildObfuscator(): {
	obfuscator: SecretObfuscator;
	displayPlaceholder: string;
	wrappedHandlePlaceholder: string;
	withheldPlaceholder: string;
} {
	const obfuscator = new SecretObfuscator(
		[
			{ type: "regex", origin: "config", content: "tok_disp_[A-Za-z0-9]{12}" },
			{ type: "regex", origin: "config", content: "wrap_ref_[0-9]{4}_§[a-z]+" },
			{ type: "plain", origin: "config", content: WITHHELD_SECRET },
		],
		{ placeholderKey: TEST_PLACEHOLDER_KEY },
	);
	const displayPlaceholder = obfuscator.obfuscate(DISPLAY_MATCH);
	const wrappedHandlePlaceholder = obfuscator.obfuscate(WRAPPED_HANDLE_MATCH);
	const withheldPlaceholder = obfuscator.obfuscate(WITHHELD_SECRET);
	return { obfuscator, displayPlaceholder, wrappedHandlePlaceholder, withheldPlaceholder };
}

function buildArgot(): ArgotSession {
	const vocab: Vocabulary = {
		version: 1,
		sigil: "§",
		handles: new Map([
			["svc", SVC_EXPANSION],
			["cfg", CFG_EXPANSION],
		]),
		meta: new Map(),
	};
	const argot = new ArgotSession();
	argot.loadVocab(vocab);
	return argot;
}

function makeAssistantMessage(model: Model, content: AssistantMessage["content"], timestamp: number): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: { ...emptyUsage(), input: 10, output: 5, totalTokens: 15 },
		stopReason: content.some(block => block.type === "toolCall") ? "toolUse" : "stop",
		timestamp,
	};
}

let registryRoot: TempDir;
let sharedAuthStorage: AuthStorage;
let sharedModelRegistry: ModelRegistry;
let settingsState: SettingsTestState | undefined;
const activeHarnesses: Array<{
	abortController: AbortController;
	sessions: AgentSession[];
	root: TempDir;
}> = [];

beforeAll(async () => {
	registryRoot = await TempDir.create("veyyon-acp-display-registry-");
	sharedAuthStorage = await AuthStorage.create(registryRoot.join("auth.db"));
	sharedAuthStorage.setRuntimeApiKey("mock", "synthetic-test-key");
	sharedModelRegistry = new ModelRegistry(sharedAuthStorage, registryRoot.join("models.yml"));
});

afterAll(async () => {
	sharedAuthStorage.close();
	await registryRoot.remove();
});

beforeEach(() => {
	settingsState = beginSettingsTest();
});

afterEach(async () => {
	const toClean = activeHarnesses.splice(0);
	for (const entry of toClean) {
		entry.abortController.abort();
	}
	await setImmediate();
	for (const entry of toClean) {
		await Promise.allSettled(entry.sessions.map(session => session.dispose()));
	}
	AgentStorage.resetInstance();
	restoreSettingsTestState(settingsState);
	settingsState = undefined;
	for (const entry of toClean) {
		await entry.root.remove();
	}
});

async function createRealReplayHarness(options: { withDisplayCodecs?: boolean } = {}): Promise<RealReplayHarness> {
	const withDisplayCodecs = options.withDisplayCodecs ?? true;
	const root = await TempDir.create("veyyon-acp-display-replay-");
	const agentDir = root.join("agent");
	const cwd = root.join("project");
	await fs.mkdir(agentDir, { recursive: true });
	await fs.mkdir(cwd, { recursive: true });
	setAgentDir(agentDir);
	await Settings.init({ agentDir, inMemory: true });

	const mock = createMockModel({
		handler: () => ({ content: ["Prompt acknowledged."] }),
	});

	const seeded = buildObfuscator();
	const updates: SessionNotification[] = [];
	const sessions: AgentSession[] = [];
	const abortController = new AbortController();
	let failOnUpdate: ((notification: SessionNotification) => boolean) | undefined;
	let failError: Error | undefined;

	const connection = {
		sessionUpdate: async (notification: SessionNotification) => {
			if (failOnUpdate?.(notification)) {
				const err = failError ?? new Error("injected replay delivery failure");
				failOnUpdate = undefined;
				failError = undefined;
				throw err;
			}
			updates.push(notification);
		},
		signal: abortController.signal,
		closed: Promise.withResolvers<void>().promise,
	} as unknown as AgentSideConnection;

	const createSession = async (sessionCwd: string): Promise<AgentSession> => {
		const sessionManager = SessionManager.create(sessionCwd);
		const settings = Settings.isolated({ "compaction.enabled": false, "retry.enabled": false });
		settings.setDefaultModel(`${mock.model.provider}/${mock.model.id}`);
		const agent = new Agent({
			getApiKey: () => "synthetic-test-key",
			initialState: {
				model: mock.model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			convertToLlm,
			streamFn: mock.stream,
		});
		const codecs = withDisplayCodecs ? buildObfuscator() : undefined;
		const session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry: sharedModelRegistry,
			obfuscator: codecs?.obfuscator,
			argot: withDisplayCodecs ? buildArgot() : undefined,
		});
		sessions.push(session);
		return session;
	};

	const agent = new AcpAgent(connection, createSession);
	activeHarnesses.push({ abortController, sessions, root });

	return {
		root,
		cwd,
		agent,
		sessions,
		updates,
		abortController,
		displayPlaceholder: seeded.displayPlaceholder,
		wrappedHandlePlaceholder: seeded.wrappedHandlePlaceholder,
		withheldPlaceholder: seeded.withheldPlaceholder,
		setFailOnUpdate(matcher: ((notification: SessionNotification) => boolean) | undefined, error?: Error) {
			failOnUpdate = matcher;
			failError = error;
		},
	};
}

async function appendOutOfBandEntries(
	file: string,
	cwd: string,
	write: (manager: SessionManager) => void,
): Promise<void> {
	const existing = await fs.readFile(file, "utf8");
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
	await fs.appendFile(file, `${appended.join("\n")}\n`, "utf8");
}

function collectTextChunks(
	updates: readonly SessionNotification[],
	kind: "user_message_chunk" | "agent_message_chunk" | "agent_thought_chunk",
): string[] {
	return updates.flatMap(({ update }) =>
		update.sessionUpdate === kind && update.content.type === "text" ? [update.content.text] : [],
	);
}

describe("ACP session/load full history replay uses canonical display copy", () => {
	it.each(["live", "cold"] as const)(
		"replays expanded display copy across compaction while withholding plain secrets and hidden custom messages (%s)",
		async mode => {
			const harness = await createRealReplayHarness();
			const { sessionId } = await harness.agent.newSession({ cwd: harness.cwd, mcpServers: [] });
			try {
				const original = harness.sessions.at(-1);
				if (!original?.model) throw new Error("Expected initialized ACP session");
				const manager = original.sessionManager;
				const model = original.model;
				const toolCallId = "toolu_display_replay_1";

				manager.appendMessage({
					role: "user",
					content: `Operator literal ${SVC_HANDLE} and ${harness.displayPlaceholder}`,
					timestamp: 1,
				});
				manager.appendMessage(
					makeAssistantMessage(
						model,
						[
							{
								type: "thinking",
								thinking: `Inspecting ${CFG_HANDLE} with ${harness.displayPlaceholder}`,
								thinkingSignature: "sig-unchanged",
							},
							{
								type: "text",
								text: `Early reply on ${SVC_HANDLE} (${harness.displayPlaceholder}, ${harness.wrappedHandlePlaceholder}, ${harness.withheldPlaceholder})`,
							},
							{
								type: "toolCall",
								id: toolCallId,
								name: "bash",
								arguments: {
									command: `check ${CFG_HANDLE} ${harness.displayPlaceholder} ${harness.withheldPlaceholder}`,
								},
							},
						],
						2,
					),
				);
				manager.appendMessage({
					role: "toolResult",
					toolCallId,
					toolName: "bash",
					content: [{ type: "text", text: "ok" }],
					isError: false,
					timestamp: 3,
				});
				manager.appendCustomMessageEntry("early-visible", `EARLY-VISIBLE-LITERAL ${SVC_HANDLE}`, true);
				manager.appendCustomMessageEntry("early-hidden", "EARLY-HIDDEN-CUSTOM", false);
				const tailUserId = manager.appendMessage({
					role: "user",
					content: "TAIL-USER-TURN",
					timestamp: 4,
				});
				manager.appendMessage(
					makeAssistantMessage(
						model,
						[{ type: "text", text: `Tail reply for ${CFG_HANDLE} using ${harness.displayPlaceholder}` }],
						5,
					),
				);
				manager.appendCompaction("COMPACTION-SUMMARY", undefined, tailUserId, 1000);
				manager.appendCustomMessageEntry("late-visible", "LATE-VISIBLE-CUSTOM", true);
				manager.appendCustomMessageEntry("late-hidden", "LATE-HIDDEN-CUSTOM", false);
				manager.appendCustomMessageEntry("late-default", "LATE-DEFAULT-CUSTOM", undefined);
				await manager.ensureOnDisk();
				await manager.flush();
				const file = manager.getSessionFile();
				if (!file) throw new Error("Expected file-backed session");

				if (mode === "cold") {
					await harness.agent.closeSession({ sessionId });
				}

				harness.updates.length = 0;
				await harness.agent.loadSession({ sessionId, cwd: harness.cwd, mcpServers: [] });
				const loaded = harness.sessions.at(-1);
				if (!loaded) throw new Error("Expected loaded session");
				expect(loaded === original).toBe(mode === "live");

				// User and visible custom messages stay literal; hidden custom messages emit nothing.
				expect(collectTextChunks(harness.updates, "user_message_chunk")).toEqual([
					`Operator literal ${SVC_HANDLE} and ${harness.displayPlaceholder}`,
					`EARLY-VISIBLE-LITERAL ${SVC_HANDLE}`,
					"TAIL-USER-TURN",
					"LATE-VISIBLE-CUSTOM",
				]);

				// Assistant prose restores config-regex placeholders FIRST, then expands Argot handles,
				// while keeping withheld plain credentials redacted.
				expect(collectTextChunks(harness.updates, "agent_message_chunk")).toEqual([
					`Early reply on ${SVC_EXPANSION} (${DISPLAY_MATCH}, wrap_ref_0001_${SVC_EXPANSION}, ${harness.withheldPlaceholder})`,
					`Tail reply for ${CFG_EXPANSION} using ${DISPLAY_MATCH}`,
				]);

				// Thinking expands Argot handles but leaves secret placeholders untouched.
				expect(collectTextChunks(harness.updates, "agent_thought_chunk")).toEqual([
					`Inspecting ${CFG_EXPANSION} with ${harness.displayPlaceholder}`,
				]);

				// Tool-call arguments expand for both the start card and the bash completion card,
				// with no duplicate tool_call notifications.
				const toolStarts = harness.updates
					.map(({ update }) => update)
					.filter(update => update.sessionUpdate === "tool_call" && update.toolCallId === toolCallId);
				expect(toolStarts).toHaveLength(1);
				const expectedCommand = `check ${CFG_EXPANSION} ${DISPLAY_MATCH} ${harness.withheldPlaceholder}`;
				expect(toolStarts[0]).toEqual(
					expect.objectContaining({
						sessionUpdate: "tool_call",
						toolCallId,
						rawInput: { command: expectedCommand },
					}),
				);
				const toolEnd = harness.updates
					.map(({ update }) => update)
					.find(
						update =>
							update.sessionUpdate === "tool_call_update" &&
							update.toolCallId === toolCallId &&
							update.status === "completed",
					);
				expect(toolEnd).toEqual(
					expect.objectContaining({
						sessionUpdate: "tool_call_update",
						toolCallId,
						content: expect.arrayContaining([
							expect.objectContaining({
								type: "content",
								content: expect.objectContaining({ type: "text", text: `$ ${expectedCommand}` }),
							}),
						]),
					}),
				);

				// Withheld credentials and hidden custom messages never reach any notification.
				const serializedUpdates = JSON.stringify(harness.updates);
				expect(serializedUpdates).not.toContain(WITHHELD_SECRET);
				expect(serializedUpdates).not.toContain("EARLY-HIDDEN-CUSTOM");
				expect(serializedUpdates).not.toContain("LATE-HIDDEN-CUSTOM");
				expect(serializedUpdates).not.toContain("LATE-DEFAULT-CUSTOM");

				// The persisted transcript on disk keeps its raw placeholders and handles untouched.
				const onDisk = await fs.readFile(file, "utf8");
				expect(onDisk).toContain(SVC_HANDLE);
				expect(onDisk).toContain(CFG_HANDLE);
				expect(onDisk).toContain(harness.displayPlaceholder);
				expect(onDisk).toContain(harness.wrappedHandlePlaceholder);
				expect(onDisk).toContain(harness.withheldPlaceholder);
				expect(onDisk).not.toContain(WITHHELD_SECRET);
			} finally {
				await harness.agent.closeSession({ sessionId });
			}
		},
	);

	it("acknowledges pending external decoded entries once on successful load and keeps them pending after partial failure", async () => {
		const harness = await createRealReplayHarness();
		const { sessionId } = await harness.agent.newSession({ cwd: harness.cwd, mcpServers: [] });
		try {
			const session = harness.sessions.at(-1);
			if (!session?.model) throw new Error("Expected initialized ACP session");
			const model = session.model;

			session.sessionManager.appendMessage({ role: "user", content: "SEED-USER", timestamp: 1 });
			session.sessionManager.appendMessage(
				makeAssistantMessage(model, [{ type: "text", text: "SEED-ASSISTANT" }], 2),
			);
			await session.sessionManager.ensureOnDisk();
			await session.sessionManager.flush();
			const file = session.sessionManager.getSessionFile();
			if (!file) throw new Error("Expected file-backed session");

			// Arm A: external turn appended, loadSession fails on EXT-A-ASSISTANT after EXT-A-USER
			// has already been delivered -> next prompt replays the whole pending turn decoded,
			// catching premature one-by-one acknowledgment.
			await appendOutOfBandEntries(file, harness.cwd, externalA => {
				externalA.appendMessage({ role: "user", content: "EXT-A-USER", timestamp: 3 });
				externalA.appendMessage(
					makeAssistantMessage(
						model,
						[
							{
								type: "text",
								text: `EXT-A-ASSISTANT ${SVC_HANDLE} ${harness.displayPlaceholder} ${harness.withheldPlaceholder}`,
							},
						],
						4,
					),
				);
				externalA.appendCustomMessageEntry("ext-a-visible", "EXT-A-VISIBLE-CUSTOM", true);
				externalA.appendCustomMessageEntry("ext-a-hidden", "EXT-A-HIDDEN-CUSTOM", false);
			});

			harness.updates.length = 0;
			// Fail on the EXT-A-ASSISTANT chunk after EXT-A-USER has already been delivered.
			harness.setFailOnUpdate(
				({ update }) =>
					update.sessionUpdate === "agent_message_chunk" &&
					update.content.type === "text" &&
					update.content.text.includes("EXT-A-ASSISTANT"),
				new Error("mid-replay transport drop"),
			);
			await expect(harness.agent.loadSession({ sessionId, cwd: harness.cwd, mcpServers: [] })).rejects.toThrow(
				"mid-replay transport drop",
			);
			expect(collectTextChunks(harness.updates, "user_message_chunk")).toContain("EXT-A-USER");

			// Next prompt must replay the unacknowledged pending external turn in canonical display copy.
			harness.updates.length = 0;
			harness.setFailOnUpdate(undefined);
			await harness.agent.prompt({ sessionId, prompt: [{ type: "text", text: "After failed load" }] });
			expect(collectTextChunks(harness.updates, "user_message_chunk")).toEqual([
				"EXT-A-USER",
				"EXT-A-VISIBLE-CUSTOM",
			]);
			const armAAgentText = collectTextChunks(harness.updates, "agent_message_chunk");
			expect(armAAgentText).toContain(
				`EXT-A-ASSISTANT ${SVC_EXPANSION} ${DISPLAY_MATCH} ${harness.withheldPlaceholder}`,
			);
			const armASerialized = JSON.stringify(harness.updates);
			expect(armASerialized).not.toContain("EXT-A-HIDDEN-CUSTOM");
			expect(armASerialized).not.toContain(WITHHELD_SECRET);
			expect(armASerialized).not.toContain(SVC_HANDLE);
			expect(armASerialized).not.toContain(harness.displayPlaceholder);

			// Arm B: second external turn appended, loadSession succeeds -> decoded once, not re-sent on next prompt.
			await appendOutOfBandEntries(file, harness.cwd, externalB => {
				externalB.appendMessage({ role: "user", content: "EXT-B-USER", timestamp: 10 });
				externalB.appendMessage(
					makeAssistantMessage(
						model,
						[
							{
								type: "text",
								text: `EXT-B-ASSISTANT ${CFG_HANDLE} ${harness.displayPlaceholder} ${harness.withheldPlaceholder}`,
							},
						],
						11,
					),
				);
				externalB.appendCustomMessageEntry("ext-b-visible", "EXT-B-VISIBLE-CUSTOM", true);
				externalB.appendCustomMessageEntry("ext-b-hidden", "EXT-B-HIDDEN-CUSTOM", false);
			});

			harness.updates.length = 0;
			await harness.agent.loadSession({ sessionId, cwd: harness.cwd, mcpServers: [] });
			const loadAgentChunks = collectTextChunks(harness.updates, "agent_message_chunk");
			const expectedExtB = `EXT-B-ASSISTANT ${CFG_EXPANSION} ${DISPLAY_MATCH} ${harness.withheldPlaceholder}`;
			expect(loadAgentChunks.filter(text => text === expectedExtB)).toHaveLength(1);
			expect(collectTextChunks(harness.updates, "user_message_chunk")).toContain("EXT-B-VISIBLE-CUSTOM");
			const loadSerialized = JSON.stringify(harness.updates);
			expect(loadSerialized).not.toContain("EXT-B-HIDDEN-CUSTOM");
			expect(loadSerialized).not.toContain(WITHHELD_SECRET);
			expect(loadSerialized).not.toContain(CFG_HANDLE);
			expect(loadSerialized).not.toContain(harness.displayPlaceholder);

			// Next prompt must NOT duplicate EXT-B entries acknowledged by the successful load.
			harness.updates.length = 0;
			await harness.agent.prompt({ sessionId, prompt: [{ type: "text", text: "After successful load" }] });
			const promptSerialized = JSON.stringify(harness.updates);
			expect(promptSerialized).not.toContain("EXT-B-USER");
			expect(promptSerialized).not.toContain("EXT-B-ASSISTANT");
			expect(promptSerialized).not.toContain("EXT-B-VISIBLE-CUSTOM");
			expect(promptSerialized).not.toContain("EXT-B-HIDDEN-CUSTOM");
		} finally {
			await harness.agent.closeSession({ sessionId });
		}
	});

	it("leaves stored handles and placeholders untouched when display codecs are inactive", async () => {
		const harness = await createRealReplayHarness({ withDisplayCodecs: false });
		const { sessionId } = await harness.agent.newSession({ cwd: harness.cwd, mcpServers: [] });
		try {
			const session = harness.sessions.at(-1);
			if (!session?.model) throw new Error("Expected initialized ACP session");
			const rawReply = `Unchanged ${SVC_HANDLE} and ${harness.displayPlaceholder}`;
			session.sessionManager.appendMessage(
				makeAssistantMessage(session.model, [{ type: "text", text: rawReply }], 1),
			);
			await session.sessionManager.ensureOnDisk();
			await session.sessionManager.flush();
			await harness.agent.closeSession({ sessionId });

			harness.updates.length = 0;
			await harness.agent.loadSession({ sessionId, cwd: harness.cwd, mcpServers: [] });
			expect(collectTextChunks(harness.updates, "agent_message_chunk")).toEqual([rawReply]);
		} finally {
			await harness.agent.closeSession({ sessionId });
		}
	});
});
