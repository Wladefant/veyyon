/**
 * Credential management for API keys and OAuth tokens.
 *
 * `AuthStorage` selects the credential a request uses (round-robin, session stickiness, pins, usage
 * ranking, rate-limit blocks), refreshes OAuth tokens, and reads provider usage. It does not open a
 * database: rows are read and written through an `AuthCredentialStore`, and
 * `auth-storage-sqlite.ts` is the local implementation.
 *
 * The class is defined here; its vocabulary and single-concern helpers are in `./auth-storage/`:
 *
 * - `types.ts`: credential shapes, the store interface, options, events and result shapes.
 * - `http-concurrency.ts`: the process-wide cap on background authentication HTTP work.
 * - `events.ts`: notice subscribers and the generation counter.
 * - `credentials.ts`: in-memory rows and pure functions over them.
 * - `usage-reporting.ts`: the cached per-credential usage fetch, header ingest, history and fan-out.
 * - `usage-cache.ts`, `usage-requests.ts`, `usage-reports.ts`: the usage-report cache, request
 *   keys, and report scoping and limits.
 * - `usage-ranking.ts`, `openai-codex-plan.ts`: candidate ordering and Codex plan tiers.
 * - `reset-credits.ts`: spending one saved usage reset.
 *
 * The public types, the sqlite store and the row predicates are re-exported from this module.
 */

import * as logger from "@veyyon/utils/logger";
import { clamp } from "@veyyon/utils/math";
import { errorMessage } from "@veyyon/utils/type-guards";
// The row shapes and the pure row logic, which moved to their own module so a caller that only
// persists a credential does not import the OAuth machinery below.
import {
	isRefreshFailureDisableCause,
	normalizeStoredAccountId,
	normalizeStoredEmail,
	resolveAccountNameIdentity,
	resolveCredentialIdentityKey,
	serializeCredential,
} from "./auth-credential-rows";
import type { ApiKeyResolver } from "./auth-retry";
import { CredentialBlocks, DEFAULT_CREDENTIAL_BACKOFF_MS } from "./auth-storage/credential-blocks";
import { CredentialRouting, type RoutedCredential } from "./auth-storage/credential-routing";
import type {
	ApiKeySelection,
	AuthApiKeyOptions,
	OAuthResolutionResult,
	StoredCredential,
	StoredOAuthSelection,
} from "./auth-storage/credentials";
import {
	authCredentialEquals,
	authFailureCause,
	dedupeOAuthCredentials,
	extractStructuredApiKeyToken,
	fingerprintOAuthBearer,
	getHashedIndex,
	getProviderTypeKey,
	isAbortSignalOption,
	matchStoredCredentialId,
	OAUTH_BEARER_FINGERPRINT_HISTORY_LIMIT,
	resolveOAuthDedupeIdentityKey,
	storedCredentialArraysEqual,
} from "./auth-storage/credentials";
import { AuthStorageEvents } from "./auth-storage/events";
import {
	OAUTH_REFRESH_CALLER_WAIT_MS,
	OAUTH_REFRESH_FLIGHT_CEILING_MS,
	OAUTH_REFRESH_LEASE_POLL_MS,
	OAUTH_REFRESH_LEASE_TTL_MS,
	OAUTH_REFRESH_SKEW_MS,
	OAuthRefresher,
} from "./auth-storage/oauth-refresh";
import type { OpenAICodexPlanRequirement } from "./auth-storage/openai-codex-plan";
import { getOpenAICodexPlanEligibility, resolveOpenAICodexPlanRequirement } from "./auth-storage/openai-codex-plan";
import { spendAnthropicReset, spendCodexReset } from "./auth-storage/reset-credits";
import type {
	ApiKeyCredential,
	AuthCredential,
	AuthCredentialEntry,
	AuthCredentialSnapshot,
	AuthCredentialSnapshotEntry,
	AuthCredentialStore,
	AuthStorageData,
	AuthStorageOptions,
	CheckCredentialsOptions,
	CredentialDisabledEvent,
	CredentialFailoverEvent,
	CredentialFailoverReason,
	CredentialHealthResult,
	CredentialOrigin,
	InvalidateCredentialMatchingOptions,
	OAuthAccess,
	OAuthAccessResolution,
	OAuthAccountIdentity,
	OAuthAccountSummary,
	OAuthCredential,
	OAuthLoginIdentity,
	ResetCreditAccountStatus,
	ResetCreditProvider,
	ResetCreditRedeemOutcome,
	ResetCreditTarget,
	SessionCredentialRouting,
	SnapshotCredential,
	StoredAuthCredential,
	StoredCredentialBlock,
	StoredOAuthRefreshOptions,
	StoredOAuthRefreshResult,
	UsageLimitMarkResult,
	UsageLimitWithheldEvent,
} from "./auth-storage/types";
import { REMOTE_REFRESH_SENTINEL, RESET_CREDIT_PROVIDERS } from "./auth-storage/types";
import { CredentialRanking, isAllowanceSpent, leadWithChosenAccount } from "./auth-storage/usage-ranking";
import { UsageReporting } from "./auth-storage/usage-reporting";
import {
	getScopedUsageLimits,
	getUsagePredictionWindow,
	getUsageReportMetadataValue,
	getUsageReportScopeAccountId,
	getUsageResetAtMs,
	isHealthyCodexUsageReport,
	isUsageLimitReached,
} from "./auth-storage/usage-reports";
import type { UsageRequestDescriptor } from "./auth-storage/usage-requests";
import { isUsageCredentialRow } from "./auth-storage/usage-requests";
// The store class itself, for the `AuthStorage.create` convenience factory. The edge runs ONE way:
// this module names the store, and the store names this module only for TYPES, which are erased. So
// importing the store alone does not pull the OAuth machinery below, which is the whole point.
import { SqliteAuthCredentialStore } from "./auth-storage-sqlite";
// The env-key leaf, NOT `./stream`. This file wanted two table lookups and was pulling the whole
// streaming engine for them, which is most of why importing auth storage reached 276 modules.
import { getEnvApiKey, getEnvApiKeyName } from "./env-api-key";
import * as AIError from "./error";
import {
	issueNeonGrantHandle,
	NEON_PROVIDER,
	readNeonRegistration,
	removeNeonGrantHandle,
	resolveNeonGrant,
} from "./neon-registration";
import { AUTHENTICATED_API_KEY_SENTINEL } from "./provider-env-keys";
import { getProviderDefinition, PASTE_CODE_LOGIN_PROVIDERS } from "./registry";
import { getOAuthApiKey, getOAuthProvider } from "./registry/oauth";
import { loginSyntheticNeon } from "./registry/oauth/neon-synthetic";
import type {
	OAuthAuthInfo,
	OAuthController,
	OAuthCredentials,
	OAuthPrompt,
	OAuthProvider,
	OAuthProviderId,
} from "./registry/oauth/types";
import type { ModelAccountAccess, Provider } from "./types";
import type {
	CredentialRankingContext,
	CredentialRankingStrategy,
	UsageCredential,
	UsageHistoryEntry,
	UsageHistoryQuery,
	UsageProvider,
	UsageReport,
} from "./usage";
import {
	anthropicResetAvailableCount,
	anthropicResetCredits,
	fetchAnthropicResetStatus,
} from "./usage/anthropic-reset";
import { listCodexResetCredits } from "./usage/openai-codex-reset";
import { resolveRegisteredRankingStrategy } from "./usage/registry";
import { raceWithSignal } from "./utils/abort";

export * from "./auth-storage/http-concurrency";
export * from "./auth-storage/types";

/**
 * How long an auth-death failover stays pending before it is dropped unannounced.
 *
 * The notice describes the request that is retrying right now. If no resolve lands inside this
 * window the retry was abandoned, and firing then would announce a move that never happened.
 */
const FAILOVER_NOTICE_WINDOW_MS = 60_000;

// ─────────────────────────────────────────────────────────────────────────────
// Default Config Value Resolver
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Default config value resolver that checks env vars and treats as literal.
 * Does NOT support "!command" syntax (that requires veyyon-natives).
 */
async function defaultConfigValueResolver(config: string): Promise<string | undefined> {
	const envValue = process.env[config];
	return envValue || config;
}

// ─────────────────────────────────────────────────────────────────────────────
// Usage Providers (defaults)
// ─────────────────────────────────────────────────────────────────────────────

// The provider table itself lives in `usage/defaults.ts` and is reached through `usage/registry.ts`.
// A credential store has no business knowing how each provider reports its quota, and importing the
// eleven backends here is what put the streaming engine on this module's path.

/**
 * Cap on remembered withheld notices (one per account, block scope and refused model). Sized like
 * the disabled-event backlog: a handful of accounts times a handful of models.
 */
const MAX_WITHHELD_QUOTA_NOTICES = 64;

function resolveDefaultRankingStrategy(provider: Provider): CredentialRankingStrategy | undefined {
	return resolveRegisteredRankingStrategy(provider);
}

/**
 * How long an account stays recorded as unable to serve a model its plan does not include. Persisted
 * through the block store, so every process sharing the credentials skips the account for that model
 * instead of each one failing a request to learn it. One hour: an upgraded plan is used again once the
 * hold lapses, and an account still without the model costs one refused request per hour.
 */
const MODEL_NOT_IN_PLAN_HOLD_MS = 60 * 60_000;

/** The block scope recording that an account's plan does not include `modelId`. */
function modelNotInPlanScope(modelId: string): string {
	return `model-not-in-plan:${modelId}`;
}

/** How one OAuth credential attempt checks usage and handles a failed refresh. */
interface OAuthAttemptOptions {
	checkUsage: boolean;
	allowBlocked: boolean;
	prefetchedUsage?: UsageReport | null;
	usagePrechecked?: boolean;
	planRequirement?: OpenAICodexPlanRequirement;
	enforcePlanRequirement?: boolean;
	strategy?: CredentialRankingStrategy;
	rankingContext?: CredentialRankingContext;
	blockScope?: string;
	/** When false, a definitive failure of THIS credential returns undefined instead of falling back to the ranked/round-robin selector (target-only resolution). */
	allowFallback?: boolean;
	/**
	 * A DEFINITIVE dead-grant rejection this same call already got from the
	 * preflight refresh of this credential. Reused instead of replaying the
	 * token, which could only earn a second identical rejection; the disable
	 * decision is owned here, so the verdict has to travel rather than the
	 * request being repeated.
	 */
	preflightDefinitiveError?: unknown;
}

/** What a usage report is checked against before and after an OAuth credential refreshes. */
interface OAuthUsageGate {
	provider: Provider;
	providerKey: string;
	selection: { credential: OAuthCredential; index: number };
	blockScope: string | undefined;
	planRequirement: OpenAICodexPlanRequirement;
	/** Whether usage is read at all: a usage check was asked for on an unblocked attempt, or a plan is required. */
	needsUsage: boolean;
	applyPlanFilter: boolean;
	/** Present when a reached scoped limit rules the credential out and blocks its row. */
	limits: { strategy: CredentialRankingStrategy; rankingContext: CredentialRankingContext } | undefined;
}

/**
 * The usage checks one attempt runs. The usage report rules the credential out when the plan filter
 * fails or its scoped limit is reached, which also blocks the row. It is asked once before the
 * refresh and once after it, since a rotation can land on another account.
 */
function buildOAuthUsageGate(
	provider: Provider,
	providerKey: string,
	selection: { credential: OAuthCredential; index: number },
	modelId: string | undefined,
	attempt: OAuthAttemptOptions,
): OAuthUsageGate {
	const { strategy, rankingContext } = attempt;
	const planRequirement = attempt.planRequirement ?? resolveOpenAICodexPlanRequirement(provider, modelId);
	const hasPlanRequirement = planRequirement !== "none";
	const checkLimits = attempt.checkUsage && !attempt.allowBlocked;
	return {
		provider,
		providerKey,
		selection,
		blockScope: attempt.blockScope,
		planRequirement,
		needsUsage: checkLimits || hasPlanRequirement,
		applyPlanFilter: attempt.enforcePlanRequirement ?? hasPlanRequirement,
		limits: checkLimits && strategy && rankingContext ? { strategy, rankingContext } : undefined,
	};
}

/** One OAuth credential attempt, as the refresh-failure handling reads it. */
interface OAuthRefreshAttempt {
	provider: Provider;
	providerKey: string;
	selection: { credential: OAuthCredential; index: number };
	credentialId: number | undefined;
	sessionId: string | undefined;
	options: AuthApiKeyOptions | undefined;
	allowFallback: boolean;
}

/** The refreshed tokens, with each account field the refresh did not return kept from `previous`. */
function mergeRefreshedOAuthCredential(previous: OAuthCredential, fresh: OAuthCredentials): OAuthCredential {
	return {
		type: "oauth",
		access: fresh.access,
		refresh: fresh.refresh,
		expires: fresh.expires,
		accountId: fresh.accountId ?? previous.accountId,
		email: fresh.email ?? previous.email,
		projectId: fresh.projectId ?? previous.projectId,
		enterpriseUrl: fresh.enterpriseUrl ?? previous.enterpriseUrl,
		apiEndpoint: fresh.apiEndpoint ?? previous.apiEndpoint,
		orgId: fresh.orgId ?? previous.orgId,
		orgName: fresh.orgName ?? previous.orgName,
	};
}

// ─────────────────────────────────────────────────────────────────────────────
// AuthStorage Class
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Credential storage backed by an AuthCredentialStore.
 * Reads from storage on reload(), manages round-robin credential selection,
 * usage limit tracking, and OAuth token refresh.
 */

export class AuthStorage {
	// Default backoff when no reset time available

	/** Provider -> credentials cache, populated from store on reload(). */
	#data: Map<string, StoredCredential[]> = new Map();
	#runtimeOverrides: Map<string, string> = new Map();
	readonly #runOAuthCredentialIds = new Map<string, number>();
	#configOverrides: Map<string, string> = new Map();
	#configFallbacks: Map<string, string> = new Map();
	/** Tracks next credential index per provider:type key for round-robin distribution (non-session use). */
	#providerRoundRobinIndex: Map<string, number> = new Map();
	/** Session stickiness, session pins and the provider-wide account selection. */
	readonly #routing: CredentialRouting;
	/** Recent bearer fingerprints resolved for each durable OAuth row; used only for delayed usage-limit attribution. */
	#oauthBearerFingerprints: Map<string, Map<number, string[]>> = new Map();
	/** Temporary rate-limit blocks, in memory and persisted. */
	readonly #blocks: CredentialBlocks;
	/** Provider-confirmed Antigravity quota holds, distinct from usage-report predictions. */
	#confirmedAntigravityQuota = new Map<string, number>();
	/** Usage-backed candidate ranking over the blocks and the usage fetch. */
	readonly #ranking: CredentialRanking;
	#rankingStrategyResolver?: (provider: Provider) => CredentialRankingStrategy | undefined;
	#fallbackResolver?: (provider: string) => string | undefined;
	#modelAccountAccessResolver?: (
		provider: string,
		modelId: string,
	) => Readonly<Record<string, ModelAccountAccess>> | undefined;
	#store: AuthCredentialStore;
	#configValueResolver: (config: string) => Promise<string | undefined>;
	/** OAuth token refresh: the single-flight, the cross-process lease and the token endpoint call. */
	readonly #refresher: OAuthRefresher;
	/** Provider usage reports: the cached per-credential fetch, header ingest, history and the fan-out. */
	readonly #usage: UsageReporting;
	#sourceLabel?: string;
	readonly #events = new AuthStorageEvents();
	/** Provider → the account auth death just retired, awaiting the resolve that names its replacement. */
	#pendingFailover: Map<
		string,
		{ from: { credentialId: number; label: string }; reason: CredentialFailoverReason; cause: string; at: number }
	> = new Map();
	/**
	 * End of the window each withheld notice announced, keyed by `provider:credentialId:scope`. A mark
	 * inside an announced window that is still open extends it and announces nothing, so one exhausted
	 * window is announced once however many retries, turns and failing request layers re-enter it, and
	 * however far each one moves its end. A mark after the window closed is the NEXT exhaustion and is
	 * announced again. A refused model's window never closes.
	 */
	#withheldNotices: Map<string, number> = new Map();
	/**
	 * Exhaustion-driven movement between accounts, off unless a host opts in.
	 *
	 * {@link AuthStorageOptions.loadBalancing} has documented this as defaulting to off since it
	 * was added; the field said `true`, so every embedder that did not pass the option got account
	 * movement it never asked for, and the one host that does pass it masked the disagreement.
	 */
	#loadBalancing: boolean | (() => boolean) = false;
	/**
	 * Credential ids whose grant this process watched fail authentication, as opposed to run out of
	 * quota. Deliberately in memory and deliberately not persisted: the mark exists to stop an
	 * explicit choice from pinning traffic to an account that cannot authenticate at all, and after
	 * a restart that account deserves exactly one more attempt — the provider re-marks it in a single
	 * request if the grant really is gone, and a re-login or a lifted hold retires it.
	 *
	 * A quota hold is never recorded here. That distinction is the whole point: a hold is our own
	 * prediction about a window and must never displace an explicitly chosen account, while a dead
	 * grant is the provider's verdict and has to move the request or the session cannot proceed.
	 */
	#authDeadCredentials: Set<number> = new Set();
	#oauthRefreshInFlight: Map<number, Promise<AuthCredentialSnapshotEntry>> = new Map();
	#closed = false;
	#neonGrant: string | undefined;
	#neonLoginEpoch = 0;

	constructor(store: AuthCredentialStore, options: AuthStorageOptions = {}) {
		this.#store = store;
		this.#configValueResolver = options.configValueResolver ?? defaultConfigValueResolver;
		this.#rankingStrategyResolver = options.rankingStrategyResolver ?? resolveDefaultRankingStrategy;
		if (options.loadBalancing !== undefined) this.#loadBalancing = options.loadBalancing;
		if (options.onCredentialFailover) {
			// Permanent for this AuthStorage's lifetime; the unsubscribe handle is discarded.
			this.onCredentialFailover(options.onCredentialFailover);
		}
		if (options.onUsageLimitWithheld) {
			// Permanent for this AuthStorage's lifetime, exactly like the failover subscription above.
			this.onUsageLimitWithheld(options.onUsageLimitWithheld);
		}
		this.#usage = new UsageReporting(
			this.#store,
			{
				storedCredentials: provider => this.#getStoredCredentials(provider),
				dedupedStoredCredentials: provider => {
					const entries = this.#getStoredCredentials(provider);
					if (entries.length === 0) return entries;
					const deduped = this.#pruneDuplicateStoredCredentials(provider, entries);
					if (deduped.length !== entries.length) this.#setStoredCredentials(provider, deduped);
					return deduped;
				},
				storedProviders: () => this.#data.keys(),
				runtimeApiKey: provider => this.#runtimeOverrides.get(provider),
				routedCredentialIndex: (provider, sessionId) => this.#routedCredential(provider, sessionId)?.index,
				activeOAuthCredential: (provider, sessionId) => this.#resolveActiveOAuthCredential(provider, sessionId),
				refreshOAuthCredential: (provider, credential, credentialId, signal) =>
					this.#refresher.refreshOAuthCredential(provider, credential, credentialId, signal),
				persistRefreshedUsageCredential: (provider, previous, next, credentialId) =>
					this.#persistRefreshedUsageCredential(provider, previous, next, credentialId),
				disableCredentialIfMatches: (provider, credentialId, expected, cause) => {
					const index = this.#getStoredCredentials(provider).findIndex(entry => entry.id === credentialId);
					return index !== -1 && this.#tryDisableCredentialAtIfMatches(provider, index, expected, cause);
				},
				reconcileCodexUsageBlock: (request, report) => this.#reconcileCodexUsageBlock(request, report),
				reconcileCodexUsageBlocksFromReports: reports => this.#reconcileCodexUsageBlocksFromReports(reports),
				resolveConfigValue: config => this.#configValueResolver(config),
				markAuthDead: credentialId => {
					this.#authDeadCredentials.add(credentialId);
				},
			},
			options,
		);
		this.#routing = new CredentialRouting(
			this.#store,
			provider => this.#getStoredCredentials(provider),
			() => this.isLoadBalancingEnabled(),
		);
		this.#blocks = new CredentialBlocks(
			this.#store,
			provider => this.#getStoredCredentials(provider),
			provider => this.#usage.invalidateProvider(provider),
		);
		this.#ranking = new CredentialRanking(this.#blocks, this.#usage);
		// Opportunistic hygiene, once per AuthStorage lifetime: drop expired
		// cache rows (24h last-good retention). A cheap indexed DELETE;
		// failures must never block construction.
		try {
			this.#store.cleanExpiredCache();
		} catch {
			// Best-effort.
		}
		try {
			this.#store.cleanExpiredCredentialBlocks?.(Date.now());
		} catch {
			// Best-effort.
		}
		this.#refresher = new OAuthRefresher(this.#store, options.refreshOAuthCredential, (provider, id, credential) => {
			this.#persistRefreshedCredentialById(provider, id, credential);
		});
		this.#sourceLabel = options.sourceLabel;
		if (options.onCredentialDisabled) {
			// Constructor-registered subscribers are permanent for this AuthStorage's lifetime;
			// the unsubscribe handle is intentionally discarded.
			this.onCredentialDisabled(options.onCredentialDisabled);
		}
	}

	/**
	 * Create an AuthStorage instance backed by a AuthCredentialStore.
	 * Convenience factory for standalone use (e.g., pi-ai CLI).
	 * @param dbPath - Path to SQLite database
	 */
	static async create(dbPath: string, options: AuthStorageOptions = {}): Promise<AuthStorage> {
		const store = await SqliteAuthCredentialStore.open(dbPath);
		return new AuthStorage(store, options);
	}

	/**
	 * Close the underlying credential store.
	 *
	 * After calling this, the instance must not be reused.
	 */
	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#clearNeonGrant();
		this.#store.close();
	}

	getGeneration(): number {
		return this.#events.generation;
	}

	onGenerationChanged(listener: (generation: number) => void): () => void {
		return this.#events.onGenerationChanged(listener);
	}

	offGenerationChanged(listener: (generation: number) => void): void {
		this.#events.offGenerationChanged(listener);
	}

	/**
	 * Subscribe to {@link CredentialDisabledEvent}s. Multiple subscribers are supported and
	 * each fires for every disable event; subscribers are invoked in registration order with
	 * exceptions and async rejections isolated per-listener so a misbehaving subscriber
	 * cannot break the disable path or starve the rest of the chain.
	 *
	 * If `credential_disabled` events were emitted while no listener was subscribed, they are
	 * replayed (in insertion order) to the listener that triggers the empty→non-empty
	 * transition. The drain is one-shot — listeners that subscribe after that no longer see
	 * past events.
	 *
	 * Returns an unsubscribe function. The function is idempotent: calling it more than once
	 * is a no-op. After every subscriber has unsubscribed, subsequent disable events buffer
	 * again until the next subscribe.
	 *
	 * @param listener Callback invoked with each disable event. May be sync or async.
	 * @returns A function that removes this listener from the subscriber set.
	 */
	onCredentialDisabled(listener: (event: CredentialDisabledEvent) => void | Promise<void>): () => void {
		return this.#events.onCredentialDisabled(listener);
	}

	/**
	 * Subscribe to auth-death failover notices. Returns an unsubscribe handle.
	 *
	 * Listener faults are isolated exactly as they are for disable events: a subscriber that
	 * throws must not break the rotation that is trying to keep the request alive.
	 */
	onCredentialFailover(listener: (event: CredentialFailoverEvent) => void | Promise<void>): () => void {
		return this.#events.onCredentialFailover(listener);
	}

	/**
	 * Subscribe to withheld-quota notices (quota exhausted, siblings idle, balancing off).
	 * Returns an unsubscribe handle. Listener faults are isolated like every other notice here.
	 */
	onUsageLimitWithheld(listener: (event: UsageLimitWithheldEvent) => void | Promise<void>): () => void {
		return this.#events.onUsageLimitWithheld(listener);
	}

	/**
	 * The label a notice uses for an account: the operator's own name for it when they set one,
	 * else the identity the account list shows, else the row id. Never a token or a secret.
	 */
	#accountNoticeLabel(provider: string, credentialId: number): string {
		const named = this.getAccountName(provider, credentialId);
		if (named) return named;
		const row = this.#getStoredCredentials(provider).find(entry => entry.id === credentialId);
		if (!row) return `#${credentialId}`;
		if (row.credential.type === "oauth") {
			const email = normalizeStoredEmail(row.credential.email);
			if (email) return email;
			const accountId = normalizeStoredAccountId(row.credential.accountId);
			if (accountId) return accountId;
		}
		return `#${credentialId}`;
	}

	/** Whether exhaustion-driven movement between accounts is allowed right now. */
	isLoadBalancingEnabled(): boolean {
		const setting = this.#loadBalancing;
		return typeof setting === "function" ? setting() : setting;
	}

	/**
	 * Set a runtime API key override (not persisted to disk).
	 * Used for CLI --api-key flag.
	 */
	setRuntimeApiKey(provider: string, apiKey: string): void {
		this.#runtimeOverrides.set(provider, apiKey);
	}

	/**
	 * Remove a runtime API key override.
	 */
	removeRuntimeApiKey(provider: string): void {
		this.#runtimeOverrides.delete(provider);
	}

	/**
	 * Register a per-provider API key sourced from user configuration
	 * (e.g. `models.yml` `providers.<name>.apiKey`). Higher priority than
	 * stored credentials and OAuth tokens — when the user pins a key in
	 * config, that key is what authenticates outbound requests, regardless
	 * of whatever the broker happens to have loaded for that provider.
	 *
	 * Lower priority than {@link setRuntimeApiKey} so a CLI `--api-key`
	 * still wins for the duration of a single invocation.
	 */
	setConfigApiKey(provider: string, apiKey: string, options?: { fallback?: boolean }): void {
		if (options?.fallback) {
			this.#configOverrides.delete(provider);
			this.#configFallbacks.set(provider, apiKey);
		} else {
			this.#configFallbacks.delete(provider);
			this.#configOverrides.set(provider, apiKey);
		}
	}

	/**
	 * Remove a single config-sourced API key override.
	 */
	removeConfigApiKey(provider: string): void {
		this.#configOverrides.delete(provider);
		this.#configFallbacks.delete(provider);
	}

	/**
	 * Drop every config-sourced API key. Called by `ModelRegistry` before
	 * re-parsing `models.yml` so removed entries actually disappear.
	 */
	clearConfigApiKeys(): void {
		this.#configOverrides.clear();
		this.#configFallbacks.clear();
	}

	/**
	 * True when a runtime key (`--api-key`) or a configured key (`models.yml`) authenticates `provider`
	 * in place of its stored logins and environment token.
	 */
	hasApiKeyOverride(provider: string): boolean {
		return this.#runtimeOverrides.has(provider) || this.#configOverrides.has(provider);
	}

	/**
	 * Set a fallback resolver for API keys not found in storage or env vars.
	 * Used for custom provider keys from models.json.
	 */
	setFallbackResolver(resolver: (provider: string) => string | undefined): void {
		this.#fallbackResolver = resolver;
	}

	/**
	 * Set the lookup of a model's per-account listing ({@link Model.accountAccess}). An account whose
	 * entry states the model is not listed sorts after every account that may use it.
	 */
	setModelAccountAccessResolver(
		resolver: (provider: string, modelId: string) => Readonly<Record<string, ModelAccountAccess>> | undefined,
	): void {
		this.#modelAccountAccessResolver = resolver;
	}

	/**
	 * Reload credentials from storage.
	 */
	async reload(): Promise<void> {
		const records = this.#store.listAuthCredentials();
		const grouped = new Map<string, StoredCredential[]>();
		for (const record of records) {
			const list = grouped.get(record.provider) ?? [];
			list.push({ id: record.id, credential: record.credential });
			grouped.set(record.provider, list);
		}

		const dedupedGrouped = new Map<string, StoredCredential[]>();
		for (const [provider, entries] of grouped.entries()) {
			const deduped = this.#pruneDuplicateStoredCredentials(provider, entries);
			if (deduped.length > 0) {
				dedupedGrouped.set(provider, deduped);
			}
		}

		const removedProviders = new Set(this.#data.keys());
		for (const [provider, entries] of dedupedGrouped) {
			this.#setStoredCredentials(provider, entries);
			removedProviders.delete(provider);
		}
		for (const provider of removedProviders) {
			this.#setStoredCredentials(provider, []);
		}
	}

	/**
	 * Gets cached credentials for a provider.
	 * @param provider - Provider name (e.g., "anthropic", "openai")
	 * @returns Array of stored credentials, empty if none exist
	 */
	#getStoredCredentials(provider: string): StoredCredential[] {
		return this.#data.get(provider) ?? [];
	}

	/**
	 * Updates in-memory credential cache for a provider.
	 * Removes the provider entry entirely if credentials array is empty.
	 * @param provider - Provider name (e.g., "anthropic", "openai")
	 * @param credentials - Array of stored credentials to cache
	 */
	#setStoredCredentials(provider: string, credentials: StoredCredential[]): void {
		const current = this.#data.get(provider) ?? [];
		if (storedCredentialArraysEqual(current, credentials)) return;
		const trackedBearerFingerprints = this.#oauthBearerFingerprints.get(provider);
		if (trackedBearerFingerprints) {
			const activeOAuthIds = new Set(
				credentials.filter(entry => entry.credential.type === "oauth").map(entry => entry.id),
			);
			for (const credentialId of trackedBearerFingerprints.keys()) {
				if (!activeOAuthIds.has(credentialId)) trackedBearerFingerprints.delete(credentialId);
			}
			if (trackedBearerFingerprints.size === 0) this.#oauthBearerFingerprints.delete(provider);
		}
		if (credentials.length === 0) {
			this.#data.delete(provider);
		} else {
			this.#data.set(provider, credentials);
		}
		this.#events.bumpGeneration("credentials");
	}

	#recordOAuthBearerCredentialId(provider: string, bearer: string, credentialId: number | undefined): void {
		if (credentialId === undefined) return;
		const fingerprint = fingerprintOAuthBearer(bearer);
		const byCredentialId = this.#oauthBearerFingerprints.get(provider) ?? new Map<number, string[]>();
		const history = byCredentialId.get(credentialId) ?? [];
		const nextHistory = history.filter(previous => previous !== fingerprint);
		nextHistory.push(fingerprint);
		if (nextHistory.length > OAUTH_BEARER_FINGERPRINT_HISTORY_LIMIT) nextHistory.shift();
		byCredentialId.set(credentialId, nextHistory);
		this.#oauthBearerFingerprints.set(provider, byCredentialId);
	}

	#findOAuthCredentialIdForBearer(provider: string, bearer: string): number | undefined {
		const fingerprint = fingerprintOAuthBearer(bearer);
		for (const [credentialId, history] of this.#oauthBearerFingerprints.get(provider) ?? []) {
			if (history.includes(fingerprint)) return credentialId;
		}
		return undefined;
	}

	#pruneDuplicateStoredCredentials(provider: string, entries: StoredCredential[]): StoredCredential[] {
		const seen = new Set<string>();
		const kept: StoredCredential[] = [];
		const removed: StoredCredential[] = [];
		for (let index = entries.length - 1; index >= 0; index -= 1) {
			const entry = entries[index];
			const credential = entry.credential;
			if (credential.type !== "oauth") {
				kept.push(entry);
				continue;
			}
			const identityKey = resolveOAuthDedupeIdentityKey(provider, credential);
			if (!identityKey) {
				kept.push(entry);
				continue;
			}
			if (seen.has(identityKey)) {
				removed.push(entry);
				continue;
			}
			seen.add(identityKey);
			kept.push(entry);
		}
		if (removed.length > 0) {
			for (const entry of removed) {
				this.#store.deleteAuthCredential(entry.id, "deduplicated duplicate credential");
			}
			this.#resetProviderAssignments(provider);
		}
		return kept.reverse();
	}

	/** Returns all credentials for a provider as an array */
	#getCredentialsForProvider(provider: string): AuthCredential[] {
		return this.#getStoredCredentials(provider).map(entry => entry.credential);
	}

	/**
	 * Returns next index in round-robin sequence for load distribution.
	 * Increments stored counter and wraps at total.
	 */
	#getNextRoundRobinIndex(providerKey: string, total: number): number {
		if (total <= 1) return 0;
		const current = this.#providerRoundRobinIndex.get(providerKey) ?? -1;
		const next = (current + 1) % total;
		this.#providerRoundRobinIndex.set(providerKey, next);
		return next;
	}

	/**
	 * Returns credential indices in priority order for selection.
	 *
	 * With account movement ON: a session starts from a hash of its id (consistent per session) and
	 * a sessionless caller from the round-robin cursor, wrapping so every credential is tried.
	 *
	 * With account movement OFF: storage order, always. The hash and the cursor exist only to
	 * spread work across accounts, which is the move the setting forbids: a session that starts on
	 * whichever account its id hashes to, or a sessionless caller that advances a cursor, has
	 * already been balanced before any block or ranking is consulted. Off means one account per
	 * provider and type serves until the operator chooses another.
	 */
	#getCredentialOrder(providerKey: string, sessionId: string | undefined, total: number): number[] {
		if (total <= 1) return [0];
		if (!this.isLoadBalancingEnabled()) return Array.from({ length: total }, (_, i) => i);
		const start = sessionId ? getHashedIndex(sessionId, total) : this.#getNextRoundRobinIndex(providerKey, total);
		const order: number[] = [];
		for (let i = 0; i < total; i++) {
			order.push((start + i) % total);
		}
		return order;
	}

	/**
	 * When a credential's temporary block expires, or `undefined` if it is not
	 * blocked for the given scope. Resolves the same way the selector does: the
	 * in-memory and persisted copies of both the global and the scoped block are
	 * consulted and the LATEST deadline wins.
	 *
	 * Public because "why is this account being skipped?" is a question the
	 * doctor and status surfaces have to answer, and because the resolution rule
	 * is subtle enough that a second implementation would drift from this one.
	 * `credentialIndex` is the position in {@link listOAuthAccounts}.
	 */
	credentialBlockedUntil(
		provider: string,
		providerKey: string,
		credentialIndex: number,
		blockScope?: string,
	): number | undefined {
		return this.#blocks.getCredentialBlockedUntil(provider, providerKey, credentialIndex, blockScope);
	}

	/** Records which credential was used for a session (for rate-limit switching). */
	#recordSessionCredential(
		provider: string,
		sessionId: string | undefined,
		type: AuthCredential["type"],
		index: number,
	): void {
		const credentialId = this.#getStoredCredentials(provider)[index]?.id;
		// Drained BEFORE the sessionId guard: a sessionless caller still moves accounts, and a
		// notice the operator never sees is the failure this event exists to fix.
		if (credentialId !== undefined) this.#drainPendingFailover(provider, credentialId);
		this.#routing.recordSessionCredential(provider, sessionId, type, index, credentialId);
	}

	/**
	 * Emit the auth-death notice at the moment the move is a FACT, not when it was predicted.
	 *
	 * `rotateSessionCredential` knows the account that died but not the account that will take
	 * over: ranking picks that on the next resolve, and with several healthy siblings a guess
	 * would name the wrong one. So the dying account is parked here and the notice fires from the
	 * resolve that actually served, which is the only place both names are true.
	 *
	 * Landing back on the SAME account (a refresh healed it) drains the entry silently: nothing
	 * moved, so there is nothing to report.
	 */
	#drainPendingFailover(provider: string, servedCredentialId: number): void {
		const pending = this.#pendingFailover.get(provider);
		if (!pending) return;
		this.#pendingFailover.delete(provider);
		if (pending.from.credentialId === servedCredentialId) return;
		// A notice describes the request in flight. If nothing resolved inside the window the
		// rotation was abandoned, and announcing it now would describe a move that never happened.
		if (Date.now() - pending.at > FAILOVER_NOTICE_WINDOW_MS) return;
		this.#events.emitCredentialFailover({
			provider,
			from: pending.from,
			to: { credentialId: servedCredentialId, label: this.#accountNoticeLabel(provider, servedCredentialId) },
			reason: pending.reason,
			cause: pending.cause,
		});
	}

	/**
	 * Route this session's requests for one provider to one specific credential.
	 *
	 * PER PROVIDER, deliberately. Several providers serve one session at the same time
	 * (the main model, agent roles, web search), so there is no single "current
	 * account" to switch: pinning Anthropic must leave the Codex and Gemini routing
	 * exactly as it was. Cross-provider movement is a MODEL choice, not an account one.
	 *
	 * Returns false when `credentialId` is not a live credential of `provider`, so a
	 * caller cannot record a pin that would silently resolve to nothing.
	 */
	pinSessionCredential(provider: string, sessionId: string | undefined, credentialId: number): boolean {
		return this.#routing.pinSessionCredential(provider, sessionId, credentialId);
	}

	/** Forget an explicit account choice; routing returns to its own selection. */
	clearSessionCredentialPin(provider: string, sessionId: string | undefined): void {
		this.#routing.clearSessionCredentialPin(provider, sessionId);
	}

	/** The credential id the user chose for a provider, or undefined when they never chose. */
	selectedProviderCredentialId(provider: string): number | undefined {
		return this.#routing.getSelectedCredential(provider)?.credentialId;
	}

	#codexSelectionIsPreference(provider: string, type: AuthCredential["type"]): boolean {
		return provider === "openai-codex" && type === "oauth" && this.isLoadBalancingEnabled();
	}

	/** Status and peek have no model context. Codex shares quota blocks across models. */
	#codexPreferenceBlockScope(provider: string, type: AuthCredential["type"]): string | undefined {
		if (!this.#codexSelectionIsPreference(provider, type)) return undefined;
		return this.#rankingStrategyResolver?.(provider)?.blockScope?.({});
	}

	/** A balanced Codex turn can use a sibling without changing the provider preference. */
	#routedCredential(provider: string, sessionId: string | undefined): RoutedCredential | undefined {
		const served = this.#codexSelectionIsPreference(provider, "oauth")
			? this.#routing.getStickySessionCredential(provider, sessionId)
			: undefined;
		return served ?? this.#routing.getSessionCredential(provider, sessionId);
	}

	/**
	 * Index of the account explicitly chosen for this provider, when it is of `type`.
	 *
	 * Session pins outrank the provider selection. With Codex OAuth load balancing on, the
	 * provider selection is a preference: it leads only while eligible and does not bypass quota.
	 * Sticky routing is not a choice. It records which account served last.
	 *
	 * A pin naming another credential type answers `undefined` rather than deferring to the global
	 * selection, because the pin is the operative choice and the type asked about simply is not it.
	 *
	 * An account whose grant failed authentication answers `undefined` too. Honouring a choice means
	 * letting the provider decide, and for a revoked grant the provider already has: holding the
	 * request on it would strand the session rather than serve it. A quota hold is the opposite case
	 * and never lands here — see {@link #authDeadCredentials}.
	 */
	#explicitChoiceIndex(
		provider: string,
		sessionId: string | undefined,
		type: AuthCredential["type"],
	): number | undefined {
		const pinned = this.#routing.getSessionCredentialPin(provider, sessionId);
		const chosen =
			pinned ??
			(this.#codexSelectionIsPreference(provider, type) ? undefined : this.#routing.getSelectedCredential(provider));
		if (chosen?.type !== type) return undefined;
		const credentialId = this.#getStoredCredentials(provider)[chosen.index]?.id;
		if (credentialId !== undefined && this.#authDeadCredentials.has(credentialId)) return undefined;
		return chosen.index;
	}

	/**
	 * Index of the account that leads selection for this provider and type before any automatic
	 * ordering: the explicit choice when one exists, else — only while account movement is OFF —
	 * the account this session last used.
	 *
	 * With movement off the sticky record is promoted to the rank of a choice because there is
	 * nothing else that may decide: a hold on that account is a reason to wait, not a reason to
	 * spend a sibling, so it keeps leading while blocked, exactly as a pin does. With movement on
	 * the sticky record stays an observation and the ordering below decides, so this answers only
	 * the explicit choice.
	 *
	 * A sticky account whose grant failed authentication is skipped for the same reason a chosen
	 * one is: the provider has refused it, and holding the request on it would strand the session.
	 */
	#homeIndex(provider: string, sessionId: string | undefined, type: AuthCredential["type"]): number | undefined {
		const chosen = this.#explicitChoiceIndex(provider, sessionId, type);
		if (chosen === undefined && this.#codexSelectionIsPreference(provider, type)) {
			const preferred = this.#routing.getSessionCredential(provider, sessionId);
			const entry = preferred && this.#getStoredCredentials(provider)[preferred.index];
			if (
				preferred?.type === type &&
				entry &&
				!this.#authDeadCredentials.has(entry.id) &&
				this.#credentialUsableNow(provider, entry, preferred.index)
			)
				return preferred.index;
		}
		if (chosen !== undefined || this.isLoadBalancingEnabled()) return chosen;
		const sticky = this.#routing.getStickySessionCredential(provider, sessionId);
		if (sticky?.type !== type) return undefined;
		const credentialId = this.#getStoredCredentials(provider)[sticky.index]?.id;
		if (credentialId === undefined || this.#authDeadCredentials.has(credentialId)) return undefined;
		return sticky.index;
	}

	/**
	 * Choose the account a provider uses.
	 *
	 * When `accounts.loadBalancing` is enabled (true), the choice is session-only: it pins the
	 * account to the current session (`options.sessionId`), leaving global provider selection
	 * empty so other sessions and profiles remain free to balance across accounts. If no session is
	 * provided, no selection is recorded.
	 *
	 * When `accounts.loadBalancing` is disabled (false), the choice is machine-wide: it writes
	 * the global choice to the store so every session and profile defaults to this account.
	 *
	 * PER PROVIDER, deliberately. Several providers serve one session at the same time (the main
	 * model, agent roles, web search), so there is no single "current account" to switch:
	 * choosing an Anthropic account must leave Codex and Gemini exactly as they were.
	 *
	 * The session's sticky routing record is dropped as part of the same call, so the next resolve
	 * re-ranks from the choice instead of reusing whatever served the previous request. Without
	 * that the card would show the newly chosen account while the old one kept serving.
	 *
	 * Returns false when `credentialId` is not a live credential of `provider`, so a caller cannot
	 * record a choice that would resolve to nothing.
	 */
	selectProviderCredential(provider: string, credentialId: number, options?: { sessionId?: string }): boolean {
		return this.#routing.selectProviderCredential(provider, credentialId, options?.sessionId);
	}

	/** Forget the global choice for a provider; routing returns to its own selection. */
	clearProviderSelection(provider: string, options?: { sessionId?: string }): void {
		this.#routing.clearProviderSelection(provider, options?.sessionId);
	}

	/**
	 * What this session is routed to for one provider, and whether that matches what the
	 * user asked for.
	 *
	 * `selectedCredentialId` is the user's choice; `activeCredentialId` is what will actually
	 * serve the next request. They differ when the pinned account is blocked or was rotated
	 * away from, and reporting that difference is the whole reason this returns both:
	 * showing only the active account would present a rate-limit rotation as if the user
	 * had chosen it, and showing only the pin would claim an account is serving traffic
	 * that is not.
	 */
	sessionCredentialRouting(provider: string, sessionId: string | undefined): SessionCredentialRouting | undefined {
		// No `!sessionId` early return: `selectedCredentialId` now reports the GLOBAL selection when
		// no session pin exists, and that fact is true with or without a session. Bailing here left
		// every sessionless surface — a one-shot CLI, the account card built for a test — unable to
		// see which account the user chose.
		const stored = this.#getStoredCredentials(provider);
		if (stored.length === 0) return undefined;
		const routing: SessionCredentialRouting = { provider };
		const sessionPin = this.#routing.getSessionCredentialPin(provider, sessionId);
		const pin = sessionPin ?? this.#routing.getSelectedCredential(provider);
		// The LAST-USED record, never `getSessionCredential`: that one answers with the pin,
		// so asking it here made `activeCredentialId` a copy of `selectedCredentialId` and the
		// divergence this method exists to report could never be observed.
		const sticky = this.#routing.getStickySessionCredential(provider, sessionId);
		const stickyEntry = sticky ? stored[sticky.index] : undefined;
		if (pin) {
			routing.selectedCredentialId = pin.credentialId;
			// `${provider}:${type}`, the same composite `getProviderTypeKey` builds. Passing the
			// bare credential type looked plausible and silently matched no block row at all, so
			// a blocked pin reported itself as healthy.
			const blockedUntil = this.credentialBlockedUntil(
				provider,
				getProviderTypeKey(provider, stored[pin.index]!.credential.type),
				pin.index,
				this.#codexPreferenceBlockScope(provider, pin.type),
			);
			if (blockedUntil !== undefined) routing.selectedBlockedUntilMs = blockedUntil;
			const soft = sessionPin === undefined && this.#codexSelectionIsPreference(provider, pin.type);
			if (!this.#authDeadCredentials.has(pin.credentialId) && (!soft || blockedUntil === undefined)) {
				if (soft && sticky?.index !== pin.index) routing.activeIsPrediction = true;
				routing.activeCredentialId = pin.credentialId;
				return routing;
			}
		}
		// A sticky record is an OBSERVATION and outranks a prediction, but only while the credential
		// it names can still serve: a blocked one answers "where your traffic went", not "where the
		// next request goes", and those are different questions on a card that only asks the second.
		// With account movement off the two questions have one answer: nothing may move the session
		// off the account it used, so a blocked sticky account IS what serves next, and it waits.
		if (
			sticky &&
			stickyEntry &&
			(!this.isLoadBalancingEnabled() || this.#credentialUsableNow(provider, stickyEntry, sticky.index)) &&
			!this.#authDeadCredentials.has(stickyEntry.id)
		) {
			routing.activeCredentialId = stickyEntry.id;
			return routing;
		}
		const predicted = this.#predictNextCredentialId(provider, sessionId);
		if (predicted !== undefined) {
			routing.activeCredentialId = predicted;
			routing.activeIsPrediction = true;
			return routing;
		}
		// The cascade recognised no credential type here, which leaves the last-used one as the only
		// account with any claim on the next request, blocked or not.
		if (stickyEntry) routing.activeCredentialId = stickyEntry.id;
		return routing;
	}

	/** Whether one stored credential is free of a live rate-limit block right now. */
	#credentialUsableNow(provider: string, entry: StoredCredential, index: number): boolean {
		const type = entry.credential.type;
		const providerKey = getProviderTypeKey(provider, type);
		return (
			this.credentialBlockedUntil(provider, providerKey, index, this.#codexPreferenceBlockScope(provider, type)) ===
			undefined
		);
	}

	/**
	 * Which credential the next request for this provider would pick, WITHOUT moving anything.
	 *
	 * PURE BY CONSTRUCTION, and that is the whole difficulty. The real selector reaches
	 * `#getCredentialOrder`, which calls `#getNextRoundRobinIndex` for a sessionless caller and
	 * ADVANCES the stored cursor as it answers. Predicting through it would mean that merely
	 * looking at the account list, or rendering a status chip on a repaint, moved the next request
	 * onto a different account: a display that changes the thing it reports. This reproduces the
	 * same arithmetic and stores nothing, so a hundred renders predict the same account and the
	 * request that eventually goes out is the one that advances the cursor.
	 *
	 * Covers the deterministic half of selection: the credential-type cascade (a login before a
	 * stored key, as `#resolveProviderApiKey` does it), session stickiness, and rate-limit ordering
	 * through {@link #orderByBlockAvailability}. It does NOT run an async usage-ranking strategy or
	 * a refresh, so a provider that ranks by remaining quota can still land elsewhere. Callers mark
	 * the answer as a prediction for exactly that reason.
	 */
	#predictNextCredentialId(provider: string, sessionId: string | undefined): number | undefined {
		const stored = this.#getStoredCredentials(provider);
		if (stored.length === 0) return undefined;
		// The answer when every account of every type has been refused. A surface asking this question
		// needs a name for the next request whatever state the accounts are in, and reporting nothing
		// would read as "no accounts" on a provider that has several.
		let refused: number | undefined;
		for (const type of ["oauth", "api_key"] as const) {
			const candidates = stored
				.map((entry, index) => ({ entry, index }))
				.filter(candidate => candidate.entry.credential.type === type);
			if (candidates.length === 0) continue;
			const providerKey = getProviderTypeKey(provider, type);
			// The same arithmetic `#getCredentialOrder` runs, without advancing the cursor. With
			// movement off there is no arithmetic: storage order, as the selector uses.
			const start = !this.isLoadBalancingEnabled()
				? 0
				: sessionId
					? getHashedIndex(sessionId, candidates.length)
					: ((((this.#providerRoundRobinIndex.get(providerKey) ?? -1) + 1) % candidates.length) +
							candidates.length) %
						candidates.length;
			const rotated = candidates.map((_, offset) => candidates[(start + offset) % candidates.length]!);
			// No choice promotion here, and none is missing: `sessionCredentialRouting` answers with the
			// explicit choice (pin, else provider selection) and returns before it ever asks for a
			// prediction, so every path that reaches this line has no live choice to promote.
			const ordered = this.#orderByBlockAvailability(
				provider,
				providerKey,
				rotated,
				this.#codexPreferenceBlockScope(provider, type),
			);
			// A grant the provider REFUSED is not a candidate, and a block is not the same fact: a hold
			// is this product's prediction about a working account, while a refusal is the provider's
			// verdict about the grant itself. Availability ordering only knows about holds, so a dead
			// account sorted first and every surface reading this answered with it — the account card
			// naming a revoked grant as what serves next, and the first request of a session going to
			// the one account already known to refuse it. A type whose every candidate was refused is
			// skipped in favour of the next type, which is what the real cascade does when an OAuth
			// resolve fails and a stored key is sitting behind it.
			const chosen = ordered.find(candidate => !this.#authDeadCredentials.has(candidate.entry.id));
			if (chosen) return chosen.entry.id;
			refused ??= ordered[0]?.entry.id;
		}
		return refused;
	}

	/**
	 * The name a user gave one account, or undefined when they never set one.
	 *
	 * A missing name is NOT an error and must not be papered over with a provider label:
	 * callers fall back to the account's own identity (email, then org, then account id)
	 * so the row always says WHICH account it is, and the absence of a name stays visible
	 * as an invitation to set one.
	 */
	getAccountName(provider: string, credentialId: number): string | undefined {
		const read = this.#store.getAccountName;
		if (!read) return undefined;
		const row = this.#getStoredCredentials(provider).find(entry => entry.id === credentialId);
		if (!row) return undefined;
		return read.call(this.#store, resolveAccountNameIdentity(provider, row));
	}

	/**
	 * Name an account, or clear the name with an empty string.
	 *
	 * Writes to the names table, never to `auth_credentials`, so renaming an account
	 * cannot rewrite, reorder or truncate the token bytes it is named after. That is the
	 * property worth having: a rename is the one credential operation a user will do
	 * casually and repeatedly, and it must be incapable of costing them a login.
	 *
	 * Returns false when the store keeps no names (the remote broker) or the credential is
	 * unknown, so the caller can tell the user instead of reporting a save that did not happen.
	 */
	setAccountName(provider: string, credentialId: number, name: string): boolean {
		const row = this.#getStoredCredentials(provider).find(entry => entry.id === credentialId);
		if (!row) return false;
		const identity = resolveAccountNameIdentity(provider, row);
		const trimmed = name.trim();
		if (trimmed.length === 0) {
			const remove = this.#store.deleteAccountName;
			if (!remove) return false;
			remove.call(this.#store, identity);
			return true;
		}
		const write = this.#store.setAccountName;
		if (!write) return false;
		write.call(this.#store, identity, trimmed);
		return true;
	}

	/**
	 * Selects a credential of the specified type for a provider.
	 * Returns both the credential and its index in the original array (for updates/removal).
	 * Uses deterministic hashing for session stickiness and skips blocked credentials when possible.
	 */
	#selectCredentialByType<T extends AuthCredential["type"]>(
		provider: string,
		type: T,
		sessionId?: string,
		filter?: (credential: AuthCredential) => boolean,
	): { credential: Extract<AuthCredential, { type: T }>; index: number } | undefined {
		const credentials = this.#getCredentialsForProvider(provider)
			.map((credential, index) => ({ credential, index }))
			.filter(
				(
					entry,
				): entry is {
					credential: Extract<AuthCredential, { type: T }>;
					index: number;
				} => {
					if (entry.credential.type !== type) return false;
					return filter?.(entry.credential) ?? true;
				},
			);

		if (credentials.length === 0) return undefined;
		if (credentials.length === 1) return credentials[0];

		const providerKey = getProviderTypeKey(provider, type);
		const order = this.#getCredentialOrder(providerKey, sessionId, credentials.length);
		const ordered = leadWithChosenAccount(
			this.#orderByBlockAvailability(
				provider,
				providerKey,
				order.map(idx => credentials[idx]),
				this.#codexPreferenceBlockScope(provider, type),
			),
			this.#homeIndex(provider, sessionId, type),
		);
		return ordered[0] ?? credentials[order[0]];
	}

	/**
	 * Order credential candidates so a usable account always precedes a blocked
	 * one, and blocked accounts precede each other by how soon they free up.
	 *
	 * Selection used to answer a single yes/no question — "is this one blocked?"
	 * — and fall back to the round-robin head when every answer was yes. Every
	 * answer IS yes whenever a provider-wide quota wall marks each account as its
	 * turn comes round, and the round-robin head is then whichever account
	 * happens to sort first, routinely the one just marked with the LONGEST
	 * window. Handing that one back means the next request is guaranteed to fail
	 * the same way, which is the immediate-repeat signature in the error
	 * telemetry. The soonest-unblocking account is the only choice where the wait
	 * has a defined end, and by the time the caller's backoff elapses it may
	 * already be usable.
	 *
	 * Unblocked candidates keep their incoming order, so session stickiness and
	 * round-robin fairness are untouched whenever any account is actually usable.
	 *
	 * An explicit choice is NOT handled here. Availability ordering has one job, deciding among
	 * accounts nobody named, and every path that feeds it promotes the choice afterwards:
	 * `leadWithChosenAccount` on the prediction and by-type paths, the lead insert in
	 * `#resolveOAuthSelection` (which also weighs a session preference and a plan requirement), and
	 * `#selectApiKeyCredential`, which returns the chosen entry outright. A second exemption inside
	 * the sort was one more owner of that rule which no behaviour could distinguish from its absence.
	 *
	 * With account movement OFF the incoming order is kept, except that a grant the provider REFUSED
	 * sorts last. Sorting a usable sibling ahead of a blocked account IS the move the setting
	 * forbids; the block is still recorded (so the account list can say when the window returns)
	 * and the caller waits for it. A refusal is a different fact: the provider's verdict on the
	 * grant itself, which no wait will lift, so an account behind it is the only one that can serve.
	 */
	#orderByBlockAvailability<C extends { index: number }>(
		provider: string,
		providerKey: string,
		candidates: readonly (C | undefined)[],
		blockScope?: string,
	): C[] {
		const present = candidates.filter((candidate): candidate is C => candidate !== undefined);
		if (!this.isLoadBalancingEnabled()) {
			const stored = this.#getStoredCredentials(provider);
			const refused = (candidate: C): boolean => {
				const id = stored[candidate.index]?.id;
				return id !== undefined && this.#authDeadCredentials.has(id);
			};
			return [...present.filter(candidate => !refused(candidate)), ...present.filter(refused)];
		}
		return present
			.map((candidate, position) => ({
				candidate,
				position,
				// `0` sorts every usable account ahead of every blocked one, and a real expiry is a
				// future epoch, so the two ranges cannot collide.
				blockedUntil:
					this.#blocks.getCredentialBlockedUntil(provider, providerKey, candidate.index, blockScope) ?? 0,
			}))
			.sort((left, right) =>
				left.blockedUntil === right.blockedUntil
					? left.position - right.position
					: left.blockedUntil - right.blockedUntil,
			)
			.map(entry => entry.candidate);
	}

	async #selectApiKeyCredential(
		provider: string,
		sessionId: string | undefined,
		options: AuthApiKeyOptions | undefined,
		filter?: (credential: ApiKeyCredential) => boolean,
	): Promise<ApiKeySelection | undefined> {
		const credentials = this.#getCredentialsForProvider(provider)
			.map((credential, index) => ({ credential, index }))
			.filter((entry): entry is ApiKeySelection => {
				if (entry.credential.type !== "api_key") return false;
				return filter?.(entry.credential) ?? true;
			});

		if (credentials.length === 0) return undefined;
		if (credentials.length === 1) return credentials[0];

		const providerKey = getProviderTypeKey(provider, "api_key");
		const order = this.#getCredentialOrder(providerKey, sessionId, credentials.length);
		const fallback = credentials[order[0]];
		const strategy = this.#rankingStrategyResolver?.(provider);
		// An explicitly chosen account is not a candidate in a headroom contest, it is the answer.
		// Ranking exists to choose among accounts nobody named, so it never runs over a live choice —
		// with account movement on as much as off, since the setting governs the product's own
		// initiative and not what a caller may ask for. With movement off the account this session
		// last used has the same standing (see `#homeIndex`).
		const homeIndex = this.#homeIndex(provider, sessionId, "api_key");
		const home = homeIndex === undefined ? undefined : credentials.find(entry => entry.index === homeIndex);
		if (home) return home;
		// A headroom contest is a move by another name: whichever key has the most quota left wins,
		// so the key changes as usage shifts. With movement off it does not run; the first key in
		// storage order serves until the operator chooses another.
		if (!strategy || !this.isLoadBalancingEnabled()) {
			const ordered = this.#orderByBlockAvailability(
				provider,
				providerKey,
				order.map(idx => credentials[idx]),
			);
			return ordered[0] ?? fallback;
		}

		const rankingContext: CredentialRankingContext = {
			modelId: options?.modelId,
		};
		const blockScope = strategy.blockScope?.(rankingContext);
		const candidates = await this.#ranking.rankApiKeySelections({
			providerKey,
			provider,
			order,
			credentials,
			options,
			strategy,
			rankingContext,
			blockScope,
		});
		return candidates[0]?.selection ?? fallback;
	}

	/**
	 * Clears round-robin and session assignment state for a provider.
	 * Called when credentials are added/removed to prevent stale index references.
	 */
	#resetProviderAssignments(provider: string): void {
		for (const key of this.#providerRoundRobinIndex.keys()) {
			if (key.startsWith(`${provider}:`)) {
				this.#providerRoundRobinIndex.delete(key);
			}
		}
		this.#routing.clearProviderSessionCredentials(provider);
		this.#blocks.clearProviderBlocks(provider);
		if (provider === "google-antigravity") {
			this.#confirmedAntigravityQuota.clear();
		}
	}

	/** Updates credential at index in-place (used for OAuth token refresh) */
	#replaceCredentialAt(provider: string, index: number, credential: AuthCredential): void {
		const entries = this.#getStoredCredentials(provider);
		if (index < 0 || index >= entries.length) return;
		const target = entries[index];
		this.#store.updateAuthCredential(target.id, credential);
		// Fresh bytes for this row mean a refresh or a re-login just worked, which retires the
		// auth-death mark: the grant the mark described is not the grant this row now holds, and the
		// an explicit choice of this account becomes honourable again.
		this.#authDeadCredentials.delete(target.id);
		const updated = [...entries];
		updated[index] = { id: target.id, credential };
		this.#setStoredCredentials(provider, updated);
	}

	/**
	 * CAS-style disable used when OAuth refresh definitively fails: only disables
	 * persisted `data` still matches the credential we attempted to refresh.
	 * Returns `false` when a peer rotated the row between our pre-check and the
	 * disable, so the caller can reload and retry instead of clobbering the
	 * freshly-rotated credential.
	 */
	#tryDisableCredentialAtIfMatches(
		provider: string,
		index: number,
		expectedCredential: AuthCredential,
		disabledCause: string,
	): boolean {
		const entries = this.#getStoredCredentials(provider);
		if (index < 0 || index >= entries.length) return false;
		const target = entries[index];
		const serialized = serializeCredential(provider, expectedCredential);
		if (!serialized) return false;
		const disabled = this.#store.tryDisableAuthCredentialIfMatches(target.id, serialized.data, disabledCause);
		if (!disabled) return false;
		const updated = entries.filter((_value, idx) => idx !== index);
		this.#setStoredCredentials(provider, updated);
		this.#resetProviderAssignments(provider);
		this.#events.emitCredentialDisabled({ provider, disabledCause });
		return true;
	}

	/**
	 * Persist a SUCCESSFULLY REFRESHED credential by id, healing a row that a peer
	 * disabled while our refresh was in flight.
	 *
	 * This is the write that closes the "logged out after a rebuild" loop. Two
	 * processes sharing the credential store can refresh the same credential at
	 * once; providers that rotate the refresh token on every use hand one process
	 * the new token and the other an `invalid_grant`, and the loser CAS-disables the
	 * row it still believes is current. The winner then persists a perfectly LIVE
	 * token onto a row flagged disabled, `listAuthCredentials` filters it out, and
	 * the user sees a logout with a working token sitting on disk.
	 *
	 * A successful refresh is proof the grant is alive, so the row is re-enabled as
	 * part of the same write. The guard below is what keeps that from being
	 * dangerous: only a row disabled BY A REFRESH FAILURE may be healed. A row
	 * disabled by a logout, a revocation, or supersession by a newer duplicate stays
	 * disabled, because a successful refresh says nothing about the user's intent to
	 * have that row back. Resurrecting those was a real regression introduced by an
	 * earlier, unconditional version of this heal.
	 *
	 * Returns the row's current index, or -1 when the row is gone or must not be
	 * resurrected.
	 */
	#persistRefreshedCredentialById(provider: string, id: number, credential: AuthCredential): number {
		const readById = this.#store.readAuthCredentialById?.bind(this.#store);
		if (readById) {
			const latest = readById(id);
			// Gone entirely: nothing to heal, and recreating it would resurrect a
			// credential the store no longer has.
			if (!latest) return -1;
			// Disabled for a reason a refresh cannot disprove.
			if (!isRefreshFailureDisableCause(latest.disabledCause)) return -1;
		}

		// Skip a write that would change nothing. The rotation is now committed inside
		// the refresh single-flight (so an aborted caller cannot lose it), and the call
		// site that awaited the same refresh then asks to persist the identical
		// credential. Writing twice is pure redundant IO on the startup path, and it
		// makes every observer of the store see a spurious second update.
		// Prefer the store's own view when it can be read by id; fall back to the
		// in-memory entry, which both the single-flight commit and the call site keep
		// up to date, so stores without a by-id reader still avoid the double write.
		const alreadyStored = readById?.(id);
		const inMemory = this.#getStoredCredentials(provider).find(entry => entry.id === id);
		const unchanged = alreadyStored
			? alreadyStored.disabledCause === null && authCredentialEquals(alreadyStored.credential, credential)
			: inMemory !== undefined && authCredentialEquals(inMemory.credential, credential);

		if (!unchanged) {
			const enabling = this.#store.updateAuthCredentialEnabling?.bind(this.#store);
			if (enabling) enabling(id, credential);
			else this.#store.updateAuthCredential(id, credential);
		}

		// The row may be absent from the in-memory list precisely because it was
		// disabled, so rebuild the entry from the store rather than requiring it to
		// already be present.
		const entries = this.#getStoredCredentials(provider);
		const index = entries.findIndex(entry => entry.id === id);
		if (index === -1) {
			const refreshed = this.#store.listAuthCredentials(provider);
			this.#setStoredCredentials(
				provider,
				refreshed.map(row => ({ id: row.id, credential: row.credential })),
			);
			return this.#getStoredCredentials(provider).findIndex(entry => entry.id === id);
		}
		const updated = [...entries];
		updated[index] = { id, credential };
		this.#setStoredCredentials(provider, updated);
		return index;
	}

	/**
	 * CAS-disable the row with `id`, but only if its persisted credential still
	 * matches `expected` — i.e. no peer/login rotated it while we refreshed.
	 * Addresses the row by id (re-resolved here, then matched on `data` in the
	 * store) so a concurrent reorder can't tear down the wrong credential.
	 */
	#disableCredentialByIdIfMatches(
		provider: string,
		id: number,
		expected: AuthCredential,
		disabledCause: string,
	): boolean {
		const entries = this.#getStoredCredentials(provider);
		const index = entries.findIndex(entry => entry.id === id);
		if (index === -1) return false;
		return this.#tryDisableCredentialAtIfMatches(provider, index, expected, disabledCause);
	}

	/**
	 * Get credential for a provider (first entry if multiple).
	 */
	get(provider: string): AuthCredential | undefined {
		return this.#getCredentialsForProvider(provider)[0];
	}

	/**
	 * Set credential for a provider.
	 */
	async set(provider: string, credential: AuthCredentialEntry): Promise<void> {
		const normalized = Array.isArray(credential) ? credential : [credential];
		const deduped = dedupeOAuthCredentials(provider, normalized);
		const stored = this.#store.replaceAuthCredentialsRemote
			? await this.#store.replaceAuthCredentialsRemote(provider, deduped)
			: this.#store.replaceAuthCredentialsForProvider(provider, deduped);
		this.#setStoredCredentials(
			provider,
			stored.map(record => ({
				id: record.id,
				credential: record.credential,
			})),
		);
		this.#resetProviderAssignments(provider);
	}

	/**
	 * List stored credential rows, optionally filtered by provider.
	 */
	listStoredCredentials(provider?: string): StoredAuthCredential[] {
		if (provider !== undefined) {
			return this.#getStoredCredentials(provider).map(entry => ({
				id: entry.id,
				provider,
				credential: entry.credential,
				disabledCause: null,
			}));
		}
		const rows: StoredAuthCredential[] = [];
		for (const [storedProvider, entries] of this.#data) {
			for (const entry of entries) {
				rows.push({
					id: entry.id,
					provider: storedProvider,
					credential: entry.credential,
					disabledCause: null,
				});
			}
		}
		return rows;
	}

	/**
	 * Refresh one stored OAuth credential under durable row ownership.
	 *
	 * The caller waits at most `refreshTimeoutMs` for the row's lease and the refresh, then takes the
	 * outcome of a transient refresh failure. The refresh itself runs on behind the caller under
	 * {@link OAUTH_REFRESH_FLIGHT_CEILING_MS} and persists a rotation that answers late: the provider
	 * has spent the old refresh token by then, and aborting the request discarded the only copy of
	 * the new one.
	 */
	async refreshStoredOAuthCredential<T extends OAuthCredential = OAuthCredential>(
		provider: string,
		options: StoredOAuthRefreshOptions<T>,
	): Promise<StoredOAuthRefreshResult<T>> {
		const refreshSkewMs = options.refreshSkewMs ?? OAUTH_REFRESH_SKEW_MS;
		const hasDurableLease =
			!!this.#store.tryAcquireCredentialRefreshLease &&
			!!this.#store.getCredentialRefreshLeaseExpiresAt &&
			!!this.#store.releaseCredentialRefreshLease &&
			!!this.#store.renewCredentialRefreshLease;
		const owner = crypto.randomUUID();
		const callerDeadline = Date.now() + (options.refreshTimeoutMs ?? OAUTH_REFRESH_CALLER_WAIT_MS);
		const keepsCredential = (error: unknown): boolean =>
			typeof options.keepCredentialOnRefreshFailure === "function"
				? options.keepCredentialOnRefreshFailure(error)
				: options.keepCredentialOnRefreshFailure === true;
		// The caller stops waiting; what it gets is what a transient refresh failure gets.
		const giveUp = (current: T): StoredOAuthRefreshResult<T> => {
			const error = new AIError.OAuthError(`OAuth token refresh timed out for provider: ${provider}`, {
				kind: "timeout",
				provider,
			});
			options.onRefreshFailure?.(error);
			if (keepsCredential(error)) return { credential: current, refreshed: false, removed: false };
			throw error;
		};
		let leasedCredentialId: number | undefined;
		// One re-read of the provider's rows, settled early when there is nothing to refresh. Read
		// before the lease is taken and again after it, since a peer may rotate the row in between.
		const readRefreshCandidate = ():
			| { settled: StoredOAuthRefreshResult<T> }
			| {
					settled?: undefined;
					rows: StoredAuthCredential[];
					row: StoredAuthCredential;
					current: T;
			  } => {
			const rows = this.#store.listAuthCredentials(provider);
			this.#setStoredCredentials(
				provider,
				rows.map(row => ({ id: row.id, credential: row.credential })),
			);
			const row = rows.find(entry => entry.credential.type === "oauth");
			if (row?.credential.type !== "oauth") {
				return {
					settled: { credential: undefined, refreshed: false, removed: false },
				};
			}
			const current = options.credentialFromRow(row.credential);
			if (!current) {
				return {
					settled: { credential: undefined, refreshed: false, removed: false },
				};
			}
			if (options.observedCredential && !authCredentialEquals(current, options.observedCredential)) {
				return {
					settled: { credential: current, refreshed: false, removed: false },
				};
			}
			if (!options.forceRefresh && Date.now() + refreshSkewMs < current.expires) {
				return {
					settled: { credential: current, refreshed: false, removed: false },
				};
			}
			if (options.canRefresh && !options.canRefresh(current)) {
				return {
					settled: { credential: current, refreshed: false, removed: false },
				};
			}
			return { rows, row, current };
		};

		while (hasDurableLease) {
			if (options.signal?.aborted) throw new AIError.RequestAbortError("OAuth refresh ownership aborted by caller");
			const candidate = readRefreshCandidate();
			if (candidate.settled !== undefined) return candidate.settled;
			const { row } = candidate;
			if (this.#store.tryAcquireCredentialRefreshLease?.(row.id, owner, Date.now() + OAUTH_REFRESH_LEASE_TTL_MS)) {
				leasedCredentialId = row.id;
				break;
			}
			const leaseExpiresAt = this.#store.getCredentialRefreshLeaseExpiresAt?.(row.id);
			const remainingMs = callerDeadline - Date.now();
			if (remainingMs <= 0) return giveUp(candidate.current);
			const waitMs =
				leaseExpiresAt === undefined
					? OAUTH_REFRESH_LEASE_POLL_MS
					: clamp(leaseExpiresAt - Date.now(), OAUTH_REFRESH_LEASE_POLL_MS, 250);
			await raceWithSignal(
				Bun.sleep(Math.min(waitMs, remainingMs)),
				options.signal,
				"OAuth refresh ownership wait aborted by caller",
			);
		}

		// Set before the first await below, so a caller that stops waiting knows what it holds.
		let attempted: T | undefined;
		let callerLeft = false;
		const work = (async (): Promise<StoredOAuthRefreshResult<T>> => {
			try {
				const candidate = readRefreshCandidate();
				if (candidate.settled !== undefined) return candidate.settled;
				const { row, current } = candidate;
				attempted = current;
				const serialized = serializeCredential(provider, current);
				if (!serialized) return { credential: current, refreshed: false, removed: false };

				const refreshAbort = new AbortController();
				const refreshTimeout = setTimeout(() => {
					refreshAbort.abort(
						new AIError.OAuthError(`OAuth token refresh timed out for provider: ${provider}`, {
							kind: "timeout",
							provider,
						}),
					);
				}, OAUTH_REFRESH_FLIGHT_CEILING_MS);

				// Either the rotated credentials, or a finished answer the failure handling
				// below produced (a disabled row, a kept credential, a re-read). The refresh
				// runs inside the shared lease-renewal helper, so the union is what crosses
				// that boundary before this function can return.
				type RefreshStep =
					| { kind: "refreshed"; credentials: OAuthCredentials }
					| { kind: "done"; result: StoredOAuthRefreshResult<T> };
				let step: RefreshStep;
				let leaseRenewalError: unknown;
				try {
					({ result: step, ownershipLost: leaseRenewalError } =
						await this.#refresher.withRefreshLeaseRenewal<RefreshStep>(leasedCredentialId, owner, async () => {
							try {
								return { kind: "refreshed", credentials: await options.refresh(current, refreshAbort.signal) };
							} catch (error) {
								if (options.isDefinitiveFailure?.(error)) {
									const disabledCause =
										options.disabledCause?.(error) ?? `oauth refresh failed: ${String(error)}`;
									const disabled = this.#store.tryDisableAuthCredentialIfMatches(
										row.id,
										serialized.data,
										disabledCause,
										leasedCredentialId !== undefined ? { owner, nowMs: Date.now() } : undefined,
									);
									if (disabled) {
										this.#setStoredCredentials(
											provider,
											this.#getStoredCredentials(provider).filter(entry => entry.id !== row.id),
										);
										this.#resetProviderAssignments(provider);
										this.#events.emitCredentialDisabled({ provider, disabledCause });
										return {
											kind: "done",
											result: { credential: undefined, refreshed: false, removed: true },
										};
									}
									await this.reload();
									const latest = this.get(provider);
									return {
										kind: "done",
										result: {
											credential: latest?.type === "oauth" ? options.credentialFromRow(latest) : undefined,
											refreshed: false,
											removed: false,
										},
									};
								}
								// A caller that stopped waiting was already told this refresh did not complete.
								if (callerLeft) throw error;
								options.onRefreshFailure?.(error);
								if (keepsCredential(error)) {
									return { kind: "done", result: { credential: current, refreshed: false, removed: false } };
								}
								throw error;
							}
						}));
				} finally {
					clearTimeout(refreshTimeout);
				}
				if (step.kind === "done") return step.result;
				const refreshed = step.credentials;
				// Losing the lease AFTER a successful refresh must NOT discard the rotation.
				// The provider has already invalidated the old token, so throwing here would
				// leave a dead token on disk and log the user out on the next run — the exact
				// failure the lease exists to prevent. Instead, drop the lease fence from the
				// persist and rely on the data CAS below, which still refuses to overwrite a
				// row a peer has moved forward.
				const lostLeaseOwnership = leaseRenewalError !== undefined;
				if (lostLeaseOwnership) {
					logger.warn("OAuth refresh lease lost mid-rotation; persisting on the data CAS alone", {
						provider,
						credentialId: row.id,
					});
				}
				const persistLease =
					leasedCredentialId !== undefined && !lostLeaseOwnership ? { owner, nowMs: Date.now() } : undefined;

				const merged: T = options.mergeRefreshedCredential
					? options.mergeRefreshedCredential(current, refreshed)
					: {
							...current,
							access: refreshed.access,
							refresh: refreshed.refresh,
							expires: refreshed.expires,
							accountId: refreshed.accountId ?? current.accountId,
							email: refreshed.email ?? current.email,
							projectId: refreshed.projectId ?? current.projectId,
							enterpriseUrl: refreshed.enterpriseUrl ?? current.enterpriseUrl,
							apiEndpoint: refreshed.apiEndpoint ?? current.apiEndpoint,
							orgId: refreshed.orgId ?? current.orgId,
							orgName: refreshed.orgName ?? current.orgName,
						};
				if (this.#store.tryUpdateAuthCredentialIfMatches) {
					if (!this.#store.tryUpdateAuthCredentialIfMatches(row.id, serialized.data, merged, persistLease)) {
						await this.reload();
						const latest = this.get(provider);
						return {
							credential: latest?.type === "oauth" ? options.credentialFromRow(latest) : undefined,
							refreshed: false,
							removed: false,
						};
					}
				} else {
					this.#store.updateAuthCredential(row.id, merged);
				}
				// The in-memory rows as they are now, not as they were read: a late rotation lands
				// after other rows of this provider may have changed.
				this.#setStoredCredentials(
					provider,
					this.#getStoredCredentials(provider).map(entry =>
						entry.id === row.id ? { id: entry.id, credential: merged } : entry,
					),
				);
				return { credential: merged, refreshed: true, removed: false };
			} finally {
				if (leasedCredentialId !== undefined) {
					this.#store.releaseCredentialRefreshLease?.(leasedCredentialId, owner);
				}
			}
		})();

		const callerWait = Promise.withResolvers<undefined>();
		const callerTimer = setTimeout(() => callerWait.resolve(undefined), Math.max(0, callerDeadline - Date.now()));
		let finished: StoredOAuthRefreshResult<T> | undefined;
		try {
			finished = await Promise.race([work, callerWait.promise]);
		} finally {
			clearTimeout(callerTimer);
		}
		if (finished !== undefined) return finished;
		callerLeft = true;
		work.catch(error => {
			logger.warn("OAuth refresh that outlived its caller failed", { provider, error: String(error) });
		});
		if (attempted === undefined)
			throw new AIError.OAuthError(`OAuth token refresh timed out for provider: ${provider}`, {
				kind: "timeout",
				provider,
			});
		return giveUp(attempted);
	}

	/** Returns the row the credential landed on, so a caller can name or select that account. */
	async #upsertOAuthCredential(provider: string, credential: OAuthCredential): Promise<number | undefined> {
		const stored = this.#store.upsertAuthCredentialRemote
			? await this.#store.upsertAuthCredentialRemote(provider, credential)
			: this.#store.upsertAuthCredentialForProvider(provider, credential);
		this.#setStoredCredentials(
			provider,
			stored.map(entry => ({ id: entry.id, credential: entry.credential })),
		);
		this.#resetProviderAssignments(provider);
		return matchStoredCredentialId(stored, credential);
	}

	/**
	 * Remove credential for a provider.
	 */
	async remove(provider: string): Promise<void> {
		if (provider === NEON_PROVIDER) {
			this.#clearNeonGrant();
			return;
		}
		if (this.#store.deleteAuthCredentialsRemote) {
			await this.#store.deleteAuthCredentialsRemote(provider, "deleted by user");
		} else {
			this.#store.deleteAuthCredentialsForProvider(provider, "deleted by user");
		}
		this.#setStoredCredentials(provider, []);
		this.#resetProviderAssignments(provider);
	}

	/**
	 * Remove one stored credential for a provider.
	 */
	async removeCredential(provider: string, credentialId: number): Promise<boolean> {
		const entries = this.#getStoredCredentials(provider);
		const index = entries.findIndex(entry => entry.id === credentialId);
		if (index === -1) return false;

		if (this.#store.deleteAuthCredentialRemote) {
			const deleted = await this.#store.deleteAuthCredentialRemote(credentialId, "deleted by user");
			if (!deleted) return false;
		} else {
			this.#store.deleteAuthCredential(credentialId, "deleted by user");
		}
		this.#setStoredCredentials(
			provider,
			entries.filter((_entry, entryIndex) => entryIndex !== index),
		);
		this.#resetProviderAssignments(provider);
		return true;
	}

	/**
	 * List all providers with credentials.
	 */
	list(): string[] {
		return [...this.#data.keys()];
	}

	/**
	 * Check if credentials exist for a provider in storage.
	 */
	has(provider: string): boolean {
		return this.#getCredentialsForProvider(provider).length > 0;
	}

	/**
	 * Why this provider's credential was disabled, if a failed refresh disabled it.
	 *
	 * Returns `undefined` when the provider has no disabled credential, or when the
	 * most recent one was disabled for a reason the user already knows about: a
	 * logout, or being superseded by a newer login. Only a refresh failure is
	 * something they did not do and have not been told about.
	 *
	 * This exists because a disabled credential is invisible everywhere else.
	 * `listAuthCredentials` filters disabled rows, so `hasAuth` reports false and a
	 * user whose login was torn down by a failed refresh gets the same message as
	 * one who never signed in. Telling someone to log in, without saying that the
	 * login they had was thrown away or why, is the silent logout in its final
	 * form: everything worked, nothing was reported, and the account is gone.
	 */
	disabledCredentialCause(provider: string): string | undefined {
		const listDisabled = this.#store.listDisabledAuthCredentials?.bind(this.#store);
		if (!listDisabled) return undefined;
		// Newest first, so the first row is the disable that is actually current.
		// An account that was removed and re-added leaves older disabled rows whose
		// causes the user already resolved.
		const [latest] = listDisabled(provider);
		if (!latest?.disabledCause) return undefined;
		return isRefreshFailureDisableCause(latest.disabledCause) ? latest.disabledCause : undefined;
	}

	/**
	 * WHICH account {@link AuthStorage.disabledCredentialCause} is about.
	 *
	 * The cause alone says a login for this provider died; it does not say whose.
	 * A provider with several accounts renders the note beside the accounts that
	 * still work, so an unattributed "a previous login was signed out … press a to
	 * sign in again" reads as a statement about the account it sits next to, and a
	 * working login is reported as needing a fresh sign-in. Live: the dead grant
	 * belonged to one Google account and the note rendered against a different one
	 * that was serving every request.
	 *
	 * Undefined when the credential carries nothing that names an account, which is
	 * the API-key case and the reason the note keeps its unattributed wording.
	 */
	disabledCredentialAccount(provider: string): string | undefined {
		const listDisabled = this.#store.listDisabledAuthCredentials?.bind(this.#store);
		if (!listDisabled) return undefined;
		const [latest] = listDisabled(provider);
		if (!latest?.disabledCause || !isRefreshFailureDisableCause(latest.disabledCause)) return undefined;
		const credential = latest.credential;
		if (credential.type !== "oauth") return undefined;
		return credential.email || credential.accountId || undefined;
	}

	/**
	 * Every provider whose latest credential was torn down by a FAILED REFRESH, with the cause.
	 *
	 * The per-provider {@link AuthStorage.disabledCredentialCause} can only answer for a provider you
	 * already know to ask about, and the case that matters most is the one where you do not: a
	 * provider whose ONLY login died has no active credential, so it appears in no list of stored
	 * accounts and there is nothing left to prompt the question. That is the silent logout in its
	 * final form, and this is the reader that makes it enumerable.
	 *
	 * Filtered to refresh failures for the same reason as the single-provider form: a logout or a
	 * superseded duplicate is a disable the user performed and already knows about, and resurrecting
	 * it as a warning would train them to ignore the warning that matters.
	 */
	listProvidersWithFailedRefresh(): Array<{ provider: string; cause: string }> {
		const listDisabled = this.#store.listDisabledAuthCredentials?.bind(this.#store);
		if (!listDisabled) return [];
		const seen = new Set<string>();
		const failures: Array<{ provider: string; cause: string }> = [];
		// Newest first, so the first row seen for a provider is the disable that is current; an
		// account removed and re-added leaves older rows whose causes the user already resolved.
		for (const row of listDisabled()) {
			if (seen.has(row.provider)) continue;
			seen.add(row.provider);
			if (row.disabledCause && isRefreshFailureDisableCause(row.disabledCause)) {
				failures.push({ provider: row.provider, cause: row.disabledCause });
			}
		}
		return failures;
	}

	/**
	 * Dismiss every signed-out login {@link AuthStorage.listProvidersWithFailedRefresh} reports for
	 * `provider`, returning how many it dismissed.
	 *
	 * The rows stay disabled and on disk; only their cause changes, from a refresh failure to a
	 * dismissal, so no reader reports them again and a later successful refresh cannot re-enable them.
	 * Without it the note had one remedy, a fresh login to the dead account, and a login that will
	 * never come back (an address that moved to another account, a grant revoked on purpose) kept
	 * the provider reported as signed out for good.
	 */
	forgetSignedOutLogins(provider: string): number {
		const listDisabled = this.#store.listDisabledAuthCredentials?.bind(this.#store);
		if (!listDisabled) return 0;
		let forgotten = 0;
		for (const row of listDisabled(provider)) {
			if (!row.disabledCause || !isRefreshFailureDisableCause(row.disabledCause)) continue;
			this.#store.deleteAuthCredential(row.id, "signed-out login dismissed by user");
			forgotten++;
		}
		return forgotten;
	}

	/**
	 * Check if any form of auth is configured for a provider.
	 * Unlike getApiKey(), this doesn't refresh OAuth tokens.
	 */
	hasAuth(provider: string): boolean {
		if (provider === NEON_PROVIDER) return this.#activeNeonGrant() !== undefined;
		if (this.#runtimeOverrides.has(provider)) return true;
		if (this.#configOverrides.has(provider)) return true;
		if (this.#getCredentialsForProvider(provider).length > 0) return true;
		if (this.#configFallbacks.has(provider)) return true;
		if (getEnvApiKey(provider)) return true;
		if (this.#chatgptWebOAuthFallback(provider)) return true;
		if (this.#fallbackResolver?.(provider)) return true;
		return false;
	}

	/** Ambient credential sources remain selectable, but do not outrank concrete startup credentials. */
	hasConcreteAuth(provider: string): boolean {
		if (provider === NEON_PROVIDER) return this.hasAuth(provider);
		if (this.#runtimeOverrides.has(provider)) return true;
		if (this.#configOverrides.has(provider)) return true;
		if (this.#getCredentialsForProvider(provider).length > 0) return true;
		if (this.#configFallbacks.has(provider)) return true;
		if (this.#chatgptWebOAuthFallback(provider)) return true;
		const envKey = getEnvApiKey(provider);
		if (envKey && envKey !== AUTHENTICATED_API_KEY_SENTINEL) return true;
		const fallback = this.#fallbackResolver?.(provider);
		return Boolean(fallback && fallback !== AUTHENTICATED_API_KEY_SENTINEL);
	}

	/**
	 * True iff a dedicated, non-env credential source is configured for this
	 * provider — i.e. anything in the cascade EXCEPT `getEnvApiKey(provider)`.
	 *
	 * Mirrors `hasAuth` minus the env-fallback leg. Useful for callers that
	 * need to distinguish "the user explicitly configured this provider"
	 * from "an env var happens to alias this provider via the cross-provider
	 * fallback map" (see e.g. `xai-oauth → XAI_OAUTH_TOKEN || XAI_API_KEY` in
	 * `stream.ts`). Without that distinction, an `XAI_API_KEY`-only setup
	 * silently satisfies xai-oauth and routes around `providers.xai.baseUrl`.
	 */
	hasNonEnvCredential(provider: string): boolean {
		if (this.#runtimeOverrides.has(provider)) return true;
		if (this.#configOverrides.has(provider)) return true;
		if (this.#getCredentialsForProvider(provider).length > 0) return true;
		if (this.#configFallbacks.has(provider)) return true;
		if (this.#fallbackResolver?.(provider)) return true;
		return false;
	}

	/**
	 * Classify where a provider's auth comes from, following the same precedence
	 * as {@link AuthStorage.getApiKey}: runtime override → nonfallback config override →
	 * stored OAuth → login-stored api_key → extension config fallback →
	 * env var → stored api_key →
	 * fallback resolver. Returns undefined when no auth is configured.
	 *
	 * Compact, structured counterpart to {@link describeCredentialSource}.
	 */
	getCredentialOrigin(provider: string): CredentialOrigin | undefined {
		if (provider === NEON_PROVIDER) return this.hasAuth(provider) ? { kind: "oauth" } : undefined;
		if (this.#runtimeOverrides.has(provider)) return { kind: "runtime" };
		if (this.#configOverrides.has(provider)) return { kind: "config" };
		const stored = this.#getCredentialsForProvider(provider);
		if (stored.some(credential => credential.type === "oauth")) return { kind: "oauth" };
		if (stored.some(credential => credential.type === "api_key" && credential.source === "login")) {
			return { kind: "api_key" };
		}
		if (this.#configFallbacks.has(provider)) return { kind: "config" };
		if (getEnvApiKey(provider)) return { kind: "env", envVar: getEnvApiKeyName(provider) };
		if (stored.some(credential => credential.type === "api_key")) return { kind: "api_key" };
		if (this.#fallbackResolver?.(provider)) return { kind: "fallback" };
		return undefined;
	}

	/**
	 * Reuse Codex OAuth only when ChatGPT Web has no credential source of its own.
	 *
	 * The predicate is also the identity of the row that serves: `getApiKey` resolves the fallback
	 * leg against `openai-codex`, which is where the session sticky and the bearer fingerprint get
	 * recorded. So every caller that acts on the credential which served a turn — `getApiKey`,
	 * `peekApiKey`, `rotateSessionCredential`, `markUsageLimitReached` — reads this predicate and
	 * substitutes `openai-codex` for the requested name. It is false whenever ChatGPT Web has a
	 * credential of its own, which is how a dedicated credential keeps precedence, and it names no
	 * provider but ChatGPT Web, so nothing else gains an effective-provider indirection.
	 */
	#chatgptWebOAuthFallback(provider: string): boolean {
		return (
			provider === "chatgpt-web" &&
			!this.#runtimeOverrides.has(provider) &&
			!this.#configOverrides.has(provider) &&
			this.#getCredentialsForProvider(provider).length === 0 &&
			!getEnvApiKey(provider) &&
			this.#getCredentialsForProvider("openai-codex").some(credential => credential.type === "oauth")
		);
	}

	/**
	 * Check if OAuth credentials are configured for a provider.
	 */
	hasOAuth(provider: string): boolean {
		if (provider === NEON_PROVIDER) return this.hasAuth(provider);
		return (
			this.#getCredentialsForProvider(provider).some(credential => credential.type === "oauth") ||
			this.#chatgptWebOAuthFallback(provider)
		);
	}

	/**
	 * Get OAuth credentials for a provider.
	 */
	getOAuthCredential(provider: string): OAuthCredential | undefined {
		return this.#getCredentialsForProvider(provider).find(
			(credential): credential is OAuthCredential => credential.type === "oauth",
		);
	}

	#resolveActiveOAuthCredential(provider: string, sessionId?: string): OAuthCredential | undefined {
		const runPin = this.#runOAuthCredentialIds.get(provider);
		if (runPin !== undefined) return this.#findPinnedOAuthSelection(provider, runPin)?.credential;
		const allCredentials = this.#getCredentialsForProvider(provider);
		const oauthCredentials = allCredentials.filter((c): c is OAuthCredential => c.type === "oauth");
		if (oauthCredentials.length === 0) return undefined;

		// Runtime / config overrides bypass OAuth account_uuid attribution — the
		// caller is authenticating with an explicit key, not the broker's OAuth.
		if (this.hasApiKeyOverride(provider)) return undefined;

		// Prefer the session-sticky credential when available.
		const sessionPref = this.#routedCredential(provider, sessionId);
		// If the session has been routed to a stored API key, do not inject OAuth account_uuid.
		if (sessionPref !== undefined && sessionPref.type !== "oauth") return undefined;

		// When no session-sticky credential is recorded yet (first call before any getApiKey,
		// or all stored credentials are unavailable), the request falls through to the env-key
		// or fallback-resolver path in getApiKey() — neither is OAuth-authenticated, so
		// account_uuid injection would misattribute traffic. Only apply this guard when
		// sessionPref is absent; a recorded OAuth sticky (sessionPref.type === "oauth") must
		// NOT be blocked even if an env key also happens to exist.
		if (!sessionPref && (getEnvApiKey(provider) || this.#fallbackResolver?.(provider))) return undefined;
		// Resolve the sticky index against the full credential list — the index is
		// recorded against the unfiltered provider array (by #recordSessionCredential /
		// #tryOAuthCredential), not the OAuth-only subset, so dereferencing it into the
		// filtered array would be off-by-N when any non-OAuth credential precedes the
		// OAuth ones (e.g. [api_key, oauth_A, oauth_B] stored order).
		const stickyCredential = sessionPref?.type === "oauth" ? allCredentials[sessionPref.index] : undefined;
		if (stickyCredential?.type === "oauth") return stickyCredential;
		// No session preference: the account the operator globally selected (`/account use`)
		// is the active one. Storage order (`oauthCredentials[0]`) is only the last resort,
		// otherwise a switch leaves identity attribution on the previous account.
		const selected = this.#routing.getSelectedCredential(provider);
		if (selected?.type === "oauth") {
			const selectedCredential = allCredentials[selected.index];
			if (selectedCredential?.type === "oauth") return selectedCredential;
		}
		return oauthCredentials[0];
	}

	/**
	 * Get the OAuth `accountId` for a provider, preferring the credential that is
	 * session-sticky for `sessionId` when multiple OAuth credentials are configured.
	 * Falls back to the first OAuth credential when no session preference exists (e.g.
	 * first call before any `getApiKey` has been issued, or single-credential setups).
	 * Returns `undefined` when no OAuth credential carries an `accountId`.
	 */
	getOAuthAccountId(provider: string, sessionId?: string): string | undefined {
		const preferred = this.#resolveActiveOAuthCredential(provider, sessionId);
		const accountId = preferred?.accountId;
		return typeof accountId === "string" && accountId.length > 0 ? accountId : undefined;
	}

	/**
	 * Get the OAuth account identity for a provider, preferring the credential that
	 * is session-sticky for `sessionId`. This is a read-only lookup for display and
	 * metadata paths; it does not refresh tokens, rank usage, or advance selection.
	 */
	getOAuthAccountIdentity(provider: string, sessionId?: string): OAuthAccountIdentity | undefined {
		const preferred = this.#resolveActiveOAuthCredential(provider, sessionId);
		if (!preferred) return undefined;
		const identity: OAuthAccountIdentity = {};
		if (typeof preferred.accountId === "string" && preferred.accountId.length > 0) {
			identity.accountId = preferred.accountId;
		}
		if (typeof preferred.email === "string" && preferred.email.length > 0) {
			identity.email = preferred.email;
		}
		if (typeof preferred.projectId === "string" && preferred.projectId.length > 0) {
			identity.projectId = preferred.projectId;
		}
		if (typeof preferred.orgId === "string" && preferred.orgId.length > 0) {
			identity.orgId = preferred.orgId;
		}
		if (typeof preferred.orgName === "string" && preferred.orgName.length > 0) {
			identity.orgName = preferred.orgName;
		}
		if (!identity.accountId && !identity.email && !identity.projectId && !identity.orgId) return undefined;
		return identity;
	}

	/**
	 * Get all credentials.
	 */
	getAll(): AuthStorageData {
		const result: AuthStorageData = {};
		for (const [provider, entries] of this.#data.entries()) {
			const credentials = entries.map(entry => entry.credential);
			if (credentials.length === 1) {
				result[provider] = credentials[0];
			} else if (credentials.length > 1) {
				result[provider] = credentials;
			}
		}
		return result;
	}

	#activeNeonGrant(): string | undefined {
		if (!this.#neonGrant) return undefined;
		const registration = readNeonRegistration();
		return registration && resolveNeonGrant(this.#neonGrant, registration) ? this.#neonGrant : undefined;
	}

	#clearNeonGrant(): void {
		this.#neonLoginEpoch++;
		if (!this.#neonGrant) return;
		removeNeonGrantHandle(this.#neonGrant);
		this.#neonGrant = undefined;
		this.#events.bumpGeneration("credentials");
	}

	/**
	 * Login to an OAuth provider. Resolves with the stored credential's
	 * identity slice (or `undefined` when nothing was stored) so callers can
	 * surface which account — and for Anthropic, which organization — the
	 * login registered.
	 */
	async login(
		provider: OAuthProviderId,
		ctrl: OAuthController & {
			/** onAuth is required by auth-storage but optional in OAuthController */
			onAuth: (info: OAuthAuthInfo) => void;
			/**
			 * onPrompt is required for some providers (github-copilot, openai-codex). The parameter is
			 * the flow's own `OAuthPrompt`, restated here as a structural type rather than narrowed:
			 * spelling out two of its fields hid `secret` from every caller, so a UI reading this
			 * signature could not know an answer was a credential to be masked.
			 */
			onPrompt: (prompt: OAuthPrompt) => Promise<string>;
		},
	): Promise<OAuthLoginIdentity | undefined> {
		if (provider === NEON_PROVIDER) {
			this.#clearNeonGrant();
			const epoch = this.#neonLoginEpoch;
			const { registration, grant } = await loginSyntheticNeon(ctrl.signal);
			if (
				this.#closed ||
				ctrl.signal?.aborted ||
				epoch !== this.#neonLoginEpoch ||
				readNeonRegistration()?.fingerprint !== registration.fingerprint
			) {
				throw new AIError.ConfigurationError("Synthetic Neon registration or login changed during authorization.");
			}
			this.#neonGrant = issueNeonGrantHandle(registration, grant);
			this.#events.bumpGeneration("credentials");
			return { type: "oauth", accountId: registration.accountId };
		}
		// Only paste-code providers (fixed non-loopback redirect, e.g. GitLab Duo
		// Agent's vscode:// URI) get a default manual-code prompt. For loopback OAuth
		// providers the `OAuthCallbackFlow` would otherwise race this readline prompt
		// against the HTTP callback and, when the callback wins, leave the prompt
		// outstanding — a dirty/blocked terminal. Synthesizing the default only for
		// paste-code providers is the authoritative gate (it covers every caller, not
		// just the CLI); an explicit caller-supplied `onManualCodeInput` is still
		// honored for any provider as an escape hatch.
		// The pasted answer is credential material: an authorization code, or a redirect URL carrying
		// one, and either is exchangeable for tokens. It is marked so no UI echoes it.
		const manualCodeInput = PASTE_CODE_LOGIN_PROVIDERS.has(provider)
			? () =>
					ctrl.onPrompt({
						message: "Paste the authorization code (or full redirect URL):",
						secret: true,
					})
			: undefined;
		// Built-in registry first, then runtime-registered extension providers.
		const def = getProviderDefinition(provider) ?? getOAuthProvider(provider);
		if (!def?.login) {
			throw new AIError.ConfigurationError(`Unknown OAuth provider: ${provider}`);
		}
		const result = await def.login({
			onAuth: ctrl.onAuth,
			onProgress: ctrl.onProgress,
			onPrompt: ctrl.onPrompt,
			onManualCodeInput: ctrl.onManualCodeInput ?? manualCodeInput,
			onSuccessPage: ctrl.onSuccessPage,
			signal: ctrl.signal,
			fetch: ctrl.fetch,
		});
		// `storeCredentialsAs` applies to both shapes. A provider entry exists per
		// login MECHANISM, so one product can offer OAuth and a pasted key from two
		// entries; the credential still belongs to the product, and everything that
		// reads it — the model manager, the account card, the model list — resolves it
		// by the product's id alone. Honoring the redirection on the OAuth branch alone
		// filed the pasted key under the mechanism's id, where nothing looks for it.
		const target = def.storeCredentialsAs ?? provider;
		if (typeof result === "string") {
			// Some flows (e.g. ollama) return "" to signal that no key was entered.
			if (!result) {
				return undefined;
			}
			const newCredential: ApiKeyCredential = {
				type: "api_key",
				key: result,
				source: "login",
			};
			const stored = this.#store.upsertAuthCredentialRemote
				? await this.#store.upsertAuthCredentialRemote(target, newCredential)
				: this.#store.upsertAuthCredentialForProvider(target, newCredential);
			this.#setStoredCredentials(
				target,
				stored.map(entry => ({ id: entry.id, credential: entry.credential })),
			);
			this.#resetProviderAssignments(target);
			const credentialId = matchStoredCredentialId(stored, newCredential);
			return {
				type: "api_key",
				...(credentialId !== undefined ? { credentialId } : {}),
			};
		}
		const newCredential: OAuthCredential = { type: "oauth", ...result };
		// Use #upsertOAuthCredential to upsert the new credential.
		// Any legacy api_key rows from older versions will be cleaned up so they do not
		// shadow the new OAuth row, while preserving other active OAuth credentials.
		const credentialId = await this.#upsertOAuthCredential(target, newCredential);
		return {
			type: "oauth",
			email: newCredential.email,
			accountId: newCredential.accountId,
			orgId: newCredential.orgId,
			orgName: newCredential.orgName,
			...(credentialId !== undefined ? { credentialId } : {}),
		};
	}

	/**
	 * Logout from a provider.
	 */
	async logout(provider: string): Promise<void> {
		await this.remove(provider);
	}

	// ─────────────────────────────────────────────────────────────────────────────
	// Usage API Integration
	// Queries provider usage endpoints to detect rate limits before they occur. The fetch, cache and
	// fan-out are in `auth-storage/usage-reporting.ts`; the row writes it requests are here.
	// ─────────────────────────────────────────────────────────────────────────────

	/**
	 * Write a refreshed usage credential onto its row. `credentialId` locates the row when the caller
	 * has it, because the identity fallback of {@link isUsageCredentialRow} matches the first row whose
	 * identity fields agree, which is any row when they are all unset.
	 *
	 * A row with that id missing from memory (a peer disabled it while the refresh ran) is written by
	 * id, which re-enables a row a refresh failure disabled: the refresh flight leaves the rotation to
	 * the callers that receive it, and the provider has already spent the old refresh token.
	 */
	#persistRefreshedUsageCredential(
		provider: Provider,
		previous: UsageCredential,
		next: UsageCredential,
		credentialId: number | undefined,
	): void {
		const entries = this.#getStoredCredentials(provider);
		const index =
			credentialId === undefined
				? entries.findIndex(isUsageCredentialRow(previous))
				: entries.findIndex(entry => entry.id === credentialId);
		const existing =
			index !== -1
				? entries[index]!.credential
				: credentialId !== undefined
					? this.#store.readAuthCredentialById?.(credentialId)?.credential
					: undefined;
		if (existing?.type !== "oauth") return;
		const refreshed: OAuthCredential = {
			type: "oauth",
			access: next.accessToken ?? existing.access,
			refresh: next.refreshToken ?? existing.refresh,
			expires: next.expiresAt ?? existing.expires,
			accountId: next.accountId,
			projectId: next.projectId,
			email: next.email,
			enterpriseUrl: next.enterpriseUrl,
			apiEndpoint: next.apiEndpoint,
			orgId: next.orgId ?? existing.orgId,
			orgName: next.orgName ?? existing.orgName,
		};
		if (index !== -1) this.#replaceCredentialAt(provider, index, refreshed);
		else if (credentialId !== undefined) this.#persistRefreshedCredentialById(provider, credentialId, refreshed);
	}

	/**
	 * Recorded usage-limit snapshots, oldest first. Empty when the underlying
	 * store has no durable history (e.g. a broker-backed remote store).
	 */
	listUsageHistory(query?: UsageHistoryQuery): UsageHistoryEntry[] {
		return this.#usage.listHistory(query);
	}

	/** Record one observed provider request cost for later local usage aggregation. */
	recordUsageCost(
		provider: Provider,
		costUsd: number,
		options?: { sessionId?: string; recordedAt?: number; baseUrl?: string },
	): boolean {
		return this.#usage.recordCost(provider, costUsd, options);
	}

	/** Fold a response's rate-limit headers into the usage report of the credential that served it. */
	ingestUsageHeaders(
		provider: Provider,
		headers: Record<string, string>,
		options?: { sessionId?: string; baseUrl?: string },
	): boolean {
		return this.#usage.ingestHeaders(provider, headers, options);
	}

	/**
	 * The {@link UsageProvider} registered for `provider`, or undefined when the
	 * provider has no usage endpoint at all. Lets callers tell "a credential we
	 * could have fetched usage for but didn't" apart from "a provider with no
	 * usage concept" (web-search keys, local/keyless servers, inference
	 * providers without a usage API) — the latter never warrants a usage row.
	 */
	usageProviderFor(provider: Provider): UsageProvider | undefined {
		return this.#usage.providerFor(provider);
	}

	fetchUsageReports(options?: {
		baseUrlResolver?: (provider: Provider) => string | undefined;
		/** Caller's cancel signal; only rejects this caller, never the shared upstream fetch. */
		signal?: AbortSignal;
	}): Promise<UsageReport[] | null> {
		return this.#usage.fetchReports(options);
	}

	/**
	 * Probe each stored credential against its provider's auth-verifying usage
	 * endpoint and report per-credential auth health.
	 *
	 * Surfaces the identity of failing credentials so callers running a
	 * multi-account pool (e.g. a broker-backed auth-gateway) can tell which
	 * row is producing 401s. The probe mirrors the per-credential fan-out
	 * inside {@link AuthStorage.fetchUsageReports} (OAuth refresh-on-expiry,
	 * then `UsageProvider.fetchUsage`) but does NOT swallow errors — every
	 * credential gets either `ok: true`, `ok: false` with `reason`, or
	 * `ok: null` when no probe is configured for the provider.
	 *
	 * Iterates sequentially to avoid synchronized N-account fan-out that
	 * upstream `/usage` rate limiters (per source IP) treat as a burst.
	 *
	 * Only inspects active rows from {@link AuthCredentialStore.listAuthCredentials};
	 * soft-disabled rows are already known-bad and don't need a network probe.
	 * Environment-variable API keys are not enumerated — the caller's intent
	 * here is "which of my stored credentials is broken".
	 *
	 * Pass {@link CheckCredentialsOptions.completionProbe} to additionally
	 * exercise each credential against the provider's chat-completion endpoint
	 * (strict mode). The result lands on
	 * {@link CredentialHealthResult.completion}; the usage `ok` field is
	 * unchanged so callers can tell the two signals apart.
	 */
	checkCredentials(options?: CheckCredentialsOptions): Promise<CredentialHealthResult[]> {
		return this.#usage.checkCredentials(options);
	}

	async #resolveCredentialTarget(
		provider: string,
		sessionId: string | undefined,
		options?: { credentialId?: number; apiKey?: string },
	): Promise<{ type: AuthCredential["type"]; index: number; explicit: boolean } | undefined> {
		const explicit = options?.credentialId !== undefined || options?.apiKey !== undefined;
		if (explicit) {
			const latestRows = this.#store.listAuthCredentials(provider);
			this.#setStoredCredentials(
				provider,
				latestRows.map(row => ({ id: row.id, credential: row.credential })),
			);
		}
		if (options?.credentialId !== undefined) {
			const stored = this.#getStoredCredentials(provider);
			const index = stored.findIndex(entry => entry.id === options.credentialId);
			const entry = index === -1 ? undefined : stored[index];
			if (entry) return { type: entry.credential.type, index, explicit: true };
		}
		if (options?.apiKey !== undefined) {
			const stored = this.#getStoredCredentials(provider);
			for (let index = 0; index < stored.length; index++) {
				const entry = stored[index];
				if (entry && (await this.#credentialMatchesApiKey(entry.credential, options.apiKey))) {
					return { type: entry.credential.type, index, explicit: true };
				}
			}
		}
		if (explicit) return undefined;
		const sessionCredential = this.#routedCredential(provider, sessionId);
		return sessionCredential ? { ...sessionCredential, explicit: false } : undefined;
	}

	/**
	 * One line naming the exhausted account, when it resets, and what the balancer does next.
	 * Account label only (never a token); `available` counts unblocked siblings for the same model scope.
	 */
	#formatQuotaMessage(
		provider: string,
		credentialId: number,
		blockedUntilMs: number,
		detail: { modelId?: string; available: number; siblingRetryAtMs?: number; balancing: boolean },
	): string {
		const account = this.#accountNoticeLabel(provider, credentialId);
		const scope = detail.modelId ? ` for ${detail.modelId}` : "";
		const head = `Quota reached on ${provider} account ${account}${scope}; resets ${new Date(blockedUntilMs).toISOString()}.`;
		const others = `${detail.available} other account${detail.available === 1 ? "" : "s"} available`;
		if (!detail.balancing) {
			return `${head} ${others} but load balancing is off, so Veyyon waits for this account.`;
		}
		if (detail.available > 0) return `${head} ${others}; balancer will try it next.`;
		const next =
			detail.siblingRetryAtMs === undefined
				? "no sibling account exists"
				: `the earliest sibling resets ${new Date(detail.siblingRetryAtMs).toISOString()}`;
		return `${head} 0 other accounts available; ${next}.`;
	}

	/**
	 * Marks the current session's credential as temporarily blocked due to usage limits.
	 * Uses usage reports to determine accurate reset time when available.
	 * Returns whether a sibling credential is available now; when none is, also
	 * reports the earliest time a blocked sibling becomes available again so
	 * callers can wait for the sibling instead of the provider's full window.
	 *
	 * Acts on the provider whose row actually served the turn: a ChatGPT Web turn that borrowed a
	 * stored Codex OAuth row (see {@link AuthStorage.#chatgptWebOAuthFallback}) blocks that Codex
	 * account, because `chatgpt-web` has no row of its own to block.
	 */
	async markUsageLimitReached(
		requestedProvider: string,
		sessionId: string | undefined,
		options?: {
			retryAfterMs?: number;
			baseUrl?: string;
			modelId?: string;
			apiKey?: string;
			credentialId?: number;
			signal?: AbortSignal;
			/**
			 * The provider refused `modelId` for this account's plan ({@link AIError.isModelNotInPlan}).
			 * Recorded per model instead of as a quota window, and moved off whatever
			 * `accounts.loadBalancing` says, because no wait lets this account serve the model.
			 */
			modelNotInPlan?: boolean;
		},
	): Promise<UsageLimitMarkResult> {
		if (this.hasRunOAuthPin(requestedProvider)) return { switched: false };
		const provider = this.#chatgptWebOAuthFallback(requestedProvider) ? "openai-codex" : requestedProvider;
		let sessionCredential = await this.#resolveCredentialTarget(provider, sessionId, {
			credentialId: options?.credentialId,
			apiKey: options?.apiKey,
		});
		if (!sessionCredential && options?.credentialId === undefined && options?.apiKey !== undefined) {
			// Account quota survives OAuth bearer rotation. Attribute a delayed
			// usage-limit response through the durable row id captured when this
			// exact bearer was resolved; never use this alias for hard auth errors.
			const credentialId = this.#findOAuthCredentialIdForBearer(provider, options.apiKey);
			const index =
				credentialId === undefined
					? -1
					: this.#getStoredCredentials(provider).findIndex(
							entry => entry.id === credentialId && entry.credential.type === "oauth",
						);
			if (index >= 0) sessionCredential = { type: "oauth", index, explicit: true };
		}
		if (!sessionCredential) return { switched: false };
		const target = this.#getStoredCredentials(provider)[sessionCredential.index];
		if (!target || target.credential.type !== sessionCredential.type) return { switched: false };
		const credentialType = sessionCredential.type;
		const targetCredentialId = target.id;

		const providerKey = getProviderTypeKey(provider, credentialType);
		if (options?.modelNotInPlan && options.modelId !== undefined) {
			return this.#markModelNotInPlan(provider, sessionCredential.index, target, options.modelId);
		}
		const strategy = this.#rankingStrategyResolver?.(provider);
		const rankingContext: CredentialRankingContext = {
			modelId: options?.modelId,
		};
		const blockScope = strategy?.blockScope?.(rankingContext);
		const now = Date.now();
		let blockedUntil = now + (options?.retryAfterMs ?? DEFAULT_CREDENTIAL_BACKOFF_MS);

		if (credentialType === "oauth" && target.credential.type === "oauth" && strategy) {
			const report = await this.#usage.reportFor(provider, target.credential, options);
			if (report) {
				const scopedLimits = getScopedUsageLimits(strategy, report, rankingContext);
				if (isUsageLimitReached(scopedLimits)) {
					const resetAtMs = getUsageResetAtMs(scopedLimits, Date.now());
					if (resetAtMs && resetAtMs > blockedUntil) {
						blockedUntil = resetAtMs;
					}
				}
			}
		}

		// Usage lookup may refresh, disable, or remove a row. Re-resolve its
		// durable id before applying positional in-memory and persisted blocks.
		const targetIndex = this.#getStoredCredentials(provider).findIndex(
			entry => entry.id === targetCredentialId && entry.credential.type === credentialType,
		);
		if (targetIndex >= 0) {
			this.#blocks.markCredentialBlocked(provider, providerKey, targetIndex, blockedUntil, blockScope);
			if (provider === "google-antigravity") {
				const confirmationKey = `${targetCredentialId}:${blockScope ?? ""}`;
				const confirmedUntil = this.#confirmedAntigravityQuota.get(confirmationKey) ?? 0;
				this.#confirmedAntigravityQuota.set(confirmationKey, Math.max(confirmedUntil, blockedUntil));
			}
		}

		const siblings = this.#getCredentialsForProvider(provider)
			.map((credential, index) => ({ credential, index }))
			.filter(
				(entry): entry is { credential: AuthCredential; index: number } =>
					entry.credential.type === credentialType && entry.index !== targetIndex,
			);
		const siblingBlockedUntil = (index: number): number | undefined =>
			this.#blocks.getCredentialBlockedUntil(provider, providerKey, index, blockScope);

		if (!this.isLoadBalancingEnabled()) {
			// The block above still stands: the window really is exhausted, and recording that is
			// what lets the account list say when it comes back. What load balancing gates is the
			// MOVE. With it off the caller waits for this account's own window instead of spending
			// a sibling that was never offered up, so `retryAtMs` is this account's reset —
			// never a sibling's, which is exactly the leak the gate exists to prevent.
			//
			// Idle siblings make that wait a CHOICE, and a choice nobody was told about cannot
			// be revisited, so the one moment the setting costs something is the one
			// moment it announces itself. Counted and announced here rather than at the call site
			// because the block scope and provider type key that decide "blocked" are private to
			// this class.
			const idleSiblings = siblings.filter(candidate => siblingBlockedUntil(candidate.index) === undefined).length;
			if (
				idleSiblings > 0 &&
				this.#withheldNoticeDue(`${provider}:${targetCredentialId}:${blockScope ?? ""}`, blockedUntil)
			) {
				this.#events.emitUsageLimitWithheld({
					provider,
					account: {
						credentialId: targetCredentialId,
						label: this.#accountNoticeLabel(provider, targetCredentialId),
					},
					idleSiblings,
					reason: "quota",
					retryAtMs: blockedUntil,
				});
			}
			return {
				switched: false,
				retryAtMs: blockedUntil,
				quotaMessage: this.#formatQuotaMessage(provider, targetCredentialId, blockedUntil, {
					modelId: options?.modelId,
					available: idleSiblings,
					balancing: false,
				}),
			};
		}

		let retryAtMs: number | undefined;
		let available = 0;
		for (const candidate of siblings) {
			const candidateBlockedUntil = siblingBlockedUntil(candidate.index);
			if (candidateBlockedUntil === undefined) {
				available += 1;
				continue;
			}
			if (retryAtMs === undefined || candidateBlockedUntil < retryAtMs) retryAtMs = candidateBlockedUntil;
		}
		const quotaMessage = this.#formatQuotaMessage(provider, targetCredentialId, blockedUntil, {
			modelId: options?.modelId,
			available,
			siblingRetryAtMs: retryAtMs,
			balancing: true,
		});
		return available > 0 ? { switched: true, quotaMessage } : { switched: false, retryAtMs, quotaMessage };
	}

	/**
	 * Record that `target`'s plan does not include `modelId`, and say whether another account can
	 * serve it now.
	 *
	 * Not a quota window: the account answers every request for the model the same way until its plan
	 * changes, so waiting is never the recovery. The account is recorded under a per-model scope (it
	 * still serves every other model, a Free Cursor plan serves Auto). Moving the session to another
	 * account is a move like any other, so `accounts.loadBalancing` governs it: with the setting on the
	 * session moves, with a failover notice naming both accounts; with it off nothing moves, and the
	 * withheld notice names the account and the idle siblings that could serve the model. `switched`
	 * is false whenever nothing moved, and then the refusal is final for this request.
	 */
	#markModelNotInPlan(
		provider: string,
		index: number,
		target: StoredCredential,
		modelId: string,
	): UsageLimitMarkResult {
		const providerKey = getProviderTypeKey(provider, target.credential.type);
		this.#blocks.markCredentialBlocked(
			provider,
			providerKey,
			index,
			Date.now() + MODEL_NOT_IN_PLAN_HOLD_MS,
			modelNotInPlanScope(modelId),
		);
		const idleSiblings = this.#getStoredCredentials(provider).filter(
			(entry, candidate) =>
				candidate !== index &&
				entry.credential.type === target.credential.type &&
				!this.#authDeadCredentials.has(entry.id) &&
				!this.#planExcludesModel(provider, candidate, modelId) &&
				!this.#listingExcludesModel(provider, candidate, modelId),
		).length;
		if (idleSiblings === 0) return { switched: false };
		if (!this.isLoadBalancingEnabled()) {
			if (
				this.#withheldNoticeDue(
					`${provider}:${target.id}:${modelNotInPlanScope(modelId)}`,
					Number.POSITIVE_INFINITY,
				)
			) {
				this.#events.emitUsageLimitWithheld({
					provider,
					account: { credentialId: target.id, label: this.#accountNoticeLabel(provider, target.id) },
					idleSiblings,
					reason: "model-not-in-plan",
					modelId,
				});
			}
			return { switched: false };
		}
		this.#pendingFailover.set(provider, {
			from: { credentialId: target.id, label: this.#accountNoticeLabel(provider, target.id) },
			reason: "model-not-in-plan",
			cause: `its plan does not include ${modelId}`,
			at: Date.now(),
		});
		return { switched: true };
	}

	/**
	 * Whether a withheld notice for `key` is due, recording `windowEnd` as the end of what it describes.
	 * Due when nothing was announced for `key` or the announced window has closed; a mark inside an
	 * open window extends it instead. The window is the account's, not the mark's: a request layer that
	 * parks for a minute and a retry layer that parks for half an hour describe one exhaustion, and a
	 * retry that arrives seconds later computes a different end for the same one.
	 */
	#withheldNoticeDue(key: string, windowEnd: number): boolean {
		const announcedUntil = this.#withheldNotices.get(key);
		if (announcedUntil !== undefined && announcedUntil > Date.now()) {
			if (windowEnd > announcedUntil) this.#withheldNotices.set(key, windowEnd);
			return false;
		}
		// Drop the whole map past the cap rather than tracking ages: the worst a cleared key costs is
		// one repeated notice.
		if (announcedUntil === undefined && this.#withheldNotices.size >= MAX_WITHHELD_QUOTA_NOTICES) {
			this.#withheldNotices.clear();
		}
		this.#withheldNotices.set(key, windowEnd);
		return true;
	}

	/** Whether the account at `index` is recorded as unable to serve `modelId` on its plan. */
	#planExcludesModel(provider: string, index: number, modelId: string | undefined): boolean {
		if (modelId === undefined) return false;
		const entry = this.#getStoredCredentials(provider)[index];
		if (!entry) return false;
		const providerKey = getProviderTypeKey(provider, entry.credential.type);
		return (
			this.#blocks.getScopedBlockedUntil(provider, providerKey, index, modelNotInPlanScope(modelId)) !== undefined
		);
	}

	/**
	 * Whether model discovery listed the account at `index` and found `modelId` absent from its listing.
	 * An account discovery did not list, or a credential with no account id, is not excluded.
	 */
	#listingExcludesModel(provider: string, index: number, modelId: string | undefined): boolean {
		if (modelId === undefined || this.#modelAccountAccessResolver === undefined) return false;
		const credential = this.#getStoredCredentials(provider)[index]?.credential;
		const accountId = credential?.type === "oauth" ? credential.accountId : undefined;
		if (accountId === undefined) return false;
		return this.#modelAccountAccessResolver(provider, modelId)?.[accountId]?.listed === false;
	}

	/**
	 * Resolves an OAuth credential, trying credentials in priority order.
	 *
	 * Resolution ladder — a request in hand always beats "no API key":
	 * 1. strict: unblocked credentials only, usage limits respected, plan
	 *    filter enforced (when any account is confirmed eligible);
	 * 2. plan-fitting last resort: same plan filter, but blocked/exhausted
	 *    accounts are allowed (blocked candidates rank earliest-unblocking
	 *    first) so the caller gets real usage-limit semantics from the wire
	 *    instead of a missing key;
	 * 3. unfiltered last resort: the plan filter matched nothing usable —
	 *    skip it and try every account once; the server is the final arbiter
	 *    of model access.
	 *
	 * Returns both the API key bytes for outbound requests AND the refreshed
	 * {@link OAuthCredential} so callers needing identity metadata (account id,
	 * project id, etc.) do not have to dereference the snapshot themselves.
	 */
	async #resolveOAuthSelection(
		provider: string,
		sessionId?: string,
		options?: AuthApiKeyOptions,
	): Promise<OAuthResolutionResult | undefined> {
		const credentials = this.#getCredentialsForProvider(provider)
			.map((credential, index) => ({ credential, index }))
			.filter((entry): entry is { credential: OAuthCredential; index: number } => entry.credential.type === "oauth");

		if (credentials.length === 0) return undefined;

		const providerKey = getProviderTypeKey(provider, "oauth");
		const order = this.#getCredentialOrder(providerKey, sessionId, credentials.length);
		const strategy = this.#rankingStrategyResolver?.(provider);
		const rankingContext: CredentialRankingContext = {
			modelId: options?.modelId,
		};
		const blockScope = strategy?.blockScope?.(rankingContext);
		const planRequirement = resolveOpenAICodexPlanRequirement(provider, options?.modelId);
		const hasPlanRequirement = planRequirement !== "none";
		const checkUsage = strategy !== undefined && (credentials.length > 1 || hasPlanRequirement);
		const sessionCredential = this.#routing.getSessionCredential(provider, sessionId);
		const sessionPreferredIndex = sessionCredential?.type === "oauth" ? sessionCredential.index : undefined;
		const sessionPreferredCredential =
			sessionPreferredIndex !== undefined
				? credentials.find(entry => entry.index === sessionPreferredIndex)?.credential
				: undefined;
		const sessionPreferredCanRefreshOrUse =
			sessionPreferredCredential !== undefined &&
			(sessionPreferredCredential.refresh.trim().length > 0 ||
				Date.now() + OAUTH_REFRESH_SKEW_MS < sessionPreferredCredential.expires);
		// Skip ranking only when the session already has a working preferred credential — re-ranking
		// mid-session causes account switches that cold-start the server-side prompt cache. New sessions
		// (no preference) and sessions whose preferred is blocked still rank, so we pick the account
		// with the most headroom proactively and fall back intelligently when rate-limited.
		const movementAllowed = this.isLoadBalancingEnabled();
		// A plan refusal on record steers selection only when the session may move: with movement off
		// the home account keeps leading for every model, and its refusal reaches the caller. An account
		// discovery found not listed the model is excluded in both modes, like a plan requirement: its
		// listing states it cannot use the model, so leading with it fails the request.
		const excludesModel = (index: number): boolean =>
			this.#listingExcludesModel(provider, index, options?.modelId) ||
			(movementAllowed && this.#planExcludesModel(provider, index, options?.modelId));
		const sessionPreferredIsAvailable =
			sessionPreferredIndex !== undefined &&
			sessionPreferredCanRefreshOrUse &&
			!excludesModel(sessionPreferredIndex) &&
			!this.#blocks.isCredentialBlocked(provider, providerKey, sessionPreferredIndex, blockScope);
		// The explicitly chosen account outranks predictions, but not a confirmed Antigravity refusal:
		// ranking may reorder around it, a hold may not displace it, and the strict pass may not skip
		// it. `sessionPreferredIndex` can also refer to a soft provider preference or sticky routing.
		let chosenIndex = this.#explicitChoiceIndex(provider, sessionId, "oauth");
		if (provider === "google-antigravity" && movementAllowed && chosenIndex !== undefined) {
			const chosenId = this.#getStoredCredentials(provider)[chosenIndex]?.id;
			const quotaKey = `${chosenId}:${blockScope ?? ""}`;
			const confirmedUntil = this.#confirmedAntigravityQuota.get(quotaKey);
			if (confirmedUntil !== undefined) {
				if (
					confirmedUntil > Date.now() &&
					this.#blocks.isCredentialBlocked(provider, providerKey, chosenIndex, blockScope)
				) {
					// A real provider refusal permits movement; a predicted hold alone does not.
					chosenIndex = undefined;
				} else {
					this.#confirmedAntigravityQuota.delete(quotaKey);
				}
			}
		}
		const sessionPinIsExplicit = chosenIndex !== undefined;
		const rankDespitePin = movementAllowed ? !sessionPreferredIsAvailable || hasPlanRequirement : hasPlanRequirement;
		const sessionPreferredUsage =
			checkUsage && movementAllowed && !rankDespitePin && !sessionPinIsExplicit && sessionPreferredCredential
				? await this.#usage.reportFor(provider, sessionPreferredCredential, {
						...options,
					})
				: undefined;
		const sessionPreferredAllowanceSpent =
			sessionPreferredUsage !== undefined &&
			sessionPreferredUsage !== null &&
			isAllowanceSpent(strategy, sessionPreferredUsage, rankingContext, Date.now());
		const shouldRank = checkUsage && (rankDespitePin || (movementAllowed && sessionPreferredAllowanceSpent));
		const rankingOrder = shouldRank && sessionId ? credentials.map((_credential, index) => index) : order;
		const rankedCandidates = shouldRank
			? await this.#ranking.rankOAuthSelections({
					providerKey,
					provider,
					planRequirement,
					order: rankingOrder,
					credentials,
					options,
					strategy: strategy!,
					rankingContext,
					blockScope,
					sessionPreferredUsage:
						sessionPreferredIndex !== undefined && sessionPreferredUsage
							? { index: sessionPreferredIndex, usage: sessionPreferredUsage }
							: undefined,
				})
			: // The unranked path (no ranking strategy, or a session that already
				// has a working preferred account) still has to answer "which
				// account first" while some of them are blocked. Round-robin order
				// alone puts a blocked account ahead of a usable one, and under a
				// provider-wide quota wall it puts the longest-blocked one first.
				this.#orderByBlockAvailability(
					provider,
					providerKey,
					order.map(idx => credentials[idx]),
					blockScope,
				).map(selection => ({ selection, usage: null, usageChecked: false, allowanceSpent: undefined }));
		// An account whose plan was refused this model sorts last, in both modes, like a refused grant:
		// the provider has already answered for it, so it is reached only when no other account is left.
		const candidates = [
			...rankedCandidates.filter(candidate => !excludesModel(candidate.selection.index)),
			...rankedCandidates.filter(candidate => excludesModel(candidate.selection.index)),
		];

		// Enforce a tier only when at least one account is confirmed eligible. If
		// every report is unknown or ineligible, preserve trial/grandfathered access
		// by allowing the normal candidate fallback to attempt the request.
		const enforcePlanRequirement =
			hasPlanRequirement &&
			candidates.some(candidate => getOpenAICodexPlanEligibility(candidate.usage, planRequirement) === true);

		// The chosen account leads, hold or no hold. With movement off the session's last-used account
		// has the same standing, and so does the first account in storage order when the session has
		// none yet: that is the one account the provider is held to. With movement on the sticky
		// account leads only while usable, since a hold is then a reason to move.
		//
		// A plan requirement is the one thing that can still displace a lead: an account without
		// the entitlement cannot serve the model at all, so leading with it would fail the request
		// rather than honour anything. An eligible lead still leads. An account whose plan was refused
		// the model is displaced the same way, chosen or not.
		const servesModel = (index: number | undefined): number | undefined =>
			index === undefined || excludesModel(index) ? undefined : index;
		const leadIndex = movementAllowed
			? (servesModel(chosenIndex) ?? servesModel(sessionPreferredIndex))
			: (servesModel(this.#homeIndex(provider, sessionId, "oauth")) ??
				// Storage order, not `candidates` order: a plan requirement ranks candidates by headroom,
				// and the first of THOSE would be a headroom winner, i.e. a move.
				credentials.find(entry => {
					const id = this.#getStoredCredentials(provider)[entry.index]?.id;
					return (id === undefined || !this.#authDeadCredentials.has(id)) && !excludesModel(entry.index);
				})?.index);
		const preferredCandidate = candidates.find(candidate => candidate.selection.index === sessionPreferredIndex);
		const pinWouldBeEvicted =
			movementAllowed &&
			!sessionPinIsExplicit &&
			preferredCandidate !== undefined &&
			preferredCandidate.allowanceSpent === true &&
			candidates.some(
				candidate =>
					candidate.selection.index !== sessionPreferredIndex &&
					candidate.usage !== null &&
					candidate.allowanceSpent === false &&
					!this.#blocks.isCredentialBlocked(provider, providerKey, candidate.selection.index, blockScope) &&
					(!enforcePlanRequirement || getOpenAICodexPlanEligibility(candidate.usage, planRequirement) === true),
			);
		if (leadIndex !== undefined && (!pinWouldBeEvicted || leadIndex !== sessionPreferredIndex)) {
			const leadCandidate = candidates.findIndex(
				candidate =>
					candidate.selection.index === leadIndex &&
					(candidate.selection.index === chosenIndex ||
						!movementAllowed ||
						!this.#blocks.isCredentialBlocked(provider, providerKey, candidate.selection.index, blockScope)) &&
					(!enforcePlanRequirement || getOpenAICodexPlanEligibility(candidate.usage, planRequirement) === true),
			);
			if (leadCandidate > 0) {
				const [lead] = candidates.splice(leadCandidate, 1);
				candidates.unshift(lead);
			}
		}
		// With movement off, the head of the list is the ONLY account this resolve may spend. A
		// sibling is reached in exactly two ways, neither of which is a move this setting governs:
		// the head's grant is refused (auth death, which disables the row and re-resolves without it,
		// announced through the failover notice) or the head cannot serve the model's plan tier.
		// Everything else — a hold, a transient refresh failure — is a reason to wait or to fail
		// this request, never to spend an account nobody offered up.
		const home = movementAllowed ? undefined : candidates[0];
		const homeIneligible =
			home !== undefined &&
			enforcePlanRequirement &&
			getOpenAICodexPlanEligibility(home.usage, planRequirement) !== true;
		if (home && !homeIneligible) candidates.splice(1);
		// Step (b) of the auth-retry policy: when `forceRefresh` is set, re-mint
		// the session-preferred credential (or the first candidate when no
		// session preference exists yet) even if its cached token still looks
		// valid — a peer/broker may have rotated it out from under us.
		const retrySticky =
			options?.forceRefresh && chosenIndex === undefined && this.#codexSelectionIsPreference(provider, "oauth")
				? this.#routing.getStickySessionCredential(provider, sessionId)
				: undefined;
		const forceRefreshIndex = options?.forceRefresh
			? ((retrySticky?.type === "oauth" ? retrySticky.index : undefined) ??
				sessionPreferredIndex ??
				candidates[0]?.selection.index)
			: undefined;
		// A definitive dead-grant verdict from the preflight below, carried to the
		// attempt loop so the same dead token is not sent a second time. Keyed by
		// the candidate object because the two candidate shapes (ranked and plain)
		// have no common field to hang it on, and positional indices shift under a
		// concurrent disable.
		const preflightDefinitiveErrors = new WeakMap<object, unknown>();
		await Promise.all(
			candidates.map(async candidate => {
				const force = forceRefreshIndex !== undefined && candidate.selection.index === forceRefreshIndex;
				const initialCredentialId = this.#getStoredCredentials(provider)[candidate.selection.index]?.id;
				let syncedPeerCredential = false;
				if (initialCredentialId !== undefined) {
					const beforeSync = candidate.selection.credential;
					if (!this.#syncOAuthSelectionFromStore(provider, candidate.selection, initialCredentialId)) return;
					syncedPeerCredential = !authCredentialEquals(beforeSync, candidate.selection.credential);
				}
				const hasFreshAccess = Date.now() + OAUTH_REFRESH_SKEW_MS < candidate.selection.credential.expires;
				if ((!force || syncedPeerCredential) && hasFreshAccess) return;
				const latestCredential = this.#getCredentialsForProvider(provider)[candidate.selection.index];
				if (
					!force &&
					latestCredential?.type === "oauth" &&
					Date.now() + OAUTH_REFRESH_SKEW_MS < latestCredential.expires
				) {
					candidate.selection.credential = latestCredential;
					return;
				}
				try {
					const credentialId = this.#getStoredCredentials(provider)[candidate.selection.index]?.id;
					// Hand #refreshOAuthCredential a stale clone (expires:0) so its
					// not-yet-expired short-circuit doesn't suppress the forced
					// re-mint; an in-flight peer refresh is still awaited via the
					// per-credential single-flight.
					const refreshTarget = force
						? { ...candidate.selection.credential, expires: 0 }
						: candidate.selection.credential;
					const refreshedCredentials = await this.#refresher.refreshOAuthCredential(
						provider,
						refreshTarget,
						credentialId,
						options?.signal,
					);
					const updated: OAuthCredential = {
						...candidate.selection.credential,
						...refreshedCredentials,
						type: "oauth",
					};
					candidate.selection.credential = updated;
					if (credentialId !== undefined) {
						const idx = this.#persistRefreshedCredentialById(provider, credentialId, updated);
						if (idx !== -1) candidate.selection.index = idx;
					} else {
						this.#replaceCredentialAt(provider, candidate.selection.index, updated);
					}
				} catch (error) {
					// Recovery for definitive failures (incl. peer rotation) lives in
					// #tryOAuthCredential; log instead of swallowing silently — a bare
					// catch here hid stale-refresh-token replays from concurrent
					// sessions (one-turn 401 "Invalid authentication credentials").
					logger.debug("OAuth preflight refresh failed", {
						provider,
						index: candidate.selection.index,
						error: String(error),
					});
					// A definitive rejection means the grant is dead, so the attempt
					// loop must not spend a round trip re-asking. Hand it the verdict;
					// a transient failure is deliberately NOT carried, because there
					// the retry IS the recovery.
					if (AIError.isDefinitiveOAuthFailure(String(error))) {
						preflightDefinitiveErrors.set(candidate, error);
					}
				}
			}),
		);

		// The strict pass tries a usable account before an exhausted one, which is what makes quota
		// fallback work. A chosen account without a confirmed refusal is exempt: a hold can be a prediction,
		// and skipping the chosen account over a prediction is what left a redeemed limit reset
		// unable to spend the very account it belonged to. With movement off the home account is
		// exempt for the same reason — it is the one account allowed to serve, blocked or not. Every
		// other account still waits for the blocked-allowing pass, and a dead grant still falls through
		// to a sibling from either pass, because auth death is the provider's verdict rather than ours.
		const passes: Array<{
			allowBlocked: boolean;
			enforcePlanRequirement: boolean;
		}> = [
			{ allowBlocked: false, enforcePlanRequirement },
			{ allowBlocked: true, enforcePlanRequirement },
		];
		if (enforcePlanRequirement) passes.push({ allowBlocked: true, enforcePlanRequirement: false });

		for (const pass of passes) {
			for (const candidate of candidates) {
				const resolved = await this.#tryOAuthCredential(
					provider,
					candidate.selection,
					providerKey,
					sessionId,
					options,
					{
						checkUsage,
						allowBlocked: pass.allowBlocked || candidate.selection.index === chosenIndex || candidate === home,
						prefetchedUsage: candidate.usage,
						usagePrechecked: candidate.usageChecked,
						planRequirement,
						enforcePlanRequirement: pass.enforcePlanRequirement,
						strategy,
						rankingContext,
						blockScope,
						preflightDefinitiveError: preflightDefinitiveErrors.get(candidate),
					},
				);
				if (resolved) return resolved;
				// An aborted caller needs no key, and trying the next account would record this session
				// on it: the abort would move the session.
				if (options?.signal?.aborted) return undefined;
			}
		}

		return undefined;
	}

	#syncOAuthSelectionFromStore(
		provider: string,
		selection: { credential: OAuthCredential; index: number },
		credentialId: number,
	): boolean {
		const latestRows = this.#store.listAuthCredentials(provider);
		this.#setStoredCredentials(
			provider,
			latestRows.map(row => ({ id: row.id, credential: row.credential })),
		);
		const latestIndex = latestRows.findIndex(row => row.id === credentialId);
		if (latestIndex === -1) return false;
		const latest = latestRows[latestIndex];
		if (latest?.credential.type !== "oauth") return false;
		selection.index = latestIndex;
		selection.credential = latest.credential;
		return true;
	}

	async #prepareOAuthCredentialForRequest(
		provider: string,
		selection: { credential: OAuthCredential; index: number },
		options: AuthApiKeyOptions | undefined,
	): Promise<boolean> {
		const stored = this.#getStoredCredentials(provider);
		const selected = stored[selection.index];
		if (selected?.credential.type !== "oauth") return false;

		const prepare = this.#store.prepareForRequest?.bind(this.#store);
		if (prepare) {
			await prepare(selected.id, { signal: options?.signal });
		}
		return this.#syncOAuthSelectionFromStore(provider, selection, selected.id);
	}

	/** Attempts to use a single OAuth credential, checking usage and refreshing token. */
	async #tryOAuthCredential(
		provider: Provider,
		selection: { credential: OAuthCredential; index: number },
		providerKey: string,
		sessionId: string | undefined,
		options: AuthApiKeyOptions | undefined,
		usageOptions: OAuthAttemptOptions,
	): Promise<OAuthResolutionResult | undefined> {
		const {
			allowBlocked,
			prefetchedUsage = null,
			usagePrechecked = false,
			blockScope,
			allowFallback = true,
			preflightDefinitiveError,
		} = usageOptions;
		if (!allowBlocked && this.#blocks.isCredentialBlocked(provider, providerKey, selection.index, blockScope)) {
			return undefined;
		}

		if (!(await this.#prepareOAuthCredentialForRequest(provider, selection, options))) {
			return undefined;
		}
		// Capture the row id once, immediately after #prepareOAuthCredentialForRequest
		// resynced selection.index from the store. A concurrent disable during the
		// usage/refresh awaits below can shift positional indices, so every later
		// refresh / persist / CAS-disable addresses the row by this stable id.
		const credentialId = this.#getStoredCredentials(provider)[selection.index]?.id;

		const gate = buildOAuthUsageGate(provider, providerKey, selection, options?.modelId, usageOptions);
		let usage: UsageReport | null = null;
		if (gate.needsUsage) {
			usage = usagePrechecked
				? prefetchedUsage
				: await this.#usage.reportFor(provider, selection.credential, {
						...options,
						timeoutMs: this.#usage.requestTimeoutMs,
					});
			if (this.#usageRulesOutCredential(gate, usage)) return undefined;
		}

		try {
			// The preflight already refreshed this credential in this same call and
			// the provider rejected the grant definitively. The token is single-use
			// and now dead, so asking again is a guaranteed second 400: reuse the
			// verdict and drop into the handling below, which is where disabling
			// (and the peer-rotation re-read that can still rescue the row) lives.
			if (preflightDefinitiveError !== undefined) throw preflightDefinitiveError;
			return await this.#refreshOAuthSelection(gate, credentialId, sessionId, options, usage);
		} catch (error) {
			return this.#onOAuthRefreshFailure(error, {
				provider,
				providerKey,
				selection,
				credentialId,
				sessionId,
				options,
				allowFallback,
			});
		}
	}

	/**
	 * Refreshes the selected credential, persists the refreshed row and checks usage again when the
	 * refresh rotated onto another account; `usage` is the report read before the refresh.
	 */
	async #refreshOAuthSelection(
		gate: OAuthUsageGate,
		credentialId: number | undefined,
		sessionId: string | undefined,
		options: AuthApiKeyOptions | undefined,
		usage: UsageReport | null,
	): Promise<OAuthResolutionResult | undefined> {
		const { provider, selection } = gate;
		// Refresh first through the broker-aware single-flighted machinery so transient failures
		// surface as network errors (5-min temp block) instead of `getOAuthApiKey`'s "expired"
		// precondition error, which the definitive-failure regex would otherwise classify as auth
		// failure and soft-disable a still-valid credential.
		const refreshed = await this.#refresher.refreshOAuthCredential(
			provider,
			selection.credential,
			credentialId,
			options?.signal,
		);
		let result: { newCredentials: OAuthCredentials; apiKey: string } | null = null;
		let updated = mergeRefreshedOAuthCredential(selection.credential, refreshed);
		try {
			result = await this.#oauthApiKeyFor(provider, refreshed);
			if (result) updated = mergeRefreshedOAuthCredential(selection.credential, result.newCredentials);
		} finally {
			// Persisted even when deriving the key throws: the refresh flight leaves a rotation to the
			// callers that receive it, and the provider has already spent the old refresh token.
			if (credentialId !== undefined) {
				const idx = this.#persistRefreshedCredentialById(provider, credentialId, updated);
				if (idx !== -1) selection.index = idx;
			} else {
				this.#replaceCredentialAt(provider, selection.index, updated);
			}
		}
		if (!result) return undefined;
		if (gate.needsUsage) {
			const current =
				selection.credential.accountId === updated.accountId
					? usage
					: await this.#usage.reportFor(provider, updated, {
							...options,
							timeoutMs: this.#usage.requestTimeoutMs,
						});
			if (this.#usageRulesOutCredential(gate, current)) return undefined;
		}
		this.#recordOAuthBearerCredentialId(provider, result.apiKey, credentialId);
		this.#recordSessionCredential(provider, sessionId, "oauth", selection.index);
		return { apiKey: result.apiKey, credential: updated, credentialId };
	}

	/** Whether `usage` rules the credential out; a reached scoped limit also blocks its row until the reset. */
	#usageRulesOutCredential(gate: OAuthUsageGate, usage: UsageReport | null): boolean {
		if (gate.applyPlanFilter && getOpenAICodexPlanEligibility(usage, gate.planRequirement) !== true) return true;
		if (!gate.limits || !usage) return false;
		const scopedLimits = getScopedUsageLimits(gate.limits.strategy, usage, gate.limits.rankingContext);
		const isCodexAllowedOverage = gate.provider === "openai-codex" && usage?.metadata?.allowed === true;
		if (!isCodexAllowedOverage && isUsageLimitReached(scopedLimits)) {
			const resetAtMs = getUsageResetAtMs(scopedLimits, Date.now());
			this.#blocks.markCredentialBlocked(
				gate.provider,
				gate.providerKey,
				gate.selection.index,
				resetAtMs ?? Date.now() + DEFAULT_CREDENTIAL_BACKOFF_MS,
				gate.blockScope,
				gate.provider === "google-antigravity" ? getUsagePredictionWindow(scopedLimits) : undefined,
			);
			return true;
		}
		return false;
	}

	/** The API key a request sends for `credentials`, which must hold an unexpired access token. */
	async #oauthApiKeyFor(
		provider: Provider,
		credentials: OAuthCredentials,
	): Promise<{ newCredentials: OAuthCredentials; apiKey: string } | null> {
		const customProvider = getOAuthProvider(provider);
		if (customProvider) {
			const apiKey = customProvider.getApiKey ? customProvider.getApiKey(credentials) : credentials.access;
			return { newCredentials: credentials, apiKey };
		}
		return getOAuthApiKey(provider as OAuthProvider, { [provider]: credentials });
	}

	/**
	 * Handles a failed refresh of one credential. A transient failure (network, 5xx) blocks the row
	 * for five minutes and keeps it. A definitive auth failure disables the row and re-resolves onto a
	 * sibling, unless a peer process rotated the row's token first.
	 */
	async #onOAuthRefreshFailure(
		error: unknown,
		attempt: OAuthRefreshAttempt,
	): Promise<OAuthResolutionResult | undefined> {
		const { provider, providerKey, selection, credentialId, sessionId, options, allowFallback } = attempt;
		const errorMsg = String(error);
		const isDefinitiveFailure = AIError.isDefinitiveOAuthFailure(errorMsg);

		logger.warn("OAuth token refresh failed", {
			provider,
			index: selection.index,
			error: errorMsg,
			isDefinitiveFailure,
		});

		if (!isDefinitiveFailure) {
			// The caller's own abort says nothing about the account. Blocking the row for it moved the
			// next turn onto a sibling for five minutes because ESC landed during a refresh.
			if (options?.signal?.aborted) return undefined;
			// The refresh runs inside the skew window, before the access token expires. A transient
			// failure there leaves a token the provider still accepts, so it serves this request and
			// the next one past the skew tries the refresh again.
			if (Date.now() < selection.credential.expires) {
				const served = await this.#oauthApiKeyFor(provider, selection.credential).catch(() => null);
				if (served) {
					this.#recordOAuthBearerCredentialId(provider, served.apiKey, credentialId);
					this.#recordSessionCredential(provider, sessionId, "oauth", selection.index);
					return { apiKey: served.apiKey, credential: selection.credential, credentialId };
				}
			}
			this.#blocks.markCredentialBlocked(provider, providerKey, selection.index, Date.now() + 5 * 60 * 1000);
			return undefined;
		}
		// The credential at this index may have been rotated by another process between
		// our in-memory snapshot and the refresh attempt: Anthropic rotates refresh
		// tokens on every use, so the peer's success leaves our stored token invalid.
		// Re-read the row from disk before marking it disabled — if the persisted
		// refresh token has changed, the peer rotation succeeded and we should pick
		// up the new credential instead of soft-deleting the row that the peer just
		// updated.
		if (credentialId !== undefined && this.#rotatedByPeer(provider, credentialId, selection.credential.refresh)) {
			logger.debug("OAuth refresh race detected; another process rotated token first", {
				provider,
				index: selection.index,
				credentialId,
			});
			await this.reload();
			if (allowFallback) return this.#resolveOAuthSelection(provider, sessionId, options);
		}
		// The row is about to be disabled and the request will re-resolve onto a sibling. That is
		// a move, and it must be announced like the one `rotateSessionCredential` makes: park the
		// dying account's label NOW, while the row can still be named, and let the resolve that
		// serves emit the notice. Without this the move made here — the same auth death, found
		// by the resolver instead of by a rejected request — was the one silent move left.
		const siblingRemains = this.#getStoredCredentials(provider).some(
			row => row.credential.type === "oauth" && row.id !== credentialId,
		);
		if (credentialId !== undefined && siblingRemains && allowFallback) {
			this.#pendingFailover.set(provider, {
				from: { credentialId, label: this.#accountNoticeLabel(provider, credentialId) },
				reason: "auth",
				cause: authFailureCause(error),
				at: Date.now(),
			});
		}
		// Permanently disable invalid credentials with an explicit cause for inspection/debugging.
		// Use a CAS-style disable conditioned on the row still containing the stale credential
		// we tried to refresh, so a peer rotation that lands between the pre-check above and
		// this disable doesn't soft-delete the freshly-rotated row.
		const disableReason = `oauth refresh failed: ${errorMsg}`;
		const disabled =
			credentialId !== undefined
				? this.#disableCredentialByIdIfMatches(provider, credentialId, selection.credential, disableReason)
				: this.#tryDisableCredentialAtIfMatches(provider, selection.index, selection.credential, disableReason);
		if (!disabled) {
			logger.debug("OAuth refresh disable lost CAS; reloading after peer rotation", {
				provider,
				index: selection.index,
			});
			await this.reload();
			if (allowFallback) return this.#resolveOAuthSelection(provider, sessionId, options);
		}
		if (this.#getCredentialsForProvider(provider).some(credential => credential.type === "oauth") && allowFallback) {
			return this.#resolveOAuthSelection(provider, sessionId, options);
		}
		return undefined;
	}

	/** Whether the stored row `credentialId` holds an OAuth refresh token other than `refresh`. */
	#rotatedByPeer(provider: Provider, credentialId: number, refresh: string): boolean {
		const latest = this.#store.listAuthCredentials(provider).find(row => row.id === credentialId)?.credential;
		return latest?.type === "oauth" && latest.refresh !== refresh;
	}

	/**
	 * Peek at API key for a provider without refreshing OAuth tokens.
	 * Used for model discovery where we only need to know if credentials exist
	 * and get a best-effort token. For GitHub Copilot we preserve enterprise
	 * routing metadata so discovery can hit the correct host.
	 */
	async peekApiKey(provider: string): Promise<string | undefined> {
		if (provider === NEON_PROVIDER) return this.#activeNeonGrant();
		const runtimeKey = this.#runtimeOverrides.get(provider);
		if (runtimeKey) {
			return runtimeKey;
		}

		const configKey = this.#configOverrides.get(provider);
		if (configKey) {
			return configKey;
		}

		// Precedence: a deliberate OAuth/login credential wins, then an explicit env var,
		// then a stored static api_key (which may be a stale broker-migrated copy) as a last resort.
		const oauthSelection = this.#selectCredentialByType(provider, "oauth");
		if (oauthSelection) {
			const expiresAt = oauthSelection.credential.expires;
			if (Number.isFinite(expiresAt) && expiresAt > Date.now()) {
				if (provider === "github-copilot") {
					return JSON.stringify({
						token: oauthSelection.credential.access,
						enterpriseUrl: oauthSelection.credential.enterpriseUrl,
						apiEndpoint: oauthSelection.credential.apiEndpoint,
					});
				}
				return oauthSelection.credential.access;
			}
		}

		const loginApiKeySelection = this.#selectCredentialByType(
			provider,
			"api_key",
			undefined,
			credential => credential.type === "api_key" && credential.source === "login",
		);
		if (loginApiKeySelection) {
			return this.#configValueResolver(loginApiKeySelection.credential.key);
		}
		const fallbackKey = this.#configFallbacks.get(provider);
		if (fallbackKey) {
			return this.#configValueResolver(fallbackKey);
		}

		const envKey = getEnvApiKey(provider);
		if (envKey) return envKey;

		const apiKeySelection = this.#selectCredentialByType(provider, "api_key");
		if (apiKeySelection) {
			return this.#configValueResolver(apiKeySelection.credential.key);
		}

		if (this.#chatgptWebOAuthFallback(provider)) {
			const selection = this.#selectCredentialByType("openai-codex", "oauth");
			if (selection && Number.isFinite(selection.credential.expires) && selection.credential.expires > Date.now()) {
				return selection.credential.access;
			}
		}

		return this.#fallbackResolver?.(provider) ?? undefined;
	}

	/**
	 * Get API key for a provider.
	 * Priority (first match wins):
	 * 1. Runtime override (CLI --api-key)
	 * 2. Nonfallback config override (models.yml `providers.<name>.apiKey`)
	 * 3. OAuth token from storage (auto-refreshed)
	 * 4. API key persisted by a successful `/login`
	 * 5. Extension config fallback (including command-backed keys)
	 * 6. Environment variable
	 * 7. Stored API key (e.g. a broker-migrated copy) — last resort, so an explicit env var wins
	 * 8. Fallback resolver (models.yml custom providers, last-resort)
	 */
	async getApiKey(provider: string, sessionId?: string, options?: AuthApiKeyOptions): Promise<string | undefined> {
		if (provider === NEON_PROVIDER) return this.#activeNeonGrant();
		const runPin = this.#runOAuthCredentialIds.get(provider);
		if (runPin !== undefined) {
			const resolved = await this.#resolvePinnedOAuth(provider, runPin, options);
			if (resolved) options?.onCredentialSelected?.(String(runPin));
			return resolved?.apiKey;
		}

		// Runtime override takes highest priority
		const runtimeKey = this.#runtimeOverrides.get(provider);
		if (runtimeKey) {
			return runtimeKey;
		}

		// Config override: explicit apiKey pinned in models.yml beats the broker's
		// OAuth credentials. The user redirected a provider at a custom baseUrl
		// (e.g. an auth-gateway) and supplied the bearer for that endpoint —
		// honor it instead of forwarding an upstream OAuth token that the proxy
		// won't accept.
		const configKey = this.#configOverrides.get(provider);
		if (configKey) {
			return configKey;
		}

		// Precedence: a deliberate OAuth/login credential wins, then an explicit env var,
		// then a stored static api_key (which may be a stale broker-migrated copy) as a last resort.
		const oauthResolved = await this.#resolveOAuthSelection(provider, sessionId, options);
		if (oauthResolved) {
			if (oauthResolved.credentialId !== undefined)
				options?.onCredentialSelected?.(String(oauthResolved.credentialId));
			return oauthResolved.apiKey;
		}
		const loginApiKeySelection = await this.#selectApiKeyCredential(
			provider,
			sessionId,
			options,
			credential => credential.source === "login",
		);
		if (loginApiKeySelection) {
			this.#recordSessionCredential(provider, sessionId, "api_key", loginApiKeySelection.index);
			const id = this.#getStoredCredentials(provider)[loginApiKeySelection.index]?.id;
			if (id !== undefined) options?.onCredentialSelected?.(String(id));
			return this.#configValueResolver(loginApiKeySelection.credential.key);
		}

		// Past OAuth: the session sticky (if any) is stale — the request authenticates via
		// env/api_key/fallback, not OAuth, so clear it now so getOAuthAccountId() correctly
		// suppresses account_uuid for this session.
		if (sessionId) this.#routing.forgetStickySessionCredential(provider, sessionId);

		const fallbackKey = this.#configFallbacks.get(provider);
		if (fallbackKey) {
			return this.#configValueResolver(fallbackKey);
		}
		const envKey = getEnvApiKey(provider);
		if (envKey) return envKey;
		const apiKeySelection = await this.#selectApiKeyCredential(
			provider,
			sessionId,
			options,
			credential => credential.source !== "login",
		);
		if (apiKeySelection) {
			this.#recordSessionCredential(provider, sessionId, "api_key", apiKeySelection.index);
			const id = this.#getStoredCredentials(provider)[apiKeySelection.index]?.id;
			if (id !== undefined) options?.onCredentialSelected?.(String(id));
			return this.#configValueResolver(apiKeySelection.credential.key);
		}

		if (this.#chatgptWebOAuthFallback(provider)) {
			const resolved = await this.#resolveOAuthSelection("openai-codex", sessionId, options);
			if (resolved) {
				if (resolved.credentialId !== undefined) options?.onCredentialSelected?.(String(resolved.credentialId));
				return resolved.apiKey;
			}
		}

		// Fall back to custom resolver (e.g., models.json custom providers)
		return this.#fallbackResolver?.(provider) ?? undefined;
	}

	/**
	 * Resolve the OAuth credential for `provider`, refreshing through the same
	 * pipeline as {@link AuthStorage.getApiKey} but returning the refreshed
	 * {@link OAuthAccess} (raw access token + identity metadata) instead of
	 * the API-key bytes.
	 *
	 * Use this when the caller needs to inject identity headers alongside the
	 * bearer (Codex `chatgpt-account-id`, Google `project`, GitHub
	 * `enterpriseUrl`). For pure "give me the bytes for `Authorization`"
	 * scenarios, prefer {@link AuthStorage.getApiKey}.
	 *
	 * Returns `undefined` when no OAuth credential is available, the
	 * credential fails to refresh, or runtime/config overrides have replaced
	 * OAuth with an explicit API key.
	 */
	async getOAuthAccess(
		provider: string,
		sessionId?: string,
		options?: AuthApiKeyOptions,
	): Promise<OAuthAccess | undefined> {
		if (provider === NEON_PROVIDER) return undefined;
		// Runtime / config overrides intentionally short-circuit OAuth: when the
		// user has pinned an API key, they expect the OAuth identity to be
		// suppressed (same contract as `getOAuthAccountId`).
		const runPin = this.#runOAuthCredentialIds.get(provider);
		if (runPin === undefined && this.hasApiKeyOverride(provider)) return undefined;
		const resolved =
			runPin === undefined
				? await this.#resolveOAuthSelection(provider, sessionId, options)
				: await this.#resolvePinnedOAuth(provider, runPin, options);
		if (!resolved) return undefined;
		const { credential, credentialId } = resolved;
		return {
			accessToken: credential.access,
			credentialId,
			accountId: credential.accountId,
			email: credential.email,
			projectId: credential.projectId,
			enterpriseUrl: credential.enterpriseUrl,
			apiEndpoint: credential.apiEndpoint,
			orgId: credential.orgId,
			orgName: credential.orgName,
		};
	}

	/** Pin a stored OAuth row for this AuthStorage instance only. Position is zero-based, as in listOAuthAccounts. */
	pinOAuthAccountForRun(provider: string, position: number): boolean {
		const id = this.listOAuthAccounts(provider)[position]?.credentialId;
		if (id === undefined) return false;
		this.#runOAuthCredentialIds.set(provider, id);
		return true;
	}

	hasRunOAuthPin(provider: string): boolean {
		return this.#runOAuthCredentialIds.has(provider);
	}

	#findPinnedOAuthSelection(provider: string, id: number): StoredOAuthSelection | undefined {
		const entries = this.#getStoredCredentials(provider);
		const index = entries.findIndex(entry => entry.id === id);
		const credential = entries[index]?.credential;
		return credential?.type === "oauth" ? { credential, credentialId: id, index } : undefined;
	}

	async #resolvePinnedOAuth(
		provider: string,
		id: number,
		options: AuthApiKeyOptions | undefined,
	): Promise<OAuthResolutionResult | undefined> {
		const selection = this.#findPinnedOAuthSelection(provider, id);
		if (!selection) return undefined;
		const resolved = await this.#tryOAuthCredential(
			provider,
			selection,
			getProviderTypeKey(provider, "oauth"),
			undefined,
			options,
			// A diagnostic pin asks this account. Local plan checks must not preempt its response.
			{ checkUsage: false, allowBlocked: true, allowFallback: false, planRequirement: "none" },
		);
		return resolved?.credentialId === id ? resolved : undefined;
	}

	/** Stored OAuth credentials for `provider` in stable order, paired with their full-list index and row id. */
	#getStoredOAuthSelections(provider: string): StoredOAuthSelection[] {
		return this.#getStoredCredentials(provider)
			.map((entry, index) => ({
				credentialId: entry.id,
				credential: entry.credential,
				index,
			}))
			.filter((entry): entry is StoredOAuthSelection => entry.credential.type === "oauth");
	}

	/** Refresh one stored OAuth selection and shape it as an {@link OAuthAccessResolution}. */
	async #resolveStoredOAuthAccess(
		provider: string,
		selection: StoredOAuthSelection,
		providerKey: string,
		options: AuthApiKeyOptions | undefined,
	): Promise<OAuthAccessResolution> {
		try {
			const resolved = await this.#tryOAuthCredential(
				provider,
				{ credential: selection.credential, index: selection.index },
				providerKey,
				undefined,
				options,
				{ checkUsage: false, allowBlocked: true, allowFallback: false },
			);
			if (!resolved) {
				return {
					ok: false,
					credentialId: selection.credentialId,
					accountId: selection.credential.accountId,
					email: selection.credential.email,
					projectId: selection.credential.projectId,
					enterpriseUrl: selection.credential.enterpriseUrl,
					orgId: selection.credential.orgId,
					orgName: selection.credential.orgName,
					error: "OAuth access unavailable",
				};
			}
			const { credential } = resolved;
			return {
				ok: true,
				credentialId: selection.credentialId,
				accessToken: credential.access,
				accountId: credential.accountId,
				email: credential.email,
				projectId: credential.projectId,
				enterpriseUrl: credential.enterpriseUrl,
				orgId: credential.orgId,
				orgName: credential.orgName,
			};
		} catch (error) {
			return {
				ok: false,
				credentialId: selection.credentialId,
				accountId: selection.credential.accountId,
				email: selection.credential.email,
				projectId: selection.credential.projectId,
				enterpriseUrl: selection.credential.enterpriseUrl,
				orgId: selection.credential.orgId,
				orgName: selection.credential.orgName,
				error: errorMessage(error),
			};
		}
	}

	/**
	 * Read-only list of stored OAuth accounts for `provider` in stable storage
	 * order, WITHOUT refreshing any token. The array position (0-based) is the
	 * selector accepted by {@link AuthStorage.getOAuthAccessAt}; a "pick the Nth
	 * account" UI should render `position + 1`.
	 */
	listOAuthAccounts(provider: string): OAuthAccountSummary[] {
		if (this.hasApiKeyOverride(provider)) {
			return [];
		}
		return this.#getStoredOAuthSelections(provider).map((selection, position) => ({
			position,
			credentialId: selection.credentialId,
			accountId: selection.credential.accountId,
			email: selection.credential.email,
			projectId: selection.credential.projectId,
			enterpriseUrl: selection.credential.enterpriseUrl,
			orgId: selection.credential.orgId,
			orgName: selection.credential.orgName,
		}));
	}

	/**
	 * Resolve every stored OAuth credential for `provider` independently.
	 *
	 * Refreshes credentials through the same broker/local path as
	 * {@link AuthStorage.getOAuthAccess}, but does not rank, round-robin, or
	 * stop after the first usable account. Intended for diagnostics that must
	 * exercise each stored account exactly once.
	 */
	async getOAuthAccesses(provider: string, options?: AuthApiKeyOptions): Promise<OAuthAccessResolution[]> {
		if (this.hasApiKeyOverride(provider)) {
			return [];
		}
		const providerKey = getProviderTypeKey(provider, "oauth");
		return Promise.all(
			this.#getStoredOAuthSelections(provider).map(selection =>
				this.#resolveStoredOAuthAccess(provider, selection, providerKey, options),
			),
		);
	}

	/**
	 * Resolve a single stored OAuth credential by its account position (0-based,
	 * matching {@link AuthStorage.listOAuthAccounts}). Refreshes ONLY that
	 * credential ({@link #resolveStoredOAuthAccess} runs with `allowFallback:
	 * false`), so — unlike {@link AuthStorage.getOAuthAccesses} — a definitive
	 * failure of the targeted account surfaces as a failed resolution rather than
	 * silently rotating or rate-tripping a sibling.
	 *
	 * Returns `undefined` when `position` is out of range or runtime/config
	 * overrides have replaced OAuth with an explicit API key.
	 */
	async getOAuthAccessAt(
		provider: string,
		position: number,
		options?: AuthApiKeyOptions,
	): Promise<OAuthAccessResolution | undefined> {
		if (this.hasApiKeyOverride(provider)) {
			return undefined;
		}
		const selection = this.#getStoredOAuthSelections(provider)[position];
		if (!selection) return undefined;
		const providerKey = getProviderTypeKey(provider, "oauth");
		return this.#resolveStoredOAuthAccess(provider, selection, providerKey, options);
	}

	/**
	 * List saved rate-limit resets for every stored OAuth account of each
	 * reset-capable provider (or only `provider`), fetched LIVE from the
	 * provider's reset route: Codex `wham/rate-limit-reset-credits`, Anthropic
	 * `api/oauth/usage?cedar_ember=1`.
	 *
	 * This deliberately bypasses the usage-report cache: both usage endpoints
	 * are IP-rate-limited and may serve stale (or pre-feature) snapshots when
	 * many accounts are polled, which would hide redeemable credits. One entry
	 * per account, with the session's active account of each provider flagged
	 * and unreachable accounts carrying an `error`.
	 */
	async listResetCredits(options?: {
		provider?: ResetCreditProvider;
		sessionId?: string;
		baseUrlResolver?: (provider: string) => string | undefined;
		signal?: AbortSignal;
	}): Promise<ResetCreditAccountStatus[]> {
		const providers = options?.provider ? [options.provider] : RESET_CREDIT_PROVIDERS;
		const perProvider = await Promise.all(
			providers.map(provider => this.#listProviderResetCredits(provider, options)),
		);
		return perProvider.flat();
	}

	async #listProviderResetCredits(
		provider: ResetCreditProvider,
		options:
			| {
					sessionId?: string;
					baseUrlResolver?: (provider: string) => string | undefined;
					signal?: AbortSignal;
			  }
			| undefined,
	): Promise<ResetCreditAccountStatus[]> {
		const accesses = await this.getOAuthAccesses(provider);
		if (accesses.length === 0) return [];
		const baseUrl = options?.baseUrlResolver?.(provider);
		const activeId = this.getOAuthAccountIdentity(provider, options?.sessionId);
		return Promise.all(
			accesses.map(async (access): Promise<ResetCreditAccountStatus> => {
				const active =
					!!activeId &&
					((!!activeId.accountId && activeId.accountId === access.accountId) ||
						(!!activeId.email && activeId.email === access.email));
				const base = {
					provider,
					credentialId: access.credentialId,
					accountId: access.accountId,
					email: access.email,
					active,
				};
				if (!access.ok) return { ...base, availableCount: 0, credits: [], error: access.error };
				const auth = {
					accessToken: access.accessToken,
					baseUrl,
					fetch: this.#usage.fetch,
					signal: options?.signal,
				};
				if (provider === "anthropic") {
					const read = await fetchAnthropicResetStatus(auth);
					if (!read)
						return {
							...base,
							availableCount: 0,
							credits: [],
							error: "Failed to load usage resets",
						};
					const now = Date.now();
					return {
						...base,
						availableCount: anthropicResetAvailableCount(read.status, now),
						credits: anthropicResetCredits(read.status, now).credits ?? [],
					};
				}
				const list = await listCodexResetCredits({
					...auth,
					accountId: access.accountId,
				});
				if (!list)
					return {
						...base,
						availableCount: 0,
						credits: [],
						error: "Failed to load saved resets",
					};
				return {
					...base,
					availableCount: list.availableCount,
					credits: list.credits.map(credit => ({
						id: credit.id,
						title: credit.title,
						grantedAt: credit.grantedAt,
						expiresAt: credit.expiresAt,
						status: credit.status,
					})),
				};
			}),
		);
	}

	/**
	 * Redeem one saved rate-limit reset for a specific stored account of
	 * `target.provider` (OpenAI Codex saved resets, Anthropic usage-limit resets).
	 *
	 * Resolves a fresh access token for the target account, picks a credit (the
	 * given `creditId`, else the provider's next redeemable one), spends it, and
	 * invalidates the cached usage report so the next `/usage` reflects the
	 * reset. Never throws for business outcomes — inspect the returned `code`.
	 */
	async redeemResetCredit(options: {
		target: ResetCreditTarget;
		creditId?: string;
		baseUrlResolver?: (provider: string) => string | undefined;
		signal?: AbortSignal;
	}): Promise<ResetCreditRedeemOutcome> {
		const { target } = options;
		const provider = target.provider;
		const baseUrl = options.baseUrlResolver?.(provider);
		const accesses = await this.getOAuthAccesses(provider);
		const match = accesses.find(
			access =>
				(target.credentialId !== undefined && access.credentialId === target.credentialId) ||
				(!!target.accountId && access.accountId === target.accountId) ||
				(!!target.email && access.email === target.email),
		);
		if (!match) {
			return {
				ok: false,
				code: "no_account",
				provider,
				accountId: target.accountId,
				email: target.email,
			};
		}
		const who = { provider, accountId: match.accountId, email: match.email };
		if (!match.ok) return { ok: false, code: "account_unavailable", ...who };

		const auth = { accessToken: match.accessToken, baseUrl, fetch: this.#usage.fetch, signal: options.signal };
		const spent =
			provider === "anthropic"
				? await spendAnthropicReset(match, auth, options.creditId)
				: await spendCodexReset(match, auth, options.creditId);
		if (spent.code === "reset") {
			this.#usage.invalidateProvider(provider, baseUrl);
			if (this.#store.invalidateUsageCache) {
				await this.#store.invalidateUsageCache(options.signal).catch(err => {
					logger.debug("Failed to notify store of stale usage", { err });
				});
			}
			// The window this credential was blocked on (by markUsageLimitReached)
			// is now reset, so lift its temporary block — otherwise selection
			// keeps skipping/under-ranking the freshly-reset account.
			if (match.credentialId !== undefined) this.clearCredentialBlocks(provider, match.credentialId);
		}
		return {
			ok: spent.code === "reset",
			code: spent.code,
			creditId: spent.creditId,
			...who,
		};
	}

	/**

	 * Force-invalidate cached usage reports so the next fetch retrieves fresh
	 * values from upstream providers. If `provider` is specified, only that
	 * provider's credentials are invalidated; otherwise, all credentials in the
	 * store are invalidated. `baseUrlResolver` must match the one used to fetch:
	 * report cache keys include the base URL, so a sidecar-served provider's
	 * entries are only evicted when the same URL is supplied.
	 */
	invalidateUsageCache(provider?: string, signal?: AbortSignal): Promise<void> {
		return this.#usage.invalidate(provider, signal);
	}

	/**
	 * Lift every temporary rate-limit block on one credential: the persisted rows, and the
	 * in-memory backoff under the bare `provider:<type>` key and its scoped `\0` derivatives.
	 *
	 * Public because a block is OUR prediction, not a fact the provider is holding us to, and it
	 * outlives the thing that justified it. Two ways that happens: a saved reset is redeemed (the
	 * window the block described no longer exists), and the provider lifts a limit by some route
	 * this process never sees — a reset redeemed on the provider's own site, a plan
	 * change, a support credit. Nothing but time cleared a block in the second case, so an account
	 * the provider would serve today sat unusable behind a countdown for as long as the stale
	 * deadline ran, and an explicit choice of account lost to it.
	 *
	 * The block is keyed by the credential's OWN type. It read `oauth` unconditionally, so a
	 * blocked API-key row could not be lifted by anything, including the redeem path.
	 */
	clearCredentialBlocks(provider: string, credentialId: number): void {
		try {
			this.deleteCredentialBlocks(credentialId);
		} catch (err) {
			logger.debug("Failed to clear persisted credential blocks", {
				err,
				provider,
				credentialId,
			});
		}
		// A lifted hold is a statement that this account should be tried again, so it
		// also retires the auth-death mark: the provider, not a mark this process made, gets to say
		// whether the grant still works.
		this.#authDeadCredentials.delete(credentialId);
		if (provider === "google-antigravity") {
			const prefix = `${credentialId}:`;
			for (const key of this.#confirmedAntigravityQuota.keys()) {
				if (key.startsWith(prefix)) {
					this.#confirmedAntigravityQuota.delete(key);
				}
			}
		}

		const stored = this.#getStoredCredentials(provider);
		const index = stored.findIndex(entry => entry.id === credentialId);
		if (index < 0) return;
		this.#blocks.clearCredentialBlocks(getProviderTypeKey(provider, stored[index]!.credential.type), index);
	}

	#reconcileCodexUsageBlockForCredential(provider: Provider, credentialId: number, report: UsageReport): void {
		if (!isHealthyCodexUsageReport(report)) return;
		const providerKey = getProviderTypeKey(provider, "oauth");
		const credentialIndex = this.#getStoredCredentials(provider).findIndex(entry => entry.id === credentialId);
		if (credentialIndex < 0) return;
		// Mirror selection: consult the same strategy scope `markUsageLimitReached`
		// persists under, else a scoped block is invisible here and never healed.
		const blockScope = this.#rankingStrategyResolver?.(provider)?.blockScope?.({});
		const blockedUntilMs = this.#blocks.getCredentialBlockedUntil(provider, providerKey, credentialIndex, blockScope);
		if (blockedUntilMs === undefined) return;
		// `/usage` can lag the request path that just returned 429. Fresh local or
		// broker-sourced blocks get one usage-cache window before healthy reports may
		// clear them.
		const nowMs = Date.now();
		const localReconcileAfterMs = this.#blocks.reconcileAfterMs(providerKey, blockScope, credentialIndex);
		const getStoreReconcileAfter = this.#store.getCredentialBlockReconcileAfter?.bind(this.#store);
		const storeGlobalProbeAfterMs = getStoreReconcileAfter?.(credentialId, providerKey, "") ?? 0;
		const storeScopedProbeAfterMs = getStoreReconcileAfter?.(credentialId, providerKey, blockScope ?? "") ?? 0;
		if (Math.max(localReconcileAfterMs, storeGlobalProbeAfterMs, storeScopedProbeAfterMs) > nowMs) {
			return;
		}
		this.clearCredentialBlocks(provider, credentialId);
		logger.info("Cleared stale Codex usage-limit block after healthy live usage report", {
			credentialId,
			provider,
			clearedBlockedUntilMs: blockedUntilMs,
		});
	}

	#reconcileCodexUsageBlock(request: UsageRequestDescriptor, report: UsageReport): void {
		if (request.provider !== "openai-codex") return;
		const credentialId = this.#getStoredCredentials(request.provider).find(
			isUsageCredentialRow(request.credential),
		)?.id;
		if (credentialId === undefined) return;
		this.#reconcileCodexUsageBlockForCredential(request.provider, credentialId, report);
	}

	#findStoredCredentialIdsForUsageReport(report: UsageReport): number[] {
		if (report.provider !== "openai-codex") return [];
		const email = getUsageReportMetadataValue(report, "email")?.toLowerCase();
		const accountId = (
			getUsageReportMetadataValue(report, "accountId") ?? getUsageReportScopeAccountId(report)
		)?.toLowerCase();
		if (!email && !accountId) return [];
		const matches: number[] = [];
		for (const entry of this.#getStoredCredentials(report.provider)) {
			const credential = entry.credential;
			if (credential.type !== "oauth") continue;
			const credentialEmail = credential.email?.trim().toLowerCase();
			const credentialAccountId = credential.accountId?.trim().toLowerCase();
			if ((email && credentialEmail === email) || (accountId && credentialAccountId === accountId)) {
				matches.push(entry.id);
			}
		}
		return matches;
	}

	#reconcileCodexUsageBlocksFromReports(reports: UsageReport[]): void {
		const reconciled = new Set<number>();
		for (const report of reports) {
			if (!isHealthyCodexUsageReport(report)) continue;
			for (const credentialId of this.#findStoredCredentialIdsForUsageReport(report)) {
				if (reconciled.has(credentialId)) continue;
				reconciled.add(credentialId);
				this.#reconcileCodexUsageBlockForCredential(report.provider, credentialId, report);
			}
		}
	}

	async #credentialMatchesApiKey(credential: AuthCredential, apiKey: string): Promise<boolean> {
		if (credential.type === "api_key") {
			return (await this.#configValueResolver(credential.key)) === apiKey;
		}
		if (credential.access === apiKey) return true;
		return extractStructuredApiKeyToken(apiKey) === credential.access;
	}

	async invalidateCredentialMatching(
		provider: string,
		apiKey: string,
		options?: InvalidateCredentialMatchingOptions,
	): Promise<boolean>;
	async invalidateCredentialMatching(provider: string, apiKey: string, signal?: AbortSignal): Promise<boolean>;
	async invalidateCredentialMatching(
		provider: string,
		apiKey: string,
		optionsOrSignal?: InvalidateCredentialMatchingOptions | AbortSignal,
	): Promise<boolean> {
		const signal = isAbortSignalOption(optionsOrSignal) ? optionsOrSignal : optionsOrSignal?.signal;
		const sessionId = isAbortSignalOption(optionsOrSignal) ? undefined : optionsOrSignal?.sessionId;
		const stored = this.#getStoredCredentials(provider);
		let matched: { id: number; type: AuthCredential["type"]; index: number } | undefined;
		for (let index = 0; index < stored.length; index++) {
			const entry = stored[index];
			if (entry && (await this.#credentialMatchesApiKey(entry.credential, apiKey))) {
				matched = { id: entry.id, type: entry.credential.type, index };
				break;
			}
		}

		if (!matched) {
			await this.reload();
			return false;
		}

		this.#routing.clearSessionCredential(provider, sessionId);
		// This is the auth-death path (the gateway's usage-limit case never reaches here), so the
		// grant is refused for the same purposes `rotateSessionCredential` refuses one: an explicit
		// choice stops pinning traffic to it, ordering with movement off sorts it last, and the move
		// the next resolve makes is announced rather than silent.
		this.#authDeadCredentials.add(matched.id);
		this.#blocks.markCredentialBlocked(
			provider,
			getProviderTypeKey(provider, matched.type),
			matched.index,
			Date.now() + DEFAULT_CREDENTIAL_BACKOFF_MS,
		);
		const failed = matched;
		const siblingRemains = stored.some(
			(entry, index) => index !== failed.index && entry.credential.type === failed.type,
		);
		if (siblingRemains) {
			this.#pendingFailover.set(provider, {
				from: { credentialId: matched.id, label: this.#accountNoticeLabel(provider, matched.id) },
				reason: "auth",
				cause: "credential rejected",
				at: Date.now(),
			});
		}

		const markSuspect = this.#store.markCredentialSuspect?.bind(this.#store);
		if (markSuspect) {
			await markSuspect(matched.id, { signal });
		} else {
			await this.reload();
		}

		const latestRows = this.#store.listAuthCredentials(provider);
		this.#setStoredCredentials(
			provider,
			latestRows.map(row => ({ id: row.id, credential: row.credential })),
		);
		return true;
	}

	/**
	 * Rotate away from the credential that failed after a retryable auth error —
	 * step (c) of the auth-retry policy. Prefer the failed stored row id supplied
	 * in `options.credentialId`, then the failed bearer supplied in
	 * `options.apiKey`, so overlapping requests cannot redirect rotation through
	 * stale session stickiness. Fall back to the session-sticky credential only
	 * when neither explicit target is available. For hard-auth errors, an explicit
	 * target that no longer matches storage returns `false` without mutation.
	 * Delayed usage-limit errors may instead recover the durable OAuth row from
	 * the bearer fingerprint recorded when the request resolved.
	 *
	 * - usage-limit / account-rate-limit error → {@link AuthStorage.markUsageLimitReached}
	 *   (temporary block via its own backoff — default plus server usage-report
	 *   reset; sticky left intact so the next resolve re-ranks around the block).
	 * - otherwise (hard 401 / auth failure) → mark the credential suspect (or
	 *   reload when no broker hook is wired) and block it, then drop matching
	 *   sticky state.
	 *
	 * Returns whether another usable credential of the same type remains.
	 *
	 * Rotation acts on the provider whose row actually served the turn: a ChatGPT Web turn that
	 * borrowed a stored Codex OAuth row (see {@link AuthStorage.#chatgptWebOAuthFallback}) rotates
	 * among the Codex accounts, because `chatgpt-web` has no row of its own to rotate away from.
	 */
	async rotateSessionCredential(
		requestedProvider: string,
		sessionId: string | undefined,
		options?: {
			error?: unknown;
			modelId?: string;
			apiKey?: string;
			credentialId?: number;
			signal?: AbortSignal;
		},
	): Promise<boolean> {
		if (this.hasRunOAuthPin(requestedProvider)) return false;
		const provider = this.#chatgptWebOAuthFallback(requestedProvider) ? "openai-codex" : requestedProvider;
		const error = options?.error;
		if (AIError.isUsageLimit(error)) {
			return (
				await this.markUsageLimitReached(provider, sessionId, {
					modelId: options?.modelId,
					apiKey: options?.apiKey,
					credentialId: options?.credentialId,
					signal: options?.signal,
					modelNotInPlan: AIError.isModelNotInPlan(error),
				})
			).switched;
		}

		const sessionCredential = await this.#resolveCredentialTarget(provider, sessionId, {
			credentialId: options?.credentialId,
			apiKey: options?.apiKey,
		});
		if (!sessionCredential) return false;

		const providerKey = getProviderTypeKey(provider, sessionCredential.type);
		// Snapshot sibling availability before mutating so a soft-deleting
		// suspect hook can't reindex the answer out from under us.
		const hasSibling = this.#getCredentialsForProvider(provider).some(
			(credential, index) =>
				credential.type === sessionCredential.type &&
				index !== sessionCredential.index &&
				!this.#blocks.isCredentialBlocked(provider, providerKey, index),
		);
		const target = this.#getStoredCredentials(provider)[sessionCredential.index];
		const sticky = this.#routedCredential(provider, sessionId);
		if (
			!sessionCredential.explicit ||
			(sticky?.type === sessionCredential.type && sticky.index === sessionCredential.index)
		) {
			this.#routing.clearSessionCredential(provider, sessionId);
		}
		// Everything from here down is the NON-quota path: the usage-limit case returned above. So the
		// account failed authentication, and an explicit choice must stop pinning traffic to it —
		// otherwise a revoked grant would be retried until the turn died instead of failing over.
		if (target) this.#authDeadCredentials.add(target.id);
		this.#blocks.markCredentialBlocked(
			provider,
			providerKey,
			sessionCredential.index,
			Date.now() + DEFAULT_CREDENTIAL_BACKOFF_MS,
		);

		if (hasSibling && target) {
			// Parked, not emitted: the label of the account that DIED must be read now, before
			// `markCredentialSuspect` soft-deletes the row and the name it was known by with it.
			// The replacement is named later, by the resolve that actually serves.
			this.#pendingFailover.set(provider, {
				from: { credentialId: target.id, label: this.#accountNoticeLabel(provider, target.id) },
				reason: "auth",
				// The cause the operator reads, from the error itself: the notice is written after the
				// row is soft-deleted, so nothing else can answer what killed this credential.
				cause: authFailureCause(error),
				at: Date.now(),
			});
		}

		if (target) {
			const markSuspect = this.#store.markCredentialSuspect?.bind(this.#store);
			if (markSuspect) {
				await markSuspect(target.id, { signal: options?.signal });
			} else {
				await this.reload();
			}
			const latestRows = this.#store.listAuthCredentials(provider);
			this.#setStoredCredentials(
				provider,
				latestRows.map(row => ({ id: row.id, credential: row.credential })),
			);
		}

		return hasSibling;
	}

	/**
	 * Build an {@link ApiKeyResolver} backed by this storage, implementing the
	 * central a/b/c auth-retry policy:
	 *
	 * - initial (`error: undefined`) → resolve the session credential.
	 * - step (b) `!lastChance` → force-refresh the SAME session-sticky credential.
	 * - step (c) `lastChance` → rotate to a sibling and re-resolve, unless quota exhaustion has no sibling.
	 *
	 * Used by web-search providers and other consumers that hold an AuthStorage
	 * directly (no ModelRegistry in scope).
	 */
	resolver(provider: string, options?: { sessionId?: string; baseUrl?: string; modelId?: string }): ApiKeyResolver {
		const { sessionId, baseUrl, modelId } = options ?? {};
		return async ({ lastChance, error, signal, previousKey }) => {
			if (error === undefined) {
				return this.getApiKey(provider, sessionId, {
					baseUrl,
					modelId,
					signal,
				});
			}
			if (lastChance) {
				const switched = await this.rotateSessionCredential(provider, sessionId, {
					error,
					modelId,
					signal,
					apiKey: previousKey,
				});
				if (!switched) {
					// Preserve no-sibling quota backoff instead of re-resolving an
					// already-blocked fallback. Hard-auth declines still re-resolve
					// because a peer may have refreshed the failed bearer.
					if (AIError.isUsageLimit(error)) return undefined;
				}
				return this.getApiKey(provider, sessionId, {
					baseUrl,
					modelId,
					signal,
				});
			}
			return this.getApiKey(provider, sessionId, {
				baseUrl,
				modelId,
				forceRefresh: true,
				signal,
			});
		};
	}

	// ─── Auth Broker integration ────────────────────────────────────────────

	/**
	 * Build a redacted snapshot of all loaded credentials for the auth-broker
	 * wire. OAuth refresh tokens are replaced with {@link REMOTE_REFRESH_SENTINEL}
	 * so clients never see the actual refresh token.
	 *
	 * Callers must {@link AuthStorage.reload} first when serving a stale snapshot
	 * (the broker server's HTTP handler does this).
	 */
	exportSnapshot(): AuthCredentialSnapshot {
		const entries: AuthCredentialSnapshotEntry[] = [];
		for (const [provider, stored] of this.#data) {
			for (const entry of stored) {
				const credential = entry.credential;
				const redacted: SnapshotCredential =
					credential.type === "api_key" ? credential : { ...credential, refresh: REMOTE_REFRESH_SENTINEL };
				entries.push({
					id: entry.id,
					provider,
					credential: redacted,
					identityKey: resolveCredentialIdentityKey(provider, credential),
				});
			}
		}
		return {
			generation: this.#events.generation,
			generatedAt: Date.now(),
			credentials: entries,
		};
	}

	/**
	 * Whether a loaded credential row carries this id. Same row set as
	 * {@link AuthStorage.exportSnapshot}, without building the redacted entries.
	 */
	hasCredentialId(id: number): boolean {
		for (const entries of this.#data.values()) {
			if (entries.some(entry => entry.id === id)) return true;
		}
		return false;
	}

	/**
	 * Refresh the OAuth credential with the given id through a per-credential
	 * single-flight. Concurrent callers for the same row await the same upstream
	 * refresh attempt, which is required for providers that rotate refresh tokens
	 * on every successful refresh.
	 */
	async refreshCredentialById(id: number, signal?: AbortSignal): Promise<AuthCredentialSnapshotEntry> {
		const existing = this.#oauthRefreshInFlight.get(id);
		if (existing) return raceWithSignal(existing, signal, "credential refresh aborted");

		const promise = (async () => {
			this.#events.bumpGeneration("credential-refresh-start");
			try {
				return await this.#forceRefreshCredentialByIdUnshared(id, signal);
			} catch (error) {
				this.#events.bumpGeneration("credential-refresh-failure");
				throw error;
			} finally {
				this.#oauthRefreshInFlight.delete(id);
			}
		})();
		this.#oauthRefreshInFlight.set(id, promise);
		return raceWithSignal(promise, signal, "credential refresh aborted");
	}

	/**
	 * Force-refresh the OAuth credential with the given id, bypassing the
	 * not-yet-expired guard. Used by the auth-broker server to honour
	 * `POST /v1/credential/:id/refresh`.
	 *
	 * Returns the redacted snapshot entry for the refreshed row.
	 * Throws when no OAuth credential with that id is loaded.
	 */
	async forceRefreshCredentialById(id: number, signal?: AbortSignal): Promise<AuthCredentialSnapshotEntry> {
		return this.refreshCredentialById(id, signal);
	}

	async #forceRefreshCredentialByIdUnshared(id: number, signal?: AbortSignal): Promise<AuthCredentialSnapshotEntry> {
		for (const [provider, entries] of this.#data) {
			const index = entries.findIndex(entry => entry.id === id);
			if (index === -1) continue;
			const target = entries[index];
			if (target.credential.type !== "oauth") {
				throw new AIError.ValidationError(
					`Credential ${id} is not OAuth (provider=${provider}, type=${target.credential.type})`,
				);
			}
			// The exact credential we are about to refresh — captured before the
			// await so a definitive failure can CAS-disable the row against the
			// value we actually attempted (NOT the expires:0 clone below).
			const attempted = target.credential;
			// Pass a clone with expires=0 so the cached not-yet-expired short-circuit
			// in #refreshOAuthCredential doesn't suppress the requested refresh.
			const stale: OAuthCredential = { ...attempted, expires: 0 };
			let refreshed: OAuthCredentials;
			try {
				refreshed = await this.#refresher.refreshOAuthCredential(provider as Provider, stale, id, signal);
			} catch (error) {
				// A definitively-dead grant tears the row down here, where the
				// attempted credential is known. CAS on the persisted credential so a
				// peer/login rotation in flight leaves the freshly-rotated row intact.
				if (AIError.isDefinitiveOAuthFailure(String(error))) {
					// CAS-loss (false) means a peer/login rotated the row mid-refresh, so
					// our #data copy is stale — reload so the next caller serves the
					// freshly-rotated credential rather than the dead token we attempted.
					if (
						!this.#disableCredentialByIdIfMatches(
							provider,
							id,
							attempted,
							`oauth refresh failed: ${String(error)}`,
						)
					) {
						await this.reload();
					}
				}
				throw error;
			}
			const updated: OAuthCredential = {
				type: "oauth",
				access: refreshed.access,
				refresh: refreshed.refresh,
				expires: refreshed.expires,
				accountId: refreshed.accountId ?? attempted.accountId,
				email: refreshed.email ?? attempted.email,
				projectId: refreshed.projectId ?? attempted.projectId,
				enterpriseUrl: refreshed.enterpriseUrl ?? attempted.enterpriseUrl,
				apiEndpoint: refreshed.apiEndpoint ?? attempted.apiEndpoint,
				orgId: refreshed.orgId ?? attempted.orgId,
				orgName: refreshed.orgName ?? attempted.orgName,
			};
			// Persist by id: the array may have been reordered/shrunk while the
			// refresh was in flight, so the pre-await positional index is unsafe. A
			// -1 means the row was disabled/removed mid-refresh — surface that as a
			// miss rather than implying a live row the snapshot won't contain.
			if (this.#persistRefreshedCredentialById(provider, id, updated) === -1) {
				throw new AIError.ValidationError(`No credential with id=${id}`);
			}
			return {
				id,
				provider,
				credential: { ...updated, refresh: REMOTE_REFRESH_SENTINEL },
				identityKey: resolveCredentialIdentityKey(provider, updated),
			};
		}
		throw new AIError.ValidationError(`No credential with id=${id}`);
	}

	/**
	 * Disable the credential with the given id and emit a
	 * {@link CredentialDisabledEvent}. Used by the auth-broker server to honour
	 * `POST /v1/credential/:id/disable`. Returns `false` when no such row exists.
	 */
	disableCredentialById(id: number, disabledCause: string): boolean {
		for (const [provider, entries] of this.#data) {
			const index = entries.findIndex(entry => entry.id === id);
			if (index === -1) continue;
			this.#store.deleteAuthCredential(id, disabledCause);
			const next = entries.filter((_value, idx) => idx !== index);
			this.#setStoredCredentials(provider, next);
			this.#resetProviderAssignments(provider);
			this.#events.emitCredentialDisabled({ provider, disabledCause });
			return true;
		}
		return false;
	}

	/**
	 * Upsert a credential into the underlying store, refresh the in-memory
	 * snapshot, and return the redacted snapshot entries for the provider.
	 *
	 * Used by the auth-broker server to honour `POST /v1/credential`. The
	 * persistence layer (`SqliteAuthCredentialStore.upsertAuthCredentialForProvider`)
	 * does identity-key matching, so re-uploading the same email/account replaces
	 * the existing row instead of inserting a duplicate.
	 */
	upsertCredential(provider: string, credential: AuthCredential): AuthCredentialSnapshotEntry[] {
		const stored = this.#store.upsertAuthCredentialForProvider(provider, credential);
		this.#setStoredCredentials(
			provider,
			stored.map(entry => ({ id: entry.id, credential: entry.credential })),
		);
		this.#resetProviderAssignments(provider);
		return stored.map(entry => {
			const persisted = entry.credential;
			const redacted: SnapshotCredential =
				persisted.type === "api_key" ? persisted : { ...persisted, refresh: REMOTE_REFRESH_SENTINEL };
			return {
				id: entry.id,
				provider: entry.provider,
				credential: redacted,
				identityKey: resolveCredentialIdentityKey(provider, persisted),
			};
		});
	}

	/**
	 * Broker-server seam: list non-expired persisted blocks for snapshot entries.
	 */
	listCredentialBlocks(credentialIds: readonly number[]): StoredCredentialBlock[] {
		return this.#store.listCredentialBlocks?.(credentialIds) ?? [];
	}

	/**
	 * Broker-server seam: persist one credential block and notify snapshot waiters.
	 */
	upsertCredentialBlock(block: StoredCredentialBlock): void {
		const upsertCredentialBlock = this.#store.upsertCredentialBlock?.bind(this.#store);
		if (!upsertCredentialBlock) return;
		upsertCredentialBlock(block);
		this.#usage.invalidateProviderKey(block.providerKey);
		this.#events.bumpGeneration("credential-block");
	}

	/**
	 * Broker-server seam: clear all persisted blocks for one credential and notify snapshot waiters.
	 */
	deleteCredentialBlocks(credentialId: number): void {
		const deleteCredentialBlocks = this.#store.deleteCredentialBlocks?.bind(this.#store);
		if (!deleteCredentialBlocks) return;
		deleteCredentialBlocks(credentialId);
		this.#events.bumpGeneration("credential-block");
	}

	/**
	 * Describe where the active credential for a provider came from.
	 *
	 * Mirrors {@link AuthStorage.getApiKey} precedence, highest first:
	 *   1. Runtime override (`--api-key`).
	 *   2. Nonfallback config override (`models.yml` `providers.<name>.apiKey`).
	 *   3. Stored OAuth credential.
	 *   4. API key persisted by a successful `/login`.
	 *   5. Extension config fallback (including command-backed keys).
	 *   6. Env var — overrides a stored static api_key (e.g. a stale broker copy).
	 *   7. Stored api_key credential.
	 *   8. Fallback resolver.
	 *
	 * The string is purely informational; consumers must not parse it.
	 */
	describeCredentialSource(provider: string, sessionId?: string): string | undefined {
		if (this.#runtimeOverrides.has(provider)) {
			return "runtime override (--api-key)";
		}
		if (this.#configOverrides.has(provider)) {
			return "config override (models.yml)";
		}

		const baseLabel = this.#sourceLabel ?? "local store";
		const stored = this.#getStoredCredentials(provider);
		const session = sessionId ? this.#routing.peekStickySessionCredential(provider, sessionId) : undefined;
		const describeStored = (
			type: AuthCredential["type"],
			filter?: (credential: AuthCredential) => boolean,
		): string | undefined => {
			const typed = stored
				.map((entry, index) => ({ entry, index }))
				.filter(({ entry }) => entry.credential.type === type && (filter?.(entry.credential) ?? true));
			if (typed.length === 0) return undefined;
			const sticky = session?.type === type ? typed.find(entry => entry.index === session.index) : undefined;
			const chosen = sticky?.entry ?? typed[0].entry;
			const credential = chosen.credential;
			const identity =
				credential.type === "oauth"
					? (credential.email ?? credential.accountId ?? credential.projectId ?? `cred ${chosen.id}`)
					: `cred ${chosen.id}`;
			return `${baseLabel} · ${type} #${chosen.id} (${identity})`;
		};

		// Deliberate login credentials win; then an explicit env var; then a stored static api_key.
		const oauthSource = describeStored("oauth");
		if (oauthSource) return oauthSource;
		const loginApiKeySource = describeStored(
			"api_key",
			credential => credential.type === "api_key" && credential.source === "login",
		);
		if (loginApiKeySource) return loginApiKeySource;
		if (this.#configFallbacks.has(provider)) return "provider config (fallback)";
		if (getEnvApiKey(provider)) return `env (over ${baseLabel})`;
		const apiKeySource = describeStored(
			"api_key",
			credential => credential.type !== "api_key" || credential.source !== "login",
		);
		if (apiKeySource) return apiKeySource;
		if (this.#fallbackResolver?.(provider) !== undefined) return "fallback resolver";
		return undefined;
	}
}
