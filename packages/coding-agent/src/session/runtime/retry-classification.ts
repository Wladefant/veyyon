/**
 * Error classification and retry-eligibility predicates for {@link RetryRuntime}.
 *
 * This is a retry collaborator. It classifies failed assistant turns against the active session
 * model (deduplicating debug logs per message) and decides whether a turn qualifies as a
 * reasonless provider abort, a retractable socket-reset draft, a known-endpoint DNS failure, or
 * a general retryable error.
 */
import type { Agent } from "@veyyon/agent-core";
import { isProviderRefusalMessage } from "@veyyon/agent-core/replay-policy";
import type { AssistantMessage, Model } from "@veyyon/ai";
import * as AIError from "@veyyon/ai/error";
import { ANTHROPIC_API_ENDPOINT, ANTIGRAVITY_ENDPOINTS, CLOUD_CODE_ENDPOINT } from "@veyyon/catalog/provider-endpoints";
import { logger } from "@veyyon/utils";
import { isUnexpectedSocketCloseMessage } from "@veyyon/utils/fetch-retry";
import { hasReplayUnsafeOutput, isGenericAbortSentinel } from "../failed-turn";

/** Match the exact close that the WebSocket transport emits. */
export const WEBSOCKET_CLOSE = /^websocket closed \((\d+)\)$/;

const DNS_LOOKUP_FAILURE = /\bENOTFOUND[\s"']+([a-z0-9.-]+)/i;
const CLOUD_CODE_DNS_HOSTS = [CLOUD_CODE_ENDPOINT, ...ANTIGRAVITY_ENDPOINTS].map(
	endpoint => new URL(endpoint).hostname,
);

export function isKnownEndpointDnsFailure(message: AssistantMessage, model: Model): boolean {
	const text = message.errorMessage ?? "";
	const host = DNS_LOOKUP_FAILURE.exec(text)?.[1]?.toLowerCase();
	if (!host) return false;
	const status = message.errorStatus ?? AIError.status({ message: text });
	const baseUrl = model.baseUrl || (model.api === "anthropic-messages" ? ANTHROPIC_API_ENDPOINT : "");
	if (status === undefined && host === URL.parse(baseUrl)?.hostname) return true;
	// The Cloud Code Assist sidecar can wrap the upstream lookup failure in a 502.
	return (
		(model.provider === "google-antigravity" || model.provider === "google-gemini-cli") &&
		(status === undefined || status === 502) &&
		CLOUD_CODE_DNS_HOSTS.includes(host)
	);
}

/** What {@link RetryClassifier} reads from the session's public surface. */
export interface RetryClassificationSession {
	readonly agent: Agent;
	readonly model: Model | undefined;
}

/** What {@link RetryClassifier} needs beyond the session's public surface. */
export interface RetryClassificationHost {
	abortIsDeliberate(message: AssistantMessage): boolean;
}

export class RetryClassifier {
	readonly #session: RetryClassificationSession;
	readonly #host: RetryClassificationHost;
	/** The classification each failed message last logged: one failure is classified at each recovery check, and logged once. */
	readonly #loggedClassification = new WeakMap<AssistantMessage, string>();

	constructor(session: RetryClassificationSession, host: RetryClassificationHost) {
		this.#session = session;
		this.#host = host;
	}

	/**
	 * Classify retry decisions against the active session model. Test stream
	 * shims and provider adapters can emit generic assistant metadata, but retry
	 * policy belongs to the model that was actually requested for this turn.
	 */
	classify(message: AssistantMessage): number {
		const activeModel = this.#session.model;
		const trace: string[] = [];
		const sameApi = !activeModel || message.api === activeModel.api;
		let id = sameApi
			? AIError.classifyMessage(message, trace)
			: AIError.classifyMessage(
					{
						api: activeModel.api,
						errorId: message.errorId,
						errorMessage: message.errorMessage,
						errorStatus: message.errorStatus,
					},
					trace,
				);
		const bareServerError = !message.errorMessage && id >= 500 && id < 600;
		// A numeric id means no classifier flag took precedence over the gateway status.
		const unclassifiedBadGateway = id === 502 && message.errorStatus === 502;
		if (bareServerError || unclassifiedBadGateway) {
			trace.push(bareServerError ? "bare-server-error" : "structured-bad-gateway");
			id = AIError.create(AIError.Flag.Transient);
		}
		// The rules that decided it, not only what it decided: a retry nobody expected, or a failure
		// that surfaced when a retry was due, is diagnosed from this line instead of by re-running the
		// classifier's conditions by hand against the provider's sentence.
		const kind = AIError.stringify(id);
		const rules = [...new Set(trace)];
		const logged = `${kind}|${rules.join(",")}`;
		if (this.#loggedClassification.get(message) !== logged) {
			this.#loggedClassification.set(message, logged);
			logger.debug("retry classification", { errorId: id, kind, rules });
		}
		message.errorId = id;
		return id;
	}

	/**
	 * Retry an empty, reason-less provider abort: a turn with no content that
	 * carries the generic sentinel (bare `abort()`), whether the provider
	 * finalized it as `stopReason: "aborted"` or leaked it as `stopReason:
	 * "error"` (a stalled/dropped stream reported as an error rather than an
	 * abort — issue #5375). Only fires for a turn that did not end during a
	 * session abort and while the session is not tearing down. A user/lifecycle
	 * abort (including the subagent soft request budget's stop), a dispose-driven
	 * abort, or a
	 * session-induced streaming-edit guard abort (auto-generated-file guard or
	 * failed-patch preview) is deliberate and MUST settle the turn instead:
	 * routing it through retry would orphan the retry gate on a continuation the
	 * guard skips (hanging the in-flight `prompt()`) or silently undo the guard's
	 * intended abort. Deliberate user interrupts (`UserInterrupt`) and silent
	 * aborts carry their own marker, not the generic sentinel, so they never
	 * match here.
	 */
	isRetryableReasonlessAbort(message: AssistantMessage): boolean {
		if (
			(message.stopReason !== "aborted" && message.stopReason !== "error") ||
			message.content.length !== 0 ||
			this.#host.abortIsDeliberate(message)
		) {
			return false;
		}

		const id = this.classify(message);
		if (message.stopReason === "aborted" && AIError.is(id, AIError.Flag.Abort)) return true;
		if (!isGenericAbortSentinel(message)) return false;

		message.errorId = AIError.create(AIError.Flag.Abort);
		return true;
	}

	/**
	 * A socket reset leaves a draft, not an answer. Restart only plain assistant
	 * output, whose interrupted draft we can retract. Never take this path on a
	 * tool turn or when a remote agent may have done work inside the request.
	 */
	canRestartSocketResetDraft(message: AssistantMessage): boolean {
		const api = this.#session.model?.api ?? message.api;
		if (api.endsWith("-agent") || message.api.endsWith("-agent")) return false;
		const error = message.errorMessage ?? "";
		return (
			message.stopReason === "error" &&
			(isUnexpectedSocketCloseMessage(error) || /\bECONNRESET\b/.test(error)) &&
			!message.incompleteToolCalls?.length &&
			message.content.every(block => block.type === "text" || block.type === "thinking") &&
			message.content.some(block => block.type === "text" && block.text.trim().length > 0) &&
			!this.#host.abortIsDeliberate(message)
		);
	}

	/**
	 * Check if an error is retryable (transient errors or usage limits).
	 * Context overflow is NOT retryable (handled by compaction instead).
	 * Usage-limit errors are retryable because the retry handler performs credential switching.
	 */
	isRetryableError(message: AssistantMessage): boolean {
		if (message.stopReason !== "error") return false;

		const id = this.classify(message);
		// Context overflow is handled by compaction, not retry
		const contextWindow = this.#session.model?.contextWindow ?? 0;
		if (AIError.isContextOverflow(message, contextWindow)) return false;

		if (isProviderRefusalMessage(message)) return true;
		const replayUnsafe =
			!this.canRestartSocketResetDraft(message) &&
			hasReplayUnsafeOutput(message, this.#session.agent.state.messages);
		return AIError.retriable(id, { replayUnsafe });
	}

	/** Whether `message` is a replay-safe DNS failure against a known provider endpoint. */
	isKnownEndpointDnsRecoveryCandidate(message: AssistantMessage): boolean {
		const model = this.#session.model;
		if (
			!model ||
			message.stopReason !== "error" ||
			!isKnownEndpointDnsFailure(message, model) ||
			this.#host.abortIsDeliberate(message) ||
			isProviderRefusalMessage(message) ||
			AIError.isContextOverflow(message, model.contextWindow ?? 0) ||
			hasReplayUnsafeOutput(message, this.#session.agent.state.messages)
		) {
			return false;
		}
		const id = this.classify(message);
		return (id === 0 || AIError.retriable(id)) && !AIError.is(id, AIError.Flag.UsageLimit);
	}
}
