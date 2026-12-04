import { expect, it } from "bun:test";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import type { SubagentLaunchGrant } from "@veyyon/kernel/session/session-entries";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import { FileSessionStorage } from "@veyyon/kernel/session/session-storage";
import { sessionFileStem } from "@veyyon/utils/session-file";
import { useTempDirs } from "./helpers/temp-dirs";

const makeTempDir = useTempDirs();

class PausedSyncStorage extends FileSessionStorage {
	readonly syncStarted = Promise.withResolvers<void>();
	readonly releaseSync = Promise.withResolvers<void>();
	rewritePause?: { started: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> };
	#paused = false;

	override async writeTextAtomic(...args: Parameters<FileSessionStorage["writeTextAtomic"]>): Promise<void> {
		const pause = this.rewritePause;
		this.rewritePause = undefined;
		if (pause) {
			pause.started.resolve();
			await pause.release.promise;
		}
		await super.writeTextAtomic(...args);
	}

	override openWriter(...args: Parameters<FileSessionStorage["openWriter"]>) {
		const writer = super.openWriter(...args);
		const sync = writer.sync.bind(writer);
		writer.sync = async () => {
			if (!this.#paused) {
				this.#paused = true;
				this.syncStarted.resolve();
				await this.releaseSync.promise;
			}
			await sync();
		};
		return writer;
	}
}

function createGrantRoot() {
	const cwd = realpathSync(makeTempDir("veyyon-grant-sync-"));
	const sessionDir = path.join(cwd, "sessions", "project");
	const storage = new PausedSyncStorage();
	const root = SessionManager.create(cwd, sessionDir, storage);
	const file = root.getSessionFile()!;
	const childSessionId = "00000000-0000-4000-8000-000000000001";
	const receipt: SubagentLaunchGrant = {
		type: "subagent_launch_grant",
		version: 1,
		rootSessionId: root.getSessionId(),
		agentId: "GrantLane",
		childSessionId,
		sessionFile: path.join(sessionDir, sessionFileStem(path.basename(file)), `child_${childSessionId}.jsonl`),
		grants: { mergeRepos: ["Example/project"], dismissRepos: [] },
	};
	return { root, storage, file, receipt };
}

it("persists entries appended during grant sync before acknowledging the grant", async () => {
	const { root, storage, file, receipt } = createGrantRoot();
	const readJournalOrder = () =>
		readFileSync(file, "utf8")
			.trimEnd()
			.split("\n")
			.flatMap(line => {
				const entry = JSON.parse(line) as { type: string; id?: string };
				if (entry.type === "subagent_launch_grant") return [entry.type];
				return entry.type === "custom" ? [entry.id] : [];
			});

	let reopened: SessionManager | undefined;
	try {
		const before = root.appendCustomEntry("before-grant");
		await root.ensureOnDisk();
		const grant = root.appendSubagentLaunchGrant(receipt);
		await Promise.race([storage.syncStarted.promise, grant]);
		const during = root.appendCustomEntry("during-grant-sync");
		storage.releaseSync.resolve();
		await grant;

		const atAcknowledgment = readJournalOrder();
		await root.flush();
		const afterFlush = readJournalOrder();
		await root.close();
		reopened = await SessionManager.open(file);

		const expected = [before, receipt.type, during];
		expect(atAcknowledgment).toEqual(expected);
		expect(afterFlush).toEqual(expected);
		expect(reopened.getSubagentLaunchGrants()).toEqual([receipt]);
		expect(
			reopened
				.getEntries()
				.filter(entry => entry.type === "custom")
				.map(entry => entry.id),
		).toEqual([before, during]);
	} finally {
		storage.releaseSync.resolve();
		await root.close();
		await reopened?.close();
	}
});

it("records a title changed during grant sync once and updates the title slot", async () => {
	const { root, storage, file, receipt } = createGrantRoot();
	try {
		await root.ensureOnDisk();
		const grant = root.appendSubagentLaunchGrant(receipt);
		await Promise.race([storage.syncStarted.promise, grant]);
		const rename = root.setSessionName("Renamed during sync", "user");
		storage.releaseSync.resolve();
		await grant;
		await rename;
		await root.flush();

		const journal = readFileSync(file, "utf8")
			.trimEnd()
			.split("\n")
			.map(line => JSON.parse(line) as { type: string; title?: string });
		expect(journal[0]).toMatchObject({ type: "title", title: "Renamed during sync" });
		expect(
			journal.filter(entry => entry.type === receipt.type || entry.type === "title_change").map(entry => entry.type),
		).toEqual([receipt.type, "title_change"]);
	} finally {
		storage.releaseSync.resolve();
		await root.close();
	}
});

it("keeps appends fenced during grant sync after a preceding rewrite", async () => {
	const { root, storage, file, receipt } = createGrantRoot();
	const rewritePause = { started: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
	const validationStarted = Promise.withResolvers<void>();
	try {
		await root.ensureOnDisk();
		storage.rewritePause = rewritePause;
		const rewrite = root.rewriteEntries();
		await Promise.race([rewritePause.started.promise, rewrite]);
		const grant = root.appendSubagentLaunchGrant({
			...receipt,
			get agentId() {
				// Let the grant queue its disk work before allowing the earlier rewrite to finish.
				validationStarted.resolve();
				return receipt.agentId;
			},
		});
		await Promise.race([validationStarted.promise, grant]);
		rewritePause.release.resolve();
		await rewrite;
		await Promise.race([storage.syncStarted.promise, grant]);
		const during = root.appendCustomEntry("during-grant-after-rewrite");
		storage.releaseSync.resolve();
		await grant;

		const journal = readFileSync(file, "utf8")
			.trimEnd()
			.split("\n")
			.map(line => JSON.parse(line) as { type: string; id?: string });
		expect(journal.filter(entry => entry.type === receipt.type)).toEqual([receipt]);
		expect(journal.filter(entry => entry.type === "custom").map(entry => entry.id)).toEqual([during]);
	} finally {
		rewritePause.release.resolve();
		storage.releaseSync.resolve();
		await root.close();
	}
});
