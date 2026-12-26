import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { FileSessionStorage, MemorySessionStorage } from "../src/session/session-storage";

for (const Storage of [FileSessionStorage, MemorySessionStorage]) {
	describe(Storage.name, () => {
		for (const hasBackup of [true, false]) {
			test(`deletes only the selected session and artifacts ${hasBackup ? "with" : "without"} a backup`, async () => {
				const storage = new Storage();
				const dir = await fs.mkdtemp(path.join(os.tmpdir(), "session-backups-"));
				try {
					const stem = path.join(dir, "run");
					const session = `${stem}.jsonl`;
					const backup = `${session}.bak`;
					const artifact = `${stem}/output.txt`;
					const other = `${stem}-2.jsonl`;
					await storage.writeText(session, "session");
					if (hasBackup) await storage.writeText(backup, "backup");
					await storage.writeText(artifact, "output");
					await storage.writeText(other, "other");
					await storage.writeText(`${other}.bak`, "other backup");

					await storage.deleteSessionWithArtifacts(session);

					expect(storage.existsSync(session)).toBe(false);
					expect(storage.existsSync(backup)).toBe(false);
					expect(storage.existsSync(artifact)).toBe(false);
					if (storage instanceof FileSessionStorage) expect(storage.existsSync(stem)).toBe(false);
					expect(storage.existsSync(other)).toBe(true);
					expect(storage.existsSync(`${other}.bak`)).toBe(true);
				} finally {
					await fs.rm(dir, { recursive: true, force: true });
				}
			});
		}
	});
}
