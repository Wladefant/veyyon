/**
 * WHY: tool-call turns and tool results emitted through `AgentSession` are persisted asynchronously
 * behind `MessagePersistence` after `message_end` delivery. Three defects in that path dropped
 * tool-call records from the session transcript:
 *   1. `agent_end` settled without draining `MessagePersistence`, so `prompt()` and `agent_end`
 *      listeners could observe a finished run before its assistant `toolCall` and `toolResult`
 *      entries reached `SessionManager`.
 *   2. `dispose()` started `ExitRecord.close()` and called `SessionManager.close()` without
 *      draining pending `message_end` writes, allowing teardown (or empty-file cleanup) to race
 *      ahead of tool-call persistence and leave false `pendingToolCalls` on `session_exit`.
 *   3. A rejection from `message_end` event delivery released the persistence slot unwritten
 *      instead of persisting the finished message before rethrowing.
 *
 * THE CLASS THIS CLOSES: finished assistant `toolCall` turns or `toolResult` messages lost or
 * misreported as pending because `message_end` delivery was slower than `agent_end` / `dispose()`,
 * or because event notification rejected, or `dispose()` hanging on `agent_end` behind an unsettled
 * `message_end` hook.
 *
 * WHAT IT DOES NOT CATCH: external subprocess runtimes that never execute tools through
 * `AgentSession`, or an OS-level `SIGKILL` before `SessionManager` flushes.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Agent, type AgentEvent } from "@veyyon/agent-core";
import type { AssistantMessage, ToolResultMessage } from "@veyyon/ai";
import { AuthStorage } from "@veyyon/ai/auth-storage";
import { emptyUsage } from "@veyyon/catalog/models";
import { ModelRegistry } from "@veyyon/coding-agent/config/model-registry";
import { Settings } from "@veyyon/coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@veyyon/coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@veyyon/coding-agent/extensibility/extensions/runner";
import { AgentSession } from "@veyyon/coding-agent/session/agent-session";
import { convertToLlm } from "@veyyon/coding-agent/session/messages";
import { EventBus } from "@veyyon/coding-agent/utils/event-bus";
import { SESSION_EXIT_CUSTOM_TYPE, type SessionExitData } from "@veyyon/kernel/session/exit-diagnostics";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import { TempDir } from "@veyyon/utils";
import { requireBundledModel } from "../../../agent/test/helpers";

function makeToolCallAssistant(toolCallId: string, timestamp: number): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id: toolCallId, name: "bash", arguments: { command: "echo hi" } }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: { ...emptyUsage(), input: 10, output: 5, totalTokens: 15 },
		stopReason: "toolUse",
		timestamp,
	};
}

function makeToolResult(toolCallId: string, timestamp: number): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "bash",
		content: [{ type: "text", text: "hi" }],
		isError: false,
		timestamp,
	};
}

describe("a session records pending tool calls before settling or disposing", () => {
	const tempDirs: TempDir[] = [];
	const sessions: AgentSession[] = [];
	const authStorages: AuthStorage[] = [];

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const session of sessions.splice(0)) await session.dispose();
		for (const auth of authStorages.splice(0)) auth.close();
		for (const dir of tempDirs.splice(0)) dir.removeSync();
	});

	async function createSessionWithMessageEndHook(
		onMessageEnd: () => Promise<void> | void,
		options: { persistToDisk?: boolean } = {},
	) {
		const dir = TempDir.createSync("@veyyon-tool-recording-");
		tempDirs.push(dir);
		const authStorage = await AuthStorage.create(path.join(dir.path(), "auth.db"));
		authStorages.push(authStorage);
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(authStorage, path.join(dir.path(), "models.yml"));
		const sessionManager = options.persistToDisk
			? SessionManager.create(dir.path(), dir.path())
			: SessionManager.inMemory(dir.path());
		const extensionRuntime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			pi => {
				pi.on("message_end", async () => {
					await onMessageEnd();
				});
			},
			dir.path(),
			new EventBus(),
			extensionRuntime,
			"message-end-gate",
		);
		const extensionRunner = new ExtensionRunner(
			[extension],
			extensionRuntime,
			dir.path(),
			sessionManager,
			modelRegistry,
		);
		const model = requireBundledModel("anthropic", "claude-sonnet-4-5");
		const agent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			convertToLlm,
		});
		const originalSubscribe = agent.subscribe.bind(agent);
		let capturedAgentListener: ((event: AgentEvent) => unknown) | undefined;
		const subscribeSpy = vi.spyOn(agent, "subscribe").mockImplementation(listener => {
			capturedAgentListener = listener as (event: AgentEvent) => unknown;
			return originalSubscribe(listener);
		});
		const session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry,
			extensionRunner,
		});
		subscribeSpy.mockRestore();
		if (!capturedAgentListener) throw new Error("expected AgentSession to subscribe to Agent");
		const agentListener = capturedAgentListener;
		sessions.push(session);
		return { agent, agentListener, session, sessionManager, extensionRunner };
	}

	it("drains queued assistant toolCall and toolResult writes before agent_end settles", async () => {
		const releaseMessageEnd = Promise.withResolvers<void>();
		const { agent, session, sessionManager } = await createSessionWithMessageEndHook(() => releaseMessageEnd.promise);

		const assistant = makeToolCallAssistant("call-drain-1", 1_000);
		const result = makeToolResult("call-drain-1", 1_001);

		const agentEndObserved = Promise.withResolvers<string[]>();
		session.subscribe(event => {
			if (event.type !== "agent_end") return;
			const roles = sessionManager
				.getBranch()
				.flatMap(entry => (entry.type === "message" ? [entry.message.role] : []));
			agentEndObserved.resolve(roles);
		});

		agent.emitExternalEvent({ type: "message_end", message: assistant });
		agent.emitExternalEvent({
			type: "tool_execution_start",
			toolCallId: "call-drain-1",
			toolName: "bash",
			args: { command: "echo hi" },
		});
		agent.emitExternalEvent({ type: "message_end", message: result });
		agent.emitExternalEvent({ type: "agent_end", messages: [assistant, result] });

		let settledBeforeRelease = false;
		void agentEndObserved.promise.then(() => {
			settledBeforeRelease = true;
		});
		for (let i = 0; i < 10; i++) await Promise.resolve();
		expect(settledBeforeRelease).toBe(false);

		releaseMessageEnd.resolve();
		expect(await agentEndObserved.promise).toEqual(["assistant", "toolResult"]);
	});

	it("drains pending toolCall and toolResult writes before dispose writes session_exit and closes the file", async () => {
		const releaseMessageEnd = Promise.withResolvers<void>();
		const { agent, session, sessionManager } = await createSessionWithMessageEndHook(
			() => releaseMessageEnd.promise,
			{ persistToDisk: true },
		);

		const assistant = makeToolCallAssistant("call-dispose-1", 2_000);
		const result = makeToolResult("call-dispose-1", 2_001);

		agent.emitExternalEvent({ type: "message_end", message: assistant });
		agent.emitExternalEvent({
			type: "tool_execution_start",
			toolCallId: "call-dispose-1",
			toolName: "bash",
			args: { command: "echo hi" },
		});
		agent.emitExternalEvent({ type: "message_end", message: result });

		const disposing = session.dispose();
		for (let i = 0; i < 5; i++) await Promise.resolve();
		releaseMessageEnd.resolve();
		await disposing;

		const sessionFile = sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("expected persisted session file");
		const raw = await fs.readFile(sessionFile, "utf8");
		const entries = raw
			.trim()
			.split("\n")
			.map(line => JSON.parse(line) as Record<string, unknown>);

		const messageRoles = entries
			.filter(entry => entry.type === "message")
			.map(entry => (entry.message as { role?: string }).role);
		expect(messageRoles).toEqual(["assistant", "toolResult"]);

		const exitEntries = entries.filter(
			entry => entry.type === "custom" && entry.customType === SESSION_EXIT_CUSTOM_TYPE,
		);
		expect(exitEntries).toHaveLength(1);
		const exitData = exitEntries[0]?.data as SessionExitData;
		expect(exitData.pendingToolCalls).toBeUndefined();
	});

	it("still persists toolCall and toolResult messages when message_end event delivery rejects", async () => {
		const { agent, session, sessionManager, extensionRunner } = await createSessionWithMessageEndHook(() => {});
		const emit = extensionRunner.emit.bind(extensionRunner);
		vi.spyOn(extensionRunner, "emit").mockImplementation((event, signal) => {
			if (event.type === "message_end") {
				return Promise.reject(new Error("extension event delivery failure"));
			}
			return emit(event, signal);
		});

		const assistant = makeToolCallAssistant("call-reject-1", 3_000);
		const result = makeToolResult("call-reject-1", 3_001);

		agent.emitExternalEvent({ type: "message_end", message: assistant });
		agent.emitExternalEvent({ type: "message_end", message: result });
		await session.dispose();

		const messages = sessionManager.getBranch().flatMap(entry => (entry.type === "message" ? [entry.message] : []));
		expect(messages.map(message => message.role)).toEqual(["assistant", "toolResult"]);
		const assistantMessage = messages[0];
		if (assistantMessage?.role !== "assistant") throw new Error("expected assistant message");
		expect(assistantMessage.content.some(block => block.type === "toolCall" && block.id === "call-reject-1")).toBe(
			true,
		);
		const resultMessage = messages[1];
		if (resultMessage?.role !== "toolResult") throw new Error("expected toolResult message");
		expect(resultMessage.toolCallId).toBe("call-reject-1");
	});

	it("bounds dispose when a message_end hook never resolves", async () => {
		const neverSettles = Promise.withResolvers<void>();
		const { agent, session } = await createSessionWithMessageEndHook(() => neverSettles.promise);

		agent.emitExternalEvent({ type: "message_end", message: makeToolCallAssistant("call-hang-1", 4_000) });

		const startedAt = Date.now();
		await session.dispose({ agentLoopSettleTimeoutMs: 50 });
		const elapsedMs = Date.now() - startedAt;

		expect(elapsedMs).toBeLessThan(1_000);
		neverSettles.resolve();
	});

	it("bounds dispose when a message_end hook never resolves and agent_end has already arrived", async () => {
		const neverSettles = Promise.withResolvers<void>();
		const { agent, session } = await createSessionWithMessageEndHook(() => neverSettles.promise);
		const assistant = makeToolCallAssistant("call-hang-agent-end-1", 5_000);

		agent.emitExternalEvent({ type: "message_end", message: assistant });
		agent.emitExternalEvent({ type: "agent_end", messages: [assistant] });
		for (let i = 0; i < 5; i++) await Promise.resolve();

		const startedAt = Date.now();
		await session.dispose({ agentLoopSettleTimeoutMs: 50 });
		const elapsedMs = Date.now() - startedAt;

		expect(elapsedMs).toBeLessThan(1_000);
		neverSettles.resolve();
	});

	it("preserves undefined event-delivery rejections and combines dual event/persistence failures", async () => {
		const { agentListener, sessionManager, extensionRunner } = await createSessionWithMessageEndHook(() => {});
		const emit = extensionRunner.emit.bind(extensionRunner);
		vi.spyOn(extensionRunner, "emit").mockImplementation((event, signal) => {
			if (event.type === "message_end") {
				return Promise.reject(undefined);
			}
			return emit(event, signal);
		});

		const assistant = makeToolCallAssistant("call-undef-reject-1", 6_000);
		let undefinedRejected = false;
		let undefinedReason: unknown = Symbol("not-caught");
		try {
			await agentListener({ type: "message_end", message: assistant });
		} catch (error) {
			undefinedRejected = true;
			undefinedReason = error;
		}
		expect(undefinedRejected).toBe(true);
		expect(undefinedReason).toBeUndefined();
		const persistedRoles = sessionManager
			.getBranch()
			.flatMap(entry => (entry.type === "message" ? [entry.message.role] : []));
		expect(persistedRoles).toEqual(["assistant"]);

		const eventFailure = new Error("event delivery failed");
		const persistFailure = new Error("session write failed");
		vi.spyOn(extensionRunner, "emit").mockImplementation((event, signal) => {
			if (event.type === "message_end") {
				return Promise.reject(eventFailure);
			}
			return emit(event, signal);
		});
		vi.spyOn(sessionManager, "appendMessage").mockImplementation(() => {
			throw persistFailure;
		});

		const result = makeToolResult("call-undef-reject-1", 6_001);
		let combinedError: unknown;
		try {
			await agentListener({ type: "message_end", message: result });
		} catch (error) {
			combinedError = error;
		}
		expect(combinedError).toBeInstanceOf(AggregateError);
		expect((combinedError as AggregateError).errors).toEqual([eventFailure, persistFailure]);
	});
});
