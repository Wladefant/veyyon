import { describe, expect, it } from "bun:test";
import { normalizeSchemaForMCP, normalizeSchemaForMoonshot } from "@veyyon/ai/utils/schema";

describe("Moonshot boolean subschemas", () => {
	it("coerces property schemas even when their names match keywords", () => {
		const properties = { anyVal: true, forbidden: false, additionalProperties: true };
		expect(normalizeSchemaForMoonshot({ type: "object", properties })).toEqual({
			type: "object",
			properties: { anyVal: {}, forbidden: {}, additionalProperties: {} },
		});
		expect(normalizeSchemaForMCP({ properties })).toEqual({ properties });
	});

	it("uses an open schema for either boolean in items and union branches", () => {
		for (const value of [true, false]) {
			expect(normalizeSchemaForMoonshot({ type: "array", items: value })).toEqual({ type: "array", items: {} });
			expect(normalizeSchemaForMoonshot({ anyOf: [value, { type: "string" }] })).toEqual({
				anyOf: [{}, { type: "string" }],
			});
		}
	});

	it("preserves boolean additionalProperties and defaults while walking schema-valued additionalProperties", () => {
		const properties = {
			open: { type: "object", additionalProperties: true },
			restricted: { type: "object", additionalProperties: false },
			flag: { type: "boolean", default: false },
		};
		expect(normalizeSchemaForMoonshot({ properties, additionalProperties: { type: "array", items: false } })).toEqual(
			{
				properties,
				additionalProperties: { type: "array", items: {} },
			},
		);
	});
});
