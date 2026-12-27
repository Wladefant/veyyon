/**
 * Pure JSON Schema compaction for model-advertised tool schemas.
 *
 * Ported from T3's `advertisedJsonSchema` transform (`pingdotgg/t3code@ed44f251`) and
 * adapted to ArkType's Draft 2020-12 emission and Veyyon's production provider adapters
 * (`adaptSchemaForStrict`, `normalizeAnthropicToolSchema`, `normalizeSchemaForGoogle`,
 * `normalizeSchemaForCCA`, `normalizeSchemaForOpenAIResponses`).
 *
 * Design boundary (Refs #697):
 * - This module is an opt-in subpath (`@veyyon/ai/utils/schema/advertised`) and is NOT
 *   re-exported from the `@veyyon/ai/utils/schema` barrel or enabled on the default
 *   `toolWireSchema` path until the verified tool-failure corpus (#695) can support
 *   failure-replay comparison and candidate selection.
 * - Runtime tool-argument validation (`validateToolArguments`) continues to run against
 *   the unmodified full ArkType / Zod / JSON Schema in `tool.parameters`, so compaction
 *   never weakens runtime validation.
 *
 * Adapted rules and why each advertised contract remains usable:
 * 1. Safe-integer sentinel bounds (`minimum: Number.MIN_SAFE_INTEGER`,
 *    `maximum: Number.MAX_SAFE_INTEGER`) are dropped on `type: "integer"` nodes and on
 *    `type: "number"` nodes carrying the exact both-ends sentinel pair (ArkType
 *    `number.safe`): JSON numbers are IEEE-754 doubles whose exact integer range is
 *    already ±(2^53 - 1), while all real domain bounds (`minimum: 0`, `maximum: 100`,
 *    one-sided bounds on `type: "number"`, `exclusiveMinimum`, `minLength`, `minItems`,
 *    `pattern`, etc.) are preserved verbatim and enforced at runtime.
 * 2. Empty `required: []` arrays are omitted (no-op in JSON Schema Draft 2020-12; OpenAI
 *    strict mode re-derives `required` from every declared property).
 * 3. `additionalProperties: true` (as well as `false`, schema-valued `additionalProperties`,
 *    and `patternProperties`) is PRESERVED rather than stripped. Unlike T3's standalone
 *    MCP server, Veyyon's Anthropic normalizer (`normalizeAnthropicToolSchema`) defaults
 *    omitted `additionalProperties` to `false`, and OpenAI strict mode (`hasOpenKeyset`)
 *    relies on explicit `additionalProperties: true` to fail open for open maps such as
 *    `resolve.extra`, `yield.result.data`, and `debug.arguments`. Stripping it would
 *    silently close open objects and reject dynamic keys.
 * 4. Duplicate union-branch `description` strings equal to the enclosing union's own
 *    `description` are dropped: ArkType distributes `.describe(d)` onto every union
 *    constituent (`anyOf` / `oneOf`), repeating `d` verbatim on the parent and every
 *    branch. Distinct per-branch descriptions and titles are preserved.
 * 5. Bare nested `anyOf` branches (`{ anyOf: [...] }` with no sibling constraints) are
 *    flattened into the parent `anyOf`, structurally identical `anyOf` branches are
 *    deduplicated, and single-branch `anyOf`/`oneOf` wrappers without schema-defining
 *    sibling keys or conflicting metadata/`$defs` are unwrapped. Nested `oneOf` arrays
 *    are never blindly flattened or deduplicated because XOR is neither associative nor
 *    idempotent when branches overlap.
 * 6. JSON-string fallbacks (`{ type: "string", contentMediaType: "application/json" }`)
 *    are dropped from `anyOf` ONLY when at least one non-null structured branch remains
 *    (and never inside a `not` negation), avoiding double-encoded string arguments
 *    without collapsing required `anyOf: [jsonString, null]` to `{ type: "null" }`.
 * 7. Optional property `null` branches are dropped ONLY on properties absent from their
 *    enclosing object's `required` list when neither inside `not`, nor subject to sibling
 *    requirement combinators (`allOf`, `anyOf`, `oneOf`, `not`, `if`, `then`, `else`,
 *    `dependentRequired`, `dependentSchemas`, `dependencies`), nor declaring
 *    `default: null`, and only when at least one non-null alternative remains.
 * 8. Tagged unions of closed/open-consistent object branches (supporting both ArkType
 *    `{ const: v }` and `{ enum: [v] }` required discriminants with distinct, homogeneous
 *    primitive values, identical tag/branch descriptions & titles, and no unmergeable
 *    object-level constraints) are merged into one object whose tag lists every value
 *    with an explicit scalar `type` and whose `required` lists the tag plus universally
 *    required properties. Properties are accumulated via `Map` and written with own-
 *    property semantics so `constructor`, `toString`, `valueOf`, and `__proto__` never
 *    collide with `Object.prototype`.
 */

import { isRecord } from "@veyyon/utils/type-guards";
import type { Tool } from "../../types";
import type { JsonObject } from "./types";
import { toolWireSchema } from "./wire";

const SAFE_INTEGER_MIN = Number.MIN_SAFE_INTEGER;
const SAFE_INTEGER_MAX = Number.MAX_SAFE_INTEGER;

/** Maximum recursive compaction depth before switching to an iterative cycle-safe clone. */
const MAX_COMPACT_DEPTH = 128;

const SCHEMA_VALUE_KEYS = new Set<string>([
	"additionalProperties",
	"unevaluatedProperties",
	"unevaluatedItems",
	"items",
	"additionalItems",
	"contains",
	"propertyNames",
	"contentSchema",
	"if",
	"then",
	"else",
	"not",
]);

const SCHEMA_MAP_KEYS = new Set<string>([
	"properties",
	"patternProperties",
	"$defs",
	"definitions",
	"dependentSchemas",
]);

const SCHEMA_ARRAY_KEYS = new Set<string>(["anyOf", "oneOf", "allOf", "prefixItems"]);

/**
 * Sibling keywords on an object node (or enclosing conjunctive combinators) that can
 * require properties omitted from the node's own `required` list.
 */
const OBJECT_REQUIREMENT_SIBLING_KEYS = new Set<string>([
	"$ref",
	"$dynamicRef",
	"allOf",
	"anyOf",
	"oneOf",
	"not",
	"if",
	"then",
	"else",
	"dependentRequired",
	"dependentSchemas",
	"dependencies",
]);

/** Subschema keywords whose direct children constrain the SAME target instance conjunctively/conditionally. */
const SAME_INSTANCE_CONJUNCTIVE_KEYS = new Set<string>(["allOf", "if", "then", "else"]);

const SCHEMA_DEFINING_KEYS = new Set<string>([
	"$ref",
	"additionalProperties",
	"allOf",
	"anyOf",
	"const",
	"contains",
	"dependentRequired",
	"dependentSchemas",
	"dependencies",
	"else",
	"enum",
	"exclusiveMaximum",
	"exclusiveMinimum",
	"format",
	"if",
	"items",
	"maxItems",
	"maxLength",
	"maxProperties",
	"maximum",
	"minContains",
	"minItems",
	"minLength",
	"minProperties",
	"minimum",
	"multipleOf",
	"not",
	"oneOf",
	"pattern",
	"patternProperties",
	"prefixItems",
	"properties",
	"propertyNames",
	"required",
	"then",
	"type",
	"unevaluatedItems",
	"unevaluatedProperties",
	"uniqueItems",
]);

const MERGEABLE_TAGGED_BRANCH_KEYS = new Set<string>([
	"type",
	"properties",
	"required",
	"additionalProperties",
	"description",
	"title",
]);

const TAG_LITERAL_ALLOWED_KEYS = new Set<string>(["const", "enum", "type", "description", "title"]);

type TagPrimitiveType = "string" | "number" | "integer" | "boolean";

interface TagLiteral {
	readonly value: string | number | boolean;
	readonly declaredType: string | undefined;
	readonly description: string | undefined;
	readonly title: string | undefined;
}

interface CompactContext {
	readonly activeClones: Map<object, object>;
	readonly cycledNodes: WeakSet<object>;
	readonly cycledResults: WeakSet<object>;
}

function getOwn(obj: JsonObject, key: string): unknown {
	return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function setOwnProperty(target: JsonObject, key: string, value: unknown): void {
	if (key === "__proto__") {
		Object.defineProperty(target, key, {
			value,
			writable: true,
			enumerable: true,
			configurable: true,
		});
		return;
	}
	target[key] = value;
}

function hasAnyOwnKey(obj: JsonObject, keys: ReadonlySet<string>, exceptKey?: string): boolean {
	for (const key of Object.keys(obj)) {
		if (key === exceptKey) continue;
		if (keys.has(key)) return true;
	}
	return false;
}

/**
 * Iterative, cycle-safe deep clone that uses an explicit heap stack so arbitrary
 * nesting depth (20,000+ levels) and cyclic object graphs never throw `RangeError`
 * and never alias references back into the caller's input.
 */
function cloneIterativeSafe(root: unknown): unknown {
	if (typeof root !== "object" || root === null) return root;
	const clones = new Map<object, object>();
	const rootClone: object = Array.isArray(root) ? [] : {};
	clones.set(root, rootClone);
	const stack: Array<{ readonly source: object; readonly target: object }> = [{ source: root, target: rootClone }];

	while (stack.length > 0) {
		const frame = stack.pop()!;
		if (Array.isArray(frame.source)) {
			const targetArr = frame.target as unknown[];
			for (let i = 0; i < frame.source.length; i++) {
				const item: unknown = frame.source[i];
				if (typeof item === "object" && item !== null) {
					let childClone = clones.get(item);
					if (childClone === undefined) {
						childClone = Array.isArray(item) ? [] : {};
						clones.set(item, childClone);
						stack.push({ source: item, target: childClone });
					}
					targetArr[i] = childClone;
				} else {
					targetArr[i] = item;
				}
			}
		} else {
			const sourceObj = frame.source as JsonObject;
			const targetObj = frame.target as JsonObject;
			for (const [key, val] of Object.entries(sourceObj)) {
				if (typeof val === "object" && val !== null) {
					let childClone = clones.get(val);
					if (childClone === undefined) {
						childClone = Array.isArray(val) ? [] : {};
						clones.set(val, childClone);
						stack.push({ source: val, target: childClone });
					}
					setOwnProperty(targetObj, key, childClone);
				} else {
					setOwnProperty(targetObj, key, val);
				}
			}
		}
	}

	return rootClone;
}

/**
 * Cycle-safe, depth-bounded structural JSON equality. Returns `false` conservatively
 * if depth exceeds `MAX_COMPACT_DEPTH` so deeply nested distinct schemas are never
 * falsely collapsed and never overflow the call stack.
 */
function areJsonValuesEqualSafe(
	left: unknown,
	right: unknown,
	depth = 0,
	seenPairs: WeakMap<object, WeakSet<object>> = new WeakMap(),
): boolean {
	if (Object.is(left, right)) return true;
	if (depth > MAX_COMPACT_DEPTH) return false;
	if (typeof left !== "object" || left === null || typeof right !== "object" || right === null) {
		return false;
	}
	if (Array.isArray(left) !== Array.isArray(right)) return false;

	const seenForLeft = seenPairs.get(left);
	if (seenForLeft?.has(right)) return true;
	if (seenForLeft !== undefined) {
		seenForLeft.add(right);
	} else {
		seenPairs.set(left, new WeakSet([right]));
	}

	if (Array.isArray(left) && Array.isArray(right)) {
		if (left.length !== right.length) return false;
		for (let i = 0; i < left.length; i++) {
			if (!areJsonValuesEqualSafe(left[i], right[i], depth + 1, seenPairs)) {
				return false;
			}
		}
		return true;
	}

	if (!isRecord(left) || !isRecord(right)) return false;
	const leftKeys = Object.keys(left);
	const rightKeys = Object.keys(right);
	if (leftKeys.length !== rightKeys.length) return false;
	for (const key of leftKeys) {
		if (!Object.hasOwn(right, key)) return false;
		if (!areJsonValuesEqualSafe(left[key], right[key], depth + 1, seenPairs)) {
			return false;
		}
	}
	return true;
}

function mergeCompatibleEnumSchemasSafe(existing: unknown, incoming: unknown): JsonObject | null {
	if (!isRecord(existing) || !isRecord(incoming)) return null;
	if (!Array.isArray(existing.enum) || !Array.isArray(incoming.enum)) return null;

	const existingKeys = Object.keys(existing).filter(key => key !== "enum");
	const incomingKeys = Object.keys(incoming).filter(key => key !== "enum");
	if (existingKeys.length !== incomingKeys.length) return null;
	for (const key of existingKeys) {
		if (!Object.hasOwn(incoming, key)) return null;
		if (!areJsonValuesEqualSafe(existing[key], incoming[key])) return null;
	}

	const mergedEnum: unknown[] = existing.enum.map(cloneIterativeSafe);
	for (const value of incoming.enum) {
		if (!mergedEnum.some(member => areJsonValuesEqualSafe(member, value))) {
			mergedEnum.push(cloneIterativeSafe(value));
		}
	}
	const out: JsonObject = {};
	for (const [key, val] of Object.entries(existing)) {
		setOwnProperty(out, key, key === "enum" ? mergedEnum : cloneIterativeSafe(val));
	}
	return out;
}

function hasIntegerType(type: unknown): boolean {
	if (type === "integer") return true;
	if (!Array.isArray(type)) return false;
	return type.includes("integer");
}

function hasNumberType(type: unknown): boolean {
	if (type === "number") return true;
	if (!Array.isArray(type)) return false;
	return type.includes("number");
}

function isNullSchema(value: unknown): boolean {
	return isRecord(value) && getOwn(value, "type") === "null" && Object.keys(value).length === 1;
}

function isBareAnyOf(value: unknown): value is JsonObject & { anyOf: unknown[] } {
	return isRecord(value) && Array.isArray(getOwn(value, "anyOf")) && Object.keys(value).length === 1;
}

function isJsonStringFallbackSchema(value: unknown): boolean {
	return (
		isRecord(value) && getOwn(value, "type") === "string" && getOwn(value, "contentMediaType") === "application/json"
	);
}

/**
 * Return `true` only when `value` is an explicit non-null structured object or array
 * schema (without `$ref`/`$dynamicRef`), so JSON-string fallbacks are never pruned
 * against annotated/alternate null representations, `$ref` aliases, or scalar branches.
 */
function isExplicitStructuredNonNullSchema(value: unknown): boolean {
	if (!isRecord(value)) return false;
	if (Object.hasOwn(value, "$ref") || Object.hasOwn(value, "$dynamicRef")) return false;
	if (getOwn(value, "nullable") === true) return false;
	const rawType = getOwn(value, "type");
	if (rawType === "object" || rawType === "array") {
		return true;
	}
	if (Array.isArray(rawType)) {
		return rawType.length > 0 && rawType.every(entry => entry === "object" || entry === "array");
	}
	if (rawType !== undefined) {
		return false;
	}
	if (Object.hasOwn(value, "const") || Object.hasOwn(value, "enum")) {
		return false;
	}
	return (
		isRecord(getOwn(value, "properties")) ||
		getOwn(value, "items") !== undefined ||
		Array.isArray(getOwn(value, "prefixItems"))
	);
}

function hasSchemaDefiningSibling(node: JsonObject, ignoreKey?: string): boolean {
	for (const key of Object.keys(node)) {
		if (key === ignoreKey) continue;
		if (SCHEMA_DEFINING_KEYS.has(key)) return true;
	}
	return false;
}

function stripDuplicateBranchDescription(
	branch: unknown,
	parentDescription: string | undefined,
	cycledResults: WeakSet<object>,
): unknown {
	if (parentDescription === undefined || !isRecord(branch) || cycledResults.has(branch)) return branch;
	if (getOwn(branch, "description") !== parentDescription) return branch;
	const copy: JsonObject = {};
	for (const [key, value] of Object.entries(branch)) {
		if (key === "description") continue;
		setOwnProperty(copy, key, value);
	}
	return copy;
}

function deduplicateBranches(branches: readonly unknown[]): unknown[] {
	const unique: unknown[] = [];
	for (const branch of branches) {
		if (!unique.some(seen => areJsonValuesEqualSafe(seen, branch))) {
			unique.push(branch);
		}
	}
	return unique;
}

function extractTagLiteral(property: unknown): TagLiteral | undefined {
	if (!isRecord(property)) return undefined;
	for (const key of Object.keys(property)) {
		if (!TAG_LITERAL_ALLOWED_KEYS.has(key)) {
			return undefined;
		}
	}
	const hasConst = Object.hasOwn(property, "const");
	const rawEnum = getOwn(property, "enum");
	const hasEnum = Array.isArray(rawEnum);
	if (hasConst === hasEnum) return undefined;

	let rawValue: unknown;
	if (hasConst) {
		rawValue = getOwn(property, "const");
	} else {
		const enumValues = rawEnum as unknown[];
		if (enumValues.length !== 1) return undefined;
		rawValue = enumValues[0];
	}

	if (typeof rawValue !== "string" && typeof rawValue !== "number" && typeof rawValue !== "boolean") {
		return undefined;
	}
	if (typeof rawValue === "number" && !Number.isFinite(rawValue)) {
		return undefined;
	}

	const rawType = getOwn(property, "type");
	const declaredType = typeof rawType === "string" ? rawType : undefined;
	if (rawType !== undefined && declaredType === undefined) return undefined;
	if (declaredType !== undefined && !literalMatchesDeclaredType(rawValue, declaredType)) {
		return undefined;
	}

	const rawDescription = getOwn(property, "description");
	const description = typeof rawDescription === "string" ? rawDescription : undefined;
	if (rawDescription !== undefined && description === undefined) return undefined;

	const rawTitle = getOwn(property, "title");
	const title = typeof rawTitle === "string" ? rawTitle : undefined;
	if (rawTitle !== undefined && title === undefined) return undefined;

	return { value: rawValue, declaredType, description, title };
}

function literalMatchesDeclaredType(value: string | number | boolean, declaredType: string): boolean {
	switch (declaredType) {
		case "string":
			return typeof value === "string";
		case "boolean":
			return typeof value === "boolean";
		case "number":
			return typeof value === "number";
		case "integer":
			return typeof value === "number" && Number.isInteger(value);
		default:
			return false;
	}
}

function resolveHomogeneousTagType(literals: readonly TagLiteral[]): TagPrimitiveType | undefined {
	if (literals.length === 0) return undefined;
	const firstKind = typeof literals[0]!.value;
	if (firstKind === "string") {
		return literals.every(lit => typeof lit.value === "string") ? "string" : undefined;
	}
	if (firstKind === "boolean") {
		return literals.every(lit => typeof lit.value === "boolean") ? "boolean" : undefined;
	}
	if (firstKind === "number") {
		if (!literals.every(lit => typeof lit.value === "number")) return undefined;
		const allIntegers = literals.every(lit => typeof lit.value === "number" && Number.isInteger(lit.value));
		const anyDeclaredInteger = literals.some(lit => lit.declaredType === "integer");
		const allCompatibleWithInteger = literals.every(
			lit => lit.declaredType === undefined || lit.declaredType === "integer",
		);
		return allIntegers && anyDeclaredInteger && allCompatibleWithInteger ? "integer" : "number";
	}
	return undefined;
}

function isMergeableObjectBranch(branch: unknown): branch is JsonObject & { properties: JsonObject } {
	if (!isRecord(branch) || getOwn(branch, "type") !== "object" || !isRecord(getOwn(branch, "properties"))) {
		return false;
	}
	for (const key of Object.keys(branch)) {
		if (!MERGEABLE_TAGGED_BRANCH_KEYS.has(key)) {
			return false;
		}
	}
	const addProps = getOwn(branch, "additionalProperties");
	if (addProps !== undefined && typeof addProps !== "boolean") {
		return false;
	}
	return true;
}

function haveCompatibleBranchAnnotations(objects: ReadonlyArray<JsonObject>): boolean {
	const firstDesc = getOwn(objects[0]!, "description");
	const firstTitle = getOwn(objects[0]!, "title");
	return objects.every(
		object => getOwn(object, "description") === firstDesc && getOwn(object, "title") === firstTitle,
	);
}

function mergeBranchPropertySchema(existing: unknown, incoming: unknown): unknown {
	if (areJsonValuesEqualSafe(existing, incoming)) return existing;
	const mergedEnum = mergeCompatibleEnumSchemasSafe(existing, incoming);
	if (mergedEnum !== null) return mergedEnum;

	const leftOptions = isBareAnyOf(existing) ? existing.anyOf : [existing];
	const rightOptions = isBareAnyOf(incoming) ? incoming.anyOf : [incoming];
	const combined = deduplicateBranches([...leftOptions, ...rightOptions]);
	return combined.length === 1 ? combined[0] : { anyOf: combined };
}

/**
 * Merge a tagged union of plain object branches into one object schema whose
 * discriminant tag lists every literal value with an explicit scalar `type`.
 *
 * Returns `undefined` whenever merging would drop a branch constraint, erase
 * distinct tag or branch descriptions/titles, alter `additionalProperties`
 * semantics, or emit a mixed-type enum that strict providers reject.
 */
function mergeTaggedObjects(branches: readonly unknown[]): JsonObject | undefined {
	if (branches.length < 2) return undefined;
	const objects: Array<JsonObject & { properties: JsonObject }> = [];
	for (const branch of branches) {
		if (!isMergeableObjectBranch(branch)) return undefined;
		objects.push(branch);
	}

	const firstAdditionalProperties = getOwn(objects[0]!, "additionalProperties");
	if (!objects.every(object => getOwn(object, "additionalProperties") === firstAdditionalProperties)) {
		return undefined;
	}
	if (!haveCompatibleBranchAnnotations(objects)) {
		return undefined;
	}

	const requiredSets = objects.map(object => {
		const req = getOwn(object, "required");
		return Array.isArray(req)
			? new Set(req.filter((entry): entry is string => typeof entry === "string"))
			: new Set<string>();
	});

	let chosenTag: string | undefined;
	let chosenLiterals: TagLiteral[] | undefined;
	let chosenTagType: TagPrimitiveType | undefined;

	for (const key of Object.keys(objects[0]!.properties)) {
		if (!requiredSets.every(req => req.has(key))) continue;
		const literals: TagLiteral[] = [];
		let valid = true;
		for (const object of objects) {
			const lit = extractTagLiteral(getOwn(object.properties, key));
			if (lit === undefined) {
				valid = false;
				break;
			}
			literals.push(lit);
		}
		if (!valid) continue;
		const firstTagDesc = literals[0]!.description;
		const firstTagTitle = literals[0]!.title;
		if (!literals.every(lit => lit.description === firstTagDesc && lit.title === firstTagTitle)) {
			continue;
		}
		const distinctValues = deduplicateBranches(literals.map(lit => lit.value));
		if (distinctValues.length !== literals.length) continue;
		const tagType = resolveHomogeneousTagType(literals);
		if (tagType === undefined) continue;

		chosenTag = key;
		chosenLiterals = literals;
		chosenTagType = tagType;
		break;
	}

	if (chosenTag === undefined || chosenLiterals === undefined || chosenTagType === undefined) {
		return undefined;
	}

	const tagSchema: JsonObject = {
		type: chosenTagType,
		enum: chosenLiterals.map(lit => lit.value),
	};
	const firstTagDesc = chosenLiterals[0]!.description;
	if (firstTagDesc !== undefined) {
		tagSchema.description = firstTagDesc;
	}
	const firstTagTitle = chosenLiterals[0]!.title;
	if (firstTagTitle !== undefined) {
		tagSchema.title = firstTagTitle;
	}

	const mergedProps = new Map<string, unknown>();
	mergedProps.set(chosenTag, tagSchema);
	for (const object of objects) {
		for (const [name, propertySchema] of Object.entries(object.properties)) {
			if (name === chosenTag) continue;
			const hasExisting = mergedProps.has(name);
			mergedProps.set(
				name,
				hasExisting ? mergeBranchPropertySchema(mergedProps.get(name), propertySchema) : propertySchema,
			);
		}
	}

	const properties: JsonObject = {};
	for (const [name, propertySchema] of mergedProps.entries()) {
		setOwnProperty(properties, name, propertySchema);
	}

	const rawFirstRequired = getOwn(objects[0]!, "required");
	const firstRequired = Array.isArray(rawFirstRequired)
		? rawFirstRequired.filter((entry): entry is string => typeof entry === "string")
		: [];
	const requiredByAll = firstRequired.filter(
		name => name !== chosenTag && requiredSets.slice(1).every(req => req.has(name)),
	);

	const merged: JsonObject = {
		type: "object",
		properties,
		required: [chosenTag, ...requiredByAll],
	};
	if (typeof firstAdditionalProperties === "boolean") {
		merged.additionalProperties = firstAdditionalProperties;
	}
	const firstDesc = getOwn(objects[0]!, "description");
	if (typeof firstDesc === "string") {
		merged.description = firstDesc;
	}
	const firstTitle = getOwn(objects[0]!, "title");
	if (typeof firstTitle === "string") {
		merged.title = firstTitle;
	}
	return merged;
}

function hasNullDefault(node: JsonObject): boolean {
	return Object.hasOwn(node, "default") && node.default === null;
}

function compactOptionalNullScalar(result: JsonObject): void {
	if (hasNullDefault(result)) return;
	if (Object.hasOwn(result, "const") && result.const === null) return;
	const rawEnum = getOwn(result, "enum");
	if (Array.isArray(rawEnum)) {
		const nonNullEnum = rawEnum.filter(entry => entry !== null);
		if (nonNullEnum.length === 0) return;
	}
	const rawType = getOwn(result, "type");
	if (Array.isArray(rawType) && rawType.includes("null")) {
		const nonNullTypes = rawType.filter(entry => entry !== "null");
		if (nonNullTypes.length > 0) {
			result.type = nonNullTypes.length === 1 ? nonNullTypes[0] : nonNullTypes;
			stripNullFromEnum(result);
		}
	}
	if (getOwn(result, "nullable") === true && getOwn(result, "type") !== "null") {
		delete result.nullable;
		stripNullFromEnum(result);
	}
}

function stripNullFromEnum(result: JsonObject): void {
	const rawEnum = getOwn(result, "enum");
	if (!Array.isArray(rawEnum) || !rawEnum.includes(null)) return;
	const nonNullValues = rawEnum.filter(entry => entry !== null);
	if (nonNullValues.length > 0) {
		result.enum = nonNullValues;
	}
}

function tryCollapseBareConstBranches(
	branches: readonly unknown[],
	rejectDuplicateValues: boolean,
): JsonObject | undefined {
	if (branches.length < 2) return undefined;
	const literals: TagLiteral[] = [];
	const seenValues: Array<string | number | boolean> = [];
	for (const branch of branches) {
		if (!isRecord(branch) || !Object.hasOwn(branch, "const")) return undefined;
		const lit = extractTagLiteral(branch);
		if (lit === undefined) return undefined;
		if (seenValues.some(seen => seen === lit.value)) {
			if (rejectDuplicateValues) return undefined;
		} else {
			seenValues.push(lit.value);
		}
		literals.push(lit);
	}
	const firstDesc = literals[0]!.description;
	const firstTitle = literals[0]!.title;
	if (!literals.every(lit => lit.description === firstDesc && lit.title === firstTitle)) return undefined;
	const scalarType = resolveHomogeneousTagType(literals);
	if (scalarType === undefined) return undefined;
	const merged: JsonObject = {
		type: scalarType,
		enum: seenValues,
	};
	if (firstDesc !== undefined) {
		merged.description = firstDesc;
	}
	if (firstTitle !== undefined) {
		merged.title = firstTitle;
	}
	return merged;
}

function tryCollapseTaggedUnionWithOptionalRequiredNull(
	branches: readonly unknown[],
	rejectDuplicateConstValues: boolean,
): { readonly merged: JsonObject; readonly hadNull: boolean } | undefined {
	const direct = mergeTaggedObjects(branches) ?? tryCollapseBareConstBranches(branches, rejectDuplicateConstValues);
	if (direct !== undefined) {
		return { merged: direct, hadNull: false };
	}
	const nullBranches = branches.filter(isNullSchema);
	if (nullBranches.length !== 1) return undefined;
	const nonNullBranches = branches.filter(branch => !isNullSchema(branch));
	const mergedNonNull =
		mergeTaggedObjects(nonNullBranches) ?? tryCollapseBareConstBranches(nonNullBranches, rejectDuplicateConstValues);
	if (mergedNonNull === undefined) return undefined;
	return { merged: mergedNonNull, hadNull: true };
}

/**
 * Merge an unwrapped inner branch with the enclosing union's non-constraining sibling
 * keys (`rest`) ONLY when no inner key would be clobbered. Disjoint `$defs`/`definitions`
 * maps are merged; any conflicting metadata (such as distinct outer and inner
 * `description` or `title`) or colliding definition refuses the unwrap.
 */
function tryMergeUnwrappedSchema(
	inner: JsonObject,
	rest: JsonObject,
	cycledResults: WeakSet<object>,
): JsonObject | undefined {
	const restEntries = Object.entries(rest);
	if (restEntries.length === 0) {
		return inner;
	}
	if (cycledResults.has(inner)) {
		return undefined;
	}
	const merged: JsonObject = {};
	for (const [key, value] of Object.entries(inner)) {
		setOwnProperty(merged, key, value);
	}
	for (const [key, restValue] of restEntries) {
		if (!Object.hasOwn(merged, key)) {
			setOwnProperty(merged, key, restValue);
			continue;
		}
		const innerValue = merged[key];
		if (areJsonValuesEqualSafe(innerValue, restValue)) {
			continue;
		}
		if ((key === "$defs" || key === "definitions") && isRecord(innerValue) && isRecord(restValue)) {
			const combinedDefs: JsonObject = {};
			for (const [defName, defSchema] of Object.entries(innerValue)) {
				setOwnProperty(combinedDefs, defName, defSchema);
			}
			for (const [defName, defSchema] of Object.entries(restValue)) {
				if (Object.hasOwn(combinedDefs, defName) && !areJsonValuesEqualSafe(combinedDefs[defName], defSchema)) {
					return undefined;
				}
				setOwnProperty(combinedDefs, defName, defSchema);
			}
			setOwnProperty(merged, key, combinedDefs);
			continue;
		}
		return undefined;
	}
	return merged;
}

function compactUnionKeyword(
	result: JsonObject,
	key: "anyOf" | "oneOf",
	optional: boolean,
	inNegation: boolean,
	cycledResults: WeakSet<object>,
): JsonObject {
	const rawBranches = getOwn(result, key);
	if (!Array.isArray(rawBranches)) return result;

	const rawParentDesc = getOwn(result, "description");
	const parentDescription = typeof rawParentDesc === "string" ? rawParentDesc : undefined;

	let branches = rawBranches.map(branch => stripDuplicateBranchDescription(branch, parentDescription, cycledResults));
	if (key === "anyOf") {
		branches = flattenBareAnyOfBranches(branches, parentDescription, 0, new WeakSet<object>(), cycledResults);
	}

	const canStripOptionalNull = optional && !inNegation && !hasNullDefault(result);
	if (canStripOptionalNull) {
		const withoutNull = branches.filter(branch => !isNullSchema(branch));
		if (withoutNull.length > 0) {
			branches = withoutNull;
		}
	}

	if (key === "anyOf" && !inNegation) {
		const withoutJsonString = branches.filter(branch => !isJsonStringFallbackSchema(branch));
		// Prune JSON-string fallbacks only when at least one explicit non-null structured branch remains.
		if (withoutJsonString.some(isExplicitStructuredNonNullSchema)) {
			branches = withoutJsonString;
		}
	}

	// Only `anyOf` is idempotent; duplicate `oneOf` branches change XOR semantics.
	if (key === "anyOf") {
		branches = deduplicateBranches(branches);
	}

	const rest: JsonObject = {};
	for (const [restKey, restVal] of Object.entries(result)) {
		if (restKey === key) continue;
		setOwnProperty(rest, restKey, restVal);
	}
	const hasSiblingConstraints = hasSchemaDefiningSibling(rest);

	if (!hasSiblingConstraints) {
		if (branches.length === 1 && isRecord(branches[0])) {
			const unwrapped = tryMergeUnwrappedSchema(branches[0], rest, cycledResults);
			if (unwrapped !== undefined) return unwrapped;
		}
		if (!inNegation) {
			const tagged = tryCollapseTaggedUnionWithOptionalRequiredNull(branches, key === "oneOf");
			if (tagged !== undefined) {
				if (!tagged.hadNull) {
					const unwrapped = tryMergeUnwrappedSchema(tagged.merged, rest, cycledResults);
					if (unwrapped !== undefined) return unwrapped;
				} else {
					const out: JsonObject = {};
					for (const [k, v] of Object.entries(rest)) setOwnProperty(out, k, v);
					setOwnProperty(out, key, [tagged.merged, { type: "null" }]);
					return out;
				}
			}
		}
	}

	const out: JsonObject = {};
	for (const [k, v] of Object.entries(rest)) setOwnProperty(out, k, v);
	setOwnProperty(out, key, branches);
	return out;
}

function flattenBareAnyOfBranches(
	branches: readonly unknown[],
	parentDescription: string | undefined,
	depth: number,
	visited: WeakSet<object>,
	cycledResults: WeakSet<object>,
): unknown[] {
	if (depth > MAX_COMPACT_DEPTH) return [...branches];
	const flattened: unknown[] = [];
	for (const branch of branches) {
		const cleaned = stripDuplicateBranchDescription(branch, parentDescription, cycledResults);
		if (isBareAnyOf(cleaned) && !visited.has(cleaned)) {
			visited.add(cleaned);
			try {
				flattened.push(
					...flattenBareAnyOfBranches(cleaned.anyOf, parentDescription, depth + 1, visited, cycledResults),
				);
			} finally {
				visited.delete(cleaned);
			}
		} else {
			flattened.push(cleaned);
		}
	}
	return flattened;
}

function compactNode(
	node: unknown,
	optional: boolean,
	inNegation: boolean,
	mayBeRequiredElsewhere: boolean,
	depth: number,
	ctx: CompactContext,
): unknown {
	if (typeof node !== "object" || node === null) return node;

	const activeClone = ctx.activeClones.get(node);
	if (activeClone !== undefined) {
		ctx.cycledNodes.add(node);
		return activeClone;
	}
	if (depth >= MAX_COMPACT_DEPTH) {
		return cloneIterativeSafe(node);
	}

	if (Array.isArray(node)) {
		const nextArr: unknown[] = [];
		ctx.activeClones.set(node, nextArr);
		try {
			for (let i = 0; i < node.length; i++) {
				nextArr.push(compactNode(node[i], false, inNegation, mayBeRequiredElsewhere, depth + 1, ctx));
			}
			return nextArr;
		} finally {
			ctx.activeClones.delete(node);
		}
	}

	if (!isRecord(node)) return node;

	const result: JsonObject = {};
	ctx.activeClones.set(node, result);
	try {
		const rawRequired = getOwn(node, "required");
		const requiredSet = new Set(
			Array.isArray(rawRequired) ? rawRequired.filter((entry): entry is string => typeof entry === "string") : [],
		);
		const nodeType = getOwn(node, "type");
		const integerType = hasIntegerType(nodeType);
		const numberSentinelPair =
			!integerType &&
			hasNumberType(nodeType) &&
			getOwn(node, "minimum") === SAFE_INTEGER_MIN &&
			getOwn(node, "maximum") === SAFE_INTEGER_MAX;
		const nodeMayBeRequiredElsewhere = mayBeRequiredElsewhere || hasAnyOwnKey(node, OBJECT_REQUIREMENT_SIBLING_KEYS);
		const canDropOptionalNullOnProps = !inNegation && !nodeMayBeRequiredElsewhere;

		for (const [key, value] of Object.entries(node)) {
			if ((integerType || numberSentinelPair) && key === "minimum" && value === SAFE_INTEGER_MIN) continue;
			if ((integerType || numberSentinelPair) && key === "maximum" && value === SAFE_INTEGER_MAX) continue;
			if (key === "required" && Array.isArray(value) && value.length === 0) continue;

			if (key === "properties" && isRecord(value)) {
				const nextProps: JsonObject = {};
				for (const [propName, propSchema] of Object.entries(value)) {
					const propOptional = canDropOptionalNullOnProps && !requiredSet.has(propName);
					setOwnProperty(
						nextProps,
						propName,
						compactNode(propSchema, propOptional, inNegation, nodeMayBeRequiredElsewhere, depth + 1, ctx),
					);
				}
				setOwnProperty(result, key, nextProps);
			} else if (SCHEMA_MAP_KEYS.has(key) && isRecord(value)) {
				const nextMap: JsonObject = {};
				const mapMayBeRequiredElsewhere =
					nodeMayBeRequiredElsewhere || key === "dependentSchemas" || key === "$defs" || key === "definitions";
				for (const [entryName, entrySchema] of Object.entries(value)) {
					setOwnProperty(
						nextMap,
						entryName,
						compactNode(entrySchema, false, inNegation, mapMayBeRequiredElsewhere, depth + 1, ctx),
					);
				}
				setOwnProperty(result, key, nextMap);
			} else if (key === "dependencies" && isRecord(value)) {
				const nextDeps: JsonObject = {};
				for (const [entryName, entryVal] of Object.entries(value)) {
					if (isRecord(entryVal)) {
						setOwnProperty(nextDeps, entryName, compactNode(entryVal, false, inNegation, true, depth + 1, ctx));
					} else {
						setOwnProperty(nextDeps, entryName, cloneIterativeSafe(entryVal));
					}
				}
				setOwnProperty(result, key, nextDeps);
			} else if (SCHEMA_ARRAY_KEYS.has(key) && Array.isArray(value)) {
				const childMayBeRequiredElsewhere =
					key === "allOf"
						? true
						: key === "anyOf" || key === "oneOf"
							? mayBeRequiredElsewhere || hasAnyOwnKey(node, OBJECT_REQUIREMENT_SIBLING_KEYS, key)
							: nodeMayBeRequiredElsewhere;
				const nextArray = value.map(entry =>
					compactNode(entry, false, inNegation, childMayBeRequiredElsewhere, depth + 1, ctx),
				);
				setOwnProperty(result, key, nextArray);
			} else if (SCHEMA_VALUE_KEYS.has(key)) {
				const childNegation = inNegation || key === "not";
				const childMayBeRequiredElsewhere = nodeMayBeRequiredElsewhere || SAME_INSTANCE_CONJUNCTIVE_KEYS.has(key);
				setOwnProperty(
					result,
					key,
					compactNode(value, false, childNegation, childMayBeRequiredElsewhere, depth + 1, ctx),
				);
			} else {
				// Data-bearing keywords (`default`, `const`, `enum`, `examples`, `required`,
				// `type` arrays) are cloned without descending into instance values as schemas.
				setOwnProperty(result, key, cloneIterativeSafe(value));
			}
		}

		// Preserve object identity for nodes that participate in a self-referential cycle.
		if (ctx.cycledNodes.has(node)) {
			ctx.cycledResults.add(result);
			return result;
		}

		let finalResult = result;
		if (Array.isArray(getOwn(finalResult, "anyOf"))) {
			finalResult = compactUnionKeyword(finalResult, "anyOf", optional, inNegation, ctx.cycledResults);
		}
		if (Array.isArray(getOwn(finalResult, "oneOf"))) {
			finalResult = compactUnionKeyword(finalResult, "oneOf", optional, inNegation, ctx.cycledResults);
		}
		if (optional && !inNegation) {
			compactOptionalNullScalar(finalResult);
		}

		return finalResult;
	} finally {
		ctx.activeClones.delete(node);
	}
}

/**
 * Compact a JSON Schema for model advertisement without mutating the input or
 * weakening runtime validation.
 */
export function compactAdvertisedSchema(schema: Record<string, unknown>): Record<string, unknown> {
	const ctx: CompactContext = {
		activeClones: new Map<object, object>(),
		cycledNodes: new WeakSet<object>(),
		cycledResults: new WeakSet<object>(),
	};
	const compacted = compactNode(schema, false, false, false, 0, ctx);
	return isRecord(compacted) ? compacted : (cloneIterativeSafe(schema) as Record<string, unknown>);
}

/**
 * Return the compacted advertised JSON Schema for `tool`, computed from its wire
 * schema without mutating `tool` or its cached wire form.
 */
export function compactAdvertisedToolSchema(tool: Tool): Record<string, unknown> {
	return compactAdvertisedSchema(toolWireSchema(tool));
}
