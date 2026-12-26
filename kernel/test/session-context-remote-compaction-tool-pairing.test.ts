import { expect, it } from "bun:test";
import { buildSessionContextFromPath } from "../src/session/session-context";
import type { SessionEntry } from "../src/session/session-entries";

const timestamp = "2026-01-01T00:00:00Z";
const call = { type: "function_call", call_id: "call" };
const output = { type: "function_call_output", call_id: "call" };

function remote(...items: unknown[]): SessionEntry {
	return {
		type: "compaction",
		id: "summary",
		parentId: null,
		timestamp,
		summary: "",
		tokensBefore: 100,
		firstKeptEntryId: "result",
		preserveData: {
			remoteCompaction: {
				version: 1,
				provider: "openai",
				api: "openai-responses",
				model: "test",
				compactedAt: timestamp,
				window: [...items, { type: "compaction", encrypted_content: "opaque" }],
			},
		},
	};
}

function rebuild(
	summary: SessionEntry,
	details: unknown = { __synthetic: true, executed: false },
	toolCallId = "call",
) {
	return buildSessionContextFromPath(
		[
			summary,
			{
				type: "message",
				id: "result",
				parentId: summary.id,
				timestamp,
				message: {
					role: "toolResult",
					toolCallId,
					toolName: "probe",
					content: [],
					details,
					isError: false,
					timestamp: 1,
				},
			},
		],
		{ activeProvider: "openai" },
	).messages.map(message => message.role);
}

it("keeps real and never-ran results for calls in a remote window", () => {
	for (const details of [{}, { __synthetic: true, executed: false }, { __skipped: true, entered: false }]) {
		expect(rebuild(remote(call), details)).toEqual(["compactionSummary", "toolResult"]);
	}
});

it("pairs a composite result id with the wire call id in a remote window", () => {
	const summary = remote({ type: "function_call", call_id: "call_abc", id: "fc_xyz" });
	expect(rebuild(summary, undefined, "call_abc|fc_xyz")).toEqual(["compactionSummary", "toolResult"]);
	expect(rebuild(summary, undefined, "call_abcd|fc_xyz")).toEqual(["compactionSummary"]);
});

it("keeps bare and composite custom tool results only while the replay call is pending", () => {
	const patch = { type: "custom_tool_call", call_id: "call_patch", id: "ctc_1" };
	const answered = remote(patch, { type: "custom_tool_call_output", call_id: "call_patch" });
	for (const id of ["call_patch", "call_patch|ctc_1"]) {
		expect(rebuild(remote(patch), undefined, id)).toEqual(["compactionSummary", "toolResult"]);
		expect(rebuild(answered, undefined, id)).toEqual(["compactionSummary"]);
	}
});

it("drops orphan placeholders but retains real output", () => {
	const orphan = remote({ ...call, call_id: "other" });
	expect(rebuild(orphan)).toEqual(["compactionSummary"]);
	expect(rebuild(orphan, {})).toEqual(["compactionSummary", "toolResult"]);
});

it("does not treat an output or an already answered call as pending", () => {
	expect(rebuild(remote(output))).toEqual(["compactionSummary"]);
	expect(rebuild(remote(call, output))).toEqual(["compactionSummary"]);
});

it("ignores malformed items and foreign payloads in imported summaries", () => {
	for (const providerPayload of [
		{ type: "openaiResponsesHistory", items: {} },
		{ type: "other", items: [call] },
		{ type: "openaiResponsesHistory", items: [null, 1, { ...call, call_id: "" }, { ...call, call_id: 1 }] },
	]) {
		const summary = {
			type: "message",
			id: "summary",
			parentId: null,
			timestamp,
			message: { role: "compactionSummary", summary: "imported", tokensBefore: 100, timestamp: 1, providerPayload },
		} as unknown as SessionEntry;
		expect(rebuild(summary)).toEqual(["compactionSummary"]);
	}
});
