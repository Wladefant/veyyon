import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { SessionManager } from "@veyyon/kernel/session/session-manager";

function expectTitle(manager: SessionManager, source: "user" | "auto" | undefined): void {
	expect(manager.getSessionName()).toBe(source ? "Planning" : undefined);
	expect(manager.titleSource).toBe(source);
}

describe("createBranchedSession", () => {
	for (const source of ["user", "auto", undefined] as const) {
		test(`preserves the ${source ?? "untitled"} state through branch and reopen`, async () => {
			const dir = await fs.mkdtemp(path.join(os.tmpdir(), "branch-title-"));
			try {
				const manager = SessionManager.create(dir, dir);
				const leaf = manager.appendMessage({ role: "user", content: "Plan", timestamp: 1 });
				if (source) await manager.setSessionName("Planning", source);
				await manager.flush();
				const file = manager.createBranchedSession(leaf);
				if (!file) throw new Error("Expected a persisted branch");
				expectTitle(manager, source);
				await manager.flush();
				expectTitle(await SessionManager.open(file, dir), source);
			} finally {
				await fs.rm(dir, { recursive: true, force: true });
			}
		});

		test(`preserves the ${source ?? "untitled"} state in memory`, async () => {
			const manager = SessionManager.inMemory();
			const leaf = manager.appendMessage({ role: "user", content: "Plan", timestamp: 1 });
			if (source) await manager.setSessionName("Planning", source);
			expect(manager.createBranchedSession(leaf)).toBeUndefined();
			expectTitle(manager, source);
		});
	}
});
