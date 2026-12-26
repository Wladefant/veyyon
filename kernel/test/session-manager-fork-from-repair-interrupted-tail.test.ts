import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { emptyUsage } from "@veyyon/catalog/models";
import { TempDir } from "@veyyon/utils";
import { loadEntriesFromFile } from "../src/session/session-loader";
import { SessionManager } from "../src/session/session-manager";

function liveSession() {
	const source = SessionManager.inMemory("/repo");
	source.appendMessage({
		role: "assistant",
		content: [
			{ type: "toolCall", id: "a", name: "read", arguments: {} },
			{ type: "toolCall", id: "b", name: "list", arguments: {} },
		],
		api: "openai-completions",
		provider: "openai",
		model: "test",
		usage: emptyUsage(),
		stopReason: "toolUse",
		timestamp: 1,
	});
	return source;
}

function answer(source: SessionManager, id: string) {
	source.appendMessage({
		role: "toolResult",
		toolCallId: id,
		toolName: id === "a" ? "read" : "list",
		content: [{ type: "text", text: "done" }],
		isError: false,
		timestamp: 2,
	});
}

async function fork(source: SessionManager, options: { repairInterruptedTail?: boolean } = {}) {
	using dir = TempDir.createSync("fork-tail-");
	const file = path.join(dir.path(), "source.jsonl");
	const entries = [source.getHeader(), ...source.getEntries()];
	await fs.writeFile(file, `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`);
	const copy = await SessionManager.forkFrom(file, dir.path(), dir.path(), undefined, {
		suppressBreadcrumb: true,
		...options,
	});
	const saved = await loadEntriesFromFile(copy.getSessionFile()!);
	const branch = copy.getBranch().filter(entry => entry.type === "message");
	expect(saved.filter(entry => entry.type === "message")).toEqual(
		copy.getEntries().filter(entry => entry.type === "message"),
	);
	return branch;
}

function aborted(id: string, name: string) {
	return {
		message: {
			role: "toolResult",
			toolCallId: id,
			toolName: name,
			isError: true,
			content: [{ type: "text", text: "Tool execution was aborted." }],
			details: { __synthetic: true, source: "assistant_stop_aborted", executed: false },
		},
	};
}

describe("SessionManager.forkFrom interrupted tail", () => {
	it("persists one chained result per outstanding call only when requested", async () => {
		const source = liveSession();
		expect(await fork(source)).toEqual(source.getBranch().filter(entry => entry.type === "message"));
		expect(await fork(source, { repairInterruptedTail: false })).toEqual(
			source.getBranch().filter(entry => entry.type === "message"),
		);
		const branch = await fork(source, { repairInterruptedTail: true });
		expect(branch).toHaveLength(3);
		expect(branch.slice(1)).toMatchObject([aborted("a", "read"), aborted("b", "list")]);
	});

	it("retains the real result and pairs only the remaining call", async () => {
		const source = liveSession();
		answer(source, "a");
		const branch = await fork(source, { repairInterruptedTail: true });
		expect(branch.slice(0, 2)).toEqual(source.getBranch().filter(entry => entry.type === "message"));
		expect(branch.slice(2)).toMatchObject([aborted("b", "list")]);
	});

	it("ignores a result on a sibling branch", async () => {
		const source = liveSession();
		const turn = source.getLeafId()!;
		answer(source, "b");
		source.branch(turn);
		answer(source, "a");
		const branch = await fork(source, { repairInterruptedTail: true });
		expect(branch.slice(2)).toMatchObject([aborted("b", "list")]);
	});

	it.each(["branch_summary", "compaction", "user"])("leaves unanswered calls before a %s leaf alone", async leaf => {
		const source = liveSession();
		const turn = source.getLeafId()!;
		if (leaf === "branch_summary") source.branchWithSummary(turn, "Summary");
		else if (leaf === "compaction") source.appendCompaction("Summary", undefined, turn, 100);
		else source.appendMessage({ role: "user", content: "Continue", timestamp: 2 });

		expect(await fork(source, { repairInterruptedTail: true })).toEqual(
			source.getBranch().filter(entry => entry.type === "message"),
		);
	});

	it("leaves paired and empty histories alone", async () => {
		const source = liveSession();
		answer(source, "a");
		answer(source, "b");
		expect(await fork(source, { repairInterruptedTail: true })).toEqual(
			source.getBranch().filter(entry => entry.type === "message"),
		);
		expect(await fork(SessionManager.inMemory("/repo"), { repairInterruptedTail: true })).toEqual([]);
	});
});
