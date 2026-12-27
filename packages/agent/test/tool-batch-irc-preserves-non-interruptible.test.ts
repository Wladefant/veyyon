import { describe, expect, it } from "bun:test";
import { Agent, type AgentEvent, type AgentTool } from "@veyyon/agent-core";
import { z } from "@veyyon/ai";
import { createMockModel } from "@veyyon/ai/providers/mock";

async function runBatch(source: "irc" | "user") {
	const mock = createMockModel({
		responses: [
			{
				content: [
					{ type: "toolCall", id: "poll", name: "poll", arguments: {} },
					{ type: "toolCall", id: "write", name: "write", arguments: {} },
				],
			},
		],
		handler: { content: ["done"] },
	});
	const parameters = z.object({});
	const executed: string[] = [];
	const poll: AgentTool<typeof parameters> = {
		name: "poll",
		label: "Poll",
		description: "Wait for a job",
		parameters,
		interruptible: true,
		concurrency: "shared",
		async execute(_id, _args, signal) {
			if (!signal) throw new Error("Missing poll signal");
			const aborted = Promise.withResolvers<void>();
			signal.addEventListener("abort", () => aborted.resolve(), { once: true });
			executed.push("poll");
			if (source === "user") agent.steer({ role: "user", content: "stop", timestamp: Date.now() });
			await aborted.promise;
			throw signal.reason;
		},
	};
	const write: AgentTool<typeof parameters> = {
		name: "write",
		label: "Write",
		description: "Save a file",
		parameters,
		interruptible: false,
		concurrency: "exclusive",
		async execute() {
			executed.push("write");
			return { content: [{ type: "text", text: "saved" }], details: { saved: true } };
		},
	};
	const agent = new Agent({
		initialState: { model: mock.model, systemPrompt: ["Test"], tools: [poll, write], messages: [] },
		streamFn: mock.stream,
	});
	agent.hasIrcInterrupts = () => source === "irc" && executed.includes("poll");
	const ends: Extract<AgentEvent, { type: "tool_execution_end" }>[] = [];
	agent.subscribe(event => {
		if (event.type === "tool_execution_end") ends.push(event);
	});
	await agent.prompt("go");
	expect(ends.map(end => end.toolCallId)).toEqual(["poll", "write"]);
	expect(ends[0].result.details).toMatchObject({ __skipped: true, source });
	return { executed, writeEnd: ends[1] };
}

describe("queued non-interruptible tools", () => {
	it("completes the exclusive write after peer IRC interrupts the poll", async () => {
		const { executed, writeEnd } = await runBatch("irc");
		expect(executed).toEqual(["poll", "write"]);
		expect(writeEnd.isError).toBe(false);
		expect(writeEnd.result.details).toMatchObject({ saved: true });
	});

	it("skips the exclusive write when user steering interrupts the poll", async () => {
		const { executed, writeEnd } = await runBatch("user");
		expect(executed).toEqual(["poll"]);
		expect(writeEnd.result.details).toMatchObject({ __skipped: true, source: "user" });
	});

	it("attributes cancellation of preserved non-interruptible tools to cancelled-run instead of irc", async () => {
		const mock = createMockModel({
			responses: [
				{
					content: [
						{ type: "toolCall", id: "poll", name: "poll", arguments: {} },
						{ type: "toolCall", id: "write-1", name: "write", arguments: {} },
						{ type: "toolCall", id: "write-2", name: "write", arguments: {} },
					],
				},
			],
			handler: { content: ["done"] },
		});
		const parameters = z.object({});
		const executed: string[] = [];
		const poll: AgentTool<typeof parameters> = {
			name: "poll",
			label: "Poll",
			description: "Wait for a job",
			parameters,
			interruptible: true,
			concurrency: "shared",
			async execute(_id, _args, signal) {
				if (!signal) throw new Error("Missing poll signal");
				const aborted = Promise.withResolvers<void>();
				signal.addEventListener("abort", () => aborted.resolve(), { once: true });
				executed.push("poll");
				await aborted.promise;
				throw signal.reason;
			},
		};
		let agentRef: Agent | undefined;
		const write: AgentTool<typeof parameters> = {
			name: "write",
			label: "Write",
			description: "Save a file",
			parameters,
			interruptible: false,
			concurrency: "exclusive",
			async execute(toolCallId, _args, signal) {
				executed.push(toolCallId);
				if (toolCallId === "write-1") {
					agentRef?.abort();
					if (signal?.aborted) {
						const error = new Error("aborted");
						error.name = "AbortError";
						throw error;
					}
				}
				return { content: [{ type: "text", text: "saved" }], details: { saved: true } };
			},
		};
		const agent = new Agent({
			initialState: { model: mock.model, systemPrompt: ["Test"], tools: [poll, write], messages: [] },
			streamFn: mock.stream,
		});
		agentRef = agent;
		agent.hasIrcInterrupts = () => executed.includes("poll");
		const ends: Extract<AgentEvent, { type: "tool_execution_end" }>[] = [];
		agent.subscribe(event => {
			if (event.type === "tool_execution_end") ends.push(event);
		});
		await agent.prompt("go");
		expect(executed).toEqual(["poll", "write-1"]);
		expect(ends.map(end => end.toolCallId)).toEqual(["poll", "write-1", "write-2"]);
		expect(ends[0].result.details).toMatchObject({ __skipped: true, source: "irc", entered: true });
		expect(ends[1].result.details).toMatchObject({ __skipped: true, source: "cancelled-run", entered: true });
		expect(ends[2].result.details).toMatchObject({ __skipped: true, source: "cancelled-run", entered: false });
	});
});
