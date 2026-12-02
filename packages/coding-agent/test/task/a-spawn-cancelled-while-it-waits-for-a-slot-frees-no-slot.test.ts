/**
 * A background spawn waits for its session tree's spawn slot, and a spawn cancelled around that wait
 * returns exactly the slot it held: none when it was cancelled in the queue, its own when it was
 * cancelled in the same tick it was admitted.
 *
 * THE CLASS. `SpawnScheduler` (`task/spawn-scheduler.ts`) registers every background spawn as a queued
 * job that acquires the tree semaphore before it runs. The queued-abort branch decides two things the
 * rest of the batch depends on. Releasing a slot the spawn never acquired lets a later spawn start past
 * `agent.maxConcurrency`; skipping the release of a slot it did acquire shrinks the ceiling for the rest
 * of the process. Settling neither the row nor the batch leaves the call's background state reading
 * "running" after every job has ended.
 *
 * WHAT THESE DEFEND: the scheduler reads the tree's semaphore rather than its own (a spawn queues
 * behind a slot another spawner in the tree holds), both arms of the abort-while-queued release, the
 * batch converging once a queued spawn is cancelled, and a call none of whose spawns could be
 * registered failing with every spawn's reason.
 *
 * WHAT THEY DO NOT: the inline path's admission (`runInline`), which the blocking-split and fan-out
 * cancel suites drive through `TaskTool`, and a resize of the ceiling while a spawn is queued.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { AsyncJobManager } from "@veyyon/coding-agent/async/job-manager";
import { Settings } from "@veyyon/coding-agent/config/settings";
import { AgentLifecycleManager } from "@veyyon/coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@veyyon/coding-agent/registry/agent-registry";
import { initSessionCpuLimit, resetSessionCpuLimitsForTests } from "@veyyon/coding-agent/session/cpu-limit";
import * as discoveryModule from "@veyyon/coding-agent/task/discovery";
import * as executorModule from "@veyyon/coding-agent/task/executor";
import { IrcBus } from "@veyyon/coding-agent/task/irc-bus";
import type { Semaphore } from "@veyyon/coding-agent/task/parallel";
import { type CallSpawn, type SpawnCall, SpawnScheduler } from "@veyyon/coding-agent/task/spawn-scheduler";
import { resetTreeSpawnSemaphoresForTests, treeSpawnSemaphore } from "@veyyon/coding-agent/task/spawn-semaphore";
import type { AgentDefinition, AgentProgress, TaskToolDetails } from "@veyyon/coding-agent/task/types";
import { IrcTool } from "@veyyon/coding-agent/tools/agent/irc";
import { JobTool } from "@veyyon/coding-agent/tools/shell/job";
import { logger } from "@veyyon/utils";
import { makeCgroupRoot, makeDelegatedParent, makeFakeHost, removeCgroupRoots } from "../helpers/fake-cgroup";
import { useIsolatedAgentDir } from "../helpers/isolated-agent-dir";
import { makeToolSession } from "../helpers/tool-session";

// A spawn that runs writes a session under the active profile's agent dir.
useIsolatedAgentDir();

const ROOT_SESSION = "root";

const PARENT_AGENT = "main:root";

const taskAgent: AgentDefinition = {
	name: "task",
	description: "General-purpose task agent",
	systemPrompt: "You are a task agent.",
	source: "bundled",
};

const managers: AsyncJobManager[] = [];

function createManager(): AsyncJobManager {
	const manager = new AsyncJobManager({ onJobComplete: () => {} });
	managers.push(manager);
	return manager;
}

/** A scheduler for the registered root session, with a ceiling of one spawn for the whole tree. */
function createScheduler(ownerId?: string): SpawnScheduler {
	return new SpawnScheduler(
		makeToolSession({
			hasUI: false,
			settings: Settings.isolated({ "async.enabled": true, "agent.maxConcurrency": 1 }),
			getSessionSpawns: () => "*",
			getSessionId: () => ROOT_SESSION,
			getAgentId: () => ownerId ?? null,
		}),
	);
}

/** Register the root session's budget group, which is what gives the tree a shared semaphore. */
async function treeSemaphore(): Promise<Semaphore> {
	const root = await makeCgroupRoot();
	await makeDelegatedParent(root);
	const host = makeFakeHost(root);
	await initSessionCpuLimit({ sessionId: ROOT_SESSION, cores: 1, kill: false, onNotice: () => {}, env: host.env });
	const semaphore = treeSpawnSemaphore(ROOT_SESSION, 1);
	if (!semaphore) throw new Error("the registered root session has no tree semaphore");
	return semaphore;
}

function spawnsNamed(...names: string[]): CallSpawn[] {
	return names.map(name => ({
		item: { name, agent: "task", task: `Work for ${name}.` },
		agentName: "task",
		agent: taskAgent,
	}));
}

function callFor(updates: TaskToolDetails[]): SpawnCall {
	return {
		toolCallId: "tc-scheduler",
		params: { context: "ctx" },
		defaultAgent: "task",
		onUpdate: update => {
			if (update.details) updates.push(update.details);
		},
	};
}

/**
 * Whether the tree has a free slot: a probe that is admitted at once holds one (and gives it back), a
 * probe that has to queue is withdrawn by its abort.
 */
async function slotIsFree(semaphore: Semaphore): Promise<boolean> {
	const probe = new AbortController();
	const turn = semaphore.acquire(probe.signal);
	probe.abort();
	const admitted = await turn.then(
		() => true,
		() => false,
	);
	if (admitted) semaphore.release();
	return admitted;
}

/**
 * One macrotask turn. Every microtask queued before it runs first, so a spawn whose semaphore admitted
 * it has marked its job running by the time this resolves.
 */
async function drainMicrotasks(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	await promise;
}

function rowOf(details: TaskToolDetails | undefined, id: string): AgentProgress | undefined {
	return details?.progress?.find(row => row.id === id);
}

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
	vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [taskAgent], projectAgentsDir: null });
});

afterEach(async () => {
	vi.restoreAllMocks();
	for (const manager of managers.splice(0)) await manager.dispose({ timeoutMs: 1000 });
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	resetTreeSpawnSemaphoresForTests();
	await resetSessionCpuLimitsForTests();
	await removeCgroupRoots();
});

/** Record every spawn that reaches its agent run; a cancelled spawn never should. */
function recordRuns(): string[] {
	const ran: string[] = [];
	vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
		ran.push(options.id ?? "?");
		throw new Error("a cancelled spawn never runs its agent");
	});
	return ran;
}

describe("inline spawn queue observations", () => {
	it.each(["grant", "cancel"])("reports queue exit on %s", async exit => {
		const semaphore = await treeSemaphore();
		await semaphore.acquire();
		const ran = recordRuns();
		const updates: TaskToolDetails[] = [];
		const cancel = new AbortController();
		const run = createScheduler().runInline(
			{ ...callFor(updates), signal: cancel.signal },
			[{ agent: "task", name: "InlineChild", task: "Work." }],
		);
		const queueStates = () => updates.flatMap(update => update.waitingForSpawnSlot ?? []);
		try {
			expect(queueStates()).toEqual([true]);
			expect(ran).toEqual([]);
			if (exit === "cancel") {
				cancel.abort(new Error("Test cancelled while queued"));
				await expect(run).rejects.toThrow("Test cancelled while queued");
				expect(ran).toEqual([]);
				expect(await slotIsFree(semaphore)).toBe(false);
			} else {
				semaphore.release();
				await run;
				expect(ran).toEqual(["InlineChild"]);
				expect(await slotIsFree(semaphore)).toBe(true);
			}
			expect(queueStates()).toEqual([true, false]);
		} finally {
			cancel.abort();
			if (exit === "cancel") semaphore.release();
			await run.catch(() => {});
		}
	});
});

describe("a background spawn and its session tree's spawn slot", () => {
	it.each([
		{ queued: true, awaitReply: false, code: "queued_not_yet_on_irc" },
		{ queued: false, awaitReply: true, code: "starting_not_yet_on_irc" },
	])(
		"reports $code for the parent's detached child without accepting the message",
		async ({ queued, awaitReply, code }) => {
			const semaphore = await treeSemaphore();
			await semaphore.acquire();
			const registry = AgentRegistry.global();
			registry.register({ id: PARENT_AGENT, kind: "main", displayName: "Main", scope: ROOT_SESSION, session: null });
			const manager = createManager();
			const childStart = Promise.withResolvers<void>();
			const releaseChild = Promise.withResolvers<void>();
			vi.spyOn(executorModule, "runSubprocess").mockImplementation(async () => {
				childStart.resolve();
				await releaseChild.promise;
				throw new Error("Test stopped before IRC registration");
			});
			const irc = new IrcTool(
				makeToolSession({ agentRegistry: registry, asyncJobManager: manager, getAgentId: () => PARENT_AGENT }),
			);
			await createScheduler(PARENT_AGENT).runInBackground(callFor([]), spawnsNamed("Child"), {
				manager,
				ircEnabled: true,
				advisory: undefined,
			});
			const job = manager.getJob("Child");
			try {
				if (!queued) {
					semaphore.release();
					await Promise.race([childStart.promise, job?.promise]);
				}
				expect(job?.queued).toBe(queued);
				expect(registry.get("Child")).toBeUndefined();
				const send = { op: "send", to: "Child", message: "Steering", await: awaitReply } as const;
				const result = await irc.execute("irc-child", send);
				expect(result.isError).toBe(true);
				expect(result.details?.receipts).toMatchObject([
					{
						to: "Child",
						outcome: "failed",
						code,
						jobId: job?.id,
						accepted: false,
						retained: false,
						delivered: false,
					},
				]);
				expect(result.content[0]).toMatchObject({ text: expect.stringContaining(code) });
				expect(IrcBus.global().unreadCount("Child")).toBe(0);

				if (queued) {
					registry.rescope(PARENT_AGENT, "other-root");
					const hidden = await irc.execute("irc-hidden-child", send);
					expect(hidden.details?.receipts).toMatchObject([
						{ to: "Child", outcome: "failed", error: expect.stringContaining("Unknown agent") },
					]);
					expect(hidden.details?.receipts?.[0]).not.toHaveProperty("code");
					registry.rescope(PARENT_AGENT, ROOT_SESSION);
					manager.cancel("Child");
					const cancelled = await irc.execute("irc-cancelled-child", send);
					expect(cancelled.details?.receipts).toMatchObject([
						{ to: "Child", outcome: "failed", code: "recipient_cancelled", jobId: job?.id },
					]);
				} else {
					registry.register({
						id: "Child",
						kind: "sub",
						displayName: "Child",
						parentId: PARENT_AGENT,
						session: null,
					});
					const unattached = await irc.execute("irc-unattached-child", send);
					expect(unattached.details?.receipts).toMatchObject([
						{ to: "Child", outcome: "failed", code: "registered_no_live_session", jobId: job?.id },
					]);
					expect(IrcBus.global().unreadCount("Child")).toBe(0);
				}
			} finally {
				manager.cancel("Child");
				releaseChild.resolve();
				if (queued) semaphore.release();
				await job?.promise;
			}
		},
	);

	it("shows an admitted child as starting in both job and IRC lists before registration", async () => {
		const registry = AgentRegistry.global();
		registry.register({ id: PARENT_AGENT, kind: "main", displayName: "Main", scope: ROOT_SESSION, session: null });
		const manager = createManager();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async () => {
			entered.resolve();
			await release.promise;
			throw new Error("Native transcript unavailable");
		});
		const session = makeToolSession({
			agentRegistry: registry,
			asyncJobManager: manager,
			getAgentId: () => PARENT_AGENT,
		});
		const jobs = new JobTool(session);
		const irc = new IrcTool(session);
		await createScheduler(PARENT_AGENT).runInBackground(callFor([]), spawnsNamed("Child"), {
			manager,
			ircEnabled: true,
			advisory: undefined,
		});
		const job = manager.getJob("Child");
		try {
			await Promise.race([entered.promise, job?.promise]);
			const snapshot = await jobs.execute("child-job", { list: true });
			expect(snapshot.details?.jobs).toMatchObject([{ id: "Child", status: "starting" }]);
			const roster = await irc.execute("child-roster", { op: "list" });
			expect(roster.content[0]).toMatchObject({ text: expect.stringContaining("Child (starting") });
			expect(registry.get("Child")).toBeUndefined();
		} finally {
			release.resolve();
			await job?.promise;
		}
		const terminal = await jobs.execute("child-terminal", { list: true });
		expect(terminal.details?.jobs).toMatchObject([
			{ id: "Child", status: "failed", errorText: expect.stringContaining("Native transcript unavailable") },
		]);
	});

	it.each([
		{ detached: false, outcome: "admitted" },
		{ detached: false, outcome: "cancelled" },
		{ detached: true, outcome: "admitted" },
		{ detached: true, outcome: "cancelled" },
	])(
		"records a $outcome permit wait (detached: $detached) despite a wall-clock rewind",
		async ({ detached, outcome }) => {
			const semaphore = await treeSemaphore();
			await semaphore.acquire();
			const scheduler = createScheduler();
			const ran = recordRuns();
			const log = vi.spyOn(logger, "info");
			const monotonic = vi.spyOn(performance, "now").mockReturnValue(100);
			const wall = vi.spyOn(Date, "now").mockReturnValue(Date.now());
			const controller = new AbortController();
			const call = { ...callFor([]), signal: controller.signal };
			const spawns = spawnsNamed("Timed");
			let settled: Promise<unknown> | undefined;
			let released = false;
			try {
				let cancel = () => controller.abort();
				if (detached) {
					const manager = createManager();
					await scheduler.runInBackground(call, spawns, { manager, ircEnabled: false, advisory: undefined });
					const job = manager.getJob("Timed");
					expect(job?.queued).toBe(true);
					settled = job?.promise;
					cancel = () => {
						manager.cancel("Timed");
					};
				} else {
					settled = scheduler
						.runInline(
							call,
							spawns.map(({ item }) => item),
						)
						.catch(() => undefined);
				}
				await drainMicrotasks();
				wall.mockReturnValue(Date.now() - 60_000);
				monotonic.mockReturnValue(137);
				if (outcome === "cancelled") {
					cancel();
				} else {
					semaphore.release();
					released = true;
				}
				await settled;
			} finally {
				controller.abort();
				if (!released) semaphore.release();
				await settled;
			}
			expect(ran).toHaveLength(outcome === "admitted" ? 1 : 0);
			expect(log.mock.calls.filter(([message]) => message === "agent permit wait")).toEqual([
				["agent permit wait", { toolCallId: call.toolCallId, index: 0, detached, outcome, waitMs: 37 }],
			]);
		},
	);

	it("queues behind a slot another spawner in the tree holds, and frees none when cancelled there", async () => {
		const semaphore = await treeSemaphore();
		await semaphore.acquire();
		const ran = recordRuns();
		const manager = createManager();

		await createScheduler().runInBackground(callFor([]), spawnsNamed("Queued"), {
			manager,
			ircEnabled: false,
			advisory: undefined,
		});
		await drainMicrotasks();
		const job = manager.getJob("Queued");
		expect(job?.queued).toBe(true);

		manager.cancel("Queued");
		await job?.promise;

		expect(job?.status).toBe("cancelled");
		expect(ran).toEqual([]);
		// The slot is still the other spawner's: the cancelled spawn returned nothing it did not hold.
		expect(await slotIsFree(semaphore)).toBe(false);
	});

	it("returns the slot it was handed when cancelled in the same tick it was admitted", async () => {
		const semaphore = await treeSemaphore();
		await semaphore.acquire();
		const manager = createManager();
		const ran = recordRuns();

		await createScheduler().runInBackground(callFor([]), spawnsNamed("Raced"), {
			manager,
			ircEnabled: false,
			advisory: undefined,
		});
		const job = manager.getJob("Raced");
		// The release hands the slot to the queued spawn synchronously; the cancel lands before the spawn
		// resumes, so it holds a slot it will never use.
		semaphore.release();
		manager.cancel("Raced");
		await job?.promise;

		expect(job?.status).toBe("cancelled");
		expect(ran).toEqual([]);
		expect(await slotIsFree(semaphore)).toBe(true);
	});

	it("settles the cancelled spawn's row so the batch converges once its sibling finishes", async () => {
		const semaphore = await treeSemaphore();
		await semaphore.acquire();
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => ({
			index: 0,
			id: options.id ?? "?",
			agent: options.agent.name,
			agentSource: "bundled",
			task: "task prompt",
			assignment: "Do the thing.",
			exitCode: 0,
			output: `${options.id} output.`,
			stderr: "",
			truncated: false,
			durationMs: 5,
			tokens: 0,
			requests: 1,
		}));
		const manager = createManager();
		const updates: TaskToolDetails[] = [];

		await createScheduler().runInBackground(callFor(updates), spawnsNamed("Cancelled", "Survivor"), {
			manager,
			ircEnabled: false,
			advisory: undefined,
		});
		manager.cancel("Cancelled");
		await manager.getJob("Cancelled")?.promise;
		semaphore.release();
		await manager.getJob("Survivor")?.promise;

		expect(manager.getJob("Survivor")?.status).toBe("completed");
		const last = updates.at(-1);
		expect(rowOf(last, "Cancelled")?.status).toBe("aborted");
		expect(rowOf(last, "Survivor")?.status).toBe("completed");
		// Both jobs have ended, so the background half no longer reads "running"; the cancelled one counts
		// as a spawn that did not complete.
		expect(last?.async?.state).toBe("failed");
	});

	it("fails a call none of whose spawns could be registered, with each spawn's reason", async () => {
		const manager = createManager();
		await manager.dispose({ timeoutMs: 1000 });

		const result = await createScheduler().runInBackground(callFor([]), spawnsNamed("One", "Two"), {
			manager,
			ircEnabled: false,
			advisory: undefined,
		});

		const text = result.content.find(part => part.type === "text")?.text ?? "";
		expect(result.isError).toBe(true);
		expect(text).toContain("Failed to start background task jobs");
		expect(text).toContain("One: Async job manager is disposed");
		expect(text).toContain("Two: Async job manager is disposed");
		expect(result.details?.results).toEqual([]);
	});
});
