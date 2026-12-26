import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import { FileSessionStorage } from "@veyyon/kernel/session/session-storage";
import { TempDir } from "@veyyon/utils";

async function clearedDraft(dir: string, storage = new FileSessionStorage()) {
	const manager = SessionManager.create(dir, dir, storage);
	manager.appendModelChange("test-model");
	await manager.saveDraft("unsent");
	await manager.saveDraft("");
	const file = manager.getSessionFile()!;
	const marker = path.join(manager.getArtifactsDir()!, ".draft-only-session");
	expect(existsSync(marker)).toBe(true);
	const journal = await fs.readFile(file, "utf8");
	expect(journal).toContain('"model_change"');
	return { manager, file, marker, journal };
}

describe("draft cleanup on close", () => {
	for (const [name, change] of [
		["a truncated tail", (text: string) => `${text}{"type":"message"`],
		["an invalid header", (text: string) => text.replace(/^{.*"type":"session".*}$/m, '{"type":"session","id":42}')],
		["a missing header", (text: string) => text.replace(/^{.*"type":"session".*}$/m, "")],
		["a non-draft record with a known ID", (text: string) => text.replace('"model_change"', '"custom"')],
	] as const) {
		it(`preserves the original bytes and removes the marker for ${name}`, async () => {
			using temp = TempDir.createSync("@kernel-draft-gc-");
			const { manager, file, marker, journal } = await clearedDraft(temp.path());
			const changed = change(journal);
			expect(changed).not.toBe(journal);
			await fs.writeFile(file, changed);
			await manager.close();
			expect(await fs.readFile(file, "utf8")).toBe(changed);
			expect(existsSync(marker)).toBe(false);
		});
	}

	it("preserves an unreadable journal and removes the marker", async () => {
		class UnreadableJournal extends FileSessionStorage {
			override async readTextStrict(): Promise<string> {
				throw new Error("journal unavailable");
			}
		}
		using temp = TempDir.createSync("@kernel-draft-gc-");
		const { manager, file, marker, journal } = await clearedDraft(temp.path(), new UnreadableJournal());
		await manager.close();
		expect(await fs.readFile(file, "utf8")).toBe(journal);
		expect(existsSync(marker)).toBe(false);
	});

	it("deletes a clean journal containing only draft metadata", async () => {
		using temp = TempDir.createSync("@kernel-draft-gc-");
		const { manager, file, marker } = await clearedDraft(temp.path());
		await manager.close();
		expect(existsSync(file)).toBe(false);
		expect(existsSync(marker)).toBe(false);
	});
});
