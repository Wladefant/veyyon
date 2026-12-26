/**
 * The model switches the retry ladder makes: the `retry.fallbackChains` switch, the Fireworks Fast
 * degrade to its base model, and the restore of the primary once its cooldown expires.
 *
 * This is a session collaborator of {@link RetryRuntime}. It holds the active fallback, which records
 * the selector and thinking level a chain switch replaced, and reaches the session through
 * {@link RetryFallbackSession} and {@link RetryFallbackHost}.
 */
import type { Agent, ThinkingLevel } from "@veyyon/agent-core";
import { isProviderRefusalMessage } from "@veyyon/agent-core/replay-policy";
import type { AssistantMessage, Model } from "@veyyon/ai";
import * as AIError from "@veyyon/ai/error";
import { calculateRateLimitBackoffMs, parseRateLimitReason } from "@veyyon/ai/error/rate-limit";
import { isFireworksFastModelId, toFireworksBaseModelId } from "@veyyon/catalog/fireworks-model-id";
import { AgentStorage } from "@veyyon/kernel/session/agent-storage";
import { EPHEMERAL_MODEL_CHANGE_ROLE } from "@veyyon/kernel/session/session-entries";
import type { SessionManager } from "@veyyon/kernel/session/session-manager";
import { normalizeModelPatternList } from "../../config/model-pattern-list";
import type { ModelRegistry } from "../../config/model-registry";
import { formatModelStringWithRouting, resolveModelOverride } from "../../config/model-resolver";
import type { Settings } from "../../config/settings";
import { AUTO_THINKING, type ConfiguredThinkingLevel, resolveThinkingLevelForModel } from "../../thinking";
import {
	type ActiveRetryFallbackState,
	findRetryFallbackCandidates,
	formatRetryFallbackSelector,
	parseRetryFallbackSelector,
	type RetryFallbackChainSource,
	type RetryFallbackRevertPolicy,
	type RetryFallbackSelector,
	resolveRetryFallbackKey,
	sanitizeRetryFallbackChains,
} from "../agent-session-retry-fallback";
import type { AgentSessionEvent } from "../agent-session-types";
import { hasReplayUnsafeOutput } from "../failed-turn";

const PRIMARY_PROBE_DELAY_MS = 300_000;

interface FallbackSwitchOptions {
	pinFallback?: boolean;
	usageLimited?: boolean;
}

/** What {@link RetryFallback} reads from the session's public surface. */
export interface RetryFallbackSession {
	readonly agent: Agent;
	readonly sessionManager: SessionManager;
	readonly settings: Settings;
	readonly modelRegistry: ModelRegistry;
	readonly model: Model | undefined;
	readonly thinkingLevel: ThinkingLevel | undefined;
	readonly sessionId: string;
	/** The explicit spawn list's chain, independent of the global fallback switch. */
	readonly modelPatternFallbackKey?: string;
	configuredThinkingLevel(): ConfiguredThinkingLevel | undefined;
	setThinkingLevel(
		level: ConfiguredThinkingLevel | undefined,
		persist?: boolean,
		source?: "session" | "resolved",
	): void;
}

/** What {@link RetryFallback} needs beyond the session's public surface. */
export interface RetryFallbackHost {
	emitSessionEvent(event: AgentSessionEvent): Promise<void>;
	/** Switch the active model and reset the provider sessions the switch invalidates. */
	setModelWithProviderSessionReset(model: Model): void;
	/** The retry ladder's classification of a failed turn against the active model. */
	classify(message: AssistantMessage): number;
}

export class RetryFallback {
	readonly #session: RetryFallbackSession;
	readonly #host: RetryFallbackHost;
	#activeFallback: ActiveRetryFallbackState | undefined = undefined;
	#primaryProbeModel: Model | undefined;
	#sessionCooldowns = new Map<string, number>();

	constructor(session: RetryFallbackSession, host: RetryFallbackHost) {
		this.#session = session;
		this.#host = host;
	}

	/** The chain key of the active fallback, or undefined when the primary model is active. */
	get activeRole(): string | undefined {
		return this.#activeFallback?.role;
	}

	get probingPrimary(): boolean {
		return this.#primaryProbeModel !== undefined && this.#session.model === this.#primaryProbeModel;
	}

	closePrimaryProbe(): void {
		this.#primaryProbeModel = undefined;
	}

	get chainEnabled(): boolean {
		const role = this.#session.modelPatternFallbackKey;
		return (
			(role !== undefined && Array.isArray(this.#session.settings.get("retry.fallbackChains")?.[role])) ||
			this.#session.settings.get("retry.modelFallback")
		);
	}

	/** Forget the active fallback: an explicit model change supersedes it. */
	clear(): void {
		this.#activeFallback = undefined;
		this.closePrimaryProbe();
	}

	/** What chain resolution reads, as of this call: the sanitized chains, the default model and the active model. */
	#source(): RetryFallbackChainSource {
		const settings = this.#session.settings;
		const explicitRole = this.#session.modelPatternFallbackKey;
		const chains = sanitizeRetryFallbackChains(settings.get("retry.fallbackChains"));
		return {
			chains: explicitRole !== undefined ? { [explicitRole]: chains[explicitRole] ?? [] } : chains,
			defaultModel: () => normalizeModelPatternList(settings.get("defaultModel"))[0],
			models: this.#session.modelRegistry,
			activeModel: this.#session.model,
		};
	}

	#revertPolicy(): RetryFallbackRevertPolicy {
		return this.#session.settings.get("retry.fallbackRevertPolicy") === "never" ? "never" : "cooldown-expiry";
	}

	#isSuppressed(selector: RetryFallbackSelector): boolean {
		const key = this.#session.modelRegistry.normalizeSuppressedSelector(selector.raw);
		const sessionUntil = this.#sessionCooldowns.get(key);
		if (sessionUntil !== undefined) {
			if (sessionUntil > Date.now()) return true;
			this.#sessionCooldowns.delete(key);
		}
		return this.#session.modelRegistry.isSelectorSuppressed(selector.raw);
	}

	noteCooldown(
		currentSelector: string,
		retryAfterMs: number | undefined,
		errorMessage: string,
		options?: { scope?: "global" | "session" },
	): void {
		const cooldownMs =
			retryAfterMs && retryAfterMs > 0
				? retryAfterMs
				: calculateRateLimitBackoffMs(
						parseRateLimitReason(errorMessage),
						options?.scope === "session" ? "selector-suppression" : "credential-park",
					);
		const until = Date.now() + cooldownMs;
		if (options?.scope === "session") {
			const key = this.#session.modelRegistry.normalizeSuppressedSelector(currentSelector);
			this.#sessionCooldowns.set(key, until);
			return;
		}
		this.#session.modelRegistry.suppressSelector(currentSelector, until);
	}

	/** Switch to a fallback model for the rest of the retry sequence, recording what to restore. */
	async #applyCandidate(
		role: string,
		selector: RetryFallbackSelector,
		candidate: Model,
		currentSelector: string,
		options?: FallbackSwitchOptions,
	): Promise<void> {
		// Capture the configured selector (auto-aware) so a fallback chain preserves
		// `auto` instead of collapsing it to the level it resolved to this turn.
		const currentThinkingLevel = this.#session.configuredThinkingLevel();
		const nextThinkingLevel = selector.thinkingLevel ?? currentThinkingLevel;
		this.#switchModel(candidate);
		this.#session.setThinkingLevel(nextThinkingLevel, false, "resolved");
		if (!this.#activeFallback) {
			if (!options?.usageLimited && !options?.pinFallback) {
				const key = this.#session.modelRegistry.normalizeSuppressedSelector(currentSelector);
				const probeAt = Date.now() + PRIMARY_PROBE_DELAY_MS;
				this.#sessionCooldowns.set(key, Math.max(probeAt, this.#sessionCooldowns.get(key) ?? 0));
			}
			this.#activeFallback = {
				role,
				originalSelector: currentSelector,
				originalThinkingLevel: currentThinkingLevel,
				lastAppliedFallbackThinkingLevel: nextThinkingLevel,
				pinned: options?.pinFallback === true,
			};
		} else {
			this.#activeFallback.lastAppliedFallbackThinkingLevel = nextThinkingLevel;
			this.#activeFallback.pinned = this.#activeFallback.pinned || options?.pinFallback === true;
		}
		await this.#host.emitSessionEvent({
			type: "retry_fallback_applied",
			from: currentSelector,
			to: selector.raw,
			role,
		});
	}

	/**
	 * Switch the active model for a retry: a provider-session reset, an ephemeral model-change entry,
	 * and a usage record. Every retry model switch (a chain fallback, the Fireworks Fast degrade, the
	 * restore of the primary) goes through here.
	 */
	#switchModel(model: Model): string {
		const selector = formatModelStringWithRouting(model);
		this.#host.setModelWithProviderSessionReset(model);
		this.closePrimaryProbe();
		this.#session.sessionManager.appendModelChange(selector, EPHEMERAL_MODEL_CHANGE_ROLE);
		AgentStorage.forAgentDir(this.#session.settings.getAgentDir())?.recordModelUsage(selector);
		return selector;
	}

	/** The registry model a fallback selector names, when it resolves and has a credential. */
	async #usableModel(selector: RetryFallbackSelector, excludedModelKey?: string): Promise<Model | undefined> {
		const registry = this.#session.modelRegistry;
		const resolved = resolveModelOverride([selector.raw], registry, this.#session.settings);
		const model = resolved.model ?? registry.find(selector.provider, selector.id);
		if (!model) return undefined;
		if (
			excludedModelKey !== undefined &&
			registry.normalizeSuppressedSelector(formatModelStringWithRouting(model)).toLowerCase() === excludedModelKey
		) {
			return undefined;
		}
		return (await registry.getApiKey(model, this.#session.sessionId)) ? model : undefined;
	}

	#isNoOpRetryFallback(candidate: Model, selector: RetryFallbackSelector): boolean {
		const active = this.#session.model;
		if (!active || formatModelStringWithRouting(candidate) !== formatModelStringWithRouting(active)) return false;

		const current = this.#session.configuredThinkingLevel();
		const requested = selector.thinkingLevel ?? current;
		const effective =
			requested === AUTO_THINKING ? AUTO_THINKING : resolveThinkingLevelForModel(candidate, requested);
		return effective === current;
	}

	async tryChain(currentSelector: string, options?: FallbackSwitchOptions): Promise<boolean> {
		const source = this.#source();
		const activeFallback = this.#activeFallback;
		const role = activeFallback?.role ?? resolveRetryFallbackKey(source, currentSelector);
		if (!role) return false;
		const registry = this.#session.modelRegistry;
		// Check the resolved model, not the spelling in the chain. Only a turn boundary can restore it.
		const primaryKey =
			activeFallback && registry.normalizeSuppressedSelector(activeFallback.originalSelector).toLowerCase();

		for (const selector of findRetryFallbackCandidates(source, role, currentSelector)) {
			if (this.#isSuppressed(selector)) continue;
			const candidate = await this.#usableModel(selector, primaryKey);
			if (!candidate || this.#isNoOpRetryFallback(candidate, selector)) continue;
			await this.#applyCandidate(role, selector, candidate, currentSelector, options);
			return true;
		}

		return false;
	}

	/** The active model when it is a Fireworks Fast (`-fast`) variant, else undefined. */
	#activeFireworksFastModel(): Model | undefined {
		const model = this.#session.model;
		return model?.provider === "fireworks" && isFireworksFastModelId(model.id) ? model : undefined;
	}

	/**
	 * True when the current turn failed on a Fireworks Fast (`-fast`) model in a
	 * way that should degrade to the reliable base (Standard) model. Fast is a
	 * speed-optimized router with no SLA, so any *pre-content* failure — a
	 * transient overload/5xx or a hard "router/model not found / unsupported" —
	 * is worth retrying on the base id. Skips failures the base model shares:
	 * context overflow (compaction's job), usage limits and auth errors (same
	 * account/key), and turns that already emitted a tool call (replaying would
	 * duplicate work), and turns that already streamed visible text. Requires the
	 * base model to exist in the registry.
	 */
	fireworksFastEligible(message: AssistantMessage): boolean {
		const model = this.#activeFireworksFastModel();
		if (!model) return false;
		if (message.stopReason !== "error") return false;
		if (message.content.some(block => block.type === "toolCall")) return false;
		if (hasReplayUnsafeOutput(message, this.#session.agent.state.messages)) return false;
		// A content refusal/sensitivity stop is the model's decision, not a route
		// failure — switching to the base model would just re-trigger it.
		if (isProviderRefusalMessage(message)) return false;
		const id = this.#host.classify(message);
		if (AIError.isContextOverflow(message, model.contextWindow ?? 0)) return false;
		if (AIError.is(id, AIError.Flag.UsageLimit)) return false;
		if (AIError.is(id, AIError.Flag.AuthFailed)) return false;
		return this.#session.modelRegistry.find("fireworks", toFireworksBaseModelId(model.id)) !== undefined;
	}

	/**
	 * True when a turn failed with a hard (non-retryable) provider error but a
	 * configured `retry.fallbackChains` entry covers the active model: the same
	 * model is not worth retrying, yet a DIFFERENT model is a fresh chance, so
	 * the chain is consulted before the error becomes final. Skips failures a
	 * model switch cannot fix or must not replay: cancellations (abort-flavored
	 * errors are not model faults), context overflow (compaction's job),
	 * classifier refusals (chain consult is handled on the retryable path with
	 * `pinFallback`), turns that already emitted a tool call (replaying
	 * could duplicate work), and turns that already streamed visible text.
	 */
	hardErrorEligible(message: AssistantMessage): boolean {
		if (message.stopReason !== "error") return false;
		const model = this.#session.model;
		if (!model) return false;
		const retrySettings = this.#session.settings.getGroup("retry");
		if (!retrySettings.enabled || !retrySettings.modelFallback || !this.chainEnabled) return false;
		if (isProviderRefusalMessage(message)) return false;
		const id = this.#host.classify(message);
		if (AIError.is(id, AIError.Flag.Abort) || AIError.is(id, AIError.Flag.UserInterrupt)) return false;
		if (AIError.isContextOverflow(message, model.contextWindow ?? 0)) return false;
		if (hasReplayUnsafeOutput(message, this.#session.agent.state.messages)) return false;
		const currentSelector = formatRetryFallbackSelector(model, this.#session.thinkingLevel);
		const source = this.#source();
		const role = this.#activeFallback?.role ?? resolveRetryFallbackKey(source, currentSelector);
		if (!role) return false;
		return findRetryFallbackCandidates(source, role, currentSelector).length > 0;
	}

	/**
	 * Switch the active model from a Fireworks Fast (`-fast`) variant to its base
	 * (Standard) id and stick there for the rest of the session — the auto
	 * fallback that makes Fast a safe default. Returns false when the current
	 * model is not a fast variant, the base id is missing, or it has no key.
	 */
	async tryFireworksFast(currentSelector: string): Promise<boolean> {
		const model = this.#activeFireworksFastModel();
		if (!model) return false;
		const registry = this.#session.modelRegistry;
		const baseModel = registry.find("fireworks", toFireworksBaseModelId(model.id));
		if (!baseModel) return false;
		const apiKey = await registry.getApiKey(baseModel, this.#session.sessionId);
		if (!apiKey) return false;
		const baseSelector = this.#switchModel(baseModel);
		await this.#host.emitSessionEvent({
			type: "retry_fallback_applied",
			from: currentSelector,
			to: baseSelector,
			role: "fireworks-fast",
		});
		return true;
	}

	/** Restore the primary at a turn boundary, once its cooldown has expired. */
	async maybeRestorePrimary(signal: AbortSignal): Promise<void> {
		const fallback = this.#activeFallback;
		if (!fallback || signal.aborted || fallback.pinned || this.#session.agent.state.isStreaming) return;
		if (this.#revertPolicy() !== "cooldown-expiry") return;

		const {
			originalSelector: originalSelectorRaw,
			originalThinkingLevel,
			lastAppliedFallbackThinkingLevel,
		} = fallback;
		const originalSelector = parseRetryFallbackSelector(originalSelectorRaw, this.#session.modelRegistry);
		if (!originalSelector) {
			this.clear();
			return;
		}

		const currentModel = this.#session.model;
		if (!currentModel) return;
		const currentSelector = formatRetryFallbackSelector(currentModel, this.#session.thinkingLevel);
		if (currentSelector === originalSelector.raw) {
			if (!this.#isSuppressed(originalSelector)) {
				this.clear();
			}
			return;
		}
		if (this.#isSuppressed(originalSelector)) return;

		const primaryModel = await this.#usableModel(originalSelector);
		// Credential resolution can yield to an abort, a new turn, or an explicit model switch.
		if (signal.aborted || this.#activeFallback !== fallback || this.#session.agent.state.isStreaming) return;
		if (!primaryModel) return;

		const currentThinkingLevel = this.#session.configuredThinkingLevel();
		const thinkingToApply =
			currentThinkingLevel === lastAppliedFallbackThinkingLevel ? originalThinkingLevel : currentThinkingLevel;
		this.#switchModel(primaryModel);
		this.#session.setThinkingLevel(thinkingToApply, false, "resolved");
		this.#activeFallback = undefined;
		this.#primaryProbeModel = primaryModel;
	}
}
