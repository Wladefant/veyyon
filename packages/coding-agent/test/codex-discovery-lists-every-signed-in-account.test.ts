/**
 * WHY: ChatGPT accounts of different tiers are listed different Codex models: a Daybreak Blue account
 * is listed models a standard account is not. Discovery listed one account, so a model only another
 * signed-in tier is listed never reached the catalog, and the cached list served every account set.
 *
 * Class closed: the registry lists every signed-in Codex account, caches the merged list under the
 * account set, and selection sends a model from an account its listing includes. A launch reads only
 * the row of the account set signed in now.
 *
 * Not caught: an account whose token cannot be refreshed, which is left out of the listing.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage } from "@veyyon/ai/auth-storage";
import * as oauthUtils from "@veyyon/ai/registry/oauth";
import { buildModel } from "@veyyon/catalog/build";
import { readModelCache, writeModelCache } from "@veyyon/catalog/model-cache";
import { openAICodexModelCacheProviderId } from "@veyyon/catalog/provider-models";
import { CODEX_CLIENT_VERSION } from "@veyyon/catalog/wire/codex";
import { ModelRegistry } from "@veyyon/coding-agent/config/model-registry";
import { resetSettingsForTest } from "@veyyon/coding-agent/config/settings";
import { removeSyncWithRetries, Snowflake } from "@veyyon/utils";

const HOUR_MS = 60 * 60_000;
const ACCOUNT_IDS = ["account-standard", "account-blue"];
const ACCOUNT_FINGERPRINT = Bun.hash([...ACCOUNT_IDS].sort().join("\u0000")).toString(36);
/** What `/codex/models` lists each account. */
const LISTINGS: Record<string, unknown[]> = {
	"account-standard": [
		{ slug: "gpt-shared", supported_in_api: true, available_access_programs: { cyber: ["standard"] } },
	],
	"account-blue": [
		{
			slug: "gpt-shared",
			supported_in_api: true,
			available_access_programs: { cyber: ["standard", "daybreak_blue"] },
		},
		{ slug: "gpt-blue-only", supported_in_api: true, available_access_programs: { cyber: ["daybreak_blue"] } },
	],
};

function cachedModel(id: string) {
	return buildModel({
		id,
		name: id,
		api: "openai-codex-responses",
		provider: "openai-codex",
		baseUrl: "https://chatgpt.com/backend-api",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 272_000,
		maxTokens: 128_000,
	});
}

describe("Codex discovery lists every signed-in account", () => {
	let dir: string;
	let modelsPath: string;
	let auth: AuthStorage;

	beforeEach(async () => {
		resetSettingsForTest();
		dir = path.join(os.tmpdir(), `codex-every-account-${Snowflake.next()}`);
		fs.mkdirSync(dir, { recursive: true });
		modelsPath = path.join(dir, "models.json");
		fs.writeFileSync(modelsPath, JSON.stringify({ providers: {} }));
		auth = await AuthStorage.create(":memory:", { loadBalancing: false });
		vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (provider, credentials) => {
			const credential = credentials[provider];
			if (!credential) return null;
			return { newCredentials: credential, apiKey: credential.access };
		});
		await auth.set(
			"openai-codex",
			ACCOUNT_IDS.map(accountId => ({
				type: "oauth" as const,
				access: `token-${accountId}`,
				refresh: `refresh-${accountId}`,
				expires: Date.now() + HOUR_MS,
				accountId,
			})),
		);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		auth.close();
		removeSyncWithRetries(dir);
		resetSettingsForTest();
	});

	test("a launch reads the cached list of the signed-in account set and no other row", () => {
		const cacheDbPath = path.join(dir, "models.db");
		writeModelCache(
			openAICodexModelCacheProviderId(ACCOUNT_FINGERPRINT),
			Date.now(),
			[cachedModel("gpt-set-row")],
			true,
			"",
			cacheDbPath,
		);
		writeModelCache("openai-codex", Date.now(), [cachedModel("gpt-bare-row")], true, "", cacheDbPath);

		const registry = new ModelRegistry(auth, modelsPath);

		expect(registry.find("openai-codex", "gpt-set-row")).toBeDefined();
		expect(registry.find("openai-codex", "gpt-bare-row")).toBeUndefined();
	});

	test("discovery lists each account, and a model one tier is listed is sent from that tier's account", async () => {
		const listed: Array<string | null> = [];
		const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
			if (!url.pathname.endsWith("/codex/models")) return new Response("not found", { status: 404 });
			const accountId = new Headers(init?.headers).get("chatgpt-account-id");
			listed.push(accountId);
			const models = accountId === null ? undefined : LISTINGS[accountId];
			return models ? new Response(JSON.stringify({ models })) : new Response("unavailable", { status: 503 });
		}) as typeof fetch;

		const registry = new ModelRegistry(auth, modelsPath, { fetch: mockFetch });
		await registry.refresh("online");

		expect(listed.toSorted()).toEqual(["account-blue", "account-standard"]);
		expect(registry.find("openai-codex", "gpt-blue-only")?.accountAccess).toEqual({
			"account-standard": { listed: false },
			"account-blue": { listed: true, cyber: ["daybreak_blue"] },
		});
		const cached = readModelCache(
			openAICodexModelCacheProviderId(ACCOUNT_FINGERPRINT),
			HOUR_MS,
			Date.now,
			path.join(dir, "models.db"),
		);
		// The bundled catalog's Codex rows are merged into the same row.
		expect(cached?.models.map(model => model.id)).toEqual(expect.arrayContaining(["gpt-blue-only", "gpt-shared"]));
		// Load balancing is off, so the first stored account serves every model it is listed.
		expect(await auth.getApiKey("openai-codex", "session-blue", { modelId: "gpt-blue-only" })).toBe(
			"token-account-blue",
		);
		expect(await auth.getApiKey("openai-codex", "session-shared", { modelId: "gpt-shared" })).toBe(
			"token-account-standard",
		);
	});

	test("ignores warm old-version caches, preserves account separation, and stays authoritative when Astra is omitted", async () => {
		const cacheDbPath = path.join(dir, "models.db");
		// Seed both a legacy unversioned cache row and an explicit 0.169.0 cache row for the same account set.
		writeModelCache(
			`openai-codex:union-v2:${ACCOUNT_FINGERPRINT}`,
			Date.now(),
			[cachedModel("gpt-legacy-cache")],
			true,
			"",
			cacheDbPath,
		);
		writeModelCache(
			openAICodexModelCacheProviderId(ACCOUNT_FINGERPRINT, "0.169.0"),
			Date.now(),
			[cachedModel("gpt-old-version-cache")],
			true,
			"",
			cacheDbPath,
		);

		const seenVersions: Array<{ query: string | null; header: string | null }> = [];
		const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
			if (!url.pathname.endsWith("/codex/models")) return new Response("not found", { status: 404 });
			seenVersions.push({
				query: url.searchParams.get("client_version"),
				header: new Headers(init?.headers).get("version"),
			});
			return new Response(
				JSON.stringify({
					models: [{ slug: "gpt-6.1-sol", supported_in_api: true }],
				}),
			);
		}) as typeof fetch;

		const registry = new ModelRegistry(auth, modelsPath, { fetch: mockFetch });
		expect(registry.find("openai-codex", "gpt-legacy-cache")).toBeUndefined();
		expect(registry.find("openai-codex", "gpt-old-version-cache")).toBeUndefined();

		await registry.refresh("online-if-uncached");

		expect(seenVersions).toEqual([
			{ query: CODEX_CLIENT_VERSION, header: CODEX_CLIENT_VERSION },
			{ query: CODEX_CLIENT_VERSION, header: CODEX_CLIENT_VERSION },
		]);
		expect(registry.find("openai-codex", "gpt-6.1-sol")).toBeDefined();
		expect(registry.find("openai-codex", "gpt-6.3-astra")).toBeUndefined();

		const freshCached = readModelCache(
			openAICodexModelCacheProviderId(ACCOUNT_FINGERPRINT, CODEX_CLIENT_VERSION),
			HOUR_MS,
			Date.now,
			cacheDbPath,
		);
		expect(freshCached?.models.map(model => model.id)).toContain("gpt-6.1-sol");
		expect(freshCached?.models.map(model => model.id)).not.toContain("gpt-6.3-astra");
	});
});
