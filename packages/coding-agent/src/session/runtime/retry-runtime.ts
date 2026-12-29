/**
 * The retry ladder of a session: the backoff retry of a failed turn, credential rotation, and the
 * continuation of a tool batch that cannot be replayed. Error classification is
 * {@link RetryClassifier}'s, credential parking and model-switch routing are
 * {@link RetryRouting}'s, the model switches themselves are {@link RetryFallback}'s, and the
 * journal ledger of recovered retry errors is {@link RetryRecoveryLedger}'s.
 *
 * This is a session collaborator. It holds the retry gate `prompt()` waits on and the attempt
 * counters, and reaches the session through {@link RetrySession} and {@link RetryHost}.
 */
import { scheduler } from "node:timers/promises";
import { isProviderRefusalMessage } from "@veyyon/agent-core/replay-policy";
import type { AssistantMessage, Model } from "@veyyon/ai";
import * as AIError from "@veyyon/ai/error";
import type { OperatorNotices } from "@veyyon/kernel/session/operator-notices";
import {
	calculateRetryBackoffDelayMs,
	describeRetryPolicySource,
	type ResolvedRetryPolicy,
	resolveRetryPolicy,
	unreplayableContinueDelayMs,
} from "@veyyon/kernel/session/retry-policy";
import { errorMessage, extractRetryHint, formatDuration, logger } from "@veyyon/utils";
import { turnControlPrompts } from "../../prompts/turn-control/rows";
import { isEmptyAssistantStop } from "../agent-session-message-shapes";
import { formatRetryFallbackSelector } from "../agent-session-retry-fallback";
import type { AgentSessionEvent, ScheduledAgentContinueOptions } from "../agent-session-types";
import { hasReplayUnsafeToolOutput, isGenericAbortSentinel, toolBatchCanContinue } from "../failed-turn";
import { THINKING_LOOP_REDIRECT_TYPE } from "../nudges";
import { RetryClassifier } from "./retry-classification";
import { RetryFallback, type RetryFallbackSession } from "./retry-fallback";
import { RetryRecoveryLedger } from "./retry-recovery-ledger";
import { GENERIC_ABORT_MAX_RETRIES, type RetryAttempt, type RetryEntryOptions, RetryRouting } from "./retry-routing";

const OPENROUTER_THINKING_STREAM_CLOSE_RE = /server_error:\s*stream closed with reason:\s*error/i;

/**
 * OpenRouter can repeatedly close Gemini streams at the reasoning-to-payload
 * transition. One retry covers a transient edge failure; the normal ten-retry
 * budget would otherwise re-run the same expensive reasoning cycle unchanged.
 */
function isOpenRouterThinkingStreamClose(message: AssistantMessage): boolean {
	return (
		message.provider === "openrouter" &&
		OPENROUTER_THINKING_STREAM_CLOSE_RE.test(message.errorMessage ?? "") &&
		message.content.some(block => block.type === "thinking" && block.thinking.trim().length > 0)
	);
}

/** What {@link RetryRuntime} reads from the session's public surface. */
export interface RetrySession extends RetryFallbackSession {
	readonly operatorNotices: OperatorNotices;
}

/** What {@link RetryRuntime} needs from the session beyond its public surface. */
export interface RetryHost {
	emitSessionEvent(event: AgentSessionEvent): Promise<void>;
	/** The prompt cycle now running; an abort advances it. */
	promptGeneration(): number;
	scheduleAgentContinue(options?: ScheduledAgentContinueOptions): void;
	/**
	 * Whether `message` was stopped on purpose: a user or lifecycle abort, a dispose, or the
	 * streaming-edit guard. Such a turn settles and is never retried or continued. Answered for the
	 * message rather than for the session, because the settle runs after `abort()` has returned.
	 */
	abortIsDeliberate(message: AssistantMessage): boolean;
	/** Check and retract the live draft synchronously; false if its rows cannot be removed. */
	tryRetractRetryDraft(persistenceKey: string): boolean;
	/** Switch the active model and reset the provider sessions the switch invalidates. */
	setModelWithProviderSessionReset(model: Model): void;
	resetCurrentResponsesProviderSession(reason: string): void;
	/** Spend a saved Codex reset on a live usage-limit failure; true when one was spent. */
	maybeAutoRedeemCodexReset(): Promise<boolean>;
	removeAssistantMessageFromActiveContext(message: AssistantMessage, reason: string): void;
	/** Persist an empty error turn the retry ladder is about to drop, once. */
	persistLifecycleErrorMessage(message: AssistantMessage): Promise<void>;
	resetSessionStopContinuationState(): void;
}

export class RetryRuntime {
	readonly #session: RetrySession;
	readonly #host: RetryHost;
	#abortController: AbortController | undefined = undefined;
	#attempt = 0;
	#genericAbortStreak = 0;
	/** Continuations spent on transport deaths inside an unreplayable tool batch;
	 *  charged against the same budget as a retry, and restored both by a turn that
	 *  lands and by a new prompt, which is a new incident. */
	#batchContinues = 0;
	#gate: Promise<void> | undefined = undefined;
	#release: (() => void) | undefined = undefined;
	readonly #classifier: RetryClassifier;
	readonly #fallback: RetryFallback;
	readonly #routing: RetryRouting;
	readonly #recoveryLedger: RetryRecoveryLedger;
	stopOnModelNotFound = false;

	constructor(session: RetrySession, host: RetryHost) {
		this.#session = session;
		this.#host = host;
		this.#classifier = new RetryClassifier(session, host);
		this.#fallback = new RetryFallback(session, {
			emitSessionEvent: event => host.emitSessionEvent(event),
			setModelWithProviderSessionReset: model => host.setModelWithProviderSessionReset(model),
			classify: message => this.#classifier.classify(message),
		});
		this.#routing = new RetryRouting(session, host, this.#fallback);
		this.#recoveryLedger = new RetryRecoveryLedger(session, host);
	}

	/** Current retry attempt (0 if not retrying). */
	get attempt(): number {
		return this.#attempt;
	}

	/** Whether a retry or a continuation's announced wait holds the gate. */
	get isRetrying(): boolean {
		return this.#gate !== undefined;
	}

	/** The gate `prompt()` waits on while a retry is pending, if one is. */
	get gate(): Promise<void> | undefined {
		return this.#gate;
	}

	/** A new prompt is a new incident: restore the unreplayable-batch continuation allowance. */
	resetForPrompt(): void {
		// Every other turn-recovery allowance is restored with the prompt, and this one was reset
		// only by a turn that came back, so a session that spent it on a turn which never landed
		// could not continue again for the rest of its life: the next prompt died on the same
		// transport with no continuation and nothing said why. Continuations re-request through
		// the scheduled continue, which does not pass through here, so the cap still terminates a
		// provider that dies every attempt.
		this.#batchContinues = 0;
		this.#genericAbortStreak = 0;
		this.#routing.resetForPrompt();
	}

	/**
	 * A transport fault killed a tool batch that cannot be replayed, so continue
	 * the turn instead of ending the session's work.
	 *
	 * Retry and continuation answer different questions. Retry re-sends the turn,
	 * which {@link hasReplayUnsafeToolOutput} forbids once any call in the batch
	 * may have run: a Cursor exec-channel call dispatched inside the provider
	 * stream, or a call that already has a real result. Continuation sends the
	 * turn that is now in context, which is complete and valid: the failed
	 * assistant message kept its calls, every call the loop never dispatched was
	 * paired with a never-ran placeholder, and the batch ledger names exactly
	 * which ones need reissuing. Nothing is duplicated, because nothing is resent.
	 *
	 * Without this the operator's session stopped dead in the middle of a batch
	 * (a reported turn: 75 calls, 0 ran, 21 interrupted, 54 never ran) on a
	 * failure the classifier itself calls transient, and the only way forward was
	 * to notice and type something. The same happened when the stream died after
	 * the whole batch ran: Cursor's exec channel runs every call inside the
	 * stream, so a reset after the last result left a fully answered batch that
	 * was neither replayable nor continued. The bar is narrow: the failure would
	 * have been retried but for replay safety, the batch is continuable (see
	 * {@link toolBatchCanContinue}), and the attempts run on their own allowance, sized by the same
	 * `retry.maxRetries`, so a provider dying on every attempt cannot loop. Its
	 * own counter rather than the retry ladder's: the two answer different
	 * questions and one turn can legitimately reach both, so a turn that already
	 * retried must not arrive here with its recovery spent. The wait is the retry
	 * ladder's, though, down to the event it emits and the gate escape cancels.
	 */
	async #continueAfterUnreplayableBatch(message: AssistantMessage): Promise<boolean> {
		if (message.stopReason !== "error") return false;
		if (this.#host.abortIsDeliberate(message)) return false;
		const retrySettings = this.#session.settings.getGroup("retry");
		if (!retrySettings.enabled) return false;
		const id = this.#classifier.classify(message);
		// Blocked only by replay safety: transient on its own, refused with it.
		if (!AIError.retriable(id, { replayUnsafe: false })) return false;
		if (AIError.retriable(id, { replayUnsafe: true })) return false;
		const context = this.#session.agent.state.messages;
		if (!hasReplayUnsafeToolOutput(message, context)) return false;
		if (!toolBatchCanContinue(message, context)) return false;
		const policy = this.#resolvePolicy(retrySettings);
		if (this.#batchContinues >= policy.maxRetries) return false;
		this.#batchContinues += 1;
		this.#session.operatorNotices.warn(
			"unreplayable-batch",
			"The provider stream failed partway through a tool batch that cannot be replayed. Continuing the turn from the results already in context.",
		);
		// A continuation borrows the retry ladder's budget, so it borrows the same
		// backoff: the transport just died, and re-requesting the largest context
		// the session holds with no pause is what backoff exists to prevent. Keyed
		// on this counter rather than the attempt counter, so a session that also
		// retried does not inherit that ladder's position on its first continuation.
		// The formula and the ceiling rule live with the policy they read.
		const delayMs = unreplayableContinueDelayMs(policy, this.#batchContinues);
		// The wait joins the retry ladder's machinery instead of hiding inside the
		// scheduler's own delay, because a wait nobody can see or stop is worse than
		// no wait at all. #classifier.isRetryableError is false here by construction, which is
		// what sent us down this path, so #handleRetryableError never ran and the
		// retry gate does not exist yet: without creating it `isRetrying` stays
		// false, escape never reaches abortRetry(), and the countdown, an agent
		// HUD's retryState and every hook, extension, collab and SDK consumer see
		// nothing while the session sits silent for seconds.
		this.#ensureGate();
		await this.#host.emitSessionEvent({
			type: "auto_retry_start",
			attempt: this.#batchContinues,
			mode: "continue",
			maxAttempts: policy.maxRetries,
			policySource: describeRetryPolicySource(policy),
			delayMs,
			errorMessage: message.errorMessage || "Unknown error",
			errorId: message.errorId,
		});
		const waited = await this.#wait(delayMs);
		if (waited === "superseded") return false;
		if (waited === "cancelled") {
			await this.#host.emitSessionEvent({
				type: "auto_retry_end",
				success: false,
				attempt: this.#batchContinues,
				mode: "continue",
				finalError: "Continuation cancelled",
			});
			this.resolve();
			return false;
		}
		// The gate stays live across the wait so the turn reads as retrying, and the
		// continued turn's own agent_end resolves it. A continuation the scheduler
		// skips must resolve it here or an in-flight prompt() waits forever.
		this.#host.scheduleAgentContinue({
			generation: this.#host.promptGeneration(),
			onSkip: () => this.resolve(),
		});
		return true;
	}

	/** Forget the active fallback: an explicit model change supersedes it. */
	clearActiveFallback(): void {
		this.#routing.clearPrimaryOutage();
		this.#fallback.clear();
	}

	/** Restore the primary model a fallback replaced, once its cooldown has expired between retry sequences. */
	async maybeRestoreFallbackPrimary(signal: AbortSignal): Promise<void> {
		// An expired cooldown can start a new turn on the primary, but must not
		// restart the same failing turn on a fresh retry budget.
		if (this.#attempt > 0 || this.#batchContinues > 0) return;
		await this.#fallback.maybeRestorePrimary(signal);
	}

	/**
	 * Merge the global `retry.*` settings with any per-provider policy for the
	 * active model. With no model resolved there is nothing to key on, so the
	 * global settings stand unchanged.
	 */
	#resolvePolicy(retrySettings: { maxRetries: number; baseDelayMs: number; maxDelayMs: number }): ResolvedRetryPolicy {
		const global = {
			maxRetries: retrySettings.maxRetries,
			baseDelayMs: retrySettings.baseDelayMs,
			maxDelayMs: retrySettings.maxDelayMs,
		};
		const model = this.#session.model;
		if (!model) return { ...global, source: "global" };
		return resolveRetryPolicy(global, this.#session.settings.get("retry.perProvider"), model);
	}

	/**
	 * Retry, fall back, or settle a failed or aborted turn. True when the turn is handled and the
	 * stop-time passes must not run.
	 */
	async recoverFailedTurn(msg: AssistantMessage): Promise<boolean> {
		if (
			this.#classifier.isRetryableReasonlessAbort(msg) &&
			(await this.#handleRetryableError(msg, { allowModelFallback: false }))
		) {
			return true;
		}
		// A deliberate abort should settle the current turn, not trigger queued continuations.
		if (msg.stopReason === "aborted") {
			this.resolve();
			this.#host.resetSessionStopContinuationState();
			return true;
		}
		const pinned = this.#session.modelRegistry.authStorage.hasRunOAuthPin(msg.provider);
		const status = msg.errorStatus;
		if (
			msg.stopReason === "error" &&
			((this.stopOnModelNotFound && status === 404) ||
				(pinned && (status === 401 || status === 403 || status === 404 || status === 429)))
		) {
			if (this.#gate) await this.#endWithFailure(msg, this.#attempt, msg.errorMessage);
			else this.resolve(msg.stopReason);
			return true;
		}
		// Fireworks Fast variants degrade to their base model on a failed turn — including hard
		// router errors the generic retry classifier rejects — so this runs before the standard
		// retryability check.
		if (
			this.#fallback.fireworksFastEligible(msg) &&
			(await this.#handleRetryableError(msg, { fireworksFastFallback: true }))
		) {
			return true;
		}
		const knownEndpointDns = this.#classifier.isKnownEndpointDnsRecoveryCandidate(msg);
		if (knownEndpointDns) {
			if (await this.#handleRetryableError(msg, { knownEndpointDns })) return true;
		} else if (this.#classifier.isRetryableError(msg)) {
			if (await this.#handleRetryableError(msg)) return true;
		} else if (
			// A non-retryable hard error on a model covered by a configured fallback chain: retrying
			// the SAME model is pointless, but a DIFFERENT model is a fresh chance. #handleRetryableError
			// bails out (no backoff-retry of the failing model) when no switch happens.
			this.#fallback.hardErrorEligible(msg) &&
			(await this.#handleRetryableError(msg, { hardErrorFallback: true }))
		) {
			return true;
		}
		// Retry was refused because the batch cannot be resent, not because the failure was final.
		// The turn now in context IS sendable, so continue it rather than leaving the session parked
		// mid-batch.
		if (await this.#continueAfterUnreplayableBatch(msg)) return true;
		// The provider's own words are the only record of why the request failed; the session file holds
		// them, and without this line the log held only the classification.
		if (msg.stopReason === "error") {
			if (!isProviderRefusalMessage(msg)) await this.#host.persistLifecycleErrorMessage(msg);
			logger.warn("Provider error ended the turn", {
				provider: msg.provider,
				model: msg.model,
				status: msg.errorStatus,
				kind: msg.errorId === undefined ? undefined : AIError.stringify(msg.errorId),
				error: msg.errorMessage,
			});
		}
		return false;
	}

	/**
	 * Handle retryable errors with exponential backoff, credential rotation, and
	 * model-fallback chains. Also entered for NON-retryable errors when a switch
	 * is the recovery (`fireworksFastFallback`, `hardErrorFallback`): then a
	 * successful model switch retries immediately, and a failed switch surfaces
	 * the error without a same-model backoff retry.
	 * A step that throws (the auth store, a credential lookup, the session file) ends the retry
	 * sequence as failed and returns false, which hands the turn back to the settle path that
	 * closes the retry gate `prompt()` waits on. A throw escaping here skipped that path.
	 * @returns true if retry was initiated, false if max retries exceeded or disabled
	 */
	async #handleRetryableError(message: AssistantMessage, options?: RetryEntryOptions): Promise<boolean> {
		try {
			return await this.#attemptRetry(message, options);
		} catch (error) {
			const failure = errorMessage(error);
			logger.error("Retry recovery failed", { error: failure, originalError: message.errorMessage });
			const attempt = this.#attempt;
			this.#attempt = 0;
			this.#genericAbortStreak = 0;
			this.#recoveryLedger.clear();
			await this.#host.emitSessionEvent({
				type: "auto_retry_end",
				success: false,
				attempt,
				finalError: `Retry recovery failed: ${failure}. Original error: ${message.errorMessage || "Unknown error"}`,
			});
			return false;
		}
	}

	async #attemptRetry(message: AssistantMessage, options?: RetryEntryOptions): Promise<boolean> {
		const retrySettings = this.#session.settings.getGroup("retry");
		// A backend that runs its own agent loop remotely fails slowly and
		// expensively, so the global attempt count and backoff are resolved
		// against the active model before anything below reads them.
		const policy = this.#resolvePolicy(retrySettings);
		// The Fireworks Fast→base degrade is an intrinsic model-selection safety net,
		// not a retry loop, so it runs even when the user disabled retries: it switches
		// the model once and lets the base turn proceed.
		if (!retrySettings.enabled && !options?.fireworksFastFallback) return false;

		const generation = this.#host.promptGeneration();
		if (this.#attempt === 0) this.#genericAbortStreak = 0;
		this.#attempt++;
		this.#genericAbortStreak = isGenericAbortSentinel(message) ? this.#genericAbortStreak + 1 : 0;

		// Create the retry gate on the first attempt so waitForRetry() can await it.
		this.#ensureGate();

		const originalError = message.errorMessage || "Unknown error";
		const id = this.#classifier.classify(message);
		const maxRetries = isOpenRouterThinkingStreamClose(message) ? Math.min(policy.maxRetries, 1) : policy.maxRetries;
		const staleReplay = AIError.is(id, AIError.Flag.StaleResponsesItem);
		const discardDraft = this.#classifier.canRestartSocketResetDraft(message);
		const attempt: RetryAttempt = {
			message,
			id,
			errorMessage: originalError,
			parsedRetryAfterMs: extractRetryHint(undefined, originalError),
			// All attempts on the current model are spent. Don't fail yet: the
			// fallback chain gets one last consult. Credential rotation can
			// consume the entire budget without the fallback branch ever running
			// (every rotation sets switchedCredential and skips it), so without
			// this last resort a provider-wide usage cap never fails over to the
			// configured chain.
			budgetExhausted: this.#attempt > maxRetries || this.#genericAbortStreak > GENERIC_ABORT_MAX_RETRIES,
			classifierRefusal: isProviderRefusalMessage(message),
			modelNotInPlan: AIError.is(id, AIError.Flag.ModelNotInPlan),
			options: discardDraft ? { ...options, allowModelFallback: false } : options,
			delayMs: staleReplay ? 0 : calculateRetryBackoffDelayMs(policy.baseDelayMs, this.#attempt),
			switchedCredential: false,
			switchedModel: false,
			usageLimitWaitMs: undefined,
		};

		if (staleReplay) {
			this.#host.resetCurrentResponsesProviderSession("stale replay error");
		} else {
			const model = this.#session.model;
			if (!attempt.budgetExhausted && model && AIError.is(id, AIError.Flag.UsageLimit)) {
				await this.#routing.parkUsageLimit(attempt, model);
			}
			if (!attempt.switchedCredential) await this.#routing.switchModel(attempt, policy.maxDelayMs);
		}
		const attemptNumber = this.#attempt;
		const unrecoverable = await this.#closeUnrecoverable(attempt, policy.maxDelayMs);
		if (options?.knownEndpointDns) {
			logger.debug("Known endpoint DNS recovery", {
				sessionId: this.#session.sessionId,
				generation,
				attempt: attemptNumber,
				kind: AIError.stringify(id),
				policySource: describeRetryPolicySource(policy),
				maxAttempts: maxRetries,
				delayMs: attempt.delayMs,
				selection: unrecoverable ? "surface" : attempt.switchedModel ? "fallback" : "same-selector",
			});
		}
		if (unrecoverable) return false;

		const recorded = await this.#recoveryLedger.recordPending(
			message,
			id,
			this.#attempt,
			attempt,
			discardDraft ? generation : undefined,
		);
		if (!recorded) {
			const retriesSpent = this.#attempt - 1;
			if (retriesSpent > 0) {
				await this.#endWithFailure(message, retriesSpent, message.errorMessage);
			} else {
				this.#attempt = 0;
				this.#genericAbortStreak = 0;
				this.resolve(message.stopReason);
			}
			return false;
		}

		await this.#host.emitSessionEvent({
			type: "auto_retry_start",
			attempt: this.#attempt,
			maxAttempts: maxRetries,
			policySource: describeRetryPolicySource(policy),
			delayMs: attempt.delayMs,
			errorMessage: attempt.quotaMessage
				? `${attempt.errorMessage} (${attempt.quotaMessage})`
				: attempt.errorMessage,
			errorId: message.errorId,
		});

		// Remove the failed assistant message from active context before retrying.
		this.#host.removeAssistantMessageFromActiveContext(message, "auto-retry");

		// A thinking/response loop retried into identical context loops again. Inject a
		// hidden redirect so the retried turn sees a directive to break the repeated
		// pattern instead of re-sampling the same stalled reasoning.
		this.#maybeInjectThinkingLoopRedirect(id);

		// Wait with exponential backoff (abortable).
		const waited = await this.#wait(attempt.delayMs);
		if (waited === "superseded") return false;
		if (waited === "cancelled") {
			// Aborted during sleep - emit end event so UI can clean up
			const cancelledAttempt = this.#attempt;
			this.#attempt = 0;
			this.#genericAbortStreak = 0;
			await this.#host.emitSessionEvent({
				type: "auto_retry_end",
				success: false,
				attempt: cancelledAttempt,
				finalError: "Retry cancelled",
			});
			this.#recoveryLedger.clear();
			this.resolve();
			return false;
		}

		// The identity-keyed removal above can miss when a context rebuild
		// recreated the failed turn's message object between settle and retry
		// (fresh identity, same failed tail — issue #5382). Agent.continue()
		// rejects any assistant tail, so a missed removal fails the scheduled
		// retry locally before a provider request is ever made. Re-check the
		// tail after the backoff (covering rebuilds during the sleep too) and
		// strip a still-failed assistant tail by position. Never in
		// preserveFailedTurn mode — the kept turn ends in synthetic tool
		// results that continue() accepts — and never once a newer prompt owns
		// the session.
		if (!options?.preserveFailedTurn && this.#host.promptGeneration() === generation) {
			this.#stripFailedAssistantTail();
		}

		// Retry via continue() outside the agent_end event callback chain. A
		// continuation that still fails locally must close the retry saga —
		// otherwise auto_retry_end never fires, retryPromise stays pending, and
		// the in-flight prompt() (and the TUI retry indicator) hang forever.
		const gate = this.#gate;
		const failScheduledRetry = (error: unknown) => {
			if (!gate || this.#gate !== gate) return;
			void this.#failRetryAfterLocalContinueError(message, error).catch(failure => {
				logger.warn("Could not report retry continuation failure", { error: errorMessage(failure) });
			});
		};
		logger.debug("Retry continuation scheduled", {
			sessionId: this.#session.sessionId,
			generation,
			attempt: this.#attempt,
			model: this.#session.model?.id,
		});
		this.#host.scheduleAgentContinue({
			delayMs: 1,
			generation,
			onError: failScheduledRetry,
			onSkip: reason => failScheduledRetry(new Error(`Retry continuation skipped: ${reason}`)),
		});

		return true;
	}

	/**
	 * End the retry sequence when this attempt cannot retry: the budget is spent with no model to
	 * switch to, a refusal found no other model, a switch-only recovery could not switch, or the
	 * provider asks for a wait past `retry.maxDelayMs`. True when the sequence ended. A fallback
	 * model reached on the spent budget starts a fresh one.
	 */
	async #closeUnrecoverable(attempt: RetryAttempt, maxDelayMs: number): Promise<boolean> {
		const { message, switchedModel } = attempt;
		if (attempt.primaryProbeFailed && !switchedModel) {
			return this.#endWithFailure(message, this.#attempt - 1, message.errorMessage);
		}
		if (attempt.budgetExhausted) {
			// Max retries exceeded and no fallback model to switch to.
			if (!switchedModel) return this.#endWithFailure(message, this.#attempt - 1, message.errorMessage);
			// The fallback model gets a fresh retry budget — leaving the spent
			// counter in place would exhaust it again on its first error.
			this.#attempt = 1;
			this.#genericAbortStreak = 0;
		}
		if (
			attempt.options?.knownEndpointDns &&
			!switchedModel &&
			!attempt.retryingDnsSelector &&
			!AIError.retriable(attempt.id)
		) {
			return this.#endWithFailure(message, this.#attempt, attempt.errorMessage);
		}
		if (attempt.classifierRefusal && !switchedModel) {
			this.#attempt = 0;
			this.#genericAbortStreak = 0;
			this.resolve(message.stopReason);
			return true;
		}
		// No account of this provider can serve the model on its plan and no fallback model took over.
		// Waiting changes nothing the provider said, so the refusal is surfaced instead of retried.
		if (attempt.modelNotInPlan && !attempt.switchedCredential && !switchedModel) {
			return this.#endWithFailure(message, this.#attempt, attempt.errorMessage);
		}
		// A fallback switch was the whole reason we entered (Fast→base degrade or
		// a hard-error chain consult) but it could not happen (e.g. no candidate
		// has a credential). Don't fall through to backing-off and retrying the
		// failing model for an error the generic classifier wouldn't retry —
		// surface it instead.
		const switchOnly = attempt.options?.fireworksFastFallback || attempt.options?.hardErrorFallback;
		if (switchOnly && !switchedModel && !this.#classifier.isRetryableError(message)) {
			this.#attempt = 0;
			this.#genericAbortStreak = 0;
			this.resolve(message.stopReason);
			return true;
		}
		// Fail-fast cap: if the provider asks us to wait longer than
		// retry.maxDelayMs and we have no fallback credential or model to
		// switch to, surface the error instead of sleeping. Defends against
		// 3-hour Anthropic rate-limit windows that would otherwise leave a
		// agent (or interactive session) silently hung. The original
		// assistant error message is preserved in agent state so the caller
		// can act on it.
		const { delayMs } = attempt;
		if (maxDelayMs > 0 && delayMs > maxDelayMs && !attempt.switchedCredential && !switchedModel) {
			const quotaPrefix = attempt.quotaMessage ? `${attempt.quotaMessage} ` : "";
			return this.#endWithFailure(
				message,
				this.#attempt,
				`Provider requested a ${formatDuration(delayMs)} wait, longer than retry.maxDelayMs (${formatDuration(maxDelayMs)}). ${quotaPrefix}Original error: ${attempt.errorMessage}`,
			);
		}
		return false;
	}

	/** Keep `message` as the turn's error, report the sequence ended at `attempt` with `finalError`, and end it. */
	async #endWithFailure(message: AssistantMessage, attempt: number, finalError: string | undefined): Promise<true> {
		await this.#host.persistLifecycleErrorMessage(message);
		this.#attempt = 0;
		this.#genericAbortStreak = 0;
		await this.#host.emitSessionEvent({ type: "auto_retry_end", success: false, attempt, finalError });
		this.#recoveryLedger.clear();
		this.resolve(message.stopReason); // Resolve so waitForRetry() completes
		return true;
	}

	/**
	 * Sleep out a recovery wait on its own abort controller. `superseded` when a newer wait replaced
	 * this one, `cancelled` when {@link abort} reached it; the caller reports either.
	 *
	 * The wait is announced with `auto_retry_start` before this runs, and the gate it holds is what
	 * routes escape to {@link abort} during that announcement. A cancel landing there finds no
	 * controller to abort and only releases the gate, so a released gate cancels the wait here.
	 */
	async #wait(delayMs: number): Promise<"elapsed" | "cancelled" | "superseded"> {
		const controller = new AbortController();
		this.#abortController?.abort();
		this.#abortController = controller;
		if (!this.#gate) controller.abort();
		try {
			await scheduler.wait(delayMs, { signal: controller.signal });
		} catch {
			if (this.#abortController !== controller) return "superseded";
			this.#abortController = undefined;
			return "cancelled";
		}
		if (this.#abortController === controller) this.#abortController = undefined;
		return "elapsed";
	}

	/**
	 * Inject a hidden redirect notice when a thinking/response loop is being retried, so
	 * the retried turn carries an instruction to break the repeated pattern instead of
	 * re-sampling the same stalled context. Injected on every {@link AIError.Flag.ThinkingLoop}
	 * retry (the failed assistant is dropped each attempt, so the notice does not accumulate
	 * unboundedly). No-op unless `id` carries the ThinkingLoop flag and the loop guard is
	 * enabled. The notice is generic on purpose — the detector's detail can quote raw model
	 * text, which must not be interpolated into a higher-priority developer message.
	 */
	#maybeInjectThinkingLoopRedirect(id: number): void {
		if (!AIError.is(id, AIError.Flag.ThinkingLoop)) return;
		if (this.#session.settings.get("model.loopGuard.enabled") !== true) return;
		const text = turnControlPrompts["turn-control/thinking-loop-redirect"].text;
		this.#session.agent.appendMessage({
			role: "custom",
			customType: THINKING_LOOP_REDIRECT_TYPE,
			content: text,
			display: false,
			attribution: "agent",
			timestamp: Date.now(),
		});
		this.#session.sessionManager.appendCustomMessageEntry(
			THINKING_LOOP_REDIRECT_TYPE,
			text,
			false,
			undefined,
			"agent",
		);
	}

	/**
	 * Positional backstop for {@link removeAssistantMessageFromActiveContext}:
	 * when the identity check missed, the failed assistant turn is still the
	 * active tail and the scheduled continue() would reject it. An
	 * error/aborted-stopped assistant tail is never legal continuation input
	 * and no recovery path wants it replayed on the wire, so drop it by
	 * position; any healthy tail is left untouched.
	 */
	#stripFailedAssistantTail(): void {
		const messages = this.#session.agent.state.messages;
		const tail = messages[messages.length - 1];
		if (tail?.role !== "assistant") return;
		if (tail.stopReason !== "error" && tail.stopReason !== "aborted") return;
		logger.debug("agent active context failed assistant tail stripped positionally", {
			stopReason: tail.stopReason,
			timestamp: tail.timestamp,
		});
		this.#session.agent.replaceMessages(messages.slice(0, -1));
	}

	/**
	 * Close the retry saga when the scheduled continue() failed locally (no
	 * provider request was made). Mirrors the other retry dead-ends: emit the
	 * closing `auto_retry_end` so subscribers stop showing retry progress, and
	 * resolve the retry promise so the in-flight prompt() unwinds (issue #5382).
	 */
	async #failRetryAfterLocalContinueError(message: AssistantMessage, error: unknown): Promise<void> {
		if (this.#attempt === 0) return;
		const attempt = this.#attempt;
		const gate = this.#gate;
		this.#attempt = 0;
		this.#genericAbortStreak = 0;
		const localError = errorMessage(error);
		this.#recoveryLedger.clear();
		try {
			await this.#host.persistLifecycleErrorMessage(message);
			await this.#host.emitSessionEvent({
				type: "auto_retry_end",
				success: false,
				attempt,
				finalError: `Retry continuation failed locally: ${localError}. Original error: ${message.errorMessage ?? "Unknown error"}`,
			});
		} finally {
			if (this.#gate === gate) this.resolve(message.stopReason);
		}
	}

	/** Cancel an in-progress retry wait and release the gate. */
	abort(): void {
		this.#abortController?.abort();
		// The attempt counter is reset where the cancelled wait is caught.
		this.resolve();
	}

	/**
	 * Drop the failed or aborted assistant turn at the end of context and re-attempt it with a fresh
	 * retry budget. False when the last message is not a failed or aborted assistant turn.
	 */
	retryLastFailedTurn(): boolean {
		const agent = this.#session.agent;
		const messages = agent.state.messages;
		const lastMsg = messages[messages.length - 1];
		if (lastMsg?.role !== "assistant") return false;

		const assistantMsg = lastMsg as AssistantMessage;
		if (assistantMsg.stopReason !== "error" && assistantMsg.stopReason !== "aborted") return false;

		// Remove the failed/aborted assistant message (same as auto-retry does before re-attempting)
		agent.replaceMessages(messages.slice(0, -1));

		// Reset retry budget for a fresh attempt
		this.#attempt = 0;
		this.#genericAbortStreak = 0;
		this.#routing.resetForPrompt();

		// Re-attempt the turn
		this.#host.scheduleAgentContinue({ delayMs: 1 });

		return true;
	}

	/**
	 * Create the retry gate promise if one does not already exist.
	 *
	 * The gate is what `isRetrying` reports, so it is also what decides whether
	 * escape cancels the wait instead of the turn. Every recovery that makes the
	 * session sit and wait before re-requesting must hold it, not just the retry
	 * ladder, and only one of them may own the resolver: a second promise would
	 * orphan the first and hang the `prompt()` awaiting it.
	 */
	#ensureGate(): void {
		if (this.#gate) return;
		const { promise, resolve } = Promise.withResolvers<void>();
		this.#gate = promise;
		this.#release = resolve;
	}

	/** Resolve the retry gate; a terminal provider error also ends a recovery probe. */
	resolve(stopReason?: AssistantMessage["stopReason"]): void {
		this.#routing.clearPrimaryOutage();
		if (stopReason === "error") this.#fallback.closePrimaryProbe();
		if (this.#release) {
			this.#release();
			this.#release = undefined;
			this.#gate = undefined;
		}
	}

	/**
	 * Close the retry sequence a landed assistant turn recovered: report the fallback that carried
	 * it, mark the errors it superseded, and emit the successful `auto_retry_end`.
	 */
	async closeRecovered(message: AssistantMessage): Promise<void> {
		// Captured before the reset below: a landed turn is what closes the wait this ladder
		// announced, and by then the counter is back to zero.
		const batchContinues = this.#batchContinues;
		const landed = message.stopReason !== "error" && !isEmptyAssistantStop(message);
		if (landed) {
			if (message.stopReason !== "aborted") {
				this.#fallback.closePrimaryProbe();
				this.#genericAbortStreak = 0;
			}
			// A turn that reached the provider and came back with something is the evidence the
			// transport recovered; the next transport death gets the full budget. An EMPTY turn is
			// not that evidence: clearing the counter on one would leave the end event below nothing
			// to fire on once the empty-stop ladder produced a real turn.
			this.#batchContinues = 0;
			this.#routing.noteTurnLanded();
		}
		// An unreplayable-batch continuation announces its wait through the same event as the retry
		// ladder but counts on its own allowance, so it needs its own arm here or its start has no
		// end: the countdown, an agent HUD's retryState and the turn's retry trace would stay open.
		if (!landed || message.stopReason === "aborted" || !(this.#attempt > 0 || batchContinues > 0)) return;
		const model = this.#session.model;
		const fallbackRole = this.#fallback.activeRole;
		if (fallbackRole !== undefined && model) {
			await this.#host.emitSessionEvent({
				type: "retry_fallback_succeeded",
				model: formatRetryFallbackSelector(model, this.#session.thinkingLevel),
				role: fallbackRole,
			});
		}
		const recoveredErrors = await this.#recoveryLedger.markRecovered(message);
		await this.#host.emitSessionEvent({
			type: "auto_retry_end",
			success: true,
			attempt: this.#attempt > 0 ? this.#attempt : batchContinues,
			mode: this.#attempt > 0 ? "retry" : "continue",
			recoveredErrors,
		});
		this.#recoveryLedger.clear();
		this.#attempt = 0;
	}

	/**
	 * Close an unreplayable-batch continuation's announced wait when the prompt
	 * settles without a turn ever landing.
	 *
	 * The wait is announced with `auto_retry_start`, and every consumer of that
	 * event stays open until an end arrives: the countdown, `progress.retryState`
	 * on a parent HUD, the turn's retry trace, hooks, extensions, collab and the
	 * SDK. A landed turn closes it in {@link closeRecovered}.
	 * An EMPTY turn does not, and must not: an empty completion is not evidence
	 * the transport recovered, so the allowance stays spent and the empty-stop
	 * ladder gets its own chance to produce a real turn that closes the wait.
	 * What is left is the prompt that ACCEPTS an empty completion as terminal
	 * (`acceptTerminalEmptyStop`, which the autolearn nudge sets): the turn
	 * settles there with no further request, so without this the countdown ran on
	 * a session that was already idle, with nothing left to cancel it.
	 */
	async endAnnouncedContinuationWait(finalError: string): Promise<void> {
		const attempt = this.#batchContinues;
		if (attempt === 0) return;
		this.#batchContinues = 0;
		await this.#host.emitSessionEvent({
			type: "auto_retry_end",
			success: false,
			attempt,
			mode: "continue",
			finalError,
		});
		this.resolve();
	}

	/**
	 * End the retry cycle when the empty-stop ladder hits its cap: report the failure, reset every
	 * counter, and release the gate.
	 */
	async failAtEmptyStopCap(emptyStopAttempts: number, finalError: string): Promise<void> {
		await this.#host.emitSessionEvent({
			type: "auto_retry_end",
			success: false,
			attempt: this.#attempt > 0 ? this.#attempt : emptyStopAttempts,
			finalError,
		});
		this.#recoveryLedger.clear();
		this.#attempt = 0;
		this.#genericAbortStreak = 0;
		// The cap ends the cycle for a continuation's announced wait too: the end
		// above closed it, and leaving the counter set would let the next landed
		// turn emit a second end reporting a recovery that never happened.
		this.#batchContinues = 0;
		this.resolve();
	}
}
