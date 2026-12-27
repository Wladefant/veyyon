/**
 * Consent gating, cohort isolation thresholds, and the Issue #682 raw credential-persistence gate
 * for Veyyon's daily self-improvement telemetry loop.
 */

import type { ActorKind, DailyImprovementEnvironment } from "./schema";

export const REQUIRED_CONSENT_PURPOSE = "daily_improvement" as const;
export const REQUIRED_CONSENT_VERSION = "v1" as const;

export const CONSENT_STATES = ["opted_in", "denied", "withdrawn", "unknown"] as const;
export type ConsentState = (typeof CONSENT_STATES)[number];

export type CohortKind = ActorKind;

export interface ConsentRecord {
	readonly status: ConsentState;
	readonly purpose: string;
	readonly version: string;
	readonly source: string;
	readonly cohort: CohortKind;
	readonly environment: DailyImprovementEnvironment;
	/**
	 * Live production collection stays dormant by default until explicit activation authorization
	 * and verified consent collection are supplied.
	 */
	readonly productionCollectionAuthorized?: boolean;
	/**
	 * External `real_user` cohort collection stays dormant by default until separately authorized.
	 */
	readonly realUserCollectionAuthorized?: boolean;
	readonly updatedAt?: string;
}

export interface CredentialPersistenceGate {
	/**
	 * Issue #682 raw credential-inventory persistence protection verified merged on `main` via
	 * PRs #683, #750, #765, and #1366. Callers may set `false` or `rawPersistenceHold: true` to
	 * keep raw session ingestion fail-closed.
	 */
	readonly issue682Resolved: boolean;
	readonly mergedPrs: readonly string[];
	readonly rawPersistenceHold?: boolean;
}

export interface ConsentEvidence {
	readonly purpose: typeof REQUIRED_CONSENT_PURPOSE;
	readonly version: typeof REQUIRED_CONSENT_VERSION;
	readonly source: string;
}

export interface ConsentDecision {
	readonly allowed: boolean;
	readonly state: ConsentState;
	readonly reason: string;
	readonly evidence: ConsentEvidence | null;
}

export interface EvaluateConsentOptions {
	readonly environment?: DailyImprovementEnvironment;
	readonly cohort?: CohortKind;
	readonly gate?: Partial<CredentialPersistenceGate>;
}

const CONSENT_STATE_SET: ReadonlySet<string> = new Set(CONSENT_STATES);

export const DEFAULT_CREDENTIAL_PERSISTENCE_GATE: CredentialPersistenceGate = Object.freeze({
	issue682Resolved: true,
	mergedPrs: Object.freeze(["#683", "#750", "#765", "#1366"]),
	rawPersistenceHold: false,
});

export function resolveCredentialPersistenceGate(
	override?: Partial<CredentialPersistenceGate>,
): CredentialPersistenceGate {
	return {
		issue682Resolved: override?.issue682Resolved ?? DEFAULT_CREDENTIAL_PERSISTENCE_GATE.issue682Resolved,
		mergedPrs: override?.mergedPrs ?? DEFAULT_CREDENTIAL_PERSISTENCE_GATE.mergedPrs,
		rawPersistenceHold: override?.rawPersistenceHold ?? DEFAULT_CREDENTIAL_PERSISTENCE_GATE.rawPersistenceHold,
	};
}

/**
 * Evaluate whether optional telemetry collection/reading is currently permitted.
 * Fails closed on any hold, missing consent, withdrawal, denial, wrong purpose/version, or
 * unauthorized production activation.
 */
export function evaluateConsent(
	record: ConsentRecord | null | undefined,
	options: EvaluateConsentOptions = {},
): ConsentDecision {
	const gate = resolveCredentialPersistenceGate(options.gate);
	if (gate.rawPersistenceHold === true || !gate.issue682Resolved) {
		return {
			allowed: false,
			state: normalizeConsentState(record?.status),
			reason: "raw_persistence_hold_issue_682",
			evidence: null,
		};
	}

	if (!record || typeof record !== "object") {
		return {
			allowed: false,
			state: "unknown",
			reason: "consent_missing",
			evidence: null,
		};
	}

	const state = normalizeConsentState(record.status);
	if (state !== "opted_in") {
		return {
			allowed: false,
			state,
			reason: `consent_${state}`,
			evidence: null,
		};
	}

	const purpose = typeof record.purpose === "string" ? record.purpose.trim() : "";
	const version = typeof record.version === "string" ? record.version.trim() : "";
	const source = typeof record.source === "string" ? record.source.trim() : "";
	if (purpose !== REQUIRED_CONSENT_PURPOSE || version !== REQUIRED_CONSENT_VERSION || source.length === 0) {
		return {
			allowed: false,
			state,
			reason: "consent_scope_mismatch",
			evidence: null,
		};
	}

	if (options.environment !== undefined && record.environment !== options.environment) {
		return {
			allowed: false,
			state,
			reason: "consent_environment_mismatch",
			evidence: null,
		};
	}

	if (options.cohort !== undefined && record.cohort !== options.cohort) {
		return {
			allowed: false,
			state,
			reason: "consent_cohort_mismatch",
			evidence: null,
		};
	}

	const effectiveEnv = options.environment ?? record.environment;
	const effectiveCohort = options.cohort ?? record.cohort;
	if (effectiveEnv === "production" && record.productionCollectionAuthorized !== true) {
		return {
			allowed: false,
			state,
			reason: "production_activation_gate_closed",
			evidence: null,
		};
	}

	if (effectiveCohort === "real_user" && record.realUserCollectionAuthorized !== true) {
		return {
			allowed: false,
			state,
			reason: "real_user_activation_gate_closed",
			evidence: null,
		};
	}

	return {
		allowed: true,
		state: "opted_in",
		reason: "opted_in",
		evidence: {
			purpose: REQUIRED_CONSENT_PURPOSE,
			version: REQUIRED_CONSENT_VERSION,
			source: source.slice(0, 128),
		},
	};
}

function normalizeConsentState(raw: unknown): ConsentState {
	if (typeof raw === "string" && CONSENT_STATE_SET.has(raw)) {
		return raw as ConsentState;
	}
	return "unknown";
}

/**
 * Screening threshold per isolated cohort:
 * - `qa`, `operator`, and `synthetic` cohorts require 1 distinct principal for immediate FLOW-QA proof.
 * - `real_user` cohort requires 3 distinct eligible principals in 24 hours.
 * - `unknown` cohort is never eligible for routine promotion.
 */
export function cohortThreshold(cohort: CohortKind): number {
	switch (cohort) {
		case "qa":
		case "operator":
		case "synthetic":
			return 1;
		case "real_user":
			return 3;
		case "unknown":
			return Number.POSITIVE_INFINITY;
	}
}

/** True only when two observations belong to the exact same cohort (cohorts never cross-pollinate). */
export function isSameIsolatedCohort(left: CohortKind, right: CohortKind): boolean {
	return left !== "unknown" && left === right;
}
