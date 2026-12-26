import { afterEach, describe, expect, it, vi } from "bun:test";
import { AuthStorage } from "@veyyon/ai/auth-storage";
import { ModelRegistry } from "@veyyon/coding-agent/config/model-registry";
import { Settings } from "@veyyon/coding-agent/config/settings";
import { AgentLifecycleManager } from "@veyyon/coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@veyyon/coding-agent/registry/agent-registry";
import * as sdk from "@veyyon/coding-agent/sdk";
import type { AgentSession } from "@veyyon/coding-agent/session/agent-session";
import { TaskTool } from "@veyyon/coding-agent/task";
import * as discovery from "@veyyon/coding-agent/task/discovery";
import { runSubagentFollowUpTurn } from "@veyyon/coding-agent/task/executor";
import { createAgentRunMonitor, PHASE_WATCHDOG_LIMITS_MS } from "@veyyon/coding-agent/task/run-monitor";
import type { AgentDefinition, TaskParams } from "@veyyon/coding-agent/task/types";
import * as gitUtils from "@veyyon/coding-agent/utils/git";
import { TempDir } from "@veyyon/utils";
import {
	createAssistantStopMessage,
	createMockSession,
	createMockSessionHandle,
	createSessionResult,
	yieldSuccessEvent,
} from "../helpers/agent-session";
import { useIsolatedAgentDir } from "../helpers/isolated-agent-dir";
import { makeToolSession } from "../helpers/tool-session";

useIsolatedAgentDir();

const definition: AgentDefinition = {
	name: "task",
	description: "Work",
	systemPrompt: "Work",
	source: "bundled",
};
const assignment = "Continue the stalled slice safely.";
const modelSelector = "openai/gpt-4o-mini";

async function flushAsync(): Promise<void> {
	for (let index = 0; index < 8; index++) await Promise.resolve();
}

async function advanceTimersAndFlush(durationMs: number): Promise<void> {
	vi.advanceTimersByTime(durationMs);
	await flushAsync();
}

function enforceCancellationFence(session: AgentSession): void {
	let fenced = false;
	const originalPrompt = session.prompt.bind(session);
	Object.defineProperty(session, "isTurnsFencedForCancellation", {
		get: () => fenced,
		configurable: true,
	});
	session.fenceTurnsForCancellation = () => {
		fenced = true;
	};
	session.prompt = async (text, options) => {
		if (fenced) throw new Error("Session cancellation requested.");
		return await originalPrompt(text, options);
	};
}

describe("stall-aborted predecessor checkpoint acknowledgement (Refs #1329)", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	async function createTaskHarness(dir: TempDir) {
		const auth = await AuthStorage.create(dir.join("auth.db"));
		auth.setRuntimeApiKey("openai", "test-key");
		auth.setRuntimeApiKey("mock", "test-key");
		const modelRegistry = new ModelRegistry(auth, dir.join("models.yml"));
		const settings = Settings.isolated({
			"async.enabled": false,
			"agent.batch": false,
			"agent.isolation.mode": "none",
			"agent.maxRuntimeMs": 0,
			"agent.agents": { task: { enabled: true } },
		});
		vi.spyOn(discovery, "discoverAgents").mockResolvedValue({ agents: [definition], projectAgentsDir: null });
		vi.spyOn(gitUtils, "githubOriginRepository").mockResolvedValue(undefined);
		const task = await TaskTool.create(
			makeToolSession({
				cwd: dir.path(),
				hasUI: false,
				settings,
				modelRegistry,
				getSessionFile: () => dir.join("parent.jsonl"),
				getSessionSpawns: () => "*",
				getModelString: () => modelSelector,
				getActiveModelString: () => modelSelector,
			}),
		);
		return { auth, task };
	}

	it("acknowledges a setup stall before session activation and admits successorOf", async () => {
		using dir = TempDir.createSync("stall-setup-successor-");
		const { auth, task } = await createTaskHarness(dir);
		const createStarted = Promise.withResolvers<void>();
		const createGate = Promise.withResolvers<void>();
		const lateHandle = createMockSessionHandle(() => {});
		const successorPrompts: string[] = [];

		vi.spyOn(sdk, "createAgentSession").mockImplementation(async options => {
			if (options?.agentId === "Original") {
				createStarted.resolve();
				await createGate.promise;
				return createSessionResult(lateHandle.session);
			}
			return createSessionResult(
				createMockSession(({ text, emit }) => {
					successorPrompts.push(text);
					emit(yieldSuccessEvent({ continued: true }, "tool-successor-yield"));
				}),
			);
		});

		try {
			vi.useFakeTimers();
			const stalledRun = task.execute("Original", {
				agent: "task",
				name: "Original",
				task: assignment,
			} as TaskParams);
			await Promise.race([
				createStarted.promise,
				stalledRun.then(res => {
					throw new Error(`Original exited before createAgentSession: ${JSON.stringify(res.content)}`);
				}),
			]);
			await advanceTimersAndFlush(PHASE_WATCHDOG_LIMITS_MS["session-initializing"] + 1);
			const stalledResult = await stalledRun;
			vi.useRealTimers();

			const predecessorSingle = stalledResult.details?.results[0];
			expect(predecessorSingle?.terminalOutcome).toBe("stalled");
			expect(predecessorSingle?.aborted).toBe(true);
			expect(predecessorSingle?.cancellationAcknowledged).toBe(true);
			const predecessorId = predecessorSingle!.id;

			const successorResult = await task.execute("Successor", {
				agent: "task",
				name: "Successor",
				task: assignment,
				successorOf: predecessorId,
			} as TaskParams);
			expect(successorResult.isError).not.toBe(true);
			expect(successorPrompts).toHaveLength(1);
			expect(successorPrompts[0]).toContain(predecessorId);

			createGate.resolve();
			await flushAsync();
			expect(lateHandle.disposeCalls()).toBe(1);
			expect(lateHandle.prompts).toHaveLength(0);
		} finally {
			createGate.resolve();
			auth.close();
		}
	});

	it("aborts a session attached after a stall abort already fired and settles cleanup", async () => {
		const monitor = createAgentRunMonitor({
			index: 0,
			id: "race-attach",
			agent: definition,
			task: assignment,
			softRequestBudget: 0,
			softRequestBudgetNotice: false,
			maxRuntimeMs: 0,
		});
		let abortCount = 0;
		const sessionState = {
			isStreaming: true,
			abort: async () => {
				abortCount += 1;
				sessionState.isStreaming = false;
			},
		};
		const session = sessionState as unknown as AgentSession;

		try {
			expect(monitor.hadActiveSession()).toBe(false);
			monitor.requestAbort("stalled");
			expect(monitor.abortSignal.aborted).toBe(true);
			expect(monitor.abortCleanupSettled()).toBe(false);

			monitor.setActiveSession(session);
			expect(monitor.hadActiveSession()).toBe(true);
			await monitor.waitForActiveSessionAbort();
			expect(abortCount).toBe(1);
			expect(sessionState.isStreaming).toBe(false);
			expect(monitor.abortCleanupSettled()).toBe(true);
		} finally {
			monitor.finish();
		}
	});

	it("does not acknowledge abort cleanup if session.abort resolves while still streaming", async () => {
		const monitor = createAgentRunMonitor({
			index: 0,
			id: "still-streaming",
			agent: definition,
			task: assignment,
			softRequestBudget: 0,
			softRequestBudgetNotice: false,
			maxRuntimeMs: 0,
		});
		const session = {
			isStreaming: true,
			abort: async () => {},
		} as unknown as AgentSession;

		try {
			monitor.setActiveSession(session);
			monitor.requestAbort("stalled");
			await monitor.waitForActiveSessionAbort();
			expect(monitor.abortCleanupSettled()).toBe(false);
			expect(monitor.prepareStallRecovery()).toBe(false);
		} finally {
			monitor.finish();
		}
	});

	it("settles abort cleanup and admits successorOf when stall recovery ends with an aborted turn", async () => {
		using dir = TempDir.createSync("stall-recovery-aborted-successor-");
		const { auth, task } = await createTaskHarness(dir);
		const firstPrompt = Promise.withResolvers<void>();
		const successorPrompts: string[] = [];

		const handle = createMockSessionHandle(
			({ promptIndex, pushTurn }) => {
				if (promptIndex === 1) {
					firstPrompt.resolve();
					return;
				}
				pushTurn(createAssistantStopMessage("Provider aborted recovery turn.", "aborted"));
			},
			{ hangUntilAbort: true },
		);
		enforceCancellationFence(handle.session);

		vi.spyOn(sdk, "createAgentSession").mockImplementation(async options => {
			if (options?.agentId === "Original") {
				return createSessionResult(handle.session);
			}
			return createSessionResult(
				createMockSession(({ text, emit }) => {
					successorPrompts.push(text);
					emit(yieldSuccessEvent({ continued: true }, "tool-successor-yield"));
				}),
			);
		});

		try {
			vi.useFakeTimers();
			const stalledRun = task.execute("Original", {
				agent: "task",
				name: "Original",
				task: assignment,
			} as TaskParams);
			await Promise.race([
				firstPrompt.promise,
				stalledRun.then(res => {
					throw new Error(`Original exited before prompt: ${JSON.stringify(res.content)}`);
				}),
			]);
			await advanceTimersAndFlush(PHASE_WATCHDOG_LIMITS_MS.startup + 1);
			const stalledResult = await stalledRun;
			vi.useRealTimers();

			const predecessorSingle = stalledResult.details?.results[0];
			expect(handle.prompts.length).toBeGreaterThanOrEqual(2);
			expect(handle.prompts[1]?.text).toContain("Continue the same assignment from your existing session state.");
			expect(handle.session.isTurnsFencedForCancellation).toBe(true);
			await expect(handle.session.prompt("late turn")).rejects.toThrow("Session cancellation requested.");
			expect(handle.disposeCalls()).toBe(1);
			expect(predecessorSingle?.aborted).toBe(true);
			expect(predecessorSingle?.cancellationAcknowledged).toBe(true);
			const predecessorId = predecessorSingle!.id;

			const successorResult = await task.execute("Successor", {
				agent: "task",
				name: "Successor",
				task: assignment,
				successorOf: predecessorId,
			} as TaskParams);
			expect(successorResult.isError).not.toBe(true);
			expect(successorPrompts).toHaveLength(1);
			expect(successorPrompts[0]).toContain(predecessorId);
		} finally {
			auth.close();
		}
	});

	it("refuses successorOf when a stalled predecessor never settles abort cleanup", async () => {
		using dir = TempDir.createSync("stall-unsettled-successor-");
		const { auth, task } = await createTaskHarness(dir);
		const firstPrompt = Promise.withResolvers<void>();
		const abortStarted = Promise.withResolvers<void>();
		const abortPending = Promise.withResolvers<void>();
		let successorStarted = false;

		const handle = createMockSessionHandle(
			({ promptIndex }) => {
				if (promptIndex === 1) firstPrompt.resolve();
			},
			{ hangUntilAbort: true },
		);
		handle.session.abort = async () => {
			abortStarted.resolve();
			await abortPending.promise;
		};

		vi.spyOn(sdk, "createAgentSession").mockImplementation(async options => {
			if (options?.agentId === "Original") {
				return createSessionResult(handle.session);
			}
			successorStarted = true;
			return createSessionResult(createMockSession(() => {}));
		});

		try {
			vi.useFakeTimers();
			const stalledRun = task.execute("Original", {
				agent: "task",
				name: "Original",
				task: assignment,
			} as TaskParams);
			await Promise.race([
				firstPrompt.promise,
				stalledRun.then(res => {
					throw new Error(`Original exited before prompt: ${JSON.stringify(res.content)}`);
				}),
			]);
			await advanceTimersAndFlush(PHASE_WATCHDOG_LIMITS_MS.startup + 1);
			await abortStarted.promise;
			await advanceTimersAndFlush(5_001);
			await advanceTimersAndFlush(5_001);
			const stalledResult = await stalledRun;
			vi.useRealTimers();

			const predecessorSingle = stalledResult.details?.results[0];
			expect(predecessorSingle?.terminalOutcome).toBe("stalled");
			expect(predecessorSingle?.cancellationAcknowledged).toBe(false);
			const predecessorId = predecessorSingle!.id;

			const refused = await task.execute("Successor", {
				agent: "task",
				name: "Successor",
				task: assignment,
				successorOf: predecessorId,
			} as TaskParams);
			expect(refused.isError).toBe(true);
			expect(JSON.stringify(refused.content)).toContain("successor-checkpoint-unavailable");
			expect(successorStarted).toBe(false);
		} finally {
			abortPending.resolve();
			auth.close();
		}
	});

	it("does not fence a session after a normal successful yield so follow-up turns succeed", async () => {
		using dir = TempDir.createSync("yield-followup-unfenced-");
		const { auth, task } = await createTaskHarness(dir);
		const handle = createMockSessionHandle(({ promptIndex, emit }) => {
			if (promptIndex === 1) {
				emit(yieldSuccessEvent({ phase: "initial" }, "tool-yield-1"));
				return;
			}
			emit(yieldSuccessEvent({ phase: "follow-up" }, "tool-yield-2"));
		});
		enforceCancellationFence(handle.session);

		vi.spyOn(sdk, "createAgentSession").mockImplementation(async (options = {}) => {
			const id = options.agentId ?? "Worker";
			const sessionFile = options.sessionManager?.getSessionFile() ?? null;
			const registry = AgentRegistry.global();
			if (!registry.get(id)) {
				registry.register({ id, displayName: id, kind: "sub", session: null, sessionFile, status: "running" });
			}
			registry.attachSession(id, handle.session, sessionFile);
			return createSessionResult(handle.session);
		});

		try {
			const initialResult = await task.execute("Worker", {
				agent: "task",
				name: "Worker",
				task: assignment,
			} as TaskParams);
			const initialSingle = initialResult.details?.results[0];
			expect(initialSingle?.exitCode).toBe(0);
			expect(initialSingle?.aborted).toBe(false);
			expect(initialSingle?.terminalOutcome).toBe("completed");
			expect(handle.session.isTurnsFencedForCancellation).toBe(false);
			expect(handle.disposeCalls()).toBe(0);
			expect(AgentRegistry.global().get(initialSingle!.id)?.status).toBe("idle");

			const followUpResult = await runSubagentFollowUpTurn({
				id: initialSingle!.id,
				agent: definition,
				message: "Follow-up assignment.",
			});
			expect(followUpResult.exitCode).toBe(0);
			expect(followUpResult.aborted).toBe(false);
			expect(followUpResult.terminalOutcome).toBe("completed");
			expect(followUpResult.error).toBeUndefined();
			expect(followUpResult.output).toContain("follow-up");
			expect(handle.prompts).toHaveLength(2);
			expect(handle.prompts[1]?.text).toBe("Follow-up assignment.");
			expect(handle.session.isTurnsFencedForCancellation).toBe(false);
		} finally {
			auth.close();
		}
	});
});
