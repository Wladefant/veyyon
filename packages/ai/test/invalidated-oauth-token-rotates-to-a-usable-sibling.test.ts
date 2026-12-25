/**
 * Contract: an upstream invalidated or revoked OAuth token error rotates directly to a usable
 * sibling credential instead of stalling on the dead token, while transient 5xx/429/transport
 * failures and unrelated 400s never mark or rotate a healthy account.
 *
 * WHY THIS EXISTS. `isAuthRetryableError` previously recognised only `isUsageLimit` and HTTP 401.
 * Upstream providers (such as OpenAI Codex returning `"Encountered invalidated oauth token for
 * user, failing request"` without an HTTP status, or OAuth endpoints returning `400 invalid_grant`
 * / `token_revoked`) therefore bypassed credential rotation and stalled on the dead credential,
 * and even when accompanied by a 401 they wasted a force-refresh on the dead grant and stopped
 * after a single legacy auth switch.
 *
 * THE CLASS: every invalidated/revoked OAuth token spelling across strings, `Error` instances,
 * cause chains, structured provider error codes, and stream error payloads (`message` /
 * `errorMessage`), paired with negative controls proving transient 5xx/429/transport responses,
 * unrelated 400s, bare 401/403s, TLS certificate revocations, stack frames, and local refusals
 * never trigger dead-token classification or rotation.
 *
 * WHAT IT DOES NOT CATCH: provider-specific phrasing that does not name `invalidated` token,
 * `invalid_grant`, `token_revoked`, `revoked_token`, `token_invalidated`, `invalid_oauth_token`,
 * or `revoked` paired with an OAuth/credential/token/grant/session noun, or upstream services that
 * mislabel a transient outage as HTTP 400 `token_revoked`.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { withAuth, withOAuthAccess } from "@veyyon/ai/auth-retry";
import { type AuthCredentialStore, AuthStorage, type CredentialFailoverEvent } from "@veyyon/ai/auth-storage";
import { SqliteAuthCredentialStore } from "@veyyon/ai/auth-storage-sqlite";
import { ProviderHttpError } from "@veyyon/ai/error";
import {
	AUTH_EVIDENCE_LOCAL,
	isAuthRetryableError,
	isInvalidatedOAuthTokenError,
} from "@veyyon/ai/error/auth-classify";
import { registerOAuthProvider, unregisterOAuthProviders } from "@veyyon/ai/registry/oauth";
import { removeWithRetries } from "../../utils/src/temp";

const PROVIDER = "unit-invalidated-oauth";
const SOURCE = "invalidated-oauth-token-rotates-to-a-usable-sibling-test";

function farExpiry(): number {
	return Date.now() + 60 * 60_000;
}

function oauthAccount(suffix: string) {
	return {
		type: "oauth" as const,
		access: `access-${suffix}`,
		refresh: `refresh-${suffix}`,
		expires: farExpiry(),
		accountId: `account-${suffix}`,
		email: `${suffix}@example.com`,
	};
}

describe("isInvalidatedOAuthTokenError classification", () => {
	it("classifies invalidated and revoked OAuth token errors across shapes and spellings", () => {
		const positiveCases: Array<[string, unknown]> = [
			["codex string", "Encountered invalidated oauth token for user, failing request"],
			["codex Error", new Error("Encountered invalidated oauth token for user, failing request")],
			[
				"stream assistantFailure shape (message)",
				{ message: "Encountered invalidated oauth token for user, failing request" },
			],
			[
				"AssistantMessage shape (errorMessage)",
				{ errorMessage: "Encountered invalidated oauth token for user, failing request" },
			],
			["token has been invalidated", new Error("OAuth token has been invalidated by upstream")],
			["token was invalidated", new Error("Access token was invalidated")],
			["RFC 6749 invalid_grant", new Error('HTTP 400 {"error":"invalid_grant","error_description":"expired"}')],
			["token_revoked code in text", new Error("400 token_revoked: session ended")],
			["revoked_token code in text", new Error("revoked_token")],
			["token_invalidated code in text", new Error("token_invalidated")],
			["invalid_oauth_token code in text", new Error("invalid_oauth_token")],
			["revoked prose", new Error("Token has been expired or revoked.")],
			["revoked access token", new Error("Revoked access token")],
			["OAuth grant revoked", new Error("OAuth grant has been revoked")],
			["session revoked", new Error("Session was revoked by upstream")],
			["credentials revoked", new Error("OAuth credentials have been revoked")],
			[
				"ProviderHttpError structured code invalid_grant",
				new ProviderHttpError("Bad request", 400, { code: "invalid_grant" }),
			],
			[
				"ProviderHttpError structured code token_revoked",
				new ProviderHttpError("Bad request", 400, { code: "token_revoked" }),
			],
			["nested SDK error.code", { status: 400, message: "Bad request", error: { code: "token_revoked" } }],
			["wrapped cause chain", new Error("Request failed", { cause: new Error("OAuth token has been invalidated") })],
			[
				"stack frame naming scoped-timeout does not mask real invalid_grant",
				new Error(
					"OAuthError: 400 invalid_grant\n" +
						"    at async withScopedTimeoutSignal (/repo/packages/utils/src/scoped-timeout.ts:53:16)",
				),
			],
		];

		for (const [label, input] of positiveCases) {
			expect({ label, invalidated: isInvalidatedOAuthTokenError(input) }).toEqual({ label, invalidated: true });
			expect({ label, retryable: isAuthRetryableError(input) }).toEqual({ label, retryable: true });
		}
	});

	it("rejects transient 5xx, 429, transport failures, unrelated 400s, bare 401/403, TLS cert revocation, stack frames, and local refusals", () => {
		const negativeCases: Array<[string, unknown]> = [
			[
				"500 echoing invalidated oauth token",
				Object.assign(new Error("Encountered invalidated oauth token"), { status: 500 }),
			],
			["502 echoing invalid_grant", Object.assign(new Error("502 Bad Gateway: invalid_grant"), { status: 502 })],
			["503 echoing token_revoked", new Error("503 Service Unavailable: token_revoked")],
			["504 echoing revoked", new Error("HTTP 504 Gateway Timeout: token revoked")],
			["529 overloaded echoing revoked", Object.assign(new Error("token revoked"), { status: 529 })],
			[
				"429 echoing invalid_grant",
				Object.assign(new Error("429 Too Many Requests: invalid_grant"), { status: 429 }),
			],
			["408 timeout echoing token_revoked", Object.assign(new Error("token_revoked"), { status: 408 })],
			["ECONNRESET wrapping invalid_grant", new Error("fetch failed: ECONNRESET after invalid_grant")],
			["transient cause wrapping invalid_grant", new Error("invalid_grant", { cause: new Error("ETIMEDOUT") })],
			["temporarily unavailable echoing revoked", new Error("Service temporarily unavailable: token revoked")],
			[
				"unrelated 400 invalid_request_error",
				Object.assign(new Error("400 invalid_request_error: model unsupported"), { status: 400 }),
			],
			[
				"unrelated 400 invalid token count",
				Object.assign(new Error("400 Bad Request: invalid token count in prompt"), { status: 400 }),
			],
			[
				"unrelated 400 invalid json",
				Object.assign(new Error("400 Bad Request: invalid JSON payload"), { status: 400 }),
			],
			["bare 401 authentication_error", Object.assign(new Error("401 authentication_error"), { status: 401 })],
			["bare 403 Forbidden", Object.assign(new Error("403 Forbidden"), { status: 403 })],
			[
				"403 permission revoked for model",
				Object.assign(new Error("403 Forbidden: permission revoked for model claude-opus"), { status: 403 }),
			],
			[
				"400 tool access revoked by workspace policy",
				Object.assign(new Error("400 Bad Request: tool access revoked by workspace policy"), { status: 400 }),
			],
			[
				"400 unknown enum value revoked",
				Object.assign(new Error("400 invalid_request_error: unknown enum value 'revoked'"), { status: 400 }),
			],
			["bare revoked word", "revoked"],
			["TLS certificate revoked", new Error("TLS handshake failed: certificate revoked (ERR_CERT_REVOKED)")],
			[
				"stack frame naming token_revoked.ts does not trigger false positive",
				new Error("400 Bad Request: invalid request\n    at check (/repo/packages/ai/src/token_revoked.ts:9:1)"),
			],
			[
				"local refusal marked with AUTH_EVIDENCE_LOCAL",
				Object.assign(new Error("Encountered invalidated oauth token for user, failing request"), {
					[AUTH_EVIDENCE_LOCAL]: true,
				}),
			],
			[
				"wrapped AUTH_EVIDENCE_LOCAL cause",
				new Error("Request failed", {
					cause: Object.assign(new Error("Encountered invalidated oauth token for user, failing request"), {
						[AUTH_EVIDENCE_LOCAL]: true,
					}),
				}),
			],
			[
				"deeply wrapped AUTH_EVIDENCE_LOCAL cause",
				new Error("Upstream wrapper", {
					cause: new Error("Inner wrapper", {
						cause: Object.assign(new Error("token_revoked"), { [AUTH_EVIDENCE_LOCAL]: true }),
					}),
				}),
			],
			["empty string", ""],
			["undefined", undefined],
			["null", null],
			["empty object", {}],
		];

		for (const [label, input] of negativeCases) {
			expect({ label, invalidated: isInvalidatedOAuthTokenError(input) }).toEqual({ label, invalidated: false });
		}
	});
});

describe("AuthStorage automatic rotation on invalidated/revoked OAuth tokens", () => {
	let tempDir = "";
	let store: SqliteAuthCredentialStore | undefined;
	let storage: AuthStorage | undefined;

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ai-invalidated-oauth-"));
		store = await SqliteAuthCredentialStore.open(path.join(tempDir, "agent.db"));
	});

	afterEach(async () => {
		unregisterOAuthProviders(SOURCE);
		storage?.close();
		store?.close();
		storage = undefined;
		store = undefined;
		if (tempDir) {
			await removeWithRetries(tempDir);
			tempDir = "";
		}
	});

	function registerProvider(onRefresh?: () => void): void {
		registerOAuthProvider({
			id: PROVIDER,
			name: "Invalidated OAuth Unit",
			sourceId: SOURCE,
			async login() {
				return { access: "login", refresh: "login", expires: farExpiry() };
			},
			async refreshToken(credentials) {
				onRefresh?.();
				return {
					...credentials,
					access: `${credentials.access}-refreshed`,
					refresh: `${credentials.refresh}-refreshed`,
					expires: farExpiry(),
				};
			},
			getApiKey(credentials) {
				return credentials.access;
			},
		});
	}

	it("marks dead credentials and rotates directly across multiple revoked siblings without refreshing them", async () => {
		if (!store) throw new Error("test setup failed");
		let refreshAttempts = 0;
		registerProvider(() => {
			refreshAttempts += 1;
		});

		const failovers: CredentialFailoverEvent[] = [];
		storage = new AuthStorage(store, {
			loadBalancing: false,
			onCredentialFailover: event => {
				failovers.push(event);
			},
		});
		await storage.set(PROVIDER, [oauthAccount("dead-1"), oauthAccount("dead-2"), oauthAccount("healthy-3")]);

		const attemptedKeys: string[] = [];
		const result = await withAuth(storage.resolver(PROVIDER, { sessionId: "rotate-multi" }), async key => {
			attemptedKeys.push(key);
			if (key === "access-dead-1") {
				throw new Error("Encountered invalidated oauth token for user, failing request");
			}
			if (key === "access-dead-2") {
				throw new Error(
					'HTTP 400 {"error":"token_revoked","error_description":"OAuth token has been invalidated"}',
				);
			}
			return `served-by:${key}`;
		});

		expect(result).toBe("served-by:access-healthy-3");
		expect(attemptedKeys).toEqual(["access-dead-1", "access-dead-2", "access-healthy-3"]);
		expect(refreshAttempts).toBe(0);
		expect(failovers).toHaveLength(2);
		expect(await storage.getApiKey(PROVIDER, "rotate-multi")).toBe("access-healthy-3");
		expect(await storage.getApiKey(PROVIDER, "fresh-session")).toBe("access-healthy-3");
	});

	it("surfaces the invalidated token error cleanly when no usable sibling remains", async () => {
		if (!store) throw new Error("test setup failed");
		let refreshAttempts = 0;
		registerProvider(() => {
			refreshAttempts += 1;
		});

		storage = new AuthStorage(store, { loadBalancing: true });
		await storage.set(PROVIDER, [oauthAccount("only-dead")]);

		const attemptedKeys: string[] = [];
		const deadError = new Error("Encountered invalidated oauth token for user, failing request");

		await expect(
			withAuth(storage.resolver(PROVIDER, { sessionId: "single-dead" }), async key => {
				attemptedKeys.push(key);
				throw deadError;
			}),
		).rejects.toBe(deadError);

		expect(attemptedKeys).toEqual(["access-only-dead"]);
		expect(refreshAttempts).toBe(0);
	});

	it("stops and surfaces the error once all siblings have been invalidated", async () => {
		if (!store) throw new Error("test setup failed");
		registerProvider();

		storage = new AuthStorage(store, { loadBalancing: true });
		await storage.set(PROVIDER, [oauthAccount("dead-a"), oauthAccount("dead-b")]);

		const attemptedTokens: string[] = [];
		const finalError = new Error("invalid_grant: token has been invalidated");

		await expect(
			withOAuthAccess(
				storage,
				PROVIDER,
				async access => {
					attemptedTokens.push(access.accessToken);
					if (attemptedTokens.length === 1) {
						throw new Error("Encountered invalidated oauth token for user, failing request");
					}
					throw finalError;
				},
				{ sessionId: "all-dead" },
			),
		).rejects.toBe(finalError);

		expect(attemptedTokens).toHaveLength(2);
		expect(new Set(attemptedTokens).size).toBe(2);
	});

	it("rotates remote-capable stores non-destructively without calling deleteAuthCredentialRemote or markCredentialSuspect", async () => {
		if (!store) throw new Error("test setup failed");
		registerProvider();
		store.replaceAuthCredentialsForProvider(PROVIDER, [oauthAccount("dead-remote"), oauthAccount("healthy-remote")]);
		const baseStore = store;
		let remoteDeleteCalled = false;
		let markSuspectCalled = false;
		const remoteLikeStore: AuthCredentialStore = {
			listAuthCredentials: provider => baseStore.listAuthCredentials(provider),
			replaceAuthCredentialsForProvider: (provider, credentials) =>
				baseStore.replaceAuthCredentialsForProvider(provider, credentials),
			upsertAuthCredentialForProvider: (provider, credential) =>
				baseStore.upsertAuthCredentialForProvider(provider, credential),
			updateAuthCredential: (id, credential) => baseStore.updateAuthCredential(id, credential),
			deleteAuthCredential: (id, cause) => baseStore.deleteAuthCredential(id, cause),
			tryDisableAuthCredentialIfMatches: (id, expectedData, cause) =>
				baseStore.tryDisableAuthCredentialIfMatches(id, expectedData, cause),
			deleteAuthCredentialsForProvider: (provider, cause) =>
				baseStore.deleteAuthCredentialsForProvider(provider, cause),
			getCache: key => baseStore.getCache(key),
			setCache: (key, value, expiresAt) => baseStore.setCache(key, value, expiresAt),
			cleanExpiredCache: () => baseStore.cleanExpiredCache(),
			close: () => {},
			deleteAuthCredentialRemote: async () => {
				remoteDeleteCalled = true;
				throw new Error("remote rotation must not unconditionally destroy broker credentials without CAS");
			},
			markCredentialSuspect: async () => {
				markSuspectCalled = true;
				throw new Error("remote invalidated-token rotation must not force-refresh a dead token");
			},
		};

		storage = new AuthStorage(remoteLikeStore, { loadBalancing: false });
		await storage.reload();

		const attemptedKeys: string[] = [];
		const result = await withAuth(storage.resolver(PROVIDER, { sessionId: "remote-non-destructive" }), async key => {
			attemptedKeys.push(key);
			if (key === "access-dead-remote") {
				throw new Error("Encountered invalidated oauth token for user, failing request");
			}
			return `served-by:${key}`;
		});

		expect(result).toBe("served-by:access-healthy-remote");
		expect(attemptedKeys).toEqual(["access-dead-remote", "access-healthy-remote"]);
		expect(remoteDeleteCalled).toBe(false);
		expect(markSuspectCalled).toBe(false);
		expect(baseStore.listAuthCredentials(PROVIDER)).toHaveLength(2);
	});

	it("negative control: does not mark or rotate a healthy credential on transient 5xx, unrelated 400/403 policy errors, or wrapped local refusals", async () => {
		if (!store) throw new Error("test setup failed");
		registerProvider();

		storage = new AuthStorage(store, { loadBalancing: false });
		await storage.set(PROVIDER, [oauthAccount("healthy-a"), oauthAccount("healthy-b")]);

		const nonRotatingErrors = [
			Object.assign(new Error("503 Service Unavailable: token_revoked"), { status: 503 }),
			Object.assign(new Error("500 Internal Server Error: invalidated oauth token"), { status: 500 }),
			Object.assign(new Error("400 invalid_request_error: model unsupported"), { status: 400 }),
			Object.assign(new Error("403 Forbidden: permission revoked for model claude-opus"), { status: 403 }),
			Object.assign(new Error("400 Bad Request: tool access revoked by workspace policy"), { status: 400 }),
			Object.assign(new Error("400 invalid_request_error: unknown enum value 'revoked'"), { status: 400 }),
			new Error("Request failed", {
				cause: Object.assign(new Error("Encountered invalidated oauth token for user, failing request"), {
					[AUTH_EVIDENCE_LOCAL]: true,
				}),
			}),
		];

		for (const failure of nonRotatingErrors) {
			const attemptedKeys: string[] = [];
			await expect(
				withAuth(storage.resolver(PROVIDER, { sessionId: "no-false-rotation" }), async key => {
					attemptedKeys.push(key);
					throw failure;
				}),
			).rejects.toBe(failure);

			expect(attemptedKeys).toEqual(["access-healthy-a"]);
			expect(await storage.getApiKey(PROVIDER, "no-false-rotation")).toBe("access-healthy-a");
		}
	});
});
