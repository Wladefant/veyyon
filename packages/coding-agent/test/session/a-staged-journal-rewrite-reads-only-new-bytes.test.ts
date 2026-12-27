import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { SubagentLaunchGrant } from "@veyyon/kernel/session/session-entries";
import { STREAM_LOAD_THRESHOLD_BYTES } from "@veyyon/kernel/session/session-loader";
import { SessionManager } from "@veyyon/kernel/session/session-manager";
import {
	FileSessionStorage,
	type SessionFileBody,
	type WriteTextAtomicOptions,
} from "@veyyon/kernel/session/session-storage";
import { useTempDirs } from "../helpers/temp-dirs";

/**
 * WHY: `#replayTailAppends` in `FileSessionStorage.renameSync` used to call
 * `fs.readFileSync(target, "utf-8")` and `fs.readFileSync(source, "utf-8")` on every staged
 * `.tmp` -> `.jsonl` commit. On large journals that synchronously read both the entire historical
 * journal and the entire staged file on every publish, even when no foreign bytes arrived.
 *
 * These tests pin:
 * - Unchanged `.jsonl` commits (`writeTextAtomic` and `rewriteTailAtomic`) perform zero whole-file
 *   `fs.readFileSync` calls against the journal or staged temp file.
 * - Late foreign appends landing during `renameSync` before `super.renameSync` are preserved once
 *   in order without whole-journal or whole-staged `fs.readFileSync` calls.
 * - Replay skips malformed lines and `session_lifecycle` `session_switched` rows.
 * - Off-target paths (non-`.jsonl` targets and non-`.tmp` sources) bypass staged replay.
 *
 * WHAT THIS DOES NOT COVER: Windows `EPERM` move-aside/rollback (covered in
 * `rewrite-rename-eperm.test.ts`) and multi-megabyte wall-clock latency.
 */

const temp = useTempDirs();

afterEach(() => {
	vi.restoreAllMocks();
});

interface SyncReadCounter {
	journalReads: number;
	stagedReads: number;
	paths: string[];
}

function normalizeFsTarget(target: fs.PathOrFileDescriptor): string | undefined {
	if (typeof target === "string") return path.resolve(target);
	if (Buffer.isBuffer(target)) return path.resolve(target.toString("utf8"));
	if (target instanceof URL) return path.resolve(fileURLToPath(target));
	return undefined;
}

function countSyncWholeFileReads(journalPath: string): SyncReadCounter {
	const resolvedJournal = path.resolve(journalPath);
	const resolvedDir = path.dirname(resolvedJournal);
	const counter: SyncReadCounter = { journalReads: 0, stagedReads: 0, paths: [] };
	const realReadFileSync = fs.readFileSync;
	spyOn(fs, "readFileSync").mockImplementation(((
		target: Parameters<typeof fs.readFileSync>[0],
		...rest: unknown[]
	) => {
		const resolved = normalizeFsTarget(target);
		if (resolved !== undefined) {
			if (resolved === resolvedJournal) {
				counter.journalReads += 1;
				counter.paths.push(resolved);
			} else if (path.dirname(resolved) === resolvedDir && path.basename(resolved).includes(".tmp")) {
				counter.stagedReads += 1;
				counter.paths.push(resolved);
			}
		}
		return (realReadFileSync as (...args: unknown[]) => unknown)(target, ...rest);
	}) as typeof fs.readFileSync);
	return counter;
}

class LateAppendStorage extends FileSessionStorage {
	readonly renameCalls: Array<{ source: string; target: string }> = [];
	readonly #targetJournal: string;
	#pendingLateBytes: string | undefined;

	constructor(targetJournal: string, pendingLateBytes?: string) {
		super();
		this.#targetJournal = path.resolve(targetJournal);
		this.#pendingLateBytes = pendingLateBytes;
	}

	override renameSync(source: string, target: string): void {
		this.renameCalls.push({ source, target });
		if (
			this.#pendingLateBytes !== undefined &&
			path.resolve(target) === this.#targetJournal &&
			path.basename(source).includes(".tmp")
		) {
			const bytes = this.#pendingLateBytes;
			this.#pendingLateBytes = undefined;
			fs.appendFileSync(target, bytes, "utf8");
		}
		super.renameSync(source, target);
	}
}

function sessionRow(id: string, text: string): string {
	return `${JSON.stringify({ type: "message", id, text })}\n`;
}

function foreignMessageRow(id: string, content: string): string {
	return `${JSON.stringify({
		type: "message",
		id,
		timestamp: new Date().toISOString(),
		parentId: null,
		message: { role: "user", content, timestamp: 0 },
	})}\n`;
}

function receiptPair(rootSessionId: string, dir: string, kind: "bom" | "invalid UTF-8" | "identical") {
	const receipt: SubagentLaunchGrant = {
		type: "subagent_launch_grant",
		version: 1,
		rootSessionId,
		agentId: kind === "bom" ? "Child" : "Child\ufffd",
		childSessionId: "11111111-2222-4333-8444-555555555555",
		sessionFile: path.join(dir, "child.jsonl"),
		grants: { mergeRepos: [], dismissRepos: [] },
	};
	const line = Buffer.from(JSON.stringify(receipt)).toString("latin1");
	const repeated =
		kind === "bom"
			? Buffer.from("\ufeff").toString("latin1") + line
			: kind === "invalid UTF-8"
				? line.replace(Buffer.from("\ufffd").toString("latin1"), "\xff")
				: line;
	return { receipt, line, repeated };
}

const invalidReceiptRewrite = "Cannot rewrite session journal with invalid launch grant encoding";

async function expectCloseToRefuseRewrite(manager: SessionManager, journal: string, original: string): Promise<void> {
	// Close retries a failed write. The retry must not change the journal either.
	await expect(manager.close()).rejects.toThrow(invalidReceiptRewrite);
	expect(await fsp.readFile(journal, "latin1")).toBe(original);
}

async function appendLargeHistory(manager: SessionManager): Promise<void> {
	const payload = "retained session history ".repeat(45);
	for (let i = 0; i < 9_000; i++) {
		manager.appendMessage({ role: "user", content: `${i} ${payload}`, timestamp: i });
	}
	await manager.flush();
}

class LateAppendOnWriteTextAtomicStorage extends FileSessionStorage {
	lateBytes?: string;

	override async writeTextAtomic(
		fpath: string,
		body: SessionFileBody,
		options?: WriteTextAtomicOptions,
	): Promise<void> {
		const bytes = this.lateBytes;
		if (bytes !== undefined) {
			this.lateBytes = undefined;
			await fsp.appendFile(fpath, bytes, "utf8");
		}
		return super.writeTextAtomic(fpath, body, options);
	}
}

class RecordingPublishStorage extends FileSessionStorage {
	readonly publishes: Array<"tail" | "full"> = [];

	override writeTextAtomic(fpath: string, body: SessionFileBody, options?: WriteTextAtomicOptions): Promise<void> {
		this.publishes.push("full");
		return super.writeTextAtomic(fpath, body, options);
	}

	override rewriteTailAtomic(
		fpath: string,
		headBytes: number,
		keepBytes: number,
		head: string,
		tail: SessionFileBody,
		options?: WriteTextAtomicOptions,
	): Promise<void> {
		this.publishes.push("tail");
		return super.rewriteTailAtomic(fpath, headBytes, keepBytes, head, tail, options);
	}
}

describe("staged journal rewrite reads only new bytes", () => {
	it("cancels a queued stage without waiting for the lock holder", async () => {
		const journal = path.join(temp("queued-stage-"), "session.jsonl");
		const storage = new FileSessionStorage();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const holder = storage.withJournalLock(journal, async () => {
			entered.resolve();
			await release.promise;
		});
		await entered.promise;
		try {
			const controller = new AbortController();
			const pending = storage.writeTextAtomic(journal, "discard", { stagingSignal: controller.signal });
			controller.abort("queued cancellation");
			await expect(pending).rejects.toBe("queued cancellation");
			expect(fs.existsSync(journal)).toBe(false);
		} finally {
			release.resolve();
			await holder;
		}
	});

	for (const phase of ["lock acquisition", "staging"]) {
		it.each(["flush", "sync"] as const)(`drains ${phase} receipts before %s`, async method => {
			const dir = temp("fenced-cancel-");
			const storage = new FileSessionStorage();
			const manager = SessionManager.create(dir, dir, storage);
			manager.appendCustomEntry("prefix", {});
			const id = manager.appendCustomEntry("tail", {});
			await manager.ensureOnDisk();
			const journal = manager.getSessionFile()!;
			const before = fs.readFileSync(journal);
			const controller = new AbortController();
			const entered = Promise.withResolvers<void>();
			const resume = Promise.withResolvers<void>();
			const rewrite = storage.rewriteTailAtomic.bind(storage);
			const tails = spyOn(storage, "rewriteTailAtomic").mockImplementationOnce(async (...args) => {
				entered.resolve();
				await resume.promise;
				await rewrite(...args);
			});
			const whole = spyOn(storage, "writeTextAtomic");
			const entry = manager.getEntry(id)!;
			if (phase === "lock acquisition") {
				const lock = storage.withJournalLock.bind(storage);
				spyOn(storage, "withJournalLock").mockImplementationOnce((file, run, signal) => {
					manager.appendCustomEntry("receipt-under-lock", {});
					return lock(file, run, signal);
				});
			}
			const pending = manager.rewriteEntries([entry], controller.signal);
			await Promise.race([entered.promise, pending]);
			if (phase === "staging") manager.appendCustomEntry("receipt-under-lock", {});
			const acknowledged = manager[method]().then(() => fs.readFileSync(journal));
			controller.abort("cancelled");
			resume.resolve();
			await expect(pending).rejects.toBe("cancelled");
			const bytes = await acknowledged;
			expect(bytes.subarray(0, before.length).equals(before)).toBe(true);
			expect(
				bytes
					.subarray(before.length)
					.toString()
					.match(/receipt-under-lock/g),
			).toHaveLength(1);
			const late = new AbortController();
			const rename = storage.renameSync.bind(storage);
			spyOn(storage, "renameSync").mockImplementationOnce((from, to) => {
				rename(from, to);
				late.abort();
			});
			await manager.rewriteEntries([entry], late.signal);
			expect(late.signal.aborted).toBe(true);
			expect(tails.mock.calls).toHaveLength(2);
			expect(whole.mock.calls).toHaveLength(0);
			await manager.close();
		});
	}

	it("restores fenced dirty state and drains receipts after a pre-publish abort", async () => {
		const dir = temp("fenced-prepublish-abort-");
		const storage = new FileSessionStorage();
		const manager = SessionManager.create(dir, dir, storage);
		try {
			manager.appendCustomEntry("prefix", {});
			const id = manager.appendCustomEntry("tail", {});
			await manager.ensureOnDisk();
			const journal = manager.getSessionFile()!;
			const before = fs.readFileSync(journal);
			const controller = new AbortController();
			const whole = spyOn(storage, "writeTextAtomic");
			const lock = storage.withJournalLock.bind(storage);
			spyOn(storage, "withJournalLock").mockImplementationOnce((file, run, signal) => {
				manager.appendCustomEntry("receipt-before-refresh", {});
				return lock(file, run, signal);
			});
			let flushed: Promise<Buffer> | undefined;
			spyOn(storage, "snapshotJournal").mockImplementationOnce(() => {
				flushed = manager.flush().then(() => fs.readFileSync(journal));
				controller.abort("cancelled before publish");
				throw controller.signal.reason;
			});
			const entry = manager.getEntry(id)!;
			await expect(manager.rewriteEntries([entry], controller.signal)).rejects.toBe("cancelled before publish");
			const bytes = await flushed!;
			expect(bytes.subarray(0, before.length).equals(before)).toBe(true);
			expect(
				bytes
					.subarray(before.length)
					.toString()
					.match(/receipt-before-refresh/g),
			).toHaveLength(1);
			expect(whole.mock.calls).toHaveLength(0);
		} finally {
			await manager.close();
		}
	});

	it.each(["succeeds", "fails"] as const)(
		"keeps rollback and resolution aligned when a superseding synchronous rewrite %s",
		async outcome => {
			const dir = temp(`fenced-superseding-sync-${outcome}-`);
			const storage = new FileSessionStorage();
			const manager = SessionManager.create(dir, dir, storage);
			try {
				manager.appendCustomEntry("prefix", {});
				const id = manager.appendCustomEntry("tail", { state: "original" });
				await manager.ensureOnDisk();
				const journal = manager.getSessionFile()!;
				const entry = manager.getEntry(id)!;
				if (entry.type !== "custom") throw new Error("expected custom entry");
				entry.data = { state: "edited" };
				let rolledBack = 0;
				const rollback = () => {
					rolledBack += 1;
					entry.data = { state: "original" };
				};
				const controller = new AbortController();
				const waiting = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				spyOn(storage, "withJournalLock").mockImplementationOnce(async (_file, run, signal) => {
					waiting.resolve();
					await release.promise;
					signal?.throwIfAborted();
					return run();
				});
				if (outcome === "fails") {
					spyOn(storage, "writeTextSync").mockImplementationOnce(() => {
						throw new Error("injected sync write failure");
					});
				}
				const pending = manager.rewriteEntries([entry], controller.signal, rollback);
				await waiting.promise;
				manager.appendCustomEntry("after-edit", {});
				if (outcome === "succeeds") {
					manager.flushSync();
				} else {
					expect(() => manager.flushSync()).toThrow("injected sync write failure");
				}
				controller.abort("cancelled after sync rewrite");
				release.resolve();
				if (outcome === "succeeds") {
					await pending;
					expect(rolledBack).toBe(0);
					expect(entry.data).toEqual({ state: "edited" });
					const saved = await fsp.readFile(journal, "utf8");
					expect(saved).toContain('"state":"edited"');
					expect(saved).toContain('"after-edit"');
				} else {
					await expect(pending).rejects.toBe("cancelled after sync rewrite");
					expect(rolledBack).toBe(1);
					expect(entry.data).toEqual({ state: "original" });
					const saved = await fsp.readFile(journal, "utf8");
					expect(saved).toContain('"state":"original"');
					expect(saved).not.toContain('"state":"edited"');
					expect(saved).toContain('"after-edit"');
				}
			} finally {
				await manager.close();
			}
		},
	);

	it.each(["whole", "tail"])("discards a cancelled %s stage and releases its lock", async kind => {
		const dir = temp("staged-cancel-");
		const journal = path.join(dir, "session.jsonl");
		const storage = new FileSessionStorage();
		const original = '{"type":"session","id":"original"}\n';
		await fsp.writeFile(journal, original);
		const controller = new AbortController();
		const options = { stagingSignal: controller.signal };
		function* body() {
			yield '{"type":"custom","id":"staged"}\n';
			expect(fs.existsSync(`${journal}.lock`)).toBe(true);
			controller.abort(kind === "tail" ? "discard stage" : undefined);
		}
		const write =
			kind === "whole"
				? storage.writeTextAtomic(journal, body, options)
				: storage.rewriteTailAtomic(journal, 0, original.length, "", body, options);
		if (kind === "tail") await expect(write).rejects.toBe("discard stage");
		else await expect(write).rejects.toMatchObject({ name: "AbortError" });
		expect(await fsp.readFile(journal, "utf8")).toBe(original);
		expect(await fsp.readdir(dir)).toEqual(["session.jsonl"]);
	});

	it("writeTextAtomic on an unchanged .jsonl journal publishes without reading the journal or staged temp file", async () => {
		const dir = temp("staged-write-clean-");
		const journal = path.join(dir, "session.jsonl");
		const initial =
			`${JSON.stringify({ type: "session", id: "s1", version: 3 })}\n` +
			sessionRow("m1", "historical-one") +
			sessionRow("m2", "historical-two");
		await fsp.writeFile(journal, initial, "utf8");

		const storage = new LateAppendStorage(journal);
		const reads = countSyncWholeFileReads(journal);
		const nextBody =
			`${JSON.stringify({ type: "session", id: "s1", version: 3 })}\n` +
			sessionRow("m1", "historical-one") +
			sessionRow("m2", "rewritten-two");

		await storage.writeTextAtomic(journal, nextBody);

		expect(reads.journalReads).toBe(0);
		expect(reads.stagedReads).toBe(0);
		expect(storage.renameCalls).toHaveLength(1);
		expect(path.basename(storage.renameCalls[0]!.source)).toContain(".tmp");
		expect(await fsp.readFile(journal, "utf8")).toBe(nextBody);
	});

	it("rewriteTailAtomic on an unchanged .jsonl journal preserves historical bytes without reading the journal or staged temp file", async () => {
		const dir = temp("staged-tail-clean-");
		const journal = path.join(dir, "session.jsonl");
		const head1 = `${JSON.stringify({ type: "session", id: "s1", version: 3 })}\n`;
		const keep1 = sessionRow("m1", "kept-historical-one");
		const keep2 = sessionRow("m2", "kept-historical-two");
		const oldTail = sessionRow("m3", "old-tail");
		await fsp.writeFile(journal, head1 + keep1 + keep2 + oldTail, "utf8");

		const storage = new FileSessionStorage();
		const reads = countSyncWholeFileReads(journal);

		// In-place head replacement (same UTF-8 byte length as head1).
		const inPlaceHead = `${JSON.stringify({ type: "session", id: "s2", version: 3 })}\n`;
		expect(Buffer.byteLength(inPlaceHead, "utf8")).toBe(Buffer.byteLength(head1, "utf8"));
		const inPlaceTail = sessionRow("m3", "in-place-tail");
		await storage.rewriteTailAtomic(
			journal,
			Buffer.byteLength(head1, "utf8"),
			Buffer.byteLength(head1 + keep1 + keep2, "utf8"),
			inPlaceHead,
			inPlaceTail,
		);

		expect(reads.journalReads).toBe(0);
		expect(reads.stagedReads).toBe(0);
		expect(await fsp.readFile(journal, "utf8")).toBe(inPlaceHead + keep1 + keep2 + inPlaceTail);

		// Shifted head replacement (longer UTF-8 head moves the kept historical slice).
		const shiftedHead = `${JSON.stringify({ type: "session", id: "s2-shifted", version: 3 })}\n`;
		const shiftedTail = sessionRow("m3", "shifted-tail");
		await storage.rewriteTailAtomic(
			journal,
			Buffer.byteLength(inPlaceHead, "utf8"),
			Buffer.byteLength(inPlaceHead + keep1 + keep2, "utf8"),
			shiftedHead,
			shiftedTail,
		);

		expect(reads.journalReads).toBe(0);
		expect(reads.stagedReads).toBe(0);
		expect(await fsp.readFile(journal, "utf8")).toBe(shiftedHead + keep1 + keep2 + shiftedTail);
	});

	it("writeTextAtomic preserves one ordered valid foreign row appended during renameSync without whole-file reads", async () => {
		const dir = temp("staged-write-late-append-");
		const journal = path.join(dir, "session.jsonl");
		const header = `${JSON.stringify({ type: "session", id: "s1", version: 3 })}\n`;
		const kept = sessionRow("m1", "historical-row");
		await fsp.writeFile(journal, header + kept + sessionRow("m2", "before-rewrite"), "utf8");

		const lateRow = sessionRow("foreign-1", "late-foreign-append");
		const storage = new LateAppendStorage(journal, lateRow);
		const reads = countSyncWholeFileReads(journal);
		const rewritten = header + kept + sessionRow("m2", "after-rewrite");

		await storage.writeTextAtomic(journal, rewritten);

		expect(reads.journalReads).toBe(0);
		expect(reads.stagedReads).toBe(0);
		const finalBody = await fsp.readFile(journal, "utf8");
		expect(finalBody).toBe(rewritten + lateRow);
		expect(finalBody.split("late-foreign-append").length - 1).toBe(1);
	});

	it("rewriteTailAtomic preserves one ordered valid foreign row appended during renameSync without whole-file reads", async () => {
		const dir = temp("staged-tail-late-append-");
		const journal = path.join(dir, "session.jsonl");
		const head = `${JSON.stringify({ type: "session", id: "s1", version: 3 })}\n`;
		const keep = sessionRow("m1", "kept-historical-row");
		const oldTail = sessionRow("m2", "old-tail-row");
		await fsp.writeFile(journal, head + keep + oldTail, "utf8");

		const lateRow = sessionRow("foreign-2", "late-tail-foreign");
		const storage = new LateAppendStorage(journal, lateRow);
		const reads = countSyncWholeFileReads(journal);
		const newTail = sessionRow("m2", "new-tail-row");

		await storage.rewriteTailAtomic(
			journal,
			Buffer.byteLength(head, "utf8"),
			Buffer.byteLength(head + keep, "utf8"),
			head,
			newTail,
		);

		expect(reads.journalReads).toBe(0);
		expect(reads.stagedReads).toBe(0);
		const finalBody = await fsp.readFile(journal, "utf8");
		expect(finalBody).toBe(head + keep + newTail + lateRow);
		expect(finalBody.split("late-tail-foreign").length - 1).toBe(1);
	});

	it("late append replay skips malformed lines and session_switched lifecycle rows while keeping valid rows in order", async () => {
		const dir = temp("staged-filter-late-append-");
		const journal = path.join(dir, "session.jsonl");
		const header = `${JSON.stringify({ type: "session", id: "s1", version: 3 })}\n`;
		await fsp.writeFile(journal, header + sessionRow("m1", "initial"), "utf8");

		const validBefore = sessionRow("foreign-before", "keep-before");
		const switched = `${JSON.stringify({ type: "session_lifecycle", state: "ended", reason: "session_switched" })}\n`;
		const malformed = '{"type":"message","id":"torn"\n';
		const validAfter = sessionRow("foreign-after", "keep-after");
		const storage = new LateAppendStorage(journal, validBefore + switched + malformed + validAfter);
		const reads = countSyncWholeFileReads(journal);

		const staged = header + sessionRow("m1", "rewritten");
		await storage.writeTextAtomic(journal, staged);

		expect(reads.journalReads).toBe(0);
		expect(reads.stagedReads).toBe(0);
		const finalBody = await fsp.readFile(journal, "utf8");
		expect(finalBody).toBe(staged + validBefore + validAfter);
		expect(finalBody).not.toContain("session_switched");
		expect(finalBody).not.toContain('"id":"torn"');
	});

	it("off-target paths (non-.jsonl target and non-.tmp source) bypass staged replay without reading target or source", async () => {
		const dir = temp("staged-off-target-");
		const textTarget = path.join(dir, "notes.txt");
		await fsp.writeFile(textTarget, "old-text\n", "utf8");

		const storage = new FileSessionStorage();
		const textReads = countSyncWholeFileReads(textTarget);
		await storage.writeTextAtomic(textTarget, "new-text\n");
		expect(textReads.journalReads).toBe(0);
		expect(textReads.stagedReads).toBe(0);
		expect(await fsp.readFile(textTarget, "utf8")).toBe("new-text\n");

		vi.restoreAllMocks();

		const journal = path.join(dir, "session.jsonl");
		const nonTmpSource = path.join(dir, "replacement.jsonl");
		await fsp.writeFile(journal, sessionRow("old", "must-not-replay"), "utf8");
		await fsp.writeFile(nonTmpSource, sessionRow("new", "direct-replace"), "utf8");

		const journalReads = countSyncWholeFileReads(journal);
		storage.renameSync(nonTmpSource, journal);
		expect(journalReads.journalReads).toBe(0);
		expect(journalReads.stagedReads).toBe(0);
		expect(await fsp.readFile(journal, "utf8")).toBe(sessionRow("new", "direct-replace"));
	});

	it.skipIf(process.platform === "win32")("replays a peer append after the 1 GiB boundary", async () => {
		const journal = path.join(temp("staged-gibibyte-offset-"), "session.jsonl");
		const end = (1 << 30) + 1;
		const file = await fsp.open(journal, "w");
		try {
			// A hole exercises the real file-offset boundary without writing 1 GiB.
			await file.write(Buffer.from("\n"), 0, 1, end - 1);
		} finally {
			await file.close();
		}
		expect((await fsp.stat(journal)).size).toBe(end);
		const staged = sessionRow("replacement", "replacement body");
		const peer = sessionRow("peer", "peer append past 1 GiB");
		const storage = new LateAppendStorage(journal, peer);
		await storage.writeTextAtomic(journal, staged);
		expect(await fsp.readFile(journal, "utf8")).toBe(staged + peer);
	});

	it("keeps the original journal when an out-of-lock append exceeds the commit budget", async () => {
		const dir = temp("staged-write-foreign-burst-");
		const journal = path.join(dir, "session.jsonl");
		const original = sessionRow("old", "original");
		const peer = sessionRow("peer", "x".repeat(2 << 20));
		await fsp.writeFile(journal, original);
		const storage = new LateAppendStorage(journal, peer);

		await expect(storage.writeTextAtomic(journal, sessionRow("new", "new"))).rejects.toThrow(
			"Too many bytes appended during session journal publication",
		);
		expect(await fsp.readFile(journal, "utf8")).toBe(original + peer);
		expect((await fsp.readdir(dir)).filter(name => name.endsWith(".tmp"))).toEqual([]);
	});

	it("preserves foreign rows when rebuilding a large journal", async () => {
		const dir = temp("rewrite-stream-foreign-");
		const journal = path.join(dir, "session.jsonl");
		class NoWholeJournalRead extends FileSessionStorage {
			blockWholeRead = false;
			attemptedWholeRead = false;

			override readText(file: string): Promise<string> {
				if (this.blockWholeRead && file === journal) {
					this.attemptedWholeRead = true;
					throw new Error("Whole journal read refused");
				}
				return super.readText(file);
			}
		}
		const storage = new NoWholeJournalRead();
		const manager = await SessionManager.open(journal, dir, storage);
		try {
			await appendLargeHistory(manager);
			const peer = foreignMessageRow("foreign-streamed", "independent append");
			await fsp.appendFile(journal, peer);
			const before = await fsp.readFile(journal);
			expect(before.byteLength).toBeGreaterThan(8 << 20);
			storage.blockWholeRead = true;

			await manager.rewriteEntries();

			expect(storage.attemptedWholeRead).toBe(false);
			expect((await fsp.readFile(journal)).equals(before)).toBe(true);
		} finally {
			await manager.close();
		}
	});

	it("bounds large foreign-line scans to pre-append stat size and preserves concurrent peer rows", async () => {
		const dir = temp("rewrite-bounded-large-scan-");
		const journal = path.join(dir, "session.jsonl");
		const manager = await SessionManager.open(journal, dir);
		let openSpy: { mockRestore(): void } | undefined;
		try {
			await appendLargeHistory(manager);

			const peer1 = foreignMessageRow("foreign-before-scan", "pre-existing foreign row");
			const peer2 = foreignMessageRow("foreign-during-scan", "concurrent foreign row");
			await fsp.appendFile(journal, peer1, "utf8");

			const preAppendSize = (await fsp.stat(journal)).size;
			expect(preAppendSize).toBeGreaterThan(8 << 20);
			expect(preAppendSize % (1 << 20)).not.toBe(0);
			const before = await fsp.readFile(journal);

			const resolvedJournal = path.resolve(journal);
			const realOpen = fs.promises.open.bind(fs.promises);
			const readRequests: Array<{ offset: number; length: number }> = [];
			let injected = false;

			openSpy = spyOn(fs.promises, "open").mockImplementation(async (file, flags, mode) => {
				const handle = await realOpen(file, flags, mode);
				if (normalizeFsTarget(file) === resolvedJournal) {
					const realRead = handle.read.bind(handle);
					Object.defineProperty(handle, "read", {
						configurable: true,
						value: async (buffer: Buffer, offset: number, length: number, position: number) => {
							readRequests.push({ offset: position, length });
							const result = await realRead(buffer, offset, length, position);
							if (!injected) {
								injected = true;
								await fsp.appendFile(journal, peer2, "utf8");
							}
							return result;
						},
					});
				}
				return handle;
			});

			await manager.rewriteEntries();

			expect(injected).toBe(true);
			expect(readRequests.length).toBeGreaterThan(0);
			const outOfBoundsReads = readRequests.filter(
				req => req.offset >= preAppendSize || req.offset + req.length > preAppendSize,
			);
			expect(outOfBoundsReads).toEqual([]);

			const after = await fsp.readFile(journal);
			expect(after.subarray(0, preAppendSize).equals(before)).toBe(true);
			expect(after.subarray(preAppendSize).toString("utf8")).toBe(peer2);
		} finally {
			openSpy?.mockRestore();
			await manager.close();
		}
	});

	it("keeps one launch grant when a staged rewrite retains the appended receipt range", async () => {
		const dir = temp("rewrite-grant-receipt-range-");
		const root = SessionManager.create(dir, path.join(dir, "sessions", "project"), new FileSessionStorage());
		let reopened: SessionManager | undefined;
		try {
			root.appendMessage({ role: "user", content: "receipt range history", timestamp: 1 });
			await root.ensureOnDisk();
			const journal = root.getSessionFile()!;
			const artifactDir = path.join(await fsp.realpath(path.dirname(journal)), path.basename(journal, ".jsonl"));
			const first = {
				type: "subagent_launch_grant" as const,
				version: 1 as const,
				rootSessionId: root.getSessionId(),
				agentId: "First",
				childSessionId: crypto.randomUUID(),
				sessionFile: path.join(artifactDir, "First.jsonl"),
				grants: { mergeRepos: ["Example/project"], dismissRepos: [] },
			};
			await root.appendSubagentLaunchGrant(first);

			root.appendMessage({ role: "user", content: "force staged rewrite", timestamp: 2 });
			await root.ensureOnDisk();
			await root.setCwd(path.join(dir, "moved"), { validate: false });

			const rows = (await fsp.readFile(journal, "utf8"))
				.trimEnd()
				.split("\n")
				.map(line => JSON.parse(line));
			expect(rows.filter(row => row.type === "subagent_launch_grant")).toEqual([first]);

			reopened = await SessionManager.open(journal);
			expect(reopened.getSubagentLaunchGrants()).toEqual([first]);

			const later = {
				...first,
				agentId: "Later",
				childSessionId: crypto.randomUUID(),
				sessionFile: path.join(artifactDir, "Later.jsonl"),
			};
			await reopened.appendSubagentLaunchGrant(later);
			expect(reopened.getSubagentLaunchGrants()).toEqual([first, later]);
		} finally {
			await reopened?.close();
			await root.close();
		}
	});

	it("appends waiting sibling grants without replacing history or accepting a duplicate", async () => {
		const dir = temp("rewrite-grant-burst-");
		const storage = new FileSessionStorage();
		const root = SessionManager.create(dir, path.join(dir, "sessions", "project"), storage);
		try {
			root.appendMessage({ role: "user", content: "retained history", timestamp: 1 });
			await root.ensureOnDisk();
			const journal = root.getSessionFile()!;
			const artifactDir = path.join(await fsp.realpath(path.dirname(journal)), path.basename(journal, ".jsonl"));
			const grants = ["First", "Second", "Third"].map(agentId => ({
				type: "subagent_launch_grant" as const,
				version: 1 as const,
				rootSessionId: root.getSessionId(),
				agentId,
				childSessionId: crypto.randomUUID(),
				sessionFile: path.join(artifactDir, `${agentId}.jsonl`),
				grants: { mergeRepos: ["Example/project"], dismissRepos: [] },
			}));
			const before = await fsp.readFile(journal);
			const { ino } = await fsp.stat(journal, { bigint: true });
			const results = await Promise.allSettled(
				[grants[0]!, grants[1]!, grants[0]!, grants[2]!].map(grant => root.appendSubagentLaunchGrant(grant)),
			);
			expect(results.map(result => result.status)).toEqual(["fulfilled", "fulfilled", "rejected", "fulfilled"]);
			const after = await fsp.readFile(journal);
			const rows = after
				.toString("utf8")
				.trimEnd()
				.split("\n")
				.map(line => JSON.parse(line));
			expect(rows.filter(row => row.type === "subagent_launch_grant")).toEqual(grants);
			expect(after.subarray(0, before.length).equals(before)).toBe(true);
			expect((await fsp.stat(journal, { bigint: true })).ino).toBe(ino);
		} finally {
			await root.close();
		}
	});

	it("rejects every waiting grant when the append cannot start and retries after a rewrite", async () => {
		const dir = temp("rewrite-grant-retry-");
		const storage = new FileSessionStorage();
		const root = SessionManager.create(dir, path.join(dir, "sessions", "project"), storage);
		try {
			await root.ensureOnDisk();
			const journal = root.getSessionFile()!;
			const artifactDir = path.join(await fsp.realpath(path.dirname(journal)), path.basename(journal, ".jsonl"));
			const grants = ["One", "Two"].map(agentId => ({
				type: "subagent_launch_grant" as const,
				version: 1 as const,
				rootSessionId: root.getSessionId(),
				agentId,
				childSessionId: crypto.randomUUID(),
				sessionFile: path.join(artifactDir, `${agentId}.jsonl`),
				grants: { mergeRepos: ["Example/project"], dismissRepos: [] },
			}));
			const failure = spyOn(storage, "openWriter").mockImplementation(() => {
				throw new Error("injected journal writer open failure");
			});
			const failed = await Promise.allSettled(grants.map(grant => root.appendSubagentLaunchGrant(grant)));
			expect(failed.map(result => result.status)).toEqual(["rejected", "rejected"]);
			expect(root.getSubagentLaunchGrants()).toEqual([]);
			expect(await fsp.readFile(journal, "utf8")).not.toContain('"subagent_launch_grant"');
			failure.mockRestore();
			await root.rewriteEntries();
			await Promise.all(grants.map(grant => root.appendSubagentLaunchGrant(grant)));
			expect(root.getSubagentLaunchGrants()).toEqual(grants);
		} finally {
			await root.close();
		}
	});

	for (const late of [false, true]) {
		for (const tail of [false, true]) {
			it(`preserves a peer launch grant ${late ? "after" : "before"} the snapshot during ${tail ? "tail" : "full"} rewrite`, async () => {
				const dir = temp("rewrite-peer-grant-");
				const storage = new LateAppendOnWriteTextAtomicStorage();
				const manager = SessionManager.create(dir, path.join(dir, "sessions", "project"), storage);
				let peer: SessionManager | undefined;
				let reopened: SessionManager | undefined;
				try {
					manager.appendMessage({ role: "user", content: "retained history", timestamp: 1 });
					await manager.flush();
					await manager.ensureOnDisk();
					const journal = manager.getSessionFile()!;
					peer = await SessionManager.open(journal);
					const grant = {
						type: "subagent_launch_grant" as const,
						version: 1 as const,
						rootSessionId: peer.getSessionId(),
						agentId: "PeerGrant",
						childSessionId: "11111111-2222-4333-8444-555555555555",
						sessionFile: path.join(
							await fsp.realpath(path.dirname(journal)),
							path.basename(journal, ".jsonl"),
							"child.jsonl",
						),
						grants: { mergeRepos: ["Example/project"], dismissRepos: [] },
					};
					let raw = JSON.stringify(grant);
					if (!late) {
						// A second manager acknowledges the receipt before the stale manager scans.
						await peer.appendSubagentLaunchGrant(grant);
						raw = (await fsp.readFile(journal, "utf8"))
							.split("\n")
							.find(line => line.includes('"subagent_launch_grant"'))!;
					}
					if (late) {
						const realRename = storage.renameSync.bind(storage);
						spyOn(storage, "renameSync").mockImplementation((source, target) => {
							if (target === journal && source.includes(".tmp")) {
								fs.appendFileSync(journal, `${raw}\n`);
								vi.restoreAllMocks();
							}
							realRename(source, target);
						});
					}
					if (tail) await manager.setCwd(path.join(dir, "moved"), { validate: false });
					else await manager.rewriteEntries();
					const rows = (await fsp.readFile(journal, "utf8")).split("\n");
					expect(rows.filter(line => line === raw)).toHaveLength(1);
					reopened = await SessionManager.open(journal);
					expect(reopened.getSubagentLaunchGrants()).toEqual([grant]);
					await fsp.appendFile(journal, foreignMessageRow("force-receipt-refresh", "peer row"));
					await reopened.rewriteEntries();
					expect((await fsp.readFile(journal, "utf8")).split("\n").filter(line => line === raw)).toHaveLength(1);
				} finally {
					vi.restoreAllMocks();
					await reopened?.close();
					await peer?.close();
					await manager.close();
				}
			});
		}
	}

	for (const kind of ["identical", "conflicting", "malformed"] as const) {
		it(`preserves ${kind} receipt bytes and verifies the grant set on resume`, async () => {
			const dir = temp("rewrite-historical-receipts-");
			const manager = SessionManager.create(dir, path.join(dir, "sessions", "project"), new FileSessionStorage());
			let reopened: SessionManager | undefined;
			try {
				manager.appendMessage({ role: "user", content: "retained history", timestamp: 1 });
				await manager.flush();
				await manager.ensureOnDisk();
				const journal = manager.getSessionFile()!;
				const artifactDir = path.join(await fsp.realpath(path.dirname(journal)), path.basename(journal, ".jsonl"));
				const grant = (agentId: string, index: number) => ({
					type: "subagent_launch_grant" as const,
					version: 1 as const,
					rootSessionId: manager.getSessionId(),
					agentId,
					childSessionId: `11111111-2222-4333-8444-55555555555${index}`,
					sessionFile: path.join(artifactDir, `${agentId}.jsonl`),
					grants: { mergeRepos: ["Example/project"], dismissRepos: [] },
				});
				const first = grant("First", 1);
				const second = grant("Second", 2);
				const later = grant("Later", 3);
				const firstLine = JSON.stringify(first);
				const secondLine = JSON.stringify(second);
				// Historical journals contain two interleaved pairs: A, B, A, B.
				const repeatedLine =
					kind === "identical"
						? firstLine
						: kind === "conflicting"
							? JSON.stringify({ ...first, grants: { mergeRepos: ["Example/other"], dismissRepos: [] } })
							: JSON.stringify({ ...first, version: 2 });
				const lines = [firstLine, secondLine, repeatedLine, secondLine];
				await manager.close();
				const journalLines = (await fsp.readFile(journal, "utf8")).split("\n");
				// The staged rewrite put the copied receipts after the title slot and header.
				journalLines.splice(2, 0, ...lines);
				await fsp.writeFile(journal, journalLines.join("\n"));
				reopened = await SessionManager.open(journal);
				if (kind === "identical") {
					expect(reopened.getSubagentLaunchGrants()).toEqual([first, second]);
					expect(await fsp.readFile(journal, "utf8")).toBe(journalLines.join("\n"));
					await reopened.appendSubagentLaunchGrant(later);
					expect(reopened.getSubagentLaunchGrants()).toEqual([first, second, later]);
				} else {
					const problem =
						kind === "conflicting" ? "two receipts share an identity" : "the receipt version is not 1";
					const error = `Subagent launch grants are unverified: ${problem}`;
					expect(() => reopened!.getSubagentLaunchGrants()).toThrow(error);
					await expect(reopened.appendSubagentLaunchGrant(later)).rejects.toThrow(error);
				}
			} finally {
				await reopened?.close();
				await manager.close();
			}
		});
	}

	for (const kind of ["invalid UTF-8", "small-file BOM", "streamed BOM", "valid replacement character"] as const) {
		it(`checks physical receipt duplicates with ${kind}`, async () => {
			const dir = temp("rewrite-receipt-encoding-");
			const storage = new RecordingPublishStorage();
			const manager = SessionManager.create(dir, path.join(dir, "sessions", "project"), storage);
			let reopened: SessionManager | undefined;
			try {
				manager.appendMessage({ role: "user", content: "retained history", timestamp: 1 });
				await manager.ensureOnDisk();
				const journal = manager.getSessionFile()!;
				await manager.close();
				const identical = kind === "valid replacement character";
				const { receipt, line, repeated } = receiptPair(
					manager.getSessionId(),
					dir,
					identical ? "identical" : kind.endsWith("BOM") ? "bom" : "invalid UTF-8",
				);
				const rows = (await fsp.readFile(journal, "latin1")).split("\n");
				rows.splice(2, 0, line, repeated);
				if (kind === "streamed BOM") rows.splice(4, 0, " ".repeat(STREAM_LOAD_THRESHOLD_BYTES));
				const original = rows.join("\n");
				await fsp.writeFile(journal, original, "latin1");
				reopened = await SessionManager.open(journal, dir, storage);
				storage.publishes.length = 0;
				const movedCwd = path.resolve(path.join(dir, "moved"));
				await fsp.mkdir(movedCwd);
				for (const publish of ["tail", "full"] as const) {
					const write =
						publish === "tail" ? reopened.setCwd(movedCwd, { validate: false }) : reopened.rewriteEntries();
					if (identical) {
						await write;
						expect(storage.publishes).toEqual(publish === "tail" ? ["tail"] : ["tail", "full"]);
					} else {
						await expect(write).rejects.toThrow(invalidReceiptRewrite);
						expect(await fsp.readFile(journal, "latin1")).toBe(original);
					}
					const receiptRows = (await fsp.readFile(journal, "latin1"))
						.split("\n")
						.filter(raw => raw.includes('"subagent_launch_grant"'));
					expect(receiptRows).toEqual([line, repeated]);
					const saved = await SessionManager.open(journal);
					try {
						if (identical) {
							expect(saved.getCwd()).toBe(movedCwd);
							expect(saved.getSubagentLaunchGrants()).toEqual([receipt]);
						} else {
							expect(() => saved.getSubagentLaunchGrants()).toThrow("Subagent launch grants are unverified");
						}
					} finally {
						await saved.close();
					}
				}
				if (!identical) {
					const refusing = reopened;
					reopened = undefined;
					await expectCloseToRefuseRewrite(refusing, journal, original);
				}
			} finally {
				await reopened?.close();
				await manager.close();
			}
		});
	}

	for (const kind of ["bom", "invalid UTF-8"] as const) {
		for (const phase of ["async refresh", "sync refresh", "late replay"] as const) {
			it(`keeps original ${kind} receipt bytes on refusal during ${phase}`, async () => {
				const dir = temp("rewrite-foreign-receipt-encoding-");
				const storage = new FileSessionStorage();
				const root = SessionManager.create(dir, path.join(dir, "sessions", "project"), storage);
				let manager: SessionManager | undefined;
				try {
					root.appendMessage({ role: "user", content: "retained history", timestamp: 1 });
					await root.ensureOnDisk();
					const journal = root.getSessionFile()!;
					const { receipt, line, repeated } = receiptPair(root.getSessionId(), dir, kind);
					await root.close();
					const known = (await fsp.readFile(journal, "latin1")) + line;
					// A last line without a delimiter makes flushSync take the rewrite path.
					const sync = phase === "sync refresh";
					await fsp.writeFile(journal, known + (sync ? "" : "\n"), "latin1");
					manager = await SessionManager.open(journal, dir, storage);
					expect(manager.getSubagentLaunchGrants()).toEqual([receipt]);
					const late = `${sync ? "\n" : ""}${repeated}\n`;
					if (phase === "late replay") {
						const realRename = storage.renameSync.bind(storage);
						const rename = spyOn(storage, "renameSync").mockImplementation((source, target) => {
							if (target === journal && source.includes(".tmp")) {
								fs.appendFileSync(journal, late, "latin1");
								rename.mockRestore();
							}
							realRename(source, target);
						});
					} else {
						await fsp.appendFile(journal, late, "latin1");
					}
					if (sync) expect(() => manager!.flushSync()).toThrow(invalidReceiptRewrite);
					else await expect(manager.rewriteEntries()).rejects.toThrow(invalidReceiptRewrite);
					const original = `${known}\n${repeated}\n`;
					expect(await fsp.readFile(journal, "latin1")).toBe(original);
					const reopened = await SessionManager.open(journal);
					try {
						expect(() => reopened.getSubagentLaunchGrants()).toThrow("Subagent launch grants are unverified");
					} finally {
						await reopened.close();
					}
					const refusing = manager;
					manager = undefined;
					await expectCloseToRefuseRewrite(refusing, journal, original);
				} finally {
					vi.restoreAllMocks();
					await manager?.close();
					await root.close();
				}
			});
		}
	}

	it("preserves a peer append that lands before writeTextAtomic during a full rewrite", async () => {
		const dir = temp("rewrite-entries-late-peer-before-write-");
		const journal = path.join(dir, "session.jsonl");
		const storage = new LateAppendOnWriteTextAtomicStorage();
		const manager = await SessionManager.open(journal, dir, storage);
		try {
			manager.appendMessage({ role: "user", content: "first owned message", timestamp: 1 });
			await manager.flush();

			const before = await fsp.readFile(journal, "utf8");
			const peer = foreignMessageRow("foreign-before-write-text-atomic", "late peer append");
			storage.lateBytes = peer;

			await manager.rewriteEntries();

			expect(await fsp.readFile(journal, "utf8")).toBe(before + peer);
		} finally {
			await manager.close();
		}
	});
});
