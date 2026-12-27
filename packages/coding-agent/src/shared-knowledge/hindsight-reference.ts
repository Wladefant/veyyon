import { isRecord } from "@veyyon/utils/type-guards";
import { CONTEXT_SETTINGS } from "../config/settings-domains/context";
import { scanContentForSecrets } from "./allowlist";
import type { HindsightReferenceConfig } from "./types";

const REFERENCE_NOTICE =
	"Shared Hindsight configuration reference only. Contains no credentials. No database migration is performed.";
const STRING_FIELDS = [
	"apiUrl",
	"bankId",
	"bankIdPrefix",
	"scoping",
	"bankMission",
	"retainMission",
	"retainMode",
] as const;
const BOOLEAN_FIELDS = ["autoRecall", "autoRetain"] as const;
const REFERENCE_FIELDS = [...STRING_FIELDS, ...BOOLEAN_FIELDS, "recallTypes"] as const;
const ALLOWED_KEYS: Record<string, true> = {
	backend: true,
	_referenceNotice: true,
	apiUrl: true,
	bankId: true,
	bankIdPrefix: true,
	scoping: true,
	bankMission: true,
	retainMission: true,
	retainMode: true,
	autoRecall: true,
	autoRetain: true,
	recallTypes: true,
};

interface OptionalMappingSection {
	present: boolean;
	record: Record<string, unknown> | undefined;
}

/**
 * Inspect an optional YAML section (`memory`, `hindsight`, `memory.hindsight`).
 * Empty or comment-only blocks parse as `null` and count as present empty mappings;
 * non-null scalars and sequences fail closed instead of leaving broken parent keys beside flat keys.
 */
function readOptionalMappingSection(
	container: Record<string, unknown>,
	key: string,
	label: string,
): OptionalMappingSection {
	if (!Object.hasOwn(container, key)) {
		return { present: false, record: undefined };
	}
	const value = container[key];
	if (value === null || value === undefined) {
		return { present: true, record: undefined };
	}
	if (!isRecord(value)) {
		throw new Error(`Invalid ${label} configuration block: expected a mapping`);
	}
	return { present: true, record: value };
}

/**
 * Resolve the effective `memory.backend` setting matching `SettingsStore.#expandDottedSettingKeys`:
 * nested `memory.backend` wins over flat `"memory.backend"` even when explicitly `null`, and an
 * empty `memory:` (`null`) parent blocks flat `"memory.backend"` expansion.
 */
export function resolveConfiguredMemoryBackend(source: Record<string, unknown>): unknown {
	const memorySection = readOptionalMappingSection(source, "memory", "memory");
	if (memorySection.record !== undefined && Object.hasOwn(memorySection.record, "backend")) {
		return memorySection.record.backend ?? undefined;
	}
	if (memorySection.present && memorySection.record === undefined) {
		return undefined;
	}
	return source["memory.backend"] ?? undefined;
}

/** Whether a validated reference sets at least one Hindsight setting beyond its backend identity. */
export function hasHindsightReferenceFields(reference: HindsightReferenceConfig): boolean {
	return REFERENCE_FIELDS.some(key => reference[key] !== undefined);
}

/** Validate without putting untrusted values into errors or logs. */
export function validateHindsightReference(value: unknown): asserts value is HindsightReferenceConfig {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error("Invalid Hindsight reference object");
	const ref = value as Record<string, unknown>;
	if (Object.keys(ref).some(key => !Object.hasOwn(ALLOWED_KEYS, key)))
		throw new Error("Unknown Hindsight reference keys");
	if (ref.backend !== "hindsight" || ref._referenceNotice !== REFERENCE_NOTICE)
		throw new Error("Invalid Hindsight reference identity");
	for (const key of STRING_FIELDS) {
		if (ref[key] === undefined) continue;
		if (
			typeof ref[key] !== "string" ||
			!ref[key] ||
			/[\x00-\x1f\x7f]/.test(ref[key]) ||
			!scanContentForSecrets(ref[key]).valid
		)
			throw new Error(`Invalid Hindsight reference field: ${key}`);
	}
	for (const key of ["bankId", "bankIdPrefix", "scoping", "retainMode"] as const) {
		if (ref[key] !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(ref[key] as string))
			throw new Error(`Invalid Hindsight reference field: ${key}`);
	}
	if (ref.scoping !== undefined && !CONTEXT_SETTINGS["hindsight.scoping"].values.some(value => value === ref.scoping))
		throw new Error("Invalid Hindsight reference field: scoping");
	if (
		ref.retainMode !== undefined &&
		!CONTEXT_SETTINGS["hindsight.retainMode"].values.some(value => value === ref.retainMode)
	)
		throw new Error("Invalid Hindsight reference field: retainMode");
	for (const key of BOOLEAN_FIELDS)
		if (ref[key] !== undefined && typeof ref[key] !== "boolean")
			throw new Error(`Invalid Hindsight reference field: ${key}`);
	if (
		ref.recallTypes !== undefined &&
		(!Array.isArray(ref.recallTypes) ||
			ref.recallTypes.some(v => typeof v !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(v)))
	)
		throw new Error("Invalid Hindsight reference field: recallTypes");
	if (ref.apiUrl !== undefined) {
		let url: URL;
		try {
			url = new URL(ref.apiUrl as string);
		} catch {
			throw new Error("Invalid Hindsight reference field: apiUrl");
		}
		if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
			throw new Error("Credential-bearing or unsupported Hindsight URL");
	}
}

export function isHindsightReferenceConfig(value: unknown): value is HindsightReferenceConfig {
	try {
		validateHindsightReference(value);
		return true;
	} catch {
		return false;
	}
}

/** Extract only declared reference fields from typed options or real parsed settings. */
export function extractHindsightReference(source: Record<string, unknown>): HindsightReferenceConfig | undefined {
	const direct = "backend" in source || REFERENCE_FIELDS.some(key => key in source);
	if (direct) {
		if (Object.keys(source).some(key => !Object.hasOwn(ALLOWED_KEYS, key))) {
			throw new Error("Unknown Hindsight reference keys");
		}
		if (
			(source.backend !== undefined && source.backend !== "hindsight") ||
			(source._referenceNotice !== undefined && source._referenceNotice !== REFERENCE_NOTICE)
		) {
			throw new Error("Invalid Hindsight reference identity");
		}
		const ref: Record<string, unknown> = { backend: "hindsight", _referenceNotice: REFERENCE_NOTICE };
		for (const key of REFERENCE_FIELDS) {
			const value = source[key];
			if (value !== undefined) ref[key] = value;
		}
		validateHindsightReference(ref);
		return ref;
	}

	const memorySection = readOptionalMappingSection(source, "memory", "memory");
	const hindsightSection = readOptionalMappingSection(source, "hindsight", "hindsight");
	const legacySection =
		memorySection.record !== undefined
			? readOptionalMappingSection(memorySection.record, "hindsight", "memory.hindsight")
			: { present: false, record: undefined };

	const configuredBackend = resolveConfiguredMemoryBackend(source);
	if (configuredBackend !== undefined && configuredBackend !== "hindsight") {
		return undefined;
	}

	const topHindsight = hindsightSection.record;
	const flatBlockedByNullHindsight = hindsightSection.present && topHindsight === undefined;
	const legacyNestedHindsight = legacySection.record;

	const ref: Record<string, unknown> = { backend: "hindsight", _referenceNotice: REFERENCE_NOTICE };
	let hasReferenceField = false;
	for (const key of REFERENCE_FIELDS) {
		// Match SettingsStore precedence: canonical nested `hindsight.<key>` > live flat `"hindsight.<key>"`
		// > legacy `memory.hindsight.<key>`. Check presence (`Object.hasOwn`) so an explicit nested `null`
		// shadows the lower-precedence flat key that SettingsStore drops instead of falling through.
		let value: unknown;
		if (topHindsight !== undefined && Object.hasOwn(topHindsight, key)) {
			value = topHindsight[key] ?? undefined;
		} else if (!flatBlockedByNullHindsight && Object.hasOwn(source, `hindsight.${key}`)) {
			value = source[`hindsight.${key}`] ?? undefined;
		} else if (legacyNestedHindsight !== undefined && Object.hasOwn(legacyNestedHindsight, key)) {
			value = legacyNestedHindsight[key] ?? undefined;
		}
		if (value !== undefined) {
			ref[key] = value;
			hasReferenceField = true;
		}
	}
	if (configuredBackend !== "hindsight" && !hasReferenceField) {
		return undefined;
	}
	validateHindsightReference(ref);
	return ref;
}

/** Keep credentials and unrelated settings on the destination machine. */
export function applyHindsightReference(
	reference: HindsightReferenceConfig,
	target: Record<string, unknown>,
	previous?: HindsightReferenceConfig,
): Record<string, unknown> {
	validateHindsightReference(reference);
	if (previous !== undefined) {
		validateHindsightReference(previous);
	}
	const memorySection = readOptionalMappingSection(target, "memory", "memory");
	const hindsightSection = readOptionalMappingSection(target, "hindsight", "hindsight");
	const legacySection =
		memorySection.record !== undefined
			? readOptionalMappingSection(memorySection.record, "hindsight", "memory.hindsight")
			: { present: false, record: undefined };

	const updated: Record<string, unknown> = { ...target };

	if (memorySection.present) {
		updated.memory = { ...(memorySection.record ?? {}), backend: "hindsight" };
		delete updated["memory.backend"];
	} else {
		updated["memory.backend"] = "hindsight";
	}

	const targetMemory = isRecord(updated.memory) ? updated.memory : undefined;
	const useNestedHindsight = hindsightSection.present || legacySection.present;

	if (useNestedHindsight) {
		const nextHindsight: Record<string, unknown> = hindsightSection.record ? { ...hindsightSection.record } : {};
		const nextLegacy = legacySection.record ? { ...legacySection.record } : undefined;
		for (const key of REFERENCE_FIELDS) {
			const value = reference[key];
			if (value !== undefined) {
				nextHindsight[key] = Array.isArray(value) ? [...value] : value;
				delete updated[`hindsight.${key}`];
				if (nextLegacy) delete nextLegacy[key];
			} else if (previous?.[key] !== undefined) {
				delete nextHindsight[key];
				delete updated[`hindsight.${key}`];
				if (nextLegacy) delete nextLegacy[key];
			}
		}
		updated.hindsight = nextHindsight;
		if (targetMemory && legacySection.present) {
			if (!nextLegacy || Object.keys(nextLegacy).length === 0) {
				delete targetMemory.hindsight;
			} else {
				targetMemory.hindsight = nextLegacy;
			}
		}
	} else {
		for (const key of REFERENCE_FIELDS) {
			const value = reference[key];
			if (value !== undefined) {
				updated[`hindsight.${key}`] = Array.isArray(value) ? [...value] : value;
			} else if (previous?.[key] !== undefined) {
				delete updated[`hindsight.${key}`];
			}
		}
	}

	return updated;
}
