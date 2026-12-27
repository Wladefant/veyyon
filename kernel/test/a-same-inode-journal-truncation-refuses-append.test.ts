/**
 * WHY: A peer can truncate or rewrite a session journal in place (`O_TRUNC`) while
 * preserving the same `dev:ino` and session header. Matching file identity and header
 * session ID alone cannot prove previously published entries survived, so an ordinary
 * hot append could silently append onto truncated history — or a retry path could
 * overwrite the peer-modified journal from stale in-memory entries.
 *
 * `FileSessionStorageWriter` and `SessionManager` now bind each published journal to a
 * full-prefix content proof (`JournalVersionProof`) and fail closed with
 * `SessionJournalIntegrityError` before writing, relocating, or rewriting any bytes when
 * the same inode shrinks, alters published bytes anywhere in the body, or lacks a
 * verifiable proof.
 */

import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { emptyUsage } from "@veyyon/catalog/models";
import { OperatorNotices } from "@veyyon/kernel/session/operator-notices";
import { CURRENT_SESSION_VERSION } from "@veyyon/kernel/session/session-entries";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import {
	FileSessionStorage,
	fileObjectIdentity,
	type SessionFileBody,
	SessionJournalIntegrityError,
	type SessionStorageWriter,
	type SessionStorageWriterOptions,
	type WriteTextAtomicOptions,
} from "@veyyon/kernel/session/session-storage";
import { serializeTitleSlot } from "@veyyon/kernel/session/session-title-slot";

function assistantMessage(text: string, timestamp: number) {
	return {
		role: "assistant" as const,
		content: [{ type: "text" as const, text }],
		api: "anthropic-messages" as const,
		provider: "anthropic" as const,
		model: "claude-sonnet-4-5",
		usage: emptyUsage(),
		stopReason: "stop" as const,
		timestamp,
	};
}

function userMessage(text: string, timestamp: number) {
	return {
		role: "user" as const,
		content: text,
		timestamp,
	};
}

describe("same-inode journal truncation and in-place history alteration refuse appends", () => {
	const tempDirs: string[] = [];

	async function makeTempDir(prefix: string): Promise<string> {
		const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
		tempDirs.push(dir);
		return dir;
	}

	async function overwriteInPlaceAfterClockTick(filePath: string, offset: number, replacement: Buffer): Promise<void> {
		const before = fs.statSync(filePath);
		for (let attempt = 0; attempt < 10; attempt++) {
			await sleep(20);
			const fd = fs.openSync(filePath, "r+");
			try {
				expect(fs.writeSync(fd, replacement, 0, replacement.length, offset)).toBe(replacement.length);
			} finally {
				fs.closeSync(fd);
			}
			const after = fs.statSync(filePath);
			if (after.ctimeMs !== before.ctimeMs || after.mtimeMs !== before.mtimeMs) return;
		}
		throw new Error("Expected OS filesystem clock to advance after in-place overwrite");
	}

	async function createPublishedSession(dir: string): Promise<{
		manager: SessionManager;
		sessionFile: string;
		artifactPath: string;
		artifactBytes: Buffer;
	}> {
		const sessionsDir = path.join(dir, "sessions");
		await fsp.mkdir(sessionsDir, { recursive: true });
		const manager = SessionManager.create(dir, sessionsDir, new FileSessionStorage());
		const artifactId = await manager.saveArtifact("synthetic preserved archive evidence\n", "bash");
		if (!artifactId) throw new Error("Expected synthetic artifact ID");
		const artifactPath = await manager.getArtifactPath(artifactId);
		if (!artifactPath) throw new Error("Expected synthetic artifact path");
		const artifactBytes = await fsp.readFile(artifactPath);

		manager.appendMessage(userMessage("first published turn", 1));
		manager.appendMessage(assistantMessage(`saved evidence in artifact://${artifactId}`, 2));
		manager.appendMessage(userMessage("second published turn", 3));
		manager.appendMessage(assistantMessage("second published answer", 4));
		manager.flushSync();

		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected session file");
		return { manager, sessionFile, artifactPath, artifactBytes };
	}

	async function assertRefusedWithoutOverwritingPeer(
		manager: SessionManager,
		sessionFile: string,
		expectedPeerBytes: string,
		artifactPath: string,
		expectedArtifactBytes: Buffer,
	): Promise<void> {
		await expect(manager.flush()).rejects.toBeInstanceOf(SessionJournalIntegrityError);
		expect(() => manager.flushSync()).toThrow(SessionJournalIntegrityError);
		await expect(manager.sync()).rejects.toBeInstanceOf(SessionJournalIntegrityError);
		await expect(manager.ensureOnDisk()).rejects.toBeInstanceOf(SessionJournalIntegrityError);
		await expect(manager.rewriteEntries()).rejects.toBeInstanceOf(SessionJournalIntegrityError);

		// A follow-up hot append must never trigger a background rewrite over peer bytes.
		manager.appendMessage(userMessage("follow-up append must stay refused", 100));
		await expect(manager.flush()).rejects.toBeInstanceOf(SessionJournalIntegrityError);
		await expect(manager.close()).rejects.toBeInstanceOf(SessionJournalIntegrityError);

		expect(await fsp.readFile(sessionFile, "utf8")).toBe(expectedPeerBytes);
		expect(Buffer.compare(await fsp.readFile(artifactPath), expectedArtifactBytes)).toBe(0);
	}

	afterEach(async () => {
		for (const dir of tempDirs.splice(0)) {
			await fsp.rm(dir, { recursive: true, force: true });
		}
	});

	it("refuses an ordinary hot append when the same inode is truncated to empty (reopened and open writers)", async () => {
		for (const mode of ["reopened", "open"] as const) {
			const dir = await makeTempDir(`veyyon-same-inode-empty-${mode}-`);
			const { manager, sessionFile, artifactPath, artifactBytes } = await createPublishedSession(dir);
			if (mode === "open") {
				// Re-open the live writer handle via an ordinary hot append before truncation.
				manager.appendMessage(userMessage("live open-writer turn", 5));
				await manager.flush();
			}
			const pinnedIdentity = fileObjectIdentity(fs.statSync(sessionFile));

			fs.truncateSync(sessionFile, 0);
			expect(fileObjectIdentity(fs.statSync(sessionFile))).toBe(pinnedIdentity);
			expect(fs.statSync(sessionFile).size).toBe(0);

			manager.appendMessage(userMessage("must refuse after empty truncation", 6));
			await assertRefusedWithoutOverwritingPeer(manager, sessionFile, "", artifactPath, artifactBytes);
		}
	});

	it("refuses an ordinary hot append when the same inode is overwritten with a valid same-ID truncated subset", async () => {
		for (const mode of ["reopened", "open"] as const) {
			const dir = await makeTempDir(`veyyon-same-inode-subset-${mode}-`);
			const { manager, sessionFile, artifactPath, artifactBytes } = await createPublishedSession(dir);
			if (mode === "open") {
				manager.appendMessage(userMessage("live open-writer turn", 5));
				await manager.flush();
			}
			const fullText = await fsp.readFile(sessionFile, "utf8");
			const lines = fullText.split("\n").filter(line => line.length > 0);
			// Keep title slot, same-ID session header, and only the first message (valid shorter subset).
			const truncatedSubset = `${lines.slice(0, 3).join("\n")}\n`;
			expect(Buffer.byteLength(truncatedSubset, "utf8")).toBeLessThan(Buffer.byteLength(fullText, "utf8"));

			const pinnedIdentity = fileObjectIdentity(fs.statSync(sessionFile));
			await fsp.writeFile(sessionFile, truncatedSubset, "utf8");
			expect(fileObjectIdentity(fs.statSync(sessionFile))).toBe(pinnedIdentity);

			manager.appendMessage(userMessage("must refuse after subset truncation", 6));
			await assertRefusedWithoutOverwritingPeer(manager, sessionFile, truncatedSubset, artifactPath, artifactBytes);
		}
	});

	it("refuses an ordinary hot append when the same inode is rewritten in place with an equal-or-larger altered same-ID body", async () => {
		const dir = await makeTempDir("veyyon-same-inode-altered-");
		const { manager, sessionFile, artifactPath, artifactBytes } = await createPublishedSession(dir);
		const fullText = await fsp.readFile(sessionFile, "utf8");
		const lines = fullText.split("\n").filter(line => line.length > 0);
		const alteredEntry = `${JSON.stringify({
			type: "message",
			id: "peer-altered-1",
			parentId: null,
			timestamp: new Date().toISOString(),
			message: userMessage("peer replaced history with padded same-size body ".repeat(40), 99),
		})}\n`;
		const alteredBody = `${lines.slice(0, 2).join("\n")}\n${alteredEntry}`;
		expect(Buffer.byteLength(alteredBody, "utf8")).toBeGreaterThanOrEqual(Buffer.byteLength(fullText, "utf8"));

		const pinnedIdentity = fileObjectIdentity(fs.statSync(sessionFile));
		await fsp.writeFile(sessionFile, alteredBody, "utf8");
		expect(fileObjectIdentity(fs.statSync(sessionFile))).toBe(pinnedIdentity);

		manager.appendMessage(userMessage("must refuse after equal-size in-place alteration", 6));
		await assertRefusedWithoutOverwritingPeer(manager, sessionFile, alteredBody, artifactPath, artifactBytes);
	});

	it("fails closed when the published version proof is unavailable on a file-backed journal", async () => {
		const dir = await makeTempDir("veyyon-missing-proof-");
		const { manager, sessionFile, artifactPath, artifactBytes } = await createPublishedSession(dir);
		const originalBytes = await fsp.readFile(sessionFile, "utf8");

		const snapshot = manager.captureState();
		if (!snapshot.publishedFileState) throw new Error("Expected publishedFileState");
		manager.restoreState({
			...snapshot,
			publishedFileState: {
				size: snapshot.publishedFileState.size,
				identity: snapshot.publishedFileState.identity,
				ownedIds: snapshot.publishedFileState.ownedIds,
			},
		});

		manager.appendMessage(userMessage("must refuse without proof", 7));
		await assertRefusedWithoutOverwritingPeer(manager, sessionFile, originalBytes, artifactPath, artifactBytes);
	});

	it("retains ordinary append/reopen, title-slot updates, and legitimate same-inode foreign tails", async () => {
		const dir = await makeTempDir("veyyon-same-inode-positive-");
		const { manager, sessionFile, artifactPath, artifactBytes } = await createPublishedSession(dir);

		// 1. Ordinary hot append after flushSync closed the writer.
		manager.appendMessage(userMessage("reopened hot append succeeds", 5));
		await manager.flush();

		// 2. Fixed-width in-place title-slot patch followed by another hot append.
		await manager.setSessionName("Updated Continuity Pilot Title");
		manager.appendMessage(userMessage("append after title slot update succeeds", 6));
		await manager.flush();

		// 3. Legitimate concurrent peer foreign-tail append at EOF on the same inode (open writer).
		const foreignEntryOne = `${JSON.stringify({
			type: "message",
			id: "foreign-tail-1",
			parentId: null,
			timestamp: new Date().toISOString(),
			message: userMessage("legitimate foreign tail one", 7),
		})}\n`;
		await fsp.appendFile(sessionFile, foreignEntryOne, "utf8");
		manager.appendMessage(userMessage("own append after open-writer foreign tail", 8));
		await manager.flush();

		// 4. Close writer via flushSync, then legitimate foreign tail + reopened hot append.
		manager.flushSync();
		const foreignEntryTwo = `${JSON.stringify({
			type: "message",
			id: "foreign-tail-2",
			parentId: null,
			timestamp: new Date().toISOString(),
			message: userMessage("legitimate foreign tail two", 9),
		})}\n`;
		await fsp.appendFile(sessionFile, foreignEntryTwo, "utf8");
		manager.appendMessage(userMessage("own append after reopened foreign tail", 10));
		await manager.sync();

		const textAfterPositives = await fsp.readFile(sessionFile, "utf8");
		expect(textAfterPositives).toContain("reopened hot append succeeds");
		expect(textAfterPositives).toContain("append after title slot update succeeds");
		expect(textAfterPositives).toContain("legitimate foreign tail one");
		expect(textAfterPositives).toContain("own append after open-writer foreign tail");
		expect(textAfterPositives).toContain("legitimate foreign tail two");
		expect(textAfterPositives).toContain("own append after reopened foreign tail");
		expect(Buffer.compare(await fsp.readFile(artifactPath), artifactBytes)).toBe(0);

		// 5. Reopening from disk via SessionManager.open() also adopts a valid proof and appends cleanly.
		await manager.close();
		const reopened = await SessionManager.open(sessionFile, path.dirname(sessionFile), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		reopened.appendMessage(userMessage("appended after SessionManager.open", 11));
		await reopened.sync();
		const afterReopen = await fsp.readFile(sessionFile, "utf8");
		expect(afterReopen).toContain("appended after SessionManager.open");

		// A subsequent same-inode truncation on the reopened session still fails closed.
		const truncated = `${afterReopen.split("\n").slice(0, 2).join("\n")}\n`;
		await fsp.writeFile(sessionFile, truncated, "utf8");
		reopened.appendMessage(userMessage("refused after reopened truncation", 12));
		await assertRefusedWithoutOverwritingPeer(reopened, sessionFile, truncated, artifactPath, artifactBytes);
	});

	it("direct FileSessionStorageWriter refuses same-inode same-ID subset truncation before writing", async () => {
		const dir = await makeTempDir("veyyon-writer-same-inode-trunc-");
		const journal = path.join(dir, "direct.jsonl");
		const header = `${JSON.stringify({
			type: "session",
			version: 3,
			id: "direct-same-id",
			timestamp: new Date().toISOString(),
			cwd: dir,
		})}\n`;
		const first = `${JSON.stringify({
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: new Date().toISOString(),
			message: userMessage("first entry", 1),
		})}\n`;
		const second = `${JSON.stringify({
			type: "message",
			id: "m2",
			parentId: "m1",
			timestamp: new Date().toISOString(),
			message: userMessage("second entry that peer drops", 2),
		})}\n`;
		const third = `${JSON.stringify({
			type: "message",
			id: "m3",
			parentId: "m2",
			timestamp: new Date().toISOString(),
			message: userMessage("must not be appended", 3),
		})}\n`;

		await fsp.writeFile(journal, header + first + second, "utf8");
		const writer = new FileSessionStorage().openWriter(journal);
		try {
			const pinnedIdentity = fileObjectIdentity(fs.statSync(journal));
			await fsp.writeFile(journal, header + first, "utf8");
			expect(fileObjectIdentity(fs.statSync(journal))).toBe(pinnedIdentity);

			await expect(writer.append(third)).rejects.toBeInstanceOf(SessionJournalIntegrityError);
			expect(writer.getError()).toBeInstanceOf(SessionJournalIntegrityError);
			await expect(writer.sync()).rejects.toBeInstanceOf(SessionJournalIntegrityError);
			expect(await fsp.readFile(journal, "utf8")).toBe(header + first);
		} finally {
			await writer.close();
		}
	});

	it("direct FileSessionStorageWriter refuses sync when the same inode is truncated after a prior append", async () => {
		const dir = await makeTempDir("veyyon-writer-same-inode-sync-");
		const journal = path.join(dir, "sync-trunc.jsonl");
		const header = `${JSON.stringify({
			type: "session",
			version: 3,
			id: "direct-sync-id",
			timestamp: new Date().toISOString(),
			cwd: dir,
		})}\n`;
		const first = `${JSON.stringify({
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: new Date().toISOString(),
			message: userMessage("first entry before sync truncation", 1),
		})}\n`;
		const second = `${JSON.stringify({
			type: "message",
			id: "m2",
			parentId: "m1",
			timestamp: new Date().toISOString(),
			message: userMessage("appended before peer truncates before sync", 2),
		})}\n`;

		await fsp.writeFile(journal, header + first, "utf8");
		const writer = new FileSessionStorage().openWriter(journal);
		try {
			await writer.append(second);
			const pinnedIdentity = fileObjectIdentity(fs.statSync(journal));
			await fsp.writeFile(journal, header + first, "utf8");
			expect(fileObjectIdentity(fs.statSync(journal))).toBe(pinnedIdentity);

			await expect(writer.sync()).rejects.toBeInstanceOf(SessionJournalIntegrityError);
			expect(writer.getError()).toBeInstanceOf(SessionJournalIntegrityError);
			expect(await fsp.readFile(journal, "utf8")).toBe(header + first);
		} finally {
			await writer.close();
		}
	});

	it("keeps assertReplayJournalCurrent valid after setSessionName followed by flush and sync", async () => {
		const dir = await makeTempDir("veyyon-replay-after-rename-");
		const { manager, sessionFile } = await createPublishedSession(dir);
		try {
			manager.appendMessage(userMessage("turn before rename", 5));
			await manager.flush();
			await manager.setSessionName("renamed");
			await manager.flush();
			await expect(manager.assertReplayJournalCurrent()).resolves.toBeUndefined();

			await manager.setSessionName("renamed again");
			await manager.sync();
			await expect(manager.assertReplayJournalCurrent()).resolves.toBeUndefined();

			// Follow-up append + flush must stay valid and never regress ctime/title proof.
			manager.appendMessage(userMessage("turn after rename", 6));
			await manager.flush();
			await expect(manager.assertReplayJournalCurrent()).resolves.toBeUndefined();

			// A real same-size in-place tamper on the body must still fail assertReplayJournalCurrent().
			const text = await fsp.readFile(sessionFile, "utf8");
			const target = "turn after rename";
			const byteOffset = Buffer.from(text, "utf8").indexOf(Buffer.from(target, "utf8"));
			expect(byteOffset).toBeGreaterThan(0);
			await overwriteInPlaceAfterClockTick(sessionFile, byteOffset, Buffer.from("turn AFTER rename", "utf8"));
			await expect(manager.assertReplayJournalCurrent()).rejects.toThrow(/stale/i);
		} finally {
			await manager.close().catch(() => undefined);
		}
	});

	it("keeps assertReplayJournalCurrent valid after metadata-only fs.utimesSync on an unchanged journal", async () => {
		const dir = await makeTempDir("veyyon-replay-utimes-");
		const { manager, sessionFile } = await createPublishedSession(dir);
		await manager.close();

		const reopened = await SessionManager.open(sessionFile, path.dirname(sessionFile), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			const shifted = new Date(Date.now() - 60_000);
			fs.utimesSync(sessionFile, shifted, shifted);
			await expect(reopened.assertReplayJournalCurrent()).resolves.toBeUndefined();

			reopened.appendMessage(userMessage("append after utimes", 10));
			await reopened.flush();
			fs.utimesSync(sessionFile, new Date(Date.now() - 120_000), new Date(Date.now() - 120_000));
			await expect(reopened.assertReplayJournalCurrent()).resolves.toBeUndefined();
		} finally {
			await reopened.close().catch(() => undefined);
		}
	});

	it("refuses same-length in-place tampering earlier than the last 4096 bytes of a journal", async () => {
		const dir = await makeTempDir("veyyon-early-inplace-tamper-");
		const { manager, sessionFile, artifactPath, artifactBytes } = await createPublishedSession(dir);
		manager.appendMessage(userMessage("EARLY_SENTINEL_ALPHA early entry", 10));
		for (let i = 0; i < 30; i++) {
			manager.appendMessage(assistantMessage(`padding entry ${i} ${"x".repeat(240)}`, 11 + i));
		}
		await manager.sync();

		const fullBuf = await fsp.readFile(sessionFile);
		const sentinel = Buffer.from("EARLY_SENTINEL_ALPHA", "utf8");
		const replacement = Buffer.from("EARLY_SENTINEL_OMEGA", "utf8");
		expect(replacement.length).toBe(sentinel.length);
		const offset = fullBuf.indexOf(sentinel);
		expect(offset).toBeGreaterThan(0);
		expect(fullBuf.length - (offset + sentinel.length)).toBeGreaterThan(4096);

		const pinnedIdentity = fileObjectIdentity(fs.statSync(sessionFile));
		await overwriteInPlaceAfterClockTick(sessionFile, offset, replacement);
		expect(fileObjectIdentity(fs.statSync(sessionFile))).toBe(pinnedIdentity);
		expect(fs.statSync(sessionFile).size).toBe(fullBuf.length);
		const tamperedBytes = await fsp.readFile(sessionFile, "utf8");

		manager.appendMessage(userMessage("must refuse after early in-place tamper", 99));
		await assertRefusedWithoutOverwritingPeer(manager, sessionFile, tamperedBytes, artifactPath, artifactBytes);

		// Direct FileSessionStorageWriter must also catch same-length early tampering (>4096 bytes before EOF).
		const directJournal = path.join(dir, "direct-large.jsonl");
		await fsp.writeFile(directJournal, fullBuf);
		const writer = new FileSessionStorage().openWriter(directJournal);
		try {
			await overwriteInPlaceAfterClockTick(directJournal, offset, replacement);
			const appendedLine = `${JSON.stringify({
				type: "message",
				id: "after-early-tamper",
				parentId: null,
				timestamp: new Date().toISOString(),
				message: userMessage("must fail closed", 100),
			})}\n`;
			await expect(writer.append(appendedLine)).rejects.toBeInstanceOf(SessionJournalIntegrityError);
			await expect(writer.sync()).rejects.toBeInstanceOf(SessionJournalIntegrityError);
			expect(await fsp.readFile(directJournal, "utf8")).toBe(tamperedBytes);
		} finally {
			await writer.close();
		}
	});

	it("preserves a same-file integrity fault across restoreState", async () => {
		const dirA = await makeTempDir("veyyon-restore-preserves-fault-");
		const { manager, sessionFile, artifactPath, artifactBytes } = await createPublishedSession(dirA);
		const snapshot = manager.captureState();
		fs.truncateSync(sessionFile, 0);

		manager.appendMessage(userMessage("triggers integrity fault", 20));
		await expect(manager.flush()).rejects.toBeInstanceOf(SessionJournalIntegrityError);

		manager.restoreState(snapshot);
		await expect(manager.assertReplayJournalCurrent()).rejects.toBeInstanceOf(SessionJournalIntegrityError);
		await expect(manager.fork()).rejects.toBeInstanceOf(SessionJournalIntegrityError);
		await assertRefusedWithoutOverwritingPeer(manager, sessionFile, "", artifactPath, artifactBytes);
	});

	it("refuses fork directly on an externally truncated journal without a prior append", async () => {
		const dirB = await makeTempDir("veyyon-fork-truncated-direct-");
		const sessionB = await createPublishedSession(dirB);
		const sessionsDirB = path.dirname(sessionB.sessionFile);
		const entriesBeforeFork = (await fsp.readdir(sessionsDirB)).sort();
		fs.truncateSync(sessionB.sessionFile, 0);

		await expect(sessionB.manager.fork()).rejects.toBeInstanceOf(SessionJournalIntegrityError);
		expect(sessionB.manager.getSessionFile()).toBe(sessionB.sessionFile);
		expect(await fsp.readFile(sessionB.sessionFile, "utf8")).toBe("");
		expect((await fsp.readdir(sessionsDirB)).sort()).toEqual(entriesBeforeFork);
		await assertRefusedWithoutOverwritingPeer(
			sessionB.manager,
			sessionB.sessionFile,
			"",
			sessionB.artifactPath,
			sessionB.artifactBytes,
		);
	});

	it("fails closed in rewriteEntries on a truncated journal without a prior append", async () => {
		const dirRewrite = await makeTempDir("veyyon-rewrite-truncated-");
		const sRewrite = await createPublishedSession(dirRewrite);
		const rewriteSubset = `${(await fsp.readFile(sRewrite.sessionFile, "utf8")).split("\n").slice(0, 3).join("\n")}\n`;
		await fsp.writeFile(sRewrite.sessionFile, rewriteSubset, "utf8");
		await expect(sRewrite.manager.rewriteEntries()).rejects.toBeInstanceOf(SessionJournalIntegrityError);
		expect(await fsp.readFile(sRewrite.sessionFile, "utf8")).toBe(rewriteSubset);
		await assertRefusedWithoutOverwritingPeer(
			sRewrite.manager,
			sRewrite.sessionFile,
			rewriteSubset,
			sRewrite.artifactPath,
			sRewrite.artifactBytes,
		);
	});

	it("fails closed in moveTo on a truncated journal without a prior append", async () => {
		const dirMove = await makeTempDir("veyyon-moveto-truncated-");
		const sMove = await createPublishedSession(dirMove);
		const originalCwd = sMove.manager.getCwd();
		const targetCwd = path.join(dirMove, "moved-project");
		const targetSessionsDir = path.join(dirMove, "moved-sessions");
		await fsp.mkdir(targetCwd, { recursive: true });
		const moveSubset = `${(await fsp.readFile(sMove.sessionFile, "utf8")).split("\n").slice(0, 3).join("\n")}\n`;
		await fsp.writeFile(sMove.sessionFile, moveSubset, "utf8");
		await expect(sMove.manager.moveTo(targetCwd, targetSessionsDir)).rejects.toBeInstanceOf(
			SessionJournalIntegrityError,
		);
		expect(sMove.manager.getSessionFile()).toBe(sMove.sessionFile);
		expect(sMove.manager.getCwd()).toBe(originalCwd);
		expect(fs.existsSync(targetSessionsDir) ? await fsp.readdir(targetSessionsDir) : []).toEqual([]);
		await assertRefusedWithoutOverwritingPeer(
			sMove.manager,
			sMove.sessionFile,
			moveSubset,
			sMove.artifactPath,
			sMove.artifactBytes,
		);
	});

	it("fails closed in setCwd on a truncated journal without a prior append", async () => {
		const dirCwd = await makeTempDir("veyyon-setcwd-truncated-");
		const sCwd = await createPublishedSession(dirCwd);
		const initialCwd = sCwd.manager.getCwd();
		const nextCwd = path.join(dirCwd, "next-cwd");
		await fsp.mkdir(nextCwd, { recursive: true });
		const cwdSubset = `${(await fsp.readFile(sCwd.sessionFile, "utf8")).split("\n").slice(0, 3).join("\n")}\n`;
		await fsp.writeFile(sCwd.sessionFile, cwdSubset, "utf8");
		await expect(sCwd.manager.setCwd(nextCwd)).rejects.toBeInstanceOf(SessionJournalIntegrityError);
		expect(sCwd.manager.getCwd()).toBe(initialCwd);
		await assertRefusedWithoutOverwritingPeer(
			sCwd.manager,
			sCwd.sessionFile,
			cwdSubset,
			sCwd.artifactPath,
			sCwd.artifactBytes,
		);
	});

	it("protects legacy slotless journals immediately after open on truncate, append, sync, and rewrite", async () => {
		const dir = await makeTempDir("veyyon-slotless-immediate-");
		const sessionsDir = path.join(dir, "sessions");
		await fsp.mkdir(sessionsDir, { recursive: true });
		const sessionFile = path.join(sessionsDir, "legacy-slotless.jsonl");
		const now = new Date().toISOString();
		const header = `${JSON.stringify({
			type: "session",
			version: 3,
			id: "slotless-session-1",
			timestamp: now,
			cwd: dir,
		})}\n`;
		const msg1 = `${JSON.stringify({
			type: "message",
			id: "slotless-m1",
			parentId: null,
			timestamp: now,
			message: userMessage("slotless first turn", 1),
		})}\n`;
		const msg2 = `${JSON.stringify({
			type: "message",
			id: "slotless-m2",
			parentId: "slotless-m1",
			timestamp: now,
			message: assistantMessage("slotless first answer", 2),
		})}\n`;
		await fsp.writeFile(sessionFile, header + msg1 + msg2, "utf8");

		const immediate = await SessionManager.open(sessionFile, sessionsDir, new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		await fsp.writeFile(sessionFile, header + msg1, "utf8");
		immediate.appendMessage(userMessage("must refuse on slotless journal", 3));
		await expect(immediate.sync()).rejects.toBeInstanceOf(SessionJournalIntegrityError);
		await expect(immediate.rewriteEntries()).rejects.toBeInstanceOf(SessionJournalIntegrityError);
		expect(await fsp.readFile(sessionFile, "utf8")).toBe(header + msg1);
		await immediate.close().catch(() => undefined);
	});

	it("allows ordinary appends on a legacy slotless journal while refusing later same-inode truncation", async () => {
		const dir = await makeTempDir("veyyon-slotless-active-");
		const sessionsDir = path.join(dir, "sessions");
		await fsp.mkdir(sessionsDir, { recursive: true });
		const sessionFile = path.join(sessionsDir, "legacy-slotless.jsonl");
		const now = new Date().toISOString();
		const header = `${JSON.stringify({
			type: "session",
			version: 3,
			id: "slotless-session-2",
			timestamp: now,
			cwd: dir,
		})}\n`;
		const msg1 = `${JSON.stringify({
			type: "message",
			id: "slotless-m1",
			parentId: null,
			timestamp: now,
			message: userMessage("slotless first turn", 1),
		})}\n`;
		const msg2 = `${JSON.stringify({
			type: "message",
			id: "slotless-m2",
			parentId: "slotless-m1",
			timestamp: now,
			message: assistantMessage("slotless first answer", 2),
		})}\n`;
		await fsp.writeFile(sessionFile, header + msg1 + msg2, "utf8");

		const active = await SessionManager.open(sessionFile, sessionsDir, new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		active.appendMessage(userMessage("valid slotless append", 4));
		await active.sync();
		expect(await fsp.readFile(sessionFile, "utf8")).toContain("valid slotless append");

		await fsp.writeFile(sessionFile, header + msg1, "utf8");
		await expect(active.rewriteEntries()).rejects.toBeInstanceOf(SessionJournalIntegrityError);
		expect(await fsp.readFile(sessionFile, "utf8")).toBe(header + msg1);
		await active.close().catch(() => undefined);
	});

	it("raises an operator notice for a terminal integrity fault even after an earlier transient disk error", async () => {
		class TransientDiskFailureStorage extends FileSessionStorage {
			failTransient = false;

			override openWriter(fpath: string, options?: SessionStorageWriterOptions): SessionStorageWriter {
				const inner = super.openWriter(fpath, options);
				return {
					append: async (line: string) => {
						if (this.failTransient) {
							const err = Object.assign(new Error("ENOSPC: synthetic transient disk full"), { code: "ENOSPC" });
							options?.onError?.(err);
							throw err;
						}
						await inner.append(line);
					},
					flush: () => inner.flush(),
					sync: () => inner.sync(),
					isOpen: () => inner.isOpen(),
					close: () => inner.close(),
					getError: () => inner.getError(),
					getVersionProof: () => inner.getVersionProof?.(),
				};
			}

			override async writeTextAtomic(
				fpath: string,
				content: SessionFileBody,
				options?: WriteTextAtomicOptions,
			): Promise<void> {
				if (this.failTransient) {
					throw Object.assign(new Error("ENOSPC: synthetic transient disk full"), { code: "ENOSPC" });
				}
				await super.writeTextAtomic(fpath, content, options);
			}

			override async rewriteTailAtomic(
				fpath: string,
				headBytes: number,
				keepBytes: number,
				head: string,
				tail: SessionFileBody,
				options?: WriteTextAtomicOptions,
			): Promise<void> {
				if (this.failTransient) {
					throw Object.assign(new Error("ENOSPC: synthetic transient disk full"), { code: "ENOSPC" });
				}
				await super.rewriteTailAtomic(fpath, headBytes, keepBytes, head, tail, options);
			}
		}

		const dir = await makeTempDir("veyyon-notice-after-transient-");
		const sessionsDir = path.join(dir, "sessions");
		await fsp.mkdir(sessionsDir, { recursive: true });
		const storage = new TransientDiskFailureStorage();
		const notices = new OperatorNotices();
		const manager = SessionManager.create(dir, sessionsDir, storage, { operatorNotices: notices });
		try {
			manager.appendMessage(userMessage("initial turn", 1));
			manager.appendMessage(assistantMessage("initial answer", 2));
			manager.flushSync();
			const sessionFile = manager.getSessionFile();
			if (!sessionFile) throw new Error("Expected session file");

			// Step 1: trigger a transient disk failure so #diskFailureLogged becomes true.
			storage.failTransient = true;
			manager.appendMessage(userMessage("transient failing turn", 3));
			await expect(manager.flush()).rejects.toThrow(/ENOSPC/);
			expect(notices.all().length).toBe(1);
			expect(notices.all()[0]?.text).toContain("whole file is rewritten on the next attempt");

			// Step 2: clear the transient fault injection, externally truncate the same inode
			// while #diskFailureLogged is already true, and trigger persistence.
			storage.failTransient = false;
			fs.truncateSync(sessionFile, 0);
			manager.appendMessage(userMessage("integrity refusal turn", 4));
			await expect(manager.flush()).rejects.toBeInstanceOf(SessionJournalIntegrityError);

			// The operator MUST receive a second notice for the terminal integrity fault.
			expect(notices.all().length).toBe(2);
			expect(notices.all()[1]?.text).toContain("modified in place");
			expect(await fsp.readFile(sessionFile, "utf8")).toBe("");
		} finally {
			await manager.close().catch(() => undefined);
		}
	});

	it("keeps hot appends O(1) with zero full-file re-reads on a multi-MB journal while still catching in-place edits", async () => {
		const dir = await makeTempDir("veyyon-o1-hot-append-");
		const sessionsDir = path.join(dir, "sessions");
		await fsp.mkdir(sessionsDir, { recursive: true });
		const sessionFile = path.join(sessionsDir, "multi-mb.jsonl");
		const now = new Date().toISOString();
		const titleSlot = serializeTitleSlot({ title: "Multi-MB O(1) Pilot", source: "user", updatedAt: now });
		const header = `${JSON.stringify({
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: "multi-mb-session-1",
			timestamp: now,
			cwd: dir,
		})}\n`;
		const firstLine = `${JSON.stringify({
			type: "message",
			id: "mb-first",
			parentId: null,
			timestamp: now,
			message: userMessage("MULTI_MB_EARLY_SENTINEL_A", 1),
		})}\n`;
		const chunks: string[] = [titleSlot, header, firstLine];
		const pad = "p".repeat(40_000);
		for (let i = 0; i < 215; i++) {
			chunks.push(
				`${JSON.stringify({
					type: "message",
					id: `mb-pad-${i}`,
					parentId: i === 0 ? "mb-first" : `mb-pad-${i - 1}`,
					timestamp: now,
					message: assistantMessage(pad, 2 + i),
				})}\n`,
			);
		}
		await fsp.writeFile(sessionFile, chunks.join(""), "utf8");
		const initialSize = fs.statSync(sessionFile).size;
		expect(initialSize).toBeGreaterThan(8 * 1024 * 1024);

		// 1. Direct FileSessionStorageWriter: open once, then 25 hot appends must perform 0 reads on the journal inode.
		const storage = new FileSessionStorage();
		const writer = storage.openWriter(sessionFile);
		const journalIdentity = fileObjectIdentity(fs.statSync(sessionFile));
		const origReadSync = fs.readSync;
		let journalReadCalls = 0;
		let journalReadBytes = 0;
		const wrappedReadSync = ((
			fd: number,
			buffer: NodeJS.ArrayBufferView,
			offsetOrOpts?: number | fs.ReadOptions,
			length?: number,
			position?: fs.ReadPosition | null,
		): number => {
			const count =
				typeof offsetOrOpts === "number"
					? origReadSync(fd, buffer, offsetOrOpts, length ?? 0, position ?? null)
					: origReadSync(fd, buffer, offsetOrOpts);
			try {
				if (fileObjectIdentity(fs.fstatSync(fd)) === journalIdentity) {
					journalReadCalls += 1;
					journalReadBytes += count;
				}
			} catch {
				// Non-file descriptors are unrelated to the journal.
			}
			return count;
		}) as typeof fs.readSync;
		const readSpy = spyOn(fs, "readSync").mockImplementation(wrappedReadSync);
		try {
			for (let i = 0; i < 25; i++) {
				const line = `${JSON.stringify({
					type: "message",
					id: `mb-hot-${i}`,
					parentId: "mb-pad-214",
					timestamp: now,
					message: userMessage(`hot append ${i}`, 500 + i),
				})}\n`;
				await writer.append(line);
			}
			expect(journalReadCalls).toBe(0);
			expect(journalReadBytes).toBe(0);

			// Verify incremental live SHA-256 digest matches the exact on-disk body bytes.
			const proof = writer.getVersionProof?.();
			expect(proof).toBeDefined();
			const onDisk = await fsp.readFile(sessionFile);
			expect(proof?.size).toBe(onDisk.length);
			expect(proof?.bodyStart).toBe(Buffer.byteLength(titleSlot, "utf8"));
			const expectedSha = createHash("sha256")
				.update(onDisk.subarray(proof?.bodyStart ?? 0))
				.digest("hex");
			expect(proof?.bodySha256).toBe(expectedSha);

			// External same-length in-place edit >8 MB before EOF must trigger verification and fail closed.
			const sentinel = Buffer.from("MULTI_MB_EARLY_SENTINEL_A", "utf8");
			const replacement = Buffer.from("MULTI_MB_EARLY_SENTINEL_B", "utf8");
			const offset = onDisk.indexOf(sentinel);
			expect(offset).toBeGreaterThan(0);
			expect(onDisk.length - offset).toBeGreaterThan(8 * 1024 * 1024);
			await overwriteInPlaceAfterClockTick(sessionFile, offset, replacement);
			const tamperedSize = fs.statSync(sessionFile).size;
			const refusedLine = `${JSON.stringify({
				type: "message",
				id: "mb-refused",
				parentId: "mb-hot-24",
				timestamp: now,
				message: userMessage("must refuse on multi-MB tamper", 600),
			})}\n`;
			await expect(writer.append(refusedLine)).rejects.toBeInstanceOf(SessionJournalIntegrityError);
			expect(journalReadCalls).toBeGreaterThan(0);
			expect(journalReadBytes).toBeGreaterThan(8 * 1024 * 1024);
			expect(fs.statSync(sessionFile).size).toBe(tamperedSize);
		} finally {
			readSpy.mockRestore();
			await writer.close();
		}

		// 2. SessionManager.open() + hot appends + flush(): live proof hasher carries over with 0 reads on the journal inode.
		const cleanFile = path.join(sessionsDir, "multi-mb-manager.jsonl");
		await fsp.writeFile(cleanFile, chunks.join(""), "utf8");
		const cleanIdentity = fileObjectIdentity(fs.statSync(cleanFile));
		const manager = await SessionManager.open(cleanFile, sessionsDir, new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		let managerReadCalls = 0;
		const wrappedManagerReadSync = ((
			fd: number,
			buffer: NodeJS.ArrayBufferView,
			offsetOrOpts?: number | fs.ReadOptions,
			length?: number,
			position?: fs.ReadPosition | null,
		): number => {
			const count =
				typeof offsetOrOpts === "number"
					? origReadSync(fd, buffer, offsetOrOpts, length ?? 0, position ?? null)
					: origReadSync(fd, buffer, offsetOrOpts);
			try {
				if (fileObjectIdentity(fs.fstatSync(fd)) === cleanIdentity) {
					managerReadCalls += 1;
				}
			} catch {
				// Non-file descriptors are unrelated to the journal.
			}
			return count;
		}) as typeof fs.readSync;
		const managerReadSpy = spyOn(fs, "readSync").mockImplementation(wrappedManagerReadSync);
		try {
			for (let i = 0; i < 20; i++) {
				manager.appendMessage(userMessage(`manager hot append ${i}`, 700 + i));
			}
			await manager.flush();
			expect(managerReadCalls).toBe(0);
		} finally {
			managerReadSpy.mockRestore();
			await manager.close().catch(() => undefined);
		}
	});

	it("preserves skipped and unknown lines in slotted journals across open, setSessionName, rewriteEntries, and flush", async () => {
		const dir = await makeTempDir("veyyon-slotted-preserve-skipped-");
		const sessionsDir = path.join(dir, "sessions");
		await fsp.mkdir(sessionsDir, { recursive: true });
		const sessionFile = path.join(sessionsDir, "slotted-unknown.jsonl");
		const now = new Date().toISOString();
		const titleSlot = serializeTitleSlot({ title: "Original Slotted", source: "user", updatedAt: now });
		const header = `${JSON.stringify({
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: "slotted-preserve-1",
			timestamp: now,
			cwd: dir,
		})}\n`;
		const validMsg = `${JSON.stringify({
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: now,
			message: userMessage("valid turn", 1),
		})}\n`;
		const nullMessageLine = `${JSON.stringify({
			type: "message",
			id: "n1",
			parentId: "m1",
			timestamp: now,
			message: null,
		})}\n`;
		const unknownLine = `${JSON.stringify({ id: "q1", note: "KEEPME" })}\n`;
		await fsp.writeFile(sessionFile, titleSlot + header + validMsg + nullMessageLine + unknownLine, "utf8");

		const manager = await SessionManager.open(sessionFile, sessionsDir, new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			expect(await manager.setSessionName("Renamed Slotted", "user")).toBe(true);
			await manager.rewriteEntries();
			await manager.flush();

			const rewritten = await fsp.readFile(sessionFile, "utf8");
			expect(rewritten).toContain('"id":"n1"');
			expect(rewritten).toContain('"message":null');
			expect(rewritten).toContain('"id":"q1","note":"KEEPME"');
			expect(rewritten).toContain("Renamed Slotted");
		} finally {
			await manager.close().catch(() => undefined);
		}

		// Same-inode truncation right after opening a non-layout slotted journal still fails closed.
		const sessionFile2 = path.join(sessionsDir, "slotted-unknown-trunc.jsonl");
		await fsp.writeFile(sessionFile2, titleSlot + header + validMsg + nullMessageLine + unknownLine, "utf8");
		const guarded = await SessionManager.open(sessionFile2, sessionsDir, new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			await fsp.writeFile(sessionFile2, titleSlot + header + validMsg, "utf8");
			await expect(guarded.rewriteEntries()).rejects.toBeInstanceOf(SessionJournalIntegrityError);
			expect(await fsp.readFile(sessionFile2, "utf8")).toBe(titleSlot + header + validMsg);
		} finally {
			await guarded.close().catch(() => undefined);
		}
	});

	it("preserves skipped and unknown lines in slotless journals across open, setSessionName, rewriteEntries, and flush", async () => {
		const dir = await makeTempDir("veyyon-slotless-preserve-skipped-");
		const sessionsDir = path.join(dir, "sessions");
		await fsp.mkdir(sessionsDir, { recursive: true });
		const sessionFile = path.join(sessionsDir, "slotless-unknown.jsonl");
		const now = new Date().toISOString();
		const header = `${JSON.stringify({
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: "slotless-preserve-1",
			timestamp: now,
			cwd: dir,
		})}\n`;
		const validMsg = `${JSON.stringify({
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: now,
			message: userMessage("valid slotless turn", 1),
		})}\n`;
		const nullMessageLine = `${JSON.stringify({
			type: "message",
			id: "n1",
			parentId: "m1",
			timestamp: now,
			message: null,
		})}\n`;
		const unknownLine = `${JSON.stringify({ id: "q1", note: "KEEPME" })}\n`;
		await fsp.writeFile(sessionFile, header + validMsg + nullMessageLine + unknownLine, "utf8");

		const manager = await SessionManager.open(sessionFile, sessionsDir, new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			expect(await manager.setSessionName("Renamed Slotless", "user")).toBe(true);
			await manager.rewriteEntries();
			await manager.flush();

			const rewritten = await fsp.readFile(sessionFile, "utf8");
			expect(rewritten).toContain('"id":"n1"');
			expect(rewritten).toContain('"message":null');
			expect(rewritten).toContain('"id":"q1","note":"KEEPME"');
			expect(rewritten).toContain("Renamed Slotless");
		} finally {
			await manager.close().catch(() => undefined);
		}
	});

	it("surfaces transient verification I/O errors (EMFILE/EACCES) as retryable disk faults without latching integrity refusal", async () => {
		const dir = await makeTempDir("veyyon-transient-verify-io-");
		const sessionsDir = path.join(dir, "sessions");
		await fsp.mkdir(sessionsDir, { recursive: true });
		const storage = new FileSessionStorage();
		const notices = new OperatorNotices();
		const manager = SessionManager.create(dir, sessionsDir, storage, { operatorNotices: notices });
		try {
			manager.appendMessage(userMessage("initial turn", 1));
			manager.appendMessage(assistantMessage("initial answer", 2));
			manager.flushSync();
			const sessionFile = manager.getSessionFile();
			if (!sessionFile) throw new Error("Expected session file");

			const origOpenSync = fs.openSync;
			let transientCode: "EMFILE" | "EACCES" | undefined = "EMFILE";
			const openSpy = spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => {
				const target = typeof args[0] === "string" ? args[0] : "";
				if (transientCode && path.resolve(target) === path.resolve(sessionFile)) {
					const code = transientCode;
					transientCode = undefined;
					throw Object.assign(new Error(`${code}: synthetic transient verification error`), { code });
				}
				return origOpenSync(...args);
			});

			try {
				// 1. EMFILE during verifyJournalVersionSync in rewriteEntries() must NOT latch SessionJournalIntegrityError.
				let firstError: unknown;
				try {
					await manager.rewriteEntries();
				} catch (error) {
					firstError = error;
				}
				expect(firstError).toBeInstanceOf(Error);
				expect(firstError).not.toBeInstanceOf(SessionJournalIntegrityError);
				expect((firstError as NodeJS.ErrnoException).code).toBe("EMFILE");
				expect(notices.all().length).toBe(1);
				expect(notices.all()[0]?.text).not.toContain("modified in place");

				// Recovery succeeds immediately once EMFILE clears.
				manager.appendMessage(userMessage("recovered after EMFILE", 3));
				await expect(manager.flush()).resolves.toBeUndefined();
				expect(await fsp.readFile(sessionFile, "utf8")).toContain("recovered after EMFILE");

				// 2. EACCES during verifyJournalVersionSync in rewriteEntries() must also remain retryable.
				transientCode = "EACCES";
				let secondError: unknown;
				try {
					await manager.rewriteEntries();
				} catch (error) {
					secondError = error;
				}
				expect(secondError).toBeInstanceOf(Error);
				expect(secondError).not.toBeInstanceOf(SessionJournalIntegrityError);
				expect((secondError as NodeJS.ErrnoException).code).toBe("EACCES");

				// Follow-up rewrite + flush recovers cleanly.
				await expect(manager.rewriteEntries()).resolves.toBeUndefined();
				await expect(manager.flush()).resolves.toBeUndefined();
			} finally {
				openSpy.mockRestore();
			}
		} finally {
			await manager.close().catch(() => undefined);
		}
	});

	it("recovers cleanly when post-publish probeJournalVersionSync hits EMFILE during setCwd tail rewrite", async () => {
		const runScenario = async (recoveryMode: "append-flush" | "rewrite-only"): Promise<void> => {
			const dir = await makeTempDir(`veyyon-post-publish-emfile-${recoveryMode}-`);
			const sessionsDir = path.join(dir, "sessions");
			const nextCwd = path.join(dir, "relocated-cwd");
			await fsp.mkdir(sessionsDir, { recursive: true });
			await fsp.mkdir(nextCwd, { recursive: true });
			const storage = new FileSessionStorage();
			const notices = new OperatorNotices();
			const manager = SessionManager.create(dir, sessionsDir, storage, { operatorNotices: notices });
			try {
				manager.appendMessage(userMessage("initial turn before setCwd", 1));
				manager.appendMessage(assistantMessage("initial answer before setCwd", 2));
				manager.flushSync();
				const sessionFile = manager.getSessionFile();
				if (!sessionFile) throw new Error("Expected session file");

				// Arm EMFILE on fs.openSync inside the real post-publish probeJournalVersionSync call
				// after setCwd's tail rewrite commits on disk.
				const origProbe = storage.probeJournalVersionSync.bind(storage);
				const origOpenSync = fs.openSync;
				let failNextProbeOpen = false;
				let injectedEmfile = false;
				const probeSpy = spyOn(storage, "probeJournalVersionSync").mockImplementation((fpath: string) => {
					if (!injectedEmfile && path.resolve(fpath) === path.resolve(sessionFile)) {
						failNextProbeOpen = true;
					}
					return origProbe(fpath);
				});
				const openSpy = spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => {
					const target = typeof args[0] === "string" ? args[0] : "";
					if (failNextProbeOpen && path.resolve(target) === path.resolve(sessionFile)) {
						failNextProbeOpen = false;
						injectedEmfile = true;
						throw Object.assign(new Error("EMFILE: too many open files during post-publish probe"), {
							code: "EMFILE",
						});
					}
					return origOpenSync(...args);
				});
				try {
					const updatedCwd = await manager.setCwd(nextCwd);
					expect(updatedCwd).toBe(path.resolve(nextCwd));
				} finally {
					openSpy.mockRestore();
					probeSpy.mockRestore();
				}
				expect(injectedEmfile).toBe(true);
				expect(notices.all().length).toBeGreaterThanOrEqual(1);
				expect(
					notices
						.all()
						.some(
							notice =>
								notice.text.includes("EMFILE") &&
								notice.text.includes("whole file is rewritten on the next attempt"),
						),
				).toBe(true);
				expect(notices.all().some(notice => notice.text.includes("modified in place"))).toBe(false);

				if (recoveryMode === "append-flush") {
					manager.appendMessage(userMessage("appended after post-publish EMFILE", 3));
					await expect(manager.flush()).resolves.toBeUndefined();
					const text = await fsp.readFile(sessionFile, "utf8");
					expect(text).toContain("appended after post-publish EMFILE");
					expect(text).toContain(path.basename(nextCwd));
				} else {
					await expect(manager.rewriteEntries()).resolves.toBeUndefined();
					await expect(manager.flush()).resolves.toBeUndefined();
				}

				// Once recovered, full-prefix integrity protection must be active again.
				fs.truncateSync(sessionFile, 0);
				manager.appendMessage(userMessage("refused after real truncation", 4));
				await expect(manager.flush()).rejects.toBeInstanceOf(SessionJournalIntegrityError);
				expect(await fsp.readFile(sessionFile, "utf8")).toBe("");
			} finally {
				await manager.close().catch(() => undefined);
			}
		};

		await runScenario("append-flush");
		await runScenario("rewrite-only");
	});

	it("preserves a same-inode truncation floor during the unverified window after a post-publish EMFILE probe", async () => {
		const runScenario = async (mode: "append-flush" | "rewrite-only"): Promise<void> => {
			const dir = await makeTempDir(`veyyon-unverified-floor-${mode}-`);
			const sessionsDir = path.join(dir, "sessions");
			const nextCwd = path.join(dir, "relocated-cwd");
			await fsp.mkdir(sessionsDir, { recursive: true });
			await fsp.mkdir(nextCwd, { recursive: true });
			const storage = new FileSessionStorage();
			const notices = new OperatorNotices();
			const manager = SessionManager.create(dir, sessionsDir, storage, { operatorNotices: notices });
			try {
				manager.appendMessage(userMessage("initial turn before setCwd truncation floor", 1));
				manager.appendMessage(assistantMessage("initial answer before setCwd truncation floor", 2));
				manager.flushSync();
				const sessionFile = manager.getSessionFile();
				if (!sessionFile) throw new Error("Expected session file");

				const origProbe = storage.probeJournalVersionSync.bind(storage);
				const origOpenSync = fs.openSync;
				let failNextProbeOpen = false;
				let injectedEmfile = false;
				const probeSpy = spyOn(storage, "probeJournalVersionSync").mockImplementation((fpath: string) => {
					if (!injectedEmfile && path.resolve(fpath) === path.resolve(sessionFile)) {
						failNextProbeOpen = true;
					}
					return origProbe(fpath);
				});
				const openSpy = spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => {
					const target = typeof args[0] === "string" ? args[0] : "";
					if (failNextProbeOpen && path.resolve(target) === path.resolve(sessionFile)) {
						failNextProbeOpen = false;
						injectedEmfile = true;
						throw Object.assign(new Error("EMFILE: too many open files during post-publish floor probe"), {
							code: "EMFILE",
						});
					}
					return origOpenSync(...args);
				});
				try {
					const updatedCwd = await manager.setCwd(nextCwd);
					expect(updatedCwd).toBe(path.resolve(nextCwd));
				} finally {
					openSpy.mockRestore();
					probeSpy.mockRestore();
				}
				expect(injectedEmfile).toBe(true);
				expect(notices.all().some(notice => notice.text.includes("EMFILE"))).toBe(true);
				expect(notices.all().some(notice => notice.text.includes("modified in place"))).toBe(false);

				// Truncate the same-inode file BEFORE recovery runs; the retained floor must fail closed.
				const truncateLen = mode === "append-flush" ? 0 : 16;
				const expectedRemaining = (await fsp.readFile(sessionFile)).subarray(0, truncateLen);
				fs.truncateSync(sessionFile, truncateLen);

				if (mode === "append-flush") {
					manager.appendMessage(userMessage("must not overwrite truncated journal", 3));
					await expect(manager.flush()).rejects.toBeInstanceOf(SessionJournalIntegrityError);
				} else {
					await expect(manager.rewriteEntries()).rejects.toBeInstanceOf(SessionJournalIntegrityError);
				}

				expect(Buffer.compare(await fsp.readFile(sessionFile), expectedRemaining)).toBe(0);
				expect(notices.all().some(notice => notice.text.includes("modified in place"))).toBe(true);
			} finally {
				await manager.close().catch(() => undefined);
			}
		};

		await runScenario("append-flush");
		await runScenario("rewrite-only");
	});

	it("survives load-time EMFILE probe on open, protects against immediate truncation, and restores full proof on first write", async () => {
		const runLoadEmfileCase = async (truncateImmediately: boolean): Promise<void> => {
			const dir = await makeTempDir(`veyyon-load-emfile-${truncateImmediately ? "trunc" : "recover"}-`);
			const sessionsDir = path.join(dir, "sessions");
			await fsp.mkdir(sessionsDir, { recursive: true });
			const storage = new FileSessionStorage();
			const seed = SessionManager.create(dir, sessionsDir, storage);
			let sessionFile: string;
			try {
				seed.appendMessage(userMessage("seeded turn before load EMFILE", 1));
				seed.appendMessage(assistantMessage("seeded answer before load EMFILE", 2));
				seed.flushSync();
				const file = seed.getSessionFile();
				if (!file) throw new Error("Expected seeded session file");
				sessionFile = file;
			} finally {
				await seed.close();
			}

			const origProbe = storage.probeJournalVersionSync.bind(storage);
			const origOpenSync = fs.openSync;
			let failNextProbeOpen = false;
			let injectedEmfile = false;
			const probeSpy = spyOn(storage, "probeJournalVersionSync").mockImplementation((fpath: string) => {
				if (!injectedEmfile && path.resolve(fpath) === path.resolve(sessionFile)) {
					failNextProbeOpen = true;
				}
				return origProbe(fpath);
			});
			const openSpy = spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => {
				const target = typeof args[0] === "string" ? args[0] : "";
				if (failNextProbeOpen && path.resolve(target) === path.resolve(sessionFile)) {
					failNextProbeOpen = false;
					injectedEmfile = true;
					throw Object.assign(new Error("EMFILE: too many open files during load-time probe"), {
						code: "EMFILE",
					});
				}
				return origOpenSync(...args);
			});

			let reopened: SessionManager | undefined;
			try {
				reopened = await SessionManager.open(sessionFile, sessionsDir, storage);
			} finally {
				openSpy.mockRestore();
				probeSpy.mockRestore();
			}
			expect(injectedEmfile).toBe(true);

			try {
				if (truncateImmediately) {
					fs.truncateSync(sessionFile, 0);
					reopened.appendMessage(userMessage("refused immediately after load EMFILE", 3));
					await expect(reopened.flush()).rejects.toBeInstanceOf(SessionJournalIntegrityError);
					expect(await fsp.readFile(sessionFile, "utf8")).toBe("");
					return;
				}

				reopened.appendMessage(userMessage("recovered turn after load EMFILE", 3));
				await expect(reopened.flush()).resolves.toBeUndefined();
				expect(await fsp.readFile(sessionFile, "utf8")).toContain("recovered turn after load EMFILE");

				// Full proof must now be active so later same-inode truncation fails closed.
				fs.truncateSync(sessionFile, 0);
				reopened.appendMessage(userMessage("refused after post-recovery truncation", 4));
				await expect(reopened.flush()).rejects.toBeInstanceOf(SessionJournalIntegrityError);
				expect(await fsp.readFile(sessionFile, "utf8")).toBe("");
			} finally {
				await reopened.close().catch(() => undefined);
			}
		};

		await runLoadEmfileCase(false);
		await runLoadEmfileCase(true);
	});

	it("closes the newly opened append fd when FileSessionStorageWriter constructor probing throws EMFILE", async () => {
		const dir = await makeTempDir("veyyon-writer-ctor-fd-leak-");
		const journal = path.join(dir, "ctor-emfile.jsonl");
		const now = new Date().toISOString();
		const header = `${JSON.stringify({
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: "ctor-fd-leak-1",
			timestamp: now,
			cwd: dir,
		})}\n`;
		const msg = `${JSON.stringify({
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: now,
			message: userMessage("existing body", 1),
		})}\n`;
		await fsp.writeFile(journal, header + msg, "utf8");

		const storage = new FileSessionStorage();
		const initialProof = storage.probeJournalVersionSync(journal);
		if (!initialProof) throw new Error("Expected initial proof");

		const origOpenSync = fs.openSync;
		const origCloseSync = fs.closeSync;
		const openedAppendFds: number[] = [];
		const closedFds = new Set<number>();
		let failNextReadOnlyProbe = false;

		const openSpy = spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => {
			const target = typeof args[0] === "string" ? args[0] : "";
			const flags = args[1];
			if (path.resolve(target) === path.resolve(journal)) {
				if (failNextReadOnlyProbe && typeof flags === "number") {
					failNextReadOnlyProbe = false;
					throw Object.assign(new Error("EMFILE: too many open files during writer constructor probe"), {
						code: "EMFILE",
					});
				}
				const fd = origOpenSync(...args);
				if (flags === "a") openedAppendFds.push(fd);
				return fd;
			}
			return origOpenSync(...args);
		});
		const closeSpy = spyOn(fs, "closeSync").mockImplementation((fd: number) => {
			closedFds.add(fd);
			return origCloseSync(fd);
		});

		try {
			// Branch A: openWriter without expectedVersion (probing non-empty journal at construction).
			failNextReadOnlyProbe = true;
			expect(() => storage.openWriter(journal)).toThrow(/EMFILE/);
			expect(openedAppendFds.length).toBe(1);
			expect(closedFds.has(openedAppendFds[0]!)).toBe(true);

			// Clear between branches so OS FD-number reuse cannot mask a leak in Branch B.
			closedFds.clear();

			// Branch B: openWriter with expectedVersion missing sessionId (probing header at construction).
			failNextReadOnlyProbe = true;
			const { sessionId: _omitted, ...proofWithoutSessionId } = initialProof;
			expect(() => storage.openWriter(journal, { expectedVersion: proofWithoutSessionId })).toThrow(/EMFILE/);
			expect(openedAppendFds.length).toBe(2);
			expect(closedFds.has(openedAppendFds[1]!)).toBe(true);
		} finally {
			openSpy.mockRestore();
			closeSpy.mockRestore();
		}
	});
});
