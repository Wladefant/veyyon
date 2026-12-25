/**
 * A pending decision status read after a reminder used to exhaust the
 * unchanged-board guard and end the session while independent work remained.
 * The provider and Telegram are offline; this exercises native turn delivery,
 * journal reopen, and readiness validation, not live model judgment or
 * Telegram transport.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentMessage, type AgentTool } from "@veyyon/agent-core";
import { type Message, z } from "@veyyon/ai";
import { AuthStorage } from "@veyyon/ai/auth-storage";
import { createMockModel, type MockResponse } from "@veyyon/ai/providers/mock";
import { emptyUsage } from "@veyyon/catalog/models";
import { ModelRegistry } from "@veyyon/coding-agent/config/model-registry";
import { Settings } from "@veyyon/coding-agent/config/settings";
import { AgentSession } from "@veyyon/coding-agent/session/agent-session";
import type { AgentSessionEvent } from "@veyyon/coding-agent/session/agent-session-types";
import { convertToLlm } from "@veyyon/coding-agent/session/messages";
import {
	TodoRuntime,
	type TodoRuntimeHost,
	type TodoSettingsSnapshot,
} from "@veyyon/coding-agent/session/runtime/todo-runtime";
import { type TodoPhase, TodoTool } from "@veyyon/coding-agent/tools/agent/todo";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import { TempDir } from "@veyyon/utils";

function call(id: string, name: string, args: Record<string, unknown>): MockResponse {
	return { content: [{ type: "toolCall", id, name, arguments: args }], stopReason: "toolUse" };
}

function multiCall(calls: Array<{ id: string; name: string; args: Record<string, unknown> }>): MockResponse {
	return {
		content: calls.map(entry => ({ type: "toolCall", id: entry.id, name: entry.name, arguments: entry.args })),
		stopReason: "toolUse",
	};
}

const cases = {
	mixed: 6,
	"all held": 5,
	"global stop": 2,
	"read again": 6,
	reconciled: 7,
	"parallel reconciled": 6,
	"single open held": 4,
	"direct question": 4,
	answered: 4,
};

for (const [scenario, expectedTurns] of Object.entries(cases)) {
	it(`a pending decision after the first reminder: ${scenario}`, async () => {
		const dir = TempDir.createSync("decision-settle-");
		const auth = await AuthStorage.create(path.join(dir.path(), "auth.db"));
		auth.setRuntimeApiKey("mock", "test-key");
		const actions: string[] = [];
		const query = z.object({ action: z.string() });
		const question: AgentTool<typeof query> = {
			name: "telegram_question",
			label: "Question",
			description: "Read decision",
			parameters: query,
			async execute(_id, args) {
				actions.push(String(args.action));
				const status = scenario === "answered" && args.action === "get" ? "answered" : "pending";
				return {
					content: [{ type: "text", text: status }],
					details: {
						decision_id: "decision-a",
						status,
						blocking_dependencies: [],
						answer: status === "answered" ? "defer" : null,
					},
				};
			},
		};
		const item = z.object({ item: z.string() });
		const work: AgentTool<typeof item> = {
			name: "record",
			label: "Record",
			description: "Record inventory",
			parameters: item,
			async execute(_id, args) {
				actions.push(String(args.item));
				return { content: [{ type: "text", text: "recorded" }] };
			},
		};
		const report = { content: ["The next migration step requires a decision. I recommend an isolated rehearsal."] };
		const responses: MockResponse[] = [call("ask", question.name, { action: "ask" }), report];
		if (scenario === "parallel reconciled") {
			responses.push(
				multiCall([
					{ id: "get", name: question.name, args: { action: "get" } },
					{ id: "view", name: "todo", args: { op: "view", ready: ["Inventory"] } },
				]),
			);
		} else {
			responses.push(call("get", question.name, { action: "get" }));
		}
		if (scenario === "all held" || scenario === "reconciled")
			responses.push(call("view", "todo", { op: "view", ready: scenario === "all held" ? [] : ["Inventory"] }));
		responses.push(scenario === "direct question" ? { content: ["Which environment should I use?"] } : report);
		if (scenario === "mixed" || scenario === "reconciled" || scenario === "parallel reconciled")
			responses.push(call("inventory", work.name, { item: "inventory" }), report);
		if (scenario === "read again") responses.push(call("repeat", question.name, { action: "get" }), report);
		const model = createMockModel({ responses });
		const settings = Settings.isolated({
			"advisor.enabled": false,
			"compaction.enabled": false,
			"todo.enabled": true,
			"todo.reminders": scenario !== "global stop",
			"retry.enabled": false,
		});
		let session: AgentSession;
		const todo = new TodoTool({
			cwd: dir.path(),
			settings,
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getTodoPhases: () => session.getTodoPhases(),
			setTodoPhases: phases => session.setTodoPhases(phases),
		});
		const tools = [question, work, todo] as AgentTool[];
		let turns = 0;
		const agent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools, messages: [] },
			convertToLlm,
			streamFn: (m, context, options) => {
				turns++;
				return model.stream(m, context, options);
			},
			getApiKey: () => "test-key",
		});
		settings.setDefaultModel(`${model.provider}/${model.id}`);
		session = new AgentSession({
			agent,
			settings,
			sessionManager: SessionManager.inMemory(dir.path()),
			modelRegistry: new ModelRegistry(auth, path.join(dir.path(), "models.yml")),
			toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
		});
		const reminders: string[][] = [];
		session.subscribe(event => {
			if (event.type === "todo_reminder") reminders.push(event.todos.map(row => row.content));
		});
		try {
			const phases: TodoPhase[] =
				scenario === "single open held"
					? [{ name: "Migration", tasks: [{ content: "Rehearsal", status: "in_progress" }] }]
					: [
							{
								name: "Migration",
								tasks: [
									{ content: "Rehearsal", status: "in_progress" },
									{ content: "Cutover after rehearsal", status: "pending" },
								],
							},
							...(scenario === "all held"
								? []
								: [{ name: "Independent", tasks: [{ content: "Inventory", status: "pending" as const }] }]),
						];
			session.setTodoPhases(phases);
			await session.prompt("Check the gate and inventory.");
			await session.waitForIdle();
			const expected = scenario === "global stop" ? ["ask"] : ["ask", "get"];
			if (scenario === "mixed" || scenario === "reconciled" || scenario === "parallel reconciled")
				expected.push("inventory");
			if (scenario === "read again") expected.push("get");
			expect(actions).toEqual(expected);
			expect(turns).toBe(expectedTurns);
			if (scenario === "reconciled" || scenario === "parallel reconciled") {
				expect(reminders.at(-1)).toEqual(["Inventory"]);
			}
			if (scenario === "reconciled" || scenario === "all held") {
				const journal = SessionManager.create(dir.path(), dir.path());
				for (const message of agent.state.messages) {
					if (
						message.role === "user" ||
						message.role === "assistant" ||
						message.role === "developer" ||
						message.role === "toolResult"
					) {
						journal.appendMessage(message);
						if (message.role === "toolResult" && message.toolName === "todo") break;
					}
				}
				await journal.flush();
				const file = journal.getSessionFile();
				if (!file) throw new Error("Missing decision journal");
				const reopened = await SessionManager.open(file, dir.path());
				await session.dispose();
				actions.length = 0;
				reminders.length = 0;
				const resumed = createMockModel({
					responses: [report, call("resume", work.name, { item: "inventory" }), report],
				});
				const resumedAgent = new Agent({
					initialState: { model: resumed, tools, messages: reopened.buildSessionContext().messages },
					convertToLlm,
					streamFn: resumed.stream,
					getApiKey: () => "test-key",
				});
				session = new AgentSession({
					agent: resumedAgent,
					settings,
					sessionManager: reopened,
					modelRegistry: new ModelRegistry(auth, path.join(dir.path(), "models.yml")),
					toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
				});
				session.subscribe(event => {
					if (event.type === "todo_reminder") reminders.push(event.todos.map(row => row.content));
				});
				await resumedAgent.continue();
				await session.waitForIdle();
				expect(reminders).toEqual(scenario === "all held" ? [] : [["Inventory"]]);
				expect(actions).toEqual(scenario === "all held" ? [] : ["inventory"]);
			}
		} finally {
			await session.dispose();
			auth.close();
			dir.removeSync();
		}
	}, 45000);
}

describe("TodoTool readiness assessment validation", () => {
	function makeTool(initialPhases: TodoPhase[]): TodoTool {
		let phases = initialPhases;
		return new TodoTool({
			cwd: "/tmp/todo-ready-validation",
			settings: Settings.isolated(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getTodoPhases: () => phases,
			setTodoPhases: next => {
				phases = next;
			},
		});
	}

	const board: TodoPhase[] = [
		{
			name: "Migration",
			tasks: [
				{ content: "Rehearsal", status: "in_progress" },
				{ content: "Completed prep", status: "completed" },
			],
		},
		{
			name: "Independent",
			tasks: [{ content: "Inventory", status: "pending" }],
		},
	];

	it("rejects ready on non-view operations at the schema", () => {
		const tool = makeTool(board);
		expect(String(tool.parameters({ op: "done", task: "Rehearsal", ready: ["Inventory"] }))).toContain("view");
		expect(String(tool.parameters({ ready: ["Inventory"] }))).toContain("view");
		expect(
			String(
				tool.parameters({
					todos: [{ content: "Rehearsal", status: "pending" }],
					ready: ["Inventory"],
				}),
			),
		).toContain("view");
	});

	it("rejects unknown, non-exact, and terminal task names in ready", async () => {
		const tool = makeTool(board);
		for (const bad of ["Missing task", "inventory", "Completed prep"]) {
			const result = await tool.execute("call-bad", { op: "view", ready: [bad] });
			expect(result.isError).toBe(true);
			expect(result.details?.ready).toBeUndefined();
		}
	});

	it("records deduplicated open tasks and accepts an empty ready list", async () => {
		const tool = makeTool(board);
		const readyResult = await tool.execute("call-ready", {
			op: "view",
			ready: ["Inventory", "Inventory"],
		});
		expect(readyResult.isError).toBeUndefined();
		expect(readyResult.details?.ready).toEqual(["Inventory"]);

		const emptyResult = await tool.execute("call-empty", { op: "view", ready: [] });
		expect(emptyResult.isError).toBeUndefined();
		expect(emptyResult.details?.ready).toEqual([]);
	});
});

describe("TodoRuntime decision check preserves leases and reminder limits", () => {
	function makeHost(
		messages: AgentMessage[],
		overrides: Partial<{ pendingAsyncWake: boolean; remindersMax: number }> = {},
	): {
		host: TodoRuntimeHost;
		events: AgentSessionEvent[];
		continuations: number;
		appended: AgentMessage[];
	} {
		const events: AgentSessionEvent[] = [];
		const appended: AgentMessage[] = [];
		let continuations = 0;
		const settings: TodoSettingsSnapshot = {
			enabled: true,
			reminders: true,
			remindersMax: overrides.remindersMax ?? 3,
			eager: "default",
		};
		const host: TodoRuntimeHost = {
			agent: {
				state: { messages },
				appendMessage(message) {
					appended.push(message);
					messages.push(message);
				},
			},
			sessionStore: {
				getBranch: () => [],
				appendMessage(_message: Message) {},
			},
			todoSettings: () => settings,
			model: () => undefined,
			planModeEnabled: () => false,
			goalModeActive: () => false,
			activeToolNames: () => ["todo"],
			eagerPreludeContext: () => ({ toolRefs: { todo: "todo" }, taskBatch: false }),
			consumeLastServedToolChoiceLabel: () => undefined,
			hasPendingAsyncWake: () => overrides.pendingAsyncWake ?? false,
			emitSessionEvent: async event => {
				events.push(event);
			},
			scheduleAgentContinue: () => {
				continuations++;
			},
			promptGeneration: () => 1,
		};
		return {
			host,
			events,
			get continuations() {
				return continuations;
			},
			appended,
		};
	}

	function pendingGetMessages(): AgentMessage[] {
		const now = Date.now();
		return [
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "get-1", name: "telegram_question", arguments: { action: "get" } }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "mock",
				stopReason: "toolUse",
				usage: emptyUsage(),
				timestamp: now,
			},
			{
				role: "toolResult",
				toolCallId: "get-1",
				toolName: "telegram_question",
				content: [{ type: "text", text: "pending" }],
				details: { decision_id: "decision-a", status: "pending" },
				isError: false,
				timestamp: now,
			},
			{
				role: "assistant",
				content: [{ type: "text", text: "Waiting on the decision." }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "mock",
				stopReason: "stop",
				usage: emptyUsage(),
				timestamp: now,
			},
		];
	}

	const phases: TodoPhase[] = [
		{ name: "Migration", tasks: [{ content: "Rehearsal", status: "in_progress" }] },
		{ name: "Independent", tasks: [{ content: "Inventory", status: "pending" }] },
	];

	it("stays silent while an existing background lease will re-wake the loop", async () => {
		const messages = pendingGetMessages();
		const harness = makeHost(messages, { pendingAsyncWake: true });
		const runtime = new TodoRuntime(harness.host);
		runtime.setPhases(phases);

		expect(await runtime.checkCompletionAtSettle({ awaitingUserAnswer: false })).toBe(false);
		expect(harness.events).toEqual([]);
		expect(harness.continuations).toBe(0);
	});

	it("respects remindersMax when a pending decision check arrives after the cap", async () => {
		const messages: AgentMessage[] = [];
		const harness = makeHost(messages, { remindersMax: 1 });
		const runtime = new TodoRuntime(harness.host);
		runtime.setPhases(phases);

		expect(await runtime.checkCompletionAtSettle({ awaitingUserAnswer: false })).toBe(true);
		runtime.noteToolProgress();
		messages.push(...pendingGetMessages());

		expect(await runtime.checkCompletionAtSettle({ awaitingUserAnswer: false })).toBe(false);
		expect(harness.events).toHaveLength(1);
		expect(harness.continuations).toBe(1);
	});
});
