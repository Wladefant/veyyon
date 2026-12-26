import { describe, expect, test } from "bun:test";
import { loadPage, readCappedBody } from "@veyyon/web/scrapers/types";

async function readChunks(maxBytes: number, ...chunks: string[]) {
	let cancelled = false;
	let index = 0;
	const result = await readCappedBody(
		{
			async read() {
				const chunk = chunks[index++];
				if (chunk === undefined) return { done: true, value: undefined };
				return { done: false, value: Buffer.from(chunk) };
			},
			async cancel() {
				cancelled = true;
			},
		},
		maxBytes,
	);
	return { ...result, cancelled };
}

describe("readCappedBody", () => {
	test("a tiny body retains a small buffer under the 50 MiB limit", async () => {
		const { bytes, truncated } = await readChunks(50 * 1024 * 1024, "x".repeat(200));
		expect(bytes.byteLength).toBe(200);
		expect(bytes.buffer.byteLength).toBeLessThan(1024 * 1024);
		expect(truncated).toBe(false);
	});

	test("invalid limits behave like zero and cancel nonempty streams", async () => {
		for (const limit of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
			const { bytes, truncated, cancelled } = await readChunks(limit, "x");
			expect(bytes.byteLength).toBe(0);
			expect(truncated).toBe(true);
			expect(cancelled).toBe(true);
		}
	});

	test("preserves earlier chunks when growing the buffer", async () => {
		const prefix = "a".repeat(4096);
		const { bytes, truncated } = await readChunks(8192, prefix, "bc");
		expect(bytes.toString()).toBe(`${prefix}bc`);
		expect(truncated).toBe(false);
	});

	test("cancels on an oversized first chunk", async () => {
		const { bytes, truncated, cancelled } = await readChunks(3, "abcdef");
		expect(bytes.byteLength).toBe(3);
		expect(bytes.toString()).toBe("abc");
		expect(truncated).toBe(true);
		expect(cancelled).toBe(true);
	});

	test("keeps the prefix across a chunk boundary", async () => {
		const { bytes, truncated } = await readChunks(4, "ab", "cdef");
		expect(bytes.toString()).toBe("abcd");
		expect(truncated).toBe(true);
	});

	test("only additional bytes prove truncation at the limit", async () => {
		const exact = await readChunks(3, "abc", "");
		expect(exact.bytes.toString()).toBe("abc");
		expect(exact.truncated).toBe(false);
		expect(exact.cancelled).toBe(false);
		const extra = await readChunks(3, "abc", "d");
		expect(extra.bytes.toString()).toBe("abc");
		expect(extra.truncated).toBe(true);
	});

	test("a zero limit distinguishes empty and nonempty bodies", async () => {
		const empty = await readChunks(0);
		expect(empty.bytes.byteLength).toBe(0);
		expect(empty.truncated).toBe(false);
		const nonempty = await readChunks(0, "x");
		expect(nonempty.bytes.byteLength).toBe(0);
		expect(nonempty.truncated).toBe(true);
		expect(nonempty.cancelled).toBe(true);
	});
});

async function decode(contentType: string, bytes: Buffer) {
	const realFetch = globalThis.fetch;
	globalThis.fetch = Object.assign(async () => new Response(bytes, { headers: { "Content-Type": contentType } }), {
		preconnect: realFetch.preconnect,
	});
	try {
		const page = await loadPage("https://example.test/", { maxBytes: 512 });
		return page.content;
	} finally {
		globalThis.fetch = realFetch;
	}
}

describe("loadPage charset detection", () => {
	for (const type of ["application/json", "text/plain", "text/markdown"]) {
		test(`${type} ignores embedded meta tags`, async () => {
			const text = '<meta charset="iso-8859-1"> café 東京';
			expect(await decode(type, Buffer.from(text))).toBe(text);
		});
	}

	for (const type of ["text/html", "application/xhtml+xml"]) {
		test(`${type} honors meta charset unless the header declares a charset`, async () => {
			const text = '<meta charset="windows-1252"> café';
			expect(await decode(type, Buffer.from(text, "latin1"))).toBe(text);
			expect(await decode(`${type};charset=utf-8`, Buffer.from(text))).toBe(text);
		});
	}
});
