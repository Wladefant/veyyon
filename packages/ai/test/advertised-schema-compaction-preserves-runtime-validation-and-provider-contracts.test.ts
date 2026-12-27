/**
 * WHY THIS SUITE EXISTS.
 *
 * Advertised-schema compaction trims JSON Schema boilerplate before sending tool
 * definitions to models while keeping full runtime argument decoding intact. A naive
 * port of T3's `advertisedJsonSchema` breaks Veyyon in three concrete ways:
 *   1. Stripping `additionalProperties: true` silently closes open maps (`resolve.extra`,
 *      `yield.result.data`, `debug.arguments`) because Veyyon's Anthropic normalizer
 *      defaults omitted `additionalProperties` to `false` and OpenAI strict mode relies
 *      on explicit `additionalProperties: true` to fail open.
 *   2. Missing Veyyon's `wire.ts` shapes (`type: ["string", "null"]`, nullable `enum`
 *      arrays containing `null`, ArkType `{ const: v }` tagged discriminants, and
 *      ArkType's distributed union `description` copies) either fails to compact or
 *      leaves `enum`-vs-`type` contradictions that strict providers reject with HTTP 400.
 *   3. Mutating the cached wire schema or weakening `tool.parameters` would weaken
 *      runtime decoding for cross-branch combinations, required nulls, bounds, and
 *      unknown fields.
 *
 * THE CLASS CLOSED: pure JSON compaction parity across ArkType, Zod, and raw JSON
 * Schema inputs; preservation of required nulls, domain bounds, unknown-field contracts,
 * unmergeable object constraints, and full runtime validation; acceptance across every
 * production provider adapter (OpenAI strict, OpenAI Responses, Anthropic, Google, CCA);
 * and proof that the default `toolWireSchema` incumbent path stays unchanged.
 *
 * GAP LEFT: live failure-replay model scoring against the frozen 100-case tool-failure
 * corpus (#695) is out of scope for unit tests and remains the prerequisite before
 * enabling compaction on the default provider wire path.
 */

import { describe, expect, it } from "bun:test";
import {
	buildAnthropicToolSchemaPlans,
	normalizeAnthropicToolSchema,
} from "@veyyon/ai/providers/anthropic-tool-schema";
import type { Tool, ToolCall } from "@veyyon/ai/types";
import * as schemaBarrel from "@veyyon/ai/utils/schema";
import {
	adaptSchemaForStrict,
	findStrictToolSchemaViolation,
	isValidJsonSchema,
	normalizeSchemaForCCA,
	normalizeSchemaForGoogle,
	normalizeSchemaForOpenAIResponses,
	toolWireSchema,
} from "@veyyon/ai/utils/schema";
import { compactAdvertisedSchema, compactAdvertisedToolSchema } from "@veyyon/ai/utils/schema/advertised";
import { type } from "@veyyon/ai/utils/schema/arktype";
import "@veyyon/ai/utils/schema/zod-core";
import { validateToolArguments } from "@veyyon/ai/utils/validation";
import { z } from "zod/v4";

function makeTool(name: string, parameters: Tool["parameters"], description = "test tool"): Tool {
	return { name, description, parameters };
}

function makeCall(name: string, args: Record<string, unknown>): ToolCall {
	return { type: "toolCall", id: `call-${name}`, name, arguments: args };
}

function assertAllProvidersAccept(
	name: string,
	schema: Record<string, unknown>,
	expectedOpenAiStrict: boolean,
): {
	openaiStrict: { schema: Record<string, unknown>; strict: boolean };
	openaiResponses: Record<string, unknown>;
	anthropic: Record<string, unknown>;
	google: Record<string, unknown>;
	cca: Record<string, unknown>;
} {
	expect(isValidJsonSchema(schema)).toBe(true);

	const openaiStrict = adaptSchemaForStrict(schema, true);
	expect(openaiStrict.strict).toBe(expectedOpenAiStrict);
	expect(isValidJsonSchema(openaiStrict.schema)).toBe(true);
	if (openaiStrict.strict) {
		expect(findStrictToolSchemaViolation(openaiStrict.schema)).toBeNull();
	}

	const openaiResponses = normalizeSchemaForOpenAIResponses(schema) as Record<string, unknown>;
	expect(isValidJsonSchema(openaiResponses)).toBe(true);

	const anthropic = normalizeAnthropicToolSchema(schema) as Record<string, unknown>;
	expect(isValidJsonSchema(anthropic)).toBe(true);

	const google = normalizeSchemaForGoogle(schema) as Record<string, unknown>;
	expect(isValidJsonSchema(google)).toBe(true);

	const cca = normalizeSchemaForCCA(schema) as Record<string, unknown>;
	expect(isValidJsonSchema(cca)).toBe(true);

	const plans = buildAnthropicToolSchemaPlans([{ name, description: "tool", parameters: schema }]);
	expect(plans).toHaveLength(1);
	expect(isValidJsonSchema(plans[0]!.inputSchema as unknown as Record<string, unknown>)).toBe(true);

	return { openaiStrict, openaiResponses, anthropic, google, cca };
}

describe("compactAdvertisedSchema — required vs optional null", () => {
	it("drops null on optional ArkType fields while keeping null on required fields", () => {
		const params = type({
			"threadId?": "string | null",
			beforeRunId: "string | null",
			"mode?": type("'fast' | 'slow' | null"),
			requiredMode: type("'fast' | 'slow' | null"),
			"onlyNull?": "null",
		});
		const tool = makeTool("null-contract", params);
		const wire = toolWireSchema(tool);
		const wireBefore = structuredClone(wire);

		const compacted = compactAdvertisedToolSchema(tool);
		// Pure transform: never mutates the cached wire schema.
		expect(wire).toEqual(wireBefore);

		const props = compacted.properties as Record<string, Record<string, unknown>>;
		expect(props.threadId).toEqual({ type: "string" });
		expect(props.beforeRunId).toEqual({ type: ["string", "null"] });
		expect(props.mode).toEqual({ type: "string", enum: ["fast", "slow"] });
		expect(props.requiredMode).toEqual({
			anyOf: [{ type: "string", enum: ["fast", "slow"] }, { type: "null" }],
		});
		// A null-only optional property cannot drop its only type.
		expect(props.onlyNull).toEqual({ type: "null" });
		expect(compacted.required).toEqual(["beforeRunId", "requiredMode"]);

		assertAllProvidersAccept("bash", compacted, true);
	});

	it("drops null inside optional anyOf/oneOf, nested nullable wrappers, and nullable: true without contradicting enum/const", () => {
		const raw: Record<string, unknown> = {
			type: "object",
			properties: {
				optAnyOf: { anyOf: [{ type: "string" }, { type: "null" }], description: "optional string" },
				optOneOf: { oneOf: [{ type: "integer" }, { type: "null" }] },
				optNested: { anyOf: [{ type: ["string", "null"] }, { type: "null" }] },
				optNullableFlag: { type: "string", nullable: true, enum: ["a", "b", null] },
				optNullOnlyEnum: { type: ["string", "null"], enum: [null] },
				optConstNull: { type: ["string", "null"], const: null },
				reqAnyOf: { anyOf: [{ type: "string" }, { type: "null" }] },
				reqNullableFlag: { type: "string", nullable: true },
				itemsWithNull: { type: "array", items: { anyOf: [{ type: "string" }, { type: "null" }] } },
			},
			required: ["reqAnyOf", "reqNullableFlag"],
			additionalProperties: false,
		};

		const compacted = compactAdvertisedSchema(raw);
		const props = compacted.properties as Record<string, Record<string, unknown>>;

		expect(props.optAnyOf).toEqual({ type: "string", description: "optional string" });
		expect(props.optOneOf).toEqual({ type: "integer" });
		expect(props.optNested).toEqual({ type: "string" });
		expect(props.optNullableFlag).toEqual({ type: "string", enum: ["a", "b"] });
		// Never strip null when doing so leaves enum: [null] or const: null contradicting type.
		expect(props.optNullOnlyEnum).toEqual({ type: ["string", "null"], enum: [null] });
		expect(props.optConstNull).toEqual({ type: ["string", "null"], const: null });
		// Required fields and array item schemas retain null.
		expect(props.reqAnyOf).toEqual({ anyOf: [{ type: "string" }, { type: "null" }] });
		expect(props.reqNullableFlag).toEqual({ type: "string", nullable: true });
		expect(props.itemsWithNull).toEqual({
			type: "array",
			items: { anyOf: [{ type: "string" }, { type: "null" }] },
		});
		expect(findStrictToolSchemaViolation(compacted)).toBeNull();
	});
});

describe("compactAdvertisedSchema — bounds and data-bearing keywords", () => {
	it("strips safe-integer sentinel bounds while preserving every real domain bound", () => {
		const params = type({
			"safe?": "number.safe",
			"positiveInt?": "number.integer >= 1",
			"boundedInt?": "1 <= number.integer <= 100",
			"exclusive?": "number > 0",
			"nonEmpty?": "string >= 1",
		});
		const tool = makeTool("bounds-contract", params);
		const wire = toolWireSchema(tool);
		const wireProps = wire.properties as Record<string, Record<string, unknown>>;
		// Confirm ArkType emits safe-integer sentinels on `number.safe` in the uncompacted wire.
		expect(wireProps.safe!.minimum).toBe(Number.MIN_SAFE_INTEGER);
		expect(wireProps.safe!.maximum).toBe(Number.MAX_SAFE_INTEGER);

		const compacted = compactAdvertisedToolSchema(tool);
		const props = compacted.properties as Record<string, Record<string, unknown>>;

		expect(props.safe).toEqual({ type: "number" });
		expect(props.positiveInt).toEqual({ type: "integer", minimum: 1 });
		expect(props.boundedInt).toEqual({ type: "integer", minimum: 1, maximum: 100 });
		expect(props.exclusive).toEqual({ type: "number", exclusiveMinimum: 0 });
		expect(props.nonEmpty).toEqual({ type: "string", minLength: 1 });

		assertAllProvidersAccept("edit", compacted, true);
	});

	it("strips raw JSON Schema safe-integer bounds on integer nodes without touching defaults, examples, or real bounds", () => {
		const raw: Record<string, unknown> = {
			type: "object",
			properties: {
				limit: {
					type: "integer",
					minimum: Number.MIN_SAFE_INTEGER,
					maximum: Number.MAX_SAFE_INTEGER,
					description: "max rows",
				},
				halfBounded: {
					type: "integer",
					minimum: 0,
					maximum: Number.MAX_SAFE_INTEGER,
				},
				payload: {
					type: "object",
					properties: {
						minimum: { type: "integer", minimum: 1, maximum: 10 },
					},
					required: [],
					default: { minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER },
					examples: [{ minimum: Number.MIN_SAFE_INTEGER }],
					additionalProperties: false,
				},
			},
			required: ["limit"],
			additionalProperties: false,
		};

		const compacted = compactAdvertisedSchema(raw);
		const props = compacted.properties as Record<string, Record<string, unknown>>;

		expect(props.limit).toEqual({ type: "integer", description: "max rows" });
		expect(props.halfBounded).toEqual({ type: "integer", minimum: 0 });
		// Property literally named "minimum" keeps its domain bounds; default/examples stay untouched; required: [] dropped.
		expect(props.payload).toEqual({
			type: "object",
			properties: { minimum: { type: "integer", minimum: 1, maximum: 10 } },
			default: { minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER },
			examples: [{ minimum: Number.MIN_SAFE_INTEGER }],
			additionalProperties: false,
		});

		assertAllProvidersAccept("search", compacted, true);
	});
});

describe("compactAdvertisedSchema — nested unions, ArkType descriptions, and JSON-string fallbacks", () => {
	it("flattens bare nested anyOf, deduplicates identical branches, drops duplicate ArkType branch descriptions, and prunes JSON-string fallbacks", () => {
		const raw: Record<string, unknown> = {
			type: "object",
			properties: {
				nested: {
					anyOf: [{ anyOf: [{ type: "string" }, { type: "number" }] }, { type: "string" }, { type: "boolean" }],
				},
				describedUnion: {
					description: "pr number, url, or branch",
					anyOf: [
						{ type: "string", description: "pr number, url, or branch" },
						{ type: "array", description: "pr number, url, or branch", items: { type: "string" } },
					],
				},
				distinctBranchDescriptions: {
					description: "selector",
					anyOf: [
						{ type: "string", description: "a file path" },
						{ type: "integer", description: "a numeric id" },
					],
				},
				every: {
					anyOf: [
						{
							type: "object",
							properties: {
								ms: { type: "integer", minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER },
							},
							required: ["ms"],
							additionalProperties: false,
						},
						{ type: "string", contentMediaType: "application/json" },
					],
				},
				onlyJsonString: {
					anyOf: [{ type: "string", contentMediaType: "application/json" }],
				},
				constrainedNested: {
					anyOf: [
						{ anyOf: [{ type: "string" }, { type: "number" }], description: "distinct inner group" },
						{ type: "boolean" },
					],
				},
			},
			required: ["every"],
			additionalProperties: false,
		};

		const compacted = compactAdvertisedSchema(raw);
		const props = compacted.properties as Record<string, Record<string, unknown>>;

		expect(props.nested).toEqual({
			anyOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }],
		});
		expect(props.describedUnion).toEqual({
			description: "pr number, url, or branch",
			anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
		});
		expect(props.distinctBranchDescriptions).toEqual({
			description: "selector",
			anyOf: [
				{ type: "string", description: "a file path" },
				{ type: "integer", description: "a numeric id" },
			],
		});
		expect(props.every).toEqual({
			type: "object",
			properties: { ms: { type: "integer" } },
			required: ["ms"],
			additionalProperties: false,
		});
		// Never drops a JSON-string fallback when it is the sole remaining branch.
		expect(props.onlyJsonString).toEqual({
			type: "string",
			contentMediaType: "application/json",
		});
		// Never flattens an inner anyOf carrying its own distinct description.
		expect(props.constrainedNested).toEqual({
			anyOf: [
				{ anyOf: [{ type: "string" }, { type: "number" }], description: "distinct inner group" },
				{ type: "boolean" },
			],
		});

		assertAllProvidersAccept("edit", compacted, true);
	});
});

describe("compactAdvertisedSchema — tagged object unions and constraint preservation", () => {
	it("merges ArkType const-tagged and enum-tagged unions while preserving closed-object strictness and shared required fields", () => {
		const arkTarget = type({
			"+": "reject",
			kind: "'url'",
			url: type("string").describe("target URL"),
			shared: "string",
		}).or(
			type({
				"+": "reject",
				kind: "'number'",
				number: "number.integer >= 1",
				shared: "string",
			}),
		);

		const params = type({
			"+": "reject",
			"optionalTarget?": arkTarget.or("null").describe("target selector"),
			requiredNullableTarget: arkTarget.or("null"),
			requiredTarget: arkTarget,
		});
		const tool = makeTool("tagged-ark", params);
		const compacted = compactAdvertisedToolSchema(tool);
		const props = compacted.properties as Record<string, Record<string, unknown>>;

		expect(props.optionalTarget).toEqual({
			type: "object",
			description: "target selector",
			properties: {
				kind: { type: "string", enum: ["number", "url"] },
				number: { type: "integer", minimum: 1 },
				shared: { type: "string" },
				url: { type: "string", description: "target URL" },
			},
			required: ["kind", "shared"],
			additionalProperties: false,
		});

		expect(props.requiredTarget).toEqual({
			type: "object",
			properties: {
				kind: { type: "string", enum: ["number", "url"] },
				number: { type: "integer", minimum: 1 },
				shared: { type: "string" },
				url: { type: "string", description: "target URL" },
			},
			required: ["kind", "shared"],
			additionalProperties: false,
		});

		// Required nullable tagged union collapses the tagged object branches while keeping `{ type: "null" }`.
		expect(props.requiredNullableTarget).toEqual({
			anyOf: [
				{
					type: "object",
					properties: {
						kind: { type: "string", enum: ["number", "url"] },
						number: { type: "integer", minimum: 1 },
						shared: { type: "string" },
						url: { type: "string", description: "target URL" },
					},
					required: ["kind", "shared"],
					additionalProperties: false,
				},
				{ type: "null" },
			],
		});

		const providers = assertAllProvidersAccept("search", compacted, true);
		// Compaction prevents CCA from hitting its empty-object fallback on tagged unions.
		const ccaProps = providers.cca.properties as Record<string, Record<string, unknown>>;
		const ccaTargetProps = ccaProps.optionalTarget!.properties as Record<string, Record<string, unknown>>;
		expect(ccaTargetProps.kind).toEqual({ type: "string", enum: ["number", "url"] });
	});

	it("merges oneOf enum-tagged unions with matching property schemas and merges divergent shared properties into anyOf", () => {
		const raw: Record<string, unknown> = {
			type: "object",
			properties: {
				event: {
					oneOf: [
						{
							type: "object",
							properties: {
								kind: { type: "string", enum: ["click"] },
								value: { type: "string" },
								mode: { type: "string", enum: ["a"] },
							},
							required: ["kind", "value"],
							additionalProperties: false,
						},
						{
							type: "object",
							properties: {
								kind: { type: "string", enum: ["scroll"] },
								value: { type: "integer" },
								mode: { type: "string", enum: ["b"] },
							},
							required: ["kind", "value"],
							additionalProperties: false,
						},
					],
				},
			},
			required: ["event"],
			additionalProperties: false,
		};

		const compacted = compactAdvertisedSchema(raw);
		const event = (compacted.properties as Record<string, Record<string, unknown>>).event;
		expect(event).toEqual({
			type: "object",
			properties: {
				kind: { type: "string", enum: ["click", "scroll"] },
				value: { anyOf: [{ type: "string" }, { type: "integer" }] },
				mode: { type: "string", enum: ["a", "b"] },
			},
			required: ["kind", "value"],
			additionalProperties: false,
		});

		assertAllProvidersAccept("edit", compacted, true);
	});

	it("refuses to merge untagged unions, disagreeing additionalProperties, mixed tag types, optional tags, or constrained object branches", () => {
		const untagged: Record<string, unknown> = {
			anyOf: [
				{
					type: "object",
					properties: { data: { type: "string" } },
					required: ["data"],
					additionalProperties: false,
				},
				{
					type: "object",
					properties: { error: { type: "string" } },
					required: ["error"],
					additionalProperties: false,
				},
			],
		};
		expect(compactAdvertisedSchema(untagged)).toEqual(untagged);

		const disagreeingClosedness: Record<string, unknown> = {
			anyOf: [
				{
					type: "object",
					properties: { kind: { const: "a" }, x: { type: "string" } },
					required: ["kind", "x"],
					additionalProperties: false,
				},
				{
					type: "object",
					properties: { kind: { const: "b" }, y: { type: "string" } },
					required: ["kind", "y"],
					additionalProperties: true,
				},
			],
		};
		expect(compactAdvertisedSchema(disagreeingClosedness)).toEqual(disagreeingClosedness);

		const mixedTagTypes: Record<string, unknown> = {
			anyOf: [
				{ type: "object", properties: { kind: { const: "a" } }, required: ["kind"], additionalProperties: false },
				{ type: "object", properties: { kind: { const: 1 } }, required: ["kind"], additionalProperties: false },
			],
		};
		expect(compactAdvertisedSchema(mixedTagTypes)).toEqual(mixedTagTypes);

		const optionalTag: Record<string, unknown> = {
			anyOf: [
				{ type: "object", properties: { kind: { const: "a" }, x: { type: "string" } }, required: ["x"] },
				{ type: "object", properties: { kind: { const: "b" }, y: { type: "string" } }, required: ["y"] },
			],
		};
		expect(compactAdvertisedSchema(optionalTag)).toEqual(optionalTag);

		const unmergeableConstraint: Record<string, unknown> = {
			anyOf: [
				{
					type: "object",
					properties: { kind: { const: "a" }, x: { type: "string" } },
					required: ["kind"],
					minProperties: 2,
				},
				{
					type: "object",
					properties: { kind: { const: "b" }, y: { type: "string" } },
					required: ["kind"],
				},
			],
		};
		expect(compactAdvertisedSchema(unmergeableConstraint)).toEqual(unmergeableConstraint);

		const distinctBranchDocs: Record<string, unknown> = {
			anyOf: [
				{
					type: "object",
					description: "open by URL",
					properties: { kind: { const: "url" }, url: { type: "string" } },
					required: ["kind", "url"],
				},
				{
					type: "object",
					description: "open by index",
					properties: { kind: { const: "index" }, index: { type: "integer" } },
					required: ["kind", "index"],
				},
			],
		};
		expect(compactAdvertisedSchema(distinctBranchDocs)).toEqual(distinctBranchDocs);
	});
});

describe("compactAdvertisedSchema — unknown fields contract across providers", () => {
	it("preserves additionalProperties: true on open maps and passthrough objects so Anthropic and OpenAI strict never silently close them", () => {
		const arkOpen = type({
			action: "'apply' | 'discard'",
			"extra?": type("Record<string, unknown>").describe("free-form metadata"),
		});
		const compactedArk = compactAdvertisedToolSchema(makeTool("resolve", arkOpen));
		const arkExtra = (compactedArk.properties as Record<string, Record<string, unknown>>).extra!;
		expect(arkExtra.additionalProperties).toBe(true);

		// OpenAI strict MUST still fail open (strict: false) rather than closing `extra` to `{ additionalProperties: false }`.
		const arkProviders = assertAllProvidersAccept("resolve", compactedArk, false);
		const anthropicExtra = (arkProviders.anthropic.properties as Record<string, Record<string, unknown>>).extra!;
		expect(anthropicExtra.additionalProperties).toBe(true);

		const zodPassthrough = z.object({
			action: z.enum(["apply", "discard"]),
			extra: z.record(z.string(), z.unknown()).optional(),
		});
		const compactedZod = compactAdvertisedToolSchema(makeTool("resolve-zod", zodPassthrough));
		const zodExtra = (compactedZod.properties as Record<string, Record<string, unknown>>).extra!;
		expect(zodExtra.additionalProperties).toBe(true);
		const zodProviders = assertAllProvidersAccept("resolve-zod", compactedZod, false);
		expect(
			(zodProviders.anthropic.properties as Record<string, Record<string, unknown>>).extra!.additionalProperties,
		).toBe(true);
	});
});

describe("full runtime decoder preservation under advertised compaction", () => {
	it("rejects invalid branch combinations, missing required nulls, bound violations, and unknown fields on closed ArkType schemas", () => {
		const targetUnion = type({
			"+": "reject",
			kind: "'url'",
			url: "string >= 1",
		}).or(
			type({
				"+": "reject",
				kind: "'number'",
				number: "1 <= number.integer <= 100",
			}),
		);

		const fullSchema = type({
			"+": "reject",
			"threadId?": "string | null",
			beforeRunId: "string | null",
			"safe?": "number.safe",
			"target?": targetUnion.or("null"),
		});

		const baseTool = makeTool("advertised-ark", fullSchema);
		const compactedWire = compactAdvertisedToolSchema(baseTool);

		// Simulate a tool advertising the compacted wire while keeping `parameters` as the full runtime decoder.
		const advertisedTool: Tool = {
			name: "advertised-ark",
			description: "test tool",
			get parameters() {
				return fullSchema;
			},
			wireParameters: compactedWire,
		};

		// Advertised wire is compacted (tagged union merged, optional nulls dropped, safe-int bounds dropped).
		expect(toolWireSchema(advertisedTool)).toEqual(compactedWire);
		expect((compactedWire.properties as Record<string, Record<string, unknown>>).target!.type).toBe("object");
		expect((compactedWire.properties as Record<string, Record<string, unknown>>).threadId!.type).toBe("string");
		expect((compactedWire.properties as Record<string, Record<string, unknown>>).safe!.minimum).toBeUndefined();

		// Valid combinations pass the full runtime decoder.
		expect(validateToolArguments(advertisedTool, makeCall("advertised-ark", { beforeRunId: null }))).toEqual({
			beforeRunId: null,
		});
		expect(
			validateToolArguments(
				advertisedTool,
				makeCall("advertised-ark", {
					beforeRunId: "run-1",
					threadId: null,
					target: { kind: "url", url: "https://example.com" },
				}),
			),
		).toEqual({
			beforeRunId: "run-1",
			target: { kind: "url", url: "https://example.com" },
		});
		// Wrong type on an optional nullable field still fails runtime validation.
		expect(() =>
			validateToolArguments(
				advertisedTool,
				makeCall("advertised-ark", {
					beforeRunId: "run-1",
					threadId: true,
				}),
			),
		).toThrow(/Validation failed for tool "advertised-ark"/);
		expect(
			validateToolArguments(
				advertisedTool,
				makeCall("advertised-ark", {
					beforeRunId: "run-2",
					target: { kind: "number", number: 42 },
				}),
			),
		).toEqual({
			beforeRunId: "run-2",
			target: { kind: "number", number: 42 },
		});

		// Invalid branch combinations that the flattened advertised schema alone would appear to allow MUST fail runtime decoding.
		// 1. Missing branch-specific required field (`url` missing for `kind: "url"`).
		expect(() =>
			validateToolArguments(
				advertisedTool,
				makeCall("advertised-ark", { beforeRunId: "run-1", target: { kind: "url" } }),
			),
		).toThrow(/Validation failed for tool "advertised-ark"/);

		// 2. Wrong branch's payload field (`number` supplied for `kind: "url"`, `url` missing).
		expect(() =>
			validateToolArguments(
				advertisedTool,
				makeCall("advertised-ark", { beforeRunId: "run-1", target: { kind: "url", number: 12 } }),
			),
		).toThrow(/Validation failed for tool "advertised-ark"/);

		// 3. Invalid tag literal.
		expect(() =>
			validateToolArguments(
				advertisedTool,
				makeCall("advertised-ark", { beforeRunId: "run-1", target: { kind: "other", url: "x" } }),
			),
		).toThrow(/Validation failed for tool "advertised-ark"/);

		// 4. Missing required nullable field (`beforeRunId` omitted).
		expect(() => validateToolArguments(advertisedTool, makeCall("advertised-ark", {}))).toThrow(
			/Validation failed for tool "advertised-ark"/,
		);

		// 5. Domain bound violations (`number: 0` or `number: 101`, empty `url: ""`).
		expect(() =>
			validateToolArguments(
				advertisedTool,
				makeCall("advertised-ark", { beforeRunId: "run-1", target: { kind: "number", number: 0 } }),
			),
		).toThrow(/Validation failed for tool "advertised-ark"/);
		expect(() =>
			validateToolArguments(
				advertisedTool,
				makeCall("advertised-ark", { beforeRunId: "run-1", target: { kind: "number", number: 101 } }),
			),
		).toThrow(/Validation failed for tool "advertised-ark"/);
		expect(() =>
			validateToolArguments(
				advertisedTool,
				makeCall("advertised-ark", { beforeRunId: "run-1", target: { kind: "url", url: "" } }),
			),
		).toThrow(/Validation failed for tool "advertised-ark"/);

		// 6. Safe-integer bound violation still enforced by ArkType runtime decoder despite advertised bound stripping.
		expect(() =>
			validateToolArguments(
				advertisedTool,
				makeCall("advertised-ark", { beforeRunId: "run-1", safe: Number.MAX_SAFE_INTEGER + 2 }),
			),
		).toThrow(/Validation failed for tool "advertised-ark"/);

		// 7. Cross-branch field mixing on closed tagged branches is strictly rejected at runtime.
		expect(() =>
			validateToolArguments(
				advertisedTool,
				makeCall("advertised-ark", {
					beforeRunId: "run-1",
					target: { kind: "url", url: "https://example.com", number: 99 },
				}),
			),
		).toThrow(/Validation failed for tool "advertised-ark"/);

		// 8. Unknown root fields on `"+": "reject"` closed objects are stripped per ArkType Contract B.
		const stripped = validateToolArguments(
			advertisedTool,
			makeCall("advertised-ark", {
				beforeRunId: "run-1",
				target: { kind: "url", url: "https://example.com" },
				extraRoot: "boom",
			}),
		) as Record<string, unknown>;
		expect(stripped.extraRoot).toBeUndefined();
		expect(stripped.target).toEqual({ kind: "url", url: "https://example.com" });
	});

	it("leaves the default incumbent toolWireSchema path unchanged until replay selection enables compaction", () => {
		const schema = type({
			"threadId?": "string | null",
			"safe?": "number.safe",
			target: type({ kind: "'a'", a: "string" }).or({ kind: "'b'", b: "number" }),
		});
		const wire = toolWireSchema(makeTool("incumbent", schema));
		const props = wire.properties as Record<string, Record<string, unknown>>;

		// Incumbent `toolWireSchema` still emits optional null, safe-int bounds, and unmerged anyOf.
		expect(props.threadId).toEqual({ type: ["string", "null"] });
		expect(props.safe!.minimum).toBe(Number.MIN_SAFE_INTEGER);
		expect(Array.isArray(props.target!.anyOf)).toBe(true);
	});
});

describe("compactAdvertisedSchema — adversarial edge cases and review regressions", () => {
	it("handles Object.prototype property names and JSON-parsed __proto__ without colliding or dropping required keys", () => {
		const protoSchema = JSON.parse(
			'{"type":"object","properties":{"__proto__":{"type":"string"},"constructor":{"type":"number"},"toString":{"type":"boolean"}},"required":["__proto__","constructor"]}',
		) as Record<string, unknown>;
		const compactedProto = compactAdvertisedSchema(protoSchema);
		const compactedProps = compactedProto.properties as Record<string, unknown>;

		expect(Object.getPrototypeOf(compactedProps)).toBe(Object.prototype);
		expect(Object.hasOwn(compactedProps, "__proto__")).toBe(true);
		expect(Object.getOwnPropertyDescriptor(compactedProps, "__proto__")?.value).toEqual({ type: "string" });
		expect(Object.getOwnPropertyDescriptor(compactedProps, "constructor")?.value).toEqual({ type: "number" });
		expect(Object.getOwnPropertyDescriptor(compactedProps, "toString")?.value).toEqual({ type: "boolean" });
		expect(compactedProto.required).toEqual(["__proto__", "constructor"]);
		expect(JSON.stringify(compactedProto)).toContain('"__proto__":{"type":"string"}');

		// Tagged union with properties named constructor, toString, valueOf, and __proto__.
		const taggedProto = JSON.parse(
			'{"anyOf":[{"type":"object","properties":{"kind":{"const":"a"},"constructor":{"type":"string"},"toString":{"type":"integer"},"__proto__":{"type":"string"}},"required":["kind","constructor","__proto__"],"additionalProperties":false},{"type":"object","properties":{"kind":{"const":"b"},"constructor":{"type":"string"},"valueOf":{"type":"boolean"},"__proto__":{"type":"string"}},"required":["kind","constructor","__proto__"],"additionalProperties":false}]}',
		) as Record<string, unknown>;
		const merged = compactAdvertisedSchema(taggedProto);
		expect(merged.type).toBe("object");
		expect(merged.required).toEqual(["kind", "constructor", "__proto__"]);
		const mergedProps = merged.properties as Record<string, unknown>;
		expect(Object.getPrototypeOf(mergedProps)).toBe(Object.prototype);
		expect(Object.hasOwn(mergedProps, "__proto__")).toBe(true);
		expect(Object.getOwnPropertyDescriptor(mergedProps, "kind")?.value).toEqual({
			type: "string",
			enum: ["a", "b"],
		});
		expect(Object.getOwnPropertyDescriptor(mergedProps, "constructor")?.value).toEqual({ type: "string" });
		expect(Object.getOwnPropertyDescriptor(mergedProps, "toString")?.value).toEqual({ type: "integer" });
		expect(Object.getOwnPropertyDescriptor(mergedProps, "valueOf")?.value).toEqual({ type: "boolean" });
		expect(Object.getOwnPropertyDescriptor(mergedProps, "__proto__")?.value).toEqual({ type: "string" });
	});

	it("never collapses required JSON-string-or-null to bare null across property, array item, and root positions", () => {
		const jsonOrNull: Record<string, unknown> = {
			anyOf: [{ type: "string", contentMediaType: "application/json" }, { type: "null" }],
		};

		// Root position
		expect(compactAdvertisedSchema(jsonOrNull)).toEqual(jsonOrNull);

		// Required property + array items + structured sibling contrast
		const container: Record<string, unknown> = {
			type: "object",
			properties: {
				reqJsonOrNull: jsonOrNull,
				itemsJsonOrNull: { type: "array", items: jsonOrNull },
				structuredWithFallbackAndNull: {
					anyOf: [
						{
							type: "object",
							properties: { ms: { type: "integer" } },
							required: ["ms"],
							additionalProperties: false,
						},
						{ type: "string", contentMediaType: "application/json" },
						{ type: "null" },
					],
				},
			},
			required: ["reqJsonOrNull", "structuredWithFallbackAndNull"],
			additionalProperties: false,
		};
		const compacted = compactAdvertisedSchema(container);
		const props = compacted.properties as Record<string, Record<string, unknown>>;

		expect(props.reqJsonOrNull).toEqual(jsonOrNull);
		expect(props.itemsJsonOrNull).toEqual({ type: "array", items: jsonOrNull });
		// When a non-null structured branch remains, the JSON-string fallback IS pruned while keeping null.
		expect(props.structuredWithFallbackAndNull).toEqual({
			anyOf: [
				{ type: "object", properties: { ms: { type: "integer" } }, required: ["ms"], additionalProperties: false },
				{ type: "null" },
			],
		});

		// Annotated/alternate null representations, `$ref`, and scalar branches MUST NOT trigger JSON-string pruning.
		const nonStructuredCases: Array<Record<string, unknown>> = [
			{
				anyOf: [
					{ type: "string", contentMediaType: "application/json" },
					{ type: "null", description: "clear" },
				],
			},
			{
				anyOf: [
					{ type: "string", contentMediaType: "application/json" },
					{ title: "EmptyValue", type: "null" },
				],
			},
			{
				anyOf: [{ type: "string", contentMediaType: "application/json" }, { const: null }],
			},
			{
				anyOf: [{ type: "string", contentMediaType: "application/json" }, { enum: [null] }],
			},
			{
				anyOf: [{ type: "string", contentMediaType: "application/json" }, { type: ["null"] }],
			},
			{
				$defs: { Nothing: { type: "null" } },
				anyOf: [{ type: "string", contentMediaType: "application/json" }, { $ref: "#/$defs/Nothing" }],
			},
			{
				anyOf: [{ type: "string", contentMediaType: "application/json" }, { type: "boolean" }],
			},
		];
		for (const candidate of nonStructuredCases) {
			expect(compactAdvertisedSchema(candidate)).toEqual(candidate);
		}

		// Explicit array and typeless properties/items schemas ARE structured non-null branches.
		expect(
			compactAdvertisedSchema({
				anyOf: [
					{ type: "array", items: { type: "string" } },
					{ type: "string", contentMediaType: "application/json" },
				],
			}),
		).toEqual({ type: "array", items: { type: "string" } });
		expect(
			compactAdvertisedSchema({
				anyOf: [
					{ properties: { a: { type: "string" } } },
					{ type: "string", contentMediaType: "application/json" },
				],
			}),
		).toEqual({ properties: { a: { type: "string" } } });
	});

	it("refuses tagged-union merge when per-tag descriptions or branch/tag titles differ", () => {
		const safetyTagDescriptions: Record<string, unknown> = {
			anyOf: [
				{
					type: "object",
					properties: {
						op: { const: "read", description: "Reads rows safely" },
						table: { type: "string" },
					},
					required: ["op", "table"],
					additionalProperties: false,
				},
				{
					type: "object",
					properties: {
						op: { const: "drop", description: "IRREVERSIBLY deletes the table" },
						table: { type: "string" },
					},
					required: ["op", "table"],
					additionalProperties: false,
				},
			],
		};
		expect(compactAdvertisedSchema(safetyTagDescriptions)).toEqual(safetyTagDescriptions);

		const distinctBranchTitles: Record<string, unknown> = {
			anyOf: [
				{
					type: "object",
					title: "ReadAction",
					properties: { op: { const: "read" }, table: { type: "string" } },
					required: ["op", "table"],
					additionalProperties: false,
				},
				{
					type: "object",
					title: "DropAction",
					properties: { op: { const: "drop" }, table: { type: "string" } },
					required: ["op", "table"],
					additionalProperties: false,
				},
			],
		};
		expect(compactAdvertisedSchema(distinctBranchTitles)).toEqual(distinctBranchTitles);

		const distinctTagTitles: Record<string, unknown> = {
			anyOf: [
				{
					type: "object",
					properties: { op: { const: "read", title: "SafeOp" } },
					required: ["op"],
					additionalProperties: false,
				},
				{
					type: "object",
					properties: { op: { const: "drop", title: "DestructiveOp" } },
					required: ["op"],
					additionalProperties: false,
				},
			],
		};
		expect(compactAdvertisedSchema(distinctTagTitles)).toEqual(distinctTagTitles);
	});

	it("never strips optional null under allOf/anyOf/dependentRequired requirement siblings, inside not, or when default is null", () => {
		const allOfRequired: Record<string, unknown> = {
			allOf: [
				{
					type: "object",
					properties: { a: { type: ["string", "null"] } },
				},
				{ required: ["a"] },
			],
		};
		expect(compactAdvertisedSchema(allOfRequired)).toEqual(allOfRequired);

		const allOfNestedAnyOfRequired: Record<string, unknown> = {
			allOf: [
				{
					anyOf: [
						{ type: "object", properties: { a: { type: ["string", "null"] } } },
						{ type: "object", properties: { b: { type: ["number", "null"] } } },
					],
				},
				{ required: ["a"] },
			],
		};
		expect(compactAdvertisedSchema(allOfNestedAnyOfRequired)).toEqual(allOfNestedAnyOfRequired);

		const anyOfRequired: Record<string, unknown> = {
			type: "object",
			properties: {
				x: { type: ["string", "null"] },
				y: { anyOf: [{ type: "string" }, { type: "null" }] },
			},
			anyOf: [{ required: ["x"] }, { required: ["y"] }],
		};
		expect(compactAdvertisedSchema(anyOfRequired)).toEqual(anyOfRequired);

		const dependentReq: Record<string, unknown> = {
			type: "object",
			properties: {
				trigger: { type: "string" },
				target: { type: ["string", "null"] },
			},
			dependentRequired: { trigger: ["target"] },
		};
		expect(compactAdvertisedSchema(dependentReq)).toEqual(dependentReq);

		const negated: Record<string, unknown> = {
			not: {
				type: "object",
				properties: {
					a: { type: ["string", "null"] },
					tagged: {
						anyOf: [
							{
								type: "object",
								properties: { kind: { const: "x" }, x: { type: "string" } },
								required: ["kind", "x"],
							},
							{
								type: "object",
								properties: { kind: { const: "y" }, y: { type: "number" } },
								required: ["kind", "y"],
							},
						],
					},
				},
			},
		};
		expect(compactAdvertisedSchema(negated)).toEqual(negated);

		const nullDefault: Record<string, unknown> = {
			type: "object",
			properties: {
				optScalar: { type: ["string", "null"], default: null },
				optUnion: { anyOf: [{ type: "string" }, { type: "null" }], default: null },
			},
		};
		expect(compactAdvertisedSchema(nullDefault)).toEqual(nullDefault);

		// Downward propagation: parent `allOf` requiring nested `a.x`
		const parentAllOfNestedReq: Record<string, unknown> = {
			type: "object",
			properties: {
				a: {
					type: "object",
					properties: { x: { type: ["string", "null"] } },
				},
			},
			allOf: [{ properties: { a: { required: ["x"] } } }],
		};
		expect(compactAdvertisedSchema(parentAllOfNestedReq)).toEqual(parentAllOfNestedReq);

		// Downward propagation: parent `if`/`then` requiring nested `a.x`
		const parentIfThenNestedReq = JSON.parse(
			'{"type":"object","properties":{"flag":{"type":"boolean"},"a":{"type":"object","properties":{"x":{"type":["string","null"]}}}},"if":{"properties":{"flag":{"const":true}},"required":["flag"]},"then":{"properties":{"a":{"required":["x"]}}}}',
		) as Record<string, unknown>;
		expect(compactAdvertisedSchema(parentIfThenNestedReq)).toEqual(parentIfThenNestedReq);

		// `$defs` base referenced from `allOf: [{ $ref }, { required: ["x"] }]`
		const defsAllOfRefReq: Record<string, unknown> = {
			$defs: {
				Base: {
					type: "object",
					properties: { x: { type: ["string", "null"] } },
				},
			},
			allOf: [{ $ref: "#/$defs/Base" }, { required: ["x"] }],
		};
		expect(compactAdvertisedSchema(defsAllOfRefReq)).toEqual(defsAllOfRefReq);

		// Direct `$ref` sibling beside `properties`
		const directRefSibling: Record<string, unknown> = {
			$defs: {
				RequireX: { required: ["x"] },
			},
			$ref: "#/$defs/RequireX",
			type: "object",
			properties: { x: { type: ["string", "null"] } },
		};
		expect(compactAdvertisedSchema(directRefSibling)).toEqual(directRefSibling);

		// Array `allOf: [{ items: { required: ["x"] } }]` beside `items`
		const arrayAllOfItemsReq: Record<string, unknown> = {
			type: "array",
			items: {
				type: "object",
				properties: { x: { type: ["string", "null"] } },
			},
			allOf: [{ items: { required: ["x"] } }],
		};
		expect(compactAdvertisedSchema(arrayAllOfItemsReq)).toEqual(arrayAllOfItemsReq);
	});

	it("never clobbers distinct inner descriptions or colliding $defs when unwrapping a union branch", () => {
		const distinctDescriptions: Record<string, unknown> = {
			description: "outer wrapper description",
			anyOf: [{ type: "string", description: "inner branch description" }],
		};
		expect(compactAdvertisedSchema(distinctDescriptions)).toEqual(distinctDescriptions);

		const disjointDefs: Record<string, unknown> = {
			$defs: { Outer: { type: "number" } },
			anyOf: [{ $ref: "#/$defs/Inner", $defs: { Inner: { type: "string" } } }],
		};
		expect(compactAdvertisedSchema(disjointDefs)).toEqual({
			$ref: "#/$defs/Inner",
			$defs: { Inner: { type: "string" }, Outer: { type: "number" } },
		});

		const collidingDefs: Record<string, unknown> = {
			$defs: { Item: { type: "number" } },
			anyOf: [{ $ref: "#/$defs/Item", $defs: { Item: { type: "string" } } }],
		};
		expect(compactAdvertisedSchema(collidingDefs)).toEqual(collidingDefs);
	});

	it("handles cyclic schemas, 20,000-deep nesting, metadata cloning, duplicate oneOf branches, and one-sided number bounds safely", () => {
		// 1. Cyclic object in `{ anyOf: [cycle, cycle] }`
		const cycle: Record<string, unknown> = { type: "object", properties: {} };
		(cycle.properties as Record<string, unknown>).self = cycle;
		const cyclicAnyOf = compactAdvertisedSchema({ anyOf: [cycle, cycle] });
		expect(cyclicAnyOf).not.toBe(cycle);
		expect(cyclicAnyOf.type).toBe("object");
		expect((cyclicAnyOf.properties as Record<string, unknown>).self).toBe(cyclicAnyOf);

		// 2. Direct self-referential `{ anyOf: [self, self] }`
		const selfAnyOf: Record<string, unknown> = { anyOf: [] };
		(selfAnyOf.anyOf as unknown[]).push(selfAnyOf, selfAnyOf);
		const compactedSelf = compactAdvertisedSchema(selfAnyOf);
		expect(compactedSelf).not.toBe(selfAnyOf);
		expect(Array.isArray(compactedSelf.anyOf)).toBe(true);
		expect((compactedSelf.anyOf as unknown[])[0]).toBe(compactedSelf);

		// 3. 20,000-deep nested object schema (must not throw RangeError or alias input)
		let deep: Record<string, unknown> = { type: "string" };
		for (let i = 0; i < 20_000; i++) {
			deep = { type: "object", properties: { next: deep } };
		}
		const compactedDeep = compactAdvertisedSchema(deep);
		expect(compactedDeep).not.toBe(deep);
		let inCur: Record<string, unknown> = deep;
		let outCur: Record<string, unknown> = compactedDeep;
		for (let i = 0; i < 200; i++) {
			inCur = (inCur.properties as Record<string, Record<string, unknown>>).next!;
			outCur = (outCur.properties as Record<string, Record<string, unknown>>).next!;
			expect(outCur).not.toBe(inCur);
		}

		// 4. Metadata arrays/objects are cloned (mutating output never mutates input)
		const metaInput: Record<string, unknown> = {
			type: "object",
			properties: {
				mode: { type: "string", enum: ["a", "b"], default: { nested: [1, 2] } },
			},
			required: ["mode"],
		};
		const metaOut = compactAdvertisedSchema(metaInput);
		(metaOut.required as string[]).push("mutated");
		((metaOut.properties as Record<string, Record<string, unknown>>).mode!.enum as string[]).push("c");
		(
			((metaOut.properties as Record<string, Record<string, unknown>>).mode!.default as Record<string, unknown>)
				.nested as number[]
		).push(3);
		expect(metaInput.required).toEqual(["mode"]);
		expect((metaInput.properties as Record<string, Record<string, unknown>>).mode!.enum).toEqual(["a", "b"]);
		expect((metaInput.properties as Record<string, Record<string, unknown>>).mode!.default).toEqual({
			nested: [1, 2],
		});

		// 5. Duplicate `oneOf` branches and duplicate `const` values inside `oneOf` are NOT collapsed (XOR semantics).
		const dupOneOf: Record<string, unknown> = { oneOf: [{ type: "string" }, { type: "string" }] };
		expect(compactAdvertisedSchema(dupOneOf)).toEqual(dupOneOf);

		const dupConstOneOf: Record<string, unknown> = { oneOf: [{ const: "a" }, { const: "a" }] };
		expect(compactAdvertisedSchema(dupConstOneOf)).toEqual(dupConstOneOf);

		const dupConstMixedOneOf: Record<string, unknown> = {
			oneOf: [{ const: "a" }, { const: "a" }, { const: "b" }],
		};
		expect(compactAdvertisedSchema(dupConstMixedOneOf)).toEqual(dupConstMixedOneOf);

		const dupConstNullableOneOf: Record<string, unknown> = {
			oneOf: [{ const: "a" }, { const: "a" }, { type: "null" }],
		};
		expect(compactAdvertisedSchema(dupConstNullableOneOf)).toEqual(dupConstNullableOneOf);

		expect(compactAdvertisedSchema({ oneOf: [{ const: "a" }, { const: "b" }] })).toEqual({
			type: "string",
			enum: ["a", "b"],
		});

		// 6. One-sided MAX_SAFE_INTEGER bound on `type: "number"` is preserved (only exact sentinel pair or `type: "integer"` is stripped).
		const numberOneSided: Record<string, unknown> = {
			type: "object",
			properties: {
				boundedFloat: { type: "number", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
				maxOnlyFloat: { type: "number", maximum: Number.MAX_SAFE_INTEGER },
				arkSafePair: { type: "number", minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER },
			},
		};
		const compactedNums = compactAdvertisedSchema(numberOneSided);
		const numProps = compactedNums.properties as Record<string, Record<string, unknown>>;
		expect(numProps.boundedFloat).toEqual({ type: "number", minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
		expect(numProps.maxOnlyFloat).toEqual({ type: "number", maximum: Number.MAX_SAFE_INTEGER });
		expect(numProps.arkSafePair).toEqual({ type: "number" });
	});

	it("stays off the @veyyon/ai/utils/schema barrel to avoid adding to production module reach", () => {
		expect(Object.hasOwn(schemaBarrel, "compactAdvertisedSchema")).toBe(false);
		expect(Object.hasOwn(schemaBarrel, "compactAdvertisedToolSchema")).toBe(false);
	});
});
