import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Agent, type AgentMessage } from "@veyyon/agent-core";
import type { AssistantMessage } from "@veyyon/ai";
import { AuthStorage } from "@veyyon/ai/auth-storage";
import { createMockModel, type MockModel, type MockResponse } from "@veyyon/ai/providers/mock";
import { emptyUsage } from "@veyyon/catalog/models";
import { ModelRegistry } from "@veyyon/coding-agent/config/model-registry";
import { type SettingPath, Settings } from "@veyyon/coding-agent/config/settings";
import { AgentSession } from "@veyyon/coding-agent/session/agent-session";
import type { AgentSessionEvent } from "@veyyon/coding-agent/session/agent-session-types";
import { convertToLlm } from "@veyyon/coding-agent/session/messages";
import {
	EMPTY_STOP_MAX_RETRIES,
	type EmptyStopOutcome,
	StopRetries,
	type StopRetriesAgent,
} from "@veyyon/coding-agent/session/runtime/stop-retries";
import { StopSettlement } from "@veyyon/coding-agent/session/runtime/stop-settlement";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import { TempDir } from "@veyyon/utils";

class ContextAgent implements StopRetriesAgent {
	readonly state: { messages: AgentMessage[] } = { messages: [] };
	appendMessage(message: AgentMessage): void {
		this.state.messages.push(message);
	}
	replaceMessages(messages: AgentMessage[]): void {
		this.state.messages = messages;
	}
	drop(message: AgentMessage): void {
		this.state.messages = this.state.messages.filter(kept => kept !== message);
	}
}

let clock = 1_000;
function assistant(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "openai",
		model: "test-model",
		usage: emptyUsage(),
		stopReason,
		timestamp: clock++,
	};
}

interface SettlementHarness {
	readonly agent: ContextAgent;
	readonly stopRetries: StopRetries;
	readonly settlement: StopSettlement;
	readonly calls: string[];
	readonly caps: { attempts: number; finalError: string }[];
	readonly scheduled: number;
	rewindReturn: boolean;
	planModeReturn: boolean;
	todoReturn: boolean;
}

function createSettlementHarness(options?: {
	rewindReturn?: boolean;
	planModeReturn?: boolean;
	todoReturn?: boolean;
}): SettlementHarness {
	const agent = new ContextAgent();
	const store = SessionManager.inMemory("/repo");
	const calls: string[] = [];
	const caps: { attempts: number; finalError: string }[] = [];
	let scheduledCount = 0;

	const stopRetries = new StopRetries({
		agent,
		sessionStore: store,
		unexpectedStopDetection: () => false,
		classifyUnexpectedStop: async () => undefined,
		promptGeneration: () => 1,
		scheduleAgentContinue: () => {
			scheduledCount++;
			calls.push("empty-stop-retry");
		},
		discardAssistantTurn: message => {
			agent.drop(message);
		},
		dropPersistedAssistantTurn: async message => {
			agent.drop(message);
		},
		removeAssistantFromActiveContext: message => {
			agent.drop(message);
		},
		endAnnouncedContinuationWait: async () => {},
		failAtEmptyStopCap: async (attempts, finalError) => {
			caps.push({ attempts, finalError });
		},
	});

	const state = {
		rewindReturn: options?.rewindReturn ?? false,
		planModeReturn: options?.planModeReturn ?? false,
		todoReturn: options?.todoReturn ?? false,
	};

	const settlement = new StopSettlement({
		yields: {
			clear: () => {},
			endedWithYield: () => false,
			findYieldMessage: () => undefined,
			terminationPending: false,
		},
		persistence: {
			waitFor: async () => {},
		},
		handoff: {
			takeMaintenanceSkip: () => false,
		},
		contextCheck: {
			check: async () => ({ continuationScheduled: false }),
		},
		stopRetries,
		retry: {
			recoverFailedTurn: async () => false,
			resolve: () => {},
		},
		finalize: {
			rewindBeforeYield: () => {
				calls.push("rewind");
				return state.rewindReturn;
			},
			verificationBeforeFinalize: () => {
				calls.push("verification");
				return false;
			},
			codeReviewBeforeFinalize: () => {
				calls.push("code-review");
				return false;
			},
		},
		planMode: {
			enforceDecisionAtSettle: async () => {
				calls.push("plan-mode");
				return state.planModeReturn;
			},
		},
		todo: {
			checkCompletionAtSettle: async () => {
				calls.push("todo");
				return state.todoReturn;
			},
		},
		ownedJobs: {
			hasPendingWake: () => false,
		},
		stopHook: {
			run: async () => {
				calls.push("session-stop");
			},
		},
		goalMode: () => undefined,
		forgetCredentials: async () => {},
		dropFromActiveContext: message => {
			agent.drop(message);
		},
	});

	return {
		agent,
		stopRetries,
		settlement,
		calls,
		caps,
		get scheduled() {
			return scheduledCount;
		},
		get rewindReturn() {
			return state.rewindReturn;
		},
		set rewindReturn(value: boolean) {
			state.rewindReturn = value;
		},
		get planModeReturn() {
			return state.planModeReturn;
		},
		set planModeReturn(value: boolean) {
			state.planModeReturn = value;
		},
		get todoReturn() {
			return state.todoReturn;
		},
		set todoReturn(value: boolean) {
			state.todoReturn = value;
		},
	};
}

type SessionHarness = {
	session: AgentSession;
	authStorage: AuthStorage;
	tempDir: TempDir;
	mock: MockModel;
};

const activeHarnesses: SessionHarness[] = [];

async function createSessionHarness(
	responses: MockResponse[],
	settingsOverrides: Partial<Record<SettingPath, unknown>> = {},
): Promise<SessionHarness> {
	const tempDir = TempDir.createSync("@veyyon-empty-stop-cap-");
	const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
	authStorage.setRuntimeApiKey("mock", "test-key");

	const mock = createMockModel({ responses });
	const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"retry.enabled": false,
		"todo.enabled": true,
		"todo.eager": "default",
		"todo.reminders": true,
		"todo.reminderLimit": 3,
		...settingsOverrides,
	});
	settings.setDefaultModel(`${mock.provider}/${mock.id}`);

	const sessionManager = SessionManager.inMemory(tempDir.path());
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: {
			model: mock,
			systemPrompt: ["Test"],
			tools: [],
			messages: [],
		},
		convertToLlm,
		streamFn: mock.stream,
	});

	const session = new AgentSession({
		agent,
		sessionManager,
		settings,
		modelRegistry,
		toolRegistry: new Map(),
	});
	const harness = { session, authStorage, tempDir, mock };
	activeHarnesses.push(harness);
	return harness;
}

function emptyStop(): MockResponse {
	return {
		content: [],
		stopReason: "stop",
		usage: { output: 1, cacheRead: 100 },
	};
}

async function expectPromptCompletes(prompt: Promise<boolean>): Promise<void> {
	await Promise.race([
		prompt,
		delay(1_000).then(() => {
			throw new Error("Expected session prompt to settle after empty-stop retry cap");
		}),
	]);
}

afterEach(async () => {
	for (const harness of activeHarnesses.splice(0)) {
		await harness.session.dispose();
		harness.authStorage.close();
		harness.tempDir.removeSync();
	}
});

describe("StopRetries.onEmptyStop outcomes", () => {
	it.each(["stop", "toolUse"] as const)(
		"returns continue until the cap and terminal when %s empty stops exhaust retries",
		async stopReason => {
			const h = createSettlementHarness();
			const outcomes: EmptyStopOutcome[] = [];
			for (let attempt = 0; attempt <= EMPTY_STOP_MAX_RETRIES; attempt++) {
				const message = assistant([], stopReason);
				h.agent.appendMessage(message);
				outcomes.push(await h.stopRetries.onEmptyStop(message));
			}

			expect(outcomes).toEqual(["continue", "continue", "continue", "terminal"]);
			expect(h.caps).toEqual([
				{
					attempts: EMPTY_STOP_MAX_RETRIES,
					finalError: "Assistant returned empty stop after retry cap (openai/test-model)",
				},
			]);
		},
	);

	it("returns none for non-empty stops and accepted terminal empty stops", async () => {
		const h = createSettlementHarness();
		const nonEmpty = assistant([{ type: "text", text: "Done." }], "stop");
		expect(await h.stopRetries.onEmptyStop(nonEmpty)).toBe("none");

		h.stopRetries.acceptTerminalEmptyStop = true;
		const accepted = assistant([], "stop");
		h.agent.appendMessage(accepted);
		expect(await h.stopRetries.onEmptyStop(accepted)).toBe("none");
	});
});

describe("StopSettlement empty-stop cap gating", () => {
	it.each(["stop", "toolUse"] as const)(
		"skips rewind, plan-mode, and todo settle reminders once %s empty-stop retries hit the cap, while running session_stop",
		async stopReason => {
			const h = createSettlementHarness({
				rewindReturn: true,
				planModeReturn: true,
				todoReturn: true,
			});

			for (let attempt = 1; attempt <= EMPTY_STOP_MAX_RETRIES; attempt++) {
				const retryMsg = assistant([], stopReason);
				h.agent.appendMessage(retryMsg);
				await h.settlement.run([retryMsg]);
			}
			expect(h.calls).toEqual(["empty-stop-retry", "empty-stop-retry", "empty-stop-retry"]);

			h.calls.length = 0;
			const cappedMsg = assistant([], stopReason);
			h.agent.appendMessage(cappedMsg);
			await h.settlement.run([cappedMsg]);

			expect(h.scheduled).toBe(EMPTY_STOP_MAX_RETRIES);
			expect(h.caps).toHaveLength(1);
			expect(h.calls).not.toContain("rewind");
			expect(h.calls).not.toContain("plan-mode");
			expect(h.calls).not.toContain("todo");
			expect(h.calls).toContain("session-stop");
		},
	);

	it("still runs rewind, plan-mode, and todo settle reminders for normal non-empty stop turns", async () => {
		const rewindHarness = createSettlementHarness({ rewindReturn: true, planModeReturn: true, todoReturn: true });
		const normalRewind = assistant([{ type: "text", text: "Finished work." }], "stop");
		await rewindHarness.settlement.run([normalRewind]);
		expect(rewindHarness.calls).toEqual(["rewind"]);

		const planHarness = createSettlementHarness({ rewindReturn: false, planModeReturn: true, todoReturn: true });
		const normalPlan = assistant([{ type: "text", text: "Finished planning." }], "stop");
		await planHarness.settlement.run([normalPlan]);
		expect(planHarness.calls).toEqual(["rewind", "plan-mode"]);

		const todoHarness = createSettlementHarness({ rewindReturn: false, planModeReturn: false, todoReturn: true });
		const normalTodo = assistant([{ type: "text", text: "Finished step." }], "stop");
		await todoHarness.settlement.run([normalTodo]);
		expect(todoHarness.calls).toEqual(["rewind", "plan-mode", "todo"]);
	});

	it("runs settle reminders again on a later non-empty stop after a prior capped empty-stop cycle", async () => {
		const h = createSettlementHarness({ rewindReturn: false, planModeReturn: false, todoReturn: true });

		for (let attempt = 0; attempt <= EMPTY_STOP_MAX_RETRIES; attempt++) {
			const msg = assistant([], "stop");
			h.agent.appendMessage(msg);
			await h.settlement.run([msg]);
		}
		expect(h.calls).not.toContain("todo");

		h.calls.length = 0;
		const recovered = assistant([{ type: "text", text: "Resumed normally." }], "stop");
		await h.settlement.run([recovered]);
		expect(h.calls).toEqual(["rewind", "plan-mode", "todo"]);
	});
});

describe("AgentSession empty-stop cap and todo settle reminders", () => {
	it("does not revive capped empty responses through pending todo reminders", async () => {
		const { session, mock } = await createSessionHarness([
			emptyStop(),
			emptyStop(),
			emptyStop(),
			emptyStop(),
			{ content: ["Which task should I resume?"], stopReason: "stop" },
		]);
		session.setTodoPhases([
			{ name: "Work", tasks: [{ content: "Finish the pending change", status: "in_progress" }] },
		]);

		const retryEnds: Array<Extract<AgentSessionEvent, { type: "auto_retry_end" }>> = [];
		const todoReminders: Array<Extract<AgentSessionEvent, { type: "todo_reminder" }>> = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_end") retryEnds.push(event);
			if (event.type === "todo_reminder") todoReminders.push(event);
		});

		await expectPromptCompletes(session.prompt("continue the pending task"));
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(4);
		expect(retryEnds).toEqual([expect.objectContaining({ success: false, attempt: 3 })]);
		expect(todoReminders).toEqual([]);

		await session.prompt("I am ready to resume");
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(5);
	});

	it("still sends pending todo reminders for a normal non-empty stop turn", async () => {
		const { session, mock } = await createSessionHarness([
			{ content: ["Stopped before finishing the task."], stopReason: "stop" },
			{ content: ["Continuing the task now."], stopReason: "stop" },
		]);
		session.setTodoPhases([
			{ name: "Work", tasks: [{ content: "Finish the pending change", status: "in_progress" }] },
		]);

		const todoReminders: Array<Extract<AgentSessionEvent, { type: "todo_reminder" }>> = [];
		session.subscribe(event => {
			if (event.type === "todo_reminder") todoReminders.push(event);
		});

		await session.prompt("work on the pending task");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(2);
		expect(todoReminders).toHaveLength(1);
	});
});
