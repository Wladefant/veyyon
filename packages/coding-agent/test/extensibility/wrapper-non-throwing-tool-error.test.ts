import { describe, expect, it } from "bun:test";
import type { AgentTool } from "@veyyon/agent-core";
import type { ExtensionRunner } from "@veyyon/coding-agent/extensibility/extensions/runner";
import { ExtensionToolWrapper } from "@veyyon/coding-agent/extensibility/extensions/wrapper";
import { type } from "arktype";

const content = [{ type: "text" as const, text: "original" }];
const replacement = [{ type: "text" as const, text: "rewritten" }];

async function runTool(isError: boolean | undefined, rewrite?: { content: typeof replacement; isError?: boolean }) {
	const tool = {
		name: "example",
		label: "Example",
		summary: "Return a result",
		description: "Return a result",
		parameters: type({}),
		execute: async () => ({ content, details: {}, ...(isError === undefined ? {} : { isError }) }),
	} as unknown as AgentTool;
	let observed: boolean | undefined;
	const runner = {
		hasHandlers: (event: string) => event === "tool_result",
		hasUI: () => false,
		emitToolResult: async (event: { isError: boolean }) => {
			observed = event.isError;
			return rewrite;
		},
	} as unknown as ExtensionRunner;
	const result = await new ExtensionToolWrapper(tool, runner).execute("call", {} as never, undefined, undefined, {
		settings: { get: (path: string) => (path === "tools.approvalMode" ? "yolo" : undefined) },
		sessionManager: { getSessionId: () => "wrapper-test", getCwd: () => process.cwd() },
	} as never);
	return { observed, result };
}

describe("non-throwing tool results", () => {
	it("reports a returned error to an observing handler", async () => {
		const { observed, result } = await runTool(true);
		expect(observed).toBe(true);
		expect(result.isError).toBe(true);
		expect(result.content).toEqual(content);
	});

	it("keeps the error when a handler rewrites only content", async () => {
		const { result } = await runTool(true, { content: replacement });
		expect(result.content).toEqual(replacement);
		expect(result.isError).toBe(true);
	});

	it("allows a handler to clear a returned error", async () => {
		const { observed, result } = await runTool(true, { content: replacement, isError: false });
		expect(observed).toBe(true);
		expect(result.content).toEqual(replacement);
		expect(result.isError ?? false).toBe(false);
	});

	for (const flag of [false, undefined]) {
		it(`keeps a successful result with isError ${flag} successful after rewriting`, async () => {
			const { observed, result } = await runTool(flag, { content: replacement });
			expect(observed).toBe(false);
			expect(result.content).toEqual(replacement);
			expect(result.isError ?? false).toBe(false);
		});
	}
});
