/**
 * WHY: A stale session rewrite that publishes without checking the journal's
 * current byte length can silently overwrite durable turns appended by a
 * concurrent writer. `SessionStorage` now accepts `expectedDiskSize` on full,
 * tail, and synchronous rewrites and throws `SessionWriteConflictError` on a
 * mismatch, leaving the target untouched. `SessionManager` tracks its known
 * disk size across loads, appends, and publishes and passes that CAS
 * precondition on every rewrite.
 */

import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageIndexEntry,
} from "@veyyon/kernel/session/indexed-session-storage";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import {
	FileSessionStorage,
	MemorySessionStorage,
	type SessionFileBody,
	SessionWriteConflictError,
	type WriteTextAtomicOptions,
} from "@veyyon/kernel/session/session-storage";
import type { SessionTitleUpdate } from "@veyyon/kernel/session/session-title-slot";

interface InMemoryIndexedFile {
	content: string;
	mtimeMs: number;
}

class InMemoryIndexedBackend implements SessionStorageBackend {
	readonly files = new Map<string, InMemoryIndexedFile>();

	init(): Promise<void> {
		return Promise.resolve();
	}

	loadIndex(): Promise<SessionStorageIndexEntry[]> {
		return Promise.resolve(
			Array.from(this.files, ([filePath, file]) => ({
				path: filePath,
				size: Buffer.byteLength(file.content, "utf-8"),
				mtimeMs: file.mtimeMs,
			})),
		);
	}

	readFull(filePath: string): Promise<string | null> {
		return Promise.resolve(this.files.get(filePath)?.content ?? null);
	}

	readSlices(filePath: string, prefixBytes: number, suffixBytes: number): Promise<[string, string]> {
		const file = this.files.get(filePath);
		if (!file) return Promise.resolve(["", ""]);
		const bytes = Buffer.from(file.content, "utf-8");
		return Promise.resolve([
			bytes.subarray(0, prefixBytes).toString("utf-8"),
			bytes.subarray(Math.max(0, bytes.length - suffixBytes)).toString("utf-8"),
		]);
	}

	writeFull(filePath: string, content: string, mtimeMs: number, _title?: SessionTitleUpdate): Promise<void> {
		this.files.set(filePath, { content, mtimeMs });
		return Promise.resolve();
	}

	append(filePath: string, line: string, mtimeMs: number): Promise<void> {
		const prior = this.files.get(filePath)?.content ?? "";
		this.files.set(filePath, { content: prior + line, mtimeMs });
		return Promise.resolve();
	}

	updateSessionTitle(_filePath: string, _title: SessionTitleUpdate, _mtimeMs: number): Promise<void> {
		return Promise.resolve();
	}

	truncate(filePath: string, mtimeMs: number): Promise<void> {
		this.files.set(filePath, { content: "", mtimeMs });
		return Promise.resolve();
	}

	remove(paths: string[]): Promise<void> {
		for (const filePath of paths) this.files.delete(filePath);
		return Promise.resolve();
	}

	move(source: string, target: string, mtimeMs: number): Promise<void> {
		const file = this.files.get(source);
		if (!file) return Promise.reject(new Error(`Missing key: ${source}`));
		this.files.set(target, { content: file.content, mtimeMs });
		this.files.delete(source);
		return Promise.resolve();
	}
}

class FsCodeError extends Error {
	readonly code: string;

	constructor(code: string, message: string) {
		super(message);
		this.code = code;
	}
}

class EpermMutatingFileStorage extends FileSessionStorage {
	failNextReplace = false;
	failNextBackupRestore = false;
	appendBeforeBackupCheck: string | undefined;
	lastBackupPath: string | undefined;

	override renameSync(source: string, target: string): void {
		if (this.failNextReplace && path.basename(source).includes(".tmp") && target.endsWith(".jsonl")) {
			this.failNextReplace = false;
			throw new FsCodeError("EPERM", `EPERM: operation not permitted, rename '${source}' -> '${target}'`);
		}
		if (this.failNextBackupRestore && path.basename(source).includes(".bak") && target.endsWith(".jsonl")) {
			this.failNextBackupRestore = false;
			throw new FsCodeError("EACCES", `EACCES: permission denied, rename '${source}' -> '${target}'`);
		}
		super.renameSync(source, target);
		if (path.basename(target).includes(".bak")) {
			this.lastBackupPath = target;
			if (this.appendBeforeBackupCheck !== undefined) {
				const extra = this.appendBeforeBackupCheck;
				this.appendBeforeBackupCheck = undefined;
				fs.appendFileSync(target, extra, "utf8");
			}
		}
	}
}

class ConcurrentAppendBeforePublishMemoryStorage extends MemorySessionStorage {
	onBeforeAtomicPublish: ((filePath: string) => void) | undefined;

	override async writeTextAtomic(
		filePath: string,
		body: SessionFileBody,
		options?: WriteTextAtomicOptions,
	): Promise<void> {
		const hook = this.onBeforeAtomicPublish;
		if (hook) {
			this.onBeforeAtomicPublish = undefined;
			hook(filePath);
		}
		await super.writeTextAtomic(filePath, body, options);
	}
}

class ConcurrentReplacementFileStorage extends FileSessionStorage {
	onBeforeAtomicPublish: ((filePath: string) => void) | undefined;
	onBeforeTailPublish: ((filePath: string) => void) | undefined;
	onDuringSyncRead: ((filePath: string) => void) | undefined;

	override async writeTextAtomic(
		filePath: string,
		body: SessionFileBody,
		options?: WriteTextAtomicOptions,
	): Promise<void> {
		const hook = this.onBeforeAtomicPublish;
		if (hook) {
			this.onBeforeAtomicPublish = undefined;
			hook(filePath);
		}
		await super.writeTextAtomic(filePath, body, options);
	}

	override async rewriteTailAtomic(
		filePath: string,
		headBytes: number,
		keepBytes: number,
		head: string,
		tail: SessionFileBody,
		options?: WriteTextAtomicOptions,
	): Promise<void> {
		const hook = this.onBeforeTailPublish;
		if (hook) {
			this.onBeforeTailPublish = undefined;
			hook(filePath);
		}
		await super.rewriteTailAtomic(filePath, headBytes, keepBytes, head, tail, options);
	}

	override readTextSync(filePath: string): string | undefined {
		const text = super.readTextSync(filePath);
		const hook = this.onDuringSyncRead;
		if (hook) {
			this.onDuringSyncRead = undefined;
			hook(filePath);
		}
		return text;
	}
}

function userRecord(id: string, content: string): string {
	return `${JSON.stringify({
		type: "message",
		id,
		parentId: null,
		timestamp: "2026-12-25T00:00:00.000Z",
		message: { role: "user", content, timestamp: 1_766_620_800_000 },
	})}\n`;
}

describe("session rewrite CAS conflict protection", () => {
	const tempDirs: string[] = [];

	async function makeTempDir(prefix: string): Promise<string> {
		const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
		tempDirs.push(dir);
		return dir;
	}

	afterEach(async () => {
		for (const dir of tempDirs.splice(0)) {
			await fsp.rm(dir, { recursive: true, force: true });
		}
	});

	describe("FileSessionStorage expectedDiskSize CAS", () => {
		it("rejects writeTextAtomic with SessionWriteConflictError when a concurrent append grew the file", async () => {
			const dir = await makeTempDir("veyyon-cas-file-atomic-");
			const file = path.join(dir, "session.jsonl");
			const initial = `${JSON.stringify({ type: "session", version: 3, id: "s1" })}\n`;
			await fsp.writeFile(file, initial, "utf8");
			const expectedSize = Buffer.byteLength(initial, "utf8");

			const concurrentTurn = userRecord("concurrent-1", "durable concurrent turn");
			await fsp.appendFile(file, concurrentTurn, "utf8");
			const actualSize = Buffer.byteLength(initial + concurrentTurn, "utf8");

			const storage = new FileSessionStorage();
			let caught: unknown;
			try {
				await storage.writeTextAtomic(file, `${initial}${userRecord("stale-1", "stale rewrite")}`, {
					expectedDiskSize: expectedSize,
				});
			} catch (error) {
				caught = error;
			}

			expect(caught).toBeInstanceOf(SessionWriteConflictError);
			if (!(caught instanceof SessionWriteConflictError)) throw new Error("Expected SessionWriteConflictError");
			expect(caught.path).toBe(file);
			expect(caught.expectedDiskSize).toBe(expectedSize);
			expect(caught.actualDiskSize).toBe(actualSize);
			expect(await fsp.readFile(file, "utf8")).toBe(initial + concurrentTurn);
			expect(await fsp.readdir(dir)).toEqual(["session.jsonl"]);
		});

		it("rejects rewriteTailAtomic (in-place and shifted) when a concurrent append grew the file", async () => {
			for (const head of [
				`${JSON.stringify({ type: "session", version: 3, id: "s2" })}\n`,
				`${JSON.stringify({ type: "session", version: 3, id: "s2-shifted" })}\n`,
			]) {
				const dir = await makeTempDir("veyyon-cas-file-tail-");
				const file = path.join(dir, "session.jsonl");
				const initialHead = `${JSON.stringify({ type: "session", version: 3, id: "s1" })}\n`;
				const kept = userRecord("m1", "kept turn");
				const oldTail = userRecord("m2", "old tail");
				const initial = initialHead + kept + oldTail;
				await fsp.writeFile(file, initial, "utf8");
				const expectedSize = Buffer.byteLength(initial, "utf8");

				const concurrentTurn = userRecord("concurrent-tail", "durable concurrent turn");
				await fsp.appendFile(file, concurrentTurn, "utf8");
				const actualSize = Buffer.byteLength(initial + concurrentTurn, "utf8");

				const storage = new FileSessionStorage();
				let caught: unknown;
				try {
					await storage.rewriteTailAtomic(
						file,
						Buffer.byteLength(initialHead, "utf8"),
						Buffer.byteLength(initialHead + kept, "utf8"),
						head,
						userRecord("m2", "stale tail"),
						{ expectedDiskSize: expectedSize },
					);
				} catch (error) {
					caught = error;
				}

				expect(caught).toBeInstanceOf(SessionWriteConflictError);
				if (!(caught instanceof SessionWriteConflictError)) throw new Error("Expected SessionWriteConflictError");
				expect(caught.expectedDiskSize).toBe(expectedSize);
				expect(caught.actualDiskSize).toBe(actualSize);
				expect(await fsp.readFile(file, "utf8")).toBe(initial + concurrentTurn);
				expect(await fsp.readdir(dir)).toEqual(["session.jsonl"]);
			}
		});

		it("rejects writeTextSync when a concurrent append grew the file", async () => {
			const dir = await makeTempDir("veyyon-cas-file-sync-");
			const file = path.join(dir, "session.jsonl");
			const initial = `${JSON.stringify({ type: "session", version: 3, id: "s1" })}\n`;
			await fsp.writeFile(file, initial, "utf8");
			const expectedSize = Buffer.byteLength(initial, "utf8");

			const concurrentTurn = userRecord("concurrent-sync", "durable sync turn");
			await fsp.appendFile(file, concurrentTurn, "utf8");
			const actualSize = Buffer.byteLength(initial + concurrentTurn, "utf8");

			const storage = new FileSessionStorage();
			let caught: unknown;
			try {
				storage.writeTextSync(file, `${initial}${userRecord("stale-sync", "stale sync")}`, {
					expectedDiskSize: expectedSize,
				});
			} catch (error) {
				caught = error;
			}

			expect(caught).toBeInstanceOf(SessionWriteConflictError);
			if (!(caught instanceof SessionWriteConflictError)) throw new Error("Expected SessionWriteConflictError");
			expect(caught.expectedDiskSize).toBe(expectedSize);
			expect(caught.actualDiskSize).toBe(actualSize);
			expect(await fsp.readFile(file, "utf8")).toBe(initial + concurrentTurn);
			expect(await fsp.readdir(dir)).toEqual(["session.jsonl"]);
		});

		it("restores the moved-aside journal when EPERM fallback detects a size conflict", async () => {
			const dir = await makeTempDir("veyyon-cas-file-eperm-");
			const file = path.join(dir, "session.jsonl");
			const initial = `${JSON.stringify({ type: "session", version: 3, id: "s1" })}\n`;
			await fsp.writeFile(file, initial, "utf8");
			const expectedSize = Buffer.byteLength(initial, "utf8");
			const concurrentTurn = userRecord("concurrent-eperm", "durable eperm turn");

			const storage = new EpermMutatingFileStorage();
			storage.failNextReplace = true;
			storage.appendBeforeBackupCheck = concurrentTurn;

			expect(() =>
				storage.writeTextSync(file, `${initial}${userRecord("stale-eperm", "stale")}`, {
					expectedDiskSize: expectedSize,
				}),
			).toThrow(SessionWriteConflictError);

			expect(await fsp.readFile(file, "utf8")).toBe(initial + concurrentTurn);
			expect(await fsp.readdir(dir)).toEqual(["session.jsonl"]);
		});

		it("surfaces a non-conflict rollback error naming backupPath when EPERM CAS restore fails", async () => {
			const dir = await makeTempDir("veyyon-cas-file-eperm-restore-fail-");
			const file = path.join(dir, "session.jsonl");
			const initial = `${JSON.stringify({ type: "session", version: 3, id: "s1" })}\n`;
			await fsp.writeFile(file, initial, "utf8");
			const expectedSize = Buffer.byteLength(initial, "utf8");
			const concurrentTurn = userRecord("concurrent-eperm-restore", "durable stranded turn");

			const storage = new EpermMutatingFileStorage();
			storage.failNextReplace = true;
			storage.appendBeforeBackupCheck = concurrentTurn;
			storage.failNextBackupRestore = true;

			let caught: unknown;
			try {
				storage.writeTextSync(file, `${initial}${userRecord("stale-eperm", "stale")}`, {
					expectedDiskSize: expectedSize,
				});
			} catch (error) {
				caught = error;
			}

			const backupPath = storage.lastBackupPath;
			if (!backupPath) throw new Error("Expected EPERM fallback to create a backupPath");
			expect(caught).toBeInstanceOf(Error);
			expect(caught).not.toBeInstanceOf(SessionWriteConflictError);
			if (!(caught instanceof Error)) throw new Error("Expected Error");
			expect(caught.message).toContain(backupPath);
			expect(caught.cause).toBeInstanceOf(FsCodeError);
			if (!(caught.cause instanceof FsCodeError)) throw new Error("Expected FsCodeError cause");
			expect(caught.cause.code).toBe("EACCES");
			expect(await fsp.readFile(backupPath, "utf8")).toBe(initial + concurrentTurn);
			expect(await fsp.readdir(dir)).toEqual([path.basename(backupPath)]);
		});

		it("rejects rewriteTailAtomic with sourceSnapshot on concurrent truncation and unlink", async () => {
			const initialHead = `${JSON.stringify({ type: "session", version: 3, id: "s1" })}\n`;
			const shiftedHead = `${JSON.stringify({ type: "session", version: 3, id: "s1-shifted" })}\n`;
			const sameLengthHead = `${JSON.stringify({ type: "session", version: 3, id: "s2" })}\n`;
			const kept = userRecord("m1", "kept turn");
			const oldTail = userRecord("m2", "old tail");
			const initial = initialHead + kept + oldTail;
			const headBytes = Buffer.byteLength(initialHead, "utf8");
			const keepBytes = Buffer.byteLength(initialHead + kept, "utf8");
			const expectedSize = Buffer.byteLength(initial, "utf8");

			// Shifted-head concurrent truncation (size < keepBytes)
			{
				const dir = await makeTempDir("veyyon-cas-tail-shifted-trunc-");
				const file = path.join(dir, "session.jsonl");
				await fsp.writeFile(file, initial, "utf8");
				const storage = new FileSessionStorage();
				const sourceSnapshot = storage.snapshotJournal(file);
				if (!sourceSnapshot) throw new Error("Expected sourceSnapshot");

				const truncatedSize = Math.floor(headBytes / 2);
				await fsp.truncate(file, truncatedSize);

				let caught: unknown;
				try {
					await storage.rewriteTailAtomic(file, headBytes, keepBytes, shiftedHead, userRecord("m2", "new tail"), {
						sourceSnapshot,
						expectedDiskSize: expectedSize,
					});
				} catch (error) {
					caught = error;
				}

				expect(caught).toBeInstanceOf(SessionWriteConflictError);
				if (!(caught instanceof SessionWriteConflictError)) throw new Error("Expected SessionWriteConflictError");
				expect(caught.path).toBe(file);
				expect(caught.expectedDiskSize).toBe(expectedSize);
				expect(caught.actualDiskSize).toBe(truncatedSize);
				expect((await fsp.stat(file)).size).toBe(truncatedSize);
				expect(await fsp.readdir(dir)).toEqual(["session.jsonl"]);
			}

			// Shifted-head and in-place concurrent unlink (ENOENT before copyRange / copyFile)
			for (const head of [shiftedHead, sameLengthHead]) {
				const dir = await makeTempDir("veyyon-cas-tail-unlink-");
				const file = path.join(dir, "session.jsonl");
				await fsp.writeFile(file, initial, "utf8");
				const storage = new FileSessionStorage();
				const sourceSnapshot = storage.snapshotJournal(file);
				if (!sourceSnapshot) throw new Error("Expected sourceSnapshot");

				await fsp.unlink(file);

				let caught: unknown;
				try {
					await storage.rewriteTailAtomic(file, headBytes, keepBytes, head, userRecord("m2", "new tail"), {
						sourceSnapshot,
						expectedDiskSize: expectedSize,
					});
				} catch (error) {
					caught = error;
				}

				expect(caught).toBeInstanceOf(SessionWriteConflictError);
				if (!(caught instanceof SessionWriteConflictError)) throw new Error("Expected SessionWriteConflictError");
				expect(caught.path).toBe(file);
				expect(caught.expectedDiskSize).toBe(expectedSize);
				expect(caught.actualDiskSize).toBeNull();
				expect(await fsp.readdir(dir)).toEqual([]);
			}
		});

		it("rejects overwriting an existing file when expectedDiskSize is null and allows matching sizes", async () => {
			const dir = await makeTempDir("veyyon-cas-file-null-");
			const file = path.join(dir, "session.jsonl");
			const existing = `${JSON.stringify({ type: "session", version: 3, id: "s1" })}\n`;
			await fsp.writeFile(file, existing, "utf8");

			const storage = new FileSessionStorage();
			await expect(storage.writeTextAtomic(file, "overwrite\n", { expectedDiskSize: null })).rejects.toBeInstanceOf(
				SessionWriteConflictError,
			);
			expect(await fsp.readFile(file, "utf8")).toBe(existing);

			// Commit guard abandonment takes precedence over expectedDiskSize.
			await storage.writeTextAtomic(file, "abandoned\n", {
				expectedDiskSize: null,
				commitGuard: () => false,
			});
			expect(await fsp.readFile(file, "utf8")).toBe(existing);

			// Matching expectedDiskSize commits cleanly.
			const updated = `${existing}${userRecord("m1", "matching cas")}`;
			await storage.writeTextAtomic(file, updated, { expectedDiskSize: Buffer.byteLength(existing, "utf8") });
			expect(await fsp.readFile(file, "utf8")).toBe(updated);
		});
	});

	describe("MemorySessionStorage and IndexedSessionStorage expectedDiskSize CAS", () => {
		it("rejects stale writeTextAtomic and writeTextSync on MemorySessionStorage", async () => {
			const storage = new MemorySessionStorage();
			const file = "/sessions/memory-cas.jsonl";
			const initial = `${JSON.stringify({ type: "session", version: 3, id: "m1" })}\n`;
			storage.writeTextSync(file, initial, { expectedDiskSize: null });
			const expectedSize = Buffer.byteLength(initial, "utf8");

			const concurrentTurn = userRecord("c1", "durable memory turn");
			storage.appendSync(file, concurrentTurn);

			await expect(
				storage.writeTextAtomic(file, `${initial}stale\n`, { expectedDiskSize: expectedSize }),
			).rejects.toBeInstanceOf(SessionWriteConflictError);
			expect(() => storage.writeTextSync(file, `${initial}stale\n`, { expectedDiskSize: expectedSize })).toThrow(
				SessionWriteConflictError,
			);
			expect(await storage.readText(file)).toBe(initial + concurrentTurn);
		});

		it("rejects stale writeTextAtomic and writeTextSync on IndexedSessionStorage", async () => {
			const backend = new InMemoryIndexedBackend();
			const storage = new IndexedSessionStorage(backend);
			await storage.initialize();
			const file = "/sessions/indexed-cas.jsonl";
			const initial = `${JSON.stringify({ type: "session", version: 3, id: "i1" })}\n`;
			await storage.writeTextAtomic(file, initial, { expectedDiskSize: null });
			const expectedSize = Buffer.byteLength(initial, "utf8");

			const concurrentTurn = userRecord("c1", "durable indexed turn");
			const writer = storage.openWriter(file);
			await writer.append(concurrentTurn);
			await writer.close();

			await expect(
				storage.writeTextAtomic(file, `${initial}stale\n`, { expectedDiskSize: expectedSize }),
			).rejects.toBeInstanceOf(SessionWriteConflictError);
			expect(() => storage.writeTextSync(file, `${initial}stale\n`, { expectedDiskSize: expectedSize })).toThrow(
				SessionWriteConflictError,
			);
			expect(await storage.readText(file)).toBe(initial + concurrentTurn);
		});
	});

	describe("SessionManager CAS conflict regressions", () => {
		it("refuses a stale IndexedSessionStorage flushSync when another writer appended a durable turn", async () => {
			const backend = new InMemoryIndexedBackend();
			const storage = new IndexedSessionStorage(backend);
			await storage.initialize();

			const first = SessionManager.create("/project", "/sessions/indexed-race", storage);
			await first.ensureOnDisk();
			const sessionFile = first.getSessionFile();
			if (!sessionFile) throw new Error("Expected session file");

			const second = await SessionManager.open(sessionFile, "/sessions/indexed-race", storage, {
				suppressBreadcrumb: true,
			});
			second.appendMessage({ role: "user", content: "durable second-writer turn", timestamp: Date.now() });
			await second.close();

			// Force a synchronous rewrite on the stale first manager (IndexedSessionStorage cannot read synchronously).
			first.restoreState({ ...first.captureState(), needsRewrite: true });
			expect(() => first.flushSync()).toThrow(SessionWriteConflictError);

			// Concurrent durable turn is preserved untouched.
			const reopened = await SessionManager.open(sessionFile, "/sessions/indexed-race", storage, {
				suppressBreadcrumb: true,
			});
			expect(
				reopened
					.getEntries()
					.some(
						entry =>
							entry.type === "message" &&
							entry.message.role === "user" &&
							entry.message.content === "durable second-writer turn",
					),
			).toBe(true);
			await reopened.close();

			// Subsequent async flush refreshes foreign lines and heals without losing the concurrent turn.
			await first.flush();
			const afterHeal = await storage.readText(sessionFile);
			expect(afterHeal).toContain("durable second-writer turn");
			await first.close();
		});

		it("refuses a stale MemorySessionStorage rewriteEntries when a concurrent turn lands before publish", async () => {
			const storage = new ConcurrentAppendBeforePublishMemoryStorage();
			const first = SessionManager.create("/project", "/sessions/memory-race", storage);
			await first.ensureOnDisk();
			const sessionFile = first.getSessionFile();
			if (!sessionFile) throw new Error("Expected session file");

			const second = await SessionManager.open(sessionFile, "/sessions/memory-race", storage, {
				suppressBreadcrumb: true,
			});
			storage.onBeforeAtomicPublish = () => {
				second.appendMessage({ role: "user", content: "durable concurrent memory turn", timestamp: Date.now() });
			};

			await expect(first.rewriteEntries()).rejects.toBeInstanceOf(SessionWriteConflictError);

			const contentAfterConflict = await storage.readText(sessionFile);
			expect(contentAfterConflict).toContain("durable concurrent memory turn");

			// A retry refreshes from storage and preserves the concurrent durable turn.
			await first.rewriteEntries();
			expect(await storage.readText(sessionFile)).toContain("durable concurrent memory turn");

			await second.close();
			await first.close();
		});

		it("refuses FileSessionStorage rewrites when another writer replaces the journal before publish", async () => {
			const dir = await makeTempDir("veyyon-cas-manager-file-");
			const storage = new ConcurrentReplacementFileStorage();
			const first = SessionManager.create(dir, dir, storage);
			first.appendMessage({ role: "user", content: "initial turn", timestamp: 1 });
			await first.ensureOnDisk();
			const sessionFile = first.getSessionFile();
			if (!sessionFile) throw new Error("Expected session file");

			const concurrentTurn = userRecord("peer-replace", "durable replaced turn");
			const replaceAtomically = (target: string): void => {
				const prior = fs.readFileSync(target, "utf8");
				const staged = `${target}.peer.tmp`;
				fs.writeFileSync(staged, prior + concurrentTurn, "utf8");
				fs.renameSync(staged, target);
			};

			// Full rewrite conflict when a peer atomically replaces the journal before publish.
			storage.onBeforeAtomicPublish = replaceAtomically;
			await expect(first.rewriteEntries()).rejects.toBeInstanceOf(SessionWriteConflictError);
			expect(await fsp.readFile(sessionFile, "utf8")).toContain("durable replaced turn");

			// Retry merges the peer turn cleanly.
			await first.rewriteEntries();
			expect(await fsp.readFile(sessionFile, "utf8")).toContain("durable replaced turn");

			// Tail rewrite conflict (setCwd) when a peer replaces the journal before tail publish.
			const nextCwd = path.join(dir, "moved");
			await fsp.mkdir(nextCwd, { recursive: true });
			const secondTurn = userRecord("peer-tail-replace", "durable tail-replaced turn");
			storage.onBeforeTailPublish = target => {
				const prior = fs.readFileSync(target, "utf8");
				const staged = `${target}.peer-tail.tmp`;
				fs.writeFileSync(staged, prior + secondTurn, "utf8");
				fs.renameSync(staged, target);
			};
			// Re-establish clean layout without foreign lines so setCwd takes rewriteTailAtomic.
			const clean = await SessionManager.open(sessionFile, dir, storage, { suppressBreadcrumb: true });
			await expect(clean.setCwd(nextCwd)).rejects.toBeInstanceOf(SessionWriteConflictError);
			expect(clean.getCwd()).toBe(path.resolve(dir));
			expect(await fsp.readFile(sessionFile, "utf8")).toContain("durable tail-replaced turn");

			// Synchronous refresh conflict (flushSync) when a peer appends during sync refresh.
			const thirdTurn = userRecord("peer-sync-race", "durable sync-refresh turn");
			storage.onDuringSyncRead = target => {
				fs.appendFileSync(target, thirdTurn, "utf8");
			};
			clean.restoreState({ ...clean.captureState(), needsRewrite: true });
			expect(() => clean.flushSync()).toThrow(SessionWriteConflictError);
			expect(await fsp.readFile(sessionFile, "utf8")).toContain("durable sync-refresh turn");

			await clean.close();
			await first.close();
		});

		it("clears expectedDiskSize when dropSession removes the active session", async () => {
			const backend = new InMemoryIndexedBackend();
			const storage = new IndexedSessionStorage(backend);
			await storage.initialize();

			const manager = SessionManager.create("/project", "/sessions/drop-cas", storage);
			await manager.ensureOnDisk();
			const sessionFile = manager.getSessionFile();
			if (!sessionFile) throw new Error("Expected session file");

			const beforeDrop = manager.captureState();
			expect(beforeDrop.expectedDiskSize).toBeGreaterThan(0);
			expect(beforeDrop.publishedFileState).not.toBeNull();

			// Dropping a different session file leaves the active session's CAS state intact.
			await manager.dropSession("/sessions/drop-cas/other.jsonl");
			expect(manager.captureState().expectedDiskSize).toBe(beforeDrop.expectedDiskSize);
			expect(manager.captureState().publishedFileState).not.toBeNull();

			await manager.dropSession(sessionFile);
			expect(storage.existsSync(sessionFile)).toBe(false);
			expect(manager.captureState().expectedDiskSize).toBeNull();
			expect(manager.captureState().publishedFileState).toBeNull();

			// If another writer creates a file at the dropped path before this manager flushes,
			// flushSync must compare against null (absent) rather than the pre-drop byte count.
			const foreignContent = `${JSON.stringify({ type: "session", version: 3, id: "foreign" })}\n`;
			await storage.writeTextAtomic(sessionFile, foreignContent, { expectedDiskSize: null });
			manager.restoreState({ ...manager.captureState(), needsRewrite: true });
			let caught: unknown;
			try {
				manager.flushSync();
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(SessionWriteConflictError);
			if (!(caught instanceof SessionWriteConflictError)) throw new Error("Expected SessionWriteConflictError");
			expect(caught.expectedDiskSize).toBeNull();
			expect(caught.actualDiskSize).toBe(Buffer.byteLength(foreignContent, "utf8"));

			// When the path stays absent after dropSession, flushSync succeeds without a false conflict.
			// The failed flushSync above already armed #rewriteRequired and cleared #fileIsCurrent, so
			// avoid restoreState({ ...captureState() }) here (onDisk: false would clear #forceFileCreation).
			await manager.dropSession(sessionFile);
			expect(storage.existsSync(sessionFile)).toBe(false);
			manager.flushSync();
			expect(storage.existsSync(sessionFile)).toBe(true);

			await manager.close();
		});
	});
});
