import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { listSessionFiles } from "../src/parser";

it("keeps sessions and subagents under a hidden ancestor but skips scratch directories at every depth", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "stats-scratch-"));
	try {
		const sessions = path.join(root, ".veyyon", "sessions");
		for (const name of [
			"a.jsonl",
			"session-id/subagent.jsonl",
			".gc-compress-123/a.jsonl",
			".tmp/b.jsonl",
			"nested/.hidden/c.jsonl",
			".tmp/nested/d.jsonl",
		]) {
			const file = path.join(sessions, name);
			await fs.mkdir(path.dirname(file), { recursive: true });
			await fs.writeFile(file, "");
		}
		expect((await listSessionFiles(sessions)).sort()).toEqual([
			path.join(sessions, "a.jsonl"),
			path.join(sessions, "session-id", "subagent.jsonl"),
		]);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});
