/**
 * Focused repo-local harness for Wladefant/veyyon#1431:
 *   "Measure task result delivery and reload with running children"
 *
 * WHY THIS SUITE EXISTS:
 * The Windows qualification workflow (#1438) builds a matched Windows x64 binary + baseline MSVC
 * addon without releasing, while the Linux OVH workflow (`ovh-ci.yml`) runs repo-local focused
 * Bun test paths (optionally with `native=true`). This file gives both environments one
 * deterministic, offline, isolated entry point covering:
 *   1. Portable counter parsing and OS-scope boundaries (Linux cgroup v2, POSIX `st_blocks`,
 *      explicit `null` + `missingCounters` on unsupported hosts, `crossOsComparable: false`).
 *   2. End-to-end task result delivery through the real SDK, `TaskTool`, child executor, `read`,
 *      `yield`, `runPrintMode`, and journal flush with sibling history files.
 *   3. Same-session `AgentSession.reload()` while child jobs are running, verifying child
 *      continuity, reload stripping and queued fallback for pre-reload dangling calls, exact
 *      `toolCallId` attachment for a live pending call, ordering and error preservation, and
 *      contrast with leaving a conversation via `newSession()`.
 *
 * All workloads emit a single-line `VEYYON_MEASURE_1431 <json>` record for offline comparison.
 * There are no wall-clock timing assertions here so shared CI runners stay deterministic.
 */
import { describe, expect, it } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Agent } from "@veyyon/agent-core";
import type { Api, AssistantMessage, Context, Model, ToolCall, ToolResultMessage } from "@veyyon/ai";
import { AuthStorage } from "@veyyon/ai/auth-storage";
import { AssistantMessageEventStream } from "@veyyon/ai/utils/event-stream";
import { emptyUsage } from "@veyyon/catalog/models";
import { AsyncJobManager } from "@veyyon/coding-agent/async/job-manager";
import { ModelRegistry } from "@veyyon/coding-agent/config/model-registry";
import { Settings } from "@veyyon/coding-agent/config/settings";
import { runPrintMode } from "@veyyon/coding-agent/modes/print-mode";
import { createAgentSession } from "@veyyon/coding-agent/sdk";
import { AgentSession } from "@veyyon/coding-agent/session/agent-session";
import { AgentStorage } from "@veyyon/kernel/session/agent-storage";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import { getAgentDir, setAgentDir, TempDir } from "@veyyon/utils";
import { useIsolatedAgentDir } from "../helpers/isolated-agent-dir";
import {
	beginWorkloadMeasurement,
	measureAllocatedBytes,
	osEvidenceScopeFor,
	readCgroupCounters,
} from "../helpers/workload-counters";

useIsolatedAgentDir();

const PROFILE_ENV_KEYS = [
	"HOME",
	"USERPROFILE",
	"APPDATA",
	"LOCALAPPDATA",
	"XDG_CONFIG_HOME",
	"XDG_CACHE_HOME",
	"TEMP",
	"TMP",
] as const;

interface PersistedMessageRow {
	type?: string;
	message?: {
		role?: string;
		toolName?: string;
		toolCallId?: string;
		isError?: boolean;
		content?: unknown;
		details?: {
			results?: Array<{
				id?: string;
				exitCode?: number;
			}>;
		};
	};
}

function readIntEnv(name: string, fallback: number, min: number, max: number): number {
	const raw = process.env[name];
	if (!raw) return fallback;
	const parsed = Number(raw);
	if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
		throw new Error(`Expected ${name} to be an integer in [${min}, ${max}], got ${JSON.stringify(raw)}`);
	}
	return parsed;
}

function readGapsEnv(name: string): number[] | null {
	const raw = process.env[name];
	if (!raw) return null;
	const parsed: unknown = JSON.parse(raw);
	if (
		!Array.isArray(parsed) ||
		parsed.length === 0 ||
		!parsed.every((value): value is number => Number.isSafeInteger(value) && value >= 0 && value < 30_000)
	) {
		throw new Error(`Expected ${name} to be a non-empty JSON array of integer millisecond delays`);
	}
	return parsed;
}

function buildExpectedPayload(seed: number): { args: { result: { data: string } }; expected: string; digest: string } {
	const prefix = `RESULT_${seed}_`;
	const base = { result: { data: prefix } };
	const padLen = Math.max(0, 400 - JSON.stringify(base).length);
	const expected = `${prefix}${"z".repeat(padLen)}`;
	return {
		args: { result: { data: expected } },
		expected,
		digest: crypto.createHash("sha256").update(expected).digest("hex"),
	};
}

function parsePersistedMessages(sessionFile: string): Array<NonNullable<PersistedMessageRow["message"]>> {
	const text = fs.readFileSync(sessionFile, "utf8").trim();
	if (text.length === 0) return [];
	return text
		.split(/\r?\n/)
		.map(line => (JSON.parse(line) as PersistedMessageRow).message)
		.filter((message): message is NonNullable<PersistedMessageRow["message"]> => message !== undefined);
}

function withIsolatedProfileEnv<T>(profileRoot: string, run: () => Promise<T>): Promise<T> {
	const saved = new Map<string, string | undefined>();
	for (const key of PROFILE_ENV_KEYS) {
		saved.set(key, process.env[key]);
		process.env[key] = profileRoot;
	}
	return run().finally(() => {
		for (const key of PROFILE_ENV_KEYS) {
			const previous = saved.get(key);
			if (previous === undefined) delete process.env[key];
			else process.env[key] = previous;
		}
	});
}

function makeOfflineAssistantMessage(
	api: Api,
	provider: string,
	modelId: string,
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"],
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api,
		provider,
		model: modelId,
		usage: emptyUsage(),
		stopReason,
		timestamp: Date.now(),
	};
}

describe("workload counters and OS-scope boundaries", () => {
	it("parses Linux cgroup v2 CPU and memory counters and walks up to ancestor files", async () => {
		const root = TempDir.createSync("@veyyon-1431-cgroup-");
		try {
			const cgroupRoot = path.join(root.path(), "cgroup");
			const parentDir = path.join(cgroupRoot, "slice");
			const leafDir = path.join(parentDir, "job-1");
			fs.mkdirSync(leafDir, { recursive: true });
			fs.writeFileSync(path.join(parentDir, "cpu.stat"), "usage_usec 42500\nuser_usec 30000\n");
			fs.writeFileSync(path.join(leafDir, "memory.current"), "1048576\n");
			fs.writeFileSync(path.join(leafDir, "memory.peak"), "2097152\n");
			const procSelf = path.join(root.path(), "proc-self-cgroup");
			fs.writeFileSync(procSelf, "0::/slice/job-1\n");

			const counters = readCgroupCounters({
				platform: "linux",
				cgroupRoot,
				procSelfCgroupPath: procSelf,
			});
			expect(counters.cpuUsec).toBe(42_500);
			expect(counters.memoryCurrentBytes).toBe(1_048_576);
			expect(counters.memoryPeakBytes).toBe(2_097_152);
			expect(counters.cgroupDir).toBe(path.resolve(leafDir));
		} finally {
			await root.remove();
		}
	});

	it("rejects traversal paths in /proc/self/cgroup and returns nulls off Linux", async () => {
		const root = TempDir.createSync("@veyyon-1431-cgroup-escape-");
		try {
			const procSelf = path.join(root.path(), "proc-self-cgroup");
			fs.writeFileSync(procSelf, "0::/../../etc\n");

			expect(
				readCgroupCounters({
					platform: "linux",
					cgroupRoot: path.join(root.path(), "cgroup"),
					procSelfCgroupPath: procSelf,
				}),
			).toEqual({
				cpuUsec: null,
				memoryCurrentBytes: null,
				memoryPeakBytes: null,
				cgroupDir: null,
			});

			const windowsHandle = beginWorkloadMeasurement({
				workload: "task-delivery",
				platform: "win32",
				rootDir: root.path(),
			});
			const windowsRecord = windowsHandle.finish({ digest: "abc", correct: true });
			expect(windowsRecord.osEvidenceScope).toBe("windows-only");
			expect(windowsRecord.crossOsComparable).toBe(false);
			expect(windowsRecord.treeCpuMs).toBeNull();
			expect(windowsRecord.treeMemoryCurrentBytes).toBeNull();
			expect(windowsRecord.treeMemoryPeakBytes).toBeNull();
			expect(windowsRecord.allocatedDeltaBytes).toBeNull();
			expect(windowsRecord.writeVolumeBytes).toBeNull();
			expect(windowsRecord.twoWayTrafficBytes).toBeNull();
			expect(windowsRecord.missingCounters).toEqual([
				"treeCpuMs",
				"treeMemoryCurrentBytes",
				"treeMemoryPeakBytes",
				"allocatedDeltaBytes",
				"writeVolumeBytes",
				"twoWayTrafficBytes",
			]);
		} finally {
			await root.remove();
		}
	});

	it("reports OS evidence scope strictly and handles st_blocks deduplication", async () => {
		expect(osEvidenceScopeFor("linux")).toBe("linux-only");
		expect(osEvidenceScopeFor("win32")).toBe("windows-only");
		expect(osEvidenceScopeFor("darwin")).toBe("darwin-only");

		const root = TempDir.createSync("@veyyon-1431-alloc-");
		try {
			const dataFile = path.join(root.path(), "data.bin");
			const historyFile = path.join(root.path(), "history-0.jsonl");
			fs.writeFileSync(dataFile, "x".repeat(4096));
			fs.writeFileSync(historyFile, "h".repeat(4096));

			if (process.platform === "win32") {
				expect(measureAllocatedBytes(root.path(), { platform: "win32" })).toBeNull();
				return;
			}

			const linkFile = path.join(root.path(), "data-link.bin");
			fs.linkSync(dataFile, linkFile);
			const withHardlink = measureAllocatedBytes(root.path(), {
				excludeFileName: name => name.startsWith("history-"),
			});
			expect(withHardlink).not.toBeNull();
			const singleStat = fs.statSync(dataFile);
			expect(withHardlink).toBe(singleStat.blocks * 512);
		} finally {
			await root.remove();
		}
	});
});

describe("task result delivery end-to-end (offline)", () => {
	it("delivers child reads and yield through print mode with exact identity and counters", async () => {
		const seed = readIntEnv("VEYYON_QA_SEED", 1431, 1, 1_000_000_000);
		const reads = readIntEnv("VEYYON_QA_READS", 2, 1, 75);
		const siblings = readIntEnv("VEYYON_QA_SIBLINGS", 8, 0, 4096);
		const gaps = readGapsEnv("VEYYON_QA_GAPS_MS");
		const { args: yieldArgs, expected, digest } = buildExpectedPayload(seed);

		const profileDir = TempDir.createSync("@veyyon-1431-delivery-");
		const root = profileDir.path();
		const workDir = path.join(root, "work");
		const agentDir = path.join(root, "agent");
		const sessionsDir = path.join(root, "sessions");
		fs.mkdirSync(workDir, { recursive: true });
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(sessionsDir, { recursive: true });

		const previousCwd = process.cwd();
		const previousAgentDir = getAgentDir();
		const authStorage = await AuthStorage.create(path.join(root, "qa.db"));
		let sessionToDispose: { dispose(): Promise<void> } | undefined;

		try {
			await withIsolatedProfileEnv(root, async () => {
				setAgentDir(agentDir);
				process.chdir(workDir);

				const fileNames = Array.from(
					{ length: reads + 3 },
					(_, index) => `fixture-${seed}-${String(index).padStart(2, "0")}.txt`,
				);
				for (let index = 1; index <= reads; index++) {
					fs.writeFileSync(path.join(workDir, fileNames[index]!), `offline-fixture-${seed}-${index}\n`);
				}

				const provider = "offline-qa-1431";
				const modelId = "qa-deterministic";
				const api = "offline-qa-1431-v1" as Api;
				authStorage.setRuntimeApiKey(provider, "offline-fixture-not-a-secret");

				let calls = 0;
				let previousTurnAt = 0;
				let failures = 0;
				const guardErrors: string[] = [];

				const streamSimple = (_model: Model<Api>, context: Context): AssistantMessageEventStream => {
					const stream = new AssistantMessageEventStream();
					if (!context.tools?.length) {
						const message = makeOfflineAssistantMessage(
							api,
							provider,
							modelId,
							[{ type: "text", text: "Offline fixture" }],
							"stop",
						);
						queueMicrotask(() => stream.push({ type: "done", reason: "stop", message }));
						return stream;
					}

					const turnIndex = calls++;
					const runTurn = async (): Promise<void> => {
						if (failures > 0) {
							stream.push({
								type: "error",
								reason: "aborted",
								error: {
									...makeOfflineAssistantMessage(api, provider, modelId, [], "aborted"),
									errorMessage: "aborted after prior guard failure",
								},
							});
							return;
						}
						const priorTool = context.messages.filter(message => message.role === "toolResult").at(-1);
						const isYieldTurn = turnIndex === reads + 1;
						const isFinalTurn = turnIndex === reads + 2;
						if (turnIndex > reads + 2) {
							throw new Error(`unexpected extra turn ${turnIndex} (priorTool=${priorTool?.toolName ?? "none"})`);
						}
						if (turnIndex === 1 && priorTool) {
							throw new Error(
								`task failed before child turn (tool=${priorTool.toolName}, isError=${String(priorTool.isError)}, content=${JSON.stringify(priorTool.content).slice(0, 400)})`,
							);
						}
						if (turnIndex === 1 && !context.tools?.some(tool => tool.name === "yield")) {
							throw new Error("child session is missing yield tool");
						}
						if (turnIndex >= 2 && !isFinalTurn) {
							if (priorTool?.toolName !== "read" || priorTool.isError) {
								throw new Error(
									`expected successful read before turn ${turnIndex}, got tool=${priorTool?.toolName ?? "none"} isError=${String(priorTool?.isError)} content=${JSON.stringify(priorTool?.content).slice(0, 400)}`,
								);
							}
							if (!JSON.stringify(priorTool.content).includes(`offline-fixture-${seed}-${turnIndex - 1}`)) {
								throw new Error(`read result before turn ${turnIndex} missing fixture token ${turnIndex - 1}`);
							}
						}
						if (isFinalTurn) {
							if (priorTool?.toolName !== "task" || priorTool.isError) {
								throw new Error(
									`expected successful task before final turn, got tool=${priorTool?.toolName ?? "none"} isError=${String(priorTool?.isError)} content=${JSON.stringify(priorTool?.content).slice(0, 400)}`,
								);
							}
							if (!JSON.stringify(priorTool.content).includes(expected)) {
								throw new Error("final task toolResult missing expected payload");
							}
						}

						if (gaps && turnIndex >= 2 && !isFinalTurn) {
							const gapMs = gaps[((turnIndex - 2) * 7 + 2) % gaps.length] ?? 0;
							const deadline = previousTurnAt + gapMs;
							await delay(Math.max(0, Math.ceil(deadline - performance.now())));
						}
						previousTurnAt = performance.now();

						const taskArgs = {
							i: "Delegating fixture read",
							context: "Offline read-only fixture check",
							tasks: [
								{
									name: "OfflineJob",
									agent: "deep",
									task: "Read the fixture files in sequence and yield the result.",
								},
							],
						};
						const readArgs = {
							i: `Reading fixture ${turnIndex}`,
							path: fileNames[turnIndex]!,
						};
						const toolCall: ToolCall = {
							type: "toolCall",
							id: `qa_1431_${turnIndex}`,
							name: turnIndex === 0 ? "task" : isYieldTurn ? "yield" : "read",
							arguments: turnIndex === 0 ? taskArgs : isYieldTurn ? yieldArgs : readArgs,
						};

						const stopReason: "stop" | "toolUse" = isFinalTurn ? "stop" : "toolUse";
						const partial = makeOfflineAssistantMessage(api, provider, modelId, [], stopReason);
						stream.push({ type: "start", partial });
						if (isFinalTurn) {
							partial.content.push({ type: "text", text: expected });
							stream.push({ type: "text_start", contentIndex: 0, partial });
							stream.push({ type: "text_delta", contentIndex: 0, delta: expected, partial });
							stream.push({ type: "text_end", contentIndex: 0, content: expected, partial });
						} else {
							partial.content.push({ ...toolCall, arguments: {} });
							stream.push({ type: "toolcall_start", contentIndex: 0, partial });
							const serialized = JSON.stringify(toolCall.arguments);
							for (let offset = 0; offset < serialized.length; offset += 16) {
								stream.push({
									type: "toolcall_delta",
									contentIndex: 0,
									delta: serialized.slice(offset, offset + 16),
									partial,
								});
							}
							partial.content[0] = toolCall;
							stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial });
						}
						stream.push({ type: "done", reason: stopReason, message: partial });
					};

					queueMicrotask(() => {
						runTurn().catch(error => {
							failures++;
							const message = error instanceof Error ? error.message : String(error);
							guardErrors.push(`turn ${turnIndex}: ${message}`);
							console.error(`VEYYON_QA_1431_GUARD turn=${turnIndex}: ${message}`);
							stream.push({
								type: "error",
								reason: "aborted",
								error: {
									...makeOfflineAssistantMessage(api, provider, modelId, [], "aborted"),
									errorMessage: message,
								},
							});
						});
					});
					return stream;
				};

				const modelRegistry = new ModelRegistry(authStorage, path.join(root, "models.yml"));
				const providerConfig = {
					api,
					baseUrl: "http://127.0.0.1:1",
					apiKey: "literal:offline-only",
					streamSimple,
					models: [
						{
							id: modelId,
							name: modelId,
							reasoning: false,
							input: ["text"] as Array<"text" | "image">,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 128_000,
							maxTokens: 4096,
						},
					],
				};
				modelRegistry.registerProvider(provider, providerConfig);
				const model = modelRegistry
					.getAll()
					.find(candidate => candidate.provider === provider && candidate.id === modelId);
				expect(model).toBeDefined();
				if (!model) return;

				const manager = SessionManager.create(workDir, sessionsDir);
				const settings = Settings.isolated({
					"async.enabled": false,
					"agent.batch": true,
					"compaction.enabled": false,
					// Inside Windows AppContainer, `fs.realpathSync` on AC\Temp can fail with EACCES/EPERM,
					// causing `cwd-boundary` to treat files inside the isolated fixture cwd as escaping.
					"tools.approvalMode": "yolo",
				});
				const { session } = await createAgentSession({
					cwd: workDir,
					model,
					modelRegistry,
					authStorage,
					settings,
					sessionManager: manager,
					toolNames: ["task"],
					enableLsp: false,
				});
				sessionToDispose = session;
				modelRegistry.registerProvider(provider, providerConfig);
				expect(
					modelRegistry
						.getAvailable()
						.some(candidate => candidate.provider === provider && candidate.id === modelId),
				).toBe(true);

				const sessionFile = manager.getSessionFile();
				expect(sessionFile).toBeDefined();
				if (!sessionFile) return;

				const childrenDir = sessionFile.replace(/\.jsonl$/, "");
				fs.mkdirSync(childrenDir, { recursive: true });
				for (let index = 0; index < siblings; index++) {
					const header = { ...manager.getHeader(), id: `qa-history-${index}`, parentSession: sessionFile };
					const row = {
						type: "message",
						id: `entry-${index}`,
						parentId: null,
						timestamp: "2026-01-01T00:00:00Z",
						message: { role: "user", content: "Offline fixture", timestamp: 1767225600000 },
					};
					fs.writeFileSync(
						path.join(childrenDir, `history-${index}.jsonl`),
						`${JSON.stringify(header)}\n${JSON.stringify(row)}\n`,
						{ flag: "wx" },
					);
				}

				const measurement = beginWorkloadMeasurement({
					workload: "task-delivery",
					rootDir: root,
					excludeFileName: name => name.startsWith("history-"),
				});

				await runPrintMode(session, { mode: "text", initialMessage: "Run the offline fixture." });
				await manager.flush();

				const record = measurement.finish({ digest, correct: failures === 0 });

				expect(guardErrors).toEqual([]);
				expect(failures).toBe(0);
				expect(record.correct).toBe(true);
				expect(calls).toBe(reads + 3);
				expect(record.crossOsComparable).toBe(false);
				expect(record.osEvidenceScope).toBe(osEvidenceScopeFor(process.platform));

				const entries = parsePersistedMessages(sessionFile);
				const taskResults = entries.filter(message => message.role === "toolResult" && message.toolName === "task");
				expect(taskResults).toHaveLength(1);
				expect(taskResults[0]!.isError).toBe(false);
				expect(JSON.stringify(taskResults[0]!.content)).toContain(expected);

				const savedChildren = fs
					.readdirSync(childrenDir)
					.filter(name => !name.startsWith("history-") && name.endsWith(".jsonl"));
				expect(savedChildren).toHaveLength(1);
				const childResults = taskResults[0]!.details?.results ?? [];
				expect(childResults).toHaveLength(1);
				expect(savedChildren[0]).toBe(`${childResults[0]!.id}.jsonl`);
				expect(childResults[0]!.exitCode).toBe(0);

				const childEntries = parsePersistedMessages(path.join(childrenDir, savedChildren[0]!));
				const childCalls = childEntries
					.filter(message => message.role === "assistant" && Array.isArray(message.content))
					.flatMap(message =>
						(message.content as Array<{ type?: string; id?: string; name?: string; arguments?: unknown }>).filter(
							block => block.type === "toolCall",
						),
					);
				expect(childCalls.map(call => call.name)).toEqual([...Array(reads).fill("read"), "yield"]);
				expect(childCalls.at(-1)?.arguments).toEqual(yieldArgs);
				expect(new Set(childCalls.map(call => call.id)).size).toBe(reads + 1);

				const completedReads = childEntries.filter(
					message => message.role === "toolResult" && message.toolName === "read",
				);
				expect(completedReads).toHaveLength(reads);
				for (let index = 0; index < reads; index++) {
					expect(completedReads[index]!.toolCallId).toBe(childCalls[index]!.id);
					expect(completedReads[index]!.isError).toBe(false);
				}

				const finalMessages = entries.filter(
					message =>
						message.role === "assistant" &&
						Array.isArray(message.content) &&
						(message.content as Array<{ type?: string; text?: string }>).some(
							block => block.type === "text" && block.text === expected,
						),
				);
				expect(finalMessages).toHaveLength(1);
				console.error(`VEYYON_MEASURE_1431 ${JSON.stringify(record)}`);
			});
		} finally {
			process.chdir(previousCwd);
			await sessionToDispose?.dispose();
			authStorage.close();
			AgentStorage.resetInstance();
			setAgentDir(previousAgentDir);
			await profileDir.remove();
		}
	}, 60_000);
});

describe("reload with running children (offline)", () => {
	it("preserves running child continuity, toolCallId attachment, ordering, and error behavior across reload", async () => {
		const root = TempDir.createSync("@veyyon-1431-reload-");
		const authStorage = await AuthStorage.create(path.join(root.path(), "auth.db"));
		const provider = "offline-reload-1431";
		const modelId = "reload-fixture";
		const api = "offline-reload-1431-v1" as Api;
		const delivered: Array<{ jobId: string; mode: "attached" | "queued"; isError: boolean; text: string }> = [];
		let session: AgentSession | undefined;
		const manager = new AsyncJobManager({
			onJobComplete: async (jobId, text, job) => {
				if (!session) return;
				const mode = session.deliverAsyncJobResult(jobId, text, job);
				delivered.push({ jobId, mode, isError: job?.status === "failed", text });
			},
			retentionMs: 60_000,
		});

		try {
			authStorage.setRuntimeApiKey(provider, "offline-fixture-not-a-secret");
			const modelRegistry = new ModelRegistry(authStorage);
			modelRegistry.registerProvider(provider, {
				api,
				baseUrl: "http://127.0.0.1:1",
				apiKey: "literal:offline-only",
				streamSimple: () => {
					const stream = new AssistantMessageEventStream();
					const message = makeOfflineAssistantMessage(
						api,
						provider,
						modelId,
						[{ type: "text", text: "ok" }],
						"stop",
					);
					queueMicrotask(() => stream.push({ type: "done", reason: "stop", message }));
					return stream;
				},
				models: [
					{
						id: modelId,
						name: modelId,
						reasoning: false,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 128_000,
						maxTokens: 4096,
					},
				],
			});
			const model = modelRegistry
				.getAll()
				.find(candidate => candidate.provider === provider && candidate.id === modelId);
			expect(model).toBeDefined();
			if (!model) return;
			const sessionManager = SessionManager.create(root.path(), path.join(root.path(), "sessions"));
			const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } });
			session = new AgentSession({
				agent,
				sessionManager,
				settings: Settings.isolated({ "async.enabled": true }),
				modelRegistry,
				agentId: "Main",
				ownedAsyncJobManager: manager,
			});

			sessionManager.appendMessage({ role: "user", content: "Start child tasks", timestamp: 1 });
			sessionManager.appendMessage(
				makeOfflineAssistantMessage(
					api,
					provider,
					modelId,
					[
						{
							type: "toolCall",
							id: "call-stripped-on-reload",
							name: "task",
							arguments: {
								context: "Pre-reload dangling call",
								tasks: [{ name: "ChildA", task: "Complete after reload" }],
							},
						},
					],
					"toolUse",
				),
			);
			await sessionManager.flush();
			const sessionFile = session.sessionFile;
			expect(sessionFile).toBeDefined();
			if (!sessionFile) return;

			const strippedGate = Promise.withResolvers<string>();
			const orderOkGate = Promise.withResolvers<string>();
			const orderErrGate = Promise.withResolvers<string>();
			const cancelledSignals: string[] = [];

			const strippedJobId = manager.register(
				"task",
				"ChildA",
				async ({ signal }) => {
					signal.addEventListener("abort", () => cancelledSignals.push("stripped"), { once: true });
					return strippedGate.promise;
				},
				{ id: "job-stripped-1", ownerId: "Main", agentId: "ChildA", toolCallId: "call-stripped-on-reload" },
			);
			const okJobId = manager.register(
				"task",
				"ChildB",
				async ({ signal }) => {
					signal.addEventListener("abort", () => cancelledSignals.push("ok"), { once: true });
					return orderOkGate.promise;
				},
				{ id: "job-order-ok", ownerId: "Main", agentId: "ChildB" },
			);
			const errJobId = manager.register(
				"task",
				"ChildC",
				async ({ signal }) => {
					signal.addEventListener("abort", () => cancelledSignals.push("err"), { once: true });
					return orderErrGate.promise;
				},
				{ id: "job-order-err", ownerId: "Main", agentId: "ChildC" },
			);

			const measurement = beginWorkloadMeasurement({
				workload: "reload-with-running-children",
				rootDir: root.path(),
			});

			await session.reload();

			// Same-session reload must leave owned running child jobs alive while
			// `buildDisplaySessionContext()` strips unpaired dangling toolCalls from live context.
			expect(cancelledSignals).toEqual([]);
			const runningAfterReload = manager.getRunningJobs({ ownerId: "Main" }).map(job => job.id);
			expect(runningAfterReload).toEqual([strippedJobId, okJobId, errJobId]);
			expect(
				agent.state.messages.some(
					message =>
						message.role === "assistant" &&
						message.content.some(block => block.type === "toolCall" && block.id === "call-stripped-on-reload"),
				),
			).toBe(false);

			strippedGate.resolve("CHILD_A_FALLBACK_PAYLOAD");
			await manager.getJob(strippedJobId)?.promise;
			await manager.drainDeliveries();

			orderOkGate.resolve("CHILD_B_OK_PAYLOAD");
			await manager.getJob(okJobId)?.promise;
			await manager.drainDeliveries();
			orderErrGate.reject(new Error("CHILD_C_BOOM"));
			await manager.getJob(errJobId)?.promise;
			await manager.drainDeliveries();

			// A pending toolCall that remains in the live context after reload attaches directly
			// to its toolCallId and persists exactly one toolResult.
			const livePendingCall = makeOfflineAssistantMessage(
				api,
				provider,
				modelId,
				[
					{
						type: "toolCall",
						id: "call-attach-live",
						name: "task",
						arguments: {
							context: "Attach to live pending call",
							tasks: [{ name: "ChildLive", task: "Complete and attach" }],
						},
					},
				],
				"toolUse",
			);
			sessionManager.appendMessage(livePendingCall);
			agent.appendMessage(livePendingCall);

			const liveAttachGate = Promise.withResolvers<string>();
			const liveAttachJobId = manager.register("task", "ChildLive", async () => liveAttachGate.promise, {
				id: "job-attach-live",
				ownerId: "Main",
				agentId: "ChildLive",
				toolCallId: "call-attach-live",
			});
			liveAttachGate.resolve("CHILD_LIVE_ATTACHED_PAYLOAD");
			await manager.getJob(liveAttachJobId)?.promise;
			await manager.drainDeliveries();

			// Wait for late tool result persistence to settle before reopening.
			await sessionManager.flush();

			const digest = crypto
				.createHash("sha256")
				.update(delivered.map(entry => `${entry.jobId}:${entry.mode}:${entry.isError}:${entry.text}`).join("\n"))
				.digest("hex");
			const record = measurement.finish({ digest, correct: true });

			expect(delivered.map(entry => ({ jobId: entry.jobId, mode: entry.mode, isError: entry.isError }))).toEqual([
				{ jobId: "job-stripped-1", mode: "queued", isError: false },
				{ jobId: "job-order-ok", mode: "queued", isError: false },
				{ jobId: "job-order-err", mode: "queued", isError: true },
				{ jobId: "job-attach-live", mode: "attached", isError: false },
			]);
			expect(delivered[0]!.text).toBe("CHILD_A_FALLBACK_PAYLOAD");
			expect(delivered[1]!.text).toBe("CHILD_B_OK_PAYLOAD");
			expect(delivered[2]!.text).toContain("CHILD_C_BOOM");
			expect(delivered[3]!.text).toBe("CHILD_LIVE_ATTACHED_PAYLOAD");

			// Re-verify persisted late toolResult identity and absence of orphaned/duplicate results.
			const reopened = await SessionManager.open(sessionFile, path.join(root.path(), "sessions"), undefined, {
				suppressBreadcrumb: true,
			});
			try {
				const strippedResults = reopened
					.getEntries()
					.flatMap(entry =>
						entry.type === "message" &&
						entry.message.role === "toolResult" &&
						entry.message.toolCallId === "call-stripped-on-reload"
							? [entry.message as ToolResultMessage]
							: [],
					);
				expect(strippedResults).toHaveLength(0);

				const persistedResults = reopened
					.getEntries()
					.flatMap(entry =>
						entry.type === "message" &&
						entry.message.role === "toolResult" &&
						entry.message.toolCallId === "call-attach-live"
							? [entry.message as ToolResultMessage]
							: [],
					);
				expect(persistedResults).toHaveLength(1);
				expect(persistedResults[0]!.isError).toBe(false);
				expect(JSON.stringify(persistedResults[0]!.content)).toContain("CHILD_LIVE_ATTACHED_PAYLOAD");
			} finally {
				await reopened.close();
			}

			// Contrast boundary: starting a new conversation cancels owned running jobs.
			const leavingCancelled = Promise.withResolvers<void>();
			const leavingJobId = manager.register(
				"task",
				"ChildLeave",
				async ({ signal }) => {
					signal.addEventListener("abort", () => leavingCancelled.resolve(), { once: true });
					await leavingCancelled.promise;
					return "cancelled";
				},
				{ id: "job-leave-1", ownerId: "Main", agentId: "ChildLeave" },
			);
			expect(await session.newSession()).toBe(true);
			await leavingCancelled.promise;
			await manager.getJob(leavingJobId)?.promise;
			expect(manager.getJob(leavingJobId)?.status).toBe("cancelled");

			console.error(`VEYYON_MEASURE_1431 ${JSON.stringify(record)}`);
		} finally {
			await session?.dispose();
			manager.dispose();
			authStorage.close();
			await root.remove();
		}
	}, 30_000);
});
