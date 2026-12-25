/**
 * WHY: issue #611 reported an Antigravity account whose Gemini 5-hour (0.6%) and weekly (0.2%)
 * summary windows looked healthy while a direct Flash request returned a real daily-quota 429
 * (`QUOTA_EXHAUSTED`, resets in ~53h26m), writing an active `counter:google` row in
 * `auth_credential_blocks`. Because the summary omits that separate daily cap, clearing the block
 * on healthy 5h/weekly readings is unsafe — and both `account-inventory.ts` (unscoped lookup) and
 * `usage-cli.ts` (reports only) hid the active block completely.
 *
 * THE CLASS THIS CLOSES: every active rate-limit/quota row in `auth_credential_blocks` (including
 * per-counter scopes `counter:google` and `counter:claude-gpt` and observed daily-429 blocks) is
 * surfaced in account inventory, account manager/status notices, and `veyyon usage` text + JSON
 * output, attributed per account even when logins share `projectId`, while genuine observed blocks
 * remain enforced by selection when 5h/weekly windows look healthy.
 *
 * WHAT IT DOES NOT CATCH: live network responses from Cloud Code Assist endpoints (replayed here
 * through a deterministic local `fetch` returning the recorded `retrieveUserQuotaSummary` shape).
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test, vi } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { AuthStorage, SqliteAuthCredentialStore } from "@veyyon/ai";
import * as oauthUtils from "@veyyon/ai/registry/oauth";
import type { OAuthCredentials } from "@veyyon/ai/registry/oauth/types";
import type { UsageReport } from "@veyyon/ai/usage";
import { antigravityRankingStrategy, antigravityUsageProvider } from "@veyyon/ai/usage/google-antigravity";
import {
	buildRedactionMap,
	buildUsageJsonPayload,
	collectStoredAccounts,
	formatUsageBreakdown,
} from "@veyyon/coding-agent/cli/usage-cli";
import { accountNoticeLines } from "@veyyon/coding-agent/modes/terminal/components/account/account-manager-rows";
import {
	accountCredentialStatus,
	applyUsageReports,
	buildAccountInventory,
} from "@veyyon/coding-agent/session/account-inventory";
import { renderAccountStatus } from "@veyyon/coding-agent/slash-commands/helpers/account-status";
import { stripAnsi } from "@veyyon/utils";

const PROVIDER = "google-antigravity";
const SHARED_PROJECT = "aicode-consumers";
const HOUR_MS = 60 * 60_000;
const DAILY_429_RETRY_MS = (53 * 60 + 26) * 60_000;

function makeOAuth(accountId: string, email: string, nowMs: number): OAuthCredentials {
	return {
		access: `access-${accountId}`,
		refresh: `refresh-${accountId}`,
		expires: nowMs + 12 * HOUR_MS,
		accountId,
		projectId: SHARED_PROJECT,
		email,
	};
}

function makeHealthySummaryPayload(nowMs: number): Record<string, unknown> {
	return {
		groups: [
			{
				displayName: "Gemini Models",
				buckets: [
					{
						bucketId: "gemini-5h",
						window: "5h",
						resetTime: new Date(nowMs + 4 * HOUR_MS).toISOString(),
						remainingFraction: 0.994,
					},
					{
						bucketId: "gemini-weekly",
						window: "weekly",
						resetTime: new Date(nowMs + 5 * 24 * HOUR_MS).toISOString(),
						remainingFraction: 0.998,
					},
				],
			},
			{
				displayName: "Claude and GPT models",
				buckets: [
					{
						bucketId: "3p-5h",
						window: "5h",
						resetTime: new Date(nowMs + 4 * HOUR_MS).toISOString(),
						remainingFraction: 1,
					},
					{
						bucketId: "3p-weekly",
						window: "weekly",
						resetTime: new Date(nowMs + 5 * 24 * HOUR_MS).toISOString(),
						remainingFraction: 1,
					},
				],
			},
		],
	};
}

describe("Antigravity daily-429 counter block visibility alongside healthy 5h/weekly windows", () => {
	let store: SqliteAuthCredentialStore | null = null;
	let authStorage: AuthStorage | null = null;
	let currentNowMs = Date.now();

	beforeEach(async () => {
		currentNowMs = Date.now();
		setSystemTime(new Date(currentNowMs));
		store = new SqliteAuthCredentialStore(new Database(":memory:"));
		const usageFetch = Object.assign(
			async (input: string | URL | Request): Promise<Response> => {
				const url = String(input);
				if (url.includes("retrieveUserQuotaSummary")) {
					return new Response(JSON.stringify(makeHealthySummaryPayload(currentNowMs)), {
						status: 200,
						headers: { "content-type": "application/json" },
					});
				}
				// Supplementary model listing omits any separate daily field (reproducing the incident shape).
				return new Response(JSON.stringify({ models: {} }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			},
			{ preconnect: () => {} },
		) as typeof fetch;
		authStorage = new AuthStorage(store, {
			loadBalancing: true,
			usageFetch,
			usageProviderResolver: provider => (provider === PROVIDER ? antigravityUsageProvider : undefined),
			rankingStrategyResolver: provider => (provider === PROVIDER ? antigravityRankingStrategy : undefined),
		});
		await authStorage.reload();
		vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (_provider, credentials) => {
			const credential = credentials[PROVIDER];
			if (!credential?.accountId) return null;
			return { apiKey: `api-${credential.accountId}`, newCredentials: credential };
		});
		await authStorage.set(PROVIDER, [
			{ type: "oauth", ...makeOAuth("acct-first", "first@example.test", currentNowMs) },
			{ type: "oauth", ...makeOAuth("acct-second", "second@example.test", currentNowMs) },
		]);
	});

	afterEach(() => {
		setSystemTime();
		vi.restoreAllMocks();
		store?.close();
		store = null;
		authStorage = null;
	});

	test("surfaces observed counter:google daily-429 block in inventory and usage CLI without clearing it on healthy 5h/weekly summary", async () => {
		if (!authStorage || !store) throw new Error("test setup failed");
		const storage = authStorage;
		const [firstCred, secondCred] = storage.listStoredCredentials(PROVIDER);
		if (!firstCred || !secondCred) throw new Error("expected two credentials");

		// Replay observed direct Flash 429 QUOTA_EXHAUSTED on first account (~53h26m reset).
		const outcome = await storage.markUsageLimitReached(PROVIDER, "replay-flash-429", {
			credentialId: firstCred.id,
			modelId: "gemini-3.8-flash",
			retryAfterMs: DAILY_429_RETRY_MS,
		});
		expect(outcome.switched).toBe(true);
		const expectedUnblockAt = currentNowMs + DAILY_429_RETRY_MS;

		// Also add a non-quota plan restriction on the second account; it must not render as a rate-limit block.
		store.upsertCredentialBlock({
			credentialId: secondCred.id,
			providerKey: `${PROVIDER}:oauth`,
			blockScope: "model-not-in-plan:gemini-ultra",
			blockedUntilMs: currentNowMs + HOUR_MS,
		});

		// Advance past usage cache TTL so selection and usage views fetch fresh healthy 5h/weekly summaries.
		currentNowMs += 10 * 60_000;
		setSystemTime(new Date(currentNowMs));

		// Selection must keep the genuine observed counter:google block intact and route Gemini to the sibling.
		expect(await storage.getApiKey(PROVIDER, "next-gemini-turn", { modelId: "gemini-3.8-flash" })).toBe(
			"api-acct-second",
		);
		expect(storage.listCredentialBlocks([firstCred.id])).toEqual([
			expect.objectContaining({
				credentialId: firstCred.id,
				providerKey: `${PROVIDER}:oauth`,
				blockScope: "counter:google",
				blockedUntilMs: expectedUnblockAt,
			}),
		]);

		// Claude/GPT counter on the first account remains selectable (per-counter scope isolation).
		expect(storage.pinSessionCredential(PROVIDER, "claude-session", firstCred.id)).toBe(true);
		expect(await storage.getApiKey(PROVIDER, "claude-session", { modelId: "claude-sonnet-4-5" })).toBe(
			"api-acct-first",
		);

		// Fetch live usage reports (healthy 5h = 99.4% left, weekly = 99.8% left, no daily window).
		const reports = await storage.fetchUsageReports();
		if (!reports) throw new Error("expected usage reports");
		expect(reports).toHaveLength(2);

		// 1) Account inventory + account card + /account status surface the counter:google block on first account only.
		const inventory = applyUsageReports(buildAccountInventory(storage, { sessionId: "claude-session" }), reports);
		const rows = inventory.providers.find(group => group.provider === PROVIDER)?.rows ?? [];
		expect(rows).toHaveLength(2);
		const [firstRow, secondRow] = rows;
		if (!firstRow || !secondRow) throw new Error("expected two rows");

		expect(firstRow.blockedUntilMs).toBe(expectedUnblockAt);
		expect(firstRow.activeBlocks).toEqual([
			{ scope: "counter:google", label: "Gemini", blockedUntilMs: expectedUnblockAt, predicted: false },
		]);
		expect(accountCredentialStatus(firstRow, currentNowMs)).toMatchObject({
			state: "blocked",
			resetsAtMs: expectedUnblockAt,
		});
		expect(accountNoticeLines(firstRow, currentNowMs)).toEqual(["rate limited (Gemini) · unblocks in 2d"]);
		const statusText = renderAccountStatus(inventory, currentNowMs, new Map())
			.map(line => stripAnsi(line))
			.join("\n");
		expect(statusText).toContain("rate limited (Gemini) · 2d until it unblocks");

		// Second account shares projectId "aicode-consumers" and has a model-not-in-plan hold, not a quota block.
		expect(secondRow.blockedUntilMs).toBeUndefined();
		expect(secondRow.activeBlocks).toBeUndefined();
		expect(accountCredentialStatus(secondRow, currentNowMs).state).toBe("valid");
		expect(accountNoticeLines(secondRow, currentNowMs)).toEqual([]);

		// 2) `veyyon usage` text breakdown from a fresh process reading SQLite `auth_credential_blocks`
		// surfaces the active block beside healthy 5h/weekly bars on the first account only.
		const peerStorage = new AuthStorage(store);
		await peerStorage.reload();
		const storedAccounts = collectStoredAccounts(peerStorage);
		const breakdown = stripVTControlCharacters(formatUsageBreakdown(reports, storedAccounts, currentNowMs));
		const firstStart = breakdown.indexOf("first@example.test");
		const secondStart = breakdown.indexOf("second@example.test");
		expect(firstStart).toBeGreaterThan(-1);
		expect(secondStart).toBeGreaterThan(firstStart);

		const firstSection = breakdown.slice(firstStart, secondStart);
		const secondSection = breakdown.slice(secondStart);
		expect(firstSection).toContain("blocked (Gemini)");
		expect(firstSection).toContain("99.4% left");
		expect(firstSection).toContain("99.8% left");
		expect(firstSection).toContain("active block (Gemini · counter:google)");
		expect(firstSection).toContain("observed quota block");
		expect(firstSection).toContain("unblocks in 2d5h");

		expect(secondSection).not.toContain("active block");
		expect(secondSection).not.toContain("blocked (Gemini)");

		// 3) `veyyon usage --json` (and --redact --json) attaches activeBlocks to first account's report only.
		const jsonPayload = buildUsageJsonPayload(reports, storedAccounts, currentNowMs);
		const firstJson = jsonPayload.reports.find(report => report.metadata?.email === "first@example.test");
		const secondJson = jsonPayload.reports.find(report => report.metadata?.email === "second@example.test");
		expect(firstJson?.activeBlocks).toEqual([
			{ scope: "counter:google", label: "Gemini", blockedUntilMs: expectedUnblockAt, predicted: false },
		]);
		expect(secondJson?.activeBlocks).toBeUndefined();

		const redaction = buildRedactionMap(["first@example.test", "second@example.test", SHARED_PROJECT]);
		const redactedJson = buildUsageJsonPayload(reports, storedAccounts, currentNowMs, redaction);
		expect(JSON.stringify(redactedJson)).not.toContain("first@example.test");
		expect(redactedJson.reports.find(report => report.activeBlocks !== undefined)?.activeBlocks).toEqual([
			{ scope: "counter:google", label: "Gemini", blockedUntilMs: expectedUnblockAt, predicted: false },
		]);
	});

	test("surfaces per-counter counter:claude-gpt blocks separately from counter:google blocks", async () => {
		if (!authStorage) throw new Error("test setup failed");
		const storage = authStorage;
		const [firstCred, secondCred] = storage.listStoredCredentials(PROVIDER);
		if (!firstCred || !secondCred) throw new Error("expected two credentials");

		await storage.markUsageLimitReached(PROVIDER, "gemini-hit", {
			credentialId: firstCred.id,
			modelId: "gemini-3.8-flash",
			retryAfterMs: 24 * HOUR_MS,
		});
		await storage.markUsageLimitReached(PROVIDER, "claude-hit", {
			credentialId: secondCred.id,
			modelId: "claude-sonnet-4-5",
			retryAfterMs: 4 * HOUR_MS,
		});

		const reports = await storage.fetchUsageReports();
		if (!reports) throw new Error("expected usage reports");
		const storedAccounts = collectStoredAccounts(storage);
		const breakdown = stripVTControlCharacters(formatUsageBreakdown(reports, storedAccounts, currentNowMs));

		const firstStart = breakdown.indexOf("first@example.test");
		const secondStart = breakdown.indexOf("second@example.test");
		const firstSection = breakdown.slice(firstStart, secondStart);
		const secondSection = breakdown.slice(secondStart);

		expect(firstSection).toContain("active block (Gemini · counter:google)");
		expect(firstSection).not.toContain("counter:claude-gpt");
		expect(secondSection).toContain("active block (Claude/GPT · counter:claude-gpt)");
		expect(secondSection).not.toContain("counter:google");

		const inventory = buildAccountInventory(storage);
		const rows = inventory.providers.find(group => group.provider === PROVIDER)?.rows ?? [];
		expect(accountNoticeLines(rows[0]!, currentNowMs)).toEqual(["rate limited (Gemini) · unblocks in 24h"]);
		expect(accountNoticeLines(rows[1]!, currentNowMs)).toEqual(["rate limited (Claude/GPT) · unblocks in 4h"]);
	});

	test("ignores stale persisted openai-codex unscoped blocks beside healthy scoped windows in inventory and activeCredentialBlocks", async () => {
		if (!store) throw new Error("test setup failed");
		const codexStore = store;
		codexStore.saveOAuth("openai-codex", {
			access: "access-codex",
			refresh: "refresh-codex",
			expires: currentNowMs + 12 * HOUR_MS,
			accountId: "codex-acct-1",
			email: "codex@example.test",
		});
		const [codexRow] = codexStore.listAuthCredentials("openai-codex");
		if (!codexRow) throw new Error("expected codex credential");

		// Persist a legacy unscoped block whose deadline is still in the future.
		codexStore.upsertCredentialBlock({
			credentialId: codexRow.id,
			providerKey: "openai-codex:oauth",
			blockScope: "",
			blockedUntilMs: currentNowMs + 7 * 24 * HOUR_MS,
		});

		const peerStorage = new AuthStorage(codexStore);
		await peerStorage.reload();

		expect(peerStorage.activeCredentialBlocks("openai-codex", "openai-codex:oauth", 0)).toEqual([]);

		const healthyCodexReport: UsageReport = {
			provider: "openai-codex",
			fetchedAt: currentNowMs,
			limits: [
				{
					id: "openai-codex:5h",
					label: "5h",
					scope: { provider: "openai-codex", accountId: "codex-acct-1", windowId: "5h" },
					window: { id: "5h", label: "5 Hour", resetsAt: currentNowMs + 4 * HOUR_MS, durationMs: 5 * HOUR_MS },
					amount: {
						unit: "percent",
						used: 10,
						limit: 100,
						remaining: 90,
						usedFraction: 0.1,
						remainingFraction: 0.9,
					},
					status: "ok",
				},
			],
			metadata: { accountId: "codex-acct-1", email: "codex@example.test" },
		};

		const inventory = applyUsageReports(buildAccountInventory(peerStorage), [healthyCodexReport]);
		const codexRows = inventory.providers.find(group => group.provider === "openai-codex")?.rows ?? [];
		expect(codexRows).toHaveLength(1);
		const row = codexRows[0]!;
		expect(row.activeBlocks).toBeUndefined();
		expect(row.blockedUntilMs).toBeUndefined();
		expect(accountCredentialStatus(row, currentNowMs).state).toBe("valid");
		expect(accountNoticeLines(row, currentNowMs)).toEqual([]);
	});
});
