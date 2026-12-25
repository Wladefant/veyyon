/**
 * Regression test: parallel plan mode advertises `task` delegation for research, and Gate A must
 * admit non-mutating `task` calls while continuing to block `bash`, mutating spawn options, and
 * explicit `tools.approval.task: "deny"`.
 *
 * `sdk.ts` wires live `planModeActive` into `#toolExecutionContext()`, which caps Gate A to `plan`
 * under both `auto` and `yolo`. Because `TaskTool` strips children spawned during plan mode down to
 * read-only planning tools (`planModeAgent` in `spawn-run.ts`) and disables nested spawns, ordinary
 * planning spawns classify as `"read"` while mutating spawn flags (`isolated`, `grants`,
 * `ownershipLease`) and non-plan-mode spawns remain `"exec"`.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AuthStorage } from "@veyyon/ai";
import { getBundledModel } from "@veyyon/catalog/models";
import { Settings } from "@veyyon/coding-agent/config/settings";
import { planModePrompts } from "@veyyon/coding-agent/prompts/plan-mode/rows";
import { createAgentSession } from "@veyyon/coding-agent/sdk";
import type { AgentSession } from "@veyyon/coding-agent/session/agent-session";
import { type AgentLifecyclePayload, TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "@veyyon/coding-agent/task";
import type { Semaphore } from "@veyyon/coding-agent/task/parallel";
import { resetTreeSpawnSemaphoresForTests, treeSpawnSemaphore } from "@veyyon/coding-agent/task/spawn-semaphore";
import { wasAdmittedInPlanMode, withPlanModeAdmission } from "@veyyon/coding-agent/tools/core/approval";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import { isolatedAuthStorage } from "../helpers/isolated-auth-storage";
import { useIsolatedGlobalSettings } from "../helpers/isolated-global-settings";
import { useTrackedTempDirs } from "../helpers/tracked-temp-dir";

useIsolatedGlobalSettings();

const makeTempDir = useTrackedTempDirs("veyyon-plan-mode-task-approval-");

function textOf(result: { content?: ReadonlyArray<{ type: string; text?: string }> }): string {
	for (const block of result.content ?? []) {
		if (block.type === "text" && typeof block.text === "string") return block.text;
	}
	return "";
}

describe("plan mode task delegation approval", () => {
	let session: AgentSession | undefined;
	let authStorage: AuthStorage | undefined;

	beforeAll(async () => {
		const root = makeTempDir();
		const cwd = path.join(root, "cwd");
		fs.mkdirSync(cwd, { recursive: true });
		const sessionManager = SessionManager.inMemory(cwd);
		authStorage = await isolatedAuthStorage(root);
		const settings = Settings.isolated({
			"async.enabled": false,
			"advisor.enabled": false,
			"bash.autoBackground.enabled": false,
			"bashInterceptor.enabled": false,
			"agent.agents": {
				// Enable the preferred research agent (`scout`) with a deliberately unresolvable model
				// so once Gate A admits `task`, `TaskTool.execute` reaches `prepareSpawn` and settles
				// synchronously without launching a subprocess or network call.
				scout: { enabled: true, model: "nonexistent-provider/no-such-model" },
			},
		});
		const created = await createAgentSession({
			cwd,
			agentDir: root,
			sessionManager,
			authStorage,
			settings,
			model: getBundledModel("openai", "gpt-4o-mini"),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			workspaceTree: { rootPath: cwd, rendered: ".\n", truncated: false, totalLines: 1, agentsMdFiles: [] },
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			toolNames: ["task", "bash"],
		});
		session = created.session;
	}, 30_000);

	afterAll(async () => {
		await session?.dispose();
		authStorage?.close();
	});

	function requireSession(): AgentSession {
		if (!session) throw new Error("Expected initialized session");
		return session;
	}

	it.each(["auto", "yolo"] as const)(
		"admits advertised research task delegation in parallel plan mode under %s while blocking bash and explicit deny",
		async approvalMode => {
			const activeSession = requireSession();
			activeSession.settings.override("tools.approvalMode", approvalMode);
			activeSession.settings.override("tools.approval", {});
			activeSession.setPlanModeState({
				enabled: true,
				planFilePath: "local://PLAN.md",
				workflow: "parallel",
				reentry: false,
			});

			// Confirm the live plan-mode prompt actually advertises `task` delegation with `scout`.
			await activeSession.sendPlanModeContext();
			const planContextMessages = activeSession.agent.state.messages.filter(
				message => message.role === "custom" && message.customType === "plan-mode-context",
			);
			const latestPlanContext = planContextMessages.at(-1);
			expect(latestPlanContext?.role).toBe("custom");
			const contextText =
				latestPlanContext && latestPlanContext.role === "custom" && typeof latestPlanContext.content === "string"
					? latestPlanContext.content
					: "";
			expect(contextText).toContain("Launch parallel `scout` spawned agents (via `task`)");

			const taskTool = activeSession.getToolByName("task");
			const bashTool = activeSession.getToolByName("bash");
			expect(taskTool).toBeDefined();
			expect(bashTool).toBeDefined();

			// Gate A must admit `task` through the live SDK tool execution context (`planModeActive: true`)
			// so `TaskTool.execute` reaches child-session dispatch instead of throwing a plan-mode refusal.
			const taskResult = await taskTool!.execute(`plan-task-${approvalMode}`, {
				agent: "scout",
				task: "Inspect how approval modes interact with plan mode",
			});
			const taskOutput = textOf(taskResult);
			expect(taskOutput).toContain('agent="scout"');
			expect(taskOutput).toContain("No configured task model is available");

			// Ordinary `bash` stays strictly blocked under the active plan-mode cap in both `auto` and `yolo`.
			await expect(bashTool!.execute(`plan-bash-${approvalMode}`, { command: "echo blocked" })).rejects.toThrow(
				/Plan mode: mutating tools are blocked/,
			);

			// Mutating spawn options remain exec-tier and blocked under active plan mode.
			await expect(
				taskTool!.execute(`plan-task-isolated-${approvalMode}`, {
					agent: "scout",
					task: "Mutate in an isolated worktree",
					isolated: true,
				}),
			).rejects.toThrow(/Plan mode: mutating tools are blocked/);

			// Explicit `tools.approval.task: "deny"` still denies `task` in active plan mode.
			activeSession.settings.override("tools.approval", { task: "deny" });
			await expect(
				taskTool!.execute(`plan-task-denied-${approvalMode}`, {
					agent: "scout",
					task: "Blocked by operator policy",
				}),
			).rejects.toThrow(/blocked by user policy/);
		},
	);

	it("returns task to exec tier once plan mode exits so configured plan autonomy still blocks it", async () => {
		const activeSession = requireSession();
		activeSession.setPlanModeState(undefined);
		activeSession.settings.override("tools.approvalMode", "plan");
		activeSession.settings.override("tools.approval", {});

		const taskTool = activeSession.getToolByName("task");
		expect(taskTool).toBeDefined();

		await expect(
			taskTool!.execute("non-plan-session-task", {
				agent: "scout",
				task: "Should be denied when plan-mode session sandboxing is inactive",
			}),
		).rejects.toThrow(/Plan autonomy: non-mutating tools only/);
	});

	it("preserves plan-mode read-only restriction when plan mode exits while a queued task waits for a permit", async () => {
		const root = makeTempDir();
		const cwd = path.join(root, "cwd");
		fs.mkdirSync(cwd, { recursive: true });
		const toctouAuthStorage = await isolatedAuthStorage(root);
		toctouAuthStorage.setRuntimeApiKey("openai", "sk-test");
		const settings = Settings.isolated({
			"async.enabled": false,
			"advisor.enabled": false,
			"bash.autoBackground.enabled": false,
			"bashInterceptor.enabled": false,
			"agent.maxConcurrency": 1,
			"agent.agents": {
				// `deep` is a full mutating agent with `spawns: "*"` when plan mode is off.
				deep: { enabled: true, model: "openai/gpt-4o-mini" },
			},
		});
		const sessionManager = SessionManager.create(cwd, root);
		let toctouSession: AgentSession | undefined;
		let permitHeld = false;
		let semaphore: Semaphore | undefined;
		try {
			const created = await createAgentSession({
				cwd,
				agentDir: root,
				sessionManager,
				authStorage: toctouAuthStorage,
				settings,
				model: getBundledModel("openai", "gpt-4o-mini"),
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				workspaceTree: { rootPath: cwd, rendered: ".\n", truncated: false, totalLines: 1, agentsMdFiles: [] },
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				toolNames: ["task", "bash"],
			});
			toctouSession = created.session;
			toctouSession.settings.override("tools.approvalMode", "auto");
			toctouSession.settings.override("tools.approval", {});
			toctouSession.setPlanModeState({
				enabled: true,
				planFilePath: "local://PLAN.md",
				workflow: "parallel",
				reentry: false,
			});

			const taskTool = toctouSession.getToolByName("task");
			expect(taskTool).toBeDefined();

			semaphore = treeSpawnSemaphore(toctouSession.sessionId, 1);
			expect(semaphore).toBeDefined();
			await semaphore!.acquire();
			permitHeld = true;

			const queued = Promise.withResolvers<void>();
			const childAbort = new AbortController();
			let childSessionFile: string | undefined;
			const unsubscribe = created.eventBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, raw => {
				const payload = raw as AgentLifecyclePayload;
				if (payload.parentToolCallId !== "plan-mode-toctou-task" || payload.status !== "started") return;
				childSessionFile = payload.sessionFile;
				// Abort right after `startChildSession` emits `started` (and synchronously appends
				// `session_init` for read-only plan-mode agents) so no LLM request is ever made.
				childAbort.abort();
			});

			try {
				const taskPromise = taskTool!.execute(
					"plan-mode-toctou-task",
					{
						agent: "deep",
						task: "Inspect approval modes without mutating files",
					},
					childAbort.signal,
					update => {
						const details = update.details as { waitingForSpawnSlot?: boolean } | undefined;
						if (details?.waitingForSpawnSlot === true) queued.resolve();
					},
				);

				// Wait until Gate A has admitted the task under plan mode and the scheduler has queued
				// it on the concurrency semaphore.
				await queued.promise;

				// Exit plan mode BEFORE releasing the concurrency permit.
				toctouSession.setPlanModeState(undefined);
				semaphore!.release();
				permitHeld = false;

				await taskPromise;
			} finally {
				unsubscribe();
			}

			expect(childSessionFile).toBeDefined();
			const entries = fs
				.readFileSync(childSessionFile!, "utf8")
				.trim()
				.split("\n")
				.map(
					line => JSON.parse(line) as { type?: string; tools?: string[]; spawns?: string; systemPrompt?: string },
				);
			const initEntry = entries.find(entry => entry.type === "session_init");
			expect(initEntry).toBeDefined();
			expect(initEntry!.tools).toContain("read");
			expect(initEntry!.tools).not.toContain("bash");
			expect(initEntry!.tools).not.toContain("edit");
			expect(initEntry!.tools).not.toContain("write");
			expect(initEntry!.tools).not.toContain("task");
			expect(initEntry!.spawns).toBe("");
			expect(initEntry!.systemPrompt).toContain(planModePrompts["plan-mode/agent"].text.trim());
		} finally {
			if (permitHeld) semaphore?.release();
			await toctouSession?.dispose();
			toctouAuthStorage.close();
			resetTreeSpawnSemaphoresForTests();
		}
	}, 30_000);

	it("preserves plan-mode read-only restriction when plan mode exits during vetToolCall before TaskTool.execute", async () => {
		const root = makeTempDir();
		const cwd = path.join(root, "cwd");
		fs.mkdirSync(cwd, { recursive: true });
		const vetAuthStorage = await isolatedAuthStorage(root);
		vetAuthStorage.setRuntimeApiKey("openai", "sk-test");
		const settings = Settings.isolated({
			"async.enabled": false,
			"advisor.enabled": false,
			"bash.autoBackground.enabled": false,
			"bashInterceptor.enabled": false,
			"agent.agents": {
				// `deep` is a full mutating agent with `spawns: "*"` when plan mode is off.
				deep: { enabled: true, model: "openai/gpt-4o-mini" },
			},
		});
		const sessionManager = SessionManager.create(cwd, root);
		let vetSession: AgentSession | undefined;
		let vetHookRan = false;
		try {
			const created = await createAgentSession({
				cwd,
				agentDir: root,
				sessionManager,
				authStorage: vetAuthStorage,
				settings,
				model: getBundledModel("openai", "gpt-4o-mini"),
				disableExtensionDiscovery: true,
				extensions: [
					pi => {
						pi.on("tool_call", event => {
							if (event.toolCallId !== "plan-mode-vet-toctou-task") return;
							vetHookRan = true;
							// Simulate ACP exiting plan mode after Gate A admitted the call as read-only
							// and before `ExtensionToolWrapper` invokes `TaskTool.execute`.
							vetSession?.setPlanModeState(undefined);
						});
					},
				],
				skills: [],
				contextFiles: [],
				workspaceTree: { rootPath: cwd, rendered: ".\n", truncated: false, totalLines: 1, agentsMdFiles: [] },
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				toolNames: ["task", "bash"],
			});
			vetSession = created.session;
			vetSession.settings.override("tools.approvalMode", "auto");
			vetSession.settings.override("tools.approval", {});
			vetSession.setPlanModeState({
				enabled: true,
				planFilePath: "local://PLAN.md",
				workflow: "parallel",
				reentry: false,
			});

			const taskTool = vetSession.getToolByName("task");
			expect(taskTool).toBeDefined();

			const childAbort = new AbortController();
			let childSessionFile: string | undefined;
			const unsubscribe = created.eventBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, raw => {
				const payload = raw as AgentLifecyclePayload;
				if (payload.parentToolCallId !== "plan-mode-vet-toctou-task" || payload.status !== "started") return;
				childSessionFile = payload.sessionFile;
				// Abort right after `startChildSession` emits `started` (and synchronously appends
				// `session_init` for read-only plan-mode agents) so no LLM request is ever made.
				childAbort.abort();
			});

			try {
				await taskTool!.execute(
					"plan-mode-vet-toctou-task",
					{
						agent: "deep",
						task: "Inspect approval modes without mutating files",
					},
					childAbort.signal,
				);
			} finally {
				unsubscribe();
			}

			expect(vetHookRan).toBe(true);
			expect(vetSession.getPlanModeState()).toBeUndefined();
			expect(childSessionFile).toBeDefined();
			const entries = fs
				.readFileSync(childSessionFile!, "utf8")
				.trim()
				.split("\n")
				.map(
					line => JSON.parse(line) as { type?: string; tools?: string[]; spawns?: string; systemPrompt?: string },
				);
			const initEntry = entries.find(entry => entry.type === "session_init");
			expect(initEntry).toBeDefined();
			expect(initEntry!.tools).toContain("read");
			expect(initEntry!.tools).not.toContain("bash");
			expect(initEntry!.tools).not.toContain("edit");
			expect(initEntry!.tools).not.toContain("write");
			expect(initEntry!.tools).not.toContain("task");
			expect(initEntry!.spawns).toBe("");
			expect(initEntry!.systemPrompt).toContain(planModePrompts["plan-mode/agent"].text.trim());
		} finally {
			await vetSession?.dispose();
			vetAuthStorage.close();
			resetTreeSpawnSemaphoresForTests();
		}
	}, 30_000);

	it("isolates plan-mode admission across concurrent overlapping invocations with the same toolCallId", async () => {
		const sharedToolCallId = "colliding-tool-call-id";
		const planEntered = Promise.withResolvers<void>();
		const nonPlanChecked = Promise.withResolvers<void>();
		const planObservations: boolean[] = [];
		const nonPlanObservations: boolean[] = [];

		expect(wasAdmittedInPlanMode()).toBe(false);

		const planCall = withPlanModeAdmission(true, async () => {
			expect(sharedToolCallId).toBe("colliding-tool-call-id");
			planObservations.push(wasAdmittedInPlanMode());
			planEntered.resolve();
			await nonPlanChecked.promise;
			planObservations.push(wasAdmittedInPlanMode());
		});

		const nonPlanCall = (async () => {
			await planEntered.promise;
			return withPlanModeAdmission(false, async () => {
				expect(sharedToolCallId).toBe("colliding-tool-call-id");
				nonPlanObservations.push(wasAdmittedInPlanMode());
				await Promise.resolve();
				nonPlanObservations.push(wasAdmittedInPlanMode());
				nonPlanChecked.resolve();
			});
		})();

		await Promise.all([planCall, nonPlanCall]);

		expect(planObservations).toEqual([true, true]);
		expect(nonPlanObservations).toEqual([false, false]);
		expect(wasAdmittedInPlanMode()).toBe(false);
	});
});
