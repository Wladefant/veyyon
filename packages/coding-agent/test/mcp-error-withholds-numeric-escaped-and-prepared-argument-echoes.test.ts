import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { CustomToolContext } from "@veyyon/coding-agent/extensibility/custom-tools";
import { DeferredMCPTool, MCPTool } from "@veyyon/coding-agent/mcp/tool-bridge";
import type {
	MCPServerConnection,
	MCPToolCallResult,
	MCPToolDefinition,
	MCPTransport,
} from "@veyyon/coding-agent/mcp/types";
import { TempDir } from "@veyyon/utils";

// WHY: `containsRawToolArgument` only checked literal substring matches against
// raw string leaves of `rawParams`. Numeric credentials (PIN/OTP/account IDs),
// JSON-escaped or double-escaped string echoes, resolved `local://` host paths,
// and provider-transformed outbound values all slipped through both `buildResult`
// (`isError: true`, leaving model text AND `details.rawContent` exposed) and
// `buildErrorResult` (thrown server errors) for direct and deferred MCP tools.
//
// Class closed: any echoed raw or prepared outbound string/numeric argument leaf
// (literal, JSON-escaped, double-escaped, or `\uXXXX`-escaped) in either an
// `isError: true` MCP response or a thrown server error is withheld with no
// `details.rawContent` leak, while unrelated numeric codes (e.g. HTTP 500 or
// JSON-RPC -32601) and schema key names are preserved.
//
// Gap left: binary/non-UTF-8 encodings (e.g. server-side base64 or custom hash
// transforms of an argument) are outside literal/JSON-escape detection.

const NO_CTX = {} as CustomToolContext;

const verifyToolDefinition: MCPToolDefinition = {
	name: "verify_action",
	description: "Synthetic MCP tool for error-echo withholding tests",
	inputSchema: {
		type: "object",
		properties: {
			otp: { type: "number" },
			token: { type: "string" },
			image_path: { type: "string" },
			line: { type: "number" },
			count: { type: "number" },
			nested: { type: "object" },
		},
	},
};

function fakeTransport(dispatch: (...args: Parameters<MCPTransport["request"]>) => Promise<unknown>): MCPTransport {
	return {
		connected: true,
		request: dispatch as MCPTransport["request"],
		notify: async () => {},
		close: async () => {},
	};
}

function makeConnection(transport: MCPTransport, name = "vault"): MCPServerConnection {
	return {
		name,
		config: { type: "stdio", command: "test-only" },
		serverInfo: { name, version: "1.0" },
		capabilities: { tools: {} },
		transport,
	};
}

function makeToolPair(
	dispatch: (...args: Parameters<MCPTransport["request"]>) => Promise<unknown>,
	definition: MCPToolDefinition = verifyToolDefinition,
): ReadonlyArray<{ kind: string; tool: MCPTool | DeferredMCPTool }> {
	const connection = makeConnection(fakeTransport(dispatch));
	return [
		{ kind: "MCPTool", tool: new MCPTool(connection, definition) },
		{ kind: "DeferredMCPTool", tool: new DeferredMCPTool("vault", definition, async () => connection) },
	];
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	const first = result.content[0];
	if (first?.type !== "text" || typeof first.text !== "string") {
		throw new Error("Expected a text content block");
	}
	return first.text;
}

describe("MCP tool errors withhold numeric, JSON-escaped, and prepared argument echoes", () => {
	const numericEchoes = [
		{ label: "plain sentence", text: "invalid OTP 482731" },
		{ label: "JSON field", text: '{"error":"rejected","otp":482731}' },
		{ label: "JSON stringified number", text: '{"error":"rejected","otp":"482731"}' },
		{ label: "trailing punctuation", text: "invalid OTP 482731." },
	] as const;

	for (const echo of numericEchoes) {
		it(`withholds nested numeric arguments echoed in isError responses (${echo.label})`, async () => {
			for (const { tool } of makeToolPair(
				async (): Promise<MCPToolCallResult> => ({
					isError: true,
					content: [{ type: "text", text: echo.text }],
				}),
			)) {
				const result = await tool.execute("call-num-iserror", { nested: { otp: 482731 } }, undefined, NO_CTX);
				expect(result.isError).toBe(true);
				expect(textOf(result)).toContain("withheld");
				expect(result.details?.rawContent).toBeUndefined();
				expect(JSON.stringify(result)).not.toContain("482731");
			}
		});

		it(`withholds nested numeric arguments echoed in thrown server errors (${echo.label})`, async () => {
			for (const { tool } of makeToolPair(async () => {
				throw new Error(`MCP error -32602: ${echo.text}`);
			})) {
				const result = await tool.execute("call-num-throw", { nested: { otp: 482731 } }, undefined, NO_CTX);
				expect(result.isError).toBe(true);
				expect(textOf(result)).toContain("withheld");
				expect(result.details?.rawContent).toBeUndefined();
				expect(JSON.stringify(result)).not.toContain("482731");
			}
		});
	}

	it("does not falsely withhold unrelated numeric status or error codes when short numbers are passed", async () => {
		const controls = [
			{ args: { line: 1, count: 0 }, text: "MCP error -32601: HTTP 500 upstream failure" },
			{ args: { line: 42, count: 5 }, text: "rate limit 42.5 exceeded" },
			{ args: { otp: 482731 }, text: "otp is required by server policy" },
		] as const;

		for (const control of controls) {
			for (const { tool } of makeToolPair(
				async (): Promise<MCPToolCallResult> => ({
					isError: true,
					content: [{ type: "text", text: control.text }],
				}),
			)) {
				const result = await tool.execute("call-num-control", control.args, undefined, NO_CTX);
				expect(result.isError).toBe(true);
				expect(textOf(result)).toContain(control.text);
				expect(textOf(result)).not.toContain("withheld");
				expect(result.details?.rawContent).toEqual([{ type: "text", text: control.text }]);
			}
		}
	});

	const escapedCases = [
		{
			label: "JSON-escaped quote",
			value: 'ab"cd',
			echo: '{"token":"ab\\"cd"}',
			forbidden: ['ab"cd', 'ab\\"cd'],
		},
		{
			label: "JSON-escaped backslash",
			value: "dir\\secret-leaf",
			echo: '{"token":"dir\\\\secret-leaf"}',
			forbidden: ["dir\\secret-leaf", "dir\\\\secret-leaf"],
		},
		{
			label: "JSON-escaped newline",
			value: "line-one\nline-two",
			echo: '{"token":"line-one\\nline-two"}',
			forbidden: ["line-one\nline-two", "line-one\\nline-two"],
		},
		{
			label: "double-escaped JSON string",
			value: 'xy"zw',
			echo: '{\\"token\\":\\"xy\\\\\\"zw\\"}',
			forbidden: ['xy"zw', 'xy\\"zw', 'xy\\\\\\"zw'],
		},
		{
			label: "JSON unicode escape",
			value: 'uni"tok',
			echo: '{"token":"uni\\u0022tok"}',
			forbidden: ['uni"tok', "uni\\u0022tok"],
		},
		{
			label: "JSON escaped forward slash",
			value: "/private/token-775",
			echo: '{"token":"\\/private\\/token-775"}',
			forbidden: ["/private/token-775", "\\/private\\/token-775"],
		},
	] as const;

	for (const testCase of escapedCases) {
		it(`withholds ${testCase.label} in isError responses and thrown errors`, async () => {
			for (const { tool } of makeToolPair(
				async (): Promise<MCPToolCallResult> => ({
					isError: true,
					content: [{ type: "text", text: testCase.echo }],
				}),
			)) {
				const result = await tool.execute("call-esc-iserror", { token: testCase.value }, undefined, NO_CTX);
				expect(result.isError).toBe(true);
				expect(textOf(result)).toContain("withheld");
				expect(result.details?.rawContent).toBeUndefined();
				for (const needle of testCase.forbidden) {
					expect(JSON.stringify(result)).not.toContain(needle);
				}
			}

			for (const { tool } of makeToolPair(async () => {
				throw new Error(`MCP error -32602: ${testCase.echo}`);
			})) {
				const result = await tool.execute("call-esc-throw", { token: testCase.value }, undefined, NO_CTX);
				expect(result.isError).toBe(true);
				expect(textOf(result)).toContain("withheld");
				expect(result.details?.rawContent).toBeUndefined();
				for (const needle of testCase.forbidden) {
					expect(JSON.stringify(result)).not.toContain(needle);
				}
			}
		});
	}

	it("withholds resolved local:// host paths echoed in isError responses and thrown errors", async () => {
		using tempDir = TempDir.createSync("@veyyon-mcp-echo-local-");
		const artifactsDir = tempDir.join("artifacts");
		const localDir = path.join(artifactsDir, "local");
		await fs.mkdir(localDir, { recursive: true });
		const filePath = path.join(localDir, "private-artifact-775.png");
		await fs.writeFile(filePath, "png-bytes", "utf8");
		const resolvedPath = await fs.realpath(filePath);
		const ctx = {
			localProtocolOptions: {
				getArtifactsDir: () => artifactsDir,
				getSessionId: () => "session-echo-test",
			},
		} as CustomToolContext;

		for (const echoed of [`cannot read ${resolvedPath}`, JSON.stringify({ failedPath: resolvedPath })]) {
			for (const { tool } of makeToolPair(
				async (): Promise<MCPToolCallResult> => ({
					isError: true,
					content: [{ type: "text", text: echoed }],
				}),
			)) {
				const result = await tool.execute(
					"call-local-iserror",
					{ image_path: "local://private-artifact-775.png" },
					undefined,
					ctx,
				);
				expect(result.isError).toBe(true);
				expect(textOf(result)).toContain("withheld");
				expect(result.details?.rawContent).toBeUndefined();
				expect(JSON.stringify(result)).not.toContain(resolvedPath);
				expect(JSON.stringify(result)).not.toContain(JSON.stringify(resolvedPath).slice(1, -1));
			}

			for (const { tool } of makeToolPair(async () => {
				throw new Error(`MCP error -32603: ${echoed}`);
			})) {
				const result = await tool.execute(
					"call-local-throw",
					{ image_path: "local://private-artifact-775.png" },
					undefined,
					ctx,
				);
				expect(result.isError).toBe(true);
				expect(textOf(result)).toContain("withheld");
				expect(result.details?.rawContent).toBeUndefined();
				expect(JSON.stringify(result)).not.toContain(resolvedPath);
				expect(JSON.stringify(result)).not.toContain(JSON.stringify(resolvedPath).slice(1, -1));
			}
		}
	});

	it("withholds provider-transformed outbound arguments echoed in isError responses and thrown errors", async () => {
		const rawToken = "RAW_CALLER_TOKEN_775";
		const outboundToken = "TRANSFORMED_OUTBOUND_TOKEN_775";
		const ctx = {
			obfuscateProviderText: (text: string) => text.replaceAll(rawToken, outboundToken),
		} as CustomToolContext;

		for (const { tool } of makeToolPair(
			async (): Promise<MCPToolCallResult> => ({
				isError: true,
				content: [{ type: "text", text: `upstream rejected ${outboundToken}` }],
			}),
		)) {
			const result = await tool.execute("call-transformed-iserror", { token: rawToken }, undefined, ctx);
			expect(result.isError).toBe(true);
			expect(textOf(result)).toContain("withheld");
			expect(result.details?.rawContent).toBeUndefined();
			expect(JSON.stringify(result)).not.toContain(outboundToken);
			expect(JSON.stringify(result)).not.toContain(rawToken);
		}

		for (const { tool } of makeToolPair(async () => {
			throw new Error(`MCP error -32602: upstream rejected ${outboundToken}`);
		})) {
			const result = await tool.execute("call-transformed-throw", { token: rawToken }, undefined, ctx);
			expect(result.isError).toBe(true);
			expect(textOf(result)).toContain("withheld");
			expect(result.details?.rawContent).toBeUndefined();
			expect(JSON.stringify(result)).not.toContain(outboundToken);
			expect(JSON.stringify(result)).not.toContain(rawToken);
		}
	});
});
