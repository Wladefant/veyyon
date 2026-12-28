import { describe, expect, it } from "bun:test";
import * as AIError from "@veyyon/ai/error";

describe("AIError.classify — structural provider errors", () => {
	it("classifies an Anthropic connection timeout as timeout + transient (no regex)", () => {
		const id = AIError.classify(new AIError.AnthropicConnectionTimeoutError());
		expect(AIError.is(id, AIError.Flag.Timeout)).toBe(true);
		expect(AIError.is(id, AIError.Flag.Transient)).toBe(true);
	});

	it("classifies an Anthropic connection error as transient", () => {
		const id = AIError.classify(new AIError.AnthropicConnectionError(new Error("ECONNRESET")));
		expect(AIError.is(id, AIError.Flag.Transient)).toBe(true);
	});

	it("maps a 5xx ProviderHttpError to transient via status", () => {
		const id = AIError.classify(new AIError.ProviderHttpError("Service Unavailable", 503));
		expect(AIError.is(id, AIError.Flag.Transient)).toBe(true);
	});

	it("maps the overloaded_error code to transient regardless of status", () => {
		const id = AIError.classify(new AIError.ProviderHttpError("Overloaded", 529, { code: "overloaded_error" }));
		expect(AIError.is(id, AIError.Flag.Transient)).toBe(true);
	});

	it("maps 401/403 to authFailed via status", () => {
		expect(
			AIError.is(AIError.classify(new AIError.ProviderHttpError("Unauthorized", 401)), AIError.Flag.AuthFailed),
		).toBe(true);
		expect(
			AIError.is(AIError.classify(new AIError.ProviderHttpError("Forbidden", 403)), AIError.Flag.AuthFailed),
		).toBe(true);
	});

	it("classifies a typed AWS credential-resolution failure as authFailed", () => {
		const id = AIError.classify(new AIError.AwsCredentialsError("opaque provider setup failure", "resolution"));
		expect(AIError.is(id, AIError.Flag.AuthFailed)).toBe(true);
	});

	it("maps the usage_limit_reached code to usageLimit on a 429", () => {
		const id = AIError.classify(
			new AIError.ProviderHttpError("Payment Required", 429, { code: "usage_limit_reached" }),
		);
		expect(AIError.is(id, AIError.Flag.UsageLimit)).toBe(true);
	});

	it("classifies Codex transport and stream failures by class identity", () => {
		const transport = new AIError.CodexWebSocketTransportError("websocket closed");
		expect(AIError.is(AIError.classify(transport), AIError.Flag.Transient)).toBe(true);
		const retryableStream = new AIError.CodexProviderStreamError("server error", { retryable: true });
		expect(AIError.is(AIError.classify(retryableStream), AIError.Flag.Transient)).toBe(true);
		const fatalStream = new AIError.CodexProviderStreamError("bad request", { retryable: false });
		expect(AIError.is(AIError.classify(fatalStream), AIError.Flag.Transient)).toBe(false);
	});

	it("refuses a plain error wearing a Codex error name", () => {
		const impostor = Object.assign(new Error("sprocket count mismatch"), {
			name: "CodexWebSocketTransportError",
		});
		expect(AIError.is(AIError.classify(impostor), AIError.Flag.Transient)).toBe(false);
	});

	it("classifies an incomplete provider stream as transient + retryable", () => {
		const err = new AIError.ProviderResponseError(
			"Google API stream ended without a finish reason (connection dropped or response truncated)",
			{ provider: "google", kind: "incomplete-stream" },
		);
		const id = AIError.classify(err);
		expect(AIError.is(id, AIError.Flag.Transient)).toBe(true);
		expect(AIError.retriable(id)).toBe(true);
	});

	it("classifies an empty provider response as transient + empty-response + retryable", () => {
		// Regression: "Cloud Code Assist API returned an empty response" matched no
		// text pattern and empty-body carried no flag, so retry/model-fallback
		// chains never engaged and the turn hard-failed.
		const err = new AIError.ProviderResponseError("Cloud Code Assist API returned an empty response", {
			provider: "google-antigravity",
			kind: "empty-body",
		});
		const id = AIError.classify(err);
		expect(AIError.is(id, AIError.Flag.Transient)).toBe(true);
		expect(AIError.is(id, AIError.Flag.EmptyResponse)).toBe(true);
		expect(AIError.retriable(id)).toBe(true);
	});

	it("classifies a thought-only provider response as transient + empty-response + retryable", () => {
		const err = new AIError.ProviderResponseError(
			"Cloud Code Assist API returned a thought-only response without final output",
			{
				provider: "google-antigravity",
				kind: "empty-output",
			},
		);
		const id = AIError.classify(err);
		expect(AIError.is(id, AIError.Flag.Transient)).toBe(true);
		expect(AIError.is(id, AIError.Flag.EmptyResponse)).toBe(true);
		expect(AIError.retriable(id)).toBe(true);
	});

	it("does not mark a terminal output provider error as transient", () => {
		const err = new AIError.ProviderResponseError("upstream error", { provider: "google", kind: "output" });
		expect(AIError.retriable(AIError.classify(err))).toBe(false);
	});
});

describe("AIError.finalize", () => {
	it("bundles id, status, error stopReason, and message for a connection timeout", async () => {
		const result = await AIError.finalize(new AIError.AnthropicConnectionTimeoutError(), {});
		expect(result.stopReason).toBe("error");
		expect(AIError.is(result.id, AIError.Flag.Timeout)).toBe(true);
		expect(AIError.is(result.id, AIError.Flag.Transient)).toBe(true);
		expect(result.message.length).toBeGreaterThan(0);
	});

	it("reports aborted when the caller signal is aborted", async () => {
		const controller = new AbortController();
		controller.abort();
		const result = await AIError.finalize(new Error("cancelled"), { signal: controller.signal });
		expect(result.stopReason).toBe("aborted");
	});

	it("surfaces the HTTP status from a ProviderHttpError", async () => {
		const result = await AIError.finalize(new AIError.ProviderHttpError("Bad Gateway", 502), {});
		expect(result.status).toBe(502);
		expect(AIError.is(result.id, AIError.Flag.Transient)).toBe(true);
	});

	it("keeps an incomplete-stream provider error retryable through finalize + classifyMessage", async () => {
		const result = await AIError.finalize(
			new AIError.ProviderResponseError("stream ended without a finish reason", { kind: "incomplete-stream" }),
			{},
		);
		expect(result.stopReason).toBe("error");
		expect(AIError.retriable(result.id)).toBe(true);
		// The transient flag survives a re-classify from the persisted message fields.
		const reId = AIError.classifyMessage({ errorId: result.id, errorMessage: result.message });
		expect(AIError.retriable(reId)).toBe(true);
	});
});

describe("aierr flag helpers", () => {
	it("compose then has round-trips multiple flags", () => {
		const id = AIError.create(AIError.Flag.ThinkingLoop, AIError.Flag.Transient);
		expect(AIError.is(id, AIError.Flag.ThinkingLoop)).toBe(true);
		expect(AIError.is(id, AIError.Flag.Transient)).toBe(true);
		expect(AIError.is(id, AIError.Flag.Timeout)).toBe(false);
	});

	it("treats transient and usageLimit ids as retryable", () => {
		expect(AIError.retriable(AIError.create(AIError.Flag.Transient))).toBe(true);
		expect(AIError.retriable(AIError.create(AIError.Flag.UsageLimit))).toBe(true);
	});

	it("recognizes explicit transient stream parse diagnostics without broad text false positives", () => {
		const message = "JSON Parse error: Unterminated string";
		expect(AIError.isTransientStreamParseError(new Error(message))).toBe(true);
		expect(AIError.isTransientStreamParseError(new Error("response truncated"))).toBe(true);
		expect(AIError.isTransientStreamParseError(new Error("rate_limit_error"))).toBe(false);
		expect(AIError.isTransientStreamParseError(new Error("401 Unauthorized"))).toBe(false);
		expect(AIError.isTransientStreamParseError(new Error("Request was aborted"))).toBe(false);
		expect(AIError.isTransientStreamParseError(message)).toBe(true);
		expect(AIError.isTransientStreamParseError("Unexpected end of JSON input")).toBe(true);
		expect(AIError.isTransientStreamParseError("SyntaxError: Unexpected end of JSON input")).toBe(true);
		expect(AIError.isTransientStreamParseError("JSON Parse error: Unexpected EOF")).toBe(true);
		expect(AIError.isTransientStreamParseError("Unterminated string in JSON")).toBe(true);
		expect(AIError.isTransientStreamParseError("Unterminated string in JSON at position 42")).toBe(true);
		expect(AIError.isTransientStreamParseError("Unterminated string in JSON at position 42 (line 1 column 43)")).toBe(
			true,
		);
		expect(AIError.isTransientStreamParseError("JSON.parse: unexpected end of data at line 1 column 8")).toBe(true);
		expect(
			AIError.isTransientStreamParseError("JSON.parse: unexpected end of data at line 1 column 8 of the JSON data"),
		).toBe(true);
		expect(AIError.isTransientStreamParseError("JSON.parse: unterminated string literal")).toBe(true);
		expect(AIError.isTransientStreamParseError("JSON Parse error: truncated")).toBe(true);
		expect(AIError.isTransientStreamParseError("Unexpected EOF")).toBe(true);
		expect(AIError.isTransientStreamParseError("Unexpected EOF while parsing JSON")).toBe(true);
		expect(AIError.isTransientStreamParseError("Unexpected EOF (line 1, column 12)")).toBe(true);
		expect(AIError.isTransientStreamParseError("SSE parse error: unexpected EOF")).toBe(true);
		expect(AIError.isTransientStreamParseError("EOF while parsing")).toBe(true);
		expect(AIError.isTransientStreamParseError("EOF while parsing a value at line 1 column 12")).toBe(true);
		expect(AIError.isTransientStreamParseError("truncated")).toBe(false);
		expect(AIError.isTransientStreamParseError("end of file")).toBe(false);
		expect(AIError.isTransientStreamParseError("Unexpected token in JSON")).toBe(false);
		expect(AIError.isTransientStreamParseError("rate_limit_error")).toBe(false);
		expect(AIError.isTransientStreamParseError("401 Unauthorized")).toBe(false);
		expect(AIError.isTransientStreamParseError("401 Unauthorized: unexpected EOF in credentials file")).toBe(false);
		expect(
			AIError.isTransientStreamParseError(new Error("401 Unauthorized: unexpected EOF in credentials file")),
		).toBe(false);
		expect(AIError.isTransientStreamParseError("403 Forbidden: JSON Parse error: Unexpected EOF")).toBe(false);
		expect(AIError.isTransientStreamParseError("400 Bad Request: Unexpected end of JSON input")).toBe(false);
		expect(AIError.isTransientStreamParseError("404 Not Found: Unexpected end of JSON input")).toBe(false);
		expect(AIError.isTransientStreamParseError("422 Unprocessable Entity: Unexpected end of JSON input")).toBe(false);
		expect(AIError.isTransientStreamParseError("429 Too Many Requests: Unexpected end of JSON input")).toBe(false);
		expect(AIError.isTransientStreamParseError("unexpected EOF in credentials file")).toBe(false);
		expect(AIError.isTransientStreamParseError("Unexpected EOF in JSON credentials file")).toBe(false);
		expect(AIError.isTransientStreamParseError("JSON Parse error: Unexpected EOF in credentials file")).toBe(false);
		expect(AIError.isTransientStreamParseError(new Error("unexpected EOF in credentials file"))).toBe(false);
		expect(AIError.isTransientStreamParseError(new Error("Unexpected EOF in JSON credentials file"))).toBe(false);
		expect(
			AIError.isTransientStreamParseError(new Error("JSON Parse error: Unexpected EOF in credentials file")),
		).toBe(false);
		expect(AIError.isTransientStreamParseError("EOF while parsing credentials file")).toBe(false);
		expect(AIError.isTransientStreamParseError("Request was aborted")).toBe(false);
		expect(AIError.isTransientStreamParseError("")).toBe(false);
		expect(AIError.isTransientStreamParseError(undefined)).toBe(false);
		expect(AIError.isTransientStreamParseError(null)).toBe(false);
		expect(AIError.isTransientStreamParseError({ message: "Unexpected end of JSON input" })).toBe(false);
		expect(AIError.isTransientStreamParseError(`JSON Parse error:${" ".repeat(50_000)}x`)).toBe(false);
		expect(AIError.isTransientStreamParseError(`Unexpected EOF${" ".repeat(50_000)}x`)).toBe(false);
		expect(AIError.isTransientStreamParseError(`${" ".repeat(50_000)}x`)).toBe(false);
		expect(
			AIError.isTransientStreamParseError(
				new Error("Unexpected EOF\n    at JSON.parse (<anonymous>)\n    at read (/repo/src/stream.ts:1:1)"),
			),
		).toBe(true);
		expect(
			AIError.isTransientStreamParseError(new AIError.ProviderHttpError("Unexpected end of JSON input", 401)),
		).toBe(false);
		expect(AIError.isTransientStreamParseError(Object.assign(new Error("Unexpected EOF"), { statusCode: 429 }))).toBe(
			false,
		);
		expect(AIError.isTransientStreamParseError(Object.assign(new Error("Unexpected EOF"), { status: 500 }))).toBe(
			false,
		);
		expect(
			AIError.isTransientStreamParseError(
				Object.assign(new Error("Unexpected EOF"), { status: "error", response: { status: 401 } }),
			),
		).toBe(false);
		expect(
			AIError.isTransientStreamParseError(
				Object.assign(new Error("Unexpected EOF"), { status: 0, statusCode: 503 }),
			),
		).toBe(false);
		expect(
			AIError.isTransientStreamParseError(
				Object.assign(new Error("Unexpected EOF"), { status: " ".repeat(50_000), response: { status: "502" } }),
			),
		).toBe(false);
	});

	it("rejects inline stack= text with huge whitespace in linear time", () => {
		const pathological = new Error(`Unexpected EOF stack=error${" ".repeat(16_000)}x`);
		const start = performance.now();
		const result = AIError.isTransientStreamParseError(pathological);
		const elapsedMs = performance.now() - start;
		expect(result).toBe(false);
		expect(elapsedMs).toBeLessThan(50);
	});
});
