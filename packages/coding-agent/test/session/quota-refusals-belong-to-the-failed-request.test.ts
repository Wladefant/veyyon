import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import type { StreamFn } from "@veyyon/agent-core";
import { type CompactionPreparation, createFileOps } from "@veyyon/agent-core/compaction";
import {
	type ApiKeyResolver,
	type AssistantMessage,
	AuthStorage,
	type CodexCompactionContext,
	type Context,
	type Message,
	type Model,
	SqliteAuthCredentialStore,
} from "@veyyon/ai";
import { AssistantMessageEventStream } from "@veyyon/ai/utils/event-stream";
import { emptyUsage } from "@veyyon/catalog/models";
import type { SideCompleteImpl } from "@veyyon/kernel/session/side-complete";
import { YieldQueue } from "@veyyon/kernel/session/yield-queue";
import { requireBundledModel } from "../../../agent/test/helpers";
import { removeWithRetries } from "../../../utils/src/temp";
import { createApiKeyResolver } from "../../src/config/api-key-resolver";
import type { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import type { SecretRuntimeLease } from "../../src/session/agent-session-types";
import { AdvisorRoster, type AdvisorRosterHost } from "../../src/session/runtime/advisor-roster";
import {
	CompactionSummarizer,
	type CompactionSummarizerHost,
	type CompactionSummarizerSession,
} from "../../src/session/runtime/compaction-summarizer";
import { type RetryHost, RetryRuntime, type RetrySession } from "../../src/session/runtime/retry-runtime";
import type { SessionSecrets } from "../../src/session/runtime/session-secrets";

const PROVIDER = "google-antigravity";
const MODEL_ID = "gemini-3.8-flash";
const SESSION = "quota-attribution";
const INVALID_IDENTITIES = [undefined, "gateway-account", "", " ", "0", "-1", "1.5", "9007199254740992"] as const;
const CODEX_COMPACTION_CONTEXT: CodexCompactionContext = {
	operationId: "op-quota-attribution",
	trigger: "auto",
	reason: "context_limit",
	phase: "standalone_turn",
	strategy: "memento",
};

function createTestModelRegistry(storage: AuthStorage, model: Model, customResolver?: ApiKeyResolver): ModelRegistry {
	const registry = {
		authStorage: storage,
		getAvailable: () => [model],
		find: (provider: string, id: string) => (provider === model.provider && id === model.id ? model : undefined),
		getApiKey: (target: Model, sessionId?: string) =>
			storage.getApiKey(target.provider, sessionId, { baseUrl: target.baseUrl, modelId: target.id }),
		getApiKeyForProvider: (
			provider: string,
			sessionId?: string,
			options?: {
				baseUrl?: string;
				modelId?: string;
				forceRefresh?: boolean;
				signal?: AbortSignal;
				onCredentialSelected?: (credentialId: string) => void;
			},
		) => storage.getApiKey(provider, sessionId, options),
		resolver: (
			target: string | Model,
			optionsOrSessionId?: { sessionId?: string; baseUrl?: string; modelId?: string } | string,
		): ApiKeyResolver => {
			if (customResolver) return customResolver;
			if (typeof target === "string") {
				const opts =
					typeof optionsOrSessionId === "object" ? optionsOrSessionId : { sessionId: optionsOrSessionId };
				return createApiKeyResolver(registry, target, opts);
			}
			return createApiKeyResolver(registry, target.provider, {
				sessionId: typeof optionsOrSessionId === "string" ? optionsOrSessionId : undefined,
				baseUrl: target.baseUrl,
				modelId: target.id,
			});
		},
	};
	return registry as unknown as ModelRegistry;
}

function createCompactionPreparation(model: Model): CompactionPreparation {
	return {
		firstKeptEntryId: "kept-1",
		messagesToSummarize: [
			{ role: "user", content: "Summarize this conversation.", timestamp: 1 },
			{
				role: "assistant",
				content: [{ type: "text", text: "Earlier assistant response." }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: emptyUsage(),
				stopReason: "stop",
				timestamp: 2,
			},
		],
		turnPrefixMessages: [],
		recentMessages: [],
		isSplitTurn: false,
		tokensBefore: 1_000,
		fileOps: createFileOps(),
		settings: { enabled: true, reserveTokens: 1_000, keepRecentTokens: 1_000 },
	};
}

function errorStream(message: AssistantMessage): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() => {
		stream.push({ type: "error", reason: "error", error: message });
	});
	return stream;
}

function refused(credentialId?: string): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "google-gemini-cli",
		provider: PROVIDER,
		model: "gemini-3.8-flash",
		timestamp: 1,
		stopReason: "error",
		errorStatus: 429,
		errorMessage: "Individual quota reached. QUOTA_EXHAUSTED. retry-after-ms=80000000",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			credentialId,
		},
	};
}

describe("quota refusals belong to the failed request", () => {
	let tempDir = "";
	let dbPath = "";

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "quota-refusal-attribution-"));
		dbPath = path.join(tempDir, "agent.db");
	});

	afterEach(async () => {
		dbPath = "";
		if (tempDir) {
			await removeWithRetries(tempDir);
			tempDir = "";
		}
	});

	async function recover(identity: string | undefined) {
		const store = await SqliteAuthCredentialStore.open(dbPath);
		store.replaceAuthCredentialsForProvider(PROVIDER, [
			{ type: "api_key", key: "failed-api-key" },
			{ type: "api_key", key: "healthy-api-key" },
		]);
		const [failed, healthy] = store.listAuthCredentials(PROVIDER);
		if (!failed || !healthy) throw new Error("expected two stored credentials");
		const storage = new AuthStorage(store, { loadBalancing: true });
		await storage.reload();
		try {
			// Record the failed request's identity, then move sticky routing before retry recovery.
			expect(await storage.getApiKey(PROVIDER, SESSION)).toBe("failed-api-key");
			expect(storage.sessionCredentialRouting(PROVIDER, SESSION)?.activeCredentialId).toBe(failed.id);
			expect(storage.selectProviderCredential(PROVIDER, healthy.id, { sessionId: SESSION })).toBe(true);
			expect(await storage.getApiKey(PROVIDER, SESSION)).toBe("healthy-api-key");
			expect(storage.sessionCredentialRouting(PROVIDER, SESSION)?.activeCredentialId).toBe(healthy.id);

			const message = refused(
				identity === undefined ? undefined : identity === "__failed_id__" ? String(failed.id) : identity,
			);
			const session = {
				model: { id: "gemini-3.8-flash", provider: PROVIDER, api: "google-gemini-cli" },
				sessionId: SESSION,
				thinkingLevel: "high",
				settings: {
					getGroup: () => ({ enabled: true, maxRetries: 1, baseDelayMs: 1, maxDelayMs: 10, modelFallback: false }),
					get: () => undefined,
				},
				modelRegistry: { authStorage: storage },
				agent: { state: { messages: [message] } },
				sessionManager: { getBranch: () => [] },
			} as unknown as RetrySession;
			const host = {
				emitSessionEvent: async () => {},
				promptGeneration: () => 1,
				abortIsDeliberate: () => false,
				maybeAutoRedeemCodexReset: async () => false,
				persistLifecycleErrorMessage: async () => {},
				removeAssistantMessageFromActiveContext: () => {
					session.agent.state.messages = [];
				},
				scheduleAgentContinue: () => {},
				resetSessionStopContinuationState: () => {},
			} as unknown as RetryHost;
			const runtime = new RetryRuntime(session, host);
			expect(await runtime.recoverFailedTurn(message)).toBe(identity === "__failed_id__");
			runtime.resolve();
			expect(runtime.isRetrying).toBe(false);
			return { storage, failedId: failed.id, healthyId: healthy.id };
		} catch (error) {
			storage.close();
			throw error;
		}
	}

	it("parks the failed credential, not the sticky selected after its refusal", async () => {
		const { storage, failedId, healthyId } = await recover("__failed_id__");
		try {
			const blocks = storage.listCredentialBlocks([failedId, healthyId]);
			expect(blocks).toHaveLength(1);
			expect(blocks[0]).toMatchObject({
				credentialId: failedId,
				providerKey: `${PROVIDER}:api_key`,
				blockScope: "counter:google",
			});
			expect(blocks[0]!.blockedUntilMs).toBeGreaterThan(Date.now());
		} finally {
			storage.close();
		}
	});

	for (const identity of INVALID_IDENTITIES) {
		it(`does not guess an account when request identity is ${String(identity)}`, async () => {
			const { storage, failedId, healthyId } = await recover(identity);
			try {
				expect(storage.listCredentialBlocks([failedId, healthyId])).toEqual([]);
			} finally {
				storage.close();
			}
		});
	}
});

describe("compaction quota refusals belong to the failed request", () => {
	let tempDir = "";
	let dbPath = "";
	const model = requireBundledModel(PROVIDER, MODEL_ID);

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "compaction-quota-attribution-"));
		dbPath = path.join(tempDir, "agent.db");
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		dbPath = "";
		if (tempDir) {
			await removeWithRetries(tempDir);
			tempDir = "";
		}
	});

	async function setupCompaction(options: {
		loadBalancing: boolean;
		sideComplete: SideCompleteImpl;
		resolver?: ApiKeyResolver;
	}) {
		const store = await SqliteAuthCredentialStore.open(dbPath);
		store.replaceAuthCredentialsForProvider(PROVIDER, [
			{ type: "api_key", key: "failed-api-key" },
			{ type: "api_key", key: "healthy-api-key" },
		]);
		const [failed, healthy] = store.listAuthCredentials(PROVIDER);
		if (!failed || !healthy) throw new Error("expected two stored credentials");
		const storage = new AuthStorage(store, { loadBalancing: options.loadBalancing });
		await storage.reload();
		const modelRegistry = createTestModelRegistry(storage, model, options.resolver);
		const settings = Settings.isolated({
			"compaction.remote": false,
			"compaction.modelFallbackStrategy": "configured-only",
			"retry.enabled": true,
			"retry.maxRetries": 1,
			"retry.baseDelayMs": 1,
			"retry.maxDelayMs": 10,
		});
		const session = {
			agent: {
				telemetry: undefined,
				promptCacheKey: undefined,
				metadataForProvider: () => undefined,
				compactionExperiment: undefined,
				state: { tools: [], messages: [] },
				buildSideRequestContext: async () => ({ systemPrompt: [], messages: [], tools: [] }),
			},
			settings,
			modelRegistry,
			model,
			thinkingLevel: undefined,
			sessionId: SESSION,
			extensionRunner: undefined,
			sideComplete: options.sideComplete,
			emitNotice: () => {},
			obfuscateProviderText: (text: string) => text,
			convertMessagesToLlm: async () => [],
		} as unknown as CompactionSummarizerSession;
		const host: CompactionSummarizerHost = {
			secrets: () =>
				({
					obfuscateTextForProvider: (text?: string) => text,
					obfuscatePreparationForProvider: (preparation: CompactionPreparation) => preparation,
				}) as unknown as SessionSecrets,
			convertToLlmForSideRequest: messages =>
				messages.filter((message): message is Message => message.role === "user" || message.role === "assistant"),
			providerSessionState: () => new Map(),
			effectiveServiceTier: () => undefined,
			baseSystemPrompt: () => ["Test"],
			memoryBackendContext: async () => undefined,
		};
		const summarizer = new CompactionSummarizer(session, host);
		return { storage, failedId: failed.id, healthyId: healthy.id, summarizer };
	}

	it("parks the credential selected for compaction even when sticky routing moved mid-flight", async () => {
		let moveSticky!: () => void;
		let attempts = 0;
		const { storage, failedId, healthyId, summarizer } = await setupCompaction({
			loadBalancing: false,
			sideComplete: async () => {
				attempts += 1;
				moveSticky();
				return refused(undefined);
			},
		});
		try {
			expect(await storage.getApiKey(PROVIDER, SESSION)).toBe("failed-api-key");
			expect(storage.sessionCredentialRouting(PROVIDER, SESSION)?.activeCredentialId).toBe(failedId);
			moveSticky = () => {
				expect(storage.selectProviderCredential(PROVIDER, healthyId, { sessionId: SESSION })).toBe(true);
				expect(storage.sessionCredentialRouting(PROVIDER, SESSION)?.activeCredentialId).toBe(healthyId);
			};

			await expect(
				summarizer.summarizeForAutoCompaction(
					createCompactionPreparation(model),
					{ hookPrompt: undefined, hookContext: undefined },
					CODEX_COMPACTION_CONTEXT,
					[model],
					new AbortController().signal,
				),
			).rejects.toThrow(/QUOTA_EXHAUSTED/);

			expect(attempts).toBe(1);
			const blocks = storage.listCredentialBlocks([failedId, healthyId]);
			expect(blocks).toHaveLength(1);
			expect(blocks[0]).toMatchObject({
				credentialId: failedId,
				providerKey: `${PROVIDER}:api_key`,
				blockScope: "counter:google",
			});
			// Proves CompactionSummarizer applied the 80,000,000 ms retry-after to failedId rather than
			// leaving only rotateSessionCredential's 5-minute default or parking sticky healthyId.
			expect(blocks[0]!.blockedUntilMs).toBeGreaterThan(Date.now() + 70_000_000);
		} finally {
			storage.close();
		}
	}, 30_000);

	it("parks an explicit valid response credentialId and retries on a sibling without parking sticky", async () => {
		let attempts = 0;
		let targetFailedId = 0;
		const { storage, failedId, healthyId, summarizer } = await setupCompaction({
			loadBalancing: true,
			resolver: ctx => (ctx.error === undefined ? "gateway-bearer" : undefined),
			sideComplete: async () => {
				attempts += 1;
				if (attempts === 1) return refused(String(targetFailedId));
				return {
					role: "assistant",
					content: [{ type: "text", text: "Compacted summary." }],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: emptyUsage(),
					stopReason: "stop",
					timestamp: 2,
				};
			},
		});
		targetFailedId = failedId;
		try {
			expect(storage.selectProviderCredential(PROVIDER, healthyId, { sessionId: SESSION })).toBe(true);
			expect(storage.sessionCredentialRouting(PROVIDER, SESSION)?.activeCredentialId).toBe(healthyId);

			const result = await summarizer.summarizeForAutoCompaction(
				createCompactionPreparation(model),
				{ hookPrompt: undefined, hookContext: undefined },
				CODEX_COMPACTION_CONTEXT,
				[model],
				new AbortController().signal,
			);

			expect(result.summary).toContain("Compacted summary.");
			expect(attempts).toBe(2);
			const blocks = storage.listCredentialBlocks([failedId, healthyId]);
			expect(blocks).toHaveLength(1);
			expect(blocks[0]).toMatchObject({
				credentialId: failedId,
				providerKey: `${PROVIDER}:api_key`,
				blockScope: "counter:google",
			});
			expect(blocks[0]!.blockedUntilMs).toBeGreaterThan(Date.now() + 70_000_000);
		} finally {
			storage.close();
		}
	}, 30_000);

	for (const identity of INVALID_IDENTITIES) {
		it(`does not guess or park the sticky account when compaction request identity is ${String(identity)}`, async () => {
			let attempts = 0;
			const { storage, failedId, healthyId, summarizer } = await setupCompaction({
				loadBalancing: true,
				resolver: ctx => (ctx.error === undefined ? "gateway-bearer" : undefined),
				sideComplete: async () => {
					attempts += 1;
					return refused(identity);
				},
			});
			try {
				expect(storage.selectProviderCredential(PROVIDER, healthyId, { sessionId: SESSION })).toBe(true);
				expect(await storage.getApiKey(PROVIDER, SESSION)).toBe("healthy-api-key");
				expect(storage.sessionCredentialRouting(PROVIDER, SESSION)?.activeCredentialId).toBe(healthyId);

				await expect(
					summarizer.summarizeForAutoCompaction(
						createCompactionPreparation(model),
						{ hookPrompt: undefined, hookContext: undefined },
						CODEX_COMPACTION_CONTEXT,
						[model],
						new AbortController().signal,
					),
				).rejects.toThrow(/QUOTA_EXHAUSTED/);

				expect(attempts).toBe(1);
				expect(storage.listCredentialBlocks([failedId, healthyId])).toEqual([]);
			} finally {
				storage.close();
			}
		}, 30_000);
	}

	for (const invalidResponseId of ["gateway-account", ""]) {
		it(`preserves invalid response identity ${JSON.stringify(invalidResponseId)} over a selected resolver id`, async () => {
			let resolverId = "";
			const { storage, failedId, healthyId, summarizer } = await setupCompaction({
				loadBalancing: true,
				resolver: ctx => {
					if (ctx.error !== undefined) return undefined;
					ctx.onCredentialSelected?.(resolverId);
					return "gateway-bearer";
				},
				sideComplete: async () => refused(invalidResponseId),
			});
			resolverId = String(healthyId);
			try {
				expect(storage.selectProviderCredential(PROVIDER, healthyId, { sessionId: SESSION })).toBe(true);

				await expect(
					summarizer.summarizeForAutoCompaction(
						createCompactionPreparation(model),
						{ hookPrompt: undefined, hookContext: undefined },
						CODEX_COMPACTION_CONTEXT,
						[model],
						new AbortController().signal,
					),
				).rejects.toThrow(/QUOTA_EXHAUSTED/);

				expect(storage.listCredentialBlocks([failedId, healthyId])).toEqual([]);
			} finally {
				storage.close();
			}
		}, 30_000);
	}

	it("does not guess or park the sticky account when compaction throws an unattributed usage-limit error", async () => {
		const { storage, failedId, healthyId, summarizer } = await setupCompaction({
			loadBalancing: true,
			resolver: ctx => (ctx.error === undefined ? "gateway-bearer" : undefined),
			sideComplete: async () => {
				throw new Error("Individual quota reached. QUOTA_EXHAUSTED. retry-after-ms=80000000");
			},
		});
		try {
			expect(storage.selectProviderCredential(PROVIDER, healthyId, { sessionId: SESSION })).toBe(true);

			await expect(
				summarizer.summarizeForAutoCompaction(
					createCompactionPreparation(model),
					{ hookPrompt: undefined, hookContext: undefined },
					CODEX_COMPACTION_CONTEXT,
					[model],
					new AbortController().signal,
				),
			).rejects.toThrow(/QUOTA_EXHAUSTED/);

			expect(storage.listCredentialBlocks([failedId, healthyId])).toEqual([]);
		} finally {
			storage.close();
		}
	}, 30_000);

	it("parks the selected credential on a pre-stream compaction rejection even when sticky routing moved mid-flight", async () => {
		let moveSticky!: () => void;
		let attempts = 0;
		const { storage, failedId, healthyId, summarizer } = await setupCompaction({
			loadBalancing: false,
			sideComplete: async () => {
				attempts += 1;
				moveSticky();
				throw new Error("Individual quota reached. QUOTA_EXHAUSTED. retry-after-ms=80000000");
			},
		});
		try {
			expect(await storage.getApiKey(PROVIDER, SESSION)).toBe("failed-api-key");
			expect(storage.sessionCredentialRouting(PROVIDER, SESSION)?.activeCredentialId).toBe(failedId);
			moveSticky = () => {
				expect(storage.selectProviderCredential(PROVIDER, healthyId, { sessionId: SESSION })).toBe(true);
				expect(storage.sessionCredentialRouting(PROVIDER, SESSION)?.activeCredentialId).toBe(healthyId);
			};

			await expect(
				summarizer.summarizeForAutoCompaction(
					createCompactionPreparation(model),
					{ hookPrompt: undefined, hookContext: undefined },
					CODEX_COMPACTION_CONTEXT,
					[model],
					new AbortController().signal,
				),
			).rejects.toThrow(/QUOTA_EXHAUSTED/);

			expect(attempts).toBe(1);
			const blocks = storage.listCredentialBlocks([failedId, healthyId]);
			expect(blocks).toHaveLength(1);
			expect(blocks[0]).toMatchObject({
				credentialId: failedId,
				providerKey: `${PROVIDER}:api_key`,
				blockScope: "counter:google",
			});
			expect(blocks[0]!.blockedUntilMs).toBeGreaterThan(Date.now() + 70_000_000);
		} finally {
			storage.close();
		}
	}, 30_000);

	it("parks the selected credential and retries on a sibling after a pre-stream compaction rejection", async () => {
		const sentKeys: unknown[] = [];
		const { storage, failedId, healthyId, summarizer } = await setupCompaction({
			loadBalancing: true,
			resolver: ctx => {
				if (ctx.error !== undefined) return undefined;
				const first = sentKeys.length === 0;
				ctx.onCredentialSelected?.(String(first ? failedId : healthyId));
				return first ? "failed-api-key" : "healthy-api-key";
			},
			sideComplete: async (_model, _ctx, options) => {
				sentKeys.push(options.apiKey);
				if (options.apiKey === "failed-api-key") {
					throw new Error("Individual quota reached. QUOTA_EXHAUSTED. retry-after-ms=80000000");
				}
				if (options.apiKey !== "healthy-api-key") throw new Error("Unexpected sibling key");
				return {
					role: "assistant",
					content: [{ type: "text", text: "Compacted summary." }],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: emptyUsage(),
					stopReason: "stop",
					timestamp: 2,
				};
			},
		});
		try {
			expect(storage.selectProviderCredential(PROVIDER, healthyId, { sessionId: SESSION })).toBe(true);
			expect(storage.sessionCredentialRouting(PROVIDER, SESSION)?.activeCredentialId).toBe(healthyId);

			const result = await summarizer.summarizeForAutoCompaction(
				createCompactionPreparation(model),
				{ hookPrompt: undefined, hookContext: undefined },
				CODEX_COMPACTION_CONTEXT,
				[model],
				new AbortController().signal,
			);

			expect(result.summary).toContain("Compacted summary.");
			expect(sentKeys).toEqual(["failed-api-key", "healthy-api-key"]);
			const blocks = storage.listCredentialBlocks([failedId, healthyId]);
			expect(blocks).toHaveLength(1);
			expect(blocks[0]).toMatchObject({
				credentialId: failedId,
				providerKey: `${PROVIDER}:api_key`,
				blockScope: "counter:google",
			});
			expect(blocks[0]!.blockedUntilMs).toBeGreaterThan(Date.now() + 70_000_000);
		} finally {
			storage.close();
		}
	}, 30_000);

	it("does not park attempt 1's credential or sticky routing when a 401 refresh fails and step (c) rotates to an unattributed key that rejects pre-stream", async () => {
		let attempts = 0;
		let attempt1Id = 0;
		const { storage, failedId, healthyId, summarizer } = await setupCompaction({
			loadBalancing: true,
			resolver: ctx => {
				if (ctx.error === undefined) {
					ctx.onCredentialSelected?.(String(attempt1Id));
					return "failed-api-key";
				}
				if (!ctx.lastChance) {
					ctx.onCredentialSelected?.(String(attempt1Id));
					throw new Error("refresh broker unavailable");
				}
				// Step (c) falls back to an unstored bearer without invoking onCredentialSelected.
				return "env-fallback-key";
			},
			sideComplete: async (_model, _ctx, options) => {
				attempts += 1;
				if (options.apiKey === "failed-api-key") {
					throw Object.assign(new Error("401 authentication_error"), { status: 401 });
				}
				throw new Error("Individual quota reached. QUOTA_EXHAUSTED. retry-after-ms=80000000");
			},
		});
		attempt1Id = failedId;
		try {
			expect(storage.selectProviderCredential(PROVIDER, healthyId, { sessionId: SESSION })).toBe(true);
			expect(storage.sessionCredentialRouting(PROVIDER, SESSION)?.activeCredentialId).toBe(healthyId);

			await expect(
				summarizer.summarizeForAutoCompaction(
					createCompactionPreparation(model),
					{ hookPrompt: undefined, hookContext: undefined },
					CODEX_COMPACTION_CONTEXT,
					[model],
					new AbortController().signal,
				),
			).rejects.toThrow(/QUOTA_EXHAUSTED/);

			expect(attempts).toBe(2);
			expect(storage.listCredentialBlocks([failedId, healthyId])).toEqual([]);
		} finally {
			storage.close();
		}
	}, 30_000);
});

describe("advisor quota refusals belong to the failed request", () => {
	let tempDir = "";
	let dbPath = "";
	const model = requireBundledModel(PROVIDER, MODEL_ID);

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "advisor-quota-attribution-"));
		dbPath = path.join(tempDir, "agent.db");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		dbPath = "";
		if (tempDir) {
			await removeWithRetries(tempDir);
			tempDir = "";
		}
	});

	async function runAdvisorQuotaRefusal(options: {
		stickyBeforeTurn: "failed" | "healthy";
		moveStickyDuringRequest?: boolean;
		responseCredentialId: string | undefined | "__failed_id__";
		unstoredResolver?: boolean;
	}) {
		const store = await SqliteAuthCredentialStore.open(dbPath);
		store.replaceAuthCredentialsForProvider(PROVIDER, [
			{ type: "api_key", key: "failed-api-key" },
			{ type: "api_key", key: "healthy-api-key" },
		]);
		const [failed, healthy] = store.listAuthCredentials(PROVIDER);
		if (!failed || !healthy) throw new Error("expected two stored credentials");
		const storage = new AuthStorage(store, { loadBalancing: true });
		await storage.reload();
		const modelRegistry = createTestModelRegistry(
			storage,
			model,
			options.unstoredResolver ? ctx => (ctx.error === undefined ? "gateway-bearer" : undefined) : undefined,
		);
		const settings = Settings.isolated({
			"async.enabled": false,
			"retry.enabled": false,
			"compaction.enabled": false,
			"advisor.syncBacklog": "off",
		});
		settings.set("agent.helpers", {
			...settings.get("agent.helpers"),
			advisor: { model: `${PROVIDER}/${MODEL_ID}` },
		});

		let advisorSessionId = "";
		const advisorStreamFn: StreamFn = () => {
			if (options.moveStickyDuringRequest) {
				expect(storage.selectProviderCredential(PROVIDER, healthy.id, { sessionId: advisorSessionId })).toBe(true);
				expect(storage.sessionCredentialRouting(PROVIDER, advisorSessionId)?.activeCredentialId).toBe(healthy.id);
			}
			const credentialId =
				options.responseCredentialId === "__failed_id__" ? String(failed.id) : options.responseCredentialId;
			return errorStream(refused(credentialId));
		};

		const primaryMessages = [
			{ role: "user" as const, content: "Check this change.", timestamp: 1 },
			{
				role: "assistant" as const,
				content: [{ type: "text" as const, text: "Primary turn complete." }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: emptyUsage(),
				stopReason: "stop" as const,
				timestamp: 2,
			},
		];
		const noOpLease = {
			hasRedactions: false,
			obfuscateContext: (context: Context) => context,
			obfuscatePayload: (payload: unknown) => payload,
		} as unknown as SecretRuntimeLease;
		let disposed = false;
		const host: AdvisorRosterHost = {
			agent: {
				state: { messages: [], model, isStreaming: false },
				telemetry: undefined,
				emitExternalEvent: () => {},
				peekSteeringQueue: () => [],
				peekFollowUpQueue: () => [],
				replaceQueues: () => {},
			},
			settings,
			modelRegistry,
			providerSessionState: new Map(),
			sideComplete: async () => refused(undefined),
			primaryPromptCacheKey: () => undefined,
			resolveContextPromotionTarget: async () => undefined,
			convertToLlmForSideRequest: messages =>
				messages.filter((message): message is Message => message.role === "user" || message.role === "assistant"),
			primaryContextBudget: () => ({ nonMessageTokens: 0, contextWindow: model.contextWindow ?? undefined }),
			saveArtifact: async () => undefined,
			yieldQueue: new YieldQueue({
				isStreaming: () => false,
				injectIdle: async () => {},
				scheduleIdleFlush: () => {},
			}),
			provider: {
				streamFn: advisorStreamFn,
				preferWebsockets: undefined,
				payloadHook: undefined,
				onResponse: undefined,
				onSseEvent: undefined,
				transformProviderContext: undefined,
				resolveSecretRuntimeLeaseForContext: undefined,
			},
			agentKind: "main",
			sessionFile: () => undefined,
			cwd: () => tempDir,
			sessionId: () => SESSION,
			isDisposed: () => disposed,
			abortInProgress: () => false,
			planModeEnabled: () => false,
			hasTerminalTextAnswerWithoutQueuedWork: () => false,
			emitNotice: () => {},
			steerAdvice: async () => {},
			parkForNextTurn: () => {},
			dropParkedAdvisorCards: () => {},
			leaseSecretRuntime: async () => noOpLease,
			providerRedactor: () => undefined,
			effectiveServiceTier: () => undefined,
		};
		const roster = new AdvisorRoster(host, async () => [], {});
		try {
			expect(roster.setEnabled(true)).toBe(true);
			const advisorAgent = roster.firstAgent();
			if (!advisorAgent?.sessionId) throw new Error("expected active advisor agent with sessionId");
			advisorSessionId = advisorAgent.sessionId;

			const initialTarget = options.stickyBeforeTurn === "failed" ? failed.id : healthy.id;
			expect(storage.selectProviderCredential(PROVIDER, initialTarget, { sessionId: advisorSessionId })).toBe(true);
			expect(storage.sessionCredentialRouting(PROVIDER, advisorSessionId)?.activeCredentialId).toBe(initialTarget);

			const originalMark = storage.markUsageLimitReached.bind(storage);
			const marked = Promise.withResolvers<void>();
			vi.spyOn(storage, "markUsageLimitReached").mockImplementation(async (...args) => {
				try {
					return await originalMark(...args);
				} finally {
					marked.resolve();
				}
			});

			await roster.onPrimaryTurnEnd(primaryMessages, false);
			await marked.promise;
			return { storage, failedId: failed.id, healthyId: healthy.id };
		} catch (error) {
			storage.close();
			throw error;
		} finally {
			disposed = true;
			roster.stop();
			await roster.whenRecordersClosed();
		}
	}

	it("parks the credential selected for the advisor even when sticky routing moved mid-flight", async () => {
		const { storage, failedId, healthyId } = await runAdvisorQuotaRefusal({
			stickyBeforeTurn: "failed",
			moveStickyDuringRequest: true,
			responseCredentialId: undefined,
		});
		try {
			const blocks = storage.listCredentialBlocks([failedId, healthyId]);
			expect(blocks).toHaveLength(1);
			expect(blocks[0]).toMatchObject({
				credentialId: failedId,
				providerKey: `${PROVIDER}:api_key`,
				blockScope: "counter:google",
			});
			expect(blocks[0]!.blockedUntilMs).toBeGreaterThan(Date.now() + 70_000_000);
		} finally {
			storage.close();
		}
	}, 30_000);

	it("parks an explicit valid response credentialId on the advisor without touching sticky routing", async () => {
		const { storage, failedId, healthyId } = await runAdvisorQuotaRefusal({
			stickyBeforeTurn: "healthy",
			responseCredentialId: "__failed_id__",
		});
		try {
			const blocks = storage.listCredentialBlocks([failedId, healthyId]);
			expect(blocks).toHaveLength(1);
			expect(blocks[0]).toMatchObject({
				credentialId: failedId,
				providerKey: `${PROVIDER}:api_key`,
				blockScope: "counter:google",
			});
			expect(blocks[0]!.blockedUntilMs).toBeGreaterThan(Date.now() + 70_000_000);
		} finally {
			storage.close();
		}
	}, 30_000);

	for (const identity of INVALID_IDENTITIES) {
		it(`does not guess or park the sticky account when advisor request identity is ${String(identity)}`, async () => {
			const { storage, failedId, healthyId } = await runAdvisorQuotaRefusal({
				stickyBeforeTurn: "healthy",
				responseCredentialId: identity,
				unstoredResolver: identity === undefined,
			});
			try {
				expect(storage.listCredentialBlocks([failedId, healthyId])).toEqual([]);
			} finally {
				storage.close();
			}
		}, 30_000);
	}
});
