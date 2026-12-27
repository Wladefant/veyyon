import { afterEach, describe, expect, it, vi } from "bun:test";
import { setImmediate } from "node:timers/promises";
import type { ModelRegistry } from "@veyyon/coding-agent/config/model-registry";
import { Settings } from "@veyyon/coding-agent/config/settings";
import type { BuiltSkillPromptMessage, Skill } from "@veyyon/coding-agent/extensibility/skills";
import * as skillsModule from "@veyyon/coding-agent/extensibility/skills";
import * as sdkModule from "@veyyon/coding-agent/sdk";
import { runSubprocess } from "@veyyon/coding-agent/task/executor";
import { PHASE_WATCHDOG_LIMITS_MS } from "@veyyon/coding-agent/task/run-monitor";
import type { AgentDefinition } from "@veyyon/coding-agent/task/types";
import { logger } from "@veyyon/utils";
import {
	createMockSession,
	createMockSessionHandle,
	createSessionResult,
	yieldSuccessEvent,
} from "../helpers/agent-session";
import { useIsolatedAgentDir } from "../helpers/isolated-agent-dir";

useIsolatedAgentDir();

async function advanceTimersAndFlush(durationMs: number): Promise<void> {
	vi.advanceTimersByTime(durationMs);
	await Promise.resolve();
	await Promise.resolve();
}

describe("runSubprocess startup diagnostics", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	const baseAgent: AgentDefinition = {
		name: "task",
		description: "test",
		systemPrompt: "test",
		source: "bundled",
	};

	const baseOptions = {
		cwd: "/tmp",
		agent: baseAgent,
		task: "do work",
		index: 0,
		id: "agent-startup-diag",
		modelRegistry: { refresh: async () => {} } as unknown as ModelRegistry,
		enableLsp: false,
	};
	it("records transcript open independently from launch-grant persistence while keeping sessionOpenMs inclusive", async () => {
		const debugSpy = vi.spyOn(logger, "debug");
		let now = 1000;
		vi.spyOn(performance, "now").mockImplementation(() => now);
		const session = createMockSession(({ emit }) => {
			emit(yieldSuccessEvent({ ok: true }, "timing-split"));
		});
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async () => {
			now += 5;
			return createSessionResult(session);
		});

		const withGrant = await runSubprocess({
			...baseOptions,
			id: "agent-timing-with-grant",
			settings: Settings.isolated({ "agent.maxRuntimeMs": 0 }),
			beforeChildStart: async () => {
				now += 25;
			},
		});
		expect(withGrant.exitCode).toBe(0);
		const withGrantCall = debugSpy.mock.calls.find(
			([message, context]) =>
				message === "agent launch timing" &&
				(context as Record<string, unknown> | undefined)?.id === "agent-timing-with-grant",
		);
		expect(withGrantCall).toBeDefined();
		const withGrantTiming = withGrantCall![1] as Record<string, number | undefined>;
		expect(typeof withGrantTiming.transcriptOpenMs).toBe("number");
		expect(typeof withGrantTiming.launchGrantMs).toBe("number");
		expect(withGrantTiming.launchGrantMs!).toBeGreaterThanOrEqual(15);
		expect(typeof withGrantTiming.sessionOpenMs).toBe("number");
		expect(withGrantTiming.sessionOpenMs!).toBeGreaterThanOrEqual(
			withGrantTiming.transcriptOpenMs! + withGrantTiming.launchGrantMs! - 2,
		);

		const withoutGrant = await runSubprocess({
			...baseOptions,
			id: "agent-timing-without-grant",
			settings: Settings.isolated({ "agent.maxRuntimeMs": 0 }),
		});
		expect(withoutGrant.exitCode).toBe(0);

		const withoutGrantCall = debugSpy.mock.calls.find(
			([message, context]) =>
				message === "agent launch timing" &&
				(context as Record<string, unknown> | undefined)?.id === "agent-timing-without-grant",
		);
		expect(withoutGrantCall).toBeDefined();
		const withoutGrantTiming = withoutGrantCall![1] as Record<string, number | undefined>;
		expect(typeof withoutGrantTiming.transcriptOpenMs).toBe("number");
		expect(withoutGrantTiming.launchGrantMs).toBeUndefined();
		expect(typeof withoutGrantTiming.sessionOpenMs).toBe("number");
	});

	it("reports the concrete setup phase when the session-initializing watchdog expires during launch-grant persistence", async () => {
		vi.useFakeTimers();
		const grantStarted = Promise.withResolvers<void>();
		const grantGate = Promise.withResolvers<void>();

		const run = runSubprocess({
			...baseOptions,
			id: "agent-stall-launch-grant",
			settings: Settings.isolated({ "agent.maxRuntimeMs": 0 }),
			beforeChildStart: async () => {
				grantStarted.resolve();
				await grantGate.promise;
			},
		});

		await grantStarted.promise;
		await advanceTimersAndFlush(PHASE_WATCHDOG_LIMITS_MS["session-initializing"] - 1);
		await advanceTimersAndFlush(1);
		grantGate.resolve();

		const result = await run;
		expect(result.terminalOutcome).toBe("stalled");
		expect(result.aborted).toBe(true);
		expect(result.exitCode).toBe(1);
		expect(result.abortReason).toContain("stalled");
		expect(result.abortReason).toContain("record-launch-grant");
	});

	it("reports create-session and still disposes a late-resolving session when the watchdog expires", async () => {
		vi.useFakeTimers();
		const createStarted = Promise.withResolvers<void>();
		const createGate = Promise.withResolvers<void>();
		const handle = createMockSessionHandle(() => {});
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async () => {
			createStarted.resolve();
			await createGate.promise;
			return createSessionResult(handle.session);
		});

		const run = runSubprocess({
			...baseOptions,
			id: "agent-stall-create-session",
			settings: Settings.isolated({ "agent.maxRuntimeMs": 0 }),
		});

		await createStarted.promise;
		await advanceTimersAndFlush(PHASE_WATCHDOG_LIMITS_MS["session-initializing"]);
		const result = await run;
		expect(result.terminalOutcome).toBe("stalled");
		expect(result.aborted).toBe(true);
		expect(result.exitCode).toBe(1);
		expect(result.abortReason).toContain("stalled");
		expect(result.abortReason).toContain("create-session");

		createGate.resolve();
		for (let i = 0; i < 10; i++) await Promise.resolve();
		expect(handle.disposeCalls()).toBe(1);
	});

	it("reports an autoload watchdog stall before a pending skill read finishes", async () => {
		vi.useFakeTimers();
		const skill: Skill = {
			name: "gated",
			description: "A skill with a pending read",
			filePath: "/skills/gated/SKILL.md",
			baseDir: "/skills/gated",
			source: "user",
		};
		const readStarted = Promise.withResolvers<void>();
		const read = Promise.withResolvers<BuiltSkillPromptMessage>();
		vi.spyOn(skillsModule, "buildSkillPromptMessage").mockImplementation(() => {
			readStarted.resolve();
			return read.promise;
		});
		const handle = createMockSessionHandle(({ emit }) => {
			emit(yieldSuccessEvent({ ok: true }, "unexpected-prompt"));
		});
		const customMessages: unknown[] = [];
		const originalSendCustomMessage = handle.session.sendCustomMessage.bind(handle.session);
		handle.session.sendCustomMessage = async (message, options) => {
			customMessages.push(message);
			return originalSendCustomMessage(message, options);
		};
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(createSessionResult(handle.session));

		const run = runSubprocess({
			...baseOptions,
			id: "agent-stall-autoload-skills",
			settings: Settings.isolated({ "agent.maxRuntimeMs": 0 }),
			autoloadSkills: { kind: "resolved", skills: [skill] },
		});

		await readStarted.promise;
		await advanceTimersAndFlush(PHASE_WATCHDOG_LIMITS_MS["session-initializing"]);
		const stalled = await Promise.race([run, setImmediate()]);

		read.resolve({ message: "Skill contents", details: { name: skill.name, path: skill.filePath, lineCount: 1 } });
		await run;

		expect(stalled?.terminalOutcome).toBe("stalled");
		expect(stalled?.abortReason).toContain("autoload-skills");
		expect(customMessages).toEqual([]);
		expect(handle.prompts).toEqual([]);
	});

	it("keeps explicit upstream cancellation during setup classified as cancelled", async () => {
		const controller = new AbortController();
		const grantStarted = Promise.withResolvers<void>();
		const grantGate = Promise.withResolvers<void>();

		const run = runSubprocess({
			...baseOptions,
			id: "agent-cancel-during-setup",
			settings: Settings.isolated({ "agent.maxRuntimeMs": 0 }),
			signal: controller.signal,
			beforeChildStart: async () => {
				grantStarted.resolve();
				await grantGate.promise;
			},
		});

		await grantStarted.promise;
		controller.abort("operator stopped");
		const result = await run;
		grantGate.resolve();

		expect(result.terminalOutcome).toBe("cancelled");
		expect(result.aborted).toBe(true);
		expect(result.exitCode).toBe(1);
		expect(result.abortReason).toBe("operator stopped");
	});
});
