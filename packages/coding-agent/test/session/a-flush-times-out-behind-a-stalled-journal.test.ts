import { expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import { FileSessionStorage, JournalLockBusyError } from "@veyyon/kernel/session/session-storage";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { useTempDirs } from "../helpers/temp-dirs";

const temp = useTempDirs();

it("times out flush behind a stalled journal holder without dropping the pending entry", async () => {
	const cwd = temp("journal-stall-");
	const manager = SessionManager.create(cwd, path.join(cwd, "sessions"));
	const storage = new FileSessionStorage();
	manager.appendMessage(createAssistantMessage("before-hold"));
	await manager.flush();
	const journal = manager.getSessionFile()!;
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const order: string[] = [];
	const holder = storage.withJournalLock(journal, async () => {
		entered.resolve();
		await release.promise;
		order.push("holder");
	});
	const deadline = Promise.withResolvers<never>();
	const timer = setTimeout(() => deadline.reject(new Error("Test timed out waiting for flush to reject")), 7_000);
	// Use a real deadline to check the platform timer and still release the holder on red.
	try {
		await Promise.race([entered.promise, holder, deadline.promise]);
		manager.appendMessage(createAssistantMessage("queued-behind-hold"));
		await expect(Promise.race([manager.flush(), deadline.promise])).rejects.toMatchObject({
			name: "FileLockQueueTimeoutError",
			message: expect.stringContaining("journal queue made no progress for 5000ms"),
		});
		expect(() => storage.withJournalLockSync(journal, () => {})).toThrow(JournalLockBusyError);
		expect(fs.readFileSync(journal, "utf8")).not.toContain("queued-behind-hold");

		const first = storage.withJournalLock(journal, async () => order.push("first"));
		const second = storage.withJournalLock(journal, async () => order.push("second"));
		release.resolve();
		await Promise.all([holder, first, second]);
		expect(order).toEqual(["holder", "first", "second"]);

		await manager.flush();
		expect(fs.readFileSync(journal, "utf8").split("queued-behind-hold")).toHaveLength(2);
	} finally {
		clearTimeout(timer);
		release.resolve();
		await holder;
		await manager.close();
	}
}, 10_000);
