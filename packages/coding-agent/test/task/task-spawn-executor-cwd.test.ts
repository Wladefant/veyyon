import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ModelRegistry } from "@veyyon/coding-agent/config/model-registry";
import { Settings } from "@veyyon/coding-agent/config/settings";
import { AgentLifecycleManager } from "@veyyon/coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@veyyon/coding-agent/registry/agent-registry";
import * as sdkModule from "@veyyon/coding-agent/sdk";
import { TaskTool } from "@veyyon/coding-agent/task";
import * as discoveryModule from "@veyyon/coding-agent/task/discovery";
import * as executorModule from "@veyyon/coding-agent/task/executor";
import type { AgentDefinition, TaskParams } from "@veyyon/coding-agent/task/types";
import type { ToolSession } from "@veyyon/coding-agent/tools";
import { requireBundledModel } from "../../../agent/test/helpers";
import { createMockSession, createSessionResult, yieldSuccessEvent } from "../helpers/agent-session";
import { useIsolatedAgentDir, useIsolatedWorktreesDir } from "../helpers/isolated-agent-dir";
import { useTempDirs } from "../helpers/temp-dirs";
import { firstToolResultText } from "../helpers/tool-result-text";
import { makeToolSession } from "../helpers/tool-session";

useIsolatedAgentDir();
useIsolatedWorktreesDir();

const makeTempDir = useTempDirs();
const taskAgent: AgentDefinition = {
	name: "task",
	description: "General-purpose task agent",
	systemPrompt: "You are a task agent.",
	source: "bundled",
};

const realRunSubprocess = executorModule.runSubprocess;
const model = requireBundledModel("anthropic", "claude-sonnet-4-5");
const modelRegistry = {
	authStorage: {},
	refresh: async () => {},
	getAll: () => [model],
	getAvailable: () => [model],
	getApiKey: async () => "test-key",
} as unknown as ModelRegistry;

function createParentSession(cwd: string): ToolSession {
	return makeToolSession({
		cwd,
		hasUI: false,
		settings: Settings.isolated({ "async.enabled": false, "agent.batch": true }),
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
	});
}

describe("task spawn executor cwd routing", () => {
	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [taskAgent], projectAgentsDir: null });
	});

	afterEach(() => {
		vi.restoreAllMocks();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	function observeChildren(onSession?: (cwd: string) => void) {
		const createdCwds: string[] = [];
		const childPrompts: string[] = [];
		const sdkSpy = vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			if (!options?.sessionManager) {
				throw new Error("expected createAgentSession options and sessionManager to be defined");
			}
			const cwd = options.sessionManager.getCwd();
			createdCwds.push(cwd);
			onSession?.(cwd);
			return createSessionResult(
				createMockSession(({ emit }) => {
					emit(yieldSuccessEvent({ ok: true }, `yield-${createdCwds.length}`));
				}),
			);
		});
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(options => {
			childPrompts.push(options.task);
			return realRunSubprocess({
				...options,
				modelRegistry,
				modelOverride: [`${model.provider}/${model.id}`],
				enableLsp: false,
			});
		});
		return { createdCwds, childPrompts, sdkSpy };
	}

	it("does not point an isolated child at a different repository requested as its cwd", async () => {
		const { createdCwds, childPrompts } = observeChildren(cwd => {
			expect(fs.readFileSync(path.join(cwd, "source.txt"), "utf8")).toBe("parent");
		});
		const parent = makeTempDir("task-parent-");
		const requested = makeTempDir("task-requested-");
		for (const cwd of [parent, requested]) {
			const git = (...args: string[]) => execFileSync("git", args, { cwd, windowsHide: true });
			git("init", "-q");
			git("remote", "add", "origin", `https://github.com/example-owner/${cwd === parent ? "parent" : "other"}.git`);
			fs.writeFileSync(path.join(cwd, "source.txt"), cwd === parent ? "parent" : "other");
			git("add", "source.txt");
			git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "seed");
		}
		const session = createParentSession(parent);
		session.settings.set("agent.isolation.mode", "rcopy");
		const tool = await TaskTool.create(session);
		const result = await tool.execute("tc-isolated-cwd", {
			context: "Inspect the isolated checkout.",
			tasks: [{ agent: "task", name: "IsolatedCwd", task: "Read source.txt.", cwd: requested, isolated: true }],
		} as TaskParams);
		expect(result.details?.results[0]?.exitCode).toBe(0);
		expect(createdCwds).toHaveLength(1);
		expect(createdCwds[0]).not.toBe(requested);
		expect(createdCwds[0]).not.toBe(parent);
		expect(childPrompts[0]).toContain("Read source.txt.");
		expect(childPrompts[0]).not.toContain("example-owner/other");
		expect(childPrompts[0]).not.toContain("gh_app.py --repo");
		expect(childPrompts[0]).not.toContain("github_ci_read.py get");
		expect(childPrompts[0]).not.toContain("git worktree add");
	});

	it("creates each spawned session in its routed cwd, including nested relative and inherited paths", async () => {
		const { createdCwds, childPrompts, sdkSpy } = observeChildren();

		const parentCwd = makeTempDir("@pi-task-spawn-parent-");
		const explicitCwd = makeTempDir("@pi-task-spawn-explicit-");
		for (const args of [
			["init", "-q"],
			["remote", "add", "origin", "git@github.com:Wladefant/heylolo-api.git"],
		]) {
			const result = Bun.spawnSync(["git", ...args], { cwd: explicitCwd, windowsHide: true });
			expect(result.exitCode).toBe(0);
		}
		const nestedCwd = path.join(explicitCwd, "nested");
		fs.mkdirSync(nestedCwd);
		const first = await TaskTool.create(createParentSession(parentCwd));
		const firstResult = await first.execute("tc-explicit-cwd", {
			context: "Route to the explicit working directory.",
			tasks: [
				{
					agent: "task",
					name: "ExplicitCwd",
					task: "Use the assigned worktree root /approved/tasks and base topic.",
					cwd: explicitCwd,
				},
			],
		} as TaskParams);
		expect(firstResult.details?.results[0]?.stderr).toBe("");
		expect(firstResult.details?.results[0]?.exitCode).toBe(0);
		expect(createdCwds).toHaveLength(1);

		// Use the cwd observed on the real executor-created SessionManager as the
		// parent of a second TaskTool, then exercise both relative resolution and
		// omission through the same TaskTool -> runSubprocess -> session path.
		const child = await TaskTool.create(createParentSession(createdCwds[0]!));
		await child.execute("tc-relative-cwd", {
			context: "Route to the nested directory.",
			tasks: [
				{
					agent: "task",
					name: "RelativeCwd",
					task: "Work in a nested directory.",
					cwd: "nested",
				},
			],
		} as TaskParams);
		await child.execute("tc-inherited-cwd", {
			context: "Inherit the current working directory.",
			tasks: [
				{
					agent: "task",
					name: "InheritedCwd",
					task: "Stay in the parent directory.",
				},
			],
		} as TaskParams);
		const invalid = await child.execute("tc-invalid-cwd", {
			context: "Reject missing working directories.",
			tasks: [
				{
					agent: "task",
					name: "InvalidCwd",
					task: "Do not start a session for a missing directory.",
					cwd: "missing",
				},
			],
		} as TaskParams);
		expect(invalid.isError).toBe(true);
		expect(firstToolResultText(invalid)).toMatch(/task cwd does not exist/);

		expect(sdkSpy.mock.calls).toHaveLength(3);
		expect(createdCwds).toEqual([explicitCwd, nestedCwd, explicitCwd]);
		expect(childPrompts).toHaveLength(3);
		expect(childPrompts[0]).toContain("Use the assigned worktree root /approved/tasks and base topic.");
		for (const task of childPrompts) {
			expect(task).toContain('"repository": "Wladefant/heylolo-api"');
			expect(task).toContain("github_ci_read.py get repos/Wladefant/heylolo-api/");
			expect(task).toContain("gh_app.py --repo Wladefant/heylolo-api");
			expect(task).not.toContain("git worktree add");
			expect(task).not.toContain(".wt-task-");
		}
		expect(
			sdkSpy.mock.calls.map(([options]) => {
				if (!options) {
					throw new Error("expected createAgentSession options to be defined");
				}
				return options.cwd;
			}),
		).toEqual(createdCwds);
		expect(
			sdkSpy.mock.calls.map(([options]) => {
				if (!options?.sessionManager) {
					throw new Error("expected createAgentSession options and sessionManager to be defined");
				}
				return options.sessionManager.getCwd();
			}),
		).toEqual(createdCwds);
	});
});
