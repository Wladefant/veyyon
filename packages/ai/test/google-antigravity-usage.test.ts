/**
 * Antigravity usage provider contract tests. The merge logic
 * deduplicates per-model quota entries by (tier, windowId),
 * preserves reset times when bar data and window data come from
 * different model entries, and handles mixed-case tier names.
 */
import { describe, expect, it } from "bun:test";
import type { FetchImpl } from "@veyyon/ai/types";
import type { UsageFetchContext, UsageFetchParams, UsageLimit } from "@veyyon/ai/usage";
import { antigravityRankingStrategy, antigravityUsageProvider } from "@veyyon/ai/usage/google-antigravity";

const accessTokenFixture = (() => {
	const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
	const body = Buffer.from(JSON.stringify({ sub: "user-fixture" })).toString("base64url");
	return `${header}.${body}.sig`;
})();

function makeCredential(overrides?: Partial<UsageFetchParams["credential"]>) {
	return {
		type: "oauth" as const,
		accessToken: accessTokenFixture,
		refreshToken: "refresh-fixture",
		expiresAt: Date.now() + 3600_000,
		projectId: "test-project",
		email: "test@example.com",
		accountId: "acct-1",
		...overrides,
	} satisfies UsageFetchParams["credential"];
}

function fakeFetch(json: unknown): FetchImpl {
	const fn = async () =>
		new Response(JSON.stringify(json), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	return fn;
}

function makeCtx(fetchImpl?: FetchImpl): UsageFetchContext {
	return { fetch: fetchImpl ?? fakeFetch({}) };
}

// ── helpers ──────────────────────────────────────────────────────────

function makeApiModel(
	displayName: string,
	quota: {
		remainingFraction?: number;
		resetTime?: string;
		tier?: string;
		windowId?: string;
		apiProvider?: string;
		modelProvider?: string;
	},
) {
	return {
		displayName,
		apiProvider: quota.apiProvider,
		modelProvider: quota.modelProvider,
		quotaInfo: {
			remainingFraction: quota.remainingFraction,
			resetTime: quota.resetTime,
			tier: quota.tier,
			windowId: quota.windowId,
		},
	};
}

// ── tests ────────────────────────────────────────────────────────────

describe("antigravity usage provider", () => {
	it("merges two models with same tier into one limit", async () => {
		const payload = {
			models: {
				modelA: makeApiModel("Model A", { remainingFraction: 0.3, tier: "premium" }),
				modelB: makeApiModel("Model B", { remainingFraction: 0.5, tier: "premium" }),
			},
		};
		const report = await antigravityUsageProvider.fetchUsage!(
			{ provider: "google-antigravity", credential: makeCredential(), signal: undefined },
			makeCtx(fakeFetch(payload)),
		);
		expect(report).not.toBeNull();
		expect(report!.limits.length).toBe(1);
	});

	it("keeps the worst remainingFraction when merging same tier", async () => {
		const payload = {
			models: {
				modelA: makeApiModel("Model A", { remainingFraction: 0.1, tier: "premium" }),
				modelB: makeApiModel("Model B", { remainingFraction: 0.8, tier: "premium" }),
			},
		};
		const report = await antigravityUsageProvider.fetchUsage!(
			{ provider: "google-antigravity", credential: makeCredential(), signal: undefined },
			makeCtx(fakeFetch(payload)),
		);
		expect(report!.limits.length).toBe(1);
		expect(report!.limits[0]!.amount.remainingFraction).toBe(0.1);
	});

	it("merges mixed-case tier names under lowercased key", async () => {
		const payload = {
			models: {
				modelA: makeApiModel("Model A", { remainingFraction: 0.3, tier: "Default" }),
				modelB: makeApiModel("Model B", { remainingFraction: 0.6, tier: "default" }),
			},
		};
		const report = await antigravityUsageProvider.fetchUsage!(
			{ provider: "google-antigravity", credential: makeCredential(), signal: undefined },
			makeCtx(fakeFetch(payload)),
		);
		expect(report!.limits.length).toBe(1);
	});

	it("treats reset-only quota entries as exhausted and preserves reset time", async () => {
		const now = Date.now();
		const resetTime = new Date(now + 4 * 3600_000).toISOString();
		const payload = {
			models: {
				modelA: makeApiModel("Model A", { remainingFraction: 0.3, tier: "default" }),
				modelB: makeApiModel("Model B", { remainingFraction: undefined, tier: "default", resetTime }),
			},
		};
		const report = await antigravityUsageProvider.fetchUsage!(
			{ provider: "google-antigravity", credential: makeCredential(), signal: undefined },
			makeCtx(fakeFetch(payload)),
		);
		expect(report!.limits.length).toBe(1);
		expect(report!.limits[0]!.amount.remainingFraction).toBe(0);
		expect(report!.limits[0]!.amount.usedFraction).toBe(1);
		expect(report!.limits[0]!.status).toBe("exhausted");
		expect(report!.limits[0]!.window).toBeDefined();
		expect(report!.limits[0]!.window!.resetsAt).toBeGreaterThan(now);
	});

	it("separates Gemini and Claude+GPT backend counters", async () => {
		const now = Date.now();
		const resetTime = new Date(now + 4 * 3600_000).toISOString();
		const payload = {
			models: {
				claude: makeApiModel("Claude", {
					remainingFraction: 1,
					modelProvider: "MODEL_PROVIDER_ANTHROPIC",
					apiProvider: "API_PROVIDER_ANTHROPIC_VERTEX",
				}),
				gemini: makeApiModel("Gemini", {
					remainingFraction: undefined,
					resetTime,
					modelProvider: "MODEL_PROVIDER_GOOGLE",
					apiProvider: "API_PROVIDER_GOOGLE_GEMINI",
				}),
			},
		};
		const report = await antigravityUsageProvider.fetchUsage!(
			{ provider: "google-antigravity", credential: makeCredential(), signal: undefined },
			makeCtx(fakeFetch(payload)),
		);
		expect(report!.limits.length).toBe(2);
		const googleLimit = report!.limits.find(limit => limit.label === "Gemini Models");
		const claudeLimit = report!.limits.find(limit => limit.label === "Claude and GPT models");
		expect(googleLimit?.amount.remainingFraction).toBe(0);
		expect(googleLimit?.status).toBe("exhausted");
		expect(claudeLimit?.amount.remainingFraction).toBe(1);
		expect(claudeLimit?.status).toBe("ok");
	});

	it("separates models with different windowIds in the same tier", async () => {
		const now = Date.now();
		const t1 = new Date(now + 5 * 3600_000).toISOString();
		const t2 = new Date(now + 24 * 3600_000).toISOString();
		const payload = {
			models: {
				modelA: makeApiModel("Model A", { remainingFraction: 0.3, tier: "premium", windowId: "5h", resetTime: t1 }),
				modelB: makeApiModel("Model B", {
					remainingFraction: 0.7,
					tier: "premium",
					windowId: "daily",
					resetTime: t2,
				}),
			},
		};
		const report = await antigravityUsageProvider.fetchUsage!(
			{ provider: "google-antigravity", credential: makeCredential(), signal: undefined },
			makeCtx(fakeFetch(payload)),
		);
		expect(report!.limits.length).toBe(2);
	});

	it("surfaces named daily and weekly quota windows as separate limits", async () => {
		const now = Date.now();
		const dailyReset = new Date(now + 12 * 3600_000).toISOString();
		const weeklyReset = new Date(now + 6 * 24 * 3600_000).toISOString();
		const payload = {
			models: {
				gemini: {
					displayName: "Gemini",
					modelProvider: "MODEL_PROVIDER_GOOGLE",
					quotaInfo: { remainingFraction: 0.8, resetTime: dailyReset, windowId: "WINDOW_DAILY" },
					weeklyQuotaInfo: { remainingFraction: 0.4, resetTime: weeklyReset },
				},
			},
		};
		const report = await antigravityUsageProvider.fetchUsage!(
			{ provider: "google-antigravity", credential: makeCredential(), signal: undefined },
			makeCtx(fakeFetch(payload)),
		);

		const daily = report!.limits.find(limit => limit.scope.windowId === "daily");
		const weekly = report!.limits.find(limit => limit.scope.windowId === "weekly");
		expect(report!.limits.length).toBe(2);
		expect(daily?.label).toBe("Gemini Models");
		expect(daily?.window?.label).toBe("Daily");
		expect(daily?.window?.durationMs).toBe(24 * 60 * 60 * 1000);
		expect(daily?.amount.remainingFraction).toBe(0.8);
		expect(weekly?.label).toBe("Gemini Models");
		expect(weekly?.window?.label).toBe("Weekly limit");
		expect(weekly?.window?.durationMs).toBe(7 * 24 * 60 * 60 * 1000);
		expect(weekly?.amount.remainingFraction).toBe(0.4);
	});
	it("keeps near-reset unlabeled weekly windows separate from 5-hour windows", async () => {
		const now = Date.now();
		const shortReset = new Date(now + 4 * 3600_000).toISOString();
		const weeklyReset = new Date(now + 23 * 3600_000).toISOString();
		const payload = {
			models: {
				gemini: {
					displayName: "Gemini",
					modelProvider: "MODEL_PROVIDER_GOOGLE",
					quotaInfos: [
						{ remainingFraction: 0.9, resetTime: shortReset },
						{ remainingFraction: 0.3, resetTime: weeklyReset },
					],
				},
			},
		};
		const report = await antigravityUsageProvider.fetchUsage!(
			{ provider: "google-antigravity", credential: makeCredential(), signal: undefined },
			makeCtx(fakeFetch(payload)),
		);

		const fiveHour = report!.limits.find(limit => limit.scope.windowId === "5h");
		const weekly = report!.limits.find(limit => limit.scope.windowId === "weekly");
		expect(report!.limits).toHaveLength(2);
		expect(fiveHour?.window?.label).toBe("5-hour limit");
		expect(fiveHour?.amount.remainingFraction).toBe(0.9);
		expect(weekly?.window?.label).toBe("Weekly limit");
		expect(weekly?.amount.remainingFraction).toBe(0.3);
	});

	it("normalizes 7 Day window ids to the weekly usage window", async () => {
		const payload = {
			models: {
				gemini: {
					displayName: "Gemini",
					modelProvider: "MODEL_PROVIDER_GOOGLE",
					quotaInfoByWindow: {
						WINDOW_7_DAY: { remainingFraction: 0.6 },
					},
				},
			},
		};
		const report = await antigravityUsageProvider.fetchUsage!(
			{ provider: "google-antigravity", credential: makeCredential(), signal: undefined },
			makeCtx(fakeFetch(payload)),
		);

		expect(report!.limits).toHaveLength(1);
		expect(report!.limits[0]!.scope.windowId).toBe("weekly");
		expect(report!.limits[0]!.window?.label).toBe("Weekly limit");
	});

	it("includes email and projectId in report metadata", async () => {
		const payload = { models: { m: makeApiModel("M", { remainingFraction: 1 }) } };
		const report = await antigravityUsageProvider.fetchUsage!(
			{
				provider: "google-antigravity",
				credential: makeCredential({ email: "user@example.com", projectId: "proj-1" }),
				signal: undefined,
			},
			makeCtx(fakeFetch(payload)),
		);
		expect(report!.metadata?.email).toBe("user@example.com");
		expect(report!.metadata?.projectId).toBe("proj-1");
	});

	it("does not include email when credential has none", async () => {
		const payload = { models: { m: makeApiModel("M", { remainingFraction: 1 }) } };
		const report = await antigravityUsageProvider.fetchUsage!(
			{ provider: "google-antigravity", credential: makeCredential({ email: undefined }), signal: undefined },
			makeCtx(fakeFetch(payload)),
		);
		expect(report!.metadata?.email).toBeUndefined();
	});

	it("sorts limits by remainingFraction ascending (worst first)", async () => {
		const payload = {
			models: {
				modelA: makeApiModel("Model A", { remainingFraction: 0.9, tier: "high" }),
				modelB: makeApiModel("Model B", { remainingFraction: 0.2, tier: "low" }),
				modelC: makeApiModel("Model C", { remainingFraction: 0.5, tier: "mid" }),
			},
		};
		const report = await antigravityUsageProvider.fetchUsage!(
			{ provider: "google-antigravity", credential: makeCredential(), signal: undefined },
			makeCtx(fakeFetch(payload)),
		);
		expect(report!.limits.length).toBe(3);
		expect(report!.limits[0]!.amount.remainingFraction).toBe(0.2);
		expect(report!.limits[1]!.amount.remainingFraction).toBe(0.5);
		expect(report!.limits[2]!.amount.remainingFraction).toBe(0.9);
	});

	it("returns null when credential has no projectId", async () => {
		const report = await antigravityUsageProvider.fetchUsage!(
			{ provider: "google-antigravity", credential: makeCredential({ projectId: undefined }), signal: undefined },
			makeCtx(),
		);
		expect(report).toBeNull();
	});

	it("parses retrieveUserQuotaSummary response into 4-window structure (5h and weekly for Gemini and Claude+GPT)", async () => {
		const payload = {
			groups: [
				{
					displayName: "Gemini Models",
					description: "Models within this group: Gemini Flash, Gemini Pro",
					buckets: [
						{
							bucketId: "gemini-weekly",
							displayName: "Weekly Limit Remaining",
							window: "weekly",
							resetTime: "2026-10-02T18:46:24Z",
							description: "You have used some of your weekly limit.",
							remainingFraction: 0.65,
						},
						{
							bucketId: "gemini-5h",
							displayName: "Five Hour Limit Remaining",
							window: "5h",
							resetTime: "2026-09-26T15:33:30Z",
							description: "You have used some of your 5-hour limit.",
							remainingFraction: 0.9,
						},
					],
				},
				{
					displayName: "Claude and GPT models",
					description: "Models within this group: Claude Opus, Claude Sonnet, GPT-OSS",
					buckets: [
						{
							bucketId: "3p-weekly",
							displayName: "Weekly Limit Remaining",
							window: "weekly",
							resetTime: "2026-10-02T20:22:04Z",
							description: "You have hit your weekly limit.",
							remainingFraction: 0,
						},
						{
							bucketId: "3p-5h",
							displayName: "Five Hour Limit Remaining",
							window: "5h",
							resetTime: "2026-09-26T15:10:35Z",
							description: "Your weekly limit is hit, 5h does not apply.",
							disabled: true,
							remainingFraction: 0.1,
						},
					],
				},
			],
		};

		const report = await antigravityUsageProvider.fetchUsage!(
			{ provider: "google-antigravity", credential: makeCredential(), signal: undefined },
			makeCtx(fakeFetch(payload)),
		);

		expect(report).not.toBeNull();
		expect(report!.limits).toHaveLength(4);
		expect(report!.metadata?.authoritativeLimitIds).toEqual(report!.limits.map(limit => limit.id));

		const geminiWeekly = report!.limits.find(l => l.id.includes(":google:") && l.scope.windowId === "weekly");
		const gemini5h = report!.limits.find(l => l.id.includes(":google:") && l.scope.windowId === "5h");
		const claudeWeekly = report!.limits.find(l => l.id.includes(":claude-gpt:") && l.scope.windowId === "weekly");
		const claude5h = report!.limits.find(l => l.id.includes(":claude-gpt:") && l.scope.windowId === "5h");

		expect(geminiWeekly).toBeDefined();
		expect(geminiWeekly!.label).toBe("Gemini Models");
		expect(geminiWeekly!.window?.durationMs).toBe(7 * 24 * 60 * 60 * 1000);
		expect(geminiWeekly!.amount.remainingFraction).toBe(0.65);
		expect(geminiWeekly!.status).toBe("ok");

		expect(gemini5h).toBeDefined();
		expect(gemini5h!.label).toBe("Gemini Models");
		expect(gemini5h!.window?.durationMs).toBe(5 * 60 * 60 * 1000);
		expect(gemini5h!.amount.remainingFraction).toBe(0.9);
		expect(gemini5h!.status).toBe("ok");

		expect(claudeWeekly).toBeDefined();
		expect(claudeWeekly!.label).toBe("Claude and GPT models");
		expect(claudeWeekly!.scope.shared).toBe(true);
		expect(claudeWeekly!.amount.remainingFraction).toBe(0);
		expect(claudeWeekly!.status).toBe("exhausted");

		expect(claude5h).toBeDefined();
		expect(claude5h!.label).toBe("Claude and GPT models");
		expect(claude5h!.scope.shared).toBe(true);
		expect(claude5h!.amount.remainingFraction).toBe(0);
		expect(claude5h!.status).toBe("exhausted");
	});

	it("supplements a partial Claude/GPT summary with the omitted Gemini listing counter", async () => {
		let calls = 0;
		const fetch: FetchImpl = async () => {
			calls++;
			return new Response(
				JSON.stringify(
					calls === 1
						? {
								groups: [
									{
										displayName: "Claude and GPT models",
										buckets: [{ bucketId: "3p-5h", window: "5h", remainingFraction: 0.8 }],
									},
								],
							}
						: {
								models: {
									claude: makeApiModel("Claude", {
										remainingFraction: 0.2,
										modelProvider: "MODEL_PROVIDER_ANTHROPIC",
									}),
									gemini: makeApiModel("Gemini", {
										remainingFraction: 0.6,
										modelProvider: "MODEL_PROVIDER_GOOGLE",
									}),
								},
							},
				),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		};
		const report = await antigravityUsageProvider.fetchUsage!(
			{ provider: "google-antigravity", credential: makeCredential(), signal: undefined },
			makeCtx(fetch),
		);
		expect(report?.limits.some(limit => limit.id.includes(":google:"))).toBe(true);
		expect(report?.limits.some(limit => limit.id.includes(":claude-gpt:"))).toBe(true);
		expect(report?.limits[0]?.amount.remainingFraction).toBe(0.6);
		expect(report?.metadata?.authoritativeLimitIds).toEqual(["google-antigravity:claude-gpt:default:5h"]);
	});

	it("keeps summary windows authoritative when supplementing a counter", async () => {
		let calls = 0;
		const fetch: FetchImpl = async () => {
			calls++;
			return new Response(
				JSON.stringify(
					calls === 1
						? {
								groups: [
									{
										displayName: "Claude and GPT models",
										buckets: [{ bucketId: "3p-5h", window: "5h", remainingFraction: 0.8 }],
									},
								],
							}
						: {
								models: {
									claude: makeApiModel("Claude", {
										remainingFraction: 0.1,
										modelProvider: "MODEL_PROVIDER_ANTHROPIC",
									}),
									gemini: makeApiModel("Gemini", {
										remainingFraction: 0.4,
										modelProvider: "MODEL_PROVIDER_GOOGLE",
									}),
								},
							},
				),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		};
		const report = await antigravityUsageProvider.fetchUsage!(
			{ provider: "google-antigravity", credential: makeCredential(), signal: undefined },
			makeCtx(fetch),
		);
		const claude = report?.limits.find(limit => limit.id.includes(":claude-gpt:"));
		expect(claude?.amount.remainingFraction).toBe(0.8);
		expect(claude?.scope.windowId).toBe("5h");
	});

	// Synthetic endpoint shapes exercise merge precedence. No daily listing was captured
	// for the reported incident, so these cases do not backtest that account's refusal.
	it.each([
		{ counter: "google", label: "Gemini Models", provider: "MODEL_PROVIDER_GOOGLE" },
		{ counter: "claude-gpt", label: "Claude and GPT models", provider: "MODEL_PROVIDER_ANTHROPIC" },
	])(
		"retains missing daily windows without replacing summary windows ($counter)",
		async ({ counter, label, provider }) => {
			const dailyReset = "2030-01-02T00:00:00Z";
			const fetch: FetchImpl = async input => {
				const data = String(input).includes("retrieveUserQuotaSummary")
					? {
							groups: [
								{
									displayName: "Gemini Models",
									buckets: [{ bucketId: "gemini-5h", window: "5h", remainingFraction: 0.7 }],
								},
								{
									displayName: "Claude and GPT models",
									buckets: [{ bucketId: "3p-5h", window: "5h", remainingFraction: 0.8 }],
								},
							],
						}
					: {
							models: {
								model: {
									modelProvider: provider,
									quotaInfos: [
										{ remainingFraction: 0.1, windowId: "5h" },
										{ remainingFraction: 0, windowId: "daily", resetTime: dailyReset },
									],
								},
							},
						};
				return new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });
			};
			const report = await antigravityUsageProvider.fetchUsage!(
				{ provider: "google-antigravity", credential: makeCredential(), signal: undefined },
				makeCtx(fetch),
			);
			const family = report?.limits.filter(limit => limit.label === label);
			expect(family?.map(limit => limit.scope.windowId).sort()).toEqual(["5h", "daily"]);
			expect(family?.find(limit => limit.scope.windowId === "5h")?.amount.remainingFraction).toBe(
				counter === "google" ? 0.7 : 0.8,
			);
			expect(family?.find(limit => limit.scope.windowId === "daily")).toMatchObject({
				status: "exhausted",
				amount: { remainingFraction: 0 },
				window: { resetsAt: Date.parse(dailyReset) },
			});
		},
	);

	it("returns the partial summary when its supplementary listing fails", async () => {
		let calls = 0;
		const fetch: FetchImpl = async () => {
			calls++;
			return calls === 1
				? new Response(
						JSON.stringify({
							groups: [
								{
									displayName: "Claude and GPT models",
									buckets: [{ bucketId: "3p-5h", window: "5h", remainingFraction: 0.8 }],
								},
							],
						}),
						{ status: 200, headers: { "content-type": "application/json" } },
					)
				: new Response("unavailable", { status: 503 });
		};
		const report = await antigravityUsageProvider.fetchUsage!(
			{ provider: "google-antigravity", credential: makeCredential(), signal: undefined },
			makeCtx(fetch),
		);
		expect(report?.limits).toHaveLength(1);
		expect(report?.limits[0]?.id).toContain(":claude-gpt:");
	});

	it("returns the partial summary when supplementary listing transport throws", async () => {
		const fetch: FetchImpl = async input => {
			if (String(input).includes("retrieveUserQuotaSummary")) {
				return new Response(
					JSON.stringify({
						groups: [
							{
								displayName: "Claude and GPT models",
								buckets: [{ bucketId: "3p-5h", window: "5h", remainingFraction: 0.8 }],
							},
						],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			throw new Error("listing transport failed");
		};
		const report = await antigravityUsageProvider.fetchUsage!(
			{ provider: "google-antigravity", credential: makeCredential(), signal: undefined },
			makeCtx(fetch),
		);
		expect(report?.limits).toHaveLength(1);
		expect(report?.limits[0]?.id).toContain(":claude-gpt:");
	});

	it("yields merged Gemini limits when summary has 3p-only quota, and verifies request bodies", async () => {
		const recordedCalls: Array<{ url: string; body: unknown }> = [];
		const fetch: FetchImpl = async (input, init) => {
			const url = String(input);
			const body = init?.body ? JSON.parse(String(init.body)) : undefined;
			recordedCalls.push({ url, body });
			if (url.includes("retrieveUserQuotaSummary")) {
				return new Response(
					JSON.stringify({
						groups: [
							{
								displayName: "Claude and GPT models",
								buckets: [
									{ bucketId: "3p-5h", window: "5h", remainingFraction: 0.8 },
									{ bucketId: "3p-weekly", window: "weekly", remainingFraction: 0.9 },
								],
							},
						],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (url.includes("fetchAvailableModels")) {
				return new Response(
					JSON.stringify({
						models: {
							"gemini-2.5-pro": {
								displayName: "Gemini 2.5 Pro",
								modelProvider: "MODEL_PROVIDER_GOOGLE",
								quotaInfos: [
									{ remainingFraction: 0.65, windowId: "5h" },
									{ remainingFraction: 0.75, windowId: "weekly" },
								],
							},
						},
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			return new Response("not found", { status: 404 });
		};

		const report = await antigravityUsageProvider.fetchUsage!(
			{
				provider: "google-antigravity",
				credential: makeCredential({ projectId: "test-proj-123" }),
				signal: undefined,
			},
			makeCtx(fetch),
		);

		expect(report).not.toBeNull();
		const geminiLimits = report?.limits.filter(limit => limit.label === "Gemini Models");
		expect(geminiLimits).toHaveLength(2);
		const gemini5h = geminiLimits?.find(limit => limit.scope.windowId === "5h");
		const geminiWeekly = geminiLimits?.find(limit => limit.scope.windowId === "weekly");
		expect(gemini5h?.amount.remainingFraction).toBe(0.65);
		expect(geminiWeekly?.amount.remainingFraction).toBe(0.75);

		const summaryCall = recordedCalls.find(call => call.url.includes("retrieveUserQuotaSummary"));
		const listingCall = recordedCalls.find(call => call.url.includes("fetchAvailableModels"));
		expect(summaryCall?.body).toEqual({ project: "test-proj-123" });
		expect(listingCall?.body).toEqual({});
	});
});

describe("antigravity ranking strategy", () => {
	function makeLimit(remainingFraction: number, label = "Usage"): UsageLimit {
		const usedFraction = 1 - remainingFraction;
		return {
			id: `google-antigravity:${label.toLowerCase()}`,
			label,
			scope: { provider: "google-antigravity" },
			amount: {
				unit: "percent",
				remainingFraction,
				usedFraction,
				remaining: remainingFraction * 100,
				used: usedFraction * 100,
				limit: 100,
			},
			status: remainingFraction <= 0 ? "exhausted" : remainingFraction <= 0.1 ? "warning" : "ok",
		};
	}

	it("maps the most-pressured counter to primary and leaves secondary unset", () => {
		// fetchAntigravityUsage sorts ascending by remainingFraction, so a real
		// report's limits[0] is always the bottleneck. AuthStorage compares the
		// secondary ranking metrics before primary; leaving secondary unset makes
		// every Antigravity candidate tie there, so the bottleneck counter in
		// primary decides — otherwise [5%, 90%] remaining can beat [40%, 40%]
		// because the runner-up counter looks healthier.
		const report = {
			provider: "google-antigravity" as const,
			fetchedAt: Date.now(),
			limits: [makeLimit(0.05, "Anthropic"), makeLimit(0.4, "Google"), makeLimit(0.9, "OpenAI")],
		};
		const { primary, secondary } = antigravityRankingStrategy.findWindowLimits(report);
		expect(primary?.label).toBe("Anthropic");
		expect(secondary).toBeUndefined();
	});

	it("lets a weekly Antigravity quota become the ranking bottleneck", () => {
		const daily = makeLimit(0.8, "Google Daily");
		const weekly = makeLimit(0.2, "Google Weekly");
		daily.scope.windowId = "daily";
		daily.window = { id: "daily", label: "Daily", durationMs: 24 * 60 * 60 * 1000 };
		weekly.scope.windowId = "weekly";
		weekly.window = { id: "weekly", label: "Weekly", durationMs: 7 * 24 * 60 * 60 * 1000 };
		const report = {
			provider: "google-antigravity" as const,
			fetchedAt: Date.now(),
			limits: [weekly, daily],
		};

		const { primary, secondary } = antigravityRankingStrategy.findWindowLimits(report);
		expect(primary).toBe(weekly);
		expect(secondary).toBeUndefined();
	});

	it("returns undefined windows when the credential has no usage limits", () => {
		const report = {
			provider: "google-antigravity" as const,
			fetchedAt: Date.now(),
			limits: [],
		};
		const { primary, secondary } = antigravityRankingStrategy.findWindowLimits(report);
		expect(primary).toBeUndefined();
		expect(secondary).toBeUndefined();
	});

	it("uses a 24h window default for drain-rate normalisation", () => {
		// Antigravity's API exposes resetTime but not durationMs, so AuthStorage's
		// drain-rate calculator falls back to windowDefaults. The constant has to
		// match the daily quota Antigravity actually applies; if it drifts, two
		// credentials with identical headroom but different windowIds will be
		// ranked unfairly.
		expect(antigravityRankingStrategy.windowDefaults.primaryMs).toBe(24 * 60 * 60 * 1000);
		expect(antigravityRankingStrategy.windowDefaults.secondaryMs).toBe(24 * 60 * 60 * 1000);
	});

	it("uses Google quota for tab_ models even when Claude and GPT are exhausted", () => {
		const google = makeLimit(0.9, "Gemini Models");
		google.id = "google-antigravity:google:default:5h";
		const shared = makeLimit(0, "Claude and GPT models");
		shared.id = "google-antigravity:claude-gpt:default:weekly";
		const report = { provider: "google-antigravity" as const, fetchedAt: Date.now(), limits: [shared, google] };
		const context = { modelId: "tab_flash" };

		expect(antigravityRankingStrategy.findWindowLimits(report, context).primary).toBe(google);
		expect(antigravityRankingStrategy.scopeLimits?.(report, context)).toEqual([google]);
		expect(antigravityRankingStrategy.blockScope?.(context)).toBe("counter:google");
	});

	it("matches tab_ case-insensitively and requires the underscore", () => {
		expect(antigravityRankingStrategy.blockScope?.({ modelId: "TAB_flash" })).toBe("counter:google");
		expect(antigravityRankingStrategy.blockScope?.({ modelId: "tab-flash" })).toBe("counter:unknown");
	});

	it("scopes ranking bottleneck by modelId (Gemini vs Claude+GPT)", () => {
		const gemini5h = makeLimit(0.9, "Gemini Models");
		gemini5h.id = "google-antigravity:google:default:5h";
		const claudeWeekly = makeLimit(0.0, "Claude and GPT models");
		claudeWeekly.id = "google-antigravity:claude-gpt:default:weekly";
		const report = {
			provider: "google-antigravity" as const,
			fetchedAt: Date.now(),
			limits: [claudeWeekly, gemini5h],
		};

		// For gemini model, bottleneck is gemini5h (0.9 remaining) despite claudeWeekly being 0
		const geminiRanking = antigravityRankingStrategy.findWindowLimits(report, { modelId: "gemini-2.5-pro" });
		expect(geminiRanking.primary?.id).toBe("google-antigravity:google:default:5h");

		// For claude model, bottleneck is claudeWeekly (0 remaining)
		const claudeRanking = antigravityRankingStrategy.findWindowLimits(report, { modelId: "claude-3-7-sonnet" });
		expect(claudeRanking.primary?.id).toBe("google-antigravity:claude-gpt:default:weekly");

		// For gpt model, bottleneck is also claudeWeekly because Claude and GPT share ONE counter
		const gptRanking = antigravityRankingStrategy.findWindowLimits(report, { modelId: "gpt-4o" });
		expect(gptRanking.primary?.id).toBe("google-antigravity:claude-gpt:default:weekly");
	});
});
