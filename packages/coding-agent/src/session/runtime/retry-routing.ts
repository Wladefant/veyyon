/**
 * Credential parking, primary-outage pacing, and fallback-model switch routing for a retry attempt.
 *
 * This is a retry collaborator of `RetryRuntime`. It holds the per-incident primary-outage window,
 * single-shot Codex WebSocket close grace flag, and per-selector DNS retry memo, and coordinates
 * usage-limit credential parking with {@link RetryFallback} model selection.
 */
import type { AssistantMessage, Model } from "@veyyon/ai";
import * as AIError from "@veyyon/ai/error";
import { parseRateLimitReason } from "@veyyon/ai/error/rate-limit";
import { formatRetryFallbackSelector } from "../agent-session-retry-fallback";
import { parkUsageLimitedCredential } from "./provider-usage";
import { WEBSOCKET_CLOSE } from "./retry-classification";
import type { RetryFallback, RetryFallbackSession } from "./retry-fallback";

export const PRIMARY_OUTAGE_WINDOW_MS = 60_000;
export const GENERIC_ABORT_MAX_RETRIES = 2;

const POSITIVE_INTEGER_ID = /^[1-9]\d*$/;

/**
 * Parse a failed request's durable credential id, or return `NaN` so `AuthStorage` treats
 * absent or invalid identities as an explicit nonmatching target instead of falling back to
 * current sticky session routing.
 */
function parseFailedRequestCredentialId(raw: string | undefined): number {
	if (raw === undefined || !POSITIVE_INTEGER_ID.test(raw)) return Number.NaN;
	const parsed = Number(raw);
	return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : Number.NaN;
}

/** How a failed turn entered retry handling: which switches the recovery may make. */
export interface RetryEntryOptions {
	allowModelFallback?: boolean;
	fireworksFastFallback?: boolean;
	hardErrorFallback?: boolean;
	preserveFailedTurn?: boolean;
	knownEndpointDns?: boolean;
}

/** One retry attempt: the failure it answers, and the wait and switches decided for it. */
export interface RetryAttempt {
	readonly message: AssistantMessage;
	readonly id: number;
	/** The failure's text, `Unknown error` when it carried none. */
	readonly errorMessage: string;
	/** The retry-after the provider's text asks for, if it states one. */
	readonly parsedRetryAfterMs: number | undefined;
	/** Every attempt on the current model is spent; only a model switch can retry. */
	readonly budgetExhausted: boolean;
	readonly classifierRefusal: boolean;
	/** The provider refused the model for the account's plan; only another account or model can serve it. */
	readonly modelNotInPlan: boolean;
	readonly options: RetryEntryOptions | undefined;
	delayMs: number;
	switchedCredential: boolean;
	switchedModel: boolean;
	primaryProbeFailed?: boolean;
	retryingDnsSelector?: boolean;
	/** Set when a usage limit pinned the wait to credential availability; the retry-after bump then stays off. */
	usageLimitWaitMs: number | undefined;
	quotaMessage?: string;
}

/** What {@link RetryRouting} needs beyond the session's public surface. */
export interface RetryRoutingHost {
	/** Spend a saved Codex reset on a live usage-limit failure; true when one was spent. */
	maybeAutoRedeemCodexReset(): Promise<boolean>;
}

export class RetryRouting {
	readonly #session: RetryFallbackSession;
	readonly #host: RetryRoutingHost;
	readonly #fallback: RetryFallback;
	#primaryOutageDeadline: number | undefined;
	#retriedCodexClose = false;
	readonly #retriedDnsSelectors = new Set<string>();

	constructor(session: RetryFallbackSession, host: RetryRoutingHost, fallback: RetryFallback) {
		this.#session = session;
		this.#host = host;
		this.#fallback = fallback;
	}

	/** Reset all per-incident routing state at the start of a new prompt or manual retry. */
	resetForPrompt(): void {
		this.#retriedCodexClose = false;
		this.#primaryOutageDeadline = undefined;
		this.#retriedDnsSelectors.clear();
	}

	/** Clear the primary-outage grace window (on gate resolution or explicit fallback clear). */
	clearPrimaryOutage(): void {
		this.#primaryOutageDeadline = undefined;
	}

	/** Clear transient transport-outage memos once a real assistant turn lands. */
	noteTurnLanded(): void {
		this.#primaryOutageDeadline = undefined;
		this.#retriedCodexClose = false;
	}

	/**
	 * Park the credential a usage-limit failure exhausted and decide the wait: none when a sibling
	 * credential or a banked Codex reset takes over, else {@link parkUsageLimitedCredential}'s.
	 */
	async parkUsageLimit(attempt: RetryAttempt, model: Model): Promise<void> {
		if (this.#session.modelRegistry.authStorage.hasRunOAuthPin(model.provider)) return;
		const park = await parkUsageLimitedCredential(
			this.#session.modelRegistry.authStorage,
			model,
			this.#session.sessionId,
			{
				errorMessage: attempt.errorMessage,
				retryAfterMs: attempt.parsedRetryAfterMs,
				modelNotInPlan: attempt.modelNotInPlan,
				// The resolver may have moved sticky routing after this request failed.
				// Keep an explicit nonmatching target when identity is absent or invalid.
				credentialId: parseFailedRequestCredentialId(attempt.message.usage?.credentialId),
			},
		);
		attempt.quotaMessage = park.quotaMessage;
		// A live usage-limit 429 on the active Codex account, with a banked reset and the opt-in
		// setting on, spends the reset and retries immediately instead of waiting out the window.
		// It runs after the free sibling switch and before model fallback.
		if (park.switched || (await this.#host.maybeAutoRedeemCodexReset())) {
			attempt.switchedCredential = true;
			attempt.delayMs = 0;
			return;
		}
		attempt.usageLimitWaitMs = park.waitMs;
		if (park.waitMs > attempt.delayMs) attempt.delayMs = park.waitMs;
	}

	/**
	 * Try the configured fallback chain, then the Fireworks Fast degrade, and settle the wait: none
	 * after a switch, else at least the provider's retry-after hint unless a usage limit already
	 * pinned it.
	 */
	async switchModel(attempt: RetryAttempt, maxDelayMs: number): Promise<void> {
		const activeModel = this.#session.model;
		if (!activeModel) return;
		const currentSelector = formatRetryFallbackSelector(activeModel, this.#session.thinkingLevel);
		const allowModelFallback =
			attempt.options?.allowModelFallback !== false &&
			!this.#session.modelRegistry.authStorage.hasRunOAuthPin(activeModel.provider);
		const chainEnabled = this.#fallback.chainEnabled;
		const isUsageLimit = AIError.is(attempt.id, AIError.Flag.UsageLimit);
		const status = attempt.message.errorStatus ?? AIError.status({ message: attempt.errorMessage });
		const closeCode = WEBSOCKET_CLOSE.exec(attempt.errorMessage)?.[1];
		const retryableClose = closeCode === "1000" || closeCode === "1006" || closeCode === "1012";
		const authFailed = status === 401 || status === 403 || AIError.is(attempt.id, AIError.Flag.AuthFailed);
		const primaryOutage =
			allowModelFallback &&
			chainEnabled &&
			this.#fallback.activeRole === undefined &&
			!attempt.classifierRefusal &&
			!attempt.options?.hardErrorFallback &&
			!attempt.options?.fireworksFastFallback &&
			(closeCode === undefined || retryableClose) &&
			!isUsageLimit &&
			!authFailed &&
			!AIError.is(attempt.id, AIError.Flag.MalformedFunctionCall) &&
			status !== 429 &&
			parseRateLimitReason(attempt.errorMessage) !== "RATE_LIMIT_EXCEEDED" &&
			(attempt.options?.knownEndpointDns || AIError.is(attempt.id, AIError.Flag.Transient));
		attempt.primaryProbeFailed = primaryOutage && this.#fallback.probingPrimary;
		const delayWithHint = Math.max(attempt.delayMs, attempt.parsedRetryAfterMs ?? 0);
		if (primaryOutage && !attempt.primaryProbeFailed) {
			const now = performance.now();
			this.#primaryOutageDeadline ??= now + PRIMARY_OUTAGE_WINDOW_MS;
			const delayMs = Math.max(1, delayWithHint);
			if (
				!attempt.budgetExhausted &&
				now + delayMs < this.#primaryOutageDeadline &&
				(maxDelayMs <= 0 || delayMs <= maxDelayMs)
			) {
				attempt.delayMs = delayMs;
				attempt.retryingDnsSelector = attempt.options?.knownEndpointDns;
				return;
			}
		} else {
			this.#primaryOutageDeadline = undefined;
			if (
				attempt.options?.knownEndpointDns &&
				!attempt.primaryProbeFailed &&
				!attempt.budgetExhausted &&
				!this.#retriedDnsSelectors.has(currentSelector)
			) {
				const delayMs = Math.max(1, delayWithHint);
				if (maxDelayMs <= 0 || delayMs <= maxDelayMs) {
					attempt.delayMs = delayMs;
					this.#retriedDnsSelectors.add(currentSelector);
					attempt.retryingDnsSelector = true;
					return;
				}
			}
		}
		// A refusal chain stops at the retry budget: the exhausted-attempt
		// last resort is for provider failures, not classifier decisions.
		if (
			allowModelFallback &&
			chainEnabled &&
			!attempt.budgetExhausted &&
			(maxDelayMs <= 0 || attempt.delayMs <= maxDelayMs) &&
			!attempt.options?.hardErrorFallback &&
			!primaryOutage &&
			!attempt.classifierRefusal &&
			!this.#retriedCodexClose &&
			activeModel.api === "openai-codex-responses" &&
			retryableClose
		) {
			// Do not cool down the model until it has had one chance to recover.
			this.#retriedCodexClose = true;
			return;
		}
		if (allowModelFallback && !attempt.classifierRefusal && (chainEnabled || isUsageLimit)) {
			this.#fallback.noteCooldown(currentSelector, attempt.parsedRetryAfterMs, attempt.errorMessage, {
				scope: isUsageLimit ? "global" : "session",
			});
		}
		if (allowModelFallback && chainEnabled && !(attempt.budgetExhausted && attempt.classifierRefusal)) {
			attempt.switchedModel = await this.#fallback.tryChain(currentSelector, {
				pinFallback: attempt.classifierRefusal,
				usageLimited: isUsageLimit,
			});
		}
		// Auto fallback from a Fireworks Fast variant to its base model. Independent
		// of the role-fallback setting: it's intrinsic to the Fast contract (speed
		// best-effort, degrade to Standard on failure) and triggers on hard router
		// errors the generic retry classifier would otherwise reject.
		if (!attempt.switchedModel && allowModelFallback && attempt.options?.fireworksFastFallback) {
			attempt.switchedModel = await this.#fallback.tryFireworksFast(currentSelector);
		}
		const retryAfterMs = attempt.parsedRetryAfterMs;
		if (attempt.switchedModel) {
			attempt.delayMs = 0;
		} else if (attempt.usageLimitWaitMs === undefined && retryAfterMs && retryAfterMs > attempt.delayMs) {
			attempt.delayMs = retryAfterMs;
		}
	}
}
