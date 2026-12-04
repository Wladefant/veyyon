import { afterEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@veyyon/coding-agent/config/settings";
import type { AgentSession } from "@veyyon/coding-agent/session/agent-session";
import type { AgentSessionEvent } from "@veyyon/coding-agent/session/agent-session-types";
import {
	createAgentRunMonitor,
	PHASE_WATCHDOG_LIMITS_MS,
	WATCHDOG_TRANSPORT_SLACK_MS,
} from "@veyyon/coding-agent/task/run-monitor";
import type { AgentDefinition } from "@veyyon/coding-agent/task/types";

const agent: AgentDefinition = {
	name: "task",
	description: "Task agent",
	systemPrompt: "Do the task.",
	source: "bundled",
};

function createMonitor(options?: { model?: Record<string, unknown>; settings?: Settings; maxRuntimeMs?: number }) {
	const monitor = createAgentRunMonitor({
		index: 0,
		id: "phase-test",
		agent,
		task: "test phase watchdog",
		settings: options?.settings,
		parentIrcTimeoutMs: options?.settings?.get("irc.timeoutMs"),
		softRequestBudget: 0,
		softRequestBudgetNotice: false,
		maxRuntimeMs: options?.maxRuntimeMs ?? 0,
	});
	let listener: ((event: AgentSessionEvent) => void) | undefined;
	const abort = vi.fn(async () => {});
	const session = {
		model: options?.model ?? { id: "test-model" },
		subscribe: vi.fn((callback: (event: AgentSessionEvent) => void) => {
			listener = callback;
			return vi.fn();
		}),
		abort,
	} as unknown as AgentSession;
	monitor.setActiveSession(session);
	monitor.attach(session);
	activeMonitors.push(monitor);
	return {
		monitor,
		abort,
		emit(event: AgentSessionEvent) {
			listener?.(event);
		},
	};
}

function event(type: string, fields: Record<string, unknown> = {}): AgentSessionEvent {
	return { type, ...fields } as AgentSessionEvent;
}

function taskChildUpdate(toolCallId: string, children: Array<{ id: string; status: string; currentToolDeadlineMs?: number }>) {
	return event("tool_execution_update", {
		toolName: "task",
		toolCallId,
		partialResult: { details: { results: [], totalDurationMs: 0, progress: children } },
	});
}

const activeMonitors: Array<{ finish: () => void }> = [];

afterEach(() => {
	for (const { finish } of activeMonitors.splice(0)) finish();
	vi.useRealTimers();
});

describe("run monitor phase supervision", () => {
	it("allows the provider default first-response window before declaring a stall", () => {
		vi.useFakeTimers();
		const { monitor, emit } = createMonitor();
		emit(event("agent_start"));
		emit(event("turn_start"));
		vi.advanceTimersByTime(299_999);
		expect(monitor.abortSignal.aborted).toBe(false);
		monitor.finish();
	});

	it("renews the watchdog for nonempty thinking deltas", () => {
		vi.useFakeTimers();
		const { monitor, emit } = createMonitor();
		emit(event("message_start", { message: { role: "assistant", content: [] } }));
		vi.advanceTimersByTime(299_999);
		emit(
			event("message_update", {
				message: { role: "assistant", content: [] },
				assistantMessageEvent: { type: "thinking_delta", delta: "reasoning" },
			}),
		);
		vi.advanceTimersByTime(120_001);
		expect(monitor.abortSignal.aborted).toBe(false);
		monitor.finish();
	});

	it("renews the watchdog when a retry changes the active model", () => {
		vi.useFakeTimers();
		const { monitor, emit } = createMonitor();
		emit(event("agent_start"));
		vi.advanceTimersByTime(PHASE_WATCHDOG_LIMITS_MS.startup - 1);
		emit(event("retry_fallback_applied", { from: "first", to: "fallback" }));
		vi.advanceTimersByTime(PHASE_WATCHDOG_LIMITS_MS.startup - 1);
		expect(monitor.abortSignal.aborted).toBe(false);
		vi.advanceTimersByTime(1);
		expect(monitor.abortKind()).toBe("stalled");
		monitor.finish();
	});

	it("does not recover into a session that is still streaming after abort", async () => {
		vi.useFakeTimers();
		const { monitor } = createMonitor();
		monitor.setActiveSession({
			isStreaming: true,
			abort: async () => {},
		} as unknown as AgentSession);
		monitor.requestAbort("stalled");
		await monitor.waitForActiveSessionAbort();
		expect(monitor.prepareStallRecovery()).toBe(false);
		expect(monitor.abortKind()).toBe("stalled");
		monitor.finish();
	});

	it("aborts a startup run at the five-minute no-progress boundary", () => {
		vi.useFakeTimers();
		const { monitor } = createMonitor();

		vi.advanceTimersByTime(PHASE_WATCHDOG_LIMITS_MS.startup - 1);
		expect(monitor.abortSignal.aborted).toBe(false);
		vi.advanceTimersByTime(1);
		expect(monitor.abortSignal.aborted).toBe(true);
		expect(monitor.abortKind()).toBe("stalled");
		monitor.finish();
	});

	it("keeps slow session initialization alive, then gives attachment a fresh startup window", () => {
		vi.useFakeTimers();
		const { monitor } = createMonitor();
		monitor.beginSessionInitialization();

		vi.advanceTimersByTime(120_001);
		expect(monitor.abortSignal.aborted).toBe(false);
		expect(monitor.watchdogPhase()).toBe("session-initializing");
		monitor.attach({ subscribe: vi.fn(() => vi.fn()) } as unknown as AgentSession);
		vi.advanceTimersByTime(PHASE_WATCHDOG_LIMITS_MS.startup - 1);
		expect(monitor.abortSignal.aborted).toBe(false);
		expect(monitor.watchdogPhase()).toBe("startup");
		vi.advanceTimersByTime(1);
		expect(monitor.abortSignal.aborted).toBe(true);
		monitor.finish();
	});

	it("cancels an initialization that hangs at its bounded deadline", () => {
		vi.useFakeTimers();
		const { monitor } = createMonitor();
		monitor.beginSessionInitialization();
		vi.advanceTimersByTime(899_999);
		expect(monitor.abortSignal.aborted).toBe(false);
		vi.advanceTimersByTime(1);
		expect(monitor.abortSignal.aborted).toBe(true);
		expect(monitor.abortKind()).toBe("stalled");
		monitor.finish();
	});

	it("does not renew the streaming watchdog for unchanged non-text updates", () => {
		vi.useFakeTimers();
		const { monitor, emit } = createMonitor();
		emit(event("message_start", { message: { role: "assistant", content: [] } }));
		vi.advanceTimersByTime(PHASE_WATCHDOG_LIMITS_MS.streaming - 1);
		emit(
			event("message_update", {
				message: { role: "assistant", content: [] },
				assistantMessageEvent: { type: "thinking_start" },
			}),
		);
		vi.advanceTimersByTime(1);
		expect(monitor.abortSignal.aborted).toBe(true);
		expect(monitor.abortKind()).toBe("stalled");
		monitor.finish();
	});

	it("does not renew the child watchdog for unchanged task updates", () => {
		vi.useFakeTimers();
		const { monitor, emit } = createMonitor();
		emit(event("tool_execution_start", { toolName: "task", toolCallId: "child-1", args: { task: "delegate" } }));
		const details = { results: [], totalDurationMs: 0 };
		emit(event("tool_execution_update", { toolName: "task", toolCallId: "child-1", partialResult: { details } }));
		vi.advanceTimersByTime(1_799_999);
		emit(
			event("tool_execution_update", {
				toolName: "task",
				toolCallId: "child-1",
				partialResult: { details: { results: [], totalDurationMs: 0 } },
			}),
		);
		vi.advanceTimersByTime(1);
		expect(monitor.abortSignal.aborted).toBe(true);
		expect(monitor.abortKind()).toBe("stalled");
		monitor.finish();
	});

	it("renews the child watchdog when task details change", () => {
		vi.useFakeTimers();
		const { monitor, emit } = createMonitor();
		emit(event("tool_execution_start", { toolName: "task", toolCallId: "child-1", args: { task: "delegate" } }));
		emit(
			event("tool_execution_update", {
				toolName: "task",
				toolCallId: "child-1",
				partialResult: { details: { results: [], totalDurationMs: 0 } },
			}),
		);
		vi.advanceTimersByTime(1_799_999);
		emit(
			event("tool_execution_update", {
				toolName: "task",
				toolCallId: "child-1",
				partialResult: { details: { results: [], totalDurationMs: 1 } },
			}),
		);
		vi.advanceTimersByTime(1);
		expect(monitor.abortSignal.aborted).toBe(false);
		vi.advanceTimersByTime(1_799_999);
		expect(monitor.abortSignal.aborted).toBe(true);
		monitor.finish();
	});

	it("resets the streaming stall clock on real progress events, but not display heartbeats", () => {
		vi.useFakeTimers();
		const { monitor, emit } = createMonitor();
		emit(event("message_start", { message: { role: "assistant", content: [] } }));
		vi.advanceTimersByTime(PHASE_WATCHDOG_LIMITS_MS.streaming - 1);
		emit(event("message_update", { message: { role: "assistant", content: [{ type: "text", text: "working" }] } }));
		vi.advanceTimersByTime(PHASE_WATCHDOG_LIMITS_MS.streaming - 2);
		monitor.scheduleProgress(true);
		vi.advanceTimersByTime(1);
		expect(monitor.abortSignal.aborted).toBe(false);
		vi.advanceTimersByTime(1);
		expect(monitor.abortSignal.aborted).toBe(true);
		expect(monitor.abortKind()).toBe("stalled");
		monitor.finish();
	});

	it("uses the tool-running window instead of the shorter streaming window", () => {
		vi.useFakeTimers();
		const { monitor, emit } = createMonitor();
		emit(event("tool_execution_start", { toolName: "read", toolCallId: "read-1", args: { path: "file.ts" } }));
		vi.advanceTimersByTime(899_999);
		expect(monitor.abortSignal.aborted).toBe(false);
		vi.advanceTimersByTime(1);
		expect(monitor.abortSignal.aborted).toBe(true);
		expect(monitor.abortKind()).toBe("stalled");
		monitor.finish();
	});

	it.each(["wait", "send"])("does not stall before a long IRC %s expires", op => {
		vi.useFakeTimers();
		const timeoutMs = 20 * 60_000;
		const settings = Settings.isolated({ "irc.timeoutMs": timeoutMs + 60_000 });
		const { monitor, emit } = createMonitor({ settings });
		emit(event("tool_execution_start", {
			toolName: "irc", toolCallId: "irc-1", args: { op, await: op === "send", timeoutMs },
		}));
		vi.advanceTimersByTime(timeoutMs - 1);
		expect(monitor.abortKind()).toBeUndefined();
		emit(event("tool_execution_end", { toolName: "irc", toolCallId: "irc-1" }));
		vi.advanceTimersByTime(PHASE_WATCHDOG_LIMITS_MS.streaming);
		expect(monitor.abortKind()).toBe("stalled");
	});

	it("stops a stuck IRC wait after its configured timeout and transport slack", () => {
		vi.useFakeTimers();
		const timeoutMs = 20 * 60_000;
		const settings = Settings.isolated({ "irc.timeoutMs": timeoutMs });
		const { monitor, emit } = createMonitor({ settings });
		emit(event("tool_execution_start", { toolName: "irc", toolCallId: "irc-1", args: { op: "wait" } }));
		vi.advanceTimersByTime(timeoutMs + WATCHDOG_TRANSPORT_SLACK_MS - 1);
		expect(monitor.abortKind()).toBeUndefined();
		vi.advanceTimersByTime(1);
		expect(monitor.abortKind()).toBe("stalled");
	});

	it.each([0, 60 * 60_000])("caps a child IRC timeout of %i ms at the configured limit", requestedMs => {
		vi.useFakeTimers();
		const configuredMs = 20 * 60_000;
		const settings = Settings.isolated({ "irc.timeoutMs": configuredMs });
		const { monitor, emit } = createMonitor({ settings });
		emit(event("tool_execution_start", {
			toolName: "irc", toolCallId: "irc-1", args: { op: "wait", timeoutMs: requestedMs },
		}));
		vi.advanceTimersByTime(configuredMs + WATCHDOG_TRANSPORT_SLACK_MS - 1);
		expect(monitor.abortKind()).toBeUndefined();
		vi.advanceTimersByTime(1);
		expect(monitor.abortKind()).toBe("stalled");
	});

	it("does not grant a deadline extension without configured settings", () => {
		vi.useFakeTimers();
		const { monitor, emit } = createMonitor();
		emit(event("tool_execution_start", {
			toolName: "irc", toolCallId: "irc-1", args: { op: "wait", timeoutMs: 0 },
		}));
		vi.advanceTimersByTime(PHASE_WATCHDOG_LIMITS_MS["tool-running"]);
		expect(monitor.abortKind()).toBe("stalled");
	});

	it("keeps the run limit armed during an unbounded IRC wait", () => {
		vi.useFakeTimers();
		const maxRuntimeMs = 20 * 60_000;
		const settings = Settings.isolated({ "irc.timeoutMs": 0 });
		const { monitor, emit } = createMonitor({ maxRuntimeMs, settings });
		emit(event("tool_execution_start", {
			toolName: "irc", toolCallId: "irc-1", args: { op: "wait", timeoutMs: 0 },
		}));
		vi.advanceTimersByTime(maxRuntimeMs - 1);
		expect(monitor.abortKind()).toBeUndefined();
		vi.advanceTimersByTime(1);
		expect(monitor.abortKind()).toBe("timeout");
	});

	it("does not let an unbounded IRC wait hide a parallel stuck tool", () => {
		vi.useFakeTimers();
		const settings = Settings.isolated({ "irc.timeoutMs": 0 });
		const { monitor, emit } = createMonitor({ settings });
		emit(event("tool_execution_start", {
			toolName: "irc", toolCallId: "irc-1", args: { op: "wait", timeoutMs: 0 },
		}));
		emit(event("tool_execution_start", { toolName: "read", toolCallId: "read-1", args: { path: "file.ts" } }));
		vi.advanceTimersByTime(PHASE_WATCHDOG_LIMITS_MS["tool-running"]);
		expect(monitor.abortKind()).toBe("stalled");
	});

	it.each(["bash", "eval"])(
		"keeps a foreground %s tool alive past startup and streaming, then cancels at its tool deadline",
		toolName => {
			vi.useFakeTimers();
			const { monitor, emit } = createMonitor();
			emit(event("tool_execution_start", { toolName, toolCallId: `${toolName}-1`, args: { command: "sleep" } }));
			vi.advanceTimersByTime(899_999);
			expect(monitor.abortSignal.aborted).toBe(false);
			vi.advanceTimersByTime(1);
			expect(monitor.abortSignal.aborted).toBe(true);
			expect(monitor.abortKind()).toBe("stalled");
			monitor.finish();
		},
	);

	it("honors a tool owner's deadline even when it reports no output", () => {
		vi.useFakeTimers();
		const { monitor, emit } = createMonitor();
		const deadlineMs = Date.now() + 20 * 60_000;
		emit(event("tool_execution_start", { toolName: "eval", toolCallId: "cell" }));
		vi.advanceTimersByTime(60_000);
		emit(event("tool_execution_watchdog", { toolCallId: "cell", deadlineMs }));
		vi.advanceTimersByTime(19 * 60_000 - 1);
		expect(monitor.abortKind()).toBeUndefined();
		vi.advanceTimersByTime(1);
		expect(monitor.abortKind()).toBe("stalled");
	});

	it("keeps a quiet live process alive without masking an unprotected parallel tool", () => {
		vi.useFakeTimers();
		const { monitor, emit } = createMonitor();
		const limit = PHASE_WATCHDOG_LIMITS_MS["tool-running"];
		emit(event("tool_execution_start", { toolName: "bash", toolCallId: "process" }));
		emit(event("tool_execution_watchdog", { toolCallId: "process", deadlineMs: Infinity }));
		vi.advanceTimersByTime(limit + 1);
		expect(monitor.abortKind()).toBeUndefined();
		emit(event("tool_execution_start", { toolName: "read", toolCallId: "stuck" }));
		vi.advanceTimersByTime(limit - 1);
		expect(monitor.abortKind()).toBeUndefined();
		vi.advanceTimersByTime(1);
		expect(monitor.abortKind()).toBe("stalled");
	});

	it("does not charge an inline spawn queue wait to the child no-progress window", () => {
		vi.useFakeTimers();
		const { monitor, emit } = createMonitor();
		const toolCallId = "queued-child";
		const reportQueue = (waitingForSpawnSlot: boolean) =>
			emit(
				event("tool_execution_update", {
					toolName: "task",
					toolCallId,
					partialResult: { details: { results: [], totalDurationMs: 0, waitingForSpawnSlot } },
				}),
			);
		emit(event("tool_execution_start", { toolName: "task", toolCallId }));
		const limit = PHASE_WATCHDOG_LIMITS_MS["waiting-child"];
		vi.advanceTimersByTime(limit - 10);
		reportQueue(true);
		vi.advanceTimersByTime(limit + 1);
		expect(monitor.abortKind()).toBeUndefined();

		reportQueue(false);
		vi.advanceTimersByTime(9);
		expect(monitor.abortKind()).toBeUndefined();
		vi.advanceTimersByTime(1);
		expect(monitor.abortKind()).toBe("stalled");
	});

	it.each([
		{ runtimeMs: 0, deadlineMs: 60 * 60_000, reason: "spawn-queue-timeout" },
		{ runtimeMs: 2_000, deadlineMs: 2_000, reason: "timeout" },
	])("keeps the $reason deadline armed during a queue wait", ({ runtimeMs, deadlineMs, reason }) => {
		vi.useFakeTimers();
		const { monitor, emit } = createMonitor({ maxRuntimeMs: runtimeMs });
		const toolCallId = "queued-child";
		emit(event("tool_execution_start", { toolName: "task", toolCallId }));
		const queued = event("tool_execution_update", {
			toolName: "task",
			toolCallId,
			partialResult: { details: { results: [], totalDurationMs: 0, waitingForSpawnSlot: true } },
		});
		emit(queued);
		vi.advanceTimersByTime(deadlineMs - 1);
		expect(monitor.abortKind()).toBeUndefined();
		emit(queued);
		vi.advanceTimersByTime(1);
		expect(monitor.abortKind()).toBe(reason);
	});

	it("gives a task call the thirty-minute wait window", () => {
		vi.useFakeTimers();
		const { monitor, emit } = createMonitor();
		emit(event("tool_execution_start", { toolName: "task", toolCallId: "child-1", args: { task: "delegate" } }));
		vi.advanceTimersByTime(1_799_999);
		expect(monitor.abortSignal.aborted).toBe(false);
		vi.advanceTimersByTime(1);
		expect(monitor.abortSignal.aborted).toBe(true);
		expect(monitor.abortKind()).toBe("stalled");
		monitor.finish();
	});

	it("reports a bounded IRC wait deadline in its own progress for the parent watchdog", () => {
		vi.useFakeTimers();
		const timeoutMs = 20 * 60_000;
		const settings = Settings.isolated({ "irc.timeoutMs": timeoutMs });
		const { monitor, emit } = createMonitor({ settings });
		emit(event("tool_execution_start", { toolName: "irc", toolCallId: "irc-1", args: { op: "wait" } }));
		expect(monitor.progress.currentToolDeadlineMs).toBe(Date.now() + timeoutMs + WATCHDOG_TRANSPORT_SLACK_MS);
		emit(event("tool_execution_end", { toolName: "irc", toolCallId: "irc-1" }));
		expect(monitor.progress.currentToolDeadlineMs).toBeUndefined();
		monitor.finish();
	});

	it("keeps an IRC wait's deadline reported when a parallel tool ends first", () => {
		vi.useFakeTimers();
		const timeoutMs = 40 * 60_000;
		const settings = Settings.isolated({ "irc.timeoutMs": timeoutMs });
		const { monitor, emit } = createMonitor({ settings });
		emit(event("tool_execution_start", { toolName: "irc", toolCallId: "irc-1", args: { op: "wait" } }));
		emit(event("tool_execution_start", { toolName: "read", toolCallId: "read-1", args: { path: "file.ts" } }));
		emit(event("tool_execution_end", { toolName: "read", toolCallId: "read-1" }));
		expect(monitor.progress.currentToolDeadlineMs).toBe(Date.now() + timeoutMs + WATCHDOG_TRANSPORT_SLACK_MS);
		emit(event("tool_execution_end", { toolName: "irc", toolCallId: "irc-1" }));
		expect(monitor.progress.currentToolDeadlineMs).toBeUndefined();
		monitor.finish();
	});

	it("holds a parent task past its thirty-minute window while the child waits on a bounded IRC wait", () => {
		vi.useFakeTimers();
		const waitMs = 40 * 60_000;
		const { monitor, emit } = createMonitor();
		emit(event("tool_execution_start", { toolName: "task", toolCallId: "child-1", args: { task: "review" } }));
		emit(taskChildUpdate("child-1", [{ id: "lane-1", status: "running", currentToolDeadlineMs: Date.now() + waitMs }]));
		vi.advanceTimersByTime(waitMs + WATCHDOG_TRANSPORT_SLACK_MS - 1);
		expect(monitor.abortKind()).toBeUndefined();
		vi.advanceTimersByTime(1);
		expect(monitor.abortKind()).toBe("stalled");
		monitor.finish();
	});

	it("does not extend a parent task watch for a parallel tool beside the child's wait", () => {
		vi.useFakeTimers();
		const { monitor, emit } = createMonitor();
		emit(event("tool_execution_start", { toolName: "task", toolCallId: "child-1", args: { task: "review" } }));
		emit(taskChildUpdate("child-1", [{ id: "lane-1", status: "running", currentToolDeadlineMs: Date.now() + 40 * 60_000 }]));
		emit(event("tool_execution_start", { toolName: "read", toolCallId: "read-1", args: { path: "file.ts" } }));
		vi.advanceTimersByTime(PHASE_WATCHDOG_LIMITS_MS["waiting-child"] - 1);
		expect(monitor.abortKind()).toBeUndefined();
		vi.advanceTimersByTime(1);
		expect(monitor.abortKind()).toBe("stalled");
		monitor.finish();
	});

	it("does not time out a parent task while its child waits without bound, so only the run cap applies", () => {
		vi.useFakeTimers();
		const maxRuntimeMs = 2 * 60 * 60_000;
		const { monitor, emit } = createMonitor({ maxRuntimeMs });
		emit(event("tool_execution_start", { toolName: "task", toolCallId: "child-1", args: { task: "review" } }));
		emit(taskChildUpdate("child-1", [{ id: "lane-1", status: "running", currentToolDeadlineMs: Number.MAX_SAFE_INTEGER }]));
		vi.advanceTimersByTime(maxRuntimeMs - 1);
		expect(monitor.abortKind()).toBeUndefined();
		vi.advanceTimersByTime(1);
		expect(monitor.abortKind()).toBe("timeout");
		monitor.finish();
	});

	it("resumes the streaming window once the child's wait returns and the task ends", () => {
		vi.useFakeTimers();
		const { monitor, emit } = createMonitor();
		emit(event("tool_execution_start", { toolName: "task", toolCallId: "child-1", args: { task: "review" } }));
		emit(taskChildUpdate("child-1", [{ id: "lane-1", status: "running", currentToolDeadlineMs: Date.now() + 10 * 60_000 }]));
		vi.advanceTimersByTime(10 * 60_000);
		emit(taskChildUpdate("child-1", [{ id: "lane-1", status: "completed" }]));
		emit(event("tool_execution_end", { toolName: "task", toolCallId: "child-1" }));
		vi.advanceTimersByTime(PHASE_WATCHDOG_LIMITS_MS.streaming - 1);
		expect(monitor.abortKind()).toBeUndefined();
		vi.advanceTimersByTime(1);
		expect(monitor.abortKind()).toBe("stalled");
		monitor.finish();
	});

	it("stops holding a parent task for a child that drops out of later progress", () => {
		vi.useFakeTimers();
		const { monitor, emit } = createMonitor();
		emit(event("tool_execution_start", { toolName: "task", toolCallId: "child-1", args: { task: "review" } }));
		emit(taskChildUpdate("child-1", [{ id: "lane-1", status: "running", currentToolDeadlineMs: Date.now() + 40 * 60_000 }]));
		vi.advanceTimersByTime(60_000);
		emit(taskChildUpdate("child-1", []));
		vi.advanceTimersByTime(PHASE_WATCHDOG_LIMITS_MS["waiting-child"] - 1);
		expect(monitor.abortKind()).toBeUndefined();
		vi.advanceTimersByTime(1);
		expect(monitor.abortKind()).toBe("stalled");
		monitor.finish();
	});

	it("cancels a job poll that never returns at the tool deadline", () => {
		vi.useFakeTimers();
		const { monitor, emit } = createMonitor();
		emit(event("tool_execution_start", { toolName: "job", toolCallId: "job-1", args: { poll: ["job-a"] } }));
		vi.advanceTimersByTime(PHASE_WATCHDOG_LIMITS_MS["tool-running"] - 1);
		expect(monitor.abortSignal.aborted).toBe(false);
		vi.advanceTimersByTime(1);
		expect(monitor.abortKind()).toBe("stalled");
		monitor.finish();
	});

	it("names the stuck tool in the stall reason", () => {
		vi.useFakeTimers();
		const { monitor, emit } = createMonitor();
		emit(event("tool_execution_start", { toolName: "read", toolCallId: "read-1", args: { path: "file.ts" } }));
		vi.advanceTimersByTime(PHASE_WATCHDOG_LIMITS_MS["tool-running"]);
		expect(monitor.abortKind()).toBe("stalled");
		expect(monitor.resolveAbortReasonText()).toBe("Agent stalled after 1 no-progress interval(s) while running read");
		monitor.finish();
	});

	it("keeps resetting on repeated progress and clears the watchdog on finish", () => {
		vi.useFakeTimers();
		const { monitor, emit } = createMonitor();
		emit(event("message_start", { message: { role: "assistant", content: [] } }));
		for (let i = 0; i < 4; i++) {
			vi.advanceTimersByTime(PHASE_WATCHDOG_LIMITS_MS.streaming - 1);
			emit(
				event("message_update", { message: { role: "assistant", content: [{ type: "text", text: `step ${i}` }] } }),
			);
			expect(monitor.abortSignal.aborted).toBe(false);
		}
		monitor.finish();
		vi.advanceTimersByTime(PHASE_WATCHDOG_LIMITS_MS.streaming);
		expect(monitor.abortSignal.aborted).toBe(false);
		expect(monitor.abortKind()).toBeUndefined();
	});

	it("scales the streaming watchdog above an elevated provider first-event timeout", () => {
		vi.useFakeTimers();
		const previous = process.env.VEYYON_STREAM_FIRST_EVENT_TIMEOUT_MS;
		process.env.VEYYON_STREAM_FIRST_EVENT_TIMEOUT_MS = "420000";
		try {
			const { monitor, emit } = createMonitor();
			emit(event("agent_start"));
			vi.advanceTimersByTime(420_000 + WATCHDOG_TRANSPORT_SLACK_MS - 1);
			expect(monitor.abortSignal.aborted).toBe(false);
			vi.advanceTimersByTime(1);
			expect(monitor.abortSignal.aborted).toBe(true);
			expect(monitor.abortKind()).toBe("stalled");
			monitor.finish();
		} finally {
			if (previous === undefined) delete process.env.VEYYON_STREAM_FIRST_EVENT_TIMEOUT_MS;
			else process.env.VEYYON_STREAM_FIRST_EVENT_TIMEOUT_MS = previous;
		}
	});

	it("scales the startup and streaming watchdogs from model.compat.streamIdleTimeoutMs", () => {
		vi.useFakeTimers();
		const { monitor } = createMonitor({
			model: { id: "slow-local-model", compat: { streamIdleTimeoutMs: 420_000 } },
		});
		vi.advanceTimersByTime(420_000 + WATCHDOG_TRANSPORT_SLACK_MS - 1);
		expect(monitor.abortSignal.aborted).toBe(false);
		vi.advanceTimersByTime(1);
		expect(monitor.abortSignal.aborted).toBe(true);
		expect(monitor.abortKind()).toBe("stalled");
		monitor.finish();
	});

	it("scales the streaming watchdog from providers.streamIdleTimeoutSeconds settings", () => {
		vi.useFakeTimers();
		const settings = Settings.isolated({ "providers.streamIdleTimeoutSeconds": 420 });
		const { monitor, emit } = createMonitor({ settings });
		emit(event("agent_start"));
		vi.advanceTimersByTime(420_000 + WATCHDOG_TRANSPORT_SLACK_MS - 1);
		expect(monitor.abortSignal.aborted).toBe(false);
		vi.advanceTimersByTime(1);
		expect(monitor.abortSignal.aborted).toBe(true);
		expect(monitor.abortKind()).toBe("stalled");
		monitor.finish();
	});
});
