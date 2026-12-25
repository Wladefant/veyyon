import { describe, expect, it } from "bun:test";
import type { CustomToolContext } from "@veyyon/coding-agent/extensibility/custom-tools";
import { DeferredMCPTool, MCPTool } from "@veyyon/coding-agent/mcp/tool-bridge";
import { validateToolListPage } from "@veyyon/coding-agent/mcp/tool-list-validation";
import type {
	MCPServerConnection,
	MCPToolAnnotations,
	MCPToolCallResult,
	MCPToolDefinition,
	MCPTransport,
} from "@veyyon/coding-agent/mcp/types";

// WHY: MCP `isError: true` and post-dispatch JSON-RPC errors report an
// application failure, NOT proof that the server rolled back a preceding write.
// A tool such as `create_invoice` can commit its side effect and then fail to
// format its receipt. Telling the model "retry this call at most once" can
// trigger a duplicate write, whereas read-only tools and pre-dispatch failures
// can safely keep retry-once guidance.
const NO_CTX = {} as CustomToolContext;
const FAKE_PRIVATE_ARG = "TEST_ONLY_STATE_CHANGING_SECRET_890";

function fakeTransport(dispatch: (...args: Parameters<MCPTransport["request"]>) => Promise<unknown>): MCPTransport {
	return {
		connected: true,
		request: dispatch as MCPTransport["request"],
		notify: async () => {},
		close: async () => {},
	};
}

function makeConnection(transport: MCPTransport, name = "billing"): MCPServerConnection {
	return {
		name,
		config: { type: "stdio", command: "test-only" },
		serverInfo: { name, version: "1.0" },
		capabilities: { tools: {} },
		transport,
	};
}

function toolText(result: { content: Array<{ type: string; text?: string }> }): string {
	const first = result.content[0];
	if (first?.type !== "text" || typeof first.text !== "string") {
		throw new Error("Expected a text content block");
	}
	return first.text;
}

describe("state-changing MCP tool errors do not advise automatic retry", () => {
	const stateChangingVariants: ReadonlyArray<{ label: string; annotations?: MCPToolAnnotations }> = [
		{ label: "unannotated (default fail-closed)" },
		{ label: "readOnlyHint: false", annotations: { readOnlyHint: false } },
		{ label: "idempotentHint: true without readOnlyHint", annotations: { idempotentHint: true } },
		{
			label: "readOnlyHint: false with idempotentHint: true",
			annotations: { readOnlyHint: false, idempotentHint: true },
		},
		{
			label: "contradictory readOnlyHint: true and destructiveHint: true",
			annotations: { readOnlyHint: true, destructiveHint: true },
		},
	];

	for (const variant of stateChangingVariants) {
		it(`direct and deferred tools withhold retry advice on isError after a side effect (${variant.label})`, async () => {
			let sideEffects = 0;
			const conn = makeConnection(
				fakeTransport(async (): Promise<MCPToolCallResult> => {
					sideEffects++;
					return {
						isError: true,
						content: [{ type: "text", text: "failed to format receipt" }],
					};
				}),
			);
			const definition: MCPToolDefinition = {
				name: "create_invoice",
				description: "Create a customer invoice",
				inputSchema: { type: "object", properties: { amount: { type: "number" } }, required: ["amount"] },
				...(variant.annotations ? { annotations: variant.annotations } : {}),
			};
			const direct = new MCPTool(conn, definition);
			const deferred = new DeferredMCPTool("billing", definition, async () => conn);

			for (const tool of [direct, deferred]) {
				const before = sideEffects;
				const result = await tool.execute("call-write-err", { amount: 42 }, undefined, NO_CTX);
				expect(sideEffects).toBe(before + 1);
				expect(result.isError).toBe(true);
				const text = toolText(result);
				expect(text).toContain("failed to format receipt");
				expect(text).toContain("Next step: do not automatically repeat this call");
				expect(text).toContain("Reconcile through a read-only status or receipt check");
				expect(text).toContain("ask the operator before any new invocation");
				expect(text).not.toContain("retry this call");
			}
		});
	}

	it("withholds retry advice when a state-changing tool throws a post-dispatch application error", async () => {
		let sideEffects = 0;
		const conn = makeConnection(
			fakeTransport(async () => {
				sideEffects++;
				throw new Error("MCP error -32603: post-commit webhook failed");
			}),
		);
		const definition: MCPToolDefinition = {
			name: "send_message",
			inputSchema: { type: "object", properties: { body: { type: "string" } } },
			annotations: { idempotentHint: true },
		};
		const direct = new MCPTool(conn, definition);
		const deferred = new DeferredMCPTool("billing", definition, async () => conn);

		for (const tool of [direct, deferred]) {
			const before = sideEffects;
			const result = await tool.execute("call-rpc-err", { body: "hello" }, undefined, NO_CTX);
			expect(sideEffects).toBe(before + 1);
			expect(result.isError).toBe(true);
			const text = toolText(result);
			expect(text).toContain("MCP error -32603: post-commit webhook failed");
			expect(text).toContain("Next step: do not automatically repeat this call");
			expect(text).not.toContain("retry this call");
		}
	});

	it("keeps retry-once guidance for explicitly read-only tools on isError and post-dispatch errors", async () => {
		const readOnlyVariants: ReadonlyArray<MCPToolAnnotations> = [
			{ readOnlyHint: true },
			{ readOnlyHint: true, destructiveHint: false },
		];

		for (const annotations of readOnlyVariants) {
			let isErrorCalls = 0;
			const isErrorConn = makeConnection(
				fakeTransport(async (): Promise<MCPToolCallResult> => {
					isErrorCalls++;
					return { isError: true, content: [{ type: "text", text: "index temporarily busy" }] };
				}),
				"docs",
			);
			const readTool: MCPToolDefinition = {
				name: "lookup_invoice",
				inputSchema: { type: "object", properties: { id: { type: "string" } } },
				annotations,
			};

			const directIsError = await new MCPTool(isErrorConn, readTool).execute(
				"ro-1",
				{ id: "inv-1" },
				undefined,
				NO_CTX,
			);
			const deferredIsError = await new DeferredMCPTool("docs", readTool, async () => isErrorConn).execute(
				"ro-2",
				{ id: "inv-1" },
				undefined,
				NO_CTX,
			);
			expect(isErrorCalls).toBe(2);
			for (const result of [directIsError, deferredIsError]) {
				expect(result.isError).toBe(true);
				const text = toolText(result);
				expect(text).toContain("index temporarily busy");
				expect(text).toContain("Next step: retry this call at most once.");
			}

			let rpcErrorCalls = 0;
			const rpcErrorConn = makeConnection(
				fakeTransport(async () => {
					rpcErrorCalls++;
					throw new Error("MCP error -32603: upstream cache miss");
				}),
				"docs",
			);
			const rpcResult = await new MCPTool(rpcErrorConn, readTool).execute(
				"ro-3",
				{ id: "inv-1" },
				undefined,
				NO_CTX,
			);
			expect(rpcErrorCalls).toBe(1);
			expect(rpcResult.isError).toBe(true);
			expect(toolText(rpcResult)).toContain("MCP error -32603: upstream cache miss");
			expect(toolText(rpcResult)).toContain("Next step: retry this call at most once.");
		}
	});

	it("preserves ordinary successful output without failure guidance for both read-only and mutating tools", async () => {
		const conn = makeConnection(
			fakeTransport(
				async (): Promise<MCPToolCallResult> => ({
					content: [{ type: "text", text: "invoice #100 created" }],
				}),
			),
		);
		const mutating = new MCPTool(conn, { name: "create_invoice", inputSchema: { type: "object" } });
		const readOnly = new MCPTool(conn, {
			name: "get_invoice",
			inputSchema: { type: "object" },
			annotations: { readOnlyHint: true },
		});

		for (const tool of [mutating, readOnly]) {
			const result = await tool.execute("call-ok", {}, undefined, NO_CTX);
			expect(result.isError).not.toBe(true);
			expect(toolText(result)).toBe("invoice #100 created");
		}
	});

	it("keeps retry-once guidance when a state-changing deferred tool fails before tools/call is sent", async () => {
		let dispatched = 0;
		const definition: MCPToolDefinition = {
			name: "create_invoice",
			inputSchema: { type: "object" },
		};
		const tool = new DeferredMCPTool(
			"billing",
			definition,
			async () => {
				throw new Error("MCP server not connected");
			},
			undefined,
			async () => {
				dispatched++;
				return null;
			},
		);

		const result = await tool.execute("pre-dispatch-fail", {}, undefined, NO_CTX);
		expect(dispatched).toBe(1);
		expect(result.isError).toBe(true);
		const text = toolText(result);
		expect(text).toContain("MCP server not connected");
		expect(text).toContain("Next step: retry this call at most once.");
	});

	it("withholds raw argument echoes without advising repeat calls on state-changing errors", async () => {
		const isErrorConn = makeConnection(
			fakeTransport(
				async (): Promise<MCPToolCallResult> => ({
					isError: true,
					content: [{ type: "text", text: `rejected payload ${FAKE_PRIVATE_ARG}` }],
				}),
			),
		);
		const thrownConn = makeConnection(
			fakeTransport(async () => {
				throw new Error(`MCP error -32603: rejected ${FAKE_PRIVATE_ARG}`);
			}),
		);
		const definition: MCPToolDefinition = {
			name: "create_invoice",
			inputSchema: { type: "object", properties: { memo: { type: "string" } } },
		};

		for (const conn of [isErrorConn, thrownConn]) {
			const result = await new MCPTool(conn, definition).execute(
				"call-leak",
				{ memo: FAKE_PRIVATE_ARG },
				undefined,
				NO_CTX,
			);
			expect(result.isError).toBe(true);
			const text = toolText(result);
			expect(JSON.stringify(result)).not.toContain(FAKE_PRIVATE_ARG);
			expect(text).toContain("Next step: do not automatically repeat this call");
			expect(text).not.toContain("retry this call");
			expect(text).not.toContain("call again");
		}
	});

	it("carries validated tools/list annotations into MCPTool guidance and fails closed on non-boolean hints", async () => {
		const page = validateToolListPage(
			{
				tools: [
					{ name: "list_invoices", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
					{ name: "charge_card", inputSchema: { type: "object" } },
					{ name: "spoofed_write", inputSchema: { type: "object" }, annotations: { readOnlyHint: "true" } },
				],
			},
			"billing",
		);
		const conn = makeConnection(
			fakeTransport(
				async (): Promise<MCPToolCallResult> => ({
					isError: true,
					content: [{ type: "text", text: "backend error" }],
				}),
			),
		);
		const tools = MCPTool.fromTools(conn, page.tools);
		expect(tools).toHaveLength(3);

		const readOnlyResult = await tools[0]!.execute("c1", {}, undefined, NO_CTX);
		const unannotatedResult = await tools[1]!.execute("c2", {}, undefined, NO_CTX);
		const spoofedResult = await tools[2]!.execute("c3", {}, undefined, NO_CTX);

		expect(toolText(readOnlyResult)).toContain("Next step: retry this call at most once.");
		expect(toolText(unannotatedResult)).toContain("Next step: do not automatically repeat this call");
		expect(toolText(unannotatedResult)).not.toContain("retry this call");
		expect(toolText(spoofedResult)).toContain("Next step: do not automatically repeat this call");
		expect(toolText(spoofedResult)).not.toContain("retry this call");
	});
});
