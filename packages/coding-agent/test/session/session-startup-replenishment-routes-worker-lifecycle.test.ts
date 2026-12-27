/**
 * WHY: `SessionReplenishment` owns the top-level session's replenishment startup, its native `task`
 * tool executor adapter, and the subagent lifecycle hooks wired into `ToolSession`. These tests
 * verify that root sessions bind and route lifecycle transitions cleanly, detached completions wait
 * for settlement before replenishing without the settled worker, disposed sessions refuse dispatch,
 * and spawned/child sessions stay inert.
 */

import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import type { AgentToolContext, AgentToolResult } from "@veyyon/agent-core";
import { AgentRegistry } from "@veyyon/coding-agent/registry/agent-registry";
import { SessionReplenishment } from "@veyyon/coding-agent/session/startup-replenishment";
import {
	type ClaimedTicket,
	type NativeActorSnapshot,
	type ReplenishmentCycleOptions,
	type ReplenishmentOutcome,
	TopicReplenishmentEngine,
	type WorkerCompleteOptions,
} from "@veyyon/coding-agent/task/topic-replenishment";
import type { Tool } from "@veyyon/coding-agent/tools";

function createTempLedger(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "veyyon-startup-replenishment-"));
	const ledgerPath = path.join(dir, "ledger.json");
	fs.writeFileSync(ledgerPath, JSON.stringify({ version: 2, requests: {} }), "utf8");
	return ledgerPath;
}

function makeTicket(overrides: Partial<ClaimedTicket> = {}): ClaimedTicket {
	return {
		id: "ticket-1",
		topic: "Workflow",
		prompt: "implement change",
		task: "implement change",
		state: "implementation",
		previousState: "pending",
		owner: "native-dispatch",
		role: "task",
		criteria: [],
		dependencies: [],
		authorization: "{}",
		claimedAt: "2026-12-27T00:00:00.000Z",
		runId: "run-1",
		ledgerPath: "/tmp/ledger.json",
		...overrides,
	};
}

function makeTaskTool(
	run: (
		toolCallId: string,
		params: Record<string, unknown>,
		context?: AgentToolContext,
	) => Promise<AgentToolResult<unknown>>,
): Tool {
	return {
		name: "task",
		label: "Task",
		description: "Synthetic task tool",
		parameters: { type: "object", properties: {} },
		execute: async (toolCallId, params, _signal, _onUpdate, context) =>
			run(toolCallId, params as Record<string, unknown>, context),
	} as Tool;
}

function stubRecoveryOutcome(): ReplenishmentOutcome {
	return {
		reconciliation: {
			activeWorkers: [],
			activeUsefulCount: 0,
			idleWorkers: [],
			parkedWorkers: [],
			otherInactiveWorkers: [],
			fakeWorkersRejected: [],
			coveredTopics: [],
			uncoveredTopics: [],
			runningWorkersByTopic: {},
			floorDeficit: 0,
			targetDeficit: 0,
			eligibleTopicCount: 0,
		},
		memoryAdmission: { admitted: true, usedPct: 0, freeMb: 1024, totalMb: 1024 },
		dispatchedTickets: [],
		dispatchedCount: 0,
		blockedTopics: [],
		status: "floor_satisfied",
	};
}

function makeEngine(
	ledgerPath: string,
	executor?: (ticket: ClaimedTicket) => Promise<unknown>,
): TopicReplenishmentEngine {
	const engine = new TopicReplenishmentEngine({
		ledgerPath,
		minFloor: 0,
		targetCount: 0,
		maxCeiling: 0,
		maxRamPct: 100,
		executor,
	});
	engine.onSessionRecovery = async () => stubRecoveryOutcome();
	return engine;
}

describe("SessionReplenishment startup and subagent lifecycle routing", () => {
	it("binds a native task executor onto an injected engine and runs recovery with the live roster", async () => {
		const ledgerPath = createTempLedger();
		const registry = new AgentRegistry();
		registry.register({ id: "main:root", displayName: "main", kind: "main", session: null, status: "running" });
		registry.register({ id: "worker-1", displayName: "worker", kind: "sub", session: null, status: "running" });
		registry.setActivity("worker-1", "checking types");

		const engine = makeEngine(ledgerPath);
		const recoveredRosters: Array<readonly (NativeActorSnapshot | Record<string, unknown>)[]> = [];
		const recoveryDone = Promise.withResolvers<void>();
		engine.onSessionRecovery = async roster => {
			recoveredRosters.push(roster);
			recoveryDone.resolve();
			return stubRecoveryOutcome();
		};

		const dispatched: Array<{ toolCallId: string; params: Record<string, unknown>; context?: AgentToolContext }> = [];
		const toolContext = { autoApprove: true } as AgentToolContext;
		const taskTool = makeTaskTool(async (toolCallId, params, context) => {
			dispatched.push({ toolCallId, params, context });
			return {
				content: [{ type: "text", text: "dispatched" }],
				details: { results: [{ id: "worker-2" }] },
			};
		});

		const replenishment = new SessionReplenishment({
			options: { replenishmentEngine: engine },
			agentRegistry: registry,
			session: () => ({ isDisposed: false }),
			getToolContext: () => toolContext,
		});

		replenishment.start(taskTool);
		await recoveryDone.promise;

		expect(recoveredRosters).toEqual([
			[
				{ id: "main:root", status: "running", role: "main", agentName: "main", task: undefined },
				{ id: "worker-1", status: "running", role: "sub", agentName: "worker", task: "checking types" },
			],
		]);
		expect(engine.executor).toBeDefined();

		const ticket = makeTicket();
		await engine.executor!(ticket);
		expect(dispatched).toHaveLength(1);
		expect(dispatched[0]?.toolCallId.startsWith("replenish-ticket-1-")).toBe(true);
		expect(dispatched[0]?.params).toEqual({
			task: ticket.prompt,
			ticketId: ticket.id,
			runId: ticket.runId,
			ledgerPath: ticket.ledgerPath,
		});
		expect(dispatched[0]?.context).toBe(toolContext);
	});

	it("rejects task executor dispatch when the session is disposed or when no worker spawned", async () => {
		const ledgerPath = createTempLedger();
		const registry = new AgentRegistry();
		let disposed = false;
		let nextResult: AgentToolResult<unknown> = {
			content: [{ type: "text", text: "blocked by policy" }],
			details: { results: [] },
			isError: true,
		};

		const engine = makeEngine(ledgerPath);
		const taskTool = makeTaskTool(async () => nextResult);
		const replenishment = new SessionReplenishment({
			options: { replenishmentEngine: engine },
			agentRegistry: registry,
			session: () => ({ isDisposed: disposed }),
			getToolContext: () => ({}) as AgentToolContext,
		});

		replenishment.start(taskTool);
		const execute = engine.executor!;

		await expect(execute(makeTicket({ id: "t-err" }))).rejects.toThrow("blocked by policy");

		nextResult = { content: [], details: {}, isError: false };
		await expect(execute(makeTicket({ id: "t-empty" }))).rejects.toThrow(
			"Native replenishment did not spawn a worker for t-empty",
		);

		nextResult = { content: [{ type: "text", text: "started async" }], details: { async: { jobId: "j-1" } } };
		const asyncResult = await execute(makeTicket({ id: "t-async" }));
		expect(asyncResult).toBe(nextResult);

		disposed = true;
		await expect(execute(makeTicket({ id: "t-disposed" }))).rejects.toThrow(
			"Session disposed before dispatching t-disposed",
		);
	});

	it("defers detached completion replenishment until settlement and excludes the settled worker from the roster", async () => {
		const ledgerPath = createTempLedger();
		const registry = new AgentRegistry();
		registry.register({
			id: "worker-detached",
			displayName: "worker",
			kind: "sub",
			session: null,
			status: "running",
		});
		registry.register({ id: "worker-live", displayName: "live", kind: "sub", session: null, status: "running" });

		const engine = makeEngine(ledgerPath, async () => undefined);
		const completeOptions: Array<WorkerCompleteOptions | undefined> = [];
		const startFailedAgentIds: string[] = [];
		const replenishRosters: string[][] = [];

		engine.onWorkerStartFailed = async record => {
			startFailedAgentIds.push(record.agentId);
			return { rolledBack: Boolean(record.ticketId) };
		};
		const originalComplete = engine.onWorkerComplete.bind(engine);
		engine.onWorkerComplete = async (event, roster, options) => {
			completeOptions.push(options);
			return originalComplete(event, roster, options);
		};
		const originalReplenish = engine.replenish.bind(engine);
		engine.replenish = async (
			roster: readonly (NativeActorSnapshot | Record<string, unknown>)[],
			options?: ReplenishmentCycleOptions,
		): Promise<ReplenishmentOutcome> => {
			replenishRosters.push(roster.map(entry => String((entry as NativeActorSnapshot).id)));
			return originalReplenish(roster, options);
		};

		let disposed = false;
		const replenishment = new SessionReplenishment({
			options: { replenishmentEngine: engine },
			agentRegistry: registry,
			session: () => ({ isDisposed: disposed }),
			getToolContext: () => ({}) as AgentToolContext,
		});
		const hooks = replenishment.toolSessionHooks();
		replenishment.start(undefined);
		await yieldToEventLoop();
		replenishRosters.length = 0;

		await hooks.onSubagentComplete!(
			{
				agentId: "worker-detached",
				agentName: "task",
				task: "detached work",
				sessionFile: "/tmp/worker-detached.jsonl",
				isolation: "none",
				status: "completed",
				exitCode: 0,
				durationMs: 10,
			},
			{ detached: true },
		);
		expect(completeOptions).toEqual([{ deferReplenish: true }]);
		expect(replenishRosters).toEqual([]);

		await hooks.onSubagentSettled!({ agentId: "worker-detached", agentName: "task" });
		expect(replenishRosters).toEqual([["worker-live"]]);

		// Duplicate settlement for the same worker is ignored once consumed.
		await hooks.onSubagentSettled!({ agentId: "worker-detached", agentName: "task" });
		expect(replenishRosters).toEqual([["worker-live"]]);

		// Ticket-bound start failure rolls back without triggering a second replenish cycle.
		await hooks.onSubagentStartFailed!({
			agentId: "worker-ticket",
			agentName: "task",
			ticketId: "ticket-9",
			runId: "run-9",
		});
		expect(replenishRosters).toEqual([["worker-live"]]);

		// Non-detached, non-ticket start failure triggers immediate replenishment.
		await hooks.onSubagentStartFailed!({ agentId: "worker-inline", agentName: "task" });
		await yieldToEventLoop();
		expect(replenishRosters).toEqual([["worker-live"], ["worker-detached", "worker-live"]]);

		// Detached start failure queues settlement, and disposal prevents post-settlement replenishment.
		await hooks.onSubagentStartFailed!({ agentId: "worker-failed-detached", agentName: "task", detached: true });
		expect(startFailedAgentIds).toEqual(["worker-ticket", "worker-inline", "worker-failed-detached"]);
		expect(replenishRosters).toEqual([["worker-live"], ["worker-detached", "worker-live"]]);
		disposed = true;
		await hooks.onSubagentSettled!({ agentId: "worker-failed-detached", agentName: "task" });
		expect(replenishRosters).toEqual([["worker-live"], ["worker-detached", "worker-live"]]);
	});

	it("prefers an explicit replenishmentExecutor option over the task tool", async () => {
		const ledgerPath = createTempLedger();
		const registry = new AgentRegistry();
		const handledTickets: string[] = [];
		const engine = makeEngine(ledgerPath);
		const taskTool = makeTaskTool(async () => {
			throw new Error("taskTool should not be called when replenishmentExecutor is provided");
		});
		const replenishment = new SessionReplenishment({
			options: {
				replenishmentEngine: engine,
				replenishmentExecutor: async ticket => {
					handledTickets.push(ticket.id);
					return { ok: true };
				},
			},
			agentRegistry: registry,
			session: () => ({ isDisposed: false }),
			getToolContext: () => ({}) as AgentToolContext,
		});

		replenishment.start(taskTool);
		await engine.executor!(makeTicket({ id: "explicit-1" }));
		expect(handledTickets).toEqual(["explicit-1"]);
	});

	it("keeps spawned and in-process child sessions inert", async () => {
		const ledgerPath = createTempLedger();
		const registry = new AgentRegistry();
		const subEngine = makeEngine(ledgerPath);
		const childEngine = makeEngine(ledgerPath);
		const taskTool = makeTaskTool(async () => ({ content: [], details: { results: [{}] } }));

		const sub = new SessionReplenishment({
			options: { taskDepth: 1, replenishmentEngine: subEngine },
			agentRegistry: registry,
			session: () => ({ isDisposed: false }),
			getToolContext: () => ({}) as AgentToolContext,
		});
		const child = new SessionReplenishment({
			options: { parentTaskPrefix: "Parent", replenishmentEngine: childEngine },
			agentRegistry: registry,
			session: () => ({ isDisposed: false }),
			getToolContext: () => ({}) as AgentToolContext,
		});

		sub.start(taskTool);
		child.start(taskTool);

		expect(subEngine.executor).toBeUndefined();
		expect(childEngine.executor).toBeUndefined();

		const subHooks = sub.toolSessionHooks();
		subHooks.onSubagentStart!({ agentId: "verifier-1", agentName: "qa-verifier" });
		await subHooks.onSubagentComplete!({
			agentId: "verifier-1",
			agentName: "qa-verifier",
			task: "verify",
			sessionFile: "/tmp/verifier-1.jsonl",
			isolation: "none",
			status: "completed",
			exitCode: 0,
			durationMs: 5,
		});
		expect((await subEngine.replenish([], { dispatchWorker: async () => undefined })).status).toBe("floor_satisfied");
	});
});
