/**
 * Only the HTTP(S) origin and path belong in diagnostics. Query names and values,
 * credentials, fragments and malformed input can all contain private data.
 * parseSSE returns the first JSON data line and skips [DONE].
 */
import { describe, expect, it } from "bun:test";
import { parseSSE, redactUrlForLog } from "@veyyon/coding-agent/mcp/json-rpc";

describe("redactUrlForLog matrix", () => {
	it("removes the entire query, including credential names and values", () => {
		const out = redactUrlForLog("https://host/path?exaApiKey=secret&ok=1&token=t&x=y");
		expect(out).toBe("https://host/path");
		expect(out).not.toContain("exaApiKey");
		expect(out).not.toContain("secret");
		expect(out).not.toContain("token=t");
		expect(out).not.toContain("token");
	});

	it("drops even seemingly harmless query parameters", () => {
		expect(redactUrlForLog("https://host/?q=1&page=2")).toBe("https://host/");
	});

	it("never echoes any part of an unparseable URL", () => {
		expect(redactUrlForLog("not a url?key=leak")).toBe("(invalid MCP URL)");
	});

	it("strips user information and fragments while preserving the endpoint", () => {
		const url = new URL("https://host:8443/path#private-fragment");
		url.username = "user";
		url.password = crypto.randomUUID();
		expect(redactUrlForLog(url.href)).toBe("https://host:8443/path");
	});

	it("rejects non-HTTP schemes without echoing the endpoint", () => {
		expect(redactUrlForLog("file:///private/path")).toBe("(invalid MCP URL)");
	});

	it("no query unchanged", () => {
		expect(redactUrlForLog("https://host/path")).toBe("https://host/path");
	});
});

describe("parseSSE matrix", () => {
	it("parses first data JSON object", () => {
		expect(parseSSE('data: {"a":1}\n\n')).toEqual({ a: 1 });
	});

	it("skips [DONE] and takes next", () => {
		expect(parseSSE('data: [DONE]\ndata: {"ok":true}\n')).toEqual({ ok: true });
	});

	it("skips non-JSON data lines", () => {
		expect(parseSSE('data: keep-alive\ndata: {"n":2}\n')).toEqual({ n: 2 });
	});

	it("falls back to whole-body JSON", () => {
		expect(parseSSE('{"fallback":true}')).toEqual({ fallback: true });
	});

	it("empty / garbage is nullish", () => {
		// tryParseJson empty body returns null, not undefined
		expect(parseSSE("")).toBeNull();
		expect(parseSSE("data: \n") == null).toBe(true);
	});
});
