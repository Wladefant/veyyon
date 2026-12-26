import { expect, it } from "bun:test";
import { agentLoop, agentLoopContinue } from "@veyyon/agent-core/agent-loop";
import type { AgentContext, AsideMessage } from "@veyyon/agent-core/types";
import { createMockModel } from "@veyyon/ai/providers/mock";
import { createUserMessage, identityConverter } from "./helpers";

it("delivers ready and lazy asides in order across a throwing thunk", async () => {
	const mock = createMockModel({ responses: [{ content: ["First"] }, { content: ["Done"] }] });
	const prompt = createUserMessage("Start");
	const ready = createUserMessage("Ready");
	const lazy = createUserMessage("Lazy");
	const last = createUserMessage("Last");
	const queue: AsideMessage[] = [
		ready,
		() => {
			throw new Error("Aside unavailable");
		},
		() => lazy,
		last,
	];
	const stream = agentLoop(
		[prompt],
		{ systemPrompt: [], messages: [], tools: [] },
		{ model: mock.model, convertToLlm: identityConverter, getAsideMessages: async () => queue.splice(0) },
		undefined,
		mock.stream,
	);
	const messages = await stream.result();
	expect(messages.map(message => message.role)).toEqual(["user", "assistant", "user", "user", "user", "assistant"]);
	expect(messages.slice(2, 5)).toEqual([ready, lazy, last]);
});

for (const start of ["agentLoop", "agentLoopContinue"]) {
	it(`${start} rejects the stream result when copying the initial context throws`, async () => {
		const failure = new Error("Cannot read system prompt");
		const context: AgentContext = {
			get systemPrompt(): never {
				throw failure;
			},
			messages: [createUserMessage("Previous")],
			tools: [],
		};
		const mock = createMockModel({ responses: [] });
		const config = { model: mock.model, convertToLlm: identityConverter };
		const stream =
			start === "agentLoop"
				? agentLoop([createUserMessage("Start")], context, config, undefined, mock.stream)
				: agentLoopContinue(context, config, undefined, mock.stream);
		await expect(stream.result()).rejects.toBe(failure);
	});
}
