import { describe, expect, it, spyOn } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { agentLoop } from "@veyyon/agent-core/agent-loop";
import { createMockModel } from "@veyyon/ai/providers/mock";
import { AssistantMessageEventStream } from "@veyyon/ai/utils/event-stream";
import { createUserMessage, identityConverter } from "./helpers";

const thirtyDays = 30 * 86_400_000;

function fixture() {
	const mock = createMockModel({ responses: [{ content: ["Done"], delayMs: 30 }] });
	const context = { systemPrompt: [], messages: [], tools: [] };
	const config = { model: mock.model, convertToLlm: identityConverter };
	return { mock, context, config, prompt: createUserMessage("Hello") };
}

describe("agent loop deadlines", () => {
	it.each([thirtyDays, Infinity, NaN])("completes a normal turn with a %p ms budget", async budget => {
		const { mock, context, config, prompt } = fixture();
		const stream = agentLoop([prompt], context, { ...config, deadline: Date.now() + budget }, undefined, mock.stream);
		expect((await stream.result()).at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
	});

	it("aborts an in-flight turn at a short deadline", async () => {
		const { context, config, prompt } = fixture();
		let providerSignal: AbortSignal | undefined;
		const stream = agentLoop(
			[prompt],
			context,
			{ ...config, deadline: Date.now() + 20 },
			undefined,
			(_, __, options) => {
				providerSignal = options?.signal;
				return new AssistantMessageEventStream();
			},
		);
		expect((await stream.result()).at(-1)).toMatchObject({ stopReason: "aborted" });
		expect(providerSignal?.reason).toMatchObject({ name: "TimeoutError", message: "Deadline exceeded" });
	});

	it("aborts synchronously when the deadline has passed", async () => {
		const { mock, context, config, prompt } = fixture();
		const abort = spyOn(AbortController.prototype, "abort");
		try {
			const stream = agentLoop([prompt], context, { ...config, deadline: Date.now() - 1 }, undefined, mock.stream);
			expect(abort.mock.calls[0]?.[0]).toMatchObject({ name: "TimeoutError", message: "Deadline exceeded" });
			expect(await stream.result()).toEqual([prompt]);
			expect(mock.calls).toHaveLength(0);
		} finally {
			abort.mockRestore();
		}
	});

	it("propagates external abort and clears the replacement timer", async () => {
		const { context, config, prompt } = fixture();
		const external = new AbortController();
		const started = Promise.withResolvers<AbortSignal>();
		const schedule = spyOn(globalThis, "setTimeout");
		const clear = spyOn(globalThis, "clearTimeout");
		try {
			const stream = agentLoop(
				[prompt],
				context,
				{ ...config, deadline: Date.now() + thirtyDays },
				external.signal,
				(_, __, options) => {
					if (options?.signal) started.resolve(options.signal);
					return new AssistantMessageEventStream();
				},
			);
			const signal = await started.promise;
			const index = schedule.mock.calls.findIndex(([, delay]) => delay === 2_147_483_647);
			expect(index).toBeGreaterThanOrEqual(0);
			// Retire the first timer and simulate its callback while time remains.
			const first = schedule.mock.results[index];
			if (first.type !== "return") throw new Error("Missing first timer");
			clearTimeout(first.value);
			const rearm = schedule.mock.calls[index][0];
			if (typeof rearm !== "function") throw new Error("Missing deadline callback");
			const next = schedule.mock.calls.length;
			rearm();
			const replacement = schedule.mock.results[next].value;
			expect(replacement).toBeDefined();
			external.abort(new Error("Cancelled by caller"));
			expect(signal.reason).toBe(external.signal.reason);
			expect((await stream.result()).at(-1)).toMatchObject({ stopReason: "aborted" });
			await setImmediate();
			expect(clear.mock.calls.some(([timer]) => timer === replacement)).toBe(true);
		} finally {
			external.abort();
			clear.mockRestore();
			schedule.mockRestore();
		}
	});
});
