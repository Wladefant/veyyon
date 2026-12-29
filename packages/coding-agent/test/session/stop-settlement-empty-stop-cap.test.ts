import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Agent, type AgentMessage, type AgentTool } from "@veyyon/agent-core";
import type { AssistantMessage } from "@veyyon/ai";
import { AuthStorage } from "@veyyon/ai/auth-storage";
import { createMockModel, type MockModel, type MockResponse } from "@veyyon/ai/providers/mock";
import { emptyUsage } from "@veyyon/catalog/models";
import { ModelRegistry } from "@veyyon/coding-agent/config/model-registry";
import { type SettingPath, Settings } from "@veyyon/coding-agent/config/settings";
import type { GoalModeState } from "@veyyon/coding-agent/goals/state";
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
import { TodoRuntime } from "@veyyon/coding-agent/session/runtime/todo-runtime";
import {
	CODE_REVIEW_REMINDER_TYPE,
	VERIFICATION_EVIDENCE_REMINDER_TYPE,
} from "@veyyon/coding-agent/session/verification-evidence-ledger";
import type { CompactionCheckResult } from "@veyyon/kernel/session/agent-session-compaction-policy";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import { ToolChoiceQueue } from "@veyyon/kernel/session/tool-choice-queue";
import { TempDir } from "@veyyon/utils";
import { type } from "arktype";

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
	verificationReturn: boolean;
	codeReviewReturn: boolean;
	pendingWake: boolean;
	servedToolChoiceLabel: string | undefined;
}

function createSettlementHarness(options?: {
	rewindReturn?: boolean;
	planModeReturn?: boolean;
	todoReturn?: boolean;
	verificationReturn?: boolean;
	codeReviewReturn?: boolean;
	pendingWake?: boolean;
	servedToolChoiceLabel?: string;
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
		verificationReturn: options?.verificationReturn ?? false,
		codeReviewReturn: options?.codeReviewReturn ?? false,
		pendingWake: options?.pendingWake ?? false,
		servedToolChoiceLabel: options?.servedToolChoiceLabel,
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
				return state.verificationReturn;
			},
			codeReviewBeforeFinalize: () => {
				calls.push("code-review");
				return state.codeReviewReturn;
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
		toolChoices: {
			consumeLastServedLabel: () => {
				calls.push("consume-tool-choice-label");
				const label = state.servedToolChoiceLabel;
				state.servedToolChoiceLabel = undefined;
				return label;
			},
		},
		ownedJobs: {
			hasPendingWake: () => state.pendingWake,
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
		get verificationReturn() {
			return state.verificationReturn;
		},
		set verificationReturn(value: boolean) {
			state.verificationReturn = value;
		},
		get codeReviewReturn() {
			return state.codeReviewReturn;
		},
		set codeReviewReturn(value: boolean) {
			state.codeReviewReturn = value;
		},
		get pendingWake() {
			return state.pendingWake;
		},
		set pendingWake(value: boolean) {
			state.pendingWake = value;
		},
		get servedToolChoiceLabel() {
			return state.servedToolChoiceLabel;
		},
		set servedToolChoiceLabel(value: string | undefined) {
			state.servedToolChoiceLabel = value;
		},
	};
}

function activeGoalState(): GoalModeState {
	return {
		enabled: true,
		mode: "active",
		goal: {
			id: "goal-1",
			objective: "Finish pending task",
			status: "active",
			tokensUsed: 0,
			timeUsedSeconds: 0,
			turnsCompleted: 0,
			createdAt: 1,
			updatedAt: 1,
		},
	};
}

function createCompactionLabelHarness(options: { compactionResult: CompactionCheckResult; goalMode?: GoalModeState }) {
	const agent = new ContextAgent();
	const store = SessionManager.inMemory("/repo");
	const toolChoices = new ToolChoiceQueue();
	const caps: { attempts: number; finalError: string }[] = [];
	const todoReminders: Array<Extract<AgentSessionEvent, { type: "todo_reminder" }>> = [];
	let todoContinuations = 0;
	let sessionStops = 0;
	let compactionChecks = 0;
	let compactionResult = options.compactionResult;
	let goalMode = options.goalMode;

	const stopRetries = new StopRetries({
		agent,
		sessionStore: store,
		unexpectedStopDetection: () => false,
		classifyUnexpectedStop: async () => undefined,
		promptGeneration: () => 1,
		scheduleAgentContinue: () => {},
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

	const todo = new TodoRuntime({
		agent,
		sessionStore: store,
		todoSettings: () => ({
			enabled: true,
			reminders: true,
			remindersMax: 3,
			eager: "default",
		}),
		model: () => undefined,
		planModeEnabled: () => false,
		goalModeActive: () => goalMode?.enabled === true && goalMode.goal.status === "active",
		activeToolNames: () => [],
		eagerPreludeContext: () => ({ toolRefs: {}, taskBatch: false }),
		consumeLastServedToolChoiceLabel: () => toolChoices.consumeLastServedLabel(),
		hasPendingAsyncWake: () => false,
		emitSessionEvent: async event => {
			if (event.type === "todo_reminder") todoReminders.push(event);
		},
		scheduleAgentContinue: () => {
			todoContinuations++;
		},
		promptGeneration: () => 1,
	});
	todo.setPhases([{ name: "Work", tasks: [{ content: "Finish the pending change", status: "in_progress" }] }]);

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
			check: async () => {
				compactionChecks++;
				return compactionResult;
			},
		},
		stopRetries,
		retry: {
			recoverFailedTurn: async () => false,
			resolve: () => {},
		},
		finalize: {
			rewindBeforeYield: () => false,
			verificationBeforeFinalize: () => false,
			codeReviewBeforeFinalize: () => false,
		},
		planMode: {
			enforceDecisionAtSettle: async () => false,
		},
		todo,
		toolChoices,
		ownedJobs: {
			hasPendingWake: () => false,
		},
		stopHook: {
			run: async () => {
				sessionStops++;
			},
		},
		goalMode: () => goalMode,
		forgetCredentials: async () => {},
		dropFromActiveContext: message => {
			agent.drop(message);
		},
	});

	return {
		agent,
		toolChoices,
		settlement,
		caps,
		todoReminders,
		get todoContinuations() {
			return todoContinuations;
		},
		get sessionStops() {
			return sessionStops;
		},
		get compactionChecks() {
			return compactionChecks;
		},
		set compactionResult(value: CompactionCheckResult) {
			compactionResult = value;
		},
		set goalMode(value: GoalModeState | undefined) {
			goalMode = value;
		},
	};
}

function stubWriteTool(tempDir: TempDir): AgentTool {
	return {
		name: "write",
		label: "write",
		description: "Write a file",
		parameters: type({ path: "string", content: "string" }),
		execute: async (_toolCallId, params) => {
			const filePath =
				typeof params === "object" && params !== null && "path" in params ? String(params.path) : "a.ts";
			return {
				content: [{ type: "text", text: "written" }],
				details: { resolvedPath: path.join(tempDir.path(), filePath) },
			};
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
	createTools?: (tempDir: TempDir) => AgentTool[],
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

	const tools = createTools ? createTools(tempDir) : [];
	const toolRegistry = new Map<string, AgentTool>(tools.map(tool => [tool.name, tool]));
	const sessionManager = SessionManager.inMemory(tempDir.path());
	let sessionRef: AgentSession | undefined;
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: {
			model: mock,
			systemPrompt: ["Test"],
			tools,
			messages: [],
		},
		convertToLlm,
		streamFn: mock.stream,
		getToolChoice: () => sessionRef?.nextToolChoiceDirective(),
	});

	const session = new AgentSession({
		agent,
		sessionManager,
		settings,
		modelRegistry,
		toolRegistry,
	});
	sessionRef = session;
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
		delay(4_000).then(() => {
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
		"skips rewind, plan-mode, todo, verification, and code-review settle reminders once %s empty-stop retries hit the cap, consumes served forced-tool label, and runs session_stop",
		async stopReason => {
			const h = createSettlementHarness({
				rewindReturn: true,
				planModeReturn: true,
				todoReturn: true,
				verificationReturn: true,
				codeReviewReturn: true,
				servedToolChoiceLabel: "user-force",
			});

			for (let attempt = 1; attempt <= EMPTY_STOP_MAX_RETRIES; attempt++) {
				const retryMsg = assistant([], stopReason);
				h.agent.appendMessage(retryMsg);
				await h.settlement.run([retryMsg]);
			}
			expect(h.calls).toEqual(["empty-stop-retry", "empty-stop-retry", "empty-stop-retry"]);
			expect(h.servedToolChoiceLabel).toBe("user-force");

			h.calls.length = 0;
			const cappedMsg = assistant([], stopReason);
			h.agent.appendMessage(cappedMsg);
			await h.settlement.run([cappedMsg]);

			expect(h.scheduled).toBe(EMPTY_STOP_MAX_RETRIES);
			expect(h.caps).toHaveLength(1);
			expect(h.servedToolChoiceLabel).toBeUndefined();
			expect(h.calls).toEqual(["consume-tool-choice-label", "session-stop"]);
		},
	);

	it("preserves pending-wake deferral on a capped empty stop while still skipping finalization reminders", async () => {
		const h = createSettlementHarness({
			verificationReturn: true,
			codeReviewReturn: true,
			pendingWake: true,
			servedToolChoiceLabel: "user-force",
		});

		for (let attempt = 0; attempt <= EMPTY_STOP_MAX_RETRIES; attempt++) {
			const msg = assistant([], "stop");
			h.agent.appendMessage(msg);
			await h.settlement.run([msg]);
		}

		expect(h.servedToolChoiceLabel).toBeUndefined();
		expect(h.calls).not.toContain("verification");
		expect(h.calls).not.toContain("code-review");
		expect(h.calls).not.toContain("session-stop");
	});

	it("still runs rewind, plan-mode, todo, verification, and code-review settle reminders for normal non-empty stop turns", async () => {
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

		const verifyHarness = createSettlementHarness({ verificationReturn: true, codeReviewReturn: true });
		const normalVerify = assistant([{ type: "text", text: "Finished editing." }], "stop");
		await verifyHarness.settlement.run([normalVerify]);
		expect(verifyHarness.calls).toEqual(["rewind", "plan-mode", "todo", "verification"]);

		const reviewHarness = createSettlementHarness({ verificationReturn: false, codeReviewReturn: true });
		const normalReview = assistant([{ type: "text", text: "Finished editing." }], "stop");
		await reviewHarness.settlement.run([normalReview]);
		expect(reviewHarness.calls).toEqual(["rewind", "plan-mode", "todo", "verification", "code-review"]);
	});

	it("runs settle reminders again on a later non-empty stop after a prior capped empty-stop cycle", async () => {
		const h = createSettlementHarness({
			rewindReturn: false,
			planModeReturn: false,
			todoReturn: true,
			verificationReturn: true,
		});

		for (let attempt = 0; attempt <= EMPTY_STOP_MAX_RETRIES; attempt++) {
			const msg = assistant([], "stop");
			h.agent.appendMessage(msg);
			await h.settlement.run([msg]);
		}
		expect(h.calls).not.toContain("todo");
		expect(h.calls).not.toContain("verification");

		h.calls.length = 0;
		const recovered = assistant([{ type: "text", text: "Resumed normally." }], "stop");
		await h.settlement.run([recovered]);
		expect(h.calls).toEqual(["rewind", "plan-mode", "todo"]);

		h.calls.length = 0;
		h.todoReturn = false;
		const recoveredVerify = assistant([{ type: "text", text: "Ready to finalize." }], "stop");
		await h.settlement.run([recoveredVerify]);
		expect(h.calls).toEqual(["rewind", "plan-mode", "todo", "verification"]);
	});

	it.each([
		["compaction dead-end", { continuationScheduled: false, automaticContinuationBlocked: true }],
		["compaction continuation", { continuationScheduled: true }],
	] as const)(
		"consumes a served user-force label before active-goal %s early-return so the next ordinary turn still emits its todo reminder",
		async (_label, compactionResult) => {
			const h = createCompactionLabelHarness({
				compactionResult,
				goalMode: activeGoalState(),
			});
			h.toolChoices.pushOnce("required", { label: "user-force" });
			expect(h.toolChoices.nextToolChoice()).toBe("required");
			h.toolChoices.resolve();

			for (let attempt = 0; attempt <= EMPTY_STOP_MAX_RETRIES; attempt++) {
				const msg = assistant([], "stop");
				h.agent.appendMessage(msg);
				await h.settlement.run([msg]);
			}

			expect(h.caps).toHaveLength(1);
			expect(h.compactionChecks).toBe(1);
			expect(h.sessionStops).toBe(0);
			expect(h.todoReminders).toEqual([]);
			expect(h.todoContinuations).toBe(0);

			h.goalMode = undefined;
			h.compactionResult = { continuationScheduled: false };
			const ordinaryStop = assistant([{ type: "text", text: "Stopped before finishing the task." }], "stop");
			h.agent.appendMessage(ordinaryStop);
			await h.settlement.run([ordinaryStop]);

			expect(h.todoReminders).toHaveLength(1);
			expect(h.todoContinuations).toBe(1);
			expect(h.toolChoices.consumeLastServedLabel()).toBeUndefined();
		},
	);

	it.each([
		["compaction dead-end", { continuationScheduled: false, automaticContinuationBlocked: true }],
		["compaction continuation", { continuationScheduled: true }],
	] as const)(
		"consumes a served user-force label before bottom %s early-return so the next ordinary turn still emits its todo reminder",
		async (_label, compactionResult) => {
			const h = createCompactionLabelHarness({
				compactionResult,
				goalMode: undefined,
			});
			h.toolChoices.pushOnce("required", { label: "user-force" });
			expect(h.toolChoices.nextToolChoice()).toBe("required");
			h.toolChoices.resolve();

			for (let attempt = 0; attempt <= EMPTY_STOP_MAX_RETRIES; attempt++) {
				const msg = assistant([], "stop");
				h.agent.appendMessage(msg);
				await h.settlement.run([msg]);
			}

			expect(h.caps).toHaveLength(1);
			expect(h.compactionChecks).toBe(1);
			expect(h.sessionStops).toBe(0);
			expect(h.todoReminders).toEqual([]);
			expect(h.todoContinuations).toBe(0);

			h.compactionResult = { continuationScheduled: false };
			const ordinaryStop = assistant([{ type: "text", text: "Stopped before finishing the task." }], "stop");
			h.agent.appendMessage(ordinaryStop);
			await h.settlement.run([ordinaryStop]);

			expect(h.todoReminders).toHaveLength(1);
			expect(h.todoContinuations).toBe(1);
			expect(h.toolChoices.consumeLastServedLabel()).toBeUndefined();
		},
	);

	it.each([
		["active-goal", activeGoalState()],
		["bottom", undefined],
	] as const)(
		"consumes a served user-force label before %s compaction dead-end early-return on an overflow error stop so the next ordinary turn still emits its todo reminder",
		async (_path, goalMode) => {
			const h = createCompactionLabelHarness({
				compactionResult: { continuationScheduled: false, automaticContinuationBlocked: true },
				goalMode,
			});
			h.toolChoices.pushOnce("required", { label: "user-force" });
			expect(h.toolChoices.nextToolChoice()).toBe("required");
			h.toolChoices.resolve();

			const overflowError: AssistantMessage = {
				...assistant([], "error"),
				errorMessage: "prompt is too long: maximum context length exceeded",
			};
			h.agent.appendMessage(overflowError);
			await h.settlement.run([overflowError]);

			expect(h.caps).toEqual([]);
			expect(h.compactionChecks).toBe(1);
			expect(h.sessionStops).toBe(0);
			expect(h.todoReminders).toEqual([]);
			expect(h.todoContinuations).toBe(0);

			h.goalMode = undefined;
			h.compactionResult = { continuationScheduled: false };
			const ordinaryStop = assistant([{ type: "text", text: "Stopped before finishing the task." }], "stop");
			h.agent.appendMessage(ordinaryStop);
			await h.settlement.run([ordinaryStop]);

			expect(h.todoReminders).toHaveLength(1);
			expect(h.todoContinuations).toBe(1);
			expect(h.toolChoices.consumeLastServedLabel()).toBeUndefined();
		},
	);
});

describe("AgentSession empty-stop cap, finalization reminders, and forced-tool label cleanup", () => {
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

	it.each([
		["verify", VERIFICATION_EVIDENCE_REMINDER_TYPE],
		["review", CODE_REVIEW_REMINDER_TYPE],
	] as const)(
		"skips edit.afterEdit=%s finalization reminder after capped empty stops",
		async (afterEdit, reminderType) => {
			const writeCall: MockResponse = {
				content: [
					{
						type: "toolCall",
						id: "call-write-1",
						name: "write",
						arguments: { path: "a.ts", content: "export const x = 1;\n" },
					},
				],
				stopReason: "toolUse",
			};

			const { session, mock } = await createSessionHarness(
				[
					writeCall,
					emptyStop(),
					emptyStop(),
					emptyStop(),
					emptyStop(),
					{ content: ["Should never be scheduled by finalization reminder."], stopReason: "stop" },
				],
				{ "edit.afterEdit": afterEdit, "todo.enabled": false },
				tempDir => [stubWriteTool(tempDir)],
			);
			const retryEnds: Array<Extract<AgentSessionEvent, { type: "auto_retry_end" }>> = [];
			session.subscribe(event => {
				if (event.type === "auto_retry_end") retryEnds.push(event);
			});

			await expectPromptCompletes(session.prompt("edit a.ts"));
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(5);
			expect(retryEnds).toEqual([expect.objectContaining({ success: false, attempt: 3 })]);
			expect(
				session.agent.state.messages.some(
					message => message.role === "custom" && message.customType === reminderType,
				),
			).toBe(false);
		},
	);

	it.each([
		["verify", VERIFICATION_EVIDENCE_REMINDER_TYPE],
		["review", CODE_REVIEW_REMINDER_TYPE],
	] as const)(
		"still runs edit.afterEdit=%s finalization reminder for a normal non-empty stop turn",
		async (afterEdit, reminderType) => {
			const writeCall: MockResponse = {
				content: [
					{
						type: "toolCall",
						id: "call-write-1",
						name: "write",
						arguments: { path: "a.ts", content: "export const x = 1;\n" },
					},
				],
				stopReason: "toolUse",
			};

			const { session, mock } = await createSessionHarness(
				[
					writeCall,
					{ content: ["Finished the edit."], stopReason: "stop" },
					{ content: ["Checked the edit."], stopReason: "stop" },
				],
				{ "edit.afterEdit": afterEdit, "todo.enabled": false },
				tempDir => [stubWriteTool(tempDir)],
			);

			await expectPromptCompletes(session.prompt("edit a.ts"));
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(3);
			expect(
				session.agent.state.messages.some(
					message => message.role === "custom" && message.customType === reminderType,
				),
			).toBe(true);
		},
	);

	it("consumes a served user-force label on a capped empty stop so the next ordinary turn still emits its todo reminder", async () => {
		const { session, mock } = await createSessionHarness([
			emptyStop(),
			emptyStop(),
			emptyStop(),
			emptyStop(),
			{ content: ["Stopped before finishing the task."], stopReason: "stop" },
			{ content: ["Continuing the task now."], stopReason: "stop" },
		]);
		session.setTodoPhases([
			{ name: "Work", tasks: [{ content: "Finish the pending change", status: "in_progress" }] },
		]);
		session.toolChoiceQueue.pushOnce("required", { label: "user-force" });

		const retryEnds: Array<Extract<AgentSessionEvent, { type: "auto_retry_end" }>> = [];
		const todoReminders: Array<Extract<AgentSessionEvent, { type: "todo_reminder" }>> = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_end") retryEnds.push(event);
			if (event.type === "todo_reminder") todoReminders.push(event);
		});

		await expectPromptCompletes(session.prompt("run the forced tool"));
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(4);
		expect(mock.calls[0]?.options?.toolChoice).toBe("required");
		expect(retryEnds).toEqual([expect.objectContaining({ success: false, attempt: 3 })]);
		expect(todoReminders).toEqual([]);

		await expectPromptCompletes(session.prompt("continue with ordinary work"));
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(6);
		expect(todoReminders).toHaveLength(1);
	});
});
