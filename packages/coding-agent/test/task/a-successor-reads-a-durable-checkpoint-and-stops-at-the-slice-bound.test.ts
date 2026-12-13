/**
 * WHY: successors previously lost predecessor state, accepted drift, and started outside their slice.
 * This suite drives TaskTool's real scheduler, durable claims, checkpoint reader and writer; it closes their
 * observable contracts for inline/background batches, every task/agent workflow input, refusal ordering, and bounds.
 * It does not prove real crashes, cross-process coordination, exact-once external actions, or model behavior.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { AsyncJobManager } from "@veyyon/coding-agent/async/job-manager";
import { Settings } from "@veyyon/coding-agent/config/settings";
import { AgentLifecycleManager } from "@veyyon/coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@veyyon/coding-agent/registry/agent-registry";
import { registerPersistedAgents } from "@veyyon/coding-agent/registry/persisted-agents";
import type { AgentSession } from "@veyyon/coding-agent/session/agent-session";
import { TaskTool } from "@veyyon/coding-agent/task";
import * as discovery from "@veyyon/coding-agent/task/discovery";
import * as executor from "@veyyon/coding-agent/task/executor";
import { readNativeReviveInit } from "@veyyon/coding-agent/task/native-transcript";
import * as successorCheckpoint from "@veyyon/coding-agent/task/successor-checkpoint";
import type { AgentDefinition, SingleResult, TaskParams } from "@veyyon/coding-agent/task/types";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import { TempDir } from "@veyyon/utils";
import * as atomicWriter from "@veyyon/utils/atomic-write";
import { firstToolResultText } from "../helpers/tool-result-text";
import { makeToolSession, type ToolSessionOverrides } from "../helpers/tool-session";

const assignment = "Continue the same slice.";
const agent: AgentDefinition = { name: "task", description: "Work", systemPrompt: "Work", source: "bundled" };
const writeAtomicJson = atomicWriter.atomicWriteJson;

function result(options: executor.ExecutorOptions): SingleResult {
	return {
		index: options.index,
		id: options.id,
		agent: options.agent.name,
		agentSource: options.agent.source,
		task: options.task,
		assignment: options.assignment,
		exitCode: 0,
		output: `Completed safe result from ${options.id}`,
		stderr: "",
		truncated: false,
		durationMs: 1,
		tokens: 0,
		requests: 1,
		cancellationAcknowledged: true,
	};
}

describe("explicit bounded lane successors", () => {
	let dir: TempDir;
	let executed: executor.ExecutorOptions[];
	let settings: Settings;

	beforeEach(() => {
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		dir = TempDir.createSync("successor-");
		executed = [];
		settings = Settings.isolated({
			"async.enabled": false,
			"agent.batch": false,
			"agent.isolation.mode": "none",
			"agent.agents": { task: { enabled: true } },
		});
		vi.spyOn(discovery, "discoverAgents").mockResolvedValue({ agents: [agent], projectAgentsDir: null });
		vi.spyOn(executor, "runSubprocess").mockImplementation(async options => {
			executed.push(options);
			return result(options);
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		dir[Symbol.dispose]();
	});

	async function tool(overrides: ToolSessionOverrides = {}) {
		return TaskTool.create(
			makeToolSession({
				cwd: dir.path(),
				hasUI: false,
				settings,
				getSessionFile: () => dir.join("parent.jsonl"),
				getSessionSpawns: () => "*",
				getModelString: () => "openai/gpt-5",
				getActiveModelString: () => "openai/gpt-5",
				...overrides,
			}),
		);
	}

	async function dispatch(name: string, successorOf?: string) {
		return (await tool()).execute(name, { agent: "task", name, task: assignment, successorOf } as TaskParams);
	}

	async function persistedChild(id: string) {
		const file = dir.join("parent", `${id}.jsonl`);
		const manager = await SessionManager.open(file, undefined, undefined, {
			initialCwd: dir.path(),
			exclusiveOwner: true,
			requireNew: true,
			suppressBreadcrumb: true,
		});
		manager.appendSessionInit({
			systemPrompt: "Work",
			task: assignment,
			tools: ["yield"],
			spawns: "*",
			maxNestedSpawnDepth: 1,
		});
		manager.appendMessage({ role: "user", content: "retained history", timestamp: Date.now() });
		await manager.ensureOnDisk();
		await manager.close();
		return file;
	}

	it("excludes the claimed child from rescans and restart but still wakes a parked sibling", async () => {
		await dispatch("Original");
		const id = executed[0].id;
		const sibling = `${id}Other`;
		const file = await persistedChild(id);
		await persistedChild(sibling);
		const bytes = await fs.readFile(file);
		await dispatch("Replacement", id);
		expect(executed).toHaveLength(2);
		const claim = dir.join("parent", `${createHash("sha256").update(id).digest("hex")}.checkpoint.json.claim`);
		const claimBytes = await fs.readFile(claim);
		for (const restart of [false, true]) {
			if (restart) {
				AgentLifecycleManager.resetGlobalForTests();
				AgentRegistry.resetGlobalForTests();
			}
			const registry = AgentRegistry.global();
			expect(await registerPersistedAgents(registry, dir.join("parent.jsonl"))).toBe(1);
			expect(await registerPersistedAgents(registry, dir.join("parent.jsonl"))).toBe(0);
			expect(registry.get(id)).toBeUndefined();
			expect(registry.get(sibling)?.status).toBe("parked");
			const lifecycle = AgentLifecycleManager.global();
			const session = { dispose: async () => {} } as AgentSession;
			lifecycle.adopt(sibling, { idleTtlMs: 0, revive: async () => session });
			expect(await lifecycle.ensureLive(sibling)).toBe(session);
			await lifecycle.release(sibling);
		}
		expect(await fs.readFile(file)).toEqual(bytes);
		expect(await fs.readFile(claim)).toEqual(claimBytes);
		await fs.mkdir(dir.join("other"));
		await fs.copyFile(file, dir.join("other", `${id}.jsonl`));
		expect(await registerPersistedAgents(AgentRegistry.global(), dir.join("other.jsonl"))).toBe(1);
		expect(AgentRegistry.global().get(id)?.sessionFile).toBe(dir.join("other", `${id}.jsonl`));
	});

	it("disposes an in-flight wake if a claim was exclusively created but not yet filled", async () => {
		await dispatch("Original");
		const id = executed[0].id;
		await persistedChild(id);
		const registry = AgentRegistry.global();
		await registerPersistedAgents(registry, dir.join("parent.jsonl"));
		const lifecycle = AgentLifecycleManager.global();
		let disposed = false;
		lifecycle.adopt(id, {
			idleTtlMs: 0,
			revive: async () => {
				const name = `${createHash("sha256").update(id).digest("hex")}.checkpoint.json.claim`;
				await fs.writeFile(dir.join("parent", name), "", { flag: "wx" });
				return {
					dispose: async () => {
						disposed = true;
					},
				} as AgentSession;
			},
		});
		await expect(lifecycle.ensureLive(id)).rejects.toThrow(`history://${id}`);
		expect(disposed).toBe(true);
		expect(registry.get(id)?.session).toBeNull();
	});

	it("blocks a stale parked reference and an already prepared native wake after a claim", async () => {
		await dispatch("Original");
		const id = executed[0].id;
		const file = await persistedChild(id);
		await registerPersistedAgents(AgentRegistry.global(), dir.join("parent.jsonl"));
		const lifecycle = AgentLifecycleManager.global();
		let wakes = 0;
		lifecycle.adopt(id, {
			idleTtlMs: 0,
			revive: async () => {
				wakes++;
				return {} as AgentSession;
			},
		});
		const checkpoint = (await fs.readdir(dir.join("parent"))).find(name => name.endsWith(".checkpoint.json"))!;
		const { workflow } = JSON.parse(await fs.readFile(dir.join("parent", checkpoint), "utf8"));
		await successorCheckpoint.claimSuccessorCheckpoint(dir.join("parent"), id, "Replacement", workflow);
		await expect(lifecycle.ensureLive(id)).rejects.toThrow(`history://${id}`);
		expect(wakes).toBe(0);
		const manager = await SessionManager.open(file, undefined, undefined, {
			exclusiveOwner: true,
			suppressBreadcrumb: true,
		});
		try {
			await expect(readNativeReviveInit(manager, id)).rejects.toThrow(`history://${id}`);
		} finally {
			await manager.close();
		}
	});

	it("reads the predecessor checkpoint after all process-local state is lost", async () => {
		await dispatch("Original");
		const original = executed[0].id;
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		await dispatch("Replacement", original);
		expect(executed).toHaveLength(2);
		expect(executed[1].task).toContain(`Completed safe result from ${original}`);
		expect(executed[1].task).toContain(original);
		const files = await fs.readdir(dir.join("parent"));
		expect(files.some(file => file.endsWith(".checkpoint.json"))).toBe(true);
	});

	it("permits two successors but refuses the third before starting work", async () => {
		await dispatch("Original");
		await dispatch("First", executed[0].id);
		await dispatch("Second", executed[1].id);
		const refused = await dispatch("Third", executed[2].id);
		expect(executed).toHaveLength(3);
		expect(refused.isError).toBe(true);
		expect(JSON.stringify(refused.content)).toContain("successor-limit");
	});

	it("allows exactly one claim, including after a restart", async () => {
		await dispatch("Original");
		const predecessor = executed[0].id;
		await Promise.all([dispatch("One", predecessor), dispatch("Two", predecessor)]);
		expect(executed).toHaveLength(2);
		AgentRegistry.resetGlobalForTests();
		const refused = await dispatch("Again", predecessor);
		expect(executed).toHaveLength(2);
		expect(refused.isError).toBe(true);
		expect(JSON.stringify(refused.content)).toContain("successor-claimed");
		const directory = dir.join("parent");
		const claim = JSON.parse(
			await fs.readFile(
				path.join(directory, `${createHash("sha256").update(predecessor).digest("hex")}.checkpoint.json.claim`),
				"utf8",
			),
		);
		expect(claim.generation).toBe(1);
		expect(claim.predecessorId).toBe(predecessor);
	});

	it("fails closed for missing checkpoints and path-like IDs", async () => {
		for (const predecessor of ["Missing", "../escape", path.resolve(dir.path(), "escape")]) {
			const refused = await dispatch("Invalid", predecessor);
			expect(refused.isError).toBe(true);
			expect(JSON.stringify(refused.content)).toContain("successor-checkpoint-unavailable");
			expect(JSON.stringify(refused.content)).toContain("spawn a fresh lane");
			expect(firstToolResultText(refused)).toContain(`history://${predecessor}`);
		}
		expect(executed).toHaveLength(0);
	});

	it("refuses an idle predecessor that has no settled cancellation outcome", async () => {
		await dispatch("Original");
		const predecessor = executed[0].id;
		AgentRegistry.global().register({
			id: predecessor,
			displayName: predecessor,
			kind: "sub",
			status: "idle",
			session: null,
			sessionFile: null,
		});
		const refused = await dispatch("Unsettled", predecessor);
		expect(refused.isError).toBe(true);
		expect(JSON.stringify(refused.content)).toContain("successor-predecessor-active");
		expect(executed).toHaveLength(1);
	});

	it("refuses a predecessor with a live session even after terminal outcome recording", async () => {
		await dispatch("Original");
		const predecessor = executed[0].id;
		AgentRegistry.global().register({
			id: predecessor,
			displayName: predecessor,
			kind: "sub",
			session: {} as AgentSession,
			sessionFile: null,
		});
		AgentRegistry.global().recordTerminalOutcome(predecessor, "completed");
		const refused = await dispatch("Still live", predecessor);
		expect(refused.isError).toBe(true);
		expect(JSON.stringify(refused.content)).toContain("successor-predecessor-active");
		expect(executed).toHaveLength(1);
	});

	it("rechecks a predecessor that revives while the durable checkpoint claim resolves", async () => {
		await dispatch("Original");
		const predecessor = executed[0].id;
		const registry = AgentRegistry.global();
		registry.register({
			id: predecessor,
			displayName: predecessor,
			kind: "sub",
			status: "parked",
			session: null,
			sessionFile: dir.join("parent", `${predecessor}.jsonl`),
		});
		registry.recordTerminalOutcome(predecessor, "completed");

		const claim = successorCheckpoint.claimSuccessorCheckpoint;
		vi.spyOn(successorCheckpoint, "claimSuccessorCheckpoint").mockImplementation(async (...args) => {
			const checkpoint = await claim(...args);
			registry.setStatus(predecessor, "idle");
			registry.setStatus(predecessor, "running");
			return checkpoint;
		});

		const refused = await dispatch("Raced successor", predecessor);
		expect(refused.isError).toBe(true);
		expect(JSON.stringify(refused.content)).toContain("successor-predecessor-active");
		expect(executed).toHaveLength(1);
		expect(registry.get(predecessor)?.status).toBe("running");
		expect(registry.get(predecessor)?.terminalOutcome).toBeUndefined();
	});
	it("releases a claim when predecessor revival refuses dispatch before successor work starts", async () => {
		await dispatch("Original");
		const predecessor = executed[0].id;
		const registry = AgentRegistry.global();
		registry.register({
			id: predecessor,
			displayName: predecessor,
			kind: "sub",
			status: "parked",
			session: null,
			sessionFile: dir.join("parent", `${predecessor}.jsonl`),
		});
		registry.recordTerminalOutcome(predecessor, "completed");

		const claim = successorCheckpoint.claimSuccessorCheckpoint;
		const race = vi.spyOn(successorCheckpoint, "claimSuccessorCheckpoint").mockImplementation(async (...args) => {
			const checkpoint = await claim(...args);
			registry.setStatus(predecessor, "idle");
			registry.setStatus(predecessor, "running");
			return checkpoint;
		});
		const refused = await dispatch("Raced successor", predecessor);
		expect(refused.isError).toBe(true);
		expect(JSON.stringify(refused.content)).toContain("successor-predecessor-active");
		expect(executed).toHaveLength(1);

		race.mockRestore();
		registry.mirrorStatus(predecessor, "parked");
		registry.recordTerminalOutcome(predecessor, "completed");
		await dispatch("Safe retry", predecessor);
		expect(executed).toHaveLength(2);
		expect(executed[1].task).toContain(`Completed safe result from ${predecessor}`);
	});

	it("retires a settled parked predecessor after a successful successor handoff", async () => {
		await dispatch("Original");
		const predecessor = executed[0].id;
		const transcript = dir.join("predecessor.jsonl");
		const transcriptBytes = '{"type":"message","text":"retained history"}\n';
		await fs.writeFile(transcript, transcriptBytes);
		const registry = AgentRegistry.global();
		registry.register({
			id: predecessor,
			displayName: predecessor,
			kind: "sub",
			status: "parked",
			session: null,
			sessionFile: transcript,
		});
		registry.recordTerminalOutcome(predecessor, "completed");
		let reviveCalls = 0;
		AgentLifecycleManager.global().adopt(predecessor, {
			idleTtlMs: 0,
			revive: async () => {
				reviveCalls++;
				return {} as AgentSession;
			},
		});

		await dispatch("Replacement", predecessor);

		expect(executed).toHaveLength(2);
		expect(registry.get(predecessor)).toBeUndefined();
		await expect(AgentLifecycleManager.global().ensureLive(predecessor)).rejects.toThrow(`history://${predecessor}`);
		expect(reviveCalls).toBe(0);
		expect(await fs.readFile(transcript, "utf8")).toBe(transcriptBytes);
	});
	it("releases and succeeds a settled idle failed predecessor with a live session", async () => {
		await dispatch("Original");
		const predecessor = executed[0].id;
		let disposed = false;
		const registry = AgentRegistry.global();
		registry.register({
			id: predecessor,
			displayName: predecessor,
			kind: "sub",
			status: "idle",
			session: {
				dispose: async () => {
					disposed = true;
				},
			} as unknown as AgentSession,
			sessionFile: dir.join("parent", `${predecessor}.jsonl`),
		});
		registry.recordTerminalOutcome(predecessor, "failed", "402 Insufficient Balance");
		AgentLifecycleManager.global().adopt(predecessor, {
			idleTtlMs: 60_000,
			revive: async () => ({}) as AgentSession,
		});

		const successor = await dispatch("Replacement", predecessor);

		expect(successor.isError).not.toBe(true);
		expect(executed).toHaveLength(2);
		expect(disposed).toBe(true);
		expect(registry.get(predecessor)).toBeUndefined();
	});
	it("refuses to release an idle predecessor owned by another conversation", async () => {
		await dispatch("Original");
		const predecessor = executed[0].id;
		let disposed = false;
		const registry = AgentRegistry.global();
		registry.register({
			id: "other-main",
			displayName: "OtherMain",
			kind: "main",
			scope: "conv-other",
			status: "running",
			session: null,
		});
		registry.register({
			id: predecessor,
			displayName: predecessor,
			kind: "sub",
			parentId: "other-main",
			scope: "conv-other",
			status: "idle",
			session: {
				dispose: async () => {
					disposed = true;
				},
			} as unknown as AgentSession,
			sessionFile: dir.join("parent", `${predecessor}.jsonl`),
		});
		registry.recordTerminalOutcome(predecessor, "failed", "402");
		registry.register({
			id: "parent",
			displayName: "Parent",
			kind: "main",
			scope: "conv-mine",
			status: "running",
			session: null,
		});

		const refused = await dispatch("CrossConv", predecessor);

		expect(refused.isError).toBe(true);
		expect(disposed).toBe(false);
		expect(registry.get(predecessor)).toBeDefined();
		expect(executed).toHaveLength(1);
		expect(refused.content.map(c => (c.type === "text" ? c.text : "")).join("\n")).toContain("successor-wrong-owner");

		// Also fail closed when parent ref is unregistered (no scope on caller) and when parentId differs without scope.
		registry.unregister("parent");
		const refusedNoParentRef = await dispatch("CrossConvNoParentRef", predecessor);
		expect(refusedNoParentRef.isError).toBe(true);
		expect(refusedNoParentRef.content.map(c => (c.type === "text" ? c.text : "")).join("\n")).toContain(
			"successor-wrong-owner",
		);
		expect(disposed).toBe(false);

		registry.register({
			id: predecessor,
			displayName: predecessor,
			kind: "sub",
			parentId: "other-main",
			status: "idle",
			session: {
				dispose: async () => {
					disposed = true;
				},
			} as unknown as AgentSession,
			sessionFile: dir.join("parent", `${predecessor}.jsonl`),
		});
		registry.recordTerminalOutcome(predecessor, "failed", "402");
		const refusedDiffParent = await dispatch("DiffParentNoScope", predecessor);
		expect(refusedDiffParent.isError).toBe(true);
		expect(refusedDiffParent.content.map(c => (c.type === "text" ? c.text : "")).join("\n")).toContain(
			"successor-wrong-owner",
		);
		expect(disposed).toBe(false);

		// Missing scope + coincident fallback parentId "Main" with no registered Main must still fail closed.
		registry.unregister("other-main");
		registry.register({
			id: predecessor,
			displayName: predecessor,
			kind: "sub",
			parentId: "Main",
			status: "idle",
			session: {
				dispose: async () => {
					disposed = true;
				},
			} as unknown as AgentSession,
			sessionFile: dir.join("other-conv", `${predecessor}.jsonl`),
		});
		registry.recordTerminalOutcome(predecessor, "failed", "402");
		const refusedCoincidentMain = await dispatch("CoincidentMain", predecessor);
		expect(refusedCoincidentMain.isError).toBe(true);
		expect(refusedCoincidentMain.content.map(c => (c.type === "text" ? c.text : "")).join("\n")).toContain(
			"successor-wrong-owner",
		);
		expect(disposed).toBe(false);
		expect(registry.get(predecessor)).toBeDefined();
		expect(executed).toHaveLength(1);
		const claimFiles = (await fs.readdir(dir.join("parent"))).filter(name => name.endsWith(".claim.json"));
		expect(claimFiles).toHaveLength(0);
	});
	it("refuses successor when predecessor runs and settles again (ABA) during checkpoint claim", async () => {
		await dispatch("Original");
		const predecessor = executed[0].id;
		let disposed = false;
		const registry = AgentRegistry.global();
		registry.register({
			id: predecessor,
			displayName: predecessor,
			kind: "sub",
			status: "idle",
			session: {
				dispose: async () => {
					disposed = true;
				},
			} as unknown as AgentSession,
			sessionFile: dir.join("parent", `${predecessor}.jsonl`),
		});
		registry.recordTerminalOutcome(predecessor, "failed", "first failure");

		const originalClaim = successorCheckpoint.claimSuccessorCheckpoint;
		const claimSpy = vi
			.spyOn(successorCheckpoint, "claimSuccessorCheckpoint")
			.mockImplementationOnce(async (...args) => {
				const result = await originalClaim(...args);
				registry.setStatus(predecessor, "running");
				registry.setStatus(predecessor, "idle");
				registry.recordTerminalOutcome(predecessor, "failed", "first failure");
				return result;
			});

		try {
			const refused = await dispatch("AbaRace", predecessor);
			expect(refused.isError).toBe(true);
			expect(disposed).toBe(false);
			expect(executed).toHaveLength(1);
		} finally {
			claimSpy.mockRestore();
		}
	});
	it("rejects corrupt and unknown-version checkpoints", async () => {
		await dispatch("Original");
		const predecessor = executed[0].id;
		const directory = dir.join("parent");
		const file = (await fs.readdir(directory)).find(name => name.endsWith(".checkpoint.json"));
		if (!file) throw new Error("No durable checkpoint");
		const checkpointPath = path.join(directory, file);
		const original = JSON.parse(await fs.readFile(checkpointPath, "utf8"));
		for (const bytes of ["{", JSON.stringify({ ...original, version: original.version + 1 })]) {
			await fs.writeFile(checkpointPath, bytes);
			const refused = await dispatch("Invalid", predecessor);
			expect(refused.isError).toBe(true);
			expect(executed).toHaveLength(1);
		}
	});

	it("rechecks current agent permission before claiming the checkpoint", async () => {
		await dispatch("Original");
		const predecessor = executed[0].id;
		settings.override("agent.agents", { task: { enabled: false } });
		expect(settings.get("agent.agents")?.task?.enabled).toBe(false);
		const refused = await dispatch("Denied", predecessor);
		expect(refused.isError).toBe(true);
		expect(executed).toHaveLength(1);
		settings.override("agent.agents", { task: { enabled: true } });
		await dispatch("Allowed", predecessor);
		expect(executed).toHaveLength(2);
		expect(executed[1].task).toContain(`Completed safe result from ${predecessor}`);
	});
	it("aggregates a refused successor inside an inline batch", async () => {
		settings.override("agent.batch", true);
		const original = await (await tool()).execute("Original", {
			context: "Shared task context",
			tasks: [{ agent: "task", name: "Original", task: assignment }],
		} as TaskParams);
		const predecessor = original.details?.results[0]?.id;
		if (!predecessor) throw new Error("No original batch result");
		await (await tool()).execute("First", {
			context: "Shared task context",
			tasks: [{ agent: "task", name: "First", task: assignment, successorOf: predecessor }],
		} as TaskParams);
		const refusal = await (await tool()).execute("Batch", {
			context: "Shared task context",
			tasks: [
				{ agent: "task", name: "Accepted", task: "Continue independently." },
				{ agent: "task", name: "Refused", task: assignment, successorOf: predecessor },
			],
		} as TaskParams);
		expect(refusal.isError).toBe(true);
		expect(JSON.stringify(refusal.content)).toContain("successor-claimed");
		expect(executed).toHaveLength(3);
	});

	it("preserves refusal text in a failed background successor job", async () => {
		const manager = new AsyncJobManager({ onJobComplete: async () => {} });
		await dispatch("Original");
		const predecessor = executed[0].id;
		await dispatch("First", predecessor);
		settings.override("async.enabled", true);
		const started = await (await tool({ asyncJobManager: manager })).execute("Background refusal", {
			agent: "task",
			name: "Background refusal",
			task: assignment,
			successorOf: predecessor,
		} as TaskParams);
		expect(started.isError).not.toBe(true);
		await manager.waitForAll();
		const job = manager.getAllJobs()[0];
		expect(job?.status).toBe("failed");
		expect(job?.errorText).toContain("successor-claimed");
		await manager.dispose();
	});

	it("pins batch task, shared context, output schema and resolved cwd", async () => {
		settings.override("agent.batch", true);
		const originalSchema = { type: "object", properties: { value: { type: "string" } } };
		const first = await (await tool({ outputSchema: originalSchema })).execute("Original", {
			context: "Shared task context",
			tasks: [{ agent: "task", name: "Original", task: assignment }],
		} as TaskParams);
		const predecessor = first.details?.results[0]?.id;
		if (!predecessor) throw new Error("No original batch result");
		await fs.mkdir(dir.join("elsewhere"), { recursive: true });
		const variants: Array<{ context: string; task: string; cwd?: string; outputSchema?: unknown }> = [
			{ context: "Changed shared context", task: assignment, outputSchema: originalSchema },
			{ context: "Shared task context", task: `${assignment} Changed`, outputSchema: originalSchema },
			{ context: "Shared task context", task: assignment, cwd: dir.join("elsewhere"), outputSchema: originalSchema },
			{
				context: "Shared task context",
				task: assignment,
				outputSchema: { type: "object", properties: { other: { type: "number" } } },
			},
		];
		for (const [index, variant] of variants.entries()) {
			const refused = await (await tool({ outputSchema: variant.outputSchema })).execute(`Drift${index}`, {
				context: variant.context,
				tasks: [
					{ agent: "task", name: `Drift${index}`, task: variant.task, cwd: variant.cwd, successorOf: predecessor },
				],
			} as TaskParams);
			expect(refused.isError).toBe(true);
			expect(JSON.stringify(refused.content)).toContain("successor-workflow-changed");
		}
		expect(executed).toHaveLength(1);
	});

	const agentFieldChanges = {
		name: { value: "renamed", pinned: true },
		description: { value: "Changed description", pinned: false },
		systemPrompt: { value: "Changed system prompt", pinned: true },
		tools: { value: ["read"], pinned: true },
		spawns: { value: ["task"], pinned: true },
		model: { value: ["openai/gpt-4.1"], pinned: true },
		antigravityModel: { value: "gemini-4-neon", pinned: true },
		thinkingLevel: { value: "high", pinned: true },
		output: { value: { type: "object", properties: { value: { type: "string" } } }, pinned: true },
		blocking: { value: true, pinned: true },
		autoloadSkills: { value: ["different-work"], pinned: true },
		contextVariant: { value: "lane", pinned: true },
		skillList: { value: ["different-skill"], pinned: true },
		readSummarize: { value: false, pinned: true },
		source: { value: "project", pinned: false },
		filePath: { value: "/repo/.agents/task.md", pinned: false },
	} satisfies Record<keyof AgentDefinition, { value: unknown; pinned: boolean }>;

	it.each(Object.entries(agentFieldChanges))(
		"decides %s drift before claiming the predecessor",
		async (field, change) => {
			await dispatch("Original");
			const predecessor = executed[0].id;
			const changedDefinition = { ...agent, [field]: change.value } as AgentDefinition;
			vi.spyOn(discovery, "discoverAgents").mockResolvedValue({
				agents: [changedDefinition],
				projectAgentsDir: null,
			});
			if (field === "name")
				settings.override("agent.agents", { task: { enabled: true }, renamed: { enabled: true } });
			const changed = await (await tool()).execute("Changed", {
				agent: changedDefinition.name,
				name: "Changed",
				task: assignment,
				successorOf: predecessor,
			} as TaskParams);
			if (!change.pinned) {
				expect(changed.isError).not.toBe(true);
				expect(executed).toHaveLength(2);
				return;
			}
			expect(changed.isError).toBe(true);
			expect(JSON.stringify(changed.content)).toContain("successor-workflow-changed");
			expect(executed).toHaveLength(1);
			vi.spyOn(discovery, "discoverAgents").mockResolvedValue({ agents: [agent], projectAgentsDir: null });
			const restored = await dispatch("Restored", predecessor);
			expect(restored.isError).not.toBe(true);
			expect(executed).toHaveLength(2);
			expect(executed[1].task).toContain(`Completed safe result from ${predecessor}`);
		},
		2_000,
	);

	it("rejects missing and non-directory cwd before consuming the claim", async () => {
		await dispatch("Original");
		const predecessor = executed[0].id;
		const notDirectory = dir.join("not-directory");
		await fs.writeFile(notDirectory, "plain file");
		for (const cwd of [dir.join("missing"), notDirectory]) {
			const refused = await (await tool()).execute("Bad cwd", {
				agent: "task",
				name: "Bad cwd",
				task: assignment,
				cwd,
				successorOf: predecessor,
			} as TaskParams);
			expect(refused.isError).toBe(true);
		}
		await dispatch("Valid cwd", predecessor);
		expect(executed).toHaveLength(2);
	});

	it.each([undefined, "", " ", "inherit", "  inherit  "])(
		"validates effective inherited cwd %j before consuming the claim",
		async cwd => {
			// Keep the durable session outside the cwd so deleting the cwd cannot hide the checkpoint.
			const parentCwd = dir.join("work");
			await fs.mkdir(parentCwd);
			const taskTool = await tool({ cwd: parentCwd });
			const original = await taskTool.execute("Original", {
				agent: "task",
				name: "Original",
				task: assignment,
			} as TaskParams);
			expect(original.isError).not.toBe(true);
			const predecessor = executed[0].id;
			await fs.rm(parentCwd, { recursive: true });
			for (const state of ["missing", "file"]) {
				if (state === "file") await fs.writeFile(parentCwd, "plain file");
				const refused = await taskTool.execute("Invalid inherited cwd", {
					agent: "task",
					name: "Invalid inherited cwd",
					task: assignment,
					cwd,
					successorOf: predecessor,
				} as TaskParams);
				expect(refused.isError).toBe(true);
				expect(JSON.stringify(refused.content)).toContain(
					state === "missing" ? "task cwd does not exist" : "task cwd is not a directory",
				);
				expect(executed).toHaveLength(1);
				expect((await fs.readdir(dir.join("parent"))).filter(name => name.endsWith(".claim"))).toEqual([]);
			}
			await fs.rm(parentCwd);
			await fs.mkdir(parentCwd);
			const retry = await taskTool.execute("Restored inherited cwd", {
				agent: "task",
				name: "Restored inherited cwd",
				task: assignment,
				cwd,
				successorOf: predecessor,
			} as TaskParams);
			expect(retry.isError).not.toBe(true);
			expect(executed).toHaveLength(2);
			expect(executed[1].cwd).toBe(parentCwd);
			expect(executed[1].task).toContain(`Completed safe result from ${predecessor}`);
		},
		2_000,
	);

	it("confines checkpoint lookup to the session directory without changing outside files", async () => {
		await dispatch("Original");
		const directory = dir.join("parent");
		const checkpointName = (await fs.readdir(directory)).find(name => name.endsWith(".checkpoint.json"));
		if (!checkpointName) throw new Error("No durable checkpoint");
		const checkpoint = JSON.parse(await fs.readFile(path.join(directory, checkpointName), "utf8"));
		const traversalCheckpoint = dir.join("escape.checkpoint.json");
		const traversalId = "../escape";
		const absoluteId = dir.join("absolute");
		const absoluteCheckpoint = `${absoluteId}.checkpoint.json`;
		await fs.writeFile(traversalCheckpoint, JSON.stringify({ ...checkpoint, agentId: traversalId }));
		await fs.writeFile(absoluteCheckpoint, JSON.stringify({ ...checkpoint, agentId: absoluteId }));
		const traversalBefore = await fs.readFile(traversalCheckpoint, "utf8");
		const absoluteBefore = await fs.readFile(absoluteCheckpoint, "utf8");
		for (const predecessor of [traversalId, absoluteId]) {
			const refused = await dispatch("Traversal", predecessor);
			expect(refused.isError).toBe(true);
		}
		expect(await fs.readFile(traversalCheckpoint, "utf8")).toBe(traversalBefore);
		expect(await fs.readFile(absoluteCheckpoint, "utf8")).toBe(absoluteBefore);
		expect(executed).toHaveLength(1);
	});

	it("waits for checkpoint persistence before returning the task result", async () => {
		const gate = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		vi.spyOn(atomicWriter, "atomicWriteJson").mockImplementation(async (file, value, options) => {
			if (String(file).endsWith(".checkpoint.json")) {
				entered.resolve();
				await gate.promise;
			}
			return writeAtomicJson(file, value, options);
		});
		let delivered = false;
		const pending = dispatch("Pending").then(value => {
			delivered = true;
			return value;
		});
		await entered.promise;
		try {
			await setImmediate();
			expect(delivered).toBe(false);
		} finally {
			gate.resolve();
		}
		expect((await pending).isError).not.toBe(true);
	}, 2_000);

	it("surfaces checkpoint writer failures instead of returning a clean lane result", async () => {
		vi.spyOn(atomicWriter, "atomicWriteJson").mockImplementation(async (file, value, options) => {
			if (String(file).endsWith(".checkpoint.json")) throw new Error("checkpoint disk failure");
			return writeAtomicJson(file, value, options);
		});
		const failed = await dispatch("Write failure");
		expect(failed.isError).toBe(true);
		expect(JSON.stringify(failed.details)).toContain("successor-checkpoint-write-failed");
		expect(JSON.stringify(failed.details)).toContain("checkpoint disk failure");
	});

	it("rejects wrong checkpoint identity, required shape, and legacy checkpoint versions", async () => {
		await dispatch("Original");
		const predecessor = executed[0].id;
		const directory = dir.join("parent");
		const file = (await fs.readdir(directory)).find(name => name.endsWith(".checkpoint.json"));
		if (!file) throw new Error("No durable checkpoint");
		const checkpointPath = path.join(directory, file);
		const original = JSON.parse(await fs.readFile(checkpointPath, "utf8"));
		const invalidCheckpoints: Array<[string, unknown]> = [
			["wrong agent ID", { ...original, agentId: "Wrong identity" }],
			["missing required results", { ...original, results: undefined }],
			["stale version two", { ...original, version: 2 }],
		];
		for (const [caseName, invalid] of invalidCheckpoints) {
			await fs.writeFile(checkpointPath, JSON.stringify(invalid));
			const refused = await dispatch("Invalid shape", predecessor);
			expect(refused.isError, caseName).toBe(true);
			expect(JSON.stringify(refused.content)).toContain("successor-checkpoint-unavailable");
			expect(executed).toHaveLength(1);
		}
	});
	it("fails closed when predecessor cancellation is not acknowledged", async () => {
		await dispatch("Original");
		const predecessor = executed[0].id;
		const directory = dir.join("parent");
		const file = (await fs.readdir(directory)).find(name => name.endsWith(".checkpoint.json"));
		if (!file) throw new Error("No durable checkpoint");
		const checkpointPath = path.join(directory, file);
		const checkpoint = JSON.parse(await fs.readFile(checkpointPath, "utf8"));
		await fs.writeFile(checkpointPath, JSON.stringify({ ...checkpoint, cancellationAcknowledged: false }));

		const refused = await dispatch("Unacknowledged", predecessor);
		expect(refused.isError).toBe(true);
		expect(JSON.stringify(refused.content)).toContain("successor-checkpoint-unavailable");
		expect(executed).toHaveLength(1);
	});

	it("completes concurrent claims and the third-successor refusal within a deadline", async () => {
		await dispatch("Original");
		const predecessor = executed[0].id;
		await Promise.all([dispatch("One", predecessor), dispatch("Two", predecessor)]);
		expect(executed).toHaveLength(2);
		await dispatch("Second", executed[1].id);
		const third = await dispatch("Third", executed[2].id);
		expect(third.isError).toBe(true);
		expect(JSON.stringify(third.content)).toContain("successor-limit");
	}, 2_000);

	it("refuses workflow drift instead of silently resuming different topology", async () => {
		await dispatch("Original");
		vi.spyOn(discovery, "discoverAgents").mockResolvedValue({
			agents: [{ ...agent, systemPrompt: "Different workflow" }],
			projectAgentsDir: null,
		});
		const refused = await dispatch("Changed", executed[0].id);
		expect(executed).toHaveLength(1);
		expect(refused.isError).toBe(true);
		expect(JSON.stringify(refused.content)).toContain("successor-workflow-changed");
		expect(JSON.stringify(refused.content)).toContain("spawn a fresh lane");
		expect(JSON.stringify(refused.content)).toContain(`history://${executed[0].id}`);
	});
});
