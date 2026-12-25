import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { runGcCommand } from "@veyyon/coding-agent/cli/gc-cli";
import { getSessionsDir } from "@veyyon/utils";

for (const scope of ["global", "per cwd"]) {
	test(`GC retains tied sessions by ascending path at the ${scope} cutoff`, async () => {
		const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "gc-ties-"));
		try {
			const dir = path.join(getSessionsDir(agentDir), "project");
			await fs.mkdir(dir, { recursive: true });
			// Reverse creation times make the listing order disagree with path order.
			const ids = scope === "global" ? ["b", "a", "z"] : ["a", "b", "z"];
			for (const id of ids) {
				const file = path.join(dir, `${id}.jsonl`);
				const timestamp = id === "b" ? "2020-01-02T00:00:00Z" : "2020-01-01T00:00:00Z";
				const header = { type: "session", version: 3, id, timestamp, cwd: dir };
				const message = { type: "message", message: { role: "assistant", content: [] } };
				await fs.writeFile(file, `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`);
				const modified = new Date(id === "z" ? "2020-02-02" : "2020-02-01");
				await fs.utimes(file, modified, modified);
			}

			const result = await runGcCommand({
				flags: {
					agentDir,
					archive: true,
					apply: true,
					coldArchiveAfterDays: 0,
					retainNewestGlobal: scope === "global" ? 2 : 0,
					retainNewestPerCwd: scope === "global" ? 0 : 2,
				},
			});

			expect(result.archive?.archived).toBe(1);
			expect((await fs.readdir(dir)).filter(name => name.endsWith(".jsonl")).sort()).toEqual(["a.jsonl", "z.jsonl"]);
		} finally {
			await fs.rm(agentDir, { recursive: true, force: true });
		}
	});
}
