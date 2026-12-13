import { afterEach, expect, it, vi } from "bun:test";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { Agent, type AgentTool, type AnyAgentTool } from "@veyyon/agent-core";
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
import { JobTool } from "@veyyon/coding-agent/tools/shell/job";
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

it.each([
	{ case: "a held tool", mode: "plain" },
	{ case: "a held tool after an incremental yield", mode: "section" },
	{ case: "a held tool in a nested inline child", mode: "nested" },
	{ case: "a held tool beside a terminal yield", mode: "terminal" },
	{ case: "a held tool during disposal", mode: "disposal" },
])(
	"does not report a stopped child or admit its successor with $case",
	async ({ mode }) => {
		const section = mode === "section";
		const nested = mode === "nested";
		const terminal = mode === "terminal";
		const disposal = mode === "disposal";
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
			"agent.maxNestedSpawnDepth": 2,
			"agent.maxRuntimeMs": disposal ? 2_000 : 0,
			"agent.agents": { task: { enabled: true } },
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
		});
		const started = Promise.withResolvers<void>();
		const cancellationRequested = Promise.withResolvers<void>();
		const disposalStarted = Promise.withResolvers<void>();
		const terminalYieldReported = Promise.withResolvers<void>();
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
		const writer = createMockModel({
			responses: [
				...(section
					? [
							{
								content: [{ type: "toolCall" as const, id: "section", name: "yield", arguments: {} }],
								stopReason: "toolUse" as const,
							},
						]
					: []),
				{
					content: [
						...(terminal ? [{ type: "toolCall" as const, id: "final", name: "yield", arguments: {} }] : []),
						{ type: "toolCall", id: "write", name: "write_marker", arguments: {} },
					],
					stopReason: "toolUse",
				},
				{ content: [{ type: "toolCall", id: "late", name: "late_write", arguments: {} }], stopReason: "toolUse" },
			],
		});
		const outer = nested
			? createMockModel({
					responses: [
						{
							content: [
								{
									type: "toolCall",
									id: "inner",
									name: "task",
									arguments: { agent: "task", name: "Inner", task: assignment },
								},
							],
							stopReason: "toolUse",
						},
						{ content: ["must not be reached"] },
					],
				})
			: undefined;
		const writerId = nested ? "Inner" : "Original";
		const sessions: AgentSession[] = [];
		const taskSession = {
			cwd: dir.path(),
			settings,
			modelRegistry,
			getSessionSpawns: () => "*",
			getModelString: () => selector,
			getActiveModelString: () => selector,
		};
		vi.spyOn(discovery, "discoverAgents").mockResolvedValue({ agents: [definition], projectAgentsDir: null });
		vi.spyOn(sdk, "createAgentSession").mockImplementation(async options => {
			if (!options?.agentId) throw new Error("Expected a child agent ID");
			const id = options.agentId;
			if (id !== "Original" && id !== writerId) {
				return createSessionResult(
					createMockSession(async ({ emit }) => {
						await appendFile(marker, "successor\n");
						emit(yieldSuccessEvent({ done: true }));
					}),
				);
			}
			const sessionManager = options.sessionManager;
			if (!sessionManager) throw new Error("Expected a child session manager");
			const mock = id === writerId ? writer : outer!;
			const sessionTools: AnyAgentTool[] =
				id === writerId
					? [...tools]
					: [
							await TaskTool.create(
								makeToolSession({
									...taskSession,
									taskDepth: 1,
									maxNestedSpawnDepth: 2,
									getAgentId: () => id,
									getSessionFile: () => sessionManager.getSessionFile() ?? null,
								}),
							),
						];
			if (section || terminal) {
				sessionTools.push({
					name: "yield",
					label: "Yield",
					description: "Submit child output.",
					parameters: type({}),
					async execute() {
						if (terminal) await started.promise;
						return {
							content: [{ type: "text", text: "Result submitted." }],
							details: { status: "success", ...(section ? { type: ["section"] } : {}), data: "Child output" },
						};
					},
				});
			}
			const agent = new Agent({
				getApiKey: () => "test-key",
				initialState: { model: mock, systemPrompt: ["Test child."], tools: sessionTools },
				convertToLlm,
				streamFn: mock.stream,
			});
			const session = new AgentSession({
				agent,
				agentId: id,
				sessionManager,
				settings,
				modelRegistry,
				toolRegistry: new Map(sessionTools.map(tool => [tool.name, tool])),
			});
			if (terminal) {
				session.subscribe(event => {
					if (event.type === "tool_execution_end" && event.toolName === "yield" && !event.isError) {
						terminalYieldReported.resolve();
					}
				});
			}
			if (disposal) {
				const dispose = session.dispose.bind(session);
				vi.spyOn(session, "dispose").mockImplementation(options => {
					disposalStarted.resolve();
					return dispose(options);
				});
			}
			sessions.push(session);
			AgentRegistry.global().register({
				id,
				displayName: id,
				kind: "sub",
				parentId: options.parentAgentId,
				session,
				sessionFile: sessionManager.getSessionFile(),
			});
			return createSessionResult(session);
		});
		const task = await TaskTool.create(
			makeToolSession({
				...taskSession,
				getSessionFile: () => dir.join("parent.jsonl"),
				async onSubagentComplete(record) {
					if (record.agentId !== "Original") return;
					terminalRecorded = true;
					settled.resolve(record.status);
				},
			}),
		);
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
			if (terminal) await terminalYieldReported.promise;
			if (disposal) await disposalStarted.promise;
			controller.abort();
			await cancellationRequested.promise;
			const pending = await Promise.race([run, delay(11_500).then(() => undefined)]);
			// In the nested case, the outer receipt can arrive on the same tick as the inner
			// receipt. Give an incorrectly unblocked outer tool time to publish completion.
			if (nested) await Promise.race([settled.promise, delay(1000)]);
			const terminalWhilePending = terminalRecorded;
			const listed = disposal
				? await new JobTool(
						makeToolSession({
							agentRegistry: AgentRegistry.global(),
							asyncJobManager: { getAllJobs: () => [], getRunningJobs: () => [] } as never,
						}),
					).execute("list", { list: true })
				: undefined;
			const refused = await dispatch("TooEarly", "Original");
			const whilePending = await readFile(marker, "utf8");

			releaseWrite.resolve();
			const stopped = await settled.promise;
			const retainedAfterSettlement = disposal && AgentRegistry.global().get("Original") !== undefined;
			const successor = await dispatch("Successor", "Original");
			const afterSuccessor = await readFile(marker, "utf8");
			expect({
				terminalWhilePending,
				refused: refused.isError,
				whilePending,
				stopped,
				succeeded: !successor.isError,
				afterSuccessor,
				writerCalls: writer.calls.length,
				outerCalls: outer?.calls.length,
			}).toEqual({
				terminalWhilePending: false,
				refused: true,
				whilePending: "",
				stopped: terminal ? "completed" : "cancelled",
				succeeded: true,
				afterSuccessor: "original\nsuccessor\n",
				writerCalls: section ? 2 : 1,
				outerCalls: nested ? 1 : undefined,
			});
			if (disposal) {
				expect(retainedAfterSettlement).toBe(false);
				expect(listed?.details?.agents).toContainEqual(
					expect.objectContaining({ id: "Original", activity: "Cancellation pending" }),
				);
			}
			expect(pending?.details).toMatchObject({ pendingCancellations: ["Original"], results: [] });
			expect(pending?.content).toContainEqual({
				type: "text",
				text: "Cancellation pending for Original. Wait for settlement before starting a successor.",
			});
		} finally {
			controller.abort();
			releaseWrite.resolve();
			await run;
			await Promise.all(sessions.map(session => session.dispose()));
			auth.close();
		}
	},
	30_000,
);
