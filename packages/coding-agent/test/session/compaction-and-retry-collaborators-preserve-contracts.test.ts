/**
 * Session compaction and retry runtime collaborators preserve their stage, guard, commit,
 * classification, ledger, and routing contracts after extraction from `compaction-runtime.ts`
 * and `retry-runtime.ts`.
 */
import { describe, expect, it } from "bun:test";
import { Agent } from "@veyyon/agent-core";
import { CompactionCancelledError, type CompactionPreparation } from "@veyyon/agent-core/compaction";
import type { AssistantMessage, Model, ToolResultMessage } from "@veyyon/ai";
import * as AIError from "@veyyon/ai/error";
import { buildModel } from "@veyyon/catalog/build";
import { emptyUsage } from "@veyyon/catalog/models";
import type { ModelRegistry } from "@veyyon/coding-agent/config/model-registry";
import { Settings } from "@veyyon/coding-agent/config/settings";
import { rollbackCompactionTailElisions } from "@veyyon/coding-agent/session/runtime/compaction-commit";
import { AutoCompactionGuard } from "@veyyon/coding-agent/session/runtime/compaction-guard";
import {
	awaitCompactionPreparation,
	awaitPostCommitStage,
	compactionStageOutcome,
	createPostCommitDeadline,
} from "@veyyon/coding-agent/session/runtime/compaction-stages";
import { isKnownEndpointDnsFailure, RetryClassifier } from "@veyyon/coding-agent/session/runtime/retry-classification";
import { RetryFallback } from "@veyyon/coding-agent/session/runtime/retry-fallback";
import { RetryRecoveryLedger } from "@veyyon/coding-agent/session/runtime/retry-recovery-ledger";
import { type RetryAttempt, RetryRouting } from "@veyyon/coding-agent/session/runtime/retry-routing";
import { SessionManager } from "@veyyon/kernel/session/session-manager";

function makeModel(overrides?: Partial<Model<"openai-responses">>): Model<"openai-responses"> {
	return buildModel({
		id: "test-model",
		name: "Test Model",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://api.example.invalid/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 100_000,
		maxTokens: 4_096,
		...overrides,
	});
}

function makeAssistant(overrides?: Partial<AssistantMessage>): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "openai-responses",
		provider: "openai",
		model: "test-model",
		usage: emptyUsage(),
		stopReason: "error",
		timestamp: 1_000,
		...overrides,
	};
}

describe("compaction-stages collaborator", () => {
	it("classifies timeout, cancelled, and generic errors", () => {
		const timeoutError = new DOMException("Compaction timed out during summary", "TimeoutError");
		expect(compactionStageOutcome(timeoutError)).toBe("timeout");
		expect(compactionStageOutcome(new CompactionCancelledError())).toBe("cancelled");
		expect(compactionStageOutcome(new Error("boom"))).toBe("error");

		const timedOutController = new AbortController();
		timedOutController.abort(timeoutError);
		expect(compactionStageOutcome(new Error("aborted"), timedOutController.signal)).toBe("timeout");
	});

	it("aborts preparation immediately when deadline has already elapsed", async () => {
		const controller = new AbortController();
		let ran = false;
		await expect(
			awaitCompactionPreparation(controller, performance.now() - 1, "summary", async () => {
				ran = true;
				return "ok";
			}),
		).rejects.toThrow(/timed out during summary/i);
		expect(ran).toBe(false);
		expect(controller.signal.aborted).toBe(true);
	});

	it("distinguishes operator abort from post-commit deadline expiry and honors alwaysDispatch", async () => {
		const operator = new AbortController();
		const expired = createPostCommitDeadline(operator.signal, performance.now() - 1, "post-recovery");
		try {
			expect(expired.signal.aborted).toBe(true);
			expect(expired.timedOut()).toBe(true);
		} finally {
			expired.disarm();
		}

		operator.abort(new Error("operator abort"));
		let dispatched = false;
		await awaitPostCommitStage(
			"session-1",
			operator.signal,
			performance.now() + 60_000,
			"session_compact hook",
			async () => {
				dispatched = true;
			},
			{ alwaysDispatch: true },
		);
		expect(dispatched).toBe(true);
	});
});

describe("compaction-guard collaborator", () => {
	it("emits threshold clamp notice once per context window and re-emits on a smaller window", () => {
		const notices: Array<{ level: string; message: string; source?: string }> = [];
		const settings = Settings.isolated();
		const sessionManager = SessionManager.inMemory();
		const model = makeModel({ contextWindow: 64_000 });
		const guard = new AutoCompactionGuard(
			{
				sessionManager,
				settings,
				model,
				sessionId: "s-guard",
				emitNotice: (level, message, source) => notices.push({ level, message, source }),
				getContextUsage: () => undefined,
			},
			{
				nonMessageTokens: () => 0,
				estimateStoredContextTokens: () => 0,
			},
		);

		guard.noticeThresholdClamp(64_000, { enabled: true, threshold: "150000", keepRecentTokens: 10_000 });
		guard.noticeThresholdClamp(64_000, { enabled: true, threshold: "150000", keepRecentTokens: 10_000 });
		expect(notices).toHaveLength(1);
		expect(notices[0]?.level).toBe("info");
		expect(notices[0]?.source).toBe("compaction");

		guard.noticeThresholdClamp(32_000, { enabled: true, threshold: "150000", keepRecentTokens: 10_000 });
		expect(notices).toHaveLength(2);
	});

	it("pauses routine passes after high residual context and permits one overflow recovery attempt", () => {
		const notices: Array<{ level: string; message: string; source?: string }> = [];
		const settings = Settings.isolated();
		const sessionManager = SessionManager.inMemory();
		const model = makeModel({ contextWindow: 100_000 });
		let currentTokens = 90_000;
		const guard = new AutoCompactionGuard(
			{
				sessionManager,
				settings,
				model,
				sessionId: "s-guard-2",
				emitNotice: (level, message, source) => notices.push({ level, message, source }),
				getContextUsage: () => ({ tokens: currentTokens, contextWindow: 100_000, percent: 90 }),
			},
			{
				nonMessageTokens: () => 10_000,
				estimateStoredContextTokens: () => currentTokens - 10_000,
			},
		);

		guard.evaluateAfterPass(undefined);
		expect(guard.isSuppressed()).toBe(true);
		expect(notices.some(n => n.message.startsWith("Automatic compaction is paused"))).toBe(true);

		expect(guard.checkAdmission("threshold").suppressed).toBe(true);
		const firstOverflow = guard.checkAdmission("overflow");
		expect(firstOverflow.suppressed).toBe(false);
		expect(firstOverflow.activeGuard?.overflowRecoveryAttempted).toBe(true);
		expect(guard.checkAdmission("overflow").suppressed).toBe(true);

		currentTokens = 120_000;
		expect(guard.isSuppressed()).toBe(false);

		guard.evaluateAfterPass(undefined);
		expect(guard.isSuppressed()).toBe(true);
		guard.reset("manual_compact");
		expect(guard.isSuppressed()).toBe(false);
	});
});

describe("compaction-commit collaborator", () => {
	it("restores original tool-result messages on tail elision rollback", () => {
		const sessionManager = SessionManager.inMemory();
		const original: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "read",
			content: [{ type: "text", text: "full original payload" }],
			details: undefined,
			isError: false,
			timestamp: 100,
		};
		const entryId = sessionManager.appendMessage(original);
		const entry = sessionManager.getEntry(entryId);
		expect(entry?.type).toBe("message");
		const marker: ToolResultMessage = {
			...original,
			content: [{ type: "text", text: "[elided marker]" }],
		};
		if (entry?.type === "message") {
			entry.message = marker;
		}
		const preparation = {
			tailElisions: [
				{
					entryId,
					toolName: "read",
					tokens: 5_000,
					originalMessage: original,
					message: marker,
				},
			],
		} as unknown as CompactionPreparation;

		rollbackCompactionTailElisions({ sessionManager }, preparation);
		const restored = sessionManager.getEntry(entryId);
		expect(restored?.type === "message" && restored.message).toEqual(original);
	});
});

describe("retry-classification collaborator", () => {
	it("detects known-endpoint DNS failures only for matching model endpoints", () => {
		const model = makeModel({ baseUrl: "https://api.example.invalid/v1" });
		const matching = makeAssistant({ errorMessage: "fetch failed: ENOTFOUND api.example.invalid" });
		const unrelated = makeAssistant({ errorMessage: "fetch failed: ENOTFOUND other.invalid" });

		expect(isKnownEndpointDnsFailure(matching, model)).toBe(true);
		expect(isKnownEndpointDnsFailure(unrelated, model)).toBe(false);
	});

	it("evaluates reasonless aborts and retractable socket-reset drafts", () => {
		const agent = new Agent({ initialState: { systemPrompt: [], model: makeModel(), messages: [] } });
		const model = makeModel();
		let deliberate = false;
		const classifier = new RetryClassifier({ agent, model }, { abortIsDeliberate: () => deliberate });

		const abortedEmpty = makeAssistant({
			stopReason: "aborted",
			content: [],
			errorMessage: "Request was aborted.",
		});
		expect(classifier.isRetryableReasonlessAbort(abortedEmpty)).toBe(true);
		deliberate = true;
		expect(classifier.isRetryableReasonlessAbort(abortedEmpty)).toBe(false);
		deliberate = false;

		const socketResetDraft = makeAssistant({
			stopReason: "error",
			errorMessage: "The socket connection was closed unexpectedly",
			content: [{ type: "text", text: "partial draft" }],
		});
		expect(classifier.canRestartSocketResetDraft(socketResetDraft)).toBe(true);

		const agentApiDraft = makeAssistant({
			api: "codex-agent" as AssistantMessage["api"],
			stopReason: "error",
			errorMessage: "ECONNRESET",
			content: [{ type: "text", text: "partial draft" }],
		});
		expect(classifier.canRestartSocketResetDraft(agentApiDraft)).toBe(false);
	});
});

describe("retry-recovery-ledger collaborator", () => {
	it("records a failed turn and stamps retryRecovery metadata once superseded", async () => {
		const sessionManager = SessionManager.inMemory();
		const failed = makeAssistant({
			stopReason: "error",
			errorMessage: "503 service unavailable",
			timestamp: 2_000,
		});
		const ledger = new RetryRecoveryLedger(
			{ sessionManager },
			{
				promptGeneration: () => 1,
				abortIsDeliberate: () => false,
				tryRetractRetryDraft: () => true,
				persistLifecycleErrorMessage: async msg => {
					sessionManager.appendMessage(msg);
				},
			},
		);

		const recorded = await ledger.recordPending(
			failed,
			AIError.create(AIError.Flag.Transient),
			1,
			{ switchedCredential: false, switchedModel: false, delayMs: 500 },
			undefined,
		);
		expect(recorded).toBe(true);

		const landed = makeAssistant({
			stopReason: "stop",
			content: [{ type: "text", text: "recovered answer" }],
			timestamp: 3_000,
			responseId: "resp-42",
		});
		const recovered = await ledger.markRecovered(landed);
		expect(recovered).toHaveLength(1);
		expect(recovered[0]?.retryRecovery.status).toBe("recovered");
		expect(recovered[0]?.retryRecovery.supersededBy?.responseId).toBe("resp-42");

		ledger.clear();
		expect(await ledger.markRecovered(landed)).toEqual([]);
	});
});

describe("retry-routing collaborator", () => {
	it("applies retry-after hints and resets per-incident routing state cleanly", async () => {
		const model = makeModel();
		const agent = new Agent({ initialState: { systemPrompt: [], model, messages: [] } });
		const settings = Settings.isolated();
		const sessionManager = SessionManager.inMemory();
		const modelRegistry = {
			authStorage: { hasRunOAuthPin: () => false },
			find: () => undefined,
			getAvailable: () => [model],
			normalizeSuppressedSelector: (value: string) => value,
			isSelectorSuppressed: () => false,
			suppressSelector: () => {},
			getApiKey: async () => undefined,
		} as unknown as ModelRegistry;
		const fallbackSession = {
			agent,
			sessionManager,
			settings,
			modelRegistry,
			model,
			thinkingLevel: undefined,
			sessionId: "s-routing",
			configuredThinkingLevel: () => undefined,
			setThinkingLevel: () => {},
		};
		const fallback = new RetryFallback(fallbackSession, {
			emitSessionEvent: async () => {},
			setModelWithProviderSessionReset: () => {},
			classify: message => AIError.classifyMessage(message),
		});
		const routing = new RetryRouting(fallbackSession, { maybeAutoRedeemCodexReset: async () => false }, fallback);

		const attempt: RetryAttempt = {
			message: makeAssistant({ errorMessage: "503 service unavailable" }),
			id: AIError.create(AIError.Flag.Transient),
			errorMessage: "503 service unavailable",
			parsedRetryAfterMs: 4_500,
			budgetExhausted: false,
			classifierRefusal: false,
			modelNotInPlan: false,
			options: undefined,
			delayMs: 1_000,
			switchedCredential: false,
			switchedModel: false,
			usageLimitWaitMs: undefined,
		};
		await routing.switchModel(attempt, 30_000);
		expect(attempt.switchedModel).toBe(false);
		expect(attempt.delayMs).toBe(4_500);

		routing.noteTurnLanded();
		routing.clearPrimaryOutage();
		routing.resetForPrompt();
	});
});
