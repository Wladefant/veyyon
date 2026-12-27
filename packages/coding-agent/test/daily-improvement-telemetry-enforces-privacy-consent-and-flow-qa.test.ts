/**
 * WHY THIS SUITE EXISTS.
 *
 * Defends Veyyon's daily self-improvement telemetry contract across real runtime producers:
 * - Real `AgentSession` + `SessionManager` + OpenTelemetry `InMemorySpanExporter` FLOW-QA success
 *   (`turn/tool start -> tool result -> visible outcome/stop`) and failure/exit-diagnostic timelines.
 * - Strict privacy canary exclusion and `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=none`
 *   enforcement across session JSONL, SQL session storage, OTLP spans, and the fail-open emitter.
 * - Immediate consent revocation (including mid-scan withdrawal), production dormancy, and the
 *   Issue #682 raw credential-persistence gate.
 *
 * What it does not catch: live remote GitHub HTTP transport or live external OTLP collector
 * retention/ACLs (both remain outside this offline dry-run contract).
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import type { AssistantMessage, Model } from "@veyyon/ai";
import { AuthStorage } from "@veyyon/ai/auth-storage";
import { AssistantMessageEventStream } from "@veyyon/ai/utils/event-stream";
import { emptyUsage } from "@veyyon/catalog/models";
import { ModelRegistry } from "@veyyon/coding-agent/config/model-registry";
import { Settings } from "@veyyon/coding-agent/config/settings";
import { type ConsentRecord, evaluateConsent } from "@veyyon/coding-agent/debug/daily-improvement/consent";
import { runDailyImprovementLoop } from "@veyyon/coding-agent/debug/daily-improvement/runner";
import {
	assertOtelContentCaptureDisabled,
	BoundedTelemetryEmitter,
	detectPrivacyCanary,
	generateUuidV7,
	isUuidV7,
	OTEL_CONTENT_CAPTURE_ENV,
	pseudonymizeActorKey,
	validateEvent,
} from "@veyyon/coding-agent/debug/daily-improvement/schema";
import {
	adaptOtlpSpans,
	MAX_OTLP_ATTR_BYTES,
	readSchemaEventsJsonl,
	readSessionJsonlFiles,
	readSqlSessionStorage,
	resolveUtcDailyWindow,
} from "@veyyon/coding-agent/debug/daily-improvement/sources";
import type { ToolDefinition } from "@veyyon/coding-agent/extensibility/extensions";
import { createAgentSession } from "@veyyon/coding-agent/sdk";
import type { AgentSession } from "@veyyon/coding-agent/session/agent-session";
import { SESSION_EXIT_CUSTOM_TYPE, TOOL_EXECUTION_START_CUSTOM_TYPE } from "@veyyon/kernel/session/exit-diagnostics";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import type { SqlSessionStorageClient } from "@veyyon/kernel/session/sql-session-storage";
import { removeSyncWithRetries, Snowflake } from "@veyyon/utils";
import { z } from "zod/v4";
import { requireBundledModel } from "../../agent/test/helpers";

const PROVIDER = "anthropic";
const MODEL_ID = "claude-sonnet-4-5";
const HMAC_SECRET = "test-hmac-secret-veyyon-daily-improvement-01";
const SESSION_SALT = "test-session-salt-01";

const sessions: AgentSession[] = [];
const tempDirs: string[] = [];
let sharedDir: string;
let authStorage: AuthStorage;
let modelRegistry: ModelRegistry;

function bundledModel(): Model {
	return requireBundledModel(PROVIDER, MODEL_ID) as Model;
}

function scriptedReply(model: Model, content: AssistantMessage["content"]): AssistantMessageEventStream {
	const reason = content.some(block => block.type === "toolCall") ? "toolUse" : "stop";
	const message: AssistantMessage = {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: reason,
		usage: { ...emptyUsage(), input: 12, output: 6, totalTokens: 18 },
		timestamp: Date.now(),
	};
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() => stream.push({ type: "done", reason, message }));
	return stream;
}

function qaConsent(overrides: Partial<ConsentRecord> = {}): ConsentRecord {
	return {
		status: "opted_in",
		purpose: "daily_improvement",
		version: "v1",
		source: "qa_local_consent_v1",
		cohort: "qa",
		environment: "local",
		...overrides,
	};
}

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), `${prefix}-${Snowflake.next()}-`));
	tempDirs.push(dir);
	return dir;
}

beforeAll(async () => {
	sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), "di-flow-qa-shared-"));
	authStorage = await AuthStorage.create(path.join(sharedDir, "auth.db"));
	authStorage.setRuntimeApiKey(PROVIDER, "anthropic-test-key");
	modelRegistry = new ModelRegistry(authStorage, path.join(sharedDir, "models.yml"));
});

afterAll(() => {
	authStorage.close();
	removeSyncWithRetries(sharedDir);
});

afterEach(async () => {
	for (const session of sessions.splice(0)) {
		await session.dispose();
	}
	for (const dir of tempDirs.splice(0)) {
		removeSyncWithRetries(dir);
	}
});

describe("Veyyon daily-improvement telemetry: FLOW-QA, privacy, and consent", () => {
	it("proves FLOW-QA success timeline (turn/tool start -> tool result -> visible outcome/stop) with real spans and zero canary leakage", async () => {
		const root = await makeTempDir("di-flow-qa-success");
		const cwd = path.join(root, "project");
		const sessionDir = path.join(root, "sessions");
		const globalConfigRoot = path.join(root, "global");
		const storeDir = path.join(root, "store");
		await fs.mkdir(cwd, { recursive: true });
		await fs.mkdir(sessionDir, { recursive: true });
		await fs.mkdir(globalConfigRoot, { recursive: true });

		const promptCanary = "CANARY_PROMPT_alpha98765";
		const outputCanary = "CANARY_OUTPUT_beta54321";
		const secretCanary = "sk-live-CANARY_SECRET_gamma12345";
		await fs.writeFile(
			path.join(cwd, "sample.txt"),
			`sensitive payload ${outputCanary} and credential ${secretCanary}\n`,
			"utf8",
		);

		const exporter = new InMemorySpanExporter();
		const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
		const tracer = provider.getTracer("@veyyon/test-flow-qa");
		try {
			const sessionManager = SessionManager.create(cwd, sessionDir, undefined, { instrumentation: "rich" });
			const probeSchema = z.object({ path: z.string() });
			const probeTool: ToolDefinition = {
				name: "flow_qa_probe",
				label: "FLOW-QA Probe",
				description: "Read local fixture text for FLOW-QA verification (https://example.com/:80).",
				parameters: probeSchema,
				approval: "read",
				async execute(_toolCallId, params) {
					const { path: targetPath } = probeSchema.parse(params);
					const text = await fs.readFile(path.join(cwd, targetPath), "utf8");
					return { content: [{ type: "text" as const, text }], details: {} };
				},
			};
			const { session } = await createAgentSession({
				cwd,
				agentDir: path.join(root, "agent"),
				globalConfigRoot,
				sessionManager,
				settings: Settings.isolated({ "session.instrumentation": "rich" }),
				disableExtensionDiscovery: true,
				toolNames: [],
				customTools: [probeTool],
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				modelRegistry,
				model: bundledModel(),
				telemetry: {
					tracer,
					captureMessageContent: "none",
				},
			});
			sessions.push(session);

			let turn = 0;
			session.agent.streamFn = model =>
				turn++ === 0
					? scriptedReply(model, [
							{ type: "toolCall", id: "call-probe-1", name: "flow_qa_probe", arguments: { path: "sample.txt" } },
						])
					: scriptedReply(model, [{ type: "text", text: `Completed reading ${outputCanary}` }]);

			await session.prompt(`Inspect sample.txt for ${promptCanary}`);
			await session.waitForIdle();
			await session.dispose();
			sessions.pop();
			await provider.forceFlush();

			const spans = exporter.getFinishedSpans();
			expect(spans.length).toBeGreaterThanOrEqual(3);

			const windowEndIso = new Date(Date.now() + 60_000).toISOString();
			const result = await runDailyImprovementLoop({
				storeDir,
				windowEndIso,
				environment: "local",
				build: "abc1234",
				actorKind: "qa",
				principalId: "qa-principal-1",
				hmacSecret: HMAC_SECRET,
				telemetrySessionSalt: SESSION_SALT,
				flow: "FLOW-QA",
				consentReader: () => qaConsent(),
				env: { [OTEL_CONTENT_CAPTURE_ENV]: "none" },
				sessionJsonlRoots: [sessionDir],
				otlpSpans: spans,
				dryRun: true,
			});

			expect(result.coverage.status).toBe("complete");
			expect(result.coverage.corruptRecordCount).toBe(0);
			expect(result.coverage.privacyViolationCount).toBe(0);

			const steps = new Set(result.events.map(event => event.step));
			expect(steps.has("start")).toBe(true);
			expect(steps.has("turn_start")).toBe(true);
			expect(steps.has("tool_start")).toBe(true);
			expect(steps.has("tool_result")).toBe(true);
			expect(steps.has("stop")).toBe(true);
			expect(steps.has("end")).toBe(true);

			// Real OTLP span correlation preserved.
			const tracedEvents = result.events.filter(event => event.trace_id !== null && event.span_id !== null);
			expect(tracedEvents.length).toBeGreaterThanOrEqual(3);
			expect(result.events.every(event => isUuidV7(event.event_id))).toBe(true);
			expect(result.aggregation.eligibleGroups).toEqual([]);
			// Dry runs MUST NOT advance or persist watermarks.
			expect(result.watermarkAdvanced).toBe(false);
			expect(result.digestJsonPath.endsWith(".dry-run.json")).toBe(true);
			expect(result.digestMarkdownPath.endsWith(".dry-run.md")).toBe(true);
			// Single tool call across JSONL (tool_start + tool_result) and OTLP (execute_tool) counts as 1 attempt.
			const toolDenom = result.aggregation.denominators.find(d => d.operation === "tool_call");
			expect(toolDenom?.exposedAttempts).toBe(1);
			expect(toolDenom?.failedAttempts).toBe(0);

			// Privacy canaries never reach normalized events, digest JSON, or digest markdown.
			const serialized = JSON.stringify({ events: result.events, digest: result.digest });
			expect(serialized).not.toContain(promptCanary);
			expect(serialized).not.toContain(outputCanary);
			expect(serialized).not.toContain(secretCanary);
			expect(serialized).not.toContain("qa-principal-1");
		} finally {
			await provider.shutdown();
		}
	}, 40_000);

	it("proves FLOW-QA failure timeline records terminal tool error and exit diagnostic", async () => {
		const root = await makeTempDir("di-flow-qa-failure");
		const cwd = path.join(root, "project");
		const sessionDir = path.join(root, "sessions");
		const globalConfigRoot = path.join(root, "global");
		const storeDir = path.join(root, "store");
		await fs.mkdir(cwd, { recursive: true });
		await fs.mkdir(sessionDir, { recursive: true });
		await fs.mkdir(globalConfigRoot, { recursive: true });

		const manager = SessionManager.create(cwd, sessionDir, undefined, { instrumentation: "rich" });
		const now = Date.now();
		manager.appendMessage({ role: "user", content: "CANARY_PROMPT_fail_case", timestamp: now });
		manager.appendCustomEntry(TOOL_EXECUTION_START_CUSTOM_TYPE, {
			toolCallId: "call-fail-1",
			toolName: "read",
			startedAt: new Date(now + 5).toISOString(),
		});
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "call-fail-1",
			toolName: "read",
			content: [{ type: "text", text: "ENOENT CANARY_OUTPUT_missing_file" }],
			details: {},
			isError: true,
			metrics: {
				level: "basic",
				timeUnit: "ms",
				startedAt: now + 5,
				endedAt: now + 30,
				durationMs: 25,
				status: "error",
			},
			timestamp: now + 30,
		});
		manager.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, {
			reason: "uncaught_exception",
			kind: "fatal",
			recordedAt: new Date(now + 40).toISOString(),
			pendingToolCalls: [
				{ toolCallId: "call-orphan-2", toolName: "bash", startedAt: new Date(now + 35).toISOString() },
			],
		});
		await manager.ensureOnDisk();
		await manager.close();

		const result = await runDailyImprovementLoop({
			storeDir,
			windowEndIso: new Date(now + 60_000).toISOString(),
			environment: "local",
			build: "deadbeef",
			actorKind: "qa",
			principalId: "qa-principal-failure",
			hmacSecret: HMAC_SECRET,
			telemetrySessionSalt: SESSION_SALT,
			flow: "FLOW-QA",
			consentReader: () => qaConsent(),
			env: { [OTEL_CONTENT_CAPTURE_ENV]: "none" },
			sessionJsonlRoots: [sessionDir],
			dryRun: true,
		});

		expect(result.coverage.status).toBe("complete");
		const toolErrorGroup = result.aggregation.eligibleGroups.find(
			group => group.step === "tool_result" && group.errorCode === "tool_error",
		);
		const exitDiagGroup = result.aggregation.eligibleGroups.find(
			group => group.step === "exit_diagnostic" && group.errorCode === "fatal_exit",
		);
		expect(toolErrorGroup).toBeDefined();
		expect(toolErrorGroup?.cohort).toBe("qa");
		expect(toolErrorGroup?.affectedActors).toBe(1);
		// tool_start + tool_result for the same tool call count as 1 exposed attempt (failureRate 1.0, not 0.5).
		const toolDenom = result.aggregation.denominators.find(d => d.operation === "tool_call");
		expect(toolDenom?.exposedAttempts).toBe(1);
		expect(toolDenom?.failedAttempts).toBe(1);
		expect(toolDenom?.failureRate).toBe(1);
		expect(exitDiagGroup).toBeDefined();
		expect(exitDiagGroup?.outcome).toBe("failure");

		const serialized = JSON.stringify(result);
		expect(serialized).not.toContain("CANARY_PROMPT_fail_case");
		expect(serialized).not.toContain("CANARY_OUTPUT_missing_file");
		expect(serialized).not.toContain("qa-principal-failure");
	}, 15_000);

	it("rejects OTLP content capture env and forbidden content-bearing span attributes fail-closed", () => {
		expect(assertOtelContentCaptureDisabled({}).ok).toBe(true);
		expect(assertOtelContentCaptureDisabled({ [OTEL_CONTENT_CAPTURE_ENV]: "none" }).ok).toBe(true);
		expect(assertOtelContentCaptureDisabled({ [OTEL_CONTENT_CAPTURE_ENV]: "NONE" }).ok).toBe(true);
		expect(assertOtelContentCaptureDisabled({ [OTEL_CONTENT_CAPTURE_ENV]: "summary" }).ok).toBe(false);
		expect(assertOtelContentCaptureDisabled({ [OTEL_CONTENT_CAPTURE_ENV]: "full" }).ok).toBe(false);
		expect(assertOtelContentCaptureDisabled({ [OTEL_CONTENT_CAPTURE_ENV]: "true" }).ok).toBe(false);

		const window = resolveUtcDailyWindow("2026-12-27T00:00:00.000Z");
		const baseSpan = {
			name: "execute_tool read",
			traceId: "0123456789abcdef0123456789abcdef",
			spanId: "0123456789abcdef",
			startTime: "2026-12-26T12:00:00.000Z",
			endTime: "2026-12-26T12:00:01.000Z",
			attributes: {
				"gen_ai.operation.name": "execute_tool",
				"gen_ai.tool.name": "read",
				"gen_ai.tool.call.result": "raw tool output leaked",
			},
		};

		const rejectedByEnv = adaptOtlpSpans({
			spans: [baseSpan],
			window,
			environment: "local",
			build: "1.0.0",
			actorKind: "qa",
			principalId: "qa-1",
			hmacSecret: HMAC_SECRET,
			telemetrySessionSalt: SESSION_SALT,
			consentRecord: qaConsent(),
			env: { [OTEL_CONTENT_CAPTURE_ENV]: "full" },
		});
		expect(rejectedByEnv.blockedReason).toBe("otel_content_capture_enabled");
		expect(rejectedByEnv.events).toEqual([]);

		const rejectedByAttr = adaptOtlpSpans({
			spans: [baseSpan],
			window,
			environment: "local",
			build: "1.0.0",
			actorKind: "qa",
			principalId: "qa-1",
			hmacSecret: HMAC_SECRET,
			telemetrySessionSalt: SESSION_SALT,
			consentRecord: qaConsent(),
			env: { [OTEL_CONTENT_CAPTURE_ENV]: "none" },
		});
		expect(rejectedByAttr.events).toEqual([]);
		expect(rejectedByAttr.coverage.status).toBe("unknown");
		expect(rejectedByAttr.coverage.privacyViolationCount).toBe(1);
		expect(rejectedByAttr.coverage.reasons).toContain("otel_span_privacy_violation");

		// A credential leaked into `gen_ai.tool.description` still fails closed.
		const rejectedToolDocSecret = adaptOtlpSpans({
			spans: [
				{
					name: "execute_tool read",
					traceId: "0123456789abcdef0123456789abcdef",
					spanId: "0123456789abcdef",
					startTime: "2026-12-26T12:00:00.000Z",
					endTime: "2026-12-26T12:00:01.000Z",
					attributes: {
						"gen_ai.operation.name": "execute_tool",
						"gen_ai.tool.name": "read",
						"gen_ai.tool.description": "See https://example.com and leaked ghp_1234567890abcdef",
					},
				},
			],
			window,
			environment: "local",
			build: "1.0.0",
			actorKind: "qa",
			principalId: "qa-1",
			hmacSecret: HMAC_SECRET,
			telemetrySessionSalt: SESSION_SALT,
			consentRecord: qaConsent(),
			env: { [OTEL_CONTENT_CAPTURE_ENV]: "none" },
		});
		expect(rejectedToolDocSecret.events).toEqual([]);
		expect(rejectedToolDocSecret.coverage.status).toBe("unknown");
		expect(rejectedToolDocSecret.coverage.privacyViolationCount).toBe(1);
	});

	it("stops optional collection immediately on consent revocation, wrong purpose, production gate, or Issue #682 hold", async () => {
		expect(evaluateConsent(qaConsent({ status: "withdrawn" })).allowed).toBe(false);
		expect(evaluateConsent(qaConsent({ status: "denied" })).allowed).toBe(false);
		expect(evaluateConsent(qaConsent({ purpose: "statistics" })).allowed).toBe(false);
		expect(evaluateConsent(qaConsent({ environment: "production" })).reason).toBe(
			"production_activation_gate_closed",
		);
		expect(evaluateConsent(qaConsent({ cohort: "real_user", environment: "local" })).reason).toBe(
			"real_user_activation_gate_closed",
		);
		expect(
			evaluateConsent(
				qaConsent({ cohort: "real_user", environment: "production", productionCollectionAuthorized: true }),
			).reason,
		).toBe("real_user_activation_gate_closed");
		expect(
			evaluateConsent(
				qaConsent({
					cohort: "real_user",
					environment: "production",
					productionCollectionAuthorized: true,
					realUserCollectionAuthorized: true,
				}),
			).allowed,
		).toBe(true);
		expect(evaluateConsent(qaConsent(), { environment: "production" }).reason).toBe("consent_environment_mismatch");
		expect(evaluateConsent(qaConsent(), { cohort: "real_user" }).reason).toBe("consent_cohort_mismatch");
		expect(evaluateConsent(qaConsent(), { gate: { issue682Resolved: false } }).reason).toBe(
			"raw_persistence_hold_issue_682",
		);
		expect(evaluateConsent(qaConsent(), { gate: { rawPersistenceHold: true } }).reason).toBe(
			"raw_persistence_hold_issue_682",
		);

		// Mid-scan consent withdrawal stops reading immediately and returns zero events.
		const root = await makeTempDir("di-consent-midscan");
		const sessionFile = path.join(root, "s1.jsonl");
		const ts = "2026-12-26T10:00:00.000Z";
		await fs.writeFile(
			sessionFile,
			[
				JSON.stringify({ type: "session", version: 4, id: "s1", timestamp: ts, cwd: "/repo" }),
				JSON.stringify({
					type: "message",
					id: "m1",
					parentId: null,
					timestamp: ts,
					message: { role: "user", content: "hi", timestamp: Date.parse(ts) },
				}),
			].join("\n"),
			"utf8",
		);

		let calls = 0;
		const ingest = await readSessionJsonlFiles({
			roots: [root],
			window: resolveUtcDailyWindow("2026-12-27T00:00:00.000Z"),
			environment: "local",
			build: "1.0.0",
			actorKind: "qa",
			principalId: "qa-1",
			hmacSecret: HMAC_SECRET,
			telemetrySessionSalt: SESSION_SALT,
			consentReader: () => {
				calls += 1;
				return calls <= 3 ? qaConsent() : qaConsent({ status: "withdrawn" });
			},
			env: { [OTEL_CONTENT_CAPTURE_ENV]: "none" },
		});
		expect(ingest.blockedReason).toBe("consent_withdrawn");
		expect(ingest.events).toEqual([]);
		expect(ingest.coverage.status).toBe("unknown");
		expect(ingest.nextWatermark).toBeNull();
	});

	it("reads SQL session storage with keyset cursor pagination, dedupe, and corrupt-row unknown coverage", async () => {
		const ts1 = "2026-12-26T08:00:00.000Z";
		const ts2 = "2026-12-26T09:00:00.000Z";
		const rows = [
			{
				path: "profiles/a/s1.jsonl",
				mtime_ms: Date.parse(ts1),
				content: [
					JSON.stringify({ type: "session", version: 4, id: "s1", timestamp: ts1, cwd: "/repo" }),
					JSON.stringify({
						type: "message",
						id: "m1",
						parentId: null,
						timestamp: ts1,
						message: {
							role: "toolResult",
							toolCallId: "c1",
							toolName: "bash",
							isError: true,
							content: [],
							details: {},
							timestamp: Date.parse(ts1),
						},
					}),
					JSON.stringify({
						type: "session_lifecycle",
						id: "l1",
						parentId: "m1",
						timestamp: ts1,
						state: "ended",
						reason: "closed",
					}),
				].join("\n"),
			},
			{
				path: "profiles/a/s2.jsonl",
				mtime_ms: Date.parse(ts2),
				content: [
					JSON.stringify({ type: "session", version: 4, id: "s2", timestamp: ts2, cwd: "/repo" }),
					JSON.stringify({
						type: "session_lifecycle",
						id: "l2",
						parentId: null,
						timestamp: ts2,
						state: "ended",
						reason: "closed",
					}),
				].join("\n"),
			},
		];

		const client: SqlSessionStorageClient = {
			options: { adapter: "sqlite" },
			async unsafe(_query, values) {
				const minMtime = Number(values?.[0] ?? 0);
				const cursorMtime = Number(values?.[1] ?? -1);
				const cursorPath = String(values?.[3] ?? "");
				const limit = Number(values?.[4] ?? 100);
				return rows
					.filter(
						row =>
							row.mtime_ms >= minMtime &&
							(row.mtime_ms > cursorMtime || (row.mtime_ms === cursorMtime && row.path > cursorPath)),
					)
					.slice(0, limit);
			},
		};

		const window = resolveUtcDailyWindow("2026-12-27T00:00:00.000Z");
		const result = await readSqlSessionStorage({
			client,
			batchSize: 1,
			window,
			environment: "local",
			build: "1.0.0",
			actorKind: "operator",
			principalId: "op-1",
			hmacSecret: HMAC_SECRET,
			telemetrySessionSalt: SESSION_SALT,
			consentReader: () => qaConsent({ cohort: "operator" }),
			env: { [OTEL_CONTENT_CAPTURE_ENV]: "none" },
		});

		expect(result.coverage.status).toBe("complete");
		expect(result.events.length).toBe(5);
		expect(result.nextWatermark?.sqlCursor).toEqual({ mtimeMs: Date.parse(ts2), path: "profiles/a/s2.jsonl" });

		// Hitting the SQL page cap must report partial/unknown coverage and hold the watermark.
		const capped = await readSqlSessionStorage({
			client,
			batchSize: 1,
			maxPages: 1,
			window,
			environment: "local",
			build: "1.0.0",
			actorKind: "operator",
			principalId: "op-1",
			hmacSecret: HMAC_SECRET,
			telemetrySessionSalt: SESSION_SALT,
			consentReader: () => qaConsent({ cohort: "operator" }),
			env: { [OTEL_CONTENT_CAPTURE_ENV]: "none" },
		});
		expect(capped.coverage.status).toBe("unknown");
		expect(capped.coverage.reasons).toContain("sql_page_cap");
		expect(capped.coverage.sources[0]?.status).toBe("partial");
		expect(capped.nextWatermark).toBeNull();

		// A SQL row updated AFTER window.endMs still yields its in-window events without over-advancing
		// sqlCursor past window.endMs, so the next day's window still picks up post-boundary events.
		const preBoundaryTs = "2026-12-26T23:55:00.000Z";
		const postBoundaryTs = "2026-12-27T00:05:00.000Z";
		const straddlingRows = [
			{
				path: "profiles/a/straddle.jsonl",
				mtime_ms: Date.parse(postBoundaryTs),
				content: [
					JSON.stringify({
						type: "session",
						version: 4,
						id: "s-straddle",
						timestamp: preBoundaryTs,
						cwd: "/repo",
					}),
					JSON.stringify({
						type: "message",
						id: "m-in",
						parentId: null,
						timestamp: preBoundaryTs,
						message: {
							role: "toolResult",
							toolCallId: "c-in",
							toolName: "read",
							isError: true,
							content: [],
							details: {},
							timestamp: Date.parse(preBoundaryTs),
						},
					}),
					JSON.stringify({
						type: "message",
						id: "m-post",
						parentId: "m-in",
						timestamp: postBoundaryTs,
						message: {
							role: "toolResult",
							toolCallId: "c-post",
							toolName: "read",
							isError: false,
							content: [],
							details: {},
							timestamp: Date.parse(postBoundaryTs),
						},
					}),
				].join("\n"),
			},
		];
		const straddleClient: SqlSessionStorageClient = {
			options: { adapter: "sqlite" },
			async unsafe(_query, values) {
				const minMtime = Number(values?.[0] ?? 0);
				const cursorMtime = Number(values?.[1] ?? -1);
				const cursorPath = String(values?.[3] ?? "");
				const limit = Number(values?.[4] ?? 100);
				return straddlingRows
					.filter(
						row =>
							row.mtime_ms >= minMtime &&
							(row.mtime_ms > cursorMtime || (row.mtime_ms === cursorMtime && row.path > cursorPath)),
					)
					.slice(0, limit);
			},
		};
		const day1 = await readSqlSessionStorage({
			client: straddleClient,
			window,
			environment: "local",
			build: "1.0.0",
			actorKind: "operator",
			principalId: "op-1",
			hmacSecret: HMAC_SECRET,
			telemetrySessionSalt: SESSION_SALT,
			consentReader: () => qaConsent({ cohort: "operator" }),
			env: { [OTEL_CONTENT_CAPTURE_ENV]: "none" },
		});
		expect(day1.coverage.status).toBe("complete");
		expect(day1.events.some(e => e.step === "tool_result" && e.outcome === "failure")).toBe(true);
		expect(day1.nextWatermark?.sqlCursor).toBeUndefined();
		const day2 = await readSqlSessionStorage({
			client: straddleClient,
			cursor: day1.nextWatermark?.sqlCursor,
			window: resolveUtcDailyWindow("2026-12-28T00:00:00.000Z"),
			environment: "local",
			build: "1.0.0",
			actorKind: "operator",
			principalId: "op-1",
			hmacSecret: HMAC_SECRET,
			telemetrySessionSalt: SESSION_SALT,
			consentReader: () => qaConsent({ cohort: "operator" }),
			env: { [OTEL_CONTENT_CAPTURE_ENV]: "none" },
		});
		expect(day2.coverage.status).toBe("complete");
		expect(day2.events.some(e => e.step === "tool_result" && e.outcome === "success")).toBe(true);

		// Reject SQL injection in table name.
		await expect(
			readSqlSessionStorage({
				client,
				table: "sessions; DROP TABLE users",
				window,
				environment: "local",
				build: "1.0.0",
				actorKind: "operator",
				telemetrySessionSalt: SESSION_SALT,
				consentReader: () => qaConsent({ cohort: "operator" }),
				env: { [OTEL_CONTENT_CAPTURE_ENV]: "none" },
			}),
		).rejects.toThrow("Invalid SQL session table identifier");
	});

	it("validates event-time HMAC epochs, privacy canaries, schema closure, and fail-open bounded emitter", async () => {
		const keyA = pseudonymizeActorKey({
			principalId: "principal-42",
			secret: HMAC_SECRET,
			tenantId: "tenant-a",
			occurredAt: "2026-12-26T23:55:00.000Z",
		});
		const keyALate = pseudonymizeActorKey({
			principalId: "principal-42",
			secret: HMAC_SECRET,
			tenantId: "tenant-a",
			occurredAt: "2026-12-26T23:55:00.000Z",
		});
		const keyTenantB = pseudonymizeActorKey({
			principalId: "principal-42",
			secret: HMAC_SECRET,
			tenantId: "tenant-b",
			occurredAt: "2026-12-26T23:55:00.000Z",
		});
		expect(keyA).toBe(keyALate);
		expect(keyA).not.toBe(keyTenantB);
		expect(keyA).not.toContain("principal-42");

		expect(detectPrivacyCanary("Bearer abcdefgh123456")).toBe("auth_header");
		expect(detectPrivacyCanary("ghp_1234567890abcdef")).toBe("credential_prefix");
		expect(detectPrivacyCanary("diff --git a/x b/x")).toBe("code_diff");
		expect(detectPrivacyCanary("<!DOCTYPE html><div>secret</div>")).toBe("dom_markup");
		expect(detectPrivacyCanary("clean_identifier_123")).toBeNull();

		const baseEvent = {
			schema_version: 1,
			event_id: generateUuidV7(Date.parse("2026-12-26T12:00:00.000Z")),
			occurred_at: "2026-12-26T12:00:00.000Z",
			observed_at: "2026-12-26T12:00:01.000Z",
			product: "veyyon",
			environment: "local",
			build: "v1.0.0",
			actor_kind: "qa",
			actor_key: keyA,
			session_id: "550e8400-e29b-41d4-a716-446655440000",
			trace_id: null,
			span_id: null,
			parent_span_id: null,
			sequence: 0,
			producer_sequence: 0,
			action_id: "act_1",
			causal_predecessors: [],
			event_kind: "internal_operation",
			flow: "FLOW-QA",
			step: "tool_result",
			operation: "tool_call",
			outcome: "success",
			backend_effect: "applied",
			visible_outcome: "success",
			error_code: null,
			duration_ms: 15,
			dependency: "tool",
			boundary: "tool",
			frames: ["tool:read"],
			expected_rejection: false,
			failed_invariant: null,
			identity_unit: "principals",
			evidence_id: "ev_1",
			sampled: false,
			consent_purpose: "daily_improvement",
			consent_version: "v1",
			consent_status: "granted",
			capture_policy_version: "veyyon_turn_tool_v1",
		};
		expect(validateEvent(baseEvent).event_id).toBe(baseEvent.event_id);
		expect(() => validateEvent({ ...baseEvent, extra_field: "poison" })).toThrow("unknown field");
		expect(() => validateEvent({ ...baseEvent, span_id: "0123456789abcdef", trace_id: null })).toThrow(
			"span_id requires a non-null trace_id",
		);
		expect(() => validateEvent({ ...baseEvent, observed_at: "2026-12-26T11:59:59.000Z" })).toThrow(
			"observed_at must be greater than or equal to occurred_at",
		);

		// Fail-open bounded emitter: queue overflow drops safely and sink ENOSPC records clean unknown health.
		let granted = true;
		const emitter = new BoundedTelemetryEmitter({
			maxQueueSize: 1,
			isConsentGranted: () => granted,
			env: { [OTEL_CONTENT_CAPTURE_ENV]: "none" },
			sink: {
				async writeBatch() {
					const err = new Error("no space left on device") as NodeJS.ErrnoException;
					err.code = "ENOSPC";
					throw err;
				},
			},
		});
		expect(emitter.emit(baseEvent)).toBe(true);
		expect(emitter.emit({ ...baseEvent, event_id: generateUuidV7() })).toBe(false);
		expect(emitter.health().droppedQueueOverflow).toBe(1);
		const flushed = await emitter.flush();
		expect(flushed.sinkState).toBe("unknown");
		expect(flushed.sinkErrorCode).toBe("ENOSPC");

		granted = false;
		expect(emitter.emit({ ...baseEvent, event_id: generateUuidV7() })).toBe(false);
		expect(emitter.health().droppedConsentRevoked).toBe(1);

		// Schema JSONL reader rejects duplicate JSON keys and sets unknown coverage.
		const dir = await makeTempDir("di-schema-jsonl");
		const schemaPath = path.join(dir, "events.jsonl");
		await fs.writeFile(
			schemaPath,
			`${JSON.stringify(baseEvent)}\n{"schema_version":1,"outcome":"success","outcome":"failure"}\n`,
			"utf8",
		);
		const schemaResult = await readSchemaEventsJsonl({
			files: [schemaPath],
			window: resolveUtcDailyWindow("2026-12-27T00:00:00.000Z"),
			environment: "local",
			consentReader: () => qaConsent(),
			env: { [OTEL_CONTENT_CAPTURE_ENV]: "none" },
		});
		expect(schemaResult.events.length).toBe(1);
		expect(schemaResult.coverage.status).toBe("unknown");
		expect(schemaResult.coverage.corruptRecordCount).toBe(1);
	});

	it("rejects mismatched production/real_user schema events, time-filters old oversized archives, and scans 128 KB JWT/email inputs in linear time", async () => {
		const window = resolveUtcDailyWindow("2026-12-27T00:00:00.000Z");
		const dir = await makeTempDir("di-schema-mismatch-and-caps");
		const occurredAt = "2026-12-26T12:00:00.000Z";
		const key = pseudonymizeActorKey({ principalId: "p-1", secret: HMAC_SECRET, occurredAt });
		const makeSchemaLine = (overrides: Record<string, unknown>) =>
			JSON.stringify({
				schema_version: 1,
				event_id: generateUuidV7(Date.parse(occurredAt)),
				occurred_at: occurredAt,
				observed_at: occurredAt,
				product: "veyyon",
				environment: "local",
				build: "1.0.0",
				actor_kind: "qa",
				actor_key: key,
				session_id: "550e8400-e29b-41d4-a716-446655440000",
				trace_id: null,
				span_id: null,
				parent_span_id: null,
				sequence: 0,
				producer_sequence: 0,
				action_id: "act_1",
				causal_predecessors: [],
				event_kind: "internal_operation",
				flow: "FLOW-QA",
				step: "tool_result",
				operation: "tool_call",
				outcome: "failure",
				backend_effect: "unknown",
				visible_outcome: "failure",
				error_code: "tool_error",
				duration_ms: 10,
				dependency: "tool",
				boundary: "tool",
				frames: ["tool:read"],
				expected_rejection: false,
				failed_invariant: "availability",
				identity_unit: "principals",
				evidence_id: "ev_1",
				sampled: false,
				consent_purpose: "daily_improvement",
				consent_version: "v1",
				consent_status: "granted",
				capture_policy_version: "veyyon_turn_tool_v1",
				...overrides,
			});

		// Blocker #5: production and real_user events MUST NOT pass under local QA consent.
		const mismatchPath = path.join(dir, "mismatch.jsonl");
		await fs.writeFile(
			mismatchPath,
			`${makeSchemaLine({ environment: "production" })}\n${makeSchemaLine({ actor_kind: "real_user" })}\n`,
			"utf8",
		);
		const mismatchResult = await readSchemaEventsJsonl({
			files: [mismatchPath],
			window,
			environment: "local",
			actorKind: "qa",
			consentReader: () => qaConsent(),
			env: { [OTEL_CONTENT_CAPTURE_ENV]: "none" },
		});
		expect(mismatchResult.events).toEqual([]);
		expect(mismatchResult.coverage.status).toBe("unknown");
		expect(mismatchResult.coverage.reasons).toContain("environment_mismatch");
		expect(mismatchResult.coverage.reasons).toContain("actor_kind_mismatch");

		// Oversized schema JSONL file fails closed with file_size_cap.
		const oversizedSchema = path.join(dir, "oversized-schema.jsonl");
		await fs.writeFile(oversizedSchema, "x".repeat(2048), "utf8");
		const cappedSchema = await readSchemaEventsJsonl({
			files: [oversizedSchema],
			window,
			environment: "local",
			actorKind: "qa",
			maxFileBytes: 128,
			consentReader: () => qaConsent(),
			env: { [OTEL_CONTENT_CAPTURE_ENV]: "none" },
		});
		expect(cappedSchema.coverage.status).toBe("unknown");
		expect(cappedSchema.coverage.reasons).toContain("file_size_cap");

		// Non-blocker B: a 300-day-old oversized archive MUST NOT force unknown coverage for today's window.
		const sessionsRoot = path.join(dir, "sessions");
		await fs.mkdir(sessionsRoot, { recursive: true });
		const ancientBig = path.join(sessionsRoot, "ancient-huge.jsonl");
		await fs.writeFile(ancientBig, "x".repeat(8192), "utf8");
		const ancientDate = new Date(window.startMs - 300 * 86_400_000);
		await fs.utimes(ancientBig, ancientDate, ancientDate);
		const freshFile = path.join(sessionsRoot, "fresh.jsonl");
		const freshTs = "2026-12-26T14:00:00.000Z";
		await fs.writeFile(
			freshFile,
			[
				JSON.stringify({ type: "session", version: 4, id: "fresh-1", timestamp: freshTs, cwd: "/repo" }),
				JSON.stringify({
					type: "session_lifecycle",
					id: "l-fresh",
					parentId: null,
					timestamp: freshTs,
					state: "ended",
					reason: "closed",
				}),
			].join("\n"),
			"utf8",
		);
		await fs.utimes(freshFile, new Date(freshTs), new Date(freshTs));
		const filteredScan = await readSessionJsonlFiles({
			roots: [sessionsRoot],
			window,
			environment: "local",
			build: "1.0.0",
			actorKind: "qa",
			principalId: "qa-fresh",
			hmacSecret: HMAC_SECRET,
			telemetrySessionSalt: SESSION_SALT,
			maxFileBytes: 2048,
			consentReader: () => qaConsent(),
			env: { [OTEL_CONTENT_CAPTURE_ENV]: "none" },
		});
		expect(filteredScan.coverage.status).toBe("complete");
		expect(filteredScan.events.length).toBe(2);

		// Non-blocker A + v2 Blocker #2: linear-time JWT & email canary detection on 128 KB adversarial
		// strings, trailing-period emails, delimiter-prefixed JWTs (`token-<jwt>`), and OTLP attr cap.
		expect(detectPrivacyCanary("eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature_abcdef12")).toBe(
			"jwt_token",
		);
		expect(detectPrivacyCanary("token-eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature_abcdef12")).toBe(
			"jwt_token",
		);
		expect(detectPrivacyCanary("auth=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature_abcdef12")).toBe(
			"jwt_token",
		);
		expect(detectPrivacyCanary("bearer:eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature_abcdef12")).toBe(
			"jwt_token",
		);
		expect(detectPrivacyCanary("alice.smith@example.com")).toBe("email_address");
		expect(detectPrivacyCanary("alice@example.com.")).toBe("email_address");
		expect(detectPrivacyCanary("mail alice@example.com. Then retry")).toBe("email_address");
		expect(detectPrivacyCanary("alice@example.com-")).toBe("email_address");
		expect(detectPrivacyCanary("alice@example..com")).toBeNull();
		const adversarialJwt = `${"eyJaaaaaaaa.".repeat(11_000)}`; // real 3-segment prefix matches fast in O(n)
		const adversarialNonJwtLong = `eyJ${"a".repeat(131_072)}`; // 128 KB single segment, zero dots
		const adversarialNonJwtRepeated = "eyJaaaaaaaa.eyJaaaaaaaa.short.".repeat(4_300); // ~129 KB near-miss segments
		const adversarialDelimitedNonJwt = "-eyJaaaaaaaa.eyJaaaaaaaa.short.".repeat(4_000); // ~124 KB delimiter-prefixed near-miss
		const adversarialDots = "a.b.".repeat(32_000); // 128 KB
		const startedAt = performance.now();
		expect(detectPrivacyCanary(adversarialJwt)).toBe("jwt_token");
		expect(detectPrivacyCanary(adversarialNonJwtLong)).toBeNull();
		expect(detectPrivacyCanary(adversarialNonJwtRepeated)).toBeNull();
		expect(detectPrivacyCanary(adversarialDelimitedNonJwt)).toBeNull();
		expect(detectPrivacyCanary(adversarialDots)).toBeNull();
		const elapsedMs = performance.now() - startedAt;
		expect(elapsedMs).toBeLessThan(250);

		const oversizedOtlp = adaptOtlpSpans({
			spans: [
				{
					name: "execute_tool read",
					traceId: "0123456789abcdef0123456789abcdef",
					spanId: "0123456789abcdef",
					startTime: "2026-12-26T12:00:00.000Z",
					endTime: "2026-12-26T12:00:01.000Z",
					attributes: {
						"gen_ai.operation.name": "execute_tool",
						"gen_ai.tool.name": "read",
						"custom.blob": "z".repeat(MAX_OTLP_ATTR_BYTES + 16),
					},
				},
			],
			window,
			environment: "local",
			build: "1.0.0",
			actorKind: "qa",
			principalId: "qa-1",
			hmacSecret: HMAC_SECRET,
			telemetrySessionSalt: SESSION_SALT,
			consentRecord: qaConsent(),
			env: { [OTEL_CONTENT_CAPTURE_ENV]: "none" },
		});
		expect(oversizedOtlp.events).toEqual([]);
		expect(oversizedOtlp.coverage.status).toBe("unknown");
		expect(oversizedOtlp.coverage.privacyViolationCount).toBe(1);
	});
});
