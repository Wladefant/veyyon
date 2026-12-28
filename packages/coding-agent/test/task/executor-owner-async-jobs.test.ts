import { afterEach, describe, expect, it, vi } from "bun:test";
import { setTimeout as delay } from "node:timers/promises";
import { AsyncJobManager } from "@veyyon/coding-agent/async";
import type { ModelRegistry } from "@veyyon/coding-agent/config/model-registry";
import { Settings } from "@veyyon/coding-agent/config/settings";
import * as sdkModule from "@veyyon/coding-agent/sdk";
import type { AgentSession } from "@veyyon/coding-agent/session/agent-session";
import { runSubprocess } from "@veyyon/coding-agent/task/executor";
import type { AgentDefinition } from "@veyyon/coding-agent/task/types";
import {
	createAssistantStopMessage,
	createAssistantToolCallMessage,
	createMockSessionHandle,
	createSessionResult,
	yieldSuccessEvent,
} from "../helpers/agent-session";
import { useIsolatedAgentDir } from "../helpers/isolated-agent-dir";

useIsolatedAgentDir();

const ANTHROPIC_MODEL = { api: "anthropic-messages" } as const;

const baseAgent: AgentDefinition = {
	name: "task",
	description: "test",
	systemPrompt: "test",
	source: "bundled",
};

function mockCreateAgentSession(session: AgentSession) {
	return vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(createSessionResult(session));
}

function baseOptions(id: string, asyncJobManager: AsyncJobManager, settings = Settings.isolated()) {
	return {
		cwd: "/tmp",
		agent: baseAgent,
		task: "run background work and yield",
		index: 0,
		id,
		settings,
		modelRegistry: { refresh: async () => {} } as unknown as ModelRegistry,
		enableLsp: false,
		asyncJobManager,
	};
}

class BackoffDrainJobManager extends AsyncJobManager {
	#pendingDeliveries = true;
	#drainCalls = 0;
	#readyToSucceed = false;
	#onSuccess?: () => void;

	constructor() {
		super({ onJobComplete: async () => {} });
	}

	get drainCalls(): number {
		return this.#drainCalls;
	}

	allowDrainSuccess(onSuccess?: () => void): void {
		this.#onSuccess = onSuccess;
		this.#readyToSucceed = true;
	}

	override hasPendingDeliveries(): boolean {
		return this.#pendingDeliveries;
	}

	override async drainDeliveries(): Promise<boolean> {
		this.#drainCalls += 1;
		if (this.#readyToSucceed) {
			this.#pendingDeliveries = false;
			this.#onSuccess?.();
			return true;
		}
		return false;
	}
}

describe("runSubprocess owner async jobs before yield reminders", () => {
	const managers: AsyncJobManager[] = [];

	afterEach(async () => {
		vi.restoreAllMocks();
		while (managers.length > 0) {
			const manager = managers.pop();
			if (manager) await manager.dispose({ timeoutMs: 200 });
		}
	});

	it("waits for pending owner async jobs before sending yield reminders and skips reminders when delivery yields", async () => {
		const id = "agent-owner-job-yields";
		const firstPromptDone = Promise.withResolvers<void>();
		const ownerJobGate = Promise.withResolvers<string>();
		const unrelatedJobGate = Promise.withResolvers<string>();
		let sessionEmit: Parameters<Parameters<typeof createMockSessionHandle>[0]>[0]["emit"] | undefined;
		let sessionPushTurn: Parameters<Parameters<typeof createMockSessionHandle>[0]>[0]["pushTurn"] | undefined;

		const manager = new AsyncJobManager({
			onJobComplete: async (_jobId, text, job) => {
				if (job?.ownerId !== id) return;
				sessionPushTurn?.(
					createAssistantToolCallMessage("yield", "tool-yield-after-job", {
						result: { data: { jobOutput: text } },
					}),
				);
				sessionEmit?.(yieldSuccessEvent({ jobOutput: text }, "tool-yield-after-job"));
			},
		});
		managers.push(manager);

		// A parent-owned job remains running throughout and must never block this child.
		manager.register("bash", "parent job", () => unrelatedJobGate.promise, { ownerId: "Main" });

		const handle = createMockSessionHandle(
			({ promptIndex, emit, pushTurn }) => {
				sessionEmit = emit;
				sessionPushTurn = pushTurn;
				if (promptIndex === 1) {
					manager.register("bash", "child background build", () => ownerJobGate.promise, { ownerId: id });
					pushTurn(createAssistantStopMessage("Started background build, waiting for completion."));
					firstPromptDone.resolve();
				}
			},
			{ model: ANTHROPIC_MODEL },
		);
		mockCreateAgentSession(handle.session);

		const runPromise = runSubprocess(baseOptions(id, manager));
		try {
			await firstPromptDone.promise;
			await delay(30);

			// While the owner's async job is still running, no yield reminder may be sent.
			expect(handle.prompts).toHaveLength(1);

			ownerJobGate.resolve("build green");
			const result = await runPromise;

			expect(handle.prompts).toHaveLength(1);
			expect(result.exitCode).toBe(0);
			expect(result.aborted).toBe(false);
			expect(JSON.parse(result.output)).toEqual({ jobOutput: "build green" });
		} finally {
			ownerJobGate.resolve("cleanup");
			unrelatedJobGate.resolve("done");
			await runPromise.catch(() => {});
		}
	});

	it("runs the normal MAX_YIELD_RETRIES reminder ladder once pending owner async jobs settle without yielding", async () => {
		const id = "agent-owner-job-settles-no-yield";
		const firstPromptDone = Promise.withResolvers<void>();
		const ownerJobGate = Promise.withResolvers<string>();
		let delivered = false;

		const manager = new AsyncJobManager({
			onJobComplete: async (_jobId, _text, job) => {
				if (job?.ownerId === id) delivered = true;
			},
		});
		managers.push(manager);

		const handle = createMockSessionHandle(
			({ promptIndex, pushTurn }) => {
				if (promptIndex === 1) {
					manager.register("bash", "child background check", () => ownerJobGate.promise, { ownerId: id });
					pushTurn(createAssistantStopMessage("Waiting on background check."));
					firstPromptDone.resolve();
					return;
				}
				pushTurn(createAssistantStopMessage(`still no yield on prompt ${promptIndex}`));
			},
			{ model: ANTHROPIC_MODEL },
		);
		mockCreateAgentSession(handle.session);

		const runPromise = runSubprocess(baseOptions(id, manager));
		try {
			await firstPromptDone.promise;
			await delay(30);
			expect(handle.prompts).toHaveLength(1);

			ownerJobGate.resolve("check finished");
			const result = await runPromise;

			expect(delivered).toBe(true);
			// 1 initial prompt + MAX_YIELD_RETRIES (3) synthetic yield reminders.
			expect(handle.prompts).toHaveLength(4);
			expect(handle.prompts[1]?.options?.synthetic).toBe(true);
			expect(handle.prompts[1]?.options?.toolChoice).toBeUndefined();
			expect(handle.prompts[2]?.options?.toolChoice).toBeUndefined();
			expect(handle.prompts[3]?.options?.toolChoice).toEqual({ type: "tool", name: "yield" });
			expect(result.exitCode).toBe(0);
			expect(result.aborted).toBe(false);
			expect(result.output).toContain("still no yield on prompt 4");
		} finally {
			ownerJobGate.resolve("cleanup");
			await runPromise.catch(() => {});
		}
	});

	it("does not wait on pending owner async jobs when budgetStop is requested and drives the forced final yield", async () => {
		const id = "agent-owner-job-budget-stop";
		const ownerJobGate = Promise.withResolvers<string>();

		const manager = new AsyncJobManager({
			onJobComplete: async () => {},
		});
		managers.push(manager);

		const handle = createMockSessionHandle(
			({ promptIndex, emit, pushTurn }) => {
				if (promptIndex === 1) {
					manager.register("bash", "long background job", () => ownerJobGate.promise, { ownerId: id });
					// Soft request budget 2 -> stop threshold 3 triggers budgetStop.
					for (let i = 1; i <= 3; i++) {
						pushTurn(createAssistantStopMessage(`exploring ${i}`, i === 3 ? "aborted" : "stop"));
					}
					return;
				}
				pushTurn(
					createAssistantToolCallMessage("yield", "tool-budget-yield", {
						result: { data: { partial: true } },
					}),
				);
				emit(yieldSuccessEvent({ partial: true }, "tool-budget-yield"));
			},
			{ model: ANTHROPIC_MODEL },
		);
		mockCreateAgentSession(handle.session);

		const settings = Settings.isolated({ "agent.softRequestBudget": 2 });
		try {
			const result = await runSubprocess(baseOptions(id, manager, settings));

			expect(handle.prompts).toHaveLength(2);
			expect(handle.prompts[1]?.text).toMatch(/request budget/);
			expect(handle.prompts[1]?.options?.toolChoice).toEqual({ type: "tool", name: "yield" });
			expect(result.exitCode).toBe(0);
			expect(result.aborted).toBe(false);
			expect(JSON.parse(result.output)).toEqual({ partial: true });
		} finally {
			ownerJobGate.resolve("late completion");
		}
	});

	it("interrupts cleanly on abort signal even while owner async jobs are pending", async () => {
		const id = "agent-owner-job-abort";
		const firstPromptDone = Promise.withResolvers<void>();
		const ownerJobGate = Promise.withResolvers<string>();
		const controller = new AbortController();

		const manager = new AsyncJobManager({
			onJobComplete: async () => {},
		});
		managers.push(manager);

		const handle = createMockSessionHandle(
			({ promptIndex, pushTurn }) => {
				if (promptIndex === 1) {
					manager.register("bash", "pending background job", () => ownerJobGate.promise, { ownerId: id });
					pushTurn(createAssistantStopMessage("Waiting for background job."));
					firstPromptDone.resolve();
				}
			},
			{ model: ANTHROPIC_MODEL },
		);
		mockCreateAgentSession(handle.session);

		const runPromise = runSubprocess({
			...baseOptions(id, manager),
			signal: controller.signal,
		});
		try {
			await firstPromptDone.promise;
			await delay(30);
			expect(handle.prompts).toHaveLength(1);

			controller.abort("caller cancelled");
			const result = await runPromise;

			expect(handle.prompts).toHaveLength(1);
			expect(result.aborted).toBe(true);
			expect(result.exitCode).toBe(1);
		} finally {
			controller.abort("cleanup");
			ownerJobGate.resolve("cancelled");
			await runPromise.catch(() => {});
		}
	});

	it("does not block yield reminders on non-ending jobs or other owners' jobs", async () => {
		const id = "agent-non-blocking-jobs";
		const launchGate = Promise.withResolvers<string>();
		const otherOwnerGate = Promise.withResolvers<string>();

		const manager = new AsyncJobManager({
			onJobComplete: async () => {},
		});
		managers.push(manager);

		manager.register("bash", "other agent job", () => otherOwnerGate.promise, { ownerId: "SiblingAgent" });

		const handle = createMockSessionHandle(
			({ promptIndex, emit, pushTurn }) => {
				if (promptIndex === 1) {
					// Launch processes have endsOnItsOwn: false and must not deadlock yield reminders.
					manager.register("launch", "dev server", () => launchGate.promise, { ownerId: id });
					pushTurn(createAssistantStopMessage("Started dev server."));
					return;
				}
				pushTurn(
					createAssistantToolCallMessage("yield", "tool-yield-reminder-1", {
						result: { data: { serverStarted: true } },
					}),
				);
				emit(yieldSuccessEvent({ serverStarted: true }, "tool-yield-reminder-1"));
			},
			{ model: ANTHROPIC_MODEL },
		);
		mockCreateAgentSession(handle.session);

		try {
			const result = await runSubprocess(baseOptions(id, manager));

			expect(handle.prompts).toHaveLength(2);
			expect(result.exitCode).toBe(0);
			expect(result.aborted).toBe(false);
			expect(JSON.parse(result.output)).toEqual({ serverStarted: true });
		} finally {
			launchGate.resolve("stopped");
			otherOwnerGate.resolve("done");
		}
	});

	it("backs off instead of busy-looping when drainDeliveries returns false and exits cleanly once delivery succeeds", async () => {
		const id = "agent-owner-delivery-backoff-succeeds";
		const firstPromptDone = Promise.withResolvers<void>();
		let sessionEmit: Parameters<Parameters<typeof createMockSessionHandle>[0]>[0]["emit"] | undefined;
		let sessionPushTurn: Parameters<Parameters<typeof createMockSessionHandle>[0]>[0]["pushTurn"] | undefined;

		const manager = new BackoffDrainJobManager();
		managers.push(manager);

		const handle = createMockSessionHandle(
			({ promptIndex, emit, pushTurn }) => {
				sessionEmit = emit;
				sessionPushTurn = pushTurn;
				if (promptIndex === 1) {
					pushTurn(createAssistantStopMessage("Waiting for retried delivery."));
					firstPromptDone.resolve();
				}
			},
			{ model: ANTHROPIC_MODEL },
		);
		mockCreateAgentSession(handle.session);

		const runPromise = runSubprocess(baseOptions(id, manager));
		try {
			await firstPromptDone.promise;
			await delay(220);

			// Bounded retry cadence (~100ms delay): must not spin thousands of times in a tight loop.
			expect(manager.drainCalls).toBeGreaterThanOrEqual(1);
			expect(manager.drainCalls).toBeLessThanOrEqual(6);
			expect(handle.prompts).toHaveLength(1);

			manager.allowDrainSuccess(() => {
				sessionPushTurn?.(
					createAssistantToolCallMessage("yield", "tool-yield-after-backoff", {
						result: { data: { recovered: true } },
					}),
				);
				sessionEmit?.(yieldSuccessEvent({ recovered: true }, "tool-yield-after-backoff"));
			});

			const result = await runPromise;

			expect(handle.prompts).toHaveLength(1);
			expect(result.exitCode).toBe(0);
			expect(result.aborted).toBe(false);
			expect(JSON.parse(result.output)).toEqual({ recovered: true });
		} finally {
			manager.allowDrainSuccess();
			await runPromise.catch(() => {});
		}
	});

	it("backs off instead of busy-looping when drainDeliveries returns false and exits cleanly on abort", async () => {
		const id = "agent-owner-delivery-backoff-abort";
		const firstPromptDone = Promise.withResolvers<void>();
		const controller = new AbortController();

		const manager = new BackoffDrainJobManager();
		managers.push(manager);

		const handle = createMockSessionHandle(
			({ promptIndex, pushTurn }) => {
				if (promptIndex === 1) {
					pushTurn(createAssistantStopMessage("Waiting for retried delivery."));
					firstPromptDone.resolve();
				}
			},
			{ model: ANTHROPIC_MODEL },
		);
		mockCreateAgentSession(handle.session);

		const runPromise = runSubprocess({
			...baseOptions(id, manager),
			signal: controller.signal,
		});
		try {
			await firstPromptDone.promise;
			await delay(220);

			expect(manager.drainCalls).toBeGreaterThanOrEqual(1);
			expect(manager.drainCalls).toBeLessThanOrEqual(6);
			expect(handle.prompts).toHaveLength(1);

			const abortStartedAt = Date.now();
			controller.abort("caller cancelled during delivery backoff");
			const result = await runPromise;

			expect(Date.now() - abortStartedAt).toBeLessThan(500);
			expect(handle.prompts).toHaveLength(1);
			expect(result.aborted).toBe(true);
			expect(result.exitCode).toBe(1);
		} finally {
			controller.abort("cleanup");
			manager.allowDrainSuccess();
			await runPromise.catch(() => {});
		}
	});

	it("exits waitForOwnerAsyncJobs promptly on mid-wait budgetStop and drives the forced final yield", async () => {
		const id = "agent-owner-job-midwait-budget-stop";
		const firstPromptDone = Promise.withResolvers<void>();
		const ownerJobGate = Promise.withResolvers<string>();
		let sessionPushTurn: Parameters<Parameters<typeof createMockSessionHandle>[0]>[0]["pushTurn"] | undefined;

		const manager = new AsyncJobManager({
			onJobComplete: async () => {},
		});
		managers.push(manager);

		const handle = createMockSessionHandle(
			({ promptIndex, emit, pushTurn }) => {
				sessionPushTurn = pushTurn;
				if (promptIndex === 1) {
					manager.register("bash", "long background job", () => ownerJobGate.promise, { ownerId: id });
					// Soft request budget 2 -> stop threshold is 3. Stop at 2 so waitForOwnerAsyncJobs is entered.
					pushTurn(createAssistantStopMessage("exploring 1"));
					pushTurn(createAssistantStopMessage("exploring 2"));
					firstPromptDone.resolve();
					return;
				}
				pushTurn(
					createAssistantToolCallMessage("yield", "tool-midwait-budget-yield", {
						result: { data: { partialMidWait: true } },
					}),
				);
				emit(yieldSuccessEvent({ partialMidWait: true }, "tool-midwait-budget-yield"));
			},
			{ model: ANTHROPIC_MODEL },
		);
		mockCreateAgentSession(handle.session);

		const settings = Settings.isolated({ "agent.softRequestBudget": 2 });
		const runPromise = runSubprocess(baseOptions(id, manager, settings));
		try {
			await firstPromptDone.promise;
			await delay(30);
			// Currently blocked inside waitForOwnerAsyncJobs on the unresolved background job.
			expect(handle.prompts).toHaveLength(1);

			const budgetStopAt = Date.now();
			// 3rd assistant turn crosses the 1.5x stop threshold mid-wait.
			sessionPushTurn?.(createAssistantStopMessage("exploring 3", "aborted"));

			const result = await runPromise;

			expect(Date.now() - budgetStopAt).toBeLessThan(500);
			expect(handle.prompts).toHaveLength(2);
			expect(handle.prompts[1]?.text).toMatch(/request budget/);
			expect(handle.prompts[1]?.options?.toolChoice).toEqual({ type: "tool", name: "yield" });
			expect(result.exitCode).toBe(0);
			expect(result.aborted).toBe(false);
			expect(JSON.parse(result.output)).toEqual({ partialMidWait: true });
		} finally {
			ownerJobGate.resolve("late completion");
			await runPromise.catch(() => {});
		}
	});
});
