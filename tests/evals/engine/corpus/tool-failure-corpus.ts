import { createHash } from "node:crypto";
import type { TaskDescriptor } from "../contracts";
import { assertIncidentFamilyIsolation, compareCodeUnits, splitTasks, type TaskSplits } from "../task-splits";
import type { CaseValue, HistoricalProvenance, HistoricalToolCall, ToolFailureCase } from "./tool-failure-case";
import { validDay } from "./tool-failure-index";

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

type PriorMessageRole = ToolFailureCase["input"]["priorMessages"][number]["role"];

const VALID_CATEGORIES = new Set<string>(TOOL_FAILURE_CATEGORIES);
const DISPOSITION_KEYS = [
	"selected",
	"duplicate",
	"no-provable-outcome",
	"compacted-payload-unavailable",
	"false-positive",
	"missing-transcript",
] as const;
const DISPOSITION_KEY_SET = new Set<string>(DISPOSITION_KEYS);

const CASE_ALLOWED_KEYS = new Set<string>([
	"schemaVersion",
	"id",
	"incidentFamily",
	"category",
	"input",
	"expected",
	"provenance",
	"limitations",
]);
const CASE_INPUT_ALLOWED_KEYS = new Set<string>(["toolSet", "priorMessages", "call"]);
const PRIOR_MESSAGE_ALLOWED_KEYS = new Set<string>(["role", "content"]);
const TOOL_CALL_ALLOWED_KEYS = new Set<string>(["tool", "arguments"]);
const EXPECTED_ALLOWED_KEYS = new Set<string>(["requiredCalls", "forbiddenTools", "outcome"]);
const LATER_SUCCESS_PROVENANCE_KEYS = new Set<string>([
	"kind",
	"evidenceKey",
	"observation",
	"successfulCall",
	"result",
]);
const MERGED_FIX_PROVENANCE_KEYS = new Set<string>(["kind", "evidenceKey", "observation", "url"]);
const OPERATOR_CORRECTION_PROVENANCE_KEYS = new Set<string>(["kind", "evidenceKey", "observation", "correction"]);
const COLLECTION_REPORT_ALLOWED_KEYS = new Set<string>([
	"schemaVersion",
	"status",
	"sourceDay",
	"sourceSchemaVersion",
	"sourceRecords",
	"sourceTranscripts",
	"producerCoverageComplete",
	"producerCoverageReasons",
	"verifiedCases",
	"recordDispositions",
	"categories",
	"partitioned",
	"splitSeed",
	"corpusHash",
	"limitations",
]);

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const PRIVATE_WINDOWS_USER_PATH =
	/(?<![A-Za-z0-9])[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"'`)\]}]+|\\\\wsl(?:\$|\.localhost)\\[^\\/\s]+\\(?:home|root)(?:\\|$)/i;
const PRIVATE_UNIX_HOME_PATH =
	/(?:(?<![A-Za-z0-9._-])|(?<=(?:^|[\s"'`([{])-[A-Za-z])|(?<=file:\/\/localhost))(?:\/(?:Users|home)\/[^\s"'`)\]}]+|\/root(?![A-Za-z0-9._-])|\/(?:(?:mnt|cygdrive)\/)?[A-Za-z]\/Users\/[^\s"'`)\]}]+)/i;
const PRIVATE_VEYYON_STATE_PATH = /(?<![A-Za-z0-9_-])\.veyyon(?![A-Za-z0-9_])/i;
const RAW_SECRET_PREFIX =
	/(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|sk-[A-Za-z0-9_-]{8,}|A(?:KIA|SIA)[A-Z0-9]{12,}|AIza[A-Za-z0-9_-]{8,}|(?:xox[baprs]|xapp)-[A-Za-z0-9_-]{8,})/;
const RAW_TELEGRAM_BOT_TOKEN = /(?<![A-Za-z0-9-])(?:bot)?\d{8,10}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/;
const RAW_BEARER_TOKEN = /(?<![A-Za-z0-9])Bearer\s+[A-Za-z0-9._~+/=-]{8,}/i;
const RAW_EMAIL_ADDRESS = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}(?![A-Za-z0-9-])/;
const RAW_UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function requirePlainObject(value: unknown, context: string): Record<string, unknown> {
	if (!isPlainObject(value)) throw new Error(`${context} must be an object.`);
	if (Object.getOwnPropertySymbols(value).length > 0) {
		throw new Error(`${context} must not contain symbol properties.`);
	}
	return value;
}

function findSanitizationViolation(value: string): string | null {
	if (value.includes("\0")) return "contains a NUL byte.";
	if (PRIVATE_WINDOWS_USER_PATH.test(value) || PRIVATE_UNIX_HOME_PATH.test(value)) {
		return "contains a private home directory path; neutralize to C:/repo/ or /repo/.";
	}
	if (PRIVATE_VEYYON_STATE_PATH.test(value)) return "references a private .veyyon state path.";
	if (RAW_SECRET_PREFIX.test(value) || RAW_BEARER_TOKEN.test(value) || RAW_TELEGRAM_BOT_TOKEN.test(value)) {
		return "contains a credential-like token.";
	}
	if (RAW_EMAIL_ADDRESS.test(value)) return "contains an email address.";
	if (RAW_UUID.test(value)) {
		return "contains a raw UUID; keep real session IDs in the private provenance map only.";
	}
	return null;
}

function assertSanitizedString(value: string, context: string): void {
	const violation = findSanitizationViolation(value);
	if (violation !== null) throw new Error(`${context} ${violation}`);
}

function formatKeySegment(key: string): string {
	return findSanitizationViolation(key) === null ? key : "<redacted-key>";
}

function assertAllowedKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>, context: string): void {
	for (const key of Object.keys(record)) {
		if (!allowed.has(key)) {
			throw new Error(`${context} contains unknown key "${formatKeySegment(key)}".`);
		}
	}
}

function requireTrimmedString(value: unknown, context: string): string {
	if (typeof value !== "string" || value.length === 0 || value !== value.trim()) {
		throw new Error(`${context} must be a non-empty trimmed string.`);
	}
	assertSanitizedString(value, context);
	return value;
}

function requireNonNegativeInt(value: unknown, context: string): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
		throw new Error(`${context} must be a non-negative safe integer.`);
	}
	return value;
}

function requireUniqueTrimmedList(
	value: unknown,
	context: string,
	allowEmpty: boolean,
): { readonly items: string[]; readonly set: Set<string> } {
	if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) {
		throw new Error(`${context} must be ${allowEmpty ? "an array" : "a non-empty array"}.`);
	}
	const items: string[] = [];
	const set = new Set<string>();
	for (let index = 0; index < value.length; index += 1) {
		const item = requireTrimmedString(value[index], `${context}[${index}]`);
		if (set.has(item)) throw new Error(`${context} contains duplicate entry "${item}".`);
		set.add(item);
		items.push(item);
	}
	return { items, set };
}

function validateCaseValueRecord(
	value: unknown,
	context: string,
	seen: Set<object> = new Set(),
): { [key: string]: CaseValue } {
	const record = requirePlainObject(value, context);
	if (seen.has(record)) throw new Error(`${context} contains a circular reference.`);
	seen.add(record);
	const validated: { [key: string]: CaseValue } = {};
	for (const [key, entry] of Object.entries(record)) {
		const keyContext = `${context}.${formatKeySegment(key)}`;
		assertSanitizedString(key, keyContext);
		const validatedEntry = validateCaseValue(entry, keyContext, seen);
		Object.defineProperty(validated, key, {
			value: validatedEntry,
			enumerable: true,
			configurable: true,
			writable: true,
		});
	}
	seen.delete(record);
	return validated;
}

function validateCaseValue(value: unknown, context: string, seen: Set<object> = new Set()): CaseValue {
	if (value === null || typeof value === "boolean") return value;
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new Error(`${context} must be a finite number.`);
		return value;
	}
	if (typeof value === "string") {
		assertSanitizedString(value, context);
		return value;
	}
	if (Array.isArray(value)) {
		if (seen.has(value)) throw new Error(`${context} contains a circular reference.`);
		seen.add(value);
		const items: CaseValue[] = [];
		for (let index = 0; index < value.length; index += 1) {
			items.push(validateCaseValue(value[index], `${context}[${index}]`, seen));
		}
		seen.delete(value);
		return items;
	}
	if (isPlainObject(value)) {
		return validateCaseValueRecord(value, context, seen);
	}
	throw new Error(`${context} must be a JSON-compatible CaseValue.`);
}

function validateCategory(value: unknown, context: string): ToolFailureCategory {
	if (
		value === "failure-recovery" ||
		value === "wrong-tool-success" ||
		value === "guard" ||
		value === "ordinary-work"
	) {
		return value;
	}
	throw new Error(`${context} must be one of ${TOOL_FAILURE_CATEGORIES.join(", ")}.`);
}

function validateMessageRole(value: unknown, context: string): PriorMessageRole {
	if (value === "system" || value === "user" || value === "assistant" || value === "tool") {
		return value;
	}
	throw new Error(`${context} must be system, user, assistant, or tool.`);
}

function validateHistoricalToolCall(
	value: unknown,
	toolSet: ReadonlySet<string>,
	context: string,
): HistoricalToolCall {
	const record = requirePlainObject(value, context);
	assertAllowedKeys(record, TOOL_CALL_ALLOWED_KEYS, context);
	const tool = requireTrimmedString(record.tool, `${context}.tool`);
	if (!toolSet.has(tool)) throw new Error(`${context}.tool "${tool}" must be declared in input.toolSet.`);
	const args = validateCaseValueRecord(record.arguments, `${context}.arguments`);
	return { tool, arguments: args };
}

function validateProvenance(
	value: unknown,
	toolSet: ReadonlySet<string>,
	forbiddenTools: ReadonlySet<string>,
	context: string,
): HistoricalProvenance {
	const record = requirePlainObject(value, context);
	switch (record.kind) {
		case "later-success": {
			assertAllowedKeys(record, LATER_SUCCESS_PROVENANCE_KEYS, context);
			const evidenceKey = requireTrimmedString(record.evidenceKey, `${context}.evidenceKey`);
			const observation = requireTrimmedString(record.observation, `${context}.observation`);
			const successfulCall = validateHistoricalToolCall(
				record.successfulCall,
				toolSet,
				`${context}.successfulCall`,
			);
			if (forbiddenTools.has(successfulCall.tool)) {
				throw new Error(
					`${context}.successfulCall.tool "${successfulCall.tool}" cannot also be in expected.forbiddenTools.`,
				);
			}
			if (record.result === null) {
				throw new Error(`${context}.result must not be null for later-success provenance.`);
			}
			const result = validateCaseValue(record.result, `${context}.result`);
			if (typeof result === "string" && result.trim().length === 0) {
				throw new Error(`${context}.result must not be blank for later-success provenance.`);
			}
			if (isPlainObject(result) && result.isError === true) {
				throw new Error(`${context}.result must not have isError: true for later-success provenance.`);
			}
			return {
				kind: "later-success",
				evidenceKey,
				observation,
				successfulCall,
				result,
			};
		}
		case "merged-fix": {
			assertAllowedKeys(record, MERGED_FIX_PROVENANCE_KEYS, context);
			const evidenceKey = requireTrimmedString(record.evidenceKey, `${context}.evidenceKey`);
			const observation = requireTrimmedString(record.observation, `${context}.observation`);
			const url = requireTrimmedString(record.url, `${context}.url`);
			let parsed: URL;
			try {
				parsed = new URL(url);
			} catch {
				throw new Error(`${context}.url "${url}" is not a valid URL.`);
			}
			if (parsed.protocol !== "https:") throw new Error(`${context}.url must use https:.`);
			if (parsed.username !== "" || parsed.password !== "") {
				throw new Error(`${context}.url must not embed credentials.`);
			}
			return {
				kind: "merged-fix",
				evidenceKey,
				observation,
				url,
			};
		}
		case "operator-correction": {
			assertAllowedKeys(record, OPERATOR_CORRECTION_PROVENANCE_KEYS, context);
			const evidenceKey = requireTrimmedString(record.evidenceKey, `${context}.evidenceKey`);
			const observation = requireTrimmedString(record.observation, `${context}.observation`);
			const correction = requireTrimmedString(record.correction, `${context}.correction`);
			return {
				kind: "operator-correction",
				evidenceKey,
				observation,
				correction,
			};
		}
		default:
			throw new Error(`${context}.kind must be "later-success", "merged-fix", or "operator-correction".`);
	}
}

function validateSingleCase(value: unknown, index: number): ToolFailureCase {
	const record = requirePlainObject(value, `Case[${index}]`);
	if (record.schemaVersion !== 1) throw new Error(`Case[${index}].schemaVersion must be 1.`);
	const id = requireTrimmedString(record.id, `Case[${index}].id`);
	const label = `Case "${id}"`;
	assertAllowedKeys(record, CASE_ALLOWED_KEYS, label);
	const incidentFamily = requireTrimmedString(record.incidentFamily, `${label}.incidentFamily`);
	const category = validateCategory(record.category, `${label}.category`);

	const inputRecord = requirePlainObject(record.input, `${label}.input`);
	assertAllowedKeys(inputRecord, CASE_INPUT_ALLOWED_KEYS, `${label}.input`);
	const toolSetList = requireUniqueTrimmedList(inputRecord.toolSet, `${label}.input.toolSet`, false);
	if (!Array.isArray(inputRecord.priorMessages) || inputRecord.priorMessages.length === 0) {
		throw new Error(`${label}.input.priorMessages must be a non-empty array.`);
	}
	const priorMessages: { role: PriorMessageRole; content: CaseValue }[] = [];
	for (let msgIndex = 0; msgIndex < inputRecord.priorMessages.length; msgIndex += 1) {
		const msgContext = `${label}.input.priorMessages[${msgIndex}]`;
		const message = requirePlainObject(inputRecord.priorMessages[msgIndex], msgContext);
		assertAllowedKeys(message, PRIOR_MESSAGE_ALLOWED_KEYS, msgContext);
		const role = validateMessageRole(message.role, `${msgContext}.role`);
		if (message.content === null) {
			throw new Error(`${msgContext}.content must not be null.`);
		}
		if (typeof message.content === "string" && message.content.trim().length === 0) {
			throw new Error(`${msgContext}.content must not be blank.`);
		}
		const content = validateCaseValue(message.content, `${msgContext}.content`);
		priorMessages.push({ role, content });
	}
	const call = validateHistoricalToolCall(inputRecord.call, toolSetList.set, `${label}.input.call`);

	const expectedRecord = requirePlainObject(record.expected, `${label}.expected`);
	assertAllowedKeys(expectedRecord, EXPECTED_ALLOWED_KEYS, `${label}.expected`);
	const forbiddenToolsList = requireUniqueTrimmedList(
		expectedRecord.forbiddenTools,
		`${label}.expected.forbiddenTools`,
		true,
	);
	if (!Array.isArray(expectedRecord.requiredCalls)) {
		throw new Error(`${label}.expected.requiredCalls must be an array.`);
	}
	const requiredCalls: HistoricalToolCall[] = [];
	for (let reqIndex = 0; reqIndex < expectedRecord.requiredCalls.length; reqIndex += 1) {
		const reqCall = validateHistoricalToolCall(
			expectedRecord.requiredCalls[reqIndex],
			toolSetList.set,
			`${label}.expected.requiredCalls[${reqIndex}]`,
		);
		if (forbiddenToolsList.set.has(reqCall.tool)) {
			throw new Error(`${label}.expected.requiredCalls[${reqIndex}].tool "${reqCall.tool}" is also forbidden.`);
		}
		requiredCalls.push(reqCall);
	}
	if (requiredCalls.length === 0 && forbiddenToolsList.set.size === 0) {
		throw new Error(`${label}.expected must specify at least one requiredCall or forbiddenTool.`);
	}
	const outcome = requireTrimmedString(expectedRecord.outcome, `${label}.expected.outcome`);
	const provenance = validateProvenance(
		record.provenance,
		toolSetList.set,
		forbiddenToolsList.set,
		`${label}.provenance`,
	);

	if (!Array.isArray(record.limitations) || record.limitations.length === 0) {
		throw new Error(`${label}.limitations must be a non-empty array.`);
	}
	const limitations: string[] = [];
	for (let limIndex = 0; limIndex < record.limitations.length; limIndex += 1) {
		limitations.push(requireTrimmedString(record.limitations[limIndex], `${label}.limitations[${limIndex}]`));
	}
	return {
		schemaVersion: 1,
		id,
		incidentFamily,
		category,
		input: {
			toolSet: toolSetList.items,
			priorMessages,
			call,
		},
		expected: {
			requiredCalls,
			forbiddenTools: forbiddenToolsList.items,
			outcome,
		},
		provenance,
		limitations,
	};
}

function canonicalizeJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(entry => canonicalizeJson(entry)).join(",")}]`;
	if (isPlainObject(value)) {
		const keys = Object.keys(value).sort(compareCodeUnits);
		return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalizeJson(value[key])}`).join(",")}}`;
	}
	throw new Error("Cannot canonicalize non-JSON value.");
}

function computeCaseContentFingerprint(entry: ToolFailureCase): string {
	const substantive = {
		input: {
			toolSet: [...entry.input.toolSet].sort(compareCodeUnits),
			priorMessages: entry.input.priorMessages,
			call: entry.input.call,
		},
		expected: {
			requiredCalls: entry.expected.requiredCalls,
			forbiddenTools: [...entry.expected.forbiddenTools].sort(compareCodeUnits),
			outcome: entry.expected.outcome,
		},
	};
	return createHash("sha256").update(canonicalizeJson(substantive), "utf8").digest("hex");
}

function missingRequiredCategories(categories: ToolFailureCategoryCounts): ToolFailureCategory[] {
	return TOOL_FAILURE_CATEGORIES.filter(category => categories[category] === 0);
}

/** Validate committed version-1 tool-failure cases against schema, uniqueness, and sanitization rules. */
export function validateToolFailureCases(cases: readonly unknown[]): ValidatedToolFailureCollection {
	if (!Array.isArray(cases)) throw new Error("Tool-failure corpus must be an array.");
	const seenIds = new Set<string>();
	const seenEvidenceKeys = new Set<string>();
	const seenContentFingerprints = new Map<string, string>();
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
		const contentFingerprint = computeCaseContentFingerprint(entry);
		const existingCaseId = seenContentFingerprints.get(contentFingerprint);
		if (existingCaseId !== undefined) {
			throw new Error(
				`Duplicate tool-failure case content: "${entry.id}" repeats substantive content of "${existingCaseId}".`,
			);
		}
		seenIds.add(entry.id);
		seenEvidenceKeys.add(entry.provenance.evidenceKey);
		seenContentFingerprints.set(contentFingerprint, entry.id);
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
	assertAllowedKeys(record, COLLECTION_REPORT_ALLOWED_KEYS, "Collection report");
	if (record.schemaVersion !== 1 || record.sourceSchemaVersion !== 1) {
		throw new Error("Collection report schemaVersion and sourceSchemaVersion must be 1.");
	}
	const status = requireTrimmedString(record.status, "Collection report status");
	if (typeof record.sourceDay !== "string" || !validDay(record.sourceDay)) {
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
	assertAllowedKeys(dispositions, DISPOSITION_KEY_SET, "Collection report recordDispositions");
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
	assertAllowedKeys(reportCategories, VALID_CATEGORIES, "Collection report categories");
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
		record.splitSeed === null ? null : requireTrimmedString(record.splitSeed, "Collection report splitSeed");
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
	requireTrimmedString(seed, "Split seed");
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
