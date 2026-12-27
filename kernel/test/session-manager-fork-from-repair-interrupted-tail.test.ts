import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { toolResultNeverRan } from "@veyyon/agent-core/tool-result-never-ran";
import { emptyUsage } from "@veyyon/catalog/models";
import { TempDir } from "@veyyon/utils";
import { loadEntriesFromFile } from "../src/session/session-loader";
import { SessionManager } from "../src/session/session-manager";

const FORK_INTERRUPTED_TEXT = "Session forked before this tool call completed; no result is available in this fork.";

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
			content: [{ type: "text", text: FORK_INTERRUPTED_TEXT }],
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

	it("classifies repaired fork placeholders structurally across reload and context rebuild", async () => {
		const source = liveSession();
		using dir = TempDir.createSync("fork-tail-structural-");
		const file = path.join(dir.path(), "source.jsonl");
		const entries = [source.getHeader(), ...source.getEntries()];
		await fs.writeFile(file, `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`);

		const copy = await SessionManager.forkFrom(file, dir.path(), dir.path(), undefined, {
			suppressBreadcrumb: true,
			repairInterruptedTail: true,
		});
		let reloaded: SessionManager | undefined;
		try {
			reloaded = await SessionManager.open(copy.getSessionFile()!, dir.path(), undefined, {
				suppressBreadcrumb: true,
			});
			const context = reloaded.buildSessionContext();
			expect(context.messages).toHaveLength(3);

			const repaired = context.messages.slice(1);
			for (const msg of repaired) {
				expect(msg.role).toBe("toolResult");
				if (msg.role !== "toolResult") continue;
				expect(toolResultNeverRan(msg.details)).toBe(true);
				expect(msg.details).toEqual({ __synthetic: true, source: "assistant_stop_aborted", executed: false });
				expect(msg.content).toEqual([{ type: "text", text: FORK_INTERRUPTED_TEXT }]);
			}
		} finally {
			await reloaded?.close();
			await copy.close();
		}
	});

	it("preserves legacy aborted and skipped tool results on fork and classifies orphans structurally on load", async () => {
		const source = liveSession();
		source.appendMessage({
			role: "toolResult",
			toolCallId: "a",
			toolName: "read",
			content: [{ type: "text", text: "Tool execution was aborted." }],
			details: { __synthetic: true, source: "assistant_stop_aborted", executed: false },
			isError: true,
			timestamp: 2,
		});

		const branch = await fork(source, { repairInterruptedTail: true });
		expect(branch).toHaveLength(3);
		expect(branch[1]).toMatchObject({
			message: {
				role: "toolResult",
				toolCallId: "a",
				toolName: "read",
				isError: true,
				content: [{ type: "text", text: "Tool execution was aborted." }],
				details: { __synthetic: true, source: "assistant_stop_aborted", executed: false },
			},
		});
		expect(branch[2]).toMatchObject(aborted("b", "list"));
		for (const entry of branch.slice(1)) {
			if (entry.type === "message" && entry.message.role === "toolResult") {
				expect(toolResultNeverRan(entry.message.details)).toBe(true);
			}
		}

		// Structural orphan handling in buildSessionContext(): never-ran placeholders
		// (both synthetic fork/aborted and non-entered skipped) are stripped regardless of text,
		// while an entered-skipped call or a real result is retained even if its text mentions abort.
		const orphanSession = SessionManager.inMemory("/repo");
		orphanSession.appendMessage({ role: "user", content: "continue", timestamp: 1 });
		orphanSession.appendMessage({
			role: "toolResult",
			toolCallId: "orphan-fork-synthetic",
			toolName: "read",
			content: [{ type: "text", text: FORK_INTERRUPTED_TEXT }],
			details: { __synthetic: true, source: "assistant_stop_aborted", executed: false },
			isError: true,
			timestamp: 2,
		});
		orphanSession.appendMessage({
			role: "toolResult",
			toolCallId: "orphan-legacy-synthetic",
			toolName: "read",
			content: [{ type: "text", text: "Tool execution was aborted." }],
			details: { __synthetic: true, source: "assistant_stop_aborted", executed: false },
			isError: true,
			timestamp: 3,
		});
		orphanSession.appendMessage({
			role: "toolResult",
			toolCallId: "orphan-skipped-unentered",
			toolName: "list",
			content: [{ type: "text", text: "Skipped due to pending steering message." }],
			details: { __skipped: true, source: "steering", entered: false },
			isError: true,
			timestamp: 4,
		});
		orphanSession.appendMessage({
			role: "toolResult",
			toolCallId: "orphan-skipped-entered",
			toolName: "bash",
			content: [{ type: "text", text: "partial side effect before abort" }],
			details: { __skipped: true, source: "cancelled-run", entered: true },
			isError: true,
			timestamp: 5,
		});
		orphanSession.appendMessage({
			role: "toolResult",
			toolCallId: "orphan-real-error",
			toolName: "bash",
			content: [{ type: "text", text: "Tool execution was aborted." }],
			details: { exitCode: 1 },
			isError: true,
			timestamp: 6,
		});

		const rebuilt = orphanSession.buildSessionContext().messages;
		const retainedIds = rebuilt.filter(msg => msg.role === "toolResult").map(msg => msg.toolCallId);
		expect(retainedIds).toEqual(["orphan-skipped-entered", "orphan-real-error"]);
	});
});
