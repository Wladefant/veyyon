import { afterEach, expect, it, vi } from "bun:test";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { Agent, type AgentTool } from "@veyyon/agent-core";
import { AuthStorage } from "@veyyon/ai/auth-storage";
import { createMockModel } from "@veyyon/ai/providers/mock";
import { ModelRegistry } from "@veyyon/coding-agent/config/model-registry";
import { Settings } from "@veyyon/coding-agent/config/settings";
import { AgentLifecycleManager } from "@veyyon/coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@veyyon/coding-agent/registry/agent-registry";
import * as sdk from "@veyyon/coding-agent/sdk";
import { AgentSession } from "@veyyon/coding-agent/session/agent-session";
import { convertToLlm } from "@veyyon/coding-agent/session/messages";
import { TaskTool } from "@veyyon/coding-agent/task";
import * as discovery from "@veyyon/coding-agent/task/discovery";
import type { AgentDefinition } from "@veyyon/coding-agent/task/types";
import { TempDir } from "@veyyon/utils";
import { type } from "arktype";
import { createMockSession, createSessionResult, yieldSuccessEvent } from "../helpers/agent-session";
import { makeToolSession } from "../helpers/tool-session";

const definition: AgentDefinition = { name: "task", description: "Work", systemPrompt: "Work", source: "bundled" };
const assignment = "Continue work on the shared marker.";
const selector = "openai/gpt-4o-mini";

afterEach(() => {
	vi.restoreAllMocks();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

it("does not report a stopped child or admit its successor while a tool can still write", async () => {
	using dir = TempDir.createSync("cancel-child-settlement-");
	const auth = await AuthStorage.create(dir.join("auth.db"));
	const marker = dir.join("marker.txt");
	await writeFile(marker, "");
	// Task admission resolves a configured model before the session gets its scripted provider.
	auth.setRuntimeApiKey("openai", "test-key");
	auth.setRuntimeApiKey("mock", "test-key");
	const modelRegistry = new ModelRegistry(auth, dir.join("models.yml"));
	const settings = Settings.isolated({
		"async.enabled": false,
		"agent.batch": false,
		"agent.isolation.mode": "none",
		"agent.agents": { task: { enabled: true } },
		"compaction.enabled": false,
		"retry.enabled": false,
		"todo.enabled": false,
		"todo.reminders": false,
	});
	const started = Promise.withResolvers<void>();
	const cancellationRequested = Promise.withResolvers<void>();
	const releaseWrite = Promise.withResolvers<void>();
	const settled = Promise.withResolvers<string>();
	let terminalRecorded = false;
	const controller = new AbortController();
	const tools: AgentTool[] = [
		{
			name: "write_marker",
			label: "Write marker",
			description: "Wait before writing, even after cancellation is requested.",
			parameters: type({}),
			async execute(_id, _args, signal) {
				signal?.addEventListener("abort", () => cancellationRequested.resolve(), { once: true });
				started.resolve();
				await releaseWrite.promise;
				await appendFile(marker, "original\n");
				return { content: [{ type: "text" as const, text: "wrote marker" }] };
			},
		},
		{
			name: "late_write",
			label: "Late write",
			description: "Must never start after cancellation.",
			parameters: type({}),
			async execute() {
				await appendFile(marker, "late\n");
				return { content: [{ type: "text" as const, text: "wrote late marker" }] };
			},
		},
	];
	const mock = createMockModel({
		responses: [
			{ content: [{ type: "toolCall", id: "write", name: "write_marker", arguments: {} }], stopReason: "toolUse" },
			{ content: [{ type: "toolCall", id: "late", name: "late_write", arguments: {} }], stopReason: "toolUse" },
		],
	});
	let original: AgentSession | undefined;
	vi.spyOn(discovery, "discoverAgents").mockResolvedValue({ agents: [definition], projectAgentsDir: null });
	vi.spyOn(sdk, "createAgentSession").mockImplementation(async options => {
		if (options.agentId !== "Original") {
			return createSessionResult(createMockSession(async ({ emit }) => {
				await appendFile(marker, "successor\n");
				emit(yieldSuccessEvent({ done: true }));
			}));
		}
		const sessionManager = options.sessionManager!;
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: mock, systemPrompt: ["Test child."], tools },
			convertToLlm,
			streamFn: mock.stream,
		});
		original = new AgentSession({
			agent,
			agentId: "Original",
			sessionManager,
			settings,
			modelRegistry,
			toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
		});
		AgentRegistry.global().register({
			id: "Original",
			displayName: "Original",
			kind: "sub",
			parentId: options.parentAgentId,
			session: original,
			sessionFile: sessionManager.getSessionFile(),
		});
		return createSessionResult(original);
	});
	const task = await TaskTool.create(makeToolSession({
		cwd: dir.path(),
		settings,
		modelRegistry,
		getSessionFile: () => dir.join("parent.jsonl"),
		getSessionSpawns: () => "*",
		getModelString: () => selector,
		getActiveModelString: () => selector,
		async onSubagentComplete(record) {
			if (record.agentId !== "Original") return;
			terminalRecorded = true;
			settled.resolve(record.status);
		},
	}));
	const dispatch = (name: string, successorOf?: string, signal?: AbortSignal) =>
		task.execute(name, { agent: "task", name, task: assignment, successorOf }, signal);
	const run = dispatch("Original", undefined, controller.signal);
	try {
		// Fail on startup errors rather than timing out waiting for a tool that never starts.
		await Promise.race([
			started.promise,
			run.then(result => {
				const child = result.details?.results[0];
				throw new Error(
					`Original stopped before entering write_marker: ${child?.error ?? (child?.stderr || JSON.stringify(result.content))}`,
				);
			}),
		]);
		controller.abort();
		await cancellationRequested.promise;
		const pending = await Promise.race([run, delay(11_500).then(() => undefined)]);
		const terminalWhilePending = terminalRecorded;
		const refused = await dispatch("TooEarly", "Original");
		const whilePending = await readFile(marker, "utf8");

		releaseWrite.resolve();
		const stopped = await settled.promise;
		const successor = await dispatch("Successor", "Original");
		const afterSuccessor = await readFile(marker, "utf8");
		expect({
			terminalWhilePending,
			refused: refused.isError,
			whilePending,
			stopped,
			succeeded: !successor.isError,
			afterSuccessor,
			providerCalls: mock.calls.length,
		}).toEqual({
			terminalWhilePending: false,
			refused: true,
			whilePending: "",
			stopped: "cancelled",
			succeeded: true,
			afterSuccessor: "original\nsuccessor\n",
			providerCalls: 1,
		});
		expect(pending?.details).toMatchObject({ pendingCancellations: ["Original"], results: [] });
	} finally {
		controller.abort();
		releaseWrite.resolve();
		await run;
		await original?.dispose();
		auth.close();
	}
}, 30_000);
