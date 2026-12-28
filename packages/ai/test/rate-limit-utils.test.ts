import { describe, expect, it } from "bun:test";
import { type ApiKeyResolveContext, withAuth } from "@veyyon/ai/auth-retry";
import {
	AnthropicApiError,
	isAuthRetryableError,
	isProviderRetryableError,
	ProviderHttpError,
	retryResponse,
} from "@veyyon/ai/error";
import { classify, Flag, isUsageLimit, recover } from "@veyyon/ai/error/flags";
import {
	calculateRateLimitBackoffMs,
	formatZeroAllowanceNotice,
	matchesUsageLimitText,
	parseRateLimitReason,
	RATE_LIMIT_BACKOFF_CONTEXTS,
	type RateLimitReason,
} from "@veyyon/ai/error/rate-limit";
import { iterateAnthropicEvents } from "@veyyon/ai/providers/anthropic";
import type { FetchImpl } from "@veyyon/ai/types";
import { captureOpenAIHttpError, OpenAIHttpError, postOpenAIStream } from "@veyyon/ai/utils/openai-http";
import { getZeroRateLimitHeader } from "@veyyon/ai/utils/retry-after";

describe("parseRateLimitReason", () => {
	/**
	 * A status code was matched as a bare substring, so any longer number
	 * containing 503, 529 or 500 was read as that status. The consequence is not
	 * a wrong label: MODEL_CAPACITY_EXHAUSTED backs off for 45 seconds and
	 * retries the same credential, where QUOTA_EXHAUSTED rotates, so a balance
	 * that had actually run out retried against the account that could not serve
	 * it. These pin the digit boundary; the prose branches above and below the
	 * status checks are unchanged and still win where they match first.
	 */
	it("reads a status code named in prose, not one buried in a longer number", () => {
		expect(parseRateLimitReason("insufficient balance: 5030 credits remaining")).toBe("QUOTA_EXHAUSTED");
		expect(parseRateLimitReason("quota exhausted after 1500 requests")).toBe("QUOTA_EXHAUSTED");

		// One case per boundary, each on a message no other branch claims, so the
		// classification observes that guard alone. A digit before the run
		// (`4503`, `2500`) and a digit after it (`5291`, `15000`) are both
		// "somebody else's number" and neither is a status.
		expect(parseRateLimitReason("request 5291 failed")).toBe("UNKNOWN");
		expect(parseRateLimitReason("request id 4503 failed")).toBe("UNKNOWN");
		expect(parseRateLimitReason("request id 2500 failed")).toBe("UNKNOWN");
		expect(parseRateLimitReason("request 15000 failed")).toBe("UNKNOWN");
		expect(parseRateLimitReason("request id 5001 failed")).toBe("UNKNOWN");

		expect(parseRateLimitReason("HTTP 503 upstream unavailable")).toBe("MODEL_CAPACITY_EXHAUSTED");
		expect(parseRateLimitReason("Anthropic returned 529")).toBe("MODEL_CAPACITY_EXHAUSTED");
		expect(parseRateLimitReason("500 upstream failure")).toBe("SERVER_ERROR");
	});

	it("classifies Google Quota exceeded as QUOTA_EXHAUSTED", () => {
		expect(
			parseRateLimitReason("Cloud Code Assist API error (429): Quota exceeded for aiplatform.googleapis.com"),
		).toBe("QUOTA_EXHAUSTED");
	});

	/**
	 * Google's generic limiter body is the per-minute throttle, served with no ErrorInfo detail and
	 * no retry hint, and served unchanged while the daily quota is full; the daily wall on
	 * Antigravity is the "exhausted your capacity … quota will reset" sentence pinned above.
	 * Read as a daily wall, this body cost a 30-minute backoff that exceeded `retry.maxDelayMs`
	 * and ended the turn on the first 429 of a throttle that clears in seconds.
	 */
	it("classifies 'Resource has been exhausted (e.g. check quota)' as MODEL_CAPACITY_EXHAUSTED", () => {
		expect(
			parseRateLimitReason("Cloud Code Assist API error (429): Resource has been exhausted (e.g. check quota)."),
		).toBe("MODEL_CAPACITY_EXHAUSTED");
	});

	// Backtest: the body as Cloud Code Assist serves it, JSON with the status token beside the
	// message. The token alone used to read as "exhausted" and the message as "quota".
	it("classifies the Cloud Code Assist RESOURCE_EXHAUSTED body as MODEL_CAPACITY_EXHAUSTED", () => {
		const body =
			'Cloud Code Assist API error (429): {"error":{"code":429,"message":"Resource has been exhausted (e.g. check quota).","status":"RESOURCE_EXHAUSTED"}}';
		expect(parseRateLimitReason(body)).toBe("MODEL_CAPACITY_EXHAUSTED");
	});

	// The status token is stripped before the text rules run: a body that states a quota beside
	// it keeps the long wait, so the transient reading is bounded to bodies that state nothing.
	it("keeps a RESOURCE_EXHAUSTED body that states a quota as QUOTA_EXHAUSTED", () => {
		const body =
			'{"error":{"code":429,"message":"Quota exceeded for quota metric \'Generate requests\'","status":"RESOURCE_EXHAUSTED"}}';
		expect(parseRateLimitReason(body)).toBe("QUOTA_EXHAUSTED");
		expect(
			parseRateLimitReason(
				'{"error":{"message":"You have exhausted your capacity on this model. Your quota will reset after 4h12m.","status":"RESOURCE_EXHAUSTED"}}',
			),
		).toBe("QUOTA_EXHAUSTED");
	});

	it("classifies a bare 'resource exhausted' or 'resource_exhausted' status as MODEL_CAPACITY_EXHAUSTED", () => {
		expect(parseRateLimitReason("resource exhausted")).toBe("MODEL_CAPACITY_EXHAUSTED");
		expect(parseRateLimitReason("rpc error: code = resource_exhausted")).toBe("MODEL_CAPACITY_EXHAUSTED");
	});

	it("classifies Too many requests as RATE_LIMIT_EXCEEDED", () => {
		expect(parseRateLimitReason("Cloud Code Assist API error (429): Too many requests")).toBe("RATE_LIMIT_EXCEEDED");
	});

	it("classifies per minute errors as RATE_LIMIT_EXCEEDED", () => {
		expect(parseRateLimitReason("Requests per minute limit reached")).toBe("RATE_LIMIT_EXCEEDED");
	});

	it("classifies overloaded 529 as MODEL_CAPACITY_EXHAUSTED", () => {
		expect(parseRateLimitReason("Service overloaded 529")).toBe("MODEL_CAPACITY_EXHAUSTED");
	});

	it("classifies internal server error as SERVER_ERROR", () => {
		expect(parseRateLimitReason("Internal Server Error (500)")).toBe("SERVER_ERROR");
	});

	it("returns UNKNOWN for unrecognised messages", () => {
		expect(parseRateLimitReason("Something completely unexpected happened")).toBe("UNKNOWN");
	});

	it("classifies Codex usage limit error as QUOTA_EXHAUSTED", () => {
		expect(
			parseRateLimitReason("Codex error event: The usage limit has been reached (code=usage_limit_reached)"),
		).toBe("QUOTA_EXHAUSTED");
	});

	it("classifies account rate limits as QUOTA_EXHAUSTED", () => {
		expect(
			parseRateLimitReason(
				'429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."}}',
			),
		).toBe("QUOTA_EXHAUSTED");
	});

	it("classifies OpenCode Go insufficient balance as QUOTA_EXHAUSTED", () => {
		expect(
			parseRateLimitReason("401 Insufficient balance. Manage your billing here: https://opencode.ai/workspace/demo"),
		).toBe("QUOTA_EXHAUSTED");
	});

	it("classifies Antigravity capacity-exhausted as QUOTA_EXHAUSTED, not transient MODEL_CAPACITY", () => {
		// Antigravity returns "You have exhausted your capacity on this model. Your
		// quota will reset after 3h6m38s." The literal "capacity" used to win the
		// classifier race and land in MODEL_CAPACITY_EXHAUSTED (45-75s backoff),
		// blocking the agent from rotating to another OAuth account even though the
		// "quota will reset" suffix is the long-wait, switch-account signal.
		expect(
			parseRateLimitReason(
				"Cloud Code Assist API error (429): You have exhausted your capacity on this model. Your quota will reset after 3h6m38s.",
			),
		).toBe("QUOTA_EXHAUSTED");
	});
});

describe("isUsageLimit", () => {
	it("detects account rate limits as credential-rotatable usage limits", () => {
		expect(
			isUsageLimit(
				'429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."}}',
			),
		).toBe(true);
	});

	it("detects OpenCode Go insufficient balance as a credential-rotatable usage limit", () => {
		expect(
			isUsageLimit("401 Insufficient balance. Manage your billing here: https://opencode.ai/workspace/demo"),
		).toBe(true);
	});

	it("detects Antigravity capacity-exhausted message as a usage-limit error", () => {
		// Without this branch `markUsageLimitReached` is never invoked, so the
		// session sticks to the exhausted OAuth account instead of rotating —
		// see `agent-session.ts` line 8314 and `auth-storage.ts` line 3457.
		expect(
			isUsageLimit(
				"Cloud Code Assist API error (429): You have exhausted your capacity on this model. Your quota will reset after 3h6m38s.",
			),
		).toBe(true);
	});

	// Antigravity / Cloud Code Assist returns this phrasing for an exhausted
	// project quota; `parseRateLimitReason` already maps it to QUOTA_EXHAUSTED
	// via the generic `quota` substring, but `isUsageLimitError` decides
	// whether the auth layer rotates to a sibling OAuth credential, so it
	// must match too — otherwise the session stays pinned to the exhausted
	// account (see issue #2198).
	it("detects Antigravity 'Individual quota reached' as a credential-rotatable usage limit", () => {
		expect(
			isUsageLimit(
				"Cloud Code Assist API error (429): Individual quota reached. Contact your administrator to enable overages.",
			),
		).toBe(true);
	});

	it("detects bare 'quota reached' phrasing", () => {
		expect(isUsageLimit("quota reached")).toBe(true);
		expect(isUsageLimit("quota_reached")).toBe(true);
	});

	it("detects subscription quota insufficient phrasing as usage limit", () => {
		expect(isUsageLimit("403 订阅额度不足或未配置订阅: subscription quota insufficient, need=14447")).toBe(true);
		expect(isUsageLimit("quota insufficient")).toBe(true);
		expect(isUsageLimit("额度耗尽")).toBe(true);
	});

	it("detects xAI Grok SuperGrok credit exhaustion as a credential-rotatable usage limit", () => {
		// xAI returns HTTP 403 with (type=personal-team-blocked:spending-limit), not a
		// 429 usage_limit_reached. Without this match, multi-account xai-oauth pools
		// stick to the exhausted credential instead of rotating siblings.
		const message =
			"403 You have run out of credits or need a Grok subscription. Add credits at https://grok.com/?_s=usage or upgrade at https://grok.com/supergrok.\nYou have run out of credits or need a Grok subscription. Add credits at https://grok.com/?_s=usage or upgrade at https://grok.com/supergrok. (type=personal-team-blocked:spending-limit)";
		expect(isUsageLimit(message)).toBe(true);
		expect(isUsageLimit(Object.assign(new Error(message), { status: 403 }))).toBe(true);
		expect(parseRateLimitReason(message)).toBe("QUOTA_EXHAUSTED");
	});

	it("classifies spend[- _]?limit and spending[- _]?limit as persistent usage limits", () => {
		const anthropicMonthlySpendCap =
			'429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s monthly spend limit. Please try again later."}}';
		expect(isUsageLimit(anthropicMonthlySpendCap)).toBe(true);
		expect(isProviderRetryableError(new Error(anthropicMonthlySpendCap))).toBe(false);
		expect(parseRateLimitReason(anthropicMonthlySpendCap)).toBe("QUOTA_EXHAUSTED");

		for (const variant of [
			"spend limit",
			"spend-limit",
			"spend_limit",
			"spendlimit",
			"spending limit",
			"spending-limit",
			"spending_limit",
			"spendinglimit",
		]) {
			const message = `Rate limit exceeded: ${variant} reached`;
			expect(isUsageLimit(message)).toBe(true);
			expect(isProviderRetryableError(new Error(message))).toBe(false);
			expect(parseRateLimitReason(message)).toBe("QUOTA_EXHAUSTED");
		}

		// Negative control: generic transient rate limit still retries and is not a usage limit.
		expect(isUsageLimit("Rate limit exceeded")).toBe(false);
		expect(isProviderRetryableError(new Error("Rate limit exceeded"))).toBe(true);
		expect(parseRateLimitReason("Rate limit exceeded")).toBe("RATE_LIMIT_EXCEEDED");
	});

	it("detects OpenAI quota payload codes as credential-rotatable usage limits", () => {
		for (const message of ["insufficient_quota", "usage_limit_exceeded", "usage_limit_reached"]) {
			expect(isUsageLimit(message)).toBe(true);
		}
	});

	it("detects structured provider usage codes without quota wording", () => {
		expect(isUsageLimit(new ProviderHttpError("Generic provider failure", 429, { code: "insufficient_quota" }))).toBe(
			true,
		);
		expect(isUsageLimit(new ProviderHttpError("Generic provider failure", 429, { code: "rate_limit_error" }))).toBe(
			false,
		);
		expect(isUsageLimit(new ProviderHttpError("Access terminated", 403, { code: "access_terminated_error" }))).toBe(
			true,
		);
	});

	it("classifies Kimi access_terminated_error as QUOTA_EXHAUSTED and rotates directly on 403", async () => {
		const fullError =
			'{"error":{"message":"You\'ve reached your monthly usage limit for this billing cycle. Your quota will be refreshed in the next cycle. To continue now, purchase extra usage or upgrade your plan: https://www.kimi.com/membership/subscription?tab=quota","type":"access_terminated_error"}}';
		expect(parseRateLimitReason(fullError)).toBe("QUOTA_EXHAUSTED");
		expect(isUsageLimit({ status: 403, message: fullError })).toBe(true);
		const fullHttpError = new ProviderHttpError(fullError, 403, { code: "access_terminated_error" });
		expect(isUsageLimit(fullHttpError)).toBe(true);
		expect(isAuthRetryableError(fullHttpError)).toBe(true);
		expect(isProviderRetryableError(fullHttpError)).toBe(false);
		expect(recover(classify(fullHttpError), "credential")).toEqual({ action: "rotate-credential" });

		const bareError = '{"error":{"type":"access_terminated_error"}}';
		expect(parseRateLimitReason(bareError)).toBe("QUOTA_EXHAUSTED");
		expect(isUsageLimit({ status: 403, message: bareError })).toBe(true);
		const bareHttpError = new ProviderHttpError(bareError, 403);
		expect(isUsageLimit(bareHttpError)).toBe(true);
		expect(isAuthRetryableError(bareHttpError)).toBe(true);
		expect(isProviderRetryableError(bareHttpError)).toBe(false);
		expect(recover(classify(bareHttpError), "credential")).toEqual({ action: "rotate-credential" });

		// Structured OpenAI-wire 403 where detail omits the error type token but code carries it.
		const structured403 = await captureOpenAIHttpError(
			new Response(JSON.stringify({ error: { message: "Access terminated", type: "access_terminated_error" } }), {
				status: 403,
				headers: { "content-type": "application/json" },
			}),
		);
		expect(structured403.code).toBe("access_terminated_error");
		expect(isUsageLimit(structured403)).toBe(true);
		expect(isAuthRetryableError(structured403)).toBe(true);
		expect(isProviderRetryableError(structured403)).toBe(false);
		expect(recover(classify(structured403), "credential")).toEqual({ action: "rotate-credential" });

		// End-to-end withAuth rotation skips refresh-same (lastChance: false) and rotates straight to a sibling.
		const seenContexts: ApiKeyResolveContext[] = [];
		const attemptedKeys: string[] = [];
		const result = await withAuth(
			ctx => {
				seenContexts.push(ctx);
				if (ctx.error === undefined) return "kimi-account-1";
				return ctx.lastChance ? "kimi-account-2" : "kimi-account-1-refreshed";
			},
			async key => {
				attemptedKeys.push(key);
				if (key === "kimi-account-1") throw structured403;
				return "ok";
			},
		);
		expect(result).toBe("ok");
		expect(attemptedKeys).toEqual(["kimi-account-1", "kimi-account-2"]);
		expect(seenContexts.map(ctx => ctx.lastChance)).toEqual([false, true]);

		// Negative controls: unrelated 403s and partial token substrings must not rotate as usage limits.
		const forbidden403 = new ProviderHttpError("403 Forbidden", 403);
		expect(isUsageLimit(forbidden403)).toBe(false);
		expect(isAuthRetryableError(forbidden403)).toBe(false);
		expect(parseRateLimitReason(forbidden403.message)).toBe("UNKNOWN");

		const permission403 = new ProviderHttpError("Access denied", 403, { code: "permission_error" });
		expect(isUsageLimit(permission403)).toBe(false);
		expect(isAuthRetryableError(permission403)).toBe(false);

		expect(isUsageLimit("access_terminated")).toBe(false);
		expect(parseRateLimitReason("access_terminated")).toBe("UNKNOWN");
		expect(isUsageLimit("my_access_terminated_error_handler")).toBe(false);
		expect(parseRateLimitReason("my_access_terminated_error_handler")).toBe("UNKNOWN");

		// Unstructured bare / leading token forms still classify as usage limits.
		for (const tokenForm of [
			"access_terminated_error",
			"access_terminated_error: Access terminated",
			"403 access_terminated_error: Access terminated",
		]) {
			expect(parseRateLimitReason(tokenForm)).toBe("QUOTA_EXHAUSTED");
			expect(isUsageLimit(tokenForm)).toBe(true);
		}
	});

	it("classifies Kimi HTTP 403 and Anthropic-style SSE access_terminated_error and rotates credentials", async () => {
		const anthropicHttpError = await AnthropicApiError.fromResponse(
			new Response(
				JSON.stringify({
					type: "error",
					error: { type: "access_terminated_error", message: "Access terminated" },
				}),
				{ status: 403, headers: { "content-type": "application/json" } },
			),
		);
		expect(parseRateLimitReason(anthropicHttpError.message)).toBe("QUOTA_EXHAUSTED");
		expect((classify(anthropicHttpError) & Flag.UsageLimit) !== 0).toBe(true);
		expect(isUsageLimit(anthropicHttpError)).toBe(true);
		expect(isAuthRetryableError(anthropicHttpError)).toBe(true);
		expect(isProviderRetryableError(anthropicHttpError)).toBe(false);
		expect(recover(classify(anthropicHttpError), "credential")).toEqual({ action: "rotate-credential" });

		const ssePayload =
			'event: error\ndata: {"type":"error","error":{"type":"access_terminated_error","message":"Access terminated"}}\n\n';
		let sseError: unknown;
		try {
			for await (const _event of iterateAnthropicEvents(
				new Response(ssePayload, { status: 200, headers: { "content-type": "text/event-stream" } }),
			)) {
				// consume stream until the error event throws
			}
		} catch (error) {
			sseError = error;
		}
		expect(sseError).toBeInstanceOf(Error);
		expect(parseRateLimitReason((sseError as Error).message)).toBe("QUOTA_EXHAUSTED");
		expect((classify(sseError) & Flag.UsageLimit) !== 0).toBe(true);
		expect(isUsageLimit(sseError)).toBe(true);
		expect(isAuthRetryableError(sseError)).toBe(true);
		expect(recover(classify(sseError), "credential")).toEqual({ action: "rotate-credential" });

		const attemptedKeys: string[] = [];
		const seenLastChance: boolean[] = [];
		const result = await withAuth(
			ctx => {
				seenLastChance.push(ctx.lastChance);
				if (ctx.error === undefined) return "kimi-account-1";
				return ctx.lastChance ? "kimi-account-2" : "kimi-account-1-refreshed";
			},
			async key => {
				attemptedKeys.push(key);
				if (key === "kimi-account-1") throw sseError;
				return "ok";
			},
		);
		expect(result).toBe("ok");
		expect(attemptedKeys).toEqual(["kimi-account-1", "kimi-account-2"]);
		expect(seenLastChance).toEqual([false, true]);
	});

	it("does not classify unrelated structured 403 errors mentioning access_terminated_error or rotate credentials", async () => {
		const payload = JSON.stringify({
			error: {
				code: "invalid_value",
				message: "Invalid value for model: 'access_terminated_error'",
			},
		});
		expect(parseRateLimitReason(payload)).toBe("UNKNOWN");
		expect(isUsageLimit(payload)).toBe(false);
		expect(isUsageLimit({ status: 403, message: payload })).toBe(false);
		expect(parseRateLimitReason("Invalid value for model: 'access_terminated_error'")).toBe("UNKNOWN");
		expect(isUsageLimit("Invalid value for model: 'access_terminated_error'")).toBe(false);
		expect(
			parseRateLimitReason('{"error":{"type":"invalid_value","message":"access_terminated_error: bad param"}}'),
		).toBe("UNKNOWN");
		expect(isUsageLimit('{"error":{"type":"invalid_value","message":"access_terminated_error: bad param"}}')).toBe(
			false,
		);
		expect(
			parseRateLimitReason(
				"Anthropic stream error (invalid_request_error): Invalid value for model: 'access_terminated_error'",
			),
		).toBe("UNKNOWN");

		const openAiError = await captureOpenAIHttpError(
			new Response(payload, { status: 403, headers: { "content-type": "application/json" } }),
		);
		const anthropicError = await AnthropicApiError.fromResponse(
			new Response(payload, { status: 403, headers: { "content-type": "application/json" } }),
		);
		const conflictingCodeError = new ProviderHttpError("access_terminated_error", 403, { code: "invalid_value" });

		for (const err of [openAiError, anthropicError, conflictingCodeError]) {
			expect(parseRateLimitReason(err.message, err.code)).toBe("UNKNOWN");
			expect((classify(err) & Flag.UsageLimit) !== 0).toBe(false);
			expect(isUsageLimit(err)).toBe(false);
			expect(isAuthRetryableError(err)).toBe(false);
			expect(recover(classify(err), "credential")).toEqual({ action: "reauth" });

			const attemptedKeys: string[] = [];
			const seenContexts: ApiKeyResolveContext[] = [];
			let caught: unknown;
			try {
				await withAuth(
					ctx => {
						seenContexts.push(ctx);
						return ctx.error === undefined ? "kimi-account-1" : "kimi-account-2";
					},
					async key => {
						attemptedKeys.push(key);
						throw err;
					},
				);
			} catch (thrown) {
				caught = thrown;
			}
			expect(caught).toBe(err);
			expect(attemptedKeys).toEqual(["kimi-account-1"]);
			expect(seenContexts.length).toBe(1);
		}
	});

	it("normalizes case and whitespace on structured access_terminated_error codes and rotates in withAuth", async () => {
		const variants = [
			new ProviderHttpError("Access denied", 403, { code: "ACCESS_TERMINATED_ERROR" }),
			new ProviderHttpError("Access denied", 403, { code: " access_terminated_error " }),
			await captureOpenAIHttpError(
				new Response(JSON.stringify({ error: { message: "Access denied", code: "ACCESS_TERMINATED_ERROR" } }), {
					status: 403,
					headers: { "content-type": "application/json" },
				}),
			),
			await captureOpenAIHttpError(
				new Response(JSON.stringify({ error: { message: "Access denied", type: " access_terminated_error " } }), {
					status: 403,
					headers: { "content-type": "application/json" },
				}),
			),
		];

		for (const err of variants) {
			expect((classify(err) & Flag.UsageLimit) !== 0).toBe(true);
			expect(isUsageLimit(err)).toBe(true);
			expect(isAuthRetryableError(err)).toBe(true);
			expect(isProviderRetryableError(err)).toBe(false);
			expect(recover(classify(err), "credential")).toEqual({ action: "rotate-credential" });

			const attemptedKeys: string[] = [];
			const seenLastChance: boolean[] = [];
			const result = await withAuth(
				ctx => {
					seenLastChance.push(ctx.lastChance);
					if (ctx.error === undefined) return "kimi-account-1";
					return ctx.lastChance ? "kimi-account-2" : "kimi-account-1-refreshed";
				},
				async key => {
					attemptedKeys.push(key);
					if (key === "kimi-account-1") throw err;
					return "ok";
				},
			);
			expect(result).toBe("ok");
			expect(attemptedKeys).toEqual(["kimi-account-1", "kimi-account-2"]);
			expect(seenLastChance).toEqual([false, true]);
		}
	});

	it("gives authoritative stream error headers precedence over embedded JSON in both directions", async () => {
		const nonTerminatedWithEmbeddedJson =
			'Anthropic stream error (invalid_request_error): Invalid input: {"type":"access_terminated_error"}';
		expect(parseRateLimitReason(nonTerminatedWithEmbeddedJson)).toBe("UNKNOWN");
		expect(isUsageLimit(nonTerminatedWithEmbeddedJson)).toBe(false);

		const nonTerminatedSsePayload =
			'event: error\ndata: {"type":"error","error":{"type":"invalid_request_error","message":"Invalid input: {\\"type\\":\\"access_terminated_error\\"}"}}\n\n';
		let nonTerminatedSseError: unknown;
		try {
			for await (const _event of iterateAnthropicEvents(
				new Response(nonTerminatedSsePayload, { status: 200, headers: { "content-type": "text/event-stream" } }),
			)) {
				// consume stream until the error event throws
			}
		} catch (error) {
			nonTerminatedSseError = error;
		}
		expect(nonTerminatedSseError).toBeInstanceOf(Error);
		expect(parseRateLimitReason((nonTerminatedSseError as Error).message)).toBe("UNKNOWN");
		expect((classify(nonTerminatedSseError) & Flag.UsageLimit) !== 0).toBe(false);
		expect(isUsageLimit(nonTerminatedSseError)).toBe(false);
		expect(isAuthRetryableError(nonTerminatedSseError)).toBe(false);

		const nonTerminatedAttempts: string[] = [];
		let caughtNonTerminated: unknown;
		try {
			await withAuth(
				ctx => (ctx.error === undefined ? "kimi-account-1" : "kimi-account-2"),
				async key => {
					nonTerminatedAttempts.push(key);
					throw nonTerminatedSseError;
				},
			);
		} catch (thrown) {
			caughtNonTerminated = thrown;
		}
		expect(caughtNonTerminated).toBe(nonTerminatedSseError);
		expect(nonTerminatedAttempts).toEqual(["kimi-account-1"]);

		const terminatedWithEmbeddedJson =
			'Anthropic stream error (access_terminated_error): Access denied: {"code":"invalid_value"}';
		expect(parseRateLimitReason(terminatedWithEmbeddedJson)).toBe("QUOTA_EXHAUSTED");
		expect(isUsageLimit(terminatedWithEmbeddedJson)).toBe(true);

		const terminatedSsePayload =
			'event: error\ndata: {"type":"error","error":{"type":"access_terminated_error","message":"Access denied: {\\"code\\":\\"invalid_value\\"}"}}\n\n';
		let terminatedSseError: unknown;
		try {
			for await (const _event of iterateAnthropicEvents(
				new Response(terminatedSsePayload, { status: 200, headers: { "content-type": "text/event-stream" } }),
			)) {
				// consume stream until the error event throws
			}
		} catch (error) {
			terminatedSseError = error;
		}
		expect(terminatedSseError).toBeInstanceOf(Error);
		expect(parseRateLimitReason((terminatedSseError as Error).message)).toBe("QUOTA_EXHAUSTED");
		expect((classify(terminatedSseError) & Flag.UsageLimit) !== 0).toBe(true);
		expect(isUsageLimit(terminatedSseError)).toBe(true);
		expect(isAuthRetryableError(terminatedSseError)).toBe(true);
		expect(recover(classify(terminatedSseError), "credential")).toEqual({ action: "rotate-credential" });

		const terminatedAttempts: string[] = [];
		const terminatedLastChance: boolean[] = [];
		const rotated = await withAuth(
			ctx => {
				terminatedLastChance.push(ctx.lastChance);
				if (ctx.error === undefined) return "kimi-account-1";
				return ctx.lastChance ? "kimi-account-2" : "kimi-account-1-refreshed";
			},
			async key => {
				terminatedAttempts.push(key);
				if (key === "kimi-account-1") throw terminatedSseError;
				return "ok";
			},
		);
		expect(rotated).toBe("ok");
		expect(terminatedAttempts).toEqual(["kimi-account-1", "kimi-account-2"]);
		expect(terminatedLastChance).toEqual([false, true]);

		// HTTP status headers like `(403)` are not error-type headers and still fall through to JSON bodies.
		expect(
			parseRateLimitReason('Cloud Code Assist API error (403): {"error":{"type":"access_terminated_error"}}'),
		).toBe("QUOTA_EXHAUSTED");
		expect(isUsageLimit('Cloud Code Assist API error (403): {"error":{"type":"access_terminated_error"}}')).toBe(
			true,
		);
		expect(
			parseRateLimitReason(
				'Cloud Code Assist API error (403): {"error":{"code":"invalid_value","message":"access_terminated_error"}}',
			),
		).toBe("UNKNOWN");
		expect(
			isUsageLimit(
				'Cloud Code Assist API error (403): {"error":{"code":"invalid_value","message":"access_terminated_error"}}',
			),
		).toBe(false);
	});

	it("avoids quadratic backtracking on whitespace-heavy error headers", () => {
		const parenInputs = [`error (${" ".repeat(4000)}x`, `error (${" ".repeat(4000)}x y):`];
		for (const input of parenInputs) {
			const start = performance.now();
			expect(parseRateLimitReason(input)).toBe("UNKNOWN");
			expect(isUsageLimit(input)).toBe(false);
			const elapsedMs = performance.now() - start;
			expect(elapsedMs).toBeLessThan(50);
		}

		const barePrefixInput = `error${" ".repeat(4000)}x`;
		const start = performance.now();
		expect(parseRateLimitReason(barePrefixInput)).toBe("UNKNOWN");
		expect(matchesUsageLimitText(barePrefixInput)).toBe(false);
		expect(performance.now() - start).toBeLessThan(50);
	});
});

// WHY: `isUsageLimit` is the only accessor for the quota question, and these cases are the ones six
// call sites used to answer with a second predicate over `(status, message)`. The pair that matters
// is the last two blocks: a 429 with NO body is a wall, and a 429 whose body says "too many
// requests" is a throttle. A rule that reads the status without checking for a body first collapses
// them, which is how every throttle would start burning sibling credentials.
describe("isUsageLimit, over a status and a body", () => {
	it("reads a bare or opaque 429 as a wall", () => {
		expect(isUsageLimit({ status: 429 })).toBe(true);
		expect(isUsageLimit({ status: 429, message: "" })).toBe(true);
		expect(isUsageLimit({ status: 429, message: "429" })).toBe(true);
		expect(isUsageLimit({ status: 429, message: "HTTP 429" })).toBe(true);
		expect(isUsageLimit({ status: 429, message: "Error 429" })).toBe(true);
		expect(isUsageLimit({ status: 429, message: "{}" })).toBe(true);
	});

	it("reads a status other than 429 as no wall of its own", () => {
		expect(isUsageLimit({ status: 400 })).toBe(false);
		expect(isUsageLimit({ status: 401 })).toBe(false);
		expect(isUsageLimit({ status: 500 })).toBe(false);
		expect(isUsageLimit({ status: 503 })).toBe(false);
	});

	it("keeps an informative transient 429 in the upstream-backoff lane", () => {
		// RATE_LIMIT_EXCEEDED — generic throttling.
		expect(isUsageLimit({ status: 429, message: "Cloud Code Assist API error (429): Too many requests" })).toBe(
			false,
		);
		expect(isUsageLimit({ status: 429, message: "Requests per minute limit reached" })).toBe(false);
		// MODEL_CAPACITY_EXHAUSTED — provider overload, not account quota.
		expect(isUsageLimit({ status: 429, message: "Service overloaded 529" })).toBe(false);
		// UNKNOWN but carries a transient retry hint — the body is informative, so the reason decides.
		expect(isUsageLimit({ status: 429, message: "Please retry in 5s" })).toBe(false);
	});

	it("reads explicit account rate-limit framing on a 429 as a wall", () => {
		expect(
			isUsageLimit({
				status: 429,
				message:
					'{"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."}}',
			}),
		).toBe(true);
	});

	it("reads quota wording as a wall whatever the status says", () => {
		expect(isUsageLimit({ message: "usage_limit_reached" })).toBe(true);
		expect(isUsageLimit({ status: 500, message: "insufficient_quota" })).toBe(true);
		expect(
			isUsageLimit({
				status: 403,
				message: "403 订阅额度不足或未配置订阅: subscription quota insufficient, need=14447",
			}),
		).toBe(true);
	});

	it("reads an xAI Grok credit exhaustion as a wall on 403, 429 and no status", () => {
		const message =
			"403 You have run out of credits or need a Grok subscription. Add credits at https://grok.com/?_s=usage or upgrade at https://grok.com/supergrok. (type=personal-team-blocked:spending-limit)";
		expect(isUsageLimit({ status: 403, message })).toBe(true);
		expect(isUsageLimit({ message })).toBe(true);
		expect(isUsageLimit({ status: 429, message })).toBe(true);
	});

	it("reads an auth or invalid-request body as no wall", () => {
		expect(isUsageLimit({ status: 401, message: "Invalid API key" })).toBe(false);
		expect(isUsageLimit({ status: 400, message: "invalid_request_error: model unsupported" })).toBe(false);
	});
});

describe("calculateRateLimitBackoffMs", () => {
	it("returns 45–75s range for MODEL_CAPACITY_EXHAUSTED (jitter)", () => {
		for (const context of RATE_LIMIT_BACKOFF_CONTEXTS) {
			for (let i = 0; i < 20; i++) {
				const ms = calculateRateLimitBackoffMs("MODEL_CAPACITY_EXHAUSTED", context);
				expect(ms).toBeGreaterThanOrEqual(45_000);
				expect(ms).toBeLessThanOrEqual(75_000);
			}
		}
	});

	/**
	 * One function answers what an unreadable failure costs, and the caller's context is its
	 * argument. Pinned by exact equality over every declared context, so a new context is a red
	 * suite until its cost is recorded here.
	 */
	it("prices an unreadable failure by the caller's context", () => {
		const costs = Object.fromEntries(
			RATE_LIMIT_BACKOFF_CONTEXTS.map(context => [context, calculateRateLimitBackoffMs("UNKNOWN", context)]),
		);
		expect(costs).toEqual({ "credential-park": 30 * 60_000, "selector-suppression": 5 * 60_000 });
	});

	it("prices every readable reason the same in every context", () => {
		const readable: RateLimitReason[] = ["QUOTA_EXHAUSTED", "RATE_LIMIT_EXCEEDED", "SERVER_ERROR"];
		for (const reason of readable) {
			const costs = new Set(
				RATE_LIMIT_BACKOFF_CONTEXTS.map(context => calculateRateLimitBackoffMs(reason, context)),
			);
			expect(costs.size).toBe(1);
		}
	});
});

describe("zero x-ratelimit-limit 429 handling", () => {
	const mistralBody = JSON.stringify({
		object: "error",
		message: "Rate limit exceeded",
		type: "rate_limited",
		code: "1300",
		raw_status_code: 429,
	});

	async function postWithHeaders(headers: Record<string, string>, onAttempt: () => void): Promise<unknown> {
		const fetchImpl: FetchImpl = async () => {
			onAttempt();
			return new Response(mistralBody, {
				status: 429,
				headers: { "content-type": "application/json", ...headers },
			});
		};
		return postOpenAIStream({
			url: "https://api.mistral.ai/v1/chat/completions",
			headers: {},
			body: { model: "mistral-medium-latest", messages: [] },
			signal: new AbortController().signal,
			fetch: fetchImpl,
		}).then(
			() => undefined,
			(err: unknown) => err,
		);
	}

	it("detects explicit zero x-ratelimit-limit headers and ignores non-zero or remaining headers", () => {
		expect(getZeroRateLimitHeader(new Headers({ "x-ratelimit-limit": "0" }))).toBe("x-ratelimit-limit");
		expect(getZeroRateLimitHeader({ "X-RateLimit-Limit-Req-Minute": " 0 " })).toBe("x-ratelimit-limit-req-minute");
		expect(getZeroRateLimitHeader({ "x-ratelimit-limit-requests": "0" })).toBe("x-ratelimit-limit-requests");

		// Negative controls.
		expect(getZeroRateLimitHeader(new Headers({ "x-ratelimit-limit": "60" }))).toBeUndefined();
		expect(getZeroRateLimitHeader({ "x-ratelimit-limit-req-minute": "0.5" })).toBeUndefined();
		expect(getZeroRateLimitHeader({ "x-ratelimit-limit-req-minute": "60" })).toBeUndefined();
		expect(getZeroRateLimitHeader({ "x-ratelimit-remaining": "0" })).toBeUndefined();
		expect(getZeroRateLimitHeader({ "x-ratelimit-remaining-req-minute": "0" })).toBeUndefined();
		expect(getZeroRateLimitHeader({ "x-ratelimit-limitfoo": "0" })).toBeUndefined();
		expect(getZeroRateLimitHeader(undefined)).toBeUndefined();
	});

	it("classifies zero-allowance notices as non-retryable QUOTA_EXHAUSTED usage limits", () => {
		for (const header of ["x-ratelimit-limit", "x-ratelimit-limit-req-minute"]) {
			const message = `429 Rate limit exceeded ${formatZeroAllowanceNotice(header)}`;
			expect(parseRateLimitReason(message)).toBe("QUOTA_EXHAUSTED");
			expect(isUsageLimit(message)).toBe(true);
			expect(isProviderRetryableError(new Error(message))).toBe(false);
		}
		// Negative controls: non-zero or fractional values do not match zero-allowance notice.
		expect(parseRateLimitReason("429 Rate limit exceeded (x-ratelimit-limit-req-minute: 60)")).toBe(
			"RATE_LIMIT_EXCEEDED",
		);
		expect(parseRateLimitReason("429 Rate limit exceeded (x-ratelimit-limit: 0.5)")).toBe("RATE_LIMIT_EXCEEDED");
	});

	it("refuses transport retries for 429 with zero x-ratelimit-limit while keeping transient 429 and 503 retryable", () => {
		expect(
			retryResponse(
				new Response("Rate limit exceeded", { status: 429, headers: { "x-ratelimit-limit": "0" } }),
				"Rate limit exceeded",
			),
		).toBe(false);
		expect(
			retryResponse(
				new Response("Too many requests", {
					status: 429,
					headers: { "x-ratelimit-limit-req-minute": "0" },
				}),
				"Too many requests",
			),
		).toBe(false);

		// Negative controls.
		expect(
			retryResponse(
				new Response("Rate limit exceeded", {
					status: 429,
					headers: { "x-ratelimit-limit-req-minute": "60", "x-ratelimit-remaining-req-minute": "0" },
				}),
				"Rate limit exceeded",
			),
		).toBe(true);
		expect(
			retryResponse(
				new Response("Service unavailable", { status: 503, headers: { "x-ratelimit-limit": "0" } }),
				"Service unavailable",
			),
		).toBe(true);
	});

	it("fails fast on attempt 1 in postOpenAIStream and names the zero-limit header", async () => {
		let attempts = 0;
		const error = await postWithHeaders(
			{ "x-ratelimit-limit-req-minute": "0", "x-ratelimit-remaining-req-minute": "0" },
			() => {
				attempts += 1;
			},
		);

		expect(attempts).toBe(1);
		expect(error).toBeInstanceOf(OpenAIHttpError);
		const message = (error as OpenAIHttpError).message;
		expect(message).toContain("x-ratelimit-limit-req-minute: 0");
		expect(isProviderRetryableError(error)).toBe(false);
		expect(isUsageLimit(error)).toBe(true);
		expect(parseRateLimitReason(message)).toBe("QUOTA_EXHAUSTED");
	});

	it("fails fast on attempt 1 for bare x-ratelimit-limit: 0", async () => {
		let attempts = 0;
		const error = await postWithHeaders({ "x-ratelimit-limit": "0", "x-ratelimit-remaining": "0" }, () => {
			attempts += 1;
		});

		expect(attempts).toBe(1);
		expect(error).toBeInstanceOf(OpenAIHttpError);
		expect((error as OpenAIHttpError).message).toContain("x-ratelimit-limit: 0");
		expect(isUsageLimit(error)).toBe(true);
	});

	it("still retries a spent 429 window with a non-zero x-ratelimit-limit", async () => {
		let attempts = 0;
		const error = await postWithHeaders(
			{ "x-ratelimit-limit-req-minute": "60", "x-ratelimit-remaining-req-minute": "0", "retry-after-ms": "1" },
			() => {
				attempts += 1;
			},
		);

		expect(attempts).toBeGreaterThan(1);
		expect(isUsageLimit(error)).toBe(false);
		expect(isProviderRetryableError(error)).toBe(true);
	});
});
