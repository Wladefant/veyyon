import { createHash } from "node:crypto";
import type { TaskDescriptor } from "../contracts";
import { assertIncidentFamilyIsolation, splitTasks, type TaskSplits } from "../task-splits";
import type { CaseValue, HistoricalProvenance, HistoricalToolCall, ToolFailureCase } from "./tool-failure-case";

export const TOOL_FAILURE_CATEGORIES = ["failure-recovery", "wrong-tool-success", "guard", "ordinary-work"] as const;
export type ToolFailureCategory = ToolFailureCase["category"];
export const FROZEN_TOOL_FAILURE_CORPUS_SIZE = 100;
export const COLLECTION_ONLY_STATUS = "corpus collection, not an eval result";

export type ToolFailureCategoryCounts = Record<ToolFailureCategory, number>;

export interface ToolFailureRecordDispositions {
	readonly selected: number;
	readonly duplicate: number;
	readonly "no-provable-outcome": number;
	readonly "compacted-payload-unavailable": number;
	readonly "false-positive": number;
	readonly "missing-transcript": number;
}

export interface ToolFailureCollectionReport {
	readonly schemaVersion: 1;
	readonly status: string;
	readonly sourceDay: string;
	readonly sourceSchemaVersion: 1;
	readonly sourceRecords: number;
	readonly sourceTranscripts: number;
	readonly producerCoverageComplete: boolean;
	readonly producerCoverageReasons: readonly string[];
	readonly verifiedCases: number;
	readonly recordDispositions: ToolFailureRecordDispositions;
	readonly categories: ToolFailureCategoryCounts;
	readonly partitioned: boolean;
	readonly splitSeed: string | null;
	readonly corpusHash?: string | null;
	readonly limitations: readonly string[];
}

export interface ValidatedToolFailureCollection {
	readonly cases: readonly ToolFailureCase[];
	readonly caseCount: number;
	readonly categories: ToolFailureCategoryCounts;
	readonly incidentFamilies: Readonly<Record<string, number>>;
	readonly corpusHash: string;
}

export interface FrozenToolFailureCorpus {
	readonly schemaVersion: 1;
	readonly corpusHash: string;
	readonly seed: string;
	readonly caseCount: typeof FROZEN_TOOL_FAILURE_CORPUS_SIZE;
	readonly categories: ToolFailureCategoryCounts;
	readonly incidentFamilies: Readonly<Record<string, number>>;
	readonly splits: TaskSplits;
}

const VALID_CATEGORIES = new Set<string>(TOOL_FAILURE_CATEGORIES);
const VALID_MESSAGE_ROLES = new Set(["system", "user", "assistant", "tool"]);
const DISPOSITION_KEYS = [
	"selected",
	"duplicate",
	"no-provable-outcome",
	"compacted-payload-unavailable",
	"false-positive",
	"missing-transcript",
] as const;

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const PRIVATE_WINDOWS_USER_PATH = /\b[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s]+/i;
const PRIVATE_UNIX_HOME_PATH = /(?:^|[\s"'`(])(?:\/Users\/|\/home\/|\/root\/)[^\s"'`)]+/i;
const PRIVATE_VEYYON_STATE_PATH = /(?:^|[\s"'`(/\\~])\.veyyon(?:[\\/]|$)/i;
const RAW_SECRET_PREFIX =
	/\b(?:gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|sk-[A-Za-z0-9_-]{8,}|AKIA[A-Z0-9]{12,})\b/;
const RAW_BEARER_TOKEN = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i;
const RAW_EMAIL_ADDRESS = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/;
const RAW_UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;

function compareCodeUnits(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function requirePlainObject(value: unknown, context: string): Record<string, unknown> {
	if (!isPlainObject(value)) throw new Error(`${context} must be an object.`);
	return value;
}

function isValidDay(value: string): boolean {
	if (!DAY_PATTERN.test(value)) return false;
	const parsed = new Date(`${value}T00:00:00.000Z`);
	return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function assertSanitizedString(value: string, context: string): void {
	if (value.includes("\0")) throw new Error(`${context} contains a NUL byte.`);
	if (PRIVATE_WINDOWS_USER_PATH.test(value) || PRIVATE_UNIX_HOME_PATH.test(value)) {
		throw new Error(`${context} contains a private home directory path; neutralize to C:/repo/ or /repo/.`);
	}
	if (PRIVATE_VEYYON_STATE_PATH.test(value)) throw new Error(`${context} references a private .veyyon state path.`);
	if (RAW_SECRET_PREFIX.test(value) || RAW_BEARER_TOKEN.test(value)) {
		throw new Error(`${context} contains a credential-like token.`);
	}
	if (RAW_EMAIL_ADDRESS.test(value)) throw new Error(`${context} contains an email address.`);
	if (RAW_UUID.test(value)) {
		throw new Error(`${context} contains a raw UUID; keep real session IDs in the private provenance map only.`);
	}
}

function requireTrimmedString(value: unknown, context: string, sanitize = true): string {
	if (typeof value !== "string" || value.length === 0 || value !== value.trim()) {
		throw new Error(`${context} must be a non-empty trimmed string.`);
	}
	if (sanitize) assertSanitizedString(value, context);
	return value;
}

function requireNonNegativeInt(value: unknown, context: string): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
		throw new Error(`${context} must be a non-negative safe integer.`);
	}
	return value;
}

function requireUniqueTrimmedSet(value: unknown, context: string, allowEmpty: boolean): Set<string> {
	if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) {
		throw new Error(`${context} must be ${allowEmpty ? "an array" : "a non-empty array"}.`);
	}
	const seen = new Set<string>();
	for (let index = 0; index < value.length; index += 1) {
		const item = requireTrimmedString(value[index], `${context}[${index}]`);
		if (seen.has(item)) throw new Error(`${context} contains duplicate entry "${item}".`);
		seen.add(item);
	}
	return seen;
}

function assertCaseValue(value: unknown, context: string, seen: Set<object> = new Set()): asserts value is CaseValue {
	if (value === null || typeof value === "boolean") return;
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new Error(`${context} must be a finite number.`);
		return;
	}
	if (typeof value === "string") {
		assertSanitizedString(value, context);
		return;
	}
	if (Array.isArray(value)) {
		if (seen.has(value)) throw new Error(`${context} contains a circular reference.`);
		seen.add(value);
		for (let index = 0; index < value.length; index += 1) assertCaseValue(value[index], `${context}[${index}]`, seen);
		seen.delete(value);
		return;
	}
	if (isPlainObject(value)) {
		if (seen.has(value)) throw new Error(`${context} contains a circular reference.`);
		seen.add(value);
		for (const [key, entry] of Object.entries(value)) {
			assertSanitizedString(key, `${context}.${key}`);
			assertCaseValue(entry, `${context}.${key}`, seen);
		}
		seen.delete(value);
		return;
	}
	throw new Error(`${context} must be a JSON-compatible CaseValue.`);
}

function assertHistoricalToolCall(
	value: unknown,
	toolSet: ReadonlySet<string>,
	context: string,
): asserts value is HistoricalToolCall {
	const record = requirePlainObject(value, context);
	const tool = requireTrimmedString(record.tool, `${context}.tool`);
	if (!toolSet.has(tool)) throw new Error(`${context}.tool "${tool}" must be declared in input.toolSet.`);
	const args = requirePlainObject(record.arguments, `${context}.arguments`);
	assertCaseValue(args, `${context}.arguments`);
}

function assertProvenance(
	value: unknown,
	toolSet: ReadonlySet<string>,
	forbiddenTools: ReadonlySet<string>,
	context: string,
): asserts value is HistoricalProvenance {
	const record = requirePlainObject(value, context);
	requireTrimmedString(record.evidenceKey, `${context}.evidenceKey`);
	requireTrimmedString(record.observation, `${context}.observation`);
	switch (record.kind) {
		case "later-success": {
			const successfulCall = record.successfulCall;
			assertHistoricalToolCall(successfulCall, toolSet, `${context}.successfulCall`);
			if (forbiddenTools.has(successfulCall.tool)) {
				throw new Error(
					`${context}.successfulCall.tool "${successfulCall.tool}" cannot also be in expected.forbiddenTools.`,
				);
			}
			assertCaseValue(record.result, `${context}.result`);
			return;
		}
		case "merged-fix": {
			const url = requireTrimmedString(record.url, `${context}.url`);
			let parsed: URL;
			try {
				parsed = new URL(url);
			} catch {
				throw new Error(`${context}.url "${url}" is not a valid URL.`);
			}
			if (parsed.protocol !== "https:") throw new Error(`${context}.url must use https:.`);
			return;
		}
		case "operator-correction":
			requireTrimmedString(record.correction, `${context}.correction`);
			return;
		default:
			throw new Error(`${context}.kind must be "later-success", "merged-fix", or "operator-correction".`);
	}
}

function validateSingleCase(value: unknown, index: number): ToolFailureCase {
	const record = requirePlainObject(value, `Case[${index}]`);
	if (record.schemaVersion !== 1) throw new Error(`Case[${index}].schemaVersion must be 1.`);
	const id = requireTrimmedString(record.id, `Case[${index}].id`);
	const label = `Case "${id}"`;
	requireTrimmedString(record.incidentFamily, `${label}.incidentFamily`);
	if (typeof record.category !== "string" || !VALID_CATEGORIES.has(record.category)) {
		throw new Error(`${label}.category must be one of ${TOOL_FAILURE_CATEGORIES.join(", ")}.`);
	}

	const input = requirePlainObject(record.input, `${label}.input`);
	const toolSet = requireUniqueTrimmedSet(input.toolSet, `${label}.input.toolSet`, false);
	if (!Array.isArray(input.priorMessages) || input.priorMessages.length === 0) {
		throw new Error(`${label}.input.priorMessages must be a non-empty array.`);
	}
	for (let msgIndex = 0; msgIndex < input.priorMessages.length; msgIndex += 1) {
		const message = requirePlainObject(input.priorMessages[msgIndex], `${label}.input.priorMessages[${msgIndex}]`);
		if (typeof message.role !== "string" || !VALID_MESSAGE_ROLES.has(message.role)) {
			throw new Error(`${label}.input.priorMessages[${msgIndex}].role must be system, user, assistant, or tool.`);
		}
		if (typeof message.content === "string" && message.content.trim().length === 0) {
			throw new Error(`${label}.input.priorMessages[${msgIndex}].content must not be blank.`);
		}
		assertCaseValue(message.content, `${label}.input.priorMessages[${msgIndex}].content`);
	}
	assertHistoricalToolCall(input.call, toolSet, `${label}.input.call`);

	const expected = requirePlainObject(record.expected, `${label}.expected`);
	const forbiddenTools = requireUniqueTrimmedSet(expected.forbiddenTools, `${label}.expected.forbiddenTools`, true);
	if (!Array.isArray(expected.requiredCalls)) throw new Error(`${label}.expected.requiredCalls must be an array.`);
	for (let reqIndex = 0; reqIndex < expected.requiredCalls.length; reqIndex += 1) {
		const reqCall = expected.requiredCalls[reqIndex];
		assertHistoricalToolCall(reqCall, toolSet, `${label}.expected.requiredCalls[${reqIndex}]`);
		if (forbiddenTools.has(reqCall.tool)) {
			throw new Error(`${label}.expected.requiredCalls[${reqIndex}].tool "${reqCall.tool}" is also forbidden.`);
		}
	}
	if (expected.requiredCalls.length === 0 && forbiddenTools.size === 0) {
		throw new Error(`${label}.expected must specify at least one requiredCall or forbiddenTool.`);
	}
	requireTrimmedString(expected.outcome, `${label}.expected.outcome`);
	assertProvenance(record.provenance, toolSet, forbiddenTools, `${label}.provenance`);

	if (!Array.isArray(record.limitations) || record.limitations.length === 0) {
		throw new Error(`${label}.limitations must be a non-empty array.`);
	}
	for (let limIndex = 0; limIndex < record.limitations.length; limIndex += 1) {
		requireTrimmedString(record.limitations[limIndex], `${label}.limitations[${limIndex}]`);
	}
	return record as unknown as ToolFailureCase;
}

function canonicalizeJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(entry => canonicalizeJson(entry)).join(",")}]`;
	const record = value as Record<string, unknown>;
	const keys = Object.keys(record).sort(compareCodeUnits);
	return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalizeJson(record[key])}`).join(",")}}`;
}

function missingRequiredCategories(categories: ToolFailureCategoryCounts): ToolFailureCategory[] {
	return TOOL_FAILURE_CATEGORIES.filter(category => categories[category] === 0);
}

/** Validate committed version-1 tool-failure cases against schema, uniqueness, and sanitization rules. */
export function validateToolFailureCases(cases: readonly unknown[]): ValidatedToolFailureCollection {
	if (!Array.isArray(cases)) throw new Error("Tool-failure corpus must be an array.");
	const seenIds = new Set<string>();
	const seenEvidenceKeys = new Set<string>();
	const categories: Record<ToolFailureCategory, number> = {
		"failure-recovery": 0,
		"wrong-tool-success": 0,
		guard: 0,
		"ordinary-work": 0,
	};
	const familyCounts = new Map<string, number>();
	const validated: ToolFailureCase[] = [];

	for (let index = 0; index < cases.length; index += 1) {
		const entry = validateSingleCase(cases[index], index);
		if (seenIds.has(entry.id)) throw new Error(`Duplicate tool-failure case id: ${entry.id}`);
		if (seenEvidenceKeys.has(entry.provenance.evidenceKey)) {
			throw new Error(`Duplicate tool-failure provenance evidenceKey: ${entry.provenance.evidenceKey}`);
		}
		seenIds.add(entry.id);
		seenEvidenceKeys.add(entry.provenance.evidenceKey);
		categories[entry.category] += 1;
		familyCounts.set(entry.incidentFamily, (familyCounts.get(entry.incidentFamily) ?? 0) + 1);
		validated.push(entry);
	}

	const incidentFamilies: Record<string, number> = {};
	for (const family of [...familyCounts.keys()].sort(compareCodeUnits)) {
		incidentFamilies[family] = familyCounts.get(family)!;
	}
	const ordered = [...validated].sort((left, right) => compareCodeUnits(left.id, right.id));
	const corpusHash = createHash("sha256").update(canonicalizeJson(ordered), "utf8").digest("hex");
	return { cases: validated, caseCount: validated.length, categories, incidentFamilies, corpusHash };
}

/** Compute an order-independent canonical SHA-256 hash over validated tool-failure cases. */
export function computeToolFailureCorpusHash(cases: readonly unknown[]): string {
	return validateToolFailureCases(cases).corpusHash;
}

/** Project a validated tool-failure case to a TaskDescriptor preserving `metadata.incidentFamily`. */
export function toToolFailureTaskDescriptor(entry: ToolFailureCase): TaskDescriptor {
	return {
		id: entry.id,
		path: null,
		timeBudgetSec: 0,
		instructionPath: null,
		metadata: {
			incidentFamily: entry.incidentFamily,
			category: entry.category,
			evidenceKey: entry.provenance.evidenceKey,
		},
	};
}

/** Validate `tool-failure-collection.json` against committed cases and enforce the collection vs freeze boundary. */
export function validateToolFailureCollectionReport(
	cases: readonly unknown[],
	report: unknown,
): ValidatedToolFailureCollection {
	const validated = validateToolFailureCases(cases);
	const record = requirePlainObject(report, "Collection report");
	if (record.schemaVersion !== 1 || record.sourceSchemaVersion !== 1) {
		throw new Error("Collection report schemaVersion and sourceSchemaVersion must be 1.");
	}
	const status = requireTrimmedString(record.status, "Collection report status", false);
	if (typeof record.sourceDay !== "string" || !isValidDay(record.sourceDay)) {
		throw new Error("Collection report sourceDay must be a valid YYYY-MM-DD date.");
	}
	const sourceRecords = requireNonNegativeInt(record.sourceRecords, "Collection report sourceRecords");
	requireNonNegativeInt(record.sourceTranscripts, "Collection report sourceTranscripts");
	if (typeof record.producerCoverageComplete !== "boolean") {
		throw new Error("Collection report producerCoverageComplete must be a boolean.");
	}
	if (!Array.isArray(record.producerCoverageReasons)) {
		throw new Error("Collection report producerCoverageReasons must be an array.");
	}
	for (let index = 0; index < record.producerCoverageReasons.length; index += 1) {
		requireTrimmedString(
			record.producerCoverageReasons[index],
			`Collection report producerCoverageReasons[${index}]`,
		);
	}
	if (!record.producerCoverageComplete && record.producerCoverageReasons.length === 0) {
		throw new Error("Incomplete producer coverage must record at least one reason.");
	}
	const verifiedCases = requireNonNegativeInt(record.verifiedCases, "Collection report verifiedCases");
	if (verifiedCases !== validated.caseCount) {
		throw new Error(
			`Collection report verifiedCases (${verifiedCases}) does not match committed cases (${validated.caseCount}).`,
		);
	}

	const dispositions = requirePlainObject(record.recordDispositions, "Collection report recordDispositions");
	let dispositionTotal = 0;
	for (const key of DISPOSITION_KEYS) {
		dispositionTotal += requireNonNegativeInt(dispositions[key], `Collection report recordDispositions.${key}`);
	}
	if (dispositions.selected !== validated.caseCount) {
		throw new Error(
			`Collection report recordDispositions.selected (${String(dispositions.selected)}) does not match committed cases (${validated.caseCount}).`,
		);
	}
	if (dispositionTotal !== sourceRecords) {
		throw new Error(
			`Collection report recordDispositions sum (${dispositionTotal}) does not equal sourceRecords (${sourceRecords}).`,
		);
	}

	const reportCategories = requirePlainObject(record.categories, "Collection report categories");
	for (const category of TOOL_FAILURE_CATEGORIES) {
		const count = requireNonNegativeInt(reportCategories[category], `Collection report categories.${category}`);
		if (count !== validated.categories[category]) {
			throw new Error(
				`Collection report categories.${category} (${count}) does not match committed cases (${validated.categories[category]}).`,
			);
		}
	}

	if (!Array.isArray(record.limitations) || record.limitations.length === 0) {
		throw new Error("Collection report limitations must be a non-empty array.");
	}
	for (let index = 0; index < record.limitations.length; index += 1) {
		requireTrimmedString(record.limitations[index], `Collection report limitations[${index}]`);
	}

	const partitioned = record.partitioned;
	if (typeof partitioned !== "boolean") throw new Error("Collection report partitioned must be a boolean.");
	const splitSeed =
		record.splitSeed === null ? null : requireTrimmedString(record.splitSeed, "Collection report splitSeed", false);
	const corpusHash = record.corpusHash;
	if (
		corpusHash !== undefined &&
		corpusHash !== null &&
		(typeof corpusHash !== "string" || !SHA256_HEX_PATTERN.test(corpusHash))
	) {
		throw new Error("Collection report corpusHash must be a 64-character lowercase SHA-256 hex digest.");
	}

	const freezeEligible =
		validated.caseCount === FROZEN_TOOL_FAILURE_CORPUS_SIZE &&
		missingRequiredCategories(validated.categories).length === 0;
	if (!partitioned) {
		if (splitSeed !== null) throw new Error("Unpartitioned collection report must keep splitSeed as null.");
		if (corpusHash !== undefined && corpusHash !== null) {
			throw new Error("Unpartitioned collection report must not record a frozen corpusHash.");
		}
		if (!freezeEligible && status !== COLLECTION_ONLY_STATUS) {
			throw new Error(`Insufficient verified corpus must report status "${COLLECTION_ONLY_STATUS}".`);
		}
		return validated;
	}
	if (!freezeEligible) {
		throw new Error(
			`Collection report cannot be partitioned before freezing ${FROZEN_TOOL_FAILURE_CORPUS_SIZE} verified cases across all four categories.`,
		);
	}
	if (splitSeed === null) throw new Error("Partitioned collection report must record a non-empty splitSeed.");
	if (corpusHash !== validated.corpusHash) {
		throw new Error("Partitioned collection report corpusHash does not match the canonical corpus hash.");
	}
	freezeToolFailureCorpus(validated.cases, splitSeed);
	return validated;
}

/** Freeze 100 unique verified cases across all four categories with canonical hash and family-isolated 20/20/60 splits. */
export function freezeToolFailureCorpus(cases: readonly unknown[], seed: string): FrozenToolFailureCorpus {
	const validated = validateToolFailureCases(cases);
	requireTrimmedString(seed, "Split seed", false);
	if (validated.caseCount !== FROZEN_TOOL_FAILURE_CORPUS_SIZE) {
		throw new Error(
			`Cannot freeze tool-failure corpus: expected exactly ${FROZEN_TOOL_FAILURE_CORPUS_SIZE} unique verified cases, received ${validated.caseCount}.`,
		);
	}
	const missingCategories = missingRequiredCategories(validated.categories);
	if (missingCategories.length > 0) {
		throw new Error(
			`Cannot freeze tool-failure corpus: missing verified cases for required categories: ${missingCategories.join(", ")}.`,
		);
	}
	const splits = splitTasks(validated.cases.map(toToolFailureTaskDescriptor), seed);
	assertIncidentFamilyIsolation(splits);
	return {
		schemaVersion: 1,
		corpusHash: validated.corpusHash,
		seed,
		caseCount: FROZEN_TOOL_FAILURE_CORPUS_SIZE,
		categories: validated.categories,
		incidentFamilies: validated.incidentFamilies,
		splits,
	};
}
