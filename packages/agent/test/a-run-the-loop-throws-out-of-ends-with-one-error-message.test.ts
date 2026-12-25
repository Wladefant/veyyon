/**
 * A run the agent loop throws out of ends with one assistant error message:
 * appended to the transcript, recorded in `state.error`, and carried by
 * `agent_end`. A run that was aborted before the throw ends `aborted` with the
 * abort's reason, not `error` with the thrown text. An Anthropic output-blocked
 * failure on a streamed assistant message ends that message, keeping what it
 * streamed, rather than replacing it with an empty one; a failure after that
 * message already ended starts a new one instead of reopening the finished one.
 *
 * Gap: the output-blocked variant with no streamed message, emitted as a full
 * turn, is covered in agent.test.ts.
 */
import { describe, expect, it, vi } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { Agent, type AgentEvent, type AgentMessage, type StreamFn } from "@veyyon/agent-core";
import { agentLoop } from "@veyyon/agent-core/agent-loop";
import type { Model } from "@veyyon/ai";
import * as AIError from "@veyyon/ai/error";
import { createMockModel } from "@veyyon/ai/providers/mock";
import { AssistantMessageEventStream } from "@veyyon/ai/utils/event-stream";
import { createAssistantMessage, createUserMessage, identityConverter, requireBundledModel } from "./helpers";

interface Settled {
	agent: Agent;
	ends: Array<Extract<AgentEvent, { type: "agent_end" }>>;
}

async function settle(agent: Agent): Promise<Settled> {
	const ends: Settled["ends"] = [];
	agent.subscribe(event => {
		if (event.type === "agent_end") ends.push(event);
	});
	await agent.prompt("go");
	return { agent, ends };
}

function expectOneErrorMessage({ agent, ends }: Settled, stopReason: "error" | "aborted", text: string): void {
	const last = agent.state.messages.at(-1);
	expect(last).toMatchObject({ role: "assistant", stopReason, errorMessage: text });
	expect(agent.state.messages.map(message => message.role)).toEqual(["user", "assistant"]);
	expect(agent.state.error).toBe(text);
	expect(ends).toHaveLength(1);
	expect(ends[0]!.messages).toEqual(agent.state.messages.slice(-1));
}

async function expireCodexOpen<T>(
	budgetMs: number,
	run: (model: Model, streamFn: StreamFn) => Promise<T>,
): Promise<T | undefined> {
	const mock = createMockModel({ handler: { content: ["late response"] } });
	const model = requireBundledModel("openai-codex", "gpt-5.1-codex");
	const opened = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let requestSignal: AbortSignal | undefined;
	let attempts = 0;
	let turn: Promise<T> | undefined;
	vi.useFakeTimers();
	try {
		turn = run(model, async (_model, context, options) => {
			attempts++;
			requestSignal = options?.signal;
			opened.resolve();
			await release.promise;
			return mock.stream(mock.model, context);
		});
		await opened.promise;
		expect(requestSignal?.aborted).toBe(false);
		vi.advanceTimersByTime(budgetMs);
		const result = await Promise.race([turn, setImmediate(undefined)]);
		expect(requestSignal?.aborted).toBe(true);
		expect(attempts).toBe(1);
		return result;
	} finally {
		vi.useRealTimers();
		release.resolve();
		await turn?.catch(() => undefined);
	}
}

describe("a run the loop throws out of ends with one error message", () => {
	it("records a provider stream failure as an error", async () => {
		const mock = createMockModel();
		const agent = new Agent({
			initialState: { model: mock.model, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: () => {
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => stream.fail(new Error("connection reset")));
				return stream;
			},
		});

		expectOneErrorMessage(await settle(agent), "error", "connection reset");
	});

	it("rejects the raw loop when the Codex request does not open by its deadline", async () => {
		const error = await expireCodexOpen(20, (model, streamFn) =>
			agentLoop(
				[createUserMessage("go")],
				{ systemPrompt: ["Test"], messages: [] },
				{ model, convertToLlm: identityConverter, streamFirstEventTimeoutMs: 20 },
				undefined,
				streamFn,
			)
				.result()
				.then(
					() => undefined,
					(error: unknown) => error,
				),
		);
		expect(error).toBeInstanceOf(AIError.StreamTimeoutError);
	});

	it("emits one retryable assistant error when the Codex request does not open", async () => {
		const budgetMs = 50;
		const previousBudget = process.env.VEYYON_OPENAI_STREAM_FIRST_EVENT_TIMEOUT_MS;
		const mock = createMockModel({ handler: { content: ["late response"] } });
		const model = requireBundledModel("openai-codex", "gpt-5.1-codex");
		const release = Promise.withResolvers<void>();
		let requestSignal: AbortSignal | undefined;
		let attempts = 0;
		const agent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: async (_model, context, options) => {
				attempts++;
				requestSignal = options?.signal;
				await release.promise;
				return mock.stream(mock.model, context);
			},
		});
		let guard: NodeJS.Timeout | undefined;
		process.env.VEYYON_OPENAI_STREAM_FIRST_EVENT_TIMEOUT_MS = String(budgetMs);
		try {
			// Agent yields to its listeners before it opens the stream.
			const deadline = Promise.withResolvers<never>();
			guard = setTimeout(
				() => deadline.reject(new Error("Agent did not settle after the Codex open deadline")),
				2_000,
			);
			const result = await Promise.race([settle(agent), deadline.promise]);
			expect(requestSignal?.aborted).toBe(true);
			expect(attempts).toBe(1);
			expectOneErrorMessage(result, "error", `OpenAI Codex timed out after ${budgetMs} ms opening the stream`);
			const message = agent.state.messages.at(-1);
			if (message?.role !== "assistant") throw new Error("Agent did not emit an assistant error");
			const classification = AIError.classifyMessage(message);
			expect(AIError.is(classification, AIError.Flag.Timeout)).toBe(true);
			expect(AIError.retriable(classification, { replayUnsafe: false })).toBe(true);
		} finally {
			clearTimeout(guard);
			if (previousBudget === undefined) {
				delete process.env.VEYYON_OPENAI_STREAM_FIRST_EVENT_TIMEOUT_MS;
			} else {
				process.env.VEYYON_OPENAI_STREAM_FIRST_EVENT_TIMEOUT_MS = previousBudget;
			}
			agent.abort("Codex fixture cleanup");
			release.resolve();
		}
	});

	it("records a throw after an abort as aborted, with the abort's reason", async () => {
		const mock = createMockModel({ handler: { content: ["unreached"] } });
		let agent: Agent | undefined;
		agent = new Agent({
			initialState: { model: mock.model, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: mock.stream,
			transformContext: async () => {
				agent?.abort("operator cancelled");
				throw new Error("context transform interrupted");
			},
		});

		expectOneErrorMessage(await settle(agent), "aborted", "operator cancelled");
		expect(mock.calls).toHaveLength(0);
	});

	it("keeps the content streamed before an output-blocked failure", async () => {
		const mock = createMockModel();
		const errorText = "Output blocked by content filtering policy";
		const streamed = { ...createAssistantMessage([{ type: "text", text: "the half-written answer" }]), timestamp: 1 };
		const agent = new Agent({
			initialState: { model: mock.model, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: () => {
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({ type: "start", partial: streamed });
					stream.fail(new Error(errorText));
				});
				return stream;
			},
		});
		const ended: AgentMessage[] = [];
		agent.subscribe(event => {
			if (event.type === "message_end" && event.message.role === "assistant") ended.push(event.message);
		});

		const settled = await settle(agent);

		expectOneErrorMessage(settled, "error", errorText);
		expect(agent.state.messages.at(-1)).toMatchObject({ content: streamed.content, timestamp: streamed.timestamp });
		expect(ended).toEqual(agent.state.messages.slice(-1));
	});

	it("starts a new message for an output-blocked failure after the assistant message ended", async () => {
		const mock = createMockModel({ handler: { content: ["the finished answer"] } });
		const errorText = "Output blocked by content filtering policy";
		const agent = new Agent({
			initialState: { model: mock.model, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: mock.stream,
		});
		agent.setOnTurnEnd(() => {
			throw new Error(errorText);
		});
		const started: AgentMessage[] = [];
		agent.subscribe(event => {
			if (event.type === "message_start" && event.message.role === "assistant") started.push(event.message);
		});

		await agent.prompt("go");

		const [, finished, failed] = agent.state.messages;
		expect(agent.state.messages.map(message => message.role)).toEqual(["user", "assistant", "assistant"]);
		expect(finished).toMatchObject({ content: [{ type: "text", text: "the finished answer" }], stopReason: "stop" });
		expect(failed).toMatchObject({
			content: [{ type: "text", text: "" }],
			stopReason: "error",
			errorMessage: errorText,
		});
		expect(started.at(-1)).toBe(failed);
	});
});
