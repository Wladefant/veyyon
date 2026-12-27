import { describe, expect, it } from "bun:test";
import { BlobStore } from "../src/session/blob-store";
import type { FileEntry } from "../src/session/session-entries";
import { prepareEntryForPersistence } from "../src/session/session-persistence";
import { registerToolResultCodecs } from "../src/session/tool-result-codecs";

const store = new BlobStore(".");
const marker = "[Unserializable: getter threw]";

function entry(details: unknown, toolName = "probe", content: Array<{ type: "text"; text: string }> = []): FileEntry {
	return {
		type: "message",
		id: "result",
		parentId: null,
		timestamp: new Date(0).toISOString(),
		message: {
			role: "toolResult",
			toolCallId: "call",
			toolName,
			content,
			details,
			isError: false,
			timestamp: 1,
		},
	};
}

function written(details: unknown, toolName = "probe", content: Array<{ type: "text"; text: string }> = []): unknown {
	return JSON.parse(JSON.stringify(prepareEntryForPersistence(entry(details, toolName, content), store))).message
		.details;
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

	it("slims a codec-managed lazy getter without materializing it and preserves live-object cleanup", () => {
		const tracked = new WeakMap<object, { body: string; tag: { startLine: number; from: "rows" } }>();
		registerToolResultCodecs([
			{
				toolName: "lazy-codec-probe",
				slim(details, content) {
					if (typeof details !== "object" || details === null || !("displayContent" in details)) return details;
					const display = (details as { displayContent?: unknown }).displayContent;
					if (typeof display !== "object" || display === null) return details;
					const first = content[0];
					const body = first?.type === "text" ? first.text : undefined;
					const loaded = tracked.get(display);
					if (loaded !== undefined) {
						if (loaded.body === body) return { ...details, displayContent: loaded.tag };
						tracked.delete(display);
					}
					return details;
				},
				restore() {},
			},
		]);

		let reads = 0;
		const display = {
			get text() {
				reads++;
				return "rebuilt card text";
			},
			startLine: 1,
		};
		tracked.set(display, { body: "1:rebuilt card text", tag: { startLine: 1, from: "rows" } });

		expect(
			written({ displayContent: display }, "lazy-codec-probe", [{ type: "text", text: "1:rebuilt card text" }]),
		).toEqual({
			displayContent: { startLine: 1, from: "rows" },
		});
		expect(reads).toBe(0);
		expect(tracked.has(display)).toBe(true);

		expect(written({ displayContent: display }, "lazy-codec-probe", [{ type: "text", text: "[pruned]" }])).toEqual({
			displayContent: { text: "rebuilt card text", startLine: 1 },
		});
		expect(reads).toBe(1);
		expect(tracked.has(display)).toBe(false);
	});

	it("falls back to snapshotting when a codec-backed tool result has a throwing getter", () => {
		registerToolResultCodecs([
			{
				toolName: "throwing-codec-probe",
				slim(details) {
					if (typeof details !== "object" || details === null) return details;
					const record = details as Record<string, unknown>;
					if (record.payload === "slim") return { ...record, payload: "slimmed" };
					return details;
				},
				restore() {},
			},
		]);

		const throwingPayload = {
			get payload() {
				return fail();
			},
			sibling: 1,
		};
		expect(written(throwingPayload, "throwing-codec-probe")).toEqual({ payload: marker, sibling: 1 });

		const throwingSibling = {
			payload: "slim",
			get broken() {
				return fail();
			},
			ok: 2,
		};
		expect(written(throwingSibling, "throwing-codec-probe")).toEqual({
			payload: "slimmed",
			broken: marker,
			ok: 2,
		});
	});
});
