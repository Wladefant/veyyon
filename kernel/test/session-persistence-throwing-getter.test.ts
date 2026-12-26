import { describe, expect, it } from "bun:test";
import { BlobStore } from "../src/session/blob-store";
import type { FileEntry } from "../src/session/session-entries";
import { prepareEntryForPersistence } from "../src/session/session-persistence";

const store = new BlobStore(".");
const marker = "[Unserializable: getter threw]";

function entry(details: unknown): FileEntry {
	return {
		type: "message",
		id: "result",
		parentId: null,
		timestamp: new Date(0).toISOString(),
		message: {
			role: "toolResult",
			toolCallId: "call",
			toolName: "probe",
			content: [],
			details,
			isError: false,
			timestamp: 1,
		},
	};
}

function written(details: unknown): unknown {
	return JSON.parse(JSON.stringify(prepareEntryForPersistence(entry(details), store))).message.details;
}

function fail(): never {
	throw new Error("boom");
}

describe("session persistence with enumerable getters", () => {
	it("keeps siblings on both sides of an unreadable field", () => {
		const details = {
			before: 1,
			get broken() {
				return fail();
			},
			after: 2,
		};
		expect(written(details)).toEqual({ before: 1, broken: marker, after: 2 });
		expect(Object.getOwnPropertyDescriptor(details, "broken")?.get).toBeDefined();
	});

	it("preserves nested objects and array positions", () => {
		const items = [
			{
				nested: {
					get broken() {
						return fail();
					},
				},
			},
			null,
			3,
		];
		Object.defineProperty(items, 1, { enumerable: true, get: fail });
		expect(written({ items })).toEqual({ items: [{ nested: { broken: marker } }, marker, 3] });
	});

	for (const key of ["type", "data", "mimeType", "thinkingSignature"]) {
		it(`reads a throwing ${key} getter once during block detection`, () => {
			let reads = 0;
			const details = { type: "thinking", data: "small" };
			Object.defineProperty(details, key, {
				enumerable: true,
				get() {
					reads++;
					return fail();
				},
			});
			expect(written(details)).toEqual({ type: "thinking", data: "small", [key]: marker });
			expect(reads).toBe(1);
		});
	}

	it("snapshots successful getters before a later copy and during serialization", () => {
		let reads = 0;
		const shared = {
			get type() {
				if (++reads > 1) return fail();
				return "ok";
			},
			jsonlEvents: [],
		};
		expect(written([shared, shared])).toEqual([{ type: "ok" }, { type: "ok" }]);
		expect(reads).toBe(1);
	});

	it("shares an unchanged plain entry", () => {
		const original = entry({ items: [{ value: 1 }] });
		expect(prepareEntryForPersistence(original, store)).toBe(original);
	});
});
