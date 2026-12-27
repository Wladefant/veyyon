import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { convertOpenAICompletionsMessages } from "@veyyon/ai/providers/openai-completions";
import { buildModel } from "@veyyon/catalog/build";
import { createSimulation, lastAssistantText, simTool, toolResultTexts } from "./harness";
import {
	OMP_QUALIFICATION_MODEL,
	OMP_QUALIFICATION_PROVIDER,
	type OmpFixture,
	type OmpQualificationProfile,
	qualifyOmpTurn,
} from "./omp-stock-qualification";

const command = [process.execPath, fileURLToPath(new URL("./omp-stock-qualification-fixture.ts", import.meta.url))];
const profile: OmpQualificationProfile = {
	env: { PI_CONFIG_DIR: "omp-qualification" },
	identities: ["synthetic-loopback"],
	retry: { modelFallback: false },
};
const prompt = { messages: [{ role: "user", content: "Look up the ticket." }] };
const usage = { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 };

function reply(model = OMP_QUALIFICATION_MODEL, useTool = false) {
	return {
		model,
		usage,
		choices: [
			useTool
				? {
						finish_reason: "tool_calls",
						message: {
							role: "assistant",
							content: null,
							tool_calls: [
								{
									id: "call_ticket",
									type: "function",
									function: { name: "lookup_ticket", arguments: '{"number":7}' },
								},
							],
						},
					}
				: { finish_reason: "stop", message: { role: "assistant", content: "Ticket 7 is open." } },
		],
	};
}

test.each([
	["missing PI_CONFIG_DIR", { ...profile, env: {} }, "explicit PI_CONFIG_DIR"],
	["default PI_CONFIG_DIR", { ...profile, env: { PI_CONFIG_DIR: ".omp" } }, "explicit PI_CONFIG_DIR"],
	["no identity", { ...profile, identities: [] }, "one synthetic identity"],
	["two identities", { ...profile, identities: [...profile.identities, "decoy"] }, "one synthetic identity"],
	["missing fallback setting", { ...profile, retry: {} }, "modelFallback must be false"],
	["enabled model fallback", { ...profile, retry: { modelFallback: true } }, "modelFallback must be false"],
	[
		"inherited API key",
		{ ...profile, env: { ...profile.env, OPENAI_API_KEY: "synthetic-decoy" } },
		"inherited environment",
	],
	[
		"inherited config path",
		{ ...profile, env: { ...profile.env, PI_CODING_AGENT_DIR: ".omp" } },
		"inherited environment",
	],
] satisfies [string, OmpQualificationProfile, string][])(
	"rejects %s before starting the process",
	async (_, candidate, reason) => {
		await expect(qualifyOmpTurn(["/must-not-start"], candidate, prompt, () => ({ body: reply() }))).rejects.toThrow(
			reason,
		);
	},
);

test("a 401 fails the turn after one request with the synthetic identity", async () => {
	const requests: [string, string | null][] = [];
	await expect(
		qualifyOmpTurn(command, profile, prompt, (body, request) => {
			requests.push([body.model, request.headers.get("authorization")]);
			return {
				status: 401,
				body: { error: { message: "Synthetic credential rejected", type: "invalid_request_error" } },
			};
		}),
	).rejects.toThrow("omp gateway returned 502");
	expect(requests).toEqual([[OMP_QUALIFICATION_MODEL, "Bearer omp-qualification-fixture"]]);
});

test("rejects a reply from any model other than the pinned synthetic model", async () => {
	await expect(qualifyOmpTurn(command, profile, prompt, () => ({ body: reply("other-model") }))).rejects.toThrow(
		"unpinned model",
	);
});

test("rejects a tool call when the host did not declare that tool", async () => {
	await expect(
		qualifyOmpTurn(command, profile, prompt, () => ({ body: reply(OMP_QUALIFICATION_MODEL, true) })),
	).rejects.toThrow("tool not declared by the host");
});

test("one Veyyon prompt owns the tool, both requests, the transcript and usage", async () => {
	const approved = Promise.withResolvers<void>();
	const proposed = Promise.withResolvers<void>();
	let toolRuns = 0;
	const seen: Parameters<OmpFixture>[0][] = [];
	const model = buildModel({
		id: OMP_QUALIFICATION_MODEL,
		name: OMP_QUALIFICATION_MODEL,
		provider: OMP_QUALIFICATION_PROVIDER,
		api: "openai-completions",
		baseUrl: "http://127.0.0.1",
		input: ["text"],
		reasoning: false,
		maxTokens: 512,
		contextWindow: 8192,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	});
	const sim = await createSimulation({
		modelId: model.id,
		model: { api: model.api, provider: model.provider },
		settings: {
			"retry.enabled": false,
			"retry.modelFallback": false,
			"providers.streamFirstEventTimeoutSeconds": 20,
			"providers.streamIdleTimeoutSeconds": 20,
		},
		tools: [
			simTool("lookup_ticket", async (_id, args) => {
				proposed.resolve();
				await approved.promise;
				expect(args.number).toBe(7);
				toolRuns += 1;
				return { content: [{ type: "text", text: "open" }] };
			}),
		],
		async script(turn) {
			const result = await qualifyOmpTurn(
				command,
				profile,
				{
					messages: convertOpenAICompletionsMessages(model, turn.context),
					tools: turn.context.tools?.map(tool => ({
						type: "function",
						function: { name: tool.name, description: tool.description, parameters: tool.parameters },
					})),
				},
				body => {
					seen.push(body);
					return { body: reply(OMP_QUALIFICATION_MODEL, seen.length === 1) };
				},
			);
			const [{ message, finish_reason: reason }] = result.choices;
			for (const call of message.tool_calls ?? []) {
				turn.toolCall(call.function.name, JSON.parse(call.function.arguments), call.id);
			}
			if (message.content) turn.text(message.content);
			turn.usage({ input: result.usage.prompt_tokens, output: result.usage.completion_tokens });
			turn.finish(reason === "tool_calls" ? "toolUse" : "stop");
		},
	});
	try {
		const pending = sim.session.prompt("Look up the ticket.");
		try {
			await Promise.race([proposed.promise, pending]);
			expect([seen.length, toolRuns]).toEqual([1, 0]);
		} finally {
			approved.resolve();
			await pending;
		}
		const offeredTool = expect.objectContaining({
			type: "function",
			function: expect.objectContaining({ name: "lookup_ticket" }),
		});
		expect(seen.map(request => request.tools)).toEqual([[offeredTool], [offeredTool]]);
		expect(seen[1]?.messages).toContainEqual(expect.objectContaining({ role: "tool", content: "open" }));
		expect(toolRuns).toBe(1);
		expect(toolResultTexts(sim.session)).toEqual(["open"]);
		expect(lastAssistantText(sim.session)).toBe("Ticket 7 is open.");
		expect(sim.session.getSessionStats().tokens).toMatchObject({ input: 14, output: 4, total: 18 });
		expect(
			sim.modelRegistry.getAvailable().some(candidate => candidate.provider === OMP_QUALIFICATION_PROVIDER),
		).toBe(false);
	} finally {
		await sim.dispose();
	}
}, 40_000);
