import { describe, expect, test } from "bun:test";
import {
	compact,
	createFileOps,
	DEFAULT_COMPACTION_SETTINGS,
	serializeConversationForSummary,
} from "@veyyon/agent-core/compaction";
import { preferredDialect } from "@veyyon/catalog/identity";
import { prompt } from "@veyyon/utils";
import { AGENT_PROMPTS } from "../src/prompts/registry";
import { anthropicModel, createAssistantText, createUserMessage } from "./helpers";

const transcript = serializeConversationForSummary(
	[createUserMessage("Partial turn")],
	preferredDialect(anthropicModel().id),
);
const conversation = `<conversation>\n${transcript}\n</conversation>\n\n`;
const instruction = prompt.render(AGENT_PROMPTS["compaction/compaction-turn-prefix"].text);

async function prefixPrompt(extraContext?: string[]) {
	const requests: string[] = [];
	await compact(
		{
			firstKeptEntryId: "kept",
			messagesToSummarize: [],
			turnPrefixMessages: [createUserMessage("Partial turn")],
			recentMessages: [],
			isSplitTurn: true,
			tokensBefore: 50_000,
			fileOps: createFileOps(),
			settings: { ...DEFAULT_COMPACTION_SETTINGS },
		},
		anthropicModel(),
		"unused",
		undefined,
		undefined,
		{
			extraContext,
			completeImpl: async (_model, context) => {
				const content = context.messages[0]?.content;
				const block = typeof content === "string" ? undefined : content?.[0];
				if (block?.type === "text") requests.push(block.text);
				return createAssistantText("Partial turn summary");
			},
		},
	);
	expect(requests).toHaveLength(1);
	return requests[0];
}

describe("split-turn prefix summary", () => {
	test("includes context from session.compacting before the instruction", async () => {
		expect(await prefixPrompt(["Context from extension"])).toBe(
			`${conversation}<additional-context>\n- Context from extension\n</additional-context>\n\n${instruction}`,
		);
	});

	test("preserves the original prompt when context is absent or empty", async () => {
		expect(await prefixPrompt()).toBe(conversation + instruction);
		expect(await prefixPrompt([])).toBe(conversation + instruction);
	});

	test("lists multiple entries in order in one block", async () => {
		expect(await prefixPrompt(["First", "Second"])).toBe(
			`${conversation}<additional-context>\n- First\n- Second\n</additional-context>\n\n${instruction}`,
		);
	});
});
