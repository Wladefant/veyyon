import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { sessionBackupName } from "@veyyon/utils/session-file";
import { SQL } from "bun";
import { recoverOrphanedBackups } from "../src/session/session-listing";
import { FileSessionStorage, MemorySessionStorage } from "../src/session/session-storage";
import { SqlSessionStorage } from "../src/session/sql-session-storage";

for (const Storage of [FileSessionStorage, MemorySessionStorage, SqlSessionStorage]) {
	describe(Storage.name, () => {
		for (const count of [0, 2]) {
			test(`deletes the session and artifacts with ${count} backups before recovery`, async () => {
				const dir = await fs.mkdtemp(path.join(os.tmpdir(), "session-backups-"));
				const client = Storage === SqlSessionStorage ? new SQL("sqlite::memory:") : undefined;
				try {
					const storage = client
						? await SqlSessionStorage.create({ client })
						: Storage === FileSessionStorage
							? new FileSessionStorage()
							: new MemorySessionStorage();
					const stem = `${dir}/run`;
					const session = `${stem}.jsonl`;
					const backups = Array.from({ length: count }, (_, i) => sessionBackupName(session, i + 1));
					const artifact = `${stem}/output.txt`;
					const other = `${stem}-2.jsonl`;
					const retained = [
						other,
						sessionBackupName(other, 1),
						`${session}..bak`,
						sessionBackupName(`${dir}/nested/run.jsonl`, 1),
					];
					for (const file of [session, artifact, ...backups, ...retained]) await storage.writeText(file, "data");

					await storage.deleteSessionWithArtifacts(session);
					await recoverOrphanedBackups(dir, storage);

					for (const file of [session, artifact, ...backups]) expect(storage.existsSync(file)).toBe(false);
					if (storage instanceof FileSessionStorage) expect(storage.existsSync(stem)).toBe(false);
					for (const file of retained) expect(await storage.readText(file)).toBe("data");
				} finally {
					await client?.close();
					await fs.rm(dir, { recursive: true, force: true });
				}
			});
		}
	});
}

test("a backup-shaped directory survives without blocking artifact or sibling deletion", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "session-backups-"));
	try {
		const storage = new FileSessionStorage();
		const stem = path.join(dir, "run");
		const session = `${stem}.jsonl`;
		const directory = sessionBackupName(session, 1);
		const backup = sessionBackupName(session, 2);
		await fs.mkdir(directory);
		await storage.writeText(session, "data");
		await storage.writeText(path.join(stem, "output.txt"), "output");
		await storage.writeText(backup, "backup");
		await storage.deleteSessionWithArtifacts(session);
		expect((await fs.stat(directory)).isDirectory()).toBe(true);
		for (const file of [session, stem, backup]) expect(storage.existsSync(file)).toBe(false);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});
