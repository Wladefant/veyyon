import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { SESSION_LIST_INDEX_FILE } from "../src/session/session-list-index";
import { getRecentSessions, listSessions, listSessionsReadOnly } from "../src/session/session-listing";
import { MemorySessionStorage } from "../src/session/session-storage";

const dir = "/sessions/project";
const file = `${dir}/conversation.jsonl`;
const compaction = { type: "compaction", summary: "\n  Restore the index  \r\nMore context" };
const reply = { type: "message", message: { role: "assistant", content: "Index restored" } };

function session(...entries: object[]): MemorySessionStorage {
	const storage = new MemorySessionStorage();
	const header = { type: "session", id: "conversation", cwd: "/repo", timestamp: "2026-07-22T00:00:00.000Z" };
	storage.writeTextSync(file, `${[header, ...entries].map(entry => JSON.stringify(entry)).join("\n")}\n`);
	return storage;
}

describe("recent sessions after compaction", () => {
	it("skips a header alone", async () => {
		expect(await getRecentSessions(dir, 4, session())).toEqual([]);
	});

	it("rescans unchanged conversations cached without a summary in v2", async () => {
		const storage = session(compaction);
		const { size, mtimeMs } = storage.statSync(file);
		const index = path.join(dir, SESSION_LIST_INDEX_FILE);
		storage.writeTextSync(
			index,
			JSON.stringify({
				version: 2,
				rows: {
					[file]: { size, mtimeMs, withStatus: true, firstMessage: "(no messages)", allMessagesText: "" },
				},
			}),
		);
		expect((await listSessions(dir, storage))[0].firstMessage).toBe("Restore the index");
	});

	it("skips a control-only summary", async () => {
		expect(await getRecentSessions(dir, 4, session({ type: "compaction", summary: "\u0007" }))).toEqual([]);
	});

	it("skips a blank summary followed by a whitespace-only reply", async () => {
		const storage = session(
			{ type: "compaction", summary: "  " },
			{ type: "message", message: { role: "assistant", content: " " } },
		);
		expect(await getRecentSessions(dir, 4, storage)).toEqual([]);
	});

	it("skips control-only lines before a meaningful summary", async () => {
		const storage = session({ type: "compaction", shortSummary: "\u0007", summary: "\u0007\nResume work" });
		expect((await getRecentSessions(dir, 4, storage))[0].name).toBe("Resume work");
	});

	it("uses the first nonblank summary line and retains the resume path", async () => {
		const recent = await getRecentSessions(dir, 4, session(compaction));
		expect(recent).toMatchObject([{ name: "Restore the index", path: file }]);
	});

	it("prefers the short summary for both the label and first message", async () => {
		const storage = session({ ...compaction, shortSummary: "Index repair" });
		expect((await getRecentSessions(dir, 4, storage))[0].name).toBe("Index repair");
		expect((await listSessionsReadOnly(dir, storage))[0].firstMessage).toBe("Index repair");
	});

	it("recovers the summary and assistant reply beyond the 4 KB prefix", async () => {
		const storage = session({ type: "custom", data: "x".repeat(5000) }, compaction, reply);
		expect((await getRecentSessions(dir, 4, storage))[0].name).toBe("Restore the index");
		expect((await listSessionsReadOnly(dir, storage))[0]).toMatchObject({
			firstMessage: "Restore the index",
			allMessagesText: "Index restored",
			messageCount: 1,
		});
	});

	it("uses the first meaningful assistant reply when the summary is blank", async () => {
		const storage = session(
			{ type: "compaction", summary: "  " },
			{ type: "message", message: { role: "assistant", content: " " } },
			reply,
		);
		expect((await getRecentSessions(dir, 4, storage))[0].name).toBe("Index restored");
	});

	it("keeps a surviving user prompt ahead of both fallbacks", async () => {
		const storage = session(compaction, reply, {
			type: "message",
			message: { role: "user", content: "Check again" },
		});
		expect((await getRecentSessions(dir, 4, storage))[0].name).toBe("Check again");
	});
});
