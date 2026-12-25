/**
 * WHY: `repeatMode: "always"` rules must fire at most once on the turn their reminder lands in,
 * rather than re-triggering inside the same turn or looping on the interrupt retry / deferred
 * continuation / tool-aside turn their own reminder spawned.
 *
 * Class closed: any TTSR delivery path (interrupt retry in either task-vs-turn_end ordering,
 * deferred follow-up continuation, tool-scoped aside, same-turn re-match, or session restore)
 * where a `repeatMode: "always"` rule could re-fire before the turn carrying its reminder ends,
 * while verifying `once`, `per-compact`, and `after-gap` / `repeatGap` semantics stay intact.
 *
 * Gap left: end-to-end provider streaming and real 50ms wall-clock timers are driven deterministically
 * through the real `TtsrRuntime` and `TtsrManager` on a recording `TtsrRuntimeHost`.
 */
import { describe, expect, it } from "bun:test";
import type { AfterToolCallContext, AgentMessage } from "@veyyon/agent-core";
import type { AssistantMessage, AssistantMessageEvent } from "@veyyon/ai";
import type { TtsrSettings } from "@veyyon/coding-agent/config/settings";
import type { Rule } from "@veyyon/coding-agent/discovery/capability/rule";
import { buildRuleFromMarkdown, createSourceMeta } from "@veyyon/coding-agent/discovery/helpers";
import { TtsrManager, type TtsrMatchContext } from "@veyyon/coding-agent/export/ttsr";
import type { ScheduledAgentContinueOptions } from "@veyyon/coding-agent/session/agent-session-types";
import { TtsrRuntime, type TtsrRuntimeHost } from "@veyyon/coding-agent/session/runtime/ttsr-runtime";

const TEXT: TtsrMatchContext = { source: "text" };

const BASE_SETTINGS: TtsrSettings = {
	enabled: true,
	contextMode: "discard",
	interruptMode: "always",
	repeatMode: "once",
	repeatGap: 10,
};

function createManager(overrides: Partial<TtsrSettings> = {}): TtsrManager {
	return new TtsrManager({ ...BASE_SETTINGS, ...overrides });
}

/** A probe-check rule loaded from markdown, so frontmatter parsing is part of the path under test. */
function probeRule(frontmatter: string, scope = "text"): Rule {
	const content = `---
condition: '\\b[Pp]robes?\\b'
scope: ${scope}
${frontmatter}---
Check the claim before continuing.
`;
	return buildRuleFromMarkdown(
		"probe-check.md",
		content,
		"/repo/probe-check.md",
		createSourceMeta("test", "/repo/probe-check.md", "project"),
	);
}

/** Stream one completed assistant text whose reminder lands inside the turn, then end the turn. */
function completeTurn(manager: TtsrManager, text: string): string[] {
	manager.resetBuffer();
	const matches = manager.checkDelta(text, TEXT);
	manager.markInjected(matches);
	manager.incrementMessageCount();
	return matches.map(rule => rule.name);
}

interface RuntimeTurnHarness {
	runtime: TtsrRuntime;
	manager: TtsrManager;
	messages: AgentMessage[];
	queuedFollowUps: AgentMessage[];
	appended: AgentMessage[];
	injectionLog: string[][];
	continues: () => number;
	scheduledContinues: () => number;
	respond: (text: string) => Promise<boolean>;
}

/**
 * Stand up a real `TtsrRuntime` + `TtsrManager` over a recording host and drive assistant turns
 * in agent-loop order (queued follow-ups deliver and persist at the start of the next turn;
 * interrupt post-prompt tasks run either after or before the aborted turn's `turn_end`).
 */
function runtimeHarness(
	frontmatter: string,
	{ retryTaskFirst = false, scope = "text" }: { retryTaskFirst?: boolean; scope?: string } = {},
): RuntimeTurnHarness {
	const messages: AgentMessage[] = [];
	const queuedFollowUps: AgentMessage[] = [];
	const appended: AgentMessage[] = [];
	const injectionLog: string[][] = [];
	let postPromptTask: ((signal: AbortSignal) => Promise<void>) | undefined;
	let continueCount = 0;
	let scheduledContinueCount = 0;
	let timestamp = 0;

	const host: TtsrRuntimeHost = {
		agent: {
			state: { messages, tools: [], isStreaming: false },
			abort: () => {},
			followUp: message => {
				queuedFollowUps.push(message);
			},
			appendMessage: message => {
				appended.push(message);
				messages.push(message);
			},
			replaceMessages: next => {
				messages.splice(0, messages.length, ...next);
			},
			hasQueuedMessages: () => queuedFollowUps.length > 0,
			continue: async () => {
				continueCount += 1;
			},
		},
		sessionStore: {
			getCwd: () => "/repo",
			appendCustomMessageEntry: () => "entry",
			appendTtsrInjection: names => {
				injectionLog.push([...names]);
				return "entry";
			},
		},
		argotEnabled: () => false,
		argotLoaded: () => false,
		promptGeneration: () => 0,
		emitSessionEventDetached: () => {},
		scheduleAgentContinue: (_options: ScheduledAgentContinueOptions) => {
			scheduledContinueCount += 1;
		},
		schedulePostPromptTask: task => {
			postPromptTask = task;
		},
	};

	const manager = createManager({ interruptMode: "always", repeatMode: "once", repeatGap: 10 });
	const rule = probeRule(frontmatter, scope);
	if (!manager.addRule(rule)) {
		throw new Error(`Rule ${rule.name} was refused by TtsrManager`);
	}
	const runtime = new TtsrRuntime(host, manager);

	async function runPostPromptTask(): Promise<void> {
		const task = postPromptTask;
		postPromptTask = undefined;
		await task?.(new AbortController().signal);
	}

	async function respond(text: string): Promise<boolean> {
		for (const delivered of queuedFollowUps.splice(0)) {
			messages.push(delivered);
			if (delivered.role === "custom" && delivered.customType === "ttsr-injection") {
				runtime.onInjectionPersisted(delivered.details);
			}
		}
		const message = {
			role: "assistant",
			content: [],
			timestamp: ++timestamp,
			stopReason: "stop",
		} as unknown as AssistantMessage;
		messages.push(message);
		runtime.onTurnStart();
		const assistantEvent = {
			type: "text_delta",
			contentIndex: 0,
			delta: text,
			partial: message,
		} as unknown as AssistantMessageEvent;
		const interrupted = await runtime.observeStreamDelta(message, assistantEvent);
		runtime.onAssistantSettled({
			...message,
			stopReason: interrupted ? "aborted" : "stop",
		});
		if (interrupted && retryTaskFirst) {
			await runPostPromptTask();
		}
		runtime.onTurnEnd();
		if (interrupted && !retryTaskFirst) {
			await runPostPromptTask();
		}
		return interrupted;
	}

	return {
		runtime,
		manager,
		messages,
		queuedFollowUps,
		appended,
		injectionLog,
		continues: () => continueCount,
		scheduledContinues: () => scheduledContinueCount,
		respond,
	};
}

describe("TTSR repeatMode: always same-turn gating", () => {
	it("parses repeatMode: always from frontmatter and fires at most once per turn", () => {
		const rule = probeRule("repeatMode: always\n");
		expect(rule.repeatMode).toBe("always");

		const manager = createManager({ repeatMode: "once", repeatGap: 10 });
		expect(manager.addRule(rule)).toBe(true);

		// First match in turn 0 fires; after marking injected, a second match in the same turn is gated.
		expect(manager.checkDelta("I'll probe the endpoint.", TEXT).map(r => r.name)).toEqual(["probe-check"]);
		manager.markInjected([rule]);
		manager.resetBuffer();
		expect(manager.checkDelta("Probing again in the same turn.", TEXT)).toEqual([]);

		// Advancing the turn re-arms the rule even though global repeatGap is 10.
		manager.incrementMessageCount();
		expect(completeTurn(manager, "Probe results look fine.")).toEqual(["probe-check"]);
		expect(completeTurn(manager, "Two probes came back empty.")).toEqual(["probe-check"]);
		expect(completeTurn(manager, "The build is green.")).toEqual([]);
	});

	it("keeps always at a one-turn gap even when the rule also declares repeatGap: 0", () => {
		const rule = probeRule("repeatMode: always\nrepeatGap: 0\n");
		const manager = createManager({ repeatMode: "once", repeatGap: 0 });
		manager.addRule(rule);

		expect(manager.checkDelta("I'll probe the endpoint.", TEXT).map(r => r.name)).toEqual(["probe-check"]);
		manager.markInjected([rule]);
		manager.resetBuffer();
		expect(manager.checkDelta("Second probe on the same turn.", TEXT)).toEqual([]);

		manager.incrementMessageCount();
		manager.resetBuffer();
		expect(manager.checkDelta("Probe on the next turn.", TEXT).map(r => r.name)).toEqual(["probe-check"]);
	});

	it("never lowers a future deliveryTurn record and sits out turn 0 after restoreInjected", () => {
		const rule = probeRule("repeatMode: always\n");
		const manager = createManager({ repeatMode: "once" });
		manager.addRule(rule);

		// Reserve turn 1 (e.g., an interrupt's retry turn), then receive a same-turn mark on turn 0.
		manager.markInjectedByNames(["probe-check"], 1);
		manager.markInjectedByNames(["probe-check"]);

		manager.incrementMessageCount(); // turn 1: still exempt because deliveryTurn was 1
		manager.resetBuffer();
		expect(manager.checkDelta("Probe during retry turn.", TEXT)).toEqual([]);

		manager.incrementMessageCount(); // turn 2: eligible again
		manager.resetBuffer();
		expect(manager.checkDelta("Probe after retry turn.", TEXT).map(r => r.name)).toEqual(["probe-check"]);

		// Restored rules sit out turn 0 and become eligible on turn 1.
		const resumed = createManager({ repeatMode: "once" });
		resumed.addRule(rule);
		resumed.restoreInjected(["probe-check"]);
		expect(resumed.checkDelta("Probe right after resume.", TEXT)).toEqual([]);
		resumed.incrementMessageCount();
		resumed.resetBuffer();
		expect(resumed.checkDelta("Probe on turn after resume.", TEXT).map(r => r.name)).toEqual(["probe-check"]);
	});

	it("preserves once, per-compact, and after-gap repeatGap semantics", () => {
		const onceManager = createManager({ repeatMode: "once" });
		onceManager.addRule(probeRule(""));
		expect(completeTurn(onceManager, "I'll probe the endpoint.")).toEqual(["probe-check"]);
		expect(completeTurn(onceManager, "I'll probe again.")).toEqual([]);

		const gapManager = createManager({ repeatMode: "once", repeatGap: 3 });
		gapManager.addRule(probeRule("repeatMode: after-gap\n"));
		expect(completeTurn(gapManager, "I'll probe the endpoint.")).toEqual(["probe-check"]);
		expect(completeTurn(gapManager, "Probe again.")).toEqual([]);
		expect(completeTurn(gapManager, "Probe once more.")).toEqual([]);
		expect(completeTurn(gapManager, "And probe a third time.")).toEqual(["probe-check"]);

		const zeroGapRule = probeRule("repeatMode: after-gap\nrepeatGap: 0\n");
		const zeroGapManager = createManager({ repeatMode: "once", repeatGap: 10 });
		zeroGapManager.addRule(zeroGapRule);
		expect(zeroGapManager.checkDelta("Probe once.", TEXT).map(r => r.name)).toEqual(["probe-check"]);
		zeroGapManager.markInjected([zeroGapRule]);
		zeroGapManager.resetBuffer();
		expect(zeroGapManager.checkDelta("Probe again same turn.", TEXT).map(r => r.name)).toEqual(["probe-check"]);

		const compactManager = createManager({ repeatMode: "once" });
		compactManager.addRule(probeRule("repeatMode: per-compact\n"));
		expect(completeTurn(compactManager, "I'll probe the endpoint.")).toEqual(["probe-check"]);
		expect(completeTurn(compactManager, "Probe on turn 2.")).toEqual([]);
		compactManager.resetForCompaction();
		expect(completeTurn(compactManager, "Probe after compaction.")).toEqual(["probe-check"]);
	});

	it.each([
		["after", false],
		["before", true],
	])(
		"never re-interrupts the retry its own interrupt scheduled (retry task %s turn_end)",
		async (_, retryTaskFirst) => {
			const { respond, appended, injectionLog, continues } = runtimeHarness("repeatMode: always\n", {
				retryTaskFirst,
			});

			expect(await respond("I'll probe the endpoint.")).toBe(true);
			expect(continues()).toBe(1);
			expect(appended).toHaveLength(1);
			expect(injectionLog).toEqual([["probe-check"]]);

			// The retry repeats the violation on the reminder's turn: no second interrupt or retry.
			expect(await respond("I'll probe the endpoint.")).toBe(false);
			expect(continues()).toBe(1);
			expect(appended).toHaveLength(1);
			expect(injectionLog).toEqual([["probe-check"]]);

			// Once the retry turn ends, a later matching turn interrupts again.
			expect(await respond("Probe results look fine.")).toBe(true);
			expect(continues()).toBe(2);
			expect(appended).toHaveLength(2);
			expect(injectionLog).toEqual([["probe-check"], ["probe-check"]]);
		},
	);

	it("never re-queues a deferred reminder from the continuation it spawned, then fires on the next turn", async () => {
		const { respond, queuedFollowUps, injectionLog, scheduledContinues } = runtimeHarness(
			"repeatMode: always\ninterruptMode: never\n",
		);

		expect(await respond("I'll probe the endpoint.")).toBe(false);
		expect(queuedFollowUps).toHaveLength(1);
		expect(scheduledContinues()).toBe(1);

		// The continuation answering the reminder repeats the match: queuing again would loop forever.
		expect(await respond("I'll probe the endpoint.")).toBe(false);
		expect(queuedFollowUps).toHaveLength(0);
		expect(scheduledContinues()).toBe(1);
		expect(injectionLog).toEqual([["probe-check"]]);

		// Next turn after the continuation ends fires again.
		expect(await respond("Probe results look fine.")).toBe(false);
		expect(queuedFollowUps).toHaveLength(1);
		expect(scheduledContinues()).toBe(2);
	});

	it("suppresses sibling tool calls and the aside-delivery turn for tool-scoped always rules, then re-arms next turn", async () => {
		const { runtime, messages, injectionLog } = runtimeHarness("repeatMode: always\ninterruptMode: never\n", {
			scope: "tool",
		});

		async function streamToolCall(callId: string, argsText: string): Promise<boolean> {
			const message = {
				role: "assistant",
				content: [{ type: "toolCall", id: callId, name: "bash", arguments: { command: argsText } }],
				timestamp: messages.length + 1,
				stopReason: "stop",
			} as unknown as AssistantMessage;
			messages.push(message);
			const event = {
				type: "toolcall_delta",
				contentIndex: 0,
				delta: argsText,
				partial: message,
			} as unknown as AssistantMessageEvent;
			return runtime.observeStreamDelta(message, event);
		}

		function afterTool(callId: string): void {
			const ctx = {
				toolCall: { type: "toolCall", id: callId, name: "bash", arguments: {} },
				result: { content: [{ type: "text", text: "ok" }], details: {} },
				isError: false,
			} as unknown as AfterToolCallContext;
			runtime.afterToolCall(ctx);
		}

		// Turn 0: two matching sibling tool calls only bucket once.
		runtime.onTurnStart();
		expect(await streamToolCall("tc-1", "probe --host api")).toBe(false);
		expect(await streamToolCall("tc-2", "probe --host api")).toBe(false);
		afterTool("tc-1");
		afterTool("tc-2");
		runtime.onTurnEnd();

		// Turn 1: aside lands and persists; a matching tool call in this turn stays gated.
		const firstAside = runtime.takePendingToolReminders();
		expect(firstAside?.role).toBe("custom");
		if (firstAside?.role === "custom") {
			expect(firstAside.details).toEqual({ rules: ["probe-check"] });
			runtime.onInjectionPersisted(firstAside.details);
		}
		expect(injectionLog).toEqual([["probe-check"]]);

		runtime.onTurnStart();
		expect(await streamToolCall("tc-3", "probe --host api")).toBe(false);
		afterTool("tc-3");
		expect(runtime.takePendingToolReminders()).toBeNull();
		runtime.onTurnEnd();

		// Turn 2: turn carrying the aside has ended, so the rule fires again.
		runtime.onTurnStart();
		expect(await streamToolCall("tc-4", "probe --host api")).toBe(false);
		afterTool("tc-4");
		runtime.onTurnEnd();
		const secondAside = runtime.takePendingToolReminders();
		expect(secondAside?.role).toBe("custom");
		if (secondAside?.role === "custom") {
			expect(secondAside.details).toEqual({ rules: ["probe-check"] });
		}
	});
});
