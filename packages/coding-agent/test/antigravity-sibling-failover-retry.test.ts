/**
 * WHY: issue #544 left one acceptance gap unproven on main: the retry test mocked
 * `markUsageLimitReached` instead of running `RetryRuntime` against a real SQLite-backed
 * `AuthStorage`. This test exercises the real collaboration end to end with Antigravity
 * OAuth credentials and family-scoped usage reports, proving that a quota refusal marks
 * only the exhausted account/family blocked and immediately retries on a usable sibling
 * before surfacing per-account quota diagnostics once every sibling is exhausted.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent } from "@veyyon/agent-core";
import type { AssistantMessage, Model } from "@veyyon/ai";
import { AuthStorage } from "@veyyon/ai/auth-storage";
import { SqliteAuthCredentialStore } from "@veyyon/ai/auth-storage-sqlite";
import type { OAuthCredentials } from "@veyyon/ai/registry/oauth/types";
import type { UsageLimit, UsageProvider, UsageReport } from "@veyyon/ai/usage";
import { antigravityRankingStrategy } from "@veyyon/ai/usage/google-antigravity";
import { emptyUsage } from "@veyyon/catalog/models";
import { ModelRegistry } from "@veyyon/coding-agent/config/model-registry";
import { Settings } from "@veyyon/coding-agent/config/settings";
import type {
	AgentSessionEvent,
	ScheduledAgentContinueOptions,
} from "@veyyon/coding-agent/session/agent-session-types";
import { RetryRuntime, type RetrySession } from "@veyyon/coding-agent/session/runtime/retry-runtime";
import { OperatorNotices } from "@veyyon/kernel/session/operator-notices";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import { TempDir } from "@veyyon/utils";
import { requireBundledModel } from "../../agent/test/helpers";

const HOUR_MS = 60 * 60 * 1000;
const PROVIDER = "google-antigravity";
const PROVIDER_KEY = `${PROVIDER}:oauth`;
const GEMINI_MODEL_ID = "gemini-3.8-flash";
const CLAUDE_MODEL_ID = "claude-sonnet-4-5";
const GEMINI_SCOPE = "counter:google";
const CLAUDE_SCOPE = "counter:claude-gpt";

type AutoRetryStartEvent = Extract<AgentSessionEvent, { type: "auto_retry_start" }>;
type AutoRetryEndEvent = Extract<AgentSessionEvent, { type: "auto_retry_end" }>;

interface ParsedAntigravityKey {
	token?: string;
	accountId?: string;
	email?: string;
	projectId?: string;
}

interface StoredAccount {
	id: number;
	accountId: string;
	email: string;
}

interface AntigravityWindowSpec {
	counter: "google" | "claude-gpt";
	usedFraction: number;
	resetInMs: number;
	windowId?: string;
}

function createCredential(accountId: string, projectId: string, email: string): OAuthCredentials {
	return {
		access: `access-${accountId}`,
		refresh: `refresh-${accountId}`,
		expires: Date.now() + HOUR_MS,
		accountId,
		projectId,
		email,
	};
}

function createAntigravityLimit(spec: AntigravityWindowSpec, projectId: string, nowMs: number): UsageLimit {
	const used = Math.min(Math.max(spec.usedFraction, 0), 1);
	const windowId = spec.windowId ?? "5h";
	return {
		id: `${PROVIDER}:${spec.counter}:default:${windowId}`,
		label: `Usage (${spec.counter})`,
		scope: { provider: PROVIDER, projectId, windowId },
		window: { id: windowId, label: windowId, resetsAt: nowMs + spec.resetInMs },
		amount: {
			unit: "percent",
			used: used * 100,
			limit: 100,
			remaining: (1 - used) * 100,
			usedFraction: used,
			remainingFraction: 1 - used,
		},
		status: used >= 1 ? "exhausted" : used >= 0.9 ? "warning" : "ok",
	};
}

function createAntigravityReport(
	accountId: string,
	projectId: string,
	windows: AntigravityWindowSpec[],
	nowMs: number,
): UsageReport {
	const limits = windows
		.map(window => createAntigravityLimit(window, projectId, nowMs))
		.sort((a, b) => (a.amount.remainingFraction ?? 1) - (b.amount.remainingFraction ?? 1));
	return {
		provider: PROVIDER,
		fetchedAt: nowMs,
		limits,
		metadata: { accountId, projectId },
	};
}

function parseAntigravityKey(apiKey: string | undefined): ParsedAntigravityKey {
	if (!apiKey) throw new Error("Expected resolved Antigravity OAuth API key");
	return JSON.parse(apiKey) as ParsedAntigravityKey;
}

function createQuotaMessage(model: Model, retryAfterMs: number, credentialId?: number): AssistantMessage {
	const payload = JSON.stringify({
		error: {
			code: 429,
			status: "RESOURCE_EXHAUSTED",
			message: `Individual quota reached. retry-after-ms=${retryAfterMs}`,
			details: [
				{
					"@type": "type.googleapis.com/google.rpc.ErrorInfo",
					reason: "QUOTA_EXHAUSTED",
				},
			],
		},
	});
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "error",
		errorStatus: 429,
		errorMessage: `Cloud Code Assist API error (429): ${payload}`,
		usage: {
			...emptyUsage(),
			...(credentialId === undefined ? {} : { credentialId: String(credentialId) }),
		},
		timestamp: Date.now(),
	};
}

function createRecoveredMessage(model: Model): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "ok from sibling" }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "stop",
		usage: emptyUsage(),
		timestamp: Date.now(),
	};
}

describe("RetryRuntime Antigravity sibling failover with real AuthStorage", () => {
	let tempDir: TempDir;
	let store: SqliteAuthCredentialStore;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const usageByAccount = new Map<string, UsageReport>();
	const usageProvider: UsageProvider = {
		id: PROVIDER,
		async fetchUsage(params) {
			const accountId = params.credential.accountId;
			if (!accountId) return null;
			return usageByAccount.get(accountId) ?? null;
		},
	};

	const model = requireBundledModel(PROVIDER, GEMINI_MODEL_ID);

	beforeEach(async () => {
		usageByAccount.clear();
		tempDir = TempDir.createSync("@veyyon-antigravity-retry-");
		store = await SqliteAuthCredentialStore.open(path.join(tempDir.path(), "agent.db"));
		authStorage = new AuthStorage(store, {
			loadBalancing: true,
			usageProviderResolver: provider => (provider === PROVIDER ? usageProvider : undefined),
			rankingStrategyResolver: provider => (provider === PROVIDER ? antigravityRankingStrategy : undefined),
		});
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.json"));
	});

	afterEach(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	function createHarness(sessionId: string) {
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": true,
			"retry.maxRetries": 2,
			"retry.baseDelayMs": 5,
			"retry.maxDelayMs": 1_000,
			"retry.modelFallback": false,
		});
		const agent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
		});
		const sessionManager = SessionManager.inMemory();
		const operatorNotices = new OperatorNotices();
		const events: AgentSessionEvent[] = [];
		const continuations: Array<ScheduledAgentContinueOptions | undefined> = [];
		const session: RetrySession = {
			agent,
			sessionManager,
			settings,
			modelRegistry,
			model,
			thinkingLevel: undefined,
			sessionId,
			operatorNotices,
			configuredThinkingLevel: () => undefined,
			setThinkingLevel: () => {},
		};
		const runtime = new RetryRuntime(session, {
			emitSessionEvent: async event => {
				events.push(event);
			},
			promptGeneration: () => 0,
			scheduleAgentContinue: options => {
				continuations.push(options);
			},
			abortIsDeliberate: () => false,
			tryRetractRetryDraft: () => true,
			setModelWithProviderSessionReset: () => {},
			resetCurrentResponsesProviderSession: () => {},
			maybeAutoRedeemCodexReset: async () => false,
			removeAssistantMessageFromActiveContext: () => {},
			persistLifecycleErrorMessage: async () => {},
			resetSessionStopContinuationState: () => {},
		});
		const retryStarts = (): AutoRetryStartEvent[] =>
			events.filter((event): event is AutoRetryStartEvent => event.type === "auto_retry_start");
		const retryEnds = (): AutoRetryEndEvent[] =>
			events.filter((event): event is AutoRetryEndEvent => event.type === "auto_retry_end");
		return { runtime, retryStarts, retryEnds, continuations };
	}

	async function seedTwoAccounts(): Promise<StoredAccount[]> {
		await authStorage.set(PROVIDER, [
			{ type: "oauth", ...createCredential("acct-a", "proj-a", "a@example.com") },
			{ type: "oauth", ...createCredential("acct-b", "proj-b", "b@example.com") },
		]);
		return authStorage.listStoredCredentials(PROVIDER).map(row => ({
			id: row.id,
			accountId: row.credential.type === "oauth" ? (row.credential.accountId ?? "") : "",
			email: row.credential.type === "oauth" ? (row.credential.email ?? "") : "",
		}));
	}

	function resolvePair(accounts: StoredAccount[], apiKey: string | undefined): [StoredAccount, StoredAccount] {
		const parsed = parseAntigravityKey(apiKey);
		const first = accounts.find(account => account.accountId === parsed.accountId);
		const second = accounts.find(account => account.accountId !== parsed.accountId);
		if (!first || !second) {
			throw new Error(`Expected resolved account in seeded pair, got ${String(parsed.accountId)}`);
		}
		return [first, second];
	}

	it("immediately retries on a usable sibling after blocking the exhausted account in real AuthStorage", async () => {
		const accounts = await seedTwoAccounts();
		const sessionId = "antigravity-immediate-failover";
		const [first, second] = resolvePair(
			accounts,
			await authStorage.getApiKey(PROVIDER, sessionId, { modelId: GEMINI_MODEL_ID }),
		);
		const { runtime, retryStarts, retryEnds, continuations } = createHarness(sessionId);

		try {
			const handled = await runtime.recoverFailedTurn(createQuotaMessage(model, HOUR_MS, first.id));
			expect(handled).toBe(true);
			expect(store.getCredentialBlock(first.id, PROVIDER_KEY, GEMINI_SCOPE)).toBeGreaterThan(Date.now());
			expect(store.getCredentialBlock(second.id, PROVIDER_KEY, GEMINI_SCOPE)).toBeUndefined();

			const nextKey = parseAntigravityKey(
				await authStorage.getApiKey(PROVIDER, sessionId, { modelId: GEMINI_MODEL_ID }),
			);
			expect(nextKey.accountId).toBe(second.accountId);
			expect(nextKey.email).toBe(second.email);

			const starts = retryStarts();
			expect(starts).toHaveLength(1);
			expect(starts[0]?.delayMs).toBe(0);
			expect(starts[0]?.errorMessage).toContain(first.email);
			expect(starts[0]?.errorMessage).toContain("resets ");
			expect(starts[0]?.errorMessage).toContain("1 other account available; balancer will try it next.");
			expect(continuations).toHaveLength(1);
			expect(retryEnds()).toHaveLength(0);

			const recovered = createRecoveredMessage(model);
			const retryGate = runtime.gate;
			expect(retryGate).toBeDefined();
			await runtime.closeRecovered(recovered);
			expect(retryEnds()).toMatchObject([{ type: "auto_retry_end", success: true, attempt: 1, mode: "retry" }]);
			expect(runtime.attempt).toBe(0);
			// AgentSession calls closeRecovered() at message_end; StopSettlement releases the gate when the turn settles.
			runtime.resolve(recovered.stopReason);
			await retryGate;
			expect(runtime.isRetrying).toBe(false);
		} finally {
			runtime.abort();
		}
	});

	it("surfaces per-account quota diagnostics only once all Antigravity siblings are exhausted", async () => {
		const accounts = await seedTwoAccounts();
		const sessionId = "antigravity-all-siblings-exhausted";
		const [first, second] = resolvePair(
			accounts,
			await authStorage.getApiKey(PROVIDER, sessionId, { modelId: GEMINI_MODEL_ID }),
		);
		const { runtime, retryStarts, retryEnds, continuations } = createHarness(sessionId);

		try {
			// First refusal hits a healthy pool: RetryRuntime blocks `first` and retries immediately.
			expect(await runtime.recoverFailedTurn(createQuotaMessage(model, HOUR_MS, first.id))).toBe(true);
			expect(retryEnds()).toHaveLength(0);
			expect(continuations).toHaveLength(1);

			const secondAttemptKey = parseAntigravityKey(
				await authStorage.getApiKey(PROVIDER, sessionId, { modelId: GEMINI_MODEL_ID }),
			);
			expect(secondAttemptKey.accountId).toBe(second.accountId);

			// Second refusal exhausts the last remaining sibling beyond retry.maxDelayMs.
			expect(await runtime.recoverFailedTurn(createQuotaMessage(model, 2 * HOUR_MS, second.id))).toBe(false);
			expect(store.getCredentialBlock(first.id, PROVIDER_KEY, GEMINI_SCOPE)).toBeGreaterThan(Date.now());
			expect(store.getCredentialBlock(second.id, PROVIDER_KEY, GEMINI_SCOPE)).toBeGreaterThan(Date.now());
			expect(retryStarts()).toHaveLength(1);
			expect(continuations).toHaveLength(1);
			expect(runtime.isRetrying).toBe(false);

			const ends = retryEnds();
			expect(ends).toHaveLength(1);
			expect(ends[0]?.success).toBe(false);
			expect(ends[0]?.finalError).toContain(second.email);
			expect(ends[0]?.finalError).toContain("0 other accounts available");
			expect(ends[0]?.finalError).toContain("the earliest sibling resets ");
			expect(ends[0]?.finalError).toContain("QUOTA_EXHAUSTED");
		} finally {
			runtime.abort();
		}
	});

	it("retries the Gemini sibling despite its exhausted Claude quota without blocking Claude on the first account", async () => {
		const accounts = await seedTwoAccounts();
		const accountA = accounts.find(account => account.accountId === "acct-a");
		const accountB = accounts.find(account => account.accountId === "acct-b");
		if (!accountA || !accountB) throw new Error("Expected seeded accounts A and B");

		const nowMs = Date.now();
		usageByAccount.set(
			"acct-a",
			createAntigravityReport(
				"acct-a",
				"proj-a",
				[
					{ counter: "google", usedFraction: 1, resetInMs: 2 * HOUR_MS },
					{ counter: "claude-gpt", usedFraction: 0, resetInMs: 2 * HOUR_MS },
				],
				nowMs,
			),
		);
		usageByAccount.set(
			"acct-b",
			createAntigravityReport(
				"acct-b",
				"proj-b",
				[
					{ counter: "google", usedFraction: 0.83, resetInMs: 2 * HOUR_MS },
					{ counter: "claude-gpt", usedFraction: 1, resetInMs: 2 * HOUR_MS },
				],
				nowMs,
			),
		);

		const sessionId = "antigravity-family-scoped-failover";
		expect(authStorage.pinSessionCredential(PROVIDER, sessionId, accountA.id)).toBe(true);
		let selectedCredentialId: string | undefined;
		const initialKey = parseAntigravityKey(
			await authStorage.getApiKey(PROVIDER, sessionId, {
				modelId: GEMINI_MODEL_ID,
				onCredentialSelected: id => {
					selectedCredentialId = id;
				},
			}),
		);
		expect(initialKey.accountId).toBe(accountA.accountId);
		expect(selectedCredentialId).toBe(String(accountA.id));

		const { runtime, retryStarts, retryEnds } = createHarness(sessionId);
		try {
			// Attribute the 429 to the credential selected by getApiKey, matching streamSimple / agentLoop.
			const handled = await runtime.recoverFailedTurn(
				createQuotaMessage(model, HOUR_MS, Number(selectedCredentialId)),
			);
			expect(handled).toBe(true);
			expect(store.getCredentialBlock(accountA.id, PROVIDER_KEY, GEMINI_SCOPE)).toBeGreaterThan(nowMs);
			expect(store.getCredentialBlock(accountA.id, PROVIDER_KEY, CLAUDE_SCOPE)).toBeUndefined();

			const nextGemini = parseAntigravityKey(
				await authStorage.getApiKey(PROVIDER, sessionId, { modelId: GEMINI_MODEL_ID }),
			);
			const nextClaude = parseAntigravityKey(
				await authStorage.getApiKey(PROVIDER, sessionId, { modelId: CLAUDE_MODEL_ID }),
			);
			expect(nextGemini.accountId).toBe(accountB.accountId);
			expect(nextClaude.accountId).toBe(accountA.accountId);

			const starts = retryStarts();
			expect(starts).toHaveLength(1);
			expect(starts[0]?.delayMs).toBe(0);
			expect(starts[0]?.errorMessage).toContain(accountA.email);
			expect(starts[0]?.errorMessage).toContain("1 other account available; balancer will try it next.");
			expect(retryEnds()).toHaveLength(0);
		} finally {
			runtime.abort();
		}
	});
});
