import { expect, test } from "bun:test";
import {
	CompactionCancelledError,
	compact,
	createFileOps,
	DEFAULT_COMPACTION_SETTINGS,
	generateBranchSummary,
	generateHandoffFromContext,
	generateSummary,
} from "@veyyon/agent-core/compaction";
import type { AssistantMessage } from "@veyyon/ai";
import { createAssistantMessage, createUserMessage, requireBundledModel } from "./helpers";

const model = requireBundledModel("openai-codex", "gpt-5.1-codex");
const text = "The migration is ready";
const incomplete = "model output ended incomplete (stopReason: length)";

function requests(stopReason: AssistantMessage["stopReason"]) {
	const message = createUserMessage("Summarize the migration");
	const response = createAssistantMessage([{ type: "text", text }], stopReason);
	if (stopReason === "error") response.errorMessage = "Provider unavailable";
	const completeImpl = async () => response;
	return {
		summary: () => generateSummary([message], model, 4096, "mock", undefined, undefined, undefined, { completeImpl }),
		handoff: () => generateHandoffFromContext({ messages: [message] }, model, { streamOptions: {}, completeImpl }),
		branch: () =>
			generateBranchSummary(
				[{ type: "message", id: "u1", parentId: null, timestamp: new Date(0).toISOString(), message }],
				{ model, apiKey: "mock", signal: new AbortController().signal, completeImpl },
			),
	};
}

test("compaction rejects non-empty text cut short by the output limit", async () => {
	await expect(requests("length").summary()).rejects.toThrow(`Summarization failed: ${incomplete}`);
});

test("split-turn compaction rejects a turn prefix cut short by the output limit", async () => {
	const preparation = {
		firstKeptEntryId: "kept-1",
		messagesToSummarize: [],
		turnPrefixMessages: [createUserMessage("Summarize the migration")],
		recentMessages: [createUserMessage("Continue the migration")],
		isSplitTurn: true,
		tokensBefore: 221_568,
		fileOps: createFileOps(),
		settings: { ...DEFAULT_COMPACTION_SETTINGS },
	};
	await expect(
		compact(preparation, model, "mock", undefined, undefined, {
			completeImpl: async () => createAssistantMessage([{ type: "text", text }], "length"),
		}),
	).rejects.toThrow(`Turn prefix summarization failed: ${incomplete}`);
});

test("handoff rejects non-empty text cut short by the output limit", async () => {
	await expect(requests("length").handoff()).rejects.toThrow(`Handoff generation failed: ${incomplete}`);
});

test("branch summarization reports the output limit without storing partial text", async () => {
	expect(await requests("length").branch()).toEqual({ error: `Summarization failed: ${incomplete}` });
});

test("a normal stop preserves the same text", async () => {
	const request = requests("stop");
	expect((await request.summary()).summary).toBe(text);
	expect(await request.handoff()).toBe(text);
	expect((await request.branch()).summary).toContain(text);
});

test("cancellation takes precedence over partial text", async () => {
	const request = requests("aborted");
	await expect(request.summary()).rejects.toThrow(CompactionCancelledError);
	await expect(request.handoff()).rejects.toThrow(CompactionCancelledError);
	expect(await request.branch()).toEqual({ aborted: true });
});

test("provider errors take precedence over partial text", async () => {
	const request = requests("error");
	await expect(request.summary()).rejects.toThrow("Summarization failed: Provider unavailable");
	await expect(request.handoff()).rejects.toThrow("Handoff generation failed: Provider unavailable");
	expect(await request.branch()).toEqual({ error: "Provider unavailable" });
});
