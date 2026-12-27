/**
 * End-to-end daily self-improvement loop orchestrator for Veyyon.
 *
 * Dry-run by default. Never modifies live production configuration, never activates schedules,
 * never invokes external LLM providers unless a caller explicitly supplies a bounded read-only
 * analyzer callback, and never advances watermarks across corrupt/partial/unknown coverage.
 */

import { setTimeout as delay } from "node:timers/promises";
import type { SqlSessionStorageAdapter, SqlSessionStorageClient } from "@veyyon/kernel/session/sql-session-storage";
import {
	type ActorFreePromptBundle,
	type AggregationReport,
	ANALYSIS_BUDGET_LIMITS,
	aggregateEvents,
	buildActorFreePromptBundle,
	checkAnalysisBudget,
	type ValidatedProposal,
	validateModelProposals,
} from "./aggregate";
import { type ConsentRecord, type CredentialPersistenceGate, evaluateConsent } from "./consent";
import {
	type DailyDigest,
	type IssueTrackerClient,
	type OutboxFile,
	type PlannedActionSummary,
	type PublisherStateFile,
	planAndPublish,
	pruneTelemetryStore,
	type RestrictedIncidentSink,
	type RetentionPruneResult,
	readPublisherState,
	reserveAnalysisCallSlot,
} from "./publisher";
import {
	type ActorKind,
	assertOtelContentCaptureDisabled,
	type DailyImprovementEnvironment,
	type DailyImprovementEvent,
	type FlowName,
} from "./schema";
import {
	adaptOtlpSpans,
	type CoverageReport,
	mergeIngestResults,
	type OtlpSpanLike,
	readSchemaEventsJsonl,
	readSessionJsonlFiles,
	readSqlSessionStorage,
	resolveUtcDailyWindow,
	type SourceIngestResult,
	type UtcWindow,
} from "./sources";

export interface BoundedAnalyzerInvocation {
	readonly model: string;
	readonly timeoutMs: number;
	readonly maxOutputTokens: number;
	readonly estimatedCostUsd: number;
	readonly hasCredentials?: boolean;
	readonly hasWritePermissions?: boolean;
	readonly hasActionTools?: boolean;
	readonly invoke: (bundle: ActorFreePromptBundle, signal?: AbortSignal) => Promise<unknown>;
}

export interface DailyImprovementLoopOptions {
	readonly repository?: string;
	readonly storeDir: string;
	readonly windowEndIso: string;
	readonly environment: DailyImprovementEnvironment;
	readonly build: string;
	readonly actorKind: ActorKind;
	readonly principalId?: string;
	readonly hmacSecret?: string;
	readonly tenantId?: string;
	readonly telemetrySessionSalt: string;
	readonly flow?: FlowName;
	readonly consentReader: () => ConsentRecord | null | undefined;
	readonly gate?: Partial<CredentialPersistenceGate>;
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly sessionJsonlRoots?: readonly string[];
	readonly schemaJsonlFiles?: readonly string[];
	readonly otlpSpans?: readonly OtlpSpanLike[];
	readonly otlpSpansSampled?: boolean;
	readonly sqlStorage?: {
		readonly client: SqlSessionStorageClient;
		readonly adapter?: SqlSessionStorageAdapter;
		readonly table?: string;
		readonly batchSize?: number;
		readonly maxPages?: number;
	};
	readonly analyzer?: BoundedAnalyzerInvocation;
	readonly tracker?: IssueTrackerClient;
	readonly restrictedIncidentSink?: RestrictedIncidentSink;
	/** Defaults to `true` (safe offline dry-run). */
	readonly dryRun?: boolean;
	/** Prune expired files strictly inside `storeDir/{events,extracts,digests}` when `true`. */
	readonly applyRetention?: boolean;
	readonly nowIso?: string;
}

export interface DailyImprovementRunResult {
	readonly window: UtcWindow;
	readonly events: readonly DailyImprovementEvent[];
	readonly coverage: CoverageReport;
	readonly aggregation: AggregationReport;
	readonly proposals: readonly ValidatedProposal[];
	readonly analyzerStatus: string;
	readonly digest: DailyDigest;
	readonly actions: readonly PlannedActionSummary[];
	readonly state: PublisherStateFile;
	readonly outbox: OutboxFile;
	readonly digestJsonPath: string;
	readonly digestMarkdownPath: string;
	readonly watermarkAdvanced: boolean;
	readonly retention: RetentionPruneResult | null;
}

class AnalyzerTimeoutError extends Error {
	constructor() {
		super("analyzer_timeout");
		this.name = "AnalyzerTimeoutError";
	}
}

function estimateTokens(bundle: ActorFreePromptBundle): number {
	return Math.ceil(JSON.stringify(bundle).length / 4);
}

/**
 * Race the untrusted read-only analyzer invocation against a hard `timeoutMs` wall clock using
 * `AbortController` and `node:timers/promises` so a slow or hanging provider never exceeds budget.
 */
async function invokeAnalyzerWithTimeout(
	invoke: (bundle: ActorFreePromptBundle, signal?: AbortSignal) => Promise<unknown>,
	bundle: ActorFreePromptBundle,
	timeoutMs: number,
): Promise<unknown> {
	const callAbort = new AbortController();
	const timerAbort = new AbortController();
	const timeoutSentinel = Symbol("analyzer_timeout");
	const timer = delay(timeoutMs, timeoutSentinel, { signal: timerAbort.signal }).catch(() => undefined);
	try {
		const callPromise = Promise.resolve().then(() => invoke(bundle, callAbort.signal));
		// Suppress unhandled rejection if the provider settles after timeout wins the race.
		callPromise.catch(() => {});
		const winner = await Promise.race([callPromise, timer]);
		if (winner === timeoutSentinel) {
			callAbort.abort(new AnalyzerTimeoutError());
			throw new AnalyzerTimeoutError();
		}
		return winner;
	} finally {
		timerAbort.abort();
	}
}

/**
 * Map any analyzer or proposal validation error into a bounded, canary-free ASCII code.
 * Never copies raw error messages, URLs, credentials, or stack traces into digest/state fields.
 */
function classifyAnalyzerError(error: unknown, stage: "invoke" | "validate"): string {
	if (error instanceof AnalyzerTimeoutError) {
		return "analyzer_timeout";
	}
	if (error instanceof Error && error.name === "AbortError") {
		return "analyzer_timeout";
	}
	if (stage === "validate") {
		const msg = error instanceof Error ? error.message : "";
		if (msg.includes("privacy canary")) return "proposal_rejected:privacy_canary";
		if (msg.includes("unsafe proposal")) return "proposal_rejected:unsafe_content";
		if (msg.includes("evidence_id")) return "proposal_rejected:invalid_evidence_id";
		return "proposal_rejected:invalid_schema";
	}
	if (error !== null && typeof error === "object" && "code" in error) {
		const code = (error as { code?: unknown }).code;
		if (typeof code === "string" && /^[A-Za-z0-9_]{2,24}$/.test(code)) {
			return `analyzer_error:${code.toLowerCase()}`;
		}
	}
	return "analyzer_error:invoke_failed";
}

/**
 * Execute one UTC daily `[end - 24h, end)` self-improvement cycle for Veyyon.
 */
export async function runDailyImprovementLoop(
	options: DailyImprovementLoopOptions,
): Promise<DailyImprovementRunResult> {
	const repository = options.repository ?? "Wladefant/veyyon";
	const dryRun = options.dryRun ?? true;
	const window = resolveUtcDailyWindow(options.windowEndIso);
	const nowIso = options.nowIso ?? new Date().toISOString();
	const nowMs = Date.parse(nowIso);
	const utcDay = window.end.slice(0, 10);

	const priorState = await readPublisherState(options.storeDir);
	const effectiveEnv = options.env ?? process.env;
	const captureCheck = assertOtelContentCaptureDisabled(effectiveEnv);
	const consentDecision = evaluateConsent(options.consentReader(), {
		environment: options.environment,
		cohort: options.actorKind,
		gate: options.gate,
	});

	let ingest: SourceIngestResult;
	if (!captureCheck.ok) {
		ingest = {
			events: [],
			coverage: {
				status: "unknown",
				identityContinuityVerified: false,
				reasons: ["otel_content_capture_enabled"],
				duplicateCount: 0,
				outOfWindowCount: 0,
				corruptRecordCount: 0,
				orphanSessionStarts: 0,
				droppedCount: 0,
				sampledEventCount: 0,
				privacyViolationCount: 1,
				sources: [],
			},
			nextWatermark: null,
			blockedReason: "otel_content_capture_enabled",
		};
	} else if (!consentDecision.allowed) {
		ingest = {
			events: [],
			coverage: {
				status: "unknown",
				identityContinuityVerified: false,
				reasons: [consentDecision.reason],
				duplicateCount: 0,
				outOfWindowCount: 0,
				corruptRecordCount: 0,
				orphanSessionStarts: 0,
				droppedCount: 0,
				sampledEventCount: 0,
				privacyViolationCount: 0,
				sources: [],
			},
			nextWatermark: null,
			blockedReason: consentDecision.reason,
		};
	} else {
		const results: SourceIngestResult[] = [];
		if (options.sessionJsonlRoots && options.sessionJsonlRoots.length > 0) {
			results.push(
				await readSessionJsonlFiles({
					roots: options.sessionJsonlRoots,
					window,
					environment: options.environment,
					build: options.build,
					actorKind: options.actorKind,
					principalId: options.principalId,
					hmacSecret: options.hmacSecret,
					tenantId: options.tenantId,
					telemetrySessionSalt: options.telemetrySessionSalt,
					flow: options.flow,
					consentReader: options.consentReader,
					gate: options.gate,
					env: options.env,
					observedAtIso: nowIso,
				}),
			);
		}
		if (options.sqlStorage) {
			results.push(
				await readSqlSessionStorage({
					client: options.sqlStorage.client,
					adapter: options.sqlStorage.adapter,
					table: options.sqlStorage.table,
					batchSize: options.sqlStorage.batchSize,
					maxPages: options.sqlStorage.maxPages,
					cursor: priorState.watermark?.sqlCursor,
					window,
					environment: options.environment,
					build: options.build,
					actorKind: options.actorKind,
					principalId: options.principalId,
					hmacSecret: options.hmacSecret,
					tenantId: options.tenantId,
					telemetrySessionSalt: options.telemetrySessionSalt,
					flow: options.flow,
					consentReader: options.consentReader,
					gate: options.gate,
					env: options.env,
					observedAtIso: nowIso,
				}),
			);
		}
		if (options.otlpSpans && options.otlpSpans.length > 0) {
			results.push(
				adaptOtlpSpans({
					spans: options.otlpSpans,
					sampled: options.otlpSpansSampled,
					window,
					environment: options.environment,
					build: options.build,
					actorKind: options.actorKind,
					principalId: options.principalId,
					hmacSecret: options.hmacSecret,
					tenantId: options.tenantId,
					telemetrySessionSalt: options.telemetrySessionSalt,
					flow: options.flow,
					consentRecord: options.consentReader(),
					gate: options.gate,
					env: options.env,
					observedAtIso: nowIso,
				}),
			);
		}
		if (options.schemaJsonlFiles && options.schemaJsonlFiles.length > 0) {
			results.push(
				await readSchemaEventsJsonl({
					files: options.schemaJsonlFiles,
					window,
					environment: options.environment,
					actorKind: options.actorKind,
					consentReader: options.consentReader,
					gate: options.gate,
					env: options.env,
				}),
			);
		}

		if (results.length === 0) {
			ingest = {
				events: [],
				coverage: {
					status: "unknown",
					identityContinuityVerified: false,
					reasons: ["no_sources_configured"],
					duplicateCount: 0,
					outOfWindowCount: 0,
					corruptRecordCount: 0,
					orphanSessionStarts: 0,
					droppedCount: 0,
					sampledEventCount: 0,
					privacyViolationCount: 0,
					sources: [],
				},
				nextWatermark: null,
				blockedReason: null,
			};
		} else {
			ingest = mergeIngestResults(window, results);
		}
	}

	const aggregation = aggregateEvents(ingest.events, ingest.coverage);
	let proposals: readonly ValidatedProposal[] = [];
	let analyzerStatus = "budget_unverified_no_call";

	if (ingest.blockedReason !== null) {
		analyzerStatus = `blocked:${ingest.blockedReason}`;
	} else if (ingest.coverage.status !== "complete") {
		analyzerStatus = "skipped_unknown_coverage";
	} else if (aggregation.eligibleGroups.length === 0) {
		analyzerStatus = "skipped_no_eligible_groups";
	} else if (options.analyzer) {
		const liveConsent = evaluateConsent(options.consentReader(), {
			environment: options.environment,
			cohort: options.actorKind,
			gate: options.gate,
		});
		if (!liveConsent.allowed) {
			analyzerStatus = `blocked:${liveConsent.reason}`;
		} else {
			const bundle = buildActorFreePromptBundle(aggregation.eligibleGroups);
			const budget = checkAnalysisBudget({
				model: options.analyzer.model,
				timeoutMs: options.analyzer.timeoutMs,
				eventCount: ingest.events.length,
				estimatedInputTokens: estimateTokens(bundle),
				maxOutputTokens: options.analyzer.maxOutputTokens,
				estimatedCostUsd: options.analyzer.estimatedCostUsd,
				callsToday: priorState.analysisCallsByUtcDay[utcDay] ?? 0,
				hasCredentials: options.analyzer.hasCredentials,
				hasWritePermissions: options.analyzer.hasWritePermissions,
				hasActionTools: options.analyzer.hasActionTools,
			});
			if (!budget.allowed) {
				analyzerStatus = `budget_rejected:${budget.reasons.join(",")}`;
			} else {
				const reservation = await reserveAnalysisCallSlot({
					storeDir: options.storeDir,
					utcDay,
					maxCallsPerUtcDay: ANALYSIS_BUDGET_LIMITS.maxCallsPerUtcDay,
				});
				if (!reservation.reserved) {
					analyzerStatus = "budget_rejected:daily_call_cap_exceeded";
				} else {
					let rawProposals: unknown;
					let invokeSucceeded = false;
					try {
						rawProposals = await invokeAnalyzerWithTimeout(
							options.analyzer.invoke,
							bundle,
							options.analyzer.timeoutMs,
						);
						invokeSucceeded = true;
					} catch (error) {
						analyzerStatus = classifyAnalyzerError(error, "invoke");
						proposals = [];
					}
					if (invokeSucceeded) {
						try {
							proposals = validateModelProposals(rawProposals, aggregation.eligibleGroups);
							analyzerStatus = `ok:${proposals.length}`;
						} catch (error) {
							analyzerStatus = classifyAnalyzerError(error, "validate");
							proposals = [];
						}
					}
				}
			}
		}
	}

	const published = await planAndPublish({
		repository,
		storeDir: options.storeDir,
		window,
		coverage: ingest.coverage,
		aggregation,
		proposals,
		analyzerStatus,
		blockedReason: ingest.blockedReason,
		nextWatermark: ingest.nextWatermark,
		analysisCalled: false,
		dryRun,
		tracker: options.tracker,
		restrictedIncidentSink: options.restrictedIncidentSink,
		consentReader: options.consentReader,
		environment: options.environment,
		cohort: options.actorKind,
		gate: options.gate,
		env: effectiveEnv,
		nowIso,
	});

	const retention =
		options.applyRetention === true
			? await pruneTelemetryStore(options.storeDir, Number.isFinite(nowMs) ? nowMs : Date.now())
			: null;

	return {
		window,
		events: ingest.events,
		coverage: ingest.coverage,
		aggregation,
		proposals,
		analyzerStatus,
		digest: published.digest,
		actions: published.actions,
		state: published.state,
		outbox: published.outbox,
		digestJsonPath: published.digestJsonPath,
		digestMarkdownPath: published.digestMarkdownPath,
		watermarkAdvanced: published.watermarkAdvanced,
		retention,
	};
}
