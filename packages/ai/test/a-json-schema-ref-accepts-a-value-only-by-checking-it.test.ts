/**
 * A `$ref` accepts a value only after a schema the document defines has checked that value.
 *
 * The defects: pointer resolution read inherited members, so `#/__proto__` resolved to
 * `Object.prototype`, an empty schema that accepts everything; and a `$ref` that led back to itself
 * on the same object was reported as valid without any keyword having looked at the object.
 *
 * The class this closes: a reference that passes vacuously, for every JSON value kind, whether the
 * cycle is direct, through another definition, or through an in-place applicator. The controls pin
 * the recursion that must keep working: a definition that reaches itself through a child value, to
 * any depth, and a circular argument object.
 *
 * Not covered: a cycle under `not`, whose meaning JSON Schema leaves undefined.
 */
import { describe, expect, it } from "bun:test";
import type { Tool, ToolCall } from "@veyyon/ai/types";
import { isJsonSchemaValueValid, validateJsonSchemaValue } from "@veyyon/ai/utils/schema";
import { validateToolArguments } from "@veyyon/ai/utils/validation";

const VALUES: Record<string, unknown> = {
	"an empty object": {},
	"an object": { a: 1 },
	"an array": [1],
	"a string": "s",
	"a number": 1,
	null: null,
};

describe("a $ref to a member no schema author wrote", () => {
	for (const pointer of [
		"#/__proto__",
		"#/constructor",
		"#/toString",
		"#/$defs/__proto__",
		"#/anyOf/map",
		"#/anyOf/length",
	]) {
		for (const [kind, value] of Object.entries(VALUES)) {
			it(`${pointer} does not accept ${kind}`, () => {
				const result = validateJsonSchemaValue({ $ref: pointer, $defs: {}, anyOf: [true] }, value);
				expect(result.success).toBe(false);
				expect(result.issues).toEqual([{ path: [], message: `unresolved reference ${pointer}`, keyword: "$ref" }]);
			});
		}
	}

	for (const [kind, value] of Object.entries(VALUES)) {
		it(`#/$defs/choices/0 on a sparse array with inherited [true] does not accept ${kind}`, () => {
			const choices = Object.setPrototypeOf(new Array(1), [true]) as unknown[];
			const result = validateJsonSchemaValue({ $ref: "#/$defs/choices/0", $defs: { choices } }, value);
			expect(result.success).toBe(false);
			expect(result.issues).toEqual([
				{ path: [], message: "unresolved reference #/$defs/choices/0", keyword: "$ref" },
			]);
		});
	}

	it("still resolves an own array element by index", () => {
		const schema = { $ref: "#/$defs/choices/0", $defs: { choices: [{ type: "string" }] } };
		expect(isJsonSchemaValueValid(schema, "s")).toBe(true);
		expect(isJsonSchemaValueValid(schema, 1)).toBe(false);
	});

	it("still resolves a definition whose own name matches an inherited member", () => {
		const schema: unknown = JSON.parse('{"$ref":"#/$defs/__proto__","$defs":{"__proto__":{"type":"string"}}}');
		expect(isJsonSchemaValueValid(schema, "s")).toBe(true);
		expect(isJsonSchemaValueValid(schema, {})).toBe(false);
	});

	it("rejects the tool call that relies on it", () => {
		const parameters = { type: "object", properties: { v: { $ref: "#/__proto__" } }, required: ["v"] };
		const tool: Tool = { name: "t", description: "", parameters };
		const toolCall: ToolCall = { type: "toolCall", id: "c", name: "t", arguments: { v: {} } };
		expect(() => validateToolArguments(tool, toolCall)).toThrow("Validation failed");
	});
});

const LOOP = { $ref: "#/$defs/Loop" };

/** Definitions that lead back to themselves without consuming any of the value. */
const UNPRODUCTIVE: Record<string, Record<string, unknown>> = {
	"itself directly": { Loop: LOOP },
	"itself through another definition": { Loop: { $ref: "#/$defs/Other" }, Other: LOOP },
	"itself through allOf": { Loop: { allOf: [LOOP, LOOP] } },
	"itself through anyOf": { Loop: { anyOf: [LOOP] } },
	"itself through oneOf": { Loop: { oneOf: [LOOP] } },
	"itself through else": { Loop: { if: false, else: LOOP } },
};

describe("a definition that refers to itself on the same value", () => {
	for (const [cycle, $defs] of Object.entries(UNPRODUCTIVE)) {
		for (const [kind, value] of Object.entries(VALUES)) {
			it(`through ${cycle} does not accept ${kind}`, () => {
				expect(isJsonSchemaValueValid({ ...LOOP, $defs }, value)).toBe(false);
				// The same cycle below the root, where the instance path is not empty.
				const nested = { type: "object", properties: { v: LOOP }, $defs };
				expect(isJsonSchemaValueValid(nested, { v: value })).toBe(false);
			});
		}
	}

	it("still accepts a value another branch of the definition checks", () => {
		const schema = { ...LOOP, $defs: { Loop: { anyOf: [LOOP, { type: "object", required: ["a"] }] } } };
		expect(isJsonSchemaValueValid(schema, { a: 1 })).toBe(true);
		expect(isJsonSchemaValueValid(schema, {})).toBe(false);
	});
});

describe("a definition that refers to itself on a child value", () => {
	const node = { $ref: "#/$defs/Node" };
	const list = {
		...node,
		$defs: {
			Node: {
				type: "object",
				properties: { value: { type: "number" }, next: { anyOf: [node, { type: "null" }] } },
				required: ["value", "next"],
			},
		},
	};
	const listOf = (last: unknown, length: number): unknown => {
		let head: unknown = { value: last, next: null };
		for (let i = 1; i < length; i += 1) head = { value: i, next: head };
		return head;
	};

	for (const length of [1, 2, 100]) {
		it(`checks every node of a linked list of ${length}`, () => {
			expect(isJsonSchemaValueValid(list, listOf(0, length))).toBe(true);
			expect(isJsonSchemaValueValid(list, listOf("bad", length))).toBe(false);
		});
	}

	it("checks every node of a tree that refers to the document root", () => {
		const tree = {
			type: "object",
			properties: { name: { type: "string" }, children: { type: "array", items: { $ref: "#" } } },
			required: ["name"],
		};
		const leaf = { name: "leaf" };
		expect(isJsonSchemaValueValid(tree, { name: "a", children: [leaf, { name: "b", children: [leaf] }] })).toBe(true);
		expect(isJsonSchemaValueValid(tree, { name: "a", children: [leaf, { name: "b", children: [{}] }] })).toBe(false);
	});

	it("terminates on a circular argument and still checks it", () => {
		const circular = (value: unknown): unknown => {
			const head: Record<string, unknown> = { value };
			head.next = { value: 2, next: head };
			return head;
		};
		expect(isJsonSchemaValueValid(list, circular(1))).toBe(true);
		expect(isJsonSchemaValueValid(list, circular("bad"))).toBe(false);
	});
});
