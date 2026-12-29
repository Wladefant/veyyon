/**
 * Repairing a tool call under one union branch never strips a null that a later branch requires.
 *
 * The defect: placeholder cleanup ran under each `anyOf` / `oneOf` branch in turn, and a closed
 * branch deleted every null key it did not declare. That branch then either accepted the reduced
 * object, or failed and still handed its reduced object to the later passes. Either way the branch
 * whose schema requires the null never saw it.
 *
 * The class this closes: a guessed branch losing null data, for both union keywords, wherever the
 * union sits (a property, an array element, a union inside a union), whichever repair the nullable
 * branch still needs (a number, a boolean, an enum trim, a JSON-encoded container, none because its
 * schema uses `$ref`), and whether the earlier branch leaves the key undeclared or declares it
 * optional. Every cell runs with and without a null no branch declares, because that null sends the
 * repair down the path that deletes keys, and checks that the caller's arguments are untouched.
 *
 * It also pins the cost: nesting a union inside a union must not multiply the work.
 *
 * Not covered: a call only the in-band `</arg_value>` spill repair or the identifier trim can make
 * valid.
 */
import { describe, expect, it } from "bun:test";
import type { Tool, ToolCall } from "@veyyon/ai/types";
import { validateToolArguments } from "@veyyon/ai/utils/validation";
import { z } from "zod/v4";

type Schema = Record<string, unknown>;

const UNION_KEYWORDS = ["anyOf", "oneOf"] as const;

function call(parameters: unknown, args: Record<string, unknown>): unknown {
	const tool: Tool = { name: "union", description: "", parameters: parameters as Tool["parameters"] };
	const toolCall: ToolCall = { type: "toolCall", id: "c", name: tool.name, arguments: args };
	return validateToolArguments(tool, toolCall);
}

function closed(properties: Schema, required: readonly string[] = Object.keys(properties)): Schema {
	return { type: "object", additionalProperties: false, properties, required };
}

/** What the nullable branch still needs before it accepts the call. */
const REPAIRS: Record<string, { schema: Schema; raw: unknown; repaired: unknown }> = {
	"a numeric string": { schema: { type: "number" }, raw: "1", repaired: 1 },
	"a boolean string": { schema: { type: "boolean" }, raw: "true", repaired: true },
	"an untrimmed enum member": { schema: { enum: ["fast", "slow"] }, raw: " fast ", repaired: "fast" },
	"a JSON-encoded object": { schema: closed({ n: { type: "number" } }), raw: '{"n":"2"}', repaired: { n: 2 } },
	"a $ref the document defines": { schema: { $ref: "#/$defs/leaf" }, raw: "leaf", repaired: "leaf" },
};

/** How the earlier, non-nullable branch treats `keep`. */
const EARLIER_BRANCHES: Record<string, (value: Schema) => Schema> = {
	"leaves the null undeclared": value => closed({ value }),
	"declares the null optional and lacks a field": value =>
		closed({ value, keep: { type: "string" }, other: { type: "string" } }, ["value", "other"]),
};

/** Null keys no branch declares, which only a repair that deletes keys can accept. */
const EXTRA_NULLS: Record<string, Schema> = { "": {}, " beside an undeclared null": { junk: null } };

/** Where the union sits. */
const PLACEMENTS: Record<string, { schema: (union: Schema) => Schema; place: (payload: unknown) => unknown }> = {
	"a property": { schema: union => union, place: payload => payload },
	"an array element": { schema: union => ({ type: "array", items: union }), place: payload => [payload, payload] },
	"a nested object": {
		schema: union => closed({ inner: union }),
		place: payload => ({ inner: payload }),
	},
	"a union branch": {
		schema: union => ({ anyOf: [closed({ unrelated: { type: "string" } }), closed({ inner: union })] }),
		place: payload => ({ inner: payload }),
	},
};

for (const keyword of UNION_KEYWORDS) {
	for (const [placement, { schema, place }] of Object.entries(PLACEMENTS)) {
		describe(`${keyword} as ${placement}`, () => {
			for (const [earlier, earlierBranch] of Object.entries(EARLIER_BRANCHES)) {
				for (const [repair, { schema: value, raw, repaired }] of Object.entries(REPAIRS)) {
					for (const [extra, junk] of Object.entries(EXTRA_NULLS)) {
						it(`keeps the null when the earlier branch ${earlier} and the call holds ${repair}${extra}`, () => {
							const nullable = closed({ value, keep: { type: ["string", "null"] } });
							const parameters = {
								type: "object",
								$defs: { leaf: { type: "string" } },
								properties: { payload: schema({ [keyword]: [earlierBranch(value), nullable] }) },
								required: ["payload"],
							};
							const args = { payload: place({ value: raw, keep: null, ...junk }) };
							const before = structuredClone(args);
							expect(call(parameters, args)).toEqual({ payload: place({ value: repaired, keep: null }) });
							expect(args).toEqual(before);
						});
					}
				}
			}
		});
	}
}

describe("a union with nullable data", () => {
	it("still drops an undeclared null no branch requires", () => {
		const union = { anyOf: [closed({ inner: { type: "string" } }), { type: "null" }] };
		const args = { payload: { inner: "v", junk: null } };
		expect(call({ type: "object", properties: { payload: union }, required: ["payload"] }, args)).toEqual({
			payload: { inner: "v" },
		});
		expect(args).toEqual({ payload: { inner: "v", junk: null } });
	});

	it("does not reshape a container under an earlier string branch when a later branch accepts it", () => {
		const union = { anyOf: [closed({ v: { type: "string" } }), closed({ v: closed({ n: { type: "number" } }) })] };
		const args = { payload: { v: { n: 1, junk: null } } };
		expect(call({ type: "object", properties: { payload: union }, required: ["payload"] }, args)).toEqual({
			payload: { v: { n: 1 } },
		});
	});

	it("rejects a null no branch accepts", () => {
		const union = {
			anyOf: [closed({ a: { type: "string" } }), closed({ a: { type: "string" }, b: { type: "string" } })],
		};
		const parameters = { type: "object", properties: { payload: union }, required: ["payload"] };
		expect(() => call(parameters, { payload: { a: null, b: null } })).toThrow("Validation failed");
	});

	it("keeps the null when the union is the argument object itself", () => {
		const on = { type: "boolean" };
		const parameters = { anyOf: [closed({ on }), closed({ on, keep: { type: "null" } })] };
		const args = { on: "true", keep: null };
		expect(call(parameters, args)).toEqual({ on: true, keep: null });
		expect(args).toEqual({ on: "true", keep: null });
	});

	for (const keyword of UNION_KEYWORDS) {
		for (const [repair, { schema: value, raw, repaired }] of Object.entries(REPAIRS)) {
			it(`keeps the null beside an undeclared one when the ${keyword} is the argument object and holds ${repair}`, () => {
				const branches = [closed({ value }), closed({ value, keep: { type: ["string", "null"] } })];
				const parameters = { [keyword]: branches, $defs: { leaf: { type: "string" } } };
				const args = { value: raw, keep: null, junk: null };
				expect(call(parameters, args)).toEqual({ value: repaired, keep: null });
				expect(args).toEqual({ value: raw, keep: null, junk: null });
			});
		}
	}

	it("keeps the null when a strict Zod union is the argument object", () => {
		const parameters = z.union([
			z.object({ count: z.number() }).strict(),
			z.object({ count: z.number(), keep: z.string().nullable() }).strict(),
		]);
		expect(call(parameters, { count: "1", keep: null, junk: null })).toEqual({ count: 1, keep: null });
	});

	it("still reports an undeclared root null when the Zod union accepts unknown keys", () => {
		const parameters = z.union([z.object({ on: z.boolean() }), z.object({ on: z.boolean(), keep: z.null() })]);
		expect(call(parameters, { on: "true", junk: null })).toEqual({ on: true, junk: null });
	});

	it("keeps the null through a strict Zod union", () => {
		const parameters = z.object({
			payload: z.union([
				z.object({ count: z.number() }).strict(),
				z.object({ count: z.number(), keep: z.string().nullable() }).strict(),
			]),
		});
		expect(call(parameters, { payload: { count: "1", keep: null } })).toEqual({ payload: { count: 1, keep: null } });
	});

	it("leaves an object shared by two unions intact when each repairs it differently", () => {
		const count = { type: "number" };
		const parameters = {
			type: "object",
			properties: {
				strict: { anyOf: [closed({ count }), { type: "string" }] },
				nullable: { anyOf: [closed({ count }), closed({ count, keep: { type: "null" } })] },
			},
			required: ["strict", "nullable"],
		};
		const shared = Object.freeze({ count: "1", keep: null });
		expect(call(parameters, { strict: shared, nullable: shared })).toEqual({
			strict: { count: 1 },
			nullable: { count: 1, keep: null },
		});
	});

	it("keeps the null in an object that refers to itself", () => {
		const node: Record<string, unknown> = { count: "1", keep: null };
		node.self = node;
		const count = { type: "number" };
		const union = {
			anyOf: [closed({ count }), closed({ count, keep: { type: "null" }, self: { type: "object" } })],
		};
		const result = call({ type: "object", properties: { payload: union }, required: ["payload"] }, { payload: node });
		const { payload } = result as { payload: Record<string, unknown> };
		expect(payload.count).toBe(1);
		expect(payload.keep).toBeNull();
		expect(payload.self).toBe(node);
		expect(node.count).toBe("1");
	});

	it("repairs an own __proto__ key as data and never reaches the prototype", () => {
		const branch = (extra: string): string =>
			`{"type":"object","additionalProperties":false,"properties":{"count":{"type":"number"},"__proto__":{"type":"object","properties":{"polluted":{"type":"number"}}}${extra}},"required":["count"]}`;
		const parameters: unknown = JSON.parse(
			`{"type":"object","properties":{"payload":{"anyOf":[${branch("")},${branch(',"keep":{"type":"null"}').replace('["count"]', '["count","keep"]')}]}},"required":["payload"]}`,
		);
		const args = JSON.parse('{"payload":{"count":"1","keep":null,"__proto__":{"polluted":"7"}}}') as Record<
			string,
			unknown
		>;
		const { payload } = call(parameters, args) as { payload: Record<string, unknown> };
		expect(JSON.stringify(payload)).toBe('{"count":1,"keep":null,"__proto__":{"polluted":7}}');
		expect(Object.getPrototypeOf(payload)).toBe(Object.prototype);
		expect(Object.hasOwn(Object.prototype, "polluted")).toBe(false);
	});

	for (const keyword of UNION_KEYWORDS) {
		it(`takes the ${keyword} branch that loses the fewest nulls, wherever it is listed`, () => {
			const count = { type: "number" };
			const keep = { type: ["string", "null"] };
			const branches = [closed({ count }), closed({ count, keep }), closed({ count, keep, also: keep })];
			const raw = { count: "1", keep: null, also: null, junk: null };
			for (const order of [branches, branches.toReversed()]) {
				const parameters = { type: "object", properties: { payload: { [keyword]: order } }, required: ["payload"] };
				expect(call(parameters, { payload: raw })).toEqual({ payload: { count: 1, keep: null, also: null } });
			}
		});

		it(`counts lost nulls on each reference to a shared object under ${keyword}`, () => {
			const count = { type: "number" };
			const keep = { type: ["string", "null"] };
			const withKeep = closed({ count, keep });
			const withoutKeep = closed({ count });
			const parameters = {
				type: "object",
				properties: {
					payload: {
						[keyword]: [closed({ x: withKeep, y: withoutKeep }), closed({ x: withKeep, y: withKeep })],
					},
				},
				required: ["payload"],
			};
			const shared = { count: "1", keep: null, junk: null };
			const input = { x: shared, y: shared };
			expect(call(parameters, { payload: input })).toEqual({
				payload: { x: { count: 1, keep: null }, y: { count: 1, keep: null } },
			});
			expect(shared).toEqual({ count: "1", keep: null, junk: null });
		});
	}

	it("keeps a required null over an earlier branch that would omit it as its own optional null", () => {
		const count = { type: "number" };
		const union = {
			anyOf: [closed({ count, keep: { type: "string" } }, ["count"]), closed({ count, keep: { type: "null" } })],
		};
		const parameters = { type: "object", properties: { payload: union }, required: ["payload"] };
		expect(call(parameters, { payload: { count: "1", keep: null } })).toEqual({ payload: { count: 1, keep: null } });
	});

	it("counts the nulls inside a JSON-encoded container", () => {
		const n = { type: "number" };
		const union = { anyOf: [closed({ v: closed({ n }) }), closed({ v: closed({ n, keep: { type: "null" } }) })] };
		const parameters = { type: "object", properties: { payload: union }, required: ["payload"] };
		expect(call(parameters, { payload: { v: '{"n":"2","keep":null,"junk":null}' } })).toEqual({
			payload: { v: { n: 2, keep: null } },
		});
	});

	it("takes the earlier branch when both lose the same nulls", () => {
		const branch = (v: Schema, w: Schema): Schema => closed({ v, w });
		const on = { type: "boolean" };
		const text = { type: "string" };
		const raw = { payload: { v: "true", w: "true", junk: null } };
		const parse = (branches: Schema[]): unknown =>
			call({ type: "object", properties: { payload: { anyOf: branches } }, required: ["payload"] }, raw);
		expect(parse([branch(on, text), branch(text, on)])).toEqual({ payload: { v: true, w: "true" } });
		expect(parse([branch(text, on), branch(on, text)])).toEqual({ payload: { v: "true", w: true } });
	});

	it("skips a less-lossy candidate that matches multiple oneOf branches in favor of one that matches exactly one", () => {
		const count = { type: "number" };
		const branches = [
			closed({ count }),
			closed({ count, keep: { type: "null" } }),
			closed({ count, keep: { type: ["string", "null"] } }),
		];
		const args = { payload: { count: "1", keep: null, junk: null } };
		const before = structuredClone(args);
		const oneOfParams = { type: "object", properties: { payload: { oneOf: branches } }, required: ["payload"] };
		expect(call(oneOfParams, args)).toEqual({ payload: { count: 1 } });
		expect(args).toEqual(before);

		const anyOfParams = { type: "object", properties: { payload: { anyOf: branches } }, required: ["payload"] };
		expect(call(anyOfParams, args)).toEqual({ payload: { count: 1, keep: null } });
		expect(args).toEqual(before);
	});

	it("skips an enum-only oneOf trim that matches multiple branches in favor of a unique branch in any order", () => {
		const overlapA = closed({ v: { enum: ["fast", "a"] }, w: { type: "string" } });
		const overlapB = closed({ v: { enum: ["fast", "b"] }, w: { type: "string" } });
		const uniqueW = closed({ v: { type: "string" }, w: { enum: ["slow"] } });
		const branches = [overlapA, overlapB, uniqueW];
		const args = { payload: { v: " fast ", w: " slow " } };
		const before = structuredClone(args);
		for (const order of [branches, branches.toReversed()]) {
			const oneOfParams = { type: "object", properties: { payload: { oneOf: order } }, required: ["payload"] };
			expect(call(oneOfParams, args)).toEqual({ payload: { v: " fast ", w: "slow" } });
			expect(args).toEqual(before);
		}
		const anyOfParams = { type: "object", properties: { payload: { anyOf: branches } }, required: ["payload"] };
		expect(call(anyOfParams, args)).toEqual({ payload: { v: "fast", w: " slow " } });
		expect(args).toEqual(before);
	});
});

/** `schema` with a read counter on its `type` keyword. */
function countingTypeReads(schema: Schema): { schema: Schema; reads: () => number } {
	const { type } = schema;
	let reads = 0;
	const counted = Object.defineProperty({ ...schema }, "type", {
		enumerable: true,
		get: () => {
			reads += 1;
			return type;
		},
	});
	return { schema: counted, reads: () => reads };
}

interface Nesting {
	leaf: Schema;
	value: unknown;
	wrap: (inner: Schema, keyword: string) => Schema;
	place: (value: unknown) => unknown;
}

/** Shapes whose innermost value no branch accepts, so every stage of the repair runs at every level. */
const NESTINGS: Record<string, Nesting> = {
	"a union directly in a union, around a number": {
		leaf: { type: "number" },
		value: "x",
		wrap: (inner, keyword) => ({ [keyword]: [inner, { type: "null" }] }),
		place: value => value,
	},
	"a union directly in a union, around a closed object": {
		leaf: closed({ on: { type: "boolean" }, off: { type: "boolean" } }),
		value: { on: "true", junk: null },
		wrap: (inner, keyword) => ({ [keyword]: [inner, { type: "null" }] }),
		place: value => value,
	},
	"a union in a property of a union branch": {
		leaf: { type: "number" },
		value: "x",
		wrap: (inner, keyword) => ({ [keyword]: [closed({ on: { type: "boolean" }, inner }), { type: "null" }] }),
		place: value => ({ on: "true", inner: value, junk: null }),
	},
};

describe("the cost of nested unions", () => {
	for (const keyword of UNION_KEYWORDS) {
		for (const [nesting, { leaf, value, wrap, place }] of Object.entries(NESTINGS)) {
			it(`stays bounded for ${nesting} under ${keyword}`, () => {
				const readsAt = (depth: number): number => {
					const { schema, reads } = countingTypeReads(leaf);
					let union = schema;
					let payload = value;
					for (let level = 0; level < depth; level += 1) {
						union = wrap(union, keyword);
						payload = place(payload);
					}
					const parameters = { type: "object", properties: { payload: union }, required: ["payload"] };
					expect(() => call(parameters, { payload })).toThrow("Validation failed");
					return reads();
				};
				const shallow = readsAt(6);
				const deep = readsAt(12);
				// Twice the depth costs at most cubic growth; doubling per level would cost 64 times as much.
				expect(deep).toBeLessThan(8 * shallow);
				expect(deep).toBeLessThan(5_000);
			});
		}

		for (const [label, payload, expected] of [
			["a coercible numeric string", "1", 1],
			["an uncoercible string", "x", undefined],
		] as const) {
			it(`scales linearly across sibling and leaf type reads from depth 32 to 96 for ${label} under ${keyword}`, () => {
				const totalReadsAt = (depth: number): number => {
					const counters: Array<() => number> = [];
					const leaf = countingTypeReads({ type: "number" });
					counters.push(leaf.reads);
					let union = leaf.schema;
					for (let level = 0; level < depth; level += 1) {
						const sibling = countingTypeReads({ type: "null" });
						counters.push(sibling.reads);
						union = { [keyword]: [union, sibling.schema] };
					}
					const parameters = { type: "object", properties: { payload: union }, required: ["payload"] };
					if (expected !== undefined) {
						expect(call(parameters, { payload })).toEqual({ payload: expected });
					} else {
						expect(() => call(parameters, { payload })).toThrow("Validation failed");
					}
					return counters.reduce((sum, read) => sum + read(), 0);
				};
				const reads32 = totalReadsAt(32);
				const reads96 = totalReadsAt(96);
				// 3x depth scales linearly (~3x), well below quadratic (9x).
				expect(reads96 / reads32).toBeLessThanOrEqual(3.5);
				expect(reads96).toBeLessThan(2_000);
			});
		}
	}
});
