/**
 * WHY THIS SUITE EXISTS AND WHICH CLASS IT CLOSES.
 *
 * A context hook (such as memory injection) appends a trailing `developer` message after the user's
 * prompt. Cursor sends the last message as the run's `userMessageAction`, so without reordering,
 * the trailing developer context displaced the user prompt as the active run message while pushing
 * the real prompt into prior history (and attaching `<operator-instructions>` or required-tool text
 * to the developer context instead of the user prompt).
 *
 * Moving trailing `developer` messages ahead of the preceding `user` prompt keeps the user prompt
 * as `userMessageAction`, retains every trailing developer message in `rootPromptMessagesJson` in
 * order, preserves standalone developer turns and `resumeAction` tool-result turns, and keeps
 * subsequent turns' history blob digests and deterministic turn IDs bound to the user prompt even
 * after transient hook context leaves history.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { clone, create, fromBinary } from "@bufbuild/protobuf";
import { buildGrpcRequest } from "@veyyon/ai/providers/cursor";
import type { AssistantMessage, Context, Message, Model } from "@veyyon/ai/types";
import { buildModel } from "@veyyon/catalog/build";
import {
	AgentClientMessageSchema,
	type AgentRunRequest,
	ConversationStateStructureSchema,
	ConversationTurnStructureSchema,
	UserMessageSchema,
} from "@veyyon/catalog/discovery/cursor-gen/agent_pb";
import { emptyUsage } from "@veyyon/catalog/models";
import {
	type CursorH2Server,
	respondConnect,
	runCursorTurn,
	serverFrame,
	startCursorH2Server,
	turnEndedFrame,
} from "./helpers/cursor-h2-server";

let server: CursorH2Server | undefined;

afterEach(async () => {
	await server?.close();
	server = undefined;
});

function cursorModel(baseUrl = "http://127.0.0.1:1"): Model<"cursor-agent"> {
	return buildModel({
		id: "cursor-composer-2.5",
		name: "Cursor Composer 2.5",
		api: "cursor-agent",
		provider: "cursor",
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 64_000,
	});
}

function hex(bytes: Uint8Array): string {
	return Buffer.from(bytes).toString("hex");
}

function decodeRunRequest(requestBytes: Uint8Array): AgentRunRequest {
	const clientMessage = fromBinary(AgentClientMessageSchema, requestBytes);
	if (clientMessage.message.case !== "runRequest") {
		throw new Error(`Expected runRequest, got ${clientMessage.message.case}`);
	}
	return clientMessage.message.value;
}

function decodeRootPromptHistory(runRequest: AgentRunRequest, blobStore: Map<string, Uint8Array>): string[] {
	const decoder = new TextDecoder();
	const ids = runRequest.conversationState?.rootPromptMessagesJson ?? [];
	return ids.map(id => {
		const blob = blobStore.get(hex(id));
		if (!blob) throw new Error(`Missing blob ${hex(id)}`);
		return decoder.decode(blob);
	});
}

function decodeTurnUserMessages(
	runRequest: AgentRunRequest,
	blobStore: Map<string, Uint8Array>,
): Array<{ messageId: string; text: string }> {
	const out: Array<{ messageId: string; text: string }> = [];
	for (const turnId of runRequest.conversationState?.turns ?? []) {
		const turnBytes = blobStore.get(hex(turnId));
		if (!turnBytes) throw new Error(`Missing turn blob ${hex(turnId)}`);
		const turn = fromBinary(ConversationTurnStructureSchema, turnBytes);
		if (turn.turn.case !== "agentConversationTurn") continue;
		const userBytes = blobStore.get(hex(turn.turn.value.userMessage));
		if (!userBytes) throw new Error(`Missing user message blob ${hex(turn.turn.value.userMessage)}`);
		const user = fromBinary(UserMessageSchema, userBytes);
		out.push({ messageId: user.messageId, text: user.text });
	}
	return out;
}

const firstUser: Message = {
	role: "user",
	content: "Is the number in /tmp/num.txt prime?",
	timestamp: 1,
};

const hookContext: Message = {
	role: "developer",
	content: "Retrieved project memory: num.txt holds 7919.",
	timestamp: 2,
};

const secondHookContext: Message = {
	role: "developer",
	content: "Additional session rule: show the intermediate check.",
	timestamp: 3,
};

const firstAssistant: AssistantMessage = {
	role: "assistant",
	content: [{ type: "text", text: "Yes, 7919 is prime." }],
	api: "cursor-agent",
	provider: "cursor",
	model: "cursor-composer-2.5",
	usage: emptyUsage(),
	stopReason: "stop",
	timestamp: 4,
};

const secondUser: Message = {
	role: "user",
	content: "What is it plus 7921?",
	timestamp: 5,
};

describe("Cursor trailing developer context keeps the user prompt active", () => {
	it("sends the user prompt as userMessageAction while retaining trailing developer context in history", async () => {
		const blobStore = new Map<string, Uint8Array>();
		const { requestBytes } = await buildGrpcRequest(
			cursorModel(),
			{ messages: [firstUser, hookContext] },
			undefined,
			{ conversationId: `trailing-dev-${crypto.randomUUID()}`, blobStore },
		);
		const runRequest = decodeRunRequest(requestBytes);
		const action = runRequest.action?.action;

		expect(action?.case).toBe("userMessageAction");
		expect(action?.case === "userMessageAction" ? action.value.userMessage?.text : undefined).toBe(
			"Is the number in /tmp/num.txt prime?",
		);

		const history = decodeRootPromptHistory(runRequest, blobStore);
		expect(history.some(entry => entry.includes("Retrieved project memory: num.txt holds 7919."))).toBe(true);
		expect(history.some(entry => entry.includes("Is the number in /tmp/num.txt prime?"))).toBe(false);
	});

	it("preserves order of multiple trailing developer messages ahead of the user prompt", async () => {
		const blobStore = new Map<string, Uint8Array>();
		const { requestBytes } = await buildGrpcRequest(
			cursorModel(),
			{ messages: [firstUser, hookContext, secondHookContext] },
			undefined,
			{ conversationId: `multi-dev-${crypto.randomUUID()}`, blobStore },
		);
		const runRequest = decodeRunRequest(requestBytes);
		const action = runRequest.action?.action;

		expect(action?.case).toBe("userMessageAction");
		expect(action?.case === "userMessageAction" ? action.value.userMessage?.text : undefined).toBe(
			"Is the number in /tmp/num.txt prime?",
		);

		const history = decodeRootPromptHistory(runRequest, blobStore);
		const firstIdx = history.findIndex(entry => entry.includes("Retrieved project memory"));
		const secondIdx = history.findIndex(entry => entry.includes("Additional session rule"));
		expect(firstIdx).toBeGreaterThan(0);
		expect(secondIdx).toBeGreaterThan(firstIdx);
	});

	it("attaches operator instructions and required tool choice to the user prompt, not trailing developer context", async () => {
		const blobStore = new Map<string, Uint8Array>();
		const context: Context = {
			systemPrompt: ["OPERATOR-RULE-MARKER"],
			messages: [firstUser, hookContext],
			tools: [
				{
					name: "lookup_number",
					description: "Look up a number",
					parameters: { type: "object", properties: {} },
				} as unknown as NonNullable<Context["tools"]>[number],
			],
		};
		const { requestBytes } = await buildGrpcRequest(
			cursorModel(),
			context,
			{ toolChoice: { type: "function", name: "lookup_number" } },
			{ conversationId: `prompt-and-tool-${crypto.randomUUID()}`, blobStore },
		);
		const runRequest = decodeRunRequest(requestBytes);
		const action = runRequest.action?.action;

		expect(action?.case).toBe("userMessageAction");
		const text = action?.case === "userMessageAction" ? (action.value.userMessage?.text ?? "") : "";
		expect(text).toContain("OPERATOR-RULE-MARKER");
		expect(text).toContain("Is the number in /tmp/num.txt prime?");
		expect(text).toContain("lookup_number");
		expect(text).not.toContain("Retrieved project memory");

		const history = decodeRootPromptHistory(runRequest, blobStore);
		expect(history.some(entry => entry.includes("Retrieved project memory"))).toBe(true);
		expect(history.some(entry => entry.includes("OPERATOR-RULE-MARKER"))).toBe(false);
		expect(history.some(entry => entry.includes("lookup_number"))).toBe(false);
	});

	it("leaves standalone developer messages and trailing tool results undisturbed", async () => {
		const devOnlyBlobs = new Map<string, Uint8Array>();
		const devOnly = await buildGrpcRequest(
			cursorModel(),
			{ messages: [firstUser, firstAssistant, hookContext] },
			undefined,
			{ conversationId: `dev-after-assistant-${crypto.randomUUID()}`, blobStore: devOnlyBlobs },
		);
		const devOnlyAction = decodeRunRequest(devOnly.requestBytes).action?.action;
		expect(devOnlyAction?.case).toBe("userMessageAction");
		expect(devOnlyAction?.case === "userMessageAction" ? devOnlyAction.value.userMessage?.text : undefined).toBe(
			"Retrieved project memory: num.txt holds 7919.",
		);

		const resumeBlobs = new Map<string, Uint8Array>();
		const resume = await buildGrpcRequest(
			cursorModel(),
			{
				messages: [
					firstUser,
					firstAssistant,
					{
						role: "toolResult",
						toolCallId: "call-1",
						toolName: "read",
						content: [{ type: "text", text: "7919" }],
						isError: false,
						timestamp: 5,
					},
				],
			},
			undefined,
			{ conversationId: `resume-${crypto.randomUUID()}`, blobStore: resumeBlobs },
		);
		expect(decodeRunRequest(resume.requestBytes).action?.action.case).toBe("resumeAction");
	});

	it("keeps prompt-bound history digests and server state consistent across turns after transient context leaves", async () => {
		const seenActions: string[] = [];
		const seenCheckpoints: number[] = [];
		const seenRootDigests: string[][] = [];

		server = await startCursorH2Server(({ request, stream }) => {
			const action = request.action?.action;
			seenActions.push(action?.case === "userMessageAction" ? (action.value.userMessage?.text ?? "") : "");
			const state = request.conversationState ?? create(ConversationStateStructureSchema);
			seenCheckpoints.push(state.selfSummaryCount);
			seenRootDigests.push(state.rootPromptMessagesJson.map(hex));

			respondConnect(stream);
			const checkpoint = clone(ConversationStateStructureSchema, state);
			checkpoint.selfSummaryCount = 3;
			stream.end(
				Buffer.concat([
					serverFrame({ message: { case: "conversationCheckpointUpdate", value: checkpoint } }),
					turnEndedFrame(),
				]),
			);
		});

		const conversationId = `replay-consistency-${crypto.randomUUID()}`;

		// Turn 1 carries transient hook context after the user prompt.
		await runCursorTurn(
			server.baseUrl,
			{ apiKey: "test-token", conversationId },
			{ messages: [firstUser, hookContext] },
		);

		// Turn 2 continues after the transient hook context leaves history.
		await runCursorTurn(
			server.baseUrl,
			{ apiKey: "test-token", conversationId },
			{ messages: [firstUser, firstAssistant, secondUser] },
		);

		// Compare Turn 2's root-prompt blob digests and deterministic turn user ID against a clean
		// baseline that never had transient developer context on Turn 1.
		const baselineBlobs = new Map<string, Uint8Array>();
		const baseline = await buildGrpcRequest(
			cursorModel(),
			{ messages: [firstUser, firstAssistant, secondUser] },
			undefined,
			{ conversationId: `baseline-${crypto.randomUUID()}`, blobStore: baselineBlobs },
		);
		const baselineRequest = decodeRunRequest(baseline.requestBytes);
		const baselineDigests = (baselineRequest.conversationState?.rootPromptMessagesJson ?? []).map(hex);
		const baselineTurns = decodeTurnUserMessages(baselineRequest, baselineBlobs);

		// Also verify a Turn 2 that itself carries fresh trailing developer context preserves
		// Turn 1's exact prompt digest and deterministic turn user message ID.
		const withTurn2HookBlobs = new Map<string, Uint8Array>();
		const withTurn2Hook = await buildGrpcRequest(
			cursorModel(),
			{ messages: [firstUser, firstAssistant, secondUser, secondHookContext] },
			undefined,
			{ conversationId: `turn2-hook-${crypto.randomUUID()}`, blobStore: withTurn2HookBlobs },
		);
		const withTurn2HookRequest = decodeRunRequest(withTurn2Hook.requestBytes);
		const withTurn2HookDigests = (withTurn2HookRequest.conversationState?.rootPromptMessagesJson ?? []).map(hex);
		const withTurn2HookTurns = decodeTurnUserMessages(withTurn2HookRequest, withTurn2HookBlobs);

		expect(seenActions).toEqual(["Is the number in /tmp/num.txt prime?", "What is it plus 7921?"]);
		expect(seenCheckpoints).toEqual([0, 3]);
		expect(seenRootDigests[1]).toEqual(baselineDigests);
		expect(withTurn2HookDigests.slice(0, baselineDigests.length)).toEqual(baselineDigests);
		expect(withTurn2HookTurns[0]).toEqual(baselineTurns[0]);
		expect(
			withTurn2HookRequest.action?.action.case === "userMessageAction"
				? withTurn2HookRequest.action.action.value.userMessage?.text
				: undefined,
		).toBe("What is it plus 7921?");
	});
});
