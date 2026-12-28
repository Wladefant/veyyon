/**
 * Contracts: task tool spawn routing (rework-contracts.md §3).
 *
 * 1. With an AsyncJobManager wired, `execute` returns immediately (agent id +
 *    job id) while the job body is still gated; job completion delivers a
 *    result carrying the irc follow-up / `history://<id>` hint.
 * 2. The session-scoped spawn semaphore (agent.maxConcurrency) serializes job
 *    bodies: with concurrency 1 the second body does not start until the
 *    first releases.
 *
 * Param validation (missing agent / missing task) is covered by
 * test/task/task-schema.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { ThinkingLevel } from "@veyyon/agent-core";
import { type AsyncJob, AsyncJobManager } from "@veyyon/coding-agent/async/job-manager";
import { Settings } from "@veyyon/coding-agent/config/settings";
import { AgentLifecycleManager } from "@veyyon/coding-agent/registry/agent-lifecycle";
import { AgentRegistry, mainAgentIdFor } from "@veyyon/coding-agent/registry/agent-registry";
import { TaskTool } from "@veyyon/coding-agent/task";
import { parseAgent } from "@veyyon/coding-agent/task/agents";
import { runAntigravityTask } from "@veyyon/coding-agent/task/antigravity-executor";
import * as discoveryModule from "@veyyon/coding-agent/task/discovery";
import * as executorModule from "@veyyon/coding-agent/task/executor";
import * as isolationRunner from "@veyyon/coding-agent/task/isolation-runner";
import { Semaphore } from "@veyyon/coding-agent/task/parallel";
import * as ledger from "@veyyon/coding-agent/task/topic-replenishment";
import type { AgentDefinition, SingleResult, TaskParams } from "@veyyon/coding-agent/task/types";
import type { ToolSession } from "@veyyon/coding-agent/tools";
import { TempDir } from "@veyyon/utils";
import { useAntigravityFixture } from "../helpers/antigravity-stdio";
import { useIsolatedAgentDir } from "../helpers/isolated-agent-dir";
import { firstToolResultText } from "../helpers/tool-result-text";
import { makeToolSession } from "../helpers/tool-session";

// Spawning a task writes a session (and, for worktree runs, a checkout) under the
// ACTIVE PROFILE's agent dir, so without this the suite creates them inside the
// developer's real `~/.veyyon/profiles/<profile>/agent`.
useIsolatedAgentDir();
const prepareAntigravityFixture = useAntigravityFixture();

const taskAgent: AgentDefinition = {
	name: "task",
	description: "General-purpose task agent",
	systemPrompt: "You are a task agent.",
	source: "bundled",
};

const reviewerAgent: AgentDefinition = {
	name: "reviewer",
	description: "Review task agent",
	systemPrompt: "You are a review agent.",
	source: "bundled",
};
function createSession(options: { manager?: AsyncJobManager; settings?: Record<string, unknown> }): ToolSession {
	return makeToolSession({
		cwd: tmpdir(),
		hasUI: false,
		settings: Settings.isolated(options.settings ?? {}),
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		asyncJobManager: options.manager,
	});
}

function makeResult(id: string, overrides: Partial<SingleResult> = {}): SingleResult {
	return {
		index: 0,
		id,
		agent: "task",
		agentSource: "bundled",
		task: "task prompt",
		assignment: "Do the thing.",
		exitCode: 0,
		output: "All done.",
		stderr: "",
		truncated: false,
		durationMs: 5,
		tokens: 0,
		requests: 1,
		...overrides,
	};
}

async function pollUntil(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
	const start = Date.now();
	while (!predicate()) {
		if (Date.now() - start > timeoutMs) throw new Error("pollUntil timed out");
		await Bun.sleep(5);
	}
}

describe("task spawn routing", () => {
	const managers: AsyncJobManager[] = [];

	function createManager(): AsyncJobManager {
		const manager = new AsyncJobManager({ onJobComplete: () => {} });
		managers.push(manager);
		return manager;
	}

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const manager of managers.splice(0)) {
			await manager.dispose({ timeoutMs: 1000 });
		}
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	// A detached dispatch that never binds must fail before the parent gets a job ID.
	it("does not accept a detached native worker whose run binding was rejected", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [taskAgent],
			projectAgentsDir: null,
		});
		vi.spyOn(ledger, "recordNativeDispatch").mockRejectedValue(new Error("native run binding rejected"));
		const run = vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("NativeWorker"));
		const manager = createManager();
		const tool = await TaskTool.create(createSession({ manager, settings: { "async.enabled": true } }));

		const result = await tool.execute("tc-native-bind-rejected", {
			agent: "task",
			name: "NativeWorker",
			task: "Claimed work.",
			ticketId: "ticket-native",
			runId: "run-native",
			ledgerPath: "/repo/native-tickets.json",
		} as TaskParams);

		expect(result.isError).toBe(true);
		expect(result.details?.async).toBeUndefined();
		expect(firstToolResultText(result)).toContain("native run binding rejected");
		expect(run.mock.calls).toHaveLength(0);
	});

	/**
	 * Task dispatch must carry the live parent session's effective effort into
	 * the executor. Without this bridge, an inherited child reaches model setup
	 * as undefined and silently falls back to auto.
	 */
	it("forwards the parent effective effort into child execution", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [taskAgent],
			projectAgentsDir: null,
		});
		const spy = vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("InheritedEffort"));
		const tool = await TaskTool.create(
			makeToolSession({
				cwd: tmpdir(),
				getActiveThinkingLevel: () => ThinkingLevel.High,
				settings: Settings.isolated({ "async.enabled": false }),
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
			}),
		);

		const result = await tool.execute("tc-inherited-effort", {
			agent: "task",
			name: "InheritedEffort",
			task: "Keep the parent effort.",
		} as TaskParams);

		expect(result.details?.results[0]?.exitCode).toBe(0);
		expect(spy.mock.calls[0]?.[0]?.parentThinkingLevel).toBe(ThinkingLevel.High);
	});

	it("rejects a disabled agent named directly without starting a child", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [taskAgent, reviewerAgent],
			projectAgentsDir: null,
		});
		const runSpy = vi
			.spyOn(executorModule, "runSubprocess")
			.mockResolvedValue(makeResult("DisabledReviewer", { agent: "reviewer" }));
		const tool = await TaskTool.create(
			createSession({
				settings: {
					"async.enabled": false,
					"agent.agents": { reviewer: { enabled: false } },
				},
			}),
		);

		const result = await tool.execute("tc-disabled-reviewer", {
			agent: "reviewer",
			name: "DisabledReviewer",
			task: "Review this.",
		});

		expect(firstToolResultText(result)).toContain(
			'Agent "reviewer" is disabled (agent.agents.reviewer.enabled is false)',
		);
		expect(runSpy.mock.calls).toHaveLength(0);
	});

	it("spawns an enabled agent named directly", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [taskAgent, reviewerAgent],
			projectAgentsDir: null,
		});
		const runSpy = vi
			.spyOn(executorModule, "runSubprocess")
			.mockResolvedValue(makeResult("EnabledReviewer", { agent: "reviewer" }));
		const tool = await TaskTool.create(
			createSession({
				settings: {
					"async.enabled": false,
					"agent.agents": { reviewer: { enabled: true } },
				},
			}),
		);

		const result = await tool.execute("tc-enabled-reviewer", {
			agent: "reviewer",
			name: "EnabledReviewer",
			task: "Review this.",
		});

		expect(result.details?.results[0]?.agent).toBe("reviewer");
		expect(runSpy).toHaveBeenCalledTimes(1);
	});

	it("reports the resolved spawn identity before execution and again at completion", async () => {
		using scratch = TempDir.createSync("task-spawn-native-identity-");
		const ledgerPath = scratch.join("ledger.json");
		// The bridge has its own integration suite. Check its exact admission request
		// and ordering without requiring a machine-local workflow backend.
		const events: string[] = [];
		const admissions: Parameters<typeof ledger.assertNativeDispatchAdmitted>[] = [];
		vi.spyOn(ledger, "assertNativeDispatchAdmitted").mockImplementation(async (...args) => {
			events.push("admit");
			admissions.push(args);
		});
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [taskAgent, reviewerAgent],
			projectAgentsDir: null,
		});
		const starts: Array<{ agentId: string; agentName: string; ticketId?: string; runId?: string }> = [];
		const completions: Array<{ agentId: string; agentName: string; ticketId?: string; runId?: string }> = [];
		const runSpy = vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			events.push("execute");
			return makeResult(options.id, {
				agent: "reviewer",
				output: JSON.stringify({ verdict: "pass", stage: "review" }),
			});
		});
		const tool = await TaskTool.create(
			makeToolSession({
				cwd: scratch.path(),
				settings: Settings.isolated({
					"async.enabled": false,
					"agent.agents": { reviewer: { enabled: true } },
				}),
				onSubagentStart: event => {
					events.push("start");
					starts.push(event);
				},
				onSubagentComplete: async record => {
					events.push("complete");
					completions.push(record);
				},
			}),
		);

		const result = await tool.execute("tc-verifier-spawn", {
			agent: "reviewer",
			name: "VerifierSpawn",
			task: "Review this.",
			ticketId: "ticket-verifier",
			runId: "run-verifier",
			ledgerPath,
			nativeDispatchBound: true,
		} as TaskParams);
		expect(admissions).toEqual([["run-verifier", "agent://VerifierSpawn", ledgerPath, "ticket-verifier"]]);
		expect(result.details?.results[0]?.agent).toBe("reviewer");
		expect(runSpy).toHaveBeenCalledTimes(1);
		expect(events).toEqual(["admit", "start", "execute", "complete"]);
		expect(starts).toEqual([
			{
				agentId: "VerifierSpawn",
				agentName: "reviewer",
				ticketId: "ticket-verifier",
				runId: "run-verifier",
			},
		]);
		expect(completions).toHaveLength(1);
		expect(completions[0]).toMatchObject(starts[0]!);
		expect(completions[0]).toMatchObject({ structuredResult: { verdict: "pass", stage: "review" } });
	});

	/**
	 * Task dispatch reads policy at spawn time, so a model or effort change applies to the next
	 * child without rebuilding the TaskTool — and a `agent.agents.<name>` row is the layer that
	 * outranks every other one. This fixture has no blanket setting and no active session model, so
	 * the row is the only thing that can decide: whatever crosses the boundary here came from it.
	 */
	it("routes a spawn by the per-agent row when nothing else names a model or an effort", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [taskAgent],
			projectAgentsDir: null,
		});
		const spy = vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("ConfiguredTask"));
		const settings = Settings.isolated({
			"async.enabled": false,
			"agent.agents": {
				task: { model: "openai/gpt-5.2-codex", thinkingLevel: "xhigh" },
			},
		});
		const tool = await TaskTool.create(
			makeToolSession({
				cwd: tmpdir(),
				hasUI: false,
				settings,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
			}),
		);

		await tool.execute("tc-profile-policy", {
			agent: "task",
			name: "ConfiguredTask",
			task: "Use the configured policy.",
		} as TaskParams);

		expect(spy.mock.calls[0]?.[0]?.modelOverride).toEqual(["openai/gpt-5.2-codex"]);
		expect(spy.mock.calls[0]?.[0]?.thinkingLevel).toBe(ThinkingLevel.XHigh);
		// Nothing to inherit: the session names no effort, and the row is not an inheritance source.
		expect(spy.mock.calls[0]?.[0]?.parentThinkingLevel).toBeUndefined();
	});

	it("uses the task spawn identity to select the shared pool's first model", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [taskAgent],
			projectAgentsDir: null,
		});
		const runSpy = vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("SharedPoolTask"));
		const settings = Settings.isolated({
			"async.enabled": false,
			"agent.agents": {
				task: { model: ["google/gemini-3.8-flash", "openai-codex/gpt-6-luna", "anthropic/claude-sonnet-4"] },
			},
		});
		const tool = await TaskTool.create(
			makeToolSession({
				cwd: tmpdir(),
				hasUI: false,
				settings,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
			}),
		);
		await tool.execute("tc-profile-policy", {
			agent: "task",
			name: "SharedPoolTask",
			task: "Use the shared pool.",
		} as TaskParams);

		expect(runSpy.mock.calls[0]?.[0]?.modelOverride).toEqual([
			"google/gemini-3.8-flash",
			"openai-codex/gpt-6-luna",
			"anthropic/claude-sonnet-4",
		]);
	});

	it("returns immediately on spawn and delivers the follow-up hint when the job completes", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [taskAgent],
			projectAgentsDir: null,
		});
		const gate = Promise.withResolvers<void>();
		const runSpy = vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			await gate.promise;
			return makeResult(options.id ?? "?");
		});

		const manager = createManager();
		const tool = await TaskTool.create(createSession({ manager }));

		const result = await tool.execute("tc-spawn", {
			agent: "task",
			name: "Spawnling",
			task: "Do the thing.",
		} as TaskParams);

		// Tool returned while the job body is still gated on the deferred.
		const text = firstToolResultText(result);
		expect(text).toContain("Spawned agent `Spawnling`");
		const jobId = result.details?.async?.jobId;
		expect(jobId).toBeTruthy();
		expect(text).toContain(`job \`${jobId}\``);
		expect(text).toContain("The result will be delivered when it yields.");
		expect(text).toContain("use `job` only to inspect (`list`), wait (`poll`), or cancel");
		expect(text).toContain("wait (`poll`)");
		const job = manager.getJob(jobId!);
		expect(job?.status).toBe("running");
		expect(job?.resultText).toBeUndefined();

		gate.resolve();
		await job!.promise;

		expect(job!.status).toBe("completed");
		expect(job!.resultText).toContain("Spawnling is now idle");
		expect(job!.resultText).toContain("message it via `irc` to follow up");
		expect(job!.resultText).toContain("history://Spawnling");
		expect(runSpy).toHaveBeenCalledTimes(1);
	});

	for (const scenario of [
		"disabled",
		"off",
		"overlay",
		"overlay-binding",
		"project",
		"grants",
		"duplicate-dir",
		"duplicate-dir-symlink",
		"duplicate-account",
		"unavailable",
		"wrong-identity",
		"profile-quota",
		"selected-model",
	] as const) {
		it(`routes an Antigravity task safely: ${scenario}`, async () => {
			using scratch = TempDir.createSync("task-agy-");
			const cwd = scratch.join(scenario);
			const trace = Bun.file(path.join(cwd, "trace.txt"));

			await mkdir(cwd);
			const binary = await prepareAntigravityFixture(scratch.path());
			const directory = scratch.join("agy-neon-01", "antigravity-acp");
			const accountSha256 = createHash("sha256").update("agy-neon-01@fixture.invalid").digest("hex");
			const otherDirectory = scratch.join("agy-neon-02", "antigravity-acp");
			const otherAccountSha256 = createHash("sha256").update("agy-neon-02@fixture.invalid").digest("hex");
			await Bun.write(
				path.join(directory, "settings.json"),
				JSON.stringify({ auth: { type: "oauth-personal" }, useG1Credits: false }),
			);
			await Bun.write(path.join(directory, "antigravity-oauth-token"), "fixture");
			const background = ["selected-model", "unavailable", "wrong-identity", "profile-quota"].includes(scenario);
			const pin = scenario === "unavailable" ? "unlisted-model" : "gemini-4-hydrogen";
			const role = parseAgent(
				"agy-research.md",
				`---\nname: agy-research\ndescription: One ACP turn\nantigravityModel: ${pin}\ntools: [read]\n---\nReturn findings.`,
				scenario === "project" ? "project" : "user",
			);
			vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
				agents: [taskAgent, role],
				projectAgentsDir: null,
			});
			let siblingProfile: { directory: string; accountSha256: string } | undefined;
			if (scenario === "duplicate-dir") {
				siblingProfile = {
					directory: `${directory}${path.sep}..${path.sep}antigravity-acp`,
					accountSha256: otherAccountSha256,
				};
			} else if (scenario === "duplicate-dir-symlink") {
				const link = scratch.join("agy-neon-link");
				await symlink(directory, link, process.platform === "win32" ? "junction" : "dir");
				siblingProfile = { directory: link, accountSha256: otherAccountSha256 };
			} else if (scenario === "duplicate-account") {
				await mkdir(otherDirectory, { recursive: true });
				siblingProfile = { directory: otherDirectory, accountSha256: accountSha256.toUpperCase() };
			}
			const antigravityProfiles = {
				[role.name]: { directory, accountSha256 },
				...(siblingProfile ? { "agy-sibling": siblingProfile } : {}),
			};
			await Bun.write(
				scratch.join("config.yml"),
				JSON.stringify({
					async: { enabled: background },
					agent: {
						antigravityBinary: scenario === "off" || scenario === "overlay" ? undefined : binary,
						antigravityProfiles: scenario === "overlay-binding" ? undefined : antigravityProfiles,
						agents: { [role.name]: { enabled: scenario !== "disabled" } },
					},
				}),
			);
			const overlay = scratch.join("overlay.yml");
			const useOverlay = scenario === "overlay" || scenario === "overlay-binding";
			if (useOverlay)
				await Bun.write(overlay, JSON.stringify({ agent: { antigravityBinary: binary, antigravityProfiles } }));
			const settings = await Settings.loadReadOnly({
				agentDir: scratch.path(),
				cwd,
				configFiles: useOverlay ? [overlay] : undefined,
			});
			const manager = background ? createManager() : undefined;
			const recordedGrants: Parameters<NonNullable<ToolSession["recordSubagentLaunchGrant"]>>[0][] = [];
			const rootId = "agy-task-root";
			const tool = await TaskTool.create(
				makeToolSession({
					cwd,
					settings,
					taskDepth: 0,
					getSessionId: () => rootId,
					getAgentId: () => mainAgentIdFor(rootId),
					getSessionFile: () => scratch.join("parent.jsonl"),
					getSessionSpawns: () => "*",
					recordSubagentLaunchGrant: async record => {
						recordedGrants.push(record);
					},
					asyncJobManager: manager,
				}),
			);
			const result = await tool.execute("tc-agy", {
				agent: role.name,
				name: "AgyResearch",
				task: "Explain the parser.",
				...(scenario === "grants"
					? { grants: { mergeRepos: ["example/repo"], dismissRepos: ["example/other"] } }
					: {}),
			});

			if (!manager) {
				const expected =
					scenario === "disabled"
						? 'Agent "agy-research" is disabled'
						: scenario === "grants"
							? "Antigravity tasks cannot receive repository grants."
							: scenario === "duplicate-dir" || scenario === "duplicate-dir-symlink"
								? 'Duplicate Antigravity profile directory in agent.antigravityProfiles for roles "agy-research" and "agy-sibling"'
								: scenario === "duplicate-account"
									? 'Duplicate Antigravity accountSha256 in agent.antigravityProfiles for roles "agy-research" and "agy-sibling"'
									: scenario === "project" || scenario === "overlay-binding"
										? "Antigravity tasks require a user role"
										: "Antigravity tasks are off.";
				expect(result.isError).toBe(true);
				expect(firstToolResultText(result)).toContain(expected);
				expect(firstToolResultText(result)).not.toContain(accountSha256);
				expect(await trace.exists()).toBe(false);
				expect(recordedGrants).toHaveLength(0);
				return;
			}
			const receipt = firstToolResultText(result);
			expect(receipt).toContain("The result will be delivered when its turn ends.");
			expect(receipt).not.toContain("`irc`");
			const job = manager.getJob(result.details!.async!.jobId);
			expect(job).toBeDefined();
			await job!.promise;
			const methods = (await trace.text()).trim().split("\n");
			if (scenario === "wrong-identity" || scenario === "profile-quota") {
				expect(job!.status).toBe("failed");
				expect(job!.errorText).toContain(
					scenario === "wrong-identity" ? "did not confirm the pinned account" : "ACP code 429",
				);
				expect(methods.filter(m => m === "spawn")).toHaveLength(1);
				expect(methods.filter(m => m.startsWith("profile:"))).toEqual(["profile:agy-neon-01"]);
				expect(methods.filter(m => m === "session/prompt")).toHaveLength(scenario === "wrong-identity" ? 0 : 1);
				return;
			}
			if (scenario === "unavailable") {
				expect(job!.status).toBe("failed");
				expect(job!.errorText).toContain("Requested Antigravity model is unavailable.");
				expect(methods).toEqual(["spawn", "profile:agy-neon-01", "initialize", "session/new", "session/close"]);
				return;
			}
			expect(job!.status).toBe("completed");
			expect(job!.resultText).toContain("gemini-4-hydrogen: Return findings.");
			expect(job!.resultText).toContain("Explain the parser. denied");
			expect(job!.resultText).not.toContain("is now idle");
			expect(methods).toEqual([
				"spawn",
				"profile:agy-neon-01",
				"initialize",
				"session/new",
				"session/set_config_option",
				"session/prompt",
				"response",
				"session/close",
			]);
			expect(AgentRegistry.global().get("AgyResearch")).toBeUndefined();
		}, 15_000);
	}

	it("tells the parent an isolated agent cannot be messaged or resumed", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [taskAgent], projectAgentsDir: null });
		vi.spyOn(isolationRunner, "prepareIsolationContext").mockResolvedValue({
			repoRoot: "/repo",
			baseline: {} as never,
		});
		vi.spyOn(isolationRunner, "runIsolatedSubprocess").mockResolvedValue({
			...makeResult("Sandboxed"),
			isolated: true,
		});
		vi.spyOn(isolationRunner, "mergeIsolatedChanges").mockResolvedValue({
			summary: "",
			changesApplied: true,
			hadAnyChanges: false,
			mergedBranchForNestedPatches: false,
		});
		const manager = createManager();
		const tool = await TaskTool.create(createSession({ manager, settings: { "task.isolation.mode": "auto" } }));
		const res = await tool.execute("tc-iso", {
			agent: "task",
			name: "Sandboxed",
			task: "x",
			isolated: true,
		} as TaskParams);
		const job = manager.getJob(res.details?.async?.jobId ?? "");
		await job!.promise;
		const delivered = `${job!.resultText ?? ""}${job!.errorText ?? ""}`;
		expect(delivered).toContain("Sandboxed ran isolated and cannot be resumed or messaged");
		expect(delivered).toContain("history://Sandboxed");
		expect(delivered).not.toContain("is now idle");
	});

	it("does not claim an agent ran isolated when isolation is disabled and the spawn never started", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [taskAgent], projectAgentsDir: null });
		vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("Refused"));
		const manager = createManager();
		const tool = await TaskTool.create(createSession({ manager, settings: { "task.isolation.mode": "none" } }));
		const res = await tool.execute("tc-iso-off", {
			agent: "task",
			name: "Refused",
			task: "x",
			isolated: true,
		} as TaskParams);
		const job = manager.getJob(res.details?.async?.jobId ?? "");
		await job!.promise.catch(() => undefined);
		const delivered = `${job!.resultText ?? ""}${job!.errorText ?? ""}`;
		expect(delivered).toContain("Task isolation is disabled");
		expect(delivered).not.toContain("ran isolated");
	});

	for (const background of [false, true]) {
		for (const batch of [false, true]) {
			it(`admits priority before normal queued work (background=${background}, batch=${batch})`, async () => {
				vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
					agents: [taskAgent],
					projectAgentsDir: null,
				});
				const started: string[] = [];
				const queued = Promise.withResolvers<void>();
				const acquire = Semaphore.prototype.acquire;
				let requests = 0;
				vi.spyOn(Semaphore.prototype, "acquire").mockImplementation(function (this: Semaphore, signal, priority) {
					const pending = acquire.call(this, signal, priority);
					if (++requests === 3) queued.resolve();
					return pending;
				});
				const gates = new Map<string, PromiseWithResolvers<void>>();
				vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
					const id = options.id ?? "?";
					started.push(id);
					const gate = Promise.withResolvers<void>();
					gates.set(id, gate);
					await gate.promise;
					return makeResult(id);
				});
				const manager = createManager();
				const tool = await TaskTool.create(
					createSession({
						manager,
						settings: {
							"agent.maxConcurrency": 1,
							"async.enabled": background,
							"agent.batch": batch,
						},
					}),
				);
				const run = async (name: string, priority?: "high") => {
					const item = { agent: "task", name, task: "Work.", priority };
					const result = await tool.execute(
						`tc-priority-${name}`,
						batch ? { context: "Shared.", tasks: [item] } : item,
					);
					if (background) await manager.getJob(result.details!.async!.jobId)!.promise;
				};
				const first = run("Holder");
				await pollUntil(() => started.length === 1);
				const normal = run("Normal");
				const high = run("Priority", "high");
				await queued.promise;
				expect(started).toEqual(["Holder"]);
				gates.get("Holder")!.resolve();
				await first;
				await pollUntil(() => started.length === 2);
				expect(started).toEqual(["Holder", "Priority"]);
				gates.get("Priority")!.resolve();
				await high;
				await pollUntil(() => started.length === 3);
				expect(started).toEqual(["Holder", "Priority", "Normal"]);
				gates.get("Normal")!.resolve();
				await normal;
			});
		}
	}

	it("bounds concurrent job bodies with the session spawn semaphore", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [taskAgent],
			projectAgentsDir: null,
		});
		const started: string[] = [];
		const gates = new Map<string, PromiseWithResolvers<void>>();
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			const id = options.id ?? "?";
			started.push(id);
			const gate = Promise.withResolvers<void>();
			gates.set(id, gate);
			await gate.promise;
			return makeResult(id);
		});

		const manager = createManager();
		const tool = await TaskTool.create(createSession({ manager, settings: { "agent.maxConcurrency": 1 } }));

		const first = await tool.execute("tc-1", { agent: "task", name: "First", task: "Work A." } as TaskParams);
		const second = await tool.execute("tc-2", { agent: "task", name: "Second", task: "Work B." } as TaskParams);
		const firstJob = manager.getJob(first.details!.async!.jobId)!;
		const secondJob = manager.getJob(second.details!.async!.jobId)!;

		// First job body reaches the executor; second stays parked at the
		// semaphore — still flagged queued because markRunning never ran.
		await pollUntil(() => started.length >= 1);
		expect(started).toEqual(["First"]);
		expect(secondJob.queued).toBe(true);

		// Releasing the first body lets the second one start.
		gates.get(started[0]!)!.resolve();
		await firstJob.promise;
		await pollUntil(() => started.length === 2);
		expect(started).toEqual(["First", "Second"]);

		gates.get("Second")!.resolve();
		await secondJob.promise;
		expect(firstJob.status).toBe("completed");
		expect(secondJob.status).toBe("completed");
	});

	it("settles a cancelled spawn while it is queued behind the semaphore", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [taskAgent],
			projectAgentsDir: null,
		});
		const started: string[] = [];
		const gates = new Map<string, PromiseWithResolvers<void>>();
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			const id = options.id ?? "?";
			started.push(id);
			const gate = Promise.withResolvers<void>();
			gates.set(id, gate);
			await gate.promise;
			return makeResult(id);
		});

		const manager = createManager();
		const tool = await TaskTool.create(createSession({ manager, settings: { "agent.maxConcurrency": 1 } }));

		const first = await tool.execute("tc-1", { agent: "task", name: "First", task: "Work A." } as TaskParams);
		const second = await tool.execute("tc-2", { agent: "task", name: "Second", task: "Work B." } as TaskParams);
		const firstJob = manager.getJob(first.details!.async!.jobId)!;
		const secondJob = manager.getJob(second.details!.async!.jobId)!;

		await pollUntil(() => started.length === 1);
		expect(started).toEqual(["First"]);
		expect(secondJob.queued).toBe(true);

		expect(manager.cancel(secondJob.id)).toBe(true);
		const queuedResult = await Promise.race([
			secondJob.promise.then(() => "settled" as const),
			Bun.sleep(75).then(() => "timeout" as const),
		]);

		gates.get("First")!.resolve();
		await firstJob.promise;
		await secondJob.promise;

		expect(queuedResult).toBe("settled");
		expect(started).toEqual(["First"]);
		expect(secondJob.status).toBe("cancelled");
	});

	it("keeps the concurrency cap intact when a queued spawn is cancelled (no permit leak)", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [taskAgent],
			projectAgentsDir: null,
		});
		const started: string[] = [];
		const gates = new Map<string, PromiseWithResolvers<void>>();
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			const id = options.id ?? "?";
			started.push(id);
			const gate = Promise.withResolvers<void>();
			gates.set(id, gate);
			await gate.promise;
			return makeResult(id);
		});

		const manager = createManager();
		const tool = await TaskTool.create(createSession({ manager, settings: { "agent.maxConcurrency": 1 } }));

		// A holds the only permit, gated inside the executor.
		const first = await tool.execute("tc-1", { agent: "task", name: "First", task: "Work A." } as TaskParams);
		const firstJob = manager.getJob(first.details!.async!.jobId)!;
		await pollUntil(() => started.length === 1);

		// B parks at the semaphore, then is cancelled while queued. Its
		// teardown must NOT release a permit it never acquired.
		const second = await tool.execute("tc-2", { agent: "task", name: "Second", task: "Work B." } as TaskParams);
		const secondJob = manager.getJob(second.details!.async!.jobId)!;
		expect(secondJob.queued).toBe(true);
		expect(manager.cancel(secondJob.id)).toBe(true);
		await secondJob.promise;
		expect(secondJob.status).toBe("cancelled");

		// C must stay parked while A still holds the cap. A phantom release
		// from B's cancellation would admit C here, running 2 bodies at cap 1.
		const third = await tool.execute("tc-3", { agent: "task", name: "Third", task: "Work C." } as TaskParams);
		const thirdJob = manager.getJob(third.details!.async!.jobId)!;
		await Bun.sleep(50);
		expect(started).toEqual(["First"]);
		expect(thirdJob.queued).toBe(true);

		// A finishing admits C — the cap still cycles normally.
		gates.get("First")!.resolve();
		await firstJob.promise;
		await pollUntil(() => started.length === 2);
		expect(started).toEqual(["First", "Third"]);

		// D queued behind running C stays serialized: if B's teardown had
		// double-released, two permits would be free and D would start now.
		const fourth = await tool.execute("tc-4", { agent: "task", name: "Fourth", task: "Work D." } as TaskParams);
		const fourthJob = manager.getJob(fourth.details!.async!.jobId)!;
		await Bun.sleep(50);
		expect(started).toEqual(["First", "Third"]);
		expect(fourthJob.queued).toBe(true);

		gates.get("Third")!.resolve();
		await thirdJob.promise;
		await pollUntil(() => started.length === 3);
		gates.get("Fourth")!.resolve();
		await fourthJob.promise;

		expect(started).toEqual(["First", "Third", "Fourth"]);
		expect(firstJob.status).toBe("completed");
		expect(thirdJob.status).toBe("completed");
		expect(fourthJob.status).toBe("completed");
	});

	for (const maxConcurrency of [0, 0.5]) {
		it(`runs spawn job bodies unbounded when agent.maxConcurrency is ${maxConcurrency}`, async () => {
			vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
				agents: [taskAgent],
				projectAgentsDir: null,
			});
			const started: string[] = [];
			const gates = new Map<string, PromiseWithResolvers<void>>();
			vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
				const id = options.id ?? "?";
				started.push(id);
				const gate = Promise.withResolvers<void>();
				gates.set(id, gate);
				await gate.promise;
				return makeResult(id);
			});

			const manager = createManager();
			const tool = await TaskTool.create(
				createSession({ manager, settings: { "agent.maxConcurrency": maxConcurrency } }),
			);

			const first = await tool.execute("tc-1", { agent: "task", name: "First", task: "Work A." } as TaskParams);
			const second = await tool.execute("tc-2", { agent: "task", name: "Second", task: "Work B." } as TaskParams);
			const third = await tool.execute("tc-3", { agent: "task", name: "Third", task: "Work C." } as TaskParams);

			// All three job bodies clear the spawn semaphore in parallel — none stays queued.
			await pollUntil(() => started.length === 3);
			expect(started.sort()).toEqual(["First", "Second", "Third"]);

			for (const id of ["First", "Second", "Third"]) gates.get(id)!.resolve();
			await Promise.all([
				manager.getJob(first.details!.async!.jobId)!.promise,
				manager.getJob(second.details!.async!.jobId)!.promise,
				manager.getJob(third.details!.async!.jobId)!.promise,
			]);
		});
	}

	it("re-reads agent.maxConcurrency on each spawn so a mid-session change applies on the next acquire", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [taskAgent],
			projectAgentsDir: null,
		});
		const started: string[] = [];
		const gates = new Map<string, PromiseWithResolvers<void>>();
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			const id = options.id ?? "?";
			started.push(id);
			const gate = Promise.withResolvers<void>();
			gates.set(id, gate);
			await gate.promise;
			return makeResult(id);
		});

		const manager = createManager();
		const settings = Settings.isolated({ "agent.maxConcurrency": 4 });
		const tool = await TaskTool.create(
			makeToolSession({
				cwd: tmpdir(),
				hasUI: false,
				settings,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				asyncJobManager: manager,
			}),
		);

		// Prime the semaphore at the initial high cap.
		const first = await tool.execute("tc-1", { agent: "task", name: "First", task: "Work A." } as TaskParams);
		await pollUntil(() => started.length === 1);

		// Tighten the cap mid-session. The next spawn MUST see the new ceiling.
		settings.override("agent.maxConcurrency", 1);
		const second = await tool.execute("tc-2", { agent: "task", name: "Second", task: "Work B." } as TaskParams);
		const secondJob = manager.getJob(second.details!.async!.jobId)!;

		// First is still running (and holding the only slot under the new cap),
		// so Second is parked at the semaphore — queued, not running.
		expect(started).toEqual(["First"]);
		expect(secondJob.queued).toBe(true);

		// Releasing First admits Second.
		gates.get("First")!.resolve();
		await manager.getJob(first.details!.async!.jobId)!.promise;
		await pollUntil(() => started.length === 2);
		expect(started).toEqual(["First", "Second"]);

		gates.get("Second")!.resolve();
		await secondJob.promise;
	});

	it("applies a lowered maxConcurrency to work already queued in the semaphore", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [taskAgent],
			projectAgentsDir: null,
		});
		const started: string[] = [];
		const gates = new Map<string, PromiseWithResolvers<void>>();
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			const id = options.id ?? "?";
			started.push(id);
			const gate = Promise.withResolvers<void>();
			gates.set(id, gate);
			await gate.promise;
			return makeResult(id);
		});

		const manager = createManager();
		const settings = Settings.isolated({ "agent.maxConcurrency": 4 });
		const tool = await TaskTool.create(
			makeToolSession({
				cwd: tmpdir(),
				hasUI: false,
				settings,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				asyncJobManager: manager,
			}),
		);

		const jobs: AsyncJob[] = [];
		for (const id of ["First", "Second", "Third", "Fourth", "Fifth"]) {
			const result = await tool.execute(`tc-${id}`, { agent: "task", name: id, task: `Work ${id}.` } as TaskParams);
			jobs.push(manager.getJob(result.details!.async!.jobId)!);
		}
		const fifthJob = jobs[4]!;

		await pollUntil(() => started.length === 4);
		expect([...started].sort()).toEqual(["First", "Fourth", "Second", "Third"]);
		expect(fifthJob.queued).toBe(true);

		settings.override("agent.maxConcurrency", 1);
		gates.get("First")!.resolve();
		await jobs[0]!.promise;
		await Promise.resolve();
		expect([...started].sort()).toEqual(["First", "Fourth", "Second", "Third"]);
		expect(fifthJob.queued).toBe(true);

		for (const id of ["Second", "Third", "Fourth"]) gates.get(id)!.resolve();
		await pollUntil(() => started.length === 5);
		expect([...started].sort()).toEqual(["Fifth", "First", "Fourth", "Second", "Third"]);

		gates.get("Fifth")!.resolve();
		await Promise.all(jobs.map(job => job.promise));
	});
});

it("does not claim a resolved model or readiness for an invalid native profile", async () => {
	using scratch = TempDir.createSync("invalid-agy-profile-");
	const phases: string[] = [];
	const result = await runAntigravityTask({
		binary: "unreachable",
		cwd: scratch.path(),
		artifactsDir: scratch.path(),
		profile: { directory: scratch.path(), accountSha256: "invalid" },
		id: "Probe",
		index: 0,
		agent: taskAgent,
		model: "gemini-4-neon",
		assignment: "Do not send",
		maxRuntimeMs: 0,
		onStartupPhase: phase => phases.push(phase),
	});
	expect(phases).toEqual(["open-transcript", "resolve-model"]);
	expect(result.terminalOutcome).toBe("failed");
	expect(result.resolvedModel).toBeUndefined();
	expect(result.stderr).toContain("account fingerprint");
});
