// Scratch observation: manager.flush() queued behind a same-process journal hold stays pending
// (no rejection) past the file-lock default queue budget, then completes after the holder releases.
import { expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import { FileSessionStorage } from "@veyyon/kernel/session/session-storage";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { useTempDirs } from "../helpers/temp-dirs";

const temp = useTempDirs();
const STALLED = Symbol("stalled");
// file-lock default queue budget is retries (50) x retryDelayMs (100) = 5000 ms.
const HOLD_MS = 6_000;
const COMPLETE_WATCHDOG_MS = 5_000;

it(
	"keeps manager.flush pending behind a same-process journal hold and completes after release",
	async () => {
		const cwd = temp("flush-held-lock-");
		const manager = SessionManager.create(cwd, path.join(cwd, "sessions"));
		manager.appendMessage(createAssistantMessage("before-hold"));
		await manager.flush();
		const journal = manager.getSessionFile()!;

		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const holder = new FileSessionStorage().withJournalLock(journal, async () => {
			entered.resolve();
			await release.promise;
		});
		let flushed = false;
		let failure: unknown;
		try {
			await Promise.race([entered.promise, holder]);
			manager.appendMessage(createAssistantMessage("queued-behind-hold"));
			const flush = manager.flush().then(
				() => {
					flushed = true;
				},
				error => {
					failure = error;
				},
			);

			// Real elapsed time is the observed variable: the file-lock budget is a wall-clock budget, and a
			// fake clock would not drive the real queue wait. This observes a window, not a proof of no deadline.
			const window = Promise.withResolvers<void>();
			const windowTimer = setTimeout(window.resolve, HOLD_MS);
			await window.promise;
			clearTimeout(windowTimer);
			expect(failure).toBeUndefined();
			expect(flushed).toBe(false);

			release.resolve();
			await holder;
			const watchdog = Promise.withResolvers<typeof STALLED>();
			const timer = setTimeout(() => watchdog.resolve(STALLED), COMPLETE_WATCHDOG_MS);
			const outcome = await Promise.race([flush.then(() => "done" as const), watchdog.promise]);
			clearTimeout(timer);

			expect(outcome).toBe("done");
			expect(failure).toBeUndefined();
			expect(flushed).toBe(true);
			const body = fs.readFileSync(journal, "utf8");
			expect(body.split("queued-behind-hold").length - 1).toBe(1);
		} finally {
			release.resolve();
			await holder;
			await manager.close();
		}
	},
	HOLD_MS + 15_000,
);
