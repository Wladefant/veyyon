import { describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AssistantMessage } from "@veyyon/ai";
import { getBundledModel } from "@veyyon/catalog/models";
import { generateTaskLabel } from "@veyyon/coding-agent/task/label";
import { createAgentRunMonitor } from "@veyyon/coding-agent/task/run-monitor";

const assignment = "Inspect account configuration for missing settings";
const model = getBundledModel("anthropic", "claude-sonnet-4-5");
if (!model) throw new Error("Missing bundled title model");
const settings = {
	get(path: string) {
		if (path === "providers.tinyModel") return "online";
		if (path === "agent.helpers") return { title: { model: "anthropic/claude-sonnet-4-5" } };
	},
} as never;
const registry = {
	getAvailable: () => [model],
	getApiKey: async () => randomUUID(),
	resolver: () => async () => randomUUID(),
};

describe("task label cancellation", () => {
	it("aborts the active online request when the monitor stops the task", async () => {
		const started = Promise.withResolvers<AbortSignal | undefined>();
		const response = Promise.withResolvers<AssistantMessage>();
		const monitor = createAgentRunMonitor({
			index: 0,
			id: "label-cancellation",
			agent: { name: "task", description: "Task agent", systemPrompt: "Do the task.", source: "bundled" },
			task: assignment,
			assignment,
			softRequestBudget: 0,
			softRequestBudgetNotice: false,
			maxRuntimeMs: 0,
			modelRegistry: registry as never,
			settings,
			completeImpl: async (_model, _context, options) => {
				started.resolve(options.signal);
				return response.promise;
			},
		});
		try {
			const signal = await started.promise;
			expect(signal?.aborted).toBe(false);
			monitor.requestAbort("timeout");
			expect(signal?.aborted).toBe(true);
		} finally {
			response.reject(new Error("Request cancelled"));
			monitor.finish();
		}
	});

	it("skips dispatch if the task aborts while credentials are pending", async () => {
		const controller = new AbortController();
		const credentials = Promise.withResolvers<string>();
		let dispatched = false;
		const label = generateTaskLabel(
			assignment,
			{ ...registry, getApiKey: () => credentials.promise } as never,
			settings,
			undefined,
			undefined,
			async () => {
				dispatched = true;
				throw new Error("Unexpected request");
			},
			undefined,
			controller.signal,
		);
		controller.abort();
		credentials.resolve(randomUUID());
		expect(await label).toBeNull();
		expect(dispatched).toBe(false);
	});
});
